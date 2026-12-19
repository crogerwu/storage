import { T } from "./i18n.js";

let lang = localStorage.getItem("storage-lang") || "zh";
if (!T[lang]) lang = "zh";
let mode = localStorage.getItem("storage-mode") || "use";
// Interface style: "command" (military command center) or "drive"
// (traditional folder-first file manager, Drive/OneDrive-like).
let view = localStorage.getItem("storage-view") || "command";
if (!["command", "drive"].includes(view)) view = "command";
let data = null;
// Live synced state (Firestore) overrides local defaults after login.
let live = JSON.parse(localStorage.getItem("storage-live") || "null") ||
  { pickStatus: {}, jobs: [], checkins: {}, placements: [] };
let ui = { query: "", node: "all", path: "", sort: "name", depth: "L2", checked: new Set(), upload: null,
  urlFetch: { url: "", filename: "", error: "" },
  drive: { node: "all", path: "", query: "", sort: "name", layout: "list", selected: null } };

const $ = (s) => document.querySelector(s);
const t = (k) => T[lang][k] || T.en[k] || k;
const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtGb = (gb) => gb == null ? "—" : (gb >= 100 ? gb.toFixed(0) : gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)) + " GB";
const fmtBytes = (b) => {
  if (b == null) return "—";
  if (b >= 1e9) return (b / 1e9).toFixed(2) + " GB";
  if (b >= 1e6) return (b / 1e6).toFixed(1) + " MB";
  if (b >= 1e3) return (b / 1e3).toFixed(0) + " KB";
  return b + " B";
};
const fmtDate = (iso) => iso ? new Intl.DateTimeFormat(lang === "zh" ? "zh-Hant" : lang, { dateStyle: "medium" }).format(new Date(iso)) : "—";
const nodeName = (code) => data.nodes.find((n) => n.code === code)?.name || code;

function persistLive() {
  localStorage.setItem("storage-live", JSON.stringify(live));
  if (window.__storageSyncSave) window.__storageSyncSave(live);
}
window.__storageSetLive = (state) => { if (state) { live = state; localStorage.setItem("storage-live", JSON.stringify(live)); render(); } };
// Private inventory (nodes/alerts/picks/files) only ever arrives after
// login — decrypted from the public inventory.enc.json with the
// members-only Firestore key (primary), or the Firestore
// storage-inventory doc (fallback) — never from the public data.json shell.
window.__storageSetInventory = (inv) => { if (inv && Array.isArray(inv.nodes)) { data = inv; render(); } };
// One-time setup hint when the shared space has no storage-key doc yet;
// Muse seeds it once via the setup-file import below, then this hides.
window.addEventListener("storage-key", () => {
  const el = $("#keyHint");
  if (!el) return;
  const missing = window.__storageKeyState === "missing" && window.__storageAuth?.state === "in";
  el.hidden = !missing;
  el.textContent = missing ? t("keySetupHint") : "";
});
async function maybeImportInventory(file) {
  if (!file || !file.name.toLowerCase().endsWith(".json")) return false;
  try {
    const inv = JSON.parse(await file.text());
    const setupKey = typeof inv.setupKey === "string" ? inv.setupKey : "";
    const hasInventory = Array.isArray(inv.nodes) && Array.isArray(inv.files);
    if (!hasInventory && !setupKey) return false;
    if (hasInventory) {
      const { setupKey: _omit, ...clean } = inv; // key never stored inside inventory doc
      window.__storageSetInventory(clean);
      if (window.__storageSeedInventory) await window.__storageSeedInventory(clean);
    }
    // Setup file (sync-inventory.py --setup): seed the decryption key
    // once; from then on the PWA auto-syncs the encrypted export.
    if (setupKey && window.__storageSeedKey) await window.__storageSeedKey(setupKey);
    return true;
  } catch { return false; }
}

function dossier(no, title, body, open = true) {
  return `<details class="dossier" ${open ? "open" : ""}><summary><span class="no">${no}</span>${esc(title)}</summary><div class="body">${body}</div></details>`;
}

function sitrep() {
  const used = data.nodes.reduce((s, n) => s + (n.usedGb || 0), 0);
  const reclaim = data.picks.reduce((s, p) => s + p.reclaimGb, 0);
  return `<div class="sitrep">
    <div class="stat"><b>${data.nodes.length}</b><span>${t("nodes")}</span></div>
    <div class="stat"><b>${fmtGb(used)}</b><span>${t("used")}</span></div>
    <div class="stat"><b>${data.alerts.length}</b><span>${t("alerts")}</span></div>
    <div class="stat"><b>${fmtGb(reclaim)}</b><span>${t("reclaimable")}</span></div>
    <div class="stat"><b>${live.jobs.filter((j) => j.status === "pending").length}</b><span>${t("queue")} · ${t("pending")}</span></div>
  </div>`;
}

function searchResults() {
  const q = ui.query.trim().toLowerCase();
  if (!q) return "";
  const files = data.files.filter((f) => f.name.toLowerCase().includes(q));
  const nodes = data.nodes.filter((n) => (n.name + n.identity).toLowerCase().includes(q));
  const alerts = data.alerts.filter((a) => (a.title + a.detail).toLowerCase().includes(q));
  if (!files.length && !nodes.length && !alerts.length) return `<p class="muted">${t("noResults")}</p>`;
  return [
    ...nodes.map((n) => `<div class="node"><h3>${esc(n.name)}</h3><p class="muted">${esc(n.identity)} · ${t("conn_" + n.connStatus)} · ${fmtGb(n.usedGb)}</p></div>`),
    ...files.map((f) => `<div class="node"><h3>${f.kind === "folder" ? "📁" : "📄"} ${esc(f.name)}</h3><p class="muted">${esc(nodeName(f.nodeCode))} · ${fmtBytes(f.sizeBytes)} · <span class="tag">${esc(f.domain)}</span></p></div>`),
    ...alerts.map((a) => `<div class="alert ${a.kind}"><b>${esc(a.title)}</b><p class="muted">${esc(a.detail)}</p></div>`)
  ].join("");
}

function fileBrowser() {
  let list = data.files.filter((f) =>
    (ui.node === "all" ? f.parentPath === "" : f.nodeCode === ui.node && f.parentPath === ui.path));
  const sorters = {
    name: (a, b) => a.name.localeCompare(b.name),
    size: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0),
    date: (a, b) => String(b.modifiedAt || "").localeCompare(String(a.modifiedAt || ""))
  };
  list = [...list].sort(sorters[ui.sort]);
  const crumbs = ui.path ? ui.path.split("/").map((p, i, arr) =>
    `<button data-crumb="${esc(arr.slice(0, i + 1).join("/"))}">${esc(p)}</button>`).join(" / ") : "";
  const rows = list.map((f) => `<tr class="${f.kind}">
    <td ${f.kind === "folder" ? `data-open="${esc(f.path)}" data-node="${esc(f.nodeCode)}"` : ""}>${f.kind === "folder" ? "📁" : f.kind === "mount" ? "🔗" : "📄"} ${esc(f.name)}${f.itemCount != null ? ` <span class="muted">· ${f.itemCount} ${t("items")}</span>` : ""}</td>
    <td class="mono">${fmtBytes(f.sizeBytes)}</td>
    <td>${fmtDate(f.modifiedAt)}</td>
    <td><span class="tag">${esc(f.domain)}</span><span class="muted">${esc(nodeName(f.nodeCode))}</span></td></tr>`).join("");
  return `<div class="row">
      <select id="nodeSel"><option value="all">${t("allNodes")}</option>
      ${data.nodes.map((n) => `<option value="${n.code}" ${ui.node === n.code ? "selected" : ""}>${esc(n.name)}</option>`).join("")}</select>
      <select id="sortSel">
        <option value="name" ${ui.sort === "name" ? "selected" : ""}>${t("sortName")}</option>
        <option value="size" ${ui.sort === "size" ? "selected" : ""}>${t("sortSize")}</option>
        <option value="date" ${ui.sort === "date" ? "selected" : ""}>${t("sortDate")}</option></select>
      <span class="crumbs">${ui.path ? `<button data-crumb="">⌂</button> / ${crumbs}` : ""}</span>
    </div>
    <table><tr><th>${t("name")}</th><th>${t("size")}</th><th>${t("modified")}</th><th>${t("domain")}</th></tr>${rows || `<tr><td colspan="4" class="muted">${t("noResults")}</td></tr>`}</table>`;
}

// Rule-based placement advisor (mirrors the Space version).
function advise(file) {
  const name = file.name.toLowerCase();
  const ext = name.split(".").pop();
  const gb = file.size / 1e9;
  if (/passport|ausweis|證件|護照|vertrag|contract|合約|steuer|tax/.test(name))
    return { node: "mega", folder: "證件合約（加密）", reason: t("recSensitive") };
  if (/life-study|life study|召會|gemeinde|hymn|詩歌|kinderlieder/.test(name))
    return { node: "church-domain", folder: "召會材料", reason: t("recChurch") };
  if (/教材|教學|tutorial|worksheet|講義/.test(name))
    return { node: "commons", folder: "Commons 候選（待核准）", reason: t("recPublic") };
  if (["mp4", "mov", "mkv", "avi", "webm"].includes(ext))
    return gb > 1 ? { node: "pcloud", folder: "冷封存/影片", reason: t("recLarge") + " · " + t("recVideo") }
                  : { node: "dropbox", folder: "Camera Uploads", reason: t("recVideo") };
  if (["jpg", "jpeg", "png", "heic", "webp", "gif"].includes(ext))
    return { node: "dropbox", folder: "Camera Uploads", reason: t("recPhoto") };
  if (["zip", "tar", "gz", "7z", "iso"].includes(ext) && gb > 1)
    return { node: "pcloud", folder: "冷封存", reason: t("recLarge") };
  if (["js", "ts", "py", "html", "css", "json", "md"].includes(ext))
    return { node: "github", folder: "repo", reason: t("recCode") };
  if (["pdf", "docx", "xlsx", "pptx", "odt", "txt"].includes(ext))
    return { node: "gdrive-c", folder: "工作文件", reason: t("recDoc") };
  return { node: "muse", folder: "workspace/user 收件匣", reason: t("recDefault") };
}

function uploadAdvisor() {
  const u = ui.upload;
  let panels = "";
  if (u) {
    const rec = advise(u);
    panels = `<div class="advice">
      <div class="panel"><h3>🪽 ${t("recommend")}</h3>
        <p><b>${esc(u.name)}</b> <span class="mono">${fmtBytes(u.size)}</span></p>
        <p>${t("targetNode")}：<b>${esc(nodeName(rec.node))}</b><br>${t("folder")}：${esc(rec.folder)}</p>
        <p class="muted">${t("reason")}：${esc(rec.reason)}</p>
        <button class="btn brass" id="acceptRec">${t("acceptRec")}</button></div>
      <div class="panel"><h3>${t("manual")}</h3>
        <p><b>${esc(u.name)}</b> <span class="mono">${fmtBytes(u.size)}</span></p>
        <div class="row"><label>${t("targetNode")}<br><select id="manualNode">
          ${data.nodes.map((n) => `<option value="${n.code}" ${n.code === rec.node ? "selected" : ""}>${esc(n.name)}</option>`).join("")}</select></label>
        <label>${t("folder")}<br><input type="text" id="manualFolder" value="${esc(rec.folder)}"></label></div>
        <button class="btn" id="addManual">${t("addManual")}</button></div>
    </div>`;
  }
  return `<div class="drop" id="dropZone">${t("dropHere")}<br><span class="muted">${t("chooseFile")}</span>
    <input type="file" id="fileInput" hidden></div>${panels}${urlFetchRow()}`;
}

// 貼連結抓檔： paste a URL, Muse fetches it into the inbox and advises
// placement. Creates a pending url-fetch job in live state (Firestore
// synced); the download itself runs Muse-side (fetch-url-jobs.py).
function urlFetchRow() {
  const signedIn = window.__storageAuth?.state === "in";
  const f = ui.urlFetch;
  return `<div class="urlfetch">
    <h3>🔗 ${t("urlFetch")}</h3>
    <div class="row">
      <input type="url" id="fetchUrl" placeholder="${esc(t("urlPh"))}" value="${esc(f.url)}" ${signedIn ? "" : "disabled"}>
      <input type="text" id="fetchFilename" placeholder="${esc(t("filenamePh"))}" value="${esc(f.filename)}" ${signedIn ? "" : "disabled"}>
      <button class="btn brass" id="fetchBtn" ${signedIn ? "" : "disabled"}>${t("fetchBtn")}</button>
    </div>
    <p class="muted">${signedIn ? t("urlFetchHint") : t("urlFetchLogin")}</p>
    ${f.error ? `<p class="muted">⚠ ${esc(f.error)}</p>` : ""}
  </div>`;
}

function queue() {
  if (!live.jobs.length) return `<p class="muted">${t("queueEmpty")}</p>`;
  return live.jobs.map((j) => `<div class="node"><h3>${j.kind === "cleanup" ? "🧹" : j.kind === "url-fetch" ? "🔗" : "📦"} ${esc(j.title)}</h3>
    <p class="muted">${esc(j.detail || "")} · <span class="tag ${j.status === "done" ? "ok" : "warn"}">${t(j.status) || j.status}</span>
    <span class="mono">${fmtDate(j.createdAt)}</span></p></div>`).join("");
}

function alertsHtml() {
  return data.alerts.map((a) => `<div class="alert ${a.kind}">
    <span class="tag ${a.kind === "single_copy" ? "danger" : "warn"}">${t("kind_" + a.kind)}</span>
    <b>${esc(a.title)}</b> <span class="muted">${esc(nodeName(a.nodeCode))}</span>
    <p class="muted">${esc(a.detail)}</p></div>`).join("");
}

function nodesHtml() {
  return data.nodes.map((n) => {
    const pct = n.quotaGb && n.usedGb != null ? Math.min(100, n.usedGb / n.quotaGb * 100) : null;
    const ci = live.checkins[n.code];
    return `<div class="node"><h3>${esc(n.name)}
      <span class="tag ${n.connStatus === "connected" ? "ok" : n.connStatus === "legacy" ? "danger" : "warn"}">${t("conn_" + n.connStatus)}</span></h3>
      <p class="muted">${t("identity")}：${esc(n.identity)}${n.planLabel ? ` · ${t("plan")}：${esc(n.planLabel)}` : ""}
      ${n.usedGb != null ? ` · ${t("used")} <span class="mono">${fmtGb(n.usedGb)}${n.quotaGb ? " / " + n.quotaGb + " GB" : ""}</span>` : ""}</p>
      ${pct != null ? `<div class="bar"><i class="${pct > 80 ? "hot" : ""}" style="width:${pct}%"></i></div>` : ""}
      <p>${esc(n.roleNote)}</p>
      ${n.nextStep ? `<p class="muted">▸ ${t("nextStep")}：${esc(n.nextStep)}</p>` : ""}
      ${n.warning ? `<p class="muted">⚠ ${t("warning")}：${esc(n.warning)}</p>` : ""}
      <div class="row"><button class="btn ghost small" data-checkin="${n.code}">${t("checkin")}</button>
      ${ci ? `<span class="muted">${t("lastCheckin")}：${fmtDate(ci)}</span>` : ""}</div></div>`;
  }).join("");
}

function fabricMap() {
  const rings = [
    { r: 150, label: t("wallMaria"), codes: ["commons", "github", "github-a"] },
    { r: 108, label: t("wallRose"), codes: ["church-domain", "wch", "sharepoint", "gdrive-b"] },
    { r: 64, label: t("wallSina"), codes: ["muse", "gdrive-c", "gdrive-a", "dropbox", "mega", "pcloud", "onedrive", "icedrive", "zenfone", "redmi", "ext-drive", "nas"] }
  ];
  const cx = 190, cy = 175;
  let svg = `<svg viewBox="0 0 380 350" style="width:100%;max-width:460px;display:block;margin:auto" role="img">`;
  for (const ring of rings) {
    svg += `<circle cx="${cx}" cy="${cy}" r="${ring.r}" fill="none" stroke="#b08d4f" stroke-width="1.6" stroke-dasharray="5 4"/>
      <text x="${cx}" y="${cy - ring.r + 14}" text-anchor="middle" font-size="10.5" fill="#8a6d3b">${esc(ring.label)}</text>`;
    ring.codes.forEach((code, i) => {
      const a = (i / ring.codes.length) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(a) * ring.r, y = cy + Math.sin(a) * ring.r;
      const n = data.nodes.find((v) => v.code === code);
      const col = n?.connStatus === "connected" ? "#3d7a4a" : n?.connStatus === "legacy" ? "#9c3b2e" : "#b07a2a";
      svg += `<circle cx="${x}" cy="${y}" r="5" fill="${col}" stroke="#fff" stroke-width="1.4"><title>${esc(n?.name || code)}</title></circle>
        <text x="${x}" y="${y - 9}" text-anchor="middle" font-size="9.5" fill="currentColor">${esc(code)}</text>`;
    });
  }
  return svg + "</svg>";
}

// Public shell carries no figures; real levels arrive with the private
// inventory after login (data.picks carry the amounts).
const LEVELS = [
  { id: "L1", gb: null }, { id: "L2", gb: null }, { id: "L3", gb: null }, { id: "L4", gb: null }
];
function cleanup() {
  const layers = LEVELS.map((l) => `<div class="layer ${l.id.toLowerCase()} ${ui.depth === l.id ? "active" : ""}" data-depth="${l.id}">
    <b>${t("level" + l.id)}</b>${l.gb != null ? `<small>${t("reclaimable")} ≈ ${l.gb} GB</small>` : l.id === "L4" ? `<small>${t("l4note")}</small>` : `<small>${t("login")}</small>`}</div>`).join("");
  let detail = "";
  if (ui.depth === "L4") {
    detail = `<p>${t("l4note")}</p><button class="btn brass" id="enablePolicy">${t("enablePolicy")}</button>`;
  } else {
    const picks = data.picks.filter((p) => p.level === ui.depth);
    const selGb = picks.filter((p) => ui.checked.has(p.code)).reduce((s, p) => s + p.reclaimGb, 0);
    detail = `<h3>${t("pickList")} · ${ui.depth}</h3>` + (picks.length ? picks.map((p) => {
      const st = live.pickStatus[p.code] || p.status;
      return `<label class="pick"><input type="checkbox" data-pick="${p.code}" ${ui.checked.has(p.code) ? "checked" : ""} ${st !== "open" ? "disabled" : ""}>
        <span><b class="mono">${p.code}</b> ${esc(p.title)}
        ${st !== "open" ? `<span class="tag ok">${t(st) || st}</span>` : ""}
        <br><span class="muted">${esc(p.detail)}</span>
        <br><span class="muted">⚠ ${t("risk")}：${esc(p.risk)}</span></span>
        <span class="gb">${fmtGb(p.reclaimGb)}</span></label>`;
    }).join("") + `<div class="row"><b>${t("selected")}：${fmtGb(selGb)}</b>
      <button class="btn brass" id="approvePicks" ${selGb ? "" : "disabled"}>${t("approvePicks")}</button></div>`
      : `<p class="muted">${t("noResults")}</p>`);
  }
  return `<div class="iceberg">${layers}</div>${detail}`;
}

function health() {
  const rows = data.nodes.filter((n) => n.usedGb != null).map((n) => {
    const pct = n.quotaGb ? Math.min(100, n.usedGb / n.quotaGb * 100) : null;
    return `<tr><td>${esc(n.name)}</td><td class="mono">${fmtGb(n.usedGb)}${n.quotaGb ? " / " + n.quotaGb + " GB" : ""}</td>
      <td>${pct != null ? `<div class="bar"><i class="${pct > 80 ? "hot" : ""}" style="width:${pct}%"></i></div>` : "—"}</td>
      <td><span class="tag ${n.connStatus === "connected" ? "ok" : "warn"}">${t("conn_" + n.connStatus)}</span></td></tr>`;
  }).join("");
  return `<table><tr><th>${t("nodes")}</th><th>${t("used")} / ${t("quota")}</th><th></th><th>${t("status")}</th></tr>${rows}</table>
    <p class="muted">Snapshot ${fmtDate(data.snapshot.takenAt)} · Muse ${data.snapshot.museUsedGb}/${data.snapshot.museTotalGb} GB · workspace ${data.snapshot.workspaceFiles.toLocaleString()} ${t("items")} / ${data.snapshot.workspaceGb} GB</p>`;
}


// ---- Traditional Drive-style view (folder-first file manager) ----
// Same data model as the command center: data.nodes + data.files
// ({name,kind,nodeCode,path,parentPath,sizeBytes,modifiedAt,domain,itemCount}).
// Works on the public shell (generic nodes, no files) and after login
// with the decrypted inventory; nodes without an index say so honestly.
function nodeGroup(n) {
  if (n.kind === "brain" || n.code.startsWith("muse")) return "groupMuse";
  if (["physical", "nas", "device"].includes(n.kind) || n.code.startsWith("station-")) return "groupDevice";
  if (["commons", "wch", "church-domain"].includes(n.code)) return "groupDomain";
  return "groupCloud";
}
function fileIcon(f) {
  if (f.kind === "folder") return "📁";
  if (f.kind === "mount") return "🔗";
  const ext = (f.name.split(".").pop() || "").toLowerCase();
  if (["jpg", "jpeg", "png", "heic", "webp", "gif", "svg"].includes(ext)) return "🖼";
  if (["mp4", "mov", "mkv", "avi", "webm"].includes(ext)) return "🎬";
  if (["mp3", "wav", "m4a", "flac", "ogg"].includes(ext)) return "🎵";
  if (ext === "pdf") return "📕";
  if (["xls", "xlsx", "csv", "ods"].includes(ext)) return "📊";
  if (["ppt", "pptx", "odp"].includes(ext)) return "📽";
  if (["zip", "tar", "gz", "7z", "iso", "rar"].includes(ext)) return "🗜";
  if (["js", "ts", "py", "html", "css", "json", "md", "sh"].includes(ext)) return "💻";
  return "📄";
}
// Entries for the current drive location. Explicit index rows plus
// folders derived from deeper paths (so a node whose index only lists
// files still shows a folder tree).
function driveEntries() {
  const d = ui.drive;
  const q = d.query.trim().toLowerCase();
  let list;
  if (q) {
    list = data.files.filter((f) =>
      (d.node === "all" || f.nodeCode === d.node) &&
      (f.name + " " + (f.path || "")).toLowerCase().includes(q));
  } else if (d.node === "all") {
    list = data.files.filter((f) => (f.parentPath || "") === "");
    const seen = new Set(list.map((f) => f.nodeCode + "|" + f.path));
    for (const f of data.files) {
      const p = f.parentPath || "";
      if (!p) continue;
      const child = p.split("/")[0];
      const key = f.nodeCode + "|" + child;
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ name: child, kind: "folder", nodeCode: f.nodeCode,
          path: child, parentPath: "", sizeBytes: null, modifiedAt: null, domain: f.domain || "" });
      }
    }
  } else {
    const mine = data.files.filter((f) => f.nodeCode === d.node);
    list = mine.filter((f) => (f.parentPath || "") === d.path);
    const seen = new Set(list.map((f) => f.path));
    const prefix = d.path ? d.path + "/" : "";
    for (const f of mine) {
      const p = f.parentPath || "";
      if (p === d.path || !p.startsWith(prefix)) continue;
      const child = prefix + p.slice(prefix.length).split("/")[0];
      if (!seen.has(child)) {
        seen.add(child);
        list.push({ name: child.split("/").pop(), kind: "folder", nodeCode: d.node,
          path: child, parentPath: d.path, sizeBytes: null, modifiedAt: null, domain: f.domain || "" });
      }
    }
  }
  const sorters = {
    name: (a, b) => (a.kind === "folder" ? 0 : 1) - (b.kind === "folder" ? 0 : 1) || a.name.localeCompare(b.name),
    size: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0),
    date: (a, b) => String(b.modifiedAt || "").localeCompare(String(a.modifiedAt || ""))
  };
  return [...list].sort(sorters[d.sort]);
}
function driveDetail() {
  const d = ui.drive;
  if (!d.selected) return "";
  const f = data.files.find((v) => v.nodeCode === d.selected.node && v.path === d.selected.path);
  if (!f) return "";
  const rec = f.kind === "folder" ? null : advise({ name: f.name, size: f.sizeBytes || 0 });
  return `<aside class="drive-detail">
    <div class="row"><b>${fileIcon(f)} ${esc(f.name)}</b><span class="spacer"></span>
      <button class="btn ghost small" id="driveCloseDetail">${t("close")}</button></div>
    <p class="muted">${t("detail")}</p>
    <table>
      <tr><td>${t("path")}</td><td class="mono">${esc(f.path || f.name)}</td></tr>
      <tr><td>${t("nodes")}</td><td>${esc(nodeName(f.nodeCode))}</td></tr>
      <tr><td>${t("size")}</td><td class="mono">${fmtBytes(f.sizeBytes)}${f.itemCount != null ? ` · ${f.itemCount} ${t("items")}` : ""}</td></tr>
      <tr><td>${t("modified")}</td><td>${fmtDate(f.modifiedAt)}</td></tr>
      ${f.domain ? `<tr><td>${t("domain")}</td><td><span class="tag">${esc(f.domain)}</span></td></tr>` : ""}
    </table>
    ${rec ? `<p class="muted">🪽 ${t("placementAdvice")}：<b>${esc(nodeName(rec.node))}</b> / ${esc(rec.folder)}<br>${t("reason")}：${esc(rec.reason)}</p>` : ""}
  </aside>`;
}
function driveMain() {
  const d = ui.drive;
  const crumbs = d.path ? d.path.split("/").map((p, i, arr) =>
    `<button data-dcrumb="${esc(arr.slice(0, i + 1).join("/"))}">${esc(p)}</button>`).join(" / ") : "";
  const rootLabel = d.node === "all" ? t("allNodes") : nodeName(d.node);
  const list = driveEntries();
  const nodeHasIndex = d.node === "all"
    ? data.files.length > 0
    : data.files.some((f) => f.nodeCode === d.node);
  let body;
  if (!list.length) {
    body = `<div class="drive-empty">${d.query.trim() ? t("noResults") : nodeHasIndex ? t("emptyFolder") : "🗂 " + t("noIndex")}</div>`;
  } else if (d.layout === "grid") {
    body = `<div class="drive-grid">${list.map((f) => `
      <button class="drive-card" data-dopen="${esc(f.path)}" data-dnode="${esc(f.nodeCode)}" data-dkind="${esc(f.kind)}">
        <span class="drive-icon">${fileIcon(f)}</span>
        <span class="drive-cardname">${esc(f.name)}</span>
        <span class="muted">${fmtBytes(f.sizeBytes)} · ${esc(nodeName(f.nodeCode))}</span>
      </button>`).join("")}</div>`;
  } else {
    body = `<table class="drive-table"><tr><th>${t("name")}</th><th>${t("size")}</th><th>${t("modified")}</th><th>${t("nodes")}</th></tr>
      ${list.map((f) => `<tr>
        <td><button class="drive-name" data-dopen="${esc(f.path)}" data-dnode="${esc(f.nodeCode)}" data-dkind="${esc(f.kind)}">${fileIcon(f)} ${esc(f.name)}${f.itemCount != null ? ` <span class="muted">· ${f.itemCount} ${t("items")}</span>` : ""}</button></td>
        <td class="mono">${fmtBytes(f.sizeBytes)}</td>
        <td>${fmtDate(f.modifiedAt)}</td>
        <td><span class="tag">${esc(nodeName(f.nodeCode))}</span>${f.domain ? `<span class="tag">${esc(f.domain)}</span>` : ""}</td></tr>`).join("")}
      </table>`;
  }
  return `<div class="crumbs drive-crumbs"><button data-dcrumb="">⌂ ${esc(rootLabel)}</button>${crumbs ? " / " + crumbs : ""}</div>
    ${body}${driveDetail()}`;
}
function driveView() {
  const d = ui.drive;
  const groups = ["groupMuse", "groupCloud", "groupDevice", "groupDomain"];
  const sidebar = `<aside class="drive-side">
    <button class="drive-node ${d.node === "all" ? "active" : ""}" data-dnode-sel="all">🗂 ${t("allNodes")}
      <span class="muted">${data.files.length} ${t("items")}</span></button>
    ${groups.map((g) => {
      const ns = data.nodes.filter((n) => nodeGroup(n) === g);
      if (!ns.length) return "";
      return `<div class="drive-group">${t(g)}</div>` + ns.map((n) => {
        const count = data.files.filter((f) => f.nodeCode === n.code).length;
        return `<button class="drive-node ${d.node === n.code ? "active" : ""}" data-dnode-sel="${esc(n.code)}">
          <span>${esc(n.name)}</span>
          <span class="muted">${count ? count + " " + t("items") : t("noIndex")}${n.usedGb != null ? " · " + fmtGb(n.usedGb) + (n.quotaGb ? " / " + n.quotaGb + " GB" : "") : ""}</span>
        </button>`;
      }).join("");
    }).join("")}
  </aside>`;
  return `<section class="drive">
    ${sidebar}
    <div class="drive-content">
      <div class="drive-toolbar">
        <input class="search" id="driveSearch" placeholder="${esc(t("driveSearchPh"))}" value="${esc(d.query)}">
        <select id="driveSort">
          <option value="name" ${d.sort === "name" ? "selected" : ""}>${t("sortName")}</option>
          <option value="size" ${d.sort === "size" ? "selected" : ""}>${t("sortSize")}</option>
          <option value="date" ${d.sort === "date" ? "selected" : ""}>${t("sortDate")}</option></select>
        <button class="btn ghost small ${d.layout === "list" ? "on" : ""}" id="driveListBtn">☰ ${t("listView")}</button>
        <button class="btn ghost small ${d.layout === "grid" ? "on" : ""}" id="driveGridBtn">▦ ${t("gridView")}</button>
      </div>
      <div id="driveMain">${driveMain()}</div>
    </div>
  </section>`;
}
function refreshDriveMain() {
  const el = $("#driveMain");
  if (el) { el.innerHTML = driveMain(); bindDrive(); }
}
function bindDrive() {
  document.querySelectorAll("[data-dnode-sel]").forEach((el) => el.addEventListener("click", () => {
    ui.drive.node = el.dataset.dnodeSel; ui.drive.path = ""; ui.drive.selected = null; render();
  }));
  document.querySelectorAll("[data-dcrumb]").forEach((el) => el.addEventListener("click", () => {
    ui.drive.path = el.dataset.dcrumb; ui.drive.selected = null; refreshDriveMain();
  }));
  document.querySelectorAll("[data-dopen]").forEach((el) => el.addEventListener("click", () => {
    if (el.dataset.dkind === "folder") {
      ui.drive.node = el.dataset.dnode; ui.drive.path = el.dataset.dopen;
      ui.drive.query = ""; ui.drive.selected = null; render();
    } else {
      ui.drive.selected = { node: el.dataset.dnode, path: el.dataset.dopen };
      refreshDriveMain();
    }
  }));
  $("#driveCloseDetail")?.addEventListener("click", () => { ui.drive.selected = null; refreshDriveMain(); });
}

// ---- Auth / join bar (state driven by firebase-sync.js) ----
// window.__storageAuth = { state: "out" | "needInvite" | "in", email, inviteCode }
function copyText(text, btn) {
  const done = () => { const old = btn.textContent; btn.textContent = t("copied"); setTimeout(() => { btn.textContent = old; }, 1600); };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done).catch(() => {});
  else {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); done(); } catch {}
    ta.remove();
  }
}
function renderAuthBar() {
  const a = window.__storageAuth || { state: "out", email: "", inviteCode: "" };
  const show = (id, on) => { const el = $(id); if (el) el.hidden = !on; };
  $("#joinGuide").textContent = a.state === "needInvite" ? t("needInvite") : t("joinGuide");
  show("#joinGuide", a.state !== "in");
  show("#inviteCode", a.state !== "in");
  show("#loginBtn", a.state === "out");
  show("#joinBtn", a.state === "needInvite");
  show("#createSpaceBtn", a.state === "needInvite");
  show("#copyInviteBtn", a.state === "in" && !!a.inviteCode);
  show("#copyLinkBtn", a.state === "in");
  show("#switchBtn", a.state !== "out");
  show("#logoutBtn", a.state !== "out");
  $("#loginBtn").textContent = t("login");
  $("#joinBtn").textContent = t("join");
  $("#createSpaceBtn").textContent = t("createSpace");
  $("#copyInviteBtn").textContent = t("copyInvite");
  $("#copyLinkBtn").textContent = t("copyLink");
  $("#switchBtn").textContent = t("switchAccount");
  $("#logoutBtn").textContent = t("logout");
  $("#syncStatus").textContent = a.state === "in"
    ? "✓ " + a.email + (a.inviteCode ? " · " + t("inviteLabel") + ": " + a.inviteCode : "")
    : a.state === "needInvite" ? "✓ " + a.email : t("readonly");
}
window.addEventListener("storage-auth", renderAuthBar);
// Back to the public shell (used on account switch / sign-out so the
// previous account's inventory never lingers on screen).
window.__storageResetData = async () => {
  try { data = await (await fetch("data.json")).json(); } catch {}
  render();
};

function render() {
  if (!data) return;
  document.documentElement.lang = lang === "zh" ? "zh-Hant" : lang;
  $("#unit").textContent = t("unit");
  $("#appTitle").textContent = t("appTitle");
  $("#motto").textContent = t("motto");
  $("#footer").textContent = t("footer");
  $("#modeUse").textContent = t("use");
  $("#modeManage").textContent = t("manage");
  $("#modeUse").classList.toggle("active", mode === "use");
  $("#modeManage").classList.toggle("active", mode === "manage");
  $("#expandAll").textContent = t("expandAll");
  $("#collapseAll").textContent = t("collapseAll");
  $("#inviteCode").placeholder = t("invitePh");
  $("#viewCommand").textContent = t("viewCommand");
  $("#viewDrive").textContent = t("viewDrive");
  $("#viewCommand").classList.toggle("active", view === "command");
  $("#viewDrive").classList.toggle("active", view === "drive");
  const inDrive = view === "drive";
  $("#modeUse").hidden = inDrive;
  $("#modeManage").hidden = inDrive;
  $("#expandAll").hidden = inDrive;
  $("#collapseAll").hidden = inDrive;
  document.querySelector(".viewsep").hidden = inDrive;
  document.querySelectorAll(".langs button").forEach((b) => b.classList.toggle("active", b.dataset.lang === lang));
  renderAuthBar();
  const app = $("#app");
  app.classList.toggle("drive-mode", inDrive);
  if (inDrive) {
    app.innerHTML = driveView();
  } else if (mode === "use") {
    app.innerHTML =
      dossier("01", t("sitrep"), sitrep()) +
      dossier("02", t("files"), `<input class="search" id="search" placeholder="${esc(t("searchPh"))}" value="${esc(ui.query)}">
        <div id="searchOut">${searchResults()}</div>${fileBrowser()}`) +
      dossier("03", t("upload"), uploadAdvisor()) +
      dossier("04", t("queue"), queue(), live.jobs.length > 0) +
      dossier("05", t("alerts"), alertsHtml(), false);
  } else {
    app.innerHTML =
      dossier("01", t("sitrep"), sitrep()) +
      dossier("02", t("fabric"), fabricMap()) +
      dossier("03", t("registry"), nodesHtml()) +
      dossier("04", t("health"), health()) +
      dossier("05", t("cleanup"), cleanup()) +
      dossier("06", t("queue"), queue(), live.jobs.length > 0) +
      dossier("07", t("alerts"), alertsHtml());
  }
  bind();
}

function addJob(kind, title, detail) {
  live.jobs.unshift({ id: "j" + Date.now(), kind, title, detail, status: "pending", createdAt: new Date().toISOString() });
  persistLive(); render();
}

function bind() {
  if (view === "drive") {
    bindDrive();
    $("#driveSearch")?.addEventListener("input", (e) => { ui.drive.query = e.target.value; refreshDriveMain(); });
    $("#driveSort")?.addEventListener("change", (e) => { ui.drive.sort = e.target.value; refreshDriveMain(); });
    $("#driveListBtn")?.addEventListener("click", () => { ui.drive.layout = "list"; render(); });
    $("#driveGridBtn")?.addEventListener("click", () => { ui.drive.layout = "grid"; render(); });
    return;
  }
  const search = $("#search");
  if (search) search.addEventListener("input", () => { ui.query = search.value; $("#searchOut").innerHTML = searchResults(); });
  $("#nodeSel")?.addEventListener("change", (e) => { ui.node = e.target.value; ui.path = ""; render(); });
  $("#sortSel")?.addEventListener("change", (e) => { ui.sort = e.target.value; render(); });
  document.querySelectorAll("[data-open]").forEach((el) => el.addEventListener("click", () => {
    ui.node = el.dataset.node; ui.path = el.dataset.open; render();
  }));
  document.querySelectorAll("[data-crumb]").forEach((el) => el.addEventListener("click", () => { ui.path = el.dataset.crumb; render(); }));
  document.querySelectorAll("[data-checkin]").forEach((el) => el.addEventListener("click", () => {
    live.checkins[el.dataset.checkin] = new Date().toISOString(); persistLive(); render();
  }));
  document.querySelectorAll("[data-depth]").forEach((el) => el.addEventListener("click", () => { ui.depth = el.dataset.depth; render(); }));
  document.querySelectorAll("[data-pick]").forEach((el) => el.addEventListener("change", () => {
    el.checked ? ui.checked.add(el.dataset.pick) : ui.checked.delete(el.dataset.pick); render();
  }));
  $("#approvePicks")?.addEventListener("click", () => {
    const codes = [...ui.checked];
    codes.forEach((c) => live.pickStatus[c] = "approved");
    ui.checked.clear();
    addJob("cleanup", `${t("cleanupJob")} ${codes.join(", ")}`, codes.map((c) => {
      const p = data.picks.find((v) => v.code === c); return `${c} ${p.title} (${fmtGb(p.reclaimGb)})`;
    }).join("；"));
  });
  $("#enablePolicy")?.addEventListener("click", () => addJob("cleanup", t("levelL4"), t("l4note")));
  const dz = $("#dropZone"), fi = $("#fileInput");
  if (dz && fi) {
    dz.addEventListener("click", () => fi.click());
    fi.addEventListener("change", async () => { const f = fi.files[0]; if (!f) return;
      if (await maybeImportInventory(f)) return;
      ui.upload = { name: f.name, size: f.size }; render(); });
    ["dragover", "dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.toggle("over", ev === "dragover");
      if (ev === "drop" && e.dataTransfer.files[0]) {
        const f = e.dataTransfer.files[0];
        maybeImportInventory(f).then((done) => { if (!done) { ui.upload = { name: f.name, size: f.size }; render(); } });
      }
    }));
  }
  $("#acceptRec")?.addEventListener("click", () => {
    const rec = advise(ui.upload);
    live.placements.unshift({ file: ui.upload.name, size: ui.upload.size, node: rec.node, folder: rec.folder, via: "recommendation", at: new Date().toISOString() });
    const u = ui.upload; ui.upload = null;
    addJob("placement", `${t("placementJob")} ${u.name}`, `→ ${nodeName(rec.node)} / ${rec.folder} · ${fmtBytes(u.size)}`);
  });
  $("#addManual")?.addEventListener("click", () => {
    const node = $("#manualNode").value, folder = $("#manualFolder").value.trim();
    live.placements.unshift({ file: ui.upload.name, size: ui.upload.size, node, folder, via: "manual", at: new Date().toISOString() });
    const u = ui.upload; ui.upload = null;
    addJob("placement", `${t("placementJob")} ${u.name}`, `→ ${nodeName(node)} / ${folder} · ${fmtBytes(u.size)}`);
  });
  // URL fetch ingest: validate http/https only, then queue a pending
  // url-fetch job; Muse downloads it into the inbox and advises placement.
  $("#fetchUrl")?.addEventListener("input", (e) => { ui.urlFetch.url = e.target.value; });
  $("#fetchFilename")?.addEventListener("input", (e) => { ui.urlFetch.filename = e.target.value; });
  const submitFetch = () => {
    if (window.__storageAuth?.state !== "in") return;
    const url = ui.urlFetch.url.trim();
    const filename = ui.urlFetch.filename.trim();
    let parsed = null;
    try { parsed = new URL(url); } catch {}
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
      ui.urlFetch.error = t("urlInvalid"); render(); return;
    }
    ui.urlFetch = { url: "", filename: "", error: "" };
    const label = filename || decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || parsed.hostname);
    live.jobs.unshift({
      id: "j" + Date.now(), kind: "url-fetch", type: "url-fetch",
      title: `${t("urlFetchJob")} ${label}`, detail: url,
      url, filename, status: "pending", createdAt: new Date().toISOString()
    });
    persistLive(); render();
  };
  $("#fetchBtn")?.addEventListener("click", submitFetch);
  $("#fetchUrl")?.addEventListener("keydown", (e) => { if (e.key === "Enter") submitFetch(); });
}

document.querySelectorAll(".langs button").forEach((b) => b.addEventListener("click", () => {
  lang = b.dataset.lang; localStorage.setItem("storage-lang", lang); render();
}));
$("#viewCommand").addEventListener("click", () => { view = "command"; localStorage.setItem("storage-view", view); render(); });
$("#viewDrive").addEventListener("click", () => { view = "drive"; localStorage.setItem("storage-view", view); render(); });
$("#copyInviteBtn").addEventListener("click", (e) => {
  const code = window.__storageAuth?.inviteCode;
  if (code) copyText(code, e.currentTarget);
});
$("#copyLinkBtn").addEventListener("click", (e) => {
  // Site URL only — the invite code is shared separately, never in the URL.
  copyText(location.origin + location.pathname, e.currentTarget);
});
$("#modeUse").addEventListener("click", () => { mode = "use"; localStorage.setItem("storage-mode", mode); render(); });
$("#modeManage").addEventListener("click", () => { mode = "manage"; localStorage.setItem("storage-mode", mode); render(); });
$("#expandAll").addEventListener("click", () => document.querySelectorAll("details.dossier").forEach((d) => d.open = true));
$("#collapseAll").addEventListener("click", () => document.querySelectorAll("details.dossier").forEach((d) => d.open = false));

// Install prompt
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); deferredInstall = e;
  const btn = $("#installBtn"); btn.hidden = false; btn.textContent = t("install");
  btn.onclick = () => { deferredInstall.prompt(); btn.hidden = true; };
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

fetch("data.json").then((r) => r.json()).then((d) => { data = d; render(); })
  .catch(() => { $("#app").innerHTML = "<p>data.json load failed</p>"; });
