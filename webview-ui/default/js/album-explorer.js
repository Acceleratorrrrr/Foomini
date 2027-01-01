/**
 * GlassCanvas v2 — Album Explorer ("专辑探索" 书架 / 收藏夹)
 *
 * Key design principles:
 * - Groups albums STRICTLY BY VISUAL COVER IDENTITY (64-bit perceptual dHash + 4x4 RGB color
 *   signature + URL/ETag match) rather than album name, eliminating duplicate covers across
 *   multi-disc rips, compilation tags, or variant naming!
 * - Works seamlessly in BOTH Local foobar2000 mode AND Remote NAS/FoominiCast read-only mode.
 * - Pure GPU transitions: stage fade/depth zoom, tactile glass bookshelf hover elevation,
 *   and shared-element FLIP hero cover flight into & back out of the Album Detail view.
 * - Zero persistent RAF loops; persistent localStorage fingerprint cache makes repeat opens instant.
 */
(function (global) {
  const FP_CACHE_KEY = 'glasscanvas.albumExploreFp.v1';
  const PINNED_KEY = 'glasscanvas.pinnedAlbums.v1';
  const PREFS_KEY = 'glasscanvas.albumExplorePrefs.v1';
  const MAX_FP_CACHE_ENTRIES = 2600;
  const DHASH_THRESHOLD = 7;        // out of 64 bits
  const RGB_MEAN_THRESHOLD = 18;    // out of 255 per channel
  const RGB_MAX_CELL_THRESHOLD = 52;
  const HERO_FLIGHT_MS = 360;
  const HERO_RETURN_MS = 310;

  let hostApi = null;
  let isOpen = false;
  let scanSeq = 0;
  let scanning = false;
  let lastSourceSignature = '';
  let lastOpenedAt = 0;

  // Data state
  let coverAlbums = [];       // albums WITH visual cover art (deduplicated by cover!)
  let noCoverAlbums = [];     // tracks without cover art, grouped cleanly by album/folder
  let pinnedSet = new Set();  // coverId set
  let pinnedHydrated = false;
  let fpCache = new Map();    // cacheKey -> { hi, lo, rgb, accent, hasArt }
  let fpCacheDirty = false;
  let fpSaveTimer = null;

  // View state
  let viewMode = 'shelf';     // 'shelf' | 'grid'
  let activeFilter = 'all';   // 'all' | 'pinned' | 'loved' | 'hires' | 'nocover'
  let sortBy = 'tracks';      // 'tracks' | 'name' | 'artist' | 'shuffle'
  let searchQuery = '';
  let shuffleSeed = 1;
  let currentShelfCols = 6;
  let currentVisibleList = []; // flat ordered list currently rendered (for Prev/Next album flip!)
  let activeDetailAlbum = null;
  let activeDetailSourceCard = null;
  let heroFlightSeq = 0;
  let heroFlightCleanup = null;
  let stageCloseTimer = null;
  let resizeObserver = null;
  let renderPendingTimer = null;

  // Reusable tiny offscreen canvas for perceptual cover fingerprinting (zero per-image allocations)
  let fpCanvas = null;
  let fpCtx = null;

  const HEART_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
  const PLAY_SVG = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5v14l12-7z"/></svg>';
  const STAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function prefersReducedMotion() {
    try { return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch { return false; }
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}小时${m}分`;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function fmtTotalDur(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h} 小时 ${m} 分钟`;
    return `${Math.max(1, m)} 分钟`;
  }

  function stripPathProto(p) {
    return String(p || '').replace(/^file:\/+/i, '').replace(/\|subsong:\d+$/i, '').trim();
  }

  function getDirOfPath(p) {
    const clean = stripPathProto(p).replace(/\//g, '\\');
    const idx = clean.lastIndexOf('\\');
    return idx > 0 ? clean.slice(0, idx) : '';
  }

  function getFolderNameOfPath(p) {
    const dir = getDirOfPath(p);
    if (!dir) return '';
    const parts = dir.split('\\').filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  function isDsdTrack(t) {
    if (!t) return false;
    if (t.isDsd) return true;
    const codec = String(t.codec || '').toUpperCase();
    const sr = Number(t.sampleRate) || 0;
    if (codec.includes('DSD') || codec.includes('DST') || codec.includes('SACD') || sr >= 2000000) return true;
    return /\.(dsf|dff|wsd|dst|iso)(?:\|subsong:\d+)?$/i.test(String(t.path || ''));
  }

  function isHiResTrack(t) {
    if (!t) return false;
    if (t.isHiRes || isDsdTrack(t)) return true;
    const sr = Number(t.sampleRate) || 0;
    const bd = Number(t.bitDepth || t.bitsPerSample || t.bitspersample) || 0;
    return sr >= 48000 && bd >= 24;
  }

  function isTrackCurrentlyPlaying(tr) {
    const cur = hostApi?.getCurrentTrack?.();
    if (!cur || !tr) return false;
    if (cur._remoteId && tr._remoteId) return cur._remoteId === tr._remoteId;
    if (cur.path && tr.path) {
      return cur.path === tr.path && (Number(cur.subsong) || 0) === (Number(tr.subsong) || 0);
    }
    return false;
  }

  // ==================== Persistence (Pinned Albums, View Prefs, Fingerprint Cache) ====================
  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p.viewMode === 'shelf' || p.viewMode === 'grid') viewMode = p.viewMode;
      if (['tracks', 'name', 'artist', 'shuffle'].includes(p.sortBy)) sortBy = p.sortBy;
    } catch {}
  }

  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ viewMode, sortBy })); } catch {}
  }

  function loadPinnedLocal() {
    try {
      const raw = localStorage.getItem(PINNED_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) pinnedSet = new Set(arr.map(String));
      }
    } catch {}
  }

  async function hydratePinned() {
    if (pinnedHydrated) return;
    loadPinnedLocal();
    if (hostApi?.getHostAvailable?.() && global.fb?.config?.get) {
      try {
        const r = await global.fb.config.get(PINNED_KEY);
        if (r?.found && Array.isArray(r.value)) {
          pinnedSet = new Set(r.value.map(String));
          try { localStorage.setItem(PINNED_KEY, JSON.stringify(Array.from(pinnedSet))); } catch {}
        }
      } catch {}
    }
    pinnedHydrated = true;
  }

  function persistPinned() {
    const arr = Array.from(pinnedSet);
    try { localStorage.setItem(PINNED_KEY, JSON.stringify(arr)); } catch {}
    if (hostApi?.getHostAvailable?.() && global.fb?.config?.set) {
      global.fb.config.set(PINNED_KEY, arr).catch(() => {});
    }
  }

  function togglePinAlbum(album) {
    if (!album) return false;
    const id = album.coverId;
    const next = !pinnedSet.has(id);
    if (next) pinnedSet.add(id);
    else pinnedSet.delete(id);
    persistPinned();
    hostApi?.toast?.(next ? `★ 已将「${album.title}」加入专辑收藏架` : `已从专辑收藏架移除「${album.title}」`, 1500);
    renderBookshelf();
    if (activeDetailAlbum && activeDetailAlbum.coverId === id) {
      syncDetailPinButton();
    }
    return next;
  }

  function loadFpCache() {
    if (fpCache.size > 0) return;
    try {
      const raw = localStorage.getItem(FP_CACHE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          if (v && typeof v === 'object') fpCache.set(k, v);
        }
      }
    } catch {}
  }

  function flushFpCacheNow() {
    if (fpSaveTimer) { clearTimeout(fpSaveTimer); fpSaveTimer = null; }
    if (!fpCacheDirty) return;
    fpCacheDirty = false;
    try {
      // Keep most recent MAX_FP_CACHE_ENTRIES compactly
      while (fpCache.size > MAX_FP_CACHE_ENTRIES) {
        const first = fpCache.keys().next().value;
        if (first === undefined) break;
        fpCache.delete(first);
      }
      const out = {};
      for (const [k, v] of fpCache.entries()) out[k] = v;
      localStorage.setItem(FP_CACHE_KEY, JSON.stringify(out));
    } catch {}
  }

  function scheduleSaveFpCache() {
    fpCacheDirty = true;
    if (fpSaveTimer) return;
    fpSaveTimer = setTimeout(() => {
      fpSaveTimer = null;
      flushFpCacheNow();
    }, 1200);
  }

  // ==================== Perceptual Visual Cover Fingerprinting (64-bit dHash + 4x4 RGB) ====================
  function ensureFpCanvas() {
    if (!fpCanvas) {
      fpCanvas = document.createElement('canvas');
      fpCanvas.width = 16;
      fpCanvas.height = 16;
      fpCtx = fpCanvas.getContext('2d', { willReadFrequently: true });
    }
    return fpCtx;
  }

  function popcount32(x) {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }

  function hamming64(a, b) {
    return popcount32((a.hi ^ b.hi) >>> 0) + popcount32((a.lo ^ b.lo) >>> 0);
  }

  function rgbSignatureDiff(rgbA, rgbB) {
    if (!Array.isArray(rgbA) || !Array.isArray(rgbB) || rgbA.length !== 48 || rgbB.length !== 48) {
      return { mean: 999, maxCell: 999 };
    }
    let total = 0;
    let maxCell = 0;
    for (let c = 0; c < 16; c++) {
      const i = c * 3;
      const dr = Math.abs(rgbA[i] - rgbB[i]);
      const dg = Math.abs(rgbA[i + 1] - rgbB[i + 1]);
      const db = Math.abs(rgbA[i + 2] - rgbB[i + 2]);
      const cellAvg = (dr + dg + db) / 3;
      if (cellAvg > maxCell) maxCell = cellAvg;
      total += dr + dg + db;
    }
    return { mean: total / 48, maxCell };
  }

  function fingerprintFromImageElement(img) {
    const ctx = ensureFpCanvas();
    if (!ctx) return null;
    try {
      ctx.clearRect(0, 0, 16, 16);
      ctx.drawImage(img, 0, 0, 16, 16);
      const px = ctx.getImageData(0, 0, 16, 16).data;

      // 1. 9x8 grayscale grid sampled evenly from 16x16 -> 64-bit horizontal dHash
      const lum = new Float32Array(72); // 9 cols x 8 rows
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(15, Math.floor((y + 0.5) * 2));
        for (let x = 0; x < 9; x++) {
          const sx = Math.min(15, Math.floor((x / 8) * 15));
          const off = (sy * 16 + sx) * 4;
          lum[y * 9 + x] = 0.299 * px[off] + 0.587 * px[off + 1] + 0.114 * px[off + 2];
        }
      }
      let hi = 0;
      let lo = 0;
      let bitIdx = 0;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const bit = lum[y * 9 + x] > lum[y * 9 + x + 1] ? 1 : 0;
          if (bit) {
            if (bitIdx < 32) hi = (hi | (1 << bitIdx)) >>> 0;
            else lo = (lo | (1 << (bitIdx - 32))) >>> 0;
          }
          bitIdx++;
        }
      }

      // 2. 4x4 block-averaged RGB signature (48 ints) + dominant saturated accent RGB
      const rgb = new Array(48);
      let bestScore = -1;
      let accR = 120, accG = 168, accB = 255;
      for (let by = 0; by < 4; by++) {
        for (let bx = 0; bx < 4; bx++) {
          let sr = 0, sg = 0, sb = 0;
          for (let dy = 0; dy < 4; dy++) {
            for (let dx = 0; dx < 4; dx++) {
              const off = ((by * 4 + dy) * 16 + (bx * 4 + dx)) * 4;
              sr += px[off];
              sg += px[off + 1];
              sb += px[off + 2];
            }
          }
          const r = Math.round(sr / 16);
          const g = Math.round(sg / 16);
          const b = Math.round(sb / 16);
          const ci = (by * 4 + bx) * 3;
          rgb[ci] = r;
          rgb[ci + 1] = g;
          rgb[ci + 2] = b;

          const mx = Math.max(r, g, b);
          const mn = Math.min(r, g, b);
          const chroma = (mx - mn) / 255;
          const luma = (mx + mn) / 510;
          const score = chroma * 1.6 + (1 - Math.abs(luma - 0.52)) * 0.45;
          if (chroma >= 0.14 && luma >= 0.16 && luma <= 0.88 && score > bestScore) {
            bestScore = score;
            accR = r; accG = g; accB = b;
          }
        }
      }

      // Gentle luminance floor so dark covers still have a legible accent glow
      const maxC = Math.max(accR, accG, accB, 1);
      if (maxC < 150) {
        const boost = 155 / maxC;
        accR = Math.min(255, Math.round(accR * boost));
        accG = Math.min(255, Math.round(accG * boost));
        accB = Math.min(255, Math.round(accB * boost));
      }

      return { hi, lo, rgb, accent: [accR, accG, accB], hasArt: true };
    } catch {
      return null;
    }
  }

  function loadImageAndFingerprint(url, timeoutMs = 4500) {
    return new Promise((resolve) => {
      if (!url) { resolve(null); return; }
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      const img = new Image();
      if (!url.startsWith('data:')) img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => {
        const fp = fingerprintFromImageElement(img);
        done(fp || { urlFallback: url, accent: [120, 168, 255], hasArt: true });
      };
      img.onerror = () => done(null);
      img.src = url;
    });
  }

  function formatCoverIdFromFp(fp, fallbackKey) {
    if (fp && typeof fp.hi === 'number' && typeof fp.lo === 'number') {
      const hHex = fp.hi.toString(16).padStart(8, '0');
      const lHex = fp.lo.toString(16).padStart(8, '0');
      // Mix coarse color bucket into ID so pinned IDs remain super stable & collision-free
      const cBucket = Array.isArray(fp.rgb)
        ? ((fp.rgb[15] >> 5) << 6 | (fp.rgb[16] >> 5) << 3 | (fp.rgb[17] >> 5)).toString(16)
        : '0';
      return `fp:${hHex}${lHex}:${cBucket}`;
    }
    return `url:${fallbackKey}`;
  }

  // ==================== Title / Artist Normalization for Cover-Merged Groups ====================
  function cleanDiscSuffix(name) {
    return String(name || '')
      .replace(/\s*[\(\[（【]?\s*(?:disc|disk|cd)\s*\d+\s*[\)\]）】]?\s*$/i, '')
      .replace(/\s*[-–—·]\s*(?:disc|disk|cd)\s*\d+\s*$/i, '')
      .trim();
  }

  function pickPrimaryAlbumTitle(tracks, repPath) {
    const rawCounts = new Map();
    const baseCounts = new Map();
    const distinctRaw = new Set();

    for (const t of tracks) {
      const raw = String(t.album || '').trim();
      if (!raw) continue;
      distinctRaw.add(raw);
      rawCounts.set(raw, (rawCounts.get(raw) || 0) + 1);
      const base = cleanDiscSuffix(raw);
      if (base) baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
    }

    if (distinctRaw.size === 0) {
      // Single track with no album tag -> use track title or folder name
      if (tracks.length === 1 && tracks[0].title) return { title: tracks[0].title, mergedNames: [] };
      const folder = getFolderNameOfPath(repPath);
      return { title: folder || tracks[0]?.title || '未命名专辑', mergedNames: [] };
    }

    if (distinctRaw.size === 1) {
      return { title: Array.from(distinctRaw)[0], mergedNames: Array.from(distinctRaw) };
    }

    // Multiple album names share this exact cover!
    // If stripping "Disc 1 / Disc 2 / CD1" unifies >= 70% of tracks, prefer the clean unified title!
    let topBase = '';
    let topBaseCnt = 0;
    for (const [b, c] of baseCounts.entries()) {
      if (c > topBaseCnt || (c === topBaseCnt && b.length < topBase.length)) {
        topBase = b;
        topBaseCnt = c;
      }
    }
    const taggedTotal = Array.from(rawCounts.values()).reduce((a, b) => a + b, 0);
    if (topBase && topBaseCnt >= taggedTotal * 0.65) {
      return { title: topBase, mergedNames: Array.from(distinctRaw) };
    }

    // Otherwise pick the most frequent album name (prefer concise canonical name on tie)
    let topRaw = '';
    let topRawCnt = 0;
    for (const [r, c] of rawCounts.entries()) {
      if (c > topRawCnt || (c === topRawCnt && r.length < topRaw.length)) {
        topRaw = r;
        topRawCnt = c;
      }
    }
    return { title: topRaw, mergedNames: Array.from(distinctRaw) };
  }

  function pickPrimaryArtist(tracks) {
    const counts = new Map();
    for (const t of tracks) {
      const a = String(t.albumArtist || t.artist || '').trim();
      if (!a) continue;
      counts.set(a, (counts.get(a) || 0) + 1);
    }
    if (!counts.size) return '未知艺术家';
    const ranked = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    if (ranked.length >= 4 && ranked[0][1] < tracks.length * 0.45) {
      return `群星 · ${ranked[0][0]} 等`;
    }
    return ranked[0][0];
  }

  function sortAlbumTracks(tracks) {
    return tracks.slice().sort((a, b) => {
      const albA = String(a.album || '').toLowerCase();
      const albB = String(b.album || '').toLowerCase();
      if (albA !== albB) return albA.localeCompare(albB, 'zh-Hans-CN', { numeric: true });
      const dA = Number(a.discNumber) || 0;
      const dB = Number(b.discNumber) || 0;
      if (dA !== dB) return dA - dB;
      const tA = Number(a.trackNumber) || Number(a.subsong) || 0;
      const tB = Number(b.trackNumber) || Number(b.subsong) || 0;
      if (tA !== tB) return tA - tB;
      return String(a.title || a.path || '').localeCompare(String(b.title || b.path || ''), 'zh-Hans-CN', { numeric: true });
    });
  }

  function finalizeAlbumCluster(cluster) {
    const tracks = sortAlbumTracks(cluster.tracks);
    const { title, mergedNames } = pickPrimaryAlbumTitle(tracks, cluster.repPath);
    const artist = pickPrimaryArtist(tracks);
    let totalDuration = 0;
    let hasHiRes = false;
    let hasDsd = false;
    let lovedCount = 0;
    let maxSr = 0;
    let maxBd = 0;
    const years = new Set();

    for (const t of tracks) {
      totalDuration += Number(t.duration) || 0;
      if (isDsdTrack(t)) hasDsd = true;
      if (isHiResTrack(t)) hasHiRes = true;
      if (global.FavoritesStore?.isLoved?.(t)) lovedCount++;
      const sr = Number(t.sampleRate) || 0;
      const bd = Number(t.bitDepth || t.bitsPerSample) || 0;
      if (sr > maxSr) maxSr = sr;
      if (bd > maxBd) maxBd = bd;
      const yr = String(t.date || t.year || '').match(/\b(19|20)\d{2}\b/)?.[0];
      if (yr) years.add(yr);
    }

    const searchBlob = [
      title,
      artist,
      ...mergedNames,
      ...tracks.slice(0, 60).map((t) => `${t.title || ''} ${t.artist || ''}`),
    ].join(' ').toLowerCase();

    return {
      coverId: cluster.coverId,
      coverUrl: cluster.coverUrl || '',
      hasArt: !!cluster.hasArt,
      fp: cluster.fp || null,
      accent: cluster.accent || [120, 168, 255],
      title,
      artist,
      mergedNames,
      tracks,
      trackCount: tracks.length,
      totalDuration,
      hasHiRes,
      hasDsd,
      lovedCount,
      maxSr,
      maxBd,
      year: years.size === 1 ? Array.from(years)[0] : (years.size > 1 ? Array.from(years).sort()[0] : ''),
      searchBlob,
      repPath: cluster.repPath,
    };
  }

  // ==================== Track Collection + Pre-Bucketing + Progressive Cover Clustering ====================
  async function collectAllAudioTracks() {
    if (hostApi?.getAllExplorerTracks) {
      const list = await hostApi.getAllExplorerTracks();
      if (Array.isArray(list)) return list;
    }
    return [];
  }

  function buildPreBuckets(tracks) {
    const map = new Map();
    for (const tr of tracks) {
      if (!tr || !tr.path) continue;
      const cleanPath = stripPathProto(tr.path).toLowerCase();
      const sub = Number(tr.subsong) || 0;
      const isCue = /\.cue$/i.test(cleanPath) || sub > 0;
      const dir = getDirOfPath(tr.path).toLowerCase();
      const alb = String(tr.album || '').trim().toLowerCase();

      let key;
      if (tr._remoteId && tr._remoteCoverUrl && alb) {
        key = `rem::${alb}::${String(tr.albumArtist || tr.artist || '').trim().toLowerCase()}`;
      } else if (isCue && /\.cue$/i.test(cleanPath)) {
        // All subsongs in one .cue sheet share the exact same cover
        key = `cue::${cleanPath}`;
      } else if (alb && dir) {
        // Tracks sharing both folder AND non-empty album tag share cover representative
        key = `diralb::${dir}::${alb}`;
      } else {
        // Flat singles / untagged files keep individual cover inspection!
        key = `path::${cleanPath}#${sub}`;
      }

      let bucket = map.get(key);
      if (!bucket) {
        bucket = {
          key,
          repTrack: tr,
          repPath: tr.path,
          coverUrl: tr._remoteCoverUrl || '',
          tracks: [],
        };
        map.set(key, bucket);
      }
      bucket.tracks.push(tr);
    }
    return Array.from(map.values());
  }

  function mergeBucketsIntoCoverAlbums(buckets) {
    const clusters = []; // { coverId, coverUrl, hasArt, fp, accent, repPath, tracks }
    const urlToCluster = new Map();
    const noCoverMap = new Map();

    for (const b of buckets) {
      if (!b.coverUrl || !b.fp || !b.fp.hasArt) {
        // Group coverless tracks neatly by album or folder name
        const albKey = String(b.repTrack?.album || getFolderNameOfPath(b.repPath) || '未分类曲目').trim().toLowerCase();
        let nc = noCoverMap.get(albKey);
        if (!nc) {
          nc = {
            coverId: `nocover:${albKey}`,
            coverUrl: '',
            hasArt: false,
            fp: null,
            accent: [120, 145, 190],
            repPath: b.repPath,
            tracks: [],
          };
          noCoverMap.set(albKey, nc);
        }
        nc.tracks.push(...b.tracks);
        continue;
      }

      // 1. Exact URL hit (instant O(1))
      let matched = urlToCluster.get(b.coverUrl) || null;

      // 2. Perceptual visual cover match (64-bit dHash + 4x4 RGB color signature!)
      if (!matched && typeof b.fp.hi === 'number') {
        let bestDist = Infinity;
        for (let i = 0; i < clusters.length; i++) {
          const cl = clusters[i];
          if (!cl.fp || typeof cl.fp.hi !== 'number') continue;
          const d = hamming64(b.fp, cl.fp);
          if (d > DHASH_THRESHOLD) continue;
          const col = rgbSignatureDiff(b.fp.rgb, cl.fp.rgb);
          if (col.mean <= RGB_MEAN_THRESHOLD && col.maxCell <= RGB_MAX_CELL_THRESHOLD) {
            const combined = d * 3 + col.mean;
            if (combined < bestDist) {
              bestDist = combined;
              matched = cl;
            }
          }
        }
      }

      if (matched) {
        matched.tracks.push(...b.tracks);
        urlToCluster.set(b.coverUrl, matched);
      } else {
        const cl = {
          coverId: formatCoverIdFromFp(b.fp, b.coverUrl),
          coverUrl: b.coverUrl,
          hasArt: true,
          fp: b.fp,
          accent: b.fp.accent || [120, 168, 255],
          repPath: b.repPath,
          tracks: b.tracks.slice(),
        };
        clusters.push(cl);
        urlToCluster.set(b.coverUrl, cl);
      }
    }

    return {
      withCover: clusters.map(finalizeAlbumCluster),
      withoutCover: Array.from(noCoverMap.values()).map(finalizeAlbumCluster),
    };
  }

  async function resolveBucketArtworkUrls(buckets, seq) {
    const isRemote = !!hostApi?.isRemoteActive?.();
    if (isRemote) return; // Remote tracks already carry `_remoteCoverUrl`
    if (!hostApi?.getHostAvailable?.() || !global.fb?.artwork) return;

    const need = buckets.filter((b) => !b.coverUrl && b.repPath);
    if (!need.length) return;

    const CHUNK = 80;
    for (let i = 0; i < need.length; i += CHUNK) {
      if (seq !== scanSeq) return;
      const slice = need.slice(i, i + CHUNK);
      try {
        if (typeof global.fb.artwork.getFb2kUrlByPathBatch === 'function') {
          const res = await global.fb.artwork.getFb2kUrlByPathBatch(
            slice.map((b) => b.repPath),
            { type: 'front', maxSize: 320 }
          );
          const rows = (res && res.success !== false && Array.isArray(res.artworks)) ? res.artworks : [];
          for (let k = 0; k < slice.length; k++) {
            const row = rows[k];
            if (row && row.available && row.dataUrl) {
              slice[k].coverUrl = row.dataUrl;
            }
          }
        } else if (typeof global.fb.artwork.getFb2kUrlByPath === 'function') {
          await Promise.all(slice.map(async (b) => {
            const r = await global.fb.artwork.getFb2kUrlByPath(b.repPath, 'front', { maxSize: 320 }).catch(() => null);
            if (r?.available && r.dataUrl) b.coverUrl = r.dataUrl;
          }));
        }
      } catch {}
    }
  }

  function updateScanProgress(done, total, label = '') {
    const bar = document.getElementById('ax-progress-wrap');
    const fill = document.getElementById('ax-progress-fill');
    const txt = document.getElementById('ax-progress-text');
    if (!bar) return;
    if (!total || done >= total) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const pct = Math.max(4, Math.min(100, Math.round((done / total) * 100)));
    if (fill) fill.style.transform = `scaleX(${(pct / 100).toFixed(3)})`;
    if (txt) txt.textContent = label || `按封面归类中 ${done} / ${total}`;
  }

  async function scanAndBuildAlbums({ force = false } = {}) {
    loadFpCache();
    await hydratePinned();

    const seq = ++scanSeq;
    const isRemote = !!hostApi?.isRemoteActive?.();
    const remoteBase = isRemote ? (global.FoominiRemote?.getStatus?.()?.baseUrl || 'remote') : 'local';
    const rawTracks = await collectAllAudioTracks();
    if (seq !== scanSeq) return;

    const sig = `${remoteBase}::${rawTracks.length}::${rawTracks[0]?.path || ''}::${rawTracks[rawTracks.length - 1]?.path || ''}`;
    if (!force && sig === lastSourceSignature && (coverAlbums.length > 0 || noCoverAlbums.length > 0)) {
      refreshLovedCountsOnly();
      renderBookshelf();
      return;
    }

    scanning = true;
    lastSourceSignature = sig;
    const body = document.getElementById('ax-scroll');
    if (body && !coverAlbums.length && !noCoverAlbums.length) {
      body.innerHTML = '<div class="ax-empty"><div class="ax-spinner"></div><div>正在扫描曲库并按专辑封面归类…</div></div>';
    }

    const buckets = buildPreBuckets(rawTracks);
    updateScanProgress(1, Math.max(2, buckets.length), `正在读取 ${buckets.length} 组封面…`);
    await resolveBucketArtworkUrls(buckets, seq);
    if (seq !== scanSeq) return;

    // Fingerprint each bucket with bounded concurrency (8 workers) + instant cache hits!
    const toDecode = [];
    for (const b of buckets) {
      if (!b.coverUrl) {
        b.fp = { hasArt: false };
        continue;
      }
      const cacheKey = b.repTrack?._remoteId
        ? `rem:${b.coverUrl}`
        : `loc:${stripPathProto(b.repPath).toLowerCase()}`;
      b._fpCacheKey = cacheKey;
      const hit = fpCache.get(cacheKey);
      if (hit && hit.hasArt && typeof hit.hi === 'number') {
        b.fp = hit;
      } else {
        toDecode.push(b);
      }
    }

    let completed = buckets.length - toDecode.length;
    const total = buckets.length;
    let lastProgressiveRender = performance.now();

    const commitClusters = () => {
      const merged = mergeBucketsIntoCoverAlbums(buckets);
      coverAlbums = merged.withCover;
      noCoverAlbums = merged.withoutCover;
      renderBookshelf({ animateNew: false });
    };

    // If most covers were already cached, render immediately in <15ms!
    if (completed > 0) {
      commitClusters();
    }

    if (toDecode.length > 0) {
      updateScanProgress(completed, total, `按封面视觉去重 ${completed} / ${total}`);
      let cursor = 0;
      const CONCURRENCY = 8;

      const worker = async () => {
        while (cursor < toDecode.length && seq === scanSeq) {
          const idx = cursor++;
          const b = toDecode[idx];
          // Use compact 96px thumbnail for fingerprinting when fb2k:// supports maxSize
          const fpUrl = (global.fb?.artwork?.withMaxSize && b.coverUrl.includes('fb2k'))
            ? b.coverUrl.replace(/([?&])maxSize=\d+/i, '$1maxSize=96')
            : b.coverUrl;
          const fp = await loadImageAndFingerprint(fpUrl);
          if (seq !== scanSeq) return;
          if (fp && fp.hasArt) {
            b.fp = fp;
            if (b._fpCacheKey && typeof fp.hi === 'number') {
              fpCache.set(b._fpCacheKey, fp);
              scheduleSaveFpCache();
            }
          } else {
            b.fp = { hasArt: false };
          }
          completed++;
          const now = performance.now();
          if (now - lastProgressiveRender > 260) {
            lastProgressiveRender = now;
            updateScanProgress(completed, total, `按封面视觉去重 ${completed} / ${total}`);
            commitClusters();
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toDecode.length) }, worker));
      if (seq !== scanSeq) return;
    }

    scanning = false;
    flushFpCacheNow();
    updateScanProgress(total, total);
    const merged = mergeBucketsIntoCoverAlbums(buckets);
    coverAlbums = merged.withCover;
    noCoverAlbums = merged.withoutCover;
    renderBookshelf({ animateNew: true });
  }

  function refreshLovedCountsOnly() {
    const updateList = (arr) => {
      for (const al of arr) {
        let cnt = 0;
        for (const t of al.tracks) {
          if (global.FavoritesStore?.isLoved?.(t)) cnt++;
        }
        al.lovedCount = cnt;
      }
    };
    updateList(coverAlbums);
    updateList(noCoverAlbums);
  }

  // ==================== Filtering, Sorting & Responsive Shelf Layout ====================
  function seededHash(str, seed) {
    let h = (2166136261 ^ seed) >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function getFilteredAndSortedAlbums() {
    const q = searchQuery.trim().toLowerCase();
    let pool = activeFilter === 'nocover' ? noCoverAlbums.slice() : coverAlbums.slice();

    if (activeFilter === 'pinned') {
      pool = pool.filter((a) => pinnedSet.has(a.coverId));
    } else if (activeFilter === 'loved') {
      pool = pool.filter((a) => a.lovedCount > 0);
    } else if (activeFilter === 'hires') {
      pool = pool.filter((a) => a.hasHiRes || a.hasDsd);
    }

    if (q) {
      pool = pool.filter((a) => a.searchBlob.includes(q));
    }

    if (sortBy === 'tracks') {
      pool.sort((a, b) => (b.trackCount - a.trackCount) || a.title.localeCompare(b.title, 'zh-Hans-CN'));
    } else if (sortBy === 'name') {
      pool.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN', { numeric: true }));
    } else if (sortBy === 'artist') {
      pool.sort((a, b) => a.artist.localeCompare(b.artist, 'zh-Hans-CN') || a.title.localeCompare(b.title, 'zh-Hans-CN'));
    } else if (sortBy === 'shuffle') {
      pool.sort((a, b) => seededHash(a.coverId, shuffleSeed) - seededHash(b.coverId, shuffleSeed));
    }

    return pool;
  }

  function computeShelfCols(containerWidth) {
    const w = Math.max(360, containerWidth || window.innerWidth || 1280);
    const slotW = viewMode === 'shelf' ? 196 : 210;
    return Math.max(2, Math.min(8, Math.floor((w - 48) / slotW)));
  }

  function buildAlbumCardEl(album, colIdx, animateNew) {
    const isPinned = pinnedSet.has(album.coverId);
    const isPlaying = album.tracks.some(isTrackCurrentlyPlaying);
    const [r, g, b] = album.accent || [120, 168, 255];

    const card = document.createElement('div');
    card.className = `ax-card${isPlaying ? ' is-playing' : ''}${isPinned ? ' is-pinned' : ''}${animateNew ? ' ax-enter' : ''}`;
    card.dataset.coverId = album.coverId;
    card.style.setProperty('--ax-r', String(r));
    card.style.setProperty('--ax-g', String(g));
    card.style.setProperty('--ax-b', String(b));
    if (animateNew) {
      card.style.setProperty('--ax-stagger', `${Math.min(colIdx, 7) * 26}ms`);
    }

    const specBadge = album.hasDsd
      ? '<span class="ax-spec-pill dsd">DSD</span>'
      : (album.hasHiRes ? '<span class="ax-spec-pill hires">Hi-Res</span>' : '');
    const mergedBadge = album.mergedNames.length > 1
      ? `<span class="ax-merged-pill" title="已按相同封面自动合并 ${album.mergedNames.length} 个子专辑/光盘">${album.mergedNames.length} 辑合一</span>`
      : '';

    card.innerHTML = `
      <div class="ax-sleeve">
        <div class="ax-cover-wrap">
          ${album.coverUrl
            ? `<img class="ax-cover-img" loading="lazy" decoding="async" src="${esc(album.coverUrl)}" alt="" />`
            : `<div class="ax-cover-fallback"><span>♪</span></div>`}
          <div class="ax-sleeve-gloss" aria-hidden="true"></div>
          <div class="ax-corner-top">
            ${specBadge}
            ${mergedBadge}
          </div>
          ${isPlaying ? '<div class="ax-eq-pill" title="正在播放"><i></i><i></i><i></i></div>' : ''}
          <button class="ax-pin-btn${isPinned ? ' active' : ''}" type="button" title="${isPinned ? '移出收藏夹书架' : '收藏到置顶书架'}" aria-label="收藏专辑">${STAR_SVG}</button>
          <button class="ax-quick-play" type="button" title="直接播放整张专辑" aria-label="播放专辑">${PLAY_SVG}</button>
        </div>
        <div class="ax-contact-shadow" aria-hidden="true"></div>
      </div>
      <div class="ax-card-meta">
        <div class="ax-card-title" title="${esc(album.title)}">${esc(album.title)}</div>
        <div class="ax-card-sub">
          <span class="ax-card-artist" title="${esc(album.artist)}">${esc(album.artist)}</span>
          <span class="ax-card-count">${album.trackCount}首${album.lovedCount > 0 ? ' · ♥' : ''}</span>
        </div>
      </div>
    `;

    const img = card.querySelector('.ax-cover-img');
    if (img) {
      img.addEventListener('error', () => {
        const wrap = card.querySelector('.ax-cover-wrap');
        if (wrap) img.replaceWith(Object.assign(document.createElement('div'), { className: 'ax-cover-fallback', innerHTML: '<span>♪</span>' }));
      });
    }

    card.querySelector('.ax-pin-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePinAlbum(album);
    });
    card.querySelector('.ax-quick-play')?.addEventListener('click', (e) => {
      e.stopPropagation();
      playAlbumTracks(album, 0, false);
    });
    card.addEventListener('click', () => {
      openAlbumDetail(album, card);
    });

    return card;
  }

  function renderShelfSection(container, headingText, badgeText, albums, cols, animateNew, isPinnedSection = false) {
    if (!albums.length) return;
    const sec = document.createElement('section');
    sec.className = `ax-section${isPinnedSection ? ' ax-section-pinned' : ''}`;

    if (headingText) {
      const head = document.createElement('div');
      head.className = 'ax-section-head';
      head.innerHTML = `<span class="ax-section-title">${esc(headingText)}</span><span class="ax-section-count">${esc(badgeText)}</span>`;
      sec.appendChild(head);
    }

    if (viewMode === 'shelf') {
      for (let i = 0; i < albums.length; i += cols) {
        const slice = albums.slice(i, i + cols);
        const row = document.createElement('div');
        row.className = 'ax-shelf-row';

        const cardsRow = document.createElement('div');
        cardsRow.className = 'ax-shelf-cards';
        cardsRow.style.setProperty('--ax-cols', String(cols));
        slice.forEach((al, ci) => {
          cardsRow.appendChild(buildAlbumCardEl(al, ci, animateNew && i < cols * 3));
        });

        const plank = document.createElement('div');
        plank.className = 'ax-shelf-plank';
        plank.setAttribute('aria-hidden', 'true');

        row.appendChild(cardsRow);
        row.appendChild(plank);
        sec.appendChild(row);
      }
    } else {
      const grid = document.createElement('div');
      grid.className = 'ax-grid';
      grid.style.setProperty('--ax-cols', String(cols));
      albums.forEach((al, idx) => {
        grid.appendChild(buildAlbumCardEl(al, idx % cols, animateNew && idx < cols * 3));
      });
      sec.appendChild(grid);
    }

    container.appendChild(sec);
  }

  function updateToolbarMeta() {
    const statEl = document.getElementById('ax-stats-pill');
    if (statEl) {
      const totalTracks = coverAlbums.reduce((s, a) => s + a.trackCount, 0) + noCoverAlbums.reduce((s, a) => s + a.trackCount, 0);
      const srcTag = hostApi?.isRemoteActive?.() ? '远程库 · ' : '';
      statEl.textContent = `${srcTag}${coverAlbums.length} 张封面专辑 · ${totalTracks} 首`;
    }

    // Update filter pills & counts
    const pinnedCnt = coverAlbums.filter((a) => pinnedSet.has(a.coverId)).length;
    const lovedCnt = coverAlbums.filter((a) => a.lovedCount > 0).length;
    const hiresCnt = coverAlbums.filter((a) => a.hasHiRes || a.hasDsd).length;
    const ncCnt = noCoverAlbums.length;

    const pillLabels = {
      all: `全部 (${coverAlbums.length})`,
      pinned: `★ 收藏夹${pinnedCnt ? ` (${pinnedCnt})` : ''}`,
      loved: `♥ 含红心${lovedCnt ? ` (${lovedCnt})` : ''}`,
      hires: `Hi-Res${hiresCnt ? ` (${hiresCnt})` : ''}`,
      nocover: `无封面${ncCnt ? ` (${ncCnt})` : ''}`,
    };
    document.querySelectorAll('#ax-filter-pills [data-ax-filter]').forEach((btn) => {
      const f = btn.dataset.axFilter;
      btn.classList.toggle('active', f === activeFilter);
      if (pillLabels[f]) btn.textContent = pillLabels[f];
      if (f === 'nocover') btn.classList.toggle('hidden', ncCnt === 0 && activeFilter !== 'nocover');
    });

    document.querySelectorAll('#ax-view-toggle [data-ax-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.axView === viewMode);
    });
    const sortSel = document.getElementById('ax-sort-select');
    if (sortSel && sortSel.value !== sortBy) sortSel.value = sortBy;
  }

  function renderBookshelf({ animateNew = false } = {}) {
    if (!isOpen) return;
    const scroll = document.getElementById('ax-scroll');
    if (!scroll) return;
    updateToolbarMeta();

    const cols = computeShelfCols(scroll.clientWidth);
    currentShelfCols = cols;
    const filtered = getFilteredAndSortedAlbums();
    currentVisibleList = filtered;

    scroll.innerHTML = '';
    if (!filtered.length) {
      if (scanning) {
        scroll.innerHTML = '<div class="ax-empty"><div class="ax-spinner"></div><div>正在扫描曲库并按专辑封面归类…</div></div>';
        return;
      }
      const msg = searchQuery.trim()
        ? `没有找到包含「${esc(searchQuery.trim())}」的专辑或曲目`
        : (activeFilter === 'pinned'
          ? '收藏夹书架还是空的 —— 悬停任意专辑封面点击右上角 ★ 即可加入收藏架'
          : (activeFilter === 'loved'
            ? '暂无包含红心曲目的封面专辑'
            : '当前曲库暂无可展示的封面专辑'));
      scroll.innerHTML = `<div class="ax-empty"><div class="ax-empty-icon">💿</div><div>${msg}</div></div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    // In "all" filter (without search), elevate pinned albums into a dedicated top "★ 我的专辑收藏架" shelf!
    if (activeFilter === 'all' && !searchQuery.trim()) {
      const pinnedList = filtered.filter((a) => pinnedSet.has(a.coverId));
      const restList = filtered.filter((a) => !pinnedSet.has(a.coverId));
      if (pinnedList.length) {
        currentVisibleList = [...pinnedList, ...restList];
        renderShelfSection(frag, '★ 我的专辑收藏架', `${pinnedList.length} 张`, pinnedList, cols, animateNew, true);
        if (restList.length) {
          renderShelfSection(frag, '全部专辑书架', `${restList.length} 张`, restList, cols, animateNew, false);
        }
      } else {
        renderShelfSection(frag, '', '', filtered, cols, animateNew, false);
      }
    } else {
      renderShelfSection(frag, '', '', filtered, cols, animateNew, activeFilter === 'pinned');
    }

    scroll.appendChild(frag);
  }

  // ==================== Shared-Element FLIP Hero Flight + Album Detail View ====================
  function cancelActiveHeroFlight() {
    heroFlightSeq++;
    if (typeof heroFlightCleanup === 'function') {
      const fn = heroFlightCleanup;
      heroFlightCleanup = null;
      try { fn(); } catch {}
    }
    document.getElementById('ax-hero-flight')?.remove();
    document.querySelectorAll('.ax-flight-hidden').forEach((el) => el.classList.remove('ax-flight-hidden'));
  }

  function launchAlbumHeroFlight(album, fromEl, toEl, fromRect, toRect, growing, onDone) {
    cancelActiveHeroFlight();
    const seq = ++heroFlightSeq;

    const baseRect = growing ? toRect : fromRect;
    const sx = (growing ? fromRect.width / toRect.width : toRect.width / fromRect.width) || 1;
    const sy = (growing ? fromRect.height / toRect.height : toRect.height / fromRect.height) || 1;
    const dx = growing ? (fromRect.left - toRect.left) : (toRect.left - fromRect.left);
    const dy = growing ? (fromRect.top - toRect.top) : (toRect.top - fromRect.top);

    const startTr = growing
      ? `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
      : 'translate3d(0, 0, 0) scale(1, 1)';
    const endTr = growing
      ? 'translate3d(0, 0, 0) scale(1, 1)'
      : `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;

    const clone = document.createElement('div');
    clone.id = 'ax-hero-flight';
    clone.className = 'ax-hero-flight';
    clone.style.left = `${baseRect.left.toFixed(2)}px`;
    clone.style.top = `${baseRect.top.toFixed(2)}px`;
    clone.style.width = `${baseRect.width.toFixed(2)}px`;
    clone.style.height = `${baseRect.height.toFixed(2)}px`;
    clone.style.transform = startTr;
    clone.style.borderRadius = growing ? '12px' : '16px';

    if (album.coverUrl) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = album.coverUrl;
      clone.appendChild(img);
    } else {
      clone.innerHTML = '<div class="ax-cover-fallback"><span>♪</span></div>';
    }

    fromEl?.classList.add('ax-flight-hidden');
    toEl?.classList.add('ax-flight-hidden');
    document.body.appendChild(clone);

    void clone.offsetWidth;
    const durMs = growing ? HERO_FLIGHT_MS : HERO_RETURN_MS;
    clone.style.transition = `transform ${durMs}ms cubic-bezier(0.22, 1, 0.36, 1), border-radius ${durMs}ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow ${durMs}ms ease`;
    clone.style.transform = endTr;
    clone.style.borderRadius = growing ? '16px' : '10px';

    let timer = null;
    const finish = () => {
      if (seq !== heroFlightSeq) return;
      if (timer) { clearTimeout(timer); timer = null; }
      heroFlightCleanup = null;
      clone.remove();
      fromEl?.classList.remove('ax-flight-hidden');
      toEl?.classList.remove('ax-flight-hidden');
      onDone?.();
    };
    heroFlightCleanup = finish;
    timer = setTimeout(finish, durMs + 24);
  }

  function syncDetailPinButton() {
    const btn = document.getElementById('ax-detail-pin');
    if (!btn || !activeDetailAlbum) return;
    const isPinned = pinnedSet.has(activeDetailAlbum.coverId);
    btn.classList.toggle('active', isPinned);
    btn.innerHTML = `${STAR_SVG}<span>${isPinned ? '已收藏到书架' : '收藏到书架'}</span>`;
  }

  function populateAlbumDetailDom(album) {
    const card = document.getElementById('ax-detail-card');
    if (!card || !album) return;
    const [r, g, b] = album.accent || [120, 168, 255];
    card.style.setProperty('--ax-r', String(r));
    card.style.setProperty('--ax-g', String(g));
    card.style.setProperty('--ax-b', String(b));

    const artEl = document.getElementById('ax-detail-cover');
    if (artEl) {
      artEl.innerHTML = album.coverUrl
        ? `<img src="${esc(album.coverUrl)}" alt="" />`
        : '<div class="ax-cover-fallback"><span>♪</span></div>';
    }

    const titleEl = document.getElementById('ax-detail-title');
    const artistEl = document.getElementById('ax-detail-artist');
    const badgesEl = document.getElementById('ax-detail-badges');
    if (titleEl) titleEl.textContent = album.title;
    if (artistEl) artistEl.textContent = album.artist;

    if (badgesEl) {
      const parts = [];
      parts.push(`<span class="tech-badge">${album.trackCount} 首 · ${fmtTotalDur(album.totalDuration)}</span>`);
      if (album.year) parts.push(`<span class="tech-badge">${esc(album.year)}</span>`);
      if (album.hasDsd) {
        parts.push('<span class="tech-badge hires">DSD</span>');
      } else if (album.hasHiRes) {
        const srK = album.maxSr > 0 ? `${+(album.maxSr / 1000).toFixed(1)}kHz` : '';
        const specTxt = (album.maxBd >= 24 && srK) ? `Hi-Res · ${album.maxBd}bit / ${srK}` : 'Hi-Res';
        parts.push(`<span class="tech-badge hires">${specTxt}</span>`);
      } else if (album.maxSr > 0) {
        const srK = `${+(album.maxSr / 1000).toFixed(1)}kHz`;
        const specTxt = album.maxBd > 0 ? `${album.maxBd}bit / ${srK}` : srK;
        parts.push(`<span class="tech-badge">${specTxt}</span>`);
      }
      if (album.mergedNames.length > 1) {
        parts.push(`<span class="tech-badge" title="${esc(album.mergedNames.join(' / '))}">按封面归并 ${album.mergedNames.length} 辑</span>`);
      }
      badgesEl.innerHTML = parts.join('');
    }

    const batchBtn = document.getElementById('ax-detail-batch');
    if (batchBtn) {
      batchBtn.classList.toggle('hidden', !!hostApi?.isRemoteActive?.());
    }

    // Update Prev / Next neighbor button availability
    const curIdx = currentVisibleList.findIndex((a) => a.coverId === album.coverId);
    const prevBtn = document.getElementById('ax-detail-prev');
    const nextBtn = document.getElementById('ax-detail-next');
    if (prevBtn) prevBtn.disabled = curIdx <= 0;
    if (nextBtn) nextBtn.disabled = curIdx < 0 || curIdx >= currentVisibleList.length - 1;

    syncDetailPinButton();
    renderDetailTracksList(album);
  }

  function renderDetailTracksList(album) {
    const listEl = document.getElementById('ax-detail-tracks');
    if (!listEl || !album) return;
    listEl.innerHTML = '';

    const showSubHeaders = album.mergedNames.length > 1;
    let lastSubAlbum = null;
    const frag = document.createDocumentFragment();

    album.tracks.forEach((tr, idx) => {
      if (showSubHeaders) {
        const subName = String(tr.album || '其他曲目').trim();
        if (subName !== lastSubAlbum) {
          lastSubAlbum = subName;
          const hdr = document.createElement('div');
          hdr.className = 'ax-subalbum-hdr';
          hdr.textContent = subName;
          frag.appendChild(hdr);
        }
      }

      const playing = isTrackCurrentlyPlaying(tr);
      const loved = !!global.FavoritesStore?.isLoved?.(tr);
      const row = document.createElement('div');
      row.className = `ax-track-row${playing ? ' playing' : ''}`;
      const numLabel = playing ? '▶' : (Number(tr.trackNumber) || (idx + 1));
      const specTag = isDsdTrack(tr)
        ? '<span class="ax-tr-tag dsd">DSD</span>'
        : (isHiResTrack(tr) ? '<span class="ax-tr-tag hires">HR</span>' : '');

      row.innerHTML = `
        <span class="ax-tr-num">${numLabel}</span>
        <div class="ax-tr-main">
          <div class="ax-tr-title">${esc(tr.title || tr.path?.split(/[\\/]/).pop() || '未知曲目')}</div>
          ${tr.artist && tr.artist !== album.artist ? `<div class="ax-tr-artist">${esc(tr.artist)}</div>` : ''}
        </div>
        ${specTag}
        <button class="track-heart-btn ax-tr-heart${loved ? ' loved' : ''}" type="button" title="${loved ? '取消红心' : '添加红心'}" aria-label="单曲红心">${HEART_SVG}</button>
        <span class="ax-tr-dur">${fmtDur(tr.duration)}</span>
      `;

      row.querySelector('.ax-tr-heart')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const res = global.FavoritesStore?.toggle?.(tr);
        if (res && typeof res === 'object' && res.readOnly) {
          hostApi?.toast?.('当前为远程只读模式（服务端未开启红心回写权限）');
        } else {
          refreshLovedCountsOnly();
          renderDetailTracksList(album);
          hostApi?.toast?.(res ? `❤️ 已红心收藏「${tr.title || '曲目'}」` : '已取消红心收藏', 1300);
        }
      });

      row.addEventListener('click', (e) => {
        if (e.target.closest('.ax-tr-heart')) return;
        playAlbumTracks(album, idx, false);
      });

      frag.appendChild(row);
    });

    listEl.appendChild(frag);
  }

  function openAlbumDetail(album, sourceCardEl = null, { slideDir = 0 } = {}) {
    const overlay = document.getElementById('ax-detail-overlay');
    const detailCard = document.getElementById('ax-detail-card');
    const destCover = document.getElementById('ax-detail-cover');
    if (!overlay || !detailCard || !album) return;

    const alreadyOpen = !overlay.classList.contains('hidden');
    activeDetailAlbum = album;
    activeDetailSourceCard = sourceCardEl || document.querySelector(`#ax-scroll .ax-card[data-cover-id="${CSS.escape(album.coverId)}"]`) || null;

    // Horizontal record-flip slide when switching Prev / Next album while detail is already open!
    if (alreadyOpen && slideDir !== 0 && !prefersReducedMotion()) {
      detailCard.classList.remove('ax-flip-left', 'ax-flip-right');
      populateAlbumDetailDom(album);
      void detailCard.offsetWidth;
      detailCard.classList.add(slideDir > 0 ? 'ax-flip-right' : 'ax-flip-left');
      return;
    }

    const srcCover = activeDetailSourceCard?.querySelector('.ax-cover-wrap') || null;
    const fromRect = (!alreadyOpen && srcCover && !prefersReducedMotion())
      ? srcCover.getBoundingClientRect()
      : null;

    populateAlbumDetailDom(album);
    overlay.classList.remove('hidden', 'ax-detail-closing', 'ax-detail-open');
    // Measure destination cover at exact 1:1 resting geometry (no transform offset) before starting FLIP!
    overlay.classList.add('ax-detail-prep', 'ax-detail-measure');
    const toRect = (fromRect && destCover) ? destCover.getBoundingClientRect() : null;
    const canFlip = !!(fromRect && toRect && fromRect.width >= 40 && toRect.width >= 60);

    overlay.classList.remove('ax-detail-measure');
    void overlay.offsetHeight;
    overlay.classList.remove('ax-detail-prep');
    overlay.classList.add('ax-detail-open');

    if (canFlip) {
      launchAlbumHeroFlight(album, srcCover, destCover, fromRect, toRect, true);
    }
  }

  function closeAlbumDetail({ animate = true } = {}) {
    const overlay = document.getElementById('ax-detail-overlay');
    const destCover = document.getElementById('ax-detail-cover');
    if (!overlay || overlay.classList.contains('hidden')) return;

    const album = activeDetailAlbum;
    const targetCard = (activeDetailSourceCard && activeDetailSourceCard.isConnected)
      ? activeDetailSourceCard
      : (album ? document.querySelector(`#ax-scroll .ax-card[data-cover-id="${CSS.escape(album.coverId)}"]`) : null);
    const targetCover = targetCard?.querySelector('.ax-cover-wrap') || null;

    const canFlip = !!(animate && album && destCover && targetCover && !prefersReducedMotion());
    const fromRect = canFlip ? destCover.getBoundingClientRect() : null;
    const toRect = canFlip ? targetCover.getBoundingClientRect() : null;
    const validRects = !!(fromRect && toRect && fromRect.width >= 60 && toRect.width >= 40
      && toRect.bottom > 0 && toRect.top < window.innerHeight);

    overlay.classList.remove('ax-detail-open', 'ax-detail-prep');
    overlay.classList.add('ax-detail-closing');

    const finishClose = () => {
      overlay.classList.add('hidden');
      overlay.classList.remove('ax-detail-closing');
      activeDetailAlbum = null;
      activeDetailSourceCard = null;
    };

    if (validRects) {
      launchAlbumHeroFlight(album, destCover, targetCover, fromRect, toRect, false, finishClose);
    } else if (animate && !prefersReducedMotion()) {
      setTimeout(finishClose, 240);
    } else {
      finishClose();
    }
  }

  function navigateDetailNeighbor(dir) {
    if (!activeDetailAlbum || !currentVisibleList.length) return;
    const idx = currentVisibleList.findIndex((a) => a.coverId === activeDetailAlbum.coverId);
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= currentVisibleList.length) return;
    const nextAl = currentVisibleList[nextIdx];
    const nextCard = document.querySelector(`#ax-scroll .ax-card[data-cover-id="${CSS.escape(nextAl.coverId)}"]`);
    if (nextCard) nextCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    openAlbumDetail(nextAl, nextCard, { slideDir: dir });
  }

  function openRandomAlbumSurprise() {
    const pool = coverAlbums.length ? coverAlbums : noCoverAlbums;
    if (!pool.length) {
      hostApi?.toast?.('当前曲库还没有可漫游的专辑');
      return;
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    const card = document.querySelector(`#ax-scroll .ax-card[data-cover-id="${CSS.escape(pick.coverId)}"]`);
    if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    openAlbumDetail(pick, card);
  }

  // ==================== Playback Integration (Local & Remote Mode) ====================
  async function playAlbumTracks(album, startIndex = 0, shuffle = false) {
    if (!album || !album.tracks.length) return;
    const tracks = album.tracks.slice();
    let idx = Math.max(0, Math.min(tracks.length - 1, startIndex));
    if (shuffle) {
      // Fisher-Yates shuffle
      for (let i = tracks.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
      }
      idx = 0;
    }
    if (hostApi?.playAlbumTrackList) {
      await hostApi.playAlbumTrackList(tracks, idx, { albumTitle: album.title, shuffle });
    }
    setTimeout(() => onPlaybackTrackUpdated(), 180);
  }

  async function queueAlbumTracks(album) {
    if (!album || !album.tracks.length) return;
    if (hostApi?.queueAlbumTrackList) {
      const ok = await hostApi.queueAlbumTrackList(album.tracks, album.title);
      if (ok) hostApi?.toast?.(`已将「${album.title}」(${album.trackCount} 首) 加入播放队列`);
    }
  }

  // ==================== Open / Close Explorer Stage ====================
  function updateOpenButtons() {
    document.getElementById('btn-album-explore')?.classList.toggle('active', isOpen);
    document.getElementById('imm-btn-explore')?.classList.toggle('active', isOpen);
  }

  async function open({ forceRefresh = false } = {}) {
    const stage = document.getElementById('album-explorer-stage');
    if (!stage) return;
    if (stageCloseTimer) { clearTimeout(stageCloseTimer); stageCloseTimer = null; }

    if (isOpen) {
      if (forceRefresh) await scanAndBuildAlbums({ force: true });
      return;
    }

    isOpen = true;
    lastOpenedAt = Date.now();
    document.body.classList.add('album-explorer-open');
    updateOpenButtons();

    stage.classList.remove('hidden', 'ax-closing');
    stage.classList.add('ax-opening');
    void stage.offsetHeight;
    stage.classList.remove('ax-opening');
    stage.classList.add('ax-visible');

    ensureResizeObserver();
    await scanAndBuildAlbums({ force: forceRefresh });
  }

  function close({ animate = true } = {}) {
    const stage = document.getElementById('album-explorer-stage');
    if (!stage || !isOpen) return;

    closeAlbumDetail({ animate: false });
    cancelActiveHeroFlight();

    isOpen = false;
    document.body.classList.remove('album-explorer-open');
    updateOpenButtons();

    if (!animate || prefersReducedMotion()) {
      stage.classList.add('hidden');
      stage.classList.remove('ax-visible', 'ax-opening', 'ax-closing');
      return;
    }

    stage.classList.remove('ax-visible', 'ax-opening');
    stage.classList.add('ax-closing');
    if (stageCloseTimer) clearTimeout(stageCloseTimer);
    stageCloseTimer = setTimeout(() => {
      stageCloseTimer = null;
      if (!isOpen) {
        stage.classList.add('hidden');
        stage.classList.remove('ax-closing');
      }
    }, 300);
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  function handleEscapeKey() {
    if (!isOpen) return false;
    const overlay = document.getElementById('ax-detail-overlay');
    if (overlay && !overlay.classList.contains('hidden')) {
      closeAlbumDetail({ animate: true });
      return true;
    }
    close({ animate: true });
    return true;
  }

  function onPlaybackTrackUpdated() {
    if (!isOpen) return;
    // Update live playing highlight on cards & detail rows without full DOM rebuild
    const scroll = document.getElementById('ax-scroll');
    if (scroll) {
      const byId = new Map();
      for (const a of coverAlbums) byId.set(a.coverId, a);
      for (const a of noCoverAlbums) byId.set(a.coverId, a);
      scroll.querySelectorAll('.ax-card').forEach((card) => {
        const al = byId.get(card.dataset.coverId);
        const playing = !!(al && al.tracks.some(isTrackCurrentlyPlaying));
        card.classList.toggle('is-playing', playing);
        let eq = card.querySelector('.ax-eq-pill');
        if (playing && !eq) {
          eq = document.createElement('div');
          eq.className = 'ax-eq-pill';
          eq.title = '正在播放';
          eq.innerHTML = '<i></i><i></i><i></i>';
          card.querySelector('.ax-cover-wrap')?.appendChild(eq);
        } else if (!playing && eq) {
          eq.remove();
        }
      });
    }
    if (activeDetailAlbum) {
      renderDetailTracksList(activeDetailAlbum);
    }
  }

  function invalidateForSourceChange() {
    lastSourceSignature = '';
    coverAlbums = [];
    noCoverAlbums = [];
    if (isOpen) {
      closeAlbumDetail({ animate: false });
      scanAndBuildAlbums({ force: true });
    }
  }

  function ensureResizeObserver() {
    if (resizeObserver || typeof ResizeObserver === 'undefined') return;
    const scroll = document.getElementById('ax-scroll');
    if (!scroll) return;
    resizeObserver = new ResizeObserver(() => {
      if (!isOpen) return;
      const nextCols = computeShelfCols(scroll.clientWidth);
      if (nextCols !== currentShelfCols && (coverAlbums.length || noCoverAlbums.length)) {
        clearTimeout(renderPendingTimer);
        renderPendingTimer = setTimeout(() => renderBookshelf({ animateNew: false }), 90);
      }
    });
    resizeObserver.observe(scroll);
  }

  // ==================== Event Bindings ====================
  function bindEvents() {
    document.getElementById('ax-btn-close')?.addEventListener('click', () => close({ animate: true }));
    document.getElementById('ax-btn-refresh')?.addEventListener('click', () => {
      hostApi?.toast?.('正在刷新曲库封面分组…', 1300);
      scanAndBuildAlbums({ force: true });
    });
    document.getElementById('ax-btn-surprise')?.addEventListener('click', () => openRandomAlbumSurprise());

    const searchInp = document.getElementById('ax-search-input');
    let searchTimer = null;
    searchInp?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => renderBookshelf({ animateNew: false }), 140);
    });

    document.querySelectorAll('#ax-filter-pills [data-ax-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.dataset.axFilter || 'all';
        renderBookshelf({ animateNew: true });
      });
    });

    document.querySelectorAll('#ax-view-toggle [data-ax-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.axView;
        if (next === viewMode) return;
        viewMode = next;
        savePrefs();
        renderBookshelf({ animateNew: true });
      });
    });

    document.getElementById('ax-sort-select')?.addEventListener('change', (e) => {
      sortBy = e.target.value;
      if (sortBy === 'shuffle') shuffleSeed = (Date.now() & 0x7fffffff) || 1;
      savePrefs();
      renderBookshelf({ animateNew: true });
    });

    // Album Detail overlay bindings
    const overlay = document.getElementById('ax-detail-overlay');
    overlay?.addEventListener('click', (e) => {
      if (e.target === overlay) closeAlbumDetail({ animate: true });
    });
    document.getElementById('ax-detail-back')?.addEventListener('click', () => closeAlbumDetail({ animate: true }));
    document.getElementById('ax-detail-prev')?.addEventListener('click', () => navigateDetailNeighbor(-1));
    document.getElementById('ax-detail-next')?.addEventListener('click', () => navigateDetailNeighbor(1));
    document.getElementById('ax-detail-play')?.addEventListener('click', () => {
      if (activeDetailAlbum) playAlbumTracks(activeDetailAlbum, 0, false);
    });
    document.getElementById('ax-detail-shuffle')?.addEventListener('click', () => {
      if (activeDetailAlbum) playAlbumTracks(activeDetailAlbum, 0, true);
    });
    document.getElementById('ax-detail-queue')?.addEventListener('click', () => {
      if (activeDetailAlbum) queueAlbumTracks(activeDetailAlbum);
    });
    document.getElementById('ax-detail-pin')?.addEventListener('click', () => {
      if (activeDetailAlbum) togglePinAlbum(activeDetailAlbum);
    });
    document.getElementById('ax-detail-batch')?.addEventListener('click', () => {
      if (!activeDetailAlbum) return;
      if (hostApi?.isRemoteActive?.()) {
        hostApi?.toast?.('远程只读接收模式不支持批量改标签/增益');
        return;
      }
      global.TagTools?.openBatchEditor?.(activeDetailAlbum.tracks, { initialTab: 'tags', playlistIdx: null });
    });

    // Keyboard shortcuts when explorer is open
    window.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 'e' || e.key === 'E')) {
        e.preventDefault();
        toggle();
        return;
      }
      if (!isOpen) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
      if (activeDetailAlbum) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); navigateDetailNeighbor(-1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); navigateDetailNeighbor(1); }
      }
    });
  }

  global.AlbumExplorer = {
    init(api) {
      hostApi = api;
      loadPrefs();
      loadPinnedLocal();
      bindEvents();
    },
    open,
    close,
    toggle,
    isOpen: () => isOpen,
    handleEscapeKey,
    onPlaybackTrackUpdated,
    invalidateForSourceChange,
    // Exposed for automated verification & diagnostics
    _debug: {
      hamming64,
      rgbSignatureDiff,
      mergeBucketsIntoCoverAlbums,
      getAlbums: () => ({ coverAlbums, noCoverAlbums }),
    },
  };
})(window);
