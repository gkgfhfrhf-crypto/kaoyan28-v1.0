/* Front-loaded rubric service (UNIFY-A2a): decode real vault papers, build per-item rubrics, and audit 190-paper coverage. */
import { parseRubric, validateRubric } from "../domain/grading/rubric.js";
import { lintRubricLightweight } from "../domain/grading/s01-core-guards.js";

export function lintResolvedRubric(rubric) {
  return lintRubricLightweight(rubric);
}

export function decodeSealedEntry(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    if (typeof Buffer !== "undefined") {
      return JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    }
    const bin = atob(raw);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder("utf-8").decode(bytes));
  } catch {
    return null;
  }
}

function stripHtml(html) {
  return String(html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function inferItemTypeAndExpected(it) {
  const qPlain = stripHtml(it.q);
  const aPlain = stripHtml(it.a);
  const isChoice = /[（(]\s*[　 ]*\s*[）)]/.test(qPlain) && /\bA\./.test(qPlain) && /\bB\./.test(qPlain);
  if (isChoice) {
    const m = aPlain.match(/答案[：:]\s*([A-D]{1,4})/i);
    if (m) return { type: "objective", expected: m[1].toUpperCase() };
  }
  const ansShort = aPlain.replace(/^答案[：:]\s*/, "").split(/解析[（(：:]/)[0].trim();
  return { type: "step", expected: ansShort || aPlain || null };
}

export function resolvePaperRubric({ paperId, paperMeta = {}, sealedRaw = null } = {}) {
  const pType = paperMeta?.canonicalType || paperMeta?.paperType || paperMeta?.paper_type || "";
  if (pType === "real_shell" || paperMeta?.isShell || paperMeta?.hasPaperFace === false) {
    return {
      ok: false,
      kind: "real_shell",
      hasPaperFace: false,
      hasAnswer: false,
      canAutoGrade: false,
      canConfirm: false,
      rubric: null,
      reason: "仅登记训练计划占位（real_shell），无实际题面与答案，请先导入实际资料"
    };
  }

  const decoded = decodeSealedEntry(sealedRaw);
  if (Array.isArray(decoded?.sections) && decoded.sections.length > 0) {
    let allHaveAns = true;
    let allHavePts = true;
    let hasUnverifiedSubjective = false;
    let sumPts = 0;
    const sections = decoded.sections.map((sec, si) => ({
      sectionId: `sec_${si + 1}`,
      title: sec.title || sec.name || `第 ${si + 1} 部分`,
      items: (sec.items || []).map((it, ii) => {
        const pts = Number(it.pts ?? it.score ?? it.max ?? 0);
        if (!(pts > 0)) allHavePts = false;
        sumPts += pts > 0 ? pts : 0;
        const aRaw = it.a != null ? String(it.a).trim() : "";
        if (!aRaw) allHaveAns = false;
        const { type, expected } = inferItemTypeAndExpected(it);
        if (type !== "objective") hasUnverifiedSubjective = true;
        return {
          itemId: `${paperId}__q_${si + 1}_${ii + 1}`,
          no: String(it.no ?? ii + 1),
          type,
          max: pts,
          expected,
          questionText: stripHtml(it.q),
          answerSource: "vault_reference_solution"
        };
      })
    }));

    const expectedTotal = Number(paperMeta?.totalScore) > 0 ? Number(paperMeta.totalScore) : sumPts;
    const totalMatches = sumPts > 0 && sumPts === expectedTotal;
    const structureComplete = allHaveAns && allHavePts && totalMatches;
    // Honest governance: subjective items without real per-step rubrics MUST stay needs_review
    const status = structureComplete && !hasUnverifiedSubjective ? "validated" : "needs_review";
    const rubric = {
      ...parseRubric({
        rubricId: `rub_vault_${paperId}_v1`,
        paperId,
        version: "r1",
        totalScore: sumPts,
        source: "reference_solution",
        status,
        sections
      }),
      generatedBy: "vault_decoder",
      sourceVersion: decoded.code || "vault_v1",
      hasUnverifiedSubjective,
      isPlaceholder: false
    };
    const check = validateRubric(rubric);
    return {
      ok: check.ok && structureComplete,
      kind: "structured",
      hasPaperFace: true,
      hasAnswer: allHaveAns,
      structureComplete,
      hasUnverifiedSubjective,
      canAutoGrade: check.ok,
      canConfirm: check.ok && status === "validated",
      rubric,
      validation: check,
      reason: status === "validated"
        ? null
        : (hasUnverifiedSubjective
          ? "已载入参考解析（客观题可自动判分；主观题缺少真实逐步细则，须人工复核，禁止直接确认正式自动成绩）"
          : "细则缺少部分答案或分值未对齐，保持待核对状态")
    };
  }

  return {
    ok: false,
    kind: "pdf_unparsed",
    hasPaperFace: true,
    hasAnswer: false,
    hasSolutionPdf: Boolean(paperMeta?.solutionPdf || paperMeta?.pdf),
    canAutoGrade: false,
    canConfirm: false,
    rubric: null,
    reason: "PDF/图片试卷尚未解析为逐题结构化细则，请先人工核对或补充评分细则（禁止伪造占位细则）"
  };
}

export function computeCatalogRubricCoverage(catalog = [], sealedMap = {}) {
  const stats = { total: catalog.length, structuredValidated: 0, structuredNeedsReview: 0, pdfUnparsed: 0, realShell: 0 };
  for (const p of catalog) {
    const res = resolvePaperRubric({ paperId: p.paperId, paperMeta: p, sealedRaw: sealedMap[p.paperId] || null });
    if (res.kind === "real_shell") stats.realShell++;
    else if (res.kind === "structured") {
      if (res.canConfirm) stats.structuredValidated++;
      else stats.structuredNeedsReview++;
    } else stats.pdfUnparsed++;
  }
  return stats;
}

export function createRubricService({ repo = null } = {}) {
  return {
    decodeSealedEntry,
    resolvePaperRubric,
    computeCatalogRubricCoverage,

    async getOrGenerate(paperId, sealedPaper = null, paperMeta = {}) {
      if (repo) {
        const all = await repo.getAll("rubrics");
        const hit = all.find(r => r.paperId === paperId);
        if (hit) return hit;
      }
      if (sealedPaper) {
        const res = resolvePaperRubric({ paperId, paperMeta, sealedRaw: sealedPaper });
        return res.rubric || null;
      }
      return null;
    },

    validate(rubric) {
      return validateRubric(rubric);
    },

    async save(rubric) {
      const check = validateRubric(rubric);
      if (!check.ok) throw new Error(`Invalid rubric: ${check.errors.join("; ")}`);
      if (repo) await repo.put("rubrics", rubric);
      return rubric;
    }
  };
}
