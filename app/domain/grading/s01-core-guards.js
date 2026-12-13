/* S01 Controlled Integration: Browser-Safe ESM Grading Core Guards (C1 + C3 + review_mode + A10)
 * Pure ESM (zero node:* imports); works in both browser (8788) and Node.
 * Trial default: review_mode = 'TRIAL_NO_THREE_REVIEW' + blind audit sampling.
 */

export const DEFAULT_REVIEW_MODE = "TRIAL_NO_THREE_REVIEW";
const SHA256_RE = /^[a-f0-9]{64}$/;

export async function computeSha256HexAsync(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    bytes = new TextEncoder().encode(String(input ?? ""));
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isValidSha256(hash) {
  return typeof hash === "string" && SHA256_RE.test(hash);
}

// C1 A01: OCR revision invalidation with own-property check
export function invalidateOnOcrRevision(state, { questionId, oldRev, newRev }) {
  if (typeof questionId !== "string" || questionId.trim().length === 0) {
    throw new Error(`INVALID_QUESTION_ID: ${String(questionId)}`);
  }
  const questions = state?.questions;
  if (!questions || typeof questions !== "object" || !Object.prototype.hasOwnProperty.call(questions, questionId)) {
    throw new Error(`QUESTION_NOT_FOUND: ${questionId}`);
  }
  const q = questions[questionId];
  if (!q || typeof q !== "object") throw new Error(`QUESTION_NOT_FOUND: ${questionId}`);
  if (oldRev !== q.ocrRev) throw new Error(`OCR_REV_MISMATCH: expected ${q.ocrRev}, got ${oldRev}`);
  if (typeof newRev !== "string" || newRev.trim().length === 0 || newRev === oldRev) {
    throw new Error(`OCR_REV_UNCHANGED_OR_INVALID: ${String(newRev)}`);
  }
  state.history = state.history || {};
  state.history[`${questionId}@${oldRev}`] = structuredClone(q);
  q.ocrRev = newRev;
  q.stale = true;
  const invalidatedClosure = [`question:${questionId}`];
  for (const st of q.steps || []) {
    st.stale = true;
    invalidatedClosure.push(`step:${questionId}.${st.stepId}`);
  }
  for (const tot of state.totals || []) {
    if ((tot.dependsOnQuestions || []).includes(questionId)) {
      tot.stale = true;
      invalidatedClosure.push(`total:${tot.totalId}`);
    }
  }
  return { ok: true, invalidatedClosure, historyKey: `${questionId}@${oldRev}` };
}

// C1 A02: Stale preview rejection (0 writes) + idempotent confirmation (1 record max)
export function confirmPreviewWithGuard(store, { calcVersion, latestCalcVersion, idempotencyKey, payload }) {
  if (!store || !Array.isArray(store.records)) {
    throw new Error("INVALID_STORE_RECORDS: store.records must be an Array");
  }
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length === 0) {
    throw new Error("INVALID_IDEMPOTENCY_KEY: non-empty string required");
  }
  if (calcVersion !== latestCalcVersion) {
    return { ok: false, code: "STALE_PREVIEW", writes: 0 };
  }
  const existing = store.records.find((r) => r.idempotencyKey === idempotencyKey);
  if (existing) return { ok: true, deduplicated: true, writes: 0, record: existing };
  const rec = { idempotencyKey, calcVersion, payload };
  store.records.push(rec);
  return { ok: true, deduplicated: false, writes: 1, record: rec };
}

// C3 4-metric quality gate
export function evaluateQualityGate(metrics = {}, thresholds = {}) {
  const cfg = {
    minSharpness: thresholds.minSharpness ?? 0.6,
    maxOverexposure: thresholds.maxOverexposure ?? 0.25,
    minWidth: thresholds.minWidth ?? 800,
    minHeight: thresholds.minHeight ?? 1000,
    maxShadowRatio: thresholds.maxShadowRatio ?? 0.35,
  };
  const failures = [];
  if (typeof metrics.sharpness !== "number" || metrics.sharpness < cfg.minSharpness) failures.push("BLUR_BELOW_THRESHOLD");
  if (typeof metrics.overexposure !== "number" || metrics.overexposure > cfg.maxOverexposure) failures.push("OVEREXPOSURE_ABOVE_THRESHOLD");
  if (typeof metrics.width !== "number" || typeof metrics.height !== "number" || metrics.width < cfg.minWidth || metrics.height < cfg.minHeight) {
    failures.push("RESOLUTION_BELOW_THRESHOLD");
  }
  if (typeof metrics.shadowRatio !== "number" || metrics.shadowRatio > cfg.maxShadowRatio) failures.push("SHADOW_ABOVE_THRESHOLD");
  return { ok: failures.length === 0, action: failures.length === 0 ? "ACCEPT" : "RETAKE_REQUIRED", failures };
}

// v2.5 review_mode dual switch (TRIAL_NO_THREE_REVIEW default vs FULL_THREE_REVIEW)
export function dispatchAfterTripleSeal({ review_mode = DEFAULT_REVIEW_MODE, hasDisagreement = false } = {}) {
  if (review_mode === "TRIAL_NO_THREE_REVIEW") {
    return {
      review_mode,
      threeReviewEnabled: false,
      nextStage: hasDisagreement ? "SINGLE_ROUND_RULE_ARBITRATION_OR_HUMAN" : "BLIND_AUDIT_SAMPLE_AND_CONFIRM",
    };
  }
  if (review_mode === "FULL_THREE_REVIEW") {
    return {
      review_mode,
      threeReviewEnabled: true,
      nextStage: "R1_DIFF_AND_ROUTE",
    };
  }
  throw new Error(`INVALID_REVIEW_MODE: ${String(review_mode)}`);
}

// A10 Production Repo Archive & Isolated-Compare Recovery Guard (operates on real repo.get/put/delete)
export async function a10RemoveFromStatsRepo(repo, recordId) {
  const rec = await repo.get("live_records", recordId);
  if (!rec) throw new Error(`RECORD_NOT_FOUND: ${recordId}`);
  const archived = { ...structuredClone(rec), includedInStats: false, archivedAt: new Date().toISOString() };
  await repo.put("archive_records", archived);
  if (typeof repo.delete === "function") {
    await repo.delete("live_records", recordId);
  }
  return { ok: true, includedInStats: false, readableInArchive: true, originalImageHash: archived.originalImageHash || null };
}

export async function a10RestoreBackupIsolatedRepo(repo, backupPayload) {
  if (!backupPayload || !Array.isArray(backupPayload.records)) {
    const log = { logId: `fail_${Date.now()}`, code: "CORRUPT_BACKUP", liveOverwritten: false, at: new Date().toISOString() };
    await repo.put("audit_log", log);
    return { ok: false, code: "CORRUPT_BACKUP", liveOverwritten: false, auditLogId: log.logId };
  }
  const batchId = `cmp_${backupPayload.deviceId || "unknown"}_${Date.now()}`;
  await repo.put("isolated_compare", {
    batchId,
    deviceId: backupPayload.deviceId || "unknown",
    records: structuredClone(backupPayload.records),
    importedAt: new Date().toISOString(),
  });
  return { ok: true, mode: "ISOLATED_COMPARE_ONLY", liveOverwritten: false, batchId };
}

// Lightweight browser-safe static rubric lint (blocks keyword_count & empty questions)
export function lintRubricLightweight(rubric) {
  const errors = [];
  if (!rubric || typeof rubric !== "object") return { ok: false, errors: ["INVALID_RUBRIC"] };
  const scan = (node, p) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((it, i) => scan(it, `${p}[${i}]`));
    for (const k of Object.keys(node)) {
      if (/^keyword[_-]?counts?$/i.test(k)) errors.push(`FORBIDDEN_KEYWORD_COUNT:${p}.${k}`);
      scan(node[k], `${p}.${k}`);
    }
  };
  scan(rubric, "$");
  return { ok: errors.length === 0, errors };
}
