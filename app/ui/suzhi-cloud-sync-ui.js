/* Pure Browser ESM Cloud Sync Settings Modal for Suzhi Grading Center (zero node:* imports, zero hardcoded tokens) */
import { checkCloudHealth, loadCloudSyncConfig, pullCloudManifest, saveCloudSyncConfig } from "../services/suzhi-cloud-sync.js";

export function openCloudSyncSettingsModal({ onStatus } = {}) {
  const existing = document.getElementById("szCloudSyncModal");
  if (existing) existing.remove();

  const cfg = loadCloudSyncConfig();
  const wrap = document.createElement("div");
  wrap.id = "szCloudSyncModal";
  wrap.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(2,6,23,.72);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px";
  wrap.innerHTML = `
    <div style="background:#0f172a;color:#e2e8f0;border:1px solid rgba(148,197,255,.28);border-radius:14px;max-width:440px;width:100%;padding:18px;box-shadow:0 20px 50px rgba(0,0,0,.45)">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <strong style="font-size:16px">☁️ 三端云同步设置（武汉服务器）</strong>
        <button type="button" id="szCsClose" class="btn sm">关闭</button>
      </div>
      <div style="font-size:12px;color:#94a3b8;margin-bottom:12px">
        令牌仅保存在当前设备的浏览器本地，不会写入代码仓库。手机/平板/电脑填写同一令牌即可同步。
      </div>
      <label style="display:block;font-size:12px;margin-bottom:6px">服务器地址
        <input id="szCsUrl" type="url" value="${cfg.serverUrl.replace(/"/g, "&quot;")}" style="width:100%;margin-top:4px;padding:8px;border-radius:8px;border:1px solid #334155;background:#020617;color:#e2e8f0;box-sizing:border-box" />
      </label>
      <label style="display:block;font-size:12px;margin:10px 0 12px">同步令牌（SUZHI_SYNC_TOKEN）
        <input id="szCsToken" type="password" value="${cfg.token.replace(/"/g, "&quot;")}" placeholder="在阿里云 Workbench 运行 cat /opt/suzhi-hub/.env 查看" style="width:100%;margin-top:4px;padding:8px;border-radius:8px;border:1px solid #334155;background:#020617;color:#e2e8f0;box-sizing:border-box" />
      </label>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" id="szCsSave" class="btn sm primary">💾 保存</button>
        <button type="button" id="szCsTest" class="btn sm">🔌 测试连接</button>
        <button type="button" id="szCsManifest" class="btn sm">📥 查看已同步</button>
      </div>
      <pre id="szCsOut" style="margin-top:12px;background:#020617;border:1px solid #1e293b;border-radius:8px;padding:8px;font-size:12px;white-space:pre-wrap;color:#cbd5e1">状态：待操作</pre>
    </div>
  `;
  document.body.appendChild(wrap);

  const out = wrap.querySelector("#szCsOut");
  const getInputs = () => ({
    serverUrl: wrap.querySelector("#szCsUrl").value.trim(),
    token: wrap.querySelector("#szCsToken").value.trim()
  });

  wrap.querySelector("#szCsClose").addEventListener("click", () => wrap.remove());
  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); });

  wrap.querySelector("#szCsSave").addEventListener("click", () => {
    const saved = saveCloudSyncConfig(getInputs());
    out.textContent = `已保存：${saved.serverUrl}（令牌${saved.token ? "已配置" : "未填写"}）`;
    if (onStatus) onStatus(saved);
  });

  wrap.querySelector("#szCsTest").addEventListener("click", async () => {
    out.textContent = "正在检测服务器连通性...";
    try {
      const res = await checkCloudHealth({ serverUrl: getInputs().serverUrl });
      out.textContent = res.ok
        ? `✅ 连接成功：${res.service}（双通道：${(res.dual_channel || []).join(" / ")}，鉴权：${res.auth_enabled ? "已开启" : "关闭"}）`
        : `❌ 连接异常：${JSON.stringify(res)}`;
    } catch (err) {
      out.textContent = `❌ 网络错误：${String(err?.message || err)}`;
    }
  });

  wrap.querySelector("#szCsManifest").addEventListener("click", async () => {
    const { serverUrl, token } = getInputs();
    if (!token) {
      out.textContent = "⚠️ 请先填写同步令牌";
      return;
    }
    out.textContent = "正在拉取云端清单...";
    try {
      const res = await pullCloudManifest({ serverUrl, token, sinceId: 0 });
      if (!res.ok) {
        out.textContent = `❌ 拉取失败：${res.detail || res.code || res.status}`;
        return;
      }
      const items = res.items || [];
      const orig = items.filter((x) => x.channel === "paper_original").length;
      const ans = items.filter((x) => x.channel === "student_answer").length;
      out.textContent = `✅ 云端共 ${items.length} 份文件（原卷 ${orig} 份 / 答卷 ${ans} 份）`;
    } catch (err) {
      out.textContent = `❌ 网络错误：${String(err?.message || err)}`;
    }
  });
}
