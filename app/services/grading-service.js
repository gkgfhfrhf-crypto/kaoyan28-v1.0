/* Unified grading service: orchestrates session, images, deterministic engine, optional LLM, manual override, and finalize. */
import { createManualOverride, createRun, createSession, GRADING_MODE, OUTCOME_KIND, RUN_STATUS, SESSION_STATUS, VERDICT } from "../domain/grading/types.js";
import { validateAiGradingResponse } from "../domain/grading/protocol.js";
import { judgeItem } from "../domain/grading/engine.js";
import { applyManual as applyManualDomain, finalize as finalizeDomain, filterValidManualOverrides, scoreSession } from "../domain/grading/scoring.js";
import { flattenRubricItems, validateRubricTypes } from "../domain/grading/rubric.js";
import { ingestImages } from "../domain/paper-image/pipeline.js";
import { SCORE_TYPE } from "../domain/score/model.js";
import {
  DEFAULT_REVIEW_MODE,
  computeSha256HexAsync,
  isValidSha256,
  confirmPreviewWithGuard,
  invalidateOnOcrRevision,
  evaluateQualityGate,
  dispatchAfterTripleSeal,
  a10RemoveFromStatsRepo,
  a10RestoreBackupIsolatedRepo
} from "../domain/grading/s01-core-guards.js";
import {
  checkCloudHealth,
  uploadOriginalImageToCloud,
  pullCloudManifest,
  callMath2SympyCheck
} from "./suzhi-cloud-sync.js";

let seq = 0;
const nextId = p => `${p}_${Date.now().toString(36)}_${++seq}`;
const VALID_MANUAL_VERDICTS = new Set(Object.values(VERDICT));

export function createGradingService({ repo, scoreService = null, imageRepo = null } = {}) {
  if (!repo) throw new Error("grading-service requires a repo");
  const requestCache = new Map();

  return {
    async createSession({
      paperId, attemptId = null, entry = "topbar", rubricVersion = "r1",
      mode = GRADING_MODE.STANDARD, sub = "general", maxScore = null,
      formalExamKey = null, pageNo = null, itemNo = null
    }) {
      const aid = attemptId || nextId("att");
      const existingAtt = await repo.get("attempts", aid);
      if (!existingAtt) {
        await repo.put("attempts", { attemptId: aid, paperId, entry, sub, formalExamKey, pageNo, itemNo, status: "active", createdAt: new Date().toISOString() });
      }
      const session = {
        ...createSession({ sessionId: nextId("ses"), attemptId: aid, paperId, entry, rubricVersion, mode }),
        sub,
        maxScore,
        formalExamKey,
        pageNo,
        itemNo,
        commitState: "idle"
      };
      await repo.put("sessions", session);
      return session;
    },

    async addImages(sessionId, files = []) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      const res = ingestImages(files);
      const enriched = [];
      for (let idx = 0; idx < res.accepted.length; idx++) {
        const img = res.accepted[idx];
        const src = files[idx] || img;
        const rawPayload = img.rawBytes || src.rawBytes || img.dataUrl || src.dataUrl || "";
        const byteHash = isValidSha256(img.byteHash)
          ? img.byteHash
          : (rawPayload ? await computeSha256HexAsync(rawPayload) : "");
        if (!isValidSha256(byteHash)) {
          throw new Error("MISSING_OR_INVALID_SHA256");
        }
        enriched.push({ ...img, sessionId, byteHash, rawBytesPreserved: true });
      }
      res.accepted = enriched;
      if (imageRepo) {
        for (const img of enriched) {
          await imageRepo.put("originals", img);
        }
      }
      return res;
    },

    guardC1Confirm(store, opts) {
      return confirmPreviewWithGuard(store, opts);
    },

    invalidateOcrRevision(state, opts) {
      return invalidateOnOcrRevision(state, opts);
    },

    dispatchReviewMode(opts = {}) {
      return dispatchAfterTripleSeal({ review_mode: DEFAULT_REVIEW_MODE, ...opts });
    },

    evaluateCaptureQuality(metrics, thresholds) {
      return evaluateQualityGate(metrics, thresholds);
    },

    async a10RemoveFromStats(recordId) {
      return a10RemoveFromStatsRepo(repo, recordId);
    },

    async a10RestoreBackupIsolated(backupPayload) {
      return a10RestoreBackupIsolatedRepo(repo, backupPayload);
    },

    async checkSuzhiCloudHealth(opts) {
      return checkCloudHealth(opts);
    },

    async syncImageToSuzhiCloud(opts) {
      return uploadOriginalImageToCloud(opts);
    },

    async pullSuzhiCloudManifest(opts) {
      return pullCloudManifest(opts);
    },

    async checkMath2SympyReadonly(opts) {
      return callMath2SympyCheck(opts);
    },

    async runAuto(sessionId, { rubric, submissions = {}, cacheKey = null } = {}) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      const typeCheck = validateRubricTypes(rubric);
      if (!typeCheck.ok) return { ok: false, code: "INVALID_RUBRIC_TYPE", errors: typeCheck.errors };

      if (cacheKey && requestCache.has(cacheKey)) {
        return requestCache.get(cacheKey);
      }

      const items = flattenRubricItems(rubric);
      const runItems = items.map(it => judgeItem(it, submissions[it.itemId]));
      const run = createRun({
        runId: nextId("run"),
        sessionId,
        type: "engine",
        rubricVersion: rubric.version || "r1",
        status: RUN_STATUS.DONE,
        items: runItems
      });
      await repo.put("runs", run);

      const scored = scoreSession({
        rubric,
        runItems,
        manualOverrides: ses.manual || [],
        rubricVersion: run.rubricVersion,
        runId: run.runId
      });
      ses.activeRunId = run.runId;
      ses.runIds = [...(ses.runIds || []), run.runId];
      ses.status = scored.unresolved.length ? SESSION_STATUS.NEEDS_REVIEW : SESSION_STATUS.GRADING;
      ses.revision = (ses.revision || 1) + 1;
      ses.updatedAt = new Date().toISOString();
      await repo.put("sessions", ses);

      const out = { runId: run.runId, status: ses.status, scored, unresolved: scored.unresolved };
      if (cacheKey) requestCache.set(cacheKey, out);
      return out;
    },

    async applyManual(sessionId, override, rubric) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      const typeCheck = validateRubricTypes(rubric);
      if (!typeCheck.ok) return { ok: false, code: "INVALID_RUBRIC_TYPE", errors: typeCheck.errors };
      const activeRun = ses.activeRunId ? await repo.get("runs", ses.activeRunId) : null;
      const rubricVersion = rubric?.version || ses.rubricVersion || "r1";
      const runVersion = activeRun ? (activeRun.rubricVersion || ses.rubricVersion || "r1") : rubricVersion;
      if (activeRun && runVersion !== rubricVersion) {
        return {
          ok: false,
          code: "STALE_RUN_RUBRIC_VERSION",
          reason: `当前评分结果基于细则 ${runVersion}，与当前细则 ${rubricVersion} 不一致，请重新运行评分`,
          errors: [`stale_run_rubric_version: ${runVersion} != ${rubricVersion}`],
          activeRunVersion: runVersion,
          rubricVersion
        };
      }
      const stamped = {
        ...override,
        rubricVersion,
        runId: ses.activeRunId || null
      };
      ses.manual = applyManualDomain(ses.manual || [], stamped);
      ses.revision = (ses.revision || 1) + 1;
      ses.updatedAt = new Date().toISOString();
      await repo.put("sessions", ses);

      const scored = scoreSession({
        rubric,
        runItems: activeRun?.items || [],
        manualOverrides: ses.manual,
        rubricVersion: stamped.rubricVersion,
        runId: stamped.runId
      });
      return { session: ses, scored };
    },

    async applyItemManual(sessionId, { itemId, score, verdict = null, reason = "" } = {}, rubric) {
      if (!itemId) throw new Error("applyItemManual requires itemId");
      if (verdict != null && !VALID_MANUAL_VERDICTS.has(verdict)) {
        return { ok: false, code: "INVALID_MANUAL_VERDICT", errors: [`Invalid manual verdict: ${verdict}`] };
      }
      const item = flattenRubricItems(rubric).find(it => it.itemId === itemId);
      if (!item) throw new Error(`Rubric item not found: ${itemId}`);
      const max = Number(item.max) || 0;
      const n = Number(score);
      const sc = Number.isFinite(n) ? Math.max(0, Math.min(n, max)) : 0;
      const resolvedVerdict = verdict || (sc >= max ? VERDICT.MET : sc > 0 ? VERDICT.PARTIAL : VERDICT.NOT_MET);
      const override = createManualOverride({ itemId, stepId: null, score: sc, verdict: resolvedVerdict, reason });
      return this.applyManual(sessionId, override, rubric);
    },

    async finalize(sessionId, { rubric, sub = "general", title = "", formalExamKey = null, allowRevision = false, manualOffline = false, onProject = null } = {}) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      const typeCheck = validateRubricTypes(rubric);
      if (!typeCheck.ok) {
        return { ok: false, code: "INVALID_RUBRIC_TYPE", errors: typeCheck.errors, unresolved: typeCheck.errors.map(reason => ({ reason })) };
      }

      // A1-5 & A2a-FIX: Placeholder or unverified rubric cannot auto-confirm a formal exam score
      if (!manualOffline && rubric?.isPlaceholder) {
        return { ok: false, code: "PLACEHOLDER_RUBRIC_BLOCKED", reason: "缺少真实逐题评分细则，禁止自动确认正式成绩", unresolved: [{ reason: "placeholder_rubric" }] };
      }
      if (!manualOffline && rubric?.status === "needs_review") {
        const allItems = flattenRubricItems(rubric);
        const curRubVer = rubric.version || ses.rubricVersion || "r1";
        const curRunId = ses.activeRunId || null;
        const activeRunNow = ses.activeRunId ? await repo.get("runs", ses.activeRunId) : null;
        const runItemMap = new Map((activeRunNow?.items || []).map(ri => [ri.itemId, ri]));
        const validManuals = filterValidManualOverrides(ses.manual || [], { rubricVersion: curRubVer, runId: curRunId })
          .filter(m => m.verdict && m.verdict !== "uncertain");
        const missingManualItemIds = [];
        for (const it of allItems) {
          if (it.type === "objective") continue;
          const ri = runItemMap.get(it.itemId);
          if (ri?.outcomeKind === "unanswered" && ri?.confirmedUnanswered === true) continue;
          const hasValid = validManuals.some(m => m.itemId === it.itemId);
          if (!hasValid) missingManualItemIds.push(it.itemId);
        }
        if (missingManualItemIds.length > 0) {
          return {
            ok: false,
            code: "UNVERIFIED_RUBRIC_BLOCKED",
            missingManualItemIds,
            reason: `仍有 ${missingManualItemIds.length} 道主观题未完成当前版本的人工复核，禁止确认正式成绩`,
            unresolved: missingManualItemIds.map(itemId => ({ itemId, reason: "subjective_review_required" }))
          };
        }
      }

      const activeRun = ses.activeRunId ? await repo.get("runs", ses.activeRunId) : null;
      const rubricVersion = rubric?.version || ses.rubricVersion || "r1";
      const runVersion = activeRun ? (activeRun.rubricVersion || ses.rubricVersion || "r1") : rubricVersion;
      if (activeRun && runVersion !== rubricVersion) {
        return {
          ok: false,
          code: "STALE_RUN_RUBRIC_VERSION",
          reason: `当前评分结果基于细则 ${runVersion}，与当前细则 ${rubricVersion} 不一致，请重新运行评分`,
          unresolved: [{ reason: "stale_run_rubric_version" }]
        };
      }
      const scored = scoreSession({
        rubric,
        runItems: activeRun?.items || [],
        manualOverrides: ses.manual || [],
        rubricVersion,
        runId: ses.activeRunId || null
      });
      const fin = finalizeDomain(scored);
      if (!fin.ok) return fin;

      const resolvedExamKey = formalExamKey ?? ses.formalExamKey ?? null;
      const scoreType = resolvedExamKey ? SCORE_TYPE.FORMAL_EXAM : SCORE_TYPE.PRACTICE;

      const scoreEntry = {
        scoreId: `sc_${sessionId}`,
        type: scoreType,
        paperId: ses.paperId,
        attemptId: ses.attemptId,
        sessionId: ses.sessionId,
        examKey: resolvedExamKey,
        sub: sub || ses.sub || "general",
        title: title || ses.paperId,
        score: fin.finalScore,
        maxScore: fin.maxTotal,
        confirmed: true,
        source: manualOffline ? "manual_offline" : "grading_engine"
      };

      // A1-4: Persist version-fixed recovery payload BEFORE writing score
      ses.commitState = "pending_score";
      ses.pendingCommit = {
        version: 1,
        scoreEntry,
        finalScore: fin.finalScore,
        maxTotal: fin.maxTotal,
        rubricVersion: rubric?.version || ses.rubricVersion || "r1"
      };
      ses.updatedAt = new Date().toISOString();
      await repo.put("sessions", ses);

      let scoreRec = null;
      if (scoreService) {
        try {
          scoreRec = await scoreService.record(scoreEntry, { allowRevision });
          if (scoreRec && scoreRec.conflict) {
            ses.commitState = "conflict";
            ses.updatedAt = new Date().toISOString();
            await repo.put("sessions", ses);
            return { ok: false, code: "CONFIRMED_SCORE_CONFLICT", conflict: true, conflictRecord: scoreRec.conflictRecord, existing: scoreRec.existing };
          }
        } catch (err) {
          ses.commitState = "failed_score";
          ses.lastError = String(err?.message || err);
          ses.updatedAt = new Date().toISOString();
          await repo.put("sessions", ses);
          throw err;
        }
      }

      ses.status = SESSION_STATUS.CONFIRMED;
      ses.commitState = "committed";
      ses.scoreId = scoreRec?.scoreId || `sc_${sessionId}`;
      ses.formalExamKey = resolvedExamKey;
      ses.revision = (ses.revision || 1) + 1;
      ses.updatedAt = new Date().toISOString();
      if (typeof onProject === "function") {
        try {
          await onProject({ session: ses, scoreRecord: scoreRec, finalScore: fin.finalScore, maxTotal: fin.maxTotal });
          ses.projectionState = "synced";
          delete ses.pendingCommit;
        } catch (projErr) {
          ses.projectionState = "pending_projection";
          ses.lastError = String(projErr?.message || projErr);
        }
      } else {
        delete ses.pendingCommit;
      }
      await repo.put("sessions", ses);
      return { ...fin, scoreRecord: scoreRec, scoreType, formalExamKey: resolvedExamKey, commitState: ses.commitState };
    },

    // A1-4: Restart-safe idempotent recovery using persisted pendingCommit (never auto-resolves conflicts)
    async recoverPendingCommits({ onProject = null } = {}) {
      const all = await repo.getAll("sessions");
      const summary = { recovered: [], conflicts: [], failed: [] };
      for (const ses of all) {
        const needsScore = ses.commitState === "pending_score" || ses.commitState === "failed_score";
        const needsProj = ses.commitState === "committed" && ses.projectionState === "pending_projection";
        if (!needsScore && !needsProj) continue;
        const pc = ses.pendingCommit;
        if (!pc?.scoreEntry) {
          summary.failed.push({ sessionId: ses.sessionId, reason: "missing_pending_commit_payload" });
          continue;
        }
        try {
          let scoreRec = null;
          if (needsScore && scoreService) {
            scoreRec = await scoreService.record(pc.scoreEntry, { allowRevision: false });
            if (scoreRec && scoreRec.conflict) {
              ses.commitState = "conflict";
              ses.updatedAt = new Date().toISOString();
              await repo.put("sessions", ses);
              summary.conflicts.push({ sessionId: ses.sessionId, conflictRecord: scoreRec.conflictRecord });
              continue;
            }
            ses.status = SESSION_STATUS.CONFIRMED;
            ses.commitState = "committed";
            ses.scoreId = scoreRec?.scoreId || pc.scoreEntry.scoreId;
            ses.revision = (ses.revision || 1) + 1;
          }
          if (typeof onProject === "function" && (needsProj || needsScore)) {
            await onProject({ session: ses, scoreRecord: scoreRec, finalScore: pc.finalScore, maxTotal: pc.maxTotal });
            ses.projectionState = "synced";
          } else if (needsProj) {
            ses.projectionState = "pending_projection";
            await repo.put("sessions", ses);
            summary.failed.push({ sessionId: ses.sessionId, reason: "no_projection_handler" });
            continue;
          }
          delete ses.pendingCommit;
          ses.updatedAt = new Date().toISOString();
          await repo.put("sessions", ses);
          summary.recovered.push(ses.sessionId);
        } catch (err) {
          ses.commitState = needsScore ? "failed_score" : ses.commitState;
          ses.lastError = String(err?.message || err);
          ses.updatedAt = new Date().toISOString();
          await repo.put("sessions", ses);
          summary.failed.push({ sessionId: ses.sessionId, reason: ses.lastError });
        }
      }
      return summary;
    },

    async runOcr(sessionId, { images = [], llmClient = null, cfg = null } = {}) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      if (!images.length) return { ok: false, status: "missing_images", code: "IMAGE_MISSING" };
      if (!llmClient || !cfg?.apiUrl || !cfg?.apiKey) {
        return { ok: false, status: "manual_fallback", code: "NO_VISION_CONFIG", reason: "未配置视觉模型，支持直接人工录入作答文本" };
      }
      const prompt = [
        "请逐题转录答卷图片中的手写内容（数学公式、积分、矩阵、844波形/框图/频谱、英文/政治作答）。",
        "严格禁止将学生实际写错的答案自动改成正确答案！无法辨认的符号或图形必须标记 uncertain: true。",
        '仅输出 JSON：{"items":[{"itemId":"题号或步骤ID","rawText":"原始转录","uncertain":false,"uncertainRegions":[]}]}'
      ].join("\n");
      // S01: removed 6-image hard truncation cap to support arbitrary multi-page capture
      const content = [{ type: "text", text: prompt }, ...images.filter(i => i.dataUrl).map(i => ({ type: "image_url", image_url: { url: i.dataUrl } }))];
      const res = await llmClient.chat({ apiUrl: cfg.apiUrl, apiKey: cfg.apiKey, model: cfg.visionModel || cfg.model, messages: [{ role: "user", content }] });
      if (!res?.ok) {
        ses.ocr = { ...(ses.ocr || {}), status: "ocr_failed", error: res?.error || "OCR_FAILED", updatedAt: new Date().toISOString() };
        await repo.put("sessions", ses);
        return { ok: false, status: "ocr_failed", code: "OCR_FAILED", error: res?.error || "OCR_FAILED" };
      }
      let parsed = null;
      try { parsed = typeof res.content === "string" ? JSON.parse(res.content) : res.content; } catch { parsed = null; }
      if (!parsed || !Array.isArray(parsed.items)) {
        ses.ocr = { ...(ses.ocr || {}), status: "ocr_failed", error: "OCR_INVALID_JSON", updatedAt: new Date().toISOString() };
        await repo.put("sessions", ses);
        return { ok: false, status: "ocr_failed", code: "OCR_INVALID_JSON" };
      }
      const hasUncertain = parsed.items.some(x => x.uncertain);
      const ocrRec = {
        ocrId: nextId("ocr"),
        sessionId,
        status: hasUncertain ? "uncertain" : "done",
        originalItems: parsed.items,
        revisedItems: Object.fromEntries(parsed.items.map(x => [x.itemId, String(x.rawText || "")])),
        revisions: [],
        createdAt: new Date().toISOString()
      };
      if (imageRepo) {
        try { await imageRepo.put("ocr", ocrRec); } catch { /* optional store */ }
      }
      ses.ocr = ocrRec;
      ses.updatedAt = new Date().toISOString();
      await repo.put("sessions", ses);
      return { ok: true, status: ocrRec.status, ocr: ocrRec };
    },

    async saveOcrRevision(sessionId, { targetKey, before = "", after = "" } = {}) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      const ocr = ses.ocr || { ocrId: nextId("ocr"), sessionId, status: "manual", originalItems: [], revisedItems: {}, revisions: [] };
      ocr.revisions = [...(ocr.revisions || []), { targetKey, before: String(before), after: String(after), at: new Date().toISOString() }];
      ocr.revisedItems = { ...(ocr.revisedItems || {}), [targetKey]: String(after) };
      ses.ocr = ocr;
      // Modifying evidence invalidates previous run & manual approvals
      ses.activeRunId = null;
      ses.scoreStale = true;
      ses.status = SESSION_STATUS.NEEDS_REVIEW;
      ses.revision = (ses.revision || 1) + 1;
      ses.updatedAt = new Date().toISOString();
      await repo.put("sessions", ses);
      return { ok: true, ocr, scoreStale: true };
    },

    async runAiStructured(sessionId, { rubric, llmClient = null, cfg = null, ocrEvidence = {} } = {}) {
      const ses = await repo.get("sessions", sessionId);
      if (!ses) throw new Error(`Session not found: ${sessionId}`);
      const typeCheck = validateRubricTypes(rubric);
      if (!typeCheck.ok) return { ok: false, code: "INVALID_RUBRIC_TYPE", errors: typeCheck.errors };
      if (!llmClient || !cfg?.apiUrl || !cfg?.apiKey) {
        return { ok: false, code: "NO_AI_CONFIG", reason: "未配置 AI 接口，请使用确定性规则或人工复核" };
      }
      const prompt = JSON.stringify({
        schema: "kaoyan28.grading.v1",
        instruction: "仅返回严格符合 kaoyan28.grading.v1 的 JSON，严禁包含 total/max/score/finalScore 字段；缺少步骤细则的主观题标记 uncertain。",
        paperId: rubric.paperId,
        items: flattenRubricItems(rubric).map(i => ({ itemId: i.itemId, no: i.no, type: i.type, stepIds: (i.steps || []).map(s => s.stepId) })),
        evidence: ocrEvidence
      });
      const llmRes = await llmClient.chat({ apiUrl: cfg.apiUrl, apiKey: cfg.apiKey, model: cfg.model, messages: [{ role: "user", content: prompt }] });
      if (!llmRes?.ok) {
        return { ok: false, code: "AI_REQUEST_FAILED", error: llmRes?.error || "AI_REQUEST_FAILED" };
      }
      const validated = validateAiGradingResponse(llmRes.content, rubric);
      if (!validated.ok) {
        const failedRun = createRun({ runId: nextId("run"), sessionId, type: "ai_structured", rubricVersion: rubric.version || "r1", status: RUN_STATUS.FAILED, items: [] });
        await repo.put("runs", failedRun);
        return { ok: false, code: OUTCOME_KIND.AI_INVALID, errors: validated.errors, unresolved: validated.unresolved };
      }
      const run = createRun({
        runId: nextId("run"),
        sessionId,
        type: "ai_structured",
        rubricVersion: rubric.version || "r1",
        status: RUN_STATUS.DONE,
        items: validated.items
      });
      await repo.put("runs", run);
      const scored = scoreSession({
        rubric,
        runItems: validated.items,
        manualOverrides: ses.manual || [],
        rubricVersion: run.rubricVersion,
        runId: run.runId
      });
      ses.activeRunId = run.runId;
      ses.scoreStale = false;
      ses.runIds = [...(ses.runIds || []), run.runId];
      ses.status = scored.unresolved.length ? SESSION_STATUS.NEEDS_REVIEW : SESSION_STATUS.GRADING;
      ses.revision = (ses.revision || 1) + 1;
      ses.updatedAt = new Date().toISOString();
      await repo.put("sessions", ses);
      return { ok: true, runId: run.runId, status: ses.status, scored, unresolved: scored.unresolved };
    },

    getSession: sessionId => repo.get("sessions", sessionId),
    listSessions: async (filter = {}) => {
      const all = await repo.getAll("sessions");
      return all.filter(s => (!filter.paperId || s.paperId === filter.paperId) && (!filter.status || s.status === filter.status));
    }
  };
}
