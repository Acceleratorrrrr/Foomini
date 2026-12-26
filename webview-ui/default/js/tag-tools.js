/**
 * GlassCanvas v2 — Favorites (Red Heart), Manual Single-Track Tag Editor,
 * Batch Tag & ReplayGain Editor, and Safe Batch Delete Controller
 */
(function (global) {
  const FAV_STORAGE_KEY = 'glasscanvas.favorites.v1';

  // ==================== 1. Favorites (Red Heart) Store ====================
  const favMap = new Map(); // key -> { key, path, subsong, title, artist, album, addedAt }
  const favListeners = new Set();

  function getTrackKey(track) {
    if (!track) return '';
    if (track.path) {
      const sub = track.subsong ? `#${track.subsong}` : '';
      return `path::${String(track.path).trim().toLowerCase()}${sub}`;
    }
    const t = String(track.title || '').trim().toLowerCase();
    const a = String(track.artist || '').trim().toLowerCase();
    return t ? `meta::${a}::${t}` : '';
  }

  function loadFavsLocal() {
    try {
      const raw = localStorage.getItem(FAV_STORAGE_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (typeof item === 'string') {
          favMap.set(item, { key: item, path: '', subsong: 0, title: '', artist: '', album: '', addedAt: Date.now() });
        } else if (item && item.key) {
          favMap.set(item.key, item);
        }
      }
    } catch {}
  }

  function persistFavs() {
    const arr = Array.from(favMap.values());
    try { localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(arr)); } catch {}
    if (global.fb?.config && global.fb.isAvailable?.()) {
      global.fb.config.set(FAV_STORAGE_KEY, arr).catch(() => {});
    }
  }

  function notifyFavChange() {
    for (const fn of favListeners) {
      try { fn(); } catch {}
    }
  }

  const FavoritesStore = {
    getKey: getTrackKey,
    async init(hostAvailable) {
      loadFavsLocal();
      if (hostAvailable && global.fb?.config?.get) {
        try {
          const res = await global.fb.config.get(FAV_STORAGE_KEY);
          if (res?.found && Array.isArray(res.value)) {
            let changed = false;
            for (const item of res.value) {
              if (item?.key && !favMap.has(item.key)) {
                favMap.set(item.key, item);
                changed = true;
              }
            }
            if (changed) {
              try { localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(Array.from(favMap.values()))); } catch {}
              notifyFavChange();
            }
          }
        } catch {}
      }
    },
    isLoved(track) {
      const k = getTrackKey(track);
      return !!(k && favMap.has(k));
    },
    setLoved(track, loved) {
      const k = getTrackKey(track);
      if (!k) return false;
      if (loved) {
        favMap.set(k, {
          key: k,
          path: track.path || '',
          subsong: track.subsong || 0,
          title: track.title || '',
          artist: track.artist || '',
          album: track.album || '',
          addedAt: Date.now(),
        });
      } else {
        favMap.delete(k);
      }
      persistFavs();
      notifyFavChange();
      return loved;
    },
    toggle(track) {
      const next = !this.isLoved(track);
      return this.setLoved(track, next);
    },
    setBatchLoved(tracks, loved) {
      if (!Array.isArray(tracks) || !tracks.length) return 0;
      let count = 0;
      for (const tr of tracks) {
        const k = getTrackKey(tr);
        if (!k) continue;
        if (loved) {
          favMap.set(k, {
            key: k,
            path: tr.path || '',
            subsong: tr.subsong || 0,
            title: tr.title || '',
            artist: tr.artist || '',
            album: tr.album || '',
            addedAt: Date.now(),
          });
          count++;
        } else if (favMap.delete(k)) {
          count++;
        }
      }
      persistFavs();
      notifyFavChange();
      return count;
    },
    getAll() {
      return Array.from(favMap.values());
    },
    count() {
      return favMap.size;
    },
    onChange(fn) {
      favListeners.add(fn);
      return () => favListeners.delete(fn);
    },
  };

  // ==================== 2. Tag & ReplayGain Tools ====================
  const STANDARD_TAG_FIELDS = [
    { key: 'TITLE', label: '标题 (TITLE)', singleOnly: true },
    { key: 'ARTIST', label: '艺术家 (ARTIST)' },
    { key: 'ALBUM', label: '专辑 (ALBUM)' },
    { key: 'ALBUM ARTIST', label: '专辑艺术家 (ALBUM ARTIST)' },
    { key: 'DATE', label: '年份 / 日期 (DATE)' },
    { key: 'GENRE', label: '流派 (GENRE)' },
    { key: 'TRACKNUMBER', label: '音轨号 (TRACKNUMBER)', singleOnly: true },
    { key: 'TOTALTRACKS', label: '总音轨数 (TOTALTRACKS)' },
    { key: 'DISCNUMBER', label: '碟号 (DISCNUMBER)' },
    { key: 'TOTALDISCS', label: '总碟数 (TOTALDISCS)' },
    { key: 'COMPOSER', label: '作曲家 (COMPOSER)' },
    { key: 'COMMENT', label: '注释 (COMMENT)' },
  ];

  const RG_TAG_KEYS = [
    'REPLAYGAIN_TRACK_GAIN',
    'REPLAYGAIN_TRACK_PEAK',
    'REPLAYGAIN_ALBUM_GAIN',
    'REPLAYGAIN_ALBUM_PEAK',
  ];

  const STD_KEY_SET = new Set([
    ...STANDARD_TAG_FIELDS.map((f) => f.key.toUpperCase()),
    ...RG_TAG_KEYS,
  ]);

  let hostApi = null;
  let singleState = null; // { track, playlistIdx, origTags, extraRows }
  let batchState = null;  // { tracks, playlistIdx, tab, origMetaList, rgRows }
  let deleteState = null; // { tracks, playlistIdx }

  function esc(s) {
    return hostApi?.escHtml ? hostApi.escHtml(s) : String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function isHost() {
    return !!(hostApi?.getHostAvailable && hostApi.getHostAvailable());
  }

  function trackPathWithSubsong(tr) {
    if (!tr || !tr.path) return '';
    if (tr.subsong && Number(tr.subsong) > 0 && !String(tr.path).includes('|subsong:')) {
      return `${tr.path}|subsong:${tr.subsong}`;
    }
    return tr.path;
  }

  function tagValToString(v) {
    if (v == null) return '';
    if (Array.isArray(v)) return v.map((x) => String(x ?? '')).filter(Boolean).join('; ');
    return String(v);
  }

  function normalizeTagMap(rawTags) {
    const out = new Map(); // UPPER_KEY -> { rawKey, value }
    if (!rawTags || typeof rawTags !== 'object') return out;
    for (const [k, v] of Object.entries(rawTags)) {
      const up = String(k).trim().toUpperCase();
      if (!up) continue;
      out.set(up, { rawKey: k, value: tagValToString(v) });
    }
    return out;
  }

  function fallbackTagsFromTrack(tr) {
    const m = new Map();
    const put = (k, v) => { if (v !== undefined && v !== null && String(v) !== '') m.set(k, { rawKey: k, value: String(v) }); };
    put('TITLE', tr.title);
    put('ARTIST', tr.artist);
    put('ALBUM', tr.album);
    put('ALBUM ARTIST', tr.albumArtist);
    put('DATE', tr.date);
    put('GENRE', tr.genre);
    put('TRACKNUMBER', tr.trackNumber);
    put('TOTALTRACKS', tr.totalTracks);
    put('DISCNUMBER', tr.discNumber);
    put('TOTALDISCS', tr.totalDiscs);
    put('COMPOSER', tr.composer);
    put('COMMENT', tr.comment);
    return m;
  }

  function parseGainDb(str) {
    if (str === null || str === undefined) return NaN;
    const m = String(str).trim().match(/^([+-]?\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : NaN;
  }

  function formatGainDb(val) {
    const s = String(val ?? '').trim();
    if (!s) return '';
    const num = parseGainDb(s);
    if (!Number.isFinite(num)) return s;
    const sign = num >= 0 ? '+' : '';
    return `${sign}${num.toFixed(2)} dB`;
  }

  function formatPeak(val) {
    const s = String(val ?? '').trim();
    if (!s) return '';
    const num = parseFloat(s);
    if (!Number.isFinite(num) || num < 0) return s;
    return num.toFixed(6);
  }

  function extractRgRow(entry, fallbackTrack) {
    if (!entry) return { path: fallbackTrack?.path || '', hasReplayGain: false, trackGain: '', trackPeak: '', albumGain: '', albumPeak: '' };
    const tg = entry.trackGain || (Number.isFinite(entry.trackGainRaw) ? formatGainDb(entry.trackGainRaw) : '');
    const tp = entry.trackPeak || (Number.isFinite(entry.trackPeakRaw) ? formatPeak(entry.trackPeakRaw) : '');
    const ag = entry.albumGain || (Number.isFinite(entry.albumGainRaw) ? formatGainDb(entry.albumGainRaw) : '');
    const ap = entry.albumPeak || (Number.isFinite(entry.albumPeakRaw) ? formatPeak(entry.albumPeakRaw) : '');
    return {
      path: entry.path || fallbackTrack?.path || '',
      hasReplayGain: !!(entry.hasReplayGain || tg || ag),
      trackGain: tg,
      trackPeak: tp,
      albumGain: ag,
      albumPeak: ap,
    };
  }

  // ==================== Chinese/English Safe Context Menu Dispatcher ====================
  async function findAndRunContextMenuCommand(tracks, playlistIdx, matchFn) {
    if (!isHost() || !global.fb?.menu) return { success: false, error: 'host unavailable' };
    const indices = tracks
      .map((t) => t.index)
      .filter((i) => typeof i === 'number' && i >= 0);

    let mode = 'selection';
    let handles = null;
    if (indices.length && typeof playlistIdx === 'number' && global.fb.playlist?.setSelection) {
      await global.fb.playlist.setSelection(playlistIdx, indices, true).catch(() => {});
    } else {
      mode = 'handles';
      handles = tracks.map(trackPathWithSubsong).filter(Boolean);
      if (!handles.length) return { success: false, error: 'no paths' };
    }

    const menuOpts = handles ? { mode: 'handles', handles } : { mode };
    const tree = await global.fb.menu.getContextMenu(menuOpts).catch(() => null);
    const items = tree?.items || [];

    const walk = (nodes, trail = '') => {
      for (const n of nodes || []) {
        const label = String(n.displayLabel || n.label || '');
        const path = String(n.displayPath || n.path || (trail ? `${trail}/${label}` : label));
        if (n.type === 'command' && matchFn(label, path, n)) {
          return n;
        }
        if (Array.isArray(n.children)) {
          const hit = walk(n.children, path);
          if (hit) return hit;
        }
      }
      return null;
    };

    const hit = walk(items);
    if (!hit) return { success: false, error: 'command not found' };

    if (hit.commandId != null && global.fb.menu.runContextCommandById) {
      const r = await global.fb.menu.runContextCommandById(hit.commandId, {
        ...menuOpts,
        ...(hit.path ? { expectPath: hit.path } : {}),
        ...(tree?.targetKey ? { expectTarget: tree.targetKey } : {}),
      }).catch(() => null);
      if (r && r.success !== false) return r;
    }

    const cmd = hit.guid || hit.path || hit.displayPath || hit.label;
    return await global.fb.menu.runContextCommand(cmd, {
      ...menuOpts,
      ...(hit.subGuid ? { subGuid: hit.subGuid } : {}),
    }).catch(() => ({ success: false }));
  }

  async function runReplayGainScan(tracks, mode = 'album', playlistIdx = null) {
    if (!tracks?.length) return false;
    if (!isHost()) {
      hostApi?.toast(`预览模式：将对 ${tracks.length} 首曲目执行「${mode === 'album' ? '整张专辑' : '逐首单曲'}」增益扫描`);
      return true;
    }
    const paths = tracks.map(trackPathWithSubsong).filter(Boolean);
    if (!paths.length) return false;

    // 1. Try native fb.replaygain.scan first
    if (global.fb?.replaygain?.scan) {
      const res = await global.fb.replaygain.scan(paths, { mode }).catch(() => null);
      if (res && res.success !== false) {
        hostApi?.toast(`已启动${mode === 'album' ? '整张专辑' : '单曲'}播放增益扫描（${paths.length} 首）`);
        return true;
      }
    }

    // 2. Chinese / Localized foobar2000 context-menu fallback!
    const matchFn = mode === 'album'
      ? (label, path) => /replaygain|播放增益/i.test(path) && (/single\s*album|单个专辑|作为一张专辑|整张专辑|专辑增益/i.test(label) || /single\s*album|单个专辑/i.test(path))
      : (label, path) => /replaygain|播放增益/i.test(path) && (/per-file|逐个文件|按音轨|单曲增益|音轨增益/i.test(label) || /per-file|逐个文件/i.test(path));

    const r = await findAndRunContextMenuCommand(tracks, playlistIdx, matchFn);
    if (r && r.success !== false) {
      hostApi?.toast(`已调用 foobar2000 扫描${mode === 'album' ? '专辑' : '音轨'}播放增益（${paths.length} 首）`);
      return true;
    }

    hostApi?.toast('未找到播放增益扫描组件（请确认已安装标准 ReplayGain 组件）');
    return false;
  }

  async function runReplayGainClear(tracks, playlistIdx = null) {
    if (!tracks?.length) return false;
    if (!isHost()) {
      hostApi?.toast(`预览模式：已清除 ${tracks.length} 首曲目的播放增益`);
      return true;
    }
    const paths = tracks.map(trackPathWithSubsong).filter(Boolean);
    if (!paths.length) return false;

    if (global.fb?.replaygain?.clear) {
      const res = await global.fb.replaygain.clear(paths).catch(() => null);
      if (res && res.success !== false) {
        hostApi?.toast(`已清除 ${paths.length} 首曲目的播放增益`);
        return true;
      }
    }

    const r = await findAndRunContextMenuCommand(
      tracks,
      playlistIdx,
      (label, path) => /replaygain|播放增益/i.test(path) && /remove|移除|清除/i.test(label)
    );
    if (r && r.success !== false) {
      hostApi?.toast(`已移除 ${paths.length} 首曲目的播放增益`);
      return true;
    }
    hostApi?.toast('清除播放增益失败');
    return false;
  }

  async function openNativeReplayGainEditor(tracks, playlistIdx = null) {
    if (!tracks?.length) return;
    if (!isHost()) {
      hostApi?.toast('预览模式：将打开 foobar2000 原生“编辑播放增益信息”对话框');
      return;
    }
    const r = await findAndRunContextMenuCommand(
      tracks,
      playlistIdx,
      (label, path) => /replaygain|播放增益/i.test(path) && /edit|编辑/i.test(label)
    );
    if (!r || r.success === false) {
      hostApi?.toast('未找到原生“编辑播放增益信息”入口，可直接使用当前面板手动写入');
    }
  }

  async function openNativeProperties(track, playlistIdx = null) {
    if (!isHost() || !track) {
      hostApi?.toast('预览模式：将打开 foobar2000 原生属性窗口');
      return;
    }
    const r = await findAndRunContextMenuCommand(
      [track],
      playlistIdx,
      (label) => /^(properties|属性|\u5c5e\u6027)$/i.test(label.replace(/&/g, '').replace(/\.\.\.$/, '').trim())
    );
    if (!r || r.success === false) {
      const r1 = await global.fb.menu.runContextCommand('Properties', { mode: 'selection' }).catch(() => null);
      if (!r1 || r1.success === false) {
        await global.fb.menu.runContextCommand('属性', { mode: 'selection' }).catch(() => {});
      }
    }
  }

  function sanitizeTagPayload(rawTags) {
    const out = {};
    for (const [k, v] of Object.entries(rawTags || {})) {
      const cleanKey = String(k || '').replace(/\0/g, '').trim();
      if (!cleanKey) continue;
      if (Array.isArray(v)) {
        const cleanArr = v.map((x) => String(x ?? '').replace(/\0/g, '').trim()).filter(Boolean);
        out[cleanKey] = cleanArr; // empty array [] removes the tag
      } else if (v === null || v === undefined) {
        out[cleanKey] = [];
      } else {
        const s = String(v).replace(/\0/g, '').trim();
        out[cleanKey] = s === '' ? [] : s;
      }
    }
    return out;
  }

  function isWavPath(p) {
    return /\.wave?$/i.test(String(p || '').replace(/\|subsong:\d+$/, '').trim());
  }

  function isCuePath(p) {
    return /\.cue$/i.test(String(p || '').replace(/\|subsong:\d+$/, '').trim());
  }

  function isSacdPath(p) {
    return /\.(dff|iso)$/i.test(String(p || '').replace(/\|subsong:\d+$/, '').trim());
  }

  function isWavNonAsciiError(res) {
    const msg = String(res?.error || res?.message || '');
    const reason = String(res?.details?.reason || res?.reason || '');
    const code = String(res?.code || '');
    return reason === 'wavInfoNonAscii'
      || /wavInfoNonAscii|RIFF INFO|non-ASCII/i.test(msg)
      || (code === 'NOT_SUPPORTED' && /wav/i.test(msg));
  }

  function isArchiveOrStreamPath(rawPath) {
    const p = String(rawPath || '').trim();
    if (!p) return false;
    if (/^(unpack|zip|rar|7z|gzip|tar|http|https|ftp|cdda):\/\//i.test(p)) return true;
    return false;
  }

  // Convert foobar2000 playable location ("file://D:\Music\...\foo.wav", "file:///D:/...", "|subsong:1")
  // into a real OS filesystem path suitable for fb.file.* APIs.
  function toFsPath(rawPath) {
    let p = String(rawPath || '').replace(/\|subsong:\d+$/i, '').trim();
    if (!p) return '';
    if (isArchiveOrStreamPath(p)) return '';
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\//i, '');
      // RFC 8089 file:///C:/... -> C:/...
      if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
    }
    return p;
  }

  async function resolveExistingFsPath(track) {
    const raw = String(track?.path || '').trim();
    if (!raw) return { path: '', error: '文件路径无效' };
    if (isArchiveOrStreamPath(raw)) {
      return { path: '', error: '该文件位于压缩包或网络流中，不支持直接写入标签，请先解压为本地文件' };
    }

    const candidates = [];
    const pushCand = (c) => {
      const s = String(c || '').trim();
      if (s && !candidates.includes(s)) candidates.push(s);
    };

    // 1. Direct stripped filesystem path (handles standard "file://G:\..." without touching literal '%' chars)
    if (!/^file-relative:\/\//i.test(raw)) {
      const primary = toFsPath(raw);
      pushCand(primary);
      if (primary.includes('/')) pushCand(primary.replace(/\//g, '\\'));
    }

    // 2. Ask foobar2000 titleformat for canonical OS %path% (handles file-relative:// and any exotic scheme!)
    if (global.fb?.titleformat?.eval && (!candidates.length || /^file-relative:\/\//i.test(raw))) {
      const tfRes = await global.fb.titleformat.eval('%path%', raw).catch(() => null);
      const tfPath = toFsPath(tfRes?.value ?? tfRes?.result ?? (typeof tfRes === 'string' ? tfRes : ''));
      pushCand(tfPath);
    }

    // If fb.file.exists is unavailable, trust the first normalized candidate
    if (!global.fb?.file?.exists) {
      return candidates.length ? { path: candidates[0] } : { path: '', error: '无法解析本地文件路径' };
    }

    const probeExists = async (cand) => {
      const ex = await global.fb.file.exists(cand).catch(() => null);
      if (!ex || (typeof ex.exists !== 'boolean' && typeof ex.isFile !== 'boolean')) return 'unknown';
      if ((ex.exists === true || ex.isFile === true) && ex.isDirectory !== true) return 'yes';
      return 'no';
    };

    let sawExplicitNo = false;
    for (const cand of candidates) {
      const st = await probeExists(cand);
      if (st === 'yes') return { path: cand };
      if (st === 'no') sawExplicitNo = true;
    }

    if (!sawExplicitNo && candidates.length) {
      return { path: candidates[0] };
    }

    // Fallback A: query foobar2000 %path% if not yet queried
    if (global.fb?.titleformat?.eval) {
      const tfRes = await global.fb.titleformat.eval('%path%', raw).catch(() => null);
      const tfPath = toFsPath(tfRes?.value ?? tfRes?.result ?? (typeof tfRes === 'string' ? tfRes : ''));
      if (tfPath && !candidates.includes(tfPath)) {
        if ((await probeExists(tfPath)) === 'yes') return { path: tfPath };
      }
    }

    // Fallback B: percent-decoded URI path (only if literal path wasn't found)
    for (const cand of candidates) {
      if (/%[0-9a-f]{2}/i.test(cand)) {
        try {
          const dec = decodeURIComponent(cand);
          if (dec && dec !== cand && (await probeExists(dec)) === 'yes') {
            return { path: dec };
          }
        } catch {}
      }
    }

    return { path: candidates[0] || '', error: `找不到本地文件：${candidates[0] || raw}` };
  }

  // Fast table-driven Base64 codec (20-50x faster than bridge.global.js indexOf loop on 60MB WAVs!)
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_DEC = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i++) B64_DEC[B64_CHARS.charCodeAt(i)] = i;

  function fastBase64ToBytes(b64) {
    const s = String(b64 || '').replace(/^base64:/i, '').trim();
    const len = s.length;
    if (!len) return new Uint8Array(0);
    let pad = 0;
    if (s.charCodeAt(len - 1) === 61) pad++;
    if (len > 1 && s.charCodeAt(len - 2) === 61) pad++;
    const outLen = ((len * 3) >>> 2) - pad;
    const out = new Uint8Array(outLen);
    let o = 0;
    for (let i = 0; i < len; i += 4) {
      const c0 = s.charCodeAt(i);
      const c1 = s.charCodeAt(i + 1);
      const c2 = s.charCodeAt(i + 2);
      const c3 = s.charCodeAt(i + 3);
      const a = c0 < 128 ? B64_DEC[c0] : -1;
      const b = c1 < 128 ? B64_DEC[c1] : -1;
      const c = c2 === 61 ? 0 : (c2 < 128 ? B64_DEC[c2] : -1);
      const d = c3 === 61 ? 0 : (c3 < 128 ? B64_DEC[c3] : -1);
      if (a < 0 || b < 0 || c < 0 || d < 0) throw new Error('Base64 二进制内容格式无效');
      const tri = (a << 18) | (b << 12) | (c << 6) | d;
      if (o < outLen) out[o++] = (tri >>> 16) & 0xff;
      if (o < outLen) out[o++] = (tri >>> 8) & 0xff;
      if (o < outLen) out[o++] = tri & 0xff;
    }
    return out;
  }

  function fastBytesToBase64(bytes) {
    const len = bytes.length;
    if (!len) return '';
    const CHUNK = 24576; // divisible by 3 -> 32768 base64 chars per chunk
    const parts = [];
    for (let start = 0; start < len; start += CHUNK) {
      const end = Math.min(len, start + CHUNK);
      const out = new Array(Math.ceil((end - start) / 3) * 4);
      let oi = 0;
      for (let i = start; i < end; i += 3) {
        const b0 = bytes[i];
        const rem = end - i;
        const b1 = rem > 1 ? bytes[i + 1] : 0;
        const b2 = rem > 2 ? bytes[i + 2] : 0;
        out[oi++] = B64_CHARS[b0 >>> 2];
        out[oi++] = B64_CHARS[((b0 & 3) << 4) | (b1 >>> 4)];
        out[oi++] = rem > 1 ? B64_CHARS[((b1 & 15) << 2) | (b2 >>> 6)] : '=';
        out[oi++] = rem > 2 ? B64_CHARS[b2 & 63] : '=';
      }
      parts.push(out.join(''));
    }
    return parts.join('');
  }

  async function readFileBytesFast(fsPath) {
    if (global.fb?.file?.read) {
      const res = await global.fb.file.read(fsPath, { encoding: 'binary' });
      if (res && res.success === false) {
        throw new Error(res.error || '读取文件失败');
      }
      if (typeof res?.content === 'string') {
        return fastBase64ToBytes(res.content);
      }
    }
    if (global.fb?.file?.readBinary) {
      return await global.fb.file.readBinary(fsPath);
    }
    throw new Error('当前宿主不支持二进制文件读取');
  }

  async function writeFileBytesFast(fsPath, bytes, opts = { atomic: true }) {
    if (global.fb?.file?.write) {
      const b64 = fastBytesToBase64(bytes);
      const wr = await global.fb.file.write(fsPath, `base64:${b64}`, {
        ...opts,
        encoding: 'binary',
      });
      return wr;
    }
    if (global.fb?.file?.writeBinary) {
      return await global.fb.file.writeBinary(fsPath, bytes, opts);
    }
    return { success: false, error: '当前宿主不支持二进制文件写入' };
  }

  // ==================== WAV RIFF + ID3v2.3 UTF-16LE Binary Tag Writer ====================
  function encodeUtf16LeWithBom(str) {
    const s = String(str || '');
    const out = new Uint8Array(2 + s.length * 2);
    out[0] = 0xff;
    out[1] = 0xfe;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      out[2 + i * 2] = code & 0xff;
      out[3 + i * 2] = (code >> 8) & 0xff;
    }
    return out;
  }

  function encodeAsciiBytes(str) {
    const s = String(str || '');
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0x7f;
    return out;
  }

  function concatUint8Arrays(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  function writeSyncsafe32(n) {
    return new Uint8Array([
      (n >>> 21) & 0x7f,
      (n >>> 14) & 0x7f,
      (n >>> 7) & 0x7f,
      n & 0x7f,
    ]);
  }

  function readSyncsafe32(bytes, off) {
    return ((bytes[off] & 0x7f) << 21)
      | ((bytes[off + 1] & 0x7f) << 14)
      | ((bytes[off + 2] & 0x7f) << 7)
      | (bytes[off + 3] & 0x7f);
  }

  function readUint32BE(bytes, off) {
    return ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
  }

  function readUint32LE(bytes, off) {
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
  }

  function writeUint32BE(n) {
    return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  }

  function writeUint32LE(n) {
    return new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
  }

  function buildId3v23Frame(frameId, payloadBytes) {
    const header = new Uint8Array(10);
    for (let i = 0; i < 4; i++) header[i] = frameId.charCodeAt(i) & 0xff;
    header.set(writeUint32BE(payloadBytes.length), 4);
    header[8] = 0;
    header[9] = 0;
    return concatUint8Arrays([header, payloadBytes]);
  }

  function buildId3v23TextFrame(frameId, text) {
    const u16 = encodeUtf16LeWithBom(text);
    const payload = new Uint8Array(1 + u16.length);
    payload[0] = 0x01; // UTF-16 with BOM
    payload.set(u16, 1);
    return buildId3v23Frame(frameId, payload);
  }

  function buildId3v23TxxxFrame(desc, value) {
    const dBytes = encodeUtf16LeWithBom(desc);
    const vBytes = encodeUtf16LeWithBom(value);
    const payload = new Uint8Array(1 + dBytes.length + 2 + vBytes.length);
    payload[0] = 0x01;
    payload.set(dBytes, 1);
    // UTF-16 null terminator (00 00) already 0 in Uint8Array
    payload.set(vBytes, 1 + dBytes.length + 2);
    return buildId3v23Frame('TXXX', payload);
  }

  function buildId3v23CommFrame(text) {
    const vBytes = encodeUtf16LeWithBom(text);
    // encoding(1) + lang('eng',3) + empty desc BOM+NUL(4) + value
    const payload = new Uint8Array(1 + 3 + 4 + vBytes.length);
    payload[0] = 0x01;
    payload[1] = 0x65; payload[2] = 0x6e; payload[3] = 0x67; // 'eng'
    payload[4] = 0xff; payload[5] = 0xfe; payload[6] = 0x00; payload[7] = 0x00;
    payload.set(vBytes, 8);
    return buildId3v23Frame('COMM', payload);
  }

  function extractPreservedId3Frames(id3Bytes) {
    // Preserve APIC (artwork), USLT (lyrics), PRIV, UFID, POPM, etc. from existing ID3v2.3/2.4 chunk
    const preserved = [];
    if (!id3Bytes || id3Bytes.length < 10) return preserved;
    if (id3Bytes[0] !== 0x49 || id3Bytes[1] !== 0x44 || id3Bytes[2] !== 0x33) return preserved; // 'ID3'
    const ver = id3Bytes[3];
    if (ver !== 3 && ver !== 4) return preserved;
    const flags = id3Bytes[5];
    if (flags & 0x80) return preserved; // unsynchronised tag: skip risky raw copy
    const tagSize = readSyncsafe32(id3Bytes, 6);
    const end = Math.min(id3Bytes.length, 10 + tagSize);
    let pos = 10;
    if (flags & 0x40) {
      if (pos + 4 > end) return preserved;
      const extSz = ver === 4 ? readSyncsafe32(id3Bytes, pos) : readUint32BE(id3Bytes, pos);
      pos += (ver === 4 ? extSz : extSz + 4);
    }
    const PRESERVE_IDS = new Set([
      'APIC', 'USLT', 'SYLT', 'PRIV', 'UFID', 'POPM', 'GEOB', 'PCNT', 'WXXX', 'WOAR', 'MCDI',
    ]);
    while (pos + 10 <= end) {
      if (id3Bytes[pos] === 0) break; // padding
      const fid = String.fromCharCode(id3Bytes[pos], id3Bytes[pos + 1], id3Bytes[pos + 2], id3Bytes[pos + 3]);
      if (!/^[A-Z0-9]{4}$/.test(fid)) break;
      const fsize = ver === 4 ? readSyncsafe32(id3Bytes, pos + 4) : readUint32BE(id3Bytes, pos + 4);
      if (fsize <= 0 || pos + 10 + fsize > end) break;
      if (PRESERVE_IDS.has(fid)) {
        if (ver === 3) {
          // Keep original ID3v2.3 frame header + flags + payload verbatim (e.g. embedded APIC covers)
          preserved.push(id3Bytes.slice(pos, pos + 10 + fsize));
        } else {
          const body = id3Bytes.subarray(pos + 10, pos + 10 + fsize);
          preserved.push(buildId3v23Frame(fid, body));
        }
      }
      pos += 10 + fsize;
    }
    return preserved;
  }

  function buildWavId3v23Tag(mergedTagObj, preservedFrames) {
    const frames = [];
    const get = (k) => String(mergedTagObj[k] || '').trim();

    const stdMap = [
      ['TITLE', 'TIT2'],
      ['ARTIST', 'TPE1'],
      ['ALBUM', 'TALB'],
      ['ALBUM ARTIST', 'TPE2'],
      ['GENRE', 'TCON'],
      ['COMPOSER', 'TCOM'],
      ['PUBLISHER', 'TPUB'],
    ];
    const consumed = new Set(['TRACKNUMBER', 'TOTALTRACKS', 'DISCNUMBER', 'TOTALDISCS', 'DATE', 'COMMENT']);

    for (const [k, fid] of stdMap) {
      consumed.add(k);
      const val = get(k);
      if (val) frames.push(buildId3v23TextFrame(fid, val));
    }

    const trk = get('TRACKNUMBER');
    const totTrk = get('TOTALTRACKS');
    if (trk) frames.push(buildId3v23TextFrame('TRCK', totTrk ? `${trk}/${totTrk}` : trk));

    const disc = get('DISCNUMBER');
    const totDisc = get('TOTALDISCS');
    if (disc) frames.push(buildId3v23TextFrame('TPOS', totDisc ? `${disc}/${totDisc}` : disc));

    const dt = get('DATE');
    if (dt) {
      const ym = dt.match(/\d{4}/);
      if (ym) frames.push(buildId3v23TextFrame('TYER', ym[0]));
      if (!/^\d{4}$/.test(dt)) frames.push(buildId3v23TxxxFrame('DATE', dt));
    }

    const comm = get('COMMENT');
    if (comm) frames.push(buildId3v23CommFrame(comm));

    // All remaining tags (including REPLAYGAIN_*, custom tags, etc.) -> UTF-16 TXXX frames
    for (const [rawKey, rawVal] of Object.entries(mergedTagObj)) {
      const up = rawKey.toUpperCase();
      if (consumed.has(up)) continue;
      const val = String(rawVal || '').trim();
      if (!val) continue;
      frames.push(buildId3v23TxxxFrame(rawKey, val));
    }

    for (const pf of preservedFrames || []) frames.push(pf);

    const body = concatUint8Arrays(frames);
    const header = new Uint8Array(10);
    header[0] = 0x49; header[1] = 0x44; header[2] = 0x33; // 'ID3'
    header[3] = 0x03; header[4] = 0x00; header[5] = 0x00; // v2.3.0
    header.set(writeSyncsafe32(body.length), 6);
    return concatUint8Arrays([header, body]);
  }

  function buildAsciiRiffInfoChunk(mergedTagObj) {
    // Only mirror pure-ASCII values into LIST/INFO so legacy apps see them and non-ASCII NEVER turns into '?'
    const map = [
      ['TITLE', 'INAM'],
      ['ARTIST', 'IART'],
      ['ALBUM', 'IPRD'],
      ['DATE', 'ICRD'],
      ['GENRE', 'IGNR'],
      ['COMMENT', 'ICMT'],
      ['TRACKNUMBER', 'ITRK'],
    ];
    const subChunks = [];
    const isPureAscii = (s) => /^[\x20-\x7e]+$/.test(s);
    for (const [k, fid] of map) {
      const val = String(mergedTagObj[k] || '').trim();
      if (!val || !isPureAscii(val)) continue;
      const txt = encodeAsciiBytes(val);
      const dataLen = txt.length + 1; // NUL-terminated
      const paddedLen = dataLen + (dataLen % 2);
      const sub = new Uint8Array(8 + paddedLen);
      sub.set(encodeAsciiBytes(fid), 0);
      sub.set(writeUint32LE(dataLen), 4);
      sub.set(txt, 8);
      subChunks.push(sub);
    }
    if (!subChunks.length) return null;
    const inner = concatUint8Arrays([encodeAsciiBytes('INFO'), ...subChunks]);
    const head = new Uint8Array(8);
    head.set(encodeAsciiBytes('LIST'), 0);
    head.set(writeUint32LE(inner.length), 4);
    const pad = inner.length % 2 ? new Uint8Array([0]) : new Uint8Array(0);
    return concatUint8Arrays([head, inner, pad]);
  }

  function rewriteWavBytesWithId3v2(wavBytes, mergedTagObj) {
    if (!(wavBytes instanceof Uint8Array) || wavBytes.length < 12) {
      throw new Error('无效的 WAV 文件');
    }
    const fourcc = (off) => String.fromCharCode(wavBytes[off], wavBytes[off + 1], wavBytes[off + 2], wavBytes[off + 3]);
    if (fourcc(0) !== 'RIFF' || fourcc(8) !== 'WAVE') {
      throw new Error('不支持的 WAV 容器头（仅支持标准 RIFF/WAVE，不支持 RF64）');
    }

    const keptChunks = [];
    let preservedFrames = [];
    let pos = 12;
    while (pos + 8 <= wavBytes.length) {
      const cid = fourcc(pos);
      const csize = readUint32LE(wavBytes, pos + 4);
      const dataStart = pos + 8;
      const dataEnd = Math.min(wavBytes.length, dataStart + csize);
      const nextPos = dataStart + csize + (csize % 2);

      if (cid === 'id3 ' || cid === 'ID3 ') {
        const existing = extractPreservedId3Frames(wavBytes.subarray(dataStart, dataEnd));
        if (existing.length) preservedFrames = existing;
      } else if (cid === 'LIST' && dataEnd - dataStart >= 4 && fourcc(dataStart) === 'INFO') {
        // Drop old ASCII-only LIST/INFO chunk (rebuilt cleanly for ASCII fields only below)
      } else {
        // Keep fmt, data, fact, bext, cue, smpl, LIST/adtl, etc. byte-for-byte!
        const chunkSlice = wavBytes.subarray(pos, Math.min(wavBytes.length, nextPos));
        if (chunkSlice.length % 2 === 1) {
          keptChunks.push(concatUint8Arrays([chunkSlice, new Uint8Array([0])]));
        } else {
          keptChunks.push(chunkSlice);
        }
      }
      if (nextPos <= pos) break;
      pos = nextPos;
    }

    const id3Tag = buildWavId3v23Tag(mergedTagObj, preservedFrames);
    const id3Head = new Uint8Array(8);
    id3Head.set(encodeAsciiBytes('id3 '), 0);
    id3Head.set(writeUint32LE(id3Tag.length), 4);
    const id3Pad = id3Tag.length % 2 ? new Uint8Array([0]) : new Uint8Array(0);
    const id3Chunk = concatUint8Arrays([id3Head, id3Tag, id3Pad]);

    const infoChunk = buildAsciiRiffInfoChunk(mergedTagObj);

    const parts = [encodeAsciiBytes('RIFF'), new Uint8Array(4), encodeAsciiBytes('WAVE'), ...keptChunks];
    if (infoChunk) parts.push(infoChunk);
    parts.push(id3Chunk);

    const out = concatUint8Arrays(parts);
    if (out.length - 8 > 0xfffffffe) {
      throw new Error('WAV 文件超过 4GB RIFF 上限');
    }
    out.set(writeUint32LE(out.length - 8), 4);
    return out;
  }

  async function reloadTracksInfoInFb2k(tracks, playlistIdx) {
    if (!isHost()) return;
    // Try foobar2000 context menu "Tagging/Reload info from file(s)" (Chinese & English!)
    await findAndRunContextMenuCommand(
      tracks,
      playlistIdx,
      (label, path) => /reload info|重新载入信息|重载信息/i.test(label) || /reload info|重新载入信息/i.test(path)
    ).catch(() => {});
    // Also trigger direct raw metadata read to refresh cache
    if (global.fb?.metadata?.readRaw) {
      for (const tr of tracks) {
        if (tr?.path) await global.fb.metadata.readRaw(tr.path).catch(() => {});
      }
    }
  }

  function isSameTrackPath(a, b) {
    const na = toFsPath(a).replace(/\//g, '\\').toLowerCase();
    const nb = toFsPath(b).replace(/\//g, '\\').toLowerCase();
    return !!(na && nb && na === nb);
  }

  async function writeWavId3v2Tags(track, tagPatch, existingTagMap, playlistIdx) {
    if ((!global.fb?.file?.read && !global.fb?.file?.readBinary)
      || (!global.fb?.file?.write && !global.fb?.file?.writeBinary)) {
      return { success: false, error: '当前宿主不支持二进制文件读写，请点击「打开 fb2k 原生属性」修改' };
    }
    const resolved = await resolveExistingFsPath(track);
    if (!resolved.path || resolved.error) {
      return { success: false, error: `WAV ID3v2 写入失败：${resolved.error || '找不到本地文件'}` };
    }
    const fsPath = resolved.path;

    // Safety size check (95 MB raw -> ~126 MB Base64, safely inside WebView2 128 MB IPC ceiling)
    if (global.fb.file.getInfo) {
      const info = await global.fb.file.getInfo(fsPath).catch(() => null);
      const sz = info?.size ?? track.fileSize ?? 0;
      if (sz > 95 * 1024 * 1024) {
        return { success: false, error: 'WAV 文件大于 95MB（超出 WebView2 内存传输限制），请点击「打开 fb2k 原生属性」直接编辑' };
      }
    }

    // Merge existing tags + patch
    const merged = {};
    if (existingTagMap instanceof Map) {
      for (const [up, item] of existingTagMap.entries()) {
        if (item?.value) merged[item.rawKey || up] = item.value;
      }
    } else if (existingTagMap && typeof existingTagMap === 'object') {
      for (const [k, v] of Object.entries(existingTagMap)) {
        const s = tagValToString(v).trim();
        if (s) merged[k] = s;
      }
    }

    for (const [k, v] of Object.entries(tagPatch)) {
      const up = k.toUpperCase();
      for (const mk of Object.keys(merged)) {
        if (mk.toUpperCase() === up) delete merged[mk];
      }
      if (Array.isArray(v)) {
        const joined = v.filter(Boolean).join('; ').trim();
        if (joined) merged[k] = joined;
      } else if (String(v || '').trim()) {
        merged[k] = String(v).trim();
      }
    }

    try {
      const rawBytes = await readFileBytesFast(fsPath);
      const nextBytes = rewriteWavBytesWithId3v2(rawBytes, merged);
      let wr = await writeFileBytesFast(fsPath, nextBytes, { atomic: true }).catch((e) => ({ success: false, error: e?.message }));

      // If write failed while this exact WAV is actively playing (Windows file lock),
      // briefly release foobar2000's handle, commit atomically, then seamlessly resume at the same position!
      const snap = hostApi?.getPlaybackSnapshot?.();
      const lockedBySelf = (!wr || wr.success === false)
        && snap?.track?.path
        && (snap.state === 'playing' || snap.state === 'paused')
        && isSameTrackPath(snap.track.path, track.path)
        && global.fb?.player?.stop;

      let resumeAfter = null;
      if (lockedBySelf) {
        resumeAfter = { ...snap };
        await global.fb.player.stop().catch(() => {});
        await new Promise((r) => setTimeout(r, 220));
        wr = await writeFileBytesFast(fsPath, nextBytes, { atomic: true }).catch((e) => ({ success: false, error: e?.message }));
      }

      if (!wr || wr.success === false) {
        if (resumeAfter && resumeAfter.playingPlaylistIdx >= 0 && resumeAfter.playingTrackIdx >= 0 && global.fb?.playlist?.playTrack) {
          await global.fb.playlist.playTrack(resumeAfter.playingPlaylistIdx, resumeAfter.playingTrackIdx).catch(() => {});
          if (resumeAfter.position > 0.5 && global.fb?.player?.seek) {
            setTimeout(() => global.fb.player.seek(resumeAfter.position).catch(() => {}), 180);
          }
        }
        const errText = wr?.error || '文件可能正在播放中被占用或无写入权限';
        return { success: false, error: `WAV ID3v2 写入失败：${errText}` };
      }

      await reloadTracksInfoInFb2k([track], playlistIdx);

      if (resumeAfter && resumeAfter.playingPlaylistIdx >= 0 && resumeAfter.playingTrackIdx >= 0 && global.fb?.playlist?.playTrack) {
        await global.fb.playlist.playTrack(resumeAfter.playingPlaylistIdx, resumeAfter.playingTrackIdx).catch(() => {});
        if (resumeAfter.position > 0.5 && global.fb?.player?.seek) {
          setTimeout(() => {
            global.fb.player.seek(resumeAfter.position).catch(() => {});
            if (resumeAfter.state === 'paused' && global.fb?.player?.pause) {
              setTimeout(() => global.fb.player.pause().catch(() => {}), 80);
            }
          }, 180);
        } else if (resumeAfter.state === 'paused' && global.fb?.player?.pause) {
          setTimeout(() => global.fb.player.pause().catch(() => {}), 160);
        }
      }
      return { success: true, method: 'wav-id3v2' };
    } catch (e) {
      return { success: false, error: `WAV ID3v2 写入失败：${e?.message || String(e)}` };
    }
  }

  // ==================== CUE Sheet Text Tag Fallback Writer ====================
  async function writeCueSheetTags(track, tagPatch, playlistIdx) {
    if (!global.fb?.file?.read || !global.fb?.file?.write) {
      return { success: false, error: '无法读取 CUE 文件' };
    }
    const resolved = await resolveExistingFsPath(track);
    if (!resolved.path || resolved.error) {
      return { success: false, error: `无法读取 CUE 文件：${resolved.error || '路径无效'}` };
    }
    const cleanPath = resolved.path;
    const sub = Number(track.subsong || 0);
    const rd = await global.fb.file.read(cleanPath).catch(() => null);
    if (!rd || rd.success === false || typeof rd.content !== 'string') {
      return { success: false, error: '无法读取 CUE 文件内容' };
    }

    const lines = rd.content.split(/\r?\n/);
    const eol = rd.content.includes('\r\n') ? '\r\n' : '\n';
    const quote = (s) => `"${String(s || '').replace(/"/g, "'")}"`;

    // Locate target TRACK NN range (or header before first TRACK)
    let targetStart = 0;
    let targetEnd = lines.length;
    const firstTrackIdx = lines.findIndex((l) => /^\s*TRACK\s+\d+/i.test(l));
    if (sub > 0 && firstTrackIdx >= 0) {
      const trkRx = new RegExp(`^\\s*TRACK\\s+0?${sub}\\b`, 'i');
      const found = lines.findIndex((l) => trkRx.test(l));
      if (found >= 0) {
        targetStart = found + 1;
        let nextTrk = lines.length;
        for (let i = found + 1; i < lines.length; i++) {
          if (/^\s*(TRACK\s+\d+|FILE\s+)/i.test(lines[i])) { nextTrk = i; break; }
        }
        targetEnd = nextTrk;
      }
    }

    const headerEnd = firstTrackIdx >= 0 ? firstTrackIdx : lines.length;
    const upsertLine = (from, to, matchRx, newLine, indent) => {
      for (let i = from; i < to; i++) {
        if (matchRx.test(lines[i])) {
          if (newLine === null) { lines.splice(i, 1); return -1; }
          lines[i] = indent + newLine;
          return 0;
        }
      }
      if (newLine !== null) {
        lines.splice(from, 0, indent + newLine);
        return 1;
      }
      return 0;
    };

    const indent = sub > 0 ? '    ' : '';
    let hdrEnd = headerEnd;
    let tStart = targetStart;
    let tEnd = targetEnd;

    for (const [k, rawVal] of Object.entries(tagPatch)) {
      const up = k.toUpperCase();
      const val = Array.isArray(rawVal) ? rawVal.join('; ').trim() : String(rawVal || '').trim();
      const remove = !val;
      if (up === 'ALBUM') {
        const d = upsertLine(0, hdrEnd, /^\s*TITLE\s+/i, remove ? null : `TITLE ${quote(val)}`, '');
        hdrEnd += d; tStart += d; tEnd += d;
      } else if (up === 'ALBUM ARTIST') {
        const d = upsertLine(0, hdrEnd, /^\s*PERFORMER\s+/i, remove ? null : `PERFORMER ${quote(val)}`, '');
        hdrEnd += d; tStart += d; tEnd += d;
      } else if (up === 'TITLE' && sub > 0) {
        const d = upsertLine(tStart, tEnd, /^\s*TITLE\s+/i, remove ? null : `TITLE ${quote(val)}`, indent);
        tEnd += d;
      } else if (up === 'ARTIST' && sub > 0) {
        const d = upsertLine(tStart, tEnd, /^\s*PERFORMER\s+/i, remove ? null : `PERFORMER ${quote(val)}`, indent);
        tEnd += d;
      } else if (['DATE', 'GENRE', 'COMMENT', 'REPLAYGAIN_TRACK_GAIN', 'REPLAYGAIN_TRACK_PEAK', 'REPLAYGAIN_ALBUM_GAIN', 'REPLAYGAIN_ALBUM_PEAK'].includes(up)) {
        const isAlbumLevel = (up === 'DATE' || up === 'GENRE' || up.startsWith('REPLAYGAIN_ALBUM_'));
        const rx = new RegExp(`^\\s*REM\\s+${up}\\s+`, 'i');
        const lineVal = remove ? null : `REM ${up} ${/\s/.test(val) ? quote(val) : val}`;
        if (isAlbumLevel) {
          const d = upsertLine(0, hdrEnd, rx, lineVal, '');
          hdrEnd += d; tStart += d; tEnd += d;
        } else {
          const d = upsertLine(tStart, tEnd, rx, lineVal, indent);
          tEnd += d;
        }
      }
    }

    const wr = await global.fb.file.write(cleanPath, lines.join(eol), { atomic: true }).catch((e) => ({ success: false, error: e?.message }));
    if (!wr || wr.success === false) {
      return { success: false, error: `CUE 写入失败：${wr?.error || '无写入权限'}` };
    }
    await reloadTracksInfoInFb2k([track], playlistIdx);
    return { success: true, method: 'cue-text' };
  }

  // ==================== Unified Smart Single & Batch Tag Writers ====================
  async function writeSingleWithAsyncCheck(path, cleanTags, subOpts) {
    let off = null;
    let asyncDone = null;
    const normPath = String(path || '').replace(/\|subsong:\d+$/, '').toLowerCase();

    const waitPromise = new Promise((resolve) => {
      asyncDone = resolve;
    });

    if (typeof global.fb?.on === 'function') {
      off = global.fb.on('metadata:writeComplete', (ev) => {
        if (!ev) return;
        const evPath = String(ev.path || '').replace(/\|subsong:\d+$/, '').toLowerCase();
        if (!evPath || evPath === normPath || evPath.endsWith(normPath) || normPath.endsWith(evPath)) {
          asyncDone?.(ev);
        }
      });
    }

    const res = await global.fb.metadata.write(path, cleanTags, subOpts).catch((e) => ({ success: false, error: e?.message }));
    if (!res || res.success === false) {
      if (off) { try { off(); } catch {} }
      return res || { success: false, error: 'metadata.write 调用失败' };
    }

    // If host uses async dispatch (dispatched: true or message mentions writeComplete), wait briefly for actual disk outcome!
    const expectAsync = !!(res.dispatched || /writeComplete/i.test(String(res.message || '')));
    if (expectAsync && off) {
      const outcome = await Promise.race([
        waitPromise,
        new Promise((r) => setTimeout(() => r(null), 2200)),
      ]);
      try { off(); } catch {}
      if (outcome && outcome.success === false) {
        return { success: false, error: outcome.error || outcome.status || outcome.code || '异步写入失败', code: outcome.code };
      }
    } else if (off) {
      try { off(); } catch {}
    }
    return { success: true };
  }

  async function smartWriteSingleTrack(track, rawTagPatch, existingTagMap, playlistIdx) {
    const cleanTags = sanitizeTagPayload(rawTagPatch);
    if (!Object.keys(cleanTags).length) return { success: true, skipped: true };
    const subOpts = (track.subsong && Number(track.subsong) > 0) ? { cueIndex: Number(track.subsong) } : undefined;

    const res = await writeSingleWithAsyncCheck(track.path, cleanTags, subOpts);
    if (res.success) return { success: true, method: 'fb2k' };

    // Fallback 1: WAV non-ASCII refusal -> write UTF-16 ID3v2.3 chunk directly into WAV!
    if (isWavPath(track.path) && isWavNonAsciiError(res)) {
      return await writeWavId3v2Tags(track, cleanTags, existingTagMap, playlistIdx);
    }

    // Fallback 2: CUE sheet track -> update CUE text directly!
    if (isCuePath(track.path)) {
      const cueRes = await writeCueSheetTags(track, cleanTags, playlistIdx);
      if (cueRes.success) return cueRes;
    }

    // Helpful actionable diagnosis for SACD (.dff / .iso) or locked files
    if (isSacdPath(track.path)) {
      return {
        success: false,
        error: 'SACD (.dff / .iso) 未开启标签写入，请在「设置 → SACD → 原生 SACD 参数页」勾选「可编辑标签」',
      };
    }

    return res;
  }

  async function smartWriteBatchTracks(tracks, tagPatchPerTrack, origMetaList, playlistIdx) {
    const fbItems = [];
    const fbTrackIndices = [];
    tracks.forEach((tr, i) => {
      const cleanTags = sanitizeTagPayload(tagPatchPerTrack[i]);
      if (!tr?.path || !Object.keys(cleanTags).length) return;
      fbItems.push({
        path: tr.path,
        ...(tr.subsong && Number(tr.subsong) > 0 ? { cueIndex: Number(tr.subsong) } : {}),
        tags: cleanTags,
      });
      fbTrackIndices.push(i);
    });

    if (!fbItems.length) return { successCount: 0, failCount: 0, wavFixed: 0, errors: [] };

    const res = await global.fb.metadata.writeBatch(fbItems).catch((e) => ({ success: false, error: e?.message }));

    // Identify failed entries (especially WAV non-ASCII or CUE) and run transparent fallbacks!
    const errList = Array.isArray(res?.errors) ? res.errors : [];
    let okCount = typeof res?.successCount === 'number' ? res.successCount : (res?.success !== false ? fbItems.length : 0);
    let failCount = typeof res?.failCount === 'number' ? res.failCount : (res?.success === false ? fbItems.length : 0);
    let wavFixed = 0;
    const remainingErrors = [];

    // If whole batch failed without per-item errors (e.g. every file was a WAV)
    const retryQueue = [];
    if (errList.length) {
      for (const eObj of errList) {
        const idx = typeof eObj.index === 'number'
          ? eObj.index
          : fbItems.findIndex((it) => it.path === eObj.path);
        if (idx >= 0) retryQueue.push({ itemIdx: idx, errObj: eObj });
        else remainingErrors.push(eObj?.error || '未知错误');
      }
    } else if (res && res.success === false) {
      fbItems.forEach((_, idx) => retryQueue.push({ itemIdx: idx, errObj: res }));
      okCount = 0;
      failCount = fbItems.length;
    }

    for (const { itemIdx, errObj } of retryQueue) {
      const origIdx = fbTrackIndices[itemIdx];
      const tr = tracks[origIdx];
      const cleanTags = fbItems[itemIdx].tags;
      let recovered = false;

      if (isWavPath(tr.path) && (isWavNonAsciiError(errObj) || /NOT_SUPPORTED/i.test(String(errObj?.code || '')))) {
        let existing = origMetaList?.[origIdx];
        if (!existing && global.fb?.metadata?.read) {
          const mr = await global.fb.metadata.read(tr.path).catch(() => null);
          if (mr?.tags) existing = normalizeTagMap(mr.tags);
        }
        const wRes = await writeWavId3v2Tags(tr, cleanTags, existing || fallbackTagsFromTrack(tr), playlistIdx);
        if (wRes.success) {
          recovered = true;
          wavFixed++;
          okCount++;
          failCount = Math.max(0, failCount - 1);
        } else {
          remainingErrors.push(`${tr.title || tr.path}: ${wRes.error}`);
        }
      } else if (isCuePath(tr.path)) {
        const cRes = await writeCueSheetTags(tr, cleanTags, playlistIdx);
        if (cRes.success) {
          recovered = true;
          okCount++;
          failCount = Math.max(0, failCount - 1);
        } else {
          remainingErrors.push(`${tr.title || tr.path}: ${cRes.error}`);
        }
      }

      if (!recovered && !remainingErrors.length) {
        remainingErrors.push(errObj?.error || '写入失败');
      }
    }

    return { successCount: okCount, failCount, wavFixed, errors: remainingErrors };
  }

  // ==================== 3. Single-Track Manual Tag Editor ====================
  function renderSingleExtraTags() {
    const list = document.getElementById('te-extra-list');
    if (!list || !singleState) return;
    list.innerHTML = '';
    if (!singleState.extraRows.length) {
      list.innerHTML = '<div class="te-empty-hint">无其他自定义标签，可点击下方「+ 添加自定义字段」新增。</div>';
      return;
    }
    singleState.extraRows.forEach((row, idx) => {
      const el = document.createElement('div');
      el.className = `te-extra-row${row.removed ? ' removed' : ''}`;
      el.innerHTML = `
        <input type="text" class="glass-input te-ext-key" placeholder="字段名 (如 LYRICS / PUBLISHER)" value="${esc(row.key)}" ${row.isExisting ? 'readonly' : ''} />
        <input type="text" class="glass-input te-ext-val" placeholder="标签内容" value="${esc(row.value)}" ${row.removed ? 'disabled' : ''} />
        <button class="mini-btn te-ext-del" title="${row.removed ? '撤销删除' : '删除此字段'}">${row.removed ? '撤销' : '×'}</button>
      `;
      el.querySelector('.te-ext-key').addEventListener('input', (e) => {
        row.key = e.target.value.trim().toUpperCase();
      });
      el.querySelector('.te-ext-val').addEventListener('input', (e) => {
        row.value = e.target.value;
      });
      el.querySelector('.te-ext-del').addEventListener('click', () => {
        if (row.isExisting) {
          row.removed = !row.removed;
        } else {
          singleState.extraRows.splice(idx, 1);
        }
        renderSingleExtraTags();
      });
      list.appendChild(el);
    });
  }

  async function openSingleTagEditor(track, playlistIdx = null) {
    if (!track) return;
    const modal = document.getElementById('modal-tag-editor');
    if (!modal) return;

    const subOpts = track.subsong ? { cueIndex: track.subsong } : undefined;
    const fullPath = trackPathWithSubsong(track);

    // Header summary
    document.getElementById('te-track-title').textContent = track.title || track.path?.split(/[\\/]/).pop() || '未知曲目';
    document.getElementById('te-track-path').textContent = track.path || '(无文件路径)';
    const specParts = [
      track.codec ? String(track.codec).toUpperCase() : '',
      track.sampleRate ? hostApi.fmtSampleRate(track.sampleRate) : '',
      track.bitrate ? `${track.bitrate} kbps` : '',
      track.duration ? hostApi.fmtTime(track.duration) : '',
      track.fileSize ? hostApi.fmtSize(track.fileSize) : '',
    ].filter(Boolean);
    document.getElementById('te-track-spec').textContent = specParts.join(' · ') || '音频文件';

    // Load live metadata & ReplayGain
    let tagMap = fallbackTagsFromTrack(track);
    let rgInfo = { hasReplayGain: false, trackGain: '', trackPeak: '', albumGain: '', albumPeak: '' };

    if (isHost() && track.path) {
      const [metaRes, rgRes] = await Promise.all([
        global.fb.metadata?.read ? global.fb.metadata.read(track.path, subOpts).catch(() => null) : null,
        global.fb.replaygain?.get ? global.fb.replaygain.get([fullPath]).catch(() => null) : null,
      ]);
      if (metaRes && metaRes.success !== false && metaRes.tags && Object.keys(metaRes.tags).length) {
        tagMap = normalizeTagMap(metaRes.tags);
      }
      const rgArr = rgRes?.results || rgRes?.tracks || rgRes?.items || [];
      if (rgArr.length) {
        rgInfo = extractRgRow(rgArr[0], track);
      }
    }

    // Standard inputs
    const stdGrid = document.getElementById('te-std-grid');
    stdGrid.innerHTML = '';
    for (const f of STANDARD_TAG_FIELDS) {
      const val = tagMap.get(f.key)?.value ?? '';
      const wrap = document.createElement('label');
      wrap.className = `te-field${f.key === 'COMMENT' ? ' full' : ''}`;
      wrap.innerHTML = `
        <span>${esc(f.label)}</span>
        <input type="text" class="glass-input" data-tag-key="${esc(f.key)}" value="${esc(val)}" placeholder="未设置" />
      `;
      stdGrid.appendChild(wrap);
    }

    // ReplayGain inputs (prefer replaygain.get, fallback to raw tags)
    document.getElementById('te-rg-track-gain').value = rgInfo.trackGain || tagMap.get('REPLAYGAIN_TRACK_GAIN')?.value || '';
    document.getElementById('te-rg-track-peak').value = rgInfo.trackPeak || tagMap.get('REPLAYGAIN_TRACK_PEAK')?.value || '';
    document.getElementById('te-rg-album-gain').value = rgInfo.albumGain || tagMap.get('REPLAYGAIN_ALBUM_GAIN')?.value || '';
    document.getElementById('te-rg-album-peak').value = rgInfo.albumPeak || tagMap.get('REPLAYGAIN_ALBUM_PEAK')?.value || '';

    // Extra custom tags
    const extraRows = [];
    for (const [upKey, info] of tagMap.entries()) {
      if (!STD_KEY_SET.has(upKey)) {
        extraRows.push({ key: info.rawKey || upKey, origKey: upKey, value: info.value, isExisting: true, removed: false });
      }
    }

    singleState = {
      track,
      playlistIdx,
      subOpts,
      origTags: tagMap,
      origRg: {
        REPLAYGAIN_TRACK_GAIN: document.getElementById('te-rg-track-gain').value,
        REPLAYGAIN_TRACK_PEAK: document.getElementById('te-rg-track-peak').value,
        REPLAYGAIN_ALBUM_GAIN: document.getElementById('te-rg-album-gain').value,
        REPLAYGAIN_ALBUM_PEAK: document.getElementById('te-rg-album-peak').value,
      },
      extraRows,
    };

    renderSingleExtraTags();
    hostApi.openModal('modal-tag-editor');
  }

  async function saveSingleTagEditor() {
    if (!singleState) return;
    const { track, subOpts, origTags, origRg, extraRows } = singleState;
    const toWrite = {};
    const toRemove = [];

    // 1. Standard fields
    document.querySelectorAll('#te-std-grid [data-tag-key]').forEach((inp) => {
      const key = inp.dataset.tagKey;
      const nextVal = inp.value.trim();
      const origVal = (origTags.get(key)?.value ?? '').trim();
      if (nextVal !== origVal) {
        if (nextVal === '') toRemove.push(key);
        else toWrite[key] = nextVal;
      }
    });

    // 2. ReplayGain fields
    const rgVals = {
      REPLAYGAIN_TRACK_GAIN: formatGainDb(document.getElementById('te-rg-track-gain').value),
      REPLAYGAIN_TRACK_PEAK: formatPeak(document.getElementById('te-rg-track-peak').value),
      REPLAYGAIN_ALBUM_GAIN: formatGainDb(document.getElementById('te-rg-album-gain').value),
      REPLAYGAIN_ALBUM_PEAK: formatPeak(document.getElementById('te-rg-album-peak').value),
    };
    for (const [k, v] of Object.entries(rgVals)) {
      if (v !== (origRg[k] || '').trim()) {
        if (v === '') toRemove.push(k);
        else toWrite[k] = v;
      }
    }

    // 3. Extra custom tags
    for (const row of extraRows) {
      const k = String(row.key || '').trim();
      if (!k) continue;
      if (row.removed) {
        if (row.isExisting) toRemove.push(row.origKey || k);
        continue;
      }
      const nextVal = String(row.value || '').trim();
      const origVal = row.isExisting ? (origTags.get(row.origKey)?.value ?? '').trim() : '';
      if (!row.isExisting && nextVal !== '') {
        toWrite[k] = nextVal;
      } else if (row.isExisting && nextVal !== origVal) {
        if (nextVal === '') toRemove.push(row.origKey || k);
        else toWrite[k] = nextVal;
      }
    }

    const writeKeys = Object.keys(toWrite);
    if (!writeKeys.length && !toRemove.length) {
      hostApi.toast('标签未发生改动');
      hostApi.closeModal('modal-tag-editor');
      return;
    }

    const applyLocalSnapshot = () => {
      const mapToTrackProp = {
        TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', 'ALBUM ARTIST': 'albumArtist',
        DATE: 'date', GENRE: 'genre', TRACKNUMBER: 'trackNumber', COMPOSER: 'composer', COMMENT: 'comment',
      };
      for (const [k, prop] of Object.entries(mapToTrackProp)) {
        if (k in toWrite) track[prop] = toWrite[k];
        else if (toRemove.includes(k)) track[prop] = '';
      }
    };

    if (isHost() && track.path && global.fb?.metadata) {
      const btn = document.getElementById('btn-te-save');
      if (btn) { btn.disabled = true; btn.textContent = '写入中…'; }
      try {
        const payload = { ...toWrite };
        for (const rk of toRemove) payload[rk] = [];
        const res = await smartWriteSingleTrack(track, payload, origTags, singleState.playlistIdx);
        if (!res || res.success === false) {
          hostApi.toast(`标签写入失败：${res?.error || '文件可能为只读或不支持写入'}`, 4200);
          return;
        }
        applyLocalSnapshot();
        const suffix = res.method === 'wav-id3v2' ? '（WAV 已用 ID3v2 UTF-16 无损写入）'
          : res.method === 'cue-text' ? '（已写入 CUE 文件）' : '';
        hostApi.toast(`已保存标签（更新 ${writeKeys.length} 项${toRemove.length ? `，清除 ${toRemove.length} 项` : ''}）${suffix}`);
        hostApi.closeModal('modal-tag-editor');
        setTimeout(() => hostApi.refreshAfterWrite?.(), 350);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '保存标签'; }
      }
    } else {
      applyLocalSnapshot();
      hostApi.toast(`预览模式：已保存标签（更新 ${writeKeys.length} 项${toRemove.length ? `，清除 ${toRemove.length} 项` : ''}）`);
      hostApi.closeModal('modal-tag-editor');
      hostApi.refreshAfterWrite?.();
    }
  }

  // ==================== 4. Batch Tag & ReplayGain Editor ====================
  function switchBatchTab(tabName) {
    if (!batchState) return;
    batchState.tab = tabName;
    document.querySelectorAll('#modal-batch-edit [data-btab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.btab === tabName);
    });
    document.getElementById('be-panel-tags')?.classList.toggle('hidden', tabName !== 'tags');
    document.getElementById('be-panel-rg')?.classList.toggle('hidden', tabName !== 'replaygain');
  }

  function renderBatchRgTable() {
    const tbody = document.getElementById('be-rg-tbody');
    if (!tbody || !batchState) return;
    tbody.innerHTML = '';
    const rows = batchState.rgRows || [];
    batchState.tracks.forEach((tr, i) => {
      const rg = rows[i] || {};
      const trEl = document.createElement('tr');
      trEl.innerHTML = `
        <td class="be-col-idx">${i + 1}</td>
        <td class="be-col-name" title="${esc(tr.path || '')}">${esc(tr.title || tr.path?.split(/[\\/]/).pop() || '未知曲目')}</td>
        <td class="mono">${esc(rg.trackGain || '—')}</td>
        <td class="mono">${esc(rg.trackPeak || '—')}</td>
        <td class="mono accent">${esc(rg.albumGain || '—')}</td>
        <td class="mono">${esc(rg.albumPeak || '—')}</td>
      `;
      tbody.appendChild(trEl);
    });
  }

  async function refreshBatchRgData() {
    if (!batchState) return;
    const paths = batchState.tracks.map(trackPathWithSubsong).filter(Boolean);
    if (isHost() && paths.length && global.fb?.replaygain?.get) {
      const res = await global.fb.replaygain.get(paths).catch(() => null);
      const arr = res?.results || res?.tracks || res?.items || [];
      batchState.rgRows = batchState.tracks.map((tr, idx) => extractRgRow(arr[idx], tr));
    } else {
      batchState.rgRows = batchState.tracks.map((tr) => extractRgRow(tr._mockRg || null, tr));
    }
    renderBatchRgTable();

    // Load global ReplayGain playback settings too
    if (isHost() && global.fb?.replaygain?.getSettings) {
      const st = await global.fb.replaygain.getSettings().catch(() => null);
      if (st && st.success !== false) {
        const srcEl = document.getElementById('be-rg-src-mode');
        const procEl = document.getElementById('be-rg-proc-mode');
        const preWith = document.getElementById('be-rg-preamp-with');
        const preWithout = document.getElementById('be-rg-preamp-without');
        if (srcEl && st.sourceMode != null) srcEl.value = String(st.sourceMode);
        if (procEl && st.processingMode != null) procEl.value = String(st.processingMode);
        if (preWith && typeof st.preampWithRg === 'number') {
          preWith.value = String(st.preampWithRg);
          document.getElementById('be-rg-preamp-with-val').textContent = `${st.preampWithRg >= 0 ? '+' : ''}${st.preampWithRg.toFixed(1)} dB`;
        }
        if (preWithout && typeof st.preampWithoutRg === 'number') {
          preWithout.value = String(st.preampWithoutRg);
          document.getElementById('be-rg-preamp-without-val').textContent = `${st.preampWithoutRg >= 0 ? '+' : ''}${st.preampWithoutRg.toFixed(1)} dB`;
        }
      }
    }
  }

  async function openBatchEditor(tracks, { initialTab = 'tags', playlistIdx = null } = {}) {
    if (!Array.isArray(tracks) || !tracks.length) {
      hostApi?.toast('请先选择要批量处理的曲目');
      return;
    }

    const albums = Array.from(new Set(tracks.map((t) => (t.album || '').trim()).filter(Boolean)));
    const albumSummary = albums.length === 1 ? `专辑：${albums[0]}` : (albums.length > 1 ? `涵盖 ${albums.length} 张专辑` : '未指定专辑');
    document.getElementById('be-title').textContent = `批量处理曲目 (${tracks.length} 首)`;
    document.getElementById('be-sub').textContent = `${albumSummary} · 支持批量改标签、自动音轨编号与播放增益 (ReplayGain)`;

    // Build tags consensus
    let metaList = tracks.map((t) => fallbackTagsFromTrack(t));
    if (isHost() && global.fb?.metadata?.readBatch) {
      const paths = tracks.map(trackPathWithSubsong).filter(Boolean);
      const res = await global.fb.metadata.readBatch(paths).catch(() => null);
      const rows = res?.results || [];
      if (rows.length === tracks.length) {
        metaList = rows.map((r, i) => (r && r.success !== false && r.tags) ? normalizeTagMap(r.tags) : fallbackTagsFromTrack(tracks[i]));
      }
    }

    const batchFields = STANDARD_TAG_FIELDS.filter((f) => !f.singleOnly);
    const grid = document.getElementById('be-tag-grid');
    grid.innerHTML = '';
    for (const f of batchFields) {
      const vals = metaList.map((m) => (m.get(f.key)?.value ?? '').trim());
      const unique = Array.from(new Set(vals));
      const allSame = unique.length === 1;
      const commonVal = allSame ? unique[0] : '';
      const placeholder = allSame ? (commonVal ? '保持一致' : '留空不修改') : `<${unique.length} 个不同值 — 输入即可批量覆盖>`;

      const row = document.createElement('div');
      row.className = 'be-tag-row';
      row.innerHTML = `
        <label class="be-chk-wrap" title="勾选后将应用到所选全部曲目">
          <input type="checkbox" class="be-field-chk" data-bkey="${esc(f.key)}" />
          <span>${esc(f.label)}</span>
        </label>
        <input type="text" class="glass-input be-field-inp" data-bkey="${esc(f.key)}" value="${esc(commonVal)}" placeholder="${esc(placeholder)}" />
      `;
      const chk = row.querySelector('.be-field-chk');
      const inp = row.querySelector('.be-field-inp');
      inp.addEventListener('input', () => { chk.checked = true; });
      grid.appendChild(row);
    }

    // Reset auto-number & custom tag inputs
    const chkAutoNum = document.getElementById('be-auto-tracknum');
    if (chkAutoNum) chkAutoNum.checked = false;
    const custKey = document.getElementById('be-custom-key');
    const custVal = document.getElementById('be-custom-val');
    const custDel = document.getElementById('be-custom-del');
    if (custKey) custKey.value = '';
    if (custVal) custVal.value = '';
    if (custDel) custDel.checked = false;

    // Reset manual RG inputs
    ['be-rg-set-album-gain', 'be-rg-set-album-peak', 'be-rg-set-track-gain', 'be-rg-set-track-peak', 'be-rg-delta'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });

    batchState = {
      tracks,
      playlistIdx,
      tab: initialTab,
      origMetaList: metaList,
      rgRows: [],
    };

    switchBatchTab(initialTab);
    hostApi.openModal('modal-batch-edit');
    await refreshBatchRgData();
  }

  async function applyBatchTagChanges() {
    if (!batchState) return;
    const { tracks } = batchState;
    const sharedPatch = {}; // key -> string | []
    let patchCount = 0;

    document.querySelectorAll('#be-tag-grid .be-field-chk').forEach((chk) => {
      if (!chk.checked) return;
      const key = chk.dataset.bkey;
      const inp = document.querySelector(`#be-tag-grid .be-field-inp[data-bkey="${CSS.escape(key)}"]`);
      const val = (inp?.value || '').trim();
      sharedPatch[key] = val === '' ? [] : val;
      patchCount++;
    });

    const autoNum = !!document.getElementById('be-auto-tracknum')?.checked;
    const custKey = (document.getElementById('be-custom-key')?.value || '').trim().toUpperCase();
    const custVal = (document.getElementById('be-custom-val')?.value || '').trim();
    const custDel = !!document.getElementById('be-custom-del')?.checked;
    if (custKey) {
      sharedPatch[custKey] = (custDel || custVal === '') ? [] : custVal;
      patchCount++;
    }

    if (!patchCount && !autoNum) {
      hostApi.toast('请先勾选或编辑至少一个要批量修改的标签字段');
      return;
    }

    const patchList = [];
    const totalStr = String(tracks.length);
    tracks.forEach((tr, idx) => {
      const tags = { ...sharedPatch };
      if (autoNum) {
        tags.TRACKNUMBER = String(idx + 1);
        tags.TOTALTRACKS = totalStr;
      }
      if (typeof tags.ALBUM === 'string') tr.album = tags.ALBUM;
      if (typeof tags.ARTIST === 'string') tr.artist = tags.ARTIST;
      if (typeof tags['ALBUM ARTIST'] === 'string') tr.albumArtist = tags['ALBUM ARTIST'];
      if (typeof tags.DATE === 'string') tr.date = tags.DATE;
      if (typeof tags.GENRE === 'string') tr.genre = tags.GENRE;
      if (autoNum) tr.trackNumber = idx + 1;
      patchList.push(tags);
    });

    if (isHost() && tracks.some((t) => !!t.path) && global.fb?.metadata?.writeBatch) {
      const btn = document.getElementById('btn-be-save-tags');
      if (btn) { btn.disabled = true; btn.textContent = `正在写入 ${tracks.length} 首…`; }
      try {
        const res = await smartWriteBatchTracks(tracks, patchList, batchState.origMetaList, batchState.playlistIdx);
        if (!res.successCount && res.failCount > 0) {
          hostApi.toast(`批量写入失败：${res.errors[0] || '请检查文件写入权限'}`, 4200);
          return;
        }
        const wavNote = res.wavFixed > 0 ? `（含 ${res.wavFixed} 首 WAV ID3v2 Unicode 写入）` : '';
        hostApi.toast(res.failCount > 0
          ? `批量写入完成：成功 ${res.successCount} 首，失败 ${res.failCount} 首${wavNote}`
          : `已批量更新 ${res.successCount} 首曲目的标签${wavNote}`);
        setTimeout(() => hostApi.refreshAfterWrite?.(), 400);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '应用批量标签修改'; }
      }
    } else {
      hostApi.toast(`预览模式：已批量更新 ${tracks.length} 首曲目的标签`);
      hostApi.refreshAfterWrite?.();
    }
  }

  async function applyBatchManualReplayGain() {
    if (!batchState) return;
    const { tracks } = batchState;
    const ag = formatGainDb(document.getElementById('be-rg-set-album-gain').value);
    const ap = formatPeak(document.getElementById('be-rg-set-album-peak').value);
    const tg = formatGainDb(document.getElementById('be-rg-set-track-gain').value);
    const tp = formatPeak(document.getElementById('be-rg-set-track-peak').value);

    const tags = {};
    if (ag) tags.REPLAYGAIN_ALBUM_GAIN = ag;
    if (ap) tags.REPLAYGAIN_ALBUM_PEAK = ap;
    if (tg) tags.REPLAYGAIN_TRACK_GAIN = tg;
    if (tp) tags.REPLAYGAIN_TRACK_PEAK = tp;

    if (!Object.keys(tags).length) {
      hostApi.toast('请至少填写一项要批量写入的增益或峰值数值');
      return;
    }

    const patchList = [];
    tracks.forEach((tr, i) => {
      if (!batchState.rgRows[i]) batchState.rgRows[i] = { path: tr.path || '' };
      if (ag) batchState.rgRows[i].albumGain = ag;
      if (ap) batchState.rgRows[i].albumPeak = ap;
      if (tg) batchState.rgRows[i].trackGain = tg;
      if (tp) batchState.rgRows[i].trackPeak = tp;
      tr._mockRg = { ...batchState.rgRows[i], hasReplayGain: true };
      patchList.push({ ...tags });
    });

    if (isHost() && tracks.some((t) => !!t.path) && global.fb?.metadata?.writeBatch) {
      const res = await smartWriteBatchTracks(tracks, patchList, batchState.origMetaList, batchState.playlistIdx);
      if (!res.successCount && res.failCount > 0) {
        hostApi.toast(`写入增益标签失败：${res.errors[0] || '未知错误'}`, 4000);
        return;
      }
      hostApi.toast(`已为 ${res.successCount} 首曲目写入手动播放增益${res.wavFixed ? `（含 ${res.wavFixed} 首 WAV）` : ''}`);
      setTimeout(() => refreshBatchRgData(), 450);
    } else {
      renderBatchRgTable();
      hostApi.toast(`预览模式：已为 ${tracks.length} 首曲目写入手动播放增益`);
    }
  }

  async function applyBatchReplayGainDelta() {
    if (!batchState) return;
    const rawDelta = document.getElementById('be-rg-delta')?.value;
    const delta = parseGainDb(rawDelta);
    if (!Number.isFinite(delta) || delta === 0) {
      hostApi.toast('请输入非零的增益偏移量，例如 +1.5 或 -2.0');
      return;
    }
    const targetMode = document.getElementById('be-rg-delta-target')?.value || 'both';
    const { tracks, rgRows } = batchState;
    const patchList = [];

    tracks.forEach((tr, i) => {
      const row = rgRows[i] || {};
      const tags = {};
      if (targetMode === 'both' || targetMode === 'album') {
        const curA = parseGainDb(row.albumGain);
        const nextA = Number.isFinite(curA) ? curA + delta : delta;
        tags.REPLAYGAIN_ALBUM_GAIN = formatGainDb(nextA);
        row.albumGain = tags.REPLAYGAIN_ALBUM_GAIN;
      }
      if (targetMode === 'both' || targetMode === 'track') {
        const curT = parseGainDb(row.trackGain);
        const nextT = Number.isFinite(curT) ? curT + delta : delta;
        tags.REPLAYGAIN_TRACK_GAIN = formatGainDb(nextT);
        row.trackGain = tags.REPLAYGAIN_TRACK_GAIN;
      }
      rgRows[i] = row;
      tr._mockRg = { ...row, hasReplayGain: true };
      patchList.push(tags);
    });

    if (isHost() && tracks.some((t) => !!t.path) && global.fb?.metadata?.writeBatch) {
      const res = await smartWriteBatchTracks(tracks, patchList, batchState.origMetaList, batchState.playlistIdx);
      if (!res.successCount && res.failCount > 0) {
        hostApi.toast(`相对微调失败：${res.errors[0] || '未知错误'}`, 4000);
        return;
      }
      hostApi.toast(`已对 ${res.successCount} 首曲目应用 ${delta > 0 ? '+' : ''}${delta.toFixed(2)} dB 增益微调`);
      setTimeout(() => refreshBatchRgData(), 450);
    } else {
      renderBatchRgTable();
      hostApi.toast(`预览模式：已对 ${tracks.length} 首曲目应用 ${delta > 0 ? '+' : ''}${delta.toFixed(2)} dB 增益微调`);
    }
  }

  // ==================== 5. Safe Batch Delete Modal ====================
  function openBatchDeleteModal(tracks, playlistIdx) {
    if (!Array.isArray(tracks) || !tracks.length) {
      hostApi?.toast('请先选择要删除的曲目');
      return;
    }
    deleteState = { tracks, playlistIdx };
    document.getElementById('bd-title').textContent = `批量删除 ${tracks.length} 首曲目`;
    const previewNames = tracks.slice(0, 6).map((t) => `• ${t.title || t.path?.split(/[\\/]/).pop() || '未知曲目'}`);
    if (tracks.length > 6) previewNames.push(`… 以及其余 ${tracks.length - 6} 首曲目`);
    document.getElementById('bd-list-preview').textContent = previewNames.join('\n');

    const chkDisk = document.getElementById('bd-chk-disk');
    const okBtn = document.getElementById('btn-bd-confirm');
    if (chkDisk) chkDisk.checked = false;
    if (okBtn) {
      okBtn.textContent = `从播放列表移除 (${tracks.length} 首)`;
      okBtn.className = 'pill-btn primary';
    }
    hostApi.openModal('modal-batch-delete');
  }

  async function confirmBatchDelete() {
    if (!deleteState) return;
    const { tracks, playlistIdx } = deleteState;
    const alsoDeleteDisk = !!document.getElementById('bd-chk-disk')?.checked;
    const indices = tracks
      .map((t) => t.index)
      .filter((i) => typeof i === 'number' && i >= 0)
      .sort((a, b) => a - b);

    if (isHost()) {
      if (indices.length && global.fb?.playlist?.removeTracks) {
        const res = await global.fb.playlist.removeTracks(playlistIdx, indices).catch(() => null);
        if (res && res.success === false) {
          hostApi.toast(`移除失败：${res.error || '未知错误'}`);
          return;
        }
      }

      if (alsoDeleteDisk && global.fb?.file?.delete) {
        const diskPaths = Array.from(new Set(
          tracks
            .filter((t) => t.path && !t.subsong && !/\.(cue|iso)$/i.test(t.path) && !isArchiveOrStreamPath(t.path))
            .map((t) => toFsPath(t.path))
            .filter(Boolean)
        ));
        let deleted = 0;
        let failed = 0;
        for (const p of diskPaths) {
          const r = await global.fb.file.delete(p).catch(() => null);
          if (r && r.success !== false) deleted++;
          else failed++;
        }
        hostApi.toast(failed > 0
          ? `已从列表移除 ${tracks.length} 首，硬盘删除 ${deleted} 个文件（${failed} 个失败）`
          : `已从列表移除并永久删除 ${deleted} 个音频文件`);
      } else {
        hostApi.toast(`已从播放列表移除 ${tracks.length} 首曲目`);
      }
    } else {
      hostApi.toast(`预览模式：已${alsoDeleteDisk ? '从列表与磁盘删除' : '从播放列表移除'} ${tracks.length} 首曲目`);
    }

    hostApi.closeModal('modal-batch-delete');
    hostApi.onBatchDeleted?.(tracks, indices);
    deleteState = null;
  }

  // ==================== Bind Modal Events Once ====================
  function bindTagToolModals() {
    // Single-track tag editor
    document.getElementById('btn-te-add-extra')?.addEventListener('click', () => {
      if (!singleState) return;
      singleState.extraRows.push({ key: '', origKey: '', value: '', isExisting: false, removed: false });
      renderSingleExtraTags();
      const inputs = document.querySelectorAll('#te-extra-list .te-ext-key');
      inputs[inputs.length - 1]?.focus();
    });
    document.getElementById('btn-te-save')?.addEventListener('click', saveSingleTagEditor);
    document.getElementById('btn-te-rg-scan')?.addEventListener('click', async () => {
      if (!singleState?.track) return;
      await runReplayGainScan([singleState.track], 'track', singleState.playlistIdx);
    });
    document.getElementById('btn-te-rg-clear')?.addEventListener('click', async () => {
      if (!singleState?.track) return;
      const ok = await runReplayGainClear([singleState.track], singleState.playlistIdx);
      if (ok) {
        ['te-rg-track-gain', 'te-rg-track-peak', 'te-rg-album-gain', 'te-rg-album-peak'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.value = '';
        });
      }
    });
    document.getElementById('btn-te-native-props')?.addEventListener('click', () => {
      if (!singleState?.track) return;
      hostApi.closeModal('modal-tag-editor');
      openNativeProperties(singleState.track, singleState.playlistIdx);
    });

    // Batch editor tabs & actions
    document.querySelectorAll('#modal-batch-edit [data-btab]').forEach((btn) => {
      btn.addEventListener('click', () => switchBatchTab(btn.dataset.btab));
    });
    document.getElementById('btn-be-save-tags')?.addEventListener('click', applyBatchTagChanges);
    document.getElementById('btn-be-rg-scan-album')?.addEventListener('click', async () => {
      if (!batchState) return;
      await runReplayGainScan(batchState.tracks, 'album', batchState.playlistIdx);
    });
    document.getElementById('btn-be-rg-scan-track')?.addEventListener('click', async () => {
      if (!batchState) return;
      await runReplayGainScan(batchState.tracks, 'track', batchState.playlistIdx);
    });
    document.getElementById('btn-be-rg-clear')?.addEventListener('click', async () => {
      if (!batchState) return;
      const ok = await runReplayGainClear(batchState.tracks, batchState.playlistIdx);
      if (ok) setTimeout(() => refreshBatchRgData(), 350);
    });
    document.getElementById('btn-be-rg-refresh')?.addEventListener('click', () => refreshBatchRgData());
    document.getElementById('btn-be-rg-native')?.addEventListener('click', () => {
      if (!batchState) return;
      openNativeReplayGainEditor(batchState.tracks, batchState.playlistIdx);
    });
    document.getElementById('btn-be-rg-write')?.addEventListener('click', applyBatchManualReplayGain);
    document.getElementById('btn-be-rg-apply-delta')?.addEventListener('click', applyBatchReplayGainDelta);

    // Live Global ReplayGain controls inside Batch Modal
    const onGlobalRgMode = async () => {
      const src = document.getElementById('be-rg-src-mode')?.value;
      const proc = document.getElementById('be-rg-proc-mode')?.value;
      if (isHost() && global.fb?.replaygain?.setMode) {
        const r = await global.fb.replaygain.setMode(src, proc).catch(() => null);
        if (r && r.success !== false) hostApi.toast('已更新全局播放增益回放模式');
      }
    };
    document.getElementById('be-rg-src-mode')?.addEventListener('change', onGlobalRgMode);
    document.getElementById('be-rg-proc-mode')?.addEventListener('change', onGlobalRgMode);

    const onPreampChange = async () => {
      const w = parseFloat(document.getElementById('be-rg-preamp-with')?.value || '0');
      const wo = parseFloat(document.getElementById('be-rg-preamp-without')?.value || '0');
      const wLbl = document.getElementById('be-rg-preamp-with-val');
      const woLbl = document.getElementById('be-rg-preamp-without-val');
      if (wLbl) wLbl.textContent = `${w >= 0 ? '+' : ''}${w.toFixed(1)} dB`;
      if (woLbl) woLbl.textContent = `${wo >= 0 ? '+' : ''}${wo.toFixed(1)} dB`;
      if (isHost() && global.fb?.replaygain?.setPreamp) {
        await global.fb.replaygain.setPreamp(w, wo).catch(() => {});
      }
    };
    document.getElementById('be-rg-preamp-with')?.addEventListener('input', onPreampChange);
    document.getElementById('be-rg-preamp-without')?.addEventListener('input', onPreampChange);

    // Batch delete modal
    document.getElementById('bd-chk-disk')?.addEventListener('change', (e) => {
      const okBtn = document.getElementById('btn-bd-confirm');
      if (!okBtn || !deleteState) return;
      const n = deleteState.tracks.length;
      if (e.target.checked) {
        okBtn.textContent = `永久删除列表与硬盘文件 (${n} 首)`;
        okBtn.className = 'pill-btn danger';
      } else {
        okBtn.textContent = `从播放列表移除 (${n} 首)`;
        okBtn.className = 'pill-btn primary';
      }
    });
    document.getElementById('btn-bd-confirm')?.addEventListener('click', confirmBatchDelete);
  }

  global.FavoritesStore = FavoritesStore;
  global.TagTools = {
    init(api) {
      hostApi = api;
      bindTagToolModals();
    },
    openSingleTagEditor,
    openBatchEditor,
    openBatchDeleteModal,
    runReplayGainScan,
    runReplayGainClear,
    openNativeReplayGainEditor,
    openNativeProperties,
    formatGainDb,
    formatPeak,
    rewriteWavBytesWithId3v2,
  };
})(window);
