/**
 * Foomini Desktop Remote Client Module (v2.3.0)
 *
 * Allows a full portable desktop Foomini (foobar2000 x64 + foo_ui_webview2 + WASAPI/ASIO/DSD +
 * BSP layout + 2048-FFT spectrum + immersive mode + desktop lyrics + mini-float) to act as a
 * 100% feature-complete REMOTE RECEIVER connected to a NAS / home PC FoominiCastServer!
 *
 * Security & Parity:
 *  - Strictly READ-ONLY by default (never mutates NAS favorites, lyrics, offsets, or playlists
 *    unless the server explicitly enables a write backdoor and the user supplies Write-Key).
 *  - Dual-URL automatic failover: probes LAN URL first (750ms), seamlessly falls back to Remote URL
 *    (EasyTier virtual IP or local --no-tun --port-forward 127.0.0.1:18499).
 *  - Plays tracks through native foobar2000 playback engine (full WASAPI/ASIO/DSD/DSP/2048-FFT/seek).
 *  - Pulls exact desktop playlists, favorites, 480-pt waveform + 4-band spec + chorusDecision,
 *    and cached/embedded lyrics + offsets + instrumental + manualChorus directly from server!
 */
(function (global) {
  const STORAGE_KEY = 'glasscanvas.remoteClient.v1';
  const REMOTE_PLAYLIST_NAME = '[Foomini 远程播放]';
  const DEFAULT_CONFIG = {
    enabled: false,
    lanUrl: '',
    remoteUrl: 'http://127.0.0.1:18499',
    quality: 'flac', // 'raw' | 'flac' | 'opus' | 'wav'
    token: '',
    writeKey: '',
  };

  let config = { ...DEFAULT_CONFIG };
  let activeBaseUrl = '';
  let activeRouteLabel = '';
  let serverInfo = null;
  let connected = false;
  let lastError = '';
  let keepaliveTimer = null;
  let statusListeners = new Set();

  // Remote catalog & playback queue state
  let playlistsCache = [];
  let tracksById = new Map();       // remoteId -> desktop-shaped track
  let favoriteIds = new Set();      // remoteId set
  let coverDataUrlCache = new Map();// remoteId -> dataUrl
  let playbackList = [];            // current remote playlist/album track list
  let playbackIndex = -1;
  let currentRemoteTrack = null;
  let manualQueue = [];             // user-queued remote tracks
  let remotePlaylistIdx = -1;
  let selfMutatingUntil = 0;
  let pendingPlayLock = false;
  let lastPreQueuedPair = '';

  function cleanUrl(u) {
    return String(u || '').trim().replace(/\/+$/, '');
  }

  function loadConfigLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        config = { ...DEFAULT_CONFIG, ...obj };
        return true;
      }
    } catch {}
    return false;
  }

  function saveConfig(partial) {
    if (partial && typeof partial === 'object') {
      config = { ...config, ...partial };
    }
    config.lanUrl = cleanUrl(config.lanUrl);
    config.remoteUrl = cleanUrl(config.remoteUrl);
    config.token = String(config.token || '').trim();
    config.writeKey = String(config.writeKey || '').trim();
    if (!['raw', 'flac', 'opus', 'wav'].includes(config.quality)) config.quality = 'flac';
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch {}
    if (global.fb?.config?.set && global.fb.isAvailable?.()) {
      global.fb.config.set(STORAGE_KEY, config).catch(() => {});
    }
    emitStatus();
  }

  async function initConfig() {
    let found = loadConfigLocal();
    if (!found && global.fb?.config?.get && global.fb.isAvailable?.()) {
      try {
        const res = await global.fb.config.get(STORAGE_KEY);
        if (res?.found && res.value && typeof res.value === 'object') {
          config = { ...DEFAULT_CONFIG, ...res.value };
          try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch {}
          found = true;
        }
      } catch {}
    }
    // Optional unzip-and-play preset bundled ONLY inside Foomini-Remote-Portable.zip!
    if (!found) {
      try {
        const r = await fetch('./remote-preset.json', { cache: 'no-store' });
        if (r.ok) {
          const preset = await r.json();
          if (preset && typeof preset === 'object') {
            config = { ...DEFAULT_CONFIG, ...preset };
            try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch {}
          }
        }
      } catch {}
    }
    return config;
  }

  function emitStatus() {
    const snap = getStatus();
    for (const fn of statusListeners) {
      try { fn(snap); } catch {}
    }
  }

  function onStatusChange(fn) {
    if (typeof fn === 'function') statusListeners.add(fn);
    return () => statusListeners.delete(fn);
  }

  function buildHeaders({ includeWriteKey = false, json = false } = {}) {
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (config.token) h['Authorization'] = `Bearer ${config.token}`;
    if (includeWriteKey && config.writeKey) h['X-Foomini-Write-Key'] = config.writeKey;
    return h;
  }

  async function fetchJsonWithTimeout(fullUrl, { method = 'GET', body = null, timeoutMs = 6000, includeWriteKey = false } = {}) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const r = await fetch(fullUrl, {
        method,
        headers: buildHeaders({ includeWriteKey, json: body !== null }),
        body: body !== null ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        signal: ctrl?.signal,
      });
      const text = await r.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch {}
      if (!r.ok) {
        const err = new Error(data?.message || data?.error || `HTTP ${r.status}`);
        err.status = r.status;
        err.code = data?.error || `HTTP_${r.status}`;
        err.data = data;
        throw err;
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function appendAuthQuery(url) {
    if (!config.token || !url) return url;
    if (/[?&]token=/i.test(url)) return url;
    return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(config.token)}`;
  }

  function rewriteToActiveBase(rawUrl) {
    if (!rawUrl || !activeBaseUrl) return rawUrl || '';
    try {
      const u = new URL(rawUrl);
      const base = new URL(activeBaseUrl);
      return appendAuthQuery(`${base.origin}${u.pathname}${u.search}`);
    } catch {
      if (rawUrl.startsWith('/')) return appendAuthQuery(`${activeBaseUrl}${rawUrl}`);
      return appendAuthQuery(rawUrl);
    }
  }

  async function apiGet(path, timeoutMs = 8000) {
    if (!activeBaseUrl) throw new Error('NOT_CONNECTED');
    return await fetchJsonWithTimeout(`${activeBaseUrl}${path}`, { method: 'GET', timeoutMs, includeWriteKey: !!config.writeKey });
  }

  async function apiPost(path, body, timeoutMs = 8000) {
    if (!activeBaseUrl) throw new Error('NOT_CONNECTED');
    return await fetchJsonWithTimeout(`${activeBaseUrl}${path}`, { method: 'POST', body: body || {}, timeoutMs, includeWriteKey: true });
  }

  function startKeepalive() {
    stopKeepalive();
    keepaliveTimer = setInterval(() => {
      if (!config.enabled || !activeBaseUrl) return;
      fetch(`${activeBaseUrl}/api/ping`, { cache: 'no-store' }).catch(() => {});
    }, 22000);
  }

  function stopKeepalive() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  async function connect() {
    if (!config.enabled) {
      connected = false;
      serverInfo = null;
      activeBaseUrl = '';
      activeRouteLabel = '';
      lastError = '';
      stopKeepalive();
      emitStatus();
      return { ok: false, disabled: true };
    }

    const candidates = [];
    if (config.lanUrl) candidates.push({ url: cleanUrl(config.lanUrl), label: '局域网', timeout: 850 });
    if (config.remoteUrl && cleanUrl(config.remoteUrl) !== cleanUrl(config.lanUrl)) {
      candidates.push({ url: cleanUrl(config.remoteUrl), label: '异地隧道', timeout: 4500 });
    }
    if (!candidates.length) {
      connected = false;
      serverInfo = null;
      lastError = '未配置服务端地址';
      emitStatus();
      return { ok: false, error: lastError };
    }

    let picked = null;
    let pickedInfo = null;
    let errMsg = '';
    for (const c of candidates) {
      try {
        const info = await fetchJsonWithTimeout(`${c.url}/api/info`, {
          timeoutMs: c.timeout,
          includeWriteKey: !!config.writeKey,
        });
        if (info && info.ok) {
          picked = c;
          pickedInfo = info;
          break;
        }
      } catch (e) {
        errMsg = e?.status === 401 ? '访问令牌 (Token) 无效或缺失' : (e?.message || '连接超时');
      }
    }

    if (!picked || !pickedInfo) {
      connected = false;
      serverInfo = null;
      activeBaseUrl = '';
      activeRouteLabel = '';
      lastError = errMsg || '无法连接至远程网播服务端';
      stopKeepalive();
      emitStatus();
      return { ok: false, error: lastError };
    }

    activeBaseUrl = picked.url;
    activeRouteLabel = picked.label;
    serverInfo = pickedInfo;
    connected = true;
    lastError = '';
    coverDataUrlCache.clear();
    startKeepalive();
    emitStatus();
    return { ok: true, info: serverInfo, baseUrl: activeBaseUrl, route: activeRouteLabel };
  }

  function disconnect() {
    connected = false;
    serverInfo = null;
    activeBaseUrl = '';
    activeRouteLabel = '';
    playlistsCache = [];
    tracksById.clear();
    favoriteIds.clear();
    coverDataUrlCache.clear();
    playbackList = [];
    playbackIndex = -1;
    currentRemoteTrack = null;
    manualQueue = [];
    cancelPendingPreQueue();
    stopKeepalive();
    emitStatus();
  }

  function isEnabled() {
    return !!config.enabled;
  }

  function isActive() {
    return !!config.enabled && !!connected && !!activeBaseUrl;
  }

  function isReadOnly() {
    if (!config.enabled) return false;
    return !(serverInfo && serverInfo.canWrite === true);
  }

  function isRemoteTrack(track) {
    if (!track) return false;
    if (track._isRemote && track._remoteId) return true;
    return !!extractRemoteIdFromPath(track.path);
  }

  function extractRemoteIdFromPath(rawPath) {
    const s = String(rawPath || '').trim();
    if (!s) return '';
    if (s.startsWith('foomini-remote://')) return s.slice('foomini-remote://'.length).replace(/\|subsong:\d+$/i, '');
    const qm = /[?&]_fid=([a-zA-Z0-9_-]+)/i.exec(s);
    if (qm) return qm[1];
    const pm = /\/api\/stream\/([a-zA-Z0-9_-]+)\.[a-z0-9]+/i.exec(s);
    if (pm) return pm[1];
    return '';
  }

  function toDesktopTrack(dto, index = 0) {
    if (!dto || !dto.id) return null;
    const coverUrl = dto.coverUrl ? rewriteToActiveBase(dto.coverUrl) : `${activeBaseUrl}/api/cover/${encodeURIComponent(dto.id)}.jpg`;
    const tr = {
      index,
      path: `foomini-remote://${dto.id}`,
      subsong: Number(dto.subsong) || 0,
      title: dto.title || '未知曲目',
      artist: dto.artist || '未知艺术家',
      album: dto.album || '',
      albumArtist: dto.albumArtist || '',
      trackNumber: dto.trackNumber || '',
      discNumber: dto.discNumber || '',
      date: dto.date || '',
      duration: Number(dto.duration) || 0,
      sampleRate: Number(dto.sampleRate) || 0,
      bitDepth: Number(dto.bitDepth) || 0,
      bitsPerSample: Number(dto.bitDepth) || 0,
      channels: Number(dto.channels) || 2,
      bitrate: Number(dto.bitrate) || 0,
      codec: dto.codec || String(dto.ext || '').toUpperCase(),
      fileSize: Number(dto.fileSize) || 0,
      favorite: !!dto.favorite,
      isHiRes: !!dto.isHiRes,
      isDsd: !!dto.isDsd,
      isCue: !!dto.isCue,
      isEmbeddedCue: !!dto.isEmbeddedCue,
      _isRemote: true,
      _remoteId: dto.id,
      _remoteCoverUrl: appendAuthQuery(coverUrl),
      _remoteDto: dto,
    };
    tracksById.set(dto.id, tr);
    if (tr.favorite) favoriteIds.add(dto.id);
    else favoriteIds.delete(dto.id);
    return tr;
  }

  function buildStreamUrl(track) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id || !activeBaseUrl) return '';
    const dto = track?._remoteDto || tracksById.get(id)?._remoteDto || null;
    let q = config.quality || 'flac';
    if (q === 'opus' && serverInfo && !serverInfo.opusReady) q = 'flac';

    let url = '';
    if (q === 'raw' && dto?.streamUrl) {
      url = rewriteToActiveBase(dto.streamUrl);
    } else if (q === 'opus') {
      url = appendAuthQuery(`${activeBaseUrl}/api/stream/${encodeURIComponent(id)}.ogg?mode=opus&bitrate=256`);
    } else if (q === 'wav') {
      url = appendAuthQuery(`${activeBaseUrl}/api/stream/${encodeURIComponent(id)}.wav?mode=wav`);
    } else {
      // 'flac' lossless (default for remote desktop: ~50% bandwidth savings, 100% lossless!)
      url = appendAuthQuery(`${activeBaseUrl}/api/stream/${encodeURIComponent(id)}.flac?mode=flac`);
    }
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}_fid=${encodeURIComponent(id)}`;
  }

  // ==================== Remote Catalog APIs ====================
  async function fetchPlaylists() {
    const res = await apiGet('/api/playlists', 8000);
    const list = Array.isArray(res?.playlists) ? res.playlists : [];
    playlistsCache = list.map((p, idx) => ({
      index: idx,
      id: p.id,
      name: p.name,
      trackCount: Number(p.trackCount) || 0,
      coverUrl: p.coverUrl ? rewriteToActiveBase(p.coverUrl) : '',
      _isRemote: true,
    }));
    return playlistsCache;
  }

  async function fetchPlaylistTracks(playlistIndex) {
    const pl = playlistsCache[playlistIndex] || playlistsCache[0];
    if (!pl) return [];
    const res = await apiGet(`/api/playlists/${encodeURIComponent(pl.id)}/tracks?limit=12000`, 12000);
    const raw = Array.isArray(res?.tracks) ? res.tracks : [];
    return raw.map((d, i) => toDesktopTrack(d, i)).filter(Boolean);
  }

  async function fetchAlbums(q = '') {
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    const res = await apiGet(`/api/albums${qs}`, 8000);
    const raw = Array.isArray(res?.albums) ? res.albums : [];
    return raw.map((a) => ({
      name: a.name,
      album: a.name,
      artist: a.artist || '',
      albumArtist: a.artist || '',
      trackCount: Number(a.trackCount) || 0,
      isHiRes: !!a.isHiRes,
      isDsd: !!a.isDsd,
      coverUrl: a.coverUrl ? rewriteToActiveBase(a.coverUrl) : '',
      _isRemote: true,
    }));
  }

  async function fetchTracksQuery({ q = '', album = '', favOnly = false, limit = 1000 } = {}) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (album) params.set('album', album);
    if (favOnly) params.set('favOnly', '1');
    params.set('limit', String(limit));
    const res = await apiGet(`/api/tracks?${params.toString()}`, 10000);
    const raw = Array.isArray(res?.tracks) ? res.tracks : [];
    return raw.map((d, i) => toDesktopTrack(d, i)).filter(Boolean);
  }

  async function fetchTrackById(id) {
    if (!id) return null;
    if (tracksById.has(id)) return tracksById.get(id);
    try {
      const res = await apiGet(`/api/tracks/${encodeURIComponent(id)}`, 6000);
      if (res?.ok && res.track) return toDesktopTrack(res.track, 0);
    } catch {}
    return null;
  }

  // ==================== Cover / Waveform / Lyrics Parity ====================
  async function fetchCoverDataUrl(track) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id || !activeBaseUrl) return '';
    if (coverDataUrlCache.has(id)) return coverDataUrlCache.get(id);
    const coverUrl = track?._remoteCoverUrl || appendAuthQuery(`${activeBaseUrl}/api/cover/${encodeURIComponent(id)}.jpg`);
    try {
      const r = await fetch(coverUrl, { headers: buildHeaders(), cache: 'force-cache' });
      if (!r.ok) {
        coverDataUrlCache.set(id, '');
        return '';
      }
      const blob = await r.blob();
      const dataUrl = await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : '');
        fr.onerror = () => resolve('');
        fr.readAsDataURL(blob);
      });
      if (coverDataUrlCache.size > 48) {
        const first = coverDataUrlCache.keys().next().value;
        if (first) coverDataUrlCache.delete(first);
      }
      coverDataUrlCache.set(id, dataUrl);
      return dataUrl;
    } catch {
      return '';
    }
  }

  async function fetchWaveformProfile(track) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id || !activeBaseUrl) return null;
    try {
      const res = await apiGet(`/api/waveform/${encodeURIComponent(id)}?includeSpec=1`, 18000);
      if (!res || !res.found) return null;
      const rawObj = {
        v: 2,
        key: track.path,
        duration: Number(track.duration) || 0,
        rmsMethod: 'rms',
        rms: res.rmsB64 || '',
        dynRange: Number(res.dynRange) || 0,
        decodeSource: res.source || 'remote-cache',
        spec: res.spec || null,
        chorusDecision: res.chorusDecision || null,
      };
      let hydrated = null;
      if (rawObj.rms && global.AudioAnalyzer?.hydrateProfile) {
        hydrated = global.AudioAnalyzer.hydrateProfile(rawObj, `remote_${id}`);
      }
      if (!hydrated && Array.isArray(res.rms) && res.rms.length >= 16) {
        const arr = Float32Array.from(res.rms);
        hydrated = {
          v: 2,
          hash: `remote_${id}`,
          key: track.path,
          duration: Number(track.duration) || 0,
          rmsMethod: 'rms',
          rms: arr,
          waveform: Array.from(arr),
          dynRange: Number(res.dynRange) || 0,
          spec: null,
          specUnsupported: false,
          decodeSource: res.source || 'remote-cache',
          chorusDecision: res.chorusDecision || null,
          fromCache: true,
        };
      }
      return hydrated;
    } catch {
      return null;
    }
  }

  async function fetchRemoteLyrics(track) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id || !activeBaseUrl) return null;
    try {
      return await apiGet(`/api/lyrics/${encodeURIComponent(id)}`, 8000);
    } catch {
      return null;
    }
  }

  async function toggleFavoriteOnServer(track) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id) return { ok: false, readOnly: true };
    if (isReadOnly()) return { ok: false, readOnly: true };
    try {
      const res = await apiPost('/api/favorites/toggle', { trackId: id });
      if (res?.ok) {
        const fav = !!res.favorite;
        if (fav) favoriteIds.add(id);
        else favoriteIds.delete(id);
        const cached = tracksById.get(id);
        if (cached) cached.favorite = fav;
        if (track) track.favorite = fav;
        return { ok: true, favorite: fav };
      }
    } catch (e) {
      if (e?.status === 403) return { ok: false, readOnly: true };
    }
    return { ok: false };
  }

  function isRemoteFavorite(track) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id) return false;
    if (favoriteIds.has(id)) return true;
    return !!track?.favorite;
  }

  async function saveLyricsToServer(track, text, format) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id || isReadOnly()) return { ok: false, readOnly: true };
    try {
      return await apiPost(`/api/lyrics/${encodeURIComponent(id)}`, { text, format });
    } catch (e) {
      return { ok: false, readOnly: e?.status === 403 };
    }
  }

  async function saveLyricMetaToServer(track, meta) {
    const id = track?._remoteId || extractRemoteIdFromPath(track?.path);
    if (!id || isReadOnly()) return { ok: false, readOnly: true };
    try {
      return await apiPost(`/api/lyrics/${encodeURIComponent(id)}/meta`, meta);
    } catch (e) {
      return { ok: false, readOnly: e?.status === 403 };
    }
  }

  // ==================== Native foobar2000 HTTP Playback Bridge ====================
  async function ensureRemotePlaylist() {
    if (!global.fb?.playlist?.getAll) return -1;
    const allRes = await global.fb.playlist.getAll().catch(() => null);
    const pls = Array.isArray(allRes?.playlists) ? allRes.playlists : [];
    const hit = pls.find((p) => p.name === REMOTE_PLAYLIST_NAME);
    if (hit && typeof hit.index === 'number') {
      remotePlaylistIdx = hit.index;
      return remotePlaylistIdx;
    }
    if (global.fb.playlist.create) {
      selfMutatingUntil = Date.now() + 2000;
      const cr = await global.fb.playlist.create(REMOTE_PLAYLIST_NAME).catch(() => null);
      if (typeof cr?.index === 'number') {
        remotePlaylistIdx = cr.index;
        return remotePlaylistIdx;
      }
    }
    return -1;
  }

  function isSelfMutatingHostPlaylist(plIdx) {
    if (Date.now() < selfMutatingUntil) return true;
    return remotePlaylistIdx >= 0 && plIdx === remotePlaylistIdx;
  }

  function pickNextIndex(curIdx, list, orderIndex, direction = 1) {
    const n = list.length;
    if (!n) return -1;
    // fb2k orders: 0=Default, 1=Repeat(playlist), 2=Repeat(track), 3=Random, 4=Shuffle(tracks), 5=Shuffle(albums), 6=Shuffle(folders)
    if (orderIndex === 2 && direction > 0) return Math.max(0, curIdx);
    if (orderIndex === 3 || orderIndex >= 4) {
      if (n === 1) return 0;
      let pick = Math.floor(Math.random() * n);
      if (pick === curIdx) pick = (pick + 1) % n;
      return pick;
    }
    if (curIdx < 0) return 0;
    const next = curIdx + direction;
    if (next >= n) return orderIndex === 1 ? 0 : 0;
    if (next < 0) return n - 1;
    return next;
  }

  let preQueueTimer = null;

  function cancelPendingPreQueue() {
    if (preQueueTimer) {
      clearTimeout(preQueueTimer);
      preQueueTimer = null;
    }
  }

  async function pushCurAndLazyPreQueueNext(curUrl, nextUrl, curId, nextId) {
    cancelPendingPreQueue();
    const plIdx = await ensureRemotePlaylist();
    if (plIdx < 0) return false;
    selfMutatingUntil = Date.now() + 3000;
    try {
      await global.fb.playlist.clear?.(plIdx).catch(() => {});
      await global.fb.playlist.add?.(plIdx, [curUrl]).catch(() => {});
      await global.fb.playlist.setActive?.(plIdx).catch(() => {});
      await global.fb.playlist.playTrack?.(plIdx, 0).catch(() => {});
      // Pre-append next track lazily after current starts so remote start latency is minimal
      // while foobar2000 still transitions gaplessly when track 0 finishes!
      if (nextUrl) {
        const expectedPair = `${curId}->${nextId || ''}`;
        lastPreQueuedPair = expectedPair;
        preQueueTimer = setTimeout(() => {
          preQueueTimer = null;
          if (!isActive() || currentRemoteTrack?._remoteId !== curId || lastPreQueuedPair !== expectedPair) return;
          if (remotePlaylistIdx >= 0 && global.fb?.playlist?.add) {
            selfMutatingUntil = Date.now() + 2000;
            global.fb.playlist.add(remotePlaylistIdx, [nextUrl]).catch(() => {});
          }
        }, 1600);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function playFromList(tracks, startIdx, orderIndex = 0) {
    if (!isActive() || !Array.isArray(tracks) || !tracks.length) return false;
    const idx = Math.max(0, Math.min(tracks.length - 1, Number(startIdx) || 0));
    playbackList = tracks.slice();
    playbackIndex = idx;
    const cur = playbackList[idx];
    currentRemoteTrack = cur;

    const curUrl = buildStreamUrl(cur);
    if (!curUrl) return false;

    const upcoming = peekNextTrack(orderIndex);
    const nxtUrl = upcoming ? buildStreamUrl(upcoming) : '';
    pendingPlayLock = true;
    try {
      return await pushCurAndLazyPreQueueNext(curUrl, nxtUrl, cur._remoteId, upcoming?._remoteId || '');
    } finally {
      setTimeout(() => { pendingPlayLock = false; }, 500);
    }
  }

  function peekNextTrack(orderIndex = 0) {
    if (manualQueue.length > 0) return manualQueue[0];
    if (!playbackList.length) return null;
    const nxtIdx = pickNextIndex(playbackIndex, playbackList, orderIndex, 1);
    return nxtIdx >= 0 ? playbackList[nxtIdx] : null;
  }

  async function skip(direction, orderIndex = 0, fallbackList = null) {
    if (!isActive()) return false;
    if (direction > 0 && manualQueue.length > 0) {
      const queued = manualQueue.shift();
      const idx = playbackList.findIndex((t) => t._remoteId === queued._remoteId);
      if (idx >= 0) return await playFromList(playbackList, idx, orderIndex);
      return await playFromList([queued, ...playbackList], 0, orderIndex);
    }
    if (!playbackList.length && Array.isArray(fallbackList) && fallbackList.length) {
      playbackList = fallbackList.slice();
      playbackIndex = -1;
    }
    if (!playbackList.length) return false;
    const nextIdx = pickNextIndex(playbackIndex, playbackList, orderIndex, direction >= 0 ? 1 : -1);
    if (nextIdx < 0) return false;
    return await playFromList(playbackList, nextIdx, orderIndex);
  }

  async function resolvePlayingTrack(fbTrack, orderIndex = 0) {
    if (!isActive() || !fbTrack) return fbTrack;
    const rid = extractRemoteIdFromPath(fbTrack.path);
    if (!rid) return fbTrack;
    const mapped = tracksById.get(rid) || await fetchTrackById(rid);
    if (!mapped) return fbTrack;

    // Preserve live foobar2000 decoded duration/sampleRate if server missed them
    const merged = {
      ...mapped,
      duration: mapped.duration > 0 ? mapped.duration : (Number(fbTrack.duration) || 0),
      sampleRate: mapped.sampleRate > 0 ? mapped.sampleRate : (Number(fbTrack.sampleRate) || 0),
      bitDepth: mapped.bitDepth > 0 ? mapped.bitDepth : (Number(fbTrack.bitDepth) || Number(fbTrack.bitsPerSample) || 0),
      _fbStreamUrl: fbTrack.path,
    };

    const prevId = currentRemoteTrack?._remoteId || '';
    currentRemoteTrack = merged;

    // If foobar2000 gaplessly advanced to the pre-queued track (index 1 in [Foomini 远程播放]),
    // update playbackIndex and quietly pre-append the next upcoming track!
    if (!pendingPlayLock && prevId && prevId !== rid) {
      if (manualQueue.length > 0 && manualQueue[0]._remoteId === rid) {
        manualQueue.shift();
      }
      const hitIdx = playbackList.findIndex((t) => t._remoteId === rid);
      if (hitIdx >= 0) playbackIndex = hitIdx;
      const nextUp = peekNextTrack(orderIndex);
      const pairKey = `${rid}->${nextUp?._remoteId || ''}`;
      if (nextUp && pairKey !== lastPreQueuedPair && remotePlaylistIdx >= 0 && global.fb?.playlist?.add) {
        lastPreQueuedPair = pairKey;
        const nxtUrl = buildStreamUrl(nextUp);
        if (nxtUrl) {
          selfMutatingUntil = Date.now() + 2000;
          global.fb.playlist.add(remotePlaylistIdx, [nxtUrl]).catch(() => {});
        }
      }
    }

    return merged;
  }

  function addToQueue(track) {
    if (!track || !isRemoteTrack(track)) return false;
    manualQueue.push(track);
    return true;
  }

  function getQueue() {
    return manualQueue.slice();
  }

  function clearQueue() {
    manualQueue = [];
  }

  function removeQueueIndex(idx) {
    if (idx >= 0 && idx < manualQueue.length) manualQueue.splice(idx, 1);
  }

  function getStatus() {
    return {
      enabled: !!config.enabled,
      connected: !!connected,
      active: isActive(),
      readOnly: isReadOnly(),
      canWrite: !!(serverInfo && serverInfo.canWrite === true),
      baseUrl: activeBaseUrl,
      routeLabel: activeRouteLabel,
      error: lastError,
      config: { ...config },
      serverInfo: serverInfo ? { ...serverInfo } : null,
    };
  }

  global.FoominiRemote = {
    STORAGE_KEY,
    REMOTE_PLAYLIST_NAME,
    initConfig,
    saveConfig,
    connect,
    disconnect,
    onStatusChange,
    getStatus,
    isEnabled,
    isActive,
    isReadOnly,
    isRemoteTrack,
    extractRemoteIdFromPath,
    buildStreamUrl,
    fetchPlaylists,
    fetchPlaylistTracks,
    fetchAlbums,
    fetchTracksQuery,
    fetchTrackById,
    fetchCoverDataUrl,
    fetchWaveformProfile,
    fetchRemoteLyrics,
    toggleFavoriteOnServer,
    isRemoteFavorite,
    saveLyricsToServer,
    saveLyricMetaToServer,
    isSelfMutatingHostPlaylist,
    playFromList,
    skip,
    resolvePlayingTrack,
    addToQueue,
    getQueue,
    clearQueue,
    removeQueueIndex,
    getCurrentTrack: () => currentRemoteTrack,
    getPlaylistsCache: () => playlistsCache,
  };
})(window);
