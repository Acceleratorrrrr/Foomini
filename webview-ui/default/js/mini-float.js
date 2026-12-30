/**
 * Foomini Desktop Floating Mini-Player Controller
 * Compact dynamic-island style capsule with live centered bar spectrum on rest,
 * hover-expanded transport controls + volume + interactive seekbar,
 * configurable opacity, 8-direction drag/resize with persistent bounds,
 * and 100% self-sufficient foobar2000 track/artwork/accent/favorites sync
 * even when the main Foomini window is minimized or suspended!
 */
(function () {
  const SHARED_KEY = 'glasscanvas:miniFloat';
  const BOUNDS_KEY = 'glasscanvas.miniFloat.bounds.v1';
  const FAV_STORAGE_KEY = 'glasscanvas.favorites.v1';
  const FAV_MODE_STORAGE_KEY = 'glasscanvas.favMode.v1';
  const FAV_PLAYBACK_PLAYLIST_NAME = '[Foomini 红心]';

  const ORDER_SVGS = [
    '<svg viewBox="0 0 16 16"><path d="M2.5 8h10M9.5 4.5L13 8l-3.5 3.5"/></svg>',
    '<svg viewBox="0 0 16 16"><path d="M2.5 6.5A3.5 3.5 0 0 1 6 3h6.5M10.5 1.2L13 3l-2.5 1.8M13.5 9.5A3.5 3.5 0 0 1 10 13H3.5M5.5 11.2L3 13l2.5 1.8"/></svg>',
    '<svg viewBox="0 0 16 16"><path d="M2.5 6.5A3.5 3.5 0 0 1 6 3h6.5M10.5 1.2L13 3l-2.5 1.8M13.5 9.5A3.5 3.5 0 0 1 10 13H3.5M5.5 11.2L3 13l2.5 1.8"/><text x="8" y="10.2" text-anchor="middle" font-size="6.5" font-weight="700" fill="currentColor" stroke="none">1</text></svg>',
    '<svg viewBox="0 0 16 16"><path d="M2 4.5h2.2c1.4 0 2.4 1 3.6 3.5s2.2 3.5 3.7 3.5H14M11.8 9.6L14 11.5l-2.2 1.9M2 11.5h2.2c1.4 0 2.4-1 3.6-3.5s2.2-3.5 3.7-3.5H14M11.8 2.6L14 4.5l-2.2 1.9"/></svg>',
    '<svg viewBox="0 0 16 16"><path d="M2 4.5h2.2c1.4 0 2.4 1 3.6 3.5s2.2 3.5 3.7 3.5H14M11.8 9.6L14 11.5l-2.2 1.9M2 11.5h2.2c1.4 0 2.4-1 3.6-3.5s2.2-3.5 3.7-3.5H14M11.8 2.6L14 4.5l-2.2 1.9"/></svg>',
  ];
  const ORDER_LABELS = ['顺序播放', '列表循环', '单曲循环', '随机播放', '乱序(曲目)'];

  const state = {
    hostAvailable: false,
    playbackState: 'stopped',
    position: 0,
    duration: 0,
    volume: 100,
    muted: false,
    orderIndex: 0,
    isLoved: false,
    alwaysOnTop: true,
    track: null,
    trackKey: '',
    coverDataUrl: '',
    accent: [96, 162, 245],
    theme: 'dark',
    opacity: 88,
    hovering: false,
    seeking: false,
    favOnly: false,
    favPlaylistIdx: -1,
    favCount: 0,
    spectrum: new Float32Array(24),
  };

  let specUnsub = null;
  let rafId = null;
  let lastTick = performance.now();
  let lastSpecDraw = 0;
  let trackSeq = 0;
  let postSkipCheckTimer = null;

  // Exclusive ASIO/WASAPI DAC protection: serialize & space rapid skips by >= 320ms
  const SKIP_MIN_INTERVAL_MS = 320;
  let skipInFlight = false;
  let skipLastExecAt = 0;
  let skipQueuedDir = 0;
  let skipFlushTimer = null;
  let favLastIdx = -1;
  let favHistory = [];

  const shellEl = document.getElementById('mf-shell');
  const frostBgEl = document.getElementById('mf-frost-bg');
  const coverEl = document.getElementById('mf-cover');
  const titleEl = document.getElementById('mf-title');
  const artistEl = document.getElementById('mf-artist');
  const tCurEl = document.getElementById('mf-t-cur');
  const tTotEl = document.getElementById('mf-t-tot');
  const specCanvas = document.getElementById('mf-spec-canvas');
  const playBtn = document.getElementById('mf-play');
  const orderBtn = document.getElementById('mf-order');
  const heartBtn = document.getElementById('mf-heart');
  const muteBtn = document.getElementById('mf-mute');
  const volSlider = document.getElementById('mf-vol');
  const pinBtn = document.getElementById('mf-btn-pin');
  const progWrap = document.getElementById('mf-progress-wrap');
  const progFill = document.getElementById('mf-progress-fill');
  const progThumb = document.getElementById('mf-progress-thumb');
  const seekTip = document.getElementById('mf-seek-tip');

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function canonicalTrackKey(track) {
    if (!track) return '';
    if (track.path) {
      const sub = Number(track.subsong) || 0;
      return `${String(track.path).trim().toLowerCase()}#${sub}`;
    }
    const t = String(track.title || '').trim().toLowerCase();
    const a = String(track.artist || '').trim().toLowerCase();
    return t ? `meta::${a}::${t}` : '';
  }

  // Exact same FavoritesStore key format as tag-tools.js so Mini-Float works even when main window is minimized!
  function favTrackKey(track) {
    if (!track) return '';
    if (track.path) {
      const sub = track.subsong ? `#${track.subsong}` : '';
      return `path::${String(track.path).trim().toLowerCase()}${sub}`;
    }
    const t = String(track.title || '').trim().toLowerCase();
    const a = String(track.artist || '').trim().toLowerCase();
    return t ? `meta::${a}::${t}` : '';
  }

  function readFavMapLocal() {
    const map = new Map();
    try {
      const raw = localStorage.getItem(FAV_STORAGE_KEY);
      if (!raw) return map;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return map;
      for (const item of arr) {
        if (typeof item === 'string') map.set(item, { key: item });
        else if (item?.key) map.set(item.key, item);
      }
    } catch {}
    return map;
  }

  function isTrackLovedLocal(track) {
    const k = favTrackKey(track);
    if (!k) return false;
    return readFavMapLocal().has(k);
  }

  function toggleTrackLovedDirect(track) {
    const k = favTrackKey(track);
    if (!k) return false;
    const map = readFavMapLocal();
    const nextLoved = !map.has(k);
    if (nextLoved) {
      map.set(k, {
        key: k,
        path: track.path || '',
        subsong: Number(track.subsong) || 0,
        title: track.title || '',
        artist: track.artist || '',
        album: track.album || '',
        addedAt: Date.now(),
      });
    } else {
      map.delete(k);
    }
    const arr = Array.from(map.values());
    try { localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(arr)); } catch {}
    if (state.hostAvailable && fb.config?.set) {
      fb.config.set(FAV_STORAGE_KEY, arr).catch(() => {});
    }
    if (state.hostAvailable && fb.ui?.broadcast) {
      fb.ui.broadcast({ type: 'gc:favoritesChanged' }).catch(() => {});
    }
    return nextLoved;
  }

  // Lightweight self-contained vibrant accent extractor (< 1ms on 24x24 canvas)
  function extractAccentFromDataUrl(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl) { resolve(null); return; }
      const img = new Image();
      img.onload = () => {
        try {
          const cv = document.createElement('canvas');
          cv.width = 24;
          cv.height = 24;
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, 24, 24);
          const d = ctx.getImageData(0, 0, 24, 24).data;
          let rSum = 0, gSum = 0, bSum = 0, wSum = 0;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 128) continue;
            const r = d[i], g = d[i + 1], b = d[i + 2];
            const max = Math.max(r, g, b), min = Math.min(r, g, b);
            const sat = max > 0 ? (max - min) / max : 0;
            const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
            if (lum < 0.12 || lum > 0.92) continue;
            const w = 0.25 + sat * sat * 2.4;
            rSum += r * w;
            gSum += g * w;
            bSum += b * w;
            wSum += w;
          }
          if (wSum > 0) {
            let r = Math.round(rSum / wSum);
            let g = Math.round(gSum / wSum);
            let b = Math.round(bSum / wSum);
            // Boost slightly if too dark so bars & progress pop cleanly
            const lum = (r * 0.299 + g * 0.587 + b * 0.114);
            if (lum < 115) {
              const boost = 115 / Math.max(30, lum);
              r = Math.min(255, Math.round(r * boost));
              g = Math.min(255, Math.round(g * boost));
              b = Math.min(255, Math.round(b * boost));
            }
            resolve([r, g, b]);
            return;
          }
        } catch {}
        resolve(null);
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  let appliedFrostKey = '';

  function applyThemeAndOpacity() {
    const isLight = state.theme === 'light';
    document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');
    const op = Math.max(10, Math.min(100, Number(state.opacity) || 88)) / 100;
    document.documentElement.style.setProperty('--mf-opacity', op.toFixed(2));
    shellEl.classList.add('mf-acrylic');

    if (state.hostAvailable && window.fb?.ui) {
      const nextKey = isLight ? 'acrylic:l' : 'acrylic:d';
      if (nextKey !== appliedFrostKey) {
        appliedFrostKey = nextKey;
        fb.ui.setDarkMode?.(!isLight).catch(() => {});
        fb.ui.setCornerPreference?.('round').catch(() => {});
        fb.ui.setBackgroundTransparency?.({ transparent: true }).catch(() => {});
        fb.ui.setMica?.({ enabled: false }).catch(() => {});
        fb.ui.setAcrylic?.({ enabled: true, darkMode: !isLight }).catch(() => {});
        fb.ui.setBackdropPolicy?.({
          activeEffect: 'acrylic',
          inactiveEffect: 'acrylic',
          darkMode: !isLight,
          reapplyOnActivate: false,
        }).catch(() => {});
      }
    }
  }

  function applyAccent(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return;
    const r = Math.max(0, Math.min(255, Math.round(rgb[0])));
    const g = Math.max(0, Math.min(255, Math.round(rgb[1])));
    const b = Math.max(0, Math.min(255, Math.round(rgb[2])));
    state.accent = [r, g, b];
    const root = document.documentElement.style;
    root.setProperty('--accent-r', String(r));
    root.setProperty('--accent-g', String(g));
    root.setProperty('--accent-b', String(b));
  }

  function renderCover() {
    if (state.coverDataUrl) {
      let img = coverEl.querySelector('img');
      if (!img) {
        coverEl.innerHTML = '<img alt="Cover" />';
        img = coverEl.querySelector('img');
      }
      if (img.src !== state.coverDataUrl) img.src = state.coverDataUrl;
      if (frostBgEl) frostBgEl.style.backgroundImage = `url("${state.coverDataUrl}")`;
    } else {
      if (!coverEl.querySelector('.mf-cover-fallback')) {
        coverEl.innerHTML = `<div class="mf-cover-fallback"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 5a7 7 0 0 1 7 7"/></svg></div>`;
      }
      if (frostBgEl) frostBgEl.style.backgroundImage = 'none';
    }
  }

  function renderMetadata() {
    const t = state.track;
    titleEl.textContent = t?.title || (t?.path ? String(t.path).split(/[\\/]/).pop() : '等待播放');
    artistEl.textContent = t?.artist || (t ? '未知艺术家' : 'Foomini · foobar2000');
    const playing = state.playbackState === 'playing';
    playBtn.innerHTML = playing
      ? '<svg viewBox="0 0 16 16"><rect x="4" y="3.2" width="2.8" height="9.6" rx="0.9" fill="currentColor" stroke="none"/><rect x="9.2" y="3.2" width="2.8" height="9.6" rx="0.9" fill="currentColor" stroke="none"/></svg>'
      : '<svg viewBox="0 0 16 16"><path d="M5 3.2l8 4.8-8 4.8z" fill="currentColor" stroke="none"/></svg>';
    orderBtn.innerHTML = ORDER_SVGS[state.orderIndex % ORDER_SVGS.length] || ORDER_SVGS[0];
    orderBtn.title = `播放顺序：${ORDER_LABELS[state.orderIndex % ORDER_LABELS.length] || '顺序播放'}`;
    heartBtn.classList.toggle('loved', !!state.isLoved);
    heartBtn.title = state.isLoved ? '取消红心收藏' : '添加红心收藏';
    renderVolume();
    renderProgress();
  }

  function renderVolume() {
    const v = state.muted ? 0 : Math.max(0, Math.min(100, Math.round(state.volume)));
    volSlider.value = String(v);
    volSlider.style.setProperty('--vol-pct', `${v}%`);
    muteBtn.innerHTML = (state.muted || v === 0)
      ? '<svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
      : '<svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
  }

  function renderProgress() {
    const dur = Math.max(0, Number(state.duration) || 0);
    const pos = Math.max(0, Math.min(dur || 0, Number(state.position) || 0));
    const pct = dur > 0 ? Math.min(100, Math.max(0, (pos / dur) * 100)) : 0;
    tCurEl.textContent = fmtTime(pos);
    tTotEl.textContent = fmtTime(dur);
    if (!state.seeking) {
      progFill.style.width = `${pct.toFixed(2)}%`;
      progThumb.style.left = `${pct.toFixed(2)}%`;
    }
  }

  // Centered mirrored vertical pill-bar mini spectrum
  function drawMiniSpectrum(now) {
    if (!specCanvas || state.hovering || document.hidden) return false;
    const rect = specCanvas.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 8) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const cw = Math.max(32, Math.round(rect.width * dpr));
    const ch = Math.max(12, Math.round(rect.height * dpr));
    if (specCanvas.width !== cw || specCanvas.height !== ch) {
      specCanvas.width = cw;
      specCanvas.height = ch;
    }

    const ctx = specCanvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);

    const playing = state.playbackState === 'playing';
    const bins = state.spectrum;
    const n = bins.length;
    let hasEnergy = false;
    for (let i = 0; i < n; i++) {
      if (!playing) bins[i] *= 0.86;
      if (bins[i] > 0.008) hasEnergy = true;
    }

    const [ar, ag, ab] = state.accent;
    const barCount = Math.max(12, Math.min(24, Math.floor(rect.width / 7)));
    const step = cw / barCount;
    const barW = Math.max(2 * dpr, Math.min(3.5 * dpr, step * 0.44));
    const rad = barW * 0.5;
    const midY = ch * 0.5;
    const minH = Math.max(3 * dpr, ch * 0.16);
    const maxH = ch * 0.92;

    ctx.fillStyle = `rgba(${ar},${ag},${ab},${playing || hasEnergy ? 0.86 : 0.42})`;
    ctx.beginPath();
    for (let i = 0; i < barCount; i++) {
      const distFromCenter = Math.abs((i + 0.5) / barCount - 0.5) * 2;
      const env = 1 - distFromCenter * 0.45;
      const srcIdx = Math.min(n - 1, Math.floor((Math.abs(i - (barCount - 1) / 2) / (barCount / 2)) * (n - 1)));
      const level = Math.min(1, bins[srcIdx] * env);
      const h = minH + level * (maxH - minH);
      const x = i * step + (step - barW) * 0.5;
      ctx.roundRect(x, midY - h * 0.5, barW, h, rad);
    }
    ctx.fill();
    return hasEnergy;
  }

  function frame(now) {
    rafId = null;
    if (document.hidden) return;
    const playing = state.playbackState === 'playing';
    if (playing && state.duration > 0) {
      const dt = (now - lastTick) / 1000;
      if (dt > 0 && dt < 1.5) {
        state.position = Math.min(state.duration, state.position + dt);
        renderProgress();
      }
    }
    lastTick = now;

    let specActive = false;
    if (!state.hovering && now - lastSpecDraw >= 32) {
      lastSpecDraw = now;
      specActive = drawMiniSpectrum(now);
    }

    if (playing || specActive) {
      rafId = requestAnimationFrame(frame);
    }
  }

  function wakeLoop() {
    if (rafId !== null || document.hidden) return;
    lastTick = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  // ==================== Self-Sufficient Direct Host Track & Artwork Sync ====================
  // Runs directly against foobar2000 so track info, cover, accent color, and red-heart
  // update instantaneously even when the main Foomini window is minimized/suspended!
  async function handleHostTrackChanged(trackOverride, { resetPos = true } = {}) {
    const seq = ++trackSeq;
    let tr = trackOverride;

    if (tr && (tr.title || tr.path)) {
      state.track = {
        title: tr.title || '',
        artist: tr.artist || '',
        album: tr.album || '',
        path: tr.path || '',
        subsong: Number(tr.subsong) || 0,
        duration: Number(tr.duration) || 0,
      };
      state.trackKey = canonicalTrackKey(state.track);
      if (resetPos) {
        state.position = 0;
        lastTick = performance.now();
      }
      if (state.track.duration > 0) state.duration = state.track.duration;
      state.isLoved = isTrackLovedLocal(state.track);
      renderMetadata();
      wakeLoop();
    }

    if (!state.hostAvailable) return;

    // Fetch complete current track metadata, position, state, and album cover directly from foobar2000
    const [trRes, posRes, stRes, artRes] = await Promise.all([
      fb.player?.getCurrentTrack?.().catch(() => null),
      fb.player?.getPosition?.().catch(() => null),
      fb.player?.getState?.().catch(() => null),
      fb.artwork?.getCurrent?.('front').catch(() => null),
    ]);
    if (seq !== trackSeq) return;

    if (stRes?.state) state.playbackState = stRes.state;
    if (trRes && 'found' in trRes) {
      if (trRes.found && trRes.track) {
        const t = trRes.track;
        state.track = {
          title: t.title || '',
          artist: t.artist || '',
          album: t.album || '',
          path: t.path || '',
          subsong: Number(t.subsong) || 0,
          duration: Number(t.duration) || 0,
        };
        state.trackKey = canonicalTrackKey(state.track);
        if (state.track.duration > 0) state.duration = state.track.duration;
      } else if (!tr) {
        state.track = null;
        state.trackKey = '';
      }
    }
    if (posRes?.success) {
      if (typeof posRes.position === 'number') {
        state.position = posRes.position;
        lastTick = performance.now();
      }
      if (typeof posRes.duration === 'number' && posRes.duration > 0) {
        state.duration = posRes.duration;
      }
    }

    state.isLoved = isTrackLovedLocal(state.track);
    if (artRes) {
      state.coverDataUrl = (artRes.available && artRes.dataUrl) ? artRes.dataUrl : '';
    }
    renderCover();
    renderMetadata();

    if (state.coverDataUrl) {
      const extracted = await extractAccentFromDataUrl(state.coverDataUrl);
      if (seq === trackSeq && extracted) {
        applyAccent(extracted);
      }
    }
    if (seq !== trackSeq) return;
    lastSpecDraw = 0;
    drawMiniSpectrum(performance.now());
    wakeLoop();
  }

  async function syncLiveFromHostIfChanged() {
    if (!state.hostAvailable || !fb.player?.getCurrentTrack) return;
    try {
      const trRes = await fb.player.getCurrentTrack();
      const fresh = trRes?.found ? trRes.track : null;
      const freshKey = canonicalTrackKey(fresh);
      if (freshKey !== state.trackKey) {
        await handleHostTrackChanged(fresh, { resetPos: false });
      }
    } catch {}
  }

  function schedulePostSkipVerify() {
    if (postSkipCheckTimer) clearTimeout(postSkipCheckTimer);
    postSkipCheckTimer = setTimeout(() => {
      postSkipCheckTimer = null;
      syncLiveFromHostIfChanged();
    }, 180);
  }

  function readFavModeSnapshot() {
    try {
      const raw = localStorage.getItem(FAV_MODE_STORAGE_KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && typeof s.favOnly === 'boolean') return s;
      }
    } catch {}
    return null;
  }

  async function executeSkipNow(dir) {
    if (!state.hostAvailable) return;
    skipInFlight = true;
    skipLastExecAt = Date.now();
    try {
      // Read freshest favMode (main window may have toggled ♥ before minimizing)
      const snap = readFavModeSnapshot();
      const favOnly = snap ? !!snap.favOnly : !!state.favOnly;
      let favPlIdx = (snap && typeof snap.favPlaylistIdx === 'number' && snap.favPlaylistIdx >= 0)
        ? snap.favPlaylistIdx
        : state.favPlaylistIdx;
      let favCount = (snap && typeof snap.favCount === 'number' && snap.favCount > 0)
        ? snap.favCount
        : state.favCount;

      if (favOnly && fb.playlist?.playTrack) {
        // Resolve [Foomini 红心] index & live track count if needed
        if ((favPlIdx < 0 || favCount <= 0) && fb.playlist?.getAll) {
          const all = await fb.playlist.getAll().catch(() => null);
          const fp = (all?.playlists || []).find((p) => p.name === FAV_PLAYBACK_PLAYLIST_NAME);
          if (fp) {
            favPlIdx = fp.index;
            favCount = fp.trackCount || 0;
            state.favPlaylistIdx = favPlIdx;
            state.favCount = favCount;
          }
        }
        if (favPlIdx >= 0 && favCount <= 0 && fb.playlist?.getTrackCount) {
          const cntRes = await fb.playlist.getTrackCount(favPlIdx).catch(() => null);
          if (typeof cntRes?.count === 'number') favCount = cntRes.count;
        }

        if (favPlIdx >= 0 && favCount > 0) {
          // Determine current index inside [Foomini 红心] so we never repeat or bounce outside!
          let curPos = favLastIdx;
          if (fb.player?.getCurrentTrackIndex) {
            const ci = await fb.player.getCurrentTrackIndex(false).catch(() => null);
            if (ci?.found && ci.playlist === favPlIdx && typeof ci.index === 'number') {
              curPos = ci.index;
            }
          }

          const isRand = state.orderIndex === 3 || state.orderIndex === 4;
          let targetPos = 0;
          if (dir < 0 && isRand && favHistory.length > 0) {
            while (favHistory.length > 0) {
              const prevPos = favHistory.pop();
              if (prevPos >= 0 && prevPos < favCount && prevPos !== curPos) {
                targetPos = prevPos;
                break;
              }
            }
          } else if (isRand) {
            if (favCount > 1) {
              targetPos = Math.floor(Math.random() * favCount);
              if (targetPos === curPos) targetPos = (targetPos + 1 + Math.floor(Math.random() * (favCount - 1))) % favCount;
            } else {
              targetPos = 0;
            }
          } else if (curPos >= 0 && curPos < favCount) {
            targetPos = (curPos + dir + favCount) % favCount;
          } else {
            targetPos = dir < 0 ? favCount - 1 : 0;
          }

          if (dir >= 0 && curPos >= 0 && curPos !== targetPos) {
            favHistory.push(curPos);
            if (favHistory.length > 40) favHistory.shift();
          }
          favLastIdx = targetPos;

          // Keep foobar2000 active playlist aligned to [Foomini 红心] and play directly in ONE single RPC call!
          await fb.playlist.setActive?.(favPlIdx).catch(() => {});
          await fb.playlist.playTrack(favPlIdx, targetPos).catch(() => {});
          schedulePostSkipVerify();
          return;
        }
      }

      if (dir < 0) await fb.player.prev().catch(() => {});
      else await fb.player.next().catch(() => {});
      schedulePostSkipVerify();
    } finally {
      skipInFlight = false;
      if (skipQueuedDir !== 0) {
        const nextDir = skipQueuedDir;
        skipQueuedDir = 0;
        const waitMs = Math.max(40, SKIP_MIN_INTERVAL_MS - (Date.now() - skipLastExecAt));
        if (skipFlushTimer) clearTimeout(skipFlushTimer);
        skipFlushTimer = setTimeout(() => {
          skipFlushTimer = null;
          executeSkipNow(nextDir);
        }, waitMs);
      }
    }
  }

  function handleSkip(dir) {
    if (!state.hostAvailable) return;
    const elapsed = Date.now() - skipLastExecAt;
    if (skipInFlight || elapsed < SKIP_MIN_INTERVAL_MS) {
      // Coalesce rapid clicks into a single trailing skip so exclusive ASIO/WASAPI DAC never collides!
      skipQueuedDir = dir;
      if (!skipInFlight && !skipFlushTimer) {
        skipFlushTimer = setTimeout(() => {
          skipFlushTimer = null;
          const d = skipQueuedDir;
          skipQueuedDir = 0;
          if (d !== 0) executeSkipNow(d);
        }, Math.max(40, SKIP_MIN_INTERVAL_MS - elapsed));
      }
      return;
    }
    executeSkipNow(dir);
  }

  function applySyncedPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.theme) state.theme = payload.theme;
    if (typeof payload.opacity === 'number') state.opacity = payload.opacity;
    if (typeof payload.favOnly === 'boolean') state.favOnly = payload.favOnly;
    if (typeof payload.favPlaylistIdx === 'number') state.favPlaylistIdx = payload.favPlaylistIdx;
    if (typeof payload.favCount === 'number') state.favCount = payload.favCount;

    // Never let a stale main-window payload (e.g. just waking from minimize) clobber a newer live track!
    const incomingKey = canonicalTrackKey(payload.track);
    const sameOrEmptyTrack = !state.trackKey || !incomingKey || incomingKey === state.trackKey;

    if (sameOrEmptyTrack) {
      if (payload.playbackState) state.playbackState = payload.playbackState;
      if (typeof payload.position === 'number') {
        state.position = payload.position;
        lastTick = performance.now();
      }
      if (typeof payload.duration === 'number') state.duration = payload.duration;
      if (typeof payload.volume === 'number') state.volume = payload.volume;
      if (typeof payload.muted === 'boolean') state.muted = payload.muted;
      if (typeof payload.orderIndex === 'number') state.orderIndex = payload.orderIndex;
      if ('track' in payload) {
        state.track = payload.track;
        state.trackKey = incomingKey;
      }
      if (typeof payload.isLoved === 'boolean') state.isLoved = payload.isLoved;
      if ('coverDataUrl' in payload) state.coverDataUrl = payload.coverDataUrl || '';
      if (Array.isArray(payload.accent)) applyAccent(payload.accent);
    }

    applyThemeAndOpacity();
    renderCover();
    renderMetadata();
    drawMiniSpectrum(performance.now());
    wakeLoop();
  }

  let saveBoundsTimer = null;
  function saveBoundsLater() {
    if (!state.hostAvailable || !fb.ui?.getBounds) return;
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(async () => {
      saveBoundsTimer = null;
      try {
        const b = await fb.ui.getBounds();
        if (b && b.success !== false && b.width >= 240 && b.height >= 80) {
          localStorage.setItem(BOUNDS_KEY, JSON.stringify({
            x: b.x, y: b.y, width: b.width, height: b.height,
          }));
        }
      } catch {}
    }, 280);
  }

  function ratioFromClientX(clientX) {
    const r = progWrap.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  }

  function bindUI() {
    shellEl.addEventListener('mouseenter', () => {
      state.hovering = true;
      shellEl.classList.add('hovering');
    });
    shellEl.addEventListener('mouseleave', () => {
      if (state.seeking) return;
      state.hovering = false;
      shellEl.classList.remove('hovering');
      lastSpecDraw = 0;
      drawMiniSpectrum(performance.now());
      wakeLoop();
    });

    let lastDragAt = 0;
    const triggerDrag = (e) => {
      if (e.button !== 0 && e.pointerType !== 'touch') return;
      if (e.target.closest('button, input, .mf-progress-wrap, .mf-rz')) return;
      const now = Date.now();
      if (now - lastDragAt < 80) return;
      lastDragAt = now;
      if (state.hostAvailable && fb.ui?.startDrag) {
        fb.ui.startDrag();
        saveBoundsLater();
      }
    };
    shellEl.addEventListener('pointerdown', triggerDrag);
    shellEl.addEventListener('mousedown', triggerDrag);

    coverEl.addEventListener('dblclick', () => {
      if (state.hostAvailable && fb.ui?.broadcast) {
        fb.ui.broadcast({ type: 'gc:focusMainWindow' }).catch(() => {});
      }
    });

    let lastResizeAt = 0;
    document.querySelectorAll('[data-edge]').forEach((el) => {
      const triggerResize = (e) => {
        if (e.button !== 0 && e.pointerType !== 'touch') return;
        e.stopPropagation();
        const now = Date.now();
        if (now - lastResizeAt < 80) return;
        lastResizeAt = now;
        if (state.hostAvailable && fb.ui?.startResize) {
          fb.ui.startResize(el.dataset.edge);
          saveBoundsLater();
        }
      };
      el.addEventListener('pointerdown', triggerResize);
      el.addEventListener('mousedown', triggerResize);
    });

    window.addEventListener('resize', () => {
      lastSpecDraw = 0;
      drawMiniSpectrum(performance.now());
      saveBoundsLater();
    });

    // Transport buttons
    document.getElementById('mf-prev').addEventListener('click', () => handleSkip(-1));
    playBtn.addEventListener('click', () => {
      if (!state.hostAvailable) return;
      fb.player.toggle().catch(() => {});
      schedulePostSkipVerify();
    });
    document.getElementById('mf-next').addEventListener('click', () => handleSkip(1));
    orderBtn.addEventListener('click', () => {
      const next = (state.orderIndex + 1) % ORDER_SVGS.length;
      state.orderIndex = next;
      renderMetadata();
      if (state.hostAvailable && fb.player?.setOrder) fb.player.setOrder(next).catch(() => {});
    });
    heartBtn.addEventListener('click', () => {
      if (!state.track) return;
      state.isLoved = toggleTrackLovedDirect(state.track);
      renderMetadata();
    });
    muteBtn.addEventListener('click', () => {
      state.muted = !state.muted;
      renderVolume();
      if (state.hostAvailable && fb.player?.mute) {
        fb.player.mute(state.muted).catch(() => {});
      } else if (state.hostAvailable && fb.player?.toggleMute) {
        fb.player.toggleMute().catch(() => {});
      }
    });
    volSlider.addEventListener('input', () => {
      const v = Math.max(0, Math.min(100, parseInt(volSlider.value, 10) || 0));
      state.volume = v;
      if (v > 0 && state.muted) state.muted = false;
      renderVolume();
      if (state.hostAvailable && fb.player?.setVolume) {
        fb.player.setVolume(v).catch(() => {});
      }
    });

    // Window quick buttons
    document.getElementById('mf-btn-main').addEventListener('click', () => {
      if (state.hostAvailable && fb.ui?.broadcast) {
        fb.ui.broadcast({ type: 'gc:focusMainWindow' }).catch(() => {});
      }
    });
    pinBtn.addEventListener('click', async () => {
      state.alwaysOnTop = !state.alwaysOnTop;
      pinBtn.classList.toggle('active', state.alwaysOnTop);
      if (state.hostAvailable && fb.ui?.setAlwaysOnTop) {
        await fb.ui.setAlwaysOnTop(state.alwaysOnTop).catch(() => {});
      }
    });
    document.getElementById('mf-btn-close').addEventListener('click', () => {
      if (state.hostAvailable && fb.ui?.close) fb.ui.close();
    });

    // Interactive Progress Bar
    const updateSeekVisual = (ratio) => {
      const pct = ratio * 100;
      progFill.style.width = `${pct.toFixed(2)}%`;
      progThumb.style.left = `${pct.toFixed(2)}%`;
      if (state.duration > 0) {
        seekTip.textContent = fmtTime(ratio * state.duration);
        seekTip.style.left = `${Math.max(10, Math.min(90, pct)).toFixed(1)}%`;
        seekTip.classList.remove('hidden');
      }
    };
    progWrap.addEventListener('mousemove', (e) => {
      if (state.duration <= 0) return;
      const ratio = ratioFromClientX(e.clientX);
      seekTip.textContent = fmtTime(ratio * state.duration);
      seekTip.style.left = `${Math.max(10, Math.min(90, ratio * 100)).toFixed(1)}%`;
      seekTip.classList.remove('hidden');
    });
    progWrap.addEventListener('mouseleave', () => {
      if (!state.seeking) seekTip.classList.add('hidden');
    });
    progWrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || state.duration <= 0) return;
      e.stopPropagation();
      state.seeking = true;
      progWrap.classList.add('dragging');
      let ratio = ratioFromClientX(e.clientX);
      updateSeekVisual(ratio);
      const onMove = (ev) => {
        ratio = ratioFromClientX(ev.clientX);
        updateSeekVisual(ratio);
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        state.seeking = false;
        progWrap.classList.remove('dragging');
        seekTip.classList.add('hidden');
        const target = ratio * state.duration;
        state.position = target;
        lastTick = performance.now();
        renderProgress();
        if (state.hostAvailable && fb.player?.seek) fb.player.seek(target).catch(() => {});
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  function subscribeSpectrum() {
    if (!state.hostAvailable || !fb.audio?.subscribeSpectrum || specUnsub) return;
    try {
      specUnsub = fb.audio.subscribeSpectrum((frame) => {
        const arr = frame?.spectrum;
        if (!Array.isArray(arr) || !arr.length) return;
        const n = state.spectrum.length;
        for (let i = 0; i < n; i++) {
          const srcIdx = Math.min(arr.length - 1, Math.floor((i / n) * Math.min(arr.length, 44)));
          const raw = Math.max(0, Math.min(1, arr[srcIdx]));
          state.spectrum[i] = raw > state.spectrum[i]
            ? state.spectrum[i] * 0.35 + raw * 0.65
            : state.spectrum[i] * 0.78 + raw * 0.22;
        }
        const now = performance.now();
        if (!state.hovering && !document.hidden && now - lastSpecDraw >= 30) {
          lastSpecDraw = now;
          drawMiniSpectrum(now);
        }
        wakeLoop();
      }, { bands: 48, fps: 30, backgroundThrottle: false });
    } catch {}
  }

  async function initBridge() {
    state.hostAvailable = !!(window.fb && typeof fb.isAvailable === 'function' && fb.isAvailable());
    applyThemeAndOpacity();
    renderMetadata();
    drawMiniSpectrum(performance.now());
    if (!state.hostAvailable) return;
    try { await fb.ready(); } catch {}

    try {
      await fb.ui.setPopupBehavior?.({
        keepVisibleOnShowDesktop: true,
        allowMinimize: false,
        showInTaskbar: false,
        showInAltTab: false,
      }).catch(() => {});
      await fb.ui.setAlwaysOnTop?.(true).catch(() => {});
      await fb.ui.setMinSize?.(268, 96).catch(() => {});
    } catch {}

    let topmostGuardUntil = 0;
    let lastRaiseAt = 0;
    async function ensureTopmost(forceRaise = false) {
      if (!state.hostAvailable || !state.alwaysOnTop || !fb.ui?.setAlwaysOnTop) return;
      const now = Date.now();
      if (now < topmostGuardUntil) return;
      try {
        const cur = await fb.ui.isAlwaysOnTop?.().catch(() => null);
        const isTop = !!(cur?.enabled || cur?.isAlwaysOnTop);
        if (!isTop) {
          topmostGuardUntil = Date.now() + 450;
          await fb.ui.setAlwaysOnTop(true).catch(() => {});
          lastRaiseAt = Date.now();
        } else if (forceRaise && now - lastRaiseAt >= 1200) {
          topmostGuardUntil = Date.now() + 600;
          lastRaiseAt = now;
          await fb.ui.setAlwaysOnTop(false).catch(() => {});
          await fb.ui.setAlwaysOnTop(true).catch(() => {});
        }
      } catch {}
    }

    fb.on('window:alwaysOnTopChanged', (ev) => {
      if (Date.now() < topmostGuardUntil || !state.alwaysOnTop) return;
      if (ev && ev.enabled === false && ev.isAlwaysOnTop === false) {
        ensureTopmost(false);
      }
    });
    window.addEventListener('blur', () => {
      if (state.alwaysOnTop) setTimeout(() => ensureTopmost(false), 160);
    });
    setInterval(() => {
      if (!document.hidden && state.alwaysOnTop) ensureTopmost(false);
    }, 3500);

    // Hydrate theme/opacity/frostMode/favMode from sharedState first
    try {
      const shared = await fb.sharedState.get(SHARED_KEY);
      if (shared?.value) applySyncedPayload(shared.value);
    } catch {}
    // Ensure native backdrop policy (acrylic vs frost) is applied immediately after hydration
    appliedFrostKey = '';
    applyThemeAndOpacity();

    // Also hydrate live playback/volume/order/track directly from foobar2000 (works even if main window is minimized!)
    try {
      const [st, vol, ord, trRes] = await Promise.all([
        fb.player?.getState?.().catch(() => null),
        fb.player?.getVolume?.().catch(() => null),
        fb.player?.getOrder?.().catch(() => null),
        fb.player?.getCurrentTrack?.().catch(() => null),
      ]);
      if (st?.state) state.playbackState = st.state;
      if (vol && typeof vol.volume === 'number') {
        state.volume = Math.round(vol.volume);
        state.muted = !!(vol.muted || vol.isMuted);
      }
      if (ord && typeof ord.order === 'number') state.orderIndex = ord.order;
      if (trRes?.found && trRes.track) {
        const liveKey = canonicalTrackKey(trRes.track);
        if (liveKey !== state.trackKey || !state.coverDataUrl) {
          await handleHostTrackChanged(trRes.track, { resetPos: false });
        }
      }
      renderMetadata();
    } catch {}

    fb.ui.broadcast({ type: 'gc:requestMiniFloatSync' }).catch(() => {});
    subscribeSpectrum();

    fb.on('window:message', (ev) => {
      const msg = ev?.message;
      if (!msg) return;
      if (msg.type === 'gc:miniFloatSync' && msg.payload) {
        applySyncedPayload(msg.payload);
      } else if (msg.type === 'gc:miniFloatOpacity' && typeof msg.opacity === 'number') {
        state.opacity = msg.opacity;
        applyThemeAndOpacity();
      } else if (msg.type === 'gc:miniFloatResetBounds' && msg.bounds) {
        try { localStorage.removeItem(BOUNDS_KEY); } catch {}
        if (fb.ui?.setBounds) {
          fb.ui.setBounds(msg.bounds).catch(() => {});
        }
      } else if (msg.type === 'gc:favoritesChanged') {
        state.isLoved = isTrackLovedLocal(state.track);
        renderMetadata();
      } else if (msg.type === 'gc:reassertTopmost') {
        ensureTopmost(true);
      }
    });

    fb.sharedState.onChange((ev) => {
      if (ev?.key === SHARED_KEY && ev.value) applySyncedPayload(ev.value);
    });

    // Direct playback:trackChanged listener — updates immediately even when main window is minimized!
    fb.on('playback:trackChanged', (d) => {
      const incoming = d?.track || (d?.title || d?.path ? d : null);
      handleHostTrackChanged(incoming, { resetPos: true });
    });

    fb.on('playback:time', (d) => {
      if (typeof d?.position === 'number') {
        state.position = d.position;
        lastTick = performance.now();
        if (!state.seeking) renderProgress();
      }
      if (typeof d?.duration === 'number' && d.duration > 0 && Math.abs(d.duration - state.duration) > 1.5) {
        syncLiveFromHostIfChanged();
      }
    });
    fb.on('playback:seeked', (d) => {
      if (typeof d?.position === 'number') {
        state.position = d.position;
        lastTick = performance.now();
        renderProgress();
      }
    });
    fb.on('playback:stateChanged', (d) => {
      if (!d) return;
      if (d.state) state.playbackState = d.state;
      if (typeof d.position === 'number') { state.position = d.position; lastTick = performance.now(); }
      if (typeof d.duration === 'number' && d.duration > 0) state.duration = d.duration;
      renderMetadata();
      wakeLoop();
      if (d.state === 'playing') syncLiveFromHostIfChanged();
    });
    fb.on('playback:volumeChanged', (d) => {
      if (!d) return;
      if (typeof d.volume === 'number') state.volume = Math.round(d.volume);
      if (typeof d.muted === 'boolean' || typeof d.isMuted === 'boolean') state.muted = !!(d.muted || d.isMuted);
      renderVolume();
    });
    fb.on('playback:orderChanged', (d) => {
      if (typeof d?.order === 'number') { state.orderIndex = d.order; renderMetadata(); }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      wakeLoop();
      syncLiveFromHostIfChanged();
    } else if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  document.addEventListener('DOMContentLoaded', () => {
    bindUI();
    initBridge();
  });
})();
