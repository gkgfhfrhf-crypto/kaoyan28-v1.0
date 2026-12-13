/* 溯知 · 阅卷研习中心（溯其所失，知其所以）
 * 复用全屏倒计时背景渐变与动态粒子引擎，统一接入阶段 0-9 已验收评分、档案与同步内核。
 */
import { showToast } from "../core/modal.js";
import { mountFsBgParticles } from "../core/effects.js";
import { lsGet, lsSet } from "../core/storage.js";
import { downloadText, esc, uid } from "../core/utils.js";
import { archiveService, buildRuntimeCatalog, gradingService, llmAdapter, scoreService, settingsService, syncService } from "../core/services.js";
import { flattenRubricItems, parseRubric } from "../domain/grading/rubric.js";
import { createManualOverride, GRADING_MODE, VERDICT } from "../domain/grading/types.js";
import { DELETE_SCOPE } from "../domain/archive/manifest.js";
import { ensureVaultSealed, loadBuiltinPracticeIndex } from "../core/data-loader.js";
import { resolvePaperRubric } from "../services/rubric-service.js";
import { buildReportJson, buildReportMarkdown, buildReportTxt, buildZipBlob, openReportPrintPdf, sha256Bytes, STATUS_ZH, VERDICT_ZH, writeExternalDirAndVerify } from "../ui/suzhi-export.js";
import { openCloudSyncSettingsModal } from "../ui/suzhi-cloud-sync-ui.js";
import { loadCloudSyncConfig, uploadOriginalImageToCloud } from "../services/suzhi-cloud-sync.js";

const DRAFT_KEY = "kaoyan28_suzhi_draft_v1";
const MISTAKES_KEY = "kaoyan28_mistakes_v1";

const SUBJECT_PRESETS = {
  math: { label: "数学二", standard: "方法、公式、计算过程、定义域、步骤分、错误延续及最终答案" },
  sig: { label: "844 信号与系统", standard: "依据吴大正《信号与线性系统分析》第5版，覆盖 ROC、变换、系统性质、波形、频谱、单位与推导" },
  eng: { label: "英语二", standard: "阅读客观题、翻译准确性、作文内容、结构、语法与表达" },
  pol: { label: "政治", standard: "理论准确性、采分点、材料结合与答题逻辑" },
  gen: { label: "通用科目", standard: "依据固定评分细则逐项核分" }
};

const DEMO_INTEGRAL_RUBRIC = parseRubric({
  rubricId: "rub_demo_integral_xex",
  paperId: "demo__integral_xex",
  version: "r1",
  totalScore: 10,
  source: "manual",
  status: "validated",
  sections: [{
    sectionId: "sec_1",
    title: "演示样题：∫xeˣdx（隔离演示，不计入正式统计）",
    items: [{
      itemId: "q_int",
      no: "1",
      type: "step",
      max: 10,
      steps: [
        { stepId: "method", label: "方法选择（IBP）", type: "objective", expected: "IBP", max: 2 },
        { stepId: "formula", label: "分部积分公式（u*v - I）", type: "math", expected: "u*v - I", max: 2 },
        { stepId: "calc", label: "计算过程（x*e^x - e^x）", type: "math", expected: "x*e^x - e^x", max: 3 },
        { stepId: "simplify", label: "化简（(x-1)e^x）", type: "math", expected: "(x - 1)e^x", max: 1 },
        { stepId: "final", label: "最终答案（含+C）", type: "math", expected: "(x - 1)e^x + C", requireConstant: true, max: 2 }
      ]
    }]
  }]
});

function buildPaperRubric(paper, fallbackMax = 100) {
  if (!paper) return null;
  if (paper.paperId === "demo__integral_xex") return DEMO_INTEGRAL_RUBRIC;
  const max = Number(paper.totalScore) > 0 ? Number(paper.totalScore) : fallbackMax;
  const parsed = parseRubric({
    rubricId: `rub_${paper.paperId}`,
    paperId: paper.paperId,
    version: "r1",
    totalScore: max,
    source: "manual",
    status: "validated",
    sections: [{
      sectionId: "sec_overall",
      title: paper.displayTitle || paper.paperId,
      items: [{
        itemId: "q_overall",
        no: "1",
        type: "step",
        max,
        steps: [{ stepId: "overall", label: "核心步骤与最终得分", type: "text", expected: "", max }]
      }]
    }]
  });
  return { ...parsed, isPlaceholder: true };
}

export function buildMobileCameraUploadConfig({ channel = "student_answer", taskId = "" } = {}) {
  return {
    taskId,
    channel,
    primaryInput: { accept: "image/*", capture: "environment", multiple: true, label: "拍照上传（直唤相机）" },
    fallbackInput: { accept: "image/*", multiple: true, label: "从相册选择（备选）" },
    features: { preview: true, multiPageReorder: true, retakeSupported: true, qualityGatePrompt: true, preserveOriginalHash: true, maxPagesCap: null }
  };
}

async function readImageFileMeta(file, pageNo) {
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ""));
    fr.onerror = () => reject(fr.error || new Error("read_failed"));
    fr.readAsDataURL(file);
  });
  let byteHash = "";
  try {
    if (file && typeof file.arrayBuffer === "function") {
      const buf = new Uint8Array(await file.arrayBuffer());
      byteHash = await sha256Bytes(buf);
    }
  } catch { /* fallback */ }
  let width = 0, height = 0;
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = dataUrl;
    });
    width = img.naturalWidth || 0;
    height = img.naturalHeight || 0;
  } catch { /* fallback */ }
  return { id: uid("img"), name: file.name, type: file.type || "image/jpeg", size: file.size, width, height, pageNo, rotation: 0, cropped: false, dataUrl, byteHash, rawBytesPreserved: true };
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function openGradingCenterModal({
  initialTab = "single", presetPaperId = "", practiceItems = [],
  entry = "topbar", sub: initSub = null, maxScore: initMax = null,
  formalExamKey = null, pageNo = null, itemNo = null,
  presetTitle = "", presetImages = null, onScoreConfirmed = null
} = {}) {
  let catalog = buildRuntimeCatalog(practiceItems);
  const resolveDisplayTitle = pid => {
    if (pid === "demo__integral_xex") return "演示样题 · 分部积分 ∫xeˣdx";
    if (String(pid).startsWith("single__")) {
      const code = String(pid).slice(8);
      return `${SUBJECT_PRESETS[code]?.label || "通用"} · 随题批阅`;
    }
    return catalog.find(p => p.paperId === pid)?.displayTitle || "自定义试卷";
  };
  if (!practiceItems.length) {
    loadBuiltinPracticeIndex().then(items => {
      if (Array.isArray(items) && items.length) {
        catalog = buildRuntimeCatalog(items);
        if (activeTab === "exam") renderGradingTab();
      }
    }).catch(() => {});
  }
  const tabMap = { grade: "single", single: "single", exam: "exam", ocr: "ocr", history: "history", ai: "ai" };
  let activeTab = tabMap[initialTab] || "single";
  let isPaper = false;
  let particlesOff = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches || false;

  // State
  const draft = lsGet(DRAFT_KEY, {});
  let sub = draft.sub || "math";
  let mode = GRADING_MODE.STANDARD;
  let detailLevel = "standard";
  let isDemoMode = false;
  let selectedPaperId = presetPaperId || (catalog[0]?.paperId || "");
  let questionText = draft.questionText || "";
  let referenceText = draft.referenceText || "";
  let customMaxScore = Number(draft.customMaxScore) || 10;
  let activeSession = null;
  let lastRunResult = null;
  let scoreStale = false;
  let uploadedFiles = Array.isArray(presetImages) ? [...presetImages] : [];
  let imageWarnings = [];
  let ocrOriginal = {};
  let ocrRevisions = [];
  let manualOverridesLog = [];
  let selectedReportSessionId = "";
  let stepInputs = {
    method: "IBP",
    formula: "u*v - I",
    calc: "x*e^x - e^x",
    simplify: "(x - 1)e^x",
    final: "(x + 1)e^x + C",
    overall: ""
  };

  let ov = document.getElementById("suzhiOverlay");
  if (ov) ov.remove();
  ov = document.createElement("div");
  ov.id = "suzhiOverlay";
  ov.className = "suzhi-overlay";
  if (particlesOff) ov.dataset.particlesOff = "1";
  ov.innerHTML = `
    <div class="suzhi-shell">
      <header class="suzhi-header">
        <div>
          <div class="suzhi-brand-title">溯知 · 阅卷研习中心</div>
          <div class="suzhi-brand-sub">溯其所失，知其所以</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button type="button" class="btn sm" id="btnSzCloudSync">☁️ 云同步设置</button>
          <button type="button" class="btn sm" id="btnSzPaper">📄 浅色纸张</button>
          <button type="button" class="btn sm" id="btnSzParticles">${particlesOff ? "✨ 开启粒子" : "✨ 关闭粒子"}</button>
          <button type="button" class="btn sm" id="btnSzClose">退出溯知</button>
        </div>
      </header>
      <nav class="pill-tabs" id="szTabs">
        <button type="button" class="pill-tab" data-sztab="single">随题批阅</button>
        <button type="button" class="pill-tab" data-sztab="exam">整卷研评</button>
        <button type="button" class="pill-tab" data-sztab="ocr">识别校对</button>
        <button type="button" class="pill-tab" data-sztab="history">阅卷档案 · 辨误研思</button>
        <button type="button" class="pill-tab" data-sztab="ai">接口配置</button>
      </nav>
      <main class="suzhi-main" id="szBody"></main>
    </div>
  `;
  document.body.appendChild(ov);
  mountFsBgParticles(ov);

  const body = ov.querySelector("#szBody");
  const tabs = ov.querySelectorAll("[data-sztab]");

  const prevActiveModeBtn = document.querySelector('.mode-switch .mode-btn.is-active:not(#btnTopSuzhi)') || document.querySelector('.mode-switch .mode-btn[data-mode="checkin"]');
  document.querySelectorAll(".mode-switch .mode-btn").forEach(b => b.classList.toggle("is-active", b.id === "btnTopSuzhi"));

  const closeOverlay = () => {
    ov.classList.add("hidden");
    ov.remove();
    document.removeEventListener("keydown", onEsc);
    document.querySelectorAll(".mode-switch .mode-btn").forEach(b => b.classList.toggle("is-active", b === prevActiveModeBtn));
  };
  const onEsc = e => { if (e.key === "Escape") closeOverlay(); };
  document.addEventListener("keydown", onEsc);

  ov.querySelector("#btnSzClose").addEventListener("click", closeOverlay);
  ov.querySelector("#btnSzCloudSync")?.addEventListener("click", () => openCloudSyncSettingsModal({ onStatus: () => showToast("云同步配置已保存") }));
  ov.querySelector("#btnSzPaper").addEventListener("click", e => {
    isPaper = !isPaper;
    ov.classList.toggle("is-paper", isPaper);
    e.currentTarget.textContent = isPaper ? "🌌 深邃星海" : "📄 浅色纸张";
  });
  ov.querySelector("#btnSzParticles").addEventListener("click", e => {
    particlesOff = !particlesOff;
    ov.dataset.particlesOff = particlesOff ? "1" : "0";
    const cv = ov.querySelector(".fs-particles-canvas");
    if (cv) cv.style.display = particlesOff ? "none" : "";
    e.currentTarget.textContent = particlesOff ? "✨ 开启粒子" : "✨ 关闭粒子";
  });

  let examRubricResolution = null;
  let itemInputs = {};
  const loadSelectedExamRubric = async () => {
    const p = catalog.find(x => x.paperId === selectedPaperId);
    if (!p) { examRubricResolution = null; return null; }
    try { await ensureVaultSealed(); } catch { /* offline fallback */ }
    const sealedMap = (typeof window !== "undefined" && window.__EXAM_VAULT_SEALED__) || {};
    examRubricResolution = resolvePaperRubric({ paperId: p.paperId, paperMeta: p, sealedRaw: sealedMap[p.paperId] || null });
    return examRubricResolution;
  };

  const getCurrentRubric = () => {
    if (activeTab === "exam") {
      return examRubricResolution?.rubric || null;
    }
    if (isDemoMode) return DEMO_INTEGRAL_RUBRIC;
    const itemType = sub === "math" ? "math" : "text";
    return parseRubric({
      rubricId: `rub_single_${sub}`,
      paperId: `single__${sub}`,
      version: "r1",
      totalScore: customMaxScore,
      source: "manual",
      status: referenceText.trim() ? "validated" : "needs_review",
      sections: [{
        sectionId: "sec_single",
        title: presetTitle || `${SUBJECT_PRESETS[sub]?.label || "通用"} · 随题批阅`,
        items: [{
          itemId: "q_single",
          no: "1",
          type: itemType,
          max: customMaxScore,
          expected: referenceText.trim() || null,
          requireConstant: false
        }]
      }]
    });
  };

  function syncStepInputs() {
    body.querySelectorAll("[data-step-input]").forEach(el => {
      stepInputs[el.dataset.stepInput] = el.value;
    });
  }

  function syncTextInputs() {
    const q = body.querySelector("#szQText");
    const r = body.querySelector("#szRefText");
    if (q) questionText = q.value;
    if (r) referenceText = r.value;
  }

  function saveDraft() {
    lsSet(DRAFT_KEY, { sub, questionText, referenceText, customMaxScore });
  }

  const setTab = t => {
    activeTab = t;
    tabs.forEach(b => b.classList.toggle("is-active", b.dataset.sztab === t));
    if (t === "single" || t === "exam") renderGradingTab();
    else if (t === "ocr") renderOcrTab();
    else if (t === "history") renderHistoryTab();
    else renderAiTab();
  };
  tabs.forEach(b => b.addEventListener("click", () => setTab(b.dataset.sztab)));

  async function renderGradingTab() {
    const aiCfg = settingsService.getAI();
    const hasAi = Boolean(aiCfg.apiUrl && aiCfg.apiKey);
    const isExam = activeTab === "exam";
    if (isExam && (!examRubricResolution || examRubricResolution.rubric?.paperId !== selectedPaperId)) {
      await loadSelectedExamRubric();
    }
    const rubric = getCurrentRubric();
    const allItems = rubric ? rubric.sections.flatMap(s => s.items || []) : [];
    const item = allItems[0];
    const steps = item?.steps || [];
    const resolvedSteps = lastRunResult?.scored?.resolved?.items?.[0]?.steps || [];
    const unresolved = lastRunResult?.scored?.unresolved || [];
    const total = lastRunResult?.scored?.resolved?.total;
    const range = lastRunResult?.scored?.resolved?.scoreRange;
    const maxTotal = rubric?.totalScore || customMaxScore;

    body.innerHTML = `
      <section class="suzhi-panel" style="display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1">
            ${isExam ? `
              <select id="szExamSel" class="select" style="flex:1;min-width:240px">
                ${catalog.map(p => `<option value="${esc(p.paperId)}" ${selectedPaperId === p.paperId ? "selected" : ""}>${esc(p.displayTitle)}（满分 ${p.totalScore ?? 100}）</option>`).join("")}
              </select>
            ` : `
              <select id="szSubSel" class="select">
                ${Object.entries(SUBJECT_PRESETS).map(([k, v]) => `<option value="${k}" ${sub === k ? "selected" : ""}>${v.label}</option>`).join("")}
              </select>
              <label style="font-size:12px;display:flex;align-items:center;gap:4px">
                <input type="checkbox" id="szDemoChk" ${isDemoMode ? "checked" : ""} /> 演示样题模式（∫xeˣdx，隔离不计入正式统计）
              </label>
            `}
            <select id="szModeSel" class="select">
              <option value="standard" ${mode === "standard" ? "selected" : ""}>标准批阅</option>
              <option value="fast" ${mode === "fast" ? "selected" : ""}>快速批阅</option>
              <option value="fine" ${mode === "fine" ? "selected" : ""}>精细批阅</option>
              <option value="manual" ${mode === "manual" ? "selected" : ""}>纯人工批阅</option>
            </select>
            <select id="szDetailSel" class="select" title="仅调整练习反馈详细程度，不改变正式固定细则总分">
              <option value="standard" ${detailLevel === "standard" ? "selected" : ""}>标准诊断</option>
              <option value="detailed" ${detailLevel === "detailed" ? "selected" : ""}>详尽辨误（练习模式）</option>
            </select>
          </div>
          <span class="badge ${hasAi ? "ok" : ""}">${hasAi ? "AI 接口已配置" : "离线/人工降级可用"}</span>
        </div>

        <div class="card-sub" style="font-size:12px">
          科目标准：${esc(SUBJECT_PRESETS[sub]?.standard || "")} · 正式考研评分严格依据固定 rubric，禁止由 LLM 直接决定最终总分。
        </div>

        ${!isExam ? `
          <div class="suzhi-grid-2">
            <div>
              <label style="font-size:12px;font-weight:700">原始题目（文字 / 可附题目图或 PDF）</label>
              <textarea id="szQText" class="input" rows="2" style="width:100%;margin-top:4px" placeholder="粘贴题干或留空使用所选样题…">${esc(questionText)}</textarea>
            </div>
            <div>
              <label style="font-size:12px;font-weight:700">参考答案与评分细则（独立输入）</label>
              <textarea id="szRefText" class="input" rows="2" style="width:100%;margin-top:4px" placeholder="输入参考答案或采分点说明…">${esc(referenceText)}</textarea>
            </div>
          </div>
        ` : ""}

        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <label class="btn sm primary">📷 拍照上传（直唤相机）<input id="szCamInput" type="file" accept="image/*" capture="environment" multiple class="hidden" /></label>
          <label class="btn sm">🖼️ 导入答卷图片（相册/多图）<input id="szImgInput" type="file" accept="image/*" multiple class="hidden" /></label>
          <button type="button" class="btn sm" id="btnSzSaveDraft">💾 保存草稿</button>
          <span class="card-sub" id="szImgStatus">已导入 ${uploadedFiles.length} 张原图${imageWarnings.length ? ` · 质量提醒：${esc(imageWarnings[0].message)}` : ""}</span>
        </div>

        ${uploadedFiles.length ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${uploadedFiles.map((im, idx) => `
              <div style="border:1px solid rgba(148,197,255,0.22);border-radius:10px;padding:6px;width:132px;font-size:11px">
                <img src="${im.dataUrl}" style="width:100%;height:74px;object-fit:cover;border-radius:6px;transform:rotate(${im.rotation || 0}deg)" />
                <div style="margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(im.name)}</div>
                <div style="display:flex;gap:4px;margin-top:4px;flex-wrap:wrap">
                  <button type="button" class="btn sm" data-img-rot="${idx}" title="旋转90°">↻</button>
                  <button type="button" class="btn sm" data-img-up="${idx}" title="前移">←</button>
                  <button type="button" class="btn sm danger" data-img-del="${idx}" title="删除">×</button>
                </div>
              </div>
            `).join("")}
          </div>
        ` : ""}
      </section>

      <section class="suzhi-panel" style="display:flex;flex-direction:column;gap:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <strong>结构化作答步骤证据（留空=证据缺失将阻塞确认；填 __UNANSWERED__ =明确未作答计0分）</strong>
          ${!isExam && isDemoMode ? `
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn sm" id="btnSzPreset8">8/10 末步误写样例</button>
              <button type="button" class="btn sm" id="btnSzPreset10">10/10 满分样例</button>
              <button type="button" class="btn sm" id="btnSzPresetMissing">末步证据缺失</button>
              <button type="button" class="btn sm" id="btnSzPresetUnans">末步明确未作答</button>
            </div>
          ` : ""}
        </div>

        ${isExam && examRubricResolution ? `
          <div class="badge ${examRubricResolution.ok ? "ok" : "warn"}" id="szRubricStatus">
            ${examRubricResolution.ok
              ? `✅ 已加载真实逐题细则（共 ${allItems.length} 题 · 总分 ${rubric.totalScore} 分 · 来源：参考解析，答案已门禁隐藏）`
              : `⛔ ${esc(examRubricResolution.reason || "缺少真实逐题评分细则，禁止自动确认正式成绩")}`}
          </div>
        ` : ""}
        ${scoreStale ? `<div class="badge warn">⚠️ 识别校对或细则已修改，旧评分已失效，请重新运行评分！</div>` : ""}

        ${isExam && allItems.length > 1 ? `
          <div style="max-height:240px;overflow-y:auto;display:flex;flex-direction:column;gap:6px">
            ${allItems.slice(0, 30).map(it => {
              const ri = !scoreStale ? (lastRunResult?.scored?.resolved?.items || []).find(x => x.itemId === it.itemId) : null;
              const hasSteps = Array.isArray(it.steps) && it.steps.length > 0;
              return `
                <div class="suzhi-step-row">
                  <span style="font-size:12px;font-weight:700">第 ${esc(it.no)} 题（${it.type === "objective" ? "客观" : "解答"} · ${it.max}分）</span>
                  <input class="input" data-item-input="${esc(it.itemId)}" placeholder="${it.type === "objective" ? "输入选项如 A/B/C/D…" : "输入作答结论…"}" value="${esc(itemInputs[it.itemId] ?? "")}" />
                  <span class="badge ${ri ? (ri.verdict === "met" ? "ok" : ri.verdict === "uncertain" ? "warn" : "") : ""}">${ri ? `${VERDICT_ZH[ri.verdict] || ri.verdict} (${ri.score ?? "?"}/${it.max})` : "待评分"}</span>
                  ${it.type !== "objective" && !hasSteps ? `<button type="button" class="btn sm" data-item-manual="${esc(it.itemId)}" data-item-max="${it.max}">人工裁决</button>` : ""}
                </div>
              `;
            }).join("")}
          </div>
        ` : steps.length ? steps.map(st => {
          const rs = !scoreStale ? resolvedSteps.find(x => x.stepId === st.stepId) : null;
          return `
            <div class="suzhi-step-row">
              <span style="font-size:12px;font-weight:700">${esc(st.label)} (${st.max}分)</span>
              <input class="input" data-step-input="${esc(st.stepId)}" placeholder="输入步骤表达式或作答证据…" value="${esc(stepInputs[st.stepId] ?? "")}" />
              <span class="badge ${rs ? (rs.verdict === "met" ? "ok" : rs.verdict === "uncertain" ? "warn" : "") : ""}" data-step-badge="${esc(st.stepId)}">${rs ? `${VERDICT_ZH[rs.verdict] || rs.verdict} (${rs.score ?? "?"}/${st.max})` : "待评分"}</span>
              <button type="button" class="btn sm" data-step-manual="${esc(st.stepId)}" data-step-max="${st.max}">人工裁决</button>
            </div>
          `;
        }).join("") : (item ? (() => {
          const ri = !scoreStale ? (lastRunResult?.scored?.resolved?.items || []).find(x => x.itemId === item.itemId) : null;
          const typeLabel = item.type === "math" ? "数学" : item.type === "text" ? "文本" : item.type === "numeric" ? "数值" : "解答";
          return `
            <div class="suzhi-step-row">
              <span style="font-size:12px;font-weight:700">第 ${esc(item.no)} 题（${typeLabel} · ${item.max}分）</span>
              <input class="input" data-item-input="${esc(item.itemId)}" placeholder="输入作答内容…" value="${esc(itemInputs[item.itemId] ?? "")}" />
              <span class="badge ${ri ? (ri.verdict === "met" ? "ok" : ri.verdict === "uncertain" ? "warn" : "") : ""}">${ri ? `${VERDICT_ZH[ri.verdict] || ri.verdict} (${ri.score ?? "?"}/${item.max})` : "待评分"}</span>
              <button type="button" class="btn sm" data-item-manual="${esc(item.itemId)}" data-item-max="${item.max}">人工裁决</button>
            </div>
          `;
        })() : "")}

        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-top:4px">
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn pri" id="btnGcRun" ${isExam && !examRubricResolution?.canAutoGrade ? "disabled" : ""}>⚡ 运行逐步评分</button>
            <button type="button" class="btn" id="btnGcAiStructured" ${isExam && !examRubricResolution?.canAutoGrade ? "disabled" : ""}>🤖 AI结构化辅助</button>
            <button type="button" class="btn ok" id="btnGcFinalize" ${!activeSession || scoreStale || (isExam && !examRubricResolution?.canConfirm) ? "disabled" : ""}>✅ 确认成绩</button>
          </div>
          <div id="gcScoreSummary" class="badge tabular" style="font-size:13px">
            ${lastRunResult && !scoreStale ? (unresolved.length ? `待核对 ${unresolved.length} 项 · 区间 ${range[0]}–${range[1]}/${maxTotal}` : `拟定总分：${total} / ${maxTotal}`) : "尚未运行评分"}
          </div>
        </div>
        <div id="gcMsg" class="card-sub" role="status"></div>
      </section>
    `;

    body.querySelector("#szExamSel")?.addEventListener("change", async e => { selectedPaperId = e.target.value; activeSession = null; lastRunResult = null; examRubricResolution = null; itemInputs = {}; scoreStale = false; await loadSelectedExamRubric(); renderGradingTab(); });
    body.querySelector("#szSubSel")?.addEventListener("change", e => { sub = e.target.value; saveDraft(); renderGradingTab(); });
    body.querySelector("#szDemoChk")?.addEventListener("change", e => { isDemoMode = e.target.checked; activeSession = null; lastRunResult = null; scoreStale = false; renderGradingTab(); });
    body.querySelector("#szModeSel")?.addEventListener("change", e => { mode = e.target.value; });
    body.querySelector("#szDetailSel")?.addEventListener("change", e => { detailLevel = e.target.value; });
    body.querySelector("#btnSzSaveDraft")?.addEventListener("click", () => {
      questionText = body.querySelector("#szQText")?.value || "";
      referenceText = body.querySelector("#szRefText")?.value || "";
      syncStepInputs();
      saveDraft();
      showToast("随题批阅草稿已保存");
    });

    body.querySelector("#btnSzPreset8")?.addEventListener("click", () => { stepInputs = { ...stepInputs, method: "IBP", formula: "u*v - I", calc: "x*e^x - e^x", simplify: "(x - 1)e^x", final: "(x + 1)e^x + C" }; scoreStale = false; renderGradingTab(); });
    body.querySelector("#btnSzPreset10")?.addEventListener("click", () => { stepInputs = { ...stepInputs, method: "IBP", formula: "u*v - I", calc: "x*e^x - e^x", simplify: "(x - 1)e^x", final: "(x - 1)e^x + C" }; scoreStale = false; renderGradingTab(); });
    body.querySelector("#btnSzPresetMissing")?.addEventListener("click", () => { syncStepInputs(); stepInputs.final = ""; scoreStale = false; renderGradingTab(); });
    body.querySelector("#btnSzPresetUnans")?.addEventListener("click", () => { syncStepInputs(); stepInputs.final = "__UNANSWERED__"; scoreStale = false; renderGradingTab(); });

    const handleImageFilesSelected = async e => {
      syncStepInputs();
      const rawFiles = Array.from(e.target.files || []);
      if (!rawFiles.length) return;
      const startLen = uploadedFiles.length;
      const files = await Promise.all(rawFiles.map((f, i) => readImageFileMeta(f, startLen + i + 1)));
      if (!activeSession) activeSession = await gradingService.createSession({
        paperId: rubric.paperId, entry, mode, sub: initSub || sub, maxScore: initMax || rubric.totalScore,
        formalExamKey: activeTab === "exam" ? (formalExamKey || selectedPaperId) : null, pageNo, itemNo
      });
      const res = await gradingService.addImages(activeSession.sessionId, files);
      uploadedFiles = [...uploadedFiles, ...files];
      imageWarnings = res.warnings;
      // If user configured a cloud sync token on this device, auto-upload original image(s) in background
      const cloudCfg = loadCloudSyncConfig();
      if (cloudCfg.token) {
        let syncedCount = 0;
        for (let i = 0; i < rawFiles.length; i++) {
          const up = await uploadOriginalImageToCloud({
            channel: "student_answer",
            subject: String(initSub || sub || "general"),
            sessionId: activeSession.sessionId,
            pageId: `p${startLen + i + 1}`,
            rev: 1,
            expectedSha256: files[i]?.byteHash || "",
            file: rawFiles[i],
            filename: rawFiles[i].name || `page_${startLen + i + 1}.jpg`
          }).catch(() => ({ ok: false }));
          if (up?.ok) syncedCount++;
        }
        if (syncedCount > 0) showToast(`已自动同步 ${syncedCount} 张原图至云服务器`);
      }
      renderGradingTab();
    };
    body.querySelector("#szImgInput")?.addEventListener("change", handleImageFilesSelected);
    body.querySelector("#szCamInput")?.addEventListener("change", handleImageFilesSelected);
    body.querySelectorAll("[data-img-rot]").forEach(b => b.addEventListener("click", () => { const i = Number(b.dataset.imgRot); uploadedFiles[i].rotation = ((uploadedFiles[i].rotation || 0) + 90) % 360; renderGradingTab(); }));
    body.querySelectorAll("[data-img-up]").forEach(b => b.addEventListener("click", () => { const i = Number(b.dataset.imgUp); if (i > 0) { [uploadedFiles[i - 1], uploadedFiles[i]] = [uploadedFiles[i], uploadedFiles[i - 1]]; renderGradingTab(); } }));
    body.querySelectorAll("[data-img-del]").forEach(b => b.addEventListener("click", () => { uploadedFiles.splice(Number(b.dataset.imgDel), 1); renderGradingTab(); }));

    body.querySelector("#btnGcRun")?.addEventListener("click", async () => {
      syncTextInputs();
      syncStepInputs();
      body.querySelectorAll("[data-item-input]").forEach(el => { itemInputs[el.dataset.itemInput] = el.value; });
      if (activeTab === "exam" && !examRubricResolution?.canAutoGrade) {
        return showToast("当前试卷不支持自动评分，请先补充细则或使用线下人工录分");
      }
      const curRubric = getCurrentRubric();
      if (!curRubric) return showToast("当前试卷缺少真实逐题评分细则，请先补充细则或使用线下人工录分");
      const curItems = curRubric.sections.flatMap(s => s.items || []);
      const submissions = {};
      if (curItems.length === 1 && curItems[0].steps?.length) {
        const curItem = curItems[0];
        const stepPayload = {};
        for (const st of curItem.steps) {
          const val = String(stepInputs[st.stepId] ?? "").trim();
          if (val === "__UNANSWERED__") stepPayload[st.stepId] = { status: "unanswered" };
          else if (val) stepPayload[st.stepId] = val;
          if (!(st.stepId in ocrOriginal)) ocrOriginal[st.stepId] = val;
        }
        submissions[curItem.itemId] = { steps: stepPayload, imageCount: uploadedFiles.length };
      } else {
        for (const it of curItems) {
          const val = String(itemInputs[it.itemId] ?? "").trim();
          if (val === "__UNANSWERED__") submissions[it.itemId] = { status: "unanswered" };
          else if (val) submissions[it.itemId] = { answer: val };
        }
      }
      if (!activeSession || activeSession.paperId !== curRubric.paperId) {
        activeSession = await gradingService.createSession({
          paperId: curRubric.paperId, entry, mode, sub: initSub || sub, maxScore: initMax || curRubric.totalScore,
          formalExamKey: activeTab === "exam" ? (formalExamKey || selectedPaperId) : null, pageNo, itemNo
        });
      }
      lastRunResult = await gradingService.runAuto(activeSession.sessionId, { rubric: curRubric, submissions });
      scoreStale = false;
      renderGradingTab();
    });

    body.querySelector("#btnGcAiStructured")?.addEventListener("click", async () => {
      if (activeTab === "exam" && !examRubricResolution?.canAutoGrade) return showToast("当前试卷不支持自动评分");
      const curRubric = getCurrentRubric();
      if (!curRubric) return showToast("缺少有效评分细则");
      const cfg = settingsService.getAI();
      if (!cfg?.apiUrl || !cfg?.apiKey) return showToast("未配置 AI 接口，请使用确定性评分或人工复核");
      if (!activeSession || activeSession.paperId !== curRubric.paperId) {
        activeSession = await gradingService.createSession({
          paperId: curRubric.paperId, entry, mode, sub: initSub || sub, maxScore: initMax || curRubric.totalScore,
          formalExamKey: activeTab === "exam" ? (formalExamKey || selectedPaperId) : null, pageNo, itemNo
        });
      }
      const res = await gradingService.runAiStructured(activeSession.sessionId, {
        rubric: curRubric, llmClient: llmAdapter, cfg, ocrEvidence: { ...stepInputs, ...itemInputs }
      });
      if (!res.ok) return showToast(`AI 结构化响应被拒绝：${(res.errors || [res.reason || res.error]).join("; ")}`);
      lastRunResult = res;
      scoreStale = false;
      renderGradingTab();
    });

    body.querySelectorAll("[data-step-manual]").forEach(btn => btn.addEventListener("click", async () => {
      syncStepInputs();
      if (!activeSession) return showToast("请先运行一次评分");
      if (activeTab === "exam" && !examRubricResolution?.canAutoGrade) {
        return showToast("当前试卷不支持自动评分，请先补充细则或使用线下人工录分");
      }
      const curRubric = getCurrentRubric();
      const stepId = btn.dataset.stepManual;
      const curItem = flattenRubricItems(curRubric).find(it => (it.steps || []).some(st => st.stepId === stepId));
      if (!curItem) return showToast("未找到对应步骤所属题目");
      const max = Number(btn.dataset.stepMax);
      const raw = prompt(`人工裁决步骤「${stepId}」得分（0–${max}）：`, String(max));
      if (raw == null || raw.trim() === "") return;
      const sc = Number(raw);
      if (!Number.isFinite(sc) || sc < 0 || sc > max) return showToast(`请输入 0–${max} 的数字`);
      const ovr = createManualOverride({ itemId: curItem.itemId, stepId, score: sc, verdict: sc >= max ? VERDICT.MET : sc > 0 ? VERDICT.PARTIAL : VERDICT.NOT_MET });
      const res = await gradingService.applyManual(activeSession.sessionId, ovr, curRubric);
      if (res.ok === false) return showToast(`人工裁决未生效：${(res.errors || [res.code]).join("; ")}`);
      manualOverridesLog.push({ ...ovr, at: new Date().toISOString() });
      lastRunResult = { ...lastRunResult, scored: res.scored };
      scoreStale = false;
      renderGradingTab();
    }));

    body.querySelectorAll("[data-item-manual]").forEach(btn => btn.addEventListener("click", async () => {
      syncStepInputs();
      body.querySelectorAll("[data-item-input]").forEach(el => { itemInputs[el.dataset.itemInput] = el.value; });
      if (!activeSession) return showToast("请先运行一次评分");
      if (activeTab === "exam" && !examRubricResolution?.canAutoGrade) {
        return showToast("当前试卷不支持自动评分，请先补充细则或使用线下人工录分");
      }
      const curRubric = getCurrentRubric();
      const curItem = flattenRubricItems(curRubric).find(it => it.itemId === btn.dataset.itemManual);
      if (!curItem) return showToast("未找到对应题目");
      const max = Number(btn.dataset.itemMax ?? curItem.max);
      const raw = prompt(`人工裁决第 ${curItem.no} 题得分（0–${max}）：`, String(max));
      if (raw == null || raw.trim() === "") return;
      const sc = Number(raw);
      if (!Number.isFinite(sc) || sc < 0 || sc > max) return showToast(`请输入 0–${max} 的数字`);
      const verdict = sc >= max ? VERDICT.MET : sc > 0 ? VERDICT.PARTIAL : VERDICT.NOT_MET;
      const res = await gradingService.applyItemManual(activeSession.sessionId, {
        itemId: curItem.itemId, score: sc, verdict, reason: "题目级人工裁决"
      }, curRubric);
      if (res.ok === false) return showToast(`人工裁决未生效：${(res.errors || [res.code]).join("; ")}`);
      manualOverridesLog.push({ itemId: curItem.itemId, stepId: null, score: sc, verdict, at: new Date().toISOString() });
      lastRunResult = { ...(lastRunResult || {}), scored: res.scored };
      scoreStale = false;
      renderGradingTab();
    }));

    body.querySelector("#btnGcFinalize")?.addEventListener("click", async () => {
      if (!activeSession || scoreStale) return;
      if (activeTab === "exam" && !examRubricResolution?.canAutoGrade) {
        return showToast("当前试卷不支持自动评分，请先补充细则或使用线下人工录分");
      }
      const curRubric = getCurrentRubric();
      const isDemo = curRubric.paperId === "demo__integral_xex";
      const msg = body.querySelector("#gcMsg");
      if (isDemo) {
        const unresolvedNow = lastRunResult?.scored?.unresolved || [];
        if (unresolvedNow.length) {
          if (msg) msg.textContent = `⛔ 演示样题仍有 ${unresolvedNow.length} 项待核对，已阻止确认。`;
          return;
        }
        if (msg) msg.textContent = `✅ 演示样题已核验完成：${lastRunResult.scored.resolved.total} / ${curRubric.totalScore} 分（隔离演示，不计入正式学习统计）`;
        return;
      }
      if (activeTab === "exam" && !examRubricResolution?.canConfirm) {
        if (msg) msg.textContent = "⛔ 当前细则未经验证（含未拆分步骤主观题或未解析 PDF），禁止直接确认正式自动成绩。";
        return showToast("细则未经验证，已阻止直接确认");
      }
      const fin = await gradingService.finalize(activeSession.sessionId, {
        rubric: curRubric,
        sub: initSub || sub,
        title: presetTitle || curRubric.sections[0].title,
        formalExamKey: activeTab === "exam" ? (formalExamKey || selectedPaperId) : null,
        onProject: onScoreConfirmed
      });
      if (!fin.ok) {
        if (fin.code === "PLACEHOLDER_RUBRIC_BLOCKED") {
          if (msg) msg.textContent = "⛔ 缺少真实逐题评分细则，禁止自动确认正式成绩（请等待 A2 细则或使用线下人工录分）。";
          return showToast("缺少真实细则，已阻止自动确认正式成绩");
        }
        if (fin.code === "CONFIRMED_SCORE_CONFLICT") {
          if (msg) msg.textContent = "⛔ 该会话已存在不同分数的确认成绩，已生成冲突记录，禁止静默覆盖。";
          return showToast("已确认成绩不可静默覆盖");
        }
        if (fin.code === "STALE_RUN_RUBRIC_VERSION") {
          if (msg) msg.textContent = `⛔ ${fin.reason || "评分细则版本已变化，请重新运行评分后再确认。"}`;
          return showToast("细则版本已变化，请先重新阅卷");
        }
        if (msg) msg.textContent = `⛔ 无法确认：仍有 ${fin.unresolved.length} 项待核对，请先人工裁决。`;
        return showToast("存在待核对项，已阻止确认正式成绩");
      }
      if (msg) msg.textContent = `✅ 正式成绩已确认并写入新成绩库：${fin.finalScore} / ${fin.maxTotal} 分`;
      showToast(`成绩已确认：${fin.finalScore} / ${fin.maxTotal}`);
    });
  }

  function renderOcrTab() {
    const rubric = getCurrentRubric();
    const steps = rubric?.sections?.[0]?.items?.[0]?.steps || [];
    body.innerHTML = `
      <section class="suzhi-panel" style="display:flex;flex-direction:column;gap:12px">
        <div>
          <strong>识别校对（原图对照 · 识别纠错与知识纠错严格分离）</strong>
          <div class="card-sub">严禁 AI 将学生实际写错的答案自动改成正确答案。修改任意识别证据后，旧评分将自动失效并需重新评分。</div>
        </div>
        <div class="suzhi-grid-2">
          <div style="border:1px solid rgba(148,197,255,0.2);border-radius:12px;padding:10px;min-height:180px">
            <div style="font-size:12px;font-weight:700;margin-bottom:6px">答卷原图对照区（${uploadedFiles.length} 张）</div>
            ${uploadedFiles.length ? uploadedFiles.map(im => `<img src="${im.dataUrl}" style="max-width:100%;max-height:220px;border-radius:8px;margin-bottom:6px;transform:rotate(${im.rotation || 0}deg)" />`).join("") : `<div class="card-sub">尚未导入原图，请在「随题批阅」或「整卷研评」中导入。</div>`}
          </div>
          <div style="display:flex;flex-direction:column;gap:8px">
            <div style="font-size:12px;font-weight:700">识别结果与公式人工校对</div>
            ${steps.map(st => `
              <div style="display:flex;flex-direction:column;gap:4px">
                <label style="font-size:12px">${esc(st.label)} ${!stepInputs[st.stepId] ? `<span class="badge warn">疑似漏识别/空缺</span>` : ""}</label>
                <input class="input" data-ocr-edit="${esc(st.stepId)}" value="${esc(stepInputs[st.stepId] ?? "")}" />
              </div>
            `).join("")}
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
              <button type="button" class="btn sm" id="btnRunOcr">🔍 视觉识别原图</button>
              <button type="button" class="btn pri sm" id="btnOcrApply">💾 保存校对并使旧评分失效</button>
            </div>
            <div id="ocrMsg" class="card-sub">修订记录：${ocrRevisions.length} 条</div>
          </div>
        </div>
      </section>
    `;
    body.querySelector("#btnRunOcr")?.addEventListener("click", async () => {
      const msg = body.querySelector("#ocrMsg");
      if (!uploadedFiles.length) { if (msg) msg.textContent = "⛔ 请先导入答卷原图。"; return; }
      const curRubric = getCurrentRubric();
      if (!activeSession) {
        activeSession = await gradingService.createSession({
          paperId: curRubric?.paperId || selectedPaperId || `single__${sub}`, entry, mode, sub: initSub || sub,
          formalExamKey: activeTab === "exam" ? (formalExamKey || selectedPaperId) : null, pageNo, itemNo
        });
      }
      const res = await gradingService.runOcr(activeSession.sessionId, { images: uploadedFiles, llmClient: llmAdapter, cfg: settingsService.getAI() });
      if (!res.ok) { if (msg) msg.textContent = `⛔ ${res.reason || res.error || "识别失败"}（可直接在右侧人工录入）`; return; }
      Object.assign(stepInputs, res.ocr.revisedItems || {});
      if (msg) msg.textContent = res.status === "uncertain" ? "⚠️ 识别完成，含不确定符号/图形区域，请人工校对。" : "✅ 视觉识别完成，请核对后评分。";
      renderOcrTab();
    });
    body.querySelector("#btnOcrApply")?.addEventListener("click", async () => {
      let changed = 0;
      for (const el of body.querySelectorAll("[data-ocr-edit]")) {
        const sid = el.dataset.ocrEdit;
        const next = el.value.trim();
        const prev = String(stepInputs[sid] ?? "").trim();
        if (next !== prev) {
          ocrRevisions.push({ stepId: sid, before: prev, after: next, at: new Date().toISOString() });
          stepInputs[sid] = next;
          if (activeSession) await gradingService.saveOcrRevision(activeSession.sessionId, { targetKey: sid, before: prev, after: next });
          changed++;
        }
      }
      if (changed > 0) {
        scoreStale = true;
        body.querySelector("#ocrMsg").textContent = `✅ 已记录 ${changed} 处识别校对修订，旧评分已标记失效，请返回重新评分。`;
        showToast("已保存识别校对，旧评分已失效");
      } else {
        body.querySelector("#ocrMsg").textContent = "未检测到文本变更。";
      }
    });
  }

  async function renderHistoryTab() {
    const [sessions, scores, archives, syncMeta] = await Promise.all([
      gradingService.listSessions(),
      scoreService.list(),
      archiveService.list({ includeTrashed: false }),
      syncService.getSyncMeta().catch(() => ({ status: "unconfigured" }))
    ]);
    const syncStatusMap = { unconfigured: "云同步未配置", pending: "待同步", synced: "云同步成功", failed: "云同步失败", conflict: "存在同步冲突" };
    const formalSessions = sessions.filter(s => s.paperId !== "demo__integral_xex");
    const activeSes = sessions.find(x => x.sessionId === selectedReportSessionId) || sessions[0] || null;
    const activeSc = activeSes ? scores.find(x => x.sessionId === activeSes.sessionId) : null;
    const activeReport = activeSes ? {
      title: activeSc?.title || resolveDisplayTitle(activeSes.paperId),
      paperId: activeSes.paperId,
      sub: activeSc?.sub || sub,
      subLabel: SUBJECT_PRESETS[activeSc?.sub || sub]?.label || "通用",
      confirmed: Boolean(activeSc),
      score: activeSc?.score ?? lastRunResult?.scored?.resolved?.total ?? null,
      maxScore: activeSc?.maxScore ?? 10,
      createdAt: activeSc?.createdAt || activeSes.createdAt,
      steps: (lastRunResult?.scored?.resolved?.items?.[0]?.steps || []).map(st => ({ ...st, evidence: stepInputs[st.stepId] || "" })),
      analysis: { rootCause: "符号/计算末步疏忽或步骤缺失", referenceSolution: "见固定评分细则标准推导", advice: "先复核关键定义域与常数项，再二次代入验算。" },
      ocrRevisions: activeSes.ocr?.revisions?.length ? activeSes.ocr.revisions : ocrRevisions,
      manualOverrides: manualOverridesLog,
      images: uploadedFiles
    } : null;

    body.innerHTML = `
      <section class="suzhi-panel" style="display:flex;flex-direction:column;gap:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <strong>阅卷档案（正式会话 ${formalSessions.length} · 正式成绩 ${scores.length} · 外部归档 ${archives.length}）</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <span class="badge" id="szSyncBadge">${esc(syncStatusMap[syncMeta?.status] || "云同步未配置")} · 原始证据仅保存在本地</span>
            <button type="button" class="btn sm pri" id="btnGcExportSync">☁️ 导出脱敏同步包 (kaoyan28_grading.json)</button>
          </div>
        </div>
        <div class="task-list" style="max-height:220px;overflow-y:auto">
          ${sessions.length ? sessions.map(s => {
            const sc = scores.find(x => x.sessionId === s.sessionId);
            const ar = archives.find(x => x.attemptId === s.attemptId);
            const isDemoSes = s.paperId === "demo__integral_xex";
            const dispTitle = sc?.title || resolveDisplayTitle(s.paperId);
            return `
              <div class="task-card" data-gc-ses="${esc(s.sessionId)}">
                <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
                  <div>
                    <strong>${esc(dispTitle)}</strong>
                    ${isDemoSes ? `<span class="badge warn">演示样例（不计入正式统计）</span>` : `<span class="badge">${esc(STATUS_ZH[s.status] || s.status)}</span>`}
                    ${sc ? `<span class="badge ok tabular">${sc.score}/${sc.maxScore}</span>` : `<span class="badge">未确认</span>`}
                    ${ar?.verified ? `<span class="badge ok">已校验归档</span>` : ""}
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button type="button" class="btn sm" data-gc-view="${esc(s.sessionId)}">查看报告</button>
                    <button type="button" class="btn sm" data-gc-archive="${esc(s.sessionId)}">本地归档</button>
                    <button type="button" class="btn sm danger" data-gc-delrep="${esc(s.sessionId)}">删除报告</button>
                  </div>
                </div>
              </div>
            `;
          }).join("") : `<div class="card-sub">暂无阅卷档案。</div>`}
        </div>
        <div id="gcHistMsg" class="card-sub" role="status"></div>
      </section>

      ${activeReport ? `
        <section class="suzhi-paper-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
            <div>
              <strong style="font-size:15px">学业研评报告 · ${esc(activeReport.title)}</strong>
              <div class="card-sub" style="font-size:12px">状态：${activeReport.confirmed ? "正式已确认成绩" : "未确认草稿报告"} · 得分：${activeReport.score ?? "待确认"}/${activeReport.maxScore}</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn sm" id="btnExpPdf">PDF 打印</button>
              <button type="button" class="btn sm" id="btnExpMd">Markdown</button>
              <button type="button" class="btn sm" id="btnExpTxt">TXT</button>
              <button type="button" class="btn sm" id="btnExpJson">JSON</button>
              <button type="button" class="btn sm" id="btnExpZip">ZIP 归档</button>
              <button type="button" class="btn sm ok" id="btnAddMistake">➕ 加入错题本</button>
            </div>
          </div>
          <div class="card-sub" style="font-size:12px">
            <strong>辨误研思：</strong>${esc(activeReport.analysis.rootCause)} · <strong>改进建议：</strong>${esc(activeReport.analysis.advice)}
          </div>
        </section>
      ` : ""}
    `;

    body.querySelectorAll("[data-gc-view]").forEach(b => b.addEventListener("click", () => { selectedReportSessionId = b.dataset.gcView; renderHistoryTab(); }));
    body.querySelector("#btnGcExportSync")?.addEventListener("click", () => {
      const payload = syncService.buildPayload({ scores, sessions });
      downloadText(syncService.filename, JSON.stringify(payload, null, 2));
      body.querySelector("#gcHistMsg").textContent = `✅ 已生成脱敏同步包 ${syncService.filename}（不含原图/API Key/Token）`;
    });

    if (activeReport) {
      body.querySelector("#btnExpPdf")?.addEventListener("click", () => openReportPrintPdf(activeReport, { includeImages: true, includeAnalysis: true }));
      body.querySelector("#btnExpMd")?.addEventListener("click", () => downloadText(`suzhi_${activeReport.paperId}.md`, buildReportMarkdown(activeReport)));
      body.querySelector("#btnExpTxt")?.addEventListener("click", () => downloadText(`suzhi_${activeReport.paperId}.txt`, buildReportTxt(activeReport)));
      body.querySelector("#btnExpJson")?.addEventListener("click", () => downloadText(`suzhi_${activeReport.paperId}.json`, buildReportJson(activeReport)));
      body.querySelector("#btnExpZip")?.addEventListener("click", () => {
        const zip = buildZipBlob([
          { name: "report.json", text: buildReportJson(activeReport) },
          { name: "report.md", text: buildReportMarkdown(activeReport) }
        ]);
        downloadBlob(`suzhi_archive_${activeReport.paperId}.zip`, zip);
      });
      body.querySelector("#btnAddMistake")?.addEventListener("click", () => {
        const list = lsGet(MISTAKES_KEY, []);
        list.unshift({ id: uid("mk"), sub: activeReport.sub, title: activeReport.title, reason: activeReport.analysis.rootCause, createdAt: new Date().toISOString() });
        lsSet(MISTAKES_KEY, list);
        showToast("已加入现有错题管理体系");
      });
    }

    body.querySelectorAll("[data-gc-archive]").forEach(btn => btn.addEventListener("click", async () => {
      const ses = sessions.find(x => x.sessionId === btn.dataset.gcArchive);
      if (!ses) return;
      const sc = scores.find(x => x.sessionId === ses.sessionId) || null;
      const reportJson = buildReportJson({ session: ses, score: sc });
      const bytes = new TextEncoder().encode(reportJson);
      const sha256 = await sha256Bytes(bytes);
      const aid = `ar_${ses.sessionId}`;
      const msg = body.querySelector("#gcHistMsg");
      if (typeof window.showDirectoryPicker === "function") {
        try {
          const dir = await window.showDirectoryPicker({ mode: "readwrite" });
          const verifiedHashes = await writeExternalDirAndVerify(dir, [{ name: "report.json", bytes }]);
          await archiveService.archive({ archiveId: aid, paperId: ses.paperId, attemptId: ses.attemptId, sub: sc?.sub || "math", paperType: "mock", title: sc?.title || ses.paperId, files: [{ path: "report.json", size: bytes.byteLength, sha256 }] });
          await archiveService.verifyArchive(aid, verifiedHashes);
          showToast("外部目录文件已写入并完成回读 SHA-256 校验");
          renderHistoryTab();
          return;
        } catch { /* user cancelled -> fallback to ZIP download without false verification */ }
      }
      const zip = buildZipBlob([{ name: "report.json", bytes }]);
      downloadBlob(`suzhi_external_${ses.sessionId}.zip`, zip);
      if (msg) msg.textContent = "📦 已导出外部 ZIP 归档包（浏览器未授权本地目录回读时，不会伪造校验通过状态或释放缓存）。";
    }));

    body.querySelectorAll("[data-gc-delrep]").forEach(btn => btn.addEventListener("click", async () => {
      const ses = sessions.find(x => x.sessionId === btn.dataset.gcDelrep);
      if (!ses) return;
      if (!confirm("确认删除该条阅卷报告索引？\n\n• 将删除：浏览器内该条归档报告索引\n• 将保留：正式已确认成绩、本地文件夹已导出文件与原卷记录")) return;
      const ar = archives.find(x => x.attemptId === ses.attemptId);
      if (ar) await archiveService.purge(ar.archiveId, { confirm: true, scope: DELETE_SCOPE.REPORT_ONLY });
      body.querySelector("#gcHistMsg").textContent = "✅ 已清理归档报告索引，正式成绩与本地目录文件不受影响。";
      renderHistoryTab();
    }));
  }

  function renderAiTab() {
    const cfg = settingsService.getAI();
    body.innerHTML = `
      <section class="suzhi-panel" style="display:flex;flex-direction:column;gap:10px">
        <strong>AI 接口配置（复用现有全站配置，不另建重复设置）</strong>
        <div class="card-sub">⚠️ 隐私提示：调用外部 AI 接口时，仅会传输您主动选择的题目与答卷内容；API Key 默认隐藏且禁止写入日志、报告、同步包与 GitHub。</div>
        <div class="suzhi-grid-2">
          <div><label style="font-size:12px">API Base URL</label><input id="szAiUrl" class="input" style="width:100%" value="${esc(cfg.apiUrl || "")}" placeholder="https://api.openai.com/v1/chat/completions" /></div>
          <div><label style="font-size:12px">API Key（默认隐藏）</label><input id="szAiKey" type="password" class="input" style="width:100%" value="${esc(cfg.apiKey || "")}" placeholder="sk-..." /></div>
          <div><label style="font-size:12px">文本模型名称</label><input id="szAiModel" class="input" style="width:100%" value="${esc(cfg.model || "")}" placeholder="gpt-4o-mini / deepseek-chat" /></div>
          <div><label style="font-size:12px">视觉模型名称（识图专用）</label><input id="szAiVision" class="input" style="width:100%" value="${esc(cfg.visionModel || cfg.model || "")}" placeholder="gpt-4o / qwen-vl-max" /></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn pri sm" id="btnSzAiSave">💾 保存配置</button>
          <button type="button" class="btn sm" id="btnSzAiTest">🔌 连通性测试</button>
          <button type="button" class="btn sm danger" id="btnSzAiClearKey">🗑️ 清除 API Key</button>
        </div>
        <div id="szAiMsg" class="card-sub" role="status"></div>
      </section>
    `;
    body.querySelector("#btnSzAiSave")?.addEventListener("click", () => {
      settingsService.patchAI({
        apiUrl: body.querySelector("#szAiUrl").value.trim(),
        apiKey: body.querySelector("#szAiKey").value.trim(),
        model: body.querySelector("#szAiModel").value.trim(),
        visionModel: body.querySelector("#szAiVision").value.trim()
      });
      body.querySelector("#szAiMsg").textContent = "✅ 已保存至统一 AI 配置。";
    });
    body.querySelector("#btnSzAiClearKey")?.addEventListener("click", () => {
      settingsService.patchAI({ apiKey: "" });
      body.querySelector("#szAiKey").value = "";
      body.querySelector("#szAiMsg").textContent = "✅ 已清除本地 API Key，自动切换为离线/人工降级模式。";
    });
    body.querySelector("#btnSzAiTest")?.addEventListener("click", async () => {
      const url = body.querySelector("#szAiUrl").value.trim();
      const key = body.querySelector("#szAiKey").value.trim();
      const model = body.querySelector("#szAiModel").value.trim();
      const msg = body.querySelector("#szAiMsg");
      if (!url || !key) { msg.textContent = "⛔ 未配置 Base URL 或 API Key，当前可使用离线/纯人工批阅。"; return; }
      msg.textContent = "正在测试连通性（超时 15s）…";
      try {
        await llmAdapter.chat({ apiUrl: url, apiKey: key, model, messages: [{ role: "user", content: "ping" }], timeoutMs: 15000 });
        msg.textContent = "✅ 接口连通性正常。";
      } catch (err) {
        msg.textContent = `⛔ 连通性测试失败：${err?.message || "网络或鉴权异常"}（已支持人工降级）`;
      }
    });
  }

  setTab(activeTab);
}
