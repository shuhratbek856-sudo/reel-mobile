/* Reel Mobile — vanilla SPA. Talks to server.py over /api. */
"use strict";

const $ = (id) => document.getElementById(id);

/* iOS private mode / cookie-blocked Safari can throw on localStorage. */
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  remove(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

/* A WebView that navigates away or times out aborts the in-flight fetch; the
   raw text ("software caused connection abort", "net::ERR_…", "aborted") is
   meaningless to the user, so normalise it to one friendly, retryable message. */
const _ABORT_RE = /connection abort|aborted|ERR_CONNECTION|ERR_NETWORK|Failed to fetch|NetworkError|ECONN/i;
const _friendly = (msg) => (_ABORT_RE.test(String(msg || "")) ? "Aloqa uzildi — qayta urinib ko'ring" : (msg || "xato"));

const api = {
  get: async (path) => {
    let r;
    try { r = await fetch(path); }
    catch (e) { const err = new Error(_friendly(e.message)); err.network = true; throw err; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(_friendly(j.error || `HTTP ${r.status}`));
      err.status = r.status;
      err.data = j;
      throw err;
    }
    return j;
  },
  post: async (path, body) => {
    let r;
    try { r = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }); }
    catch (e) { const err = new Error(_friendly(e.message)); err.network = true; throw err; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(_friendly(j.error || `HTTP ${r.status}`));
      err.status = r.status;
      err.data = j;
      throw err;
    }
    return j;
  },
};

const state = {
  view: "home",
  tab: "home",
  probe: null,
  preset: store.get("rm.preset") || "720",
  job: null,
  jobActive: false,
  pollGen: 0,
  pollFails: 0,
  probeTok: 0,
  libKind: "video",
  homeMode: "video",
  formatId: "",
  presets: [],
  lastMedia: null,
  startedAt: null,
  batch: [],
  mini: false,
  batchActive: false,
  batchGen: 0,
  batchTotal: 0,
  capAsk: false,
  jobPct: null,
  batchPct: null,
  viewDoneUnseen: false,
  libCache: { video: null, audio: null },
  local: false,
};

/* ---------- local (on-device server) mode ----------
   The same Python server can now run INSIDE the Android app, so the WebView
   opens 127.0.0.1 and every "the file lives on the PC" promise becomes wrong.
   The signal is deliberately NOT the hostname: the developer tests the LAN
   build in a desktop browser against http://127.0.0.1:8787 too and must stay
   in remote mode. Authority order:
   1. /api/init → `local` (the server knows — REEL_LOCAL env); authoritative
      in both directions, an explicit false keeps the LAN shell on LAN mode;
   2. ReelBridge.isLocalMode() if the shell exposes it;
   3. last resort: the mere presence of ReelBridge (the old LAN shell always
      pairs with a server that answers step 1, so this only fires for a new
      on-device APK whose server has not answered yet).
   No bridge + no flag = exactly today's behaviour. */
function detectLocal(init) {
  if (init && typeof init.local === "boolean") return init.local;
  try {
    if (window.ReelBridge && typeof ReelBridge.isLocalMode === "function") {
      const v = ReelBridge.isLocalMode();
      if (v === true || v === "true" || v === 1 || v === "1") return true;
      if (v === false || v === "false" || v === 0 || v === "0") return false;
    }
  } catch { /* bridge busy — fall through to presence alone */ }
  return !!window.ReelBridge;
}
const isLocal = () => state.local === true;
function setLocalMode(init) {
  state.local = detectLocal(init);
  const root = document.documentElement;
  root.classList.toggle("local-mode", state.local);
  if (state.local) root.dataset.local = "1"; else delete root.dataset.local;
  paintLocalWording();
}
/* Labels that describe WHERE the file goes cannot stay "download to phone"
   once the phone IS the server. Static blocks swap via CSS (.local-only /
   .remote-only); these are text nodes with icons next to them, so they are
   painted here — LAN mode keeps the original strings verbatim. */
function paintLocalWording() {
  const local = isLocal();
  const pm = $("pm-dl") && $("pm-dl").querySelector("span");
  if (pm) pm.textContent = local ? "Boshqa ilovaga ulashish" : "Telefonga yuklab olish";
  const fb = $("player-fallback") && $("player-fallback").querySelector(".btn");
  if (fb) fb.textContent = local ? "Boshqa ilovada ochish" : "Telefonga yuklab olish";
  const fbp = $("player-fallback") && $("player-fallback").querySelector("p");
  if (fbp) fbp.textContent = local
    ? "Bu format shu ilovada ivda ko\u2018rsatilmaydi — boshqa ilovada ochib ko\u2018ring."
    : "Bu format telefonda ivda ko\u2018rsatilmaydi — faylni yuklab oling.";
  const ds = $("done-save");
  if (ds && ds.firstChild && ds.firstChild.nodeType === 3)
    ds.firstChild.nodeValue = local ? "Faylni ochish" : "Telefonga yuklab olish";
}

/* ---------- router ---------- */
const VIEWS = ["home", "video", "progress", "done", "library", "edit", "settings"];
const MAIN = () => document.querySelector("main");

/* Four bottom tabs. "video" is a sub-page of Reel, "progress"/"done" belong to
   the Yuklash tab — that is exactly why tapping Reel no longer drags the user
   back into the running download screen. */
const VIEW_TAB = { home: "home", video: "home", progress: "jobs", done: "jobs", library: "library", edit: "edit", settings: "settings" };

/* View Transition wrapper: native smooth morph where supported (Chromium 111+),
   otherwise just run the change. `back` reverses the slide direction. */
function vt(fn, back) {
  if (typeof document.startViewTransition === "function") {
    const root = document.documentElement;
    root.classList.toggle("vt-back", !!back);
    root.classList.add("vt-active");
    const t = document.startViewTransition(fn);
    t.finished.finally(() => root.classList.remove("vt-active"));
    return t;
  }
  fn();
  return null;
}
const TAB_ORDER = ["home", "jobs", "library", "edit", "settings"];

function show(view) {
  state.view = view;
  if (view === "done") state.viewDoneUnseen = false;
  vt(() => {
    for (const v of VIEWS) $("view-" + v).classList.toggle("on", v === view);
  });
  $("back").hidden = view !== "video";
  paintJobs();
  const tab = VIEW_TAB[view];
  if (tab && tab !== state.tab) setTab(tab);
  MAIN().scrollTop = 0;
  updateTabActivity();
  if (view === "home") requestAnimationFrame(moveHomeInd);
}
function setTab(tab) {
  state.tab = tab;
  buzz(6);
  if (tab === "home") setTimeout(checkClipboard, 250);
  document.querySelectorAll(".tab").forEach((t) =>
    t.setAttribute("aria-current", t.dataset.tab === tab ? "page" : "false")
  );
  moveTabInd(tab);
  // subtle background parallax: the blob field leans toward the active tab
  const idx = TAB_ORDER.indexOf(tab);
  const bg = document.querySelector(".bg-motion");
  if (bg && idx >= 0) bg.style.transform = "translateX(" + ((idx - 2) * 2.5) + "vw)";
}

/* The active marker must TRAVEL from the old tab to the new one. Painting a
   background on the new tab and letting the old one fade reads as a flicker
   and loses the eye; a single element that slides keeps the gesture readable.
   Same rule for the Video/Audio switch. */
function slide(el, host, btn, animate) {
  if (!el || !btn || !host) return;
  /* An absolutely positioned child is measured from the host's PADDING box,
     while getBoundingClientRect gives border boxes. offsetLeft mixes the two
     and left the marker 1-4 px off; subtracting the border width is exact. */
  const cs = getComputedStyle(host);
  const hb = parseFloat(cs.borderLeftWidth) || 0;
  const vt = parseFloat(cs.borderTopWidth) || 0;
  const hr = host.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  if (!animate) el.classList.add("no-anim");
  el.style.width = br.width + "px";
  el.style.height = br.height + "px";
  el.style.transform = `translate(${br.left - hr.left - hb}px, ${br.top - hr.top - vt}px)`;
  if (!animate) requestAnimationFrame(() => el.classList.remove("no-anim"));
}
let tabIndReady = false;
function moveTabInd(name) {
  const btn = document.querySelector('.tab[data-tab="' + name + '"]');
  slide($("tab-ind"), document.querySelector(".tabs"), btn, tabIndReady);
  tabIndReady = true;
}
let segIndReady = false;
function moveSegInd() {
  const btn = $("seg-" + state.libKind);
  slide($("seg-ind"), document.querySelector(".seg"), btn, segIndReady);
  segIndReady = true;
}
addEventListener("resize", () => { moveTabInd(state.tab); tabIndReady = true; moveSegInd(); }, { passive: true });
/* Yuklash tab: the live job if there is one, otherwise a plain empty state. */
function paintJobs() {
  if (state.view !== "progress") return;
  const live = state.jobActive || state.batchActive;
  $("jobs-live").hidden = !live;
  $("jobs-empty").hidden = live;
}
function goTab(tab) {
  if (state.tab === "edit" && tab !== "edit" && window.leaveEdit) leaveEdit();
  setTab(tab);
  if (tab === "jobs") { show(state.viewDoneUnseen ? "done" : "progress"); return; }
  show(tab);
  if (tab === "library") { moveSegInd(); loadLibrary(); }
  if (tab === "edit") enterEdit();
  if (tab === "settings") renderSettings();
}
$("back").addEventListener("click", () => show("home"));
$("jobs-new").addEventListener("click", () => goTab("home"));
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => goTab(t.dataset.tab))
);

/* the Yuklash tab carries the live percentage, so the answer is visible without
   opening anything (this replaces the old floating pill) */
function updateTabActivity() {
  const jobsTab = document.querySelector('.tab[data-tab="jobs"]');
  const badge = $("jobs-badge");
  if (!jobsTab || !badge) return;
  const running = state.jobActive || state.batchActive;
  jobsTab.classList.toggle("downloading", running);
  jobsTab.classList.toggle("has-count", !running && state.viewDoneUnseen);
  if (running) badge.textContent = state.batchActive ? (state.batchPct == null ? "…" : state.batchPct + "%") : (state.jobPct == null ? "…" : state.jobPct + "%");
  else if (state.viewDoneUnseen) badge.textContent = "✓";
  else badge.textContent = "0";
}

/* ---------- theme — default LIGHT; dark only after an explicit choice ---------- */
function applyTheme() {
  // explicit user choice wins; otherwise follow the system (auto dark/light)
  const pref = store.get("rm.theme");
  const dark = pref ? pref === "dark"
    : (window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("meta-theme").content = dark ? "#0c0d11" : "#f3f3f6";
  $("sw-dark").setAttribute("aria-checked", String(dark));
  /* in the native shell the status/navigation bars are not ours to paint —
     ask the shell so the whole screen flips together, not just the page */
  try { if (window.ReelBridge && ReelBridge.setTheme) ReelBridge.setTheme(dark ? "dark" : "light"); }
  catch { /* browser: nothing to notify */ }
  $("theme").innerHTML = dark
    ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'
    : '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z"/></svg>';
}
function setTheme(dark) {
  store.set("rm.theme", dark ? "dark" : "light");
  buzz(6);
  const root = document.documentElement;
  root.classList.add("theme-morph");
  setTimeout(() => root.classList.remove("theme-morph"), 260);
  applyTheme();
}
$("theme").addEventListener("click", () =>
  setTheme(document.documentElement.dataset.theme !== "dark")
);
$("sw-dark").addEventListener("click", () =>
  setTheme(document.documentElement.dataset.theme !== "dark")
);
/* follow the system until the user picks one explicitly */
try {
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change",
    () => { if (!store.get("rm.theme")) applyTheme(); });
} catch { /* older engines */ }

/* ---------- haptics ---------- */
function buzz(ms) { try { if (navigator.vibrate) navigator.vibrate(ms || 8); } catch { /* no vibration */ } }

/* ---------- clipboard auto-detect (v3.4) ---------- */
let clipOffered = "";
function checkClipboard() {
  const chip = $("clip-chip");
  if (!chip || !window.ReelBridge || typeof ReelBridge.getClipboard !== "function") return;
  let text = "";
  try { text = ReelBridge.getClipboard() || ""; } catch { return; }
  const m = text.match(/https?:\/\/\S+/);
  const url = m ? m[0].replace(/[)\].,;]+$/, "") : "";
  if (url && url !== clipOffered && url !== $("url").value && state.tab === "home") {
    clipOffered = url;
    $("clip-text").textContent = url.replace(/^https?:\/\//, "").slice(0, 34);
    chip.dataset.url = url;
    chip.hidden = false;
  } else if (!url || url === $("url").value) {
    chip.hidden = true;
  }
}
$("clip-chip").addEventListener("click", () => {
  const u = $("clip-chip").dataset.url;
  if (u) { $("url").value = u; $("url").dispatchEvent(new Event("input", { bubbles: true })); $("clip-chip").hidden = true; buzz(6); }
});
addEventListener("focus", checkClipboard);

/* ---------- toast ---------- */
let toastTimer = null;
function toast(text) {
  const el = $("toast");
  el.hidden = false; // reveal first so role="status" actually announces
  el.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

/* ---------- destructive confirmation ----------
   Deleting a finished file is a decision, not a tap. One dialog holds exactly
   one pending action; Escape, the scrim or «Bekor qilish» all abandon it. */
let confirmYes = null;

function askConfirm({ title, name, meta, yes, onYes }) {
  confirmYes = onYes;
  $("confirm-title").textContent = title;
  $("confirm-name").textContent = name;
  $("confirm-meta").textContent = meta || "";
  $("confirm-yes").textContent = yes || "O‘chirish";
  $("confirm-sheet").hidden = false;
  $("sheet-scrim").hidden = false;
  document.querySelector("main").inert = true;
  document.querySelector(".tabs").inert = true;
  $("confirm-no").focus();
}
function closeConfirm() {
  $("confirm-sheet").hidden = true;
  $("sheet-scrim").hidden = true;
  document.querySelector("main").inert = false;
  document.querySelector(".tabs").inert = false;
  confirmYes = null;
}
$("confirm-no").addEventListener("click", closeConfirm);
$("confirm-yes").addEventListener("click", async () => {
  const fn = confirmYes;
  closeConfirm();
  if (typeof fn === "function") await fn();
});

/* ---------- helpers ---------- */
const fmtBytes = (n) => {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1024 && i < 4) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(1)) + " " + u[i];
};
const fmtDur = (s) => {
  if (s == null) return "0:00";
  const t = Math.round(s), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- link validation (ours, in Uzbek — never the browser's bubble) ---------- */
const normUrl = (s) => (/^https?:\/\//i.test(s) ? s : "https://" + s.replace(/^\/+/, ""));
const isHttpish = (s) => {
  const u = normUrl(String(s).trim());
  return !/\s/.test(u) && /^https?:\/\/[^\s/]+\.[^\s/]{2,}/i.test(u);
};
const BAD_LINK = "✕ Iltimos, to‘g‘ri video havolasini kiriting.";

/* inline errors must never linger — a stale red line under the field reads as a
   broken app. Show it, then fade it out on its own after 3s (re-shown errors
   reset the timer). */
const errTimers = new WeakMap();
function showErr(el, text) {
  el.textContent = text;
  el.hidden = false;
  clearTimeout(errTimers.get(el));
  errTimers.set(el, setTimeout(() => { el.hidden = true; }, 3000));
}
function hideErr(el) { el.hidden = true; clearTimeout(errTimers.get(el)); }

function readUrl(input, errEl) {
  errEl.hidden = true;
  const raw = input.value.trim();
  if (!isHttpish(raw)) { showErr(errEl, BAD_LINK); input.focus(); return null; }
  return normUrl(raw);
}

/* ---------- home → one input, three modes (Video / Rasm / Hikoya) ---------- */
$("link-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("home-error");
  if (state.homeMode === "search") {
    const q = $("url").value.trim();
    if (!q) { showErr(err, "✕ So'ro'vni yozing"); return; }
    await runSearch(q);
    return;
  }
  const url = readUrl($("url"), err);
  if (!url) return;
  const btn = $("analyze");
  if (state.homeMode === "video") {
    state.probeTok += 1;
    const tok = state.probeTok;
    btn.disabled = true;
    const orig = btn.textContent;
    const t0 = Date.now();
    btn.textContent = "Tekshirilmoqda…";
    // give immediate feedback so a slow network never looks like a freeze
    const tick = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      btn.textContent = s >= 12 ? "Tekshirilmoqda… " + s + "s" : "Tekshirilmoqda…";
    }, 1000);
    try {
      const probe = await api.post("/api/probe", { url });
      if (tok !== state.probeTok) { clearInterval(tick); return; }
      state.probe = { ...probe, url };
      renderVideo();
      show("video");
    } catch (ex) {
      if (tok !== state.probeTok) { clearInterval(tick); return; }
      showErr(err, "✕ " + ex.message);
    } finally {
      clearInterval(tick);
      if (tok === state.probeTok) { btn.disabled = false; btn.textContent = orig; }
    }
    return;
  }
  const kind = state.homeMode;               // "photos" | "stories"
  const label = kind === "stories" ? "Hikoya" : "Rasm";
  btn.disabled = true;
  toast("↓ " + label + " yuklanmoqda…");
  try {
    const r = await api.post("/api/photos", { url, kind });
    if (r.ok) {
      toast(`✓ ${r.count} ta ${label.toLowerCase()} saqlandi`);
      $("url").value = "";
      goLibraryKind(kind);
    } else {
      showErr(err, "✕ " + (r.error || label + " topilmadi"));
    }
  } catch (ex) {
    showErr(err, "✕ " + ex.message);
  } finally {
    btn.disabled = false;
  }
});
function setHomeMode(mode) {
  state.homeMode = mode;
  const map = { video: "act-video", photos: "act-rasm", stories: "act-hikoya", search: "act-search" };
  Object.keys(map).forEach((k) => {
    const b = $(map[k]); if (!b) return;
    const on = k === mode;
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.classList.toggle("is-on", on);
  });
  moveHomeInd();
  $("url").placeholder = mode === "video" ? "Video havolasi — youtube, tiktok…"
    : mode === "stories" ? "Instagram hikoya havolasi…"
    : mode === "search" ? "Kalit so'zni yozing (masalan: big buck bunny)…"
    : "Instagram rasm/post havolasi…";
  const ig = $("ig-row");
  if (ig) ig.hidden = (mode === "video" || mode === "search");
  if (mode === "photos" || mode === "stories") refreshIgStatus();
  hideErr($("home-error"));
}
let homeIndReady = false;
function moveHomeInd() {
  const map = { video: "act-video", photos: "act-rasm", stories: "act-hikoya", search: "act-search" };
  const btn = $(map[state.homeMode] || "act-video");
  slide($("ha-ind"), document.querySelector(".home-actions"), btn, homeIndReady);
  homeIndReady = true;
}
addEventListener("resize", () => moveHomeInd(), { passive: true });
$("act-video").addEventListener("click", () => setHomeMode("video"));
$("act-rasm").addEventListener("click", () => setHomeMode("photos"));
$("act-hikoya").addEventListener("click", () => setHomeMode("stories"));
$("act-search").addEventListener("click", () => setHomeMode("search"));
if ($("act-browser")) $("act-browser").addEventListener("click", () => {
  if (window.ReelBridge && ReelBridge.openBrowser) {
    ReelBridge.openBrowser(($("url").value || "").trim());
  } else {
    toast("Brauzer faqat ilovada ishlaydi");
  }
});

function fmtSearchDur(s) {
  if (!s && s !== 0) return "";
  s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return (h ? h + ":" : "") + String(m).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}
let searchTimer = null;
async function runSearch(q) {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  const list = $("search-list");
  list.textContent = ""; state.searchSeen = new Set();
  state.searchQ = q; state.searchId = null; state.searchAfter = 0; state.searchDone = false;
  setSearchFooter("loading", 0);
  $("search-sheet").hidden = false; $("sheet-scrim").hidden = false;
  if (!state.searchScrollBound) {
    state.searchScrollBound = true;
    list.addEventListener("scroll", () => {
      if (!state.searchDone && list.scrollTop + list.clientHeight > list.scrollHeight - 240) pollSearchOnce();
    });
  }
  const btn = $("analyze"); if (btn) btn.disabled = true;
  toast("↓ Qidirilmoqda…");
  try {
    const r = await api.post("/api/search", { q, limit: 1000 });
    if (!r.ok || !r.id) {
      $("search-sheet").hidden = true; $("sheet-scrim").hidden = true;
      showErr($("home-error"), "✕ " + (r.error || "Natija topilmadi"));
      return;
    }
    state.searchId = r.id;
    startSearchPoller();
  } catch (ex) {
    $("search-sheet").hidden = true; $("sheet-scrim").hidden = true;
    showErr($("home-error"), "✕ " + ex.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}
function startSearchPoller() {
  const tick = async () => {
    await pollSearchOnce();
    if (!state.searchDone && state.searchId) searchTimer = setTimeout(tick, 1200);
  };
  searchTimer = setTimeout(tick, 500);
}
async function pollSearchOnce() {
  if (!state.searchId) return;
  try {
    const r = await api.get(`/api/search/results?id=${encodeURIComponent(state.searchId)}&after=${state.searchAfter}`);
    if (!r.ok) {
      state.searchDone = true;
      if (!state.searchAfter) {
        $("search-sheet").hidden = true; $("sheet-scrim").hidden = true;
        showErr($("home-error"), "✕ " + (r.error || "Natija topilmadi"));
      } else {
        setSearchFooter("error", state.searchAfter);
      }
      return;
    }
    if (r.results && r.results.length) { appendSearchResults(r.results); state.searchAfter += r.results.length; }
    state.searchDone = !!r.done;
    setSearchFooter(state.searchDone ? "done" : "loading", state.searchSeen ? state.searchSeen.size : 0);
  } catch (e) { /* transient network — keep polling */ }
}
function buildSearchRow(r) {
  const row = document.createElement("button");
  row.type = "button"; row.className = "search-item";
  const dur = r.duration ? `<span class="si-dur">${fmtSearchDur(r.duration)}</span>` : "";
  const img = r.thumbnail
    ? `<img class="si-img" loading="lazy" decoding="async" src="${esc(r.thumbnail)}" alt="" onerror="this.remove()">`
    : "";
  const sub = esc(r.channel || r.site || "");
  row.innerHTML =
    `<span class="si-thumb">${img}${dur}</span>`
    + `<span class="si-main"><span class="si-title">${esc(r.title || "(nomsiz)")}</span>`
    + `<span class="si-sub">${sub}</span></span>`
    + `<span class="si-go" aria-label="Yuklab olish"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11m0 0l-4-4m4 4l4-4M5 20h14"/></svg></span>`;
  row.addEventListener("click", () => { closeSearch(); quickDownload(r.url); });
  return row;
}
function appendSearchResults(results) {
  const list = $("search-list");
  if (!state.searchSeen) state.searchSeen = new Set();
  for (const r of results) {
    if (!r.url || state.searchSeen.has(r.url)) continue;
    state.searchSeen.add(r.url);
    list.appendChild(buildSearchRow(r));
  }
}
function setSearchFooter(mode, count) {
  const old = $("search-more-wrap"); if (old) old.remove();
  const wrap = document.createElement("div");
  wrap.id = "search-more-wrap"; wrap.className = "search-more-wrap";
  const info = document.createElement("p"); info.className = "search-more-info";
  if (mode === "loading") info.innerHTML = `<span class="search-spin" aria-hidden="true"></span> ${count} ta topildi — davom etmoqda…`;
  else if (mode === "done") info.textContent = count ? `${count} ta natija (barchasi yuklandi)` : "Natija topilmadi";
  else info.textContent = `${count} ta — qidiruv to'xtadi`;
  wrap.appendChild(info);
  $("search-list").appendChild(wrap);
}
function closeSearch() {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  $("search-sheet").hidden = true; $("sheet-scrim").hidden = true;
}
/* Tap a search result → start the download immediately and land on the Yuklash
   tab with the loading ring, instead of bouncing back to the home analyzer. */
async function quickDownload(url) {
  if (!url) return;
  try {
    const { jobId } = await api.post("/api/download", { url, preset: "720", opts: {} });
    state.job = jobId;
    state.jobActive = true;
    state.pollFails = 0;
    state.viewDoneUnseen = false;
    state.lastMedia = null;
    store.set("rm.job", jobId);
    $("status-title").textContent = "Boshlanmoqda…";
    $("status-detail").textContent = "720P";
    $("status-detail").classList.remove("status-detail--warn");
    setStep("download");
    $("cancel").disabled = false;
    $("cancel").textContent = "Bekor qilish";
    setRing(null);
    goTab("jobs");
    startPolling();
    updateTabActivity();
  } catch (ex) {
    if (ex.status === 409 && ex.data && ex.data.duplicate) {
      toast("● " + (ex.data.error || "Bu video allaqachon kutubxonada"));
      goTab("library");
    } else {
      toast("✕ " + ex.message);
    }
  }
}
$("search-close").addEventListener("click", closeSearch);
function goLibraryKind(kind) {
  state.libKind = kind;
  goTab("library");
  ["video", "audio", "photos", "stories", "gif"].forEach((k) => {
    const b = $("seg-" + k); if (b) b.setAttribute("aria-pressed", k === kind ? "true" : "false");
  });
  moveSegInd();
}

async function refreshIgStatus() {
  const row = $("ig-row"); if (!row) return;
  let a = { loggedIn: false, session: false };
  try { a = await api.get("/api/auth"); } catch { /* offline */ }
  const on = !!(a.session || a.loggedIn);
  row.classList.toggle("on", on);
  $("ig-status").textContent = on ? "Instagram: ulangan" : "Instagram: kirmagan";
  $("ig-login").hidden = on;
  $("ig-logout").hidden = !on;
}
$("ig-login").addEventListener("click", () => {
  if (window.ReelBridge && ReelBridge.openIgLogin) {
    ReelBridge.openIgLogin();
    toast("Instagram oyna ochilmoqda…");
    setTimeout(refreshIgStatus, 1500);
  } else {
    toast("✕ Bu funksiya faqat ilovada ishlaydi");
  }
});
$("ig-logout").addEventListener("click", () => {
  if (window.ReelBridge && ReelBridge.igLogout) ReelBridge.igLogout();
  toast("✓ Chiqdingiz");
  refreshIgStatus();
});
$("url").addEventListener("input", () => { hideErr($("home-error")); });
$("url").addEventListener("focus", () => {
  setTimeout(() => $("url").scrollIntoView({ block: "center" }), 250);
});

function renderVideo() {
  const p = state.probe;
  $("v-title").textContent = p.title || "(nomsiz)";
  const bits = [p.extractor, p.uploader, p.resolution].filter(Boolean);
  $("v-sub").textContent = bits.join(" · ");
  const dur = Number(p.duration) || 0;
  const durEl = $("duration");
  if (dur > 0) { durEl.hidden = false; durEl.textContent = fmtDur(dur); }
  else { durEl.hidden = true; durEl.textContent = ""; }
  const thumb = $("thumb").querySelector("img");
  thumb.classList.toggle("thumbnail--empty", !p.thumbnail);
  $("thumb").classList.toggle("thumbnail--empty", !p.thumbnail);
  if (p.thumbnail) { thumb.src = p.thumbnail; thumb.alt = p.title || ""; }
  else { thumb.removeAttribute("src"); thumb.alt = ""; }
  const plRow = $("opt-playlist-row");
  if (plRow) { plRow.hidden = !p.isPlaylist; if (!p.isPlaylist) $("opt-playlist").checked = false; }
  state.formatId = "";
  if ($("fmt-list")) { $("fmt-list").hidden = true; $("fmt-list").textContent = ""; }

  /* Two independent rows: video quality (one always selected, default 720p) and
     audio (optional, none selected — tap again to deselect). Selecting audio
     does NOT clear the video choice — the active download target is shown on
     the Boshlash button, so nothing silently "falls out". */
  const heights = p.heights || [];
  const vOpts = heights.map((h) => ({ key: String(h), name: `${h}p`, sub: "video" }));
  vOpts.push({ key: "best", name: "Best", sub: "eng yaxshi" });
  const aOpts = [
    { key: "mp3", name: "MP3", sub: "faqat audio" },
    { key: "m4a", name: "M4A", sub: "faqat audio" },
  ];
  const vKeys = vOpts.map((o) => o.key);
  /* the default comes ONLY from Settings (first-ever run → 720p); tapping a
     chip here is a per-download choice and must not rewrite that default. */
  const savedP = store.get("rm.preset") || "720";
  let videoPreset = vKeys.includes(savedP) ? savedP : vKeys.includes("720") ? "720" : "best";
  let audioPreset = null;

  const grid = $("q-grid"), agrid = $("a-grid");
  grid.textContent = "";
  agrid.textContent = "";
  // fresh probe → apply the saved default (rules), else clear so nothing leaks
  const rules = readRules();
  ["opt-subs", "opt-thumb", "opt-sponsor", "opt-h264", "opt-loud"].forEach((id) => {
    const el = $(id); if (el) el.checked = !!(rules && rules[id]);
  });
  const brate = (rules && rules.brate) || "256";
  const bc = $("brate-chips");
  if (bc) bc.querySelectorAll(".brate").forEach((x) => x.classList.toggle("is-on", x.dataset.br === brate));
  paintVoptBadge();
  const nameOf = (k) => {
    const o = vOpts.find((x) => x.key === k) || aOpts.find((x) => x.key === k);
    return o ? o.name.toUpperCase() : String(k).toUpperCase();
  };
  const paint = () => {
    grid.querySelectorAll(".q-chip").forEach((c) =>
      c.setAttribute("aria-pressed", String(c.dataset.key === videoPreset))
    );
    agrid.querySelectorAll(".q-chip").forEach((c) =>
      c.setAttribute("aria-pressed", String(c.dataset.key === audioPreset))
    );
    const active = audioPreset || videoPreset;
    state.preset = active;
    $("start").firstChild.nodeValue = active ? "Boshlash · " + nameOf(active) : "Boshlash";
    $("start").disabled = !active;
    // audio bitrate only makes sense for an audio target
    const brateRow = $("opt-brate-row");
    if (brateRow) brateRow.hidden = !audioPreset;
  };
  for (const o of vOpts) {
    const b = document.createElement("button");
    b.className = "q-chip";
    b.type = "button";
    b.dataset.key = o.key;
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = `<b>${esc(o.name)}</b><small>${esc(o.sub)}</small>`;
    b.addEventListener("click", () => {
      // tap the active video again → deselect (the checkmark disappears)
      videoPreset = videoPreset === o.key ? null : o.key;
      if (videoPreset) audioPreset = null; // picking a video cancels an audio-only pick
      paint();
    });
    grid.appendChild(b);
  }
  for (const o of aOpts) {
    const b = document.createElement("button");
    b.className = "q-chip";
    b.type = "button";
    b.dataset.key = o.key;
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = `<b>${esc(o.name)}</b><small>${esc(o.sub)}</small>`;
    b.addEventListener("click", () => {
      audioPreset = audioPreset === o.key ? null : o.key; // tap again = deselect
      if (audioPreset) videoPreset = null; // one active target keeps it unambiguous
      paint();
    });
    agrid.appendChild(b);
  }
  paint();
  $("start").disabled = false;
}
$("video-back").addEventListener("click", () => { state.probeTok += 1; show("home"); });

/* ---------- v3.0 download options ---------- */
function buildOpts() {
  const o = {};
  if ($("opt-subs") && $("opt-subs").checked) { o.sub_langs = ["en", "all"]; o.subs_auto = true; }
  if ($("opt-thumb") && $("opt-thumb").checked) o.embed_thumb = true;
  if ($("opt-sponsor") && $("opt-sponsor").checked) o.sponsorblock = ["sponsor", "intro", "outro"];
  if ($("opt-h264") && $("opt-h264").checked) o.prefer_h264 = true;
  if ($("opt-loud") && $("opt-loud").checked) o.loudnorm = true;
  if ($("opt-playlist") && $("opt-playlist").checked) o.playlist = true;
  if (state.formatId) o.format = state.formatId;
  const br = document.querySelector("#brate-chips .brate.is-on");
  if (br && ["mp3", "m4a"].includes(state.preset)) o.audio_bitrate = br.dataset.br;
  return o;
}
function paintVoptBadge() {
  const n = ["opt-subs", "opt-thumb", "opt-sponsor", "opt-h264", "opt-loud"].filter((id) => {
    const el = $(id); return el && el.checked;
  }).length;
  const badge = $("vopt-badge");
  if (!badge) return;
  badge.hidden = n === 0;
  badge.textContent = String(n);
}
function readRules() {
  try { const r = JSON.parse(store.get("rm.rules") || ""); return r && typeof r === "object" ? r : null; }
  catch { return null; }
}
$("vopt-remember").addEventListener("click", () => {
  const r = {};
  ["opt-subs", "opt-thumb", "opt-sponsor", "opt-h264", "opt-loud"].forEach((id) => { r[id] = !!(document.getElementById(id) && document.getElementById(id).checked); });
  const on = document.querySelector("#brate-chips .brate.is-on");
  r.brate = on ? on.dataset.br : "256";
  store.set("rm.rules", JSON.stringify(r));
  buzz(10);
  toast("● Qoida saqlandi — yangi havolalarda avtomatik tanlanadi");
});

function openVOptions() {
  $("vopt-sheet").hidden = false;
  $("sheet-scrim").hidden = false;
}
function closeVOptions() {
  $("vopt-sheet").hidden = true;
  $("sheet-scrim").hidden = true;
  paintVoptBadge();
}
(function wireVOptions() {
  const tog = $("vopt-toggle");
  if (!tog) return;
  tog.addEventListener("click", openVOptions);
  const done = $("vopt-done");
  if (done) done.addEventListener("click", closeVOptions);
  ["opt-subs", "opt-thumb", "opt-sponsor", "opt-h264", "opt-loud"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("change", paintVoptBadge);
  });
  const chips = $("brate-chips");
  if (chips) chips.addEventListener("click", (e) => {
    const b = e.target.closest(".brate");
    if (!b) return;
    chips.querySelectorAll(".brate").forEach((x) => x.classList.remove("is-on"));
    b.classList.add("is-on");
  });
})();

/* ---------- download ---------- */
$("start").addEventListener("click", async () => {
  const p = state.probe;
  if (!p || $("start").disabled) return;
  $("start").blur(); // no lingering focus ring on the action button
  $("start").disabled = true; // one job per tap
  try {
    const { jobId } = await api.post("/api/download", { url: p.url, preset: state.preset, opts: buildOpts() });
    state.job = jobId;
    state.jobActive = true;
    state.pollFails = 0;
    state.viewDoneUnseen = false;
    state.lastMedia = null;
    store.set("rm.job", jobId); // tab can die — boot() re-attaches to this job
    $("status-title").textContent = "Boshlanmoqda…";
    $("status-detail").textContent = state.preset.toUpperCase();
    $("status-detail").classList.remove("status-detail--warn");
    setStep("download");
    $("cancel").disabled = false;
    $("cancel").textContent = "Bekor qilish";
    setRing(null);
    show("progress");
    startPolling();
  } catch (ex) {
        if (ex.status === 409 && ex.data && ex.data.duplicate) {
      // already in the library as the same type → don't re-download, show why
      toast("● " + (ex.data.error || "Bu fayl allaqachon kutubxonada"));
      goTab("library");
    }
 else {
      toast("✕ " + ex.message);
    }
  } finally {
    $("start").disabled = false;
  }
});

let _ringShown = 0, _ringRaf = 0;
function tweenRingNumber(target) {
  cancelAnimationFrame(_ringRaf);
  const from = _ringShown, t0 = performance.now(), dur = 320;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    const v = from + (target - from) * (1 - Math.pow(1 - k, 3)); // ease-out cubic
    $("ring-pct").textContent = Math.round(v) + "%";
    _ringShown = v;
    if (k < 1) _ringRaf = requestAnimationFrame(step);
  };
  _ringRaf = requestAnimationFrame(step);
}
function setRing(percent) {
  const wrap = $("ring-wrap"), ring = $("ring"), C = 364.4;
  if (percent == null) {
    wrap.classList.add("ring--indeterminate");
    $("ring-pct").textContent = "…";
    _ringShown = 0;
    return;
  }
  wrap.classList.remove("ring--indeterminate");
  const target = Math.min(100, percent);
  ring.style.strokeDashoffset = String(C * (1 - target / 100)); // arc eases via CSS
  tweenRingNumber(target);                                       // number counts, never jumps
}

/* phase stepper — a glance tells where the job is (mobile sessions are
   short and interrupted; nobody should have to read a sentence for that) */
const STEP_ORDER = ["download", "merge", "save"];
function setStep(active) {
  const idx = STEP_ORDER.indexOf(active);
  document.querySelectorAll("#steps .step").forEach((s) => {
    const i = STEP_ORDER.indexOf(s.dataset.step);
    s.classList.toggle("step--done", i < idx);
    s.classList.toggle("step--active", i === idx);
  });
}

/* Self-rescheduling poll: a slow response can never overlap the next one. */
function startPolling() {
  const gen = ++state.pollGen;
  try { if (window.ReelBridge && ReelBridge.startKeepAlive) ReelBridge.startKeepAlive(); } catch { /* no service */ }
  const tick = async () => {
    if (gen !== state.pollGen) return;
    let s = null;
    try {
      s = await api.get("/api/progress?job=" + state.job);
      if (state.pollFails) {
        state.pollFails = 0;
        $("status-detail").classList.remove("status-detail--warn");
      }
    } catch (ex) {
      if (gen !== state.pollGen) return;
      if (++state.pollFails >= 10) {
        state.jobActive = false;
        updateTabActivity();
        /* on-device the loopback never "loses connection" — a dead poll means
           the embedded server itself stopped, so say that, not "ulanish uzildi" */
        toast(isLocal() ? "✕ Server javob bermayapti — ilovani qayta ochib ko‘ring"
                        : "✕ Ulanish uzildi — qayta urinib ko‘ring");
        return;
      }
      // offline is a normal mobile state: say so, keep the job, keep retrying
      if (state.view === "progress" && state.pollFails === 1) {
        $("status-detail").textContent = isLocal()
          ? "Server band — qayta urinilmoqda…"
          : "Aloqa uzildi — qayta ulanmoqda…";
        $("status-detail").classList.add("status-detail--warn");
      }
      setTimeout(tick, 1500);
      return;
    }
    if (gen !== state.pollGen) return;
    if (s.status === "queued") {
      $("status-title").textContent = "Navbatda…";
      setStep("download");
      setRing(null);
      $("status-detail").textContent = isLocal()
        ? "oldingi fayl tugagach boshlanadi"
        : "server band — navbat kelgach boshlanadi";
    } else if (s.status === "downloading") {
      const known = s.percent != null;
      $("status-title").textContent = known ? "Yuklanmoqda" : "Tayyorlanmoqda…";
      setStep("download");
      setRing(known ? s.percent : 0);
      state.jobPct = known ? Math.round(s.percent) : 0;
      updateTabActivity();
      try { if (window.ReelBridge && ReelBridge.keepAliveProgress) ReelBridge.keepAliveProgress(known ? ("Yuklanmoqda " + Math.round(s.percent) + "%") : "Tayyorlanmoqda…", known ? Math.round(s.percent) : 0); } catch { /* no service */ }
      $("status-detail").textContent = known
        ? (s.total ? `${fmtBytes(s.downloaded)} / ${fmtBytes(s.total)}` : fmtBytes(s.downloaded)) +
          (s.speed ? ` · ${fmtBytes(s.speed)}/s` : "") +
          (s.eta != null ? ` · ~${fmtDur(s.eta)}` : "")
        : "havola tahlil qilinmoqda…";
    } else if (s.status === "processing") {
      $("status-title").textContent = "Birlashtirilmoqda";
      setStep("merge");
      setRing(99);
      $("status-detail").textContent = "ffmpeg · video + audio";
    } else if (s.status === "done") {
      buzz([18, 40, 18]);
      finishJob();
      const file = s.file || "";
      try { if (window.ReelBridge && ReelBridge.scanMedia && file) ReelBridge.scanMedia(file); } catch { /* no scanner */ }
      if (!file) { toast("✕ Fayl yo‘li yo‘q"); show("video"); return; }
      state.lastMedia = {
        src: "/media/" + encodeURIComponent(file),
        name: s.title || file,
        isAudio: /\.(mp3|m4a|aac|flac|ogg|opus|wav|wma)$/i.test(file),
      };
      $("done-title").textContent = state.lastMedia.name;
      $("done-save").href = state.lastMedia.src + "?dl=1";
      $("done-save").setAttribute("download", file);
      setRing(100);
      setStep("save");
      const rw = $("ring-wrap"); if (rw) { rw.classList.add("pulse-ring"); setTimeout(() => rw.classList.remove("pulse-ring"), 760); }
      state.viewDoneUnseen = true;
      /* Only someone already watching the progress screen is moved to «Tayyor».
         Anyone else just sees the ✓ badge on the Yuklash tab — finishing a job
         must never hijack the screen they are using. */
      if (state.view === "progress") show("done");
      else updateTabActivity();
      state.libCache = { video: null, audio: null }; // a new file exists now
      loadLibrary();
      toast(isLocal() ? "✓ Tayyor — fayl shu telefonda, «Kutubxona» da oching"
                      : "✓ Tayyor — «Telefonga yuklab olish» ni bosing");
      if (updateQueued) offerUpdate();
      return;
    } else if (s.status === "cancelled" || s.status === "error") {
      finishJob();
      toast(s.status === "cancelled" ? "○ Bekor qilindi" : "✕ " + (s.error || "xatolik"));
      if (state.view === "progress") show("video");
      return;
    }
    setTimeout(tick, 900); // queued | downloading | processing → poll again
  };
  setTimeout(tick, 900);
}
function finishJob() {
  state.pollGen += 1;
  state.jobActive = false;
  state.job = null;
  state.jobPct = null;
  store.remove("rm.job");
  try { if (window.ReelBridge && ReelBridge.stopKeepAlive) ReelBridge.stopKeepAlive(); } catch { /* no service */ }
  paintJobs();
  updateTabActivity();
  if (updateQueued) offerUpdate();
}

$("cancel").addEventListener("click", async () => {
  $("cancel").disabled = true;
  $("cancel").textContent = "Bekor qilinmoqda…";
  try { await api.post("/api/cancel", { jobId: state.job }); }
  catch (ex) {
    toast("✕ " + ex.message);
    $("cancel").disabled = false;
    $("cancel").textContent = "Bekor qilish";
  }
});

/* ==========================================================================
   CAPTURE SHEET — mini share window + multi-link batch
   Share → Reel opens a small sheet (only the input), not the whole app.
   Every analysed link becomes a compact card with its own quality/audio row,
   default 720p, and can be deselected (= skipped). Starting the batch keeps
   the work on the server, so the sheet can be dismissed immediately.
   ========================================================================== */
const CAP_KEY = "rm.batch";
const CAP_MAX = 8;
const CAP_ACTIVE = ["queued", "downloading", "processing"];
let capSeq = 0;

const capTarget = (it) => it.audio || it.video;
/* a finished or already-stored link is not something to start again */
const CAP_SETTLED = ["done", "duplicate"];
/* statuses that are terminal: once the app is closed, none of them is a reason
   to show the sheet again on the next launch */
const CAP_FORGOTTEN = ["done", "duplicate", "error", "cancelled"];
const capPickable = (it) => !!capTarget(it) && !CAP_SETTLED.includes(it.status);
const CAP_NAME = (k) =>
  String(k) === "best" ? "BEST" : /^\d+$/.test(String(k)) ? String(k) + "P" : String(k).toUpperCase();

function capDefaultVideo(heights) {
  const saved = store.get("rm.preset") || "720";
  const list = (heights || []).map(String);
  if (list.includes(saved)) return saved;
  if (list.includes("720")) return "720";
  return list[0] || "best";
}

/* Survives scrolling away, tab switches, and even the OS killing the tab —
   that is the whole point: the user goes back to Instagram, Reel must be there.
   `ts` is what lets an old list expire instead of haunting every launch. */
function capWrite(items) {
  store.set(CAP_KEY, JSON.stringify(items.map((it) => ({
    url: it.url, title: it.title, thumb: it.thumb, heights: it.heights,
    video: it.video, audio: it.audio, jobId: it.jobId, status: it.status,
    ts: it.ts || Date.now(),
  }))));
}
function capSave() { capWrite(state.batch); }

/* A finished link lives in the library, not in the sheet. Keeping `done` rows
   meant every reopen — and every reload after an update — showed the video the
   user had already downloaded, over and over. Anything older than a day is
   dropped for the same reason: it is no longer the work in hand. */
const CAP_TTL = 24 * 60 * 60 * 1000;
function capRestore() {
  let raw = [];
  try { raw = JSON.parse(store.get(CAP_KEY) || "[]"); } catch { raw = []; }
  if (!Array.isArray(raw)) return [];
  const now = Date.now();
  const kept = raw
    .filter((x) => x && typeof x.url === "string")
    .filter((x) => !CAP_FORGOTTEN.includes(x.status))
    .filter((x) => !Number(x.ts) || now - Number(x.ts) < CAP_TTL)
    .slice(0, CAP_MAX)
    .map((x) => ({
      id: ++capSeq, url: x.url, title: x.title || "(nomsiz)", thumb: x.thumb || "",
      heights: Array.isArray(x.heights) ? x.heights.map(String) : [],
      video: x.video ?? null, audio: x.audio ?? null,
      jobId: x.jobId || null, status: x.status || "ready",
      ts: Number(x.ts) || now,
      detail: "", pct: null, file: "", error: "",
    }));
  if (kept.length !== raw.length) capWrite(kept);
  return kept;
}

/* Jobs started outside the web UI (the share mini-overlay) live only in the
   server's job table. On boot we pull them in so they show up in the Yuklash
   tab with real status/progress/errors - otherwise the user sees "nothing". */
async function syncServerJobs() {
  try {
    const { jobs } = await api.get("/api/jobs");
    if (!Array.isArray(jobs) || !jobs.length) return;
    const have = new Set(state.batch.map((x) => x.jobId).filter(Boolean));
    let added = false;
    for (const j of jobs) {
      if (!j.id || have.has(j.id)) continue;
      state.batch.push({
        id: ++capSeq, url: j.url || "", title: j.title || "(nomsiz)", thumb: "",
        heights: [], video: null, audio: null,
        jobId: j.id, status: j.status || "ready", ts: Date.now(),
        detail: "", pct: (typeof j.percent === "number" ? j.percent : null),
        file: j.file || "", error: j.error || "",
      });
      added = true;
    }
    if (added) { capSave(); renderCap(); capChrome(); }
    const active = state.batch.some((it) => it.jobId && CAP_ACTIVE.includes(it.status));
    if (active) {
      state.batchActive = true;
      startBatchPolling();
      updateTabActivity();
      // mini-share downloads must surface on the Yuklash tab, not just the sheet
      if (state.tab !== "jobs") goTab("jobs");
    }
  } catch { /* server not reachable yet */ }
}
// Coming back from Instagram without a reload should still pick up overlay jobs.
document.addEventListener("visibilitychange", () => { if (!document.hidden) { syncServerJobs(); refreshIgStatus(); } });

function capStatusText(it) {
  switch (it.status) {
    case "queued": return "Navbatda…";
    case "downloading": return "Yuklanmoqda" + (it.pct != null ? ` · ${Math.round(it.pct)}%` : "") + (it.detail ? ` · ${it.detail}` : "");
    case "processing": return "Birlashtirilmoqda…";
    case "done": return "✓ Tayyor";
    case "cancelled": return "Bekor qilindi";
    case "error": return "✕ " + (it.error || "yuklab bo‘lmadi");
    case "duplicate": return "● " + (it.error || "Kutubxonada bor");
    default:
      return capTarget(it) ? "Tanlang: " + CAP_NAME(capTarget(it)) : "○ Tanlanmadi — yuklanmaydi";
  }
}

function capChip(label, sub, pressed, onTap) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "q-chip q-chip--sm";
  b.setAttribute("aria-pressed", String(pressed));
  b.innerHTML = `<b>${esc(label)}</b><small>${esc(sub)}</small>`;
  b.addEventListener("click", onTap);
  return b;
}

function renderCap() {
  const box = $("cap-items");
  box.textContent = "";
  for (const it of state.batch) {
    const card = document.createElement("div");
    card.className = "cap-item";
    card.dataset.id = String(it.id);

    const top = document.createElement("div");
    top.className = "cap-top";
    top.innerHTML =
      `<span class="cap-thumb${it.thumb ? "" : " is-empty"}">` +
        (it.thumb ? `<img src="${esc(it.thumb)}" alt="" loading="lazy" decoding="async" />` : "") +
      `</span>` +
      `<span class="cap-meta"><b>${esc(it.title || "(nomsiz)")}</b>` +
      `<small>${esc(capStatusText(it))}</small></span>`;
    if (!state.batchActive) {
      const x = document.createElement("button");
      x.type = "button";
      x.className = "cap-remove";
      x.setAttribute("aria-label", "Ro‘yxatdan olib tashlash");
      x.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      x.addEventListener("click", () => {
        state.batch = state.batch.filter((o) => o !== it);
        if (!state.batch.length) state.capAsk = false;
        capSave(); renderCap(); capChrome();
      });
      top.appendChild(x);
    }
    card.appendChild(top);

    /* one hairline for the whole card: a live job, not a decorative bar */
    const bar = document.createElement("div");
    bar.className = "cap-bar";
    bar.innerHTML = "<i></i>";
    card.appendChild(bar);

    /* while the batch runs nothing is editable — changing a pick now would
       silently disagree with what the server is already doing */
    const locked = state.batchActive || CAP_ACTIVE.includes(it.status) || it.status === "done" || it.status === "duplicate";
    if (!locked) {
      const repaint = () => { capSave(); renderCap(); capChrome(); };
      const vrow = document.createElement("div");
      vrow.className = "cap-row";
      vrow.innerHTML = '<span class="cap-row-label">Video</span>';
      const vg = document.createElement("div");
      vg.className = "q-grid cap-grid";
      for (const h of (it.heights.length ? it.heights : ["best"])) {
        vg.appendChild(capChip(CAP_NAME(h), h === "best" ? "eng yaxshi" : "video",
          !it.audio && it.video === h,
          () => { it.video = it.video === h ? null : h; if (it.video) it.audio = null; it.status = "ready"; repaint(); }));
      }
      vrow.appendChild(vg);
      card.appendChild(vrow);

      const arow = document.createElement("div");
      arow.className = "cap-row";
      arow.innerHTML = '<span class="cap-row-label">Audio</span>';
      const ag = document.createElement("div");
      ag.className = "q-grid cap-grid";
      for (const a of ["mp3", "m4a"]) {
        ag.appendChild(capChip(a.toUpperCase(), "faqat audio", it.audio === a,
          () => { it.audio = it.audio === a ? null : a; if (it.audio) it.video = null; it.status = "ready"; repaint(); }));
      }
      ag.appendChild(capChip("Yo‘q", "yuklanmaydi", !it.video && !it.audio,
        () => { it.video = null; it.audio = null; it.status = "ready"; repaint(); }));
      arow.appendChild(ag);
      card.appendChild(arow);
    }
    box.appendChild(card);
  }
  /* a thumbnail that cannot load (offline, blocked CDN) must leave a clean
     placeholder, not a broken-image glyph */
  box.querySelectorAll(".cap-thumb img").forEach((img) =>
    img.addEventListener("error", () => {
      img.remove();
      img.parentElement && img.parentElement.classList.add("is-empty");
    })
  );
  capUpdateStates();
}

/* status-only repaint — a full re-render every second would flash the thumbs */
function capUpdateStates() {
  for (const card of $("cap-items").querySelectorAll(".cap-item")) {
    const it = state.batch.find((o) => String(o.id) === card.dataset.id);
    if (!it) continue;
    const small = card.querySelector(".cap-meta small");
    if (small) small.textContent = capStatusText(it);
    card.classList.toggle("cap-item--run", CAP_ACTIVE.includes(it.status));
    card.classList.toggle("cap-item--done", it.status === "done");
    card.classList.toggle("cap-item--err", it.status === "error" || it.status === "cancelled");
    card.classList.toggle("cap-item--off", !CAP_ACTIVE.includes(it.status) && !capTarget(it));
    const fill = card.querySelector(".cap-bar > i");
    if (fill) fill.style.width = it.pct == null ? "8%" : Math.max(8, Math.min(100, it.pct)) + "%";
  }
}

function capChrome() {
  const running = state.batchActive;
  const n = state.batch.length;
  $("cap-form").hidden = running;
  $("cap-prompt").hidden = running || !state.capAsk;
  $("cap-actions").hidden = running || n === 0 || state.capAsk;
  $("cap-hint").hidden = !running;
  if (running) {
    const done = state.batch.filter((i) => i.status === "done").length;
    const live = state.batch.filter((i) => i.jobId && CAP_ACTIVE.includes(i.status)).length;
    $("cap-hint").textContent = live
      ? isLocal()
        ? `${done}/${state.batchTotal || done} tayyor · ${live} ta ketmoqda — ish telefonda davom etadi, oynani yopib qo‘yishingiz mumkin.`
        : `${done}/${state.batchTotal || done} tayyor · ${live} ta ketmoqda — serverda ishlayapti, oynani yopib qo‘yishingiz mumkin.`
      : isLocal()
        ? `${done} ta fayl tayyor — «Kutubxona» da oching.`
        : `${done} ta fayl tayyor — «Kutubxona» da yoki «Telefonga yuklab olish» bilan oching.`;
  } else {
    const picked = state.batch.filter(capPickable).length;
    const finished = state.batch.filter((i) => i.status === "done").length;
    $("cap-start").firstChild.nodeValue = picked ? `Boshlash · ${picked}` : "Boshlash";
    $("cap-start").disabled = false; // zero picked is a valid choice (nothing to do)
    /* the sheet makes the tab bar inert, so a finished batch needs its own
       door into the library — otherwise the files are ready but unreachable */
    $("cap-lib").hidden = finished === 0;
    $("cap-lib").textContent = `Kutubxona · ${finished}`;
  }
}
$("cap-lib").addEventListener("click", () => { closeCap(); goTab("library"); });

let capOpener = null;
function openCap({ mini = false, url = "" } = {}) {
  state.mini = mini;
  capOpener = document.activeElement;
  const sheet = $("cap-sheet");
  sheet.hidden = false;
  sheet.classList.toggle("cap-sheet--mini", mini);
  $("sheet-scrim").hidden = false;
  document.querySelector("main").inert = true;
  document.querySelector(".tabs").inert = true;
  if (url) $("cap-url").value = url;
  renderCap();
  capChrome();
  if (!state.batchActive && !state.batch.length) setTimeout(() => $("cap-url").focus(), 140);
}
function closeCap() {
  $("cap-sheet").hidden = true;
  $("sheet-scrim").hidden = true;
  document.querySelector("main").inert = false;
  document.querySelector(".tabs").inert = false;
  state.capAsk = false;
  if (capOpener && capOpener.focus) capOpener.focus();
  capOpener = null;
}

$("cap-x").addEventListener("click", closeCap);
$("cap-close").addEventListener("click", () => { closeCap(); askClose(); });
$("cap-add").addEventListener("click", () => {
  state.capAsk = false;
  $("cap-url").value = "";
  hideErr($("cap-error"));
  capChrome();
  $("cap-url").focus();
});
$("cap-go").addEventListener("click", capStart);
$("cap-start").addEventListener("click", capStart);

$("cap-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await capAdd();
});

async function capAdd() {
  const err = $("cap-error");
  const url = readUrl($("cap-url"), err);
  if (!url) return;
  if (state.batch.length >= CAP_MAX) {
    showErr(err, `✕ Bir vaqtda eng ko‘pi bilan ${CAP_MAX} ta havola.`);
    return;
  }
  if (state.batch.some((it) => it.url === url)) {
    showErr(err, "● Bu havola ro‘yxatda allaqachon bor.");
    return;
  }
  $("cap-analyze").disabled = true;
  try {
    const p = await api.post("/api/probe", { url });
    state.batch.push({
      id: ++capSeq, url, title: p.title || "(nomsiz)", thumb: p.thumbnail || "",
      heights: (p.heights || []).map(String), video: capDefaultVideo(p.heights), audio: null,
      jobId: null, status: "ready", detail: "", pct: null, file: "", error: "",
    });
    state.capAsk = true;
    $("cap-url").value = "";
    $("cap-url").blur();
    capSave();
    renderCap();
    capChrome();
  } catch (ex) {
    showErr(err, "✕ " + ex.message);
  } finally {
    $("cap-analyze").disabled = false;
  }
}

async function capStart() {
  state.capAsk = false;
  const picked = state.batch.filter(capPickable);
  if (!picked.length) {
    /* Nothing left to start. If results exist, hand them over instead of
       wiping the evidence; if the list is truly empty, the sheet just leaves —
       exactly the auto-exit the user asked for. */
    const finished = state.batch.filter((i) => i.status === "done").length;
    if (finished) {
      toast(`○ Barchasi tayyor — ${finished} ta fayl`);
      closeCap();
      goTab("library");
    } else {
      toast("○ Hech narsa tanlanmadi");
      state.batch = [];
      capSave();
      renderCap();
      capChrome();
      closeCap();
      askClose();
    }
    return;
  }
  $("cap-start").disabled = true;
  askNotifyPermission();
  let started = 0;
  for (const it of picked) {
    try {
      const { jobId } = await api.post("/api/download", { url: it.url, preset: capTarget(it), opts: it.opts || {} });
      it.jobId = jobId;
      it.status = "queued";
      it.pct = null;
      it.error = "";
      started++;
    } catch (ex) {
      if (ex.status === 409 && ex.data && ex.data.duplicate) {
        it.status = "duplicate";
        it.error = ex.message || "";
      } else { it.status = "error"; it.error = ex.message; }
    }
  }
  capSave();
  $("cap-start").disabled = false;
  if (!started) {
    renderCap();
    capChrome();
    toast("● Tanlangan havolalar allaqachon kutubxonada");
    return;
  }
  state.batchActive = true;
  state.batchTotal = started;
  renderCap();
  capChrome();
  updateTabActivity();
  startBatchPolling();
  // keep the process alive so the batch finishes even after we leave
  try { if (window.ReelBridge && ReelBridge.startKeepAlive) ReelBridge.startKeepAlive(); } catch { /* no service */ }
  // the share mini-window flow: start it, then get out of the way
  if (state.mini && window.ReelBridge && ReelBridge.closeApp) {
    setTimeout(() => { try { ReelBridge.closeApp(); } catch { /* ignore */ } }, 500);
  }
}

/* One loop for the whole batch: sequential requests, self-rescheduling, so a
   slow server can never stack N overlapping polls on a phone connection. */
function startBatchPolling() {
  const gen = ++state.batchGen;
  const tick = async () => {
    if (gen !== state.batchGen) return;
    const live = state.batch.filter((it) => it.jobId && CAP_ACTIVE.includes(it.status));
    if (!live.length) {
      state.batchActive = false;
      state.batchPct = null;
      state.batchGen += 1;
      capSave();
      renderCap();
      capChrome();
      paintJobs();
      updateTabActivity();
      const ok = state.batch.filter((i) => i.status === "done").length;
      const bad = state.batch.filter((i) => i.status === "error").length;
      notify(ok ? "Reel — yuklab bo‘ldi" : "Reel — xato",
        ok ? `${ok} ta fayl tayyor${bad ? ` · ${bad} ta xato` : ""}. Kutubxonani oching.`
           : "Yuklab bo‘lmadi. Havolani tekshirib qayta urinib ko‘ring.");
      if (updateQueued) offerUpdate();
      return;
    }
    for (const it of live) {
      if (gen !== state.batchGen) return;
      try {
        const s = await api.get("/api/progress?job=" + it.jobId);
        if (s.status === "queued") it.status = "queued";
        else if (s.status === "downloading") {
          it.status = "downloading";
          it.pct = s.percent;
          it.detail = (s.total ? `${fmtBytes(s.downloaded)}/${fmtBytes(s.total)}` : fmtBytes(s.downloaded)) +
            (s.speed ? ` · ${fmtBytes(s.speed)}/s` : "");
        } else if (s.status === "processing") { it.status = "processing"; it.pct = 99; }
        else if (s.status === "done") { it.status = "done"; it.pct = 100; it.file = s.file || ""; }
        else if (s.status === "cancelled" || s.status === "error") {
          it.status = s.status; it.pct = null; it.error = s.error || "";
        }
      } catch { /* a dropped poll is normal on mobile — the next tick retries */ }
    }
    /* one honest number for N jobs: settled items count as 100%, running ones as
       their own percent — the tab badge then never lies about being "almost done" */
    const total = state.batchTotal || state.batch.length || 1;
    let acc = 0;
    for (const it of state.batch) {
      if (CAP_SETTLED.includes(it.status)) acc += 100;
      else if (it.status === "error") acc += 100;
      else acc += Math.max(0, Math.min(99, Number(it.pct) || 0));
    }
    state.batchPct = Math.min(99, Math.round(acc / total));
    updateTabActivity();
    capUpdateStates();
    capChrome();
    setTimeout(tick, 1000);
  };
  setTimeout(tick, 900);
}

/* Re-attach after a reload / process death: the server never stopped working. */
async function capReattach() {
  const live = state.batch.filter((it) => it.jobId && CAP_ACTIVE.includes(it.status));
  if (!live.length) return;
  let stillAlive = false;
  for (const it of live) {
    try {
      const s = await api.get("/api/progress?job=" + it.jobId);
      if (CAP_ACTIVE.includes(s.status)) { it.status = s.status; stillAlive = true; }
      else { it.status = s.status === "done" ? "done" : s.status; it.pct = s.status === "done" ? 100 : null; it.jobId = null; }
    } catch (ex) {
      /* 404: the server does not know this job any more (it was restarted). The
         work is genuinely gone — saying "ready" here would put the link back in
         the queue, where one tap downloads a video that may already be in the
         library. Any other failure is a dropped packet: keep waiting, retry. */
      if (ex && ex.status === 404) {
        it.jobId = null;
        it.status = "error";
        it.error = "Yuklash uzilgan (server qayta ishga tushgan) — kerak bo'lsa qayta boshlang";
      } else {
        stillAlive = true;
      }
    }
  }
  if (!stillAlive) { capSave(); return; }
  state.batchActive = true;
  state.batchTotal = live.length;
  updateTabActivity();
  startBatchPolling();
}

/* ---------- notifications: toast always, system notification when allowed ---------- */
function askNotifyPermission() {
  try {
    if (!("Notification" in window) || !window.isSecureContext) return;
    if (Notification.permission === "default") {
      Promise.resolve(Notification.requestPermission()).catch(() => {});
    }
  } catch { /* not available over plain http — the toast is the fallback */ }
}
function notify(title, body) {
  toast(`${title} — ${body}`);
  try {
    if (!("Notification" in window) || !window.isSecureContext || Notification.permission !== "granted") return;
    const reg = navigator.serviceWorker && navigator.serviceWorker.getRegistration
      ? navigator.serviceWorker.getRegistration()
      : Promise.resolve(null);
    Promise.resolve(reg)
      .then((r) => (r && r.showNotification ? r.showNotification(title, { body, tag: "reel" })
                                             : new Notification(title, { body, tag: "reel" })))
      .catch(() => {});
  } catch { /* ignore */ }
}
/* A PWA cannot force-close its own window (window.close is blocked), so we try
   and, if we are still here, tell the user what to do — but only when work is
   actually running, otherwise the message would be a lie. */
function askClose() {
  try { window.close(); } catch { /* ignored */ }
  if (!state.jobActive && !state.batchActive) return;
  setTimeout(() => {
    if (!document.hidden)
      toast(isLocal() ? "Ilovani yopish uchun orqaga bosing — yuklash telefonda davom etadi"
                       : "Ilovani yopish uchun orqaga bosing — yuklash serverda davom etadi");
  }, 400);
}

/* ---------- library ----------
   Two rules, both learned from the phone:
   1. never show rows that are not of the kind being asked for (the old code
      left the previous kind on screen while the request was in flight, which
      read as "the deleted video came back");
   2. a delete invalidates the cache, so a file can never be repainted from
      memory after it is gone. */
function paintFiles(list, files) {
  const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|heic|avif|tiff)$/i;
  const AUD_RE = /\.(mp3|m4a|aac|flac|ogg|opus|wav|wma)$/i;
  // v3.1: search filter + sort + multi-select
  const q = (state.libQuery || "").trim().toLowerCase();
  let shown = q ? files.filter((f) => f.name.toLowerCase().includes(q)) : files.slice();
  const sort = state.libSort || "date";
  shown.sort((a, b) =>
    sort === "size" ? b.size - a.size :
    sort === "name" ? a.name.localeCompare(b.name) :
    b.modifiedAt - a.modifiedAt);
  const sel = state.selected || (state.selected = new Set());
  const selectMode = !!state.selectMode;
  list.textContent = "";
  let _rowIdx = 0;
  for (const f of shown) {
    const row = document.createElement("div");
    row.className = "file-row";
    row.style.setProperty("--i", Math.min(_rowIdx++, 12));
    if (selectMode && sel.has(f.name)) row.classList.add("is-sel");
    const fImg = IMG_RE.test(f.name);
    const fAud = !fImg && AUD_RE.test(f.name);
    row.innerHTML =
        (selectMode ? `<span class="file-check" aria-hidden="true">${sel.has(f.name) ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 6"/></svg>' : ""}</span>` : "") +
        `<button class="file-main" type="button"><span class="file-ic">${fAud
          ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>'
          : `<img class="file-thumb" loading="lazy" alt="" onerror="this.style.display='none'" src="/api/thumb?file=${encodeURIComponent(f.name)}">` +
            (fImg ? "" : `<span class="file-ic-play" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5Z"/></svg></span>`)}</span>` +
        `<span class="file-meta"><span class="file-name">${esc(f.name)}</span>` +
        `<span class="file-sub">${esc((f.extension || "").toUpperCase())} \u00b7 ${fmtBytes(f.size)}${f.dup ? '<span class="dup-tag">takror</span>' : ""}</span></span></button>` +
        `<button class="file-save" type="button" aria-label="${isLocal() ? "Telefonga saqlash" : "Telefonga saqlash"}"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m-5-5 5 5 5-5M5 19h14"/></svg></button>` +
        `<button class="file-share" type="button" aria-label="Ulashish"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="2.4"/><circle cx="6" cy="12" r="2.4"/><circle cx="18" cy="19" r="2.4"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg></button>` +
        `<button class="file-rename" type="button" aria-label="Nomini o‘zgartirish"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>` +
        `<button class="file-del" type="button" aria-label="O\u2018chirish"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9.5 7V5.6A1.6 1.6 0 0 1 11.1 4h1.8A1.6 1.6 0 0 1 14.5 5.6V7"/><path d="M6.6 7l.8 11a1.9 1.9 0 0 0 1.9 1.7h6a1.9 1.9 0 0 0 1.9-1.7l.8-11"/><path d="M10.3 11v5.4M13.7 11v5.4"/></svg></button>`;
    const src = "/media/" + encodeURIComponent(f.name);
    row.querySelector(".file-main").addEventListener("click", () => {
      if (selectMode) { toggleSelect(f.name, row); return; }
      if (fImg) { openMediaPreview(f.name, f.name); return; }
      openPlayer(src, f.name, fAud);
    });
    if (selectMode) row.addEventListener("click", (e) => {
      if (e.target.closest(".file-main")) return; // handled above
      toggleSelect(f.name, row);
    });
    row.querySelector(".file-save").addEventListener("click", () => {
      /* on-device the file already lives here: the action opens it (share to
         another app when the shell offers it, otherwise the in-app player).
         LAN keeps the plain DownloadManager handoff below. */
      if (isLocal()) {
        // the file is already on the phone (app-private dir) — copy it to the
        // PUBLIC Movies/Reel so it shows in Gallery/Files; fall back to opening.
        if (window.ReelBridge && ReelBridge.saveToPhone) { ReelBridge.saveToPhone(f.name); toast("↓ Saqlanmoqda…"); }
        else if (!shareOnDevice(f.name)) openPlayer(src, f.name, fAud);
        return;
      }
      const a = document.createElement("a");
      a.href = src + "?dl=1";
      a.download = f.name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 1000); // Firefox cancels if removed at once
      toast("\u2193 Telefonga saqlanmoqda\u2026");
    });
    row.querySelector(".file-share").addEventListener("click", () => {
      if (isLocal()) { if (!shareOnDevice(f.name)) toast("✕ Ulab bo'lmadi"); }
      else { try { navigator.share ? navigator.share({ title: f.name, url: location.origin + src }) : openPlayer(src, f.name, fAud); } catch { /* cancelled */ } }
    });
    row.querySelector(".file-rename").addEventListener("click", () => openRename(f.name));
    row.querySelector(".file-del").addEventListener("click", () => {
      askConfirm({
        title: "O\u2018chirilsinmi?",
        name: f.name,
        meta: fmtBytes(f.size) + " \u00b7 " + (f.extension || "").toUpperCase() +
          (isLocal()
            ? " \u2014 fayl shu telefonning korzinkasiga ko\u2018chiriladi."
            : " \u2014 fayl server korzinkasiga ko\u2018chiriladi, kompyuterdan qaytarish mumkin."),
        yes: "O\u2018chirish",
        onYes: async () => {
          const btn = row.querySelector(".file-del");
          btn.disabled = true;
          try {
            await api.post("/api/delete", { file: f.name });
            state.libCache = { video: null, audio: null }; // never paint it again
            row.remove();
            const left = list.querySelectorAll(".file-row").length;
            $("lib-count").textContent = String(left);
            $("lib-empty").hidden = left > 0;
            toast("\u2713 O\u2018chirildi");
          } catch (ex) {
            toast("\u2715 " + ex.message);
            btn.disabled = false;
          }
        },
      });
    });
    // swipe a row left to delete (Apple Mail style)
    let sx = 0, sy = 0, swiping = false;
    row.addEventListener("touchstart", (e) => {
      if (selectMode) return;
      const t = e.changedTouches[0]; sx = t.clientX; sy = t.clientY; swiping = true;
    }, { passive: true });
    row.addEventListener("touchmove", (e) => {
      if (!swiping) return;
      const t = e.changedTouches[0]; const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        row.style.transform = `translateX(${Math.max(-96, dx)}px)`;
        row.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / 240));
      }
    }, { passive: true });
    row.addEventListener("touchend", (e) => {
      if (!swiping) return; swiping = false;
      const t = e.changedTouches[0]; const dx = t.clientX - sx;
      row.style.transform = ""; row.style.opacity = "";
      if (dx < -70) { const del = row.querySelector(".file-del"); if (del) del.click(); }
    }, { passive: true });
    list.appendChild(row);
  }
  list.classList.toggle("select-mode", selectMode);
  $("lib-count").textContent = String(shown.length);
  $("lib-empty").hidden = shown.length > 0;
}

/* ---------- library tools (v3.1): search / sort / multi-select ---------- */
function toggleSelect(name, row) {
  const sel = state.selected;
  if (sel.has(name)) sel.delete(name); else sel.add(name);
  row.classList.toggle("is-sel", sel.has(name));
  const chk = row.querySelector(".file-check");
  if (chk) chk.innerHTML = sel.has(name) ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path class="check-draw" d="M5 12l5 5L20 6"/></svg>' : "";
  updateSelBar();
}
function updateSelBar() {
  const n = state.selected ? state.selected.size : 0;
  $("sel-count").textContent = n + " tanlangan";
  $("sel-del").disabled = n === 0;
}
function setSelectMode(on) {
  state.selectMode = on;
  state.selected = on ? new Set() : null;
  $("lib-select").setAttribute("aria-pressed", String(on));
  $("sel-bar").hidden = !on;
  const kind = state.libKind;
  if (state.libCache[kind]) paintFiles($("file-list"), state.libCache[kind]);
  if (on) updateSelBar();
}
$("lib-query").addEventListener("input", (e) => {
  state.libQuery = e.target.value;
  const kind = state.libKind;
  if (state.libCache[kind]) paintFiles($("file-list"), state.libCache[kind]);
});
$("lib-sort").addEventListener("click", () => {
  const order = ["date", "size", "name"];
  const labels = { date: "Sana", size: "Hajm", name: "Nom" };
  state.libSort = order[(order.indexOf(state.libSort || "date") + 1) % order.length];
  $("lib-sort-label").textContent = labels[state.libSort];
  const kind = state.libKind;
  if (state.libCache[kind]) paintFiles($("file-list"), state.libCache[kind]);
});
$("lib-select").addEventListener("click", () => setSelectMode(!state.selectMode));
if ($("lib-dedupe")) $("lib-dedupe").addEventListener("click", () => {
  askConfirm({
    title: "Takrorlarni tozalash", name: "Bir xil fayllar",
    meta: "Har bir takror guruhida eng yangisi saqlanadi, qolganlari chiqindiga.", yes: "Tozalash",
    onYes: async () => {
      try {
        const r = await api.post("/api/dedupe", {});
        const n = (r.removed || []).length;
        toast(n ? `✓ ${n} ta takror ochildi · ${fmtBytes(r.freed || 0)}` : "● Takror topilmadi");
        state.libCache = {}; loadLibrary();
      } catch (ex) { toast("✕ " + ex.message); }
    },
  });
});
$("sel-cancel").addEventListener("click", () => setSelectMode(false));
$("sel-del").addEventListener("click", () => {
  const names = state.selected ? [...state.selected] : [];
  if (!names.length) return;
  askConfirm({
    title: names.length + " fayl o‘chirilsinmi?",
    name: names.length + " element",
    meta: isLocal() ? "Fayllar telefon korzinkasiga ko‘chiriladi." : "Fayllar server korzinkasiga ko‘chiriladi.",
    yes: "O‘chirish",
    onYes: async () => {
      let ok = 0;
      for (const nm of names) { try { await api.post("/api/delete", { file: nm }); ok++; } catch { /* skip */ } }
      state.libCache = { video: null, audio: null };
      setSelectMode(false);
      loadLibrary();
      toast("\u2713 " + ok + " fayl o‘chirildi");
    },
  });
});

async function loadLibrary() {
  const list = $("file-list");
  const kind = state.libKind;
  /* Skeleton only when the request is actually slow (>200 ms). Over LAN the
     answer is near-instant, so painting it immediately caused a brief
     rows-flash on every switch. */
  let skelShown = false;
  if (state.libCache[kind]) paintFiles(list, state.libCache[kind]);
  const skel = setTimeout(() => {
    skelShown = true;
    list.innerHTML = Array.from({ length: 4 }, () =>
      '<div class="skel-row"><span class="skel skel-ic"></span><span class="skel-col"><span class="skel skel-t"></span><span class="skel skel-s"></span></span></div>'
    ).join("");
    $("lib-empty").hidden = true;
  }, 200);
  try {
    const { files } = await api.get("/api/library?kind=" + kind);
    clearTimeout(skel);
    if (state.libKind !== kind) return; // switched away while waiting
    const same = state.libCache[kind] &&
      JSON.stringify(state.libCache[kind]) === JSON.stringify(files);
    state.libCache[kind] = files;
    if (!same) paintFiles(list, files);
  } catch (ex) {
    clearTimeout(skel);
    if (skelShown) list.textContent = "";
    toast("\u2715 " + ex.message);
  }
}

/* the Video↔Audio switch must not feel like a hard cut — replay a soft swap */
function swapList() {
  const fl = $("file-list");
  fl.classList.remove("swap");
  void fl.offsetWidth; // restart the animation even when clicked twice in a row
  fl.classList.add("swap");
}
function pickKind(kind) {
  if (state.libKind === kind) return;
  state.libKind = kind;
  ["video", "audio", "photos", "stories", "gif"].forEach((k) => {
    const b = $("seg-" + k);
    if (b) b.setAttribute("aria-pressed", k === kind ? "true" : "false");
  });
  moveSegInd();
  swapList();
  loadLibrary();
}
$("seg-video").addEventListener("click", () => pickKind("video"));
$("seg-audio").addEventListener("click", () => pickKind("audio"));
$("seg-photos").addEventListener("click", () => pickKind("photos"));
$("seg-stories").addEventListener("click", () => pickKind("stories"));
$("seg-gif").addEventListener("click", () => pickKind("gif"));

/* ---------- in-app player ---------- */
let lastFocus = null;
const MIME_BY_EXT = {
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4a: "audio/mp4",
  mp3: "audio/mpeg", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg",
  opus: "audio/ogg", wav: "audio/wav",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  gif: "image/gif", heic: "image/heic", bmp: "image/bmp", avif: "image/avif",
};
/* ---------- custom player ----------
   The browser's own media UI (a Russian control bar + a Russian long-press
   menu) is replaced entirely by the panel above: play/pause, a scrubbable
   timeline, time, mute, fullscreen and an overflow menu (download / speed /
   picture-in-picture). Every glyph is drawn in-house. */
const P = { el: null, isAudio: false, src: "", name: "", scrubbing: false, inPip: false, pipOnly: false };
const MEDIA_EVENTS = ["timeupdate", "durationchange", "progress", "loadedmetadata"];
const STATE_EVENTS = ["play", "pause", "ended", "volumechange"];

function saveToPhone(src, name) {
  const a = document.createElement("a");
  a.href = src + "?dl=1"; a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => a.remove(), 1000);
  toast("↓ Telefonga saqlanmoqda…");
}

/* Fallback when the shell has no share method: the ?dl=1 handoff still works
   (the WebView gives it to DownloadManager), but on-device it COPIES a file
   that is already here into public Downloads — so the wording must not claim
   a transfer to the phone. */
function copyToDownloads(src, name) {
  const a = document.createElement("a");
  a.href = src + "?dl=1"; a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => a.remove(), 1000);
  toast("\u2193 Fayl «Yuklamalar»ga nusxalanmoqda — boshqa ilova shu yerdan ochadi");
}

/* Local mode only: the bytes are already on this phone (app-private storage),
   so "download" becomes "open with / share to another app". The shell answers
   through ReelBridge.shareMedia/openMedia (FileProvider intent); without such
   a method the caller decides the fallback (player or copy-to-Downloads). */
function shareOnDevice(name) {
  const b = window.ReelBridge;
  if (!b) return false;
  // Prefer a content:// share by file name (other apps cannot reach our loopback
  // http server, so an http URL is useless for cross-app sharing).
  if (typeof b.shareFileByName === "function") {
    try { b.shareFileByName(name); return true; } catch { /* fall through */ }
  }
  const url = location.origin + "/media/" + encodeURIComponent(name);
  for (const m of ["shareMedia", "openMedia"]) {
    if (typeof b[m] === "function") {
      try { b[m](url); return true; } catch { /* try the next one */ }
    }
  }
  return false;
}

function pTime() {
  const el = P.el; if (!el) return;
  const d = isFinite(el.duration) ? el.duration : 0;
  const c = el.currentTime || 0;
  $("c-time").textContent = fmtDur(c) + " / " + fmtDur(d);
  const pct = d ? (c / d) * 100 : 0;
  $("c-fill").style.width = pct + "%";
  $("c-seek").setAttribute("aria-valuenow", String(Math.round(pct)));
  try {
    if (el.buffered.length && d) $("c-buf").style.width = (el.buffered.end(el.buffered.length - 1) / d) * 100 + "%";
  } catch { /* ignore */ }
}
function pSync() {
  const el = P.el; if (!el) return;
  const playing = !el.paused && !el.ended;
  $("c-play").classList.toggle("is-playing", playing);
  $("c-play").setAttribute("aria-label", playing ? "Pauza" : "Ijro");
  $("c-vol").classList.toggle("is-muted", el.muted || el.volume === 0);
  // A–B loop: once both points are set, wrap back to A when reaching B
  if (P.ab && P.ab.b != null && el.currentTime >= P.ab.b) el.currentTime = P.ab.a;
  pTime();
  reportVideoState();
}
function pToggle() {
  const el = P.el; if (!el) return;
  if (el.paused) { if (el.ended) el.currentTime = 0; el.play().catch(() => {}); }
  else el.pause();
}
function pSeekTo(clientX) {
  const el = P.el; if (!el || !isFinite(el.duration) || !el.duration) return;
  const r = $("c-seek").getBoundingClientRect();
  let f = (clientX - r.left) / r.width; f = Math.max(0, Math.min(1, f));
  el.currentTime = f * el.duration; pTime();
}
function pBind(el) {
  MEDIA_EVENTS.forEach((e) => el.addEventListener(e, pTime));
  STATE_EVENTS.forEach((e) => el.addEventListener(e, pSync));
}
function pUnbind(el) {
  if (!el) return;
  MEDIA_EVENTS.forEach((e) => el.removeEventListener(e, pTime));
  STATE_EVENTS.forEach((e) => el.removeEventListener(e, pSync));
}
function setSpeed(rate) {
  if (P.el) P.el.playbackRate = rate;
  document.querySelectorAll("#pm-speeds .spd").forEach((b) =>
    b.classList.toggle("on", Number(b.dataset.spd) === rate));
}

/* ---------- picture-in-picture, three tiers ----------
   shell    : APK -> ReelBridge.enterPip(), Android PiP cropped to the video
   document : desktop Chrome -> Document PiP: a window WE build, so every icon
              inside it is ours (the system PiP bar cannot be restyled)
   video    : plain browser -> native video PiP (system controls, best effort) */
function pipTier() {
  try {
    if (window.ReelBridge && ReelBridge.pipSupport && ReelBridge.pipSupport() === "1") return "shell";
  } catch { /* not in the shell */ }
  if (window.documentPictureInPicture) return "document";
  if (document.pictureInPictureEnabled) return "video";
  return null;
}
/* the APK crops its PiP window to this rectangle — report it while playing */
function reportVideoState() {
  const b = window.ReelBridge;
  if (!b || !b.videoState) return;
  const v = $("video-el");
  const live = !P.isAudio && v && !$("player").hidden && !v.paused && !v.ended
    && v.getBoundingClientRect().width > 16;
  try {
    if (!live) { b.videoState('{"p":false}'); return; }
    const r = v.getBoundingClientRect();
    b.videoState(JSON.stringify({ p: true, x: r.left, y: r.top, w: r.width, h: r.height }));
  } catch { /* shell busy */ }
}
window.reelPipMode = function (on) {
  P.inPip = !!on;
  if (!on) pSync();          // system may have paused us while in the window
};

let docPipWin = null;
let docPipHolder = null;
let docPipVideo = null;   /* the node lives in the OTHER document now, so
                             getElementById on this page cannot find it */
function docPipActive() {
  if (docPipWin && docPipWin.closed) docPipWin = null;
  return !!docPipWin;
}
/* Put the adopted <video> back where it came from. Synchronous and safe to
   call twice (openPlayer reclaims first, the window's pagehide then no-ops). */
function reclaimVideo() {
  if (!docPipHolder || !docPipVideo) { docPipHolder = null; return; }
  if (docPipHolder.parentNode) docPipHolder.parentNode.insertBefore(docPipVideo, docPipHolder);
  docPipHolder.remove();
  docPipHolder = null;
  docPipVideo = null;
  document.querySelectorAll(".pip-note").forEach((n) => n.remove());
}
function closeDocPip() {
  if (docPipWin) { try { docPipWin.close(); } catch { /* already gone */ } }
}
function pHardStop(el) {
  try { el.pause(); el.removeAttribute("src"); el.load(); } catch { /* already gone */ }
}
function openDocPip(v) {
  if (docPipActive()) { closeDocPip(); return Promise.resolve(); }
  return window.documentPictureInPicture.requestWindow({ width: 480, height: 270 })
    .then((win) => {
      docPipWin = win;
      const dark = document.documentElement.dataset.theme === "dark";
      const st = win.document.createElement("style");
      st.textContent = `
        :root{color-scheme:${dark ? "dark" : "light"}}
        html,body{margin:0;height:100%;background:#000;overflow:hidden;
          font:13px/1.2 "Segoe UI",system-ui,sans-serif}
        .wrap{display:flex;flex-direction:column;height:100%}
        .stage{flex:1;position:relative;display:flex;align-items:center;justify-content:center;min-height:0}
        .stage video{width:100%;height:100%;object-fit:contain;display:block}
        .bar{display:flex;align-items:center;gap:8px;padding:6px 10px;
          background:#101014;color:#ececf1}
        button{border:0;background:transparent;color:#ececf1;width:30px;height:30px;
          border-radius:8px;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
        button:hover{background:rgba(236,236,241,.14)}
        svg{width:16px;height:16px}
        .time{font-variant-numeric:tabular-nums;color:#a3a4b3;white-space:nowrap}
        .track{flex:1;height:14px;position:relative;cursor:pointer}
        .rail{position:absolute;left:0;right:0;top:5px;height:4px;border-radius:2px;background:rgba(236,236,241,.22)}
        .fill{position:absolute;left:0;top:5px;height:4px;border-radius:2px;background:#ececf1;width:0}
        .knob{position:absolute;top:2px;width:10px;height:10px;border-radius:50%;background:#ececf1;left:0;transform:translateX(-5px)}
      `;
      win.document.head.appendChild(st);
      const wrap = win.document.createElement("div");
      wrap.className = "wrap";
      wrap.innerHTML =
        '<div class="stage"></div>' +
        '<div class="bar">' +
        '<button class="pp" aria-label="Ijro"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg></button>' +
        '<span class="time">0:00 / 0:00</span>' +
        '<div class="track" role="slider" aria-label="Vaqt" tabindex="0"><div class="rail"></div><div class="fill"></div><div class="knob"></div></div>' +
        '<button class="cl" aria-label="Yopish"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>' +
        "</div>";
      win.document.body.appendChild(wrap);
      const stage = wrap.querySelector(".stage");
      const pp = wrap.querySelector(".pp");
      const cl = wrap.querySelector(".cl");
      const tm = wrap.querySelector(".time");
      const track = wrap.querySelector(".track");
      const fill = wrap.querySelector(".fill");
      const knob = wrap.querySelector(".knob");
      const PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>';
      const PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7.5 5h3.2v14H7.5zM13.3 5h3.2v14h-3.2z"/></svg>';

      docPipHolder = document.createElement("div");
      v.parentNode.insertBefore(docPipHolder, v);
      /* The PiP window's document base is about:blank, so a relative
         "/media/x.webm" resolves to nothing there and the element dies at
         readyState 0. Absolutise the src BEFORE the move, then restore the
         playback position the reload would otherwise lose. */
      const abs = v.currentSrc || v.src;
      const t0 = v.currentTime || 0;
      const wasPlaying = !v.paused;
      if (abs) v.setAttribute("src", abs);
      stage.appendChild(v);           // adopted into the PiP document
      docPipVideo = v;
      /* the sheet would otherwise show an empty black box where the video was */
      const note = document.createElement("div");
      note.className = "pip-note";
      note.textContent = "Video PiP oynasida davom etmoqda";
      $("stage").appendChild(note);
      if (t0 > 1) {
        const resume = () => {
          v.removeEventListener("loadedmetadata", resume);
          v.currentTime = t0;
        };
        v.addEventListener("loadedmetadata", resume);
      }
      if (wasPlaying) v.play().catch(() => {});

      const sync = () => {
        const playing = !v.paused && !v.ended;
        pp.innerHTML = playing ? PAUSE : PLAY;
        pp.setAttribute("aria-label", playing ? "Pauza" : "Ijro");
        const d = isFinite(v.duration) ? v.duration : 0;
        const c = v.currentTime || 0;
        tm.textContent = fmtDur(c) + " / " + fmtDur(d);
        const pct = d ? (c / d) * 100 : 0;
        fill.style.width = pct + "%";
        knob.style.left = pct + "%";
      };
      const events = ["play", "pause", "ended", "timeupdate", "durationchange"];
      events.forEach((e) => v.addEventListener(e, sync));
      sync();

      pp.addEventListener("click", () => {
        if (v.paused) { if (v.ended) v.currentTime = 0; v.play().catch(() => {}); }
        else v.pause();
      });
      cl.addEventListener("click", () => win.close());
      const seekAt = (x) => {
        if (!isFinite(v.duration) || !v.duration) return;
        const r = track.getBoundingClientRect();
        v.currentTime = Math.max(0, Math.min(1, (x - r.left) / r.width)) * v.duration;
      };
      track.addEventListener("pointerdown", (e) => {
        track.setPointerCapture(e.pointerId); seekAt(e.clientX);
        const mv = (ev) => seekAt(ev.clientX);
        const up = () => {
          track.removeEventListener("pointermove", mv);
          track.removeEventListener("pointerup", up);
        };
        track.addEventListener("pointermove", mv);
        track.addEventListener("pointerup", up);
      });
      win.addEventListener("pagehide", () => {
        events.forEach((e) => v.removeEventListener(e, sync));
        reclaimVideo();
        docPipWin = null;
        if (P.pipOnly) { P.pipOnly = false; pHardStop(v); }
        else pSync();
      });
    });
}

function openMenu() { $("pmenu").hidden = false; $("player-more").setAttribute("aria-expanded", "true"); }
function closeMenu() { $("pmenu").hidden = true; $("player-more").setAttribute("aria-expanded", "false"); }
function showFallback() {
  const v = $("video-el"), a = $("audio-el"), fb = $("player-fallback");
  v.hidden = a.hidden = true;
  fb.classList.add("on");
  /* the button text is painted by paintLocalWording; only the action differs */
  fb.querySelector(".btn").onclick = () => {
    if (isLocal()) {
      if (!shareOnDevice(P.name)) copyToDownloads(P.src, P.name);
    } else {
      saveToPhone(P.src, P.name);
    }
  };
}

function openPlayer(src, name, isAudio) {
  lastFocus = document.activeElement;
  closeMenu();
  /* opening the app player ends the PiP session — bring the video home first */
  if (docPipActive()) { reclaimVideo(); closeDocPip(); }
  P.pipOnly = false;
  P.isAudio = isAudio; P.src = src; P.name = name;
  P.ab = null;
  $("player-name").textContent = name;
  const v = $("video-el"), a = $("audio-el"), fb = $("player-fallback");
  $("stage").classList.toggle("audio", isAudio);
  $("audio-art").hidden = !isAudio;
  v.hidden = isAudio; a.hidden = !isAudio; fb.classList.remove("on");
  pUnbind(P.el);
  const el = isAudio ? a : v;
  P.el = el;
  el.src = src;
  pBind(el);
  setSpeed(1);
  $("pm-pip").hidden = isAudio || !pipTier();
  const ext = (src.split(".").pop() || "").split("?")[0].toLowerCase();
  const mime = MIME_BY_EXT[ext];
  if (mime ? !el.canPlayType(mime) : true) {
    el.removeAttribute("src"); pUnbind(el); P.el = null;
    showFallback();
    $("player").hidden = false; $("sheet-scrim").hidden = false;
    $("player").focus();
    return;
  }
  el.onerror = showFallback;
  vt(() => {
    $("player").hidden = false;
    $("sheet-scrim").hidden = false;
    document.querySelector("main").inert = true;
    document.querySelector(".tabs").inert = true;
  });
  /* focus the sheet, not its close button — an auto-focused ✕/⋮ looks "lit"
     (focus ring) and pulls the eye away from the video */
  $("player").focus();
  el.play().catch(() => { /* autoplay blocked — the user taps play */ });
  pSync();
}
function closePlayer() {
  const v = $("video-el"), a = $("audio-el");
  if (docPipActive()) {
    /* The video is alive inside the PiP window. Closing the sheet must NOT
       kill it — keeping it playing is the entire point of PiP. Hand ownership
       to the window; its pagehide will do the cleanup we are skipping. */
    P.pipOnly = true;
    closeMenu();
    $("player").hidden = true;
    $("sheet-scrim").hidden = true;
    document.querySelector("main").inert = false;
    document.querySelector(".tabs").inert = false;
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch { /* gone */ } }
    return;
  }
  closeDocPip();
  pUnbind(P.el);
  v.pause(); a.pause();
  v.removeAttribute("src"); a.removeAttribute("src");
  v.load(); a.load();
  v.onerror = a.onerror = null;
  P.el = null;
  closeMenu();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $("player").classList.remove("pseudo-full");
  vt(() => {
    $("player").hidden = true;
    $("sheet-scrim").hidden = true;
    document.querySelector("main").inert = false;
    document.querySelector(".tabs").inert = false;
  });
  reportVideoState();   // the shell must stop cropping a PiP for a dead video
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
$("player-close").addEventListener("click", closePlayer);
$("c-play").addEventListener("click", pToggle);
/* tap the picture itself to play/pause (YouTube-style); the control bar and the
   overflow menu opt out, and an open menu swallows the tap so a long-press that
   raised it does not also flip playback */
$("stage").addEventListener("click", (e) => {
  if (!$("pmenu").hidden) return;
  if (e.target.closest(".ctrl") ||
      e.target.closest(".pmenu") || $("player-fallback").classList.contains("on")) return;
  pToggle();
});
$("c-vol").addEventListener("click", () => { const el = P.el; if (el) { el.muted = !el.muted; pSync(); } });
$("c-full").addEventListener("click", () => {
  const stage = $("stage");
  if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
  const pending = stage.requestFullscreen && stage.requestFullscreen();
  if (pending && pending.catch) {
    pending.catch(() => $("player").classList.add("pseudo-full"));
  } else if (!pending) {
    /* WebView (the APK) has no Fullscreen API at all — without this the
       button would do nothing. The sheet grows to the whole viewport. */
    $("player").classList.add("pseudo-full");
  }
});
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) $("player").classList.remove("pseudo-full");
});
$("player-more").addEventListener("click", () => { $("pmenu").hidden ? openMenu() : closeMenu(); });
$("pm-dl").addEventListener("click", () => {
  /* label is painted by paintLocalWording: LAN = download to phone,
     local = share the on-device file with another app */
  if (isLocal()) {
    if (window.ReelBridge && ReelBridge.saveToPhone) { ReelBridge.saveToPhone(P.name); toast("↓ Saqlanmoqda…"); }
    else if (!shareOnDevice(P.name)) copyToDownloads(P.src, P.name);
  } else {
    saveToPhone(P.src, P.name);
  }
  closeMenu();
});
$("pm-pip").addEventListener("click", () => {
  closeMenu();
  const v = $("video-el");
  if (!v) return;
  const tier = pipTier();
  if (tier === "shell") { reportVideoState(); try { ReelBridge.enterPip(); } catch { /* no PiP */ } return; }
  if (tier === "document") { openDocPip(v).catch(() => toast("PiP oynasi ochilmadi")); return; }
  if (tier === "video") v.requestPictureInPicture().catch(() => {});
});

/* ---------- v3.1 media ops: frame, gif, A-B loop ---------- */
async function makeFrame() {
  if (!P.name || !P.el) return;
  toast("↓ Kadr olinmoqda…");
  try {
    const r = await api.post("/api/frame", { file: P.name, time: Math.floor(P.el.currentTime || 0) });
    if (r.ok) openMediaPreview(r.name, "Kadr saqlandi");
  } catch (ex) { toast("✕ Kadr: " + ex.message); }
}
async function makeGif() {
  if (!P.name || !P.el) return;
  closeMenu();
  toast("◐ GIF yasilmoqda (eng qiziqarli joy)…");
  try {
    const r = await api.post("/api/gif", { file: P.name, mode: "smart", dur: 5 });
    if (r.ok) { openMediaPreview(r.name, "GIF tayyor · " + (r.start != null ? r.start + "s dan" : "")); }
    else toast("✕ GIF: " + (r.error || "xato"));
  } catch (ex) { toast("✕ GIF: " + ex.message); }
}
$("pm-frame").addEventListener("click", () => { closeMenu(); makeFrame(); });
$("pm-gif").addEventListener("click", () => { closeMenu(); makeGif(); });
if ($("c-frame")) $("c-frame").addEventListener("click", makeFrame);
if ($("c-gif")) $("c-gif").addEventListener("click", makeGif);

/* ---------- convert tools (Asboblar) ---------- */
async function runConvert(op, params, label) {
  if (!P.name) { toast("✕ Avval faylni oching"); return; }
  closeMenu();
  toast("↓ " + label + "…");
  try {
    const r = await api.post("/api/convert", { file: P.name, op, params });
    if (r.ok) openMediaPreview(r.name, label + " tayyor");
    else toast("✕ " + (r.error || "xato"));
  } catch (ex) { toast("✕ " + ex.message); }
}
function trimParams() {
  const t = P.el ? (P.el.currentTime || 0) : 0;
  if (P.ab && P.ab.b != null && P.ab.b > P.ab.a) return { start: P.ab.a, end: P.ab.b };
  return { start: Math.max(0, Math.floor(t)), end: Math.floor(t) + 5 };
}
if ($("pm-mp3")) $("pm-mp3").addEventListener("click", () => runConvert("audio", { format: "mp3" }, "MP3"));
if ($("pm-webp")) $("pm-webp").addEventListener("click", () => runConvert("webp", {}, "WEBP"));
if ($("pm-speed")) $("pm-speed").addEventListener("click", () => runConvert("speed", { factor: 1.5 }, "Tezlik 1.5×"));
if ($("pm-reverse")) $("pm-reverse").addEventListener("click", () => runConvert("reverse", {}, "Teskari"));
if ($("pm-trim")) $("pm-trim").addEventListener("click", () => runConvert("trim", trimParams(), "Kesish"));
if ($("pm-scale")) $("pm-scale").addEventListener("click", () => runConvert("scale", { width: 480 }, "Kichraytirish"));

/* ---------- media preview sheet (v3.2) ---------- */
function openMediaPreview(name, title) {
  state.mediaPreview = name;
  $("media-title").textContent = title || "Natija";
  const img = $("media-img");
  img.src = "/media/" + encodeURIComponent(name);
  $("media-sheet").hidden = false;
  $("sheet-scrim").hidden = false;
}
function closeMediaPreview() {
  $("media-sheet").hidden = true;
  $("sheet-scrim").hidden = true;
  $("media-img").removeAttribute("src");
  state.mediaPreview = null;
}
$("media-close").addEventListener("click", closeMediaPreview);
$("media-share").addEventListener("click", () => {
  if (!state.mediaPreview) return;
  if (!shareOnDevice(state.mediaPreview)) toast("✕ Ulab bo'lmadi");
});
function abReset() { P.ab = null; const b = $("pm-ab"); if (b) { b.setAttribute("aria-pressed", "false"); } }
$("pm-ab").addEventListener("click", () => {
  closeMenu();
  if (!P.el) return;
  if (!P.ab) { P.ab = { a: P.el.currentTime, b: null }; $("pm-ab").setAttribute("aria-pressed", "true"); toast("A belgilandi — endi B nuqtasiga oling"); }
  else if (P.ab.b == null) { P.ab.b = P.el.currentTime; if (P.ab.b <= P.ab.a) { const t = P.ab.a; P.ab.a = P.ab.b; P.ab.b = t; } toast("● A–B takror yoqilgan"); }
  else { abReset(); toast("○ A–B takror o'chirildi"); }
});
/* keep the APK's PiP crop honest when the layout moves under a playing video */
let pipRaf = 0;
["resize", "scroll"].forEach((ev) => window.addEventListener(ev, () => {
  if (!window.ReelBridge || !ReelBridge.videoState) return;
  cancelAnimationFrame(pipRaf);
  pipRaf = requestAnimationFrame(reportVideoState);
}, { passive: true }));
document.querySelectorAll("#pm-speeds .spd").forEach((b) =>
  b.addEventListener("click", () => setSpeed(Number(b.dataset.spd))));
/* seek: pointer scrub + keyboard */
const seek = $("c-seek");
seek.addEventListener("pointerdown", (e) => {
  P.scrubbing = true; seek.classList.add("drag"); seek.setPointerCapture(e.pointerId); pSeekTo(e.clientX);
});
seek.addEventListener("pointermove", (e) => { if (P.scrubbing) pSeekTo(e.clientX); });
["pointerup", "pointercancel"].forEach((ev) => seek.addEventListener(ev, () => {
  P.scrubbing = false; seek.classList.remove("drag");
}));
seek.addEventListener("keydown", (e) => {
  const el = P.el; if (!el || !isFinite(el.duration)) return;
  if (e.key === "ArrowRight") { el.currentTime = Math.min(el.duration, el.currentTime + 5); pTime(); e.preventDefault(); }
  else if (e.key === "ArrowLeft") { el.currentTime = Math.max(0, el.currentTime - 5); pTime(); e.preventDefault(); }
});
/* native right-click / long-press menu → our in-house menu instead */
$("stage").addEventListener("contextmenu", (e) => {
  if (e.target.closest(".ctrl") || e.target.closest(".pmenu")) return;
  e.preventDefault(); openMenu();
});
let lpTimer = 0;
$("stage").addEventListener("touchstart", (e) => {
  if (e.target.closest(".ctrl") || e.target.closest(".pmenu")) return;
  lpTimer = setTimeout(openMenu, 520);
}, { passive: true });
["touchend", "touchmove", "touchcancel"].forEach((ev) =>
  $("stage").addEventListener(ev, () => clearTimeout(lpTimer), { passive: true }));

$("sheet-scrim").addEventListener("click", () => {
  if (!$("confirm-sheet").hidden) closeConfirm();
  else if (!$("search-sheet").hidden) closeSearch();
  else if (!$("media-sheet").hidden) closeMediaPreview();
  else if (!$("rename-sheet").hidden) closeRename();
  else if (!$("vopt-sheet").hidden) closeVOptions();
  else if (!$("preset-sheet").hidden) closePicker();
  else if (!$("cap-sheet").hidden) closeCap();
  else if (!$("eparam-sheet").hidden) { $("eparam-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if (!$("efile-sheet").hidden) { $("efile-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else closePlayer();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("pmenu").hidden) closeMenu();
  else if (!$("confirm-sheet").hidden) closeConfirm();
  else if (!$("media-sheet").hidden) closeMediaPreview();
  else if (!$("rename-sheet").hidden) closeRename();
  else if (!$("vopt-sheet").hidden) closeVOptions();
  else if (!$("preset-sheet").hidden) closePicker();
  else if (!$("cap-sheet").hidden) closeCap();
  else if (!$("eparam-sheet").hidden) { $("eparam-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if (!$("efile-sheet").hidden) { $("efile-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if (!$("player").hidden && $("player").classList.contains("pseudo-full"))
    $("player").classList.remove("pseudo-full");
  else if (!$("player").hidden) closePlayer();
});
document.addEventListener("click", (e) => {
  if ($("pmenu").hidden) return;
  if (e.target.closest("#pmenu") || e.target.closest("#player-more")) return;
  closeMenu();
});
$("done-home").addEventListener("click", () => { $("url").value = ""; show("home"); });
$("done-open").addEventListener("click", () => {
  if (state.lastMedia) openPlayer(state.lastMedia.src, state.lastMedia.name, state.lastMedia.isAudio);
});
/* LAN: done-save stays a plain <a download> (DownloadManager handoff).
   Local: the file is already on the phone — the anchor (labelled "Faylni
   ochish" by paintLocalWording) opens it instead of re-copying it. */
$("done-save").addEventListener("click", (e) => {
  if (!isLocal()) return;
  e.preventDefault();
  const lm = state.lastMedia;
  if (!lm) return;
  if (!shareOnDevice(lm.name)) openPlayer(lm.src, lm.name, lm.isAudio);
});

/* ---------- settings ---------- */
let initCache = null;
async function ensureInit() {
  if (initCache) return initCache;
  try { initCache = await api.get("/api/init"); } catch { return null; }
  setLocalMode(initCache); // the server's `local` flag is the authority
  return initCache;
}
/* ---------- settings: custom bottom-sheet quality picker (no native dropdown) ---------- */
let presetOptions = [];
function currentDefault() {
  const def = store.get("rm.preset") || "720";
  return presetOptions.some((p) => p.key === def) ? def : "best";
}
function renderPickerButton() {
  const p = presetOptions.find((x) => x.key === currentDefault());
  $("preset-btn").textContent = p ? p.label : "720p";
}
/* the version badge was HTML-only until now — this is the wiring it never had */
async function renderVersion() {
  const badge = $("ver-text"), detail = $("ver-detail");
  let app = null;
  try { app = await api.get("/api/app"); } catch { /* offline is handled below */ }
  const inShell = !!(window.ReelBridge && ReelBridge.version);
  let shellName = "", shellCode = 0;
  if (inShell) {
    try {
      const parts = String(ReelBridge.version()).split("|");
      shellName = parts[0]; shellCode = Number(parts[1] || 0);
    } catch { /* report as unknown, never as a wrong number */ }
  }
  if (inShell && shellName) {
    badge.textContent = "v" + shellName;
    if (app && app.available && Number(app.versionCode) > shellCode)
      detail.textContent = isLocal()
        ? `Yangi versiya (v${app.versionName}) mavjud — keyingi ochilishda o‘zi yangilanadi`
        : `Serverda v${app.versionName} bor — keyingi ochilishda o‘zi yangilanadi`;
    else if (app && app.available)
      detail.textContent = "Bu — eng yangi Android qobig‘i";
    else detail.textContent = "Android qobig‘i";
  } else if (!inShell) {
    badge.textContent = "web";
    detail.textContent = "Brauzer rejimi — qobiq (APK) ishlatilmayapti";
  } else {
    badge.textContent = "?";
    detail.textContent = "Server bilan aloqa yo'q";
  }
}

/* engine (yt-dlp) status + hot-update wiring (v3.5) */
async function renderEngine() {
  const info = $("engine-info"), btn = $("engine-update");
  if (!info) return;
  let st = null;
  try { st = await api.get("/api/engine"); } catch { info.textContent = "— (oflayn)"; return; }
  let txt = "yt-dlp " + st.current;
  if (st.override) txt += " (yangilangan)";
  if (st.updateAvailable && st.latest) txt += ` · yangisi ${st.latest} mavjud`;
  info.textContent = txt;
  if (btn) btn.disabled = !st.updateAvailable;
}
if ($("engine-update")) $("engine-update").addEventListener("click", async () => {
  const btn = $("engine-update");
  btn.disabled = true; btn.textContent = "Yangilanmoqda…";
  try {
    const r = await api.post("/api/engine/update", {});
    if (r.ok) toast(r.to ? ("✓ Dvigatel " + r.to + " ga yangilandi") : "✓ Dvigatel yangilandi");
    else toast("✕ " + (r.error || "muvaffaqiyatsiz"));
  } catch (ex) { toast("✕ " + ex.message); }
  btn.textContent = "Dvigatelni yangilash";
  renderEngine();
});
let shellUpdate = null;
$("ver-check").addEventListener("click", async () => {
  const dl = $("ver-download");
  if (window.ReelBridge && ReelBridge.checkUpdate) {
    // If a download is already running or finished, do NOT offer it again —
    // just reopen the progress page. This is the "mash Tekshirish → download
    // reappears" bug the user reported.
    const st = readUpdateStatus();
    if (st && (st.state === "downloading" || st.state === "done")) {
      openUpdatePage(st); startUpdatePolling(); return;
    }
    const btn = $("ver-check"); btn.disabled = true;
    let res = null;
    try { res = JSON.parse(ReelBridge.checkUpdate()); } catch (e) { res = null; }
    btn.disabled = false;
    if (res && res.ok && res.hasUpdate) {
      shellUpdate = res;
      if (dl) { dl.hidden = false; dl.textContent = "v" + res.versionName + " yuklab olish"; }
      toast("● v" + res.versionName + " mavjud — yuklab olish uchun bosing");
    } else if (res && res.ok) {
      shellUpdate = null; if (dl) dl.hidden = true;
      toast("✓ Eng yangi versiyasiz");
    } else {
      toast("✕ Tekshirib bo'lmadi (oflayn?)");
    }
    renderVersion();
    return;
  }
  // browser / LAN: the page itself is the build — check the fingerprint
  try { await checkBuild(); } catch { /* ignore */ }
  if (!updateQueued && $("update-bar").hidden) toast("Yangi versiya yo'q");
  renderVersion();
});
if ($("ver-download")) $("ver-download").addEventListener("click", () => {
  if (!shellUpdate || !window.ReelBridge || !ReelBridge.downloadUpdate) return;
  $("ver-download").hidden = true;   // hide immediately: one action, no re-mash
  ReelBridge.downloadUpdate(shellUpdate.url, shellUpdate.versionName, shellUpdate.sha256 || "");
  openUpdatePage({ state: "downloading", pct: 0, version: shellUpdate.versionName });
  startUpdatePolling();
});

/* ---------- update progress page ---------- */
let updatePollTimer = 0;
function readUpdateStatus() {
  if (!(window.ReelBridge && ReelBridge.updateStatus)) return null;
  try { return JSON.parse(ReelBridge.updateStatus()); } catch { return null; }
}
function openUpdatePage(st) {
  const page = $("update-page"); if (!page) return;
  page.hidden = false;
  paintUpdate(st);
}
function closeUpdatePage() {
  const page = $("update-page"); if (page) page.hidden = true;
  if (updatePollTimer) { clearTimeout(updatePollTimer); updatePollTimer = 0; }
}
function paintUpdate(st) {
  const pct = Math.max(0, Math.min(100, st.pct || 0));
  const ring = $("up-ring"); if (ring) ring.style.setProperty("--p", pct);
  const pf = $("up-barfill"); if (pf) pf.style.width = pct + "%";
  const pctEl = $("up-pct"); if (pctEl) pctEl.textContent = pct + "%";
  $("up-sub").textContent = st.version ? "Reel Mobile v" + st.version : "Reel Mobile";
  const err = $("up-err"), retry = $("up-retry");
  if (st.state === "error") {
    $("up-title").textContent = "Yuklab bo'lmadi";
    err.hidden = false; err.textContent = st.error || "";
    retry.hidden = false;
  } else if (st.state === "done") {
    $("up-title").textContent = "Tayyor";
    $("up-pct").textContent = "100%";
    $("up-sub").textContent = "O'rnatish oynasi ochilmoqda…";
    err.hidden = true; retry.hidden = true;
  } else {
    $("up-title").textContent = "Yangilanish yuklanmoqda";
    err.hidden = true; retry.hidden = true;
  }
}
function startUpdatePolling() {
  if (updatePollTimer) clearTimeout(updatePollTimer);
  const tick = () => {
    const st = readUpdateStatus();
    if (!st) { closeUpdatePage(); return; }
    paintUpdate(st);
    if (st.state === "done") { setTimeout(closeUpdatePage, 1200); return; }
    if (st.state === "error") return;   // leave page up with retry
    if (st.state === "downloading") updatePollTimer = setTimeout(tick, 400);
    else closeUpdatePage();
  };
  updatePollTimer = setTimeout(tick, 300);
}
if ($("up-retry")) $("up-retry").addEventListener("click", () => {
  closeUpdatePage();
  const dl = $("ver-download");
  if (shellUpdate && dl) { dl.hidden = false; toast("● Qayta yuklash uchun bosing"); }
  else { try { $("ver-check").click(); } catch { /* ignore */ } }
});
if ($("auto-update")) {
  try { $("auto-update").setAttribute("aria-checked", ReelBridge && ReelBridge.getUpdateAuto ? ReelBridge.getUpdateAuto() === "1" : "false"); } catch { /* no bridge */ }
  $("auto-update").addEventListener("click", () => {
    const on = $("auto-update").getAttribute("aria-checked") !== "true";
    $("auto-update").setAttribute("aria-checked", String(on));
    try { if (window.ReelBridge && ReelBridge.setUpdateAuto) ReelBridge.setUpdateAuto(on ? "1" : "0"); } catch { /* no bridge */ }
    toast(on ? "Avto-yangilanish yoniq" : "Avto-yangilanish o'chiq");
  });
}
/* ---------- share mini-window (overlay) ---------- */
function refreshMiniStatus() {
  const sw = $("sw-mini"); if (!sw) return;
  if (!(window.ReelBridge && ReelBridge.overlayStatus)) {
    // browser / LAN: no overlay here
    if ($("mini-field")) $("mini-field").hidden = true;
    return;
  }
  if ($("mini-field")) $("mini-field").hidden = false;
  let st = { granted: false, miniOn: false };
  try { st = JSON.parse(ReelBridge.overlayStatus()); } catch { /* bridge busy */ }
  sw.setAttribute("aria-checked", String(!!st.miniOn));
  const perm = $("mini-perm");
  if (perm) perm.hidden = !!st.granted;
  const note = $("mini-note");
  if (note) {
    note.textContent = st.granted
      ? "Ruxsat berilgan. Yoqing — share qilganda ustingizda kichkina yuklash oynasi chiqadi."
      : "Ishlatish uchun 'boshqa ilovalar ustida ko'rsatish' ruxsati kerak.";
  }
}
if ($("sw-mini")) {
  $("sw-mini").addEventListener("click", () => {
    const on = $("sw-mini").getAttribute("aria-checked") !== "true";
    $("sw-mini").setAttribute("aria-checked", String(on));
    try { if (window.ReelBridge && ReelBridge.setMiniOn) ReelBridge.setMiniOn(on ? "1" : "0"); } catch { /* no bridge */ }
    if (on) {
      let st = { granted: false };
      try { st = JSON.parse(ReelBridge.overlayStatus()); } catch { /* busy */ }
      if (!st.granted) {
        toast("Ruxsat kerak — 'boshqa ilovalar ustida'ni yoqing");
        try { ReelBridge.requestOverlay(); } catch { /* no bridge */ }
      } else {
        toast("✓ Mini-oyna yoniq");
      }
    } else {
      toast("Mini-oyna o'chiq");
    }
    refreshMiniStatus();
  });
}
if ($("mini-perm")) $("mini-perm").addEventListener("click", () => {
  try { if (window.ReelBridge && ReelBridge.requestOverlay) ReelBridge.requestOverlay(); } catch { /* no bridge */ }
});

/* ---------- engine (yt-dlp) + ffmpeg status ---------- */
async function loadEngineInfo() {
  try {
    const e = await api.get("/api/engine");
    if ($("engine-ver")) $("engine-ver").textContent = e.current || "—";
    if ($("engine-detail")) {
      $("engine-detail").textContent = e.updateAvailable
        ? `Yangi dvigatel mavjud: ${e.latest}. Tuzatish uchun yangilang.`
        : "Dvigatel eng yangi holatda.";
    }
  } catch { if ($("engine-ver")) $("engine-ver").textContent = "—"; }
  try {
    const f = await api.get("/api/ffmpeg");
    if ($("ffmpeg-status")) {
      $("ffmpeg-status").textContent = f.available ? "OK" : "yo'q";
      $("ffmpeg-status").style.color = f.available ? "var(--success)" : "var(--danger)";
    }
    if (!f.available && $("engine-detail")) {
      const why = f.exception || f.stderr || ("returncode " + f.returncode);
      $("engine-detail").textContent = "ffmpeg ishlamayapti: " + String(why).slice(0, 160)
        + "  [yo'l: " + (f.path || "?") + "]";
    }
  } catch { /* ignore */ }
}
if ($("engine-update")) $("engine-update").addEventListener("click", async () => {
  const b = $("engine-update"); b.disabled = true;
  toast("↓ Dvigatel yangilanmoqda…");
  try {
    const r = await api.post("/api/engine/update", {});
    if (r.ok) { toast(`✓ Dvigatel: ${r.from} → ${r.to}`); loadEngineInfo(); }
    else toast("✕ " + (r.error || "yangilanmadi"));
  } catch (ex) { toast("✕ " + ex.message); }
  finally { b.disabled = false; }
});

/* ---------- crash journal ---------- */
let _logText = "";
async function loadLog() {
  try {
    const r = await api.get("/api/log");
    const lines = r.lines || [];
    _logText = lines.join("\n");
    if ($("log-count")) $("log-count").textContent = String(lines.length);
    if ($("log-box")) { $("log-box").textContent = _logText || "(bo'sh)"; $("log-box").hidden = false; }
    if ($("log-copy")) $("log-copy").hidden = false;
    if ($("log-clear")) $("log-clear").hidden = false;
  } catch { /* ignore */ }
}
if ($("log-view")) $("log-view").addEventListener("click", loadLog);
if ($("log-copy")) $("log-copy").addEventListener("click", () => {
  try { navigator.clipboard && navigator.clipboard.writeText(_logText || ""); toast("✓ Nusxa olindi"); }
  catch { toast("✕ Nusxa olinmadi"); }
});
if ($("log-clear")) $("log-clear").addEventListener("click", async () => {
  try { await api.post("/api/log", { clear: true }); loadLog(); toast("✓ Tozalandi"); }
  catch { toast("✕ Tozalanmadi"); }
});

/* ---------- advanced format picker ---------- */
function fmtLabel(f) {
  const both = f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none";
  const kind = both ? "video+audio" : (f.vcodec && f.vcodec !== "none" ? "video" : "audio");
  const size = f.size ? " · " + fmtBytes(f.size) : "";
  return `${f.res || "?"}${f.fps ? " " + f.fps + "fps" : ""} · ${f.ext} · ${kind}${size}`;
}
if ($("fmt-load")) $("fmt-load").addEventListener("click", async () => {
  const p = state.probe; if (!p || !p.url) return;
  const list = $("fmt-list"); const b = $("fmt-load"); b.disabled = true;
  if (!list.hidden && list.dataset.loaded) { list.hidden = true; b.disabled = false; return; }
  list.textContent = ""; list.hidden = false;
  list.innerHTML = '<div class="fmt-loading">Formatlar yuklanmoqda…</div>';
  try {
    const r = await api.post("/api/formats", { url: p.url });
    list.textContent = "";
    if (!r.ok || !r.formats || !r.formats.length) { list.innerHTML = '<div class="fmt-loading">✕ ' + (r.error || "format yo'q") + "</div>"; return; }
    for (const f of r.formats) {
      const row = document.createElement("button");
      row.type = "button"; row.className = "fmt-item";
      row.innerHTML = `<span class="fi-id">${esc(String(f.id))}</span><span class="fi-main">${esc(fmtLabel(f))}</span>`;
      row.addEventListener("click", () => {
        state.formatId = String(f.id);
        list.querySelectorAll(".fmt-item").forEach((x) => x.classList.remove("is-on"));
        row.classList.add("is-on");
        if ($("vopt-badge")) paintVoptBadge();
        toast("✓ Format: " + f.id);
      });
      list.appendChild(row);
    }
    list.dataset.loaded = "1";
  } catch (ex) { list.innerHTML = '<div class="fmt-loading">✕ ' + ex.message + "</div>"; }
  finally { b.disabled = false; }
});

/* ---------- montage (edit) ---------- */
function openEdit() {
  closeMenu();
  if (!P.name) { toast("✕ Avval faylni oching"); return; }
  $("edit-file").textContent = P.name;
  resetEditChips();
  ["ef-start", "ef-end", "ef-text"].forEach((id) => { const e = $(id); if (e) e.value = ""; });
  updateEditSummary();
  $("edit-sheet").hidden = false; $("sheet-scrim").hidden = false;
}
function closeEdit() { $("edit-sheet").hidden = true; $("sheet-scrim").hidden = true; }
function resetEditChips() {
  [["ef-speed-chips", "1"], ["ef-rotate-chips", ""], ["ef-width-chips", ""]].forEach(([id, def]) => {
    const box = $(id); if (!box) return; box.dataset.value = def;
    box.querySelectorAll(".chip").forEach((c) => c.classList.toggle("is-on", c.dataset.v === def));
  });
}
function chipVal(id) { const b = $(id); return b ? (b.dataset.value || "") : ""; }
function updateEditSummary() {
  const parts = [];
  const st = ($("ef-start") && $("ef-start").value.trim()), en = ($("ef-end") && $("ef-end").value.trim());
  if (st || en) parts.push("Kesish " + (st || "0") + "→" + (en || "oxirigacha") + "s");
  const sp = chipVal("ef-speed-chips"); if (sp && sp !== "1") parts.push("Tezlik " + sp + "×");
  const rot = chipVal("ef-rotate-chips"); if (rot) parts.push(rot + "° aylant.");
  const wd = chipVal("ef-width-chips"); if (wd) parts.push(wd + "p");
  const txt = ($("ef-text") && $("ef-text").value.trim()); if (txt) parts.push("Matn");
  const s = $("edit-summary"); if (s) s.textContent = parts.length ? ("Tanlangan: " + parts.join(" · ")) : "Hech narsa tanlanmadi";
}
function bindEditChips() {
  ["ef-speed-chips", "ef-rotate-chips", "ef-width-chips"].forEach((id) => {
    const box = $(id); if (!box) return;
    box.addEventListener("click", (e) => {
      const c = e.target.closest(".chip"); if (!c) return;
      box.dataset.value = c.dataset.v;
      box.querySelectorAll(".chip").forEach((x) => x.classList.toggle("is-on", x === c));
      updateEditSummary();
    });
  });
  ["ef-start", "ef-end", "ef-text"].forEach((id) => { const e = $(id); if (e) e.addEventListener("input", updateEditSummary); });
}
if ($("pm-edit")) $("pm-edit").addEventListener("click", openEdit);
if ($("edit-close")) $("edit-close").addEventListener("click", closeEdit);
bindEditChips();
if ($("edit-go")) $("edit-go").addEventListener("click", async () => {
  const num = (id) => { const v = $(id).value.trim(); return v === "" ? undefined : parseFloat(v); };
  const params = {};
  const st = num("ef-start"), en = num("ef-end");
  const sp = chipVal("ef-speed-chips"), rot = chipVal("ef-rotate-chips"), wd = chipVal("ef-width-chips");
  const txt = ($("ef-text") && $("ef-text").value.trim());
  if (st != null) params.start = st; if (en != null) params.end = en;
  if (sp && sp !== "1") params.speed = parseFloat(sp);
  if (wd) params.width = parseInt(wd, 10);
  if (rot) params.rotate = parseInt(rot, 10);
  if (txt) params.text = txt;
  if (!Object.keys(params).length) { toast("✕ Hech narsa tanlanmadi"); return; }
  const b = $("edit-go"); b.disabled = true; b.textContent = "Montaj bo'lmoqda…";
  try {
    const r = await api.post("/api/edit", { file: P.name, params });
    if (r.ok) { closeEdit(); openMediaPreview(r.name, "Montaj tayyor"); }
    else toast("✕ " + (r.error || "xato"));
  } catch (ex) { toast("✕ " + ex.message); }
  finally { b.disabled = false; b.textContent = "Montajni bajarish"; }
});

/* ---------- subtitle ---------- */
if ($("pm-sub")) $("pm-sub").addEventListener("click", async () => {
  closeMenu();
  const url = (state.probe && state.probe.url) || "";
  if (!url) { toast("✕ Avval havolani oching (probe)"); return; }
  toast("↓ Subtitr olinmoqda…");
  try {
    const r = await api.post("/api/subtitle", { url, lang: "en" });
    if (r.ok) toast(`✓ Subtitr: ${r.name}`);
    else toast("✕ " + (r.error || "topilmadi"));
  } catch (ex) { toast("✕ " + ex.message); }
});

/* ---------- upload (telegram/webdav) ---------- */
function openUpload() { closeMenu(); if (!P.name) { toast("✕ Avval faylni oching"); return; } $("up-file").textContent = P.name; $("up-sheet").hidden = false; $("sheet-scrim").hidden = false; }
function closeUpload() { $("up-sheet").hidden = true; $("sheet-scrim").hidden = true; }
/* ---------- whisper AI subtitle (PC server) ---------- */
if ($("pm-whisper")) $("pm-whisper").addEventListener("click", async () => {
  closeMenu();
  if (!P.name) { toast("✕ Avval faylni oching"); return; }
  const b = $("pm-whisper"); toast("✦ Whisper transkripsiya qilmoqda… (bir daqiqa)");
  try {
    const r = await api.post("/api/whisper", { file: P.name, model: "base" });
    if (r.ok) toast(`✓ AI subtitr: ${r.name} (${r.language || "?"})`);
    else toast("✕ " + (r.error || "topilmadi"));
  } catch (ex) { toast("✕ " + ex.message); }
});

if ($("pm-upload")) $("pm-upload").addEventListener("click", openUpload);
if ($("up-close")) $("up-close").addEventListener("click", closeUpload);
async function doUpload(dest) {
  const b = dest === "telegram" ? $("up-telegram") : $("up-webdav");
  b.disabled = true; toast("↓ Yuborilmoqda…");
  try {
    const r = await api.post("/api/upload", { file: P.name, dest });
    if (r.ok) { toast(`✓ ${r.to}ga yuborildi`); closeUpload(); }
    else toast("✕ " + (r.error || "xato"));
  } catch (ex) { toast("✕ " + ex.message); }
  finally { b.disabled = false; }
}
if ($("up-telegram")) $("up-telegram").addEventListener("click", () => doUpload("telegram"));
if ($("up-webdav")) $("up-webdav").addEventListener("click", () => doUpload("webdav"));

/* ---------- accent palettes ---------- */
const ACCENTS = {
  default: null,
  blue: { accent: "#4a86ff", onAccent: "#ffffff", muted: "rgba(74,134,255,0.16)" },
  violet: { accent: "#8b6bff", onAccent: "#ffffff", muted: "rgba(139,107,255,0.18)" },
  green: { accent: "#2fbf5f", onAccent: "#06240f", muted: "rgba(47,191,95,0.16)" },
  amber: { accent: "#f5a623", onAccent: "#241503", muted: "rgba(245,166,35,0.18)" },
};
function applyAccent(name) {
  const a = ACCENTS[name]; const root = document.documentElement;
  if (!a) { root.style.removeProperty("--accent"); root.style.removeProperty("--on-accent"); root.style.removeProperty("--accent-muted"); }
  else { root.style.setProperty("--accent", a.accent); root.style.setProperty("--on-accent", a.onAccent); root.style.setProperty("--accent-muted", a.muted); }
  store.set("rm.accent", name);
  document.querySelectorAll(".accent-dot").forEach((d) => d.classList.toggle("is-on", d.dataset.acc === name));
}
document.querySelectorAll(".accent-dot").forEach((d) => d.addEventListener("click", () => applyAccent(d.dataset.acc)));

/* ---------- upload config (settings) ---------- */
async function loadUploadConfig() {
  try {
    const c = await api.get("/api/upload/config");
    if ($("up-tg-chat")) $("up-tg-chat").placeholder = c.tg_chat ? ("chat: " + c.tg_chat) : "Chat ID";
    if ($("up-wd-url") && c.webdav_url) $("up-wd-url").placeholder = c.webdav_url;
    if ($("up-tg-token")) $("up-tg-token").placeholder = c.telegram ? "token saqlangan (yozsangiz almashtiriladi)" : "Telegram bot token";
  } catch { /* ignore */ }
}
if ($("up-save")) $("up-save").addEventListener("click", async () => {
  const cfg = {
    telegram: { token: $("up-tg-token").value.trim(), chat: $("up-tg-chat").value.trim() },
    webdav: { url: $("up-wd-url").value.trim(), user: $("up-wd-user").value.trim(), pass: $("up-wd-pass").value.trim() },
  };
  try { const r = await api.post("/api/upload/config", cfg); toast(r.ok ? "✓ Saqlandi" : "✕ " + (r.error || "")); loadUploadConfig(); }
  catch (ex) { toast("✕ " + ex.message); }
});

/* ---------- onboarding ---------- */
const ONB_STEPS = [
  { t: "Havolani yuboring", x: "Video, rasm yoki hikoya havolasini qo'ying — fayl bevosita telefoningizga saqlanadi." },
  { t: "Tur va qo'shimcha", x: "Video / Rasm / Hikoya / Qidiruv / Brauzer. Sifat, subtitr, montaj — hammasi shu yerda." },
  { t: "Kutubxona va GIF", x: "Barcha yuklanganlar Video·Audio·Rasm·Hikoya·GIF tab'larida. GIF tugmasi bilan animatsiya yarating." },
];
let onbStep = 0;
function renderOnb() {
  const s = ONB_STEPS[onbStep];
  $("onb-title").textContent = s.t; $("onb-text").textContent = s.x;
  $("onb-prev").hidden = onbStep === 0;
  $("onb-next").textContent = onbStep === ONB_STEPS.length - 1 ? "Boshlash" : "Keyingi";
  $("onb-dots").innerHTML = ONB_STEPS.map((_, i) => `<i class="${i === onbStep ? "on" : ""}"></i>`).join("");
}
function showOnboarding() { if (store.get("rm.onboarded")) return; onbStep = 0; renderOnb(); $("onboard").hidden = false; }
if ($("onb-next")) $("onb-next").addEventListener("click", () => {
  if (onbStep < ONB_STEPS.length - 1) { onbStep++; renderOnb(); }
  else { $("onboard").hidden = true; store.set("rm.onboarded", "1"); }
});
if ($("onb-prev")) $("onb-prev").addEventListener("click", () => { if (onbStep > 0) { onbStep--; renderOnb(); } });

if ($("repo-save")) $("repo-save").addEventListener("click", () => {
  if (!(window.ReelBridge && ReelBridge.setRepo)) return;
  try { ReelBridge.setRepo(($("repo-input").value || "").trim()); } catch { /* bridge busy */ }
});
async function renderSettings() {
  refreshMiniStatus();
  loadEngineInfo();
  loadUploadConfig();
  document.querySelectorAll(".accent-dot").forEach((d) => d.classList.toggle("is-on", d.dataset.acc === (store.get("rm.accent") || "default")));
  /* in the native APK the server address is a device setting, so it must be
     changeable even when that server is currently unreachable. In local mode
     there is no address to change — the server IS this phone — so the field
     stays hidden (CSS #server-* rules hide the whole block, LAN is untouched) */
  if ($("server-edit")) $("server-edit").hidden = isLocal() || !(window.ReelBridge && ReelBridge.openSettings);
  /* the GitHub channel has to be editable while the PC is OFF, so it is wired
     BEFORE the server call below that can fail and return early */
  const inShell = !!(window.ReelBridge && ReelBridge.getRepo && ReelBridge.setRepo);
  if ($("repo-field")) $("repo-field").hidden = !inShell;
  if (inShell && $("repo-input") && !$("repo-input").dataset.filled) {
    $("repo-input").dataset.filled = "1";
    try { $("repo-input").value = ReelBridge.getRepo() || ""; } catch { /* bridge busy */ }
  }
  if (inShell && $("repo-note")) {
    $("repo-note").textContent = isLocal()
      ? "Yangilanishlar GitHub’dan tekshiriladi. Bo‘sh qoldirsangiz yangi versiya avtomatik kelmaydi."
      : "Kompyuter o'chiq bo'lsa ham yangilanish shu yerdan keladi. Bo'sh qoldirsangiz faqat kompyuter ishlaydi.";
  }
  const init = await ensureInit();
  if (!init) return;
  if (isLocal()) {
    if ($("storage-note"))
      $("storage-note").textContent = "Fayllar shu telefonda saqlanadi — «Kutubxona» da oching yoki boshqa ilovaga yuboring.";
  } else {
    const shell = (window.ReelBridge && ReelBridge.openSettings) ? "Android ilova" : "brauzer";
    if ($("server-info")) $("server-info").textContent = `${location.host} · ${init.engine.name} · ${shell}`;
    if ($("storage-note"))
      $("storage-note").textContent = "Fayl avval server (kompyuter) da saqlanadi; «Telefonga yuklab olish» uni to'g'ridan-to'g'ri telefon xotirasiga o'tkazadi.";
  }
  renderVersion();
  // storage meter (v3.0) — free/total of the download volume
  const dk = init.disk;
  if (dk && dk.total > 0 && $("disk-meter")) {
    const usedPct = Math.min(100, Math.round((dk.used / dk.total) * 100));
    $("disk-meter").hidden = false;
    $("disk-fill").style.width = usedPct + "%";
    $("disk-cap").hidden = false;
    $("disk-cap").textContent = `${fmtBytes(dk.free)} bo'sh · jami ${fmtBytes(dk.total)}`;
  }
  if (!presetOptions.length) {
    presetOptions = init.presets
      .filter((p) => p.kind !== "audio")
      .map((p) => ({ key: p.key, label: p.label, desc: p.description || "" }));
  }
  renderEngine();
  renderPickerButton();
}
function openPicker() {
  const list = $("preset-list");
  list.textContent = "";
  for (const p of presetOptions) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "picker-row";
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(p.key === currentDefault()));
    row.innerHTML = `<span>${esc(p.label)}</span>` +
      (p.desc ? `<small>${esc(p.desc)}</small>` : "") +
      (p.key === currentDefault()
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg>'
        : "");
    row.addEventListener("click", () => {
      store.set("rm.preset", p.key);
      if (!["mp3", "m4a"].includes(state.preset)) state.preset = p.key;
      renderPickerButton();
      closePicker();
      toast("Standart sifat: " + p.label);
    });
    list.appendChild(row);
  }
  $("preset-sheet").hidden = false;
  $("sheet-scrim").hidden = false;
  $("preset-btn").setAttribute("aria-expanded", "true");
  document.querySelector("main").inert = true;
  document.querySelector(".tabs").inert = true;
}
function closePicker() {
  $("preset-sheet").hidden = true;
  $("sheet-scrim").hidden = true;
  $("preset-btn").setAttribute("aria-expanded", "false");
  document.querySelector("main").inert = false;
  document.querySelector(".tabs").inert = false;
  $("preset-btn").focus();
}
$("preset-btn").addEventListener("click", openPicker);
if ($("server-edit")) $("server-edit").addEventListener("click", () => {
  try { ReelBridge.openSettings(); } catch (e) { /* not in the shell */ }
});

/* ---------- auto-update ----------
   The phone renders files that live on the PC, so "updating" means noticing the
   fingerprint changed. /api/init carries `build` (a hash of every web file), so
   no manual version bump is needed anywhere — editing a file IS the release.
   A reload is never offered while something is downloading. */
let uiBuild = null;
let updateQueued = false;
let updateTimer = null;

function offerUpdate() {
  if (state.jobActive || state.batchActive) { updateQueued = true; return; }
  updateQueued = false;
  $("update-text").textContent = "Yangi versiya tayyor";
  $("update-bar").hidden = false;
}

async function checkBuild() {
  if (document.visibilityState !== "visible") return;
  let init = null;
  try { init = await api.get("/api/init"); } catch { return; }
  if (!init) return;
  /* keep the local-mode verdict fresh: at first boot the embedded server may
     not have answered /api/init yet, this is the steady-state re-check */
  if (typeof init.local === "boolean" && init.local !== state.local) setLocalMode(init);
  if (!init.build) return;
  if (uiBuild === null) { uiBuild = init.build; return; }
  if (init.build !== uiBuild) { uiBuild = init.build; offerUpdate(); }
}

$("update-go").addEventListener("click", () => {
  $("update-bar").hidden = true;
  location.reload();
});

function watchBuild() {
  clearInterval(updateTimer);
  updateTimer = setInterval(checkBuild, 45000);
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { checkBuild(); watchBuild(); }
  else clearInterval(updateTimer);
});

/* ---------- boot ---------- */
(async function boot() {
  /* seed local mode from the shell synchronously; /api/init below then makes
     it authoritative (the server's `local` flag wins over the bridge) */
  setLocalMode(null);
  applyTheme();
  applyAccent(store.get("rm.accent") || "default");
  refreshIgStatus();
  /* one-time migration: the default quality is 720p now (it used to be "best",
     and old chip-clicks had persisted it). Settings owns this value from now on. */
  if (!store.get("rm.def720")) {
    store.set("rm.def720", "1");
    store.set("rm.preset", "720");
  }
  if (window.isSecureContext && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").then((reg) => {
      reg.addEventListener("updatefound", () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener("statechange", () => {
          /* an old worker is in control, so a freshly installed one really does
             mean "new version" — on the very first install there is nothing */
          if (nw.state === "installed" && navigator.serviceWorker.controller) offerUpdate();
        });
      });
    }).catch(() => {});
  }
  await ensureInit();
  if (initCache && initCache.build) uiBuild = initCache.build;
  watchBuild();
  /* Re-attach to a job that survived a reload / process death. The server kept
     downloading; the Reel tab shows the live dot without re-submitting. */
  const savedJob = store.get("rm.job");
  if (savedJob) {
    try {
      const s = await api.get("/api/progress?job=" + savedJob);
      if (s.status === "downloading" || s.status === "processing" || s.status === "queued") {
        state.job = savedJob;
        state.jobActive = true;
        state.pollFails = 0;
        startPolling();
        updateTabActivity();
      } else {
        store.remove("rm.job"); // finished or gone while the tab was closed
      }
    } catch { store.remove("rm.job"); }
  }

  /* The batch list is restored before anything else, so a user who shared a
     link, went back to Instagram and returns (even after the OS killed the
     tab) finds exactly the same links waiting — nothing disappears. */
  state.batch = capRestore();
  renderCap();
  capChrome();
  syncServerJobs();   // surface jobs started outside the web UI (the share mini-window)
  showOnboarding();

  /* Web Share Target: Instagram / YouTube / TikTok / X / … → Share → Reel.
     The OS posts the link to /share. It must NOT open the full app: the link
     lands pre-filled in the small capture sheet and waits for one tap. */
  const sp = new URLSearchParams(location.search);
  const shared = (sp.get("url") || sp.get("text") || "").trim();
  const m = shared.match(/https?:\/\/\S+/);
  const isShare = !!(m && (location.pathname === "/share" || sp.has("url") || sp.has("text")));
  if (isShare) history.replaceState(null, "", "/");

  // home-screen shortcuts: ?tab=library / ?tab=new
  const tabParam = sp.get("tab");
  if (tabParam) {
    history.replaceState(null, "", "/");
    if (tabParam === "library") goTab("library");
    else if (tabParam === "new") { show("home"); setTab("home"); setTimeout(() => { const u = $("url"); if (u) u.focus(); }, 350); }
  }

  await capReattach();

  /* The sheet is share-only. It reappears by itself in exactly two cases: a
     fresh share, or work that is genuinely still open — capRestore() already
     dropped everything finished, so a video the user downloaded can never
     pop up again on the next launch or after an update reload. */
  if (isShare || state.batch.length) openCap({ mini: isShare, url: isShare ? m[0] : "" });
})();

/* ---------- rename (v3.0) ---------- */
let renameTarget = null;
function openRename(name) {
  renameTarget = name;
  const input = $("rename-input");
  const dot = name.lastIndexOf(".");
  input.value = dot > 0 ? name.slice(0, dot) : name;
  $("rename-sheet").hidden = false;
  $("sheet-scrim").hidden = false;
  setTimeout(() => input.focus(), 60);
}
function closeRename() {
  $("rename-sheet").hidden = true;
  $("sheet-scrim").hidden = true;
  renameTarget = null;
}
$("rename-cancel").addEventListener("click", closeRename);
$("rename-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!renameTarget) return;
  const name = $("rename-input").value.trim();
  if (!name) return;
  try {
    await api.post("/api/rename", { file: renameTarget, name });
    closeRename();
    toast("\u2713 Nom o\u2018zgartirildi");
    loadLibrary();
  } catch (ex) {
    toast("\u2715 " + ex.message);
  }
});


/* ================= v4.0 micro-interactions ================= */
(function () {
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.addEventListener("pointerdown", (e) => {
    const t = e.target.closest(".btn, .q-chip, .tab, .lib-tool-btn, .brate, .icon-btn");
    if (!t) return;
    const r = t.getBoundingClientRect();
    const s = Math.max(r.width, r.height) * 1.1;
    const rip = document.createElement("span");
    rip.className = "ripple";
    rip.style.width = rip.style.height = s + "px";
    rip.style.left = (e.clientX - r.left - s / 2) + "px";
    rip.style.top = (e.clientY - r.top - s / 2) + "px";
    const cs = getComputedStyle(t);
    const prevPos = cs.position, prevOvf = t.style.overflow;
    if (prevPos === "static") t.style.position = "relative";
    t.style.overflow = "hidden";
    t.appendChild(rip);
    setTimeout(() => {
      rip.remove();
      t.style.overflow = prevOvf;
      if (prevPos === "static") t.style.position = "";
    }, 520);
  });
})();

/* scrub time bubble over the seek bar */
(function () {
  const seek = $("c-seek"), stage = $("stage");
  if (!seek || !stage) return;
  const bubble = document.createElement("div");
  bubble.className = "scrub-bubble"; stage.appendChild(bubble);
  const pct = (x) => { const r = seek.getBoundingClientRect(); return Math.max(0, Math.min(1, (x - r.left) / r.width)); };
  const set = (x) => { const el = P.el; if (el && isFinite(el.duration)) bubble.textContent = fmtDur(pct(x) * el.duration); };
  seek.addEventListener("pointerdown", (e) => { set(e.clientX); bubble.classList.add("on"); });
  seek.addEventListener("pointermove", (e) => { if (P.scrubbing) set(e.clientX); });
  ["pointerup", "pointercancel"].forEach((ev) => seek.addEventListener(ev, () => bubble.classList.remove("on")));
})();

/* pull-to-refresh in the library */
(function () {
  const view = $("view-library"), list = $("file-list");
  if (!view || !list) return;
  const ptr = document.createElement("div");
  ptr.className = "ptr";
  ptr.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-3-6.7"/></svg>';
  view.insertBefore(ptr, list);
  let startY = 0, pulling = false, dist = 0;
  view.addEventListener("touchstart", (e) => {
    if (state.tab === "library" && MAIN().scrollTop <= 0) { startY = e.touches[0].clientY; pulling = true; dist = 0; }
  }, { passive: true });
  view.addEventListener("touchmove", (e) => {
    if (!pulling) return;
    dist = e.touches[0].clientY - startY;
    if (dist > 0) ptr.style.height = Math.min(60, dist * 0.5) + "px";
  }, { passive: true });
  view.addEventListener("touchend", () => {
    if (!pulling) return; pulling = false;
    if (dist > 70) {
      ptr.classList.add("on"); ptr.style.height = "";
      Promise.resolve(loadLibrary()).finally(() => setTimeout(() => ptr.classList.remove("on"), 450));
    } else { ptr.style.height = ""; }
  });
})();

/* ---------- Edit studio (CapCut-style, landscape) ----------
   Pick a library file → it loads into a preview with a scrubbable timeline and
   draggable trim handles. The bottom strip lists ~30 ffmpeg tools; each runs as
   a cancellable background job, and the result re-loads into the preview so you
   can chain edits. Landscape is requested from the native shell on entry. */
(function editStudio() {
  let TOOLS = null;
  let cur = null;          // {name,size} currently loaded
  let dur = 0;             // seconds
  let tStart = 0, tEnd = 0; // trim range
  let curJob = null, pollTimer = null, pendingTool = null;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const mediaUrl = (name) => "/media/" + encodeURIComponent(name);
  const fmtT = (s) => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  const vid = () => $("ed-video");

  async function ensureTools() {
    if (TOOLS) return;
    try { const d = await api.get("/api/tools"); TOOLS = d.tools || []; } catch { TOOLS = []; }
    renderTools();
  }
  async function checkFfmpeg() {
    try {
      const f = await api.get("/api/ffmpeg");
      if (!f.available) toast("⚠ ffmpeg topilmadi — montaj ishlamasligi mumkin (Sozlamalar→ffmpeg)");
    } catch { /* ignore */ }
  }

  function renderTools() {
    const g = $("edit-grid"); if (!g) return;
    if (!TOOLS || !TOOLS.length) { g.innerHTML = ""; return; }
    let html = "";
    for (const cat of ["Video", "Audio"]) {
      const items = TOOLS.filter((t) => t.cat === cat);
      if (!items.length) continue;
      html += '<div class="ed-group"><span class="ed-group-label">' + cat + '</span><div class="ed-group-row">';
      for (const t of items) {
        html += '<button class="etool' + (cur ? "" : " is-off") + '" data-tool="' + t.id + '" type="button">' +
          esc(t.label) + ((t.params && t.params.length) ? '<span class="etool-dot" aria-hidden="true"></span>' : '') + '</button>';
      }
      html += "</div></div>";
    }
    g.innerHTML = html;
  }

  function setCur(f) {
    cur = f;
    $("ed-file").textContent = f ? f.name : "Fayl tanlanmagan";
    if (f) {
      const v = vid();
      v.src = mediaUrl(f.name);
      v.load();
      $("ed-empty").hidden = true;
      v.onloadedmetadata = () => {
        dur = v.duration || 0; tStart = 0; tEnd = dur;
        paintTimeline(); $("ed-time").textContent = "0:00 / " + fmtT(dur);
      };
    } else {
      vid().removeAttribute("src"); $("ed-empty").hidden = false; dur = 0;
    }
    renderTools();
  }

  // ---- timeline ----
  function paintTimeline() {
    if (!dur) return;
    const rs = (tStart / dur) * 100, re = (tEnd / dur) * 100;
    $("ed-range").style.left = rs + "%"; $("ed-range").style.width = (re - rs) + "%";
    $("ed-h-start").style.left = rs + "%"; $("ed-h-end").style.left = re + "%";
  }
  function seekHead() {
    const v = vid(); if (!dur) return;
    $("ed-head").style.left = ((v.currentTime / dur) * 100) + "%";
    $("ed-time").textContent = fmtT(v.currentTime) + " / " + fmtT(dur);
  }
  function fracFromX(clientX) {
    const r = $("ed-track").getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }
  function dragHandle(which) {
    return (e) => {
      e.preventDefault();
      const move = (ev) => {
        const t = fracFromX((ev.touches ? ev.touches[0] : ev).clientX) * dur;
        if (which === "start") tStart = Math.min(t, tEnd - 0.3);
        else tEnd = Math.max(t, tStart + 0.3);
        paintTimeline();
      };
      const up = () => { document.removeEventListener("pointermove", move); document.removeEventListener("pointerup", up); };
      document.addEventListener("pointermove", move); document.addEventListener("pointerup", up);
    };
  }
  $("ed-h-start").addEventListener("pointerdown", dragHandle("start"));
  $("ed-h-end").addEventListener("pointerdown", dragHandle("end"));
  $("ed-track").addEventListener("pointerdown", (e) => {
    if (e.target.classList.contains("ed-handle")) return;
    const v = vid(); if (dur) { v.currentTime = fracFromX(e.clientX) * dur; seekHead(); }
  });
  vid().addEventListener("timeupdate", seekHead);

  // ---- run a tool ----
  function showProc(label) { $("ed-proc-label").textContent = label; $("ed-proc").hidden = false; }
  function hideProc() { $("ed-proc").hidden = true; }

  function runTool(toolId, params) {
    if (!cur) { toast("✕ Avval fayl tanlang"); return; }
    showProc(((TOOLS.find((t) => t.id === toolId) || {}).label || "Asbob") + " bajarilmoqda…");
    api.post("/api/tool", { file: cur.name, tool: toolId, params: params || {} }).then((r) => {
      if (r.error) { hideProc(); toast("✕ " + r.error); return; }
      curJob = r.jobId; poll(0);
    }).catch((e) => { hideProc(); toast("✕ " + e.message); });
  }
  function poll(fails) {
    if (!curJob) return;
    api.get("/api/progress?job=" + curJob).then((r) => {
      if (r.status === "done") return done(r.file);
      if (r.status === "error") { hideProc(); curJob = null; return toast("✕ " + (r.error || "xato")); }
      if (r.status === "cancelled") { hideProc(); curJob = null; return toast("○ Bekor qilindi"); }
      pollTimer = setTimeout(() => poll(0), 650);
    }).catch(() => {
      if ((fails || 0) < 4) pollTimer = setTimeout(() => poll((fails || 0) + 1), 900);
      else { hideProc(); curJob = null; toast("✕ Aloqa uzildi"); }
    });
  }
  function done(file) {
    clearTimeout(pollTimer); curJob = null; hideProc();
    if (file) { setCur({ name: file, size: 0 }); toast("✓ Tayyor: " + file); state.libCache = {}; }
  }

  // ---- param sheet ----
  function openParam(tool) {
    pendingTool = tool;
    $("eparam-title").textContent = tool.label;
    const body = $("eparam-body");
    body.innerHTML = (tool.params || []).map((p) => {
      if (p.type === "choice") return '<div class="ep-field"><span>' + esc(p.label) + '</span><div class="chip-row" data-key="' + p.key + '">' +
        p.opts.map((o) => '<button class="chip' + (String(o) === String(p.def) ? " is-on" : "") + '" type="button" data-v="' + esc(o) + '">' + esc(o) + '</button>').join("") + "</div></div>";
      if (p.type === "text") return '<div class="ep-field"><span>' + esc(p.label) + '</span><input class="edit-text" data-key="' + p.key + '" type="text" maxlength="40" placeholder="yozuv"></div>';
      return '<div class="ep-field"><span>' + esc(p.label) + '</span><input class="edit-text" data-key="' + p.key + '" type="number" min="0" step="0.1" inputmode="decimal" placeholder="0"></div>';
    }).join("");
    body.querySelectorAll(".chip-row").forEach((row) => row.addEventListener("click", (e) => {
      const c = e.target.closest(".chip"); if (!c) return;
      row.dataset.value = c.dataset.v; row.querySelectorAll(".chip").forEach((x) => x.classList.toggle("is-on", x === c));
    }));
    $("eparam-sheet").hidden = false; $("sheet-scrim").hidden = false;
  }
  function collectParams() {
    const out = {}; const body = $("eparam-body");
    body.querySelectorAll(".chip-row").forEach((row) => { const v = row.dataset.value; if (v != null && v !== "") out[row.dataset.key] = v; });
    body.querySelectorAll("input[data-key]").forEach((inp) => { const v = inp.value.trim(); if (v !== "") out[inp.dataset.key] = inp.type === "number" ? parseFloat(v) : v; });
    return out;
  }

  // ---- file picker ----
  async function openPicker() {
    const list = $("efile-list"); list.innerHTML = '<div class="efile-empty">Yuklanmoqda…</div>';
    $("efile-sheet").hidden = false; $("sheet-scrim").hidden = false;
    let files = [];
    try {
      const [v, a] = await Promise.all([api.get("/api/library?kind=video"), api.get("/api/library?kind=audio")]);
      files = [].concat(v.files || [], a.files || []);
    } catch { list.innerHTML = '<div class="efile-empty">Kutubxonani ochib bo‘lmadi.</div>'; return; }
    if (!files.length) { list.innerHTML = '<div class="efile-empty">Kutubxona bo‘sh — avval biror video/audio yuklab oling.</div>'; return; }
    list.innerHTML = files.map((f) => '<button class="efile-row" data-name="' + esc(f.name) + '" type="button">' +
      '<span class="efile-nm">' + esc(f.title || f.name) + '</span>' +
      '<span class="efile-meta">' + fmtBytes(f.size || 0) + ' · ' + esc((String(f.name).split(".").pop() || "").toUpperCase()) + '</span></button>').join("");
  }

  // ---- wiring ----
  $("edit-grid").addEventListener("click", (e) => {
    const b = e.target.closest(".etool"); if (!b || b.classList.contains("is-off")) return;
    buzz(8);
    const tool = TOOLS.find((t) => t.id === b.dataset.tool); if (!tool) return;
    if (tool.id === "trim") return runTool("trim", { start: tStart, end: tEnd });
    if (tool.id === "frame") return runTool("frame", { start: vid().currentTime || 0 });
    if (tool.params && tool.params.length) return openParam(tool);
    runTool(tool.id, {});
  });
  $("eparam-go").addEventListener("click", () => {
    if (!pendingTool) return; const p = collectParams();
    $("eparam-sheet").hidden = true; $("sheet-scrim").hidden = true; runTool(pendingTool.id, p);
  });
  $("eparam-close").addEventListener("click", () => { $("eparam-sheet").hidden = true; $("sheet-scrim").hidden = true; });
  $("ed-pick-btn").addEventListener("click", openPicker);
  $("efile-close").addEventListener("click", () => { $("efile-sheet").hidden = true; $("sheet-scrim").hidden = true; });
  $("efile-list").addEventListener("click", (e) => {
    const b = e.target.closest(".efile-row"); if (!b) return;
    setCur({ name: b.dataset.name, size: 0 });
    $("efile-sheet").hidden = true; $("sheet-scrim").hidden = true;
  });
  $("ed-cancel").addEventListener("click", () => { if (curJob) api.post("/api/cancel", { jobId: curJob }).catch(() => {}); });
  $("ed-back").addEventListener("click", () => goTab("library"));

  function landscape(on) { try { if (window.ReelBridge && ReelBridge.setLandscape) ReelBridge.setLandscape(on); } catch { /* browser */ } }

  window.enterEdit = async function () {
    landscape(true);
    await ensureTools();
    checkFfmpeg();
    renderTools();
  };
  window.leaveEdit = function () { landscape(false); };
})();
