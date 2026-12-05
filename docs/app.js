import * as pdfjsLib from "./pdf.mjs";
// pdf.js worker served from /docs (GitHub Pages root)
pdfjsLib.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs";

// ─── Native TTS (iOS Capacitor) vs Web TTS (browser fallback) ───
const isCapacitor = !!(window?.Capacitor?.isNativePlatform?.());
const NativeTTS = isCapacitor ? (window?.Capacitor?.Plugins?.TextToSpeech ?? null) : null;

const $ = (id) => document.getElementById(id);

// Build stamp (optional)
const bs = $("buildStamp");
if (bs) bs.textContent = "build: " + new Date().toISOString();

// =====================================================
// IndexedDB (POH Library)
// =====================================================
const DB_NAME = "poh_reader_db";
const DB_VERSION = 1;
const STORE_PDFS = "pdfs";
const STORE_META = "meta";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PDFS)) {
        db.createObjectStore(STORE_PDFS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "key" });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(storeName, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetAll(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbClear(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function savePdfToLibrary({ id, name, size, lastModified, buffer }) {
  await idbPut(STORE_PDFS, { id, name, size, lastModified, buffer, savedAt: Date.now() });
  await idbPut(STORE_META, { key: "lastPdfId", value: id });
  return id;
}

async function loadPdfFromLibrary(id) {
  return await idbGet(STORE_PDFS, id);
}

async function deletePdfFromLibrary(id) {
  await idbDelete(STORE_PDFS, id);
  const meta = await idbGet(STORE_META, "lastPdfId");
  if (meta?.value === id) await idbPut(STORE_META, { key: "lastPdfId", value: "" });
}

async function clearLibrary() {
  await idbClear(STORE_PDFS);
  await idbPut(STORE_META, { key: "lastPdfId", value: "" });
}

async function getLastPdfFromLibrary() {
  const meta = await idbGet(STORE_META, "lastPdfId");
  if (!meta?.value) return null;
  return await loadPdfFromLibrary(meta.value);
}

// =====================================================
// UI refs (MATCH YOUR index.html IDs)
// =====================================================
const fileInput = $("file");
const uploadBtn = $("uploadBtn"); // optional / can exist
const canvas = $("canvas");
const ctx = canvas?.getContext("2d");
const pageInfo = $("pageInfo");

// Bottom dock buttons
const bottomPrevBtn = $("bottomPrev");
const bottomNextBtn = $("bottomNext");
const bottomUploadBtn = $("bottomUpload");
const bottomSearchBtn = $("bottomSearch");

// Library
const librarySelect = $("librarySelect");
const openFromLibraryBtn = $("openFromLibraryBtn");
const deleteFromLibraryBtn = $("deleteFromLibraryBtn");
const clearLibraryBtn = $("clearLibraryBtn");
const libraryStatus = $("libraryStatus");
const feedbackBtn = $("feedbackBtn");

// Sections + Search
const sectionFilter = $("sectionFilter");
const sectionsList = $("sectionsList");
const searchInput = $("searchInput");
const searchBtn = $("searchBtn");
const searchResults = $("searchResults");

// Ask & Listen
const questionEl = $("question");
const askBtn = $("askBtn");
const bestPlacesWrap = $("bestPlacesWrap");
const bestPlacesBox = $("bestPlaces");
const answerEl = $("answer");

// Mic
const micBtn = $("micBtn");
const micStatus = $("micStatus");

// TTS
const readPageBtn = $("readPageBtn");
const readSectionBtn = $("readSectionBtn");
const stopReadBtn = $("stopReadBtn");
const resumeReadBtn = $("resumeReadBtn");
const voiceSelect = $("voiceSelect");
const speedRange = $("speedRange");

// Bottom bar "Read page" delegates to the main Read Page TTS button
// (keeps one single, reliable TTS entry point)
const bottomReadBtn = $("bottomSearch"); // still id="bottomSearch"

bottomReadBtn?.addEventListener("click", () => {
  readPageBtn?.click();
});

// =====================================================
// State
// =====================================================
let pdfDoc = null;
let pageNum = 1;
let pageCount = 0;
let renderTask = null;

let currentPdfId = null;
let currentPdfName = "";
let restoredOnStartup = false;

let outlineItems = [];
let sectionRanges = [];
let currentSectionIndex = -1;

let pageTextCache = new Map(); // raw extracted text (for search/ask)
let pageTtsCache = new Map();  // cleaned text (for TTS)

let lastSearchHits = [];
let searchCancelToken = { cancel: false };

// TTS
let voices = [];
let ttsSpeaking = false;
let ttsRunId = 0;          // increases each time we start a new reading
let ttsUserStopped = false; // true only when user pressed Stop
let currentUtterance = null; // keep reference (prevents GC quirks)
let lastReadProgress = null; // { page, key, offset, label, started? }
let ttsWasCancelled = false;
let ttsKeepProgressOnCancel = false;

function isStaleRun(runId) {
  return runId !== ttsRunId;
}

if (resumeReadBtn) resumeReadBtn.disabled = true;

// =====================================================
// Helpers / UI
// =====================================================
function setLibraryStatus(msg) {
  if (libraryStatus) libraryStatus.textContent = msg || "";
}

function setMicStatus(msg) {
  if (micStatus) micStatus.textContent = msg || "";
}

function setPageInfo() {
  if (!pageInfo) return;
  pageInfo.textContent = pdfDoc ? `Page: ${pageNum} / ${pageCount}` : "Page: – / –";
}

function updateResumeBtnState() {
  const canResumeNow = !!(
    lastReadProgress &&
    (lastReadProgress.offset || 0) > 0
  );
  if (resumeReadBtn) resumeReadBtn.disabled = !canResumeNow;
  const resumeReadBtnSheet = document.getElementById("resumeReadBtnSheet");
  if (resumeReadBtnSheet) resumeReadBtnSheet.disabled = !canResumeNow;
}

function refreshResumeBtn() {
  updateResumeBtnState();
}

function enablePdfDependentControls(enabled) {
  // bottom nav
  if (bottomPrevBtn) bottomPrevBtn.disabled = !enabled;
  if (bottomNextBtn) bottomNextBtn.disabled = !enabled;
  if (bottomSearchBtn) bottomSearchBtn.disabled = !enabled;

  // sections/search
  if (sectionFilter) sectionFilter.disabled = !enabled;
  if (searchInput) searchInput.disabled = !enabled;
  if (searchBtn) searchBtn.disabled = !enabled;

  // ask
  if (questionEl) questionEl.disabled = !enabled;
  if (askBtn) askBtn.disabled = !enabled;

  // tts
  if (readPageBtn) readPageBtn.disabled = !enabled;
  if (readSectionBtn) readSectionBtn.disabled = !enabled;
  if (stopReadBtn) stopReadBtn.disabled = !enabled;
  if (speedRange) speedRange.disabled = !enabled;
  if (voiceSelect) voiceSelect.disabled = !enabled;

  refreshResumeBtn();
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function formatAIText(s) {
  let t = escapeHtml(s || "");
  t = t.replace(/^###\s+(.+)$/gm, "<div style='font-weight:700;margin:10px 0 4px;'>$1</div>");
  t = t.replace(/^##\s+(.+)$/gm, "<div style='font-weight:700;font-size:1.05em;margin:12px 0 4px;'>$1</div>");
  t = t.replace(/^#\s+(.+)$/gm, "<div style='font-weight:800;font-size:1.1em;margin:12px 0 6px;'>$1</div>");
  t = t.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  t = t.replace(/\*([^*\n]+)\*/g, "<i>$1</i>");
  t = t.replace(/\n/g, "<br>");
  return t;
}

// =====================================================
// Rendering helpers
// =====================================================
function isRenderingCancelled(err) {
  return (
    err &&
    (err.name === "RenderingCancelledException" ||
      String(err.message || err).toLowerCase().includes("rendering cancelled"))
  );
}

async function cancelOngoingRender() {
  if (!renderTask) return;
  try {
    renderTask.cancel();
    await renderTask.promise.catch(() => {});
  } catch {}
  renderTask = null;
}

// =====================================================
// PDF Rendering
// =====================================================
async function renderPage(num) {
  if (!pdfDoc || !canvas || !ctx) return;

  await cancelOngoingRender();

  const page = await pdfDoc.getPage(num);
  const viewport = page.getViewport({ scale: 1.5 });

  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);

  renderTask = page.render({ canvasContext: ctx, viewport });
  try {
    await renderTask.promise;
  } finally {
    renderTask = null;
  }

  setPageInfo();
}

async function goToPage(p) {
  if (!pdfDoc) return;
  pageNum = Math.max(1, Math.min(pageCount, p));
  window.__resetPinchZoom?.();
  await renderPage(pageNum);
  updateCurrentSectionFromPage();

  if (lastReadProgress && lastReadProgress.page !== pageNum) {
    refreshResumeBtn();
  }
}

// =====================================================
// Text extraction (raw for Search + Ask)
// =====================================================
async function getPageText(pageNumber1Based) {
  if (!pdfDoc) return "";
  if (pageTextCache.has(pageNumber1Based)) return pageTextCache.get(pageNumber1Based);

  const page = await pdfDoc.getPage(pageNumber1Based);
  const tc = await page.getTextContent({ includeMarkedContent: true });

  const items = (tc.items || [])
    .map((it) => {
      const str = (it.str || "").replace(/\s+/g, " ").trim();
      if (!str) return null;

      const t = it.transform || [];

      if (Math.abs(t[1] || 0) > 0.01 || Math.abs(t[2] || 0) > 0.01) return null; // rotated: watermark / side codes
      const x = t[4] ?? 0;
      const y = t[5] ?? 0;

      return { str, x, y };
    })
    .filter(Boolean);

  if (!items.length) {
    pageTextCache.set(pageNumber1Based, "");
    return "";
  }

  // Sort visually: top-to-bottom (y desc), then left-to-right (x asc)
  items.sort((a, b) => {
    const dy = b.y - a.y;
    if (Math.abs(dy) > 1.5) return dy;
    return a.x - b.x;
  });

  const lines = [];
  let current = [];
  let currentY = items[0].y;

  const sameLine = (y1, y2) => Math.abs(y1 - y2) <= 2.5;

  for (const it of items) {
    if (!sameLine(it.y, currentY)) {
      current.sort((a, b) => a.x - b.x);
      lines.push(current.map((w) => w.str).join(" "));
      current = [];
      currentY = it.y;
    }
    current.push(it);
  }

  if (current.length) {
    current.sort((a, b) => a.x - b.x);
    lines.push(current.map((w) => w.str).join(" "));
  }

  const result = lines.join("\n");
  pageTextCache.set(pageNumber1Based, result);
  return result;
}

// =====================================================
// TTS cleaning (Pilatus-friendly)
// =====================================================
function cleanTtsText(text) {
  if (!text) return "";
  let t = String(text).replace(/\s+/g, " ").trim();

  const patterns = [
    /\bissued\b\s*[:\-]?\s*[a-z]{3,9}\s+\d{1,2},\s+\d{4}/gi,
    /\brevision\b\s*\d+\s*[:\-]?\s*[a-z]{3,9}\s+\d{1,2},\s+\d{4}/gi,
    /\brevision\b\s*[:\-]?\s*\d{1,3}/gi,
    /\brev\.?\b\s*[:\-]?\s*\d{1,3}/gi,
    /\breport\s*(no|number)\b\s*[:\-]?\s*[0-9a-z\-/. ]{1,20}/gi,
    /\bdoc(ument)?\s*(no|number)\b\s*[:\-]?\s*[0-9a-z\-/. ]{1,25}/gi,
    /\beffective\s*date\b\s*[:\-]?\s*[0-9a-z.,/ ]{1,25}/gi,
    /\bprint(ed)?\s*date\b\s*[:\-]?\s*[0-9a-z.,/ ]{1,25}/gi,
    /\bpage\s+\d+\s*(of\s+\d+)?\b/gi,
    /\b\d{1,4}\s*[-–]\s*\d{1,4}\b/g,
  ];

  for (const rx of patterns) t = t.replace(rx, " ");
  return t.replace(/\s{2,}/g, " ").trim();
}

async function getPageTextForTts(pageNumber1Based) {
  if (!pdfDoc) return "";
  if (pageTtsCache.has(pageNumber1Based)) return pageTtsCache.get(pageNumber1Based);

  const raw = await getPageText(pageNumber1Based);
  const cleaned = cleanTtsText(raw);

  pageTtsCache.set(pageNumber1Based, cleaned);
  return cleaned;
}

// =====================================================
// Outline -> Sections UI
// =====================================================
async function buildOutlineAndSections() {
  outlineItems = [];
  sectionRanges = [];
  currentSectionIndex = -1;

  if (!pdfDoc) return;

  let outline = null;
  try {
    outline = await pdfDoc.getOutline();
  } catch {
    outline = null;
  }

  if (!outline || !outline.length) {
    if (sectionsList) {
      sectionsList.innerHTML = `<div style="opacity:.7;font-size:12px;">No outline found in this PDF.</div>`;
    }
    return;
  }

  async function resolveDestToPage(dest) {
    try {
      const resolved = typeof dest === "string" ? await pdfDoc.getDestination(dest) : dest;
      if (!resolved || !resolved[0]) return null;
      const pageIndex = await pdfDoc.getPageIndex(resolved[0]);
      return pageIndex + 1;
    } catch {
      return null;
    }
  }

  async function walk(items, level = 0) {
    for (const it of items) {
      const title = (it.title || "").trim() || "(Untitled)";
      const page = it.dest ? await resolveDestToPage(it.dest) : null;
      if (page) outlineItems.push({ title, page, level });
      if (it.items && it.items.length) await walk(it.items, level + 1);
    }
  }

  await walk(outline, 0);
  outlineItems.sort((a, b) => a.page - b.page);

  for (let i = 0; i < outlineItems.length; i++) {
    const start = outlineItems[i].page;
    const end = i < outlineItems.length - 1 ? outlineItems[i + 1].page - 1 : pageCount;
    sectionRanges.push({
      title: outlineItems[i].title,
      start,
      end: Math.max(start, end),
      level: outlineItems[i].level,
    });
  }

  if (sectionsList) {
    sectionsList.innerHTML = "";

    for (let i = 0; i < sectionRanges.length; i++) {
      const s = sectionRanges[i];

      const btn = document.createElement("button");
      btn.className = "sectionBtn";
      btn.style.width = "100%";
      btn.style.textAlign = "left";

      const indent = s.level ? "&nbsp;".repeat(Math.min(6, s.level) * 2) : "";
      btn.innerHTML = `${indent}${escapeHtml(s.title)} <span style="opacity:.7;">(p.${s.start})</span>`;

      btn.addEventListener("click", async () => {
        currentSectionIndex = i;
        await goToPage(s.start);
      });

      sectionsList.appendChild(btn);
    }

    applySectionsFilter();
  }

  updateCurrentSectionFromPage();
}

function applySectionsFilter() {
  if (!sectionsList) return;
  const q = (sectionFilter?.value || "").trim().toLowerCase();
  const btns = sectionsList.querySelectorAll("button.sectionBtn");
  btns.forEach((btn) => {
    const text = (btn.textContent || "").toLowerCase();
    btn.style.display = !q || text.includes(q) ? "" : "none";
  });
}

function updateCurrentSectionFromPage() {
  if (!sectionRanges.length || !pdfDoc) return;
  const idx = sectionRanges.findIndex((s) => pageNum >= s.start && pageNum <= s.end);
  currentSectionIndex = idx;
}

function getSectionForPage(p) {
  if (!sectionRanges?.length) return "";
  const s = sectionRanges.find((x) => p >= x.start && p <= x.end);
  return s?.title || "";
}

// =====================================================
// Search (exact)
// =====================================================
function clearSearchUI() {
  lastSearchHits = [];
  if (searchResults) searchResults.innerHTML = "";
}

async function runSearch(query) {
  if (!pdfDoc) return;
  const q = (query || "").trim();
  if (!q) return;

  clearSearchUI();
  searchCancelToken.cancel = false;

  const maxHits = 60;
  const hits = [];

  if (searchResults) {
    searchResults.innerHTML = `<div style="opacity:.7;font-size:12px;">Searching…</div>`;
  }

  const ql = q.toLowerCase();

  for (let p = 1; p <= pageCount; p++) {
    if (searchCancelToken.cancel) break;

    const text = await getPageText(p);
    if (text) {
      const tl = text.toLowerCase();
      const pos = tl.indexOf(ql);
      if (pos >= 0) {
        const left = Math.max(0, pos - 80);
        const right = Math.min(text.length, pos + q.length + 120);
        const context = text.slice(left, right);
        hits.push({ page: p, context });
        if (hits.length >= maxHits) break;
      }
    }

    if (p % 12 === 0) await sleep(0);
  }

  lastSearchHits = hits;

  if (!searchResults) return;

  if (!hits.length) {
    searchResults.innerHTML = `
      <div style="opacity:.7;font-size:12px;">No exact matches for "${escapeHtml(q)}".</div>
      <div style="opacity:.85;font-size:12px;margin-top:8px;">Ask (PRO) understands natural language and can often find this even with different wording.</div>
      <button id="tryAskFromSearch" style="width:100%;margin-top:8px;">Try Ask →</button>
    `;
    const tryAskBtn = document.getElementById("tryAskFromSearch");
    if (tryAskBtn) {
      tryAskBtn.addEventListener("click", () => {
        if (questionEl) questionEl.value = q;
        questionEl?.scrollIntoView({ behavior: "smooth", block: "center" });
        handleAskAI();
      });
    }
    return;
  }

  const wrap = document.createElement("div");

  for (const h of hits) {
    const item = document.createElement("div");
    item.className = "hit";
    item.innerHTML = `
      <div style="font-weight:600;">Page ${h.page}</div>
      <div style="opacity:.8;font-size:12px;margin-top:6px;">${escapeHtml(h.context)}</div>
    `;
    item.addEventListener("click", async () => {
      await goToPage(h.page);
    });
    wrap.appendChild(item);
  }

  searchResults.innerHTML = "";
  searchResults.appendChild(wrap);
}

// =====================================================
// Best Places cards (Jump / Read from here)
// =====================================================
let bestPlacesHandlersAttached = false;

function attachBestPlacesHandlersOnce() {
  if (bestPlacesHandlersAttached) return;
  if (!bestPlacesBox) return;

  const onTap = async (e) => {
    const btn = e.target?.closest?.(".bestPlaceBtn[data-page]");
    if (!btn) return;

    e.preventDefault();
    e.stopPropagation();

    if (!pdfDoc) return;

    const p = Number(btn.dataset.page);
    if (!Number.isFinite(p)) return;

    if (btn.dataset.read === "1") {
      const t = await getPageTextForTts(p);
      await speakChunked(
        `Page ${p}. ${t || "No readable text found on this page."}`,
        { page: p, label: "best-place" },
        { resume: false }
      );
      return;
    }

    await goToPage(p);
  };

  bestPlacesBox.addEventListener("touchend", onTap, { passive: false, capture: true });
  bestPlacesBox.addEventListener("click", onTap, { capture: true });

  bestPlacesHandlersAttached = true;
}

function renderBestPlaces(hits) {
  if (!bestPlacesWrap || !bestPlacesBox) return;

  const list = Array.isArray(hits) ? hits : [];
  if (!list.length) {
    bestPlacesWrap.style.display = "none";
    bestPlacesBox.innerHTML = "";
    return;
  }

  bestPlacesWrap.style.display = "block";
  attachBestPlacesHandlersOnce();

  bestPlacesBox.innerHTML = list
    .map((h, idx) => {
      const title = escapeHtml(h.sectionTitle || "Best place to look");
      const excerpt = escapeHtml(h.excerpt || "");
      const page = Number(h.page || 1);

      return `
        <div class="bestPlaceCard">
          <div class="bestPlaceTitle">${idx + 1}. ${title}</div>
          ${excerpt ? `<div class="bestPlaceExcerpt">${excerpt}</div>` : ""}
          <div class="bestPlaceActions">
            <button class="bestPlaceBtn" data-page="${page}" data-read="0">Jump</button>
            <button class="bestPlaceBtn" data-page="${page}" data-read="1">Read from here</button>
            <div class="bestPlaceMeta">p.${page}</div>
          </div>
        </div>
      `;
    })
    .join("");
}

// =====================================================
// "Ask" (Local mode) — incremental scan
// =====================================================
const STOPWORDS = new Set([
  "the","a","an","and","or","to","of","in","on","for","with","at","from","by",
  "is","are","was","were","be","been","it","this","that","these","those","as",
  "i","you","we","they","my","your","our","their","me","us","them",
  "what","where","when","why","how","which","who","can","could","should","would",
  "do","does","did"
]);

function tokenizeQuestion(q) {
  return (q || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((t) => !STOPWORDS.has(t))
    .slice(0, 10);
}

function makeExcerpt(text, hitIndex, hitLen, windowSize = 140) {
  if (!text) return "";
  const left = Math.max(0, hitIndex - windowSize);
  const right = Math.min(text.length, hitIndex + hitLen + windowSize);
  return text.slice(left, right).trim();
}

function countTokenHits(textLower, tokens) {
  let score = 0;
  for (const t of tokens) {
    let idx = 0;
    while (true) {
      idx = textLower.indexOf(t, idx);
      if (idx < 0) break;
      score += 1;
      idx += t.length;
      if (score > 200) break;
    }
    if (score > 200) break;
  }
  return score;
}

let askScanState = null;
// { qKey, nextPage, results: [], titleScores: Map }

async function runLocalAskIncremental(question, { timeBudgetMs = 1200, maxReturn = 7 } = {}) {
  if (!pdfDoc) return { hits: [], done: true };

  const tokens = tokenizeQuestion(question);
  if (!tokens.length) return { hits: [], done: true };

  const qKey = tokens.join("|");

  if (!askScanState || askScanState.qKey !== qKey) {
    const titleScores = new Map();

    for (const s of (sectionRanges || [])) {
      const tl = (s.title || "").toLowerCase();
      let score = 0;
      for (const t of tokens) if (tl.includes(t)) score += 6;
      if (score > 0) titleScores.set(s.start, (titleScores.get(s.start) || 0) + score);
    }

    askScanState = {
      qKey,
      nextPage: 1,
      results: [],
      titleScores,
    };

    for (const [p, s] of titleScores.entries()) {
      askScanState.results.push({
        page: p,
        score: s,
        excerpt: "",
        sectionTitle: getSectionForPage(p),
      });
    }
  }

  const start = performance.now();

  while (askScanState.nextPage <= pageCount) {
    const p = askScanState.nextPage++;

    const text = await getPageText(p);
    if (text) {
      const tl = text.toLowerCase();
      const tokenScore = countTokenHits(tl, tokens);
      const titleBoost = askScanState.titleScores.get(p) || 0;

      if (tokenScore > 0 || titleBoost > 0) {
        let bestHit = { idx: -1, len: 0 };
        for (const t of tokens) {
          const idx = tl.indexOf(t);
          if (idx >= 0 && (bestHit.idx < 0 || idx < bestHit.idx)) {
            bestHit = { idx, len: t.length };
          }
        }
        const excerpt = bestHit.idx >= 0 ? makeExcerpt(text, bestHit.idx, bestHit.len) : "";
        const score = tokenScore * 2 + titleBoost;

        askScanState.results.push({
          page: p,
          score,
          excerpt,
          sectionTitle: getSectionForPage(p),
        });
      }
    }

    if (p % 12 === 0) await sleep(0);
    if (performance.now() - start > timeBudgetMs) break;
  }

  const sorted = [...askScanState.results].sort((a, b) => b.score - a.score);

  const final = [];
  for (const r of sorted) {
    if (final.length >= maxReturn) break;
    if (final.some((x) => Math.abs(x.page - r.page) <= 1)) continue;
    final.push(r);
  }

  const done = askScanState.nextPage > pageCount;
  return { hits: final, done };
}


// ================================
// AI-Powered Ask (Claude API via secure backend)
// ================================
const AI_BACKEND_URL = "https://poh-reader-api.poh-reader.workers.dev";

async function askAI(question, hits) {
  const pages = [];
  for (const h of hits.slice(0, 5)) {
    const text = await getPageText(h.page);
    if (text) pages.push({ page: h.page, text: text.slice(0, 2000) });
  }
  const response = await fetch(AI_BACKEND_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "ask", question, pages }),
  });
  if (!response.ok) throw new Error("AI request failed");
  const data = await response.json();
  return data.result;
}

async function handleAskAI() {
  if (!requirePaid("Ask")) return;
  const q = (questionEl?.value || "").trim();
  if (!q) return;
  if (!pdfDoc) {
    if (answerEl) answerEl.textContent = "Load a PDF first.";
    return;
  }
  if (answerEl) answerEl.innerHTML = `<div style="opacity:.85;">Thinking…</div>`;
  renderBestPlaces([]);

  const { hits } = await runLocalAskIncremental(q, { timeBudgetMs: 1200, maxReturn: 7 });
  if (!hits.length) {
    if (answerEl) {
      answerEl.innerHTML =
        `<div style="font-weight:700;">No strong matches found.</div>
         <div style="opacity:.8;margin-top:8px;">Try different keywords.</div>`;
    }
    return;
  }
  renderBestPlaces(hits);

  try {
    const aiAnswer = await askAI(q, hits);
    if (answerEl) {
      const formatted = formatAIText(aiAnswer);
      answerEl.innerHTML = `<div style="line-height:1.5;">${formatted}</div>`;
    }
  } catch (err) {
    console.error("AI Ask failed, falling back to offline:", err);
    await handleAsk();
  }
}

async function handleAsk() {
  if (!requirePaid("Ask")) return;
  const q = (questionEl?.value || "").trim();
  if (!q) return;

  if (!pdfDoc) {
    if (answerEl) answerEl.textContent = "Load a PDF first.";
    return;
  }

  if (answerEl) answerEl.innerHTML = `<div style="opacity:.85;">Searching your POH/AFM offline…</div>`;
  renderBestPlaces([]); // clear old cards while scanning

  const { hits, done } = await runLocalAskIncremental(q, { timeBudgetMs: 1200, maxReturn: 7 });

  if (!hits.length) {
    if (answerEl) {
      answerEl.innerHTML =
        `<div style="font-weight:700;">No strong matches found.</div>
         <div style="opacity:.8;margin-top:8px;">Try shorter keywords (e.g., “Vref”, “105”, “oil pressure”, “takeoff”).</div>
         <div style="opacity:.75;margin-top:10px;">Safety: Always verify in the official POH/AFM.</div>`;
    }
    renderBestPlaces([]);
    return;
  }

  renderBestPlaces(hits);

  if (answerEl) {
    answerEl.innerHTML = `
      ${
        done
          ? ""
          : `<div style="margin-top:6px;display:flex;align-items:center;gap:10px;">
               <button id="askMoreBtn">Search more</button>
               <span style="opacity:.75;font-size:12px;">Scanning…</span>
             </div>`
      }
    `;
  }

  const more = document.getElementById("askMoreBtn");
  if (more) {
    more.onclick = async () => {
      await handleAsk();
    };
  }
}

// =====================================================
// TTS (chunked resume)
// =====================================================
function pickBestVoiceForLang(lang) {
  const l = (lang || "en").toLowerCase();
  const candidates = voices.filter(v => (v.lang || "").toLowerCase().startsWith(l));
  const pool = candidates.length ? candidates : voices;

  const prefer = (rx) => pool.find(v => rx.test((v.name || "").toLowerCase()));
  return prefer(/siri/) || prefer(/enhanced|premium|neural|natural/) || pool[0] || null;
}

function getSelectedVoice() {
  const name = voiceSelect?.value || "";
  return voices.find((v) => v.name === name) || null;
}

// ── Enhanced Voice Prompt (iOS only) ──────────────────────
function showEnhancedVoicePrompt() {
  if (!isCapacitor) return;
  if ((window.__pohBestVoiceQuality || 0) >= 3) return;
  if (localStorage.getItem("pohVoicePromptSeen2")) return;
  localStorage.setItem("pohVoicePromptSeen2", "1");

  const banner = document.createElement("div");
  banner.id = "voiceBanner";
  banner.innerHTML = `
    <div style="
      position:fixed; bottom:110px; left:12px; right:12px;
      background:#1a1f2e; border:1px solid rgba(77,163,255,0.4);
      border-radius:16px; padding:14px 16px; z-index:9998;
      box-shadow:0 8px 32px rgba(0,0,0,0.5);
      display:flex; align-items:flex-start; gap:12px;
    ">
      <span style="font-size:22px;">🎙️</span>
      <div style="flex:1;">
        <div style="font-weight:700;color:#fff;font-size:13px;">
          Get a better voice
        </div>
        <div style="color:#9aa4b2;font-size:12px;margin-top:3px;line-height:1.4;">
          Download a <b style="color:#e9edf3;">Premium</b> voice, e.g. <b style="color:#e9edf3;">Ava (Premium)</b>: Settings › Accessibility › Spoken Content › Voices › English. POH Reader uses it automatically.
        </div>
        <div style="display:flex;gap:8px;margin-top:10px;">
          <button onclick="
            if(window.Capacitor?.Plugins?.App) {
              window.Capacitor.Plugins.App.openUrl({url:'app-settings:'});
            }
            document.getElementById('voiceBanner')?.remove();
          " style="
            background:#4da3ff;border:none;color:#fff;
            padding:8px 14px;border-radius:10px;font-weight:700;font-size:12px;
          ">Open Settings</button>
          <button onclick="document.getElementById('voiceBanner')?.remove();" style="
            background:transparent;border:1px solid rgba(255,255,255,0.15);
            color:#9aa4b2;padding:8px 14px;border-radius:10px;font-size:12px;
          ">Dismiss</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(banner);
  setTimeout(() => banner.remove(), 18000);
}

function refreshVoices() {
  // On iOS native TTS, hide the voice selector — AVSpeechSynthesizer handles it
  if (isCapacitor && NativeTTS) {
    if (voiceSelect) {
      voiceSelect.closest("label")?.style.setProperty("display", "none");
    }
    return;
  }
  voices = window.speechSynthesis?.getVoices?.() || [];
  if (!voiceSelect) return;

  // Helper: normalize
  const norm = (s) => String(s || "").toLowerCase();

  // 1) Keep mostly English voices (plus a small fallback set)
  const preferredLangPrefixes = ["en-"];
  const fallbackAllowNames = [
    "Daniel", "Samantha", "Alex", "Karen", "Moira", "Tessa", "Serena",
    "Oliver", "Thomas", "Arthur", "Rishi", "George"
  ].map(norm);

  let filtered = voices.filter(v => {
    const lang = norm(v.lang);
    const name = norm(v.name);
    const isEnglish = preferredLangPrefixes.some(p => lang.startsWith(p));
    const isFallbackGood = fallbackAllowNames.includes(name);
    return isEnglish || isFallbackGood;
  });

  // 2) Sort: Daniel first, then known nice voices
  const preferredOrder = [
    "daniel",
    "samantha",
    "alex",
    "karen",
    "moira",
    "tessa",
    "serena",
    "oliver",
    "thomas",
    "arthur",
    "rishi",
    "george",
  ];

  filtered.sort((a, b) => {
    const an = norm(a.name);
    const bn = norm(b.name);

    const ai = preferredOrder.indexOf(an);
    const bi = preferredOrder.indexOf(bn);

    if (ai !== -1 || bi !== -1) {
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    }

    const aGB = norm(a.lang).startsWith("en-gb");
    const bGB = norm(b.lang).startsWith("en-gb");
    if (aGB !== bGB) return aGB ? -1 : 1;

    return an.localeCompare(bn);
  });

  // 3) Fill the select
  voiceSelect.innerHTML = "";
  for (const v of filtered) {
    const opt = document.createElement("option");
    opt.value = v.name;
    opt.textContent = `${v.name} (${v.lang})`;
    voiceSelect.appendChild(opt);
  }

  // 4) Default selection
  const daniel = filtered.find(v => norm(v.name) === "daniel" && norm(v.lang).startsWith("en-gb"));
  const anyDaniel = filtered.find(v => norm(v.name) === "daniel");
  const best = daniel || anyDaniel || pickBestVoiceForLang("en");
  if (best) voiceSelect.value = best.name;
}

function stopTts({ keepProgress = true } = {}) {
  ttsUserStopped = true;
  ttsRunId++;

  setTimeout(() => (ttsUserStopped = false), 400);

  try {
    ttsWasCancelled = true;
    ttsKeepProgressOnCancel = keepProgress;
    if (NativeTTS) {
      NativeTTS.stop().catch(() => {});
    } else {
      window.speechSynthesis.cancel();
    }
  } catch {}

  ttsSpeaking = false;

  if (!keepProgress) lastReadProgress = null;
  updateResumeBtnState();
}

function makeTextKey(text) {
  const s = String(text || "");
  return `${s.length}:${s.slice(0, 40)}:${s.slice(-40)}`;
}

// ── POH Reader 1.1.6 · speech polish + best native voice ──────────────
let nativeVoiceCache = null;
async function pickNativeVoice(lang) {
  if (!NativeTTS || !NativeTTS.getSupportedVoices) return null;
  try {
    if (!nativeVoiceCache) {
      const res = await NativeTTS.getSupportedVoices();
      nativeVoiceCache = (res && res.voices) || [];
    }
    const l = String(lang || "en").toLowerCase();
    let best = null, bestScore = -1;
    nativeVoiceCache.forEach((v, i) => {
      const vl = String(v.lang || "").toLowerCase();
      if (!vl.startsWith(l)) return;
      const id = String(v.voiceURI || v.identifier || v.name || "").toLowerCase();
      if (id.includes("eloquence") || id.includes("speech.synthesis")) return; // novelty voices
      const q = id.includes("premium") ? 3 : id.includes("enhanced") ? 2 : 1;
      const score = q * 10 + (vl === "en-us" || vl === "en-gb" ? 1 : 0);
      if (score > bestScore) { bestScore = score; best = { index: i, lang: v.lang, quality: q, name: v.name }; }
    });
    window.__pohBestVoiceQuality = best ? best.quality : 0;
    // only override the system voice when we found an Enhanced or Premium one
    return best && best.quality >= 2 ? best : null;
  } catch (e) {
    return null;
  }
}

function polishForSpeech(input) {
  let s = String(input || "");
  // watermarks, side document codes, running headers and footers
  s = s
    .replace(/FOR\s+(?:TRAINING\s+AND\s+)?FAMILIARI[SZ]ATION\s+PURPOSES(?:\s+ONLY)?/gi, " ")
    .replace(/\bFAMILIARI[SZ]ATION\s+PURPOSES(?:\s+ONLY)?/gi, " ")
    .replace(/\b\d{1,3}-[A-Z]-[A-Z0-9]{2,4}(?:-[0-9A-Z]{2,6}){3,}\b/g, " ")
    .replace(/Pilot['’]s\s+(?:Operating|Information)\s+(?:Handbook|Manual)/gi, " ")
    .replace(/\bIssue(?:d)?(?:\s+date)?:?\s+[A-Z][a-z]{2,9}\.?\s+\d{1,2},?\s+\d{4}/g, " ")
    .replace(/\bRevision\s+\d+:?\s+[A-Z][a-z]{2,9}\.?\s+\d{1,2},?\s+\d{4}/g, " ")
    .replace(/\bReport\s+No:?\s*\d+/gi, " ")
    .replace(/\bPage\s+\d+[A-Z]?(?:-\d+){1,3}\b/g, " ")
    .replace(/\bINTENTIONALLY\s+(?:LEFT\s+)?BLANK\b/gi, " ")
    .replace(/\bSECTION\s+\d+[A-Z]?(?:-\d+)?\s+(?:[A-Z]{2,}\s+){1,6}(?:PC-12\/47E)?/g, " ");
  // running header at the very top: "Section 7 - Airplane and Systems Description Flight Controls"
  s = s.replace(/^\s*Section\s+\d+[A-Z]?\s*[-–—]\s*[^.]{0,90}?(?=\s\d+[A-Z]?-\d)/, " ");
  s = s.replace(/\s+/g, " ").trim();

  // headings: "7-3-1 General The flight…" → "7-3-1 General. The flight…"
  const w = s.split(" ");
  const isSec = t => /^\d+[A-Z]?(?:-\d+){1,3}$/.test(t);
  const isCap = t => /^[A-Z][A-Za-z/&()'’-]*$/.test(t);
  for (let i = 0; i < w.length; i++) {
    if (!isSec(w[i])) continue;
    let j = i + 1;
    while (j < w.length && isCap(w[j]) && (j + 1 >= w.length || isCap(w[j + 1]) || isSec(w[j + 1]))) j++;
    if (j > i + 1 && !/[.:;,!?]$/.test(w[j - 1])) w[j - 1] += ".";
  }
  s = w.join(" ");

  // numbers and abbreviations
  s = s
    .replace(/\bFigs?\.\s*/g, "Figure ")
    .replace(/\b(\d+[A-Z]?)-(\d+)-(\d+)(?:-(\d+))?\b/g, (m, a, b, c, d) => [a, b, c, d].filter(Boolean).join(" "))
    .replace(/\b(Figure|Table|Section|Chapter|Paragraph|figure|table|section|chapter|paragraph|to|see|See)\s+(\d+[A-Z]?)-(\d+)\b/g, "$1 $2 $3")
    .replace(/^(\d+[A-Z]?)-(\d+)\b/, "$1 $2")
    .replace(/([.:]\s)(\d+[A-Z]?)-(\d+)\b(?=\s[A-Z])/g, "$1$2 $3");
  const SAY = [
    [/\bNg\b/g, "N G"], [/\bNp\b/g, "N P"], [/\bNf\b/g, "N F"], [/\bpsi\b/gi, "P S I"],
    [/\bKIAS\b/g, "knots indicated"], [/\bKCAS\b/g, "knots calibrated"], [/\bkts\b/gi, "knots"],
    [/(\d)\s*°\s*C\b/g, "$1 degrees Celsius"], [/(\d)\s*°\s*F\b/g, "$1 degrees Fahrenheit"], [/(\d)\s*°/g, "$1 degrees"],
    [/\blb\/h\b/gi, "pounds per hour"], [/(\d)\s*lbs?\b/g, "$1 pounds"], [/(\d)\s*ft\b/g, "$1 feet"],
    [/\bPOH\b/g, "P O H"], [/\bAFM\b/g, "A F M"], [/\bQRH\b/g, "Q R H"], [/\bCAS\b/g, "C A S"],
    [/\bITT\b/g, "I T T"], [/\bPCL\b/g, "P C L"], [/\bMFD\b/g, "M F D"], [/\bPFD\b/g, "P F D"],
    [/\bEPS\b/g, "E P S"], [/\bCB\b/g, "circuit breaker"], [/\bCBs\b/g, "circuit breakers"]
  ];
  SAY.forEach(([rx, to]) => { s = s.replace(rx, to); });
  s = s.replace(/\b([A-Z][a-z]{2,}) \1\b/g, "$1"); // "Trim Trim" (link text extracted twice)
  return s.replace(/\s+/g, " ").trim();
}

// Split into sentences, then pack them into utterances; never cut a sentence in the middle.
function speechChunks(text, maxLen = 260) {
  const t = String(text || "");
  const sentences = [];
  let start = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if ((c === "." || c === "!" || c === "?" || c === ";") && t[i + 1] === " " && /[A-Z0-9"“(]/.test(t[i + 2] || "")) {
      sentences.push(t.slice(start, i + 1).trim());
      start = i + 2;
    }
  }
  if (start < t.length) sentences.push(t.slice(start).trim());
  const out = [];
  let cur = "";
  for (const p of sentences) {
    if (!p) continue;
    if (cur && /^\d+[A-Z]? \d+/.test(p)) { out.push(cur); cur = ""; } // new heading → new utterance (pause)
    if (p.length > maxLen) { if (cur) { out.push(cur); cur = ""; } out.push(...chunkText(p, maxLen)); continue; }
    if (cur && cur.length + 1 + p.length > maxLen) { out.push(cur); cur = p; }
    else cur = cur ? cur + " " + p : p;
  }
  if (cur) out.push(cur);
  return out.filter(Boolean);
}

function chunkText(text, maxLen = 220) {
  const s = String(text || "").trim();
  if (!s) return [];

  const chunks = [];
  let i = 0;
  while (i < s.length) {
    let end = Math.min(i + maxLen, s.length);
    if (end < s.length) {
      const lastSpace = s.lastIndexOf(" ", end);
      if (lastSpace > i + 80) end = lastSpace;
    }
    chunks.push(s.slice(i, end).trim());
    i = end;
  }
  return chunks.filter(Boolean);
}

function guessLang(text) {
  const t = String(text || "");
  // quick & dirty: German umlauts / ß = likely German
  if (/[äöüßÄÖÜ]/.test(t)) return "de";
  return "en";
}

async function speakChunked(text, { page, label } = {}, { resume = false } = {}) {
  ttsUserStopped = false;   // ✅ RESET USER-STOP FLAG (CRITICAL)
  const myRunId = ++ttsRunId;

  const cleaned = polishForSpeech(String(text || "").trim());
  if (!cleaned) return;

  const key = makeTextKey(cleaned);

  let offset = 0;
  if (resume && lastReadProgress && lastReadProgress.page === page && lastReadProgress.key === key) {
    offset = Math.max(0, lastReadProgress.offset || 0);
  }

  const remaining = cleaned.slice(offset);
  const chunks = speechChunks(remaining);
  if (!chunks.length) return;

  ttsSpeaking = true;
  const nvLang = guessLang(cleaned);
  const nv = NativeTTS ? await pickNativeVoice(nvLang) : null;
  showEnhancedVoicePrompt();
  lastReadProgress = { page, key, offset, label, started: false };
  refreshResumeBtn();

  const v = getSelectedVoice() || pickBestVoiceForLang(guessLang(text));
  const rate = Number(speedRange?.value || 1.0);

  const speakNext = () => {
    if (myRunId !== ttsRunId) return;
      if (ttsUserStopped) return;
    if (!chunks.length) {
      ttsSpeaking = false;
      refreshResumeBtn();
      return;
    }

    const chunk = chunks.shift();
    const u = new SpeechSynthesisUtterance(chunk);
    currentUtterance = u; // keep reference
    if (v) u.voice = v;
    u.rate = Number.isFinite(rate) ? rate : 1.0;

    u.onstart = () => {
      if (lastReadProgress) {
        lastReadProgress.started = true;
        if ((lastReadProgress.offset || 0) === 0) lastReadProgress.offset = 1;
        refreshResumeBtn();
      }
    };

    u.onend = () => {
      if (ttsWasCancelled) {
        ttsWasCancelled = false;
        if (!ttsKeepProgressOnCancel) lastReadProgress = null;
        refreshResumeBtn();
        return;
      }

      if (lastReadProgress) lastReadProgress.offset += chunk.length;
      refreshResumeBtn();
      speakNext();
    };

    u.onerror = (e) => {
  const err = String(e?.error || "").toLowerCase();

  // iOS Safari often fires "interrupted"/"canceled" mid-speech.
  // Treat it like a normal end and continue.
  if (!ttsUserStopped && (err === "interrupted" || err === "canceled" || err === "cancelled")) {
    if (lastReadProgress) lastReadProgress.offset += chunk.length;
    refreshResumeBtn();
    setTimeout(speakNext, 80);
    return;
  }

  // real error -> stop
  ttsSpeaking = false;
  refreshResumeBtn();
};

    if (lastReadProgress && (lastReadProgress.offset || 0) === 0) {
      lastReadProgress.offset = 1;
      refreshResumeBtn();
    }

    if (NativeTTS) {
      NativeTTS.speak({
        text: chunk,
        lang: (nv && guessLang(chunk) === nvLang) ? nv.lang : (guessLang(chunk) === "de" ? "de-DE" : "en-GB"),
        ...((nv && guessLang(chunk) === nvLang) ? { voice: nv.index } : {}),
        rate: Number.isFinite(rate) ? rate * 0.92 : 0.92,
        pitch: 1.0,
        volume: 1.0,
        category: "playback",
      }).then(() => {
        if (ttsWasCancelled) {
          ttsWasCancelled = false;
          if (!ttsKeepProgressOnCancel) lastReadProgress = null;
          refreshResumeBtn();
          return;
        }
        if (lastReadProgress) lastReadProgress.offset += chunk.length;
        refreshResumeBtn();
        speakNext();
      }).catch((e) => {
        const err = String(e?.message || "").toLowerCase();
        if (!ttsUserStopped && (err.includes("interrupt") || err.includes("cancel"))) {
          if (lastReadProgress) lastReadProgress.offset += chunk.length;
          refreshResumeBtn();
          setTimeout(speakNext, 80);
          return;
        }
        ttsSpeaking = false;
        refreshResumeBtn();
      });
    } else {
      window.speechSynthesis.speak(u);
    }
  };

  speakNext();
}

async function resumeTts() {
  if (!pdfDoc || !lastReadProgress) return;

  const p = lastReadProgress.page;
  await goToPage(p);

  const text = await getPageTextForTts(p);
  const keyNow = makeTextKey(text);

  const canResume =
    lastReadProgress &&
    lastReadProgress.page === p &&
    lastReadProgress.key === keyNow &&
    (lastReadProgress.offset || 0) > 0;

  await speakChunked(
    text || "No readable text found on this page.",
    { page: p, label: lastReadProgress.label || "page" },
    { resume: !!canResume }
  );

  if (!canResume && lastReadProgress) lastReadProgress.offset = 0;
  refreshResumeBtn();
}

async function readCurrentPage() {
  if (!pdfDoc) return;
  const text = await getPageTextForTts(pageNum);

  const canResume =
    lastReadProgress &&
    lastReadProgress.page === pageNum &&
    lastReadProgress.key === makeTextKey(text) &&
    (lastReadProgress.offset || 0) > 0;

  await speakChunked(
    text || "No readable text found on this page.",
    { page: pageNum, label: "page" },
    { resume: !!canResume }
  );
}

async function readCurrentSection() {
  if (!pdfDoc) return;

  let idx = currentSectionIndex;
  if (idx < 0 || !sectionRanges[idx]) {
    await readCurrentPage();
    return;
  }

  const s = sectionRanges[idx];
  const maxPages = 6;
  const end = Math.min(s.end, s.start + maxPages - 1);

  let combined = `Section: ${s.title}. Pages ${s.start} to ${end}. `;
  for (let p = s.start; p <= end; p++) {
    const t = await getPageTextForTts(p);
    if (t) combined += " " + t;
    await sleep(0);
  }

  await speakChunked(combined.trim(), { page: s.start, label: "section" }, { resume: false });
}

// =====================================================
// Mic (Hold-to-talk)
// =====================================================
let recognition = null;
let micReady = false;
let isHolding = false;

async function ensureMicPermission() {
  try {
    await navigator.mediaDevices.getUserMedia({ audio: true });
    return true;
  } catch {
    return false;
  }
}

function setupSpeechRecognition() {
  // Native speech recognition for Capacitor iOS
  if (isCapacitor && window?.Capacitor?.Plugins?.SpeechRecognition) {
    micReady = true;
    return;
  }
  // Web fallback
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    setMicStatus("Mic not supported in this browser.");
    if (micBtn) micBtn.disabled = true;
    return;
  }
  recognition = new SR();
  recognition.lang = "en-US";
  recognition.interimResults = false;
  recognition.continuous = false;
  recognition.onstart = () => setMicStatus("Listening\u2026");
  recognition.onend = () => setMicStatus("Mic ready. Hold to talk.");
  recognition.onerror = (e) => setMicStatus("Mic error: " + (e?.error || "unknown"));
  recognition.onresult = (event) => {
    let transcript = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
    }
    transcript = transcript.trim();
    if (!transcript) return;
    if (questionEl) questionEl.value = transcript;
    const questionSheet = document.getElementById("questionSheet");
    if (questionSheet) questionSheet.value = transcript;
    setMicStatus("Heard: " + transcript);
  };
  micReady = true;
}

async function startListening() {
  if (isCapacitor && window?.Capacitor?.Plugins?.SpeechRecognition) {
    const NativeSR = window.Capacitor.Plugins.SpeechRecognition;
    try {
      const available = await NativeSR.available();
      if (!available?.available) { setMicStatus("Speech recognition not available."); return; }
      const perm = await NativeSR.requestPermissions();
      setMicStatus("Listening\u2026");
      const result = await NativeSR.start({
        language: "en-US",
        maxResults: 1,
        prompt: "Ask about your aircraft manual",
        partialResults: false,
        popup: false,
      });
      const transcript = (result?.matches?.[0] || "").trim();
      if (transcript) {
        if (questionEl) questionEl.value = transcript;
        const questionSheet = document.getElementById("questionSheet");
        if (questionSheet) questionSheet.value = transcript;
        setMicStatus("Heard: " + transcript);
      } else {
        setMicStatus("Mic ready. Hold to talk.");
      }
    } catch (e) {
      setMicStatus("Mic ready. Hold to talk.");
    }
    return;
  }
  if (!recognition) return;
  try { recognition.start(); } catch {}
}

function stopListening() {
  if (isCapacitor && window?.Capacitor?.Plugins?.SpeechRecognition) {
    try { window.Capacitor.Plugins.SpeechRecognition.stop(); } catch {}
    setMicStatus("Mic ready. Hold to talk.");
    return;
  }
  if (!recognition) return;
  try { recognition.stop(); } catch {}
}

// =====================================================
// PDF Loading (robust + iOS friendly)
// =====================================================
// POH Reader 1.1.5 · Systems: detect PC-12 NGX (02406) / NG (02277) from the report number in the page footers
async function pohSystemsDetect(doc) {
  try {
    if (!window.POHSystems) return;
    POHSystems.clearManual();
    const n = doc.numPages || 0;
    const pages = [2, 3, 4, 5, 6, 10, 20, 40].filter((p) => p <= n);
    const texts = [];
    for (const p of pages) {
      if (doc !== pdfDoc) return; // another manual was opened meanwhile
      const pg = await doc.getPage(p);
      const tc = await pg.getTextContent();
      texts.push((tc.items || []).map((it) => it.str || "").join(" "));
    }
    if (doc === pdfDoc) POHSystems.setManual(texts);
  } catch (e) {
    console.warn("Systems detect failed", e);
  }
}

async function loadPdfFromBytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

  const task = pdfjsLib.getDocument({
    data,
    standardFontDataUrl: "./standard_fonts/",
    wasmUrl: "./wasm/",
  });

  pdfDoc = await task.promise;
  pohSystemsDetect(pdfDoc);

  pageCount = pdfDoc.numPages;
  pageNum = 1;

  pageTextCache.clear();
  pageTtsCache.clear();
  clearSearchUI();
  askScanState = null;
  lastReadProgress = null;

  enablePdfDependentControls(true);
  setPageInfo();
  await renderPage(pageNum);
  await buildOutlineAndSections();

  setLibraryStatus("Loaded ✅");

  if (answerEl) {
    answerEl.textContent = `Loaded ✅\n\nSafety: Always verify in the official POH/AFM.`;
  }
}

async function openWithRetries(bytes, { tries = 3, delayMs = 250 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      await loadPdfFromBytes(bytes);
      return;
    } catch (err) {
      if (isRenderingCancelled(err)) return;
      lastErr = err;
      await sleep(delayMs);
    }
  }
  console.error("openWithRetries failed:", lastErr);
  throw lastErr;
}

async function loadPdfFromFileAndSave(file) {
  currentPdfId = `${file.name}_${file.size}_${file.lastModified}`;
  currentPdfName = file.name;

  const buffer = await file.arrayBuffer();
  const bufferForDb = buffer.slice(0);

  await savePdfToLibrary({
    id: currentPdfId,
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    buffer: bufferForDb,
  });

  await refreshLibrarySelectUI();

  const rec = await loadPdfFromLibrary(currentPdfId);
  if (!rec?.buffer) throw new Error("Saved record missing buffer");

  currentPdfName = rec.name || currentPdfName;

  await openWithRetries(rec.buffer, { tries: 3, delayMs: 250 });
  restoredOnStartup = true;
}

async function restoreLastPdfOnStartup() {
  try {
    const rec = await getLastPdfFromLibrary();
    if (!rec?.buffer) return;

    currentPdfId = rec.id;
    currentPdfName = rec.name || "";

    await refreshLibrarySelectUI();
    await openWithRetries(rec.buffer, { tries: 3, delayMs: 250 });

    restoredOnStartup = true;

    if (answerEl) {
      answerEl.textContent =
        `Restored from Library ✅\n\n${rec.name}\n\nSafety: Always verify in the official POH/AFM.`;
    }
  } catch (err) {
    if (isRenderingCancelled(err)) return;
    console.error("restoreLastPdfOnStartup failed:", err);
  }
}

async function refreshLibrarySelectUI() {
  let items = [];
  try {
    items = await idbGetAll(STORE_PDFS);
  } catch (e) {
    console.warn("Could not read library:", e);
    return;
  }
  items.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));

  if (librarySelect) {
    librarySelect.innerHTML = "";
    if (!items.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(No saved PDFs yet)";
      librarySelect.appendChild(opt);
    } else {
      for (const it of items) {
        const opt = document.createElement("option");
        opt.value = it.id;
        opt.textContent = it.name || it.id;
        librarySelect.appendChild(opt);
      }
      if (currentPdfId && items.some((x) => x.id === currentPdfId)) {
        librarySelect.value = currentPdfId;
      }
    }
  }

  const sheetList = document.getElementById("librarySheetList");
  if (sheetList) {
    sheetList.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "opacity:.6;font-size:13px;";
      empty.textContent = "(No saved PDFs yet)";
      sheetList.appendChild(empty);
    } else {
      for (const it of items) {
        const isActive = it.id === currentPdfId;
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;padding:10px 12px;background:var(--card);border-radius:12px;border:1px solid var(--border);margin-bottom:6px;";
        const nameEl = document.createElement("span");
        nameEl.style.cssText = "flex:1;font-size:13px;font-weight:" + (isActive?"700":"400") + ";overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        nameEl.textContent = (isActive ? "▶ " : "") + (it.name || it.id);
        const openBtn = document.createElement("button");
        openBtn.textContent = "Open";
        openBtn.style.cssText = "font-size:11px;padding:5px 10px;flex-shrink:0;";
        openBtn.addEventListener("click", () => window.__openFromSheet(it.id));
        const delBtn = document.createElement("button");
        delBtn.textContent = "Delete";
        delBtn.style.cssText = "font-size:11px;padding:5px 10px;flex-shrink:0;background:rgba(255,80,80,0.1);border-color:rgba(255,80,80,0.3);color:#ff6060;";
        delBtn.addEventListener("click", () => window.__deleteFromSheet(it.id));
        row.appendChild(nameEl);
        row.appendChild(openBtn);
        row.appendChild(delBtn);
        sheetList.appendChild(row);
      }
    }
  }
}

// =====================================================
// Feedback (copy to clipboard)
// =====================================================
async function copyFeedbackFlow() {
  const typed = prompt(
    "Type your feedback here (it will be copied to clipboard):",
    "What worked? What didn’t? iPad/iPhone? Any confusing buttons?"
  );
  if (typed === null) return;

  const section =
    currentSectionIndex >= 0 && sectionRanges[currentSectionIndex]
      ? sectionRanges[currentSectionIndex].title
      : "";

  const payload =
    `POH Reader Feedback\n` +
    `===================\n` +
    `Date: ${new Date().toISOString()}\n` +
    `PDF: ${currentPdfName || currentPdfId || "—"}\n` +
    `Page: ${pdfDoc ? `${pageNum}/${pageCount}` : "—"}\n` +
    (section ? `Section: ${section}\n` : "") +
    `Browser: ${navigator.userAgent}\n\n` +
    `Feedback:\n${typed}\n`;

  try {
    await navigator.clipboard.writeText(payload);
    setLibraryStatus("Feedback copied ✅");
    setTimeout(() => setLibraryStatus(""), 2500);
  } catch (e) {
    console.warn("Clipboard failed:", e);
    alert("Could not copy to clipboard. (Browser blocked it)");
  }
}

// =====================================================
// Events
// =====================================================
function cancelSearch() {
  searchCancelToken.cancel = true;
}

fileInput?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;

  if (file.type !== "application/pdf") {
    alert("Please choose a PDF file.");
    return;
  }

  try {
    cancelSearch();
    enablePdfDependentControls(false);
    setLibraryStatus("Saving + loading…");
    await loadPdfFromFileAndSave(file);
  } catch (err) {
    console.error(err);
    alert("Failed to load PDF. Check Console.");
    setLibraryStatus("Load failed.");
    enablePdfDependentControls(false);
  }
});

// optional upload button (if your top bar still has it)
uploadBtn?.addEventListener("click", () => fileInput?.click());

bottomUploadBtn?.addEventListener("click", () => fileInput?.click());

bottomPrevBtn?.addEventListener("click", async () => {
  if (!pdfDoc || pageNum <= 1) return;
  await goToPage(pageNum - 1);
});

bottomNextBtn?.addEventListener("click", async () => {
  if (!pdfDoc || pageNum >= pageCount) return;
  await goToPage(pageNum + 1);
});

bottomSearchBtn?.addEventListener("click", () => {
  const section =
    document.getElementById("searchSection") ||
    document.querySelector(".searchCard") ||
    document.getElementById("searchResults") ||
    searchInput;

  section?.scrollIntoView({ behavior: "smooth", block: "start" });

  setTimeout(() => {
    (searchInput ||
      document.getElementById("searchInput") ||
      document.getElementById("searchQuery"))?.focus?.();
  }, 250);
});

openFromLibraryBtn?.addEventListener("click", async () => {
  const id = librarySelect?.value;
  if (!id) return;

  try {
    cancelSearch();
    const rec = await loadPdfFromLibrary(id);
    if (!rec?.buffer) return;

    currentPdfId = rec.id;
    currentPdfName = rec.name || "";

    await openWithRetries(rec.buffer, { tries: 3, delayMs: 250 });
    setLibraryStatus("Opened ✅");
  } catch (err) {
    console.error(err);
    alert("Open failed. Check Console.");
  }
});

deleteFromLibraryBtn?.addEventListener("click", async () => {
  const id = librarySelect?.value;
  if (!id) {
    alert("Select a PDF first");
    return;
  }
  if (!confirm("Delete this PDF from the library?")) return;

  try {
    await deletePdfFromLibrary(id);
    await refreshLibrarySelectUI();
    setLibraryStatus("Deleted ✅");
  } catch (err) {
    console.error(err);
    alert("Delete failed. Check Console.");
  }
});

clearLibraryBtn?.addEventListener("click", async () => {
  if (!confirm("Clear ALL saved PDFs?")) return;

  try {
    await clearLibrary();
    await refreshLibrarySelectUI();
    setLibraryStatus("Library cleared ✅");
  } catch (err) {
    console.error(err);
    alert("Clear failed. Check Console.");
  }
});

feedbackBtn?.addEventListener("click", () => sendFeedbackMail());

sectionFilter?.addEventListener("input", applySectionsFilter);

searchBtn?.addEventListener("click", async () => {
  if (!pdfDoc) return;
  await runSearch(searchInput?.value || "");
});

searchInput?.addEventListener("keydown", async (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (!pdfDoc) return;
    await runSearch(searchInput?.value || "");
  }
});

askBtn?.addEventListener("click", () => {
  if (navigator.onLine) {
    handleAskAI();
  } else {
    handleAsk();
  }
});

readPageBtn?.addEventListener("click", () => {
  if (!requirePaid("Read aloud")) return;
  readCurrentPage();
});

readSectionBtn?.addEventListener("click", () => {
  if (!requirePaid("Read aloud")) return;
  readCurrentSection();
});

stopReadBtn?.addEventListener("click", () => {
  stopTts({ keepProgress: true });
  refreshResumeBtn();
});

resumeReadBtn?.addEventListener("click", resumeTts);

// Mic hold-to-talk
if (micBtn) {
  micBtn.disabled = false;

  micBtn.addEventListener("pointerdown", async (e) => {
    e.preventDefault();
    if (isHolding) return;
    isHolding = true;

    const ok = await ensureMicPermission();
    if (!ok) {
      setMicStatus("Mic permission denied.");
      isHolding = false;
      return;
    }

    if (!micReady) setupSpeechRecognition();
    if (!micReady) {
      isHolding = false;
      return;
    }

    setMicStatus("Listening…");
    startListening();
  });

  const endHold = (e) => {
    e.preventDefault();
    if (!isHolding) return;
    isHolding = false;
    stopListening();
  };

  micBtn.addEventListener("pointerup", endHold);
  micBtn.addEventListener("pointercancel", endHold);
  micBtn.addEventListener("pointerleave", endHold);
}


// ================================
// Pilot Subscription (paid gating)
// ================================
const PAID_KEY = "pohPilotPaid"; // "1" = paid, null = not paid

function isPaidUser() {
  return localStorage.getItem(PAID_KEY) === "1" || isUnlocked || isSubActive();
}

function unlockPilot() {
  localStorage.setItem(PAID_KEY, "1");
  isUnlocked = true;
  console.log("Pilot subscription unlocked");
}

function lockPilot() {
  localStorage.removeItem(PAID_KEY);
  isUnlocked = false;
  console.log("Pilot subscription locked");
}

window.unlockPilot = unlockPilot;
window.lockPilot = lockPilot;

// ================================
// StoreKit IAP (cordova-plugin-purchase) · 1.1.6 subscriptions
// ================================
// Lifetime PRO (old one-time purchase) stays valid forever via Restore.
// New users: PRO Yearly / PRO Monthly auto-renewable subscriptions.
// StoreKit 1 gives no expiry date on the device, so the subscription status is
// checked with Apple (App Store Server API) through our Cloudflare Worker.
const IAP_PRODUCT_ID = "com.alessiotedone.pohreader.pro";            // lifetime (non-consumable)
const SUB_YEARLY_ID = "com.tedonealessio.pohreader.pro.yearly";
const SUB_MONTHLY_ID = "com.tedonealessio.pohreader.pro.monthly";
const SUB_IDS = [SUB_YEARLY_ID, SUB_MONTHLY_ID];
const SUBS_URL = "https://poh-reader-subs.poh-reader.workers.dev";
const TERMS_URL = "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/";
const PRIVACY_URL = "https://tedonealessio-lgtm.github.io/poh-reader/privacy-policy.html";
const SUB_UNTIL_KEY = "pohSubUntil";   // ms timestamp: subscription valid until (from Apple)
const SUB_TX_KEY = "pohSubTx";         // a transaction id of the subscription, to re-check it
const SUB_CHECKED_KEY = "pohSubChecked";
const OFFLINE_GRACE_MS = 3 * 24 * 3600 * 1000; // keep PRO offline for 3 days past expiry if Apple can't be reached

function subUntil() { return Number(localStorage.getItem(SUB_UNTIL_KEY) || 0); }
function isSubActive() { return subUntil() > Date.now(); }

let subCheckBusy = null;
let restoring = false; // no "Welcome" alert during Restore (Restore shows its own)
const subChecked = new Set();
async function checkSubscription(txId, { announce = false } = {}) {
  if (!txId || SUBS_URL.startsWith("__")) return null;
  if (subCheckBusy) return subCheckBusy;
  subCheckBusy = (async () => {
    try {
      const r = await fetch(`${SUBS_URL}/subscription?tx=${encodeURIComponent(txId)}`, { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j.status === "unknown") return j; // 1.1.8b: this id is unknown to Apple, the caller tries the next one
      const wasPro = isPaidUser();
      localStorage.setItem(SUB_TX_KEY, String(txId));
      localStorage.setItem(SUB_CHECKED_KEY, String(Date.now()));
      if (j.active && j.expires) {
        localStorage.setItem(SUB_UNTIL_KEY, String(j.expires));
      } else {
        localStorage.setItem(SUB_UNTIL_KEY, String(j.expires || 0));
      }
      onEntitlementChanged();
      if (announce && !restoring && !wasPro && isPaidUser()) {
        window.hidePaywall?.();
        alert("Welcome to POH Reader PRO! ✈️");
      }
      return j;
    } catch (e) {
      console.warn("[IAP] subscription check failed", e);
      // offline: keep a short grace so PRO keeps working in the cockpit
      const until = subUntil();
      if (until && until <= Date.now() && until + OFFLINE_GRACE_MS > Date.now()) {
        localStorage.setItem(SUB_UNTIL_KEY, String(Date.now() + 3600 * 1000));
        onEntitlementChanged();
      }
      return null;
    } finally {
      setTimeout(() => { subCheckBusy = null; }, 0);
    }
  })();
  return subCheckBusy;
}

// ---- 1.1.8b: subscription check from StoreKit transactions ----
// verified() receives a VerifiedReceipt without .transactions, so the subscription
// transactions are read from StoreKit's local receipts instead.
const subFlows = new Map(); // ids key -> Promise<"answered" | "unknown" | "unreachable">
const subSleep = ms => new Promise(r => setTimeout(r, ms)); // 1.1.8c: own name, the app already has sleep()
function isSubTx(t) { return !!t && (t.products || []).some(p => SUB_IDS.includes(p.id)) && !!(t.transactionId || t.originalTransactionId); }
function subTxList(extra) {
  const out = isSubTx(extra) ? [extra] : [];
  try { for (const r of (CdvPurchase.store.localReceipts || [])) for (const t of (r.transactions || [])) if (isSubTx(t)) out.push(t); } catch (_) {}
  return out.sort((a, b) => (+b.purchaseDate || 0) - (+a.purchaseDate || 0));
}
function subIdsFrom(list) {
  const ids = [];
  for (const t of list) for (const id of [t.originalTransactionId, t.transactionId]) if (id && !ids.includes(String(id))) ids.push(String(id));
  return ids;
}
// one Worker call per id until Apple gives a real answer (the Worker reads all of the customer's subscriptions)
function checkSubIds(ids, force = false) {
  const key = ids.join("|");
  if (!force && subFlows.has(key)) return subFlows.get(key);
  const p = (async () => {
    let res = "unreachable";
    for (const id of ids) {
      while (subCheckBusy) { try { await subCheckBusy; } catch (_) {} await subSleep(20); }
      const j = await checkSubscription(id);
      if (!j) continue;                                   // network / server error
      if (j.status === "unknown") { res = "unknown"; continue; }
      return "answered";
    }
    return res;
  })();
  subFlows.set(key, p);
  p.finally(() => setTimeout(() => { if (subFlows.get(key) === p) subFlows.delete(key); }, 10 * 60 * 1000));
  return p;
}
// only a purchase made in the last 10 minutes, and only if our server cannot be reached:
// 48 h from the purchase time, then the normal check decides
function freshPurchaseGrace(t, id) {
  const pd = +t.purchaseDate || 0;
  if (!pd || Date.now() - pd > 10 * 60 * 1000) return;
  const until = pd + 48 * 3600 * 1000;
  if (subUntil() < until) {
    localStorage.setItem(SUB_UNTIL_KEY, String(until));
    localStorage.setItem(SUB_TX_KEY, String(id));
    localStorage.setItem(SUB_CHECKED_KEY, "0");
    onEntitlementChanged();
  }
}
function runSubCheck({ announce = false, fresh = null, force = false } = {}) {
  const list = subTxList(fresh);
  if (!list.length) return Promise.resolve("none");
  const ids = subIdsFrom(list), wasPro = isPaidUser();
  return checkSubIds(ids, force).then(res => {
    if (res === "unreachable" && isSubTx(fresh)) freshPurchaseGrace(fresh, ids[0]);
    if (announce && !restoring && !wasPro && isPaidUser()) { window.hidePaywall?.(); alert("Welcome to POH Reader PRO! ✈️"); }
    return res;
  });
}

// re-check on launch when the stored period is over (renewed? cancelled?) or once a day
async function recheckSubscriptionOnLaunch() {
  const tx = localStorage.getItem(SUB_TX_KEY);
  if (!tx) return;
  const last = Number(localStorage.getItem(SUB_CHECKED_KEY) || 0);
  if (subUntil() < Date.now() + 24 * 3600 * 1000 || Date.now() - last > 24 * 3600 * 1000) {
    await checkSubscription(tx);
  }
}

function onEntitlementChanged() {
  const pro = isPaidUser();
  updatePaywallUI();
  if (pro) enablePdfDependentControls(true);
  window.POHSystems?.refresh?.();
}

function priceOf(product) {
  const offer = product && product.offers && product.offers[0];
  const phases = (offer && offer.pricingPhases) || [];
  const regular = phases[phases.length - 1];
  const intro = phases.length > 1 ? phases[0] : null;
  return {
    price: regular ? regular.price : "",
    trial: !!(intro && (intro.paymentMode === "FreeTrial" || intro.priceMicros === 0)),
    trialPeriod: intro ? intro.billingPeriod : ""
  };
}

function trialText(iso) {
  const m = /^P(\d+)([DWMY])$/.exec(iso || "");
  if (!m) return "Free trial";
  const n = +m[1], u = { D: "day", W: "week", M: "month", Y: "year" }[m[2]];
  if (u === "week") return `${n * 7}-day free trial`;
  return `${n}-${u} free trial`;
}

function updatePlanPrices() {
  if (!window.CdvPurchase) return;
  const { store } = CdvPurchase;
  const y = store.get(SUB_YEARLY_ID), m = store.get(SUB_MONTHLY_ID);
  const py = priceOf(y), pm = priceOf(m);
  const set = (id, t) => { const el = document.getElementById(id); if (el && t) el.textContent = t; };
  set("pwYearPrice", py.price ? `${py.price} / year` : "");
  set("pwMonthPrice", pm.price ? `${pm.price} / month` : "");
  set("pwYearTrial", py.trial ? `${trialText(py.trialPeriod)}, then ${py.price} / year` : `${py.price} / year`);
  set("pwMonthTrial", pm.trial ? `${trialText(pm.trialPeriod)}, then ${pm.price} / month` : `${pm.price} / month`);
  const btn = document.getElementById("paywallSubscribeBtn");
  const sel = window.__pwPlan || SUB_YEARLY_ID;
  const p = sel === SUB_YEARLY_ID ? py : pm;
  if (btn) btn.textContent = p.trial ? "Start free trial" : "Subscribe";
}

document.addEventListener("deviceready", () => {
  if (!window.CdvPurchase) return;

  const { store, ProductType, Platform } = CdvPurchase;

  store.register([
    { id: IAP_PRODUCT_ID, type: ProductType.NON_CONSUMABLE, platform: Platform.APPLE_APPSTORE },
    { id: SUB_YEARLY_ID, type: ProductType.PAID_SUBSCRIPTION, platform: Platform.APPLE_APPSTORE },
    { id: SUB_MONTHLY_ID, type: ProductType.PAID_SUBSCRIPTION, platform: Platform.APPLE_APPSTORE },
  ]);

  store.when()
    .productUpdated(() => updatePlanPrices())
    .approved(transaction => {
      if (isSubTx(transaction)) runSubCheck({ announce: true, fresh: transaction }); // 1.1.8b
      transaction.verify();
    })
    .receiptsReady(() => runSubCheck())  // 1.1.8b: cold launch, once local receipts are loaded
    .receiptUpdated(() => runSubCheck()) // 1.1.8b: later changes
    .verified(receipt => {
      receipt.finish();

      // 1) lifetime PRO (unchanged logic)
      const product = store.get(IAP_PRODUCT_ID);
      if (product && product.owned) {
        const alreadyUnlocked = localStorage.getItem(PAID_KEY) === "1";
        localStorage.setItem(PAID_KEY, "1");
        isUnlocked = true;
        onEntitlementChanged();
        if (!alreadyUnlocked && !restoring) {
          window.hidePaywall?.();
          alert("Welcome to POH Reader PRO! ✈️");
        }
      }

      // 2) subscriptions: ask Apple (via our Worker) whether it is active (1.1.8b)
      runSubCheck({ announce: true });
    });

  store.initialize([Platform.APPLE_APPSTORE]);
});

async function purchasePro(productId) {
  if (!window.CdvPurchase) {
    alert("Store not available. Please try again.");
    return;
  }
  const { store, Platform } = CdvPurchase;
  const id = productId || window.__pwPlan || SUB_YEARLY_ID;
  const product = store.get(id, Platform.APPLE_APPSTORE);
  if (!product) {
    alert("Product not found. Check your connection and try again.");
    return;
  }
  const offer = product.getOffer ? product.getOffer() : product.offers[0];
  if (offer) store.order(offer);
}

async function restorePurchases() {
  if (!window.CdvPurchase) {
    alert("Store not available.");
    return;
  }
  const { store } = CdvPurchase;
  restoring = true;
  try {
  const err = await store.restorePurchases(); // 1.1.8b: returns an error, does not throw
  const subRes = await runSubCheck({ force: true });
  for (let i = 0; i < 16 && !isPaidUser(); i++) await subSleep(500); // lifetime arrives through verified()
  if (isPaidUser()) {
    window.hidePaywall?.();
    enablePdfDependentControls(true);
    alert("Purchase restored! ✈️");
  } else if (err) {
    alert("Restore failed: " + (err.message || "please try again later."));
  } else if (subRes === "unreachable") {
    alert("Could not check your subscription. Please check your internet connection and try again.");
  } else {
    alert("No active purchase found.");
  }
  } finally { restoring = false; }
}

window.purchasePro = purchasePro;
window.restorePurchases = restorePurchases;


function showPaywall(featureName = "this feature") {
  const overlay = document.getElementById("paywallOverlay");
  const msg = document.getElementById("paywallMsg");
  if (msg) msg.textContent = `Unlock ${featureName} with POH Reader PRO.`;
  updatePlanPrices();
  overlay?.removeAttribute("hidden");
}

function requirePaid(featureName) {
  if (isPaidUser()) return true;
  showPaywall(featureName);
  return false;
}

// POH Reader 1.1.5 · Systems: PRO gate
if (window.POHSystems) {
  POHSystems.configure({ isPro: () => isPaidUser(), showPaywall: () => requirePaid("Systems") });
}

(function initPaywallUI() {
  const overlay = document.getElementById("paywallOverlay");
  const closeBtn = document.getElementById("paywallClose");
  const subscribeBtn = document.getElementById("paywallSubscribeBtn");
  const alreadyBtn = document.getElementById("paywallAlreadyBtn");

  window.__pwPlan = SUB_YEARLY_ID;
  document.querySelectorAll(".pwPlan").forEach(el => {
    el.addEventListener("click", () => {
      window.__pwPlan = el.dataset.plan;
      document.querySelectorAll(".pwPlan").forEach(x => x.setAttribute("aria-pressed", String(x === el)));
      updatePlanPrices();
    });
  });
  const terms = document.getElementById("pwTerms"), privacy = document.getElementById("pwPrivacy");
  if (terms) terms.href = TERMS_URL;
  if (privacy) privacy.href = PRIVACY_URL;

  if (subscribeBtn) { subscribeBtn.removeAttribute("href"); subscribeBtn.addEventListener("click", (e) => { e.preventDefault(); purchasePro(window.__pwPlan); }); }

  function hidePaywall() {
    overlay?.setAttribute("hidden", "");
  }

  closeBtn?.addEventListener("click", hidePaywall);
  closeBtn?.addEventListener("pointerup", hidePaywall);
  closeBtn?.addEventListener("touchend", (e) => { e.preventDefault(); hidePaywall(); }, { passive: false });

  // Tap outside closes
  overlay?.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) hidePaywall();
  });
  overlay?.addEventListener("click", (e) => {
    if (e.target === overlay) hidePaywall();
  });

  alreadyBtn?.addEventListener("click", () => {
    restorePurchases();
  });

  window.hidePaywall = hidePaywall;
})();

// =====================
// License persistence
// =====================
const LICENSE_DB = "poh_reader";
const LICENSE_STORE = "kv";
const LICENSE_KEY = "pohPilotPaid";

let isUnlocked = false;

function openLicenseDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(LICENSE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LICENSE_STORE)) {
        db.createObjectStore(LICENSE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function licenseGet(key) {
  const db = await openLicenseDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LICENSE_STORE, "readonly");
    const store = tx.objectStore(LICENSE_STORE);
    const r = store.get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function licenseSet(key, value) {
  const db = await openLicenseDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LICENSE_STORE, "readwrite");
    const store = tx.objectStore(LICENSE_STORE);
    const r = store.put(value, key);
    r.onsuccess = () => resolve(true);
    r.onerror = () => reject(r.error);
  });
}

async function loadLicenseState() {
  // 1) localStorage fast path
  const ls = localStorage.getItem(LICENSE_KEY);
  if (ls === "1") {
    isUnlocked = true;
    // Backfill IDB (best-effort)
    try { await licenseSet(LICENSE_KEY, true); } catch {}
    return true;
  }

  // 2) IndexedDB fallback
  try {
    const v = await licenseGet(LICENSE_KEY);
    isUnlocked = (v === true);
    if (isUnlocked) localStorage.setItem(LICENSE_KEY, "1");
    return isUnlocked;
  } catch {
    isUnlocked = false;
    return false;
  }
}

async function setUnlocked(value) {
  isUnlocked = !!value;

  if (isUnlocked) localStorage.setItem(LICENSE_KEY, "1");
  else localStorage.removeItem(LICENSE_KEY);

  try { await licenseSet(LICENSE_KEY, isUnlocked); } catch {}

  updatePaywallUI();
}

function updatePaywallUI() {
  // Overlay exists in your HTML
const overlay = document.getElementById("paywallOverlay");
if (overlay && isPaidUser()) overlay.hidden = true;   // only force-hide when unlocked
// if NOT unlocked → do nothing (keep it hidden unless user triggers it)

  // Gate buttons (only if they exist)
  // askBtn already declared above
  if (askBtn) askBtn.disabled = !isPaidUser();

  // Your mobile bottom "Read page" button is bottomSearch
  const readBtnMobile = document.getElementById("bottomSearch");
  if (readBtnMobile) readBtnMobile.disabled = !isPaidUser();

  // If you also have a desktop read button, gate it too (optional)
  const readBtn = document.getElementById("readBtn");
  if (readBtn) readBtn.disabled = !isPaidUser();
}

// =====================================================
// Startup
// =====================================================
window.addEventListener("DOMContentLoaded", async () => {
  await loadLicenseState();
  updatePaywallUI();
  recheckSubscriptionOnLaunch(); // 1.1.6c: subscription still active?

  // ================================
// Welcome overlay (first run)
// ================================
const WELCOME_KEY = "pohWelcomeSeen2";
 
function hideWelcome() {
  document.getElementById("welcomeOverlay")?.setAttribute("hidden", "");
  localStorage.setItem(WELCOME_KEY, "1");
}
 
(function initWelcomeUI() {
  const overlay  = document.getElementById("welcomeOverlay");
  const splash   = document.getElementById("wSplash");
  const card     = document.getElementById("wCard");
  const closeBtn = document.getElementById("welcomeClose");
  const continueBtn = document.getElementById("welcomeContinueBtn");
 
  // Only show on first run
  if (localStorage.getItem(WELCOME_KEY) === "1") return;
 
  overlay?.removeAttribute("hidden");
 
  // After 1.2 s: fade out splash, fade in card
  setTimeout(() => {
    splash?.classList.add("wFadeOut");
 
    setTimeout(() => {
      if (splash) splash.style.display = "none";
      if (card) {
        card.style.display = "block";
        card.removeAttribute("aria-hidden");
        // trigger animation
        requestAnimationFrame(() => card.classList.add("wVisible"));
      }
    }, 400); // matches wFadeOut duration
 
  }, 1200);
 
  closeBtn?.addEventListener("click", hideWelcome);
  continueBtn?.addEventListener("click", hideWelcome);
 
  overlay?.addEventListener("click", (e) => {
    if (e.target === overlay) hideWelcome();
  });
})();
 

  if (speedRange) speedRange.value = "0.9";

  await refreshLibrarySelectUI();
  await restoreLastPdfOnStartup();

  setMicStatus("Mic ready. Hold to talk.");
  refreshResumeBtn();

// Theme: follows the iPhone/iPad light-dark setting via CSS (prefers-color-scheme). Toggle removed in 1.1.5.
const root = document.documentElement;
document.documentElement.removeAttribute("data-theme");
try { localStorage.removeItem("pohTheme"); } catch (_) {}

// Debug helpers
window.__POH = window.__POH || {};
window.__POH.getPageTextForTts = getPageTextForTts;
window.__POH.pageNum = () => pageNum;
window.__POH.renderBestPlaces = renderBestPlaces;
window.goToPage = goToPage;
window.closeAllSheets = () => {
  document.querySelectorAll('.bottomSheet').forEach(s => s.classList.remove('sheetOpen'));
  document.getElementById('sheetBackdrop')?.classList.remove('backdropVisible');
};

// Register Service Worker (GitHub Pages-safe)
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js")
      .then((reg) => console.log("[SW] registered:", reg.scope))
      .catch((err) => console.error("[SW] registration failed:", err));
  });
}
});

/* ============================================================
   MOBILE BOTTOM SHEET SYSTEM
   Add this entire block at the END of app.js,
   replacing the old "Bottom Dock Collapse / Expand" section
   ============================================================ */


// ── Pinch-to-zoom + pan on PDF canvas ────────────────────────
(function initPinchZoom() {
  const viewer = document.querySelector('.viewer');
  const canvas = document.getElementById('canvas');
  if (!viewer || !canvas) return;
  let scale = 1, panX = 0, panY = 0;
  let lastDist = null, lastMidX = 0, lastMidY = 0;
  let lastSingleX = null, lastSingleY = null;
  function applyTransform() {
    canvas.style.transform = "translate(" + panX + "px, " + panY + "px) scale(" + scale + ")";
    canvas.style.transformOrigin = 'top left';
  }
  function resetTransform() {
    scale = 1; panX = 0; panY = 0; applyTransform();
  }
  window.__resetPinchZoom = resetTransform;
  viewer.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      lastDist = Math.sqrt(dx*dx + dy*dy);
      lastMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      lastMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      lastSingleX = null; lastSingleY = null;
    } else if (e.touches.length === 1 && scale > 1.05) {
      lastSingleX = e.touches[0].clientX;
      lastSingleY = e.touches[0].clientY;
    }
  }, { passive: true });
  viewer.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && lastDist) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.sqrt(dx*dx + dy*dy);
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const delta = dist / lastDist;
      const rect = canvas.getBoundingClientRect();
      panX += (midX - rect.left) * (1 - delta) + (midX - lastMidX);
      panY += (midY - rect.top) * (1 - delta) + (midY - lastMidY);
      scale = Math.min(Math.max(scale * delta, 0.8), 5.0);
      lastDist = dist; lastMidX = midX; lastMidY = midY;
      applyTransform();
    } else if (e.touches.length === 1 && scale > 1.05 && lastSingleX !== null) {
      panX += e.touches[0].clientX - lastSingleX;
      panY += e.touches[0].clientY - lastSingleY;
      lastSingleX = e.touches[0].clientX;
      lastSingleY = e.touches[0].clientY;
      applyTransform();
    }
  }, { passive: true });
  viewer.addEventListener('touchend', (e) => {
    if (e.touches.length < 2) lastDist = null;
    if (e.touches.length === 1 && scale > 1.05) {
      lastSingleX = e.touches[0].clientX;
      lastSingleY = e.touches[0].clientY;
    }
    if (e.touches.length === 0) {
      lastSingleX = null; lastSingleY = null;
      if (scale < 1.05) resetTransform();
    }
  }, { passive: true });
})();

// ── POH Reader 1.1.6d · page navigation: swipe, arrows (iPad / Mac), keyboard, trackpad ──
(function initPageNav() {
  const viewer = document.querySelector(".viewer");
  if (!viewer || !canvas) return;
  const prevBtn = document.getElementById("viewPrev");
  const nextBtn = document.getElementById("viewNext");
  const pageInput = document.getElementById("viewPage");
  const totalEl = document.getElementById("viewTotal");
  let busy = false;

  const zoomed = () => {
    const m = /scale\(([\d.]+)\)/.exec(canvas.style.transform || "");
    return m ? parseFloat(m[1]) > 1.05 : false;
  };

  async function turn(dir, animate) {
    if (!pdfDoc || busy) return;
    const target = pageNum + dir;
    if (target < 1 || target > pageCount) { bounce(dir); return; }
    busy = true;
    try {
      if (animate) {
        canvas.style.transition = "transform .14s ease-out, opacity .14s ease-out";
        canvas.style.transform = `translateX(${dir > 0 ? -60 : 60}px)`;
        canvas.style.opacity = "0.25";
        await new Promise(r => setTimeout(r, 140));
      }
      await goToPage(target);
      if (animate) {
        canvas.style.transition = "none";
        canvas.style.transform = `translateX(${dir > 0 ? 60 : -60}px)`;
        canvas.style.opacity = "0.25";
        canvas.getBoundingClientRect(); // reflow
        canvas.style.transition = "transform .18s ease-out, opacity .18s ease-out";
        canvas.style.transform = "translate(0px, 0px) scale(1)";
        canvas.style.opacity = "1";
        setTimeout(() => { canvas.style.transition = ""; }, 200);
      }
    } finally {
      canvas.style.opacity = "1";
      busy = false;
      syncNav();
    }
  }
  function bounce(dir) {
    canvas.style.transition = "transform .12s ease-out";
    canvas.style.transform = `translateX(${dir > 0 ? -18 : 18}px)`;
    setTimeout(() => {
      canvas.style.transform = "translate(0px, 0px) scale(1)";
      setTimeout(() => { canvas.style.transition = ""; }, 130);
    }, 120);
  }
  window.__turnPage = turn;

  function syncNav() {
    const has = !!pdfDoc;
    if (prevBtn) prevBtn.disabled = !has || pageNum <= 1;
    if (nextBtn) nextBtn.disabled = !has || pageNum >= pageCount;
    if (pageInput && document.activeElement !== pageInput) pageInput.value = has ? String(pageNum) : "";
    if (pageInput) pageInput.disabled = !has;
    if (totalEl) totalEl.textContent = has ? String(pageCount) : "–";
  }
  // keep in sync with every page change (buttons, search results, sections, swipe)
  if (pageInfo) new MutationObserver(syncNav).observe(pageInfo, { childList: true, characterData: true, subtree: true });
  syncNav();

  prevBtn?.addEventListener("click", () => turn(-1, true));
  nextBtn?.addEventListener("click", () => turn(1, true));
  pageInput?.addEventListener("change", async () => {
    const n = parseInt(pageInput.value, 10);
    if (pdfDoc && n >= 1 && n <= pageCount) await goToPage(n);
    syncNav();
    pageInput.blur();
  });

  // swipe left / right (one finger, not zoomed)
  let sx = null, sy = null, st = 0, dragging = false;
  viewer.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || zoomed() || !pdfDoc) { sx = null; return; }
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; st = Date.now(); dragging = false;
  }, { passive: true });
  viewer.addEventListener("touchmove", (e) => {
    if (sx === null || e.touches.length !== 1) { sx = null; return; }
    const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
    if (!dragging && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) dragging = true;
    if (dragging) {
      canvas.style.transition = "none";
      canvas.style.transform = `translateX(${dx * 0.5}px)`;
    }
  }, { passive: true });
  viewer.addEventListener("touchend", (e) => {
    if (sx === null) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy, dt = Date.now() - st;
    const wasDragging = dragging;
    sx = null; dragging = false;
    if (!wasDragging) return;
    const fast = Math.abs(dx) > 40 && dt < 300;
    if ((Math.abs(dx) > 70 || fast) && Math.abs(dx) > Math.abs(dy) * 1.4) {
      turn(dx < 0 ? 1 : -1, true);
    } else {
      canvas.style.transition = "transform .15s ease-out";
      canvas.style.transform = "translate(0px, 0px) scale(1)";
      setTimeout(() => { canvas.style.transition = ""; }, 160);
    }
  }, { passive: true });

  // keyboard (Mac / iPad keyboard): ← → PageUp PageDown
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (/INPUT|TEXTAREA|SELECT/.test(tag) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector(".pohsys-ov")) return; // Systems open
    if (e.key === "ArrowRight" || e.key === "PageDown") { e.preventDefault(); turn(1, true); }
    else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); turn(-1, true); }
  });

  // trackpad two-finger horizontal swipe (Mac)
  let acc = 0, cool = 0;
  viewer.addEventListener("wheel", (e) => {
    if (!pdfDoc || zoomed()) return;
    if (Math.abs(e.deltaX) < Math.abs(e.deltaY) * 1.5) { acc = 0; return; }
    const now = Date.now();
    if (now < cool) return;
    acc += e.deltaX;
    if (Math.abs(acc) > 80) { turn(acc > 0 ? 1 : -1, true); acc = 0; cool = now + 600; }
  }, { passive: true });
})();

// ── Send feedback by email (replaces "Copy Feedback") ──
const FEEDBACK_TO = "tedone.alessio@gmail.com";
function sendFeedbackMail() {
  const section =
    typeof currentSectionIndex !== "undefined" && currentSectionIndex >= 0 && sectionRanges[currentSectionIndex]
      ? sectionRanges[currentSectionIndex].title : "";
  const body =
    "Hi Alessio,\n\n[Write your feedback here]\n\n\n" +
    "— — —\n" +
    `PDF: ${currentPdfName || "—"}\n` +
    `Page: ${pdfDoc ? `${pageNum}/${pageCount}` : "—"}\n` +
    (section ? `Section: ${section}\n` : "") +
    `Device: ${navigator.userAgent}\n`;
  const url = "mailto:" + FEEDBACK_TO + "?subject=" + encodeURIComponent("POH Reader feedback") + "&body=" + encodeURIComponent(body);
  const a = document.createElement("a");
  a.href = url; a.target = "_blank"; a.rel = "noopener";
  document.body.appendChild(a); a.click(); a.remove();
}
document.getElementById("feedbackBtnSheet")?.addEventListener("click", sendFeedbackMail);

window.__openFromSheet = async (id) => {
  try {
    const rec = await loadPdfFromLibrary(id);
    if (!rec?.buffer) return;
    currentPdfId = rec.id;
    currentPdfName = rec.name || "";
    await openWithRetries(rec.buffer, { tries: 3, delayMs: 250 });
    setLibraryStatus("Opened ✅");
    window.closeAllSheets?.();
  } catch (err) { console.error(err); }
};

window.__deleteFromSheet = async (id) => {
  if (!confirm("Delete this PDF?")) return;
  try {
    await deletePdfFromLibrary(id);
    await refreshLibrarySelectUI();
    setLibraryStatus("Deleted ✅");
  } catch (err) { console.error(err); }
};

// ── Mobile Bottom Sheet System ────────────────────────────────
(function initMobileSheets() {
  const isMobile = () => window.innerWidth <= 768;

  // Sheet elements
  const backdrop     = document.getElementById("sheetBackdrop");
  const librarySheet = document.getElementById("librarySheet");
  const searchSheet  = document.getElementById("searchSheet");
  const askSheet     = document.getElementById("askSheet");

  // Action bar buttons
  const mabPrev    = document.getElementById("mabPrev");
  const mabNext    = document.getElementById("mabNext");
  const mabUpload  = document.getElementById("mabUpload");
  const mabLibrary = document.getElementById("mabLibrary");
  const mabSearch  = document.getElementById("mabSearch");
  const mabAsk     = document.getElementById("mabAsk");

  // Sheet close buttons
  const libraryClose = document.getElementById("librarySheetClose");
  const searchClose  = document.getElementById("searchSheetClose");
  const askClose     = document.getElementById("askSheetClose");

  // TTS mini bar
  const ttsMiniBar   = document.getElementById("ttsMiniBar");
  const ttsBarLabel  = document.getElementById("ttsBarLabel");
  const ttsBarStop   = document.getElementById("ttsBarStop");
  const ttsBarResume = document.getElementById("ttsBarResume");

  let activeSheet = null;

  function openSheet(sheet) {
    if (!isMobile()) return;
    if (activeSheet && activeSheet !== sheet) closeSheet(activeSheet, false);
    activeSheet = sheet;
    sheet?.classList.add("sheetOpen");
    backdrop?.classList.add("backdropVisible");
  }

  function closeSheet(sheet, clearActive = true) {
    sheet?.classList.remove("sheetOpen");
    if (clearActive) {
      backdrop?.classList.remove("backdropVisible");
      activeSheet = null;
    }
  }

  function closeAll() {
    [librarySheet, searchSheet, askSheet].forEach(s => closeSheet(s, false));
    backdrop?.classList.remove("backdropVisible");
    activeSheet = null;
  }

  // Backdrop tap closes
  backdrop?.addEventListener("click", closeAll);

  // Open buttons
  mabLibrary?.addEventListener("click", () => openSheet(librarySheet));
  mabSearch?.addEventListener("click",  () => openSheet(searchSheet));
  mabAsk?.addEventListener("click",     () => openSheet(askSheet));

  // Close buttons
  libraryClose?.addEventListener("click", closeAll);
  searchClose?.addEventListener("click",  closeAll);
  askClose?.addEventListener("click",     closeAll);

  // Nav buttons
  mabPrev?.addEventListener("click", async () => {
    if (!pdfDoc || pageNum <= 1) return;
    await goToPage(pageNum - 1);
  });

  mabNext?.addEventListener("click", async () => {
    if (!pdfDoc || pageNum >= pageCount) return;
    await goToPage(pageNum + 1);
  });

  // Upload
mabUpload?.addEventListener("click", (e) => {
    e.preventDefault();
    const f = document.getElementById("file");
    if (f) {
      f.value = "";
      f.click();
    }
  });

  // TTS mini bar: auto-show/hide when reading
  // Patch into the existing refreshResumeBtn cycle
  const _origRefreshResumeBtn = window.__origRefreshResumeBtn || null;

  function updateTtsMiniBar() {
    if (!isMobile() || !ttsMiniBar) return;

    if (ttsSpeaking) {
      ttsMiniBar.classList.add("ttsActive");
      if (ttsBarLabel) {
        const section = getSectionForPage(pageNum);
        ttsBarLabel.textContent = section
          ? `Reading: ${section}`
          : `Reading page ${pageNum}`;
      }
    } else {
      ttsMiniBar.classList.remove("ttsActive");
    }

    if (ttsBarResume) {
      ttsBarResume.style.display = (!ttsSpeaking && lastReadProgress && (lastReadProgress.offset || 0) > 0)
        ? "grid" : "none";
    }
  }

  // Hook TTS mini bar into stop/resume buttons
  ttsBarStop?.addEventListener("click", () => {
    stopTts({ keepProgress: true });
    updateTtsMiniBar();
  });

  ttsBarResume?.addEventListener("click", async () => {
    await resumeTts();
    updateTtsMiniBar();
  });

  // Periodically sync mini bar state
  setInterval(updateTtsMiniBar, 600);

  // Swipe down to close sheets
  let touchStartY = 0;

  [librarySheet, searchSheet, askSheet].forEach(sheet => {
    if (!sheet) return;
    const handle = sheet.querySelector(".sheetHandle");
    if (!handle) return;

    handle.addEventListener("touchstart", (e) => {
      touchStartY = e.touches[0].clientY;
    }, { passive: true });

    handle.addEventListener("touchmove", (e) => {
      const dy = e.touches[0].clientY - touchStartY;
      if (dy > 60) closeAll();
    }, { passive: true });
  });

  // Auto-close sheet after section/search jump
  const origGoToPage = window.__origGoToPage;

  // Close ask sheet after asking (keep results visible briefly)
  // askBtn already declared above
  if (askBtn) {
    const origClick = askBtn.onclick;
    askBtn.addEventListener("click", () => {
      // Sheet stays open to show results — user closes manually
    });
  }

  // After search result click, close sheet
  // searchResults already declared above
  if (searchResults) {
    searchResults.addEventListener("click", (e) => {
      if (e.target.closest(".hit")) {
        setTimeout(closeAll, 300);
      }
    });
  }

  // After section click, close sheet
  // sectionsList already declared above
  if (sectionsList) {
    sectionsList.addEventListener("click", (e) => {
      if (e.target.closest(".sectionBtn")) {
        setTimeout(closeAll, 300);
      }
    });
  }

  // Disable action bar buttons until PDF loaded
  function syncActionBarState() {
    const hasPdf = !!pdfDoc;
    if (mabPrev) mabPrev.disabled = !hasPdf || pageNum <= 1;
    if (mabNext) mabNext.disabled = !hasPdf || pageNum >= pageCount;
  }

  setInterval(syncActionBarState, 500);

  // ── Wire Sheet-suffixed IDs to core functions ──────────────
  // Search sheet
  const searchInputSheet = document.getElementById("searchInputSheet");
  const searchBtnSheet = document.getElementById("searchBtnSheet");
  const searchResultsSheet = document.getElementById("searchResultsSheet");

  searchBtnSheet?.addEventListener("click", async () => {
    if (!pdfDoc) return;
    const q = searchInputSheet?.value || "";
    if (!q) return;
    if (searchResultsSheet) searchResultsSheet.innerHTML = `<div style="opacity:.7;font-size:12px;">Searching…</div>`;
    searchCancelToken.cancel = false;
    const ql = q.toLowerCase();
    const hits = [];
    for (let p = 1; p <= pageCount; p++) {
      if (searchCancelToken.cancel) break;
      const text = await getPageText(p);
      if (text) {
        const pos = text.toLowerCase().indexOf(ql);
        if (pos >= 0) {
          hits.push({ page: p, context: text.slice(Math.max(0,pos-80), pos+q.length+120) });
          if (hits.length >= 60) break;
        }
      }
      if (p % 12 === 0) await sleep(0);
    }
    if (!searchResultsSheet) return;
    if (!hits.length) {
      searchResultsSheet.innerHTML = `
        <div style="opacity:.7;font-size:12px;">No exact matches for "${escapeHtml(q)}".</div>
        <div style="opacity:.85;font-size:12px;margin-top:8px;">Ask (PRO) understands natural language and can often find this even with different wording.</div>
        <button id="tryAskFromSearchSheet" style="width:100%;margin-top:8px;">Try Ask →</button>
      `;
      document.getElementById("tryAskFromSearchSheet")?.addEventListener("click", () => {
        if (questionSheet) questionSheet.value = q;
        openSheet(askSheet);
        askBtnSheet?.click();
      });
      return;
    }
    const wrap = document.createElement("div");
    for (const h of hits) {
      const item = document.createElement("div");
      item.className = "hit";
      item.innerHTML = `<div style="font-weight:600;">Page ${h.page}</div><div style="opacity:.8;font-size:12px;margin-top:6px;">${escapeHtml(h.context)}</div>`;
      item.addEventListener("click", async () => { await goToPage(h.page); setTimeout(closeAll, 300); });
      wrap.appendChild(item);
    }
    searchResultsSheet.innerHTML = "";
    searchResultsSheet.appendChild(wrap);
  });

  searchInputSheet?.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") { e.preventDefault(); searchBtnSheet?.click(); }
  });

  // Ask sheet
  const questionSheet = document.getElementById("questionSheet");
  const askBtnSheet = document.getElementById("askBtnSheet");
  const answerSheet = document.getElementById("answerSheet");
  const bestPlacesWrapSheet = document.getElementById("bestPlacesWrapSheet");
  const bestPlacesSheet = document.getElementById("bestPlacesSheet");

  askBtnSheet?.addEventListener("click", async () => {
    if (!requirePaid("Ask")) return;
    const q = (questionSheet?.value || "").trim();
    if (!q || !pdfDoc) return;
    if (answerSheet) answerSheet.innerHTML = `<div style="opacity:.85;">Thinking…</div>`;
    if (bestPlacesWrapSheet) bestPlacesWrapSheet.style.display = "none";
    const { hits, done } = await runLocalAskIncremental(q, { timeBudgetMs: 1200, maxReturn: 7 });
    if (!hits.length) {
      if (answerSheet) answerSheet.innerHTML = `<div style="font-weight:700;">No strong matches found.</div><div style="opacity:.8;margin-top:8px;">Try shorter keywords.</div>`;
      return;
    }
    if (bestPlacesWrapSheet && bestPlacesSheet) {
    bestPlacesWrapSheet.style.display = "block";
      bestPlacesSheet.innerHTML = hits.map((h, idx) => `
        <div class="bestPlaceCard">
          <div class="bestPlaceTitle">${idx+1}. ${escapeHtml(h.sectionTitle||"Best place to look")}</div>
          ${h.excerpt ? `<div class="bestPlaceExcerpt">${escapeHtml(h.excerpt)}</div>` : ""}
          <div class="bestPlaceActions">
            <button class="bestPlaceBtn" onclick="window.goToPage(${h.page});setTimeout(window.closeAllSheets,300);">Jump p.${h.page}</button>
            <button class="bestPlaceBtn" onclick="window.readPageBtnSheet_click(${h.page})">Read</button>
          </div>
        </div>`).join("");
    }
    if (navigator.onLine) {
      try {
        const aiAnswer = await askAI(q, hits);
        if (answerSheet) {
          const formatted = formatAIText(aiAnswer);
          answerSheet.innerHTML = `<div style="line-height:1.5;">${formatted}</div>`;
        }
        return;
      } catch (err) {
        console.error("AI Ask (sheet) failed, falling back to offline:", err);
      }
    }
    if (answerSheet) answerSheet.innerHTML = done ? "" : `<button id="askMoreBtnSheet">Search more</button>`;
    document.getElementById("askMoreBtnSheet")?.addEventListener("click", () => askBtnSheet?.click());
  });

  window.readPageBtnSheet_click = async (p) => {
    if (!requirePaid("Read aloud")) return;
    await goToPage(p);
    const text = await getPageTextForTts(p);
    await speakChunked(text || "No readable text.", { page: p, label: "page" }, { resume: false });
  };

  // TTS sheet buttons
  document.getElementById("readPageBtnSheet")?.addEventListener("click", () => {
    if (!requirePaid("Read aloud")) return;
    readCurrentPage();
  });
  document.getElementById("readSectionBtnSheet")?.addEventListener("click", () => {
    if (!requirePaid("Read aloud")) return;
    readCurrentSection();
  });
  document.getElementById("stopReadBtnSheet")?.addEventListener("click", () => {
    stopTts({ keepProgress: true });
    refreshResumeBtn();
  });
  document.getElementById("resumeReadBtnSheet")?.addEventListener("click", resumeTts);
  document.getElementById("translateBtnSheet")?.addEventListener("click", async () => {
    if (!requirePaid("Translate")) return;
    const output = document.getElementById("translateOutputSheet");
    const langSelect = document.getElementById("translateLangSheet");
    const lang = langSelect ? langSelect.value : "German";
    if (!pdfDoc) {
      if (output) output.innerHTML = "<div style=\"opacity:.85;\">Load a PDF first.</div>";
      return;
    }
    if (!navigator.onLine) {
      if (output) output.innerHTML = "<div style=\"opacity:.85;\">Translation requires an internet connection.</div>";
      return;
    }
    if (output) output.innerHTML = "<div style=\"opacity:.85;\">Translating page " + pageNum + "…</div>";
    try {
      const text = await getPageText(pageNum);
      if (!text) {
        if (output) output.innerHTML = "<div style=\"opacity:.85;\">No readable text on this page.</div>";
        return;
      }
      const response = await fetch(AI_BACKEND_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "translate", targetLanguage: lang, pageText: text.slice(0, 4000) }),
      });
      if (!response.ok) throw new Error("Translation request failed");
      const data = await response.json();
      if (output) {
        const formatted = formatAIText(data.result || "");
        output.innerHTML = "<div style=\"line-height:1.5;\">" + formatted + "</div>";
      }
    } catch (err) {
      console.error("Translate failed:", err);
      if (output) output.innerHTML = "<div style=\"opacity:.85;\">Translation failed. Check your connection and try again.</div>";
    }
  });

  // Speed sheet sync
  const speedRangeSheet = document.getElementById("speedRangeSheet");
  speedRangeSheet?.addEventListener("input", () => {
    if (speedRange) speedRange.value = speedRangeSheet.value;
  });

  // Sections sheet
  const sectionFilterSheet = document.getElementById("sectionFilterSheet");
  const sectionsListSheet = document.getElementById("sectionsListSheet");

  sectionFilterSheet?.addEventListener("input", () => {
    const q = (sectionFilterSheet.value || "").trim().toLowerCase();
    sectionsListSheet?.querySelectorAll("button.sectionBtn").forEach(btn => {
      btn.style.display = !q || btn.textContent.toLowerCase().includes(q) ? "" : "none";
    });
  });

  // Sync sections list to sheet when PDF loads
  const _origBuildOutline = window.__origBuildOutline;
  function syncSectionsToSheet() {
    if (!sectionsListSheet || !sectionsList) return;
    sectionsListSheet.innerHTML = "";
    sectionRanges.forEach((s, i) => {
      const btn = document.createElement("button");
      btn.className = "sectionBtn";
      btn.style.cssText = "width:100%;text-align:left;";
      const indent = s.level ? "&nbsp;".repeat(Math.min(6, s.level) * 2) : "";
      btn.innerHTML = `${indent}${escapeHtml(s.title)} <span style="opacity:.7;">(p.${s.start})</span>`;
      btn.addEventListener("click", async () => {
        currentSectionIndex = i;
        await goToPage(s.start);
        setTimeout(closeAll, 300);
      });
      sectionsListSheet.appendChild(btn);
    });
  }

  // Poll for sections to appear/update (after PDF loads or switched)
  let _lastSyncedSectionCount = -1;
  let _lastSyncedFirstTitle = "";
  setInterval(() => {
    if (!sectionsListSheet) return;
    const firstTitle = sectionRanges[0]?.title || "";
    const changed =
      sectionRanges.length !== _lastSyncedSectionCount ||
      firstTitle !== _lastSyncedFirstTitle;
    if (changed) {
      syncSectionsToSheet();
      _lastSyncedSectionCount = sectionRanges.length;
      _lastSyncedFirstTitle = firstTitle;
    }
  }, 800);

  // Mic sheet button
  const micBtnSheet = document.getElementById("micBtnSheet");
  const micStatusSheet = document.getElementById("micStatusSheet");
  if (micBtnSheet) {
    micBtnSheet.addEventListener("pointerdown", async (e) => {
      e.preventDefault();
      if (isHolding) return;
      isHolding = true;
      const ok = await ensureMicPermission();
      if (!ok) { if (micStatusSheet) micStatusSheet.textContent = "Mic permission denied."; isHolding = false; return; }
      if (!micReady) setupSpeechRecognition();
      if (!micReady) { isHolding = false; return; }
      if (micStatusSheet) micStatusSheet.textContent = "Listening…";
      startListening();
    });
    const endHoldSheet = (e) => {
      e.preventDefault();
      if (!isHolding) return;
      isHolding = false;
      stopListening();
      if (micStatusSheet) micStatusSheet.textContent = "Mic ready. Hold to talk.";
    };
    micBtnSheet.addEventListener("pointerup", endHoldSheet);
    micBtnSheet.addEventListener("pointercancel", endHoldSheet);
    micBtnSheet.addEventListener("pointerleave", endHoldSheet);
  }

})();