/**
 * Persistent Audio Feature Analyzer & Cache (Foomini v2.1.0)
 *
 * Strictly decoupled from lyrics:
 *  - Extracts and persists per-audio-file features ONCE on first open:
 *      1. 480-point RMS loudness envelope (via fb.audio.generateFullWaveform, or derived from PCM slice)
 *      2. 4-band spectral composition trajectory at 0.5s hop (via fb.audio.decodePcm @ 11025Hz mono + 512-pt FFT):
 *           B0:   40 -  220 Hz (Bass / Kick rhythmic foundation)
 *           B1:  220 -  650 Hz (Guitar / Piano / Strings harmonic body)
 *           B2:  650 - 2400 Hz (Core Vocal fundamental + formants)
 *           B3: 2400 - 5500 Hz (Vocal presence / brilliance / open cymbals / air)
 *  - Full CUE & Multi-Subsong support (tak+cue, ape+cue, wav+cue, flac+cue, embedded CUE in tak/flac/wv):
 *      - Passes canonical `path|subsong:N` + `{ subsong: N }` to host APIs first
 *      - Falls back to built-in Shift-JIS/GBK-resilient external `.cue` sheet parser -> resolves underlying
 *        physical `.tak/.ape/.wav/.flac/.wv` image and calls `fb.audio.decodePcm(imagePath, { start, end })`
 *        to extract BOTH the exact 480-pt RMS waveform (for seekbar!) AND 4-band spectral profile!
 *  - Persists compact ~3-4 KB JSON per track in <profile>\.foomini-audio-cache\<hash>.json
 *    (outside <profile>\lyrics\ so ESLyric never scans it) + in-memory LRU cache (0ms repeat hits).
 *  - Also caches finalized chorus decisions keyed by (trackHash, lyricsHash) so repeat opens
 *    restore instantly, while saving/replacing lyrics immediately re-runs <1ms fusion against the
 *    already-cached audio profile without re-decoding audio.
 */
(function (global) {
  const CACHE_VERSION = 2;
  const CHORUS_ENGINE_VERSION = 4;
  const CACHE_SUBDIR = '.foomini-audio-cache';
  const MEM_CACHE_MAX = 220;
  const FFT_SIZE = 512;
  const TARGET_SPEC_SR = 11025;
  const SPEC_STEP_SEC = 0.5;
  const MAX_PCM_DURATION_SEC = 900; // 15 min per-track cap (duration-gated, NOT container fileSize!)
  const VIDEO_EXT_RX = /\.(mp4|mkv|webm|mov|avi|m4v|ts|m2ts|flv|wmv|mpg|mpeg)$/i;
  const AUDIO_IMAGE_EXT_RX = /\.(tak|ape|wav|wave|flac|wv|tta|m4a|alac|aif|aiff|mp3|ogg|opus|dsf|dff|mka)$/i;

  // ==================== Precomputed 512-Point Radix-2 FFT Tables (Zero GC!) ====================
  const HANN_512 = new Float32Array(FFT_SIZE);
  const BITREV_512 = new Uint16Array(FFT_SIZE);
  const TW_COS = new Float32Array(FFT_SIZE / 2);
  const TW_SIN = new Float32Array(FFT_SIZE / 2);
  const FFT_RE = new Float32Array(FFT_SIZE);
  const FFT_IM = new Float32Array(FFT_SIZE);

  (function initFftTables() {
    const bits = 9; // log2(512)
    for (let i = 0; i < FFT_SIZE; i++) {
      HANN_512[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>>= 1;
      }
      BITREV_512[i] = r;
    }
    for (let k = 0; k < FFT_SIZE / 2; k++) {
      const ang = (-2 * Math.PI * k) / FFT_SIZE;
      TW_COS[k] = Math.cos(ang);
      TW_SIN[k] = Math.sin(ang);
    }
  })();

  function fft512InPlace(re, im) {
    for (let i = 0; i < FFT_SIZE; i++) {
      const j = BITREV_512[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= FFT_SIZE; len <<= 1) {
      const half = len >>> 1;
      const step = FFT_SIZE / len;
      for (let i = 0; i < FFT_SIZE; i += len) {
        let tw = 0;
        for (let j = 0; j < half; j++) {
          const wr = TW_COS[tw];
          const wi = TW_SIN[tw];
          tw += step;
          const k = i + j + half;
          const tr = wr * re[k] - wi * im[k];
          const ti = wr * im[k] + wi * re[k];
          re[k] = re[i + j] - tr;
          im[k] = im[i + j] - ti;
          re[i + j] += tr;
          im[i + j] += ti;
        }
      }
    }
  }

  // ==================== Path, Subsong & External CUE Sheet Resolver ====================
  function stripFileProto(rawPath) {
    let s = String(rawPath || '').trim().replace(/\|subsong:\d+$/i, '');
    if (/^file:\/\/\//i.test(s)) s = s.replace(/^file:\/\/\//i, '');
    else if (/^file:\/\//i.test(s)) s = s.replace(/^file:\/\//i, '');
    return s.replace(/\//g, '\\');
  }

  function extractSubsong(track) {
    const m = /\|subsong:(\d+)$/i.exec(String(track?.path || ''));
    if (m) return Math.max(0, parseInt(m[1], 10) || 0);
    return Math.max(0, parseInt(track?.subsong, 10) || 0);
  }

  function buildSubsongHandle(rawPath, subsong) {
    const p = String(rawPath || '').trim();
    if (!p) return '';
    if (/\|subsong:\d+$/i.test(p)) return p;
    return subsong > 0 ? `${p}|subsong:${subsong}` : p;
  }

  function isCuePath(rawPath) {
    return /\.cue(\|subsong:\d+)?$/i.test(String(rawPath || '').trim());
  }

  function parseCueTimestamp(mm, ss, ff) {
    return (parseInt(mm, 10) || 0) * 60 + (parseInt(ss, 10) || 0) + (parseInt(ff, 10) || 0) / 75.0;
  }

  function parseCueSheetText(cueText) {
    const entries = [];
    let currentFile = '';
    let cur = null;
    for (const rawLine of String(cueText || '').split(/\r?\n/)) {
      const line = rawLine.replace(/^\uFEFF/, '').trim();
      if (!line) continue;
      const fm = /^FILE\s+(?:"([^"]+)"|(\S+))/i.exec(line);
      if (fm) {
        currentFile = (fm[1] || fm[2] || '').trim();
        continue;
      }
      const tm = /^TRACK\s+(\d+)\s+AUDIO/i.exec(line);
      if (tm) {
        cur = {
          num: parseInt(tm[1], 10) || 0,
          file: currentFile,
          index00: null,
          index01: null,
        };
        entries.push(cur);
        continue;
      }
      if (cur) {
        const im = /^INDEX\s+(\d{1,2})\s+(\d{1,3}):(\d{1,2}):(\d{1,2})/i.exec(line);
        if (im) {
          const idxNum = parseInt(im[1], 10);
          const sec = parseCueTimestamp(im[2], im[3], im[4]);
          if (idxNum === 0) cur.index00 = sec;
          else if (idxNum === 1) cur.index01 = sec;
        }
      }
    }
    return entries;
  }

  function base64ToUint8Array(b64) {
    if (!b64 || typeof b64 !== 'string') return null;
    try {
      const clean = b64.replace(/^base64:/i, '').replace(/\s+/g, '');
      const bin = atob(clean);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch {
      return null;
    }
  }

  function decodeBytesWithCodec(bytes, encoding, fatal = false) {
    if (!bytes || !bytes.length) return '';
    try {
      if (typeof TextDecoder === 'function') {
        return new TextDecoder(encoding, { fatal }).decode(bytes);
      }
    } catch {
      return '';
    }
    return '';
  }

  function bytesToLatin1(bytes) {
    if (!bytes || !bytes.length) return '';
    const chunks = [];
    const CHUNK = 8192;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + CHUNK))));
    }
    return chunks.join('');
  }

  function decodeCueSheetBytes(bytes) {
    if (!bytes || !bytes.length) return { primaryText: '', altTexts: [] };
    // 1. Explicit BOM detection (UTF-16LE / UTF-16BE / UTF-8 BOM)
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      const txt = decodeBytesWithCodec(bytes, 'utf-16le', false);
      return { primaryText: txt, altTexts: [] };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      const txt = decodeBytesWithCodec(bytes, 'utf-16be', false);
      return { primaryText: txt, altTexts: [] };
    }
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      const txt = decodeBytesWithCodec(bytes, 'utf-8', false);
      return { primaryText: txt, altTexts: [] };
    }
    // 2. Strict UTF-8 check
    const strictUtf8 = decodeBytesWithCodec(bytes, 'utf-8', true);
    if (strictUtf8) {
      return { primaryText: strictUtf8, altTexts: [] };
    }
    // 3. Non-UTF-8 (GBK/GB18030, Shift-JIS, Big5, ANSI): collect decoded variants so FILE "..." CJK names match directly!
    const altTexts = [];
    const seen = new Set();
    const pushAlt = (t) => {
      if (t && !seen.has(t)) {
        seen.add(t);
        altTexts.push(t);
      }
    };
    for (const enc of ['gb18030', 'shift_jis', 'big5']) {
      pushAlt(decodeBytesWithCodec(bytes, enc, true));
    }
    for (const enc of ['gb18030', 'shift_jis', 'big5']) {
      pushAlt(decodeBytesWithCodec(bytes, enc, false));
    }
    const latin1 = bytesToLatin1(bytes);
    pushAlt(latin1);
    return {
      primaryText: altTexts[0] || latin1,
      altTexts,
    };
  }

  async function readCueSheetDecoded(nativeCuePath) {
    // IMPORTANT: foo_ui_webview2's default text file.read serializes raw bytes into nlohmann::json,
    // which THROWS invalid UTF-8 errors on GBK / Shift-JIS / Big5 / UTF-16 .cue files (like AIR OST!).
    // Always read raw bytes via binary Base64 transport first!
    let bytes = null;
    if (typeof global.fb?.file?.readBinary === 'function') {
      try {
        const res = await global.fb.file.readBinary(nativeCuePath);
        if (res instanceof Uint8Array && res.length) bytes = res;
      } catch {}
    }
    if (!bytes && typeof global.fb?.file?.read === 'function') {
      try {
        const rd = await global.fb.file.read(nativeCuePath, { encoding: 'binary' });
        if (rd && rd.success !== false && typeof rd.content === 'string' && rd.content.length) {
          const decoded = base64ToUint8Array(rd.content);
          // Guard against text-only mocks that ignore `{ encoding: 'binary' }` and return plain CUE text
          if (decoded && decoded.length && !/^\s*(REM|TITLE|PERFORMER|FILE|TRACK)\b/i.test(rd.content)) {
            bytes = decoded;
          } else if (/^\s*(REM|TITLE|PERFORMER|FILE|TRACK)\b/i.test(rd.content)) {
            return { primaryText: rd.content, altTexts: [] };
          }
        }
      } catch {}
    }
    if (bytes && bytes.length) {
      return decodeCueSheetBytes(bytes);
    }
    // Last-resort text fallback (only works for UTF-8 CUEs or text-only test mocks)
    if (typeof global.fb?.file?.read === 'function') {
      try {
        const rd = await global.fb.file.read(nativeCuePath);
        if (rd && rd.success !== false && typeof rd.content === 'string' && rd.content.length) {
          return { primaryText: rd.content, altTexts: [] };
        }
      } catch {}
    }
    return { primaryText: '', altTexts: [] };
  }

  function extractDirListingNames(listRes) {
    const out = [];
    if (!listRes || listRes.success === false) return out;
    if (Array.isArray(listRes.items)) {
      for (const it of listRes.items) {
        if (typeof it === 'string') out.push(it);
        else if (it && !it.isDirectory && it.type !== 'directory' && (it.name || it.path)) {
          out.push(String(it.name || it.path).split(/[\\/]/).pop());
        }
      }
    }
    if (!out.length && Array.isArray(listRes.files)) {
      for (const f of listRes.files) {
        if (typeof f === 'string') out.push(f.split(/[\\/]/).pop());
      }
    }
    return out;
  }

  function resolveRelativeCuePath(baseDir, relPath) {
    const raw = String(relPath || '').trim().replace(/\//g, '\\');
    if (!raw) return '';
    if (/^[a-zA-Z]:\\/.test(raw) || raw.startsWith('\\\\')) return raw;
    const baseParts = String(baseDir || '').replace(/[\\/]+$/, '').split('\\').filter(Boolean);
    const relParts = raw.split('\\').filter((p) => p && p !== '.');
    for (const part of relParts) {
      if (part === '..') {
        if (baseParts.length > 1) baseParts.pop();
      } else {
        baseParts.push(part);
      }
    }
    return baseParts.join('\\');
  }

  async function resolveCueImageFile(cueDir, cueBaseName, declaredFiles) {
    const normDir = String(cueDir || '').replace(/[\\/]+$/, '');
    if (!normDir) return '';

    const joinPath = (name) => `${normDir}\\${String(name || '').replace(/^[\\/]+/, '')}`;
    const rawList = Array.isArray(declaredFiles) ? declaredFiles : [declaredFiles];
    const candidates = [];
    const seenCand = new Set();
    for (const item of rawList) {
      const s = String(item || '').trim();
      if (!s) continue;
      const relResolved = resolveRelativeCuePath(normDir, s);
      if (relResolved && !seenCand.has(relResolved)) {
        seenCand.add(relResolved);
        candidates.push({ full: relResolved, leaf: s.split(/[\\/]/).pop() || '' });
      }
      const leaf = s.split(/[\\/]/).pop() || '';
      const directLeaf = leaf ? joinPath(leaf) : '';
      if (directLeaf && !seenCand.has(directLeaf)) {
        seenCand.add(directLeaf);
        candidates.push({ full: directLeaf, leaf });
      }
    }

    // 1. Direct existence check on every decoded FILE "..." candidate (UTF-8 / GB18030 / Shift-JIS / Big5)
    if (global.fb?.file?.exists) {
      for (const c of candidates) {
        try {
          const ex = await global.fb.file.exists(c.full);
          if (ex && ex.success !== false && ex.exists) return c.full;
        } catch {}
      }
    }

    const fallbackFirst = candidates[0]?.full || '';

    // 2. Directory scan fallback (handles renamed extensions e.g. .wav -> .flac/.ape/.tak, or mojibake filenames!)
    if (!global.fb?.file?.list) return fallbackFirst;
    const scanDirs = [normDir];
    if (/[\\/]cue$/i.test(normDir)) {
      const parentDir = normDir.replace(/[\\/][^\\/]+$/, '');
      if (parentDir && parentDir !== normDir) scanDirs.push(parentDir);
    }

    for (const scanDir of scanDirs) {
      let audioFiles = [];
      try {
        const ls = await global.fb.file.list(scanDir);
        audioFiles = extractDirListingNames(ls).filter((name) => AUDIO_IMAGE_EXT_RX.test(name));
      } catch {}
      if (!audioFiles.length) continue;

      const joinScan = (name) => `${scanDir}\\${String(name || '').replace(/^[\\/]+/, '')}`;
      const cueStem1 = String(cueBaseName || '').replace(/\.cue$/i, '').toLowerCase();
      const cueStem2 = cueStem1.replace(AUDIO_IMAGE_EXT_RX, '');
      const declaredStems = new Set(
        candidates.map((c) => c.leaf.replace(/\.[^.]+$/, '').toLowerCase()).filter(Boolean)
      );
      const declaredExts = new Set(
        candidates.map((c) => (c.leaf.match(/\.[^.]+$/) || [''])[0].toLowerCase()).filter(Boolean)
      );

      // 2a. Exact filename match to cueStem1 (e.g. AQMC-005.ape.cue -> AQMC-005.ape!)
      const byFull = audioFiles.find((f) => f.toLowerCase() === cueStem1);
      if (byFull) return joinScan(byFull);

      // 2b. Exact stem match to any declared FILE stem (e.g. FILE "CDImage.wav" -> CDImage.flac/.ape/.tak!)
      const byDeclaredStem = audioFiles.find((f) => declaredStems.has(f.replace(/\.[^.]+$/, '').toLowerCase()));
      if (byDeclaredStem) return joinScan(byDeclaredStem);

      // 2c. Exact stem match to cue filename (e.g. MyGO!!!!! - 迷跡波.cue -> MyGO!!!!! - 迷跡波.wav!)
      const byStem = audioFiles.find((f) => {
        const fs = f.replace(/\.[^.]+$/, '').toLowerCase();
        return fs === cueStem1 || (cueStem2 && fs === cueStem2);
      });
      if (byStem) return joinScan(byStem);

      // 2d. Sole audio image file in directory (e.g. CDImage.tak / CDImage.ape!)
      if (audioFiles.length === 1) return joinScan(audioFiles[0]);

      // 2e. Unique match with declared extension
      for (const ext of declaredExts) {
        const extMatches = audioFiles.filter((f) => f.toLowerCase().endsWith(ext));
        if (extMatches.length === 1) return joinScan(extMatches[0]);
      }

      // 2f. Match trailing disc/number token (e.g. disc1 / 1) if multi-disc folder
      const discToken = (cueStem2.match(/(?:disc|cd|disk)?\s*(\d+)\s*$/i) || [])[1];
      if (discToken) {
        const discMatch = audioFiles.find((f) => {
          const fs = f.replace(/\.[^.]+$/, '').toLowerCase();
          const m = fs.match(/(?:disc|cd|disk)?\s*(\d+)\s*$/i);
          return m && m[1] === discToken;
        });
        if (discMatch) return joinScan(discMatch);
      }

      return joinScan(audioFiles[0]);
    }

    return fallbackFirst;
  }

  async function resolveCueTrackSlice(track) {
    if (!track?.path || !isCuePath(track.path)) return null;
    if (!global.fb?.file?.read && !global.fb?.file?.readBinary) return null;
    const nativeCuePath = stripFileProto(track.path);
    const cueDir = nativeCuePath.replace(/[\\/][^\\/]+$/, '');
    const cueBase = nativeCuePath.split(/[\\/]/).pop() || '';
    const subsong = extractSubsong(track) || 1;

    const { primaryText, altTexts } = await readCueSheetDecoded(nativeCuePath);
    if (!primaryText) return null;

    const entries = parseCueSheetText(primaryText);
    if (!entries.length) return null;

    let targetIdx = entries.findIndex((e) => e.num === subsong);
    if (targetIdx < 0) targetIdx = Math.min(entries.length - 1, Math.max(0, subsong - 1));
    const target = entries[targetIdx];
    if (!target) return null;

    // Collect FILE "..." variants across all candidate encodings (UTF-8 / GB18030 / Shift-JIS / Big5 / Latin-1)
    const declaredFiles = [];
    if (target.file) declaredFiles.push(target.file);
    for (const alt of altTexts) {
      if (!alt || alt === primaryText) continue;
      const altEntries = parseCueSheetText(alt);
      const altMatch = altEntries.find((e) => e.num === target.num) || altEntries[targetIdx];
      if (altMatch?.file && !declaredFiles.includes(altMatch.file)) {
        declaredFiles.push(altMatch.file);
      }
    }

    const imagePath = await resolveCueImageFile(cueDir, cueBase, declaredFiles);
    if (!imagePath) return null;

    const startSec = target.index01 !== null ? target.index01 : (target.index00 !== null ? target.index00 : 0);
    const nextEntry = entries[targetIdx + 1];
    const sameFileNext = nextEntry && (!nextEntry.file || !target.file || nextEntry.file === target.file) ? nextEntry : null;
    const cueNextBoundary = sameFileNext
      ? (sameFileNext.index00 !== null ? sameFileNext.index00 : sameFileNext.index01)
      : null;

    const trackDur = Number(track.duration) || 0;
    let endSec = null;
    if (trackDur > 4) {
      endSec = startSec + trackDur;
      if (cueNextBoundary !== null && cueNextBoundary > startSec + 2 && Math.abs(cueNextBoundary - endSec) <= 3.5) {
        endSec = cueNextBoundary;
      }
    } else if (cueNextBoundary !== null && cueNextBoundary > startSec + 2) {
      endSec = cueNextBoundary;
    }

    return {
      imagePath,
      startSec: Math.max(0, startSec),
      endSec: endSec !== null && endSec > startSec + 1 ? endSec : null,
      isLastTrack: !sameFileNext,
      duration: endSec !== null ? (endSec - startSec) : trackDur,
    };
  }

  // ==================== Fast Hashing & Base64 Uint8 Serialization ====================
  function fnv1a32(str, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  function hash64Hex(str) {
    const h1 = fnv1a32(str, 0x811c9dc5);
    const h2 = fnv1a32(`${str}|v2`, 0x9e3779b1);
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  function getTrackCacheKey(track) {
    if (!track || !track.path) return '';
    const normPath = String(track.path).trim().replace(/\|subsong:\d+$/i, '').replace(/\//g, '\\').toLowerCase();
    const sub = extractSubsong(track);
    const durHalf = Math.round((Number(track.duration) || 0) * 2);
    return `${normPath}|sub:${sub}|d:${durHalf}`;
  }

  function getTrackHash(track) {
    const key = getTrackCacheKey(track);
    return key ? hash64Hex(key) : '';
  }

  function computeLyricsFingerprint(parsed, offsetSec = 0) {
    if (!parsed || !Array.isArray(parsed.lines) || !parsed.lines.length) return '';
    const lines = parsed.lines;
    const n = lines.length;
    const offTenths = Math.round((Number(offsetSec) || 0) * 10);
    const parts = [
      `v${CHORUS_ENGINE_VERSION}`,
      `n:${n}`,
      `o:${offTenths}`,
      `fmt:${parsed.format || 'lrc'}`,
      `wbw:${parsed.isWordByWord ? 1 : 0}`,
      `sp:${parsed._hasExplicitSongPartChorus ? 1 : 0}`,
    ];
    const step = Math.max(1, Math.floor(n / 36));
    for (let i = 0; i < n; i += step) {
      const l = lines[i];
      parts.push(`${i}:${Math.round((Number(l.time) || 0) * 10)}:${String(l.text || '').trim().slice(0, 24)}`);
    }
    const last = lines[n - 1];
    parts.push(`L:${Math.round((Number(last.time) || 0) * 10)}:${String(last.text || '').trim().slice(0, 24)}`);
    return hash64Hex(parts.join('|'));
  }

  function floatsToQuantB64(arr) {
    if (!arr || !arr.length) return '';
    const n = arr.length;
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const v = Number(arr[i]) || 0;
      bytes[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
    }
    let bin = '';
    for (let i = 0; i < n; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function quantB64ToFloats(b64) {
    if (!b64 || typeof b64 !== 'string') return null;
    try {
      const bin = atob(b64);
      const n = bin.length;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = bin.charCodeAt(i) / 255;
      return out;
    } catch {
      return null;
    }
  }

  function quantile(arr, q) {
    if (!arr || !arr.length) return 0;
    const s = Array.from(arr).sort((a, b) => a - b);
    const pos = Math.max(0, Math.min(s.length - 1, q * (s.length - 1)));
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }

  // ==================== 4-Band Spectral Composition Extraction (from Float32 Mono PCM) ====================
  function analyzePcmTo4Bands(samples, sampleRate, durationHintSec = 0) {
    if (!samples || !samples.length || !(sampleRate > 1000)) return null;

    // Fast anti-aliased integer boxcar decimation when host delivers high-SR PCM (e.g. 44.1k/88.2k/176.4k from DSD fallback!)
    let procSamples = samples;
    let procSr = sampleRate;
    if (sampleRate >= TARGET_SPEC_SR * 1.9) {
      const dec = Math.max(2, Math.round(sampleRate / TARGET_SPEC_SR));
      const outLen = Math.floor(samples.length / dec);
      if (outLen >= FFT_SIZE * 4) {
        const down = new Float32Array(outLen);
        const invDec = 1 / dec;
        for (let i = 0; i < outLen; i++) {
          let sum = 0;
          const base = i * dec;
          for (let d = 0; d < dec; d++) sum += samples[base + d];
          down[i] = sum * invDec;
        }
        procSamples = down;
        procSr = sampleRate / dec;
      }
    }

    const totalSamples = procSamples.length;
    const durSec = Math.max(durationHintSec || 0, totalSamples / procSr);
    if (durSec < 4) return null;

    const hop = Math.max(256, Math.round(procSr * SPEC_STEP_SEC));
    const frameCount = Math.max(4, Math.min(2400, Math.floor((totalSamples - FFT_SIZE) / hop) + 1));
    const binHz = procSr / FFT_SIZE;
    const maxBin = (FFT_SIZE >>> 1) - 1;

    const clampBin = (hz) => Math.max(1, Math.min(maxBin, Math.round(hz / binHz)));
    const b0Lo = clampBin(40),   b0Hi = clampBin(220);
    const b1Lo = Math.max(b0Hi + 1, clampBin(220)),  b1Hi = clampBin(650);
    const b2Lo = Math.max(b1Hi + 1, clampBin(650)),  b2Hi = clampBin(2400);
    const b3Lo = Math.max(b2Hi + 1, clampBin(2400)), b3Hi = Math.min(maxBin, clampBin(Math.min(5500, procSr * 0.49)));

    const rawB0 = new Float32Array(frameCount);
    const rawB1 = new Float32Array(frameCount);
    const rawB2 = new Float32Array(frameCount);
    const rawB3 = new Float32Array(frameCount);
    const frameRms = new Float32Array(frameCount);

    for (let f = 0; f < frameCount; f++) {
      const start = Math.min(totalSamples - FFT_SIZE, f * hop);
      let sqSum = 0;
      for (let i = 0; i < FFT_SIZE; i++) {
        const s = procSamples[start + i];
        sqSum += s * s;
        FFT_RE[i] = s * HANN_512[i];
        FFT_IM[i] = 0;
      }
      frameRms[f] = Math.sqrt(sqSum / FFT_SIZE);

      fft512InPlace(FFT_RE, FFT_IM);

      const bandMag = (lo, hi) => {
        if (hi < lo) return 0;
        let sum = 0;
        for (let k = lo; k <= hi; k++) {
          sum += FFT_RE[k] * FFT_RE[k] + FFT_IM[k] * FFT_IM[k];
        }
        const rmsMag = Math.sqrt(sum / ((hi - lo + 1) * FFT_SIZE));
        return Math.log1p(rmsMag * 18);
      };

      rawB0[f] = bandMag(b0Lo, b0Hi);
      rawB1[f] = bandMag(b1Lo, b1Hi);
      rawB2[f] = bandMag(b2Lo, b2Hi);
      rawB3[f] = bandMag(b3Lo, b3Hi);
    }

    // Reject completely silent / zero-filled PCM buffers (e.g. if a decoder outputs muted chunks)
    const rms98 = quantile(frameRms, 0.98);
    if (rms98 < 1e-5) return null;

    const allMaxes = new Float32Array(frameCount);
    for (let f = 0; f < frameCount; f++) {
      allMaxes[f] = Math.max(rawB0[f], rawB1[f], rawB2[f], rawB3[f]);
    }
    const globalScale = Math.max(0.05, quantile(allMaxes, 0.98));

    const b0 = new Float32Array(frameCount);
    const b1 = new Float32Array(frameCount);
    const b2 = new Float32Array(frameCount);
    const b3 = new Float32Array(frameCount);
    const brightArr = new Float32Array(frameCount);

    for (let f = 0; f < frameCount; f++) {
      b0[f] = Math.min(1, rawB0[f] / globalScale);
      b1[f] = Math.min(1, rawB1[f] / globalScale);
      b2[f] = Math.min(1, rawB2[f] / globalScale);
      b3[f] = Math.min(1, rawB3[f] / globalScale);
      const tot = b0[f] + b1[f] + b2[f] + b3[f] + 1e-5;
      brightArr[f] = (b2[f] * 0.45 + b3[f] * 0.55) / tot;
    }

    // Derive crisp 480-pt RMS curve directly from decoded PCM (used for CUE/DSD & formats where generateFullWaveform failed!)
    const rmsNormScale = Math.max(0.02, rms98);
    const pcmRmsLen = 480;
    const pcmRms = new Float32Array(pcmRmsLen);
    for (let i = 0; i < pcmRmsLen; i++) {
      const pos = (i / (pcmRmsLen - 1)) * (frameCount - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(frameCount - 1, lo + 1);
      const frac = pos - lo;
      const v = frameRms[lo] * (1 - frac) + frameRms[hi] * frac;
      pcmRms[i] = Math.min(1, v / rmsNormScale);
    }

    const specDynRange = Math.round((quantile(brightArr, 0.90) - quantile(brightArr, 0.20)) * 1000) / 1000;
    return {
      sr: Math.round(procSr),
      stepSec: hop / procSr,
      frames: frameCount,
      duration: Math.round(durSec * 100) / 100,
      b0,
      b1,
      b2,
      b3,
      specDynRange,
      pcmRms,
    };
  }

  function normalizeWaveformArray(wf) {
    if (!wf || !wf.length) return null;
    const n = wf.length;
    const out = new Float32Array(n);
    let maxV = 0;
    for (let i = 0; i < n; i++) {
      const v = Math.abs(Number(wf[i]) || 0);
      out[i] = v;
      if (v > maxV) maxV = v;
    }
    // Reject all-zero / silent waveforms so Tier 2 decodePcm can still try and disk cache is never poisoned
    if (maxV < 1e-4) return null;
    if (maxV > 1.001) {
      for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i] / maxV);
    }
    return out;
  }

  // ==================== Persistent Per-Track Disk & RAM Cache ====================
  const memCache = new Map(); // trackHash -> hydrated profile object
  let cachedProfileDir = null;
  let activeAbortCtrl = null;
  let activeAnalyzeSeq = 0;
  let pendingSpectralTimer = null;

  function setMemCache(hash, profile) {
    if (!hash || !profile) return;
    if (memCache.has(hash)) memCache.delete(hash);
    memCache.set(hash, profile);
    if (memCache.size > MEM_CACHE_MAX) {
      const oldest = memCache.keys().next().value;
      if (oldest) memCache.delete(oldest);
    }
  }

  async function getCacheDir() {
    if (cachedProfileDir !== null) return cachedProfileDir;
    if (!global.fb?.misc?.getProfilePath) {
      cachedProfileDir = '';
      return '';
    }
    try {
      const res = await global.fb.misc.getProfilePath();
      const prof = String(res?.path || res?.value || '').replace(/[\\/]+$/, '');
      cachedProfileDir = prof ? `${prof}\\${CACHE_SUBDIR}` : '';
    } catch {
      cachedProfileDir = '';
    }
    return cachedProfileDir;
  }

  function serializeProfile(p) {
    const obj = {
      v: CACHE_VERSION,
      key: p.key || '',
      duration: Number(p.duration) || 0,
      rmsMethod: p.rmsMethod || 'rms',
      rmsLen: p.rms ? p.rms.length : 0,
      rms: p.rms ? floatsToQuantB64(p.rms) : '',
      dynRange: Number(p.dynRange) || 0,
      specUnsupported: !!p.specUnsupported,
      decodeSource: p.decodeSource || '',
      updatedAt: Date.now(),
    };
    if (p.lastError) obj.lastError = String(p.lastError).slice(0, 160);
    if (p.spec && p.spec.b0 && p.spec.frames >= 4) {
      obj.spec = {
        sr: p.spec.sr || TARGET_SPEC_SR,
        stepSec: p.spec.stepSec || SPEC_STEP_SEC,
        frames: p.spec.frames,
        specDynRange: Number(p.spec.specDynRange) || 0,
        b0: floatsToQuantB64(p.spec.b0),
        b1: floatsToQuantB64(p.spec.b1),
        b2: floatsToQuantB64(p.spec.b2),
        b3: floatsToQuantB64(p.spec.b3),
      };
    }
    if (p.chorusDecision && typeof p.chorusDecision === 'object') {
      obj.chorusDecision = p.chorusDecision;
    }
    return JSON.stringify(obj);
  }

  function hydrateProfile(rawObj, hash) {
    if (!rawObj || (rawObj.v !== CACHE_VERSION && rawObj.v !== 1)) return null;
    const rms = rawObj.rms ? quantB64ToFloats(rawObj.rms) : null;
    let spec = null;
    if (rawObj.spec && rawObj.spec.b0 && rawObj.spec.b1 && rawObj.spec.b2 && rawObj.spec.b3) {
      const b0 = quantB64ToFloats(rawObj.spec.b0);
      const b1 = quantB64ToFloats(rawObj.spec.b1);
      const b2 = quantB64ToFloats(rawObj.spec.b2);
      const b3 = quantB64ToFloats(rawObj.spec.b3);
      if (b0 && b1 && b2 && b3 && b0.length >= 4) {
        spec = {
          sr: rawObj.spec.sr || TARGET_SPEC_SR,
          stepSec: rawObj.spec.stepSec || SPEC_STEP_SEC,
          frames: b0.length,
          specDynRange: Number(rawObj.spec.specDynRange) || 0,
          b0,
          b1,
          b2,
          b3,
        };
      }
    }
    // Auto-heal stale v1 failed entries (e.g. CUE/TAK/APE tracks cached before CUE subsong/slice support!)
    if (!rms && !spec) return null;
    if (rawObj.v === 1 && rawObj.specUnsupported && !spec) return null;

    return {
      v: CACHE_VERSION,
      hash,
      key: rawObj.key || '',
      duration: Number(rawObj.duration) || 0,
      rmsMethod: rawObj.rmsMethod || 'rms',
      rms,
      waveform: rms ? Array.from(rms) : null,
      dynRange: Number(rawObj.dynRange) || (rms ? Math.round((quantile(rms, 0.90) - quantile(rms, 0.20)) * 1000) / 1000 : 0),
      spec,
      specUnsupported: !!rawObj.specUnsupported,
      decodeSource: rawObj.decodeSource || '',
      chorusDecision: rawObj.chorusDecision || null,
      fromCache: true,
    };
  }

  async function loadCachedProfile(track) {
    const hash = getTrackHash(track);
    if (!hash) return null;
    if (memCache.has(hash)) {
      const cached = memCache.get(hash);
      setMemCache(hash, cached);
      return cached;
    }
    const dir = await getCacheDir();
    if (!dir || !global.fb?.file?.read) return null;
    try {
      const path = `${dir}\\${hash}.json`;
      const rd = await global.fb.file.read(path);
      if (!rd || rd.success === false || !rd.content) return null;
      const parsed = JSON.parse(rd.content);
      const hydrated = hydrateProfile(parsed, hash);
      if (hydrated) {
        setMemCache(hash, hydrated);
        return hydrated;
      }
    } catch {}
    return null;
  }

  async function saveCachedProfile(track, profile) {
    if (global.FoominiRemote?.isRemoteTrack?.(track)) return false;
    const hash = profile?.hash || getTrackHash(track);
    if (!hash || !profile) return false;
    // Never write a completely empty profile without audio data OR chorusDecision (avoids poisoning disk cache!)
    if (!profile.rms && !profile.spec && !profile.chorusDecision) return false;
    profile.hash = hash;
    profile.key = profile.key || getTrackCacheKey(track);
    setMemCache(hash, profile);

    const dir = await getCacheDir();
    if (!dir || !global.fb?.file?.write) return false;
    try {
      const fullPath = `${dir}\\${hash}.json`;
      const payload = serializeProfile(profile);
      const wr = await global.fb.file.write(fullPath, payload);
      return !!(wr && wr.success !== false);
    } catch {
      return false;
    }
  }

  async function saveChorusDecision(track, parsed, offsetSec = 0) {
    if (!track || !parsed || !parsed.synced || !Array.isArray(parsed.lines)) return false;
    const hash = getTrackHash(track);
    if (!hash) return false;
    let profile = memCache.get(hash) || await loadCachedProfile(track);
    if (!profile) {
      profile = {
        v: CACHE_VERSION,
        hash,
        key: getTrackCacheKey(track),
        duration: Number(track.duration) || 0,
        rmsMethod: 'rms',
        rms: null,
        waveform: null,
        dynRange: 0,
        spec: null,
        specUnsupported: false,
      };
    }
    const lHash = computeLyricsFingerprint(parsed, offsetSec);
    const indices = [];
    for (let i = 0; i < parsed.lines.length; i++) {
      if (parsed.lines[i].isChorus) indices.push(i);
    }
    profile.chorusDecision = {
      lyricsHash: lHash,
      version: CHORUS_ENGINE_VERSION,
      method: parsed.chorusMethod || 'none',
      hasAudio: !!(profile.rms || profile.spec),
      hasSpec: !!profile.spec,
      indices,
      topScore: Number(parsed.chorusDebug?.topScore) || 0,
      updatedAt: Date.now(),
    };
    return saveCachedProfile(track, profile);
  }

  function tryApplyCachedChorusDecision(profile, parsed, offsetSec = 0) {
    if (!profile?.chorusDecision || !parsed || !parsed.synced || !Array.isArray(parsed.lines)) return null;
    if (parsed._hasExplicitSongPartChorus) return null;
    const dec = profile.chorusDecision;
    if (dec.version !== CHORUS_ENGINE_VERSION) return null;
    if (!!profile.spec && !dec.hasSpec) return null;
    if (!!profile.rms && !dec.hasAudio) return null;
    const lHash = computeLyricsFingerprint(parsed, offsetSec);
    if (!lHash || dec.lyricsHash !== lHash) return null;

    const idxSet = new Set(Array.isArray(dec.indices) ? dec.indices : []);
    let changed = false;
    let hasChorus = false;
    for (let i = 0; i < parsed.lines.length; i++) {
      const want = idxSet.has(i);
      if (!!parsed.lines[i].isChorus !== want) {
        parsed.lines[i].isChorus = want;
        changed = true;
      }
      if (want) hasChorus = true;
    }
    parsed.hasChorus = hasChorus;
    parsed.chorusMethod = hasChorus ? `${dec.method || 'cached'}(cached)` : 'none';
    return { applied: true, changed, hasChorus, method: parsed.chorusMethod };
  }

  // ==================== Strategy A Two-Tier Progressive Extraction (Full CUE + TAK/APE/WAV Support!) ====================
  function cancelActiveAnalysis() {
    if (pendingSpectralTimer) {
      clearTimeout(pendingSpectralTimer);
      pendingSpectralTimer = null;
    }
    if (activeAbortCtrl) {
      try { activeAbortCtrl.abort(); } catch {}
      activeAbortCtrl = null;
    }
  }

  function isVideoPath(path) {
    return VIDEO_EXT_RX.test(String(path || '').replace(/\|subsong:\d+$/i, ''));
  }

  async function recordDecodeFailureDiag(track, errorText) {
    if (!errorText) return;
    const entry = {
      at: new Date().toISOString(),
      path: String(track?.path || ''),
      subsong: extractSubsong(track),
      duration: Number(track?.duration) || 0,
      error: String(errorText).slice(0, 320),
    };
    try {
      if (!Array.isArray(global.__FOOMINI_AUDIO_DIAG__)) global.__FOOMINI_AUDIO_DIAG__ = [];
      global.__FOOMINI_AUDIO_DIAG__.push(entry);
      if (global.__FOOMINI_AUDIO_DIAG__.length > 30) global.__FOOMINI_AUDIO_DIAG__.shift();
      console.warn('[AudioAnalyzer] decode failed:', entry.path, 'sub=' + entry.subsong, entry.error);
    } catch {}
    try {
      const dir = await getCacheDir();
      if (dir && global.fb?.file?.write) {
        await global.fb.file.write(`${dir}\\_last_error.json`, JSON.stringify(entry, null, 2));
      }
    } catch {}
  }

  function isDsdTrack(track) {
    const p = String(track?.path || '').replace(/\|subsong:\d+$/i, '');
    if (/\.(dsf|dff|wsd|dst|iso)$/i.test(p)) return true;
    const codec = String(track?.codec || '').toUpperCase();
    return codec.includes('DSD') || codec.includes('DST') || codec.includes('SACD');
  }

  async function tryDecodePcmForTrack(track, ctrl) {
    if (typeof global.fb?.audio?.decodePcm !== 'function') return { pcm: null, source: '', error: 'NO_API' };
    const subsong = extractSubsong(track);
    const isCue = isCuePath(track.path);
    const isDsd = isDsdTrack(track);
    const bareRawPath = String(track.path || '').trim().replace(/\|subsong:\d+$/i, '');
    const bareNativePath = stripFileProto(track.path);
    const subHandle = buildSubsongHandle(track.path, subsong);
    const nativeSubHandle = buildSubsongHandle(bareNativePath, subsong);
    let lastError = '';
    let lastErrMsg = '';

    // IMPORTANT: foo_ui_webview2 strictly validates JSON params of audio.decodePcm
    // (only `sampleRate`, `mono`, `start`, `end` are allowed; subsong MUST be encoded ONLY via `path|subsong:N`!).
    const attempt = async (pathArg, extraOpts, sourceTag, { omitSampleRate = false } = {}) => {
      if (ctrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const reqOpts = {
          mono: true,
          signal: ctrl.signal,
          timeoutMs: 60000,
          ...(omitSampleRate ? {} : { sampleRate: TARGET_SPEC_SR }),
          ...extraOpts,
        };
        const pcm = await global.fb.audio.decodePcm(pathArg, reqOpts);
        if (pcm && typeof pcm.getChannelView === 'function') {
          return { pcm, source: sourceTag, error: '' };
        }
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === 'CANCELLED') throw err;
        lastErrMsg = `${err?.code || err?.name || 'ERR'}:${err?.message || ''}`;
        lastError = `${sourceTag}:${lastErrMsg}`;
      }
      return null;
    };

    const attemptWithRateFallback = async (pathArg, extraOpts, sourceTag) => {
      let res = await attempt(pathArg, extraOpts, sourceTag);
      if (res) return res;
      // DSD (352.8k/176.4k/88.2k) or ultra-HiRes tracks can hit host resampler ratio limits when targeting 11025Hz directly!
      // Retry at 44100Hz (exact integer decimation) and then native rate (no resampler) -> JS boxcar-decimates to ~11kHz!
      const isResamplerOrDsdErr = /resampler|sample\s*rate|buffer|NO_SAMPLES|DECODE_FAILED|DECODER_FAILED/i.test(lastErrMsg);
      if (isResamplerOrDsdErr || isDsd || Number(track?.sampleRate) >= 88200) {
        res = await attempt(pathArg, { ...extraOpts, sampleRate: 44100 }, `${sourceTag}-44k`);
        if (res) return res;
        res = await attempt(pathArg, extraOpts, `${sourceTag}-native-sr`, { omitSampleRate: true });
        if (res) return res;
      }
      return null;
    };

    // 1. Primary host decode (encoding subsong ONLY in `path|subsong:N`, NEVER as an unknown JSON param!)
    let res = await attemptWithRateFallback(
      subHandle,
      {},
      isCue ? 'cue-subsong' : (isDsd ? 'dsd-subsong' : (subsong > 0 ? 'embedded-subsong' : 'direct'))
    );
    if (res) return res;

    // 2. Retry native path (stripped of file://) if original path had file://
    if (nativeSubHandle && nativeSubHandle !== subHandle) {
      res = await attemptWithRateFallback(
        nativeSubHandle,
        {},
        isCue ? 'cue-native' : (isDsd ? 'dsd-native' : 'native')
      );
      if (res) return res;
    }

    // 2b. Single-track DSD (.dsf/.dff) or single-subsong file fallback: retry bare path without `|subsong:1`
    if (!isCue && subsong === 1 && bareNativePath) {
      if (bareRawPath && bareRawPath !== subHandle) {
        res = await attemptWithRateFallback(bareRawPath, {}, isDsd ? 'dsd-bare' : 'bare');
        if (res) return res;
      }
      if (bareNativePath !== nativeSubHandle) {
        res = await attemptWithRateFallback(bareNativePath, {}, isDsd ? 'dsd-bare-native' : 'bare-native');
        if (res) return res;
      }
    }

    // 3. External .cue fallback: parse CUE sheet (binary-safe for GBK/Shift-JIS/Big5/UTF-16!) -> decode [start, end] slice!
    if (isCue) {
      const slice = await resolveCueTrackSlice(track);
      if (ctrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (slice && slice.imagePath) {
        const rangeOpts = {
          start: slice.startSec,
          ...(slice.endSec !== null ? { end: slice.endSec } : {}),
        };
        res = await attemptWithRateFallback(slice.imagePath, rangeOpts, 'cue-image-slice');
        if (res) return res;
        // On last track of an album image, retry without explicit `end` in case track.duration rounded past EOF
        if (slice.isLastTrack && slice.endSec !== null) {
          res = await attemptWithRateFallback(slice.imagePath, { start: slice.startSec }, 'cue-image-slice-eof');
          if (res) return res;
        }
        res = await attemptWithRateFallback(`file://${slice.imagePath}`, rangeOpts, 'cue-image-fileurl');
        if (res) return res;
      } else {
        lastError = `${lastError}|cue-parse-miss`;
      }
    }

    return { pcm: null, source: '', error: lastError };
  }

  async function ensureAudioProfile(track, { onStage = null, spectralDelayMs = 240 } = {}) {
    cancelActiveAnalysis();
    const seq = ++activeAnalyzeSeq;
    if (!track || !track.path || isVideoPath(track.path)) return null;

    // Remote NAS / Cast receiver fast-path: fetch exact desktop-cached 480-pt RMS + 4-band spec + chorusDecision
    // in ~3 KB JSON instead of downloading & re-decoding PCM on the remote laptop!
    if (global.FoominiRemote?.isRemoteTrack?.(track)) {
      const hash = getTrackHash(track);
      if (hash && memCache.has(hash)) {
        const hit = memCache.get(hash);
        try { onStage?.(hit, 'cache'); } catch {}
        return hit;
      }
      const remoteProf = await global.FoominiRemote.fetchWaveformProfile(track).catch(() => null);
      if (seq !== activeAnalyzeSeq) return null;
      if (remoteProf) {
        if (hash) setMemCache(hash, remoteProf);
        try { onStage?.(remoteProf, 'cache'); } catch {}
        return remoteProf;
      }
      return null;
    }

    const hash = getTrackHash(track);
    const key = getTrackCacheKey(track);
    const dur = Number(track.duration) || 0;
    const subsong = extractSubsong(track);
    const isCue = isCuePath(track.path);

    // 0. Instant hit from RAM or persistent disk cache!
    let profile = await loadCachedProfile(track);
    if (seq !== activeAnalyzeSeq) return null;

    if (profile && (profile.rms || profile.spec)) {
      try { onStage?.(profile, 'cache'); } catch {}
      if (profile.spec || profile.specUnsupported || dur > MAX_PCM_DURATION_SEC) {
        return profile;
      }
    }

    if (!profile) {
      profile = {
        v: CACHE_VERSION,
        hash,
        key,
        duration: dur,
        rmsMethod: 'rms',
        rms: null,
        waveform: null,
        dynRange: 0,
        spec: null,
        specUnsupported: false,
        decodeSource: '',
        chorusDecision: null,
        fromCache: false,
      };
    }

    const ctrl = new AbortController();
    activeAbortCtrl = ctrl;

    // 1. Tier 1: Fast 480-point RMS waveform via host (subsong encoded ONLY via `path|subsong:N`, NEVER as JSON param!)
    if (!profile.rms && global.fb?.audio?.generateFullWaveform && !(dur > MAX_PCM_DURATION_SEC)) {
      try {
        const subHandle = buildSubsongHandle(track.path, subsong);
        const nativeHandle = buildSubsongHandle(stripFileProto(track.path), subsong);
        const bareNative = stripFileProto(track.path);
        const isDsd = isDsdTrack(track);

        const wfCandidates = [subHandle];
        if (nativeHandle && nativeHandle !== subHandle) wfCandidates.push(nativeHandle);
        if (!isCue && subsong === 1 && bareNative && !wfCandidates.includes(bareNative)) {
          wfCandidates.push(bareNative);
        }

        let wf = null;
        let norm = null;
        let usedMethod = 'rms';

        for (const cand of wfCandidates) {
          wf = await global.fb.audio.generateFullWaveform(cand, {
            resolution: 480,
            method: 'rms',
            signal: ctrl.signal,
          }).catch(() => null);
          if (seq !== activeAnalyzeSeq || ctrl.signal.aborted) return null;
          if (wf?.status === 'ready' && Array.isArray(wf.waveform) && wf.waveform.length >= 16) {
            norm = normalizeWaveformArray(wf.waveform);
            if (norm) break;
          }
        }
        // Only try legacy peak fallback on simple non-CUE single files
        if (!norm && !isCue && subsong === 0) {
          wf = await global.fb.audio.generateFullWaveform(track.path, {
            resolution: 140,
            method: 'peak',
            signal: ctrl.signal,
          }).catch(() => null);
          if (seq !== activeAnalyzeSeq || ctrl.signal.aborted) return null;
          if (wf?.status === 'ready' && Array.isArray(wf.waveform) && wf.waveform.length >= 16) {
            norm = normalizeWaveformArray(wf.waveform);
            usedMethod = 'peak';
          }
        }

        if (norm) {
          profile.rms = norm;
          profile.waveform = Array.from(norm);
          profile.rmsMethod = usedMethod;
          profile.decodeSource = isCue ? 'wf-cue' : (isDsd ? 'wf-dsd' : 'wf-direct');
          profile.dynRange = Math.round((quantile(norm, 0.90) - quantile(norm, 0.20)) * 1000) / 1000;
          setMemCache(hash, profile);
          try { onStage?.(profile, 'rms'); } catch {}
          saveCachedProfile(track, profile).catch(() => {});
        }
      } catch {}
    }

    if (seq !== activeAnalyzeSeq || ctrl.signal.aborted) return null;

    // 2. Tier 2 (Strategy A): 11025Hz Mono PCM -> 4-band Spectral FFT + 480-pt RMS!
    // When Tier 1 failed (e.g. external .cue + tak/ape/wav), run almost immediately (90ms) so seekbar waveform appears fast!
    const canDecodePcm = typeof global.fb?.audio?.decodePcm === 'function'
      && !profile.spec
      && !profile.specUnsupported
      && !(dur > MAX_PCM_DURATION_SEC);

    if (canDecodePcm) {
      const runSpectral = async () => {
        if (seq !== activeAnalyzeSeq || ctrl.signal.aborted) return;
        let pcm = null;
        try {
          const res = await tryDecodePcmForTrack(track, ctrl);
          if (seq !== activeAnalyzeSeq || ctrl.signal.aborted) {
            if (res?.pcm?.release) { try { res.pcm.release(); } catch {} }
            return;
          }
          pcm = res?.pcm || null;
          if (pcm && typeof pcm.getChannelView === 'function') {
            const view = pcm.getChannelView(0);
            const sr = Number(pcm.sampleRate) || TARGET_SPEC_SR;
            const specRes = analyzePcmTo4Bands(view, sr, dur || Number(pcm.duration) || 0);
            if (specRes && specRes.frames >= 4) {
              profile.spec = {
                sr: specRes.sr,
                stepSec: specRes.stepSec,
                frames: specRes.frames,
                specDynRange: specRes.specDynRange,
                b0: specRes.b0,
                b1: specRes.b1,
                b2: specRes.b2,
                b3: specRes.b3,
              };
              profile.decodeSource = res.source || profile.decodeSource || 'pcm';
              profile.lastError = '';
              if (!profile.duration && specRes.duration) profile.duration = specRes.duration;
              // Populate 480-pt RMS waveform from PCM (critical for CUE+TAK/APE/WAV seekbar + loudness scoring!)
              if (!profile.rms || (profile.rmsMethod === 'peak' && specRes.pcmRms && specRes.pcmRms.length >= 64)) {
                profile.rms = specRes.pcmRms;
                profile.waveform = Array.from(specRes.pcmRms);
                profile.rmsMethod = 'rms';
                profile.dynRange = Math.round((quantile(specRes.pcmRms, 0.90) - quantile(specRes.pcmRms, 0.20)) * 1000) / 1000;
              }
              setMemCache(hash, profile);
              await saveCachedProfile(track, profile);
              if (seq === activeAnalyzeSeq && !ctrl.signal.aborted) {
                try { onStage?.(profile, 'spectral'); } catch {}
              }
            } else if (!profile.rms) {
              profile.lastError = `${res.source || 'pcm'}:EMPTY_OR_SILENT_PCM`;
              recordDecodeFailureDiag(track, profile.lastError).catch(() => {});
            }
          } else if (res?.error) {
            profile.lastError = res.error;
            if (!profile.rms) {
              recordDecodeFailureDiag(track, res.error).catch(() => {});
            }
            // Only mark specUnsupported permanently for simple single files with explicit codec-unsupported error
            if (!isCue && subsong === 0 && /UNSUPPORTED|NO_DECODER|NOT_SUPPORTED/i.test(res.error) && profile.rms) {
              profile.specUnsupported = true;
              setMemCache(hash, profile);
              saveCachedProfile(track, profile).catch(() => {});
            }
          }
        } catch (err) {
          const code = String(err?.code || err?.name || '');
          if (code && code !== 'AbortError' && code !== 'TIMEOUT' && code !== 'CANCELLED') {
            profile.lastError = `${code}:${err?.message || ''}`;
          }
        } finally {
          if (pcm && typeof pcm.release === 'function') {
            try { pcm.release(); } catch {}
          }
        }
      };

      const delay = profile.rms ? spectralDelayMs : Math.min(90, spectralDelayMs);
      if (delay > 0) {
        pendingSpectralTimer = setTimeout(() => {
          pendingSpectralTimer = null;
          runSpectral();
        }, delay);
      } else {
        await runSpectral();
      }
    }

    return profile;
  }

  function getCachedProfileSync(track) {
    const hash = getTrackHash(track);
    return hash ? (memCache.get(hash) || null) : null;
  }

  global.AudioAnalyzer = {
    CACHE_VERSION,
    CHORUS_ENGINE_VERSION,
    TARGET_SPEC_SR,
    SPEC_STEP_SEC,
    getTrackCacheKey,
    getTrackHash,
    computeLyricsFingerprint,
    decodeCueSheetBytes,
    parseCueSheetText,
    resolveCueTrackSlice,
    analyzePcmTo4Bands,
    ensureAudioProfile,
    loadCachedProfile,
    saveCachedProfile,
    saveChorusDecision,
    tryApplyCachedChorusDecision,
    getCachedProfileSync,
    cancelActiveAnalysis,
    serializeProfile,
    hydrateProfile,
  };
})(window);
