/* S02 Cloud Sync Client for Suzhi Grading Center (Pure Browser ESM, zero node:* imports)
 * Connects 8788 (Phone / Tablet / PC) <-> Alibaba Cloud Wuhan Hub (http://8.148.10.119:8800)
 * Token is stored ONLY in user device localStorage — NEVER hardcoded in source code.
 */

export const DEFAULT_SUZHI_CLOUD_URL = "http://8.148.10.119:8800";
const CFG_KEY = "kaoyan28_suzhi_cloud_cfg_v1";

export function loadCloudSyncConfig() {
  try {
    if (typeof localStorage === "undefined") {
      return { serverUrl: DEFAULT_SUZHI_CLOUD_URL, token: "" };
    }
    const raw = localStorage.getItem(CFG_KEY);
    if (!raw) return { serverUrl: DEFAULT_SUZHI_CLOUD_URL, token: "" };
    const parsed = JSON.parse(raw);
    return {
      serverUrl: String(parsed?.serverUrl || DEFAULT_SUZHI_CLOUD_URL).replace(/\/+$/, ""),
      token: String(parsed?.token || "").trim()
    };
  } catch {
    return { serverUrl: DEFAULT_SUZHI_CLOUD_URL, token: "" };
  }
}

export function saveCloudSyncConfig({ serverUrl = DEFAULT_SUZHI_CLOUD_URL, token = "" } = {}) {
  const cfg = {
    serverUrl: String(serverUrl || DEFAULT_SUZHI_CLOUD_URL).replace(/\/+$/, ""),
    token: String(token || "").trim()
  };
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  }
  return cfg;
}

export async function checkCloudHealth({ serverUrl, fetchImpl = globalThis.fetch } = {}) {
  const url = `${String(serverUrl || loadCloudSyncConfig().serverUrl).replace(/\/+$/, "")}/health`;
  const resp = await fetchImpl(url, { method: "GET" });
  if (!resp.ok) return { ok: false, status: resp.status };
  return await resp.json();
}

export async function uploadOriginalImageToCloud({
  serverUrl,
  token,
  channel = "student_answer",
  subject = "general",
  sessionId,
  pageId,
  rev = 1,
  expectedSha256 = "",
  file,
  filename = "page.jpg",
  fetchImpl = globalThis.fetch
} = {}) {
  const cfg = loadCloudSyncConfig();
  const baseUrl = String(serverUrl || cfg.serverUrl).replace(/\/+$/, "");
  const authToken = String(token ?? cfg.token).trim();
  if (!authToken) return { ok: false, code: "MISSING_SYNC_TOKEN" };
  if (channel !== "paper_original" && channel !== "student_answer") {
    return { ok: false, code: "INVALID_CHANNEL" };
  }
  if (!sessionId || !pageId || !file) {
    return { ok: false, code: "MISSING_REQUIRED_FIELDS" };
  }

  const fd = new FormData();
  fd.append("channel", channel);
  fd.append("subject", subject);
  fd.append("session_id", String(sessionId));
  fd.append("page_id", String(pageId));
  fd.append("rev", String(rev));
  if (expectedSha256) fd.append("expected_sha256", String(expectedSha256));
  fd.append("file", file, filename);

  const resp = await fetchImpl(`${baseUrl}/api/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}` },
    body: fd
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) return { ok: false, status: resp.status, detail: data?.detail || "UPLOAD_FAILED" };
  return data;
}

export async function pullCloudManifest({ serverUrl, token, sinceId = 0, fetchImpl = globalThis.fetch } = {}) {
  const cfg = loadCloudSyncConfig();
  const baseUrl = String(serverUrl || cfg.serverUrl).replace(/\/+$/, "");
  const authToken = String(token ?? cfg.token).trim();
  if (!authToken) return { ok: false, code: "MISSING_SYNC_TOKEN", items: [] };

  const resp = await fetchImpl(`${baseUrl}/api/manifest?since_id=${encodeURIComponent(sinceId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) return { ok: false, status: resp.status, items: [], detail: data?.detail || "MANIFEST_FAILED" };
  return data;
}

// Read-only SymPy equivalence helper (never outputs score/deduction/keyword_count; errors => UNKNOWN)
export async function callMath2SympyCheck({ serverUrl, token, exprA, exprB, exactRequired = true, fetchImpl = globalThis.fetch } = {}) {
  const cfg = loadCloudSyncConfig();
  const baseUrl = String(serverUrl || cfg.serverUrl).replace(/\/+$/, "");
  const authToken = String(token ?? cfg.token).trim();
  if (!authToken) {
    return { tool_id: "math2_sympy_readonly", tool_version: "1.0.0", status: "UNKNOWN", evidence_payload: { reason: "MISSING_SYNC_TOKEN" } };
  }
  try {
    const resp = await fetchImpl(`${baseUrl}/api/tools/math2-equiv`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ expr_a: String(exprA ?? ""), expr_b: String(exprB ?? ""), exact_required: Boolean(exactRequired) })
    });
    if (!resp.ok) {
      return { tool_id: "math2_sympy_readonly", tool_version: "1.0.0", status: "UNKNOWN", evidence_payload: { reason: `HTTP_${resp.status}` } };
    }
    return await resp.json();
  } catch {
    return { tool_id: "math2_sympy_readonly", tool_version: "1.0.0", status: "UNKNOWN", evidence_payload: { reason: "NETWORK_ERROR" } };
  }
}
