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

/* On-device: ask the native shell to boot the embedded engine the first time the
   user needs it. MainActivity defers Chaquopy/ffmpeg off the cold-launch path so
   the UI paints instantly; wakeEngine() starts it now (single-flight, idempotent). */
let _engineWoken = false;
function wakeEngine() {
  if (_engineWoken) return;
  try {
    if (window.ReelBridge && typeof ReelBridge.wake === "function") { ReelBridge.wake(); _engineWoken = true; }
  } catch { /* browser / LAN build: no shell to wake */ }
}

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
  playNext: store.get("rm.playnext") === "1",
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
const VIEWS = ["home", "video", "progress", "done", "library", "settings"];
const MAIN = () => document.querySelector("main");

/* Four bottom tabs. "video" is a sub-page of Reel, "progress"/"done" belong to
   the Yuklash tab — that is exactly why tapping Reel no longer drags the user
   back into the running download screen. */
const VIEW_TAB = { home: "home", video: "home", progress: "jobs", done: "jobs", library: "library", settings: "settings" };

/* View Transition wrapper: native smooth morph where supported (Chromium 111+),
   otherwise just run the change. `back` reverses the slide direction. */
function vt(fn, back) {
  if (typeof document.startViewTransition === "function") {
    const root = document.documentElement;
    root.classList.toggle("vt-back", !!back);
    root.classList.add("vt-active");
    const t = document.startViewTransition(fn);
    t.finished.catch(() => {}).finally(() => root.classList.remove("vt-active"));
    return t;
  }
  fn();
  return null;
}
const TAB_ORDER = ["home", "jobs", "library", "settings"];

function show(view) {
  state.view = view;
  if (view === "done") state.viewDoneUnseen = false;
  // Toggle directly (opacity-only screen-in). A whole-document View Transition
  // here slides the page up/down because the outgoing/incoming views differ in
  // height — that was the "tab shake" the user reported. Keep VT only for the
  // player hero.
  for (const v of VIEWS) $("view-" + v).classList.toggle("on", v === view);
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
let _resizeRaf = 0;
addEventListener("resize", () => {
  if (_resizeRaf) cancelAnimationFrame(_resizeRaf);
  _resizeRaf = requestAnimationFrame(() => {
    _resizeRaf = 0;
    moveTabInd(state.tab); tabIndReady = true; moveSegInd();
    if (typeof moveHomeInd === "function") moveHomeInd();
  });
}, { passive: true });
/* Yuklash tab: the live job if there is one, otherwise a plain empty state. */
function paintJobs() {
  if (state.view !== "progress") return;
  const live = state.jobActive || state.batchActive;
  $("jobs-live").hidden = !live;
  $("jobs-empty").hidden = live;
}
function goTab(tab) {
  if (tab !== "home") wakeEngine();
  saveScroll();                 // B7: remember where we were
  setTab(tab);
  if (tab === "jobs") { show(state.viewDoneUnseen ? "done" : "progress"); return; }
  show(tab);
  if (tab === "library") { moveSegInd(); loadLibrary(); }
  if (tab === "settings") renderSettings();
  if (tab === "home") renderContinue();
  restoreScroll();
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
/* yt-dlp supported-site gate: chip only for links we can actually parse */
let _rmHosts = null, _rmHostsLoading = false;
async function loadSupportedHosts() {
  if (_rmHosts || _rmHostsLoading) return;
  _rmHostsLoading = true;
  try {
    const r = await api.get("/api/domains");
    if (r && Array.isArray(r.hosts)) _rmHosts = r.hosts;
  } catch { /* offline / old server — fall back to the light heuristic */ }
  finally { _rmHostsLoading = false; }
}
function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } }
function looksLikeSupportedSite(u) {
  const h = hostOf(u);
  if (!h || !/\./.test(h)) return false;   // must have a dot, not a bare word
  const lightOk = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) && /[a-z]{2,}$/.test(h);
  if (!_rmHosts) return lightOk;           // no list yet — permissive, will tighten
  if (_rmHosts.indexOf(h) >= 0) return true;
  for (const d of _rmHosts) {              // sub.foo.com matches foo.com
    if (h.endsWith("." + d)) return true;
  }
  return false;
}
function checkClipboard() {
  const chip = $("clip-chip");
  if (!chip || !window.ReelBridge || typeof ReelBridge.getClipboard !== "function") return;
  let text = "";
  try { text = ReelBridge.getClipboard() || ""; } catch { return; }
  const m = text.match(/https?:\/\/\S+/);
  const url = m ? m[0].replace(/[)\].,;]+$/, "") : "";
  const supported = !!url && looksLikeSupportedSite(url);
  if (url && supported && url !== clipOffered && url !== $("url").value && state.tab === "home") {
    clipOffered = url;
    $("clip-text").textContent = url.replace(/^https?:\/\//, "").slice(0, 34);
    chip.dataset.url = url;
    chip.hidden = false;
  } else if (!url || !supported || url === $("url").value) {
    chip.hidden = true;
  }
  // warm the cache; re-evaluate once so a real list tightens the chip
  if (!_rmHosts) { loadSupportedHosts().then(() => { if (url) checkClipboard(); }); }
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
    let q = $("url").value.trim();
    if (q.startsWith("/")) {
      const rest = q.slice(1);
      const sp = rest.search(/\s/);
      const tok = (sp >= 0 ? rest.slice(0, sp) : rest).toLowerCase();
      const after = sp >= 0 ? rest.slice(sp + 1).trim() : "";
      const p = PLATFORMS.find((x) => x.id === tok || x.name.toLowerCase() === tok);
      if (p) { selectSource(p.id); q = after; $("url").value = q; }
      else { q = after || tok; $("url").value = q; }
    }
    if (!q) { showErr(err, "✕ So'rovni yozing"); return; }
    const box = $("slash-picker"); if (box) box.hidden = true;
    await runSearch(q);
    return;
  }
  const url = readUrl($("url"), err);
  if (!url) return;
  wakeEngine();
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
      const probe = await api.post("/api/probe", { url, opts: state.altClient ? { altClient: state.altClient } : {} });
      if (tok !== state.probeTok) { clearInterval(tick); return; }
      state.probe = { ...probe, url };
      state.altClient = null;
      renderVideo();
      show("video");
    } catch (ex) {
      if (tok !== state.probeTok) { clearInterval(tick); return; }
      showErr(err, (ex.network && engineWarming()) ? "● " + warmingMsg() : "✕ " + ex.message);
      const altBtn = $("alt-client");
      if (altBtn) altBtn.hidden = !/sign in to confirm|bot|please update|age-restricted/i.test(ex.message || "");
    } finally {
      clearInterval(tick);
      if (tok === state.probeTok) { btn.disabled = false; btn.textContent = orig; }
    }
    return;
  }
  const kind = state.homeMode;               // "photos" | "stories"
  const label = kind === "stories" ? "Hikoya" : "Rasm";
  btn.disabled = true;
  try {
    // /api/photos is synchronous (no jobId) — show the ring screen indeterminate
    // so every download path lands on the same 1→100% progress view.
    state.job = null;
    state.jobActive = true;
    state.viewDoneUnseen = false;
    $("status-title").textContent = "Yuklanmoqda…";
    $("status-detail").textContent = label;
    $("status-detail").classList.remove("status-detail--warn");
    setStep("download");
    setRing(null);
    $("cancel").disabled = true;             // photos endpoint is not cancellable
    goTab("jobs");
    updateTabActivity();
    await waitEngineReady();
    const r = await api.post("/api/photos", { url, kind });
    state.jobActive = false;
    if (r.ok) {
      setRing(100); setStep("save");
      $("status-title").textContent = "Tayyor";
      toast(`✓ ${r.count} ta ${label.toLowerCase()} saqlandi`);
      $("url").value = "";
      state.viewDoneUnseen = false;
      goLibraryKind(kind);
    } else {
      if (kind === "stories" && window.ReelBridge && ReelBridge.grabStory) {
        /* HTTP-200 domain failures (session gate / IG rejection) never reach
           the catch branch — rescue them here too via the WebView grab. */
        toast("● Hikoya sahifasi ochilmoqda…");
        try { ReelBridge.grabStory(url); } catch { toast("✕ " + (r.error || "topilmadi")); }
      } else {
        toast("✕ " + (engineWarming() ? warmingMsg() : (r.error || label + " topilmadi")));
      }
      show("home");
    }
  } catch (ex) {
    state.jobActive = false;
    if (kind === "stories" && window.ReelBridge && ReelBridge.grabStory) {
      /* yt-dlp + IG APIs both rejected the session: fall back to grabbing
         the story through the logged-in WebView itself. */
      toast("● Hikoya sahifasi ochilmoqda…");
      try { ReelBridge.grabStory(url); } catch { toast("✕ " + ex.message); }
    } else {
      toast("✕ " + (engineWarming() ? warmingMsg() : ex.message));
    }
    show("home");
  } finally {
    btn.disabled = false;
    updateTabActivity();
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
    : mode === "search" ? "So'z yozing, yoki / bilan platforma tanlang…"
    : "Instagram rasm/post havolasi…";
  const ig = $("ig-row");
  if (ig) ig.hidden = (mode === "video" || mode === "search");
  if (mode === "photos" || mode === "stories") refreshIgStatus();
  syncSearchChrome(mode === "search");
  hideErr($("home-error"));
}
let homeIndReady = false;
function moveHomeInd() {
  const map = { video: "act-video", photos: "act-rasm", stories: "act-hikoya", search: "act-search" };
  const btn = $(map[state.homeMode] || "act-video");
  slide($("ha-ind"), document.querySelector(".home-actions"), btn, homeIndReady);
  homeIndReady = true;
}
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
  wakeEngine();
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
  const srcName = platformById(state.searchSource || "youtube").name;
  toast("↓ " + srcName + " da qidirilmoqda…");
  try {
    const r = await api.post("/api/search", { q, limit: 1700, source: state.searchSource || "youtube" });
    if (!r.ok || !r.id) {
      $("search-sheet").hidden = true; $("sheet-scrim").hidden = true;
      if (r.error === "serper-key-missing") {
        toast("✕ " + srcName + " uchun Serper kaliti kerak — Sozlamalar > Qidiruv");
        showErr($("home-error"), "Bu manba Google (Serper) orqali ishlaydi. Sozlamalarga bepul Serper API kalitini kiriting.");
        setTimeout(() => { try { openSettingsToSerper(); } catch { /* ignore */ } }, 600);
      } else {
        showErr($("home-error"), "✕ " + (engineWarming() ? warmingMsg() : (r.error || "Natija topilmadi")));
      }
      return;
    }
    state.searchId = r.id;
    startSearchPoller();
  } catch (ex) {
    $("search-sheet").hidden = true; $("sheet-scrim").hidden = true;
    showErr($("home-error"), "✕ " + (engineWarming() ? warmingMsg() : ex.message));
  } finally {
    if (btn) btn.disabled = false;
  }
}
function startSearchPoller() {
  const gen = (state.searchGen = (state.searchGen || 0) + 1);
  const tick = async () => {
    if (gen !== state.searchGen) return;
    await pollSearchOnce(gen);
    if (gen !== state.searchGen) return;
    if (!state.searchDone && state.searchId) searchTimer = setTimeout(tick, document.hidden ? 3000 : 1200);
  };
  searchTimer = setTimeout(tick, 500);
}
async function pollSearchOnce(gen) {
  if (!state.searchId) return;
  if (gen != null && gen !== state.searchGen) return;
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
const SEARCH_RENDER_CAP = 1700;
function appendSearchResults(results) {
  const list = $("search-list");
  if (!state.searchSeen) state.searchSeen = new Set();
  for (const r of results) {
    if (!r.url || state.searchSeen.has(r.url)) continue;
    state.searchSeen.add(r.url);
    if (state.searchSeen.size > SEARCH_RENDER_CAP) continue; // dedup keeps counting, DOM stays bounded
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

/* ---------- multi-source search: "/" platform picker ---------- */
// First entries are the ones the user asked for (YouTube, Instagram, X) plus the
// whole-web "ichida qidiruv". The rest are extra social networks. YouTube uses
// yt-dlp's native search; the others go through Serper (needs a key in Settings).
const PLATFORMS = [
  { id: "youtube",     name: "YouTube",      color: "#ff0033", tag: "video" },
  { id: "instagram",   name: "Instagram",    color: "#e1306c", tag: "post / reel" },
  { id: "x",           name: "X",            color: "#14171a", tag: "Twitter" },
  { id: "web",         name: "Web",          color: "#2f6fed", tag: "barcha saytlar" },
  { id: "tiktok",      name: "TikTok",       color: "#14171a", tag: "video" },
  { id: "facebook",    name: "Facebook",     color: "#1877f2", tag: "video" },
  { id: "reddit",      name: "Reddit",       color: "#ff4500", tag: "post" },
  { id: "pinterest",   name: "Pinterest",    color: "#e60023", tag: "rasm" },
  { id: "vimeo",       name: "Vimeo",        color: "#1ab7ea", tag: "video" },
  { id: "twitch",      name: "Twitch",       color: "#9146ff", tag: "clip" },
  { id: "soundcloud",  name: "SoundCloud",   color: "#ff5500", tag: "audio" },
  { id: "telegram",    name: "Telegram",     color: "#229ed9", tag: "post" },
  { id: "tumblr",      name: "Tumblr",       color: "#36465d", tag: "post" },
  { id: "threads",     name: "Threads",      color: "#14171a", tag: "post" },
  { id: "whatsapp",    name: "WhatsApp",     color: "#25d366", tag: "status" },
  { id: "snapchat",    name: "Snapchat",     color: "#b7b700", tag: "story" },
  { id: "linkedin",    name: "LinkedIn",     color: "#0a66c2", tag: "video" },
  { id: "youtubemusic",name: "YouTube Music",color: "#ff0033", tag: "audio" },
  { id: "spotify",     name: "Spotify",      color: "#1db954", tag: "audio" },
  { id: "bandcamp",    name: "Bandcamp",     color: "#629aa9", tag: "audio" },
  { id: "dailymotion", name: "Dailymotion",  color: "#00aaff", tag: "video" },
  { id: "imgur",       name: "Imgur",        color: "#1bb7ff", tag: "rasm" },
  { id: "medium",      name: "Medium",       color: "#14171a", tag: "maqola" },
  { id: "quora",       name: "Quora",        color: "#b92b27", tag: "post" },
  { id: "9gag",        name: "9GAG",         color: "#000000", tag: "post" },
  { id: "vk",          name: "VK",           color: "#4680c2", tag: "video" },
  { id: "bilibili",    name: "Bilibili",     color: "#fb7299", tag: "video" },
  { id: "rumble",      name: "Rumble",       color: "#85c54c", tag: "video" },
  { id: "odysee",      name: "Odysee",       color: "#e9803b", tag: "video" },
  { id: "streamable",  name: "Streamable",   color: "#00b2e3", tag: "video" },
];
function platformById(id) { return PLATFORMS.find((p) => p.id === id) || PLATFORMS[0]; }

/* Real brand glyphs (simple-icons, 24x24). Rendered in the platform's own colour
   on a light tile so every mark stays legible in light and dark themes. */
const LOGOS = {
  youtube: "M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z",
  instagram: "M7.0301.084c-1.2768.0602-2.1487.264-2.911.5634-.7888.3075-1.4575.72-2.1228 1.3877-.6652.6677-1.075 1.3368-1.3802 2.127-.2954.7638-.4956 1.6365-.552 2.914-.0564 1.2775-.0689 1.6882-.0626 4.947.0062 3.2586.0206 3.6671.0825 4.9473.061 1.2765.264 2.1482.5635 2.9107.308.7889.72 1.4573 1.388 2.1228.6679.6655 1.3365 1.0743 2.1285 1.38.7632.295 1.6361.4961 2.9134.552 1.2773.056 1.6884.069 4.9462.0627 3.2578-.0062 3.668-.0207 4.9478-.0814 1.28-.0607 2.147-.2652 2.9098-.5633.7889-.3086 1.4578-.72 2.1228-1.3881.665-.6682 1.0745-1.3378 1.3795-2.1284.2957-.7632.4966-1.636.552-2.9124.056-1.2809.0692-1.6898.063-4.948-.0063-3.2583-.021-3.6668-.0817-4.9465-.0607-1.2797-.264-2.1487-.5633-2.9117-.3084-.7889-.72-1.4568-1.3876-2.1228C21.2982 1.33 20.628.9208 19.8378.6165 19.074.321 18.2017.1197 16.9244.0645 15.6471.0093 15.236-.005 11.977.0014 8.718.0076 8.31.0215 7.0301.0839m.1402 21.6932c-1.17-.0509-1.8053-.2453-2.2287-.408-.5606-.216-.96-.4771-1.3819-.895-.422-.4178-.6811-.8186-.9-1.378-.1644-.4234-.3624-1.058-.4171-2.228-.0595-1.2645-.072-1.6442-.079-4.848-.007-3.2037.0053-3.583.0607-4.848.05-1.169.2456-1.805.408-2.2282.216-.5613.4762-.96.895-1.3816.4188-.4217.8184-.6814 1.3783-.9003.423-.1651 1.0575-.3614 2.227-.4171 1.2655-.06 1.6447-.072 4.848-.079 3.2033-.007 3.5835.005 4.8495.0608 1.169.0508 1.8053.2445 2.228.408.5608.216.96.4754 1.3816.895.4217.4194.6816.8176.9005 1.3787.1653.4217.3617 1.056.4169 2.2263.0602 1.2655.0739 1.645.0796 4.848.0058 3.203-.0055 3.5834-.061 4.848-.051 1.17-.245 1.8055-.408 2.2294-.216.5604-.4763.96-.8954 1.3814-.419.4215-.8181.6811-1.3783.9-.4224.1649-1.0577.3617-2.2262.4174-1.2656.0595-1.6448.072-4.8493.079-3.2045.007-3.5825-.006-4.848-.0608M16.953 5.5864A1.44 1.44 0 1 0 18.39 4.144a1.44 1.44 0 0 0-1.437 1.4424M5.8385 12.012c.0067 3.4032 2.7706 6.1557 6.173 6.1493 3.4026-.0065 6.157-2.7701 6.1506-6.1733-.0065-3.4032-2.771-6.1565-6.174-6.1498-3.403.0067-6.156 2.771-6.1496 6.1738M8 12.0077a4 4 0 1 1 4.008 3.9921A3.9996 3.9996 0 0 1 8 12.0077",
  x: "M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z",
  tiktok: "M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z",
  facebook: "M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z",
  reddit: "M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z",
  pinterest: "M12.017 0C5.396 0 .029 5.367.029 11.987c0 5.079 3.158 9.417 7.618 11.162-.105-.949-.199-2.403.041-3.439.219-.937 1.406-5.957 1.406-5.957s-.359-.72-.359-1.781c0-1.663.967-2.911 2.168-2.911 1.024 0 1.518.769 1.518 1.688 0 1.029-.653 2.567-.992 3.992-.285 1.193.6 2.165 1.775 2.165 2.128 0 3.768-2.245 3.768-5.487 0-2.861-2.063-4.869-5.008-4.869-3.41 0-5.409 2.562-5.409 5.199 0 1.033.394 2.143.889 2.741.099.12.112.225.085.345-.09.375-.293 1.199-.334 1.363-.053.225-.172.271-.401.165-1.495-.69-2.433-2.878-2.433-4.646 0-3.776 2.748-7.252 7.92-7.252 4.158 0 7.392 2.967 7.392 6.923 0 4.135-2.607 7.462-6.233 7.462-1.214 0-2.354-.629-2.758-1.379l-.749 2.848c-.269 1.045-1.004 2.352-1.498 3.146 1.123.345 2.306.535 3.55.535 6.607 0 11.985-5.365 11.985-11.987C23.97 5.39 18.592.026 11.985.026L12.017 0z",
  vimeo: "M23.9765 6.4168c-.105 2.338-1.739 5.5429-4.894 9.6088-3.2679 4.247-6.0258 6.3699-8.2898 6.3699-1.409 0-2.578-1.294-3.553-3.881l-1.9179-7.1138c-.719-2.584-1.488-3.878-2.312-3.878-.179 0-.806.378-1.8809 1.132l-1.129-1.457a315.06 315.06 0 003.501-3.1279c1.579-1.368 2.765-2.085 3.5539-2.159 1.867-.18 3.016 1.1 3.447 3.838.465 2.953.789 4.789.971 5.5069.5389 2.45 1.1309 3.674 1.7759 3.674.502 0 1.256-.796 2.265-2.385 1.004-1.589 1.54-2.797 1.612-3.628.144-1.371-.395-2.061-1.614-2.061-.574 0-1.167.121-1.777.391 1.186-3.8679 3.434-5.7568 6.7619-5.6368 2.4729.06 3.6279 1.664 3.4929 4.7969z",
  twitch: "M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z",
  soundcloud: "M23.999 14.165c-.052 1.796-1.612 3.169-3.4 3.169h-8.18a.68.68 0 0 1-.675-.683V7.862a.747.747 0 0 1 .452-.724s.75-.513 2.333-.513a5.364 5.364 0 0 1 2.763.755 5.433 5.433 0 0 1 2.57 3.54c.282-.08.574-.121.868-.12.884 0 1.73.358 2.347.992s.948 1.49.922 2.373ZM10.721 8.421c.247 2.98.427 5.697 0 8.672a.264.264 0 0 1-.53 0c-.395-2.946-.22-5.718 0-8.672a.264.264 0 0 1 .53 0ZM9.072 9.448c.285 2.659.37 4.986-.006 7.655a.277.277 0 0 1-.55 0c-.331-2.63-.256-5.02 0-7.655a.277.277 0 0 1 .556 0Zm-1.663-.257c.27 2.726.39 5.171 0 7.904a.266.266 0 0 1-.532 0c-.38-2.69-.257-5.21 0-7.904a.266.266 0 0 1 .532 0Zm-1.647.77a26.108 26.108 0 0 1-.008 7.147.272.272 0 0 1-.542 0 27.955 27.955 0 0 1 0-7.147.275.275 0 0 1 .55 0Zm-1.67 1.769c.421 1.865.228 3.5-.029 5.388a.257.257 0 0 1-.514 0c-.21-1.858-.398-3.549 0-5.389a.272.272 0 0 1 .543 0Zm-1.655-.273c.388 1.897.26 3.508-.01 5.412-.026.28-.514.283-.54 0-.244-1.878-.347-3.54-.01-5.412a.283.283 0 0 1 .56 0Zm-1.668.911c.4 1.268.257 2.292-.026 3.572a.257.257 0 0 1-.514 0c-.241-1.262-.354-2.312-.023-3.572a.283.283 0 0 1 .563 0Z",
  telegram: "M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
  tumblr: "M14.563 24c-5.093 0-7.031-3.756-7.031-6.411V9.747H5.116V6.648c3.63-1.313 4.512-4.596 4.71-6.469C9.84.051 9.941 0 9.999 0h3.517v6.114h4.801v3.633h-4.82v7.47c.016 1.001.375 2.371 2.207 2.371h.09c.631-.02 1.486-.205 1.936-.419l1.156 3.425c-.436.636-2.4 1.374-4.156 1.404h-.178l.011.002z",
  web: "M12 0a12 12 0 1 0 0 24 12 12 0 0 0 0-24zm7.95 11h-3.38a15.7 15.7 0 0 0-1.2-5.6A9.98 9.98 0 0 1 19.95 11zM12 4.04c.85 1.16 1.7 3.4 1.85 6.96h-3.7c.15-3.56 1-5.8 1.85-6.96zM4.05 11a9.98 9.98 0 0 1 4.58-5.6A15.7 15.7 0 0 0 7.43 11zm0 2h3.38c.08 2.09.5 4.04 1.2 5.6A9.98 9.98 0 0 1 4.05 13zM12 19.96c-.85-1.16-1.7-3.4-1.85-6.96h3.7c-.15 3.56-1 5.8-1.85 6.96zm3.42-.36c.7-1.56 1.12-3.51 1.2-5.6h3.38a9.98 9.98 0 0 1-4.58 5.6z",
  "threads": "M18.263 11.097c-.03-3.486-1.92-5.586-5.111-5.586-2.13 0-3.922.963-4.863 2.499l2.062 1.438c.535-.843 1.272-1.543 2.628-1.543 1.528 0 2.318.85 2.544 2.431a15 15 0 0 0-2.236-.173c-4.125 0-6.068 1.867-6.068 4.336s1.943 3.99 4.804 3.99c3.139 0 5.013-2.115 5.781-4.735.798.361 1.348 1.204 1.348 2.47 0 3.387-3.907 5.232-7.22 5.232-4.885 0-8.077-3.207-8.077-8.424 0-6.392 4.223-10.487 9.9-10.487 3.808 0 5.69 1.671 6.97 3.914l2.108-1.475C21.44 2.078 18.331 0 13.663 0 6.227 0 1.168 5.277 1.168 12.934c0 7 4.953 11.066 10.856 11.066 4.878 0 9.809-2.846 9.809-7.716 0-2.545-1.46-4.231-3.569-5.187m-6.33 4.855c-1.077 0-2.026-.512-2.026-1.453 0-1.483 1.822-1.934 3.606-1.934.678 0 1.34.045 1.927.173-.422 1.927-1.671 3.215-3.508 3.214Z",
  "whatsapp": "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z",
  "snapchat": "M12.206.793c.99 0 4.347.276 5.93 3.821.529 1.193.403 3.219.299 4.847l-.003.06c-.012.18-.022.345-.03.51.075.045.203.09.401.09.3-.016.659-.12 1.033-.301.165-.088.344-.104.464-.104.182 0 .359.029.509.09.45.149.734.479.734.838.015.449-.39.839-1.213 1.168-.089.029-.209.075-.344.119-.45.135-1.139.36-1.333.81-.09.224-.061.524.12.868l.015.015c.06.136 1.526 3.475 4.791 4.014.255.044.435.27.42.509 0 .075-.015.149-.045.225-.24.569-1.273.988-3.146 1.271-.059.091-.12.375-.164.57-.029.179-.074.36-.134.553-.076.271-.27.405-.555.405h-.03c-.135 0-.313-.031-.538-.074-.36-.075-.765-.135-1.273-.135-.3 0-.599.015-.913.074-.6.104-1.123.464-1.723.884-.853.599-1.826 1.288-3.294 1.288-.06 0-.119-.015-.18-.015h-.149c-1.468 0-2.427-.675-3.279-1.288-.599-.42-1.107-.779-1.707-.884-.314-.045-.629-.074-.928-.074-.54 0-.958.089-1.272.149-.211.043-.391.074-.54.074-.374 0-.523-.224-.583-.42-.061-.192-.09-.389-.135-.567-.046-.181-.105-.494-.166-.57-1.918-.222-2.95-.642-3.189-1.226-.031-.063-.052-.15-.055-.225-.015-.243.165-.465.42-.509 3.264-.54 4.73-3.879 4.791-4.02l.016-.029c.18-.345.224-.645.119-.869-.195-.434-.884-.658-1.332-.809-.121-.029-.24-.074-.346-.119-1.107-.435-1.257-.93-1.197-1.273.09-.479.674-.793 1.168-.793.146 0 .27.029.383.074.42.194.789.3 1.104.3.234 0 .384-.06.465-.105l-.046-.569c-.098-1.626-.225-3.651.307-4.837C7.392 1.077 10.739.807 11.727.807l.419-.015h.06z",
  "spotify": "M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z",
  "bandcamp": "M0 18.75l7.437-13.5H24l-7.438 13.5H0z",
  "dailymotion": "M21.823 7.327a11.928 11.928 0 0 0-2.606-3.814 12.126 12.126 0 0 0-3.866-2.57A12.246 12.246 0 0 0 10.617 0H1.831a.602.602 0 0 0-.609.603v3.764c0 .162.064.312.179.426l4.164 4.123a.612.612 0 0 0 .439.177h4.56c.806 0 1.56.313 2.125.88.557.559.856 1.296.843 2.075-.029 1.571-1.343 2.849-2.931 2.849h-6.74a.613.613 0 0 0-.432.176.619.619 0 0 0-.178.427v3.764c0 .162.063.312.178.427l4.139 4.099a.647.647 0 0 0 .476.21h2.572a12.276 12.276 0 0 0 4.733-.945 12.145 12.145 0 0 0 3.866-2.571 11.959 11.959 0 0 0 2.607-3.813c.633-1.479.956-3.051.956-4.67 0-1.619-.321-3.19-.956-4.669l.001-.005ZM2.441 4.118V1.982l2.945 2.755.001 2.297-2.946-2.916Zm4.975 17.813-2.945-2.917v-2.137l2.945 2.755v2.299Zm-2.004-5.832h5.19c2.248 0 4.107-1.807 4.147-4.03a4.027 4.027 0 0 0-1.192-2.937 4.203 4.203 0 0 0-2.996-1.239H6.606V5.216h3.996c1.831 0 3.553.706 4.849 1.986a6.724 6.724 0 0 1-.152 9.736 6.875 6.875 0 0 1-4.697 1.84H8.275L5.412 16.1v-.001Zm15.289.1a10.753 10.753 0 0 1-2.345 3.431 10.91 10.91 0 0 1-3.48 2.314 11.018 11.018 0 0 1-4.26.847H8.633v-2.814h1.916c2.145 0 4.161-.802 5.675-2.254a7.88 7.88 0 0 0 2.451-5.728c0-2.177-.87-4.21-2.451-5.728-1.514-1.454-3.528-2.254-5.675-2.254h-4.16L3.383 1.202h7.234c1.479 0 2.911.285 4.259.847a10.957 10.957 0 0 1 3.48 2.313 10.769 10.769 0 0 1 2.345 3.432c.571 1.33.86 2.743.86 4.202 0 1.46-.289 2.873-.86 4.203Z",
  "imgur": "M21.147 3.043c-.002-.113-.069-.182-.189-.191a14.117 14.117 0 00-.51-.045l-.162-.01a21.998 21.998 0 00-1.085-.046l-.217-.005c-.172-.003-.35-.004-.532-.004l-.189-.001c-.295 0-.601.003-.919.01l-.106.003a55.86 55.86 0 00-.87.026l-.237.009c-.335.013-.676.029-1.027.049l-.012.001c-.357.021-.724.045-1.095.071l-.275.021c-.304.023-.609.048-.92.076l-.25.021c-.38.035-.766.074-1.156.115-.08.009-.161.019-.242.027-.319.035-.641.073-.965.113l-.33.042c-.403.051-.806.105-1.212.164a.547.547 0 00-.154.045.303.303 0 00-.097.074l-.003.002c-.045.055-.047.12.004.179.003.004.002.008.005.012l3.488 3.456-6.629 6.596c-.069.067-.068.165 0 .251.856 1.093 1.44 1.793 2.143 2.492.699.703 1.398 1.286 2.493 2.143a.216.216 0 00.132.051.167.167 0 00.119-.051l6.597-6.629 3.455 3.488a.143.143 0 00.101.047c.096 0 .187-.118.212-.292.746-5.141.882-10.051.634-12.31z M15.87 24l6.356-6.357.026-.026.156-.155-.006-.006a3.144 3.144 0 00.822-1.711c.804-5.53.903-10.591.654-12.952a2.904 2.904 0 00-.834-1.812 2.96 2.96 0 00-1.816-.855C20.458.042 19.476 0 18.318 0c-2.999 0-6.667.284-10.063.777a3.143 3.143 0 00-1.887.991L0 8.137V24H15.87zm1.528-6.707c-.151 0-.563.405-.563.613a.1.1 0 01-.099.1.1.1 0 01-.099-.1c0-.208-.411-.613-.563-.613a.1.1 0 01-.099-.1c0-.054.044-.098.099-.098.152 0 .563-.404.563-.614 0-.055.044-.098.099-.098.054 0 .099.043.099.098 0 .21.412.614.563.614a.1.1 0 010 .198zM5.4 7.045c.197 0 .735-.528.735-.801a.13.13 0 01.128-.129c.071 0 .128.058.128.129 0 .272.538.801.735.801.071 0 .128.057.128.128a.128.128 0 01-.128.128c-.197 0-.735.528-.735.801a.128.128 0 01-.128.128.128.128 0 01-.128-.128c0-.273-.538-.801-.735-.801a.128.128 0 010-.256zm-3.99 3.26c0-.065.057-.098.119-.118.69-.228 1.269-.8 1.403-1.554.011-.064.053-.118.118-.118.066 0 .107.054.119.118.133.754.711 1.326 1.401 1.554.062.02.118.053.118.118s-.056.098-.118.119c-.69.227-1.269.799-1.403 1.553-.011.064-.053.119-.119.119-.065 0-.106-.054-.118-.119-.134-.754-.713-1.326-1.403-1.553-.061-.022-.117-.054-.117-.119zm1.565 9.307c-.113 0-.42.302-.42.459 0 .04-.034.073-.074.073a.074.074 0 01-.074-.073c0-.157-.307-.459-.42-.459a.074.074 0 01-.074-.073c0-.039.034-.073.074-.073.113 0 .42-.302.42-.457 0-.042.033-.073.074-.073.04 0 .074.031.074.073 0 .155.307.457.42.457.04 0 .073.034.073.073a.073.073 0 01-.073.073zm.568-3.047c-.14 0-.521.375-.521.568a.092.092 0 11-.183 0c0-.193-.381-.568-.521-.568a.09.09 0 01-.091-.09c0-.051.041-.092.091-.092.14 0 .521-.375.521-.568a.09.09 0 01.092-.09.09.09 0 01.091.09c0 .193.381.568.521.568a.091.091 0 010 .182zm3.334 4.382c-.203 0-.758.546-.758.827 0 .073-.06.133-.132.133a.133.133 0 01-.133-.133c0-.281-.555-.827-.758-.827a.134.134 0 01-.133-.133c0-.073.059-.132.133-.132.204 0 .758-.545.758-.828 0-.071.06-.132.133-.132.073 0 .132.061.132.132 0 .283.555.828.758.828.074 0 .133.059.133.132a.133.133 0 01-.133.133zm1.922-.806c-1.086-.851-1.869-1.498-2.653-2.287-.789-.784-1.436-1.566-2.287-2.654-.626-.8-.566-1.897.144-2.607l.001-.001.002-.001L9.364 7.26 7.149 5.066l-.003-.003-.002-.003c-.52-.52-.7-1.27-.472-1.958.148-.447.464-.802.867-1.049a1.983 1.983 0 01.371-.19 2.1 2.1 0 01.468-.131c.005 0 .009-.003.014-.004C11.746 1.24 15.363.96 18.317.96h.002c1.125 0 2.072.041 2.818.121.469.046.903.249 1.228.576.328.331.525.767.562 1.237.243 2.311.144 7.253-.651 12.714-.001.01-.006.016-.007.025a2.258 2.258 0 01-.18.586c-.006.014-.01.028-.018.042-.333.699-1.001 1.163-1.771 1.163-.51 0-.992-.2-1.358-.567l-.003-.002-.004-.004-2.192-2.215-5.333 5.359-.001.002h-.001a1.94 1.94 0 01-1.378.573c-.44 0-.877-.151-1.231-.429zm2.576 2.09c-.139 0-.518.373-.518.566a.09.09 0 01-.091.09.09.09 0 01-.09-.09c0-.193-.379-.566-.519-.566a.09.09 0 110-.18c.139 0 .519-.373.519-.566a.09.09 0 01.09-.09c.05 0 .091.041.091.09 0 .193.379.566.518.566.05 0 .091.039.091.09s-.04.09-.091.09zm2.115-2.437c.248 0 .922-.662.922-1.003 0-.088.072-.161.161-.161.088 0 .161.073.161.161 0 .341.674 1.003.921 1.003.089 0 .161.073.161.161a.16.16 0 01-.161.161c-.247 0-.921.662-.921 1.005a.162.162 0 01-.161.162.162.162 0 01-.161-.162c0-.343-.674-1.005-.922-1.005a.161.161 0 010-.322z",
  "medium": "M4.21 0A4.201 4.201 0 0 0 0 4.21v15.58A4.201 4.201 0 0 0 4.21 24h15.58A4.201 4.201 0 0 0 24 19.79v-1.093c-.137.013-.278.02-.422.02-2.577 0-4.027-2.146-4.09-4.832a7.592 7.592 0 0 1 .022-.708c.093-1.186.475-2.241 1.105-3.022a3.885 3.885 0 0 1 1.395-1.1c.468-.237 1.127-.367 1.664-.367h.023c.101 0 .202.004.303.01V4.211A4.201 4.201 0 0 0 19.79 0Zm.198 5.583h4.165l3.588 8.435 3.59-8.435h3.864v.146l-.019.004c-.705.16-1.063.397-1.063 1.254h-.003l.003 10.274c.06.676.424.885 1.063 1.03l.02.004v.145h-4.923v-.145l.019-.005c.639-.144.994-.353 1.054-1.03V7.267l-4.745 11.15h-.261L6.15 7.569v9.445c0 .857.358 1.094 1.063 1.253l.02.004v.147H4.405v-.147l.019-.004c.705-.16 1.065-.397 1.065-1.253V6.987c0-.857-.358-1.094-1.064-1.254l-.018-.004zm19.25 3.668c-1.086.023-1.733 1.323-1.813 3.124H24V9.298a1.378 1.378 0 0 0-.342-.047Zm-1.862 3.632c-.1 1.756.86 3.239 2.204 3.634v-3.634z",
  "quora": "M7.3799.9483A11.9628 11.9628 0 0 1 21.248 19.5397l2.4096 2.4225c.7322.7362.21 1.9905-.8272 1.9905l-10.7105.01a12.52 12.52 0 0 1-.304 0h-.02A11.9628 11.9628 0 0 1 7.3818.9503Zm7.3217 4.428a7.1717 7.1717 0 1 0-5.4873 13.2512 7.1717 7.1717 0 0 0 5.4883-13.2511Z",
  "9gag": "m17.279 21.008 5.193-2.995V5.992l-5.193-2.996C14.423 1.348 12.048 0 12 0c-.048 0-2.423 1.348-5.279 2.996L1.528 5.992v2.354l5.193 2.996c2.856 1.648 5.232 2.996 5.28 2.996.048 0 1.469-.797 3.157-1.772a229.633 229.633 0 0 1 3.097-1.772c.016 0 .027 1.096.027 2.437l-.002 2.436-3.076 1.772c-1.692.975-3.115 1.783-3.163 1.795-.048.013-1.471-.776-3.162-1.752-1.69-.976-3.113-1.775-3.161-1.775-.155 0-4.036 2.274-4.011 2.35.031.093 10.136 5.937 10.276 5.943.057.002 2.44-1.344 5.296-2.992ZM9.847 8.391c-1.118-.65-2.033-1.2-2.033-1.222 0-.071 4.06-2.376 4.186-2.376.125 0 4.186 2.305 4.186 2.376 0 .063-4.047 2.375-4.184 2.39-.068.007-1.037-.519-2.155-1.168Z",
  "vk": "m9.489.004.729-.003h3.564l.73.003.914.01.433.007.418.011.403.014.388.016.374.021.36.025.345.03.333.033c1.74.196 2.933.616 3.833 1.516.9.9 1.32 2.092 1.516 3.833l.034.333.029.346.025.36.02.373.025.588.012.41.013.644.009.915.004.98-.001 3.313-.003.73-.01.914-.007.433-.011.418-.014.403-.016.388-.021.374-.025.36-.03.345-.033.333c-.196 1.74-.616 2.933-1.516 3.833-.9.9-2.092 1.32-3.833 1.516l-.333.034-.346.029-.36.025-.373.02-.588.025-.41.012-.644.013-.915.009-.98.004-3.313-.001-.73-.003-.914-.01-.433-.007-.418-.011-.403-.014-.388-.016-.374-.021-.36-.025-.345-.03-.333-.033c-1.74-.196-2.933-.616-3.833-1.516-.9-.9-1.32-2.092-1.516-3.833l-.034-.333-.029-.346-.025-.36-.02-.373-.025-.588-.012-.41-.013-.644-.009-.915-.004-.98.001-3.313.003-.73.01-.914.007-.433.011-.418.014-.403.016-.388.021-.374.025-.36.03-.345.033-.333c.196-1.74.616-2.933 1.516-3.833.9-.9 2.092-1.32 3.833-1.516l.333-.034.346-.029.36-.025.373-.02.588-.025.41-.012.644-.013.915-.009ZM6.79 7.3H4.05c.13 6.24 3.25 9.99 8.72 9.99h.31v-3.57c2.01.2 3.53 1.67 4.14 3.57h2.84c-.78-2.84-2.83-4.41-4.11-5.01 1.28-.74 3.08-2.54 3.51-4.98h-2.58c-.56 1.98-2.22 3.78-3.8 3.95V7.3H10.5v6.92c-1.6-.4-3.62-2.34-3.71-6.92Z",
  "bilibili": "M17.813 4.653h.854c1.51.054 2.769.578 3.773 1.574 1.004.995 1.524 2.249 1.56 3.76v7.36c-.036 1.51-.556 2.769-1.56 3.773s-2.262 1.524-3.773 1.56H5.333c-1.51-.036-2.769-.556-3.773-1.56S.036 18.858 0 17.347v-7.36c.036-1.511.556-2.765 1.56-3.76 1.004-.996 2.262-1.52 3.773-1.574h.774l-1.174-1.12a1.234 1.234 0 0 1-.373-.906c0-.356.124-.658.373-.907l.027-.027c.267-.249.573-.373.92-.373.347 0 .653.124.92.373L9.653 4.44c.071.071.134.142.187.213h4.267a.836.836 0 0 1 .16-.213l2.853-2.747c.267-.249.573-.373.92-.373.347 0 .662.151.929.4.267.249.391.551.391.907 0 .355-.124.657-.373.906zM5.333 7.24c-.746.018-1.373.276-1.88.773-.506.498-.769 1.13-.786 1.894v7.52c.017.764.28 1.395.786 1.893.507.498 1.134.756 1.88.773h13.334c.746-.017 1.373-.275 1.88-.773.506-.498.769-1.129.786-1.893v-7.52c-.017-.765-.28-1.396-.786-1.894-.507-.497-1.134-.755-1.88-.773zM8 11.107c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c0-.373.129-.689.386-.947.258-.257.574-.386.947-.386zm8 0c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c.017-.391.15-.711.4-.96.249-.249.56-.373.933-.373Z",
  "rumble": "M14.4528 13.5458c.8064-.6542.9297-1.8381.2756-2.6445a1.8802 1.8802 0 0 0-.2756-.2756 21.2127 21.2127 0 0 0-4.3121-2.776c-1.066-.51-2.256.2-2.4261 1.414a23.5226 23.5226 0 0 0-.14 5.5021c.116 1.23 1.292 1.964 2.372 1.492a19.6285 19.6285 0 0 0 4.5062-2.704v-.008zm6.9322-5.4002c2.0335 2.228 2.0396 5.637.014 7.8723A26.1487 26.1487 0 0 1 8.2946 23.846c-2.6848.6713-5.4168-.914-6.1662-3.5781-1.524-5.2002-1.3-11.0803.17-16.3045.772-2.744 3.3521-4.4661 6.0102-3.832 4.9242 1.174 9.5443 4.196 13.0764 8.0121v.002z",
  "odysee": "M11.965 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12 12 12 0 0 0-3.209-8.167 7.272 7.272 0 0 1-.799 3.218c-.548.957-2.281 2.77-3.264 3.699a.723.723 0 0 0 .056 1.104c.996.74 2.658 2.151 2.788 3.422.176 1.835 1.6 4.02 1.675 4.159a.67.67 0 0 1-.105.327 12.067 12.067 0 0 1-2.03 1.898 2.435 2.435 0 0 1-.807.126c-1.944-.04-1.526-1.866-1.712-2.905s-.78-3.085-2.716-2.788c0 0 .484 4.243-1.489 5.546s-5.843 2.27-6.55-.408 2.46-2.384 2.684-2.384c.223 0 2.233-.632 1.267-2.53-.967-1.898-2.01-3.5-2.01-3.5a11.37 11.37 0 0 0-2.735 1.285 5.42 5.42 0 0 0-1.061.82c-1.065 1.104-2.19 1.713-2.954 1.358a1.368 1.368 0 0 1-.32-.221A11.926 11.926 0 0 1 .1 13.503c.43-.641 2.082-2.038 3.696-2.906 1.304-.702 2.737-.988 3.118-1.355-.671-2.235-1.882-5.703.832-7.33C9.881.634 12.69-.142 13.77 2.958c1.08 3.1.802 3.796 1.267 3.796.465 0 1.608.223 2.09-1.75.356-1.445.574-2.685 1.379-3.087A12 12 0 0 0 12 0a12 12 0 0 0-.035 0zm-.498 2.125c-.353-.019-.78.05-1.303.224 0 0-1.895.52-1.749 2.53.13 1.777 1.08 2.753 3.053 2.01 1.972-.737 2.31-1.264 1.824-2.753-.364-1.117-.765-1.956-1.825-2.011zm.48.726a.249.249 0 0 1 .183.07 1.58 1.58 0 0 1 .232.346.253.253 0 0 1-.197.37.253.253 0 0 1-.233-.131 1.559 1.559 0 0 0-.148-.232.256.256 0 0 1 0-.353.249.249 0 0 1 .163-.07zm3.529.152a.22.22 0 0 1 .192.103.22.22 0 0 1-.07.305.22.22 0 1 1-.122-.408zM12.609 4.27a.253.253 0 0 1 .227.133 1.5 1.5 0 0 1 .102.982.253.253 0 0 1-.246.205h-.049a.253.253 0 0 1-.2-.295 1.013 1.013 0 0 0-.071-.697.253.253 0 0 1 .237-.328zm-8.035.552a.12.12 0 0 1 .029.003.12.12 0 1 1-.147.091.12.12 0 0 1 .118-.094zm15.77 3.419.273.539.593.12-.539.275-.123.592-.272-.539-.592-.123.538-.272zm-17.767.535a.22.22 0 0 1 .193.104.22.22 0 0 1-.07.304.22.22 0 1 1-.123-.408zm16.004 2.79a.258.258 0 0 1 .062.007.258.258 0 1 1-.31.195.258.258 0 0 1 .248-.202zM4.914 16.115a.17.17 0 0 1 .165.14.17.17 0 0 1-.137.197.17.17 0 1 1-.028-.337zm9.769 4.094a.2.2 0 0 1 .036.004.2.2 0 1 1-.233.15.2.2 0 0 1 .197-.154z",
  "linkedin": "M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z",
  "youtubemusic": "M12 0C5.376 0 0 5.376 0 12s5.376 12 12 12 12-5.376 12-12S18.624 0 12 0zm0 19.104c-3.924 0-7.104-3.18-7.104-7.104S8.076 4.896 12 4.896s7.104 3.18 7.104 7.104-3.18 7.104-7.104 7.104zm0-13.332c-3.432 0-6.228 2.796-6.228 6.228S8.568 18.228 12 18.228s6.228-2.796 6.228-6.228S15.432 5.772 12 5.772zM9.684 15.54V8.46L15.816 12l-6.132 3.54z",
};
function logoSvg(id) {
  const d = LOGOS[id];
  if (!d) return "";
  return `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="${d}"/></svg>`;
}

function renderSlashPicker(filter) {
  const box = $("slash-picker"); if (!box) return;
  const f = (filter || "").toLowerCase();
  const items = PLATFORMS.filter((p) => !f || p.name.toLowerCase().startsWith(f) || p.id.startsWith(f));
  box.textContent = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "slash-empty"; empty.textContent = "Mos platforma yo'q";
    box.appendChild(empty);
  } else {
    for (const p of items) {
      const row = document.createElement("button");
      row.type = "button"; row.className = "slash-item"; row.setAttribute("role", "option");
      row.innerHTML =
        `<span class="slash-tile" style="color:${p.color}" aria-hidden="true">${logoSvg(p.id) || esc(p.name[0])}</span>`
        + `<span class="slash-txt"><b>${esc(p.name)}</b><i>${esc(p.tag)}</i></span>`
        + `<span class="slash-key" aria-hidden="true">/</span>`;
      row.addEventListener("click", () => selectSource(p.id));
      box.appendChild(row);
    }
  }
  const note = document.createElement("div");
  note.className = "slash-note";
  note.textContent = "yt-dlp 1753+ saytni qo'llab-quvvatlaydi — ro'yxatda bo'lmasa ham havolani to'g'ridan-to'g'ri yopishtiring.";
  box.appendChild(note);
}
function showPicker() {
  const b = $("slash-picker"); if (!b) return;
  b.classList.remove("pk-out"); b.hidden = false;
}
function hidePickerAnim() {
  const b = $("slash-picker"); if (!b || b.hidden) return;
  b.classList.add("pk-out");
  setTimeout(() => { b.hidden = true; b.classList.remove("pk-out"); }, 170);
}
function selectSource(id) {
  state.searchSource = id;
  const p = platformById(id);
  const chip = $("src-chip"), dot = $("src-chip-dot"), lab = $("src-chip-label");
  if (dot) { dot.style.color = p.color; dot.innerHTML = logoSvg(p.id); }
  if (lab) lab.textContent = p.name;
  hidePickerAnim();
  // clear the "/token" from the field so the user types the real query next
  const u = $("url"); if (u && u.value.trim().startsWith("/")) u.value = "";
  if (u) u.focus();
  const hint = $("src-hint"); if (hint) hint.hidden = true;
}
function toggleSlashPicker(force) {
  const box = $("slash-picker"); if (!box) return;
  const show = force != null ? force : box.hidden;
  if (show) { renderSlashPicker(""); showPicker(); }
  else hidePickerAnim();
}
function syncSearchChrome(show) {
  const src = $("search-src"); if (src) src.hidden = !show;
  if (show) {
    const p = platformById(state.searchSource || "youtube");
    const dot = $("src-chip-dot"), lab = $("src-chip-label");
    if (dot) { dot.style.color = p.color; dot.innerHTML = logoSvg(p.id); }
    if (lab) lab.textContent = p.name;
  } else {
    const box = $("slash-picker"); if (box) box.hidden = true;
  }
}
// Tap anywhere outside the platform menu (and not the caret chip) closes it, animated.
document.addEventListener("pointerdown", (e) => {
  const b = $("slash-picker"); if (!b || b.hidden) return;
  if (e.target.closest("#slash-picker") || e.target.closest("#src-chip")) return;
  hidePickerAnim();
}, true);
// begin of file: default source
state.searchSource = "youtube";

async function loadSerperStatus() {
  const st = $("serper-status"); if (!st) return;
  try {
    const r = await api.get("/api/serper");
    st.textContent = r.set ? "● Kalit o'rnatilgan (…" + (r.tail || "") + ")" : "○ Kalit kiritilmagan — Instagram/X/Web qidiruvi ishlamaydi";
    st.style.color = r.set ? "var(--success)" : "var(--text-muted)";
  } catch { st.textContent = "○ server javob bermayapti"; }
}
if ($("serper-save")) $("serper-save").addEventListener("click", async () => {
  const inp = $("serper-input"); if (!inp) return;
  const key = (inp.value || "").trim();
  try {
    const r = await api.post("/api/serper", { key });
    if (r.ok) { toast("✓ Saqlandi"); inp.value = ""; loadSerperStatus(); }
    else toast("✕ " + (r.error || "saqlanmadi"));
  } catch (ex) { toast("✕ " + ex.message); }
});
function openSettingsToSerper() {
  goTab("settings");
  setTimeout(() => { const i = $("serper-input"); if (i) { i.scrollIntoView({ block: "center" }); i.focus(); } }, 400);
}
/* Canonical "start a job and show the 1→100% ring" entry. Every trigger uses it. */
function beginJobProgress(jobId, detailLabel) {
  state.job = jobId;
  state.jobActive = true;
  state.pollFails = 0;
  state.viewDoneUnseen = false;
  state.lastMedia = null;
  store.set("rm.job", jobId);              // survives tab death — boot() re-attaches
  $("status-title").textContent = "Boshlanmoqda…";
  $("status-detail").textContent = detailLabel || "";
  $("status-detail").classList.remove("status-detail--warn");
  setStep("download");
  $("cancel").disabled = false;
  $("cancel").textContent = "Bekor qilish";
  setRing(null);                           // indeterminate until first % arrives
  goTab("jobs");                           // land on the ring + highlight the tab
  startPolling();
  updateTabActivity();
}
/* Tap a search result → start the download immediately and land on the Yuklash
   tab with the loading ring, instead of bouncing back to the home analyzer. */
async function quickDownload(url) {
  if (!url) return;
  if (mustQueue()) {
    const qo = {};
    const ft = store.get("rm.fnTemplate"); if (ft) qo.fnTemplate = ft;
    const frag = store.get("rm.fragments"); if (frag && ["4", "8", "16"].includes(frag)) qo.fragments = frag;
    queueDownload(url, store.get("rm.preset") || "720", qo, "");
    return;
  }
  try {
    const preset = store.get("rm.preset") || "720";
    const { jobId } = await api.post("/api/download", { url, preset, opts: {} });
    beginJobProgress(jobId,
      preset === "best" ? "BEST" : /^\d+$/.test(preset) ? preset + "P" : String(preset).toUpperCase());
  } catch (ex) {
    if (ex.status === 409 && ex.data && ex.data.duplicate) {
      toast("● " + (ex.data.error || "Bu video allaqachon kutubxonada"));
      goTab("library");
    } else {
      toast((ex.network && engineWarming()) ? "● " + warmingMsg() : "✕ " + ex.message);
    }
  }
}
$("search-close").addEventListener("click", closeSearch);
function goLibraryKind(kind) {
  state.libKind = kind;
  goTab("library");
  ["video", "audio", "photos", "stories", "gif", "vault"].forEach((k) => {
    const b = $("seg-" + k); if (b) b.setAttribute("aria-pressed", k === kind ? "true" : "false");
  });
  const uv = $("sel-unvault"); if (uv) uv.hidden = kind !== "vault";
  const sv = $("sel-vault"); if (sv) sv.hidden = kind === "vault";
  moveSegInd();
}

async function waitEngineReady(ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (initCache) return true;
    await ensureInit();
    if (initCache) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return !!initCache;
}

async function refreshIgStatus() {
  const row = $("ig-row"); if (!row) return;
  let a = { loggedIn: false, session: false };
  try { a = await api.get("/api/auth"); }
  catch {
    /* Engine still booting: don't paint "kirmagan" for a valid on-disk
       session just because the server isn't answering yet. */
    if (engineWarming()) {
      const st = $("ig-status"); if (st) st.textContent = "Instagram: tekshirilmoqda…";
      return;
    }
  }
  /* The old check treated "cookies.txt exists" as logged-in, so the badge said
     "ulangan" even with no sessionid — then Hikoya failed with "sessiyasi
     topilmadi". Be honest: only a real sessionid counts as connected. */
  const session = !!a.session;
  const stale = !!a.loggedIn && !a.session;   // file present but no valid session
  const on = session;
  row.classList.toggle("on", on);
  $("ig-status").textContent = session ? "Instagram: ulangan"
    : stale ? "Instagram: sessiya eskirgan — qayta kiring"
    : "Instagram: kirmagan";
  $("ig-login").hidden = on;                    // offer (re)login whenever there is no session
  // "Chiqish" lives in Settings and only appears while logged in (so it can't be
  // tapped by accident under the Hikoya/Rasm row on the home screen).
  const field = $("ig-logout-field"); if (field) field.hidden = !a.loggedIn;
  const badge = $("ig-set-status");
  if (badge) badge.textContent = session ? "ulangan" : stale ? "eskirgan" : "kirmagan";
}
// fast-path from the native login activity result (MainActivity.onActivityResult)
window.reelIgAuth = function () { refreshIgStatus(); };
$("ig-login").addEventListener("click", () => {
  wakeEngine();
  if (window.ReelBridge && ReelBridge.openIgLogin) {
    ReelBridge.openIgLogin();
    toast("Instagram oyna ochilmoqda…");
    setTimeout(refreshIgStatus, 1500);
  } else {
    toast("✕ Bu funksiya faqat ilovada ishlaydi");
  }
});
$("ig-logout").addEventListener("click", () => {
  askConfirm({
    title: "Haqiqatdan chiqmoqchimisiz?",
    name: "Instagram sessiyasi",
    meta: "Chiqsangiz faqat ochiq (public) postlarni yuklay olasiz; maxfiy/obuna kontenti uchun qaytadan kirish kerak bo'ladi.",
    yes: "Chiqish",
    onYes: () => {
      if (window.ReelBridge && ReelBridge.igLogout) ReelBridge.igLogout();
      toast("✓ Chiqdingiz");
      refreshIgStatus();
    }
  });
});
$("url").addEventListener("input", () => {
  hideErr($("home-error"));
  if (state.homeMode !== "search") { const b = $("slash-picker"); if (b) b.hidden = true; return; }
  const v = $("url").value;
  if (v.startsWith("/")) { renderSlashPicker(v.slice(1).trim().toLowerCase()); showPicker(); }
  else { const b = $("slash-picker"); if (b) b.hidden = true; }
});
$("url").addEventListener("focus", () => {
  setTimeout(() => $("url").scrollIntoView({ block: "center" }), 250);
});
if ($("src-chip")) $("src-chip").addEventListener("click", () => toggleSlashPicker());

let _sizeTok = 0;
async function fetchSize(preset) {
  const vs = $("v-size"); if (!vs) return;
  const tok = ++_sizeTok;
  const p = state.probe;
  if (!p || !preset) { vs.hidden = true; return; }
  vs.hidden = true;
  try {
    const r = await api.post("/api/size", { url: p.url, preset });
    if (tok !== _sizeTok || !r.bytes) return;
    const big = r.bytes > 150 * 1048576;
    vs.textContent = "Taxminan ~" + fmtBytes(r.bytes) + (big ? " — katta fayl" : "");
    vs.classList.toggle("warn", big);
    vs.hidden = false;
  } catch {}
}
function maybeAutoAccent(src) {
  if (store.get("rm.accentauto") !== "1" || !src) return;
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const c = document.createElement("canvas"); c.width = 16; c.height = 9;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 16, 9);
        const d = ctx.getImageData(0, 0, 16, 9).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < d.length; i += 16) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
        if (!n) return;
        r = Math.round(r / n); g = Math.round(g / n); b = Math.round(b / n);
        const root = document.documentElement;
        root.style.setProperty("--accent", `rgb(${r},${g},${b})`);
        root.style.setProperty("--accent-muted", `rgba(${r},${g},${b},0.18)`);
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        root.style.setProperty("--on-accent", lum > 0.6 ? "#16161d" : "#ffffff");
      } catch {}
    };
    img.onerror = () => {};
    img.src = src;
  } catch {}
}

function renderVideo() {
  const p = state.probe;
  $("v-title").textContent = p.title || "(nomsiz)";
  const bits = [p.extractor, p.uploader, p.resolution].filter(Boolean);
  if (p.isLive) bits.push("EFIR");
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
  const plBtn = $("pl-open");
  if (plBtn) { plBtn.hidden = !p.isPlaylist; const lbl = $("pl-open-label"); if (lbl) lbl.textContent = "Ro'yxatdan tanlash" + (p.nEntries ? ` (${p.nEntries})` : ""); }
  const comboBtn = $("combo-start");
  if (comboBtn) comboBtn.hidden = !(p.heights && p.heights.length);
  const clipRow = $("clip-row");
  if (clipRow) clipRow.hidden = !(Number(p.duration) > 0);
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
    const st = $("start"); if (st && st.firstChild) st.firstChild.nodeValue = active ? "Boshlash · " + nameOf(active) : "Boshlash";
    $("start").disabled = !active;
    // audio bitrate only makes sense for an audio target
    const brateRow = $("opt-brate-row");
    if (brateRow) brateRow.hidden = !audioPreset;
    fetchSize(active);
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
  maybeAutoAccent(p.thumbnail);
}
$("video-back").addEventListener("click", () => { state.probeTok += 1; show("home"); });

if ($("alt-client")) $("alt-client").addEventListener("click", () => {
  state.altClient = "ios";
  $("alt-client").hidden = true;
  const f = $("link-form");
  if (f) f.requestSubmit();
});

/* ---------- v3.0 download options ---------- */
function parseClipTime(s) {
  s = String(s || "").trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
}
function buildOpts() {
  const o = {};
  if ($("opt-subs") && $("opt-subs").checked) { o.sub_langs = ["en", "all"]; o.subs_auto = true; }
  if ($("opt-thumb") && $("opt-thumb").checked) o.embed_thumb = true;
  if ($("opt-sponsor") && $("opt-sponsor").checked) o.sponsorblock = ["sponsor", "intro", "outro"];
  if ($("opt-h264") && $("opt-h264").checked) o.prefer_h264 = true;
  if ($("opt-loud") && $("opt-loud").checked) o.loudnorm = true;
  if ($("opt-playlist") && $("opt-playlist").checked) o.playlist = true;
  if (state.altClient) o.altClient = state.altClient;
  const ft = store.get("rm.fnTemplate"); if (ft) o.fnTemplate = ft;
  const frag = store.get("rm.fragments"); if (frag && ["4", "8", "16"].includes(frag)) o.fragments = frag;
  const cs = parseClipTime($("clip-start") && $("clip-start").value);
  const ce = parseClipTime($("clip-end") && $("clip-end").value);
  if (cs != null && ce != null && ce > cs) { o.clipStart = cs; o.clipEnd = ce; }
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
  wakeEngine();
  state._pendChapters = chaptersFromProbe(state.probe);
  if (mustQueue()) {
    queueDownload(state.probe.url, state.preset, buildOpts(), state.probe.title);
    $("start").disabled = false;
    show("home");
    return;
  }
  try {
    const { jobId } = await api.post("/api/download", { url: p.url, preset: state.preset, opts: buildOpts() });
    beginJobProgress(jobId, state.preset.toUpperCase());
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
      maybeAutoGallery(file);
      if (!file) { toast("✕ Fayl yo‘li yo‘q"); show("video"); return; }
      state.lastMedia = {
        src: "/media/" + encodeURIComponent(file),
        name: s.title || file,
        isAudio: /\.(mp3|m4a|aac|flac|ogg|opus|wav|wma)$/i.test(file),
        chapters: state._pendChapters || [],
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
    setTimeout(tick, document.hidden ? 4000 : 900); // queued | downloading | processing → poll again (back off when hidden)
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
    opts: it.opts || {}, retries: it.retries || 0,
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
      opts: (x.opts && typeof x.opts === "object") ? x.opts : {}, retries: x.retries || 0,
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
      // never yank the user off the screen they are using; the tab badge already
      // carries the live percent (updateTabActivity above).
    }
  } catch { /* server not reachable yet */ }
}
// Coming back from Instagram without a reload should still pick up overlay jobs.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { syncServerJobs(); refreshIgStatus(); maybeWakeClipboard(); flushNetQueue(); }
});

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
      x.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9.8 7V5.4A1.9 1.9 0 0 1 11.7 3.5h.6a1.9 1.9 0 0 1 1.9 1.9V7"/><path d="M6.7 7l.7 11.2A2.1 2.1 0 0 0 9.5 20.2h5a2.1 2.1 0 0 0 2.1-2L17.3 7"/><path d="M10 11v5M14 11v5"/></svg>';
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
    const cs = $("cap-start"); if (cs && cs.firstChild) cs.firstChild.nodeValue = picked ? `Boshlash · ${picked}` : "Boshlash";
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
  wakeEngine();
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
    showErr(err, (ex.network && engineWarming()) ? "● " + warmingMsg() : "✕ " + ex.message);
  } finally {
    $("cap-analyze").disabled = false;
  }
}

/* ---------- v4.46: offline queue, sheets, playlist picker, combo ---------- */
function isCellular() {
  try { const c = navigator.connection; return !!(c && c.type === "cellular"); } catch { return false; }
}
function inNightWindow() {
  if (store.get("rm.nighton") !== "1") return true;
  const toMin = (s) => { const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/); return m ? Number(m[1]) * 60 + Number(m[2]) : -1; };
  const a = toMin(store.get("rm.nightstart")), b = toMin(store.get("rm.nightend"));
  if (a < 0 || b < 0) return true;
  const now = new Date(); const cur = now.getHours() * 60 + now.getMinutes();
  return a <= b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}
function mustQueue() {
  return !navigator.onLine || (store.get("rm.wifionly") === "1" && isCellular()) || !inNightWindow();
}
function netQueue() {
  try { const q = JSON.parse(store.get("rm.netqueue") || "[]"); return Array.isArray(q) ? q : []; } catch { return []; }
}
function queueDownload(url, preset, opts, title, quiet) {
  const q = netQueue();
  q.push({ url, preset, opts: opts || {}, title: title || url, ts: Date.now() });
  store.set("rm.netqueue", JSON.stringify(q.slice(-20)));
  if (!quiet) toast("● Navbatga qo'yildi — tarmoq qaytgach boshlanadi");
}
function flushNetQueue() {
  if (!navigator.onLine || !inNightWindow()) return;
  const q = netQueue();
  if (!q.length) return;
  store.set("rm.netqueue", "[]");
  let added = 0;
  for (const it of q) {
    if (!it.url || state.batch.some((b) => b.url === it.url && CAP_ACTIVE.includes(b.status))) continue;
    const isAudio = ["mp3", "m4a"].includes(it.preset);
    state.batch.push({
      id: ++capSeq, url: it.url, title: it.title || it.url, thumb: "", heights: [],
      video: isAudio ? null : (it.preset || "best"), audio: isAudio ? it.preset : null,
      jobId: null, status: "ready", ts: Date.now(), detail: "", pct: null, file: "", error: "",
      opts: it.opts || {},
    });
    added++;
  }
  if (added) { capSave(); renderCap(); capChrome(); capStart().catch(() => {}); }
}
window.addEventListener("online", () => flushNetQueue());

function maybeAutoGallery(file) {
  if (!file || store.get("rm.autogallery") !== "1" || !isLocal()) return;
  try { if (window.ReelBridge && ReelBridge.saveToPhone) ReelBridge.saveToPhone(file.split("/").pop()); } catch {}
}
function openSheetEl(el) {
  if (!el) return;
  el.hidden = false;
  $("sheet-scrim").hidden = false;
}
function closeSheetEl(el) {
  if (!el) return;
  el.hidden = true;
  if ($("playlist-sheet").hidden && $("history-sheet").hidden && $("cap-sheet").hidden && $("player").hidden) {
    $("sheet-scrim").hidden = true;
  }
}

let plSel = new Set();
const plTitles = {};
if ($("pl-open")) $("pl-open").addEventListener("click", async () => {
  const p = state.probe; if (!p) return;
  openSheetEl($("playlist-sheet"));
  const list = $("pl-list");
  list.textContent = "Yuklanmoqda…";
  plSel = new Set();
  $("pl-go").textContent = "Yuklash";
  try {
    const r = await api.post("/api/playlist", { url: p.url });
    $("pl-title").textContent = r.title || p.title || "Playlist";
    list.textContent = "";
    for (const e of (r.entries || [])) {
      plTitles[e.i] = e.title || "";
      const b = document.createElement("button");
      b.type = "button"; b.className = "picker-row";
      b.innerHTML = `<b>${esc(String(e.i))}.</b><span>${esc(e.title || "")}</span><small>${e.duration ? fmtDur(e.duration) : ""}</small>`;
      b.addEventListener("click", () => {
        if (plSel.has(e.i)) { plSel.delete(e.i); b.classList.remove("is-on"); }
        else { plSel.add(e.i); b.classList.add("is-on"); }
        $("pl-go").textContent = plSel.size ? `Yuklash (${plSel.size})` : "Yuklash";
      });
      list.appendChild(b);
    }
    if (!r.entries || !r.entries.length) list.textContent = "Elementlar topilmadi";
  } catch (ex) { list.textContent = "✕ " + ex.message; }
});
if ($("pl-cancel")) $("pl-cancel").addEventListener("click", () => closeSheetEl($("playlist-sheet")));
if ($("pl-go")) $("pl-go").addEventListener("click", async () => {
  if (!plSel.size) { toast("○ Element tanlanmadi"); return; }
  const p = state.probe; if (!p) return;
  const base = buildOpts();
  delete base.playlist;
  const vp = (state.preset && !["mp3", "m4a"].includes(state.preset)) ? state.preset : "720";
  for (const i of [...plSel].sort((a, b) => a - b)) {
    state.batch.push({
      id: ++capSeq, url: p.url, title: plTitles[i] || p.title || p.url, thumb: p.thumbnail || "",
      heights: [], video: vp, audio: null, jobId: null, status: "ready", ts: Date.now(),
      detail: "", pct: null, file: "", error: "", opts: { ...base, playlistItem: i },
    });
  }
  closeSheetEl($("playlist-sheet"));
  capSave(); renderCap(); capChrome();
  await capStart();
});

async function comboGif(file) {
  try {
    toast("● GIF yasilmoqda…");
    const r = await api.post("/api/gif", { file, mode: "smart", dur: 5 });
    if (r.ok) { toast("✓ Video + Audio + GIF tayyor"); state.libCache = {}; loadLibrary(); }
    else toast("✕ GIF: " + (r.error || "xato"));
  } catch (ex) { toast("✕ GIF: " + ex.message); }
}
if ($("combo-start")) $("combo-start").addEventListener("click", async () => {
  const p = state.probe; if (!p) return;
  if (mustQueue()) { queueDownload(p.url, state.preset, buildOpts(), p.title); return; }
  const base = buildOpts();
  const vp = (state.preset && !["mp3", "m4a"].includes(state.preset)) ? state.preset : "720";
  const mk = (video, audio, opts) => ({
    id: ++capSeq, url: p.url, title: p.title || p.url, thumb: p.thumbnail || "", heights: [],
    video, audio, jobId: null, status: "ready", ts: Date.now(), detail: "", pct: null,
    file: "", error: "", opts,
  });
  const vItem = mk(vp, null, { ...base });
  vItem.gifFor = true;
  state.batch.push(vItem, mk(null, "mp3", { ...base, audio_bitrate: "256" }));
  capSave(); renderCap(); capChrome();
  await capStart();
});

async function loadHistory() {
  const list = $("history-list"); if (!list) return;
  list.textContent = "Yuklanmoqda…";
  try {
    const r = await api.get("/api/history");
    const rows = r.rows || [];
    list.textContent = "";
    if (!rows.length) { list.textContent = "Tarix bo‘sh"; return; }
    for (const row of rows) {
      const div = document.createElement("div");
      div.className = "hist-row";
      const ok = row.status === "ok";
      const fn = row.filepath ? String(row.filepath).split(/[\\/]/).pop() : "";
      const rel = row.rel || fn;  // DOWNLOAD_DIR-relative so subfolder files resolve
      const name = fn || (row.title || row.url || "?");
      const thumb = rel
        ? `<img class="hist-thumb" src="/api/thumb?file=${encodeURIComponent(rel)}" alt="" loading="lazy" onerror="this.className='hist-thumb hist-thumb--ph'">`
        : `<span class="hist-thumb hist-thumb--ph" aria-hidden="true"></span>`;
      div.innerHTML = `${thumb}<div class="hist-meta"><b>${esc(name)}</b><small>${esc(row.status || "")} · ${esc(row.preset || "")}</small></div>`;
      if (!ok && row.url) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "btn btn--secondary btn--mini hist-retry"; b.textContent = "Qayta";
        b.addEventListener("click", async () => {
          try {
            const { jobId } = await api.post("/api/download", { url: row.url, preset: row.preset || "best", opts: {} });
            closeSheetEl($("history-sheet"));
            beginJobProgress(jobId, "");
          } catch (ex) { toast("✕ " + ex.message); }
        });
        div.appendChild(b);
      } else if (ok && row.filepath) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "btn btn--secondary btn--mini hist-open"; b.textContent = "Ochish";
        b.addEventListener("click", () => {
          closeSheetEl($("history-sheet"));
          openPlayer("/media/" + encodeURIComponent(rel), fn, /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(fn));
        });
        div.appendChild(b);
      }
      list.appendChild(div);
    }
  } catch (ex) { list.textContent = "✕ " + ex.message; }
}
if ($("jobs-history")) $("jobs-history").addEventListener("click", () => { openSheetEl($("history-sheet")); loadHistory(); });
if ($("history-close")) $("history-close").addEventListener("click", () => closeSheetEl($("history-sheet")));

async function capStart() {
  if (state.batchActive) return;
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
  if (mustQueue()) {
    for (const it of picked) queueDownload(it.url, capTarget(it), it.opts || {}, it.title, true);
    state.batch = state.batch.filter((x) => !picked.includes(x));
    capSave(); renderCap(); capChrome();
    toast("● Tarmoq/Wi-Fi yo'q — " + picked.length + " ta havola navbatga qo'yildi");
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
        else if (s.status === "done") {
          it.status = "done"; it.pct = 100; it.file = s.file || "";
          maybeAutoGallery(it.file);
          if (it.gifFor && it.file) { it.gifFor = false; const f = it.file; setTimeout(() => comboGif(f), 400); }
        }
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
    setTimeout(tick, document.hidden ? 4000 : 1000);
  };
  setTimeout(tick, 900);
}

/* Re-attach after a reload / process death: the server never stopped working. */
async function capReattach() {
  const live = state.batch.filter((it) => it.jobId && CAP_ACTIVE.includes(it.status));
  if (!live.length) return;
  let stillAlive = false;
  const restartList = [];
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
        if ((it.retries || 0) < 2 && capTarget(it)) {
          /* Server restarted (update / process death) but the download can
             simply start over — continuedl resumes the .part file. */
          it.retries = (it.retries || 0) + 1;
          it.jobId = null; it.status = "ready"; it.error = ""; it.pct = null;
          restartList.push(it);
        } else {
          it.jobId = null;
          it.status = "error";
          it.error = "Yuklash uzilgan (server qayta ishga tushgan) — kerak bo'lsa qayta boshlang";
        }
      } else {
        stillAlive = true;
      }
    }
  }
  if (restartList.length) {
    capSave(); renderCap(); capChrome();
    capStart().catch(() => {});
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
/* ---------- v4.46 library extras: plays / favorites / positions ---------- */
function playsMap() {
  if (!state._plays) { try { state._plays = JSON.parse(store.get("rm.plays") || "{}") || {}; } catch { state._plays = {}; } }
  return state._plays;
}
function bumpPlay(name) {
  if (!name) return;
  const m = playsMap();
  m[name] = (m[name] || 0) + 1;
  state._plays = m;
  try { store.set("rm.plays", JSON.stringify(m)); } catch {}
  try {
    const pt = state._ptimes || (state._ptimes = (() => { try { return JSON.parse(store.get("rm.playtimes") || "{}") || {}; } catch { return {}; } })());
    pt[name] = Date.now();
    store.set("rm.playtimes", JSON.stringify(pt));
  } catch {}
}
function favSet() {
  if (!state._favs) { try { state._favs = new Set(JSON.parse(store.get("rm.favs") || "[]")); } catch { state._favs = new Set(); } }
  return state._favs;
}
function toggleFav(name, row) {
  const s = favSet();
  if (s.has(name)) s.delete(name); else s.add(name);
  state._favs = s;
  try { store.set("rm.favs", JSON.stringify([...s])); } catch {}
  buzz(8);
  if (row) { const b = row.querySelector(".file-fav"); if (b) b.classList.toggle("is-on", s.has(name)); }
  paintFavMenu();
}
function posMap() {
  if (!state._pos) { try { state._pos = JSON.parse(store.get("rm.pos") || "{}") || {}; } catch { state._pos = {}; } }
  return state._pos;
}
function savePos() {
  const el = P.el; if (!el || !P.name) return;
  try {
    const m = posMap(); const t = el.currentTime || 0; const d = el.duration || 0;
    if (el.ended || (d > 0 && d - t < 4)) delete m[P.name];
    else if (t > 2) m[P.name] = Math.floor(t);
    state._pos = m;
    store.set("rm.pos", JSON.stringify(m));
  } catch {}
}

function renderChapters(list) {
  const box = $("chapters"); if (!box) return;
  box.textContent = "";
  if (!list || list.length < 2) { box.hidden = true; return; }
  box.hidden = false;
  for (const c of list) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "chapter-chip";
    b.textContent = fmtDur(c.t) + "  " + c.title;
    b.addEventListener("click", () => { if (P.el) { try { P.el.currentTime = c.t; } catch {} } });
    box.appendChild(b);
  }
}
function chaptersFromProbe(p) {
  if (p && Array.isArray(p.chapters) && p.chapters.length) {
    return p.chapters
      .map((c) => ({ t: Number(c.start) || 0, title: String(c.title || "") }))
      .filter((c) => c.title).sort((a, b) => a.t - b.t);
  }
  const desc = (p && p.description) || "";
  const out = [];
  const re = /(?:^|\n)\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+(.+)/g;
  let m;
  while ((m = re.exec(desc)) !== null) {
    const t = (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
    const title = m[4].trim();
    if (title) out.push({ t, title });
  }
  out.sort((a, b) => a.t - b.t);
  return out.filter((c, i) => i === 0 || c.t !== out[i - 1].t);
}

// After /api/thumb returns a placeholder, the background worker fills the cache.
// One delayed refresh pass upgrades the visible thumbs to the real poster without
// the user scrolling. Cheap: each request is non-blocking server-side.
function refreshThumbs(list) {
  if (!list || list._thumbRefresh) return;
  list._thumbRefresh = setTimeout(() => {
    list._thumbRefresh = null;
    if (!document.body.contains(list)) return;
    list.querySelectorAll("img.file-thumb[data-thumb]").forEach((img) => {
      const base = img.getAttribute("data-thumb");
      if (base) img.src = base + "&r=1";
    });
  }, 1800);
}

function fmtPos(s) {
  s = Math.max(0, Math.floor(s || 0));
  const m = Math.floor(s / 60), ss = s % 60;
  return m + ":" + String(ss).padStart(2, "0");
}

// B1: "Davom etish" row on home from rm.pos (saved seconds) + rm.playtimes order.
function renderContinue() {
  const wrap = $("cont-row"), box = $("cont-list");
  if (!wrap || !box) return;
  let m = {}; try { m = JSON.parse(store.get("rm.pos") || "{}") || {}; } catch {}
  let times = {}; try { times = JSON.parse(store.get("rm.playtimes") || "{}") || {}; } catch {}
  const names = Object.keys(m).filter((n) => (m[n] || 0) > 5);
  if (!names.length) { wrap.hidden = true; box.textContent = ""; return; }
  names.sort((a, b) => (times[b] || 0) - (times[a] || 0));
  box.textContent = "";
  for (const n of names.slice(0, 8)) {
    const it = document.createElement("button");
    it.type = "button"; it.className = "cont-item";
    const nm = n.replace(/\.[^.]+$/, "");
    it.innerHTML = `<span class="cont-ic" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5Z"/></svg></span>` +
      `<span class="cont-name">${esc(nm)}</span><span class="cont-pos">${fmtPos(m[n])}</span>`;
    it.addEventListener("click", () => {
      const isAud = /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(n);
      openPlayer("/media/" + encodeURIComponent(n), n, isAud);
    });
    box.appendChild(it);
  }
  wrap.hidden = false;
}
if ($("cont-clear")) $("cont-clear").addEventListener("click", () => {
  try { store.set("rm.pos", "{}"); state._pos = {}; } catch {}
  renderContinue(); toast("✓ Tozalandi");
});

// B7: remember scroll position per tab / library kind.
const _scrollMemo = {};
function scrollKey() {
  return state.tab === "library" ? ("lib:" + state.libKind) : state.tab;
}
function saveScroll() {
  const mn = document.querySelector("main"); if (!mn) return;
  _scrollMemo[scrollKey()] = mn.scrollTop;
}
function restoreScroll() {
  const mn = document.querySelector("main"); if (!mn) return;
  const v = _scrollMemo[scrollKey()];
  if (v) requestAnimationFrame(() => { mn.scrollTop = v; });
}

// B8: one-hand mode (sizes only).
function applyOneHand(on) { try { document.documentElement.classList.toggle("one-hand", !!on); } catch {} }
applyOneHand(store.get("rm.onehand") === "1");

// B9: voice search wiring + recognizer callbacks.
function wireVoice(id, target) {
  const b = $(id); if (!b) return;
  b.addEventListener("click", () => {
    if (window.ReelBridge && ReelBridge.recognizeSpeech) {
      try { ReelBridge.recognizeSpeech(target); b.classList.add("rec"); setTimeout(() => b.classList.remove("rec"), 700); return; } catch {}
    }
    toast("✕ Ovoz bilan tanish mavjud emas");
  });
}
window.__voiceResult = function (text, target) {
  if (target === "lib") {
    const q = $("lib-query");
    if (q) { q.value = text || ""; q.dispatchEvent(new Event("input", { bubbles: true })); }
  } else {
    const u = $("url");
    if (u) { u.value = text || ""; u.dispatchEvent(new Event("input", { bubbles: true })); u.focus(); }
  }
};
window.__voiceError = function () { toast("✕ Ovoz olinmadi yoki bekor qilindi"); };


// B2: undo a delete for 10s. The file was moved to a .trash folder (server returns
// its trashed path); restore moves it back into DOWNLOAD_DIR.
function offerUndoDelete(name, trashed) {
  if (!trashed) return;
  const bar = document.createElement("div");
  bar.className = "undo-bar";
  bar.setAttribute("role", "status");
  const label = document.createElement("span");
  label.textContent = "O‘chirildi: " + (name.length > 26 ? name.slice(0, 24) + "…" : name);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Qaytarish";
  bar.appendChild(label); bar.appendChild(btn);
  document.body.appendChild(bar);
  let done = false;
  const close = () => { if (!done) { done = true; bar.remove(); } };
  const timer = setTimeout(close, 10000);
  btn.addEventListener("click", async () => {
    clearTimeout(timer); close();
    try {
      const r = await api.post("/api/trash/restore", { trashed, name });
      state.libCache[state.libKind] = null;
      toast(r && r.ok ? "✓ Qaytarildi" : "✕ Qaytarib bo‘lmadi");
      if (r && r.ok && state.view === "library") loadLibrary();
    } catch { toast("✕ Qaytarib bo‘lmadi"); }
  });
}

function fileRowHTML(f, sel, selectMode, plays, favs) {
  const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|heic|avif|tiff)$/i;
  const AUD_RE = /\.(mp3|m4a|aac|flac|ogg|opus|wav|wma)$/i;
  const fImg = IMG_RE.test(f.name);
  const fAud = !fImg && AUD_RE.test(f.name);
  const thumb = `/api/thumb?file=${encodeURIComponent(f.name)}`;
  return (selectMode ? `<span class="file-check" aria-hidden="true">${sel.has(f.name) ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 6"/></svg>' : ""}</span>` : "") +
    `<button class="file-main" type="button" data-action="open"><span class="file-ic">${fAud
      ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>'
      : `<img class="file-thumb" loading="lazy" decoding="async" alt="" data-thumb="${esc(thumb)}" onerror="this.style.display='none'" src="${esc(thumb)}">` +
        (fImg ? "" : `<span class="file-ic-play" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5Z"/></svg></span>`)}</span>` +
    `<span class="file-meta"><span class="file-name">${esc(f.name)}</span>` +
    `<span class="file-sub">${esc((f.extension || "").toUpperCase())} · ${fmtBytes(f.size)}${plays[f.name] ? ` · ${plays[f.name]} ko'rilgan` : ""}${f.dup ? '<span class="dup-tag">takror</span>' : ""}</span></span></button>` +
    `<button class="file-fav${favs.has(f.name) ? " is-on" : ""}" type="button" data-action="fav" aria-label="Sevimli"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.8 1-5.8L3.5 9.8l5.9-.9Z"/></svg></button>` +
    `<button class="file-save" type="button" data-action="save" aria-label="Telefonga saqlash"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m-5-5 5 5 5-5M5 19h14"/></svg></button>` +
    `<button class="file-share" type="button" data-action="share" aria-label="Ulashish"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="2.4"/><circle cx="6" cy="12" r="2.4"/><circle cx="18" cy="19" r="2.4"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg></button>` +
    `<button class="file-rename" type="button" data-action="rename" aria-label="Nomini o‘zgartirish"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>` +
    `<button class="file-del" type="button" data-action="del" aria-label="O‘chirish"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9.8 7V5.4A1.9 1.9 0 0 1 11.7 3.5h.6a1.9 1.9 0 0 1 1.9 1.9V7"/><path d="M6.7 7l.7 11.2A2.1 2.1 0 0 0 9.5 20.2h5a2.1 2.1 0 0 0 2.1-2L17.3 7"/><path d="M10 11v5M14 11v5"/></svg></button>`;
}

// One delegated listener set per list (attached once) instead of ~9 per row.
// On the A05s, 500 rows x 9 listeners froze scrolling; delegation is O(1).
function ensureFileDelegation(list) {
  if (list._delegated) return;
  list._delegated = true;

  list.addEventListener("click", (e) => {
    const row = e.target.closest(".file-row"); if (!row || !list.contains(row)) return;
    const name = row.dataset.name; const f = (state._fileMap || new Map()).get(name); if (!f) return;
    const selectMode = !!state.selectMode;
    const src = "/media/" + encodeURIComponent(name);
    const IMG_RE = /\.(jpe?g|png|webp|gif|bmp|heic|avif|tiff)$/i;
    const AUD_RE = /\.(mp3|m4a|aac|flac|ogg|opus|wav|wma)$/i;
    const fImg = IMG_RE.test(name); const fAud = !fImg && AUD_RE.test(name);
    const btn = e.target.closest("[data-action]");
    const action = btn ? btn.dataset.action : null;
    if (action && action !== "open") {
      if (action === "fav") { toggleFav(name, row); return; }
      if (action === "rename") { openRename(name); return; }
      if (action === "del") { confirmDeleteFile(list, row, name, f); return; }
      if (action === "save") {
        if (isLocal()) {
          if (window.ReelBridge && ReelBridge.saveToPhone) { ReelBridge.saveToPhone(name); toast("↓ Saqlanmoqda…"); }
          else if (!shareOnDevice(name)) openPlayer(src, name, fAud);
          return;
        }
        const a = document.createElement("a"); a.href = src + "?dl=1"; a.download = name;
        document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000);
        toast("↓ Telefonga saqlanmoqda…"); return;
      }
      if (action === "share") {
        if (isLocal()) { if (!shareOnDevice(name)) toast("✕ Ulab bo'lmadi"); }
        else { try { navigator.share ? navigator.share({ title: name, url: location.origin + src }) : openPlayer(src, name, fAud); } catch { /* cancelled */ } }
        return;
      }
      return;
    }
    if (selectMode) { toggleSelect(name, row); return; }
    if (action === "open") {
      bumpPlay(name);
      if (fImg) { openMediaPreview(name, name); return; }
      openPlayer(src, name, fAud);
      if (state.playNext) armPlayQueueFromShown();
    }
  });

  let sx = 0, sy = 0, swiping = false, srow = null;
  list.addEventListener("touchstart", (e) => {
    if (state.selectMode) return;
    const row = e.target.closest(".file-row"); if (!row || e.target.closest("[data-action]")) return;
    const t = e.changedTouches[0]; sx = t.clientX; sy = t.clientY; swiping = true; srow = row;
  }, { passive: true });
  list.addEventListener("touchmove", (e) => {
    if (!swiping || !srow) return;
    const t = e.changedTouches[0]; const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
      srow.style.transform = `translateX(${Math.max(-96, dx)}px)`;
      srow.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / 240));
    }
  }, { passive: true });
  list.addEventListener("touchend", (e) => {
    if (!swiping || !srow) { swiping = false; return; } swiping = false;
    const t = e.changedTouches[0]; const dx = t.clientX - sx; const row = srow; srow = null;
    row.style.transform = ""; row.style.opacity = "";
    if (dx < -70) { const del = row.querySelector(".file-del"); if (del) del.click(); }
  }, { passive: true });
}

function confirmDeleteFile(list, row, name, f) {
  askConfirm({
    title: "O‘chirilsinmi?",
    name: name,
    meta: fmtBytes(f.size) + " · " + (f.extension || "").toUpperCase() +
      (isLocal()
        ? " — fayl shu telefonning korzinkasiga ko‘chiriladi."
        : " — fayl server korzinkasiga ko‘chiriladi, kompyuterdan qaytarish mumkin."),
    yes: "O‘chirish",
    onYes: async () => {
      const btn = row.querySelector(".file-del");
      if (btn) btn.disabled = true;
      try {
        const r = await api.post("/api/delete", { file: name });
        state.libCache[state.libKind] = null; // invalidate only the kind that changed
        row.remove();
        const left = list.querySelectorAll(".file-row").length;
        $("lib-count").textContent = String(left);
        $("lib-empty").hidden = left > 0;
        offerUndoDelete(name, (r && r.trashed) || "");
        toast("✓ O‘chirildi");
      } catch (ex) {
        toast("✕ " + ex.message);
        if (btn) btn.disabled = false;
      }
    },
  });
}

function paintFiles(list, files) {
  const q = (state.libQuery || "").trim().toLowerCase();
  let shown = q ? files.filter((f) => f.name.toLowerCase().includes(q)) : files.slice();
  const sort = state.libSort || "date";
  const plays = playsMap(); const favs = favSet();
  shown.sort((a, b) =>
    sort === "size" ? b.size - a.size :
    sort === "name" ? a.name.localeCompare(b.name) :
    sort === "plays" ? (plays[b.name] || 0) - (plays[a.name] || 0) || b.modifiedAt - a.modifiedAt :
    sort === "fav" ? (favs.has(b.name) ? 1 : 0) - (favs.has(a.name) ? 1 : 0) || b.modifiedAt - a.modifiedAt :
    b.modifiedAt - a.modifiedAt);
  const sel = state.selected || (state.selected = new Set());
  const selectMode = !!state.selectMode;

  state._shownFiles = shown;
  state._fileMap = new Map(shown.map((f) => [f.name, f]));
  list.textContent = "";
  if (list._thumbIO) { list._thumbIO.disconnect(); list._thumbIO = null; }
  ensureFileDelegation(list);
  list.classList.toggle("select-mode", selectMode);
  list.classList.toggle("grid", !!state.libGrid);
  state._shown = shown.map((f) => f.name);
  $("lib-count").textContent = String(shown.length);
  $("lib-empty").hidden = shown.length > 0;

  const CHUNK = 60;
  let cursor = 0;
  function buildRow(f, idx) {
    const row = document.createElement("div");
    row.className = "file-row";
    row.dataset.name = f.name;
    row.style.setProperty("--i", Math.min(idx, 12));
    if (selectMode && sel.has(f.name)) row.classList.add("is-sel");
    row.innerHTML = fileRowHTML(f, sel, selectMode, plays, favs);
    return row;
  }
  function renderChunk() {
    const frag = document.createDocumentFragment();
    const end = Math.min(cursor + CHUNK, shown.length);
    for (let i = cursor; i < end; i++) frag.appendChild(buildRow(shown[i], i));
    cursor = end;
    list.appendChild(frag);
  }
  function finish() {
    if (list._thumbIO) { list._thumbIO.disconnect(); list._thumbIO = null; }
    if (list._sentinel) { list._sentinel.remove(); list._sentinel = null; }
  }
  renderChunk();
  if (cursor < shown.length && "IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((en) => en.isIntersecting)) return;
      if (list._sentinel) list._sentinel.remove();
      renderChunk();
      if (cursor >= shown.length) { finish(); return; }
      const s2 = document.createElement("div");
      s2.className = "lib-sentinel"; s2.style.height = "1px";
      list.appendChild(s2); io.observe(s2); list._sentinel = s2;
    }, { rootMargin: "600px 0px" });
    list._thumbIO = io;
    const s0 = document.createElement("div");
    s0.className = "lib-sentinel"; s0.style.height = "1px";
    list.appendChild(s0); io.observe(s0); list._sentinel = s0;
  } else if (cursor < shown.length) {
    setTimeout(() => { while (cursor < shown.length) renderChunk(); }, 0);
  }
  refreshThumbs(list);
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
  const order = ["date", "size", "name", "plays", "fav"];
  const labels = { date: "Sana", size: "Hajm", name: "Nom", plays: "Ko'rilgan", fav: "Sevimli" };
  state.libSort = order[(order.indexOf(state.libSort || "date") + 1) % order.length];
  $("lib-sort-label").textContent = labels[state.libSort];
  const kind = state.libKind;
  if (state.libCache[kind]) paintFiles($("file-list"), state.libCache[kind]);
});
$("lib-select").addEventListener("click", () => setSelectMode(!state.selectMode));
if ($("lib-grid")) {
  state.libGrid = store.get("rm.libgrid") === "1";
  $("lib-grid").setAttribute("aria-pressed", String(state.libGrid));
  $("lib-grid").addEventListener("click", () => {
    state.libGrid = !state.libGrid;
    store.set("rm.libgrid", state.libGrid ? "1" : "0");
    $("lib-grid").setAttribute("aria-pressed", String(state.libGrid));
    const kind = state.libKind;
    const list = $("file-list");
    const files = state.libCache[kind];
    if (files) {
      // Animate only small lists - on the A05s, animating hundreds of rows at
      // once stalls the compositor and reads as a freeze.
      const animate = list && files.length <= 60;
      if (list) list.classList.remove("file-list--anim");
      paintFiles(list, files);
      if (animate) {
        list.classList.add("file-list--anim");
        setTimeout(() => list.classList.remove("file-list--anim"), 420);
      }
    }
  });
}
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
if ($("sel-all")) $("sel-all").addEventListener("click", () => {
  const sel = state.selected || (state.selected = new Set());
  const shown = state._shown || [];
  const allOn = shown.length > 0 && shown.every((n) => sel.has(n));
  if (allOn) shown.forEach((n) => sel.delete(n));
  else shown.forEach((n) => sel.add(n));
  const kind = state.libKind;
  if (state.libCache[kind]) paintFiles($("file-list"), state.libCache[kind]);
  updateSelBar();
});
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
      state.libCache[state.libKind] = null; // invalidate only the kind that changed
      setSelectMode(false);
      loadLibrary();
      toast("\u2713 " + ok + " fayl o‘chirildi");
    },
  });
});

async function loadLibrary(retry = 0) {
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
    const prev = state.libCache[kind];
    const same = !!prev && prev.length === files.length &&
      (files.length === 0 ||
        (prev[0].name === files[0].name && prev[0].size === files[0].size &&
         prev[prev.length - 1].name === files[files.length - 1].name &&
         prev[prev.length - 1].modifiedAt === files[files.length - 1].modifiedAt));
    state.libCache[kind] = files;
    if (!same) paintFiles(list, files);
    restoreScroll();
  } catch (ex) {
    clearTimeout(skel);
    if (skelShown) list.textContent = "";
    if (ex && ex.network && engineWarming() && retry < 15) {
      /* Engine still booting (woken by the tab tap a moment ago): retry
         quietly instead of flashing "Aloqa uzildi" right at entry. */
      setTimeout(() => { if (state.libKind === kind) loadLibrary(retry + 1); }, 1800);
      return;
    }
    toast(ex && ex.network && engineWarming() ? "● " + warmingMsg() : "\u2715 " + ex.message);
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
  saveScroll();                 // B7: store the outgoing kind's scroll first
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
if ($("seg-vault")) $("seg-vault").addEventListener("click", () => goLibraryKind("vault"));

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
  // A–B loop: once both points are set, wrap back to A when reaching B (runs per timeupdate)
  if (P.ab && P.ab.b != null && c >= P.ab.b) el.currentTime = P.ab.a;
}
function pSync() {
  const el = P.el; if (!el) return;
  const playing = !el.paused && !el.ended;
  $("c-play").classList.toggle("is-playing", playing);
  $("c-play").setAttribute("aria-label", playing ? "Pauza" : "Ijro");
  $("c-vol").classList.toggle("is-muted", el.muted || el.volume === 0);
  pTime();
  reportVideoState();
  /* lockscreen media session push (throttled; always on play-state change) */
  try {
    const now = performance.now();
    if (window.ReelBridge && ReelBridge.mediaState &&
        (!P._msAt || now - P._msAt > 4000 || P._msPlaying !== playing)) {
      P._msAt = now; P._msPlaying = playing;
      ReelBridge.mediaState(JSON.stringify({
        title: P.name || "Reel", playing,
        pos: Math.round((el.currentTime || 0) * 1000),
        dur: Math.round((el.duration || 0) * 1000),
      }));
    }
  } catch {}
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
  // B10: remember the last speed per file
  if (P.name) {
    try {
      const sp = state._speeds || (state._speeds = (() => { try { return JSON.parse(store.get("rm.speeds") || "{}") || {}; } catch { return {}; } })());
      sp[P.name] = rate; state._speeds = sp; store.set("rm.speeds", JSON.stringify(sp));
    } catch {}
  }
}
// B4: hardware volume keys seek ±5s while the player is open (Java onKeyDown calls this).
window.__volKey = function (d) {
  const el = P.el; if (!el) return;
  try {
    const dur = isFinite(el.duration) ? el.duration : 1e9;
    el.currentTime = Math.max(0, Math.min(dur, (el.currentTime || 0) + d));
    toast((d > 0 ? "+" : "") + d + "s");
  } catch {}
};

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
let docPipCleanup = null;
function docPipActive() {
  if (docPipWin && docPipWin.closed) docPipWin = null;
  return !!docPipWin;
}
/* Put the adopted <video> back where it came from. Synchronous and safe to
   call twice (openPlayer reclaims first, the window's pagehide then no-ops). */
function reclaimVideo() {
  if (docPipCleanup) { try { docPipCleanup(); } catch { /* gone */ } docPipCleanup = null; }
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
      docPipCleanup = () => { events.forEach((e) => v.removeEventListener(e, sync)); };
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

function openMenu() { paintFavMenu(); paintNextMenu(); $("pmenu").hidden = false; $("player-more").setAttribute("aria-expanded", "true"); }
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

function openPlayer(src, name, isAudio, chapters) {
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
  bumpPlay(name);
  const savedPos = posMap()[name];
  if (savedPos > 2) el.addEventListener("loadedmetadata", () => { try { el.currentTime = savedPos; } catch {} }, { once: true });
  // B10: restore the last-used speed for this file (default 1×)
  let spPrev = 1; try { spPrev = (JSON.parse(store.get("rm.speeds") || "{}") || {})[name] || 1; } catch {}
  setSpeed(spPrev);
  // B6/B4: tell the shell a player is open (back → PiP, volume keys → seek)
  window.__playerOpen = true;
  try { if (window.ReelBridge && ReelBridge.setPlayerOpen) ReelBridge.setPlayerOpen(true); } catch {}
  // B10: auto-landscape for clearly-widescreen video (respects user having rotated)
  if (!isAudio) el.addEventListener("loadedmetadata", () => {
    try {
      if (state._userRotated) return;
      const vw = el.videoWidth || 0, vh = el.videoHeight || 0;
      if (vw > vh * 1.2 && window.ReelBridge && ReelBridge.setLandscape) ReelBridge.setLandscape(true);
    } catch {}
  }, { once: true });
  paintFavMenu();
  renderChapters(chapters || state._pendChapters || []);
  state._pendChapters = null;
  state._playTok = (state._playTok || 0) + 1;
  const qtok = state._playTok;
  el.addEventListener("ended", () => {
    if (qtok !== state._playTok || P.ab) return;
    if (state.playQueue && state.playIdx + 1 < state.playQueue.length) {
      state.playIdx++;
      const f = state.playQueue[state.playIdx];
      openPlayer("/media/" + encodeURIComponent(f), f, /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(f));
    }
  });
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
    window.__playerOpen = false;
    try { if (window.ReelBridge && ReelBridge.setPlayerOpen) ReelBridge.setPlayerOpen(false); } catch {}
    try { if (window.ReelBridge && ReelBridge.setLandscape) ReelBridge.setLandscape(false); } catch {}
    return;
  }
  closeDocPip();
  savePos();
  clearSleep();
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
  window.__playerOpen = false;
  try { if (window.ReelBridge && ReelBridge.setPlayerOpen) ReelBridge.setPlayerOpen(false); } catch {}
  try { if (window.ReelBridge && ReelBridge.setLandscape) ReelBridge.setLandscape(false); } catch {}
  state._userRotated = false;
  if (lastFocus && lastFocus.focus) lastFocus.focus();
  try { renderContinue(); } catch {}
}
$("player-close").addEventListener("click", closePlayer);
// B6: back -> PiP. Hide the sheet, keep the video alive in the shell PiP window,
// land the user on the Library tab. Mirrors the docPip close path.
window.__playerToPip = function () {
  if (!P.el) return;
  savePos();
  P.pipOnly = true;
  window.__playerOpen = false;
  try { if (window.ReelBridge && ReelBridge.setPlayerOpen) ReelBridge.setPlayerOpen(false); } catch {}
  closeMenu();
  $("player").hidden = true;
  $("sheet-scrim").hidden = true;
  document.querySelector("main").inert = false;
  document.querySelector(".tabs").inert = false;
  goTab("library");
};
document.addEventListener("visibilitychange", () => { if (document.hidden) savePos(); });
$("c-play").addEventListener("click", pToggle);
/* tap the picture itself to play/pause (YouTube-style); the control bar and the
   overflow menu opt out, and an open menu swallows the tap so a long-press that
   raised it does not also flip playback */
$("stage").addEventListener("click", (e) => {
  if (window.__suppressTap) { window.__suppressTap = false; return; }
  if (!$("pmenu").hidden) return;
  if (e.target.closest(".ctrl") ||
      e.target.closest(".pmenu") || $("player-fallback").classList.contains("on")) return;
  pToggle();
});
/* stage gestures: double-tap sides seek ±10s; vertical swipe on the left
   half = screen brightness, right half = system volume (native bridge). */
let gT0 = 0, gX = 0, gY = 0, gMode = null, gBase = 0, lastTap = 0, lastTapRight = false;
$("stage").addEventListener("touchstart", (e) => {
  if (e.target.closest(".ctrl") || e.target.closest(".pmenu")) return;
  const t = e.changedTouches[0]; if (!t) return;
  gT0 = performance.now(); gX = t.clientX; gY = t.clientY; gMode = null;
}, { passive: true });
$("stage").addEventListener("touchmove", (e) => {
  if (e.target.closest(".ctrl") || e.target.closest(".pmenu")) return;
  const t = e.changedTouches[0]; if (!t) return;
  const dx = t.clientX - gX, dy = t.clientY - gY;
  if (!gMode && Math.abs(dy) > 55 && Math.abs(dy) > Math.abs(dx)) {
    const w = window.innerWidth || 1;
    gMode = (gX < w / 2) ? "bright" : "vol";
    gBase = gMode === "vol" ? (state.sysVol ?? 0.7) : (state.sysBright ?? 0.5);
  }
  if (gMode) {
    e.preventDefault();
    const v = Math.max(0, Math.min(1, gBase + (gY - t.clientY) / 280));
    try {
      if (gMode === "vol") { state.sysVol = v; if (window.ReelBridge && ReelBridge.setVolume) ReelBridge.setVolume(v); }
      else { state.sysBright = v; if (window.ReelBridge && ReelBridge.setBrightness) ReelBridge.setBrightness(v); }
    } catch {}
  }
}, { passive: false });
$("stage").addEventListener("touchend", () => {
  const wasSwipe = !!gMode;
  gMode = null;
  if (wasSwipe) { window.__suppressTap = true; setTimeout(() => { window.__suppressTap = false; }, 450); return; }
  if (performance.now() - gT0 > 280) return;
  const w = window.innerWidth || 1;
  const right = gX > w / 2;
  const now = performance.now();
  if (now - lastTap < 320 && right === lastTapRight && P.el) {
    try { P.el.currentTime = Math.max(0, (P.el.currentTime || 0) + (right ? 10 : -10)); } catch {}
    window.__suppressTap = true;
    setTimeout(() => { window.__suppressTap = false; }, 450);
    lastTap = 0;
  } else { lastTap = now; lastTapRight = right; }
}, { passive: true });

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

/* ---------- v4.46 player extras: favorite + sleep timer ---------- */
let sleepTimer = null;
function clearSleep() {
  if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null; }
  state.sleepMin = 0;
  const l = $("pm-sleep-label"); if (l) l.textContent = "Uyqu taymeri: o‘chiq";
}
function paintFavMenu() {
  const b = $("pm-fav"); if (!b) return;
  const on = !!(P.name && favSet().has(P.name));
  b.setAttribute("aria-pressed", String(on));
  const sp = b.querySelector("span");
  if (sp) sp.textContent = on ? "Sevimlilarda ✓" : "Sevimlilarga qo‘shish";
}
if ($("pm-fav")) $("pm-fav").addEventListener("click", () => {
  if (P.name) {
    toggleFav(P.name, null);
    const kind = state.libKind;
    if (state.libCache[kind]) paintFiles($("file-list"), state.libCache[kind]);
  }
  closeMenu();
});
// B3: play-next from the current library order (respects search/sort). The existing
// ended-handler advances state.playQueue; we just populate it.
function paintNextMenu() {
  const b = $("pm-next"); if (!b) return;
  const on = !!state.playNext;
  b.setAttribute("aria-pressed", String(on));
  const l = $("pm-next-label");
  if (l) l.textContent = on ? "Ketma-ket ijro: yoniq" : "Ketma-ket ijro: o‘chiq";
}
function armPlayQueueFromShown() {
  const order = (state._shown && state._shown.length) ? state._shown : null;
  if (!order || !P.name) return;
  const i = order.indexOf(P.name);
  if (i < 0) return;
  state.playQueue = order.slice(i);
  state.playIdx = 0;
}
if ($("pm-next")) $("pm-next").addEventListener("click", () => {
  state.playNext = !state.playNext;
  try { store.set("rm.playnext", state.playNext ? "1" : "0"); } catch {}
  if (state.playNext) armPlayQueueFromShown(); else { state.playQueue = null; state.playIdx = 0; }
  paintNextMenu();
  toast(state.playNext ? "✓ Ketma-ket ijro yoqildi" : "○ Ketma-ket ijro o‘chdi");
});

if ($("pm-sleep")) $("pm-sleep").addEventListener("click", () => {
  const opts = [0, 15, 30, 60];
  const next = opts[(opts.indexOf(state.sleepMin || 0) + 1) % opts.length];
  state.sleepMin = next;
  if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null; }
  const l = $("pm-sleep-label");
  if (l) l.textContent = next ? ("Uyqu taymeri: " + next + " daq") : "Uyqu taymeri: o‘chiq";
  if (next) {
    sleepTimer = setTimeout(() => {
      try { if (P.el) P.el.pause(); } catch {}
      toast("● Uyqu taymeri — video to'xtadi");
      clearSleep();
    }, next * 60000);
    toast("● Uyqu taymeri: " + next + " daq");
  }
  closeMenu();
});

window.__mediaCmd = (cmd) => {
  const el = P.el; if (!el) return;
  try {
    if (cmd === "play") el.play().catch(() => {});
    else if (cmd === "pause") el.pause();
    else if (cmd.startsWith("seek:")) {
      const ms = Number(cmd.slice(5));
      if (isFinite(ms)) el.currentTime = ms / 1000;
    }
  } catch {}
};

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
  toast("● GIF yasilmoqda (eng qiziqarli joy)…");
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
/* ---------- v4.46.3 (unreleased): open-with imported files ---------- */
async function openImportedFile(name, kind) {
  wakeEngine();
  await waitEngineReady(20000);
  const src = "/media/" + encodeURIComponent(name);
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(src, { headers: { Range: "bytes=0-0" } });
      if (r.ok || r.status === 206) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (kind === "image") openMediaPreview(name, name);
  else if (kind === "text") openTextPreview(name);
  else openPlayer(src, name, /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(name));
}
async function openTextPreview(name) {
  try {
    const r = await fetch("/media/" + encodeURIComponent(name));
    const t = await r.text();
    $("text-title").textContent = name;
    $("text-body").textContent = t.slice(0, 200000);
    $("text-sheet").hidden = false;
    $("sheet-scrim").hidden = false;
  } catch { toast("✕ Matn ochilmadi"); }
}
function closeTextSheet() {
  $("text-sheet").hidden = true;
  if ($("player").hidden) $("sheet-scrim").hidden = true;
}
if ($("text-close")) $("text-close").addEventListener("click", closeTextSheet);

function openMediaPreview(name, title) {
  bumpPlay(name);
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
let seekTipTimer = 0;
let _seekSeq = 0;
function showSeekTip(clientX) {
  const tip = $("seek-tip"); const el = P.el;
  if (!tip) return;
  if (!el || P.isAudio || !isFinite(el.duration) || el.duration <= 0) { tip.hidden = true; return; }
  const r = seek.getBoundingClientRect();
  if (!r.width) return;
  const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  tip.hidden = false;
  tip.style.left = Math.max(80, Math.min(r.width - 80, f * r.width)) + "px";
  const now = performance.now();
  if (now - seekTipTimer < 300) return;   // A3: 300ms debounce (was 220)
  seekTipTimer = now;
  const t = Math.floor(f * el.duration);
  const seq = ++_seekSeq;                 // drop stale responses while scrubbing
  fetch("/api/previewframe?file=" + encodeURIComponent(P.name || "") + "&t=" + t)
    .then((r) => r.ok ? r.blob() : null)
    .then((b) => {
      if (b && !tip.hidden && seq === _seekSeq) {
        const u = URL.createObjectURL(b);
        const old = tip.src;
        tip.src = u;
        if (old && old.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(old), 1200);
      }
    })
    .catch(() => {});
}
function hideSeekTip() { const tip = $("seek-tip"); if (tip) tip.hidden = true; }
seek.addEventListener("pointerdown", (e) => {
  P.scrubbing = true; seek.classList.add("drag"); seek.setPointerCapture(e.pointerId); pSeekTo(e.clientX); showSeekTip(e.clientX);
});
seek.addEventListener("pointermove", (e) => {
  showSeekTip(e.clientX);
  if (P.scrubbing) pSeekTo(e.clientX);
});
["pointerup", "pointercancel"].forEach((ev) => seek.addEventListener(ev, () => {
  P.scrubbing = false; seek.classList.remove("drag"); hideSeekTip();
}));
seek.addEventListener("pointerleave", hideSeekTip);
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
let lpTimer = 0, hold2xTimer = 0, hold2xOn = false, preRate = 1;
function engage2x() {
  if (!P.el || P.isAudio || gMode) return;
  clearTimeout(lpTimer);                 // 2× wins over the long-press menu
  preRate = P.el.playbackRate || 1;
  try { P.el.playbackRate = 2; } catch {}
  hold2xOn = true;
  toast("2× tez — qo'yib yuboring");
}
function release2x() {
  if (!hold2xOn) return;
  hold2xOn = false;
  try { if (P.el) P.el.playbackRate = preRate; } catch {}
}
$("stage").addEventListener("touchstart", (e) => {
  if (e.target.closest(".ctrl") || e.target.closest(".pmenu")) return;
  lpTimer = setTimeout(openMenu, 520);
  clearTimeout(hold2xTimer);
  hold2xTimer = setTimeout(engage2x, 250);
}, { passive: true });
["touchend", "touchcancel"].forEach((ev) =>
  $("stage").addEventListener(ev, () => { clearTimeout(lpTimer); clearTimeout(hold2xTimer); release2x(); }, { passive: true }));
$("stage").addEventListener("touchmove", () => { clearTimeout(lpTimer); clearTimeout(hold2xTimer); }, { passive: true });

$("sheet-scrim").addEventListener("click", () => {
  if (!$("confirm-sheet").hidden) closeConfirm();
  else if (!$("search-sheet").hidden) closeSearch();
  else if (!$("media-sheet").hidden) closeMediaPreview();
  else if (!$("text-sheet").hidden) closeTextSheet();
  else if (!$("rename-sheet").hidden) closeRename();
  else if (!$("vopt-sheet").hidden) closeVOptions();
  else if (!$("preset-sheet").hidden) closePicker();
  else if ($("eparam-sheet") && !$("eparam-sheet").hidden) { $("eparam-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if ($("efile-sheet") && !$("efile-sheet").hidden) { $("efile-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if ($("playlist-sheet") && !$("playlist-sheet").hidden) closeSheetEl($("playlist-sheet"));
  else if ($("history-sheet") && !$("history-sheet").hidden) closeSheetEl($("history-sheet"));
  else if ($("cap-sheet") && !$("cap-sheet").hidden) closeCap();
  else closePlayer();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("pmenu").hidden) closeMenu();
  else if (!$("confirm-sheet").hidden) closeConfirm();
  else if (!$("media-sheet").hidden) closeMediaPreview();
  else if (!$("text-sheet").hidden) closeTextSheet();
  else if (!$("rename-sheet").hidden) closeRename();
  else if (!$("vopt-sheet").hidden) closeVOptions();
  else if (!$("preset-sheet").hidden) closePicker();
  else if ($("eparam-sheet") && !$("eparam-sheet").hidden) { $("eparam-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if ($("efile-sheet") && !$("efile-sheet").hidden) { $("efile-sheet").hidden = true; $("sheet-scrim").hidden = true; }
  else if ($("playlist-sheet") && !$("playlist-sheet").hidden) closeSheetEl($("playlist-sheet"));
  else if ($("history-sheet") && !$("history-sheet").hidden) closeSheetEl($("history-sheet"));
  else if ($("cap-sheet") && !$("cap-sheet").hidden) closeCap();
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
  if (state.lastMedia) openPlayer(state.lastMedia.src, state.lastMedia.name, state.lastMedia.isAudio, state.lastMedia.chapters);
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
/* The embedded Python engine needs ~10-15s to boot after an install/update. While
   /api/init has not answered yet, engine-backed actions should say "warming up"
   instead of a scary error — the UI itself is already interactive. */
function engineWarming() { return !initCache; }
function warmingMsg() { return "Dvigatel hali tayyorlanmoqda — bir necha soniyadan keyin qayta urinib ko'ring"; }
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
    if (r.ok) toast(r.alreadyLatest ? "✓ Dvigatel allaqachon eng yangi" : (r.to ? ("✓ Dvigatel " + r.to + " ga yangilandi") : "✓ Dvigatel yangilandi"));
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

/* ---------- in-app "update available" card over home (auto path) ---------- */
let pendingUpdate = null;
let updDragged = false;
window.showUpdatePopup = function (info) {
  if (!info || !info.version) return;
  pendingUpdate = info;
  const pop = $("upd-pop"); if (!pop) return;
  $("upd-pop-title").textContent = "Yangi versiya " + info.version;
  const ready = !!info.ready;
  $("upd-pop-sub").textContent = ready
    ? "Tayyor — o'rnatish oynasini oching"
    : "Reel Mobile'ni bir bosishda yangilang";
  const go = $("upd-pop-go"); if (go) go.textContent = ready ? "O'rnatish" : "Yangilash";
  $("upd-pop-hours").hidden = true;
  if (!updDragged) { pop.style.left = ""; pop.style.top = ""; pop.style.right = ""; pop.style.bottom = ""; pop.style.transform = ""; }
  pop.hidden = false;
  pop.classList.remove("in"); void pop.offsetWidth; pop.classList.add("in");
};
if ($("upd-pop-go")) $("upd-pop-go").addEventListener("click", () => {
  if (!pendingUpdate || !window.ReelBridge || !ReelBridge.downloadUpdate) return;
  $("upd-pop").hidden = true;
  const ready = !!pendingUpdate.ready;
  ReelBridge.downloadUpdate(pendingUpdate.url, pendingUpdate.version, pendingUpdate.sha256 || "");
  // If the APK is already downloaded (installer was dismissed earlier), jump the
  // progress page straight to 100% instead of flashing 0%.
  openUpdatePage(ready
    ? { state: "done", pct: 100, version: pendingUpdate.version }
    : { state: "downloading", pct: 0, version: pendingUpdate.version });
  startUpdatePolling();
});
if ($("upd-pop-later")) $("upd-pop-later").addEventListener("click", () => {
  const box = $("upd-pop-hours");
  if (!box) {
    if (window.ReelBridge && ReelBridge.updateLater) { try { ReelBridge.updateLater("12"); } catch (e) {} }
    $("upd-pop").hidden = true;
    return;
  }
  box.hidden = !box.hidden;   // reveal the hours input; OK commits it
  if (!box.hidden) { const n = $("upd-pop-hnum"); if (n) n.focus(); }
});
if ($("upd-pop-hok")) $("upd-pop-hok").addEventListener("click", () => {
  const n = $("upd-pop-hnum");
  let h = n ? parseInt(n.value, 10) : 3;
  if (!h || h < 1) h = 1; if (h > 720) h = 720;
  if (window.ReelBridge && ReelBridge.updateLater) { try { ReelBridge.updateLater(String(h)); } catch (e) {} }
  $("upd-pop").hidden = true;
  toast("● " + h + " soatdan keyin eslataman");
});
if ($("upd-pop-x")) $("upd-pop-x").addEventListener("click", () => { $("upd-pop").hidden = true; });

// drag the card anywhere out of the way (except on its controls)
(function () {
  const pop = $("upd-pop"); if (!pop) return;
  let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
  pop.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, input")) return;
    const r = pop.getBoundingClientRect();
    pop.style.transform = "none";
    pop.style.left = r.left + "px"; pop.style.top = r.top + "px";
    pop.style.right = "auto"; pop.style.bottom = "auto";
    sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top; dragging = true;
    try { pop.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  pop.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    updDragged = true;
    let nx = ox + (e.clientX - sx), ny = oy + (e.clientY - sy);
    const w = pop.offsetWidth, h = pop.offsetHeight;
    nx = Math.max(6, Math.min(window.innerWidth - w - 6, nx));
    ny = Math.max(6, Math.min(window.innerHeight - h - 6, ny));
    pop.style.left = nx + "px"; pop.style.top = ny + "px";
  });
  const end = (e) => { if (!dragging) return; dragging = false; try { pop.releasePointerCapture(e.pointerId); } catch { /* ignore */ } };
  pop.addEventListener("pointerup", end);
  pop.addEventListener("pointercancel", end);
})();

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
    $("update-page-title").textContent = "Yuklab bo'lmadi";
    err.hidden = false; err.textContent = st.error || "";
    retry.hidden = false;
  } else if (st.state === "done") {
    $("update-page-title").textContent = "Tayyor";
    $("up-pct").textContent = "100%";
    $("up-sub").textContent = "O'rnatish oynasi ochilmoqda…";
    err.hidden = true; retry.hidden = true;
  } else {
    $("update-page-title").textContent = "Yangilanish yuklanmoqda";
    err.hidden = true; retry.hidden = true;
  }
}
function startUpdatePolling() {
  if (updatePollTimer) clearTimeout(updatePollTimer);
  let idleTries = 0;
  const tick = () => {
    const st = readUpdateStatus();
    if (st && st.state === "done") { paintUpdate(st); setTimeout(closeUpdatePage, 1200); return; }
    if (st && st.state === "error") { paintUpdate(st); return; }   // leave page up with retry
    if (st && st.state === "downloading") { idleTries = 0; paintUpdate(st); updatePollTimer = setTimeout(tick, 400); return; }
    /* null or "idle": the download worker may not have flipped updateState yet.
       Closing here was the bug — the progress page flashed open then vanished, so
       "Yangilash" looked dead. Give it a few seconds of grace before closing. */
    if (st) paintUpdate(st);
    if (++idleTries <= 15) { updatePollTimer = setTimeout(tick, 300); return; }
    closeUpdatePage();
  };
  updatePollTimer = setTimeout(tick, 250);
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
    const fix = $("ffmpeg-fix");
    if (fix) fix.hidden = !!f.available;
    if (!f.available && $("engine-detail")) {
      const why = f.exception || f.stderr || ("returncode " + f.returncode);
      $("engine-detail").textContent = "ffmpeg ishlamayapti: " + String(why).slice(0, 160)
        + "  [yo'l: " + (f.path || "?") + "]";
    }
  } catch { /* ignore */ }
}
if ($("ffmpeg-fix")) $("ffmpeg-fix").addEventListener("click", () => {
  const b = $("ffmpeg-fix"); b.disabled = true; b.textContent = "Tiklanmoqda…";
  try { if (window.ReelBridge && ReelBridge.reextractLibs) ReelBridge.reextractLibs(); }
  catch { b.disabled = false; b.textContent = "ffmpeg’ni tiklash"; }
});
window.__ffmpegReextract = function (ok) {
  const b = $("ffmpeg-fix");
  if (b) { b.disabled = false; b.textContent = "ffmpeg’ni tiklash"; }
  toast(ok ? "✓ Kutubxonalar tiklandi" : "✕ Tiklab bo'lmadi — qayta urinib ko'ring");
  loadEngineInfo();
};
if ($("engine-update-2")) $("engine-update-2").addEventListener("click", async () => {
  const b = $("engine-update-2"); b.disabled = true;
  toast("↓ Dvigatel yangilanmoqda…");
  try {
    const r = await api.post("/api/engine/update", {});
    if (r.ok) {
      if (r.alreadyLatest) toast("✓ Dvigatel allaqachon eng yangi");
      else toast("✓ Dvigatel " + (r.to || r.latest || "") + " ga yangilandi");
      loadEngineInfo();
    } else toast("✕ " + (r.error || "yangilanmadi"));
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
  toast("↓ Whisper transkripsiya qilmoqda… (bir daqiqa)");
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

/* ---------- v4.46 settings extras: storage, switches, profiles, backup ---------- */
function wireSwitch(id, key, onChange) {
  const el = $(id); if (!el) return;
  const paint = () => el.setAttribute("aria-checked", String(store.get(key) === "1"));
  paint();
  el.addEventListener("click", () => {
    const on = store.get(key) !== "1";
    store.set(key, on ? "1" : "0");
    paint();
    buzz(8);
    if (onChange) onChange(on);
  });
}
wireSwitch("sw-autogallery", "rm.autogallery");
wireSwitch("sw-wifionly", "rm.wifionly");
wireSwitch("sw-accentauto", "rm.accentauto", (on) => { if (!on) applyAccent(store.get("rm.accent") || "default"); });

if ($("frag-chips")) {
  const paintFrag = () => {
    const cur = store.get("rm.fragments") || "4";
    document.querySelectorAll("#frag-chips .brate").forEach((b) => b.classList.toggle("is-on", b.dataset.frag === cur));
  };
  paintFrag();
  document.querySelectorAll("#frag-chips .brate").forEach((b) => b.addEventListener("click", () => {
    store.set("rm.fragments", b.dataset.frag);
    paintFrag();
    toast("● Fragmentlar: " + b.dataset.frag);
  }));
}
if ($("fn-template")) {
  $("fn-template").value = store.get("rm.fnTemplate") || "";
  const markFnTpl = () => {
    const v = ($("fn-template").value || "").trim();
    document.querySelectorAll(".fn-tpl").forEach((b) => b.classList.toggle("is-on", b.dataset.tpl === v));
  };
  $("fn-template").addEventListener("input", (e) => { store.set("rm.fnTemplate", e.target.value.trim()); markFnTpl(); });
  document.querySelectorAll(".fn-tpl").forEach((b) => b.addEventListener("click", () => {
    $("fn-template").value = b.dataset.tpl;
    store.set("rm.fnTemplate", b.dataset.tpl);
    markFnTpl();
    toast("● Shablon saqlandi");
  }));
  markFnTpl();
}

function paintIgProfile() {
  const p = store.get("rm.igprofile") || "1";
  if ($("igp-1")) $("igp-1").setAttribute("aria-pressed", String(p === "1"));
  if ($("igp-2")) $("igp-2").setAttribute("aria-pressed", String(p === "2"));
}
function setIgProfile(p) {
  store.set("rm.igprofile", p);
  paintIgProfile();
  const file = p === "2" ? "cookies2.txt" : "cookies.txt";
  try { if (window.ReelBridge && ReelBridge.setIgProfile) ReelBridge.setIgProfile(file); } catch {}
  api.post("/api/auth/profile", { profile: p }).catch(() => {});
  refreshIgStatus();
  toast("● Instagram profili: " + p);
}
if ($("igp-1")) $("igp-1").addEventListener("click", () => setIgProfile("1"));
if ($("igp-2")) $("igp-2").addEventListener("click", () => setIgProfile("2"));
paintIgProfile();

async function loadStorage() {
  const d = $("storage-detail"); if (!d) return;
  try {
    const r = await api.get("/api/storage");
    d.textContent = `Yuklamalar ${fmtBytes(r.downloads || 0)} · Korzina ${fmtBytes(r.trash || 0)} · Vaqtincha ${fmtBytes(r.partials || 0)}`;
    const t = $("storage-total");
    if (t) t.textContent = fmtBytes((r.downloads || 0) + (r.trash || 0));
  } catch { d.textContent = "Server hali tayyor emas — keyinroq yangilang."; }
}
if ($("storage-refresh")) $("storage-refresh").addEventListener("click", loadStorage);
if ($("trash-auto")) {
  const paintTA = () => {
    const d = Number(store.get("rm.trashauto") || 0);
    $("trash-auto").textContent = "Avto-tozalash: " + (d ? d + " kundan eski" : "o'chiq");
  };
  paintTA();
  $("trash-auto").addEventListener("click", () => {
    const cur = Number(store.get("rm.trashauto") || 0);
    const next = [0, 7, 30][([0, 7, 30].indexOf(cur) + 1) % 3];
    store.set("rm.trashauto", String(next));
    paintTA();
    toast(next ? "● Korzina avtomatik: " + next + " kundan eski tozalanadi" : "● Avto-tozalash o‘chiq");
  });
}
if ($("trash-clear")) $("trash-clear").addEventListener("click", async () => {
  const b = $("trash-clear");
  if (!b.dataset.armed) {
    b.dataset.armed = "1";
    b.textContent = "Ishonchli — yana bosing";
    setTimeout(() => { delete b.dataset.armed; b.textContent = "Korzinani bo‘shatish"; }, 4000);
    return;
  }
  delete b.dataset.armed;
  b.textContent = "Korzinani bo‘shatish";
  try {
    const r = await api.post("/api/trash/clear", { days: 0 });
    toast(r.removed ? `✓ ${r.removed} fayl o‘chirildi · ${fmtBytes(r.freed || 0)} bo‘shadi` : "● Korzina allaqachon bo‘sh");
    loadStorage();
    loadLibrary();
  } catch (ex) { toast("✕ " + ex.message); }
});
if ($("dedup-hash")) $("dedup-hash").addEventListener("click", async () => {
  try {
    toast("● Xeshlar hisoblanmoqda…");
    const r = await api.post("/api/dedupscan", { apply: false });
    const groups = r.groups || [];
    if (!groups.length) { toast("● Haqiqiy dublikat topilmadi"); return; }
    const extra = groups.reduce((a, g) => a + Math.max(0, g.files.length - 1), 0);
    askConfirm({
      title: "Xesh bilan dublikatlar",
      name: groups.length + " guruh topildi",
      meta: `Eng yangi nusxa qoladi, ${extra} ta ortiqcha fayl korzinaga ko‘chiriladi.`,
      yes: "Tozalash",
      onYes: async () => {
        try {
          const rr = await api.post("/api/dedupscan", { apply: true });
          toast(`✓ ${rr.removed || 0} fayl o‘chirildi · ${fmtBytes(rr.freed || 0)} bo‘shadi`);
          state.libCache = {};
          loadStorage();
          loadLibrary();
        } catch (ex) { toast("✕ " + ex.message); }
      },
    });
  } catch (ex) { toast("✕ " + ex.message); }
});

function maybeWakeClipboard() {
  try {
    const t = (window.ReelBridge && ReelBridge.getClipboard) ? ReelBridge.getClipboard() : "";
    if (t && /https?:\/\/\S+/.test(t)) wakeEngine();
  } catch {}
}
async function trashAutoPrune() {
  try {
    const days = Number(store.get("rm.trashauto") || 0);
    if (!days) return;
    const today = new Date().toISOString().slice(0, 10);
    if (store.get("rm.trashprune") === today) return;
    const r = await api.post("/api/trash/clear", { days });
    store.set("rm.trashprune", today);
    if (r && r.removed) toast(`● Korzina tozalandi: ${r.removed} fayl`);
  } catch {}
}

if ($("backup-export")) $("backup-export").addEventListener("click", () => {
  const data = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith("rm.")) { try { data[k] = localStorage.getItem(k); } catch {} }
  }
  const blob = new Blob([JSON.stringify({ app: "reel-backup", ver: 1, data }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "reel-backup.json";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast("✓ Zaxira saqlandi");
});
if ($("backup-import")) $("backup-import").addEventListener("click", () => { const f = $("backup-file"); if (f) f.click(); });
if ($("backup-file")) $("backup-file").addEventListener("change", async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    const data = (j && j.data) || {};
    let n = 0;
    for (const k of Object.keys(data)) {
      if (k.startsWith("rm.")) { try { localStorage.setItem(k, String(data[k])); n++; } catch {} }
    }
    toast("✓ Import qilindi (" + n + " sozlama) — qayta yuklanmoqda");
    setTimeout(() => location.reload(), 700);
  } catch { toast("✕ Fayl o'qilmadi"); }
  e.target.value = "";
});
if ($("diag-copy")) $("diag-copy").addEventListener("click", async () => {
  let ver = "?";
  try { if (window.ReelBridge && ReelBridge.version) ver = ReelBridge.version(); } catch {}
  const info = {
    app: ver, engineWarming: engineWarming(), local: isLocal(),
    ua: navigator.userAgent.slice(0, 120),
    disk: (initCache && initCache.disk) || null,
    time: new Date().toISOString(),
  };
  const text = JSON.stringify(info, null, 2);
  try { await navigator.clipboard.writeText(text); toast("✓ Diag ma'lumot nusxalandi"); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); toast("✓ Diag ma'lumot nusxalandi"); } catch { toast("✕ Nusxalab bo'lmadi"); }
    ta.remove();
  }
});

/* ---------- v4.46.3 (unreleased): PIN lock, vault, night downloads, import, playlists, bgm/burnsub ---------- */
async function sha256Hex(txt) {
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("reel:" + txt));
    return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
  } catch {
    let h = 5381;
    for (let i = 0; i < txt.length; i++) h = ((h << 5) + h + txt.charCodeAt(i)) >>> 0;
    return "djb2:" + h;
  }
}
var unlockResolve = null;
async function ensureUnlocked() {
  if (!store.get("rm.pinHash")) return;
  const scr = $("lock-screen");
  if (!scr) return;
  scr.hidden = false;
  return new Promise((res) => { unlockResolve = res; });
}
function paintVaultSeg() {
  const b = $("seg-vault"); if (!b) return;
  b.hidden = !(store.get("rm.pinHash") && state.vaultOpen);
}
async function tryUnlock() {
  const inp = $("lock-pin");
  const v = inp ? inp.value.trim() : "";
  if (!v) return;
  if (await sha256Hex(v) === store.get("rm.pinHash")) {
    $("lock-screen").hidden = true;
    state.vaultOpen = true;
    paintVaultSeg();
    if (unlockResolve) { const r = unlockResolve; unlockResolve = null; r(); }
  } else {
    toast("✕ PIN noto‘g‘ri");
    if (inp) inp.value = "";
  }
}
if ($("lock-go")) $("lock-go").addEventListener("click", tryUnlock);
if ($("lock-pin")) $("lock-pin").addEventListener("keydown", (e) => { if (e.key === "Enter") tryUnlock(); });
function paintPinClear() { const b = $("pin-clear"); if (b) b.hidden = !store.get("rm.pinHash"); }
if ($("pin-set")) $("pin-set").addEventListener("click", async () => {
  const v = $("pin-new").value.trim();
  if (!/^\d{4,6}$/.test(v)) { toast("✕ PIN 4-6 raqam bo‘lishi kerak"); return; }
  store.set("rm.pinHash", await sha256Hex(v));
  state.vaultOpen = true;
  paintVaultSeg();
  $("pin-new").value = "";
  paintPinClear();
  toast("✓ PIN o'rnatildi");
});
if ($("pin-clear")) $("pin-clear").addEventListener("click", () => {
  store.remove("rm.pinHash");
  state.vaultOpen = false;
  paintPinClear();
  paintVaultSeg();
  toast("● PIN o‘chirildi");
});
paintPinClear();

if ($("sel-vault")) $("sel-vault").addEventListener("click", async () => {
  if (!store.get("rm.pinHash")) { toast("● Avval Sozlamalarda PIN o‘rnating"); return; }
  const names = state.selected ? [...state.selected] : [];
  if (!names.length) return;
  let ok = 0;
  for (const nm of names) { try { const r = await api.post("/api/vault", { file: nm, to: true }); if (r.ok) ok++; } catch {} }
  setSelectMode(false);
  loadLibrary();
  toast(`✓ ${ok} fayl yashirindi`);
});
if ($("sel-unvault")) $("sel-unvault").addEventListener("click", async () => {
  const names = state.selected ? [...state.selected] : [];
  if (!names.length) return;
  let ok = 0;
  for (const nm of names) { try { const r = await api.post("/api/vault", { file: nm, to: false }); if (r.ok) ok++; } catch {} }
  setSelectMode(false);
  loadLibrary();
  toast(`✓ ${ok} fayl chiqarildi`);
});

wireSwitch("sw-night", "rm.nighton");
// B8: one-hand mode (sizes only, no layout/color change)
wireSwitch("sw-onehand", "rm.onehand", (on) => applyOneHand(on));
// B9: voice input for home + library search
wireVoice("home-voice", "home");
wireVoice("lib-voice", "lib");
// B1: paint the continue row once on load (localStorage-only, no engine needed)
renderContinue();
if ($("night-start")) {
  $("night-start").value = store.get("rm.nightstart") || "02:00";
  $("night-end").value = store.get("rm.nightend") || "06:00";
  $("night-start").addEventListener("change", (e) => store.set("rm.nightstart", e.target.value));
  $("night-end").addEventListener("change", (e) => store.set("rm.nightend", e.target.value));
}

if ($("lib-import")) $("lib-import").addEventListener("click", () => {
  try {
    if (window.ReelBridge && ReelBridge.importFiles) ReelBridge.importFiles();
    else toast("✕ Faqat ilovada ishlaydi");
  } catch { toast("✕ Import ochilmadi"); }
});
window.__onImported = (n) => {
  state.libCache = {};
  loadLibrary();
  toast(n > 0 ? `✓ ${n} fayl import qilindi` : "● Fayl tanlanmadi");
};

function myPlaylists() {
  try { const o = JSON.parse(store.get("rm.myplaylists") || "{}"); return (o && typeof o === "object") ? o : {}; } catch { return {}; }
}
function saveMyPlaylists(o) { try { store.set("rm.myplaylists", JSON.stringify(o)); } catch {} }
let myplMode = "manage";
function renderMyPl() {
  const list = $("mypl-list"); if (!list) return;
  const pls = myPlaylists();
  const names = Object.keys(pls);
  list.textContent = "";
  if (!names.length) { list.textContent = "Playlistlar yo'q"; return; }
  for (const name of names) {
    const row = document.createElement("div");
    row.className = "hist-row";
    row.innerHTML = `<div class="hist-meta"><b>${esc(name)}</b><small>${pls[name].length} fayl</small></div>`;
    if (myplMode === "add") {
      const b = document.createElement("button");
      b.type = "button"; b.className = "btn btn--secondary btn--mini hist-retry"; b.textContent = "Qo'shish";
      b.addEventListener("click", () => {
        const cur = myPlaylists(); const arr = cur[name] || [];
        for (const fn of (state.selected || [])) if (!arr.includes(fn)) arr.push(fn);
        cur[name] = arr; saveMyPlaylists(cur);
        closeSheetEl($("mypl-sheet"));
        setSelectMode(false);
        toast("✓ Playlistga qo'shildi: " + name);
      });
      row.appendChild(b);
    } else {
      const play = document.createElement("button");
      play.type = "button"; play.className = "btn btn--secondary btn--mini hist-retry"; play.textContent = "Ijro";
      play.addEventListener("click", () => {
        const files = (myPlaylists()[name] || []).filter(Boolean);
        if (!files.length) return;
        closeSheetEl($("mypl-sheet"));
        state.playQueue = files; state.playIdx = 0;
        openPlayer("/media/" + encodeURIComponent(files[0]), files[0], /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(files[0]));
      });
      const del = document.createElement("button");
      del.type = "button"; del.className = "btn btn--ghost btn--mini hist-open"; del.textContent = "O'chirish";
      del.addEventListener("click", () => {
        const cur = myPlaylists(); delete cur[name]; saveMyPlaylists(cur); renderMyPl();
      });
      row.appendChild(play, del);
    }
    list.appendChild(row);
  }
}
function openMyPl(mode) {
  myplMode = mode;
  openSheetEl($("mypl-sheet"));
  renderMyPl();
}
if ($("sel-playlist")) $("sel-playlist").addEventListener("click", () => {
  if (!state.selected || !state.selected.size) { toast("○ Avval fayllarni belgilang"); return; }
  openMyPl("add");
});
if ($("lib-mypl")) $("lib-mypl").addEventListener("click", () => openMyPl("manage"));
if ($("mypl-close")) $("mypl-close").addEventListener("click", () => closeSheetEl($("mypl-sheet")));
if ($("mypl-new")) $("mypl-new").addEventListener("click", () => {
  const pls = myPlaylists();
  let n = 1; while (pls["Playlist " + n]) n++;
  const name = "Playlist " + n;
  pls[name] = myplMode === "add" ? [...(state.selected || [])] : [];
  saveMyPlaylists(pls);
  if (myplMode === "add") { closeSheetEl($("mypl-sheet")); setSelectMode(false); }
  toast("✓ Yaratildi: " + name);
  renderMyPl();
});

let bgmTarget = null;
if ($("pm-bgm")) $("pm-bgm").addEventListener("click", async () => {
  closeMenu();
  if (!P.name) return;
  bgmTarget = P.name;
  openSheetEl($("bgm-sheet"));
  const list = $("bgm-list");
  list.textContent = "Yuklanmoqda…";
  try {
    const r = await api.get("/api/library?kind=audio");
    list.textContent = "";
    const files = r.files || [];
    if (!files.length) { list.textContent = "Audio fayllar yo'q"; return; }
    for (const f of files) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "picker-row";
      b.innerHTML = `<span>${esc(f.name)}</span><small>${fmtBytes(f.size || 0)}</small>`;
      b.addEventListener("click", async () => {
        closeSheetEl($("bgm-sheet"));
        try {
          toast("● Musiqa aralashtirilmoqda…");
          const rr = await api.post("/api/convert", { file: bgmTarget, op: "mixbgm", params: { bgm: f.name, vol: 0.18 } });
          if (rr.ok) openMediaPreview(rr.name, "Musiqa bilan tayyor");
          else toast("✕ " + (rr.error || "xato"));
        } catch (ex) { toast("✕ " + ex.message); }
      });
      list.appendChild(b);
    }
  } catch (ex) { list.textContent = "✕ " + ex.message; }
});
if ($("bgm-cancel")) $("bgm-cancel").addEventListener("click", () => closeSheetEl($("bgm-sheet")));
if ($("pm-burnsub")) $("pm-burnsub").addEventListener("click", () => { closeMenu(); openSheetEl($("substyle-sheet")); });
if ($("sub-cancel")) $("sub-cancel").addEventListener("click", () => closeSheetEl($("substyle-sheet")));
if ($("sub-burn")) $("sub-burn").addEventListener("click", async () => {
  closeSheetEl($("substyle-sheet"));
  if (!P.name) return;
  try {
    toast("● Subtitr yoqilmoqda…");
    const r = await api.post("/api/convert", { file: P.name, op: "burnsub", params: {
      lang: $("sub-lang").value, size: Number($("sub-size").value),
      color: $("sub-color").value, pos: $("sub-pos").value,
    } });
    if (r.ok) openMediaPreview(r.name, "Subtitrli video tayyor");
    else toast("✕ " + (r.error || "xato"));
  } catch (ex) { toast("✕ " + ex.message); }
});

if ($("org-date")) $("org-date").addEventListener("click", () => {
  askConfirm({
    title: "Sana bo'yicha tartiblash",
    name: "YYYY-MM papkalarga",
    meta: "Barcha fayllar yuklangan oyi bo'yicha papkalarga ko'chiriladi.",
    yes: "Tartiblash",
    onYes: async () => {
      try {
        const r = await api.post("/api/organize", { mode: "date" });
        toast(`✓ ${r.moved || 0} fayl tartiblandi`);
        state.libCache = {};
        loadStorage();
        loadLibrary();
      } catch (ex) { toast("✕ " + ex.message); }
    },
  });
});
if ($("watch-auto")) {
  const paintWA = () => {
    const d = Number(store.get("rm.watchauto") || 0);
    $("watch-auto").textContent = "Ko‘rilganlar avto-tozalash: " + (d ? d + " kundan eski" : "o‘chiq");
  };
  paintWA();
  $("watch-auto").addEventListener("click", () => {
    const cur = Number(store.get("rm.watchauto") || 0);
    const next = [0, 7, 30][([0, 7, 30].indexOf(cur) + 1) % 3];
    store.set("rm.watchauto", String(next));
    paintWA();
    toast(next ? "● Ko‘rilgan videolar " + next + " kundan keyin korzinaga" : "● Avto-tozalash o‘chiq");
  });
}
async function watchedAutoDelete() {
  try {
    const days = Number(store.get("rm.watchauto") || 0);
    if (!days) return;
    let times = {}; try { times = JSON.parse(store.get("rm.playtimes") || "{}") || {}; } catch {}
    const cutoff = Date.now() - days * 86400000;
    const lists = await Promise.all([
      api.get("/api/library?kind=video").catch(() => ({ files: [] })),
      api.get("/api/library?kind=audio").catch(() => ({ files: [] })),
    ]);
    let n = 0;
    for (const f of [].concat(lists[0].files || [], lists[1].files || [])) {
      const t = times[f.name];
      if (t && t < cutoff) { try { await api.post("/api/delete", { file: f.name }); n++; } catch {} }
    }
    if (n) toast(`● Ko‘rilgan ${n} fayl korzinaga ko‘chirildi`);
  } catch {}
}
function saveBlobText(name, text, type) {
  const blob = new Blob([text], { type: type || "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
if ($("export-m3u")) $("export-m3u").addEventListener("click", async () => {
  try {
    const r = await fetch("/api/export.m3u");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const text = await r.text();
    saveBlobText("reel-library.m3u", text, "audio/x-mpegurl");
    toast("✓ M3U eksport qilindi");
  } catch (ex) { toast("✕ " + ex.message); }
});
if ($("export-links")) $("export-links").addEventListener("click", async () => {
  try {
    const r = await api.get("/api/history");
    const urls = [...new Set((r.rows || []).map((x) => x.url).filter(Boolean))];
    if (!urls.length) { toast("● Tarix bo‘sh"); return; }
    saveBlobText("reel-links.txt", urls.join("\n") + "\n");
    toast(`✓ ${urls.length} havola saqlandi`);
  } catch (ex) { toast("✕ " + ex.message); }
});

window.__onStoryImported = (n) => {
  if (n > 0) {
    toast(`✓ Hikoya yuklandi (${n})`);
    state.libCache = {};
    loadLibrary();
    if (state.libKind === "stories") loadLibrary();
  } else {
    toast("✕ Hikoya topilmadi — qayta login qilib ko'ring");
  }
};

/* ---------- v4.46.3 (unreleased): converter hub, LAN mode, folder watch ---------- */
let convSel = new Set();
let convRecipe = "compress";
async function pollJobDone(id) {
  for (let i = 0; i < 240; i++) {
    try {
      const s = await api.get("/api/progress?job=" + id);
      if (s.status === "done") return { ok: true };
      if (s.status === "error" || s.status === "cancelled") return { error: s.error || "xato" };
    } catch {}
    await new Promise((r) => setTimeout(r, 900));
  }
  return { error: "timeout" };
}
async function convRunOne(file) {
  switch (convRecipe) {
    case "compress": return api.post("/api/convert", { file, op: "scale", params: { width: 480 } });
    case "mp3": return api.post("/api/convert", { file, op: "audio", params: { format: "mp3" } });
    case "mp3cover": return api.post("/api/convert", { file, op: "mp3cover", params: {} });
    case "gif": return api.post("/api/gif", { file, mode: "smart", dur: 5 });
    case "sub": return api.post("/api/convert", { file, op: "burnsub", params: { lang: "en", size: 24, color: "white", pos: "bottom" } });
    case "story": {
      const r = await api.post("/api/tool", { file, tool: "crop_916", params: {} });
      if (r.error || !r.jobId) return { error: r.error || "topilmadi" };
      return pollJobDone(r.jobId);
    }
  }
  return { error: "?" };
}
async function openConv() {
  openSheetEl($("conv-sheet"));
  const list = $("conv-files");
  list.textContent = "Yuklanmoqda…";
  convSel = new Set();
  try {
    const [v, a] = await Promise.all([api.get("/api/library?kind=video"), api.get("/api/library?kind=audio")]);
    const files = [].concat(v.files || [], a.files || []);
    list.textContent = "";
    if (!files.length) { list.textContent = "Fayllar yo'q"; return; }
    for (const f of files) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "picker-row";
      b.innerHTML = `<span>${esc(f.name)}</span><small>${fmtBytes(f.size || 0)}</small>`;
      b.addEventListener("click", () => {
        if (convSel.has(f.name)) { convSel.delete(f.name); b.classList.remove("is-on"); }
        else { convSel.add(f.name); b.classList.add("is-on"); }
      });
      list.appendChild(b);
    }
  } catch (ex) { list.textContent = "✕ " + ex.message; }
}
if ($("lib-conv")) $("lib-conv").addEventListener("click", openConv);
if ($("conv-cancel")) $("conv-cancel").addEventListener("click", () => closeSheetEl($("conv-sheet")));
document.querySelectorAll("#conv-recipes .brate").forEach((b) => b.addEventListener("click", () => {
  convRecipe = b.dataset.recipe;
  document.querySelectorAll("#conv-recipes .brate").forEach((x) => x.classList.toggle("is-on", x === b));
}));
if ($("conv-go")) $("conv-go").addEventListener("click", async () => {
  const files = [...convSel];
  if (!files.length) { toast("○ Fayl tanlanmadi"); return; }
  const st = $("conv-status");
  let ok = 0;
  for (let i = 0; i < files.length; i++) {
    if (st) { st.hidden = false; st.textContent = `${i + 1}/${files.length}: ${files[i]}`; }
    try { const r = await convRunOne(files[i]); if (r && (r.ok || r.name)) ok++; } catch {}
  }
  if (st) st.hidden = true;
  toast(`✓ Konverter tugadi: ${ok}/${files.length}`);
  state.libCache = {};
  loadLibrary();
  loadStorage();
});

wireSwitch("sw-lan", "rm.lanmode", (on) => {
  try { if (window.ReelBridge && ReelBridge.setLanMode) ReelBridge.setLanMode(on); } catch {}
  paintLanAddr();
});
function paintLanAddr() {
  const el = $("lan-addr"); if (!el) return;
  if (store.get("rm.lanmode") !== "1") { el.hidden = true; return; }
  let addr = "";
  try { if (window.ReelBridge && ReelBridge.lanAddress) addr = ReelBridge.lanAddress(); } catch {}
  el.hidden = false;
  if (addr) {
    el.innerHTML = `<span class="lan-line"><b>Ko‘rish:</b><code>${esc(addr)}</code></span>`
      + `<span class="lan-line"><b>Fayl yuborish:</b><code>${esc(addr)}/lan-upload.html</code></span>`;
  } else {
    el.textContent = "LAN yoqildi — manzil topilmadi. Telefon Wi-Fi’ga ulangan bo‘lsin.";
  }
}
paintLanAddr();

function paintWatchStatus() {
  const b = $("watch-folder"); if (!b) return;
  let n = "";
  try { if (window.ReelBridge && ReelBridge.watchFolderStatus) n = ReelBridge.watchFolderStatus(); } catch {}
  b.textContent = n ? ("Papka: " + n) : "Papka kuzatish: tanlanmagan";
}
if ($("watch-folder")) $("watch-folder").addEventListener("click", () => {
  try {
    if (window.ReelBridge && ReelBridge.pickWatchFolder) ReelBridge.pickWatchFolder();
    else toast("✕ Faqat ilovada ishlaydi");
  } catch { toast("✕ Papka tanlash ochilmadi"); }
  setTimeout(paintWatchStatus, 2000);
});
paintWatchStatus();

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
  loadSerperStatus();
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
  loadStorage();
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
  /* Hard safety cap for the native launch gate: even if an awaited network
     call or render throws/hangs, release the splash. hideSplash is
     idempotent, so the real end-of-boot signal wins when it arrives first. */
  setTimeout(() => { try { window.ReelBridge && ReelBridge.appReady && ReelBridge.appReady(); } catch (e) {} }, 8000);
  applyTheme();
  await ensureUnlocked();
  /* seed local mode from the shell synchronously; /api/init below then makes
     it authoritative (the server's `local` flag wins over the bridge) */
  setLocalMode(null);
  applyAccent(store.get("rm.accent") || "default");
  /* Diagnostics: mark the moment the first real frame is on screen, so the native
     boot toast can tell "page finished but nothing painted" (render/gating bug)
     apart from "paint itself is slow" (large-APK cold start). */
  try { if (window.ReelBridge && ReelBridge.markRendered) requestAnimationFrame(() => requestAnimationFrame(() => { try { ReelBridge.markRendered(); } catch (e) {} })); } catch (e) {}
  /* Turn the animated background back ON only after the first real frame has
     painted — the head script set .bg-off. This keeps the calm motion effect the
     user wants while guaranteeing it never competes with the launch paint. */
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.classList.remove("bg-off");
  }));
  try { if (navigator.deviceMemory && navigator.deviceMemory <= 4) document.documentElement.classList.add("low-power"); } catch { /* unsupported */ }
  refreshIgStatus();
  /* one-time migration: the default quality is 720p now (it used to be "best",
     and old chip-clicks had persisted it). Settings owns this value from now on. */
  if (!store.get("rm.def720")) {
    store.set("rm.def720", "1");
    store.set("rm.preset", "720");
  }
  /* In the APK the server is a thread inside this same process and is always
     reachable once booted, so an offline Service Worker buys nothing — and a
     STALE worker left by an older build is the classic cause of the "app opens
     frozen / blank, nothing works" state after an update. Purge any existing
     workers + their caches so the WebView always loads the real, current UI. */
  async function purgeServiceWorkers() {
    let had = false;
    try {
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
        had = had || regs.length > 0 || !!navigator.serviceWorker.controller;
        await Promise.allSettled(regs.map((r) => r.unregister().catch(() => {})));
      }
      if (window.caches) {
        const ks = await caches.keys().catch(() => []);
        had = had || ks.length > 0;
        await Promise.allSettled(ks.map((k) => caches.delete(k).catch(() => {})));
      }
    } catch (e) { /* ignore */ }
    return had;
  }
  if (isLocal()) {
    /* v4.48.1: purge any stale worker/cache fire-and-forget, but DO NOT reload.
       serveStaticRequest + ServiceWorkerClient already serve the fresh bundle from
       disk, so a reload only caused the post-update freeze. The current page keeps
       running; the next launch starts clean anyway. */
    purgeServiceWorkers().catch(() => {});
  }
  const registerSW = () => {
    if (isLocal()) return;   // APK never needs the offline worker (see purge above)
    if (!(window.isSecureContext && "serviceWorker" in navigator)) return;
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
  };
  /* Register the Service Worker only once the engine is answering. On a cold
     boot the Python server is not up for several seconds; registering then would
     precache a half-broken shell and could serve a blank page on reload. When
     /api/init is not ready, poll quietly in the background and wire up when it is. */
  if (await ensureInit()) {
    if (initCache && initCache.build) uiBuild = initCache.build;
    registerSW();
  } else {
    (async () => {
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        if (await ensureInit()) {
          if (initCache && initCache.build) uiBuild = initCache.build;
          registerSW();
          break;
        }
      }
    })();
  }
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

  setTimeout(maybeWakeClipboard, 1200);
  // A6: keep the boot tail off the first paint. These hit the (possibly cold)
  // engine and disk; run them only once the UI is idle / settled.
  const deferBootTasks = () => { flushNetQueue(); trashAutoPrune(); watchedAutoDelete(); };
  if ("requestIdleCallback" in window) requestIdleCallback(deferBootTasks, { timeout: 2500 });
  else setTimeout(deferBootTasks, 1500);
  setInterval(() => { if (inNightWindow()) flushNetQueue(); }, 60000);
  await capReattach();
  const batchUrls = (sp.get("batch") || "").split("\n").map((s) => s.trim()).filter(Boolean);
  for (const u of batchUrls.slice(0, 8)) {
    try {
      const p = await api.post("/api/probe", { url: u });
      state.batch.push({
        id: ++capSeq, url: u, title: p.title || u, thumb: p.thumbnail || "",
        heights: (p.heights || []).map(String), video: capDefaultVideo(p.heights), audio: null,
        jobId: null, status: "ready", ts: Date.now(), detail: "", pct: null, file: "", error: "", opts: {},
      });
    } catch {}
  }
  if (batchUrls.length) {
    state.capAsk = true;
    capSave(); renderCap(); capChrome();
    openCap({ mini: false, url: "" });
  }
  const playName = sp.get("play") || sp.get("img") || sp.get("text");
  if (playName) openImportedFile(playName, sp.get("img") ? "image" : sp.get("text") ? "text" : "media");

  /* The sheet is share-only. It reappears by itself in exactly two cases: a
     fresh share, or work that is genuinely still open — capRestore() already
     dropped everything finished, so a video the user downloaded can never
     pop up again on the next launch or after an update reload. */
  if (isShare || state.batch.length) openCap({ mini: isShare, url: isShare ? m[0] : "" });

  /* Real launch-ready signal: boot work is done; wait for the browser to be
     idle and paint two frames so the heavy first composite / lazy V8
     compilation happens BEHIND the native splash, not after it. */
  const __sendAppReady = () => { try { window.ReelBridge && ReelBridge.appReady && ReelBridge.appReady(); } catch (e) {} };
  if ("requestIdleCallback" in window) {
    requestIdleCallback(() => requestAnimationFrame(() => requestAnimationFrame(__sendAppReady)), { timeout: 1500 });
  } else {
    setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(__sendAppReady)), 400);
  }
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
  if (!$("edit-grid")) return;   // Edit studio removed from the UI — bail out safely.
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
      if (!f.available) toast("✕ ffmpeg topilmadi — montaj ishlamasligi mumkin (Sozlamalar→ffmpeg)");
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
    if (curJob) { toast("● Bir asbob kutilmoqda — avval tugating yoki bekor qiling"); return; }
    showProc(((TOOLS.find((t) => t.id === toolId) || {}).label || "Asbob") + " bajarilmoqda…");
    api.post("/api/tool", { file: cur.name, tool: toolId, params: params || {} }).then((r) => {
      if (r.error) { hideProc(); toast("✕ " + r.error); return; }
      curJob = r.jobId; poll(0);
    }).catch((e) => { hideProc(); toast("✕ " + e.message); });
  }
  function stopPoll() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } curJob = null; hideProc(); }
  function poll(fails) {
    if (!curJob) return;
    api.get("/api/progress?job=" + curJob).then((r) => {
      if (r.status === "done") return done(r.file);
      if (r.status === "error") { hideProc(); curJob = null; return toast("✕ " + (r.error || "xato")); }
      if (r.status === "cancelled") { hideProc(); curJob = null; return toast("○ Bekor qilindi"); }
      pollTimer = setTimeout(() => poll(0), document.hidden ? 2500 : 650);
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
  $("ed-cancel").addEventListener("click", () => { if (curJob) api.post("/api/cancel", { jobId: curJob }).catch(() => {}); stopPoll(); });
  $("ed-back").addEventListener("click", () => goTab("library"));

  function landscape(on) { try { if (window.ReelBridge && ReelBridge.setLandscape) ReelBridge.setLandscape(on); } catch { /* browser */ } }

  window.enterEdit = async function () {
    landscape(true);
    await ensureTools();
    checkFfmpeg();
    renderTools();
  };
  window.leaveEdit = function () { landscape(false); stopPoll(); };
})();
