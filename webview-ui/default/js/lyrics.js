/**
 * Strict Title-Matching Lyrics Engine + ESLyric 1.0.8 Folder Bridge
 *
 * Load Priority:
 * 1. Embedded tags & sidecar files next to audio file (fb.lyrics.get)
 * 2. ESLyric 1.0.8 saved lyrics directory (<profile>\lyrics\*.lrc) via fb.file
 * 3. Instrumental marker check (skips online auto-match for -Instrumental-/Off Vocal/BGM/etc.)
 * 4. Multi-source online search via native fb.http with PROPER async http:response handling
 *    (NetEase Cloud Music + bilingual translation, Kugou, LRCLIB) under STRICT title matching.
 */
(function (global) {
  const INSTRUMENTAL_PATTERNS = [
    /\binstrumental\b/i,
    /\boff[\s._-]*vocal\b/i,
    /\binst\.?\b/i,
    /\bkaraoke\b/i,
    /\bminus[\s._-]*one\b/i,
    /カラオケ/,
    /インストゥルメンタル/,
    /インスト/,
    /伴奏/,
    /纯音乐/,
    /無声|ボーカルなし/,
  ];

  const INSTRUMENTAL_STORAGE_KEY = 'glasscanvas.instrumental.v1';
  const LYRIC_OFFSET_STORAGE_KEY = 'glasscanvas.lyricOffsets.v1';
  const AUDIO_EXT_RX = /\.(flac|mp3|wav|dsf|dff|m4a|aac|ape|tak|ogg|opus|wv|wma|alac|aif|aiff|mka|mp4|webm|cue|iso)$/i;

  let cachedProfilePath = null;
  let cachedEslyricFiles = null;
  let cachedEslyricAt = 0;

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
    const t = compactTitle(track.title || '');
    const a = compactTitle(track.artist || '');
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

  // ==================== Title / Filename Cleanup (Strips Audio Extensions!) ====================
  function cleanSearchQuery(rawTitle, rawArtist) {
    let title = String(rawTitle || '').trim();
    let artist = String(rawArtist || '').trim();
    let hadAudioExt = false;

    while (AUDIO_EXT_RX.test(title)) {
      title = title.replace(AUDIO_EXT_RX, '').trim();
      hadAudioExt = true;
    }

    // If the title came from a raw filename (had an audio extension), also strip leading track number
    // and split "Artist - Title" when artist tag is empty!
    if (hadAudioExt) {
      title = title.replace(/^\d{1,3}\s*[-._\s]\s*/, '').trim();
      if (!artist) {
        const sep = title.indexOf(' - ');
        if (sep > 0 && sep < title.length - 3) {
          artist = title.slice(0, sep).trim();
          title = title.slice(sep + 3).trim();
        }
      }
    }

    return { title, artist, hadAudioExt };
  }

  function normalizeTitle(str) {
    if (!str) return '';
    let s = String(str).normalize('NFKC').toLowerCase();
    while (AUDIO_EXT_RX.test(s) || /\.(lrc|txt)$/i.test(s)) {
      s = s.replace(AUDIO_EXT_RX, '').replace(/\.(lrc|txt)$/i, '');
    }
    s = s.replace(/^\d{1,3}[\s._-]+/, '');
    const core = s
      .replace(/[\(\[（【「『][^)\]）】」』]*[\)\]）】」』]/g, ' ')
      .replace(/[-~～—–_·・:;'"!?！？.,。、/\\|<>＜＞]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return core || s.replace(/[-~～—–_·・:;'"!?！？.,。、/\\|<>＜＞\s]+/g, '').trim();
  }

  function compactTitle(str) {
    return normalizeTitle(str).replace(/\s+/g, '');
  }

  function isLikelyInstrumental(track) {
    const title = track?.title || '';
    const filename = (track?.path || '').split(/[\\/]/).pop() || '';
    const album = track?.album || '';
    const genre = track?.genre || '';
    for (const rx of INSTRUMENTAL_PATTERNS) {
      if (rx.test(title) || rx.test(filename)) return true;
    }
    if (/\binstrumental\b|纯音乐|feel\s*classics/i.test(album) && !/suara|vocal|feat\./i.test(track?.artist || '')) {
      if (/classical|instrumental|acoustic/i.test(genre)) return true;
    }
    return false;
  }

  function diceSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
    const bigrams = new Map();
    for (let i = 0; i < a.length - 1; i++) {
      const bg = a.slice(i, i + 2);
      bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
    }
    let inter = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const bg = b.slice(i, i + 2);
      const cnt = bigrams.get(bg) || 0;
      if (cnt > 0) {
        bigrams.set(bg, cnt - 1);
        inter++;
      }
    }
    return (2 * inter) / (a.length - 1 + (b.length - 1));
  }

  function evaluateCandidateMatch(localTrack, candTitle, candArtist, candDurationSec) {
    const localCompact = compactTitle(localTrack.title);
    const candCompact = compactTitle(candTitle);
    if (!localCompact || !candCompact) return { matched: false, score: 0 };

    const candInst = INSTRUMENTAL_PATTERNS.some((rx) => rx.test(candTitle || ''));
    const localInst = INSTRUMENTAL_PATTERNS.some((rx) => rx.test(localTrack.title || ''));
    if (candInst !== localInst) return { matched: false, score: 0 };

    let titleScore = 0;
    if (localCompact === candCompact) {
      titleScore = 1.0;
    } else {
      const sim = diceSimilarity(localCompact, candCompact);
      const minLen = Math.min(localCompact.length, candCompact.length);
      const maxLen = Math.max(localCompact.length, candCompact.length);
      const contains = (localCompact.includes(candCompact) || candCompact.includes(localCompact)) && (minLen / maxLen >= 0.75);
      titleScore = contains ? Math.max(sim, 0.88) : sim;
    }

    if (titleScore < 0.82) {
      return { matched: false, score: titleScore };
    }

    let artistBonus = 0;
    const localArt = compactTitle(localTrack.artist || '');
    const candArt = compactTitle(candArtist || '');
    if (localArt && candArt) {
      if (localArt === candArt || localArt.includes(candArt) || candArt.includes(localArt)) artistBonus = 0.2;
      else if (diceSimilarity(localArt, candArt) >= 0.6) artistBonus = 0.1;
    }

    let durPenalty = 0;
    if (localTrack.duration > 10 && candDurationSec > 10) {
      const diff = Math.abs(localTrack.duration - candDurationSec);
      if (diff <= 5) artistBonus += 0.12;
      else if (diff <= 15) artistBonus += 0.04;
      else if (diff > 35) durPenalty = 0.25;
    }

    const total = titleScore + artistBonus - durPenalty;
    return { matched: total >= 0.82, score: total };
  }

  // ==================== LRC / Enhanced LRC / NetEase YRC / Kugou KRC Parser ====================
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
      // NetEase JSON credit line: {"t":0,"c":[{"tx":"作词: "},{"tx":"..."}]}
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const obj = JSON.parse(trimmed);
          if (typeof obj.t === 'number' && Array.isArray(obj.c)) {
            const text = obj.c.map((x) => x.tx || '').join('').trim();
            if (text) lines.push({ time: obj.t / 1000, endTime: obj.t / 1000 + 1.5, text, trans: '', words: null });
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
        lines.push({
          time: lineStart,
          endTime: lineStart + Math.max(0.2, lineDur),
          text: fullText.trim(),
          trans: '',
          words: words.length >= 2 ? words : null,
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
        lines.push({
          time: lineStartMs / 1000,
          endTime: (lineStartMs + Math.max(200, lineDurMs)) / 1000,
          text: fullText.trim(),
          trans: '',
          words: words.length >= 2 ? words : null,
        });
      }
    }

    if (krcTransArr && krcTransArr.length) {
      for (let i = 0; i < Math.min(lines.length, krcTransArr.length); i++) {
        const t = Array.isArray(krcTransArr[i]) ? krcTransArr[i].join('').trim() : '';
        if (t && t !== lines[i].text) lines[i].trans = t;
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
    // Prefix text before first <...> tag if any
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

  function unescapeXmlEntities(str) {
    return String(str || '')
      .replace(/&quot;/g, '"')
      .replace(/&apos;|&#0?39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#10;/g, '\n')
      .replace(/&#13;/g, '\r')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }

  function isPlaceholderTransText(text) {
    const t = String(text || '').trim();
    if (!t || t === '//' || t === '/' || t === '///') return true;
    return false;
  }

  function attachTransLines(mainLines, rawTrans) {
    if (!rawTrans || !mainLines.length) return;
    const transLines = parseStandardLrc(unescapeXmlEntities(rawTrans))
      .filter((tl) => !isPlaceholderTransText(tl.text));
    if (!transLines.length) return;

    // Build all candidate (mainIdx, transIdx, diff) pairs within tolerance and assign greedily by closest timestamp
    const pairs = [];
    for (let i = 0; i < mainLines.length; i++) {
      const ml = mainLines[i];
      if (ml.trans) continue;
      for (let j = 0; j < transLines.length; j++) {
        const tl = transLines[j];
        if (ml.text === tl.text) continue;
        const diff = Math.abs(ml.time - tl.time);
        if (diff <= 1.2) {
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
      const clean = unescapeXmlEntities(
        afterBrackets
          .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
          .trim()
          .replace(/^\[(ti|ar|al|by|offset|re|ve|id|hash|sign|qq|total|language|kana):[^\]]*\]$/i, '')
          .trim()
      );
      if (times.length > 0 && clean) {
        for (const t of times) {
          lines.push({ time: t, text: clean, trans: '', words });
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
        qrcBody = unescapeXmlEntities(m[1]);
      }
    } else {
      qrcBody = unescapeXmlEntities(qrcBody);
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
        lines.push({
          time: lineStart,
          endTime: lineStart + Math.max(0.2, lineDur),
          text: fullText.trim(),
          trans: '',
          words: words.length >= 2 ? words : null,
        });
      }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  function parseLrcText(rawMain, rawTrans, formatHint = '') {
    const src = String(rawMain || '');
    const offsetMs = extractLrcOffsetMs(src);
    const delaySec = roundOffsetSec(-offsetMs / 1000);
    let mainLines = [];

    // Auto-detect NetEase YRC / Kugou KRC / QQ QRC / Enhanced or Standard LRC
    if (formatHint === 'yrc' || /\[\d+,\d+\]\(\d+,\d+,\d+\)/.test(src)) {
      mainLines = parseYrcLines(src);
    } else if (formatHint === 'krc' || /\[\d+,\d+\]<\d+,\d+,\d+>/.test(src)) {
      mainLines = parseKrcLines(src);
    } else if (formatHint === 'qrc' || src.includes('LyricContent=') || /^\[\d+,\d+\].+\(\d+,\d+\)/m.test(src)) {
      mainLines = parseQrcLines(src);
      if (!mainLines.length) mainLines = parseStandardLrc(src);
    } else {
      mainLines = parseStandardLrc(src);
    }

    if (mainLines.length === 0) {
      const plain = src
        .split(/\r?\n/)
        .map((l) => l.replace(/^\uFEFF/, '').replace(/^\[[a-z]{2}:.*\]$/i, '').trim())
        .filter(Boolean);
      return {
        synced: false,
        hasWords: false,
        offsetMs,
        delaySec,
        lines: plain.map((text, idx) => ({ time: -1, text, trans: '', words: null, idx })),
      };
    }

    const merged = [];
    for (const item of mainLines) {
      const prev = merged[merged.length - 1];
      if (prev && Math.abs(prev.time - item.time) < 0.08 && !prev.trans && prev.text !== item.text) {
        if (!isPlaceholderTransText(item.text)) {
          // Keep word-synced line as primary and plain duplicate timestamp line as translation
          if (!prev.words && item.words) {
            const oldText = prev.text;
            prev.text = item.text;
            prev.words = item.words;
            if (!isPlaceholderTransText(oldText)) prev.trans = oldText;
          } else {
            prev.trans = item.text;
          }
        }
      } else {
        merged.push({ ...item });
      }
    }

    // Fill next-line boundary for word-synced final word durations if needed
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

    const hasWords = merged.some((l) => Array.isArray(l.words) && l.words.length >= 2);
    return { synced: true, hasWords, offsetMs, delaySec, lines: merged };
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
        if (Array.isArray(l.words) && l.words.length >= 2) {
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
    if (!prof || !global.fb?.file?.list) return [];
    const dir = `${prof.replace(/[\\/]+$/, '')}\\lyrics`;
    try {
      const res = await global.fb.file.list(dir);
      if (res && res.success !== false) {
        const files = (res.files || res.items || []).filter((f) => /\.(lrc|txt)$/i.test(f));
        cachedEslyricFiles = { dir, files };
        cachedEslyricAt = now;
        return cachedEslyricFiles;
      }
    } catch {}
    return { dir, files: [] };
  }

  async function findInEslyricFolder(track, forceRefresh = false) {
    const listing = await listEslyricFiles(forceRefresh);
    const files = listing?.files || [];
    if (!files.length || !track?.title) return null;

    let bestFile = null;
    let bestScore = 0;

    for (const fname of files) {
      const base = fname.split(/[\\/]/).pop().replace(/\.(lrc|txt)$/i, '');
      // ESLyric default naming: "[%artist% - ]%title%" (also handle bare "%title%")
      let ev = evaluateCandidateMatch(track, base, '', 0);
      const sepIdx = base.indexOf(' - ');
      if (sepIdx > 0) {
        const candArtist = base.slice(0, sepIdx).trim();
        const candTitle = base.slice(sepIdx + 3).trim();
        const evSplit = evaluateCandidateMatch(track, candTitle, candArtist, 0);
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
        const parsed = parseLrcText(rd.content, '');
        if (parsed.lines.length > 0) {
          return {
            status: 'loaded',
            source: parsed.hasWords ? 'ESLyric 歌词库 · 逐字' : 'ESLyric 歌词库',
            sourcePath: bestFile,
            isSaved: true,
            localSource: 'eslyric',
            synced: parsed.synced,
            hasWords: parsed.hasWords,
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

    const qCompact = compactTitle(title);
    const aCompact = compactTitle(artist || '');
    const scored = [];

    for (const fname of files) {
      const base = fname.split(/[\\/]/).pop().replace(/\.(lrc|txt)$/i, '');
      const fullPath = fname.includes('\\') || fname.includes('/') ? fname : `${listing.dir}\\${fname}`;
      let candArtist = '';
      let candTitle = base;
      const sepIdx = base.indexOf(' - ');
      if (sepIdx > 0) {
        candArtist = base.slice(0, sepIdx).trim();
        candTitle = base.slice(sepIdx + 3).trim();
      }
      const baseCompact = compactTitle(base);
      const tCompact = compactTitle(candTitle);
      let score = Math.max(diceSimilarity(qCompact, tCompact), diceSimilarity(qCompact, baseCompact));
      if (qCompact && (tCompact.includes(qCompact) || qCompact.includes(tCompact) || baseCompact.includes(qCompact))) {
        score = Math.max(score, 0.85);
      }
      if (aCompact && candArtist) {
        const ca = compactTitle(candArtist);
        if (ca === aCompact || ca.includes(aCompact) || aCompact.includes(ca)) score += 0.15;
      }
      if (score >= 0.45) {
        scored.push({
          score,
          source: 'ESLyric 本地库',
          id: `local:${base}`,
          title: candTitle || base,
          artist: candArtist || '本地 .lrc 缓存',
          album: 'profile\\lyrics',
          duration: 0,
          isLocal: true,
          async fetchLyrics() {
            if (!global.fb?.file?.read) return null;
            const rd = await global.fb.file.read(fullPath).catch(() => null);
            if (!rd || rd.success === false || !rd.content || !rd.content.trim()) return null;
            return { rawMain: rd.content, rawTrans: '', format: 'lrc' };
          },
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 6);
  }

  async function saveToEslyricFolder(track, lrcText) {
    const prof = await getProfilePath();
    if (!prof || !global.fb?.file?.write || !track?.title || !lrcText) return false;
    const sanitize = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim();
    const artist = sanitize(track.artist);
    const title = sanitize(track.title);
    const fname = artist ? `${artist} - ${title}.lrc` : `${title}.lrc`;
    const full = `${prof.replace(/[\\/]+$/, '')}\\lyrics\\${fname}`;
    try {
      const res = await global.fb.file.write(full, lrcText);
      cachedEslyricFiles = null;
      return !!(res && res.success !== false);
    } catch {
      return false;
    }
  }

  // ==================== Native C++ HTTP Wrapper (Handles Sync & Async http:response!) ====================
  function nativeHttp(method, url, body, headers = {}, timeoutMs = 10000) {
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
      }, timeoutMs + 2000);

      // Subscribe BEFORE invoking so we never miss a fast async http:response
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

  async function httpGetJson(url, headers = {}) {
    const res = await nativeHttp('GET', url, undefined, headers, 9000);
    if (!res || res.success === false || (res.status && res.status !== 200) || !res.body) return null;
    try { return JSON.parse(res.body); } catch { return null; }
  }

  async function httpPostFormJson(url, paramsObj, headers = {}) {
    const body = Object.entries(paramsObj)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const res = await nativeHttp('POST', url, body, {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    }, 9000);
    if (!res || res.success === false || (res.status && res.status !== 200) || !res.body) return null;
    try { return JSON.parse(res.body); } catch { return null; }
  }

  // ==================== Online Sources ====================
  async function searchNetEase(title, artist) {
    const kw = artist ? `${title} ${artist}` : title;
    const neHeaders = {
      Referer: 'https://music.163.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    };

    // Primary: cloudsearch/pc (returns unencrypted JSON with ar/al/dt)
    let songs = [];
    const cloud = await httpPostFormJson(
      'https://music.163.com/api/cloudsearch/pc',
      { s: kw, type: 1, limit: 8, offset: 0 },
      { ...neHeaders, Cookie: 'os=pc;' }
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

    // Fallback: GET api/search/get (legacy unencrypted JSON with artists/album/duration)
    if (!songs.length) {
      const legacy = await httpGetJson(
        `https://music.163.com/api/search/get?s=${encodeURIComponent(kw)}&type=1&limit=8&offset=0`,
        { ...neHeaders, Cookie: 'appver=1.5.0.75771;' }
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
      id: s.id,
      title: s.title,
      artist: s.artist,
      album: s.album,
      duration: s.duration,
      async fetchLyrics() {
        // Use lyric/v1 to retrieve NetEase word-by-word YRC + aligned ytlrc translation!
        const lrc = await httpGetJson(
          `https://music.163.com/api/song/lyric/v1?id=${s.id}&cp=false&tv=0&lv=0&rv=0&kv=0&yv=0&ytv=0&yrv=0`,
          { ...neHeaders, Cookie: 'os=pc;' }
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
        // Chromium's DecompressionStream throws "Junk found after end of compressed data"
        // when 3DES-ECB trailing 0x00 padding follows the zlib stream even though all
        // decompressed payload bytes were already emitted cleanly!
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
      'User-Agent': 'Foomini-fb2k/2.0',
    });
    if (!Array.isArray(list)) return [];
    return list
      .filter((x) => x && !x.instrumental && (x.syncedLyrics || x.plainLyrics))
      .slice(0, 8)
      .map((x) => ({
        source: 'LRCLIB',
        id: x.id,
        title: x.trackName || x.name || '',
        artist: x.artistName || '',
        album: x.albumName || '',
        duration: x.duration || 0,
        async fetchLyrics() {
          const main = x.syncedLyrics || x.plainLyrics || '';
          return main.trim() ? { rawMain: main, rawTrans: '', format: 'lrc' } : null;
        },
      }));
  }

  async function searchKugou(title, artist, durationSec) {
    const kw = artist ? `${artist} - ${title}` : title;
    const durMs = Math.round((durationSec || 0) * 1000);
    const data = await httpGetJson(
      `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=${encodeURIComponent(kw)}&duration=${durMs}&hash=`
    );
    const cands = data?.candidates || [];
    return cands.slice(0, 6).map((c) => ({
      source: '酷狗音乐',
      id: c.id,
      title: c.song || '',
      artist: c.singer || '',
      album: '',
      duration: (c.duration || 0) / 1000,
      async fetchLyrics() {
        // Try word-by-word KRC first, fallback to standard LRC!
        const dlKrc = await httpGetJson(
          `https://lyrics.kugou.com/download?ver=1&client=pc&id=${c.id}&accesskey=${c.accesskey}&fmt=krc&charset=utf8`
        );
        if (dlKrc?.content) {
          const krcText = await decodeKugouKrc(dlKrc.content);
          if (krcText && /\[\d+,\d+\]<\d+,\d+,\d+>/.test(krcText)) {
            return { rawMain: krcText, rawTrans: '', format: 'krc' };
          }
        }
        const dl = await httpGetJson(
          `https://lyrics.kugou.com/download?ver=1&client=pc&id=${c.id}&accesskey=${c.accesskey}&fmt=lrc&charset=utf8`
        );
        if (!dl?.content) return null;
        try {
          const bin = atob(dl.content);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const text = new TextDecoder('utf-8').decode(bytes);
          return text.trim() ? { rawMain: text, rawTrans: '', format: 'lrc' } : null;
        } catch {
          return null;
        }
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
    // If QQ Music returned unencrypted LRC/QRC or Base64 (crypt === 0)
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
      // Tolerant zlib inflate handles 3DES 8-byte trailing 0x00 padding cleanly in Chromium
      const inflated = await inflateZlibTolerant(dec);
      if (inflated && inflated.trim()) return inflated;
      // Fallback: if decrypted bytes were already plain UTF-8 text (non-zlib)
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

    // 1. Primary: Modern QQ Music desktop search (official songID + songmid + duration + official trans!)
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
        8500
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

    // 2. Fallback / Supplement: Legacy PC lyric search XML endpoint if modern search returned few results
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
          8500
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
      title: s.title,
      artist: s.artist,
      album: s.album,
      duration: s.duration || 0,
      async fetchLyrics() {
        // Primary: GetPlayLyricInfo (QRC word-by-word + official bilingual Chinese translation!)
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
          8500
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
                    transText = unescapeXmlEntities(decT)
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

        // Fallback: fcg_query_lyric_new.fcg by songmid (plain LRC + trans if available)
        if (s.mid) {
          const lrcJson = await httpGetJson(
            `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(s.mid)}&format=json&nobase64=0`,
            qqHeaders
          );
          if (lrcJson?.lyric) {
            const mainText = unescapeXmlEntities(decodeBase64Utf8(lrcJson.lyric));
            const transText = lrcJson.trans ? unescapeXmlEntities(decodeBase64Utf8(lrcJson.trans)) : '';
            if (mainText.trim()) {
              return { rawMain: mainText, rawTrans: transText, format: 'lrc' };
            }
          }
        }
        return null;
      },
    }));
  }

  // ==================== eLyrics.net Searcher (ESLyric elyrics.js Parity) ====================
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
    }, 6000);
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
      async fetchLyrics() {
        return { rawMain: plain, rawTrans: '', format: 'lrc' };
      },
    }];
  }

  // ==================== Public Engine API ====================
  async function loadLyricsForTrack(track, { strict = true, allowOnline = true, forceRefreshLocal = false } = {}) {
    if (!track || !track.path) {
      return { status: 'idle', lines: [], synced: false, hasWords: false, source: '' };
    }

    // 0. Respect user's manual "Mark as Instrumental" decision above all else!
    if (isManualInstrumental(track)) {
      return {
        status: 'instrumental',
        reason: 'manual_instrumental',
        manualInstrumental: true,
        lines: [],
        synced: false,
        hasWords: false,
        source: '已手动标记为纯音乐',
      };
    }

    // Clean any accidentally embedded audio extension (e.g. "01. Song.flac") for both matching & searching
    const cleaned = cleanSearchQuery(track.title, track.artist);
    const matchTrack = cleaned.hadAudioExt
      ? { ...track, title: cleaned.title || track.title, artist: cleaned.artist || track.artist }
      : track;

    // 1. Embedded tags or sidecar .lrc next to the audio file
    if (global.fb?.lyrics?.get) {
      try {
        const local = await global.fb.lyrics.get(track.path);
        if (local && local.success && local.available && local.lyrics && local.lyrics.trim()) {
          const parsed = parseLrcText(local.lyrics, '');
          if (parsed.lines.length > 0) {
            const baseSrc = local.source === 'embedded' ? '内嵌歌词' : '本地同目录歌词';
            return {
              status: 'loaded',
              source: parsed.hasWords ? `${baseSrc} · 逐字` : baseSrc,
              isSaved: true,
              localSource: local.source || 'file',
              synced: parsed.synced,
              hasWords: parsed.hasWords,
              delaySec: parsed.delaySec || 0,
              lines: parsed.lines,
              rawText: local.lyrics,
            };
          }
        }
      } catch {}
    }

    // 2. ESLyric 1.0.8 saved lyrics folder (<profile>\lyrics\*.lrc)
    const fromEslyric = await findInEslyricFolder(matchTrack, forceRefreshLocal);
    if (fromEslyric) return fromEslyric;

    if (!allowOnline) {
      return { status: 'not_found', reason: 'no_local', lines: [], synced: false, hasWords: false, source: '' };
    }

    // 3. Skip instrumental tracks automatically
    if (strict && isLikelyInstrumental(matchTrack)) {
      return {
        status: 'instrumental',
        reason: 'instrumental_marker',
        lines: [],
        synced: false,
        hasWords: false,
        source: '纯音乐检测（已跳过）',
      };
    }

    const title = cleaned.title;
    const artist = cleaned.artist;
    if (!title) {
      return { status: 'not_found', reason: 'empty_title', lines: [], synced: false, hasWords: false, source: '' };
    }

    // 4. Online search (NetEase + QQ Music + LRCLIB + Kugou) with STRICT title verification
    const [ne, qq, lrc, kg] = await Promise.all([
      searchNetEase(title, artist).catch(() => []),
      searchQQMusic(title, artist, track.duration).catch(() => []),
      searchLrclib(title, artist).catch(() => []),
      searchKugou(title, artist, track.duration).catch(() => []),
    ]);
    const all = [...ne, ...qq, ...lrc, ...kg];

    const scored = [];
    for (const cand of all) {
      const ev = evaluateCandidateMatch(matchTrack, cand.title, cand.artist, cand.duration);
      if (!strict || ev.matched) {
        const srcBonus = cand.source === '网易云音乐' ? 0.04 : cand.source === 'QQ音乐' ? 0.035 : cand.source === 'LRCLIB' ? 0.02 : 0;
        scored.push({ cand, score: ev.score + srcBonus });
      }
    }
    scored.sort((a, b) => b.score - a.score);

    let bestLineOnly = null;
    let bestWordResult = null;
    let fallbackTransRaw = '';

    for (const item of scored.slice(0, 4)) {
      const fetched = await item.cand.fetchLyrics();
      if (!fetched) continue;
      if (!fallbackTransRaw && fetched.rawTrans) fallbackTransRaw = fetched.rawTrans;
      const parsed = parseLrcText(fetched.rawMain, fetched.rawTrans, fetched.format || '');
      if (!parsed.lines.length) continue;

      if (parsed.hasWords) {
        bestWordResult = { cand: item.cand, parsed };
        // If word-by-word lyrics already have translation or came from NetEase, stop immediately!
        if (parsed.lines.some((l) => !!l.trans) || item.cand.source === '网易云音乐') break;
      } else if (!bestLineOnly) {
        bestLineOnly = { cand: item.cand, parsed };
      }
      // Once we have both a word-synced lyric and a translation source, stop!
      if (bestWordResult && fallbackTransRaw) break;
    }

    if (bestWordResult) {
      const { cand, parsed } = bestWordResult;
      if (!parsed.lines.some((l) => !!l.trans) && fallbackTransRaw) {
        attachTransLines(parsed.lines, fallbackTransRaw);
      }
      return {
        status: 'loaded',
        source: `${cand.source} · 逐字同步`,
        matchedTitle: cand.title,
        matchedArtist: cand.artist,
        synced: parsed.synced,
        hasWords: true,
        lines: parsed.lines,
        rawText: serializeBilingualLrc(parsed.lines),
      };
    }

    if (bestLineOnly) {
      const { cand, parsed } = bestLineOnly;
      return {
        status: 'loaded',
        source: `${cand.source} · 严格匹配`,
        matchedTitle: cand.title,
        matchedArtist: cand.artist,
        synced: parsed.synced,
        hasWords: false,
        lines: parsed.lines,
        rawText: serializeBilingualLrc(parsed.lines),
      };
    }

    return {
      status: 'no_title_match',
      reason: 'no_strict_match',
      lines: [],
      synced: false,
      source: '未匹配歌名（可能为纯音乐）',
    };
  }

  async function manualSearch(title, artist, durationSec = 0, { includeEslyricLocal = true } = {}) {
    const cleaned = cleanSearchQuery(title, artist);
    const qTitle = cleaned.title || String(title || '').trim();
    const qArtist = cleaned.artist || String(artist || '').trim();
    if (!qTitle) return [];

    const tasks = [
      includeEslyricLocal ? searchLocalEslyricFolder(qTitle, qArtist) : Promise.resolve([]),
      searchNetEase(qTitle, qArtist),
      searchQQMusic(qTitle, qArtist, durationSec),
      searchKugou(qTitle, qArtist, durationSec),
      searchLrclib(qTitle, qArtist),
      searchELyricsNet(qTitle, qArtist),
    ];
    const [loc, ne, qq, kg, lrc, ely] = await Promise.all(tasks.map((p) => p.catch(() => [])));
    let all = [...loc, ...ne, ...qq, ...kg, ...lrc, ...ely];

    // If strict title+artist query returned very few results and artist was provided, also try title-only fallback!
    if (all.length < 3 && qArtist) {
      const [ne2, qq2, kg2] = await Promise.all([
        searchNetEase(qTitle, '').catch(() => []),
        searchQQMusic(qTitle, '', durationSec).catch(() => []),
        searchKugou(qTitle, '', durationSec).catch(() => []),
      ]);
      const seen = new Set(all.map((x) => `${x.source}::${x.id}`));
      for (const item of [...ne2, ...qq2, ...kg2]) {
        const k = `${item.source}::${item.id}`;
        if (!seen.has(k)) {
          seen.add(k);
          all.push(item);
        }
      }
    }
    return all;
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
    findInEslyricFolder,
    parseLrcText,
    serializeBilingualLrc,
    applyOffsetTagToLrc,
    extractLrcOffsetMs,
    roundOffsetSec,
    getSavedLyricOffset,
    setSavedLyricOffset,
    hydrateSavedLyricOffsets,
    cleanSearchQuery,
    normalizeTitle,
    isLikelyInstrumental,
    isManualInstrumental,
    setManualInstrumental,
    evaluateCandidateMatch,
    nativeHttp,
  };
})(window);
