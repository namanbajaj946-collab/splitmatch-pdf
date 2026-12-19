(function(){
  "use strict";
  const IS_PAID = false;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  // Ensure PDF.js works 100% locally via inline fake worker (zero CORS / file:// errors)
  if (window.pdfjsLib) {
    if (!window.pdfjsWorker) {
      // On public web site where worker file is served from same origin
      const wk = document.currentScript && document.currentScript.getAttribute("data-worker-src");
      if (wk) window.pdfjsLib.GlobalWorkerOptions.workerSrc = wk;
    }
  }

  const state = {
    rawBytes: null,
    pdfDoc: null,
    fileName: "",
    pageCount: 0,
    pagesData: [], // { pageNum, width, height, fullText, items:[{str, x1, y1, x2, y2}] }
    currentPage: 1,
    activeZoneTarget: 1, // 1 or 2
    showTextBoxes: false,
    zone1: null, // {x1,y1,x2,y2} normalized 0..1
    zone2: null,
    mode: "zone", // zone | label | roster | fixed
    carryBlank: true,
    labelRule: "INVOICE #:\\s*([A-Z0-9-]+)",
    labelBehavior: "value-change", // value-change | page-marker
    fixedN: 1,
    fixedRenameBy: "zone1", // zone1 | label | roster | seq
    rosterText: "",
    rosterHeaders: [],
    rosterRows: [],
    rosterMatchCol: "",
    rosterMatchCol2: "",
    groupNonAdjacent: true,
    isolateReview: true,
    template: "{{Value}}",
    sep: "_",
    caseMode: "keep",
    addPrefix: false,
    chunks: [],
    missingRoster: [],
    isScannedWarning: false,
    dragStart: null,
    dragCurrent: null
  };

  function safeStorageGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function safeStorageSet(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }

  function setStatus(msg, kind) {
    const el = $("#smStatusBanner");
    if (!el) return;
    if (!msg) { el.className = "sm-banner sm-hidden"; el.textContent = ""; return; }
    const cls = kind === "err" ? "sm-banner-err" : kind === "warn" ? "sm-banner-warn" : kind === "ok" ? "sm-banner-ok" : "sm-banner-info";
    el.className = "sm-banner " + cls;
    el.textContent = msg;
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
  }

  function ensureUniquePath(entryPath, usedSet) {
    const key = entryPath.toLowerCase();
    if (!usedSet.has(key)) { usedSet.add(key); return entryPath; }
    const dot = entryPath.lastIndexOf(".");
    const base = dot > 0 ? entryPath.slice(0, dot) : entryPath;
    const ext = dot > 0 ? entryPath.slice(dot) : "";
    let n = 2;
    while (usedSet.has((base + "_" + n + ext).toLowerCase())) n++;
    const finalPath = base + "_" + n + ext;
    usedSet.add(finalPath.toLowerCase());
    return finalPath;
  }

  function formatPageRange(pages) {
    if (!pages.length) return "";
    const sorted = [...pages].sort((a, b) => a - b);
    const runs = [];
    let s = sorted[0], e = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === e + 1) e = sorted[i];
      else { runs.push(s === e ? String(s) : s + "–" + e); s = e = sorted[i]; }
    }
    runs.push(s === e ? String(s) : s + "–" + e);
    return runs.join(", ");
  }

  function stripDiacritics(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[łŁ]/g, (m) => m === "ł" ? "l" : "L");
  }

  function normMatchText(s) {
    return stripDiacritics(String(s || "")).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  }

  function sanitizeSegment(raw) {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (state.caseMode === "upper") s = s.toUpperCase();
    else if (state.caseMode === "title") {
      s = s.toLowerCase().replace(/(^|[\s_-])([a-z\u00c0-\u024f])/g, (m, p1, p2) => p1 + p2.toUpperCase());
    }
    s = s.replace(/[\\/:*?"<>|\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    if (state.sep === "_") s = s.replace(/\s+/g, "_").replace(/_+/g, "_");
    else if (state.sep === "-") s = s.replace(/\s+/g, "-").replace(/-+/g, "-");
    s = s.replace(/^[._-]+|[._-]+$/g, "");
    if (s.length > 110) s = s.slice(0, 110).replace(/[._-]+$/g, "");
    return s;
  }

  function parseCsv(text) {
    const lines = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").filter(l => l.trim().length > 0);
    if (!lines.length) return { headers: [], rows: [] };
    const first = lines[0];
    const delim = (first.split("\t").length > first.split(",").length) ? "\t"
      : (first.split(";").length > first.split(",").length ? ";" : ",");

    function parseLine(line) {
      const cells = [];
      let cur = "", inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') inQ = false;
          else cur += ch;
        } else {
          if (ch === '"') inQ = true;
          else if (ch === delim) { cells.push(cur.trim()); cur = ""; }
          else cur += ch;
        }
      }
      cells.push(cur.trim());
      return cells;
    }

    const firstCells = parseLine(lines[0]);
    let headers = [];
    let startRow = 1;
    if (lines.length === 1 || (firstCells.length === 1 && !/name|id|email|student|employee|client/i.test(firstCells[0]))) {
      headers = firstCells.map((_, i) => i === 0 ? "Name" : "Col" + (i + 1));
      startRow = 0;
    } else {
      headers = firstCells.map((h, i) => (h.replace(/^\uFEFF/, "").trim() || ("Col" + (i + 1))));
    }

    const rows = [];
    for (let r = startRow; r < lines.length; r++) {
      const vals = parseLine(lines[r]);
      if (vals.every(v => !v)) continue;
      const obj = {};
      headers.forEach((h, i) => { obj[h] = vals[i] || ""; });
      rows.push(obj);
    }
    return { headers, rows };
  }

  function buildCandidateStrings(val) {
    const raw = String(val || "").trim();
    if (!raw || raw.length < 2) return [];
    const out = new Set();
    const n1 = normMatchText(raw);
    if (n1.length >= 2) out.add(n1);
    if (raw.includes(",")) {
      const parts = raw.split(",").map(s => s.trim()).filter(Boolean);
      if (parts.length === 2) {
        const flipped = normMatchText(parts[1] + " " + parts[0]);
        if (flipped.length >= 2) out.add(flipped);
      }
    } else {
      const parts = raw.split(/\s+/).filter(Boolean);
      if (parts.length === 2) {
        const flipped = normMatchText(parts[1] + " " + parts[0]);
        if (flipped.length >= 2) out.add(flipped);
      }
    }
    return Array.from(out);
  }

  function containsWordBoundary(haystackNorm, needleNorm) {
    if (!needleNorm || needleNorm.length < 2) return false;
    const h = " " + haystackNorm + " ";
    const n = " " + needleNorm + " ";
    return h.includes(n);
  }

  function extractZoneFromPage(pageData, zone) {
    if (!pageData || !zone) return "";
    const x1 = Math.min(zone.x1, zone.x2), x2 = Math.max(zone.x1, zone.x2);
    const y1 = Math.min(zone.y1, zone.y2), y2 = Math.max(zone.y1, zone.y2);
    const hits = [];
    for (const it of pageData.items) {
      const ix1 = Math.max(x1, it.x1), ix2 = Math.min(x2, it.x2);
      const iy1 = Math.max(y1, it.y1), iy2 = Math.min(y2, it.y2);
      if (ix2 <= ix1 || iy2 <= iy1) continue;
      const interArea = (ix2 - ix1) * (iy2 - iy1);
      const itemArea = Math.max(0.000001, (it.x2 - it.x1) * (it.y2 - it.y1));
      const cx = (it.x1 + it.x2) / 2, cy = (it.y1 + it.y2) / 2;
      const centerIn = cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2;
      if (centerIn || (interArea / itemArea) >= 0.35) {
        hits.push(it);
      }
    }
    if (!hits.length) return "";
    hits.sort((a, b) => {
      const lyA = Math.round(a.y1 * 80);
      const lyB = Math.round(b.y1 * 80);
      if (lyA !== lyB) return lyA - lyB;
      return a.x1 - b.x1;
    });
    return hits.map(h => h.str).join(" ").replace(/\s+/g, " ").trim();
  }

  function extractLabelFromText(fullText, rule) {
    const r = String(rule || "").trim();
    if (!r) return { matched: false, value: "" };
    // Try as RegExp first; if invalid regex, treat as literal label prefix
    try {
      const re = new RegExp(r, "i");
      const m = fullText.match(re);
      if (!m) return { matched: false, value: "" };
      const val = (m[1] !== undefined ? m[1] : m[0]).trim();
      return { matched: true, value: val };
    } catch (_) {
      const escaped = r.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
      const re = new RegExp(escaped + "\\s*([^\\r\\n]{1,80})", "i");
      const m = fullText.match(re);
      if (!m) return { matched: false, value: "" };
      return { matched: true, value: (m[1] || "").trim() };
    }
  }

  function matchPageToRoster(pageData) {
    if (!state.rosterRows.length) return { matches: [], primaryVal: "" };
    const col1 = state.rosterMatchCol || state.rosterHeaders[0];
    const col2 = state.rosterMatchCol2 || "";
    const pageNorm = normMatchText(pageData.fullText);
    const hits = [];
    state.rosterRows.forEach((row, rIdx) => {
      let bestScore = 0;
      const cands1 = col1 ? buildCandidateStrings(row[col1]) : [];
      const cands2 = col2 ? buildCandidateStrings(row[col2]) : [];
      for (const c of cands1) {
        if (containsWordBoundary(pageNorm, c)) bestScore = Math.max(bestScore, c.length + 10);
      }
      for (const c of cands2) {
        if (containsWordBoundary(pageNorm, c)) bestScore = Math.max(bestScore, c.length + 15);
      }
      if (bestScore > 0) hits.push({ rIdx, row, score: bestScore });
    });
    if (!hits.length) return { matches: [], primaryVal: "" };
    // Filter out strict substring shadows (e.g. if full match has higher specificity)
    hits.sort((a, b) => b.score - a.score);
    return {
      matches: hits,
      primaryVal: hits.length === 1 ? (hits[0].row[col1] || hits[0].row[col2] || "") : ""
    };
  }

  function buildFilename(chunk, idx, usedLower) {
    if (chunk.customName && chunk.filename) return chunk.filename;
    const tpl = (state.template || "{{Value}}").trim() || "{{Value}}";
    const today = new Date().toISOString().slice(0, 10);
    const map = {
      Value: chunk.value || (chunk.needsReview ? ("Unmatched_p" + formatPageRange(chunk.pages)) : ("Doc_" + String(idx + 1).padStart(2, "0"))),
      Zone1: chunk.zone1 || chunk.value || "",
      Zone2: chunk.zone2 || "",
      Index: String(idx + 1).padStart(2, "0"),
      Pages: "p" + formatPageRange(chunk.pages).replace(/[^0-9a-zA-Z-]+/g, "_"),
      Date: today
    };
    if (chunk.rosterRow) {
      Object.keys(chunk.rosterRow).forEach((k) => {
        map[k] = chunk.rosterRow[k] || "";
        map[k.replace(/\s+/g, "")] = chunk.rosterRow[k] || "";
      });
    }
    let rendered = tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, key) => {
      const found = map[key] !== undefined ? map[key] : (map[key.replace(/\s+/g, "")] || "");
      return found;
    });
    let clean = sanitizeSegment(rendered);
    if (!clean) {
      if (chunk.status === "ambiguous") clean = "Ambiguous_p" + formatPageRange(chunk.pages).replace(/[^0-9a-zA-Z-]+/g, "_");
      else if (chunk.needsReview) clean = "Unmatched_p" + formatPageRange(chunk.pages).replace(/[^0-9a-zA-Z-]+/g, "_");
      else clean = "Document_" + String(idx + 1).padStart(2, "0");
    }
    if (state.addPrefix) clean = String(idx + 1).padStart(2, "0") + (state.sep || "_") + clean;
    let finalName = clean.endsWith(".pdf") ? clean : (clean + ".pdf");

    // Collision handling
    const baseLower = finalName.toLowerCase();
    if (usedLower.has(baseLower)) {
      const stem = finalName.slice(0, -4);
      let n = 2;
      while (usedLower.has((stem + "_" + n + ".pdf").toLowerCase())) n++;
      finalName = stem + "_" + n + ".pdf";
      if (chunk.status === "ok") chunk.status = "duplicate";
    }
    usedLower.add(finalName.toLowerCase());
    return finalName;
  }

  function recomputeChunks() {
    if (!state.pagesData.length) { state.chunks = []; state.missingRoster = []; renderChunksTable(); return; }
    const chunks = [];
    const matchedRosterIndices = new Set();

    if (state.mode === "zone") {
      let cur = null;
      for (const p of state.pagesData) {
        const z1 = extractZoneFromPage(p, state.zone1);
        const z2 = extractZoneFromPage(p, state.zone2);
        if (!z1) {
          if (cur && state.carryBlank) {
            cur.pages.push(p.pageNum);
            if (!cur.zone2 && z2) cur.zone2 = z2;
          } else {
            cur = { pages: [p.pageNum], value: "", zone1: "", zone2: z2, status: "unmatched", needsReview: true, included: true };
            chunks.push(cur);
          }
        } else {
          if (cur && !cur.needsReview && normMatchText(cur.value) === normMatchText(z1)) {
            cur.pages.push(p.pageNum);
            if (!cur.zone2 && z2) cur.zone2 = z2;
          } else {
            cur = { pages: [p.pageNum], value: z1, zone1: z1, zone2: z2, status: "ok", needsReview: false, included: true };
            chunks.push(cur);
          }
        }
      }
    } else if (state.mode === "label") {
      let cur = null;
      for (const p of state.pagesData) {
        const res = extractLabelFromText(p.fullText, state.labelRule);
        const z2 = extractZoneFromPage(p, state.zone2);
        if (state.labelBehavior === "page-marker") {
          if (res.matched || !cur) {
            cur = {
              pages: [p.pageNum],
              value: res.value || extractZoneFromPage(p, state.zone1) || ("Section_" + (chunks.length + 1)),
              zone1: extractZoneFromPage(p, state.zone1),
              zone2: z2,
              status: res.matched ? "ok" : "unmatched",
              needsReview: !res.matched,
              included: true
            };
            chunks.push(cur);
          } else {
            cur.pages.push(p.pageNum);
          }
        } else {
          if (!res.matched || !res.value) {
            if (cur && state.carryBlank) {
              cur.pages.push(p.pageNum);
            } else {
              cur = { pages: [p.pageNum], value: "", zone1: "", zone2: z2, status: "unmatched", needsReview: true, included: true };
              chunks.push(cur);
            }
          } else {
            if (cur && !cur.needsReview && normMatchText(cur.value) === normMatchText(res.value)) {
              cur.pages.push(p.pageNum);
            } else {
              cur = { pages: [p.pageNum], value: res.value, zone1: res.value, zone2: z2, status: "ok", needsReview: false, included: true };
              chunks.push(cur);
            }
          }
        }
      }
    } else if (state.mode === "roster") {
      const byRosterIdx = new Map();
      let lastChunk = null;
      const col1 = state.rosterMatchCol || state.rosterHeaders[0] || "";
      for (const p of state.pagesData) {
        const res = matchPageToRoster(p);
        const z2 = extractZoneFromPage(p, state.zone2);
        if (res.matches.length === 1) {
          const hit = res.matches[0];
          matchedRosterIndices.add(hit.rIdx);
          const summary = state.rosterHeaders.slice(0, 3).map(h => hit.row[h]).filter(Boolean).join(" · ");
          if (state.groupNonAdjacent && byRosterIdx.has(hit.rIdx)) {
            byRosterIdx.get(hit.rIdx).pages.push(p.pageNum);
            lastChunk = byRosterIdx.get(hit.rIdx);
          } else if (!state.groupNonAdjacent && lastChunk && lastChunk.rosterIdx === hit.rIdx) {
            lastChunk.pages.push(p.pageNum);
          } else {
            const c = {
              pages: [p.pageNum],
              value: hit.row[col1] || Object.values(hit.row)[0] || "",
              zone1: extractZoneFromPage(p, state.zone1),
              zone2: z2,
              rosterIdx: hit.rIdx,
              rosterRow: hit.row,
              rosterSummary: summary,
              status: "ok",
              needsReview: false,
              included: true
            };
            chunks.push(c);
            byRosterIdx.set(hit.rIdx, c);
            lastChunk = c;
          }
        } else if (res.matches.length > 1) {
          const names = res.matches.map(m => m.row[col1] || Object.values(m.row)[0]).join(" / ");
          const c = {
            pages: [p.pageNum],
            value: "Ambiguous_p" + p.pageNum,
            zone2: z2,
            rosterSummary: "Matches multiple: " + names,
            status: "ambiguous",
            needsReview: true,
            included: true
          };
          chunks.push(c);
          lastChunk = null;
        } else {
          const c = {
            pages: [p.pageNum],
            value: "Unmatched_p" + p.pageNum,
            zone2: z2,
            rosterSummary: "No roster row found on page",
            status: "unmatched",
            needsReview: true,
            included: true
          };
          chunks.push(c);
          lastChunk = null;
        }
      }
    } else if (state.mode === "fixed") {
      const n = Math.max(1, Number(state.fixedN) || 1);
      for (let i = 0; i < state.pagesData.length; i += n) {
        const slice = state.pagesData.slice(i, i + n);
        const firstP = slice[0];
        let val = "", status = "ok", needsReview = false, rosterRow = null, rosterSummary = "";
        const z2 = extractZoneFromPage(firstP, state.zone2);
        if (state.fixedRenameBy === "zone1") {
          val = extractZoneFromPage(firstP, state.zone1);
          if (!val) { status = "unmatched"; needsReview = true; }
        } else if (state.fixedRenameBy === "label") {
          const r = extractLabelFromText(firstP.fullText, state.labelRule);
          val = r.value;
          if (!val) { status = "unmatched"; needsReview = true; }
        } else if (state.fixedRenameBy === "roster") {
          const combined = { fullText: slice.map(x => x.fullText).join(" ") };
          const rm = matchPageToRoster(combined);
          if (rm.matches.length === 1) {
            matchedRosterIndices.add(rm.matches[0].rIdx);
            rosterRow = rm.matches[0].row;
            const col1 = state.rosterMatchCol || state.rosterHeaders[0];
            val = rosterRow[col1] || "";
            rosterSummary = state.rosterHeaders.slice(0, 3).map(h => rosterRow[h]).filter(Boolean).join(" · ");
          } else if (rm.matches.length > 1) {
            status = "ambiguous"; needsReview = true;
            rosterSummary = "Multiple roster rows matched";
          } else {
            status = "unmatched"; needsReview = true;
            rosterSummary = "No roster match";
          }
        } else {
          val = "Part_" + String(chunks.length + 1).padStart(2, "0");
        }
        chunks.push({
          pages: slice.map(x => x.pageNum),
          value: val,
          zone1: extractZoneFromPage(firstP, state.zone1),
          zone2: z2,
          rosterRow,
          rosterSummary,
          status,
          needsReview,
          included: true
        });
      }
    }

    // Missing roster entries
    const missing = [];
    if ((state.mode === "roster" || (state.mode === "fixed" && state.fixedRenameBy === "roster")) && state.rosterRows.length) {
      state.rosterRows.forEach((row, rIdx) => {
        if (!matchedRosterIndices.has(rIdx)) {
          missing.push({ rIdx, row, summary: state.rosterHeaders.slice(0, 3).map(h => row[h]).filter(Boolean).join(" · ") });
        }
      });
    }
    state.missingRoster = missing;

    const usedLower = new Set();
    chunks.forEach((c, idx) => {
      c.filename = buildFilename(c, idx, usedLower);
    });
    state.chunks = chunks;
    renderZoneReadout();
    renderChunksTable();
  }

  function renderZoneReadout() {
    const p = state.pagesData[state.currentPage - 1];
    const z1El = $("#smZone1Val");
    const z2El = $("#smZone2Val");
    if (z1El) {
      const v1 = p && state.zone1 ? extractZoneFromPage(p, state.zone1) : "";
      z1El.textContent = state.zone1 ? (v1 || "(empty on this page)") : "Drag a box on the page above";
    }
    if (z2El) {
      const v2 = p && state.zone2 ? extractZoneFromPage(p, state.zone2) : "";
      z2El.textContent = state.zone2 ? (v2 || "(empty on this page)") : "Optional (select Zone 2 to draw)";
    }
  }

  function renderZoneOverlays() {
    const z1Box = $("#smOverlayZ1");
    const z2Box = $("#smOverlayZ2");
    function applyBox(el, z) {
      if (!el) return;
      if (!z) { el.classList.add("sm-hidden"); return; }
      el.classList.remove("sm-hidden");
      const x1 = Math.min(z.x1, z.x2) * 100, x2 = Math.max(z.x1, z.x2) * 100;
      const y1 = Math.min(z.y1, z.y2) * 100, y2 = Math.max(z.y1, z.y2) * 100;
      el.style.left = x1 + "%"; el.style.top = y1 + "%";
      el.style.width = Math.max(0.5, x2 - x1) + "%";
      el.style.height = Math.max(0.5, y2 - y1) + "%";
    }
    applyBox(z1Box, state.zone1);
    applyBox(z2Box, state.zone2);
  }

  async function renderCurrentPage() {
    if (!state.pdfDoc) return;
    const canvas = $("#smCanvas");
    const ctx = canvas.getContext("2d");
    const page = await state.pdfDoc.getPage(state.currentPage);
    const unscaled = page.getViewport({ scale: 1 });
    const stageW = Math.max(280, Math.min(540, ($("#smCanvasStage").clientWidth || 440) - 8));
    const scale = stageW / unscaled.width;
    const vp = page.getViewport({ scale });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(vp.width * dpr);
    canvas.height = Math.round(vp.height * dpr);
    canvas.style.width = Math.round(vp.width) + "px";
    canvas.style.height = Math.round(vp.height) + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    $("#smPageInfo").textContent = "Page " + state.currentPage + " of " + state.pageCount;
    $("#smPrevPage").disabled = state.currentPage <= 1;
    $("#smNextPage").disabled = state.currentPage >= state.pageCount;

    // Optional clickable text item boxes
    const tbLayer = $("#smTextBoxes");
    tbLayer.innerHTML = "";
    if (state.showTextBoxes) {
      const pData = state.pagesData[state.currentPage - 1];
      if (pData) {
        pData.items.forEach((it) => {
          const div = document.createElement("div");
          div.className = "sm-tb";
          div.style.left = (it.x1 * 100) + "%";
          div.style.top = (it.y1 * 100) + "%";
          div.style.width = Math.max(1.2, (it.x2 - it.x1) * 100) + "%";
          div.style.height = Math.max(1.4, (it.y2 - it.y1) * 100) + "%";
          div.title = "Click to snap Zone " + state.activeZoneTarget + " to: " + it.str;
          div.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const padX = 0.015, padY = 0.008;
            const z = {
              x1: Math.max(0, it.x1 - padX),
              y1: Math.max(0, it.y1 - padY),
              x2: Math.min(1, it.x2 + 0.14),
              y2: Math.min(1, it.y2 + padY)
            };
            if (state.activeZoneTarget === 1) state.zone1 = z; else state.zone2 = z;
            renderZoneOverlays();
            recomputeChunks();
          });
          tbLayer.appendChild(div);
        });
      }
    }
    renderZoneOverlays();
    renderZoneReadout();
  }

  function renderChunksTable() {
    const tbody = $("#smChunksBody");
    const kpis = $("#smKpis");
    const missingBox = $("#smMissingBox");
    const exportBtn = $("#smExportZip");
    const auditBtn = $("#smExportCsv");
    if (!tbody) return;

    const total = state.chunks.length;
    const included = state.chunks.filter(c => c.included).length;
    const okN = state.chunks.filter(c => c.status === "ok" || c.status === "edited").length;
    const dupN = state.chunks.filter(c => c.status === "duplicate").length;
    const ambN = state.chunks.filter(c => c.status === "ambiguous").length;
    const unmN = state.chunks.filter(c => c.status === "unmatched").length;
    const misN = state.missingRoster.length;

    kpis.innerHTML =
      '<span class="sm-kpi">Output PDFs: <strong>' + included + '</strong> / ' + total + '</span>' +
      '<span class="sm-kpi sm-kpi-ok">Ready: <strong>' + okN + '</strong></span>' +
      (dupN ? '<span class="sm-kpi sm-kpi-warn">Duplicates: <strong>' + dupN + '</strong></span>' : '') +
      (ambN ? '<span class="sm-kpi sm-kpi-warn">Ambiguous: <strong>' + ambN + '</strong></span>' : '') +
      (unmN ? '<span class="sm-kpi sm-kpi-err">Unmatched: <strong>' + unmN + '</strong></span>' : '') +
      (misN ? '<span class="sm-kpi sm-kpi-err">Missing from PDF: <strong>' + misN + '</strong></span>' : '');

    if (misN > 0) {
      missingBox.classList.remove("sm-hidden");
      missingBox.innerHTML =
        '<strong>⚠ ' + misN + ' roster ' + (misN === 1 ? 'person was' : 'people were') + ' NOT found in this PDF:</strong> ' +
        state.missingRoster.map(m => '<span class="sm-mono">' + escapeHtml(m.summary) + '</span>').join(" &nbsp;|&nbsp; ");
    } else {
      missingBox.classList.add("sm-hidden");
      missingBox.innerHTML = "";
    }

    tbody.innerHTML = "";
    if (!total) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:22px;color:#64748b">Load a PDF (or click a sample batch above) to preview split &amp; renamed files here.</td></tr>';
      if (exportBtn) exportBtn.disabled = true;
      if (auditBtn) auditBtn.disabled = true;
      return;
    }

    state.chunks.forEach((c, idx) => {
      const tr = document.createElement("tr");
      if (c.needsReview) tr.classList.add("is-flagged");
      if (!c.included) tr.classList.add("is-excluded");

      const chkTd = document.createElement("td");
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = !!c.included;
      chk.addEventListener("change", () => { c.included = chk.checked; renderChunksTable(); });
      chkTd.appendChild(chk);
      tr.appendChild(chkTd);

      const fnTd = document.createElement("td");
      const folderTag = (c.needsReview && state.isolateReview && IS_PAID) ? '<div style="font-size:10.5px;color:#b45309;font-weight:700;margin-bottom:2px">_NEEDS_REVIEW/</div>' : '';
      fnTd.innerHTML = folderTag;
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "sm-fn-edit";
      inp.value = c.filename;
      inp.addEventListener("change", () => {
        let v = inp.value.trim();
        if (v && !v.toLowerCase().endsWith(".pdf")) v += ".pdf";
        c.filename = v || c.filename;
        c.customName = true;
        if (c.status !== "unmatched" && c.status !== "ambiguous") c.status = "edited";
        inp.value = c.filename;
      });
      fnTd.appendChild(inp);
      tr.appendChild(fnTd);

      const pgTd = document.createElement("td");
      pgTd.style.whiteSpace = "nowrap";
      pgTd.innerHTML = '<strong>p. ' + escapeHtml(formatPageRange(c.pages)) + '</strong> <span style="color:#64748b">(' + c.pages.length + 'p)</span>';
      tr.appendChild(pgTd);

      const valTd = document.createElement("td");
      valTd.innerHTML = '<div class="sm-mono" style="font-size:11.5px;font-weight:600">' + escapeHtml(c.value || "(none)") + '</div>' +
        (c.rosterSummary ? '<div style="font-size:11px;color:#475569">' + escapeHtml(c.rosterSummary) + '</div>' : (c.zone2 ? '<div style="font-size:11px;color:#0f766e">Zone 2: ' + escapeHtml(c.zone2) + '</div>' : ''));
      tr.appendChild(valTd);

      const stTd = document.createElement("td");
      const stMap = {
        ok: ["Ready", "st-ok"],
        edited: ["Edited", "st-edit"],
        duplicate: ["Duplicate", "st-dup"],
        ambiguous: ["Ambiguous", "st-amb"],
        unmatched: ["Unmatched", "st-unm"]
      };
      const [lbl, cls] = stMap[c.status] || ["Ready", "st-ok"];
      stTd.innerHTML = '<span class="sm-st ' + cls + '">' + lbl + '</span>';
      tr.appendChild(stTd);

      
        const actTd = document.createElement("td");
        actTd.className = "sm-actions-cell";
        actTd.innerHTML =
          '<button type="button" class="btn btn-sec btn-xs" data-act="view" data-i="' + idx + '" title="Preview page">View</button>' +
          (idx < 3 ? '<span class="sm-st st-ok">In 3-file test</span>' : '<span class="sm-st st-edit">Full studio</span>');
        tr.appendChild(actTd);


      tbody.appendChild(tr);
    });

    if (exportBtn) {
      exportBtn.disabled = included === 0;
      exportBtn.textContent = IS_PAID
        ? ("Download All (" + included + " PDFs + Audit CSV) as ZIP")
        : ("Download Free Test ZIP (" + Math.min(3, included) + " of " + included + " PDFs)");
    }
    if (auditBtn) auditBtn.disabled = included === 0;
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }

  async function loadPdfBytes(bytes, fileName, autoPreset) {
    setStatus("Reading PDF pages locally (0 bytes uploaded)...");
    try {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      state.rawBytes = u8.slice();
      state.fileName = fileName || "document.pdf";
      const loadingTask = window.pdfjsLib.getDocument({ data: u8.slice(), isEvalSupported: false, useSystemFonts: true });
      const pdfDoc = await loadingTask.promise;
      state.pdfDoc = pdfDoc;
      state.pageCount = pdfDoc.numPages;
      state.currentPage = 1;

      const pagesData = [];
      let totalChars = 0;
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const items = [];
        const parts = [];
        for (const it of tc.items) {
          const str = (it.str || "").trim();
          if (!str) continue;
          parts.push(str);
          totalChars += str.length;
          const tx = window.pdfjsLib.Util.transform(vp.transform, it.transform);
          const fontH = Math.max(6, Math.hypot(tx[2], tx[3]) || it.height || 10);
          const itemW = Math.max(4, Math.abs(it.width || 0));
          const x1 = Math.max(0, Math.min(1, tx[4] / vp.width));
          const x2 = Math.max(x1 + 0.005, Math.min(1, (tx[4] + itemW) / vp.width));
          const y2 = Math.max(0, Math.min(1, (tx[5] + fontH * 0.22) / vp.height));
          const y1 = Math.max(0, Math.min(y2 - 0.005, (tx[5] - fontH * 0.88) / vp.height));
          items.push({ str, x1, y1, x2, y2 });
        }
        // Sort items into true visual reading order (lines top-to-bottom, then left-to-right)
        // so PDFs that draw labels and values in separate font passes still read naturally!
        const visualItems = [...items].sort((a, b) => {
          const lineA = Math.round(a.y1 * 85);
          const lineB = Math.round(b.y1 * 85);
          if (Math.abs(lineA - lineB) > 0) return lineA - lineB;
          return a.x1 - b.x1;
        });
        const linesOut = [];
        let curLineKey = null;
        let curLineParts = [];
        for (const vi of visualItems) {
          const lk = Math.round(vi.y1 * 85);
          if (curLineKey === null || Math.abs(lk - curLineKey) <= 1) {
            if (curLineKey === null) curLineKey = lk;
            curLineParts.push(vi.str);
          } else {
            linesOut.push(curLineParts.join(" "));
            curLineKey = lk;
            curLineParts = [vi.str];
          }
        }
        if (curLineParts.length) linesOut.push(curLineParts.join(" "));
        pagesData.push({ pageNum: p, width: vp.width, height: vp.height, fullText: linesOut.join("\n"), items });
      }
      state.pagesData = pagesData;
      const avgChars = totalChars / Math.max(1, pdfDoc.numPages);
      state.isScannedWarning = avgChars < 15;

      $("#smDropZone").classList.add("sm-hidden");
      $("#smWorkspace").classList.remove("sm-hidden");
      $("#smFileName").textContent = state.fileName;
      $("#smFileMeta").textContent = state.pageCount + " page" + (state.pageCount === 1 ? "" : "s") + " · " + Math.round(u8.length / 1024) + " KB · Local in browser";

      const scanEl = $("#smScannedWarn");
      if (scanEl) scanEl.classList.toggle("sm-hidden", !state.isScannedWarning);

      if (autoPreset) {
        Object.assign(state, autoPreset);
        if (autoPreset.rosterText !== undefined) {
          $("#smRosterInput").value = autoPreset.rosterText;
          refreshRosterFromTextarea();
        }
        syncControlsFromState();
      } else if (!state.zone1 && pagesData[0] && pagesData[0].items.length) {
        // Auto-select a helpful starter zone around the first prominent non-banner item
        const cand = pagesData[0].items.find(it => it.y1 > 0.1 && it.y1 < 0.35 && it.str.length >= 4) || pagesData[0].items[0];
        state.zone1 = {
          x1: Math.max(0, cand.x1 - 0.01),
          y1: Math.max(0, cand.y1 - 0.01),
          x2: Math.min(1, cand.x2 + 0.12),
          y2: Math.min(1, cand.y2 + 0.01)
        };
      }

      await renderCurrentPage();
      recomputeChunks();
      setStatus("Loaded " + state.fileName + " (" + state.pageCount + " pages) completely locally — zero bytes sent over the network.", state.isScannedWarning ? "warn" : "ok");
    } catch (e) {
      setStatus("Could not open PDF: " + e.message, "err");
    }
  }

  // Built-in 1-click synthetic sample PDFs generated locally with PDFLib
  async function loadSampleInvoices() {
    setStatus("Generating 10-page multi-page invoice batch locally...");
    const doc = await PDFLib.PDFDocument.create();
    const fontB = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
    const fontR = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    const invs = [
      ["INV-2026-1041", "Northstar Dental Group", "2026-12-01", 2, "$1,520.00"],
      ["INV-2026-1042", "Cedar Creek Plumbing", "2026-12-03", 1, "$790.00"],
      ["INV-2026-1043", "Harborview Pediatrics", "2026-12-05", 3, "$2,480.00"],
      ["INV-2026-1044", "Summit Coffee Roasters", "2026-12-08", 2, "$915.00"],
      ["INV-2026-1045", "Bluebird Montessori", "2026-12-10", 2, "$1,190.00"]
    ];
    for (const [id, client, dt, pages, tot] of invs) {
      for (let p = 1; p <= pages; p++) {
        const page = doc.addPage([612, 792]);
        page.drawRectangle({ x: 0, y: 722, width: 612, height: 70, color: PDFLib.rgb(0.06, 0.09, 0.16) });
        page.drawText("MAPLE & PINE ACCOUNTING SERVICES", { x: 46, y: 752, size: 16, font: fontB, color: PDFLib.rgb(1, 1, 1) });
        page.drawText("Fictional Multi-Page Invoice Batch (100% Synthetic Sample)", { x: 46, y: 734, size: 9.5, font: fontR, color: PDFLib.rgb(0.8, 0.85, 0.92) });
        page.drawRectangle({ x: 46, y: 604, width: 520, height: 96, color: PDFLib.rgb(0.97, 0.98, 0.99), borderColor: PDFLib.rgb(0.8, 0.84, 0.89), borderWidth: 1 });
        page.drawText("INVOICE #:", { x: 60, y: 676, size: 9.5, font: fontB, color: PDFLib.rgb(0.39, 0.45, 0.55) });
        page.drawText(id, { x: 146, y: 675, size: 13, font: fontB, color: PDFLib.rgb(0.06, 0.09, 0.16) });
        page.drawText("CLIENT:", { x: 60, y: 648, size: 9.5, font: fontB, color: PDFLib.rgb(0.39, 0.45, 0.55) });
        page.drawText(client, { x: 146, y: 647, size: 12, font: fontR, color: PDFLib.rgb(0.06, 0.09, 0.16) });
        page.drawText("DATE:", { x: 60, y: 621, size: 9.5, font: fontB, color: PDFLib.rgb(0.39, 0.45, 0.55) });
        page.drawText(dt, { x: 146, y: 620, size: 11, font: fontR, color: PDFLib.rgb(0.06, 0.09, 0.16) });
        page.drawText("PAGE: Page " + p + " of " + pages, { x: 385, y: 675, size: 10.5, font: fontB, color: PDFLib.rgb(0.11, 0.31, 0.85) });
        page.drawText("TOTAL DUE: " + tot, { x: 385, y: 647, size: 11, font: fontB, color: PDFLib.rgb(0.02, 0.47, 0.34) });
        page.drawText(p === 1 ? "Monthly Accounting, Payroll Filing & Tax Prep Services" : ("Supporting Voucher & Time Log Continuation (Part " + p + " of " + pages + ")"), { x: 46, y: 556, size: 11, font: fontR, color: PDFLib.rgb(0.2, 0.25, 0.33) });
      }
    }
    const bytes = await doc.save();
    await loadPdfBytes(bytes, "Sample-10Page-Invoices.pdf", {
      mode: "zone",
      zone1: { x1: 0.22, y1: 0.125, x2: 0.52, y2: 0.165 },
      zone2: { x1: 0.22, y1: 0.165, x2: 0.60, y2: 0.200 },
      template: "{{Value}}_{{Zone2}}",
      carryBlank: true
    });
  }

  async function loadSamplePayrollRoster() {
    setStatus("Generating 7-page scrambled pay stubs + CSV roster locally...");
    const doc = await PDFLib.PDFDocument.create();
    const fontB = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
    const fontR = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    const csvSample = [
      "EmployeeID,FullName,Department,Email",
      "EMP-101,Elena Morales,Nursing,emorales@example.org",
      "EMP-102,Marcus Kowalski,Operations,mkowalski@example.org",
      "EMP-103,Minh Nguyen,Engineering,mnguyen@example.org",
      "EMP-104,Hannah Brooks,Finance,hbrooks@example.org",
      "EMP-105,Jordan Patel,Marketing,jpatel@example.org"
    ].join("\n");
    const pages = [
      ["EMP-103", "Minh Nguyen", "Engineering", "Earnings Statement (Page 1 of 2)", "$3,420.00"],
      ["EMP-103", "Minh Nguyen", "Engineering", "Tax Withholdings (Page 2 of 2)", "$3,420.00"],
      ["EMP-101", "Elena Morales", "Nursing", "Earnings Statement (Page 1 of 1)", "$2,980.00"],
      ["EMP-104", "Hannah Brooks", "Finance", "Earnings Statement (Page 1 of 1)", "$3,150.00"],
      [null, null, null, "General Office Holiday Memo — No Employee Name", null],
      ["EMP-102", "Marcus Kowalski", "Operations", "Earnings Statement (Page 1 of 1)", "$2,840.00"],
      ["EMP-101", "Elena Morales", "Nursing", "Year-End Shift Differential Bonus", "$450.00"]
    ];
    for (let i = 0; i < pages.length; i++) {
      const [id, name, dept, sub, pay] = pages[i];
      const page = doc.addPage([612, 792]);
      page.drawRectangle({ x: 0, y: 724, width: 612, height: 68, color: PDFLib.rgb(0.06, 0.09, 0.16) });
      page.drawText(id ? "RIVERBEND HEALTH — PAY STATEMENT" : "RIVERBEND HEALTH — INTERNAL MEMO", { x: 46, y: 754, size: 15, font: fontB, color: PDFLib.rgb(1, 1, 1) });
      page.drawText(sub, { x: 46, y: 736, size: 9.5, font: fontR, color: PDFLib.rgb(0.8, 0.85, 0.92) });
      if (id) {
        page.drawText("EMPLOYEE NAME:  " + name, { x: 54, y: 672, size: 12, font: fontB, color: PDFLib.rgb(0.06, 0.09, 0.16) });
        page.drawText("EMPLOYEE ID:  " + id + "    DEPARTMENT:  " + dept, { x: 54, y: 646, size: 11, font: fontR, color: PDFLib.rgb(0.2, 0.25, 0.33) });
        page.drawText("NET PAY:  " + pay, { x: 54, y: 618, size: 12, font: fontB, color: PDFLib.rgb(0.02, 0.47, 0.34) });
        page.drawText("Pay Period: Dec 01 - Dec 15, 2026 (Fictional Sample Batch Page " + (i + 1) + ")", { x: 54, y: 576, size: 10, font: fontR, color: PDFLib.rgb(0.39, 0.45, 0.55) });
      } else {
        page.drawText("Office Closed December 25 & January 1 — General Notice", { x: 54, y: 668, size: 13, font: fontB, color: PDFLib.rgb(0.71, 0.33, 0.04) });
        page.drawText("Unmatched separator page automatically routed to _NEEDS_REVIEW/ so it is never misnamed.", { x: 54, y: 640, size: 10.5, font: fontR, color: PDFLib.rgb(0.2, 0.25, 0.33) });
      }
    }
    const bytes = await doc.save();
    await loadPdfBytes(bytes, "Sample-Scrambled-PayStubs.pdf", {
      mode: "roster",
      rosterText: csvSample,
      groupNonAdjacent: true,
      isolateReview: true,
      template: "{{EmployeeID}}_{{FullName}}_PayStub",
      zone1: null,
      zone2: null
    });
  }

  function refreshRosterFromTextarea() {
    const raw = $("#smRosterInput").value;
    state.rosterText = raw;
    const parsed = parseCsv(raw);
    state.rosterHeaders = parsed.headers;
    state.rosterRows = parsed.rows;

    const sel1 = $("#smRosterCol1");
    const sel2 = $("#smRosterCol2");
    if (sel1 && sel2) {
      sel1.innerHTML = parsed.headers.map(h => '<option value="' + escapeHtml(h) + '">' + escapeHtml(h) + '</option>').join("");
      sel2.innerHTML = '<option value="">(None)</option>' + parsed.headers.map(h => '<option value="' + escapeHtml(h) + '">' + escapeHtml(h) + '</option>').join("");
      const nameGuess = parsed.headers.find(h => /name|student|employee|client/i.test(h)) || parsed.headers[0] || "";
      const idGuess = parsed.headers.find(h => /id|code|num/i.test(h) && h !== nameGuess) || "";
      state.rosterMatchCol = parsed.headers.includes(state.rosterMatchCol) ? state.rosterMatchCol : nameGuess;
      state.rosterMatchCol2 = parsed.headers.includes(state.rosterMatchCol2) ? state.rosterMatchCol2 : idGuess;
      sel1.value = state.rosterMatchCol;
      sel2.value = state.rosterMatchCol2;
    }
    const countEl = $("#smRosterCount");
    if (countEl) countEl.textContent = parsed.rows.length + " roster row" + (parsed.rows.length === 1 ? "" : "s") + " loaded";
    renderTemplateTokens();
  }

  function renderTemplateTokens() {
    const wrap = $("#smTokenChips");
    if (!wrap) return;
    const base = ["{{Value}}", "{{Zone2}}", "{{Index}}", "{{Pages}}", "{{Date}}"];
    const extra = state.rosterHeaders.slice(0, 6).map(h => "{{" + h + "}}");
    wrap.innerHTML = base.concat(extra).map(t => '<button type="button" class="sm-chip" data-tok="' + escapeHtml(t) + '">' + escapeHtml(t) + '</button>').join("");
  }

  function syncControlsFromState() {
    $$(".sm-tab").forEach(b => b.classList.toggle("active", b.dataset.mode === state.mode));
    ["zone", "label", "roster", "fixed"].forEach(m => {
      const p = $("#smPanel_" + m);
      if (p) p.classList.toggle("sm-hidden", state.mode !== m);
    });
    if ($("#smCarryBlank")) $("#smCarryBlank").checked = !!state.carryBlank;
    if ($("#smLabelRule")) $("#smLabelRule").value = state.labelRule;
    if ($("#smLabelBehavior")) $("#smLabelBehavior").value = state.labelBehavior;
    if ($("#smFixedN")) $("#smFixedN").value = state.fixedN;
    if ($("#smFixedRenameBy")) $("#smFixedRenameBy").value = state.fixedRenameBy;
    if ($("#smGroupNonAdj")) $("#smGroupNonAdj").checked = !!state.groupNonAdjacent;
    if ($("#smIsolateReview")) $("#smIsolateReview").checked = !!state.isolateReview;
    if ($("#smTemplate")) $("#smTemplate").value = state.template;
    if ($("#smSep")) $("#smSep").value = state.sep;
    if ($("#smCase")) $("#smCase").value = state.caseMode;
    if ($("#smAddPrefix")) $("#smAddPrefix").checked = !!state.addPrefix;
    renderTemplateTokens();
  }

  function savePresetJson() {
    const payload = {
      app: "SplitMatchPDF",
      version: 1,
      savedAt: new Date().toISOString(),
      mode: state.mode,
      zone1: state.zone1,
      zone2: state.zone2,
      carryBlank: state.carryBlank,
      labelRule: state.labelRule,
      labelBehavior: state.labelBehavior,
      fixedN: state.fixedN,
      fixedRenameBy: state.fixedRenameBy,
      template: state.template,
      sep: state.sep,
      caseMode: state.caseMode,
      addPrefix: state.addPrefix,
      groupNonAdjacent: state.groupNonAdjacent,
      isolateReview: state.isolateReview
    };
    triggerDownload(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), "splitmatch-preset.json");
    setStatus("Saved splitmatch-preset.json locally — reload this preset anytime in the full studio.", "ok");
  }

  
  async function downloadAllZip() {
    const active = state.chunks.filter(c => c.included).slice(0, 3);
    if (!active.length || !state.rawBytes) return;
    const btn = $("#smExportZip");
    btn.disabled = true;
    try {
      setStatus("Creating 3-file compatibility test ZIP locally...");
      const srcDoc = await PDFLib.PDFDocument.load(state.rawBytes, { ignoreEncryption: true });
      const zipEntries = {};
      const usedPaths = new Set();
      for (let i = 0; i < active.length; i++) {
        const c = active[i];
        const outDoc = await PDFLib.PDFDocument.create();
        const copied = await outDoc.copyPages(srcDoc, c.pages.map(p => p - 1));
        copied.forEach(p => outDoc.addPage(p));
        const pdfOut = await outDoc.save();
        const entryPath = ensureUniquePath("SAMPLE_" + c.filename, usedPaths);
        zipEntries[entryPath] = new Uint8Array(pdfOut);
      }
      const note = "SplitMatch PDF — Free 3-File Compatibility Test Export\r\n"
        + "Exported " + active.length + " of " + state.chunks.filter(c => c.included).length + " detected output PDFs locally (0 bytes uploaded).\r\n"
        + "Get the full offline studio (unlimited PDFs, CSV audit log, saved monthly presets): " + "https://topmate.io/naman_bajaj10/2469395" + "\r\n";
      zipEntries["TEST-EXPORT-NOTE.txt"] = new TextEncoder().encode(note);
      const zipped = fflate.zipSync(zipEntries, { level: 1 });
      triggerDownload(new Blob([zipped], { type: "application/zip" }), "SplitMatch-PDF-3File-Test.zip");
      setStatus("Exported first " + active.length + " PDFs as SplitMatch-PDF-3File-Test.zip (0 bytes uploaded). Full offline studio exports unlimited files + audit CSV.", "ok");
    } catch (e) {
      setStatus("ZIP export error: " + e.message, "err");
    } finally {
      btn.disabled = false;
    }
  }


  function bindCanvasDrawing() {
    const stage = $("#smCanvasWrap");
    function getNormPt(ev) {
      const r = $("#smCanvas").getBoundingClientRect();
      const cx = (ev.touches ? ev.touches[0].clientX : ev.clientX);
      const cy = (ev.touches ? ev.touches[0].clientY : ev.clientY);
      return {
        x: Math.max(0, Math.min(1, (cx - r.left) / Math.max(1, r.width))),
        y: Math.max(0, Math.min(1, (cy - r.top) / Math.max(1, r.height)))
      };
    }
    function startDraw(ev) {
      if (!state.pdfDoc || ev.target.classList.contains("sm-tb")) return;
      ev.preventDefault();
      state.dragStart = getNormPt(ev);
      state.dragCurrent = state.dragStart;
    }
    function moveDraw(ev) {
      if (!state.dragStart) return;
      ev.preventDefault();
      state.dragCurrent = getNormPt(ev);
      const box = { x1: state.dragStart.x, y1: state.dragStart.y, x2: state.dragCurrent.x, y2: state.dragCurrent.y };
      if (state.activeZoneTarget === 1) state.zone1 = box; else state.zone2 = box;
      renderZoneOverlays();
    }
    function endDraw() {
      if (!state.dragStart) return;
      const box = {
        x1: Math.min(state.dragStart.x, state.dragCurrent.x),
        y1: Math.min(state.dragStart.y, state.dragCurrent.y),
        x2: Math.max(state.dragStart.x, state.dragCurrent.x),
        y2: Math.max(state.dragStart.y, state.dragCurrent.y)
      };
      state.dragStart = null;
      state.dragCurrent = null;
      if ((box.x2 - box.x1) < 0.01 || (box.y2 - box.y1) < 0.008) return;
      if (state.activeZoneTarget === 1) state.zone1 = box; else state.zone2 = box;
      renderZoneOverlays();
      recomputeChunks();
    }
    stage.addEventListener("mousedown", startDraw);
    window.addEventListener("mousemove", moveDraw);
    window.addEventListener("mouseup", endDraw);
    stage.addEventListener("touchstart", startDraw, { passive: false });
    window.addEventListener("touchmove", moveDraw, { passive: false });
    window.addEventListener("touchend", endDraw);
  }

  function init() {
    const drop = $("#smDropZone");
    const fileInp = $("#smFileInput");
    const changeInp = $("#smChangePdfInput");

    function handlePdfFile(f) {
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => loadPdfBytes(new Uint8Array(reader.result), f.name, null);
      reader.readAsArrayBuffer(f);
    }

    $("#smPickPdfBtn").addEventListener("click", () => fileInp.click());
    fileInp.addEventListener("change", () => { if (fileInp.files[0]) handlePdfFile(fileInp.files[0]); fileInp.value = ""; });
    $("#smChangePdfBtn").addEventListener("click", () => changeInp.click());
    changeInp.addEventListener("change", () => { if (changeInp.files[0]) handlePdfFile(changeInp.files[0]); changeInp.value = ""; });

    ["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("dragover"); }));
    ["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("dragover"); }));
    drop.addEventListener("drop", (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handlePdfFile(f);
    });

    $("#smSampleInvoices").addEventListener("click", loadSampleInvoices);
    $("#smSamplePayroll").addEventListener("click", loadSamplePayrollRoster);
    if ($("#smSampleInvoices2")) $("#smSampleInvoices2").addEventListener("click", loadSampleInvoices);
    if ($("#smSamplePayroll2")) $("#smSamplePayroll2").addEventListener("click", loadSamplePayrollRoster);

    $("#smPrevPage").addEventListener("click", () => { if (state.currentPage > 1) { state.currentPage--; renderCurrentPage(); } });
    $("#smNextPage").addEventListener("click", () => { if (state.currentPage < state.pageCount) { state.currentPage++; renderCurrentPage(); } });

    $("#smTargetZ1").addEventListener("click", () => {
      state.activeZoneTarget = 1;
      $("#smTargetZ1").classList.add("btn-primary"); $("#smTargetZ1").classList.remove("btn-sec");
      $("#smTargetZ2").classList.remove("btn-primary"); $("#smTargetZ2").classList.add("btn-sec");
    });
    $("#smTargetZ2").addEventListener("click", () => {
      state.activeZoneTarget = 2;
      $("#smTargetZ2").classList.add("btn-primary"); $("#smTargetZ2").classList.remove("btn-sec");
      $("#smTargetZ1").classList.remove("btn-primary"); $("#smTargetZ1").classList.add("btn-sec");
    });
    $("#smClearZ2").addEventListener("click", () => { state.zone2 = null; renderZoneOverlays(); recomputeChunks(); });
    $("#smToggleTextBoxes").addEventListener("change", (e) => { state.showTextBoxes = e.target.checked; renderCurrentPage(); });

    $$(".sm-tab").forEach(btn => btn.addEventListener("click", () => {
      state.mode = btn.dataset.mode;
      syncControlsFromState();
      recomputeChunks();
    }));

    $("#smCarryBlank").addEventListener("change", (e) => { state.carryBlank = e.target.checked; recomputeChunks(); });
    $("#smLabelRule").addEventListener("input", (e) => { state.labelRule = e.target.value; recomputeChunks(); });
    $("#smLabelBehavior").addEventListener("change", (e) => { state.labelBehavior = e.target.value; recomputeChunks(); });
    $$("[data-label-preset]").forEach(b => b.addEventListener("click", () => {
      state.labelRule = b.dataset.labelPreset;
      state.labelBehavior = b.dataset.labelBeh || "value-change";
      syncControlsFromState();
      recomputeChunks();
    }));

    $("#smFixedN").addEventListener("input", (e) => { state.fixedN = Math.max(1, Number(e.target.value) || 1); recomputeChunks(); });
    $("#smFixedRenameBy").addEventListener("change", (e) => { state.fixedRenameBy = e.target.value; recomputeChunks(); });

    $("#smRosterInput").addEventListener("input", () => { refreshRosterFromTextarea(); recomputeChunks(); });
    $("#smRosterFile").addEventListener("change", (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => { $("#smRosterInput").value = String(r.result || ""); refreshRosterFromTextarea(); recomputeChunks(); };
      r.readAsText(f);
      e.target.value = "";
    });
    $("#smRosterCol1").addEventListener("change", (e) => { state.rosterMatchCol = e.target.value; recomputeChunks(); });
    $("#smRosterCol2").addEventListener("change", (e) => { state.rosterMatchCol2 = e.target.value; recomputeChunks(); });
    $("#smGroupNonAdj").addEventListener("change", (e) => { state.groupNonAdjacent = e.target.checked; recomputeChunks(); });
    $("#smIsolateReview").addEventListener("change", (e) => { state.isolateReview = e.target.checked; renderChunksTable(); });

    $("#smTemplate").addEventListener("input", (e) => { state.template = e.target.value; recomputeChunks(); });
    $("#smSep").addEventListener("change", (e) => { state.sep = e.target.value; recomputeChunks(); });
    $("#smCase").addEventListener("change", (e) => { state.caseMode = e.target.value; recomputeChunks(); });
    $("#smAddPrefix").addEventListener("change", (e) => { state.addPrefix = e.target.checked; recomputeChunks(); });

    $("#smTokenChips").addEventListener("click", (e) => {
      const tok = e.target && e.target.dataset && e.target.dataset.tok;
      if (!tok) return;
      const inp = $("#smTemplate");
      const sep = inp.value && !/[_-]$/.test(inp.value) ? (state.sep || "_") : "";
      inp.value = (inp.value ? inp.value + sep : "") + tok;
      state.template = inp.value;
      recomputeChunks();
    });

    $("#smChunksBody").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const act = btn.dataset.act;
      const idx = Number(btn.dataset.i);
      if (act === "view" && state.chunks[idx]) {
        state.currentPage = state.chunks[idx].pages[0];
        renderCurrentPage();
        return;
      }
      
    });

    $("#smSavePreset").addEventListener("click", savePresetJson);
    
    $("#smExportZip").addEventListener("click", downloadAllZip);

    bindCanvasDrawing();
    syncControlsFromState();
    safeStorageSet("sm_ready", "1");

    // Expose safe programmatic helper for automated QA tests (no secret data)
    window.__SplitMatchQA = {
      getState: () => ({
        isPaid: IS_PAID,
        fileName: state.fileName,
        pageCount: state.pageCount,
        mode: state.mode,
        isScannedWarning: state.isScannedWarning,
        chunkCount: state.chunks.length,
        chunks: state.chunks.map(c => ({ filename: c.filename, pages: c.pages, value: c.value, status: c.status, needsReview: c.needsReview })),
        missingRoster: state.missingRoster.map(m => m.summary)
      }),
      loadSampleInvoices,
      loadSamplePayrollRoster,
      loadPdfBytes,
      setZone1: (z) => { state.zone1 = z; renderZoneOverlays(); recomputeChunks(); },
      setMode: (m) => { state.mode = m; syncControlsFromState(); recomputeChunks(); }
    };

    
    // Auto-load URL query demo if linked from SEO guide pages (?demo=invoices or ?demo=payroll)
    try {
      const q = new URLSearchParams(location.search).get("demo");
      if (q === "invoices") loadSampleInvoices();
      else if (q === "payroll") loadSamplePayrollRoster();
    } catch (_) {}
    
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();