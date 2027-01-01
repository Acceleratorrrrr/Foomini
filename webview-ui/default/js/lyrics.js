/**
 * Strict Multi-Source Lyrics Engine + AMLL TTML DB + ESLyric 1.0.8 Bridge (v2.1.0)
 *
 * Load Priority (preserved):
 * 0. Manual "Mark as Instrumental" override (glasscanvas.instrumental.v1)
 * 1. Embedded tags & sidecar files next to audio file (fb.lyrics.get)
 * 2. ESLyric 1.0.8 saved lyrics directory (<profile>\lyrics\*.lrc) via fb.file
 * 3. Auto instrumental marker check (skips online auto-match for -Instrumental-/Off Vocal/etc.)
 * 4. Parallel multi-source online search (Promise.allSettled + per-source timeouts):
 *    - AMLL TTML DB (cached index + fast NCM/QQ ID direct lookup, silent degradation)
 *    - NetEase Cloud Music (YRC word-by-word + ytlrc bilingual)
 *    - QQ Music (QRC 3DES word-by-word + official bilingual translation)
 *    - Kugou Music (KRC word-by-word + translation)
 *    - LRCLIB (synced LRC)
 *    - eLyrics.net (manual search fallback)
 *    Unified scoring (title/artist similarity + duration delta gate + variant mismatch + format weight),
 *    cross-source translation stitching (+/-250ms), and pseudo word-by-word fallback estimation.
 */
(function (global) {
  const Core = global.LyricsCore;
  if (!Core) {
    console.error('[LyricsEngine] LyricsCore (js/lyrics-core.js) must be loaded before js/lyrics.js');
    return;
  }

  const INSTRUMENTAL_STORAGE_KEY = 'glasscanvas.instrumental.v1';
  const LYRIC_OFFSET_STORAGE_KEY = 'glasscanvas.lyricOffsets.v1';
  const PREFER_EXTERNAL_STORAGE_KEY = 'glasscanvas.preferExternalLyrics.v1';
  const MANUAL_CHORUS_STORAGE_KEY = 'glasscanvas.manualChorus.v1';
  const KNOWN_EMBEDDED_LYRICS_TAGS = [
    'LYRICS', 'UNSYNCED LYRICS', 'UNSYNCEDLYRICS', 'SYNCEDLYRICS', 'SYNCED LYRICS',
  ];

  const AMLL_MIRRORS = [
    'https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main',
    'https://fastly.jsdelivr.net/gh/amll-dev/amll-ttml-db@main',
    'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main',
  ];
  const AMLL_INDEX_CACHE_FILENAME = '.amll-index-cache.json';
  const AMLL_INDEX_TTL_MS = 24 * 60 * 60 * 1000;
  const AMLL_FAIL_COOLDOWN_MS = 3 * 60 * 1000;

  let cachedProfilePath = null;
  let cachedEslyricFiles = null;
  let cachedEslyricAt = 0;

  // AMLL in-memory caches
  let amllIndexEntries = null;
  let amllByNcmId = new Map();
  let amllByQqId = new Map();
  let amllIndexLoadedAt = 0;
  let amllIndexFailedAt = 0;
  let amllIndexLoadingPromise = null;
  const amllTtmlCache = new Map(); // path -> xml string
  const amllMissCache = new Set(); // path -> known 404

  // ==================== User Manual Instrumental Marks ====================
  function loadInstrumentalSet() {
    try {
      const raw = localStorage.getItem(INSTRUMENTAL_STORAGE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  const manualInstrumentalSet = loadInstrumentalSet();

  function saveInstrumentalSet() {
    const arr = Array.from(manualInstrumentalSet);
    try { localStorage.setItem(INSTRUMENTAL_STORAGE_KEY, JSON.stringify(arr)); } catch {}
    if (global.fb?.config && global.fb.isAvailable?.()) {
      global.fb.config.set(INSTRUMENTAL_STORAGE_KEY, arr).catch(() => {});
    }
  }

  function getInstrumentalKey(track) {
    if (!track) return '';
    if (track.path) {
      const sub = track.subsong ? `#${track.subsong}` : '';
      return `path::${String(track.path).trim().toLowerCase()}${sub}`;
    }
    const t = Core.compactTitle(track.title || '');
    const a = Core.compactTitle(track.artist || '');
    return t ? `meta::${a}::${t}` : '';
  }

  function isManualInstrumental(track) {
    const k = getInstrumentalKey(track);
    return !!(k && manualInstrumentalSet.has(k));
  }

  function setManualInstrumental(track, marked) {
    const k = getInstrumentalKey(track);
    if (!k) return false;
    if (marked) manualInstrumentalSet.add(k);
    else manualInstrumentalSet.delete(k);
    saveInstrumentalSet();
    return marked;
  }

  // ==================== Per-Track Saved Lyric Delay Offsets (0.1s step) ====================
  function roundOffsetSec(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n)) return 0;
    const clamped = Math.max(-30, Math.min(30, n));
    const rounded = Math.round(clamped * 10) / 10;
    return Object.is(rounded, -0) ? 0 : rounded;
  }

  function loadSavedLyricOffsets() {
    try {
      const raw = localStorage.getItem(LYRIC_OFFSET_STORAGE_KEY);
      const obj = raw ? JSON.parse(raw) : {};
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch {
      return {};
    }
  }

  const savedLyricOffsetMap = loadSavedLyricOffsets();

  function persistSavedLyricOffsets() {
    try { localStorage.setItem(LYRIC_OFFSET_STORAGE_KEY, JSON.stringify(savedLyricOffsetMap)); } catch {}
    if (global.fb?.config && global.fb.isAvailable?.()) {
      global.fb.config.set(LYRIC_OFFSET_STORAGE_KEY, savedLyricOffsetMap).catch(() => {});
    }
  }

  function loadPreferExternalSet() {
    try {
      const raw = localStorage.getItem(PREFER_EXTERNAL_STORAGE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  const preferExternalLyricsSet = loadPreferExternalSet();

  function savePreferExternalSet() {
    const arr = Array.from(preferExternalLyricsSet);
    try { localStorage.setItem(PREFER_EXTERNAL_STORAGE_KEY, JSON.stringify(arr)); } catch {}
    if (global.fb?.config && global.fb.isAvailable?.()) {
      global.fb.config.set(PREFER_EXTERNAL_STORAGE_KEY, arr).catch(() => {});
    }
  }

  function isPreferExternalLyrics(track) {
    const k = getInstrumentalKey(track);
    return !!(k && preferExternalLyricsSet.has(k));
  }

  function setPreferExternalLyrics(track, enabled) {
    const k = getInstrumentalKey(track);
    if (!k) return false;
    if (enabled) preferExternalLyricsSet.add(k);
    else preferExternalLyricsSet.delete(k);
    savePreferExternalSet();
    return !!enabled;
  }

  function loadSavedManualChorusMap() {
    try {
      const raw = localStorage.getItem(MANUAL_CHORUS_STORAGE_KEY);
      const obj = raw ? JSON.parse(raw) : {};
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch {
      return {};
    }
  }

  const savedManualChorusMap = loadSavedManualChorusMap();

  function persistSavedManualChorusMap() {
    try { localStorage.setItem(MANUAL_CHORUS_STORAGE_KEY, JSON.stringify(savedManualChorusMap)); } catch {}
    if (global.fb?.config && global.fb.isAvailable?.()) {
      global.fb.config.set(MANUAL_CHORUS_STORAGE_KEY, savedManualChorusMap).catch(() => {});
    }
  }

  function computeManualChorusSig(parsed) {
    if (!parsed || !Array.isArray(parsed.lines) || !parsed.lines.length) return '';
    const lines = parsed.lines;
    const n = lines.length;
    const parts = [`n:${n}`];
    const step = Math.max(1, Math.floor(n / 32));
    for (let i = 0; i < n; i += step) {
      const txt = String(lines[i]?.text || '').trim().slice(0, 24);
      parts.push(`${i}:${txt}`);
    }
    const last = lines[n - 1];
    parts.push(`L:${String(last?.text || '').trim().slice(0, 24)}`);
    const str = parts.join('|');
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  function sanitizeManualChorusOverrides(overrides, lineCount) {
    const clean = {};
    if (!overrides || typeof overrides !== 'object') return clean;
    for (const [k, v] of Object.entries(overrides)) {
      const idx = parseInt(k, 10);
      if (!Number.isInteger(idx) || idx < 0 || (lineCount > 0 && idx >= lineCount)) continue;
      if (v === 1 || v === true) clean[String(idx)] = 1;
      else if (v === 0 || v === false) clean[String(idx)] = 0;
    }
    return clean;
  }

  function getSavedManualChorus(track, parsed) {
    const k = getInstrumentalKey(track);
    if (!k || !(k in savedManualChorusMap)) return null;
    const entry = savedManualChorusMap[k];
    if (!entry || typeof entry !== 'object' || !entry.overrides) return null;
    const sig = computeManualChorusSig(parsed);
    if (!sig || entry.sig !== sig) return null;
    const clean = sanitizeManualChorusOverrides(entry.overrides, parsed?.lines?.length || 0);
    return Object.keys(clean).length ? clean : null;
  }

  function setSavedManualChorus(track, parsed, overrides) {
    const k = getInstrumentalKey(track);
    if (!k) return null;
    const sig = computeManualChorusSig(parsed);
    const clean = sanitizeManualChorusOverrides(overrides, parsed?.lines?.length || 0);
    if (!sig || !Object.keys(clean).length) {
      if (k in savedManualChorusMap) {
        delete savedManualChorusMap[k];
        persistSavedManualChorusMap();
      }
      return null;
    }
    savedManualChorusMap[k] = {
      sig,
      overrides: clean,
      updatedAt: Date.now(),
    };
    persistSavedManualChorusMap();
    return clean;
  }

  function clearSavedManualChorus(track) {
    const k = getInstrumentalKey(track);
    if (!k || !(k in savedManualChorusMap)) return false;
    delete savedManualChorusMap[k];
    persistSavedManualChorusMap();
    return true;
  }

  function applyManualChorusOverrides(parsed, overrides) {
    if (!parsed || !Array.isArray(parsed.lines) || !parsed.lines.length) {
      return { changed: false, overrideCount: 0, hasChorus: false };
    }
    const clean = sanitizeManualChorusOverrides(overrides, parsed.lines.length);
    const keys = Object.keys(clean);
    let changed = false;
    for (const k of keys) {
      const idx = parseInt(k, 10);
      const want = clean[k] === 1;
      if (!!parsed.lines[idx].isChorus !== want) {
        parsed.lines[idx].isChorus = want;
        changed = true;
      }
    }
    let hasChorus = false;
    for (let i = 0; i < parsed.lines.length; i++) {
      if (parsed.lines[i].isChorus) {
        hasChorus = true;
        break;
      }
    }
    parsed.hasChorus = hasChorus;
    if (keys.length > 0) {
      const baseMethod = String(parsed.chorusMethod || 'none').replace(/\+manual$/, '');
      parsed.chorusMethod = hasChorus ? `${baseMethod}+manual` : 'none';
    }
    return { changed, overrideCount: keys.length, hasChorus };
  }

  async function hydrateSavedLyricOffsets() {
    if (!global.fb?.config?.get || !global.fb.isAvailable?.()) return;
    try {
      const cfg = await global.fb.config.get(LYRIC_OFFSET_STORAGE_KEY);
      if (cfg?.found && cfg.value && typeof cfg.value === 'object' && !Array.isArray(cfg.value)) {
        for (const [k, v] of Object.entries(cfg.value)) {
          if (!(k in savedLyricOffsetMap)) {
            const r = roundOffsetSec(v);
            if (r !== 0) savedLyricOffsetMap[k] = r;
          }
        }
        try { localStorage.setItem(LYRIC_OFFSET_STORAGE_KEY, JSON.stringify(savedLyricOffsetMap)); } catch {}
      }
      const prefExt = await global.fb.config.get(PREFER_EXTERNAL_STORAGE_KEY).catch(() => null);
      if (prefExt?.found && Array.isArray(prefExt.value)) {
        for (const k of prefExt.value) {
          if (k) preferExternalLyricsSet.add(k);
        }
        try { localStorage.setItem(PREFER_EXTERNAL_STORAGE_KEY, JSON.stringify(Array.from(preferExternalLyricsSet))); } catch {}
      }
      const manCh = await global.fb.config.get(MANUAL_CHORUS_STORAGE_KEY).catch(() => null);
      if (manCh?.found && manCh.value && typeof manCh.value === 'object' && !Array.isArray(manCh.value)) {
        for (const [k, v] of Object.entries(manCh.value)) {
          if (!(k in savedManualChorusMap) && v && typeof v === 'object' && v.sig && v.overrides) {
            savedManualChorusMap[k] = v;
          }
        }
        try { localStorage.setItem(MANUAL_CHORUS_STORAGE_KEY, JSON.stringify(savedManualChorusMap)); } catch {}
      }
    } catch {}
  }

  function getSavedLyricOffset(track) {
    const k = getInstrumentalKey(track);
    if (!k || !(k in savedLyricOffsetMap)) return null;
    return roundOffsetSec(savedLyricOffsetMap[k]);
  }

  function setSavedLyricOffset(track, delaySec) {
    const k = getInstrumentalKey(track);
    if (!k) return 0;
    const val = roundOffsetSec(delaySec);
    if (val === 0) delete savedLyricOffsetMap[k];
    else savedLyricOffsetMap[k] = val;
    persistSavedLyricOffsets();
    return val;
  }

  function extractLrcOffsetMs(rawText) {
    const m = /^\s*\uFEFF?\[offset:\s*([+-]?\d+)\s*\]/im.exec(String(rawText || ''));
    if (!m) return 0;
    const ms = parseInt(m[1], 10);
    return Number.isFinite(ms) ? ms : 0;
  }

  function applyOffsetTagToLrc(lrcText, delaySec) {
    const cleaned = String(lrcText || '').replace(/^\uFEFF?\[offset:\s*[+-]?\d+\s*\]\r?\n?/gim, '');
    // Standard LRC [offset:ms]: positive advances lyrics earlier, negative delays lyrics later
    const offsetMs = Math.round(-roundOffsetSec(delaySec) * 1000);
    if (offsetMs === 0) return cleaned;
    return `[offset:${offsetMs}]\n${cleaned}`;
  }

  // ==================== LRC / Enhanced LRC / YRC / KRC / QRC / TTML Parser ====================
  function parseTimeTag(minStr, secStr, fracStr) {
    const min = parseInt(minStr, 10) || 0;
    const sec = parseInt(secStr, 10) || 0;
    const f = fracStr || '0';
    const ms = f.length === 3 ? parseInt(f, 10) : f.length === 2 ? parseInt(f, 10) * 10 : parseInt(f, 10) * 100;
    return min * 60 + sec + ms / 1000;
  }

  function parseYrcLines(rawYrc) {
    const lines = [];
    const lineRx = /^\[(\d+),(\d+)\](.*)$/;
    const wordRx = /\((\d+),(\d+),\d+\)([^(]*)/g;
    for (const rawLine of String(rawYrc || '').split(/\r?\n/)) {
      const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const obj = JSON.parse(trimmed);
          if (typeof obj.t === 'number' && Array.isArray(obj.c)) {
            const text = obj.c.map((x) => x.tx || '').join('').trim();
            if (text) {
              lines.push({
                time: obj.t / 1000,
                endTime: obj.t / 1000 + 1.5,
                text,
                trans: '',
                romaji: '',
                words: null,
                isWordByWord: false,
                isEstimatedWords: false,
              });
            }
          }
        } catch {}
        continue;
      }
      const lm = lineRx.exec(trimmed);
      if (!lm) continue;
      const lineStart = parseInt(lm[1], 10) / 1000;
      const lineDur = parseInt(lm[2], 10) / 1000;
      const body = lm[3] || '';
      const words = [];
      let wm;
      wordRx.lastIndex = 0;
      while ((wm = wordRx.exec(body)) !== null) {
        const wStart = parseInt(wm[1], 10) / 1000;
        const wDur = parseInt(wm[2], 10) / 1000;
        const wText = wm[3] || '';
        if (wText) {
          words.push({ start: wStart, end: Math.max(wStart + 0.04, wStart + wDur), text: wText });
        }
      }
      const fullText = words.length ? words.map((w) => w.text).join('') : body.trim();
      if (fullText.trim()) {
        const realWords = words.length >= 2;
        lines.push({
          time: lineStart,
          endTime: lineStart + Math.max(0.2, lineDur),
          text: fullText.trim(),
          trans: '',
          romaji: '',
          words: realWords ? words : null,
          isWordByWord: realWords,
          isEstimatedWords: false,
        });
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function parseKrcLines(rawKrc) {
    const lines = [];
    const lineRx = /^\[(\d+),(\d+)\](.*)$/;
    const wordRx = /<(\d+),(\d+),\d+>([^<]*)/g;
    let krcTransArr = null;

    for (const rawLine of String(rawKrc || '').split(/\r?\n/)) {
      const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('[language:') && trimmed.endsWith(']')) {
        try {
          const b64 = trimmed.slice(10, -1);
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const meta = JSON.parse(new TextDecoder('utf-8').decode(bytes));
          const tr = (meta?.content || []).find((c) => c.type === 1 && Array.isArray(c.lyricContent));
          if (tr) krcTransArr = tr.lyricContent;
        } catch {}
        continue;
      }
      const lm = lineRx.exec(trimmed);
      if (!lm) continue;
      const lineStartMs = parseInt(lm[1], 10);
      const lineDurMs = parseInt(lm[2], 10);
      const body = lm[3] || '';
      const words = [];
      let wm;
      wordRx.lastIndex = 0;
      while ((wm = wordRx.exec(body)) !== null) {
        const wStart = (lineStartMs + parseInt(wm[1], 10)) / 1000;
        const wDur = parseInt(wm[2], 10) / 1000;
        const wText = wm[3] || '';
        if (wText) {
          words.push({ start: wStart, end: Math.max(wStart + 0.04, wStart + wDur), text: wText });
        }
      }
      const fullText = words.length ? words.map((w) => w.text).join('') : body.trim();
      if (fullText.trim()) {
        const realWords = words.length >= 2;
        lines.push({
          time: lineStartMs / 1000,
          endTime: (lineStartMs + Math.max(200, lineDurMs)) / 1000,
          text: fullText.trim(),
          trans: '',
          romaji: '',
          words: realWords ? words : null,
          isWordByWord: realWords,
          isEstimatedWords: false,
        });
      }
    }

    if (krcTransArr && krcTransArr.length) {
      for (let i = 0; i < Math.min(lines.length, krcTransArr.length); i++) {
        const t = Array.isArray(krcTransArr[i]) ? krcTransArr[i].join('').trim() : '';
        if (t && !Core.isPlaceholderTransText(t) && t !== lines[i].text) lines[i].trans = t;
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function parseEnhancedInlineWords(contentAfterTags) {
    const tagRx = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
    const matches = [];
    let m;
    while ((m = tagRx.exec(contentAfterTags)) !== null) {
      matches.push({ idx: m.index, endIdx: m.index + m[0].length, time: parseTimeTag(m[1], m[2], m[3]) });
    }
    if (matches.length < 2) return null;
    const words = [];
    if (matches[0].idx > 0) {
      const pre = contentAfterTags.slice(0, matches[0].idx);
      if (pre.trim()) words.push({ start: Math.max(0, matches[0].time - 0.3), end: matches[0].time, text: pre });
    }
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].time;
      const next = matches[i + 1];
      const seg = contentAfterTags.slice(matches[i].endIdx, next ? next.idx : contentAfterTags.length);
      if (!seg) continue;
      const end = next ? Math.max(start + 0.04, next.time) : start + Math.max(0.35, Math.min(1.8, seg.length * 0.24));
      words.push({ start, end, text: seg });
    }
    return words.length >= 2 ? words : null;
  }

  function attachTransLines(mainLines, rawTrans, toleranceSec = 1.2) {
    if (!rawTrans || !mainLines.length) return;
    const transLines = parseStandardLrc(Core.unescapeXmlEntities(rawTrans))
      .filter((tl) => !Core.isPlaceholderTransText(tl.text));
    if (!transLines.length) return;

    const pairs = [];
    for (let i = 0; i < mainLines.length; i++) {
      const ml = mainLines[i];
      if (ml.trans) continue;
      for (let j = 0; j < transLines.length; j++) {
        const tl = transLines[j];
        if (ml.text === tl.text) continue;
        const diff = Math.abs(ml.time - tl.time);
        if (diff <= toleranceSec) {
          pairs.push({ i, j, diff });
        }
      }
    }
    pairs.sort((a, b) => a.diff - b.diff);
    const usedMain = new Set();
    const usedTrans = new Set();
    for (const p of pairs) {
      if (usedMain.has(p.i) || usedTrans.has(p.j)) continue;
      usedMain.add(p.i);
      usedTrans.add(p.j);
      mainLines[p.i].trans = transLines[p.j].text;
    }
  }

  function parseStandardLrc(text) {
    if (!text) return [];
    const lines = [];
    const timeRx = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    for (const rawLine of String(text).split(/\r?\n/)) {
      const lineNoBom = rawLine.replace(/^\uFEFF/, '');
      const times = [];
      let m;
      timeRx.lastIndex = 0;
      while ((m = timeRx.exec(lineNoBom)) !== null) {
        times.push(parseTimeTag(m[1], m[2], m[3]));
      }
      const afterBrackets = lineNoBom.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '');
      const words = times.length === 1 ? parseEnhancedInlineWords(afterBrackets) : null;
      const clean = Core.unescapeXmlEntities(
        afterBrackets
          .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
          .trim()
          .replace(/^\[(ti|ar|al|by|offset|re|ve|id|hash|sign|qq|total|language|kana):[^\]]*\]$/i, '')
          .trim()
      );
      if (times.length > 0 && clean) {
        const realWords = Array.isArray(words) && words.length >= 2;
        for (const t of times) {
          lines.push({
            time: t,
            text: clean,
            trans: '',
            romaji: '',
            words: realWords ? words : null,
            isWordByWord: realWords,
            isEstimatedWords: false,
          });
        }
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function parseQrcLines(rawQrc) {
    let qrcBody = String(rawQrc || '');
    if (qrcBody.includes('LyricContent=')) {
      const m = /LyricContent="([\s\S]*)"\s*(?:\/?>|\s+LyricType=)/i.exec(qrcBody)
        || /LyricContent="([\s\S]*)"/.exec(qrcBody);
      if (m) {
        qrcBody = Core.unescapeXmlEntities(m[1]);
      }
    } else {
      qrcBody = Core.unescapeXmlEntities(qrcBody);
    }
    const lines = [];
    const lineRx = /^\[(\d+),(\d+)\](.*)$/;
    const wordRx = /([^(]*?)\((\d+),(\d+)\)/g;
    for (const rawLine of qrcBody.split(/\r?\n/)) {
      const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
      if (!trimmed) continue;
      const lm = lineRx.exec(trimmed);
      if (!lm) continue;
      const lineStart = parseInt(lm[1], 10) / 1000;
      const lineDur = parseInt(lm[2], 10) / 1000;
      const body = lm[3] || '';
      const words = [];
      let wm;
      wordRx.lastIndex = 0;
      while ((wm = wordRx.exec(body)) !== null) {
        const wText = wm[1] || '';
        const wStart = parseInt(wm[2], 10) / 1000;
        const wDur = parseInt(wm[3], 10) / 1000;
        if (wText) {
          words.push({ start: wStart, end: Math.max(wStart + 0.04, wStart + wDur), text: wText });
        }
      }
      const fullText = words.length ? words.map((w) => w.text).join('') : body.trim();
      if (fullText.trim()) {
        const realWords = words.length >= 2;
        lines.push({
          time: lineStart,
          endTime: lineStart + Math.max(0.2, lineDur),
          text: fullText.trim(),
          trans: '',
          romaji: '',
          words: realWords ? words : null,
          isWordByWord: realWords,
          isEstimatedWords: false,
        });
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function parseLrcText(rawMain, rawTrans, formatHint = '', options = {}) {
    const src = String(rawMain || '');
    const trackDuration = Number(options?.trackDuration) || 0;
    const trackTitle = String(options?.trackTitle || '');
    const shouldApplyPseudo = options?.applyPseudoWords !== false;

    // Auto-detect TTML XML
    if (formatHint === 'ttml' || /^\s*(?:<\?xml[\s\S]*?\?>\s*)?<tt\b/i.test(src)) {
      const ttmlParsed = Core.parseTtmlText(src);
      if (ttmlParsed && ttmlParsed.lines.length) {
        if (rawTrans && !ttmlParsed.hasTrans) {
          attachTransLines(ttmlParsed.lines, rawTrans, 0.5);
          ttmlParsed.hasTrans = ttmlParsed.lines.some((l) => !!l.trans);
        }
        if (shouldApplyPseudo && !ttmlParsed.isWordByWord) {
          Core.applyPseudoWordTimings(ttmlParsed, trackDuration || ttmlParsed.durationSec);
        }
        Core.analyzeLyricsSemantics(ttmlParsed, trackDuration || ttmlParsed.durationSec, null, { trackTitle });
        return ttmlParsed;
      }
    }

    const offsetMs = extractLrcOffsetMs(src);
    const delaySec = roundOffsetSec(-offsetMs / 1000);
    let mainLines = [];
    let detectedFormat = 'lrc';

    if (formatHint === 'yrc' || /\[\d+,\d+\]\(\d+,\d+,\d+\)/.test(src)) {
      mainLines = parseYrcLines(src);
      detectedFormat = 'yrc';
    } else if (formatHint === 'krc' || /\[\d+,\d+\]<\d+,\d+,\d+>/.test(src)) {
      mainLines = parseKrcLines(src);
      detectedFormat = 'krc';
    } else if (formatHint === 'qrc' || src.includes('LyricContent=') || /^\[\d+,\d+\].+\(\d+,\d+\)/m.test(src)) {
      mainLines = parseQrcLines(src);
      detectedFormat = 'qrc';
      if (!mainLines.length) {
        mainLines = parseStandardLrc(src);
        detectedFormat = 'lrc';
      }
    } else {
      mainLines = parseStandardLrc(src);
      detectedFormat = 'lrc';
    }

    if (mainLines.length === 0) {
      const plain = src
        .split(/\r?\n/)
        .map((l) => l.replace(/^\uFEFF/, '').replace(/^\[[a-z]{2}:.*\]$/i, '').trim())
        .filter(Boolean);
      return {
        synced: false,
        isWordByWord: false,
        hasWords: false,
        hasTrans: false,
        hasRomaji: false,
        hasBg: false,
        hasDuet: false,
        format: 'plain',
        durationSec: 0,
        offsetMs,
        delaySec,
        lines: plain.map((text, idx) => ({
          time: -1, text, trans: '', romaji: '', words: null,
          isWordByWord: false, isEstimatedWords: false, idx,
        })),
      };
    }

    const merged = [];
    for (const item of mainLines) {
      const prev = merged[merged.length - 1];
      if (prev && Math.abs(prev.time - item.time) < 0.08 && !prev.trans && prev.text !== item.text) {
        if (!Core.isPlaceholderTransText(item.text)) {
          if (!prev.words && item.words) {
            const oldText = prev.text;
            prev.text = item.text;
            prev.words = item.words;
            prev.isWordByWord = item.isWordByWord;
            if (!Core.isPlaceholderTransText(oldText)) prev.trans = oldText;
          } else {
            prev.trans = item.text;
          }
        }
      } else {
        merged.push({ ...item });
      }
    }

    // Clamp final word end-times inside next-line boundaries
    for (let i = 0; i < merged.length; i++) {
      const cur = merged[i];
      if (cur.words && cur.words.length) {
        const lastW = cur.words[cur.words.length - 1];
        const nextLineTime = merged[i + 1]?.time;
        if (nextLineTime && lastW.end > nextLineTime) {
          lastW.end = Math.max(lastW.start + 0.08, nextLineTime - 0.05);
        }
      }
    }

    if (rawTrans) {
      attachTransLines(merged, rawTrans);
    }

    const isWordByWord = merged.some((l) => Array.isArray(l.words) && l.words.length >= 2 && !l.isEstimatedWords);
    if (isWordByWord && detectedFormat === 'lrc') detectedFormat = 'elrc';
    const hasTrans = merged.some((l) => !!l.trans);
    const last = merged[merged.length - 1];
    const durationSec = last ? Math.max(last.endTime || 0, last.time || 0) : 0;

    const result = {
      synced: true,
      isWordByWord,
      hasWords: isWordByWord,
      hasTrans,
      hasRomaji: false,
      hasBg: false,
      hasDuet: false,
      format: detectedFormat,
      durationSec,
      offsetMs,
      delaySec,
      lines: merged,
    };

    // Apply pseudo word-by-word fallback for plain synced LRC while preserving isWordByWord: false!
    if (shouldApplyPseudo && !result.isWordByWord) {
      Core.applyPseudoWordTimings(result, trackDuration || durationSec);
    }
    Core.analyzeLyricsSemantics(result, trackDuration || durationSec, null, { trackTitle });
    return result;
  }

  function serializeBilingualLrc(lines, delaySec = 0) {
    const fmt = (sec, angle = false) => {
      const safe = Math.max(0, sec);
      const m = Math.floor(safe / 60);
      const s = Math.floor(safe % 60);
      const cs = Math.floor((safe - Math.floor(safe)) * 100);
      const inner = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
      return angle ? `<${inner}>` : `[${inner}]`;
    };
    const out = [];
    const offsetMs = Math.round(-roundOffsetSec(delaySec) * 1000);
    if (offsetMs !== 0) out.push(`[offset:${offsetMs}]`);
    for (const l of lines) {
      if (l.time >= 0) {
        // NEVER serialize pseudo-estimated words as fake enhanced-LRC tags!
        const isGenuineWords = Array.isArray(l.words) && l.words.length >= 2 && l.isWordByWord !== false && !l.isEstimatedWords;
        if (isGenuineWords) {
          const body = l.words.map((w) => `${fmt(w.start, true)}${w.text}`).join('')
            + fmt(l.words[l.words.length - 1].end, true);
          out.push(`${fmt(l.time)}${body}`);
        } else {
          out.push(`${fmt(l.time)}${l.text}`);
        }
        if (l.trans) out.push(`${fmt(l.time)}${l.trans}`);
      } else {
        out.push(l.text);
      }
    }
    return out.join('\n');
  }

  // ==================== ESLyric <profile>\lyrics\ Folder Reader ====================
  async function getProfilePath() {
    if (cachedProfilePath) return cachedProfilePath;
    if (!global.fb?.misc?.getProfilePath) return '';
    try {
      const res = await global.fb.misc.getProfilePath();
      cachedProfilePath = res?.path || res?.value || '';
    } catch {
      cachedProfilePath = '';
    }
    return cachedProfilePath;
  }

  async function listEslyricFiles(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedEslyricFiles && now - cachedEslyricAt < 8000) {
      return cachedEslyricFiles;
    }
    const prof = await getProfilePath();
    if (!prof || !global.fb?.file?.list) return { dir: '', files: [] };
    const dir = `${prof.replace(/[\\/]+$/, '')}\\lyrics`;
    try {
      const res = await global.fb.file.list(dir);
      if (res && res.success !== false) {
        const files = (res.files || res.items || []).filter((f) => /\.(lrc|txt|ttml)$/i.test(f));
        cachedEslyricFiles = { dir, files };
        cachedEslyricAt = now;
        return cachedEslyricFiles;
      }
    } catch {}
    return { dir, files: [] };
  }

  function pickSemanticMeta(parsed) {
    return {
      hasChorus: !!parsed?.hasChorus,
      chorusMethod: parsed?.chorusMethod || (parsed?.hasChorus ? 'text' : 'none'),
      chorusDebug: parsed?.chorusDebug || null,
      hasLongNotes: !!parsed?.hasLongNotes,
      hasInterludes: !!parsed?.hasInterludes,
      introInterludeEnd: parsed?.introInterludeEnd || 0,
      _hasExplicitSongPartChorus: !!parsed?._hasExplicitSongPartChorus,
      _textRepeatMask: Array.isArray(parsed?._textRepeatMask) ? parsed._textRepeatMask : null,
      _trackTitle: parsed?._trackTitle || '',
    };
  }

  async function findInEslyricFolder(track, forceRefresh = false) {
    const listing = await listEslyricFiles(forceRefresh);
    const files = listing?.files || [];
    if (!files.length || !track?.title) return null;

    let bestFile = null;
    let bestScore = -Infinity;

    for (const fname of files) {
      const base = fname.split(/[\\/]/).pop().replace(/\.(lrc|txt|ttml)$/i, '');
      const isTtmlFile = /\.ttml$/i.test(fname);
      let ev = Core.scoreCandidate(track, { title: base, artist: '', duration: 0, formatHint: isTtmlFile ? 'ttml' : 'lrc' }, { strict: true });
      const sepIdx = base.indexOf(' - ');
      if (sepIdx > 0) {
        const candArtist = base.slice(0, sepIdx).trim();
        const candTitle = base.slice(sepIdx + 3).trim();
        const evSplit = Core.scoreCandidate(track, { title: candTitle, artist: candArtist, duration: 0, formatHint: isTtmlFile ? 'ttml' : 'lrc' }, { strict: true });
        if (evSplit.score > ev.score) ev = evSplit;
      }
      if (ev.matched && ev.score > bestScore) {
        bestScore = ev.score;
        bestFile = fname.includes('\\') || fname.includes('/') ? fname : `${listing.dir}\\${fname}`;
      }
    }

    if (!bestFile || !global.fb?.file?.read) return null;
    try {
      const rd = await global.fb.file.read(bestFile);
      if (rd && rd.success !== false && rd.content && rd.content.trim()) {
        const hint = /\.ttml$/i.test(bestFile) ? 'ttml' : '';
        const parsed = parseLrcText(rd.content, '', hint, { trackDuration: track.duration, trackTitle: track.title });
        if (parsed.lines.length > 0) {
          return {
            status: 'loaded',
            source: parsed.isWordByWord ? 'ESLyric 歌词库 · 逐字' : 'ESLyric 歌词库',
            sourcePath: bestFile,
            isSaved: true,
            localSource: 'eslyric',
            synced: parsed.synced,
            isWordByWord: parsed.isWordByWord,
            hasWords: parsed.hasWords,
            hasTrans: parsed.hasTrans,
            hasRomaji: parsed.hasRomaji,
            hasBg: parsed.hasBg,
            hasDuet: parsed.hasDuet,
            ...pickSemanticMeta(parsed),
            format: parsed.format,
            delaySec: parsed.delaySec || 0,
            lines: parsed.lines,
            rawText: rd.content,
          };
        }
      }
    } catch {}
    return null;
  }

  async function searchLocalEslyricFolder(title, artist) {
    const listing = await listEslyricFiles(true);
    const files = listing?.files || [];
    if (!files.length || !title) return [];

    const qCompact = Core.compactTitle(title);
    const aCompact = Core.compactTitle(artist || '');
    const scored = [];

    for (const fname of files) {
      const base = fname.split(/[\\/]/).pop().replace(/\.(lrc|txt|ttml)$/i, '');
      const isTtmlFile = /\.ttml$/i.test(fname);
      const fullPath = fname.includes('\\') || fname.includes('/') ? fname : `${listing.dir}\\${fname}`;
      let candArtist = '';
      let candTitle = base;
      const sepIdx = base.indexOf(' - ');
      if (sepIdx > 0) {
        candArtist = base.slice(0, sepIdx).trim();
        candTitle = base.slice(sepIdx + 3).trim();
      }
      const baseCompact = Core.compactTitle(base);
      const tCompact = Core.compactTitle(candTitle);
      let score = Math.max(Core.diceSimilarity(qCompact, tCompact), Core.diceSimilarity(qCompact, baseCompact));
      if (qCompact && (tCompact.includes(qCompact) || qCompact.includes(tCompact) || baseCompact.includes(qCompact))) {
        score = Math.max(score, 0.85);
      }
      if (aCompact && candArtist) {
        const ca = Core.compactTitle(candArtist);
        if (ca === aCompact || ca.includes(aCompact) || aCompact.includes(ca)) score += 0.15;
      }
      if (score >= 0.45) {
        scored.push({
          score,
          source: 'ESLyric 本地库',
          id: `local:${base}`,
          title: candTitle || base,
          artist: candArtist || '本地缓存',
          album: 'profile\\lyrics',
          duration: 0,
          isLocal: true,
          formatHint: isTtmlFile ? 'ttml' : 'lrc',
          isWordByWordHint: isTtmlFile,
          async fetchLyrics() {
            if (!global.fb?.file?.read) return null;
            const rd = await global.fb.file.read(fullPath).catch(() => null);
            if (!rd || rd.success === false || !rd.content || !rd.content.trim()) return null;
            return { rawMain: rd.content, rawTrans: '', format: isTtmlFile ? 'ttml' : 'lrc' };
          },
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 6);
  }

  function buildEslyricBaseStem(track) {
    const cleaned = Core.cleanSearchQuery(track?.title || '', track?.artist || '');
    const sanitize = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\.+$/, '').trim();
    const artist = sanitize(cleaned.artist);
    const title = sanitize(cleaned.title);
    if (!title) return '';
    return artist ? `${artist} - ${title}` : title;
  }

  function normalizePathKey(p) {
    return String(p || '').replace(/\//g, '\\').toLowerCase();
  }

  async function findMatchingEslyricPaths(track, extraSourcePath = '') {
    const listing = await listEslyricFiles(true);
    const dir = (listing?.dir || '').replace(/[\\/]+$/, '');
    const files = listing?.files || [];
    const matched = [];
    const seen = new Set();

    const addIfInDir = (fullPath) => {
      if (!fullPath || !dir) return;
      const norm = normalizePathKey(fullPath);
      const normDir = normalizePathKey(dir) + '\\';
      if (!norm.startsWith(normDir)) return;
      if (!seen.has(norm)) {
        seen.add(norm);
        matched.push(fullPath);
      }
    };

    if (extraSourcePath) addIfInDir(extraSourcePath);

    const cleaned = Core.cleanSearchQuery(track?.title || '', track?.artist || '');
    const matchTrack = cleaned.hadAudioExt
      ? { ...track, title: cleaned.title || track.title, artist: cleaned.artist || track.artist }
      : track;
    const canonicalStem = buildEslyricBaseStem(track).toLowerCase();
    const bareTitleStem = String(cleaned.title || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\.+$/, '').trim().toLowerCase();

    for (const fname of files) {
      const fullPath = fname.includes('\\') || fname.includes('/') ? fname : `${dir}\\${fname}`;
      const base = fname.split(/[\\/]/).pop().replace(/\.(lrc|txt|ttml)$/i, '');
      const baseLower = base.toLowerCase();
      if ((canonicalStem && baseLower === canonicalStem) || (bareTitleStem && baseLower === bareTitleStem)) {
        addIfInDir(fullPath);
        continue;
      }
      if (!matchTrack?.title) continue;
      let ev = Core.scoreCandidate(matchTrack, { title: base, artist: '', duration: 0 }, { strict: true });
      const sepIdx = base.indexOf(' - ');
      if (sepIdx > 0) {
        const candArtist = base.slice(0, sepIdx).trim();
        const candTitle = base.slice(sepIdx + 3).trim();
        const evSplit = Core.scoreCandidate(matchTrack, { title: candTitle, artist: candArtist, duration: 0 }, { strict: true });
        if (evSplit.score > ev.score) ev = evSplit;
      }
      if (ev.matched) addIfInDir(fullPath);
    }
    return { dir, matched };
  }

  async function findSavedTtmlInEslyricFolder(track, forceRefresh = false) {
    const listing = await listEslyricFiles(forceRefresh);
    const files = (listing?.files || []).filter((f) => /\.ttml$/i.test(f));
    if (!files.length || !track?.title) return null;

    let bestFile = null;
    let bestScore = -Infinity;
    for (const fname of files) {
      const base = fname.split(/[\\/]/).pop().replace(/\.ttml$/i, '');
      let ev = Core.scoreCandidate(track, { title: base, artist: '', duration: 0, formatHint: 'ttml' }, { strict: true });
      const sepIdx = base.indexOf(' - ');
      if (sepIdx > 0) {
        const candArtist = base.slice(0, sepIdx).trim();
        const candTitle = base.slice(sepIdx + 3).trim();
        const evSplit = Core.scoreCandidate(track, { title: candTitle, artist: candArtist, duration: 0, formatHint: 'ttml' }, { strict: true });
        if (evSplit.score > ev.score) ev = evSplit;
      }
      if (ev.matched && ev.score > bestScore) {
        bestScore = ev.score;
        bestFile = fname.includes('\\') || fname.includes('/') ? fname : `${listing.dir}\\${fname}`;
      }
    }
    if (!bestFile || !global.fb?.file?.read) return null;
    try {
      const rd = await global.fb.file.read(bestFile);
      if (rd && rd.success !== false && rd.content && /<tt\b/i.test(rd.content)) {
        const parsed = parseLrcText(rd.content, '', 'ttml', { trackDuration: track.duration, trackTitle: track.title });
        if (parsed && parsed.lines.length > 0) {
          return {
            status: 'loaded',
            source: parsed.isWordByWord ? 'ESLyric 歌词库 · TTML 逐字' : 'ESLyric 歌词库 · TTML',
            sourcePath: bestFile,
            isSaved: true,
            localSource: 'eslyric',
            synced: parsed.synced,
            isWordByWord: parsed.isWordByWord,
            hasWords: parsed.hasWords,
            hasTrans: parsed.hasTrans,
            hasRomaji: parsed.hasRomaji,
            hasBg: parsed.hasBg,
            hasDuet: parsed.hasDuet,
            ...pickSemanticMeta(parsed),
            format: parsed.format,
            delaySec: parsed.delaySec || 0,
            lines: parsed.lines,
            rawText: serializeBilingualLrc(parsed.lines),
            rawTtml: rd.content,
          };
        }
      }
    } catch {}
    return null;
  }

  async function saveToEslyricFolder(track, lrcText) {
    const prof = await getProfilePath();
    const stem = buildEslyricBaseStem(track);
    if (!prof || !global.fb?.file?.write || !stem || !lrcText) return false;
    const full = `${prof.replace(/[\\/]+$/, '')}\\lyrics\\${stem}.lrc`;
    try {
      const res = await global.fb.file.write(full, lrcText);
      cachedEslyricFiles = null;
      return !!(res && res.success !== false);
    } catch {
      return false;
    }
  }

  function extractNativeFsDir(trackPath) {
    if (!trackPath) return '';
    let s = String(trackPath).replace(/\|subsong:\d+$/i, '').trim();
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/+/i, '');
      try { s = decodeURIComponent(s); } catch {}
    }
    s = s.replace(/\//g, '\\');
    const idx = s.lastIndexOf('\\');
    return idx > 0 ? s.slice(0, idx) : '';
  }

  /**
   * Saves user-chosen/edited lyrics and REPLACES any existing embedded lyrics,
   * sidecar .lrc/.txt files next to the audio file, and stale ESLyric cache files.
   */
  async function saveAndReplaceLyrics(track, {
    lrcText = '',
    rawTtml = '',
    delaySec = 0,
    previousLyrics = null,
    playlistIdx = -1,
  } = {}) {
    const offsetSec = roundOffsetSec(delaySec || 0);
    const lrcToSave = applyOffsetTagToLrc(lrcText, offsetSec);
    const hasValidTtml = !!(rawTtml && /<tt\b/i.test(rawTtml));

    const report = {
      success: false,
      hadEmbedded: false,
      replacedEmbedded: false,
      embeddedError: '',
      preferExternalFallback: false,
      replacedSidecar: false,
      sidecarPath: '',
      cleanedSidecars: 0,
      replacedEslyric: false,
      eslyricPath: '',
      eslyricLrcPath: '',
      savedTtml: false,
      cleanedEslyricFiles: 0,
      lrcText: lrcToSave,
      offsetSec,
    };

    if (!track || !lrcToSave) return report;

    // Remote NAS / Cast receiver track: strictly honor Read-Only mode unless server write backdoor is open!
    if (global.FoominiRemote?.isRemoteTrack?.(track)) {
      if (global.FoominiRemote.isReadOnly()) {
        report.readOnlyBlocked = true;
        return report;
      }
      const payloadText = hasValidTtml ? rawTtml : lrcToSave;
      const payloadFmt = hasValidTtml ? 'ttml' : 'lrc';
      const sv = await global.FoominiRemote.saveLyricsToServer(track, payloadText, payloadFmt).catch(() => null);
      if (sv?.ok) {
        await global.FoominiRemote.saveLyricMetaToServer(track, { offsetSec, instrumental: false, preferExternal: true }).catch(() => {});
        report.success = true;
        report.replacedEslyric = true;
        report.savedTtml = hasValidTtml;
      } else if (sv?.readOnly) {
        report.readOnlyBlocked = true;
      }
      return report;
    }

    // 1. Inspect existing sources (embedded tags + sidecar files + ESLyric cache files)
    let existingSources = [];
    if (track.path && global.fb?.lyrics?.exists) {
      try {
        const ex = await global.fb.lyrics.exists(track.path);
        if (ex && Array.isArray(ex.sources)) existingSources = ex.sources;
      } catch {}
    }
    const hadEmbedded = existingSources.includes('embedded')
      || previousLyrics?.localSource === 'embedded';
    report.hadEmbedded = hadEmbedded;

    const existingSidecarNames = existingSources
      .filter((s) => typeof s === 'string' && s.startsWith('file:'))
      .map((s) => s.slice(5))
      .filter(Boolean);

    const esMatch = await findMatchingEslyricPaths(
      track,
      previousLyrics?.localSource === 'eslyric' ? previousLyrics.sourcePath : ''
    );

    // 2. Replace embedded lyrics tag when the track originally had embedded lyrics
    if (hadEmbedded && track.path) {
      let existingTagMap = {};
      if (global.fb?.metadata?.get) {
        try {
          const md = await global.fb.metadata.get(track.path);
          const rawTags = md?.tags || md?.metadata || md?.info?.tags || {};
          if (rawTags && typeof rawTags === 'object') {
            for (const [k, v] of Object.entries(rawTags)) {
              existingTagMap[k.toUpperCase()] = Array.isArray(v) ? v.join('; ') : String(v ?? '');
            }
          }
        } catch {}
      }

      // Write new lyrics to LYRICS and clear any stale sibling embedded lyrics tags so old text cannot shadow!
      const tagPatch = { LYRICS: lrcToSave };
      for (const altKey of KNOWN_EMBEDDED_LYRICS_TAGS.slice(1)) {
        if (altKey in existingTagMap && existingTagMap[altKey]) {
          tagPatch[altKey] = [];
        }
      }

      let embRes = null;
      if (global.TagTools?.writeSingleTags) {
        embRes = await global.TagTools.writeSingleTags(track, tagPatch, existingTagMap, playlistIdx).catch((e) => ({
          success: false,
          error: e?.message || '写入内嵌歌词失败',
        }));
      } else if (global.fb?.metadata?.write) {
        const subOpts = (track.subsong && Number(track.subsong) > 0) ? { cueIndex: Number(track.subsong) } : undefined;
        embRes = await global.fb.metadata.write(track.path, tagPatch, subOpts).catch((e) => ({
          success: false,
          error: e?.message || '写入内嵌歌词失败',
        }));
      } else if (global.fb?.lyrics?.save) {
        embRes = await global.fb.lyrics.save(track.path, lrcToSave, { target: 'embedded', tagName: 'LYRICS' }).catch((e) => ({
          success: false,
          error: e?.message || '写入内嵌歌词失败',
        }));
      }

      if (embRes && embRes.success !== false) {
        report.replacedEmbedded = true;
        setPreferExternalLyrics(track, false);
      } else {
        report.embeddedError = embRes?.error || '音频格式或文件权限不支持替换内嵌歌词';
      }
    }

    // 3. Replace sidecar .lrc next to the audio file (and delete stale duplicate sidecar .txt/.lrc)
    if (track.path && global.fb?.lyrics?.save) {
      const sv = await global.fb.lyrics.save(track.path, lrcToSave, { target: 'file' }).catch(() => null);
      if (sv && sv.success !== false) {
        report.replacedSidecar = true;
        report.sidecarPath = sv.savedTo || '';
        const savedBaseLower = (sv.savedTo || '').split(/[\\/]/).pop().toLowerCase();
        const audioDir = extractNativeFsDir(sv.savedTo || track.path);
        if (audioDir && savedBaseLower && global.fb?.file?.delete) {
          for (const oldName of existingSidecarNames) {
            if (oldName.toLowerCase() === savedBaseLower) continue;
            const staleFull = `${audioDir}\\${oldName}`;
            const del = await global.fb.file.delete(staleFull, { moveToTrash: false }).catch(() => null);
            if (del && del.success !== false) report.cleanedSidecars++;
          }
        }
      }
    }

    // 4. Replace ESLyric cache folder (<profile>\lyrics\) and purge stale old cache files for this track
    const prof = await getProfilePath();
    const stem = buildEslyricBaseStem(track);
    if (prof && stem && global.fb?.file?.write) {
      const dir = `${prof.replace(/[\\/]+$/, '')}\\lyrics`;
      const lrcTargetPath = `${dir}\\${stem}.lrc`;
      const ttmlTargetPath = hasValidTtml ? `${dir}\\${stem}.ttml` : '';
      const keptKeys = new Set();

      const wrLrc = await global.fb.file.write(lrcTargetPath, lrcToSave).catch(() => null);
      if (wrLrc && wrLrc.success !== false) {
        report.replacedEslyric = true;
        report.eslyricLrcPath = lrcTargetPath;
        report.eslyricPath = lrcTargetPath;
        keptKeys.add(normalizePathKey(lrcTargetPath));
      }

      if (ttmlTargetPath) {
        const wrTtml = await global.fb.file.write(ttmlTargetPath, rawTtml).catch(() => null);
        if (wrTtml && wrTtml.success !== false) {
          report.replacedEslyric = true;
          report.savedTtml = true;
          report.eslyricPath = ttmlTargetPath;
          keptKeys.add(normalizePathKey(ttmlTargetPath));
        }
      }

      // Remove all older matching files in <profile>\lyrics\ (different names, stale .txt, or old .ttml replaced by .lrc)
      if (report.replacedEslyric && global.fb?.file?.delete) {
        for (const oldPath of esMatch.matched) {
          if (keptKeys.has(normalizePathKey(oldPath))) continue;
          const del = await global.fb.file.delete(oldPath, { moveToTrash: false }).catch(() => null);
          if (del && del.success !== false) report.cleanedEslyricFiles++;
        }
      }
      cachedEslyricFiles = null;
    }

    // Safety net: if track had uneditable embedded lyrics (e.g. .iso/.cue/.dff) and we saved external/cache,
    // mark preferExternal so future playback uses the newly saved better lyrics instead of the stale embedded tag!
    if (hadEmbedded && !report.replacedEmbedded && (report.replacedSidecar || report.replacedEslyric)) {
      setPreferExternalLyrics(track, true);
      report.preferExternalFallback = true;
    }

    report.success = !!(report.replacedEmbedded || report.replacedSidecar || report.replacedEslyric);
    if (report.success) {
      setSavedLyricOffset(track, offsetSec);
    }
    return report;
  }

  // ==================== Native C++ HTTP Wrapper (Sync & Async http:response) ====================
  function nativeHttp(method, url, body, headers = {}, timeoutMs = 8000) {
    if (!global.fb?.http) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let requestId = null;
      const earlyMap = new Map();
      let off = null;

      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (off) { try { off(); } catch {} off = null; }
        resolve(val);
      };

      const timer = setTimeout(() => {
        if (requestId && global.fb?.http?.abort) {
          global.fb.http.abort(requestId).catch(() => {});
        }
        done(null);
      }, timeoutMs + 1500);

      if (typeof global.fb.on === 'function') {
        off = global.fb.on('http:response', (ev) => {
          if (!ev || !ev.requestId) return;
          if (requestId === null) {
            earlyMap.set(ev.requestId, ev);
          } else if (ev.requestId === requestId) {
            done(ev);
          }
        });
      }

      const opts = { headers, timeout: timeoutMs };
      const callPromise = method === 'POST'
        ? global.fb.http.post(url, body, opts)
        : global.fb.http.get(url, opts);

      callPromise.then((init) => {
        if (!init || init.success === false) {
          done(null);
          return;
        }
        if (!init.async) {
          done(init);
          return;
        }
        requestId = init.requestId;
        if (earlyMap.has(requestId)) {
          done(earlyMap.get(requestId));
        }
      }).catch(() => done(null));
    });
  }

  async function httpGetText(url, headers = {}, timeoutMs = 6000) {
    const res = await nativeHttp('GET', url, undefined, headers, timeoutMs);
    if (!res || res.success === false || (res.status && res.status !== 200) || !res.body) return null;
    return String(res.body);
  }

  async function httpGetJson(url, headers = {}, timeoutMs = 6500) {
    const body = await httpGetText(url, headers, timeoutMs);
    if (!body) return null;
    try { return JSON.parse(body); } catch { return null; }
  }

  async function httpPostFormJson(url, paramsObj, headers = {}, timeoutMs = 6500) {
    const body = Object.entries(paramsObj)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const res = await nativeHttp('POST', url, body, {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    }, timeoutMs);
    if (!res || res.success === false || (res.status && res.status !== 200) || !res.body) return null;
    try { return JSON.parse(res.body); } catch { return null; }
  }

  // ==================== AMLL TTML DB Source (Cached Index + Direct ID Lookup) ====================
  function hydrateAmllIndexRows(rows) {
    const entries = [];
    const byNcm = new Map();
    const byQq = new Map();

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      if (!Array.isArray(r) || !r[0]) continue;
      const file = String(r[0]);
      const titles = Array.isArray(r[1]) ? r[1].filter(Boolean) : [];
      const artists = Array.isArray(r[2]) ? r[2].filter(Boolean) : [];
      const album = String(r[3] || '');
      const ncmIds = Array.isArray(r[4]) ? r[4].map(String).filter(Boolean) : [];
      const qqIds = Array.isArray(r[5]) ? r[5].map(String).filter(Boolean) : [];
      if (!titles.length) continue;

      const compactTitles = [];
      for (const t of titles) {
        const c = Core.compactTitle(t);
        if (c && !compactTitles.includes(c)) compactTitles.push(c);
      }
      if (!compactTitles.length) continue;

      const entry = { file, titles, artists, album, ncmIds, qqIds, compactTitles, order: idx };
      entries.push(entry);
      // Chronological order: newer rows override older ones for the same platform ID!
      for (const id of ncmIds) byNcm.set(id, entry);
      for (const id of qqIds) byQq.set(id, entry);
    }

    amllIndexEntries = entries;
    amllByNcmId = byNcm;
    amllByQqId = byQq;
    amllIndexLoadedAt = Date.now();
    return entries;
  }

  function parseAmllIndexJsonl(rawText) {
    const rows = [];
    for (const line of String(rawText || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const file = obj?.rawLyricFile;
        const metaArr = obj?.metadata;
        if (!file || !Array.isArray(metaArr)) continue;
        const map = {};
        for (const pair of metaArr) {
          if (Array.isArray(pair) && pair.length >= 2) {
            map[pair[0]] = Array.isArray(pair[1]) ? pair[1] : [pair[1]];
          }
        }
        const titles = map.musicName || [];
        if (!titles.length) continue;
        const artists = map.artists || [];
        const album = (map.album && map.album[0]) || '';
        const ncmIds = map.ncmMusicId || [];
        const qqIds = map.qqMusicId || [];
        rows.push([file, titles, artists, album, ncmIds, qqIds]);
      } catch {}
    }
    return rows;
  }

  async function loadAmllIndexDiskCache() {
    const prof = await getProfilePath();
    if (!prof || !global.fb?.file?.read) return null;
    const cachePath = `${prof.replace(/[\\/]+$/, '')}\\lyrics\\${AMLL_INDEX_CACHE_FILENAME}`;
    try {
      const rd = await global.fb.file.read(cachePath);
      if (rd && rd.success !== false && rd.content) {
        const parsed = JSON.parse(rd.content);
        if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 50) {
          const age = Date.now() - (Number(parsed.fetchedAt) || 0);
          return { rows: parsed.rows, fresh: age < AMLL_INDEX_TTL_MS };
        }
      }
    } catch {}
    return null;
  }

  async function saveAmllIndexDiskCache(rows) {
    const prof = await getProfilePath();
    if (!prof || !global.fb?.file?.write || !Array.isArray(rows) || !rows.length) return;
    const cachePath = `${prof.replace(/[\\/]+$/, '')}\\lyrics\\${AMLL_INDEX_CACHE_FILENAME}`;
    try {
      await global.fb.file.write(cachePath, JSON.stringify({ fetchedAt: Date.now(), rows }));
    } catch {}
  }

  async function ensureAmllIndex(timeoutMs = 4500) {
    const now = Date.now();
    if (amllIndexEntries && now - amllIndexLoadedAt < AMLL_INDEX_TTL_MS) {
      return amllIndexEntries;
    }
    if (amllIndexFailedAt && now - amllIndexFailedAt < AMLL_FAIL_COOLDOWN_MS) {
      return amllIndexEntries || null;
    }

    if (!amllIndexLoadingPromise) {
      amllIndexLoadingPromise = (async () => {
        try {
          // 1. Try local disk cache first for instant startup
          const cached = await loadAmllIndexDiskCache();
          if (cached?.rows?.length) {
            hydrateAmllIndexRows(cached.rows);
            if (cached.fresh) return amllIndexEntries;
          }

          // 2. Fetch fresh index from fastest available mirror
          for (const base of AMLL_MIRRORS) {
            const txt = await httpGetText(
              `${base}/metadata/raw-lyrics-index.jsonl`,
              { 'User-Agent': 'Foomini-fb2k/2.1' },
              5500
            );
            if (txt && txt.includes('rawLyricFile')) {
              const rows = parseAmllIndexJsonl(txt);
              if (rows.length > 50) {
                hydrateAmllIndexRows(rows);
                saveAmllIndexDiskCache(rows).catch(() => {});
                amllIndexFailedAt = 0;
                return amllIndexEntries;
              }
            }
          }

          // All mirrors failed -> keep stale disk cache if present, else cool down silently
          if (!amllIndexEntries) amllIndexFailedAt = Date.now();
          return amllIndexEntries || null;
        } catch {
          if (!amllIndexEntries) amllIndexFailedAt = Date.now();
          return amllIndexEntries || null;
        } finally {
          amllIndexLoadingPromise = null;
        }
      })();
    }

    return await Core.withTimeout(amllIndexLoadingPromise, timeoutMs, amllIndexEntries || null);
  }

  async function fetchAmllTtmlByPath(relPath, timeoutMs = 4500) {
    const cleanPath = String(relPath || '').replace(/^\/+/, '');
    if (!cleanPath) return null;
    if (amllTtmlCache.has(cleanPath)) return amllTtmlCache.get(cleanPath);
    if (amllMissCache.has(cleanPath)) return null;

    for (const base of AMLL_MIRRORS) {
      const url = `${base}/${cleanPath}`;
      const res = await nativeHttp('GET', url, undefined, { 'User-Agent': 'Foomini-fb2k/2.1' }, timeoutMs);
      if (res && res.success !== false && (!res.status || res.status === 200) && res.body && /<tt\b/i.test(res.body)) {
        if (amllTtmlCache.size >= 48) {
          const oldestKey = amllTtmlCache.keys().next().value;
          if (oldestKey) amllTtmlCache.delete(oldestKey);
        }
        amllTtmlCache.set(cleanPath, res.body);
        return res.body;
      }
      // Definite 404 on primary CDN -> no need to hit fallback mirrors for the exact same missing file
      if (res && res.status === 404) {
        if (amllMissCache.size >= 240) amllMissCache.clear();
        amllMissCache.add(cleanPath);
        return null;
      }
    }
    return null;
  }

  function buildAmllCandidate(entry, { duration = 0, idMatched = false, directRelPath = '' } = {}) {
    const relPath = directRelPath || `raw-lyrics/${entry.file}`;
    const displayTitle = entry.titles[0] || '';
    const displayArtist = (entry.artists || []).join(' / ');
    return {
      source: 'AMLL TTML',
      id: `amll:${relPath}`,
      title: displayTitle,
      titles: entry.titles,
      artist: displayArtist,
      artists: entry.artists,
      album: entry.album || '',
      duration: Number(duration) || 0,
      ncmIds: entry.ncmIds || [],
      qqIds: entry.qqIds || [],
      formatHint: 'ttml',
      isWordByWordHint: true,
      idMatched: !!idMatched,
      amllRelPath: relPath,
      async fetchLyrics() {
        const xml = await fetchAmllTtmlByPath(relPath, 4500);
        if (!xml) return null;
        return { rawMain: xml, rawTrans: '', format: 'ttml' };
      },
    };
  }

  async function searchAmllTtmlDb(title, artist, durationSec = 0, { timeoutMs = 4500 } = {}) {
    const entries = await ensureAmllIndex(timeoutMs);
    if (!entries || !entries.length || !title) return [];

    const qCompact = Core.compactTitle(title);
    if (!qCompact) return [];
    const localProbe = { title, artist, duration: durationSec };

    // Fast scan across compact titles; keep newest revision per normalized song key
    const hits = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      let fastHit = false;
      for (const ct of e.compactTitles) {
        if (ct === qCompact || ct.includes(qCompact) || qCompact.includes(ct)) {
          fastHit = true;
          break;
        }
        if (Math.abs(ct.length - qCompact.length) <= Math.max(4, Math.floor(qCompact.length * 0.55))) {
          if (Core.diceSimilarity(qCompact, ct) >= 0.62) {
            fastHit = true;
            break;
          }
        }
      }
      if (!fastHit) continue;
      const sc = Core.scoreCandidate(localProbe, {
        title: e.titles[0],
        titles: e.titles,
        artist: e.artists.join(' / '),
        artists: e.artists,
        album: e.album,
        duration: 0,
        source: 'AMLL TTML',
        formatHint: 'ttml',
      }, { strict: false });
      if (sc.titleSim >= 0.62) {
        hits.push({ entry: e, score: sc.score, titleSim: sc.titleSim, order: e.order });
      }
    }

    hits.sort((a, b) => (b.score - a.score) || (b.order - a.order));

    // Deduplicate identical ncmId / file revisions (preferring highest score & newest revision)
    const out = [];
    const seenKeys = new Set();
    for (const h of hits) {
      const dedupeKey = (h.entry.ncmIds[0] ? `ncm:${h.entry.ncmIds[0]}` : '')
        || (h.entry.qqIds[0] ? `qq:${h.entry.qqIds[0]}` : '')
        || `${h.entry.compactTitles[0]}::${Core.compactTitle(h.entry.artists[0] || '')}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      out.push(buildAmllCandidate(h.entry, { duration: 0, idMatched: false }));
      if (out.length >= 6) break;
    }
    return out;
  }

  /**
   * Cross-links top matching NetEase / QQ candidates to AMLL TTML DB by platform ID:
   * - If an existing AMLL index candidate shares the same NCM/QQ ID, enriches it with exact duration!
   * - If AMLL index didn't return it (or index download was offline/slow), performs fast direct
   *   `ncm-lyrics/{id}.ttml` / `qq-lyrics/{id}.ttml` lookup with exact inherited duration!
   */
  async function enrichAndProbeAmllByPlatformIds(amllCands, ncmCands, qqCands, localTrack, { timeoutMs = 2600 } = {}) {
    const extra = [];
    const existingFiles = new Set((amllCands || []).map((c) => c.amllRelPath));

    // Build duration lookup from matched NCM & QQ results
    const ncmDurMap = new Map();
    const qqDurMap = new Map();
    for (const c of (ncmCands || [])) {
      if (c.rawId && c.duration > 10) ncmDurMap.set(String(c.rawId), c.duration);
    }
    for (const c of (qqCands || [])) {
      if (c.duration > 10) {
        if (c.rawId) qqDurMap.set(String(c.rawId), c.duration);
        if (c.rawMid) qqDurMap.set(String(c.rawMid), c.duration);
      }
    }

    // 1. Enrich already-discovered AMLL candidates with exact duration from matching NCM/QQ IDs
    for (const ac of (amllCands || [])) {
      if (ac.duration > 10) continue;
      for (const nid of (ac.ncmIds || [])) {
        if (ncmDurMap.has(String(nid))) {
          ac.duration = ncmDurMap.get(String(nid));
          ac.idMatched = true;
          break;
        }
      }
      if (ac.duration <= 10) {
        for (const qid of (ac.qqIds || [])) {
          if (qqDurMap.has(String(qid))) {
            ac.duration = qqDurMap.get(String(qid));
            ac.idMatched = true;
            break;
          }
        }
      }
    }

    // 2. Pick top 2 NCM + top 2 QQ matches for fast ID cross-lookup
    const scoreQuick = (c) => Core.scoreCandidate(localTrack, c, { strict: false });
    const topNcm = (ncmCands || [])
      .map((c) => ({ c, s: scoreQuick(c) }))
      .filter((x) => x.s.titleSim >= 0.78 && !x.s.variantMismatch)
      .sort((a, b) => b.s.score - a.s.score)
      .slice(0, 2);
    const topQq = (qqCands || [])
      .map((c) => ({ c, s: scoreQuick(c) }))
      .filter((x) => x.s.titleSim >= 0.78 && !x.s.variantMismatch)
      .sort((a, b) => b.s.score - a.s.score)
      .slice(0, 2);

    const directProbes = [];
    for (const { c } of topNcm) {
      const nid = String(c.rawId || c.id || '');
      if (!nid) continue;
      if (amllByNcmId.has(nid)) {
        const entry = amllByNcmId.get(nid);
        const rel = `raw-lyrics/${entry.file}`;
        if (!existingFiles.has(rel)) {
          existingFiles.add(rel);
          const mergedTitles = c.title && !entry.titles.includes(c.title) ? [...entry.titles, c.title] : entry.titles;
          extra.push(buildAmllCandidate({ ...entry, titles: mergedTitles }, { duration: c.duration || 0, idMatched: true }));
        }
      } else if (!amllIndexEntries) {
        const rel = `ncm-lyrics/${nid}.ttml`;
        if (!existingFiles.has(rel)) {
          existingFiles.add(rel);
          directProbes.push({ rel, c });
        }
      }
    }

    for (const { c } of topQq) {
      const ids = [c.rawId, c.rawMid].filter(Boolean).map(String);
      let foundInIndex = false;
      for (const qid of ids) {
        if (amllByQqId.has(qid)) {
          const entry = amllByQqId.get(qid);
          const rel = `raw-lyrics/${entry.file}`;
          if (!existingFiles.has(rel)) {
            existingFiles.add(rel);
            const mergedTitles = c.title && !entry.titles.includes(c.title) ? [...entry.titles, c.title] : entry.titles;
            extra.push(buildAmllCandidate({ ...entry, titles: mergedTitles }, { duration: c.duration || 0, idMatched: true }));
          }
          foundInIndex = true;
          break;
        }
      }
      if (!foundInIndex && !amllIndexEntries && ids[0]) {
        const rel = `qq-lyrics/${ids[0]}.ttml`;
        if (!existingFiles.has(rel)) {
          existingFiles.add(rel);
          directProbes.push({ rel, c });
        }
      }
    }

    if (directProbes.length) {
      const settled = await Promise.allSettled(
        directProbes.map(({ rel, c }) =>
          Core.withTimeout(
            fetchAmllTtmlByPath(rel, timeoutMs).then((xml) => (xml ? { rel, c } : null)),
            timeoutMs,
            null
          )
        )
      );
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          const { rel, c } = item.value;
          extra.push(buildAmllCandidate(
            {
              file: rel,
              titles: [c.title],
              artists: c.artist ? [c.artist] : [],
              album: c.album || '',
              ncmIds: c.source === '网易云音乐' && c.rawId ? [String(c.rawId)] : [],
              qqIds: c.source === 'QQ音乐' && c.rawId ? [String(c.rawId)] : [],
            },
            { duration: c.duration || 0, idMatched: true, directRelPath: rel }
          ));
        }
      }
    }

    return extra;
  }

  function clearAmllCache() {
    amllIndexEntries = null;
    amllByNcmId.clear();
    amllByQqId.clear();
    amllIndexLoadedAt = 0;
    amllIndexFailedAt = 0;
    amllTtmlCache.clear();
    amllMissCache.clear();
  }

  // ==================== Online Sources ====================
  async function searchNetEase(title, artist) {
    const kw = artist ? `${title} ${artist}` : title;
    const neHeaders = {
      Referer: 'https://music.163.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    };

    let songs = [];
    const cloud = await httpPostFormJson(
      'https://music.163.com/api/cloudsearch/pc',
      { s: kw, type: 1, limit: 8, offset: 0 },
      { ...neHeaders, Cookie: 'os=pc;' },
      5500
    );
    if (Array.isArray(cloud?.result?.songs) && cloud.result.songs.length) {
      songs = cloud.result.songs.map((s) => ({
        id: s.id,
        title: s.name || '',
        artist: (s.ar || s.artists || []).map((a) => a.name).join(' / '),
        album: (s.al || s.album)?.name || '',
        duration: (s.dt || s.duration || 0) / 1000,
      }));
    }

    if (!songs.length) {
      const legacy = await httpGetJson(
        `https://music.163.com/api/search/get?s=${encodeURIComponent(kw)}&type=1&limit=8&offset=0`,
        { ...neHeaders, Cookie: 'appver=1.5.0.75771;' },
        5500
      );
      if (Array.isArray(legacy?.result?.songs)) {
        songs = legacy.result.songs.map((s) => ({
          id: s.id,
          title: s.name || '',
          artist: (s.artists || s.ar || []).map((a) => a.name).join(' / '),
          album: (s.album || s.al)?.name || '',
          duration: (s.duration || s.dt || 0) / 1000,
        }));
      }
    }

    return songs.map((s) => ({
      source: '网易云音乐',
      id: `ncm:${s.id}`,
      rawId: String(s.id),
      title: s.title,
      artist: s.artist,
      album: s.album,
      duration: s.duration,
      formatHint: 'yrc_or_lrc',
      async fetchLyrics() {
        const lrc = await httpGetJson(
          `https://music.163.com/api/song/lyric/v1?id=${s.id}&cp=false&tv=0&lv=0&rv=0&kv=0&yv=0&ytv=0&yrv=0`,
          { ...neHeaders, Cookie: 'os=pc;' },
          5500
        );
        const yrc = lrc?.yrc?.lyric || '';
        const ytrans = lrc?.ytlrc?.lyric || lrc?.tlyric?.lyric || '';
        if (yrc.trim() && /\[\d+,\d+\]\(\d+,\d+,\d+\)/.test(yrc)) {
          return { rawMain: yrc, rawTrans: ytrans, format: 'yrc' };
        }
        const main = lrc?.lrc?.lyric || '';
        const trans = lrc?.tlyric?.lyric || '';
        if (!main.trim() || /纯音乐，请欣赏/.test(main)) return null;
        return { rawMain: main, rawTrans: trans, format: 'lrc' };
      },
    }));
  }

  async function inflateZlibTolerant(bytes) {
    if (!bytes || !bytes.length || typeof DecompressionStream !== 'function') return '';
    try {
      const ds = new DecompressionStream('deflate');
      const writer = ds.writable.getWriter();
      const writeDone = writer.write(bytes).then(() => writer.close()).catch(() => {});
      const reader = ds.readable.getReader();
      const chunks = [];
      let totalLen = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length) {
            chunks.push(value);
            totalLen += value.length;
          }
        }
      } catch {
        // Ignore Chromium DecompressionStream trailing 0x00 padding warning after zlib EOF
      }
      await writeDone;
      if (!totalLen) return '';
      const merged = new Uint8Array(totalLen);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      return new TextDecoder('utf-8').decode(merged);
    } catch {
      return '';
    }
  }

  function decodeBase64Utf8(b64) {
    if (!b64) return '';
    try {
      const bin = atob(String(b64).replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      return '';
    }
  }

  async function decodeKugouKrc(base64Content) {
    if (!base64Content || typeof DecompressionStream !== 'function') return '';
    try {
      const bin = atob(base64Content);
      if (bin.length <= 4) return '';
      const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
      const dec = new Uint8Array(bin.length - 4);
      for (let i = 4; i < bin.length; i++) {
        dec[i - 4] = bin.charCodeAt(i) ^ key[(i - 4) % 16];
      }
      return await inflateZlibTolerant(dec);
    } catch {
      return '';
    }
  }

  async function searchLrclib(title, artist) {
    const q = new URLSearchParams();
    q.set('track_name', title);
    if (artist) q.set('artist_name', artist);
    const list = await httpGetJson(`https://lrclib.net/api/search?${q.toString()}`, {
      'User-Agent': 'Foomini-fb2k/2.1',
    }, 5500);
    if (!Array.isArray(list)) return [];
    return list
      .filter((x) => x && !x.instrumental && (x.syncedLyrics || x.plainLyrics))
      .slice(0, 8)
      .map((x) => ({
        source: 'LRCLIB',
        id: `lrclib:${x.id}`,
        title: x.trackName || x.name || '',
        artist: x.artistName || '',
        album: x.albumName || '',
        duration: x.duration || 0,
        formatHint: x.syncedLyrics ? 'lrc' : 'plain',
        isWordByWordHint: false,
        async fetchLyrics() {
          const main = x.syncedLyrics || x.plainLyrics || '';
          return main.trim() ? { rawMain: main, rawTrans: '', format: x.syncedLyrics ? 'lrc' : 'plain' } : null;
        },
      }));
  }

  async function searchKugou(title, artist, durationSec) {
    const kw = artist ? `${artist} - ${title}` : title;
    const durMs = Math.round((durationSec || 0) * 1000);
    const data = await httpGetJson(
      `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=${encodeURIComponent(kw)}&duration=${durMs}&hash=`,
      {},
      5500
    );
    const cands = data?.candidates || [];
    return cands.slice(0, 6).map((c) => ({
      source: '酷狗音乐',
      id: `kg:${c.id}`,
      title: c.song || '',
      artist: c.singer || '',
      album: '',
      duration: (c.duration || 0) / 1000,
      formatHint: 'krc_or_lrc',
      async fetchLyrics() {
        const dlKrc = await httpGetJson(
          `https://lyrics.kugou.com/download?ver=1&client=pc&id=${c.id}&accesskey=${c.accesskey}&fmt=krc&charset=utf8`,
          {},
          5000
        );
        if (dlKrc?.content) {
          const krcText = await decodeKugouKrc(dlKrc.content);
          if (krcText && /\[\d+,\d+\]<\d+,\d+,\d+>/.test(krcText)) {
            return { rawMain: krcText, rawTrans: '', format: 'krc' };
          }
        }
        const dl = await httpGetJson(
          `https://lyrics.kugou.com/download?ver=1&client=pc&id=${c.id}&accesskey=${c.accesskey}&fmt=lrc&charset=utf8`,
          {},
          5000
        );
        if (!dl?.content) return null;
        const text = decodeBase64Utf8(dl.content);
        return text.trim() ? { rawMain: text, rawTrans: '', format: 'lrc' } : null;
      },
    }));
  }

  // ==================== QQ Music QRC 3DES Decryptor (ESLyric qqmusic_ex Parity) ====================
  const QRC_SBOX = [
    [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
    [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,15,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
    [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
    [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,10,13,8,9,4,5,11,12,7,2,14],
    [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
    [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
    [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
    [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
  ];
  const QRC_SHIFT = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
  const QRC_PC = [56,48,40,32,24,16,8,0,57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35];
  const QRC_PD = [62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,60,52,44,36,28,20,12,4,27,19,11,3];
  const QRC_KC = [13,16,10,23,0,4,2,27,14,5,20,9,22,18,11,3,25,7,15,6,26,19,12,1,40,51,30,36,46,54,29,39,50,44,32,47,43,48,38,55,33,52,45,41,49,35,28,31];
  const QRC_LIDX = [57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
  const QRC_RIDX = [56,48,40,32,24,16,8,0,58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6];
  let _qrcScheduleCache = null;

  function _qrcBit(a, b, c) { return ((((a[Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8)] >> (7 - (b % 8))) & 1) << c) >>> 0); }
  function _qrcBitR(a, b, c) { return ((((a >>> (31 - b)) & 1) << c) >>> 0); }
  function _qrcBitL(a, b, c) { return ((((a << b) & 0x80000000) >>> c) >>> 0); }
  function _qrcSBit(a) { return ((a & 32) | ((a & 31) >>> 1) | ((a & 1) << 4)) >>> 0; }

  function _qrcKeySched(key, decryptMode) {
    const sched = Array.from({ length: 16 }, () => [0, 0, 0, 0, 0, 0]);
    let c = 0, d = 0;
    for (let i = 0; i < 28; i++) {
      c |= _qrcBit(key, QRC_PC[i], 31 - i);
      d |= _qrcBit(key, QRC_PD[i], 31 - i);
    }
    for (let i = 0; i < 16; i++) {
      c = (((c << QRC_SHIFT[i]) | (c >>> (28 - QRC_SHIFT[i]))) & 0xfffffff0) >>> 0;
      d = (((d << QRC_SHIFT[i]) | (d >>> (28 - QRC_SHIFT[i]))) & 0xfffffff0) >>> 0;
      const idx = decryptMode ? 15 - i : i;
      for (let j = 0; j < 24; j++) sched[idx][Math.floor(j / 8)] |= _qrcBitR(c, QRC_KC[j], 7 - (j % 8));
      for (let j = 24; j < 48; j++) sched[idx][Math.floor(j / 8)] |= _qrcBitR(d, QRC_KC[j] - 27, 7 - (j % 8));
    }
    return sched;
  }

  function _qrcF(st, k) {
    const t1 = (_qrcBitL(st,31,0)|((st&0xf0000000)>>>1)|_qrcBitL(st,4,5)|_qrcBitL(st,3,6)|((st&0x0f000000)>>>3)|_qrcBitL(st,8,11)|_qrcBitL(st,7,12)|((st&0x00f00000)>>>5)|_qrcBitL(st,12,17)|_qrcBitL(st,11,18)|((st&0x000f0000)>>>7)|_qrcBitL(st,16,23))>>>0;
    const t2 = (_qrcBitL(st,15,0)|((st&0x0000f000)<<15)|_qrcBitL(st,20,5)|_qrcBitL(st,19,6)|((st&0x00000f00)<<13)|_qrcBitL(st,24,11)|_qrcBitL(st,23,12)|((st&0x000000f0)<<11)|_qrcBitL(st,28,17)|_qrcBitL(st,27,18)|((st&0x0000000f)<<9)|_qrcBitL(st,0,23))>>>0;
    const lg = [((t1>>>24)&0xff)^k[0], ((t1>>>16)&0xff)^k[1], ((t1>>>8)&0xff)^k[2], ((t2>>>24)&0xff)^k[3], ((t2>>>16)&0xff)^k[4], ((t2>>>8)&0xff)^k[5]];
    const mx = (
      (QRC_SBOX[0][_qrcSBit(lg[0]>>>2)]<<28)|(QRC_SBOX[1][_qrcSBit(((lg[0]&3)<<4)|(lg[1]>>>4))]<<24)|
      (QRC_SBOX[2][_qrcSBit(((lg[1]&0xf)<<2)|(lg[2]>>>6))]<<20)|(QRC_SBOX[3][_qrcSBit(lg[2]&0x3f)]<<16)|
      (QRC_SBOX[4][_qrcSBit(lg[3]>>>2)]<<12)|(QRC_SBOX[5][_qrcSBit(((lg[3]&3)<<4)|(lg[4]>>>4))]<<8)|
      (QRC_SBOX[6][_qrcSBit(((lg[4]&0xf)<<2)|(lg[5]>>>6))]<<4)|QRC_SBOX[7][_qrcSBit(lg[5]&0x3f)]
    )>>>0;
    return (_qrcBitL(mx,15,0)|_qrcBitL(mx,6,1)|_qrcBitL(mx,19,2)|_qrcBitL(mx,20,3)|_qrcBitL(mx,28,4)|_qrcBitL(mx,11,5)|_qrcBitL(mx,27,6)|_qrcBitL(mx,16,7)|_qrcBitL(mx,0,8)|_qrcBitL(mx,14,9)|_qrcBitL(mx,22,10)|_qrcBitL(mx,25,11)|_qrcBitL(mx,4,12)|_qrcBitL(mx,17,13)|_qrcBitL(mx,30,14)|_qrcBitL(mx,9,15)|_qrcBitL(mx,1,16)|_qrcBitL(mx,7,17)|_qrcBitL(mx,23,18)|_qrcBitL(mx,13,19)|_qrcBitL(mx,31,20)|_qrcBitL(mx,26,21)|_qrcBitL(mx,2,22)|_qrcBitL(mx,8,23)|_qrcBitL(mx,18,24)|_qrcBitL(mx,12,25)|_qrcBitL(mx,29,26)|_qrcBitL(mx,5,27)|_qrcBitL(mx,21,28)|_qrcBitL(mx,10,29)|_qrcBitL(mx,3,30)|_qrcBitL(mx,24,31))>>>0;
  }

  function _qrcBlock(inp, sched) {
    let s0 = 0, s1 = 0;
    for (let i = 0; i < 32; i++) {
      s0 |= _qrcBit(inp, QRC_LIDX[i], 31 - i);
      s1 |= _qrcBit(inp, QRC_RIDX[i], 31 - i);
    }
    s0 >>>= 0; s1 >>>= 0;
    for (let idx = 0; idx < 15; idx++) {
      const prev = s1;
      s1 = (_qrcF(s1, sched[idx]) ^ s0) >>> 0;
      s0 = prev >>> 0;
    }
    s0 = (_qrcF(s1, sched[15]) ^ s0) >>> 0;
    const out = new Uint8Array(8);
    out[3] = (_qrcBitR(s1,7,7)|_qrcBitR(s0,7,6)|_qrcBitR(s1,15,5)|_qrcBitR(s0,15,4)|_qrcBitR(s1,23,3)|_qrcBitR(s0,23,2)|_qrcBitR(s1,31,1)|_qrcBitR(s0,31,0))&0xff;
    out[2] = (_qrcBitR(s1,6,7)|_qrcBitR(s0,6,6)|_qrcBitR(s1,14,5)|_qrcBitR(s0,14,4)|_qrcBitR(s1,22,3)|_qrcBitR(s0,22,2)|_qrcBitR(s1,30,1)|_qrcBitR(s0,30,0))&0xff;
    out[1] = (_qrcBitR(s1,5,7)|_qrcBitR(s0,5,6)|_qrcBitR(s1,13,5)|_qrcBitR(s0,13,4)|_qrcBitR(s1,21,3)|_qrcBitR(s0,21,2)|_qrcBitR(s1,29,1)|_qrcBitR(s0,29,0))&0xff;
    out[0] = (_qrcBitR(s1,4,7)|_qrcBitR(s0,4,6)|_qrcBitR(s1,12,5)|_qrcBitR(s0,12,4)|_qrcBitR(s1,20,3)|_qrcBitR(s0,20,2)|_qrcBitR(s1,28,1)|_qrcBitR(s0,28,0))&0xff;
    out[7] = (_qrcBitR(s1,3,7)|_qrcBitR(s0,3,6)|_qrcBitR(s1,11,5)|_qrcBitR(s0,11,4)|_qrcBitR(s1,19,3)|_qrcBitR(s0,19,2)|_qrcBitR(s1,27,1)|_qrcBitR(s0,27,0))&0xff;
    out[6] = (_qrcBitR(s1,2,7)|_qrcBitR(s0,2,6)|_qrcBitR(s1,10,5)|_qrcBitR(s0,10,4)|_qrcBitR(s1,18,3)|_qrcBitR(s0,18,2)|_qrcBitR(s1,26,1)|_qrcBitR(s0,26,0))&0xff;
    out[5] = (_qrcBitR(s1,1,7)|_qrcBitR(s0,1,6)|_qrcBitR(s1,9,5)|_qrcBitR(s0,9,4)|_qrcBitR(s1,17,3)|_qrcBitR(s0,17,2)|_qrcBitR(s1,25,1)|_qrcBitR(s0,25,0))&0xff;
    out[4] = (_qrcBitR(s1,0,7)|_qrcBitR(s0,0,6)|_qrcBitR(s1,8,5)|_qrcBitR(s0,8,4)|_qrcBitR(s1,16,3)|_qrcBitR(s0,16,2)|_qrcBitR(s1,24,1)|_qrcBitR(s0,24,0))&0xff;
    return out;
  }

  async function decryptQQMusicQrcHex(hexText, cryptFlag = 1) {
    if (!hexText) return '';
    const raw = String(hexText).trim();
    if (!raw) return '';
    if (cryptFlag === 0) {
      if (raw.includes('LyricContent=') || /^\[\d{1,3}:\d{2}/m.test(raw)) return raw;
      const b64Text = decodeBase64Utf8(raw);
      return b64Text || raw;
    }
    const norm = raw.replace(/\s+/g, '');
    if (!norm || norm.length % 16 !== 0 || !/^[0-9a-fA-F]+$/.test(norm)) {
      if (raw.includes('LyricContent=') || /^\[\d{1,3}:\d{2}/m.test(raw)) return raw;
      return decodeBase64Utf8(raw);
    }
    try {
      if (!_qrcScheduleCache) {
        const key = new TextEncoder().encode('!@#)(*$%123ZXC!@!@#)(NHL');
        _qrcScheduleCache = [
          _qrcKeySched(key.subarray(16, 24), true),
          _qrcKeySched(key.subarray(8, 16), false),
          _qrcKeySched(key.subarray(0, 8), true),
        ];
      }
      const enc = new Uint8Array(norm.length / 2);
      for (let i = 0; i < norm.length; i += 2) enc[i / 2] = parseInt(norm.slice(i, i + 2), 16);
      const dec = new Uint8Array(enc.length);
      for (let i = 0; i < enc.length; i += 8) {
        let blk = enc.subarray(i, i + 8);
        for (let k = 0; k < 3; k++) blk = _qrcBlock(blk, _qrcScheduleCache[k]);
        dec.set(blk, i);
      }
      const inflated = await inflateZlibTolerant(dec);
      if (inflated && inflated.trim()) return inflated;
      const plain = new TextDecoder('utf-8').decode(dec).replace(/\u0000+$/, '');
      return (plain.includes('[') || plain.includes('LyricContent=')) ? plain : '';
    } catch {
      return '';
    }
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(String(str || ''));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function safeDecodeUri(s) {
    const fixed = String(s || '').replace(/\+/g, ' ');
    try { return decodeURIComponent(fixed); } catch { return fixed; }
  }

  async function searchQQMusic(title, artist, durationSec = 0) {
    const songs = [];
    const seenIds = new Set();
    const qqHeaders = {
      Referer: 'https://y.qq.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    };

    const kw = artist ? `${title} ${artist}` : title;
    try {
      const searchPayload = {
        comm: { ct: '19', cv: '1859', uin: '0' },
        req: {
          method: 'DoSearchForQQMusicDesktop',
          module: 'music.search.SearchCgiService',
          param: { grp: 1, num_per_page: 8, page_num: 1, query: kw, search_type: 0 },
        },
      };
      const sr = await nativeHttp(
        'POST',
        'https://u.y.qq.com/cgi-bin/musicu.fcg',
        JSON.stringify(searchPayload),
        { ...qqHeaders, 'Content-Type': 'application/json' },
        5500
      );
      if (sr && sr.success !== false && sr.body) {
        const obj = JSON.parse(sr.body);
        const list = obj?.req?.data?.body?.song?.list;
        if (Array.isArray(list)) {
          for (const item of list) {
            const id = parseInt(item?.id, 10);
            if (!id || seenIds.has(id)) continue;
            seenIds.add(id);
            const sTitle = item.name || item.title || title;
            const sArtist = Array.isArray(item.singer) ? item.singer.map((x) => x.name).filter(Boolean).join(' / ') : artist;
            const sAlbum = item.album?.name || '';
            const sDur = Number(item.interval) || 0;
            songs.push({ id, mid: item.mid || '', title: sTitle, artist: sArtist, album: sAlbum, duration: sDur });
            if (songs.length >= 8) break;
          }
        }
      }
    } catch {}

    if (songs.length < 3) {
      try {
        const qs = new URLSearchParams({
          SONGNAME: title,
          SINGERNAME: artist || '',
          TYPE: '2',
          RANGE_MIN: '1',
          RANGE_MAX: '12',
        });
        const res = await nativeHttp(
          'GET',
          `https://c.y.qq.com/lyric/fcgi-bin/fcg_search_pc_lrc.fcg?${qs.toString()}`,
          undefined,
          qqHeaders,
          5000
        );
        if (res && res.success !== false && (!res.status || res.status === 200) && res.body) {
          const body = res.body;
          const extractCdata = (xml, tag) => {
            const m = new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`, 'i').exec(xml);
            return safeDecodeUri((m?.[1] ?? m?.[2] ?? '').trim());
          };
          const rootSongName = extractCdata(body, 'songname');
          const rootSinger = extractCdata(body, 'singer');
          const songRx = /<songinfo\b[^>]*\bid=["'](\d+)["'][^>]*>([\s\S]*?)<\/songinfo>/gi;
          let m;
          while ((m = songRx.exec(body)) !== null && songs.length < 8) {
            const id = parseInt(m[1], 10);
            if (!id || seenIds.has(id)) continue;
            seenIds.add(id);
            const inner = m[2] || '';
            const sTitle = extractCdata(inner, 'name') || rootSongName || title;
            const sArtist = extractCdata(inner, 'singername') || rootSinger || artist;
            const sAlbum = extractCdata(inner, 'albumname') || '';
            songs.push({ id, mid: '', title: sTitle, artist: sArtist, album: sAlbum, duration: 0 });
          }
        }
      } catch {}
    }

    return songs.map((s) => ({
      source: 'QQ音乐',
      id: `qq:${s.id}`,
      rawId: String(s.id),
      rawMid: s.mid || '',
      title: s.title,
      artist: s.artist,
      album: s.album,
      duration: s.duration || 0,
      formatHint: 'qrc_or_lrc',
      async fetchLyrics() {
        const postPayload = {
          comm: {
            _channelid: '0', _os_version: '6.2.9200-2', authst: '', ct: '19', cv: '1873',
            patch: '118', psrf_access_token_expiresAt: 0, psrf_qqaccess_token: '',
            psrf_qqopenid: '', psrf_qqunionid: '', tmeAppID: 'qqmusic',
            tmeLoginType: 2, uin: '0', wid: '0',
          },
          'music.musichallSong.PlayLyricInfo.GetPlayLyricInfo': {
            method: 'GetPlayLyricInfo',
            module: 'music.musichallSong.PlayLyricInfo',
            param: {
              albumName: utf8ToBase64(s.album),
              crypt: 1, ct: 19, cv: 1873,
              interval: Math.round(s.duration || durationSec || 0),
              lrc_t: 0, qrc: 1, qrc_t: 0, roma: 1, roma_t: 0,
              singerName: utf8ToBase64(s.artist),
              songID: s.id,
              songName: utf8ToBase64(s.title),
              trans: 1, trans_t: 0, type: -1,
            },
          },
        };
        const r = await nativeHttp(
          'POST',
          `https://u.y.qq.com/cgi-bin/musicu.fcg?pcachetime=${Date.now()}`,
          JSON.stringify(postPayload),
          { ...qqHeaders, 'Content-Type': 'application/json' },
          5500
        );
        if (r && r.success !== false && r.body) {
          try {
            const obj = JSON.parse(r.body);
            const data = obj?.['music.musichallSong.PlayLyricInfo.GetPlayLyricInfo']?.data;
            if (data && data.lyric) {
              const cryptFlag = data.crypt === 0 ? 0 : 1;
              const mainText = await decryptQQMusicQrcHex(data.lyric, cryptFlag);
              if (mainText && mainText.trim()) {
                let transText = '';
                if (data.trans) {
                  const decT = await decryptQQMusicQrcHex(data.trans, cryptFlag);
                  if (decT) {
                    transText = Core.unescapeXmlEntities(decT)
                      .split(/\r?\n/)
                      .filter((ln) => /^\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(ln.trim()))
                      .join('\n');
                  }
                }
                const isQrc = mainText.includes('LyricContent=') || /^\[\d+,\d+\].+\(\d+,\d+\)/m.test(mainText);
                return { rawMain: mainText, rawTrans: transText, format: isQrc ? 'qrc' : 'lrc' };
              }
            }
          } catch {}
        }

        if (s.mid) {
          const lrcJson = await httpGetJson(
            `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(s.mid)}&format=json&nobase64=0`,
            qqHeaders,
            5000
          );
          if (lrcJson?.lyric) {
            const mainText = Core.unescapeXmlEntities(decodeBase64Utf8(lrcJson.lyric));
            const transText = lrcJson.trans ? Core.unescapeXmlEntities(decodeBase64Utf8(lrcJson.trans)) : '';
            if (mainText.trim()) {
              return { rawMain: mainText, rawTrans: transText, format: 'lrc' };
            }
          }
        }
        return null;
      },
    }));
  }

  // ==================== eLyrics.net Searcher ====================
  async function searchELyricsNet(title, artist) {
    if (!title || !artist) return [];
    const cleanSlug = (text) => String(text || '')
      .replace(/\(.*\)|\{.*\}|\[.*\]|【.*】/g, '')
      .normalize('NFKC').trim().toLowerCase()
      .replace(/[^a-z0-9\- @&]/g, '')
      .replace(/@/g, 'at').replace(/&/g, 'and')
      .replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    const slugArtist = cleanSlug(artist).replace(/^the-/, '');
    const slugTitle = cleanSlug(title);
    if (!slugArtist || !slugTitle) return [];
    const first = slugArtist.charAt(0);
    const letter = /[0-9]/.test(first) ? '0-9' : first;
    const url = `https://www.elyrics.net/read/${letter}/${slugArtist}-lyrics/${slugTitle}-lyrics.html`;
    const res = await nativeHttp('GET', url, undefined, {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    }, 4500);
    if (!res || res.success === false || (res.status && res.status !== 200) || !res.body) return [];
    const m = /<div[^>]*id=["']inlyr["'][^>]*>([\s\S]*?)<\/div>/i.exec(res.body);
    if (!m) return [];
    const plain = m[1]
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (plain.length < 30) return [];
    return [{
      source: 'eLyrics',
      id: `elyrics:${slugArtist}:${slugTitle}`,
      title,
      artist,
      album: 'elyrics.net (纯文本)',
      duration: 0,
      formatHint: 'plain',
      isWordByWordHint: false,
      async fetchLyrics() {
        return { rawMain: plain, rawTrans: '', format: 'plain' };
      },
    }];
  }

  // ==================== Parallel Multi-Source Pipeline Helpers ====================
  function unwrapSettledArray(settledItem) {
    return (settledItem && settledItem.status === 'fulfilled' && Array.isArray(settledItem.value))
      ? settledItem.value
      : [];
  }

  function selectDiverseFetchShortlist(scoredList, limit = 6) {
    if (!scoredList.length) return [];
    const chosen = [];
    const usedIds = new Set();
    const seenSources = new Set();

    // Pass 1: take top candidate from each distinct source so AMLL/NetEase/QQ/Kugou/LRCLIB all get evaluated
    for (const item of scoredList) {
      const src = item.cand.source || '';
      const key = `${src}::${item.cand.id}`;
      if (!seenSources.has(src) && !usedIds.has(key)) {
        seenSources.add(src);
        usedIds.add(key);
        chosen.push(item);
        if (chosen.length >= limit) return chosen;
      }
    }
    // Pass 2: fill remaining slots with highest overall scores
    for (const item of scoredList) {
      const key = `${item.cand.source || ''}::${item.cand.id}`;
      if (!usedIds.has(key)) {
        usedIds.add(key);
        chosen.push(item);
        if (chosen.length >= limit) break;
      }
    }
    return chosen;
  }

  // ==================== Public Engine API ====================
  async function loadLyricsForTrack(track, { strict = true, allowOnline = true, forceRefreshLocal = false } = {}) {
    if (!track || !track.path) {
      return { status: 'idle', lines: [], synced: false, isWordByWord: false, hasWords: false, source: '' };
    }

    // 0. Respect user's manual "Mark as Instrumental" decision above all else!
    if (isManualInstrumental(track)) {
      return {
        status: 'instrumental',
        reason: 'manual_instrumental',
        manualInstrumental: true,
        lines: [],
        synced: false,
        isWordByWord: false,
        hasWords: false,
        source: '已手动标记为纯音乐',
      };
    }

    const cleaned = Core.cleanSearchQuery(track.title, track.artist);
    const matchTrack = cleaned.hadAudioExt
      ? { ...track, title: cleaned.title || track.title, artist: cleaned.artist || track.artist }
      : track;

    // 0.25. Remote NAS / Cast receiver track: pull exact server cached/embedded lyrics + desktop instrumental/offset/manualChorus!
    if (global.FoominiRemote?.isRemoteTrack?.(track)) {
      const rem = await global.FoominiRemote.fetchRemoteLyrics(track).catch(() => null);
      if (rem?.instrumental) {
        return {
          status: 'instrumental',
          reason: 'remote_instrumental',
          manualInstrumental: true,
          lines: [],
          synced: false,
          isWordByWord: false,
          hasWords: false,
          source: '服务端纯音乐标记（已同步）',
        };
      }
      if (rem?.found && rem.text && String(rem.text).trim()) {
        const parsed = parseLrcText(rem.text, '', rem.format || '', { trackDuration: track.duration, trackTitle: track.title });
        if (parsed.lines.length > 0) {
          const srcName = rem.source === 'embedded' ? '服务端内嵌歌词'
            : (rem.source === 'local' ? '服务端同目录歌词'
              : (rem.source === 'server-overlay' ? '服务端保存歌词' : '服务端 ESLyric 缓存'));
          const effDelay = rem.hasOffset ? roundOffsetSec(rem.offsetSec) : (parsed.delaySec || 0);
          return {
            status: 'loaded',
            source: parsed.isWordByWord ? `${srcName} · 逐字` : srcName,
            sourcePath: '',
            isSaved: true,
            localSource: 'remote',
            synced: parsed.synced,
            isWordByWord: parsed.isWordByWord,
            hasWords: parsed.hasWords,
            hasTrans: parsed.hasTrans,
            hasRomaji: parsed.hasRomaji,
            hasBg: parsed.hasBg,
            hasDuet: parsed.hasDuet,
            ...pickSemanticMeta(parsed),
            format: parsed.format,
            delaySec: effDelay,
            lines: parsed.lines,
            rawText: rem.text,
            _remoteHasOffset: !!rem.hasOffset,
            _remoteManualChorus: rem.manualChorus || null,
          };
        }
      }
      // Fall through to online multi-source matcher when server has no cached lyrics yet
      if (!allowOnline) {
        return { status: 'not_found', reason: 'no_remote', lines: [], synced: false, isWordByWord: false, hasWords: false, source: '' };
      }
    } else {
      // 0.5. If user explicitly saved a rich AMLL .ttml for this track in <profile>\lyrics\, prefer it
      // so harmony (x-bg), duet (agent), and romaji survive restarts (deleted automatically if user saves a non-TTML later).
      const savedTtml = await findSavedTtmlInEslyricFolder(matchTrack, forceRefreshLocal);
      if (savedTtml) return savedTtml;

      const preferExternal = isPreferExternalLyrics(track);

      // Helper to load from fb.lyrics.get with optional source filter ('any' | 'file' | 'embedded')
      const tryFbLyricsGet = async (sourceOpt) => {
        if (!global.fb?.lyrics?.get) return null;
        try {
          const local = await global.fb.lyrics.get(track.path, sourceOpt ? { source: sourceOpt } : undefined);
          if (local && local.success && local.available && local.lyrics && local.lyrics.trim()) {
            const parsed = parseLrcText(local.lyrics, '', '', { trackDuration: track.duration, trackTitle: track.title });
            if (parsed.lines.length > 0) {
              const baseSrc = local.source === 'embedded' ? '内嵌歌词' : '本地同目录歌词';
              return {
                status: 'loaded',
                source: parsed.isWordByWord ? `${baseSrc} · 逐字` : baseSrc,
                sourcePath: local.sourcePath || '',
                isSaved: true,
                localSource: local.source || 'file',
                synced: parsed.synced,
                isWordByWord: parsed.isWordByWord,
                hasWords: parsed.hasWords,
                hasTrans: parsed.hasTrans,
                hasRomaji: parsed.hasRomaji,
                hasBg: parsed.hasBg,
                hasDuet: parsed.hasDuet,
                ...pickSemanticMeta(parsed),
                format: parsed.format,
                delaySec: parsed.delaySec || 0,
                lines: parsed.lines,
                rawText: local.lyrics,
              };
            }
          }
        } catch {}
        return null;
      };

      if (preferExternal) {
        // Uneditable embedded fallback: try sidecar file -> ESLyric folder BEFORE stale embedded tag
        const fromSidecar = await tryFbLyricsGet('file');
        if (fromSidecar) return fromSidecar;
        const fromEslyricPref = await findInEslyricFolder(matchTrack, forceRefreshLocal);
        if (fromEslyricPref) return fromEslyricPref;
        const fromEmbeddedFallback = await tryFbLyricsGet('embedded');
        if (fromEmbeddedFallback) return fromEmbeddedFallback;
      } else {
        // 1. Embedded tags or sidecar .lrc next to the audio file
        const fromLocal = await tryFbLyricsGet();
        if (fromLocal) return fromLocal;

        // 2. ESLyric 1.0.8 saved lyrics folder (<profile>\lyrics\*.lrc)
        const fromEslyric = await findInEslyricFolder(matchTrack, forceRefreshLocal);
        if (fromEslyric) return fromEslyric;
      }

      if (!allowOnline) {
        return { status: 'not_found', reason: 'no_local', lines: [], synced: false, isWordByWord: false, hasWords: false, source: '' };
      }
    }

    // 3. Skip instrumental tracks automatically
    if (strict && Core.isLikelyInstrumental(matchTrack)) {
      return {
        status: 'instrumental',
        reason: 'instrumental_marker',
        lines: [],
        synced: false,
        isWordByWord: false,
        hasWords: false,
        source: '纯音乐检测（已跳过）',
      };
    }

    const title = cleaned.title;
    const artist = cleaned.artist;
    if (!title) {
      return { status: 'not_found', reason: 'empty_title', lines: [], synced: false, isWordByWord: false, hasWords: false, source: '' };
    }

    // 4. Parallel multi-source search with Promise.allSettled + per-source timeouts
    const SOURCE_TIMEOUT_MS = 5000;
    const settled = await Promise.allSettled([
      Core.withTimeout(searchAmllTtmlDb(title, artist, track.duration, { timeoutMs: 4500 }), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchNetEase(title, artist), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchQQMusic(title, artist, track.duration), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchKugou(title, artist, track.duration), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchLrclib(title, artist), 4500, []),
    ]);

    const amll = unwrapSettledArray(settled[0]);
    const ne = unwrapSettledArray(settled[1]);
    const qq = unwrapSettledArray(settled[2]);
    const kg = unwrapSettledArray(settled[3]);
    const lrc = unwrapSettledArray(settled[4]);

    // Enrich AMLL hits with exact duration from matched NCM/QQ IDs + fast direct ID probe if needed
    const amllExtra = await Core.withTimeout(
      enrichAndProbeAmllByPlatformIds(amll, ne, qq, matchTrack, { timeoutMs: 2500 }),
      2800,
      []
    );

    const all = [...amll, ...amllExtra, ...ne, ...qq, ...kg, ...lrc];

    const preScored = [];
    for (const cand of all) {
      const ev = Core.scoreCandidate(matchTrack, cand, { strict });
      if (!strict || ev.matched) {
        preScored.push({ cand, preScore: ev });
      }
    }
    preScored.sort((a, b) => b.preScore.score - a.preScore.score);

    if (!preScored.length) {
      return {
        status: 'no_title_match',
        reason: 'no_strict_match',
        lines: [],
        synced: false,
        isWordByWord: false,
        hasWords: false,
        source: '未匹配歌名（可能为纯音乐）',
      };
    }

    // 5. Fetch lyrics for top diverse candidates IN PARALLEL with per-fetch timeout
    const shortlist = selectDiverseFetchShortlist(preScored, 6);
    const fetchSettled = await Promise.allSettled(
      shortlist.map((item) =>
        Core.withTimeout(
          Promise.resolve(item.cand.fetchLyrics()).then((fetched) => ({ item, fetched })),
          4500,
          { item, fetched: null }
        )
      )
    );

    // 6. Parse & run final unified scoring (incorporating real isWordByWord, hasTrans, TTML dur)
    const evaluated = [];
    for (const r of fetchSettled) {
      if (r.status !== 'fulfilled' || !r.value?.fetched) continue;
      const { item, fetched } = r.value;
      const parsed = parseLrcText(fetched.rawMain, fetched.rawTrans, fetched.format || '', {
        trackDuration: track.duration,
        applyPseudoWords: false, // Score true isWordByWord BEFORE pseudo-word estimation!
      });
      if (!parsed || !parsed.lines.length) continue;

      const finalScore = Core.scoreCandidate(matchTrack, item.cand, { strict, parsed });
      if (strict && !finalScore.matched) continue;

      evaluated.push({
        cand: item.cand,
        fetched,
        parsed,
        scoreInfo: finalScore,
      });
    }

    if (!evaluated.length) {
      return {
        status: 'no_title_match',
        reason: 'no_strict_match',
        lines: [],
        synced: false,
        isWordByWord: false,
        hasWords: false,
        source: '未匹配歌名（可能为纯音乐）',
      };
    }

    evaluated.sort((a, b) => b.scoreInfo.score - a.scoreInfo.score);
    const winner = evaluated[0];

    // 7. Cross-source translation stitching (+/-250ms, durationDiff <= 3s, never mutating main word timings)
    let stitchedDonorSource = '';
    if (winner.parsed.isWordByWord && !winner.parsed.hasTrans && evaluated.length > 1) {
      const donors = evaluated
        .slice(1)
        .filter((e) =>
          e.scoreInfo.titleSim >= 0.78
          && !e.scoreInfo.variantMismatch
          && (e.scoreInfo.durationDiff === null || e.scoreInfo.durationDiff <= 3.0)
          && (e.parsed.hasTrans || !!e.fetched.rawTrans)
        )
        .map((e) => ({
          source: e.cand.source,
          durationDiff: e.scoreInfo.durationDiff,
          score: e.scoreInfo.score,
          lines: e.parsed.lines,
          rawTrans: e.fetched.rawTrans || '',
        }));

      if (donors.length) {
        const stitchRes = Core.stitchTranslationTracks(winner.parsed, donors, {
          toleranceSec: 0.25,
          maxDurationDiffSec: 3.0,
        });
        if (stitchRes.stitched) {
          stitchedDonorSource = stitchRes.donorSource;
        }
      }
    }

    // 8. Pseudo word-by-word fallback for plain synced LRC (preserves isWordByWord: false!)
    if (!winner.parsed.isWordByWord && winner.parsed.synced) {
      Core.applyPseudoWordTimings(winner.parsed, track.duration || winner.parsed.durationSec);
    }
    // Re-run zero-config semantic analysis now that pseudo words & final lines are finalized
    Core.analyzeLyricsSemantics(winner.parsed, track.duration || winner.parsed.durationSec, null, { trackTitle: track.title });

    const baseModeLabel = winner.parsed.isWordByWord
      ? '逐字同步'
      : (winner.parsed.synced ? '逐行同步' : '纯文本');
    const sourceLabel = stitchedDonorSource
      ? `${winner.cand.source} · ${baseModeLabel} + ${stitchedDonorSource}翻译`
      : `${winner.cand.source} · ${baseModeLabel}`;

    return {
      status: 'loaded',
      source: sourceLabel,
      transSource: stitchedDonorSource || '',
      matchedTitle: winner.cand.title,
      matchedArtist: winner.cand.artist,
      synced: winner.parsed.synced,
      isWordByWord: winner.parsed.isWordByWord,
      hasWords: winner.parsed.hasWords,
      hasTrans: winner.parsed.hasTrans,
      hasRomaji: winner.parsed.hasRomaji,
      hasBg: winner.parsed.hasBg,
      hasDuet: winner.parsed.hasDuet,
      ...pickSemanticMeta(winner.parsed),
      format: winner.parsed.format,
      durationDiff: winner.scoreInfo.durationDiff,
      score: winner.scoreInfo.score,
      lines: winner.parsed.lines,
      rawText: serializeBilingualLrc(winner.parsed.lines),
      rawTtml: winner.parsed.format === 'ttml' ? winner.fetched.rawMain : '',
    };
  }

  async function manualSearch(title, artist, durationSec = 0, { includeEslyricLocal = true } = {}) {
    const cleaned = Core.cleanSearchQuery(title, artist);
    const qTitle = cleaned.title || String(title || '').trim();
    const qArtist = cleaned.artist || String(artist || '').trim();
    if (!qTitle) return [];

    const SOURCE_TIMEOUT_MS = 5200;
    const settled = await Promise.allSettled([
      includeEslyricLocal ? Core.withTimeout(searchLocalEslyricFolder(qTitle, qArtist), 3000, []) : Promise.resolve([]),
      Core.withTimeout(searchAmllTtmlDb(qTitle, qArtist, durationSec, { timeoutMs: 4500 }), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchNetEase(qTitle, qArtist), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchQQMusic(qTitle, qArtist, durationSec), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchKugou(qTitle, qArtist, durationSec), SOURCE_TIMEOUT_MS, []),
      Core.withTimeout(searchLrclib(qTitle, qArtist), 4500, []),
      Core.withTimeout(searchELyricsNet(qTitle, qArtist), 4000, []),
    ]);

    const loc = unwrapSettledArray(settled[0]);
    const amll = unwrapSettledArray(settled[1]);
    const ne = unwrapSettledArray(settled[2]);
    const qq = unwrapSettledArray(settled[3]);
    const kg = unwrapSettledArray(settled[4]);
    const lrc = unwrapSettledArray(settled[5]);
    const ely = unwrapSettledArray(settled[6]);

    const localTrack = { title: qTitle, artist: qArtist, duration: Number(durationSec) || 0 };
    const amllExtra = await Core.withTimeout(
      enrichAndProbeAmllByPlatformIds(amll, ne, qq, localTrack, { timeoutMs: 2200 }),
      2500,
      []
    );

    let all = [...loc, ...amll, ...amllExtra, ...ne, ...qq, ...kg, ...lrc, ...ely];

    // If strict title+artist query returned very few results and artist was provided, also try title-only fallback
    if (all.length < 4 && qArtist) {
      const fbSettled = await Promise.allSettled([
        Core.withTimeout(searchNetEase(qTitle, ''), 4500, []),
        Core.withTimeout(searchQQMusic(qTitle, '', durationSec), 4500, []),
        Core.withTimeout(searchKugou(qTitle, '', durationSec), 4500, []),
      ]);
      const seen = new Set(all.map((x) => `${x.source}::${x.id}`));
      for (const s of fbSettled) {
        for (const item of unwrapSettledArray(s)) {
          const k = `${item.source}::${item.id}`;
          if (!seen.has(k)) {
            seen.add(k);
            all.push(item);
          }
        }
      }
    }

    // Attach unified score & duration diff metadata and sort descending
    const enriched = all.map((cand) => {
      const scoreInfo = Core.scoreCandidate(localTrack, cand, { strict: false });
      return {
        ...cand,
        scoreInfo,
        matchScore: scoreInfo.score,
        durationDiff: scoreInfo.durationDiff,
        durSignedDiff: scoreInfo.durSignedDiff,
        durLevel: scoreInfo.durLevel,
        variantMismatch: scoreInfo.variantMismatch,
      };
    });

    // Local saved files stay gently boosted if they match well, otherwise pure score descending
    enriched.sort((a, b) => {
      const sa = a.matchScore + (a.isLocal && a.scoreInfo.titleSim >= 0.78 ? 14 : 0);
      const sb = b.matchScore + (b.isLocal && b.scoreInfo.titleSim >= 0.78 ? 14 : 0);
      return sb - sa;
    });

    return enriched;
  }

  async function searchEslyricSources(title, artist, durationSec = 0) {
    return manualSearch(title, artist, durationSec, { includeEslyricLocal: true });
  }

  global.LyricsEngine = {
    loadLyricsForTrack,
    manualSearch,
    searchEslyricSources,
    searchLocalEslyricFolder,
    saveToEslyricFolder,
    saveAndReplaceLyrics,
    findInEslyricFolder,
    isPreferExternalLyrics,
    setPreferExternalLyrics,
    searchAmllTtmlDb,
    fetchAmllTtmlByPath,
    clearAmllCache,
    parseLrcText,
    parseTtmlText: Core.parseTtmlText,
    serializeBilingualLrc,
    applyOffsetTagToLrc,
    extractLrcOffsetMs,
    roundOffsetSec,
    getSavedLyricOffset,
    setSavedLyricOffset,
    hydrateSavedLyricOffsets,
    computeManualChorusSig,
    getSavedManualChorus,
    setSavedManualChorus,
    clearSavedManualChorus,
    applyManualChorusOverrides,
    cleanSearchQuery: Core.cleanSearchQuery,
    normalizeTitle: Core.normalizeTitle,
    isLikelyInstrumental: Core.isLikelyInstrumental,
    isManualInstrumental,
    setManualInstrumental,
    evaluateCandidateMatch: Core.evaluateCandidateMatch,
    scoreCandidate: Core.scoreCandidate,
    stitchTranslationTracks: Core.stitchTranslationTracks,
    applyPseudoWordTimings: Core.applyPseudoWordTimings,
    analyzeLyricsSemantics: Core.analyzeLyricsSemantics,
    evaluateChorusByScoring: Core.evaluateChorusByScoring,
    applyWaveformChorusFusion: Core.applyWaveformChorusFusion,
    formatDurationDiffText: Core.formatDurationDiffText,
    nativeHttp,
  };
})(window);
