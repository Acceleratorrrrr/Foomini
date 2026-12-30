/**
 * GlassCanvas v2 — Main Application Controller for foo_ui_webview2 v2.3.0
 * Features:
 * - BSP Tiling Auto-Fill Non-Overlapping Layout
 * - Direct Frosted Album-Art Background (dual-layer crossfade)
 * - Dynamic Album Accent Color strictly on progress/waveform, volume, buttons & highlights
 * - Full-Screen Translucent Background FFT Spectrum Visualizer
 * - ESLyric 1.0.8 Integration (shared <profile>\lyrics cache + 1-click native commands)
 * - Fixed Language-Independent Settings (fb.misc.showPreferences) & Volume Overflow
 */
(function () {
  const APPEARANCE_KEY = 'glasscanvas.appearance.v2';
  const LYRIC_FONT_SIZE_KEY = 'glasscanvas.lyricFontSize.v1';
  const SESSION_MODE_KEY = 'glasscanvas.sessionMode.v1';
  const FAV_MODE_STORAGE_KEY = 'glasscanvas.favMode.v1';
  const ALL_SONGS_NAME = '所有单曲';
  const LEGACY_BASIC_AUDIO_NAME = '基本音频';
  const FAV_PLAYBACK_PLAYLIST_NAME = '[Foomini 红心]';
  const SKIP_AGGREGATE_PLAYLISTS = new Set([ALL_SONGS_NAME, LEGACY_BASIC_AUDIO_NAME, FAV_PLAYBACK_PLAYLIST_NAME, '[WebView Queue]']);

  const PLAYBACK_ORDERS = [
    { idx: 0, label: '顺序播放', icon: '→' },
    { idx: 1, label: '列表循环', icon: '🔁' },
    { idx: 2, label: '单曲循环', icon: '🔂' },
    { idx: 3, label: '随机播放', icon: '🎲' },
    { idx: 4, label: '乱序(曲目)', icon: '🔀' },
  ];

  const state = {
    hostAvailable: false,
    playbackState: 'stopped',
    track: null,
    coverDataUrl: '',
    activeCoverSlot: 'a',
    position: 0,
    duration: 0,
    volume: 100,
    muted: false,
    orderIndex: 0,
    stopAfterCurrent: false,
    alwaysOnTop: false,
    vinylMode: false,

    // Waveform & Spectrum
    waveform: null,
    waveformPath: '',
    spectrumData: new Float32Array(64),
    spectrumTarget: new Float32Array(64),
    spectrumPeaks: new Float32Array(64),
    spectrumMode: 0,
    spectrumUnsub: null,

    // Lyrics & ESLyric 1.0.8 commands + Modern WebView2 Desktop Lyrics + Embedded Video Player
    lyrics: { status: 'idle', lines: [], synced: false, hasWords: false, isSaved: false, source: '', rawText: '' },
    activeLyricIdx: -1,
    activeKaraokeNodes: [],
    lyricFontSize: 16,
    lyricOffsetSec: 0,
    lyricLoadSeq: 0,
    desktopLyricsWindowId: null,
    desktopLyricsLocked: false,
    miniFloatWindowId: null,
    immersiveMode: false,
    trueFullscreen: false,
    immersiveShowTrans: true,
    eslyricCommands: {
      search: null,
      desktop: null,
      floating: null,
      prefs: null,
    },
    video: {
      active: false,
      showVideo: false,
      path: '',
      info: null,
      fit: 'contain',
      pseudoFullscreen: false,
      seq: 0,
    },

    // Playlist
    playlists: [],
    activePlaylistIdx: 0,
    playingPlaylistIdx: -1,
    playingTrackIdx: -1,
    playlistTracks: [],
    playlistFilter: '',
    playlistFavOnly: false,
    playlistPickerOpen: false,
    batchMode: false,
    selectedTrackIndices: new Set(),
    lastSelectedIdx: -1,
    ctxTargetPlaylist: null,
    ctxTargetTrack: null, // { track, index, source, screenX, screenY }
    plModalState: null, // { mode: 'rename'|'delete'|'create', pl }
    thumbCache: new Map(), // albumKey -> url | '' (resolved)
    thumbPending: new Set(), // albumKeys currently resolving

    // Library
    libTab: 'albums',
    libSearch: '',
    libData: [],
    libFolderStack: [],
    libDrillTitle: '',
    libDrillTracks: null,

    // Queue
    queueItems: [],

    // Appearance
    appearance: {
      themeMode: 'auto', // auto | dark | light
      backdrop: 'acrylic', // acrylic | mica | solid
      bgBrightnessDark: 74,
      bgBrightnessLight: 90,
      bgSpectrum: 'bars', // bars | wave | mirror | off
      bgSpecAlpha: 52,
      bgSpecBlur: 10,
      alpha: 32,
      miniFloatOpacity: 88,
      miniFloatFrost: 'acrylic',
      bgBlur: 42,
      cardBlur: false,
      touchMode: false,
      strictLyrics: true,
    },
    resolvedTheme: 'dark',
  };

  let layout = null;
  let lastPosTick = performance.now();
  let lastSpecDraw = performance.now();
  let lastVinylSpecDraw = 0;
  let lyricOffsetSaveTimer = null;
  let rafId = null;
  let bgSpectrumCanvasEl = null;

  // Low-CPU DOM & Canvas Caches (eliminates per-frame getBoundingClientRect & querySelector!)
  const canvasSizeCache = new WeakMap();
  const widgetCache = {
    transports: [], // { curEl, totEl, canvas, lastRatio, lastAccentKey }
    spectrumCanvases: [],
    vinylCanvases: [],
    hasClock: false,
  };
  let lastSeekCurText = '';
  let lastSeekTotText = '';
  let lastClockKey = '';
  let userTouchedModePref = false;
  let suppressClickUntil = 0;
  let userLyricScrollUntil = 0;

  const canvasResizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => {
        for (const entry of entries) {
          const el = entry.target;
          const cr = entry.contentRect;
          canvasSizeCache.set(el, { w: cr.width, h: cr.height });
        }
        drawAllWaveforms(true);
        wakeRenderLoop();
      })
    : null;

  function observeCanvas(canvas) {
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) canvasSizeCache.set(canvas, { w: r.width, h: r.height });
    if (canvasResizeObserver) {
      try { canvasResizeObserver.observe(canvas); } catch {}
    }
  }

  function getCachedCanvasSize(canvas) {
    if (!canvas) return { w: 0, h: 0 };
    let sz = canvasSizeCache.get(canvas);
    if (!sz || sz.w < 10 || sz.h < 6) {
      const r = canvas.getBoundingClientRect();
      sz = { w: r.width, h: r.height };
      if (sz.w > 0 && sz.h > 0) canvasSizeCache.set(canvas, sz);
    }
    return sz;
  }

  function rebuildWidgetCache() {
    widgetCache.transports = [];
    widgetCache.spectrumCanvases = [];
    widgetCache.vinylCanvases = [];
    widgetCache.hasClock = false;
    lastSeekCurText = '';
    lastSeekTotText = '';
    lastClockKey = '';

    forEachWidget('transport', (body) => {
      const canvas = body.querySelector('.waveform-canvas');
      observeCanvas(canvas);
      widgetCache.transports.push({
        curEl: body.querySelector('.t-cur'),
        totEl: body.querySelector('.t-tot'),
        canvas,
        lastRatio: -1,
        lastAccentKey: '',
      });
    });
    forEachWidget('spectrum', (body) => {
      const canvas = body.querySelector('.spectrum-canvas');
      observeCanvas(canvas);
      if (canvas) widgetCache.spectrumCanvases.push(canvas);
    });
    forEachWidget('cover', (body) => {
      const canvas = body.querySelector('.cover-vinyl-spectrum');
      observeCanvas(canvas);
      if (canvas) widgetCache.vinylCanvases.push(canvas);
    });
    forEachWidget('clock', () => { widgetCache.hasClock = true; });
    if (bgSpectrumCanvasEl) observeCanvas(bgSpectrumCanvasEl);
    syncSpectrumSubscription();
    updateSeekTimes(true);
    drawAllWaveforms(true);
    if (widgetCache.hasClock) updateClockWidgets(true);
  }

  function bindLongPress(el, onLongPress, ms = 550) {
    let timer = null;
    let startX = 0;
    let startY = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    el.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      if (e.pointerType !== 'touch' && !state.appearance.touchMode) return;
      startX = e.clientX;
      startY = e.clientY;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        onLongPress(e);
      }, ms);
    });
    el.addEventListener('pointermove', (e) => {
      if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cancel();
    });
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointercancel', cancel);
  }

  // ==================== Helpers ====================
  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  function fmtSize(bytes) {
    if (!bytes) return '-';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / 1024).toFixed(0)} KB`;
  }

  function fmtSampleRate(sr) {
    if (!sr) return '';
    if (sr >= 2000000) return `DSD${Math.round(sr / 44100)} (${(sr / 1e6).toFixed(2)} MHz)`;
    return `${(sr / 1000).toFixed(1).replace(/\.0$/, '')} kHz`;
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg, ms = 2400) {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  function openModal(id) { document.getElementById(id)?.classList.remove('hidden'); }
  function closeModal(id) { document.getElementById(id)?.classList.add('hidden'); }

  // ==================== Frosted Album Cover Crossfade ====================
  function updateAmbientAlbumCover(dataUrl) {
    const elA = document.getElementById('ambient-cover-a');
    const elB = document.getElementById('ambient-cover-b');
    if (!elA || !elB) return;

    if (!dataUrl) {
      elA.classList.remove('visible');
      elB.classList.remove('visible');
      return;
    }

    const nextSlot = state.activeCoverSlot === 'a' ? 'b' : 'a';
    const incoming = nextSlot === 'a' ? elA : elB;
    const outgoing = nextSlot === 'a' ? elB : elA;

    incoming.style.backgroundImage = `url("${dataUrl}")`;
    // Force layout before crossfade
    void incoming.offsetWidth;
    incoming.classList.add('visible');
    outgoing.classList.remove('visible');
    state.activeCoverSlot = nextSlot;
  }

  // ==================== Appearance & Native Backdrop ====================
  function resolveActiveTheme() {
    const mode = state.appearance.themeMode || 'auto';
    if (mode === 'light') return 'light';
    if (mode === 'dark') return 'dark';
    const lum = window.PaletteEngine.getCoverLuminance?.();
    return lum?.suggestedTheme === 'light' ? 'light' : 'dark';
  }

  function clampLyricFontSize(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 16;
    return Math.min(32, Math.max(12, Math.round(n)));
  }

  function loadLyricFontSizeLocal() {
    try {
      const direct = localStorage.getItem(LYRIC_FONT_SIZE_KEY);
      if (direct !== null && direct !== '') {
        state.lyricFontSize = clampLyricFontSize(direct);
        return true;
      }
    } catch {}
    if (typeof state.appearance.lyricFontSize === 'number') {
      state.lyricFontSize = clampLyricFontSize(state.appearance.lyricFontSize);
      return true;
    }
    return false;
  }

  function saveLyricFontSize() {
    const sz = clampLyricFontSize(state.lyricFontSize);
    state.lyricFontSize = sz;
    state.appearance.lyricFontSize = sz;
    try { localStorage.setItem(LYRIC_FONT_SIZE_KEY, String(sz)); } catch {}
    saveAppearance();
    if (state.hostAvailable && window.fb?.config?.set) {
      fb.config.set(LYRIC_FONT_SIZE_KEY, sz).catch(() => {});
    }
  }

  function loadSessionModeLocal() {
    try {
      const raw = localStorage.getItem(SESSION_MODE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            immersiveMode: !!parsed.immersiveMode,
            vinylMode: !!parsed.vinylMode,
          };
        }
      }
    } catch {}
    return null;
  }

  function saveSessionMode() {
    const payload = {
      immersiveMode: !!state.immersiveMode,
      vinylMode: !!state.vinylMode,
    };
    try { localStorage.setItem(SESSION_MODE_KEY, JSON.stringify(payload)); } catch {}
    if (state.hostAvailable && window.fb?.config?.set) {
      fb.config.set(SESSION_MODE_KEY, payload).catch(() => {});
    }
  }

  function setVinylMode(enabled, { persist = true } = {}) {
    const next = !!enabled;
    state.vinylMode = next;
    updateCoverWidgets();
    syncSpectrumSubscription();
    if (!state.vinylMode) {
      clearVinylSpectrumCanvases();
    } else {
      lastVinylSpecDraw = 0;
      wakeRenderLoop();
    }
    if (persist) saveSessionMode();
  }

  function loadAppearance() {
    try {
      const raw = localStorage.getItem(APPEARANCE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.touchMode === 'boolean') userTouchedModePref = true;
        // Seamless migration from legacy glass-dark / glass-light backdrop values
        if (parsed.backdrop === 'glass-dark') {
          parsed.backdrop = 'solid';
          if (!parsed.themeMode) parsed.themeMode = 'dark';
        } else if (parsed.backdrop === 'glass-light') {
          parsed.backdrop = 'solid';
          if (!parsed.themeMode) parsed.themeMode = 'light';
        }
        Object.assign(state.appearance, parsed);
      } else if (window.matchMedia?.('(pointer: coarse)').matches) {
        state.appearance.touchMode = true;
      }
    } catch {}
    loadLyricFontSizeLocal();
    applyAppearance();
  }

  function saveAppearance() {
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(state.appearance)); } catch {}
  }

  async function applyAppearance() {
    const a = state.appearance;
    const resolved = resolveActiveTheme();
    state.resolvedTheme = resolved;
    const isLight = resolved === 'light';
    const brightPct = isLight ? (a.bgBrightnessLight ?? 90) : (a.bgBrightnessDark ?? 74);

    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-backdrop', a.backdrop || 'acrylic');
    document.documentElement.setAttribute('data-card-blur', a.cardBlur ? 'on' : 'off');
    document.body.classList.toggle('touch-mode', !!a.touchMode);
    document.documentElement.style.setProperty('--glass-alpha', String(a.alpha / 100));
    document.documentElement.style.setProperty('--bg-cover-blur', `${a.bgBlur}px`);
    document.documentElement.style.setProperty('--bg-brightness', String(brightPct / 100));
    document.documentElement.style.setProperty('--bg-spec-alpha', a.bgSpectrum === 'off' ? '0' : String(a.bgSpecAlpha / 100));

    const bindVal = (id, val, labelId, suffix) => {
      const el = document.getElementById(id);
      if (el) el.value = val;
      if (labelId) {
        const lbl = document.getElementById(labelId);
        if (lbl) lbl.textContent = `${val}${suffix}`;
      }
    };
    bindVal('sel-theme-mode', a.themeMode || 'auto');
    bindVal('sel-backdrop', a.backdrop || 'acrylic');
    bindVal('rng-bg-bright', brightPct, 'val-bg-bright', '%');
    const lblBr = document.getElementById('lbl-bg-bright');
    if (lblBr) lblBr.textContent = isLight ? '背景亮度 (当前浅色)' : '背景亮度 (当前深色)';
    bindVal('sel-bg-spectrum', a.bgSpectrum);
    bindVal('rng-spec-alpha', a.bgSpecAlpha, 'val-spec-alpha', '%');
    bindVal('rng-spec-blur', a.bgSpecBlur, 'val-spec-blur', 'px');
    bindVal('rng-alpha', a.alpha, 'val-alpha', '%');
    bindVal('rng-float-opacity', a.miniFloatOpacity ?? 88, 'val-float-opacity', '%');
    bindVal('sh-float-opacity', a.miniFloatOpacity ?? 88, 'sh-float-opacity-val', '%');
    bindVal('rng-bg-blur', a.bgBlur, 'val-bg-blur', 'px');
    const ccb = document.getElementById('chk-card-blur');
    if (ccb) ccb.checked = !!a.cardBlur;
    const ctm = document.getElementById('chk-touch-mode');
    if (ctm) ctm.checked = !!a.touchMode;
    const btm = document.getElementById('btn-touch-mode');
    if (btm) btm.classList.toggle('active', !!a.touchMode);
    const cs = document.getElementById('chk-strict-lyrics');
    if (cs) cs.checked = !!a.strictLyrics;
    const bbd = document.getElementById('btn-backdrop');
    if (bbd) {
      const modeNames = { auto: '自动随封面', dark: '深色', light: '浅色' };
      bbd.title = `明暗主题：${modeNames[a.themeMode || 'auto']}（当前：${isLight ? '浅色' : '深色'}）· 点击切换`;
    }

    window.PaletteEngine.refreshForTheme();
    updateVolumeSliderFill();
    syncSpectrumSubscription();
    drawAllWaveforms(true);
    pushMiniFloatState();
    wakeRenderLoop();

    if (!state.hostAvailable || !window.fb?.ui) return;
    try {
      await fb.ui.setDarkMode(!isLight);
      await fb.ui.setCornerPreference('round');
      if (a.backdrop === 'acrylic') {
        await fb.ui.setBackgroundTransparency({ transparent: true });
        await fb.ui.setMica({ enabled: false });
        await fb.ui.setAcrylic({ enabled: true, darkMode: !isLight });
      } else if (a.backdrop === 'mica') {
        await fb.ui.setBackgroundTransparency({ transparent: true });
        await fb.ui.setAcrylic({ enabled: false });
        await fb.ui.setMica({ enabled: true, darkMode: !isLight });
      } else {
        await fb.ui.setAcrylic({ enabled: false });
        await fb.ui.setMica({ enabled: false });
        await fb.ui.setBackgroundTransparency({ transparent: false });
      }
    } catch (e) {
      console.warn('Backdrop update warning:', e);
    }
  }

  // ==================== ESLyric 1.0.8 Main-Menu Discovery ====================
  async function discoverEslyricCommands() {
    if (!state.hostAvailable || !fb.menu?.getMainMenu) return;
    try {
      const res = await fb.menu.getMainMenu();
      const items = res?.items || [];
      const walk = (nodes, trail = '') => {
        for (const n of nodes || []) {
          const label = n.displayLabel || n.label || '';
          const path = n.displayPath || n.path || (trail ? `${trail}/${label}` : label);
          const lower = `${label} ${path}`.toLowerCase();
          if (n.type === 'command' && lower.includes('eslyric')) {
            const cmd = n.guid || path;
            if (/search|搜索|搜词/.test(lower) && !state.eslyricCommands.search) {
              state.eslyricCommands.search = cmd;
            } else if (/desktop|桌面/.test(lower) && !state.eslyricCommands.desktop) {
              state.eslyricCommands.desktop = cmd;
            } else if (/float|悬浮|浮动/.test(lower) && !state.eslyricCommands.floating) {
              state.eslyricCommands.floating = cmd;
            } else if (/pref|setting|设置|选项/.test(lower) && !state.eslyricCommands.prefs) {
              state.eslyricCommands.prefs = cmd;
            }
          }
          if (Array.isArray(n.children)) walk(n.children, path);
        }
      };
      walk(items);
    } catch (e) {
      console.warn('ESLyric menu discovery warning:', e);
    }
  }

  async function runEslyricCommand(kind) {
    if (kind === 'search') {
      openEslyricAutoSearch();
      return;
    }
    if (!state.hostAvailable) {
      toast('请在 foobar2000 中使用 ESLyric 1.0.8');
      return;
    }
    const cmd = state.eslyricCommands[kind];
    if (cmd) {
      const r = await fb.menu.runMainMenuCommand(cmd);
      if (r && r.success !== false) return;
    }
    await openFb2kPreferences();
    toast('请在参数选项 → 工具 → ESLyric 中配置桌面/悬浮歌词');
  }

  // ==================== Fixed Language-Independent Preferences Opener ====================
  async function openFb2kPreferences() {
    if (!state.hostAvailable) {
      toast('预览模式：在 foobar2000 中点击将打开原生“参数选项”');
      return;
    }
    // 1. Official language-independent host API: fb.misc.showPreferences()
    if (fb.misc?.showPreferences) {
      const res = await fb.misc.showPreferences().catch(() => null);
      if (res && res.success !== false) return;
    }
    // 2. Fallback: find Preferences dynamically from main menu tree (supports localized Chinese/English)
    try {
      const mm = await fb.menu.getMainMenu();
      const findPrefs = (nodes) => {
        for (const n of nodes || []) {
          const lbl = `${n.displayLabel || ''} ${n.label || ''}`.toLowerCase();
          if (n.type === 'command' && (lbl.includes('preferences') || lbl.includes('参数选项') || lbl.includes('首选项'))) {
            return n.guid || n.path || n.displayPath;
          }
          if (Array.isArray(n.children)) {
            const hit = findPrefs(n.children);
            if (hit) return hit;
          }
        }
        return null;
      };
      const cmd = findPrefs(mm?.items);
      if (cmd) {
        const r = await fb.menu.runMainMenuCommand(cmd);
        if (r && r.success !== false) return;
      }
    } catch {}
    // 3. Final fallback: library preferences
    if (fb.config?.showLibraryPreferences) {
      await fb.config.showLibraryPreferences().catch(() => {});
    }
  }

  // ==================== Widget Renderers ====================
  function forEachWidget(type, fn) {
    if (type === 'playlist' && state.immersiveMode) {
      const immBody = document.getElementById('imm-playlist-body');
      if (immBody && immBody.childElementCount > 0) {
        fn(immBody, document.getElementById('imm-playlist-drawer'), { id: 'imm-playlist', type: 'playlist' });
      }
      return;
    }
    if (!layout) return;
    for (const item of layout.widgets) {
      if (item.type === type) {
        const card = layout.domMap.get(item.id);
        if (card) fn(card.querySelector('.widget-body'), card, item);
      }
    }
  }

  const HEART_SVG = '<svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
  let hiResSvgSeq = 0;
  function makeSonyHiResSvg() {
    const gid = `hires-gold-${++hiResSvgSeq}`;
    return `
      <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-label="Hi-Res Audio">
        <defs>
          <linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#fde588"/>
            <stop offset="48%" stop-color="#dfb038"/>
            <stop offset="100%" stop-color="#b47d14"/>
          </linearGradient>
        </defs>
        <rect x="0" y="0" width="64" height="40" fill="url(#${gid})"/>
        <rect x="0" y="40" width="64" height="24" fill="#0b0c0f"/>
        <text x="32" y="28.5" text-anchor="middle" fill="#0b0c0f" font-family="'Segoe UI', Arial, sans-serif" font-weight="900" font-style="italic" font-size="18.5" letter-spacing="-0.6">Hi-Res</text>
        <text x="32" y="56.5" text-anchor="middle" fill="#ecc252" font-family="'Segoe UI', Arial, sans-serif" font-weight="700" font-size="13" letter-spacing="1.6">AUDIO</text>
      </svg>
    `;
  }

  function getTrackBitDepth(t) {
    if (!t) return 0;
    const raw = t.bitDepth ?? t.bitsPerSample ?? t.bitspersample ?? t.bps ?? 0;
    const n = parseInt(String(raw), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function isDsdTrack(t) {
    if (!t) return false;
    const codec = String(t.codec || '');
    const path = String(t.path || '').replace(/\|subsong:\d+$/, '');
    const sr = Number(t.sampleRate || 0);
    return /dsd|dsf|dff|sacd|dst/i.test(codec) || sr >= 2000000 || /\.(dsf|dff)$/i.test(path);
  }

  function isHiResAudio(t) {
    if (!t) return false;
    if (isDsdTrack(t)) return true;
    const sr = Number(t.sampleRate || 0);
    const bd = getTrackBitDepth(t);
    return sr >= 48000 && bd >= 24;
  }

  async function resolveTrackBitDepth(track) {
    if (!track || !track.path || isDsdTrack(track) || getTrackBitDepth(track) > 0) return;
    if (!state.hostAvailable) return;
    try {
      if (fb.titleformat?.eval) {
        const r1 = await fb.titleformat.eval('%__bitspersample%', track.path).catch(() => null);
        let n = parseInt(String(r1?.value ?? r1?.result ?? ''), 10);
        if (!Number.isFinite(n) || n <= 0) {
          const r2 = await fb.titleformat.eval('%bitspersample%', track.path).catch(() => null);
          n = parseInt(String(r2?.value ?? r2?.result ?? ''), 10);
        }
        if (Number.isFinite(n) && n > 0) {
          track.bitDepth = n;
          return;
        }
      }
      if (fb.metadata?.read) {
        const subOpts = (track.subsong && Number(track.subsong) > 0) ? { cueIndex: Number(track.subsong) } : undefined;
        const mr = await fb.metadata.read(track.path, subOpts).catch(() => null);
        const raw = mr?.info?.bitspersample ?? mr?.info?.bitsPerSample ?? mr?.info?.bitDepth ?? 0;
        const n = parseInt(String(raw), 10);
        if (Number.isFinite(n) && n > 0) track.bitDepth = n;
      }
    } catch {}
  }

  // --- 1. Cover & Track Hero ---
  function mountCover(body) {
    body.innerHTML = `
      <div class="cover-wrap">
        <div class="cover-art-stage">
          <canvas class="cover-vinyl-spectrum" aria-hidden="true"></canvas>
          <div class="cover-art-box" title="点击切换方形/黑胶样式，右键呼出曲目菜单（支持手动编辑标签）">
            <div class="cover-placeholder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3">
                <circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>
                <path d="M12 5a7 7 0 0 1 7 7"/>
              </svg>
            </div>
          </div>
          <div class="cover-hires-badge hidden" title="Sony Hi-Res Audio 高解析度音频认证">${makeSonyHiResSvg()}</div>
          <button class="cover-heart-btn" title="添加红心收藏" aria-label="单曲红心">${HEART_SVG}</button>
        </div>
        <div class="cover-meta">
          <div class="cover-track-title">等待播放</div>
          <div class="cover-track-artist">选择一首歌曲开始聆听</div>
          <div class="cover-track-album"></div>
          <div class="cover-badges"></div>
        </div>
      </div>
    `;
    const box = body.querySelector('.cover-art-box');
    const heartBtn = body.querySelector('.cover-heart-btn');

    heartBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!state.track) {
        toast('当前没有正在播放的曲目');
        return;
      }
      const loved = window.FavoritesStore?.toggle(state.track);
      toast(loved ? `❤️ 已红心收藏「${state.track.title || '当前曲目'}」` : '已取消红心收藏');
    });

    box.addEventListener('click', () => {
      setVinylMode(!state.vinylMode);
    });
    box.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (state.track) {
        showTrackContextMenu(state.track, state.playingTrackIdx, e.clientX, e.clientY, e.screenX, e.screenY, 'cover');
      }
    });
    bindLongPress(box, (e) => {
      if (state.track) {
        showTrackContextMenu(state.track, state.playingTrackIdx, e.clientX, e.clientY, e.screenX, e.screenY, 'cover');
      }
    });
    updateCoverWidgets();
  }

  function updateCoverWidgets() {
    const t = state.track;
    const isLoved = !!(t && window.FavoritesStore?.isLoved(t));
    const tb = document.getElementById('tb-now-playing');
    if (tb) {
      tb.textContent = t
        ? `${t.title || '未知曲目'}${t.artist ? ' — ' + t.artist : ''}`
        : 'foobar2000 · Foomini';
    }

    forEachWidget('cover', (body) => {
      const stage = body.querySelector('.cover-art-stage');
      const box = body.querySelector('.cover-art-box');
      if (!box) return;
      if (stage) stage.classList.toggle('vinyl-active', state.vinylMode);
      box.classList.toggle('vinyl', state.vinylMode);
      box.classList.toggle('spinning', state.vinylMode && state.playbackState === 'playing');

      const hb = body.querySelector('.cover-heart-btn');
      if (hb) {
        hb.classList.toggle('loved', isLoved);
        hb.classList.toggle('hidden', !t);
        hb.title = isLoved ? '取消红心收藏' : '添加红心收藏';
      }

      const hiRes = isHiResAudio(t);
      const bd = getTrackBitDepth(t);
      const hrEl = body.querySelector('.cover-hires-badge');
      if (hrEl) {
        hrEl.classList.toggle('hidden', !hiRes);
        if (hiRes && t) {
          const specDesc = isDsdTrack(t)
            ? `${(t.codec || 'DSD').toUpperCase()}${t.sampleRate ? ' · ' + fmtSampleRate(t.sampleRate) : ''}`
            : `${fmtSampleRate(t.sampleRate)} / ${bd}-bit`;
          hrEl.title = `Sony Hi-Res Audio 高解析度音频认证 (${specDesc})`;
        }
      }

      if (state.coverDataUrl) {
        let img = box.querySelector('img');
        if (!img) {
          box.innerHTML = `<img alt="Album Art" />`;
          img = box.querySelector('img');
        }
        if (img.src !== state.coverDataUrl) img.src = state.coverDataUrl;
      } else if (!box.querySelector('.cover-placeholder')) {
        box.innerHTML = `<div class="cover-placeholder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg></div>`;
      }

      body.querySelector('.cover-track-title').textContent = t?.title || '等待播放';
      body.querySelector('.cover-track-artist').textContent = t?.artist || (t ? '未知艺术家' : '双击播放列表中的曲目');
      body.querySelector('.cover-track-album').textContent = t?.album ? `${t.album}${t.date ? ' · ' + t.date : ''}` : '';

      const badges = body.querySelector('.cover-badges');
      if (t) {
        const items = [];
        if (t.codec) items.push(`<span class="tech-badge ${hiRes ? 'hires' : ''}">${escHtml(t.codec.toUpperCase())}</span>`);
        if (t.sampleRate) items.push(`<span class="tech-badge ${hiRes ? 'hires' : ''}">${escHtml(fmtSampleRate(t.sampleRate))}</span>`);
        if (bd > 0 && !isDsdTrack(t)) items.push(`<span class="tech-badge ${hiRes ? 'hires' : ''}">${bd}-bit</span>`);
        if (t.bitrate) items.push(`<span class="tech-badge">${t.bitrate} kbps</span>`);
        badges.innerHTML = items.join('');
      } else {
        badges.innerHTML = '';
      }
    });
    updateImmersiveCover();
    pushMiniFloatState();
  }

  // --- 2. Transport & Waveform Seekbar (Dynamic Accent Volume & Progress) ---
  function mountTransport(body) {
    body.innerHTML = `
      <div class="transport-wrap">
        <div class="seek-area">
          <div class="waveform-seek" title="点击或拖动跳转进度">
            <canvas class="waveform-canvas"></canvas>
          </div>
          <div class="seek-times">
            <span class="t-cur">0:00</span>
            <span class="t-tot">0:00</span>
          </div>
        </div>
        <div class="transport-row">
          <div class="transport-btns">
            <button class="ctrl-btn stroke btn-order" title="切换播放顺序"></button>
            <button class="ctrl-btn btn-prev" title="上一首">
              <svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>
            </button>
            <button class="ctrl-btn play-main btn-play" title="播放 / 暂停"></button>
            <button class="ctrl-btn btn-next" title="下一首">
              <svg viewBox="0 0 24 24"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>
            </button>
            <button class="ctrl-btn btn-stop" title="停止">
              <svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
            </button>
            <button class="ctrl-btn stroke btn-sac" title="播完当前曲目后停止">
              <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>
            </button>
          </div>
          <div class="vol-group">
            <button class="ctrl-btn stroke btn-mute" title="静音">
              <svg viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
            </button>
            <input type="range" class="vol-slider" min="0" max="100" value="${state.volume}" />
            <span class="vol-pct">${state.volume}%</span>
          </div>
        </div>
      </div>
    `;

    body.querySelector('.btn-play').addEventListener('click', () => handleTransportToggle());
    body.querySelector('.btn-prev').addEventListener('click', () => handleTransportPrev());
    body.querySelector('.btn-next').addEventListener('click', () => handleTransportNext());
    body.querySelector('.btn-stop').addEventListener('click', () => state.hostAvailable && fb.player.stop());
    body.querySelector('.btn-sac').addEventListener('click', () => state.hostAvailable && fb.player.toggleStopAfterCurrent());
    body.querySelector('.btn-order').addEventListener('click', async () => {
      if (!state.hostAvailable) return;
      const nextIdx = (state.orderIndex + 1) % PLAYBACK_ORDERS.length;
      await fb.player.setOrder(nextIdx);
      state.orderIndex = nextIdx;
      updateTransportWidgets();
      toast(`播放顺序：${PLAYBACK_ORDERS[nextIdx].label}`);
    });
    body.querySelector('.btn-mute').addEventListener('click', () => state.hostAvailable && fb.player.toggleMute());

    const slider = body.querySelector('.vol-slider');
    slider.addEventListener('input', () => {
      const v = Number(slider.value);
      state.volume = v;
      state.muted = v === 0;
      updateTransportWidgets();
      if (state.hostAvailable) fb.player.setVolume(v);
    });
    body.querySelector('.vol-group').addEventListener('wheel', (e) => {
      e.preventDefault();
      const v = Math.max(0, Math.min(100, state.volume + (e.deltaY < 0 ? 4 : -4)));
      state.volume = v;
      state.muted = v === 0;
      updateTransportWidgets();
      if (state.hostAvailable) fb.player.setVolume(v);
    });

    const seekEl = body.querySelector('.waveform-seek');
    let seeking = false;
    let seekRect = null;
    const doSeek = (clientX) => {
      if (!state.duration || !state.hostAvailable) return;
      const rect = seekRect || seekEl.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      const targetSec = ratio * state.duration;
      state.position = targetSec;
      lastPosTick = performance.now();
      fb.player.seek(targetSec);
      drawAllWaveforms(true);
      updateSeekTimes(true);
    };
    seekEl.addEventListener('pointerdown', (e) => {
      seeking = true;
      seekRect = seekEl.getBoundingClientRect();
      const pid = e.pointerId;
      try { if (pid != null) seekEl.setPointerCapture(pid); } catch {}
      doSeek(e.clientX);
      const onM = (ev) => {
        if (!seeking || (pid != null && ev.pointerId != null && ev.pointerId !== pid)) return;
        doSeek(ev.clientX);
      };
      const onU = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        seeking = false;
        seekRect = null;
        try { if (pid != null) seekEl.releasePointerCapture(pid); } catch {}
        window.removeEventListener('pointermove', onM);
        window.removeEventListener('pointerup', onU);
        window.removeEventListener('pointercancel', onU);
      };
      window.addEventListener('pointermove', onM);
      window.addEventListener('pointerup', onU);
      window.addEventListener('pointercancel', onU);
    });

    updateTransportWidgets();
    drawAllWaveforms(true);
  }

  function updateVolumeSliderFill() {
    const pct = state.muted ? 0 : Math.max(0, Math.min(100, Math.round(state.volume)));
    forEachWidget('transport', (body) => {
      const sl = body.querySelector('.vol-slider');
      if (sl) sl.style.setProperty('--vol-pct', `${pct}%`);
    });
    const immVol = document.getElementById('imm-vol-slider');
    if (immVol) immVol.style.setProperty('--vol-pct', `${pct}%`);
  }

  function updateTransportWidgets() {
    const playSvg = state.playbackState === 'playing'
      ? '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.2"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>';
    const ord = PLAYBACK_ORDERS[state.orderIndex] || PLAYBACK_ORDERS[0];

    forEachWidget('transport', (body) => {
      const bp = body.querySelector('.btn-play');
      if (bp) bp.innerHTML = playSvg;
      const bo = body.querySelector('.btn-order');
      if (bo) {
        bo.textContent = ord.icon;
        bo.title = `播放顺序：${ord.label}（点击切换）`;
      }
      body.querySelector('.btn-sac')?.classList.toggle('active', state.stopAfterCurrent);
      body.querySelector('.btn-mute')?.classList.toggle('active', state.muted);
      const sl = body.querySelector('.vol-slider');
      if (sl) sl.value = state.muted ? 0 : state.volume;
      const pct = body.querySelector('.vol-pct');
      if (pct) pct.textContent = state.muted ? '静音' : `${Math.round(state.volume)}%`;
    });
    updateImmersiveTransport(playSvg, ord);
    updateVolumeSliderFill();
    updateSeekTimes();
    pushMiniFloatState();
  }

  function updateSeekTimes(force = false) {
    const cur = fmtTime(state.position);
    const tot = fmtTime(state.duration);
    updateImmersiveSeek(cur, tot);
    if (!force && cur === lastSeekCurText && tot === lastSeekTotText) return;
    lastSeekCurText = cur;
    lastSeekTotText = tot;
    for (const item of widgetCache.transports) {
      if (item.curEl) item.curEl.textContent = cur;
      if (item.totEl) item.totEl.textContent = tot;
    }
  }

  function drawAllWaveforms(force = false) {
    if (!widgetCache.transports.length) return;
    const ratio = state.duration > 0 ? Math.max(0, Math.min(1, state.position / state.duration)) : 0;
    const [ar, ag, ab] = window.PaletteEngine.getCurrentAccent();
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const accentKey = `${ar},${ag},${ab},${isLight ? 1 : 0}`;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const wf = state.waveform;
    const hasWf = Array.isArray(wf) && wf.length > 8;

    for (const item of widgetCache.transports) {
      const canvas = item.canvas;
      if (!canvas) continue;
      const sz = getCachedCanvasSize(canvas);
      if (sz.w < 10 || sz.h < 6) continue;
      const cw = Math.round(sz.w * dpr);
      const ch = Math.round(sz.h * dpr);
      const resized = (canvas.width !== cw || canvas.height !== ch);
      // Skip redundant redraws when playhead moved < 0.75px!
      if (!force && !resized && item.lastAccentKey === accentKey && Math.abs(ratio - item.lastRatio) * cw < 0.75) {
        continue;
      }
      if (resized) {
        canvas.width = cw;
        canvas.height = ch;
      }
      item.lastRatio = ratio;
      item.lastAccentKey = accentKey;

      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, cw, ch);

      if (hasWf) {
        const bars = wf.length;
        const step = cw / bars;
        const barW = Math.max(1.5 * dpr, step * 0.62);
        const midY = ch / 2;
        const splitIdx = Math.floor(ratio * bars);

        // Batch into just 2 fills (played + unplayed) instead of 140 individual fills!
        ctx.fillStyle = `rgba(${ar},${ag},${ab},0.96)`;
        ctx.beginPath();
        for (let i = 0; i <= Math.min(splitIdx, bars - 1); i++) {
          const amp = Math.max(0.08, Math.min(1, Math.abs(wf[i])));
          const bh = amp * (ch * 0.84);
          ctx.roundRect(i * step, midY - bh / 2, barW, bh, barW / 2);
        }
        ctx.fill();

        if (splitIdx + 1 < bars) {
          ctx.fillStyle = isLight ? 'rgba(15,23,42,0.18)' : 'rgba(255,255,255,0.2)';
          ctx.beginPath();
          for (let i = Math.max(0, splitIdx + 1); i < bars; i++) {
            const amp = Math.max(0.08, Math.min(1, Math.abs(wf[i])));
            const bh = amp * (ch * 0.84);
            ctx.roundRect(i * step, midY - bh / 2, barW, bh, barW / 2);
          }
          ctx.fill();
        }
      } else {
        const trackH = 5 * dpr;
        const y = (ch - trackH) / 2;
        ctx.fillStyle = isLight ? 'rgba(15,23,42,0.16)' : 'rgba(255,255,255,0.18)';
        ctx.beginPath();
        ctx.roundRect(0, y, cw, trackH, trackH / 2);
        ctx.fill();

        const playedW = cw * ratio;
        if (playedW > 0) {
          ctx.fillStyle = `rgb(${ar},${ag},${ab})`;
          ctx.beginPath();
          ctx.roundRect(0, y, playedW, trackH, trackH / 2);
          ctx.fill();
        }
        const knobX = Math.max(5.5 * dpr, Math.min(cw - 5.5 * dpr, playedW));
        // Soft halo ring (replaces expensive shadowBlur!)
        ctx.fillStyle = `rgba(${ar},${ag},${ab},0.34)`;
        ctx.beginPath();
        ctx.arc(knobX, ch / 2, 9 * dpr, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(knobX, ch / 2, 5.5 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // --- 3. Synchronized Lyrics (Auto-Hide Toolbar) + Embedded Video Player ---
  const VIDEO_EXT_RX = /\.(mp4|mkv|webm|mov|avi|m4v|ts|m2ts|mts|flv|wmv|mpg|mpeg|ogv|3gp|vob|rmvb|rm)$/i;
  const videoFollowers = []; // active fb.MediaElementFollower instances
  let activePseudoFs = null; // { wrap, placeholder }

  function exitPseudoVideoFullscreen() {
    if (!activePseudoFs) {
      state.video.pseudoFullscreen = false;
      return;
    }
    const { wrap, placeholder } = activePseudoFs;
    activePseudoFs = null;
    state.video.pseudoFullscreen = false;
    wrap?.classList.remove('pseudo-fullscreen');
    if (placeholder?.parentNode && wrap) {
      placeholder.parentNode.replaceChild(wrap, placeholder);
    } else if (wrap?.parentNode === document.body) {
      wrap.remove();
    }
    if (state.hostAvailable && fb.ui?.exitFullscreen) fb.ui.exitFullscreen().catch(() => {});
  }

  function disposeVideoFollowers() {
    exitPseudoVideoFullscreen();
    while (videoFollowers.length) {
      const f = videoFollowers.pop();
      try { f.dispose(); } catch {}
    }
  }

  async function detectVideoTrack(track) {
    if (!track || !track.path) return { isVideo: false, info: null };
    const cleanPath = String(track.path).replace(/\|subsong:\d+$/, '');
    const extMatch = VIDEO_EXT_RX.test(cleanPath);
    if (!extMatch) return { isVideo: false, info: null };

    if (state.hostAvailable && fb.media?.getContainerInfo) {
      try {
        const ci = await fb.media.getContainerInfo(cleanPath).catch(() => null);
        if (ci && ci.success !== false && ci.recognized && Array.isArray(ci.tracks)) {
          const vTrack = ci.tracks.find((x) => x.type === 'video');
          if (!vTrack) {
            // Audio-only container (e.g. audio-only MP4/WebM) -> keep Lyrics mode!
            return { isVideo: false, info: null };
          }
          return { isVideo: true, info: vTrack };
        }
      } catch {}
    }
    return { isVideo: true, info: null };
  }

  function isVideoWrapFullscreen(wrap) {
    return document.fullscreenElement === wrap || wrap.classList.contains('pseudo-fullscreen');
  }

  async function toggleVideoFullscreen(wrap) {
    if (!wrap) return;
    if (document.fullscreenElement === wrap) {
      await document.exitFullscreen().catch(() => {});
      updateVideoWidgetsHud();
      return;
    }
    if (wrap.classList.contains('pseudo-fullscreen')) {
      exitPseudoVideoFullscreen();
      updateVideoWidgetsHud();
      return;
    }
    // Try native HTML5 Fullscreen first; fall back seamlessly to body-mounted cinema fullscreen (escapes widget-card CSS containment!)
    try {
      if (typeof wrap.requestFullscreen === 'function') {
        await wrap.requestFullscreen();
        if (document.fullscreenElement === wrap) {
          updateVideoWidgetsHud();
          return;
        }
      }
    } catch {}
    const placeholder = document.createComment('gc-video-fs-placeholder');
    if (wrap.parentNode) wrap.parentNode.replaceChild(placeholder, wrap);
    document.body.appendChild(wrap);
    wrap.classList.add('pseudo-fullscreen');
    activePseudoFs = { wrap, placeholder };
    state.video.pseudoFullscreen = true;
    if (state.hostAvailable && fb.ui?.enterFullscreen) fb.ui.enterFullscreen().catch(() => {});
    updateVideoWidgetsHud();
  }

  function getAllActiveVideoWraps() {
    const wraps = [];
    forEachWidget('lyrics', (body) => {
      const w = body.querySelector('.lrc-video-wrap');
      if (w) wraps.push(w);
    });
    if (activePseudoFs?.wrap && !wraps.includes(activePseudoFs.wrap)) {
      wraps.push(activePseudoFs.wrap);
    }
    return wraps;
  }

  function updateVideoWidgetsHud() {
    if (!state.video.active || !state.video.showVideo) return;
    const playing = state.playbackState === 'playing';
    const cur = state.position || 0;
    const dur = state.duration || 0;
    const ratio = dur > 0 ? Math.min(1000, Math.max(0, Math.round((cur / dur) * 1000))) : 0;
    const timeText = `${fmtTime(cur)} / ${fmtTime(dur)}`;

    for (const wrap of getAllActiveVideoWraps()) {
      wrap.classList.toggle('paused', !playing);
      wrap.classList.toggle('fit-cover', state.video.fit === 'cover');
      const playBtn = wrap.querySelector('.btn-v-play');
      if (playBtn) playBtn.textContent = playing ? '⏸' : '▶';
      const seek = wrap.querySelector('.lrc-video-seek');
      if (seek && document.activeElement !== seek) seek.value = String(ratio);
      const tEl = wrap.querySelector('.lrc-video-time');
      if (tEl) tEl.textContent = timeText;
      const fsBtn = wrap.querySelector('.btn-v-fs');
      const fs = isVideoWrapFullscreen(wrap);
      if (fsBtn) fsBtn.textContent = fs ? '退出全屏' : '⛶ 全屏';
      const fsBtnBot = wrap.querySelector('.btn-v-fs-bottom');
      if (fsBtnBot) fsBtnBot.textContent = fs ? '退出全屏' : '⛶ 全屏';
      const fitBtn = wrap.querySelector('.btn-v-fit');
      if (fitBtn) fitBtn.textContent = state.video.fit === 'cover' ? '适应' : '铺满';
    }
  }

  function mountVideoIntoStage(stage, card) {
    const t = state.track;
    const info = state.video.info;
    const specParts = [];
    if (info?.width && info?.height) specParts.push(`${info.width}×${info.height}`);
    if (info?.frameRate) specParts.push(`${Math.round(info.frameRate)}fps`);
    const specText = specParts.join(' · ') || 'VIDEO';

    const titleEl = card?.querySelector('.widget-title');
    if (titleEl) titleEl.textContent = '视频播放';

    stage.innerHTML = `
      <div class="lrc-video-wrap${state.playbackState !== 'playing' ? ' paused' : ''}${state.video.fit === 'cover' ? ' fit-cover' : ''}" data-video-path="${escHtml(t?.path || '')}">
        <video class="lrc-video-el" playsinline muted></video>
        <div class="lrc-video-hud">
          <div class="lrc-video-top">
            <div class="lrc-video-title-box">
              <span class="lrc-video-spec-pill">${escHtml(specText)}</span>
              <span class="lrc-video-title-text">${escHtml(t?.title || t?.path?.split(/[\\/]/).pop() || '视频')}</span>
            </div>
            <div class="lrc-video-top-actions">
              <button class="lrc-vbtn btn-v-to-lyrics" title="切换回歌词视图">切换歌词</button>
              <button class="lrc-vbtn btn-v-fit" title="切换画面适应/铺满">${state.video.fit === 'cover' ? '适应' : '铺满'}</button>
              <button class="lrc-vbtn primary btn-v-fs" title="全屏 / 退出全屏（双击画面亦可）">⛶ 全屏</button>
            </div>
          </div>
          <div class="lrc-video-bottom">
            <div class="lrc-video-seek-row">
              <input type="range" class="lrc-video-seek" min="0" max="1000" value="0" />
              <span class="lrc-video-time">${fmtTime(state.position)} / ${fmtTime(state.duration)}</span>
            </div>
            <div class="lrc-video-ctrl-row">
              <div class="lrc-video-ctrl-left">
                <button class="lrc-vbtn btn-v-prev" title="上一首">⏮</button>
                <button class="lrc-vbtn primary btn-v-play" title="播放 / 暂停">${state.playbackState === 'playing' ? '⏸' : '▶'}</button>
                <button class="lrc-vbtn btn-v-next" title="下一首">⏭</button>
              </div>
              <div class="lrc-video-ctrl-right">
                <button class="lrc-vbtn btn-v-fs-bottom" title="全屏播放">⛶ 全屏</button>
              </div>
            </div>
          </div>
        </div>
        <div class="lrc-video-error hidden">
          <div style="font-size:24px;">🎬</div>
          <div style="font-weight:600;font-size:14px;">视频画面无法在内置播放器解码</div>
          <div class="lrc-video-error-sub"></div>
          <div style="display:flex;gap:8px;margin-top:4px;">
            <button class="pill-btn primary btn-v-err-lyrics">切换歌词视图</button>
            <button class="pill-btn btn-v-err-ext">用系统播放器打开</button>
          </div>
        </div>
      </div>
    `;

    const wrap = stage.querySelector('.lrc-video-wrap');
    const videoEl = stage.querySelector('.lrc-video-el');
    const errBox = stage.querySelector('.lrc-video-error');
    const errSub = stage.querySelector('.lrc-video-error-sub');

    const showVideoError = (msg) => {
      if (errSub) errSub.textContent = msg || '可能使用了 WebView2 暂不支持的视频编码（音频仍由 foobar2000 正常播放）。';
      errBox?.classList.remove('hidden');
    };

    // Click toggles play/pause (or HUD in touch mode); double-click toggles fullscreen!
    let clickTimer = null;
    videoEl.addEventListener('click', () => {
      if (state.appearance.touchMode) {
        wrap.classList.toggle('hud-visible');
        return;
      }
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; }
      clickTimer = setTimeout(() => {
        clickTimer = null;
        if (state.hostAvailable) fb.player.toggle();
      }, 210);
    });
    videoEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
      toggleVideoFullscreen(wrap);
    });

    wrap.querySelector('.btn-v-to-lyrics').addEventListener('click', () => {
      state.video.showVideo = false;
      renderAllLyrics();
    });
    wrap.querySelector('.btn-v-err-lyrics').addEventListener('click', () => {
      state.video.showVideo = false;
      renderAllLyrics();
    });
    wrap.querySelector('.btn-v-err-ext').addEventListener('click', () => {
      if (state.hostAvailable && t?.path && fb.shell?.openWith) fb.shell.openWith(t.path).catch(() => {});
    });
    wrap.querySelector('.btn-v-fit').addEventListener('click', () => {
      state.video.fit = state.video.fit === 'cover' ? 'contain' : 'cover';
      updateVideoWidgetsHud();
    });
    wrap.querySelector('.btn-v-fs').addEventListener('click', () => toggleVideoFullscreen(wrap));
    wrap.querySelector('.btn-v-fs-bottom').addEventListener('click', () => toggleVideoFullscreen(wrap));
    wrap.querySelector('.btn-v-prev').addEventListener('click', () => state.hostAvailable && fb.player.prev());
    wrap.querySelector('.btn-v-play').addEventListener('click', () => state.hostAvailable && fb.player.toggle());
    wrap.querySelector('.btn-v-next').addEventListener('click', () => state.hostAvailable && fb.player.next());

    const seekInp = wrap.querySelector('.lrc-video-seek');
    seekInp.addEventListener('input', () => {
      if (!state.duration || !state.hostAvailable) return;
      const targetSec = (Number(seekInp.value) / 1000) * state.duration;
      state.position = targetSec;
      lastPosTick = performance.now();
      fb.player.seek(targetSec);
      drawAllWaveforms(true);
      updateSeekTimes(true);
      updateVideoWidgetsHud();
    });

    wrap.addEventListener('fullscreenchange', () => updateVideoWidgetsHud());

    // Bind official foo_ui_webview2 MediaElementFollower (zero-drift synced to foobar2000 audio clock!)
    if (state.hostAvailable && t?.path && window.fb?.MediaElementFollower) {
      try {
        const follower = new fb.MediaElementFollower(videoEl);
        videoFollowers.push(follower);
        follower.onError((err) => {
          showVideoError(err?.message || '视频流加载或解码失败');
        });
        follower.setSource(t.path).catch((err) => {
          showVideoError(err?.message || '无法获取本地视频流地址');
        });
      } catch (e) {
        showVideoError(e?.message || '初始化视频同步器失败');
      }
    } else if (state.hostAvailable && t?.path && window.fb?.media?.getStreamUrl) {
      fb.media.getStreamUrl(t.path).then((res) => {
        if (res?.success !== false && res?.url) {
          videoEl.crossOrigin = 'anonymous';
          videoEl.src = res.url;
          videoEl.play().catch(() => {});
        } else {
          showVideoError(res?.error || '无法加载视频流');
        }
      }).catch((e) => showVideoError(e?.message));
    }

    updateVideoWidgetsHud();
  }

  function mountLyrics(body) {
    body.innerHTML = `
      <div class="lyrics-shade-pill" aria-hidden="true"></div>
      <div class="lyrics-toolbar">
        <span class="lyrics-source-badge">待加载歌词</span>
        <div class="lyrics-tools-wrap">
          <div class="lyrics-tools">
            <button class="mini-btn accent-btn btn-lrc-to-video hidden" title="返回视频播放画面">🎬 返回视频</button>
            <button class="mini-btn accent-btn btn-lrc-eslyric" title="ESLyric 多源自动搜词 / 手动搜索歌词">搜词</button>
            <button class="mini-btn btn-lrc-inst" title="将当前曲目标记/取消标记为纯音乐（不再自动匹配歌词）">纯音乐</button>
            <button class="mini-btn btn-lrc-reload" title="重新从 ESLyric 歌词库与在线源加载">刷新</button>
            <button class="mini-btn btn-lrc-save" title="保存到 ESLyric 歌词库 (profile\\lyrics) 并记忆当前延迟">保存</button>
            <span class="lrc-offset-group" title="歌词延迟微调（0.1s 步进，点击数值归零；仅在保存歌词时按单曲记忆）">
              <button class="mini-btn btn-lrc-delay-minus" title="歌词提前 0.1s (-0.1s)">-0.1s</button>
              <button class="mini-btn btn-lrc-delay-reset" title="当前歌词延迟偏移（点击归零）">0.0s</button>
              <button class="mini-btn btn-lrc-delay-plus" title="歌词延后 0.1s (+0.1s)">+0.1s</button>
            </span>
            <button class="mini-btn btn-lrc-smaller" title="缩小字号（自动记忆）">A-</button>
            <button class="mini-btn btn-lrc-bigger" title="放大字号（自动记忆）">A+</button>
          </div>
          <button class="btn-lrc-tools-toggle" title="展开 / 收起歌词操作按钮" aria-label="歌词操作">⋯</button>
        </div>
      </div>
      <div class="lyrics-stage" style="flex:1;min-height:0;display:flex;flex-direction:column;"></div>
    `;

    const toolbar = body.querySelector('.lyrics-toolbar');
    const toggleBtn = body.querySelector('.btn-lrc-tools-toggle');
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toolbar.classList.toggle('tools-open');
    });

    // Desktop non-touch notification-shade hover controller with enter/leave debounce buffers
    const OPEN_DELAY_MS = 180;
    const CLOSE_DELAY_MS = 380;
    const TOP_TRIGGER_PX = 54;
    let openTimer = null;
    let closeTimer = null;
    let pointerInZone = false;

    const clearShadeTimers = () => {
      if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    };
    const setShadeOpen = (open) => {
      toolbar.classList.toggle('shade-open', open);
      body.classList.toggle('shade-active', open);
    };
    const scheduleShadeOpen = () => {
      if (document.body.classList.contains('touch-mode') || toolbar.classList.contains('hidden')) return;
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      if (toolbar.classList.contains('shade-open') || openTimer) return;
      openTimer = setTimeout(() => {
        openTimer = null;
        if (pointerInZone && !document.body.classList.contains('touch-mode') && !toolbar.classList.contains('hidden')) {
          setShadeOpen(true);
        }
      }, OPEN_DELAY_MS);
    };
    const scheduleShadeClose = () => {
      if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      if (!toolbar.classList.contains('shade-open') || closeTimer) return;
      closeTimer = setTimeout(() => {
        closeTimer = null;
        if (!pointerInZone && !toolbar.querySelector(':focus-visible')) {
          setShadeOpen(false);
        }
      }, CLOSE_DELAY_MS);
    };

    const card = body.closest('.widget-card');
    const header = card?.querySelector('.widget-header');
    if (header) {
      header.addEventListener('mouseenter', () => {
        pointerInZone = true;
        scheduleShadeOpen();
      });
      header.addEventListener('mouseleave', (e) => {
        if (toolbar.contains(e.relatedTarget) || body.contains(e.relatedTarget)) return;
        pointerInZone = false;
        scheduleShadeClose();
      });
    }
    toolbar.addEventListener('mouseenter', () => {
      pointerInZone = true;
      scheduleShadeOpen();
    });
    toolbar.addEventListener('focusout', () => {
      if (!pointerInZone) scheduleShadeClose();
    });
    body.addEventListener('mousemove', (e) => {
      if (document.body.classList.contains('touch-mode') || toolbar.classList.contains('hidden')) return;
      const rect = body.getBoundingClientRect();
      const relY = e.clientY - rect.top;
      const onBar = toolbar.classList.contains('shade-open') && toolbar.contains(e.target);
      const inTop = onBar || (relY >= 0 && relY <= TOP_TRIGGER_PX);
      if (inTop) {
        pointerInZone = true;
        scheduleShadeOpen();
      } else if (pointerInZone) {
        pointerInZone = false;
        scheduleShadeClose();
      }
    });
    body.addEventListener('mouseleave', (e) => {
      if (header && header.contains(e.relatedTarget)) return;
      pointerInZone = false;
      scheduleShadeClose();
    });
    body._resetLyricsShade = () => {
      clearShadeTimers();
      pointerInZone = false;
      setShadeOpen(false);
    };

    body.querySelector('.btn-lrc-to-video').addEventListener('click', () => {
      state.video.showVideo = true;
      toolbar.classList.remove('tools-open');
      body._resetLyricsShade?.();
      renderAllLyrics();
    });
    body.querySelector('.btn-lrc-eslyric').addEventListener('click', () => {
      toolbar.classList.remove('tools-open');
      body._resetLyricsShade?.();
      runEslyricCommand('search');
    });
    body.querySelector('.btn-lrc-inst').addEventListener('click', () => toggleManualInstrumentalForCurrentTrack());
    body.querySelector('.btn-lrc-reload').addEventListener('click', () => refreshLyricsForCurrentTrack(true));
    body.querySelector('.btn-lrc-smaller').addEventListener('click', () => {
      state.lyricFontSize = Math.max(12, state.lyricFontSize - 2);
      saveLyricFontSize();
      renderAllLyrics();
      toast(`歌词字号：${state.lyricFontSize}px`, 1100);
    });
    body.querySelector('.btn-lrc-bigger').addEventListener('click', () => {
      state.lyricFontSize = Math.min(32, state.lyricFontSize + 2);
      saveLyricFontSize();
      renderAllLyrics();
      toast(`歌词字号：${state.lyricFontSize}px`, 1100);
    });
    body.querySelector('.btn-lrc-delay-minus').addEventListener('click', () => adjustLyricOffset(-0.1, false));
    body.querySelector('.btn-lrc-delay-reset').addEventListener('click', () => adjustLyricOffset(0, true));
    body.querySelector('.btn-lrc-delay-plus').addEventListener('click', () => adjustLyricOffset(0.1, false));
    body.querySelector('.btn-lrc-save').addEventListener('click', async () => {
      if (!state.track?.path || !state.lyrics?.rawText) {
        toast('当前没有可保存的歌词');
        return;
      }
      const offsetSec = window.LyricsEngine.roundOffsetSec(state.lyricOffsetSec || 0);
      const textToSave = window.LyricsEngine.applyOffsetTagToLrc(state.lyrics.rawText, offsetSec);
      let okEs = false;
      let okSidecar = false;
      if (state.hostAvailable) {
        okEs = await window.LyricsEngine.saveToEslyricFolder(state.track, textToSave);
        const res = await fb.lyrics?.save?.(state.track.path, textToSave, { target: 'file' }).catch(() => null);
        okSidecar = !!res?.success;
        if (!okEs && !okSidecar) {
          toast(`保存失败：${res?.error || '未知错误'}`);
          return;
        }
      }
      state.lyrics.isSaved = true;
      state.lyrics.rawText = textToSave;
      window.LyricsEngine.setSavedLyricOffset(state.track, offsetSec);
      updateLyricOffsetBadges();
      toast(
        offsetSec !== 0
          ? `已保存歌词并记忆延迟 (${fmtLyricOffset(offsetSec)})`
          : '已保存到 ESLyric 歌词库与本地 .lrc'
      );
    });
    updateDesktopLyricsButtons();
    renderAllLyrics();
  }

  function fmtLyricOffset(sec) {
    const v = window.LyricsEngine.roundOffsetSec(sec || 0);
    if (v === 0) return '0.0s';
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}s`;
  }

  function updateLyricOffsetBadges() {
    const v = window.LyricsEngine.roundOffsetSec(state.lyricOffsetSec || 0);
    const label = fmtLyricOffset(v);
    const canAdjust = !!(state.lyrics?.status === 'loaded' && state.lyrics?.synced);
    forEachWidget('lyrics', (body) => {
      const grp = body.querySelector('.lrc-offset-group');
      const minusBtn = body.querySelector('.btn-lrc-delay-minus');
      const resetBtn = body.querySelector('.btn-lrc-delay-reset');
      const plusBtn = body.querySelector('.btn-lrc-delay-plus');
      if (grp) grp.classList.toggle('disabled', !canAdjust);
      if (minusBtn) minusBtn.disabled = !canAdjust;
      if (plusBtn) plusBtn.disabled = !canAdjust;
      if (resetBtn) {
        resetBtn.disabled = !canAdjust;
        resetBtn.textContent = label;
        resetBtn.classList.toggle('accent-btn', v !== 0);
        resetBtn.title = v !== 0
          ? `当前歌词延迟 ${label}${state.lyrics?.isSaved ? '（已记忆）' : '（保存歌词后记忆）'}，点击归零`
          : '当前歌词延迟 0.0s（点击归零）';
      }
    });
    // Also mirror into Immersive Mode top HUD delay controls
    const immGrp = document.getElementById('imm-offset-group');
    const immReset = document.getElementById('imm-delay-reset');
    const immMinus = document.getElementById('imm-delay-minus');
    const immPlus = document.getElementById('imm-delay-plus');
    if (immGrp) immGrp.classList.toggle('disabled', !canAdjust);
    if (immMinus) immMinus.disabled = !canAdjust;
    if (immPlus) immPlus.disabled = !canAdjust;
    if (immReset) {
      immReset.disabled = !canAdjust;
      immReset.textContent = label;
      immReset.classList.toggle('accent-btn', v !== 0);
    }
  }

  function scheduleSavedOffsetFileSync(track, offsetSec) {
    if (lyricOffsetSaveTimer) {
      clearTimeout(lyricOffsetSaveTimer);
      lyricOffsetSaveTimer = null;
    }
    if (!state.hostAvailable || !track?.path || !state.lyrics?.isSaved || !state.lyrics?.rawText) return;
    if (state.lyrics.localSource === 'embedded') return;
    const rawSnapshot = window.LyricsEngine.applyOffsetTagToLrc(state.lyrics.rawText, offsetSec);
    state.lyrics.rawText = rawSnapshot;
    lyricOffsetSaveTimer = setTimeout(async () => {
      lyricOffsetSaveTimer = null;
      if (!state.track || state.track.path !== track.path) return;
      try {
        if (state.lyrics.sourcePath && fb.file?.write) {
          await fb.file.write(state.lyrics.sourcePath, rawSnapshot).catch(() => {});
        } else {
          await window.LyricsEngine.saveToEslyricFolder(track, rawSnapshot).catch(() => {});
        }
        if (state.lyrics.localSource === 'file' && fb.lyrics?.save) {
          await fb.lyrics.save(track.path, rawSnapshot, { target: 'file' }).catch(() => {});
        }
      } catch {}
    }, 650);
  }

  function adjustLyricOffset(deltaSec, reset = false) {
    if (state.lyrics?.status !== 'loaded' || !state.lyrics?.synced) {
      toast('当前没有可对齐的时间轴歌词', 1200);
      return;
    }
    const next = reset ? 0 : window.LyricsEngine.roundOffsetSec((state.lyricOffsetSec || 0) + deltaSec);
    state.lyricOffsetSec = next;
    updateLyricOffsetBadges();
    syncLyricHighlight(true);
    pushDesktopLyricsState();

    if (state.lyrics.isSaved && state.track) {
      window.LyricsEngine.setSavedLyricOffset(state.track, next);
      scheduleSavedOffsetFileSync(state.track, next);
      toast(next === 0 ? '歌词延迟已归零（已更新记忆）' : `歌词延迟：${fmtLyricOffset(next)}（已记住）`, 1200);
    } else {
      toast(next === 0 ? '歌词延迟已归零' : `歌词延迟：${fmtLyricOffset(next)}（点“保存”后将记忆）`, 1400);
    }
  }

  function toggleManualInstrumentalForCurrentTrack() {
    if (!state.track) {
      toast('当前没有正在播放的曲目');
      return;
    }
    const already = window.LyricsEngine.isManualInstrumental(state.track);
    window.LyricsEngine.setManualInstrumental(state.track, !already);
    if (!already) {
      toast(`已将「${state.track.title || '当前曲目'}」标记为纯音乐`);
    } else {
      toast('已取消纯音乐标记，正在重新匹配歌词…');
    }
    refreshLyricsForCurrentTrack(false);
  }

  function updateDesktopLyricsButtons() {
    const isOpen = !!state.desktopLyricsWindowId;
    const tbBtn = document.getElementById('btn-desktop-lyrics');
    if (tbBtn) {
      tbBtn.classList.toggle('active', isOpen);
      tbBtn.title = isOpen
        ? (state.desktopLyricsLocked ? '桌面歌词已锁定（点击关闭，右键解锁）' : '关闭桌面歌词')
        : '开启现代 WebView2 桌面歌词（逐字进度 + 鼠标穿透）';
    }
    forEachWidget('lyrics', (body) => {
      const b = body.querySelector('.btn-lrc-desk');
      if (!b) return;
      b.classList.toggle('accent-btn', isOpen);
      b.textContent = isOpen ? (state.desktopLyricsLocked ? '桌面词🔒' : '桌面词✓') : '桌面词';
    });
    document.getElementById('imm-btn-desktop-lrc')?.classList.toggle('active', isOpen);
  }

  // ==================== Desktop Floating Mini-Player Popup ====================
  function updateMiniFloatButtons() {
    const isOpen = !!state.miniFloatWindowId;
    document.getElementById('btn-mini-float')?.classList.toggle('active', isOpen);
    document.getElementById('imm-btn-mini-float')?.classList.toggle('active', isOpen);
    window.SettingsHub?.refreshDisplay?.();
  }

  function buildMiniFloatPayload() {
    const t = state.track;
    return {
      playbackState: state.playbackState,
      position: state.position,
      duration: state.duration,
      volume: state.volume,
      muted: state.muted,
      orderIndex: state.orderIndex,
      isLoved: !!(t && window.FavoritesStore?.isLoved(t)),
      track: t ? {
        title: t.title || '',
        artist: t.artist || '',
        album: t.album || '',
        path: t.path || '',
        subsong: Number(t.subsong) || 0,
      } : null,
      coverDataUrl: state.coverDataUrl || '',
      accent: window.PaletteEngine.getTargetAccent
        ? window.PaletteEngine.getTargetAccent()
        : window.PaletteEngine.getCurrentAccent(),
      theme: state.resolvedTheme || 'dark',
      opacity: state.appearance.miniFloatOpacity ?? 88,
      favOnly: !!state.playlistFavOnly,
      favPlaylistIdx: favPlaybackPlaylistIdx,
      favCount: favPlaybackTracks.length,
    };
  }

  function pushMiniFloatState() {
    if (!state.hostAvailable) return;
    const payload = buildMiniFloatPayload();
    if (fb.sharedState?.set) {
      fb.sharedState.set('glasscanvas:miniFloat', payload).catch(() => {});
    }
    if (state.miniFloatWindowId && fb.ui?.broadcast) {
      fb.ui.broadcast({ type: 'gc:miniFloatSync', payload }).catch(() => {});
    }
  }

  async function toggleMiniFloat() {
    if (!state.hostAvailable || !fb.ui?.createPopup) {
      toast('桌面迷你浮窗需在 foobar2000 WebView2 中运行');
      return;
    }
    if (state.miniFloatWindowId) {
      const id = state.miniFloatWindowId;
      state.miniFloatWindowId = null;
      updateMiniFloatButtons();
      await fb.ui.closePopup(id).catch(() => {});
      return;
    }

    try {
      const all = await fb.ui.getAllWindows();
      const existing = (all?.windows || []).find((w) => !w.isMain && String(w.url || '').includes('mini-float.html'));
      if (existing?.windowId) {
        state.miniFloatWindowId = existing.windowId;
        updateMiniFloatButtons();
        pushMiniFloatState();
        return;
      }
    } catch {}

    let savedBounds = null;
    try {
      const raw = localStorage.getItem('glasscanvas.miniFloat.bounds.v1');
      if (raw) savedBounds = JSON.parse(raw);
    } catch {}

    const w = savedBounds?.width >= 260 ? Math.round(savedBounds.width) : 368;
    const h = savedBounds?.height >= 96 ? Math.round(savedBounds.height) : 124;
    const defaultX = Math.max(24, Math.round((window.screen?.availWidth || 1920) - w - 36));
    const defaultY = Math.max(24, Math.round((window.screen?.availHeight || 1080) - h - 68));

    pushMiniFloatState();
    const res = await fb.ui.createPopup({
      url: 'mini-float.html',
      title: 'Foomini 迷你浮窗',
      profile: 'miniPlayer',
      frame: false,
      transparent: true,
      clickThrough: false,
      alwaysOnTop: true,
      resizable: true,
      behavior: {
        keepVisibleOnShowDesktop: true,
        allowMinimize: false,
        showInTaskbar: false,
        showInAltTab: false,
      },
      backdropPolicy: {
        activeEffect: 'acrylic',
        inactiveEffect: 'acrylic',
        reapplyOnActivate: false,
      },
      width: w,
      height: h,
      minWidth: 268,
      minHeight: 96,
      x: typeof savedBounds?.x === 'number' ? Math.round(savedBounds.x) : defaultX,
      y: typeof savedBounds?.y === 'number' ? Math.round(savedBounds.y) : defaultY,
    }).catch(() => null);

    if (res && res.success !== false && res.windowId) {
      state.miniFloatWindowId = res.windowId;
      updateMiniFloatButtons();
      setTimeout(() => pushMiniFloatState(), 240);
      toast('已开启桌面迷你浮窗（悬停展开播控，边缘可缩放，可在设置调节透明度）');
    } else {
      toast(`开启迷你浮窗失败：${res?.error || '未知错误'}`);
    }
  }

  async function resetMiniFloatBounds() {
    try { localStorage.removeItem('glasscanvas.miniFloat.bounds.v1'); } catch {}
    const w = 368;
    const h = 124;
    const x = Math.max(24, Math.round((window.screen?.availWidth || 1920) - w - 36));
    const y = Math.max(24, Math.round((window.screen?.availHeight || 1080) - h - 68));
    if (state.hostAvailable && state.miniFloatWindowId && fb.ui?.broadcast) {
      await fb.ui.broadcast({
        type: 'gc:miniFloatResetBounds',
        bounds: { x, y, width: w, height: h },
      }).catch(() => {});
    }
    toast('已重置迷你浮窗位置与默认尺寸');
  }

  // ==================== Independent True Fullscreen (F11/Esc) & Immersive Mode ====================
  let immHudLeaveTimer = null;
  let immDrawerLeaveTimer = null;
  let immSeeking = false;

  function updateFullscreenButtons() {
    const fs = !!state.trueFullscreen;
    const tbBtn = document.getElementById('btn-fullscreen');
    if (tbBtn) {
      tbBtn.classList.toggle('active', fs);
      tbBtn.title = fs ? '退出真全屏 (F11 / Esc，不影响沉浸模式)' : '开启真全屏 (F11，不影响沉浸模式)';
    }
    const immFs = document.getElementById('imm-btn-fullscreen');
    if (immFs) {
      immFs.classList.toggle('accent-btn', fs);
      immFs.textContent = fs ? '退出全屏' : '真全屏';
    }
    const stLbl = document.getElementById('imm-hud-status');
    if (stLbl) stLbl.textContent = fs ? '沉浸模式 · 真全屏 (Esc 退出全屏)' : '沉浸模式 · 窗口化 (F11 进入全屏)';
    document.body.classList.toggle('true-fullscreen', fs);
    window.SettingsHub?.refreshDisplay?.();
  }

  async function setTrueFullscreen(enabled) {
    const next = !!enabled;
    if (state.hostAvailable && fb.ui?.setFullscreen) {
      await fb.ui.setFullscreen(next).catch(() => {});
    } else if (next && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen().catch(() => {});
    } else if (!next && document.fullscreenElement && document.exitFullscreen) {
      await document.exitFullscreen().catch(() => {});
    }
    state.trueFullscreen = next;
    updateFullscreenButtons();
    broadcastReassertTopmost();
  }

  async function toggleTrueFullscreen() {
    await setTrueFullscreen(!state.trueFullscreen);
    toast(state.trueFullscreen ? '已进入真全屏（按 F11 / Esc 退出）' : '已退出真全屏', 1300);
  }

  async function setImmersiveMode(enabled, { enterFullscreenOnOpen = false, persist = true } = {}) {
    const next = !!enabled;
    if (state.immersiveMode === next) return;
    state.immersiveMode = next;
    document.body.classList.toggle('immersive-mode', next);
    const stage = document.getElementById('immersive-stage');
    if (stage) {
      stage.classList.toggle('hidden', !next);
      stage.classList.remove('imm-drawer-active');
    }
    document.getElementById('btn-immersive')?.classList.toggle('active', next);
    if (persist) saveSessionMode();

    if (next) {
      if (enterFullscreenOnOpen && !state.trueFullscreen) {
        await setTrueFullscreen(true);
      }
      const immCanvas = document.getElementById('imm-vinyl-spectrum');
      if (immCanvas) observeCanvas(immCanvas);
      document.getElementById('imm-top-hud')?.classList.remove('hud-open');
      const drawer = document.getElementById('imm-playlist-drawer');
      if (drawer && drawer.classList.contains('pinned')) {
        stage?.classList.add('imm-drawer-active');
      } else {
        drawer?.classList.remove('drawer-open');
      }
      updateImmersiveCover();
      updateTransportWidgets();
      updateSeekTimes(true);
      renderImmersiveLyrics();
      renderPlaylistTabs();
      renderPlaylistTracks();
      updateLyricOffsetBadges();
      updateFullscreenButtons();
      syncSpectrumSubscription();
      wakeRenderLoop();
      requestAnimationFrame(() => syncLyricHighlight(true));
      broadcastReassertTopmost();
    } else {
      if (immHudLeaveTimer) { clearTimeout(immHudLeaveTimer); immHudLeaveTimer = null; }
      if (immDrawerLeaveTimer) { clearTimeout(immDrawerLeaveTimer); immDrawerLeaveTimer = null; }
      clearVinylSpectrumCanvases();
      document.getElementById('imm-top-hud')?.classList.remove('hud-open');
      document.getElementById('imm-playlist-drawer')?.classList.remove('drawer-open', 'pinned');
      const pinBtn = document.getElementById('imm-pl-pin-btn');
      if (pinBtn) { pinBtn.textContent = '固定'; pinBtn.classList.remove('accent-btn'); }
      const immList = document.querySelector('#imm-playlist-body .pl-list');
      if (immList) immList.innerHTML = '';
      document.getElementById('imm-bottom-dock')?.classList.remove('dock-open', 'seeking');
      renderPlaylistTabs();
      renderPlaylistTracks();
      syncSpectrumSubscription();
      requestAnimationFrame(() => {
        drawAllWaveforms(true);
        syncLyricHighlight(true);
      });
    }
    window.SettingsHub?.refreshDisplay?.();
  }

  function updateImmersiveCover() {
    const stageEl = document.getElementById('imm-cover-stage');
    const box = document.getElementById('imm-cover-box');
    if (!stageEl || !box) return;
    const t = state.track;
    const isLoved = !!(t && window.FavoritesStore?.isLoved(t));
    const hiRes = isHiResAudio(t);
    const bd = getTrackBitDepth(t);

    stageEl.classList.toggle('vinyl-active', state.vinylMode);
    box.classList.toggle('vinyl', state.vinylMode);
    box.classList.toggle('spinning', state.vinylMode && state.playbackState === 'playing');
    document.getElementById('imm-btn-vinyl')?.classList.toggle('active', state.vinylMode);

    if (state.coverDataUrl) {
      let img = box.querySelector('img');
      if (!img) {
        box.innerHTML = '<img alt="Album Art" />';
        img = box.querySelector('img');
      }
      if (img.src !== state.coverDataUrl) img.src = state.coverDataUrl;
    } else if (!box.querySelector('.cover-placeholder')) {
      box.innerHTML = `<div class="cover-placeholder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 5a7 7 0 0 1 7 7"/></svg></div>`;
    }

    const hrEl = document.getElementById('imm-hires-badge');
    if (hrEl) {
      if (!hrEl.innerHTML) hrEl.innerHTML = makeSonyHiResSvg();
      hrEl.classList.toggle('hidden', !hiRes);
      if (hiRes && t) {
        const specDesc = isDsdTrack(t)
          ? `${(t.codec || 'DSD').toUpperCase()}${t.sampleRate ? ' · ' + fmtSampleRate(t.sampleRate) : ''}`
          : `${fmtSampleRate(t.sampleRate)} / ${bd}-bit`;
        hrEl.title = `Sony Hi-Res Audio 高解析度音频认证 (${specDesc})`;
      }
    }
    const hb = document.getElementById('imm-heart-btn');
    if (hb) {
      if (!hb.innerHTML) hb.innerHTML = HEART_SVG;
      hb.classList.toggle('loved', isLoved);
      hb.classList.toggle('hidden', !t);
      hb.title = isLoved ? '取消红心收藏' : '添加红心收藏';
    }

    const tiEl = document.getElementById('imm-track-title');
    const arEl = document.getElementById('imm-track-artist');
    const spEl = document.getElementById('imm-spec-badge');
    if (tiEl) tiEl.textContent = t?.title || '等待播放';
    if (arEl) arEl.textContent = t ? [t.artist, t.album].filter(Boolean).join(' · ') || '未知艺术家' : '选择一首歌曲开始聆听';
    if (spEl) {
      if (t && (t.codec || t.sampleRate)) {
        const parts = [];
        if (t.codec) parts.push(t.codec.toUpperCase());
        if (t.sampleRate) parts.push(fmtSampleRate(t.sampleRate));
        if (bd > 0 && !isDsdTrack(t)) parts.push(`${bd}-bit`);
        spEl.textContent = parts.join(' · ');
        spEl.classList.remove('hidden');
      } else {
        spEl.classList.add('hidden');
      }
    }
  }

  function updateImmersiveTransport(playSvg, ord) {
    const bp = document.getElementById('imm-btn-play');
    if (bp) bp.innerHTML = playSvg;
    const bo = document.getElementById('imm-btn-order');
    if (bo) {
      bo.textContent = ord.icon;
      bo.title = `播放顺序：${ord.label}（点击切换）`;
    }
    document.getElementById('imm-btn-mute')?.classList.toggle('active', state.muted);
    const sl = document.getElementById('imm-vol-slider');
    if (sl) sl.value = state.muted ? 0 : state.volume;
  }

  function updateImmersiveSeek(curText, totText) {
    if (!state.immersiveMode) return;
    const cEl = document.getElementById('imm-t-cur');
    const tEl = document.getElementById('imm-t-tot');
    if (cEl) cEl.textContent = curText;
    if (tEl) tEl.textContent = totText;
    if (!immSeeking) {
      const pct = state.duration > 0 ? Math.min(100, Math.max(0, (state.position / state.duration) * 100)) : 0;
      const fill = document.getElementById('imm-seek-fill');
      const thumb = document.getElementById('imm-seek-thumb');
      if (fill) fill.style.width = `${pct.toFixed(2)}%`;
      if (thumb) thumb.style.left = `${pct.toFixed(2)}%`;
    }
  }

  function renderImmersiveLyrics() {
    const stage = document.getElementById('imm-lyrics-stage');
    if (!stage) return;
    const l = state.lyrics;
    stage.style.setProperty('--lyric-size', `${Math.max(16, state.lyricFontSize + 2)}px`);
    stage.classList.toggle('hide-trans', !state.immersiveShowTrans);

    if (l.status === 'loading') {
      stage.innerHTML = '<div class="lyrics-empty"><div class="lyrics-empty-title">正在匹配歌词…</div></div>';
      return;
    }
    if (l.status === 'instrumental' || l.status === 'no_title_match') {
      stage.innerHTML = `<div class="lyrics-empty"><div class="lyrics-empty-icon">🎼</div><div class="lyrics-empty-title">${l.status === 'instrumental' ? '纯音乐 · Instrumental' : '暂无匹配歌词'}</div></div>`;
      return;
    }
    if (l.status !== 'loaded' || !l.lines.length) {
      stage.innerHTML = '<div class="lyrics-empty"><div class="lyrics-empty-icon">♪</div><div class="lyrics-empty-title">暂无歌词</div></div>';
      return;
    }

    const scroller = document.createElement('div');
    scroller.className = 'lyrics-scroller';
    l.lines.forEach((line, idx) => {
      const div = document.createElement('div');
      const hasLineWords = Array.isArray(line.words) && line.words.length >= 2;
      div.className = `lyric-line${hasLineWords ? ' has-words' : ''}`;
      div.dataset.idx = String(idx);
      if (hasLineWords) {
        const mainHtml = line.words
          .map((w) => `<span class="lrc-w w-todo" data-t="${escHtml(w.text)}">${escHtml(w.text)}</span>`)
          .join('');
        div.innerHTML = `<span class="lyric-main-words">${mainHtml}</span>`
          + (line.trans ? `<span class="lyric-trans">${escHtml(line.trans)}</span>` : '');
      } else {
        div.innerHTML = escHtml(line.text) + (line.trans ? `<span class="lyric-trans">${escHtml(line.trans)}</span>` : '');
      }
      if (l.synced && line.time >= 0) {
        div.addEventListener('click', () => {
          if (state.hostAvailable) fb.player.seek(Math.max(0, line.time + (state.lyricOffsetSec || 0)));
        });
      }
      scroller.appendChild(div);
    });
    stage.innerHTML = '';
    stage.appendChild(scroller);
  }

  function bindImmersiveUI() {
    const stage = document.getElementById('immersive-stage');
    if (!stage) return;

    document.getElementById('imm-btn-exit')?.addEventListener('click', () => setImmersiveMode(false));
    document.getElementById('imm-btn-fullscreen')?.addEventListener('click', () => toggleTrueFullscreen());
    document.getElementById('imm-win-min')?.addEventListener('click', () => state.hostAvailable && fb.ui.minimize());
    document.getElementById('imm-win-max')?.addEventListener('click', () => state.hostAvailable && fb.ui.toggleMaximize());
    document.getElementById('imm-win-close')?.addEventListener('click', () => state.hostAvailable && fb.ui.close());

    const topHud = document.getElementById('imm-top-hud');
    if (topHud) {
      topHud.addEventListener('mouseenter', () => {
        if (immHudLeaveTimer) { clearTimeout(immHudLeaveTimer); immHudLeaveTimer = null; }
        topHud.classList.add('hud-open');
      });
      topHud.addEventListener('mouseleave', () => {
        if (immHudLeaveTimer) clearTimeout(immHudLeaveTimer);
        immHudLeaveTimer = setTimeout(() => {
          immHudLeaveTimer = null;
          topHud.classList.remove('hud-open');
        }, 220);
      });
      topHud.addEventListener('pointerdown', (e) => {
        if (state.appearance.touchMode && !topHud.classList.contains('hud-open')) {
          topHud.classList.add('hud-open');
          return;
        }
        if (e.button !== 0 || e.pointerType === 'touch' || state.trueFullscreen) return;
        if (e.target.closest('button, input, select, a')) return;
        if (state.hostAvailable && fb.ui?.startDrag) fb.ui.startDrag();
      });
      topHud.addEventListener('dblclick', (e) => {
        if (e.target.closest('button, input, select, a')) return;
        if (!state.trueFullscreen && state.hostAvailable && fb.ui?.toggleMaximize) fb.ui.toggleMaximize();
      });
      stage.addEventListener('pointerdown', (e) => {
        if (state.appearance.touchMode && !e.target.closest('#imm-top-hud')) {
          topHud.classList.remove('hud-open');
        }
      }, { passive: true });
    }
    document.getElementById('imm-btn-prefs')?.addEventListener('click', () => {
      if (window.SettingsHub) window.SettingsHub.open('output');
      else openFb2kPreferences();
    });
    document.getElementById('imm-btn-appearance')?.addEventListener('click', () => openModal('modal-presets'));
    document.getElementById('imm-btn-search')?.addEventListener('click', () => runEslyricCommand('search'));
    document.getElementById('imm-delay-minus')?.addEventListener('click', () => adjustLyricOffset(-0.1, false));
    document.getElementById('imm-delay-reset')?.addEventListener('click', () => adjustLyricOffset(0, true));
    document.getElementById('imm-delay-plus')?.addEventListener('click', () => adjustLyricOffset(0.1, false));
    document.getElementById('imm-font-down')?.addEventListener('click', () => {
      state.lyricFontSize = Math.max(12, state.lyricFontSize - 2);
      saveLyricFontSize();
      renderAllLyrics();
      toast(`歌词字号：${state.lyricFontSize}px`, 1100);
    });
    document.getElementById('imm-font-up')?.addEventListener('click', () => {
      state.lyricFontSize = Math.min(32, state.lyricFontSize + 2);
      saveLyricFontSize();
      renderAllLyrics();
      toast(`歌词字号：${state.lyricFontSize}px`, 1100);
    });

    const toggleVinyl = () => setVinylMode(!state.vinylMode);
    document.getElementById('imm-cover-box')?.addEventListener('click', toggleVinyl);
    document.getElementById('imm-btn-vinyl')?.addEventListener('click', toggleVinyl);

    // Mount full-featured Playlist widget inside Immersive Mode's right-edge slide-out drawer
    const immPlBody = document.getElementById('imm-playlist-body');
    if (immPlBody) {
      mountPlaylist(immPlBody);
      // Keep hidden drawer empty while in normal mode to avoid duplicate DOM nodes
      if (!state.immersiveMode) {
        const list = immPlBody.querySelector('.pl-list');
        if (list) list.innerHTML = '';
      }
    }

    const plDrawer = document.getElementById('imm-playlist-drawer');
    const plPinBtn = document.getElementById('imm-pl-pin-btn');
    const shouldKeepImmDrawerOpen = () => {
      if (!plDrawer) return false;
      if (plDrawer.classList.contains('pinned')) return true;
      const trMenu = document.getElementById('track-context-menu');
      const plMenu = document.getElementById('pl-context-menu');
      if (trMenu && !trMenu.classList.contains('hidden')) return true;
      if (plMenu && !plMenu.classList.contains('hidden')) return true;
      if (document.querySelector('.modal-backdrop:not(.hidden)')) return true;
      if (document.activeElement && plDrawer.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return true;
      return false;
    };
    const openImmDrawer = () => {
      if (!plDrawer) return;
      if (immDrawerLeaveTimer) { clearTimeout(immDrawerLeaveTimer); immDrawerLeaveTimer = null; }
      plDrawer.classList.add('drawer-open');
      stage.classList.add('imm-drawer-active');
    };
    const scheduleCloseImmDrawer = (delay = 260) => {
      if (!plDrawer) return;
      if (immDrawerLeaveTimer) clearTimeout(immDrawerLeaveTimer);
      immDrawerLeaveTimer = setTimeout(() => {
        immDrawerLeaveTimer = null;
        if (shouldKeepImmDrawerOpen() || plDrawer.matches(':hover')) return;
        plDrawer.classList.remove('drawer-open');
        stage.classList.remove('imm-drawer-active');
      }, delay);
    };
    if (plDrawer) {
      plDrawer.addEventListener('mouseenter', openImmDrawer);
      plDrawer.addEventListener('mouseleave', () => scheduleCloseImmDrawer(260));
      plDrawer.addEventListener('focusout', () => scheduleCloseImmDrawer(220));
      plDrawer.addEventListener('pointerdown', (e) => {
        if (state.appearance.touchMode && !plDrawer.classList.contains('drawer-open')) {
          openImmDrawer();
        }
      });
      stage.addEventListener('pointerdown', (e) => {
        if (state.appearance.touchMode && !e.target.closest('#imm-playlist-drawer') && !plDrawer.classList.contains('pinned')) {
          plDrawer.classList.remove('drawer-open');
          stage.classList.remove('imm-drawer-active');
        }
      }, { passive: true });
    }
    if (plPinBtn && plDrawer) {
      plPinBtn.addEventListener('click', () => {
        const pinned = plDrawer.classList.toggle('pinned');
        plPinBtn.textContent = pinned ? '已固定' : '固定';
        plPinBtn.classList.toggle('accent-btn', pinned);
        if (pinned) openImmDrawer();
        else scheduleCloseImmDrawer(240);
      });
    }

    document.getElementById('imm-heart-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!state.track) return;
      const loved = window.FavoritesStore?.toggle(state.track);
      toast(loved ? `❤️ 已红心收藏「${state.track.title || '当前曲目'}」` : '已取消红心收藏');
    });

    document.getElementById('imm-btn-trans')?.addEventListener('click', (e) => {
      state.immersiveShowTrans = !state.immersiveShowTrans;
      e.currentTarget.classList.toggle('active', state.immersiveShowTrans);
      document.getElementById('imm-lyrics-stage')?.classList.toggle('hide-trans', !state.immersiveShowTrans);
    });
    document.getElementById('imm-btn-desktop-lrc')?.addEventListener('click', () => toggleDesktopLyrics());
    document.getElementById('imm-btn-mini-float')?.addEventListener('click', () => toggleMiniFloat());

    document.getElementById('imm-btn-prev')?.addEventListener('click', () => handleTransportPrev());
    document.getElementById('imm-btn-play')?.addEventListener('click', () => handleTransportToggle());
    document.getElementById('imm-btn-next')?.addEventListener('click', () => handleTransportNext());
    document.getElementById('imm-btn-order')?.addEventListener('click', () => {
      state.orderIndex = (state.orderIndex + 1) % PLAYBACK_ORDERS.length;
      if (state.hostAvailable && fb.player?.setOrder) fb.player.setOrder(state.orderIndex);
      updateTransportWidgets();
      toast(`播放顺序：${PLAYBACK_ORDERS[state.orderIndex].label}`, 1200);
    });
    document.getElementById('imm-btn-mute')?.addEventListener('click', () => {
      state.muted = !state.muted;
      if (state.hostAvailable && fb.player?.mute) fb.player.mute(state.muted);
      else if (state.hostAvailable && fb.player?.toggleMute) fb.player.toggleMute();
      updateTransportWidgets();
    });
    document.getElementById('imm-vol-slider')?.addEventListener('input', (e) => {
      const v = Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0));
      state.volume = v;
      if (v > 0 && state.muted) state.muted = false;
      if (state.hostAvailable && fb.player?.setVolume) fb.player.setVolume(v);
      updateTransportWidgets();
    });

    const dock = document.getElementById('imm-bottom-dock');
    let dockLeaveTimer = null;
    if (dock) {
      dock.addEventListener('mouseenter', () => {
        if (dockLeaveTimer) { clearTimeout(dockLeaveTimer); dockLeaveTimer = null; }
        dock.classList.add('dock-open');
      });
      dock.addEventListener('mouseleave', () => {
        if (immSeeking) return;
        if (dockLeaveTimer) clearTimeout(dockLeaveTimer);
        dockLeaveTimer = setTimeout(() => {
          dockLeaveTimer = null;
          if (!immSeeking) dock.classList.remove('dock-open');
        }, 260);
      });
      // Touch mode: tapping bottom dock edge toggles controls smoothly
      dock.addEventListener('pointerdown', (e) => {
        if (!state.appearance.touchMode) return;
        if (!dock.classList.contains('dock-open')) {
          dock.classList.add('dock-open');
        } else if (!e.target.closest('button, input, .imm-seek-wrap')) {
          dock.classList.remove('dock-open');
        }
      });
    }

    const seekWrap = document.getElementById('imm-seek-wrap');
    if (seekWrap) {
      const getRatio = (cx) => {
        const r = seekWrap.getBoundingClientRect();
        return r.width > 0 ? Math.max(0, Math.min(1, (cx - r.left) / r.width)) : 0;
      };
      seekWrap.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || state.duration <= 0) return;
        immSeeking = true;
        seekWrap.classList.add('dragging');
        dock?.classList.add('seeking', 'dock-open');
        let ratio = getRatio(e.clientX);
        const applyVisual = (rt) => {
          const fill = document.getElementById('imm-seek-fill');
          const thumb = document.getElementById('imm-seek-thumb');
          const cEl = document.getElementById('imm-t-cur');
          if (fill) fill.style.width = `${(rt * 100).toFixed(2)}%`;
          if (thumb) thumb.style.left = `${(rt * 100).toFixed(2)}%`;
          if (cEl) cEl.textContent = fmtTime(rt * state.duration);
        };
        applyVisual(ratio);
        const onMove = (ev) => { ratio = getRatio(ev.clientX); applyVisual(ratio); };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          immSeeking = false;
          seekWrap.classList.remove('dragging');
          dock?.classList.remove('seeking');
          const target = ratio * state.duration;
          state.position = target;
          lastPosTick = performance.now();
          if (state.hostAvailable && fb.player?.seek) fb.player.seek(target);
          updateSeekTimes(true);
          syncLyricHighlight(true);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    }
  }

  function buildDesktopLyricsPayload() {
    return {
      playbackState: state.playbackState,
      position: state.position,
      duration: state.duration,
      track: state.track ? {
        title: state.track.title || '',
        artist: state.track.artist || '',
        album: state.track.album || '',
        path: state.track.path || '',
      } : null,
      lyrics: {
        status: state.lyrics.status,
        synced: !!state.lyrics.synced,
        hasWords: !!state.lyrics.hasWords,
        source: state.lyrics.source || '',
        lines: Array.isArray(state.lyrics.lines) ? state.lyrics.lines : [],
      },
      lyricOffsetSec: state.lyricOffsetSec || 0,
      accent: window.PaletteEngine.getTargetAccent ? window.PaletteEngine.getTargetAccent() : window.PaletteEngine.getCurrentAccent(),
    };
  }

  function pushDesktopLyricsState() {
    if (!state.hostAvailable) return;
    const payload = buildDesktopLyricsPayload();
    if (fb.sharedState?.set) {
      fb.sharedState.set('glasscanvas:desktopLyrics', payload).catch(() => {});
    }
    if (state.desktopLyricsWindowId && fb.ui?.broadcast) {
      fb.ui.broadcast({ type: 'gc:lyricsSync', payload }).catch(() => {});
    }
  }

  function unlockDesktopLyrics() {
    if (!state.hostAvailable || !state.desktopLyricsWindowId) return;
    fb.ui.broadcast({ type: 'gc:setDesktopLock', locked: false }).catch(() => {});
    fb.ui.setClickThrough?.({ windowId: state.desktopLyricsWindowId, enabled: false }).catch(() => {});
    state.desktopLyricsLocked = false;
    updateDesktopLyricsButtons();
    toast('已解锁桌面歌词，现在可以拖动或调整大小');
  }

  let lastTopmostBroadcastAt = 0;
  function broadcastReassertTopmost() {
    if (!state.hostAvailable || !fb.ui?.broadcast) return;
    if (!state.desktopLyricsWindowId && !state.miniFloatWindowId) return;
    const now = Date.now();
    if (now - lastTopmostBroadcastAt < 350) return;
    lastTopmostBroadcastAt = now;
    setTimeout(() => {
      fb.ui.broadcast({ type: 'gc:reassertTopmost' }).catch(() => {});
    }, 90);
  }

  async function toggleDesktopLyrics() {
    if (!state.hostAvailable || !fb.ui?.createPopup) {
      toast('现代桌面歌词窗口需在 foobar2000 WebView2 中运行');
      return;
    }
    if (state.desktopLyricsWindowId) {
      const id = state.desktopLyricsWindowId;
      state.desktopLyricsWindowId = null;
      state.desktopLyricsLocked = false;
      updateDesktopLyricsButtons();
      await fb.ui.closePopup(id).catch(() => {});
      return;
    }

    // Check if an orphan desktop lyrics popup is already open
    try {
      const all = await fb.ui.getAllWindows();
      const existing = (all?.windows || []).find((w) => !w.isMain && String(w.url || '').includes('desktop-lyrics.html'));
      if (existing?.windowId) {
        state.desktopLyricsWindowId = existing.windowId;
        updateDesktopLyricsButtons();
        pushDesktopLyricsState();
        return;
      }
    } catch {}

    let savedBounds = null;
    try {
      const raw = localStorage.getItem('glasscanvas.desktopLyrics.bounds.v1');
      if (raw) savedBounds = JSON.parse(raw);
    } catch {}

    const w = savedBounds?.width >= 440 ? Math.round(savedBounds.width) : 900;
    const h = savedBounds?.height >= 88 ? Math.round(savedBounds.height) : 152;
    const defaultX = Math.max(40, Math.round(((window.screen?.availWidth || 1920) - w) / 2));
    const defaultY = Math.max(40, Math.round((window.screen?.availHeight || 1080) - h - 72));

    pushDesktopLyricsState();
    const res = await fb.ui.createPopup({
      url: 'desktop-lyrics.html',
      title: 'Foomini 桌面歌词',
      profile: 'desktopLyrics',
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: true,
      behavior: {
        keepVisibleOnShowDesktop: true,
        allowMinimize: false,
        showInTaskbar: false,
        showInAltTab: false,
      },
      width: w,
      height: h,
      minWidth: 440,
      minHeight: 88,
      x: typeof savedBounds?.x === 'number' ? Math.round(savedBounds.x) : defaultX,
      y: typeof savedBounds?.y === 'number' ? Math.round(savedBounds.y) : defaultY,
    }).catch(() => null);

    if (res && res.success !== false && res.windowId) {
      state.desktopLyricsWindowId = res.windowId;
      state.desktopLyricsLocked = false;
      updateDesktopLyricsButtons();
      setTimeout(() => pushDesktopLyricsState(), 250);
      toast('已开启新版桌面歌词（悬停顶部工具栏可拖动 / 锁定穿透）');
    } else {
      toast(`开启桌面歌词失败：${res?.error || '未知错误'}`);
    }
  }

  function pruneDisconnectedVideoFollowers() {
    for (let i = videoFollowers.length - 1; i >= 0; i--) {
      const f = videoFollowers[i];
      if (!f?.element || !f.element.isConnected) {
        try { f.dispose(); } catch {}
        videoFollowers.splice(i, 1);
      }
    }
  }

  function renderAllLyrics() {
    const l = state.lyrics;
    const isManualInst = !!(state.track && window.LyricsEngine.isManualInstrumental(state.track));
    const showVideoNow = !!(state.video.active && state.video.showVideo && state.track);
    if (!showVideoNow) {
      disposeVideoFollowers();
    } else {
      pruneDisconnectedVideoFollowers();
    }

    forEachWidget('lyrics', (body, card) => {
      const toolbar = body.querySelector('.lyrics-toolbar');
      const badge = body.querySelector('.lyrics-source-badge');
      const stage = body.querySelector('.lyrics-stage');
      const instBtn = body.querySelector('.btn-lrc-inst');
      const backVidBtn = body.querySelector('.btn-lrc-to-video');
      const titleEl = card?.querySelector('.widget-title');
      if (instBtn) {
        instBtn.classList.toggle('accent-btn', isManualInst);
        instBtn.textContent = isManualInst ? '已标纯音' : '纯音乐';
      }
      if (backVidBtn) backVidBtn.classList.toggle('hidden', !(state.video.active && !state.video.showVideo));
      if (!badge || !stage) return;

      if (showVideoNow) {
        body.classList.add('video-active');
        body._resetLyricsShade?.();
        toolbar?.classList.add('hidden');
        const existingWrap = stage.querySelector('.lrc-video-wrap')
          || (activePseudoFs?.placeholder?.parentNode === stage ? activePseudoFs.wrap : null);
        if (existingWrap && existingWrap.dataset.videoPath === (state.track?.path || '')) {
          // Keep live video playing seamlessly with zero remount flicker; just refresh spec pill & HUD!
          const pill = existingWrap.querySelector('.lrc-video-spec-pill');
          if (pill && state.video.info?.width && state.video.info?.height) {
            pill.textContent = `${state.video.info.width}×${state.video.info.height}${state.video.info.frameRate ? ' · ' + Math.round(state.video.info.frameRate) + 'fps' : ''}`;
          }
          updateVideoWidgetsHud();
          return;
        }
        disposeVideoFollowers();
        mountVideoIntoStage(stage, card);
        return;
      }

      body.classList.remove('video-active');
      toolbar?.classList.remove('hidden');
      if (titleEl) titleEl.textContent = '同步歌词';
      badge.textContent = l.source || (l.status === 'loading' ? '正在检索 ESLyric 库与在线严格匹配…' : '待播放');
      stage.style.setProperty('--lyric-size', `${state.lyricFontSize}px`);

      if (l.status === 'loading') {
        stage.innerHTML = `
          <div class="lyrics-empty">
            <div class="lyrics-empty-icon">🔍</div>
            <div class="lyrics-empty-title">正在匹配歌词…</div>
            <div class="lyrics-empty-sub">优先读取内嵌与 ESLyric 1.0.8 歌词库，在线检索严格校验歌名（未匹配视为纯音乐）</div>
          </div>`;
        return;
      }

      if (l.status === 'instrumental' || l.status === 'no_title_match') {
        const isInst = l.status === 'instrumental';
        const isManual = !!l.manualInstrumental;
        stage.innerHTML = `
          <div class="lyrics-empty">
            <div class="lyrics-empty-icon">🎼</div>
            <div class="lyrics-empty-title">${
              isManual
                ? '已手动标记为纯音乐'
                : isInst
                  ? '纯音乐 / Instrumental'
                  : '未匹配到同名歌词（可能为纯音乐）'
            }</div>
            <div class="lyrics-empty-sub">${
              isManual
                ? '已记住该曲目为纯音乐，后续播放将不再自动匹配歌词。'
                : isInst
                  ? '检测到纯音乐/伴奏标识，已跳过自动歌词匹配。'
                  : '严格歌名校验未找到匹配歌词，已跳过自动套用，避免误配无关歌词。'
            }</div>
            <div class="lyrics-empty-actions">
              ${isManual
                ? '<button class="pill-btn primary btn-empty-unmark">取消纯音乐标记</button>'
                : '<button class="pill-btn btn-empty-mark">标记为纯音乐</button>'
              }
              <button class="pill-btn primary btn-empty-eslyric">ESLyric 搜词</button>
            </div>
          </div>`;
        stage.querySelector('.btn-empty-unmark')?.addEventListener('click', () => toggleManualInstrumentalForCurrentTrack());
        stage.querySelector('.btn-empty-mark')?.addEventListener('click', () => toggleManualInstrumentalForCurrentTrack());
        stage.querySelector('.btn-empty-eslyric')?.addEventListener('click', () => runEslyricCommand('search'));
        return;
      }

      if (l.status !== 'loaded' || !l.lines.length) {
        stage.innerHTML = `
          <div class="lyrics-empty">
            <div class="lyrics-empty-icon">♪</div>
            <div class="lyrics-empty-title">暂无歌词</div>
            <div class="lyrics-empty-sub">支持读取内嵌歌词、ESLyric 1.0.8 歌词库与在线严格歌名匹配（含双语翻译与点击跳转）。</div>
          </div>`;
        return;
      }

      const scroller = document.createElement('div');
      scroller.className = 'lyrics-scroller';
      l.lines.forEach((line, idx) => {
        const div = document.createElement('div');
        const hasLineWords = Array.isArray(line.words) && line.words.length >= 2;
        div.className = `lyric-line${hasLineWords ? ' has-words' : ''}`;
        div.dataset.idx = String(idx);
        if (hasLineWords) {
          const mainHtml = line.words
            .map((w) => `<span class="lrc-w w-todo" data-t="${escHtml(w.text)}">${escHtml(w.text)}</span>`)
            .join('');
          div.innerHTML = `<span class="lyric-main-words">${mainHtml}</span>`
            + (line.trans ? `<span class="lyric-trans">${escHtml(line.trans)}</span>` : '');
        } else {
          div.innerHTML = escHtml(line.text) + (line.trans ? `<span class="lyric-trans">${escHtml(line.trans)}</span>` : '');
        }
        if (l.synced && line.time >= 0) {
          div.addEventListener('click', () => {
            if (state.hostAvailable) fb.player.seek(Math.max(0, line.time + (state.lyricOffsetSec || 0)));
          });
        }
        scroller.appendChild(div);
      });
      stage.innerHTML = '';
      stage.appendChild(scroller);
    });
    state.activeLyricIdx = -1;
    state.activeKaraokeNodes = [];
    renderImmersiveLyrics();
    updateLyricOffsetBadges();
    requestAnimationFrame(() => syncLyricHighlight(true));
    pushDesktopLyricsState();
  }

  function refreshActiveKaraokeCache(idx) {
    state.activeKaraokeNodes = [];
    const line = idx >= 0 ? state.lyrics.lines[idx] : null;
    if (!line || !Array.isArray(line.words) || line.words.length < 2) return;
    const collect = (container) => {
      const node = container?.querySelector(`.lyric-line[data-idx="${idx}"]`);
      if (!node) return;
      const spans = Array.from(node.querySelectorAll('.lrc-w'));
      if (spans.length === line.words.length) {
        state.activeKaraokeNodes.push({ words: line.words, spans });
      }
    };
    forEachWidget('lyrics', (body) => collect(body));
    if (state.immersiveMode) collect(document.getElementById('imm-lyrics-stage'));
  }

  function updateKaraokeProgress() {
    const groups = state.activeKaraokeNodes;
    if (!groups || !groups.length) return;
    const t = state.position - (state.lyricOffsetSec || 0) + 0.04;
    for (const g of groups) {
      const words = g.words;
      const spans = g.spans;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const el = spans[i];
        if (t >= w.end) {
          if (!el.classList.contains('w-done')) {
            el.classList.remove('w-todo');
            el.classList.add('w-done');
            el.style.removeProperty('--wp');
          }
        } else if (t <= w.start) {
          if (!el.classList.contains('w-todo')) {
            el.classList.remove('w-done');
            el.classList.add('w-todo');
            el.style.removeProperty('--wp');
          }
        } else {
          const pct = Math.min(100, Math.max(0, ((t - w.start) / Math.max(0.04, w.end - w.start)) * 100));
          el.classList.remove('w-done', 'w-todo');
          el.style.setProperty('--wp', `${pct.toFixed(1)}%`);
        }
      }
    }
  }

  function syncLyricHighlight(forceScroll = false) {
    const l = state.lyrics;
    if (l.status !== 'loaded' || !l.synced || !l.lines.length) return;
    let idx = -1;
    const t = state.position - (state.lyricOffsetSec || 0) + 0.12;
    for (let i = 0; i < l.lines.length; i++) {
      if (l.lines[i].time <= t) idx = i;
      else break;
    }
    const prevIdx = state.activeLyricIdx;
    if (idx === prevIdx && !forceScroll) {
      if (l.hasWords) updateKaraokeProgress();
      return;
    }
    state.activeLyricIdx = idx;

    const updateScroller = (scroller) => {
      if (!scroller) return;
      const nodes = scroller.children;
      if (!forceScroll && prevIdx >= 0 && idx === prevIdx + 1 && nodes[prevIdx] && nodes[idx]) {
        nodes[prevIdx].classList.remove('active');
        nodes[prevIdx].classList.add('past');
        nodes[idx].classList.remove('past');
        nodes[idx].classList.add('active');
      } else {
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].classList.toggle('active', i === idx);
          nodes[i].classList.toggle('past', i < idx);
        }
      }
      if (idx >= 0 && nodes[idx]) {
        if (forceScroll || performance.now() > userLyricScrollUntil) {
          const activeEl = nodes[idx];
          const scRect = scroller.getBoundingClientRect();
          const elRect = activeEl.getBoundingClientRect();
          if (scRect.height > 10) {
            const relTop = (elRect.top - scRect.top) + scroller.scrollTop;
            const targetTop = relTop - scroller.clientHeight * 0.42 + elRect.height / 2;
            scroller.scrollTo({ top: Math.max(0, targetTop), behavior: forceScroll ? 'auto' : 'smooth' });
          }
        }
      }
    };
    forEachWidget('lyrics', (body) => updateScroller(body.querySelector('.lyrics-scroller')));
    if (state.immersiveMode) {
      updateScroller(document.querySelector('#imm-lyrics-stage .lyrics-scroller'));
    }

    refreshActiveKaraokeCache(idx);
    if (l.hasWords) updateKaraokeProgress();
  }

  async function refreshLyricsForCurrentTrack(forceRefreshLocal = false) {
    const seq = ++state.lyricLoadSeq;
    const track = state.track;
    if (lyricOffsetSaveTimer) {
      clearTimeout(lyricOffsetSaveTimer);
      lyricOffsetSaveTimer = null;
    }
    state.lyricOffsetSec = 0;
    if (!track) {
      state.lyrics = { status: 'idle', lines: [], synced: false, isSaved: false, source: '', rawText: '' };
      renderAllLyrics();
      return;
    }
    state.lyrics = { status: 'loading', lines: [], synced: false, isSaved: false, source: '检索中…', rawText: '' };
    renderAllLyrics();

    const res = await window.LyricsEngine.loadLyricsForTrack(track, {
      strict: state.appearance.strictLyrics,
      allowOnline: state.hostAvailable,
      forceRefreshLocal,
    });
    if (seq !== state.lyricLoadSeq) return;
    state.lyrics = res;
    if (res?.status === 'loaded' && res.isSaved) {
      const stored = window.LyricsEngine.getSavedLyricOffset(track);
      state.lyricOffsetSec = stored !== null ? stored : (res.delaySec || 0);
    } else {
      state.lyricOffsetSec = 0;
    }
    renderAllLyrics();
  }

  function openManualLyricSearch({ autoSearch = false, eslyricMode = false } = {}) {
    const t = state.track;
    const cleaned = window.LyricsEngine.cleanSearchQuery(t?.title || '', t?.artist || '');
    const titleInp = document.getElementById('inp-lrc-title');
    const artistInp = document.getElementById('inp-lrc-artist');
    const modalTitle = document.getElementById('lrc-modal-title');
    if (modalTitle) {
      modalTitle.textContent = eslyricMode ? 'ESLyric 自动搜词 · 候选结果' : '手动搜索歌词';
    }
    if (titleInp) titleInp.value = cleaned.title || t?.title || '';
    if (artistInp) artistInp.value = cleaned.artist || t?.artist || '';
    openModal('modal-lyric-search');

    if (autoSearch && (titleInp?.value || '').trim()) {
      runManualLyricSearch({ eslyricMode });
    } else {
      document.getElementById('lrc-search-results').innerHTML =
        '<div style="color:rgba(255,255,255,0.58);font-size:12px;">输入歌名后点击“搜索”，或点击右侧「ESLyric 重搜」自动检索全部 ESLyric 歌词源（本地库 / QQ音乐 / 网易云 / 酷狗 / LRCLIB / eLyrics）。</div>';
    }
  }

  function openEslyricAutoSearch() {
    if (!state.track) {
      openManualLyricSearch({ autoSearch: false, eslyricMode: true });
      toast('当前无正在播放曲目，可手动输入歌名搜索');
      return;
    }
    openManualLyricSearch({ autoSearch: true, eslyricMode: true });
  }

  let lrcSearchSeq = 0;

  async function runManualLyricSearch({ eslyricMode = false } = {}) {
    const seq = ++lrcSearchSeq;
    const title = document.getElementById('inp-lrc-title').value.trim();
    const artist = document.getElementById('inp-lrc-artist').value.trim();
    const box = document.getElementById('lrc-search-results');
    if (!title) {
      toast('请输入歌曲名');
      return;
    }
    box.innerHTML = `<div style="color:rgba(255,255,255,0.72);font-size:12.5px;padding:8px 2px;">🔍 正在自动调用 ESLyric 多源搜索「${escHtml(title)}」${artist ? ` (${escHtml(artist)})` : ''} — 并行检索 ESLyric 本地库 / QQ音乐 / 网易云 / 酷狗 / LRCLIB / eLyrics…</div>`;

    const cands = await (window.LyricsEngine.searchEslyricSources
      ? window.LyricsEngine.searchEslyricSources(title, artist, state.duration)
      : window.LyricsEngine.manualSearch(title, artist, state.duration));
    if (seq !== lrcSearchSeq) return;

    if (!cands.length) {
      box.innerHTML = '<div style="color:rgba(255,255,255,0.62);font-size:12.5px;padding:8px 2px;">未搜索到候选歌词。可尝试清空歌手框或缩短歌名关键词（去除括号/副标题）后再点“搜索”。</div>';
      return;
    }

    const summary = document.createElement('div');
    summary.style.cssText = 'font-size:11.5px;color:rgba(255,255,255,0.58);padding:0 2px 4px;';
    summary.textContent = `共搜到 ${cands.length} 条候选歌词，点击「预览」查看正文，或直接点击「使用」/「使用并保存」：`;

    box.innerHTML = '';
    box.appendChild(summary);

    for (const c of cands) {
      let cachedFetched = null;
      let cachedParsed = null;

      const ensureFetched = async () => {
        if (cachedParsed) return { fetched: cachedFetched, parsed: cachedParsed };
        const fetched = await c.fetchLyrics();
        if (!fetched) return null;
        const parsed = window.LyricsEngine.parseLrcText(fetched.rawMain, fetched.rawTrans, fetched.format || '');
        if (!parsed.lines.length) return null;
        cachedFetched = fetched;
        cachedParsed = parsed;
        return { fetched, parsed };
      };

      const card = document.createElement('div');
      card.className = 'lrc-res-card';
      card.innerHTML = `
        <div class="lrc-res-top">
          <div class="lrc-res-info">
            <div class="lrc-res-title">
              <span>${escHtml(c.title)}</span>
              <span class="lrc-src-tag${c.isLocal ? ' local' : ''}">${escHtml(c.source)}</span>
            </div>
            <div class="lrc-res-sub">${escHtml(c.artist || '未知歌手')}${c.album ? ' · ' + escHtml(c.album) : ''}${c.duration ? ' · ' + fmtTime(c.duration) : ''}</div>
          </div>
          <div class="lrc-res-actions">
            <button class="mini-btn btn-c-preview">预览</button>
            <button class="pill-btn primary btn-c-use">使用</button>
            <button class="pill-btn btn-c-save" title="立即应用并保存到 ESLyric 本地歌词库 (profile\\lyrics)">使用并保存</button>
          </div>
        </div>
        <div class="lrc-res-preview hidden"></div>
      `;

      const previewBtn = card.querySelector('.btn-c-preview');
      const previewEl = card.querySelector('.lrc-res-preview');

      previewBtn.addEventListener('click', async () => {
        if (!previewEl.classList.contains('hidden')) {
          previewEl.classList.add('hidden');
          previewBtn.textContent = '预览';
          return;
        }
        previewEl.classList.remove('hidden');
        previewEl.textContent = '正在拉取歌词预览…';
        previewBtn.textContent = '收起';
        const res = await ensureFetched();
        if (!res) {
          previewEl.textContent = '（该候选无可用歌词内容，可能为纯音乐占位或接口限流）';
          return;
        }
        const { parsed } = res;
        const tags = [
          parsed.synced ? '时间轴同步' : '纯文本',
          parsed.hasWords ? '逐字卡拉OK' : '',
          parsed.lines.some((l) => !!l.trans) ? '含双语翻译' : '',
          `共 ${parsed.lines.length} 行`,
        ].filter(Boolean).join(' · ');
        const snippet = parsed.lines.slice(0, 18).map((l) => l.trans ? `${l.text}\n  ${l.trans}` : l.text).join('\n');
        previewEl.textContent = `[${tags}]\n${snippet}${parsed.lines.length > 18 ? '\n…' : ''}`;
      });

      const applyCandidate = async (alsoSave) => {
        const res = await ensureFetched();
        if (!res) {
          toast('该条目没有有效歌词（可能为纯音乐占位）');
          return;
        }
        const { parsed } = res;
        if (state.track && window.LyricsEngine.isManualInstrumental(state.track)) {
          window.LyricsEngine.setManualInstrumental(state.track, false);
        }
        const isSavedCand = !!(alsoSave || c.isLocal);
        let nextOffset = 0;
        if (c.isLocal && state.track) {
          const stored = window.LyricsEngine.getSavedLyricOffset(state.track);
          nextOffset = stored !== null ? stored : (parsed.delaySec || 0);
        }
        state.lyricOffsetSec = nextOffset;
        const rawText = window.LyricsEngine.serializeBilingualLrc(parsed.lines, nextOffset);
        state.lyrics = {
          status: 'loaded',
          source: `${c.source} · ${parsed.hasWords ? '逐字已选' : (eslyricMode ? 'ESLyric 已选' : '手动选择')}`,
          isSaved: isSavedCand,
          synced: parsed.synced,
          hasWords: parsed.hasWords,
          lines: parsed.lines,
          rawText,
        };
        renderAllLyrics();
        closeModal('modal-lyric-search');

        if (alsoSave && state.track) {
          window.LyricsEngine.setSavedLyricOffset(state.track, nextOffset);
          if (state.hostAvailable && state.track.path) {
            const okEs = await window.LyricsEngine.saveToEslyricFolder(state.track, rawText);
            const sv = await fb.lyrics?.save?.(state.track.path, rawText, { target: 'file' }).catch(() => null);
            toast((okEs || sv?.success) ? `已应用并保存：${c.title}` : `已应用歌词：${c.title}`);
          } else {
            toast(`已应用并保存：${c.title}`);
          }
        } else {
          toast(`已加载歌词：${c.title} (${c.source})`);
        }
      };

      card.querySelector('.btn-c-use').addEventListener('click', () => applyCandidate(false));
      card.querySelector('.btn-c-save').addEventListener('click', () => applyCandidate(true));
      box.appendChild(card);
    }
  }

  // --- 4. Background Translucent Spectrum + Optional Standalone Spectrum Card ---
  const SPEC_MODES = ['柔和极光柱', '流体声波', '镜像波动'];

  function mountSpectrum(body) {
    body.innerHTML = `
      <div class="spectrum-wrap" title="点击切换可视化风格">
        <canvas class="spectrum-canvas"></canvas>
        <span class="spectrum-mode-tag">${SPEC_MODES[state.spectrumMode]}</span>
      </div>
    `;
    body.querySelector('.spectrum-wrap').addEventListener('click', () => {
      state.spectrumMode = (state.spectrumMode + 1) % SPEC_MODES.length;
      forEachWidget('spectrum', (b) => {
        const tag = b.querySelector('.spectrum-mode-tag');
        if (tag) tag.textContent = SPEC_MODES[state.spectrumMode];
      });
    });
  }

  function renderSpectrumToCanvas(canvas, modeName, isBackground = false) {
    if (!canvas) return;
    const sz = getCachedCanvasSize(canvas);
    if (sz.w < 20 || sz.h < 20) return;

    // Background spectrum uses a compact 0.22x backing buffer (~316x138 = 20x fewer pixels!)
    // with 36 rhythmic bars so soft Gaussian blur keeps crisp, dreamy pillar silhouettes at near-zero CPU!
    const blurPx = isBackground ? Math.max(0, Number(state.appearance.bgSpecBlur ?? 10)) : 0;
    const scale = isBackground ? (blurPx > 0 ? 0.22 : 0.26) : Math.min(window.devicePixelRatio || 1, 1.5);
    const cw = Math.max(64, Math.round(sz.w * scale));
    const ch = Math.max(32, Math.round(sz.h * scale));
    const resized = (canvas.width !== cw || canvas.height !== ch);
    if (resized) {
      canvas.width = cw;
      canvas.height = ch;
      canvas._lastFilter = null; // resizing resets 2D context state
    }
    const ctx = canvas.getContext('2d');
    const wantFilter = (isBackground && blurPx > 0)
      ? `blur(${Math.max(0.7, blurPx * scale * 0.85).toFixed(2)}px)`
      : 'none';
    // Only assign ctx.filter when changed (avoids Blink StyleEngine re-parse 60x/sec!)
    if (canvas._lastFilter !== wantFilter) {
      ctx.filter = wantFilter;
      canvas._lastFilter = wantFilter;
    }
    ctx.clearRect(0, 0, cw, ch);
    if (modeName === 'off') return;

    const [ar, ag, ab] = window.PaletteEngine.getCurrentSpectrumColor
      ? window.PaletteEngine.getCurrentSpectrumColor()
      : window.PaletteEngine.getCurrentAccent();
    const isLight = state.resolvedTheme === 'light';
    const bins = state.spectrumData;
    const peaks = state.spectrumPeaks;
    const n = bins.length;

    const grad = ctx.createLinearGradient(0, ch, 0, 0);
    if (isLight) {
      grad.addColorStop(0, `rgba(${ar},${ag},${ab},${isBackground ? 0.72 : 0.48})`);
      grad.addColorStop(0.55, `rgba(${ar},${ag},${ab},${isBackground ? 0.94 : 0.92})`);
      grad.addColorStop(1, `rgba(${ar},${ag},${ab},1)`);
    } else {
      grad.addColorStop(0, `rgba(${ar},${ag},${ab},${isBackground ? 0.28 : 0.3})`);
      grad.addColorStop(0.55, `rgba(${ar},${ag},${ab},${isBackground ? 0.90 : 0.85})`);
      grad.addColorStop(1, 'rgba(255,255,255,0.96)');
    }

    if (modeName === 'bars') {
      const barCount = isBackground ? 36 : n;
      const step = cw / barCount;
      const barW = Math.max(1.5, step * (isBackground ? 0.54 : 0.64));
      const rTop = barW / 2;
      // Single batched path (1 fill instead of 64 fills, ZERO per-bar shadowBlur!)
      ctx.fillStyle = grad;
      ctx.beginPath();
      for (let i = 0; i < barCount; i++) {
        let rawVal;
        if (isBackground) {
          const s0 = Math.floor((i / barCount) * n);
          const s1 = Math.max(s0 + 1, Math.floor(((i + 1) / barCount) * n));
          let mx = 0;
          for (let j = s0; j < s1; j++) if (bins[j] > mx) mx = bins[j];
          rawVal = mx;
        } else {
          rawVal = bins[i];
        }
        const val = Math.min(1, Math.max(isBackground ? 0.015 : 0.02, rawVal));
        const h = val * (ch * (isBackground ? 0.90 : 0.88));
        if (h < 1.5) continue;
        const x = i * step + (step - barW) / 2;
        ctx.roundRect(x, ch - h, barW, h, [rTop, rTop, 0, 0]);
      }
      ctx.fill();

      if (!isBackground) {
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.beginPath();
        const ph = Math.max(1.5, 2 * scale);
        for (let i = 0; i < n; i++) {
          if (peaks[i] > 0.04) {
            const x = i * step + (step - barW) / 2;
            const py = ch - Math.min(1, peaks[i]) * (ch * 0.88) - 3 * scale;
            ctx.rect(x, Math.max(2, py), barW, ph);
          }
        }
        ctx.fill();
      }
    } else if (modeName === 'mirror') {
      const step = cw / n;
      const barW = Math.max(1.5, step * (isBackground ? 0.64 : 0.56));
      const r = barW / 2;
      const midY = ch * 0.52;
      ctx.fillStyle = grad;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const val = Math.min(1, Math.max(0.015, bins[i]));
        const hh = val * (ch * 0.42);
        const x = i * step + (step - barW) / 2;
        ctx.roundRect(x, midY - hh, barW, hh * 2, r);
      }
      ctx.fill();
    } else {
      // Smooth Fluid Wave Curve
      ctx.beginPath();
      const step = cw / (n - 1);
      ctx.moveTo(0, ch);
      for (let i = 0; i < n; i++) {
        const x = i * step;
        const y = ch - Math.min(1, Math.max(0.015, bins[i])) * (ch * 0.8) - 1;
        if (i === 0) ctx.lineTo(x, y);
        else {
          const px = (i - 1) * step;
          const py = ch - Math.min(1, Math.max(0.015, bins[i - 1])) * (ch * 0.8) - 1;
          ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
        }
      }
      ctx.lineTo(cw, ch);
      ctx.closePath();
      const fillG = ctx.createLinearGradient(0, 0, 0, ch);
      fillG.addColorStop(0, `rgba(${ar},${ag},${ab},${isBackground ? 0.65 : 0.6})`);
      fillG.addColorStop(1, `rgba(${ar},${ag},${ab},0.0)`);
      ctx.fillStyle = fillG;
      ctx.fill();

      ctx.strokeStyle = `rgba(${ar},${ag},${ab},0.92)`;
      ctx.lineWidth = Math.max(1.2, (isBackground ? 2.4 : 2.0) * scale);
      ctx.stroke();
    }
  }

  // Pre-allocated trigonometry & point buffers for zero-GC Circular Vinyl Ribbon Spectrum
  const VINYL_RING_N = 48;
  const VINYL_COS = new Float32Array(VINYL_RING_N);
  const VINYL_SIN = new Float32Array(VINYL_RING_N);
  const VINYL_RAW = new Float32Array(VINYL_RING_N);
  const VINYL_SM = new Float32Array(VINYL_RING_N);
  const VINYL_PX = new Float32Array(VINYL_RING_N);
  const VINYL_PY = new Float32Array(VINYL_RING_N);
  for (let i = 0; i < VINYL_RING_N; i++) {
    const a = (i / VINYL_RING_N) * Math.PI * 2 - Math.PI / 2;
    VINYL_COS[i] = Math.cos(a);
    VINYL_SIN[i] = Math.sin(a);
  }

  function clearVinylSpectrumCanvases() {
    for (const c of widgetCache.vinylCanvases) {
      if (!c) continue;
      const ctx = c.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, c.width, c.height);
    }
    const immC = document.getElementById('imm-vinyl-spectrum');
    if (immC) {
      const ctx = immC.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, immC.width, immC.height);
    }
  }

  function drawClosedSmoothRing(ctx, ptsX, ptsY, count) {
    const last = count - 1;
    let mx = (ptsX[last] + ptsX[0]) * 0.5;
    let my = (ptsY[last] + ptsY[0]) * 0.5;
    ctx.beginPath();
    ctx.moveTo(mx, my);
    for (let i = 0; i < count; i++) {
      const ni = (i + 1) % count;
      mx = (ptsX[i] + ptsX[ni]) * 0.5;
      my = (ptsY[i] + ptsY[ni]) * 0.5;
      ctx.quadraticCurveTo(ptsX[i], ptsY[i], mx, my);
    }
    ctx.closePath();
  }

  function renderVinylRibbonSpectrum(canvas, nowMs, hasEnergy) {
    if (!canvas) return;
    const sz = getCachedCanvasSize(canvas);
    if (sz.w < 36 || sz.h < 36) return;

    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(64, Math.round(sz.w * scale));
    const ch = Math.max(64, Math.round(sz.h * scale));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);
    if (!state.vinylMode || !hasEnergy) return;

    const bins = state.spectrumData;
    const nBins = bins.length;
    const usableBins = Math.min(nBins, 44);
    const halfN = VINYL_RING_N >> 1;

    // Symmetrically map spectrum around 360deg and compute overall gentle energy
    let sumE = 0;
    for (let i = 0; i < halfN; i++) {
      const frac = i / halfN;
      const bIdx = Math.min(usableBins - 1, Math.floor(frac * usableBins));
      const bNext = Math.min(usableBins - 1, bIdx + 1);
      const val = (bins[bIdx] + bins[bNext]) * 0.5;
      VINYL_RAW[i] = val;
      VINYL_RAW[VINYL_RING_N - 1 - i] = val;
      sumE += val;
    }
    const avgE = sumE / halfN;
    if (avgE < 0.002) return;

    // 2-pass circular smoothing for silky-organic ribbon curves (no jagged spikes!)
    for (let pass = 0; pass < 2; pass++) {
      const src = pass === 0 ? VINYL_RAW : VINYL_SM;
      const dst = pass === 0 ? VINYL_SM : VINYL_RAW;
      for (let i = 0; i < VINYL_RING_N; i++) {
        const prev = src[(i - 1 + VINYL_RING_N) % VINYL_RING_N];
        const next = src[(i + 1) % VINYL_RING_N];
        dst[i] = prev * 0.25 + src[i] * 0.5 + next * 0.25;
      }
    }

    const [ar, ag, ab] = window.PaletteEngine.getCurrentSpectrumColor
      ? window.PaletteEngine.getCurrentSpectrumColor()
      : window.PaletteEngine.getCurrentAccent();
    const isLight = state.resolvedTheme === 'light';
    // Subtle luminous core tint (matches the silky bright-core ribbon look)
    const cr = isLight ? ar : Math.min(255, Math.round(ar + (255 - ar) * 0.30));
    const cg = isLight ? ag : Math.min(255, Math.round(ag + (255 - ag) * 0.30));
    const cb = isLight ? ab : Math.min(255, Math.round(ab + (255 - ab) * 0.30));

    const minDim = Math.min(cw, ch);
    const cx = cw * 0.5;
    const cy = ch * 0.5;
    // .cover-art-box.vinyl is 80% of stage -> cover radius = 0.40 * minDim
    const coverR = minDim * 0.40;
    const baseR = coverR + Math.max(2.6 * scale, minDim * 0.022);
    // Keep excursion modest & refined so it stays cleanly inside the stage and never distracts
    const maxAmp = minDim * 0.052;
    const energyFade = Math.min(1, avgE * 5.5);
    const t = nowMs * 0.001;

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // 3 overlapping delicate weaving ribbon strands (replaces expensive shadowBlur with a 1-pass soft under-stroke!)
    const strands = [
      { phase: -t * 0.65, f1: 3, f2: 5, ampMul: 0.72, rOff: 1.8 * scale, rotIdx: 9,  lw: 0.90 * scale, alpha: (isLight ? 0.17 : 0.16) * energyFade, glow: false, core: false },
      { phase:  t * 0.85, f1: 4, f2: 2, ampMul: 0.88, rOff: 0.9 * scale, rotIdx: 19, lw: 1.05 * scale, alpha: (isLight ? 0.27 : 0.26) * energyFade, glow: false, core: false },
      { phase:  t * 0.48, f1: 3, f2: 6, ampMul: 1.00, rOff: 0.2 * scale, rotIdx: 0,  lw: 1.25 * scale, alpha: (isLight ? 0.46 : 0.48) * energyFade, glow: true,  core: true  },
    ];

    for (let s = 0; s < strands.length; s++) {
      const st = strands[s];
      for (let i = 0; i < VINYL_RING_N; i++) {
        const theta = (i / VINYL_RING_N) * Math.PI * 2;
        const specV = VINYL_RAW[(i + st.rotIdx) % VINYL_RING_N];
        // Smooth periodic weaving undulation driven by live audio energy
        const localE = Math.min(1, specV * 0.78 + avgE * 0.35);
        const undul = 0.52
          + 0.30 * Math.sin(theta * st.f1 + st.phase)
          + 0.18 * Math.cos(theta * st.f2 - st.phase * 1.25 + specV * 1.8);
        const r = baseR + st.rOff + localE * undul * maxAmp * st.ampMul;
        VINYL_PX[i] = cx + VINYL_COS[i] * r;
        VINYL_PY[i] = cy + VINYL_SIN[i] * r;
      }
      drawClosedSmoothRing(ctx, VINYL_PX, VINYL_PY, VINYL_RING_N);
      if (st.glow) {
        ctx.strokeStyle = `rgba(${ar},${ag},${ab},${((isLight ? 0.09 : 0.11) * energyFade).toFixed(3)})`;
        ctx.lineWidth = 3.2 * scale;
        ctx.stroke();
      }
      ctx.strokeStyle = st.core
        ? `rgba(${cr},${cg},${cb},${st.alpha.toFixed(3)})`
        : `rgba(${ar},${ag},${ab},${st.alpha.toFixed(3)})`;
      ctx.lineWidth = st.lw;
      ctx.stroke();
    }
  }

  function drawAllSpectrums(nowTs) {
    if (document.hidden) return false;
    const wantBg = state.appearance.bgSpectrum !== 'off' && !!bgSpectrumCanvasEl;
    const wantCards = !state.immersiveMode && widgetCache.spectrumCanvases.length > 0;
    const immVinylCanvas = state.immersiveMode ? document.getElementById('imm-vinyl-spectrum') : null;
    const wantVinyl = state.vinylMode && (widgetCache.vinylCanvases.length > 0 || !!immVinylCanvas);
    if (!wantBg && !wantCards && !wantVinyl) return false;

    const now = typeof nowTs === 'number' ? nowTs : performance.now();
    const dt = Math.min(0.1, Math.max(0.001, (now - lastSpecDraw) / 1000));
    lastSpecDraw = now;
    const frameScale = dt * 60;

    const bins = state.spectrumData;
    const targets = state.spectrumTarget;
    const peaks = state.spectrumPeaks;
    const playing = state.playbackState === 'playing';
    const attack = 1 - Math.pow(0.32, frameScale);
    const release = 1 - Math.pow(0.80, frameScale);
    const decayFactor = Math.pow(0.88, frameScale);
    const peakDrop = 0.012 * frameScale;
    let hasEnergy = false;
    for (let i = 0; i < bins.length; i++) {
      if (playing) {
        const tgt = targets[i];
        bins[i] += (tgt - bins[i]) * (tgt > bins[i] ? attack : release);
      } else {
        targets[i] = 0;
        bins[i] *= decayFactor;
      }
      if (bins[i] >= peaks[i]) peaks[i] = bins[i];
      else peaks[i] = Math.max(0, peaks[i] - peakDrop);
      if (bins[i] > 0.004 || peaks[i] > 0.004) hasEnergy = true;
    }

    if (wantBg) {
      renderSpectrumToCanvas(bgSpectrumCanvasEl, state.appearance.bgSpectrum, true);
    }
    if (wantCards) {
      const cardModes = ['bars', 'wave', 'mirror'];
      const modeName = cardModes[state.spectrumMode];
      for (const c of widgetCache.spectrumCanvases) {
        renderSpectrumToCanvas(c, modeName, false);
      }
    }
    if (wantVinyl) {
      if (state.immersiveMode && immVinylCanvas) {
        // Keep immersive vinyl linear spectrum smooth at full native refresh rate
        renderVinylRibbonSpectrum(immVinylCanvas, now, hasEnergy);
      } else if (!hasEnergy || now - lastVinylSpecDraw >= 28) {
        // Workspace multi-widget vinyl ribbon stays capped at ~33 FPS for minimal CPU overhead
        lastVinylSpecDraw = now;
        for (const c of widgetCache.vinylCanvases) {
          renderVinylRibbonSpectrum(c, now, hasEnergy);
        }
      }
    }
    return hasEnergy;
  }

  // --- 5. Playlist Switcher, Full-Pane Picker & Rename/Delete Context Menu ---
  function hidePlaylistContextMenu() {
    document.getElementById('pl-context-menu')?.classList.add('hidden');
  }

  function showPlaylistContextMenu(pl, clientX, clientY) {
    const menu = document.getElementById('pl-context-menu');
    if (!menu || !pl) return;
    state.ctxTargetPlaylist = pl;
    menu.classList.remove('hidden');
    // Measure & clamp inside viewport
    const mw = menu.offsetWidth || 170;
    const mh = menu.offsetHeight || 120;
    const x = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX));
    const y = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  }

  function openPlaylistActionModal(mode, pl) {
    hidePlaylistContextMenu();
    state.plModalState = { mode, pl };
    const titleEl = document.getElementById('pl-action-title');
    const subEl = document.getElementById('pl-action-sub');
    const inp = document.getElementById('inp-pl-action-name');
    const msgEl = document.getElementById('pl-action-confirm-msg');
    const okBtn = document.getElementById('btn-pl-action-ok');

    okBtn.className = 'pill-btn primary';
    if (mode === 'rename') {
      titleEl.textContent = '重命名播放列表';
      subEl.textContent = `当前名称：${pl?.name || ''}`;
      inp.classList.remove('hidden');
      msgEl.classList.add('hidden');
      inp.value = pl?.name || '';
      okBtn.textContent = '保存名称';
    } else if (mode === 'create') {
      titleEl.textContent = '新建播放列表';
      subEl.textContent = '创建一个新的空播放列表';
      inp.classList.remove('hidden');
      msgEl.classList.add('hidden');
      inp.value = '';
      okBtn.textContent = '创建';
    } else if (mode === 'delete') {
      titleEl.textContent = '删除播放列表';
      subEl.textContent = '此操作仅移除播放列表，不会删除硬盘上的音乐文件';
      inp.classList.add('hidden');
      msgEl.classList.remove('hidden');
      msgEl.textContent = `确定要删除播放列表「${pl?.name || ''}」（含 ${pl?.trackCount ?? 0} 首曲目）吗？`;
      okBtn.textContent = '确认删除';
      okBtn.className = 'pill-btn danger';
    }

    openModal('modal-pl-action');
    if (mode !== 'delete') {
      requestAnimationFrame(() => { inp.focus(); inp.select(); });
    }
  }

  async function submitPlaylistActionModal() {
    const act = state.plModalState;
    if (!act) return;
    const inp = document.getElementById('inp-pl-action-name');
    const targetRef = act.pl ? (act.pl.guid || act.pl.index) : state.activePlaylistIdx;

    if (act.mode === 'rename') {
      const newName = inp.value.trim();
      if (!newName) { toast('请输入有效的播放列表名称'); return; }
      if (state.hostAvailable && fb.playlist?.rename) {
        const res = await fb.playlist.rename(targetRef, newName).catch(() => null);
        if (res && res.success === false) {
          toast(`重命名失败：${res.error || '未知错误'}`);
          return;
        }
      } else if (act.pl) {
        act.pl.name = newName;
      }
      closeModal('modal-pl-action');
      toast(`已重命名为「${newName}」`);
      await refreshPlaylists();
    } else if (act.mode === 'create') {
      const name = inp.value.trim() || '新建播放列表';
      if (state.hostAvailable && fb.playlist?.create) {
        const res = await fb.playlist.create(name).catch(() => null);
        if (res && res.success === false) {
          toast(`创建失败：${res.error || '未知错误'}`);
          return;
        }
        if (typeof res?.index === 'number') {
          state.activePlaylistIdx = res.index;
          await fb.playlist.setActive(res.index).catch(() => {});
        }
      }
      closeModal('modal-pl-action');
      state.playlistPickerOpen = false;
      toast(`已新建播放列表「${name}」`);
      await refreshPlaylists();
    } else if (act.mode === 'delete') {
      if (state.hostAvailable && fb.playlist?.remove) {
        const res = await fb.playlist.remove(targetRef).catch(() => null);
        if (res && res.success === false) {
          toast(`删除失败：${res.error || '未知错误'}`);
          return;
        }
      }
      closeModal('modal-pl-action');
      toast(`已删除播放列表「${act.pl?.name || ''}」`);
      await refreshPlaylists();
    }
  }

  function getActivePlaylistObj() {
    return state.playlists.find((p) => p.index === state.activePlaylistIdx)
      || state.playlists[0]
      || { index: 0, name: '默认播放列表', trackCount: state.playlistTracks.length };
  }

  // ==================== Single-Track Context Menu & Batch Selection Helpers ====================
  function hideTrackContextMenu() {
    document.getElementById('track-context-menu')?.classList.add('hidden');
  }

  function showTrackContextMenu(track, idx, clientX, clientY, screenX, screenY, source = 'playlist') {
    const menu = document.getElementById('track-context-menu');
    if (!menu || !track) return;
    hidePlaylistContextMenu();
    state.ctxTargetTrack = { track, index: idx, source, screenX, screenY };

    const isLoved = !!window.FavoritesStore?.isLoved(track);
    const loveBtn = document.getElementById('tctx-love-item');
    if (loveBtn) loveBtn.textContent = isLoved ? '♥ 取消红心收藏' : '♡ 添加红心收藏';
    const remBtn = document.getElementById('tctx-remove-item');
    if (remBtn) remBtn.classList.toggle('hidden', source === 'cover');
    const playBtn = menu.querySelector('[data-tr-act="play"]');
    if (playBtn) playBtn.classList.toggle('hidden', source === 'cover');
    const batchBtn = menu.querySelector('[data-tr-act="enter-batch"]');
    if (batchBtn) batchBtn.classList.toggle('hidden', source === 'cover');

    menu.classList.remove('hidden');
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 310;
    const x = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX));
    const y = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  }

  function getFilteredPlaylistRows() {
    const q = state.playlistFilter.trim().toLowerCase();
    return state.playlistTracks.filter((t) => {
      if (state.playlistFavOnly && !window.FavoritesStore?.isLoved(t)) return false;
      if (!q) return true;
      return (t.title || '').toLowerCase().includes(q)
        || (t.artist || '').toLowerCase().includes(q)
        || (t.album || '').toLowerCase().includes(q);
    });
  }

  function getSelectedPlaylistTracks() {
    if (!state.selectedTrackIndices.size) return [];
    return state.playlistTracks.filter((tr, i) => state.selectedTrackIndices.has(tr.index ?? i));
  }

  function getSameAlbumTracksInPlaylist(refTrack) {
    if (!refTrack) return [];
    const alb = (refTrack.album || '').trim().toLowerCase();
    if (alb) {
      const matched = state.playlistTracks.filter((t) => (t.album || '').trim().toLowerCase() === alb);
      if (matched.length) return matched;
    }
    const dir = (refTrack.path || '').replace(/[\\/][^\\/]+$/, '').toLowerCase();
    if (dir) {
      const matched = state.playlistTracks.filter((t) => (t.path || '').replace(/[\\/][^\\/]+$/, '').toLowerCase() === dir);
      if (matched.length) return matched;
    }
    return [refTrack];
  }

  function selectSameAlbumInPlaylist(refTrack) {
    const tracks = getSameAlbumTracksInPlaylist(refTrack);
    if (!tracks.length) return [];
    state.batchMode = true;
    state.selectedTrackIndices.clear();
    for (const t of tracks) {
      if (typeof t.index === 'number') state.selectedTrackIndices.add(t.index);
    }
    renderPlaylistTracks();
    return tracks;
  }

  function exitBatchMode() {
    state.batchMode = false;
    state.selectedTrackIndices.clear();
    state.lastSelectedIdx = -1;
    renderPlaylistTracks();
  }

  function handleTrackContextAction(act) {
    const ctx = state.ctxTargetTrack;
    hideTrackContextMenu();
    if (!ctx || !ctx.track) return;
    const { track, index, source, screenX, screenY } = ctx;

    if (act === 'play') {
      if (state.hostAvailable && typeof index === 'number' && index >= 0) {
        playTrackInActiveContext(track, index);
      }
    } else if (act === 'queue') {
      addTrackToQueue(track, index, source);
    } else if (act === 'love') {
      const loved = window.FavoritesStore?.toggle(track);
      toast(loved ? `❤️ 已红心收藏「${track.title || '曲目'}」` : '已取消红心收藏');
    } else if (act === 'edit-tags') {
      window.TagTools?.openSingleTagEditor(track, source === 'cover' ? state.playingPlaylistIdx : state.activePlaylistIdx);
    } else if (act === 'batch-album' || act === 'batch-album-rg') {
      const albumTracks = selectSameAlbumInPlaylist(track);
      window.TagTools?.openBatchEditor(albumTracks.length ? albumTracks : [track], {
        initialTab: act === 'batch-album-rg' ? 'replaygain' : 'tags',
        playlistIdx: state.activePlaylistIdx,
      });
    } else if (act === 'rg-scan') {
      window.TagTools?.runReplayGainScan([track], 'track', source === 'cover' ? state.playingPlaylistIdx : state.activePlaylistIdx);
    } else if (act === 'enter-batch') {
      state.batchMode = true;
      if (typeof index === 'number' && index >= 0) state.selectedTrackIndices.add(index);
      renderPlaylistTracks();
      toast('已进入批量选择模式，可勾选多首曲目或点击“选同专辑”');
    } else if (act === 'explorer') {
      if (state.hostAvailable && track.path && fb.shell?.showInExplorer) {
        fb.shell.showInExplorer(track.path).catch(() => {});
      } else {
        toast(`路径：${track.path || '无'}`);
      }
    } else if (act === 'remove') {
      window.TagTools?.openBatchDeleteModal([track], state.activePlaylistIdx);
    } else if (act === 'native') {
      if (!state.hostAvailable) {
        toast('预览模式：在 foobar2000 中将呼出原生右键菜单');
        return;
      }
      if (source === 'cover') {
        fb.menu.showNativePopup({ mode: 'nowPlaying', x: screenX, y: screenY }).catch(() => {});
      } else if (typeof index === 'number' && index >= 0) {
        const selIndices = state.selectedTrackIndices.size > 1 && state.selectedTrackIndices.has(index)
          ? Array.from(state.selectedTrackIndices).sort((a, b) => a - b)
          : [index];
        fb.playlist.setSelection(state.activePlaylistIdx, selIndices, true)
          .then(() => fb.menu.showNativePopup({ mode: 'selection', x: screenX, y: screenY }))
          .catch(() => {});
      }
    }
  }

  function mountPlaylist(body) {
    body.innerHTML = `
      <div class="pl-normal-view" style="flex:1;min-height:0;display:flex;flex-direction:column;">
        <div class="pl-header-bar">
          <button class="pl-switcher-btn" title="点击展开播放列表选择；右键可重命名或删除">
            <span class="pl-switcher-left">
              <span class="pl-switcher-name">默认播放列表</span>
              <span class="pl-switcher-count">0 首</span>
            </span>
            <span class="pl-switcher-chevron"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><path d="M4 6l4 4 4-4"/></svg></span>
          </button>
          <button class="pl-active-more" title="重命名 / 删除 / 新建播放列表">⋯</button>
        </div>
        <div class="pl-search-bar">
          <input class="glass-input pl-filter" type="text" placeholder="筛选当前列表曲目…" value="${escHtml(state.playlistFilter)}" />
          <button class="mini-btn btn-pl-favs" title="仅显示红心收藏曲目">♥</button>
          <button class="mini-btn accent-btn btn-pl-play-favs hidden" title="顺序/随机连续播放当前列表中的所有红心歌曲">▶ 播红心</button>
          <button class="mini-btn btn-pl-sync-all hidden" title="重新汇总其余所有歌单的音频（不含视频）">同步</button>
          <button class="mini-btn btn-pl-batch" title="开启/关闭批量选择模式（批量删歌 / 批量改标签 / 调增益）">批量</button>
          <button class="mini-btn btn-pl-add" title="添加音频文件">+ 文件</button>
          <button class="mini-btn btn-pl-folder" title="添加文件夹">+ 目录</button>
        </div>
        <div class="pl-batch-bar hidden">
          <div class="pl-batch-left">
            <span class="pl-batch-count">已选 0 首</span>
            <button class="mini-btn btn-b-all" title="全选当前显示的曲目">全选</button>
            <button class="mini-btn btn-b-album" title="一键选中同一张专辑的全部曲目">选同专辑</button>
            <button class="mini-btn btn-b-inv" title="反选">反选</button>
          </div>
          <div class="pl-batch-right">
            <button class="mini-btn accent-btn btn-b-tags" title="批量修改所选曲目的标签">改标签</button>
            <button class="mini-btn accent-btn btn-b-rg" title="批量扫描/调整所选曲目的播放增益 (ReplayGain)">改增益</button>
            <button class="mini-btn btn-b-love" title="批量添加/取消红心收藏">♥ 红心</button>
            <button class="mini-btn danger-btn btn-b-del" title="批量删除所选曲目">删除</button>
            <button class="mini-btn btn-b-done" title="退出批量模式">完成</button>
          </div>
        </div>
        <div class="pl-list"></div>
      </div>
      <div class="pl-picker-view">
        <div class="pl-picker-header">
          <span class="pl-picker-title">选择播放列表</span>
          <div class="pl-picker-actions">
            <button class="mini-btn accent-btn btn-pl-new">+ 新建</button>
            <button class="mini-btn btn-pl-close-picker">返回</button>
          </div>
        </div>
        <div class="pl-picker-list"></div>
      </div>
    `;

    const switchBtn = body.querySelector('.pl-switcher-btn');
    switchBtn.addEventListener('click', () => {
      state.playlistPickerOpen = true;
      renderPlaylistTabs();
    });
    switchBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showPlaylistContextMenu(getActivePlaylistObj(), e.clientX, e.clientY);
    });
    bindLongPress(switchBtn, (e) => {
      showPlaylistContextMenu(getActivePlaylistObj(), e.clientX, e.clientY);
    });

    body.querySelector('.pl-active-more').addEventListener('click', (e) => {
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      showPlaylistContextMenu(getActivePlaylistObj(), r.right - 160, r.bottom + 4);
    });

    body.querySelector('.btn-pl-new').addEventListener('click', () => openPlaylistActionModal('create', null));
    body.querySelector('.btn-pl-close-picker').addEventListener('click', () => {
      state.playlistPickerOpen = false;
      renderPlaylistTabs();
    });

    const inp = body.querySelector('.pl-filter');
    inp.addEventListener('input', () => {
      state.playlistFilter = inp.value;
      renderPlaylistTracks();
    });

    body.querySelector('.btn-pl-favs').addEventListener('click', async () => {
      state.playlistFavOnly = !state.playlistFavOnly;
      renderPlaylistTracks();
      if (state.playlistFavOnly) {
        favPlaybackDirty = true;
        const res = await syncFavPlaybackPlaylist({ silent: true });
        if (res && res.index >= 0 && res.tracks.length > 0) {
          favBackendActiveSwitchUntil = Date.now() + 1200;
          await fb.playlist?.setActive?.(res.index).catch(() => {});
          persistFavModeSnapshot();
          pushMiniFloatState();
          toast(`♥ 已切换至只播红心模式（${res.tracks.length} 首已对齐后端，随机/切歌严格仅播红心）`, 2200);
        } else {
          persistFavModeSnapshot();
          pushMiniFloatState();
          toast('当前列表中暂无红心曲目', 1600);
        }
      } else {
        persistFavModeSnapshot();
        if (state.hostAvailable && state.activePlaylistIdx >= 0 && state.activePlaylistIdx !== favPlaybackPlaylistIdx) {
          favBackendActiveSwitchUntil = Date.now() + 1200;
          await fb.playlist?.setActive?.(state.activePlaylistIdx).catch(() => {});
        }
        pushMiniFloatState();
        toast('已切换回全部曲目模式', 1300);
      }
    });
    body.querySelector('.btn-pl-play-favs').addEventListener('click', () => playFilteredFavorites());
    body.querySelector('.btn-pl-sync-all').addEventListener('click', () => ensureAndSyncAllSongsPlaylist({ silent: false }));
    body.querySelector('.btn-pl-batch').addEventListener('click', () => {
      if (state.batchMode) exitBatchMode();
      else {
        state.batchMode = true;
        renderPlaylistTracks();
      }
    });
    body.querySelector('.btn-b-all').addEventListener('click', () => {
      const rows = getFilteredPlaylistRows();
      const allSel = rows.length > 0 && rows.every((r, i) => state.selectedTrackIndices.has(r.index ?? i));
      if (allSel) state.selectedTrackIndices.clear();
      else rows.forEach((r, i) => state.selectedTrackIndices.add(r.index ?? i));
      renderPlaylistTracks();
    });
    body.querySelector('.btn-b-album').addEventListener('click', () => {
      const sel = getSelectedPlaylistTracks();
      const ref = sel[0] || state.track || state.playlistTracks[0];
      if (!ref) { toast('当前列表无曲目'); return; }
      const matched = selectSameAlbumInPlaylist(ref);
      toast(`已选中专辑「${ref.album || '当前目录'}」共 ${matched.length} 首曲目`);
    });
    body.querySelector('.btn-b-inv').addEventListener('click', () => {
      const rows = getFilteredPlaylistRows();
      for (let i = 0; i < rows.length; i++) {
        const idx = rows[i].index ?? i;
        if (state.selectedTrackIndices.has(idx)) state.selectedTrackIndices.delete(idx);
        else state.selectedTrackIndices.add(idx);
      }
      renderPlaylistTracks();
    });
    body.querySelector('.btn-b-tags').addEventListener('click', () => {
      window.TagTools?.openBatchEditor(getSelectedPlaylistTracks(), { initialTab: 'tags', playlistIdx: state.activePlaylistIdx });
    });
    body.querySelector('.btn-b-rg').addEventListener('click', () => {
      window.TagTools?.openBatchEditor(getSelectedPlaylistTracks(), { initialTab: 'replaygain', playlistIdx: state.activePlaylistIdx });
    });
    body.querySelector('.btn-b-love').addEventListener('click', () => {
      const sel = getSelectedPlaylistTracks();
      if (!sel.length) { toast('请先勾选曲目'); return; }
      const allLoved = sel.every((t) => window.FavoritesStore?.isLoved(t));
      window.FavoritesStore?.setBatchLoved(sel, !allLoved);
      toast(!allLoved ? `❤️ 已为 ${sel.length} 首曲目添加红心` : `已取消 ${sel.length} 首曲目的红心`);
    });
    body.querySelector('.btn-b-del').addEventListener('click', () => {
      window.TagTools?.openBatchDeleteModal(getSelectedPlaylistTracks(), state.activePlaylistIdx);
    });
    body.querySelector('.btn-b-done').addEventListener('click', exitBatchMode);

    body.querySelector('.btn-pl-add').addEventListener('click', addFilesToActivePlaylist);
    body.querySelector('.btn-pl-folder').addEventListener('click', addFolderToActivePlaylist);
    renderPlaylistTabs();
    renderPlaylistTracks();
  }

  function renderPlaylistTabs() {
    const activePl = getActivePlaylistObj();
    forEachWidget('playlist', (body) => {
      const normalView = body.querySelector('.pl-normal-view');
      const pickerView = body.querySelector('.pl-picker-view');
      if (!normalView || !pickerView) return;

      const nameEl = body.querySelector('.pl-switcher-name');
      const cntEl = body.querySelector('.pl-switcher-count');
      if (nameEl) nameEl.textContent = activePl.name || '默认播放列表';
      if (cntEl) cntEl.textContent = `${activePl.trackCount ?? state.playlistTracks.length} 首`;

      body.classList.toggle('picker-open', state.playlistPickerOpen);
      pickerView.classList.toggle('picker-open', state.playlistPickerOpen);
      pickerView.setAttribute('aria-hidden', state.playlistPickerOpen ? 'false' : 'true');

      if (!state.playlistPickerOpen) return;

      const visiblePlaylists = state.playlists.filter((p) => p.name !== FAV_PLAYBACK_PLAYLIST_NAME);
      const titleEl = body.querySelector('.pl-picker-title');
      if (titleEl) titleEl.textContent = `选择播放列表 (${visiblePlaylists.length})`;
      const list = body.querySelector('.pl-picker-list');
      if (!list) return;
      list.innerHTML = '';

      if (!visiblePlaylists.length) {
        list.innerHTML = '<div class="lyrics-empty"><div class="lyrics-empty-sub">暂无播放列表，点击右上角「+ 新建」创建</div></div>';
        return;
      }

      const frag = document.createDocumentFragment();
      for (const pl of visiblePlaylists) {
        const isActive = pl.index === state.activePlaylistIdx;
        const isPlaying = pl.index === state.playingPlaylistIdx;
        const isAllSongs = pl.name === ALL_SONGS_NAME;
        const row = document.createElement('div');
        row.className = `pl-picker-item${isActive ? ' active' : ''}${isPlaying ? ' playing' : ''}`;
        row.dataset.plIndex = String(pl.index);
        row.innerHTML = `
          <span class="pl-picker-icon">${isPlaying ? '▶' : (isActive ? '✓' : (isAllSongs ? '◈' : '♪'))}</span>
          <span class="pl-picker-name">${escHtml(pl.name)}${isAllSongs ? '<span class="pl-picker-tag">全曲聚合</span>' : ''}</span>
          <span class="pl-picker-count">${pl.trackCount ?? 0} 首</span>
          <button class="pl-picker-more" title="重命名 / 删除" aria-label="列表操作">⋯</button>
        `;

        row.addEventListener('click', async (e) => {
          if (e.target.closest('.pl-picker-more')) return;
          if (state.activePlaylistIdx !== pl.index) {
            state.selectedTrackIndices.clear();
            state.lastSelectedIdx = -1;
          }
          state.activePlaylistIdx = pl.index;
          state.playlistPickerOpen = false;
          renderPlaylistTabs();
          if (state.hostAvailable) await fb.playlist.setActive(pl.index).catch(() => {});
          await loadActivePlaylistTracks();
        });

        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          showPlaylistContextMenu(pl, e.clientX, e.clientY);
        });
        bindLongPress(row, (e) => showPlaylistContextMenu(pl, e.clientX, e.clientY));

        row.querySelector('.pl-picker-more').addEventListener('click', (e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          showPlaylistContextMenu(pl, r.right - 160, r.bottom + 4);
        });

        frag.appendChild(row);
      }
      list.appendChild(frag);
    });
  }

  function getTrackThumbKey(tr) {
    if (!tr || !tr.path) return '';
    const dir = tr.path.replace(/[\\/][^\\/]+$/, '');
    if (tr.album && tr.album.trim()) {
      return `alb::${tr.album.trim().toLowerCase()}::${(tr.albumArtist || dir).toLowerCase()}`;
    }
    return `path::${tr.path}`;
  }

  function applyThumbUrlToBox(box, url) {
    if (!box) return;
    if (!url) {
      box.innerHTML = '<span class="track-thumb-fallback">♪</span>';
      return;
    }
    const existing = box.querySelector('img');
    if (existing && existing.getAttribute('src') === url) return;
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = url;
    img.addEventListener('error', () => {
      box.innerHTML = '<span class="track-thumb-fallback">♪</span>';
    });
    box.innerHTML = '';
    box.appendChild(img);
  }

  async function resolvePlaylistThumbs(tracks) {
    if (!state.hostAvailable || !window.fb?.artwork || !Array.isArray(tracks) || !tracks.length) return;
    const missing = []; // { key, path }
    const seen = new Set();
    for (const tr of tracks) {
      if (!tr?.path) continue;
      const key = getTrackThumbKey(tr);
      if (!key || seen.has(key) || state.thumbCache.has(key) || state.thumbPending.has(key)) continue;
      seen.add(key);
      state.thumbPending.add(key);
      missing.push({ key, path: tr.path });
    }
    if (!missing.length) return;

    const patchDomForKey = (key, url) => {
      forEachWidget('playlist', (body) => {
        body.querySelectorAll('.track-thumb').forEach((box) => {
          if (box.dataset.thumbKey === key) applyThumbUrlToBox(box, url);
        });
      });
    };

    const CHUNK = 100;
    for (let i = 0; i < missing.length; i += CHUNK) {
      const slice = missing.slice(i, i + CHUNK);
      try {
        if (typeof fb.artwork.getFb2kUrlByPathBatch === 'function') {
          const res = await fb.artwork.getFb2kUrlByPathBatch(
            slice.map((x) => x.path),
            { type: 'front', maxSize: 96 }
          );
          const rows = (res && res.success !== false && Array.isArray(res.artworks)) ? res.artworks : [];
          slice.forEach((item, idx) => {
            const row = rows[idx];
            const url = (row && row.available && row.dataUrl) ? row.dataUrl : '';
            state.thumbCache.set(item.key, url);
            state.thumbPending.delete(item.key);
            if (url) patchDomForKey(item.key, url);
          });
        } else if (typeof fb.artwork.getFb2kUrlByPath === 'function') {
          for (const item of slice) {
            const res = await fb.artwork.getFb2kUrlByPath(item.path, 'front', { maxSize: 96 }).catch(() => null);
            const url = (res && res.available && res.dataUrl) ? res.dataUrl : '';
            state.thumbCache.set(item.key, url);
            state.thumbPending.delete(item.key);
            if (url) patchDomForKey(item.key, url);
          }
        }
      } catch {
        for (const item of slice) state.thumbPending.delete(item.key);
      }
    }
  }

  function renderPlaylistTracks() {
    const rows = getFilteredPlaylistRows();
    const showBatch = state.batchMode || state.selectedTrackIndices.size > 1;
    const selCount = state.selectedTrackIndices.size;

    const activePl = getActivePlaylistObj();
    const isAllSongsActive = activePl?.name === ALL_SONGS_NAME;
    forEachWidget('playlist', (body) => {
      const filterInp = body.querySelector('.pl-filter');
      if (filterInp && document.activeElement !== filterInp && filterInp.value !== state.playlistFilter) {
        filterInp.value = state.playlistFilter;
      }
      const favBtn = body.querySelector('.btn-pl-favs');
      if (favBtn) {
        favBtn.classList.toggle('loved-filter-active', !!state.playlistFavOnly);
        favBtn.title = state.playlistFavOnly ? '点击显示全部曲目' : '仅显示红心收藏曲目';
      }
      const playFavsBtn = body.querySelector('.btn-pl-play-favs');
      if (playFavsBtn) {
        playFavsBtn.classList.toggle('hidden', !(state.playlistFavOnly && rows.length > 0));
      }
      const syncAllBtn = body.querySelector('.btn-pl-sync-all');
      if (syncAllBtn) {
        syncAllBtn.classList.toggle('hidden', !isAllSongsActive);
      }
      const batchBtn = body.querySelector('.btn-pl-batch');
      if (batchBtn) {
        batchBtn.classList.toggle('accent-btn', showBatch);
        batchBtn.textContent = showBatch ? '退出批量' : '批量';
      }
      const batchBar = body.querySelector('.pl-batch-bar');
      if (batchBar) {
        batchBar.classList.toggle('hidden', !showBatch);
        const cntEl = batchBar.querySelector('.pl-batch-count');
        if (cntEl) cntEl.textContent = `已选 ${selCount} 首`;
      }

      const list = body.querySelector('.pl-list');
      if (!list) return;
      list.classList.toggle('batch-active', showBatch);

      if (!rows.length) {
        list.innerHTML = `<div class="lyrics-empty"><div class="lyrics-empty-sub">${
          state.playlistFavOnly
            ? '当前播放列表中暂无红心收藏曲目，点击曲目右侧的 ♡ 即可收藏'
            : (state.playlistTracks.length ? '没有匹配的筛选结果' : '当前播放列表为空，点击上方“+ 文件 / + 目录”添加音乐')
        }</div></div>`;
        return;
      }

      const frag = document.createDocumentFragment();
      for (let rowPos = 0; rowPos < rows.length; rowPos++) {
        const tr = rows[rowPos];
        const idx = tr.index ?? rowPos;
        const isPlaying = (state.activePlaylistIdx === state.playingPlaylistIdx && idx === state.playingTrackIdx)
          || (state.track && tr.path && state.track.path === tr.path && (tr.subsong || 0) === (state.track.subsong || 0));
        const isSelected = state.selectedTrackIndices.has(idx);
        const isLoved = !!window.FavoritesStore?.isLoved(tr);
        const thumbKey = getTrackThumbKey(tr);
        const cachedUrl = thumbKey ? state.thumbCache.get(thumbKey) : '';

        const el = document.createElement('div');
        el.className = `track-row${isPlaying ? ' playing' : ''}${isSelected ? ' selected' : ''}`;
        el.innerHTML = `
          <input type="checkbox" class="track-check" ${isSelected ? 'checked' : ''} aria-label="选中曲目" />
          <span class="track-idx">${isPlaying ? '▶' : idx + 1}</span>
          <div class="track-thumb" title="点击立即播放"><span class="track-thumb-fallback">♪</span></div>
          <div class="track-main">
            <div class="track-name">${escHtml(tr.title || tr.path?.split(/[\\/]/).pop() || '未知曲目')}</div>
            <div class="track-sub">${escHtml([tr.artist, tr.album].filter(Boolean).join(' · ') || '无内嵌标签')}</div>
          </div>
          <button class="track-heart-btn${isLoved ? ' loved' : ''}" title="${isLoved ? '取消红心收藏' : '添加红心收藏'}" aria-label="单曲红心">${HEART_SVG}</button>
          <span class="track-dur">${fmtTime(tr.duration)}</span>
          <button class="track-menu-btn" title="曲目菜单 (手动编辑标签 / 批量处理 / 原生菜单)" aria-label="曲目菜单">⋯</button>
        `;
        const thumbBox = el.querySelector('.track-thumb');
        if (thumbKey) thumbBox.dataset.thumbKey = thumbKey;
        if (cachedUrl) applyThumbUrlToBox(thumbBox, cachedUrl);

        const toggleSelection = (withShift = false) => {
          if (withShift && state.lastSelectedIdx >= 0) {
            const fromPos = rows.findIndex((r, i) => (r.index ?? i) === state.lastSelectedIdx);
            if (fromPos >= 0) {
              const lo = Math.min(fromPos, rowPos);
              const hi = Math.max(fromPos, rowPos);
              for (let k = lo; k <= hi; k++) state.selectedTrackIndices.add(rows[k].index ?? k);
              state.batchMode = true;
              renderPlaylistTracks();
              return;
            }
          }
          if (state.selectedTrackIndices.has(idx)) state.selectedTrackIndices.delete(idx);
          else state.selectedTrackIndices.add(idx);
          state.lastSelectedIdx = idx;
          renderPlaylistTracks();
        };

        const chk = el.querySelector('.track-check');
        chk.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSelection(e.shiftKey);
        });

        // Heart button
        el.querySelector('.track-heart-btn').addEventListener('click', (e) => {
          e.stopPropagation();
          const loved = window.FavoritesStore?.toggle(tr);
          toast(loved ? `❤️ 已红心收藏「${tr.title || '曲目'}」` : '已取消红心收藏');
        });

        // Single-tap thumbnail ALWAYS plays immediately (unless in batch mode)
        thumbBox.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.batchMode) {
            toggleSelection(e.shiftKey);
            return;
          }
          if (state.hostAvailable) playTrackInActiveContext(tr, idx);
        });

        el.querySelector('.track-menu-btn').addEventListener('click', (e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          showTrackContextMenu(tr, idx, r.right - 200, r.bottom + 4, e.screenX, e.screenY, 'playlist');
        });

        el.addEventListener('click', (e) => {
          if (e.target.closest('.track-menu-btn, .track-heart-btn, .track-check')) return;
          if (state.batchMode || e.ctrlKey || e.metaKey || e.shiftKey) {
            toggleSelection(e.shiftKey);
            return;
          }
          if (state.appearance.touchMode) {
            if (state.hostAvailable) playTrackInActiveContext(tr, idx);
          } else {
            state.lastSelectedIdx = idx;
          }
        });

        el.addEventListener('dblclick', (e) => {
          if (state.batchMode || state.appearance.touchMode) return;
          if (e.target.closest('.track-menu-btn, .track-heart-btn, .track-check')) return;
          if (state.hostAvailable) playTrackInActiveContext(tr, idx);
        });
        el.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          showTrackContextMenu(tr, idx, e.clientX, e.clientY, e.screenX, e.screenY, 'playlist');
        });
        bindLongPress(el, (e) => showTrackContextMenu(tr, idx, e.clientX, e.clientY, e.screenX, e.screenY, 'playlist'));
        frag.appendChild(el);
      }
      list.innerHTML = '';
      list.appendChild(frag);
    });

    resolvePlaylistThumbs(rows);
  }

  // ==================== "所有单曲" Auto-Aggregated Audio Library & Play All Favorites ====================
  let allSongsSyncInProgress = false;
  let allSongsSyncTimer = null;
  let allSongsSelfMutatingUntil = 0;
  let allSongsPlaylistIdx = -1;

  function isVideoTrackEntry(tr) {
    if (!tr || !tr.path) return false;
    const clean = String(tr.path).replace(/\|subsong:\d+$/i, '').trim();
    return VIDEO_EXT_RX.test(clean);
  }

  function canonicalTrackKey(tr) {
    if (!tr || !tr.path) return '';
    const p = String(tr.path).trim().toLowerCase();
    const sub = Number(tr.subsong) || 0;
    return `${p}#${sub}`;
  }

  async function fetchAllTracksFromPlaylist(plIdx, { fields = null, maxTracks = 15000 } = {}) {
    if (!state.hostAvailable || !fb.playlist?.getTracks) return [];
    const all = [];
    const pageSize = 500;
    let start = 0;
    let useFields = fields;
    while (start < maxTracks) {
      let res = await fb.playlist.getTracks(plIdx, start, pageSize, undefined, useFields || undefined).catch(() => null);
      if (useFields && res && res.success === false && res.code === 'INVALID_PARAMS') {
        useFields = null;
        res = await fb.playlist.getTracks(plIdx, start, pageSize).catch(() => null);
      }
      if (!res || res.success === false || !Array.isArray(res.tracks) || !res.tracks.length) break;
      for (const t of res.tracks) all.push(t);
      const total = typeof res.total === 'number' ? res.total : 0;
      start += res.tracks.length;
      if (res.tracks.length < pageSize || (total > 0 && start >= total)) break;
    }
    return all;
  }

  function scheduleAllSongsSync(delayMs = 900, sourcePlIdx = null) {
    if (!state.hostAvailable) return;
    // Only suppress self-triggered events emitted for the "所有单曲" playlist itself during our own sync
    const isSelfPl = (typeof sourcePlIdx === 'number' && sourcePlIdx >= 0 && sourcePlIdx === allSongsPlaylistIdx);
    if (isSelfPl && (allSongsSyncInProgress || Date.now() < allSongsSelfMutatingUntil)) return;
    if (sourcePlIdx == null && allSongsSyncInProgress) return;
    if (allSongsSyncTimer) clearTimeout(allSongsSyncTimer);
    allSongsSyncTimer = setTimeout(() => {
      allSongsSyncTimer = null;
      ensureAndSyncAllSongsPlaylist({ silent: true });
    }, delayMs);
  }

  async function ensureAndSyncAllSongsPlaylist({ silent = true } = {}) {
    if (!state.hostAvailable || !fb.playlist?.getAll || allSongsSyncInProgress) return null;
    allSongsSyncInProgress = true;
    try {
      const allRes = await fb.playlist.getAll().catch(() => null);
      const playlists = (allRes?.success !== false && Array.isArray(allRes?.playlists))
        ? allRes.playlists
        : state.playlists.slice();
      if (!playlists.length) return null;

      let targetPl = playlists.find((p) => p.name === ALL_SONGS_NAME);
      let convertedFromLegacy = false;

      if (!targetPl) {
        const legacy = playlists.find((p) => p.name === LEGACY_BASIC_AUDIO_NAME);
        if (legacy) {
          allSongsSelfMutatingUntil = Date.now() + 3000;
          // Legacy "基本音频" in foobar2000 is often a locked Autoplaylist — unlock it first!
          if (fb.playlist.isAutoplaylist && fb.playlist.removeAutoplaylist) {
            const ap = await fb.playlist.isAutoplaylist(legacy.index).catch(() => null);
            if (ap?.isAutoplaylist || ap?.locked) {
              await fb.playlist.removeAutoplaylist(legacy.index).catch(() => {});
            }
          }
          const rn = await fb.playlist.rename?.(legacy.index, ALL_SONGS_NAME).catch(() => null);
          if (rn && rn.success !== false) {
            targetPl = { ...legacy, name: ALL_SONGS_NAME };
            convertedFromLegacy = true;
          }
        }
      }

      if (!targetPl && fb.playlist.create) {
        allSongsSelfMutatingUntil = Date.now() + 3000;
        const cr = await fb.playlist.create(ALL_SONGS_NAME).catch(() => null);
        if (typeof cr?.index === 'number') {
          targetPl = { index: cr.index, name: ALL_SONGS_NAME, trackCount: 0 };
        }
      }
      if (!targetPl) return null;
      allSongsPlaylistIdx = targetPl.index;

      // Ensure not still autoplaylist-locked before mutating
      if (fb.playlist.isAutoplaylist && fb.playlist.removeAutoplaylist) {
        const ap = await fb.playlist.isAutoplaylist(targetPl.index).catch(() => null);
        if (ap?.isAutoplaylist) {
          allSongsSelfMutatingUntil = Date.now() + 3000;
          await fb.playlist.removeAutoplaylist(targetPl.index).catch(() => {});
        }
      }

      // Scan all OTHER playlists in small parallel batches and deduplicate non-video audio tracks
      const otherPls = playlists.filter((p) => p.index !== targetPl.index && !SKIP_AGGREGATE_PLAYLISTS.has(p.name));
      const desiredMap = new Map(); // canonicalKey -> { path, subsong }
      const BATCH = 6;
      for (let i = 0; i < otherPls.length; i += BATCH) {
        const slice = otherPls.slice(i, i + BATCH);
        const pages = await Promise.all(
          slice.map((p) => fetchAllTracksFromPlaylist(p.index, { fields: ['path', 'subsong'] }))
        );
        for (const list of pages) {
          for (const tr of list) {
            if (!tr?.path || isVideoTrackEntry(tr)) continue;
            const key = canonicalTrackKey(tr);
            if (!key || desiredMap.has(key)) continue;
            desiredMap.set(key, { path: tr.path, subsong: Number(tr.subsong) || 0 });
          }
        }
      }

      // Read current tracks in "所有单曲" and compute non-disruptive incremental diff
      const existing = await fetchAllTracksFromPlaylist(targetPl.index, { fields: ['path', 'subsong'] });
      const keptKeys = new Set();
      const removeIndices = [];
      for (let i = 0; i < existing.length; i++) {
        const tr = existing[i];
        const idx = typeof tr.index === 'number' ? tr.index : i;
        const key = canonicalTrackKey(tr);
        if (!key || isVideoTrackEntry(tr) || !desiredMap.has(key) || keptKeys.has(key)) {
          removeIndices.push(idx);
        } else {
          keptKeys.add(key);
        }
      }

      const addHandles = [];
      for (const [key, handle] of desiredMap.entries()) {
        if (!keptKeys.has(key)) addHandles.push(handle);
      }

      const mutated = removeIndices.length > 0 || addHandles.length > 0;
      if (mutated) {
        allSongsSelfMutatingUntil = Date.now() + 3500;
        if (removeIndices.length > 0 && fb.playlist.removeTracks) {
          // Remove in descending index order if chunked, or single call when moderate
          const sortedDesc = removeIndices.slice().sort((a, b) => b - a);
          const REM_CHUNK = 800;
          for (let i = 0; i < sortedDesc.length; i += REM_CHUNK) {
            const part = sortedDesc.slice(i, i + REM_CHUNK);
            await fb.playlist.removeTracks(targetPl.index, part).catch(() => {});
          }
        }
        if (addHandles.length > 0) {
          const ADD_CHUNK = 300;
          for (let i = 0; i < addHandles.length; i += ADD_CHUNK) {
            const chunk = addHandles.slice(i, i + ADD_CHUNK);
            let added = null;
            if (fb.playlist.addHandles) {
              added = await fb.playlist.addHandles(targetPl.index, chunk).catch(() => null);
            }
            if ((!added || added.success === false) && fb.playlist.add) {
              await fb.playlist.add(targetPl.index, chunk.map((h) => h.path)).catch(() => {});
            }
          }
        }
        allSongsSelfMutatingUntil = Date.now() + 450;
      }

      if (convertedFromLegacy || mutated) {
        await refreshPlaylists();
      }
      if (!silent) {
        toast(`「${ALL_SONGS_NAME}」已同步：共 ${desiredMap.size} 首音频（已排除视频）`);
      } else if (convertedFromLegacy) {
        toast(`已将「${LEGACY_BASIC_AUDIO_NAME}」改造为「${ALL_SONGS_NAME}」（${desiredMap.size} 首纯音频）`, 2800);
      }
      return { index: targetPl.index, count: desiredMap.size, added: addHandles.length, removed: removeIndices.length };
    } finally {
      allSongsSyncInProgress = false;
    }
  }

  // ==================== Backend-Aligned Red-Heart Playlist ("[Foomini 红心]") ====================
  let favPlaybackPlaylistIdx = -1;
  let favPlaybackSyncInProgress = false;
  let favPlaybackSelfMutatingUntil = 0;
  let favBackendActiveSwitchUntil = 0;
  let favPlaybackDirty = true;
  let favPlaybackTracks = []; // ordered synced rows currently inside [Foomini 红心]
  let favPlayHistory = []; // track recent indices so Prev / Random feel natural with zero repeats
  let favLastPlayedPos = -1;

  // Exclusive ASIO/WASAPI DAC protection: serialize & space rapid skips by >= 320ms
  const SKIP_MIN_INTERVAL_MS = 320;
  let skipInFlight = false;
  let skipLastExecAt = 0;
  let skipQueuedDir = 0;
  let skipFlushTimer = null;

  function isRandomOrShuffleOrder() {
    return state.orderIndex === 3 || state.orderIndex === 4;
  }

  function persistFavModeSnapshot() {
    const snap = {
      favOnly: !!state.playlistFavOnly,
      favPlaylistIdx: favPlaybackPlaylistIdx,
      favCount: favPlaybackTracks.length,
      orderIndex: state.orderIndex,
      updatedAt: Date.now(),
    };
    try { localStorage.setItem(FAV_MODE_STORAGE_KEY, JSON.stringify(snap)); } catch {}
    return snap;
  }

  async function syncFavPlaybackPlaylist({ rowsOverride = null, silent = true, force = false } = {}) {
    if (!state.hostAvailable || !fb.playlist?.getAll) {
      const localRows = rowsOverride || getFilteredPlaylistRows();
      favPlaybackTracks = localRows.slice();
      persistFavModeSnapshot();
      return { index: -1, tracks: favPlaybackTracks };
    }
    if (!force && !favPlaybackDirty && favPlaybackPlaylistIdx >= 0 && favPlaybackTracks.length > 0 && !rowsOverride) {
      return { index: favPlaybackPlaylistIdx, tracks: favPlaybackTracks };
    }
    if (favPlaybackSyncInProgress) {
      return { index: favPlaybackPlaylistIdx, tracks: favPlaybackTracks };
    }
    favPlaybackSyncInProgress = true;
    try {
      const desiredRows = (rowsOverride || getFilteredPlaylistRows()).filter((tr) => tr?.path);
      const allRes = await fb.playlist.getAll().catch(() => null);
      const pls = (allRes?.success !== false && Array.isArray(allRes?.playlists))
        ? allRes.playlists
        : state.playlists.slice();

      let favPl = pls.find((p) => p.name === FAV_PLAYBACK_PLAYLIST_NAME);
      if (!favPl) {
        if (!desiredRows.length) {
          favPlaybackPlaylistIdx = -1;
          favPlaybackTracks = [];
          favPlaybackDirty = false;
          persistFavModeSnapshot();
          return { index: -1, tracks: [] };
        }
        favPlaybackSelfMutatingUntil = Date.now() + 2500;
        const cr = await fb.playlist.create?.(FAV_PLAYBACK_PLAYLIST_NAME).catch(() => null);
        if (typeof cr?.index === 'number') {
          favPl = { index: cr.index, name: FAV_PLAYBACK_PLAYLIST_NAME, trackCount: 0 };
        }
      }
      if (!favPl) return { index: -1, tracks: [] };
      favPlaybackPlaylistIdx = favPl.index;

      // Deduplicate desired rows preserving display order
      const desiredKeys = [];
      const desiredHandles = [];
      const desiredKeySet = new Set();
      for (const tr of desiredRows) {
        const key = canonicalTrackKey(tr);
        if (!key || desiredKeySet.has(key)) continue;
        desiredKeySet.add(key);
        desiredKeys.push(key);
        desiredHandles.push({ path: tr.path, subsong: Number(tr.subsong) || 0, _track: tr });
      }

      // Read current backend [Foomini 红心] tracks and compute non-disruptive incremental diff
      const existing = await fetchAllTracksFromPlaylist(favPlaybackPlaylistIdx, { fields: ['path', 'subsong'] });
      const existingKeys = existing.map((t) => canonicalTrackKey(t));
      const sameExact = existingKeys.length === desiredKeys.length
        && existingKeys.every((k, i) => k === desiredKeys[i]);

      if (!sameExact) {
        const keptKeys = new Set();
        const removeIndices = [];
        for (let i = 0; i < existing.length; i++) {
          const idx = typeof existing[i].index === 'number' ? existing[i].index : i;
          const k = existingKeys[i];
          if (!k || !desiredKeySet.has(k) || keptKeys.has(k)) {
            removeIndices.push(idx);
          } else {
            keptKeys.add(k);
          }
        }
        const toAdd = [];
        for (let i = 0; i < desiredKeys.length; i++) {
          if (!keptKeys.has(desiredKeys[i])) {
            toAdd.push({ path: desiredHandles[i].path, subsong: desiredHandles[i].subsong });
          }
        }

        if (removeIndices.length > 0 || toAdd.length > 0) {
          favPlaybackSelfMutatingUntil = Date.now() + 2500;
          if (removeIndices.length > 0 && fb.playlist.removeTracks) {
            const desc = removeIndices.slice().sort((a, b) => b - a);
            for (let i = 0; i < desc.length; i += 800) {
              await fb.playlist.removeTracks(favPlaybackPlaylistIdx, desc.slice(i, i + 800)).catch(() => {});
            }
          }
          if (toAdd.length > 0) {
            for (let i = 0; i < toAdd.length; i += 300) {
              const chunk = toAdd.slice(i, i + 300);
              let added = null;
              if (fb.playlist.addHandles) {
                added = await fb.playlist.addHandles(favPlaybackPlaylistIdx, chunk).catch(() => null);
              }
              if ((!added || added.success === false) && fb.playlist.add) {
                await fb.playlist.add(favPlaybackPlaylistIdx, chunk.map((h) => h.path)).catch(() => {});
              }
            }
          }
          favPlaybackSelfMutatingUntil = Date.now() + 600;
        }
      }

      // Fetch final index order in [Foomini 红心] so playTrack(favPl, pos) hits the exact song!
      const finalRows = await fetchAllTracksFromPlaylist(favPlaybackPlaylistIdx, { fields: ['path', 'subsong'] });
      favPlaybackTracks = finalRows.length ? finalRows : desiredHandles.map((h, i) => ({ ...h._track, index: i }));
      favPlaybackDirty = false;
      persistFavModeSnapshot();
      return { index: favPlaybackPlaylistIdx, tracks: favPlaybackTracks };
    } finally {
      favPlaybackSyncInProgress = false;
    }
  }

  async function playInFavPlaybackPlaylist({ startTrack = null, random = false, direction = 1 } = {}) {
    const rows = getFilteredPlaylistRows();
    if (!rows.length) {
      toast('当前筛选结果中没有红心曲目');
      return false;
    }
    if (!state.hostAvailable) {
      toast(`预览模式：播放红心列表（共 ${rows.length} 首）`);
      return true;
    }

    // Fast path: reuse already-synced [Foomini 红心] unless dirty or empty
    let synced;
    if (!favPlaybackDirty && favPlaybackPlaylistIdx >= 0 && favPlaybackTracks.length === rows.length) {
      synced = { index: favPlaybackPlaylistIdx, tracks: favPlaybackTracks };
    } else {
      synced = await syncFavPlaybackPlaylist({ rowsOverride: rows, force: true });
    }
    if (synced.index < 0 || !synced.tracks.length) {
      toast('红心播放列表同步失败，请稍后重试');
      return false;
    }

    const favPlIdx = synced.index;
    const total = synced.tracks.length;
    const curKey = canonicalTrackKey(state.track);
    const curPos = curKey ? synced.tracks.findIndex((t) => canonicalTrackKey(t) === curKey) : favLastPlayedPos;

    let targetPos = 0;
    if (startTrack?.path) {
      const targetKey = canonicalTrackKey(startTrack);
      const found = synced.tracks.findIndex((t) => canonicalTrackKey(t) === targetKey);
      targetPos = found >= 0 ? found : 0;
    } else if (direction < 0 && random && favPlayHistory.length > 0) {
      // Go back through recent random red-heart history
      while (favPlayHistory.length > 0) {
        const prevIdx = favPlayHistory.pop();
        if (prevIdx >= 0 && prevIdx < total && prevIdx !== curPos) {
          targetPos = prevIdx;
          break;
        }
      }
    } else if (random) {
      if (total > 1) {
        const candidates = [];
        for (let i = 0; i < total; i++) {
          if (i !== curPos && i !== favLastPlayedPos) candidates.push(i);
        }
        targetPos = candidates.length
          ? candidates[Math.floor(Math.random() * candidates.length)]
          : (curPos + 1) % total;
      } else {
        targetPos = 0;
      }
    } else if (curPos >= 0) {
      targetPos = (curPos + direction + total) % total;
    }

    if (direction >= 0 && curPos >= 0 && curPos !== targetPos) {
      favPlayHistory.push(curPos);
      if (favPlayHistory.length > 40) favPlayHistory.shift();
    }

    // Align foobar2000's backend active playlist to [Foomini 红心] so natural end-of-track advance & Playback-follows-cursor stay strictly inside red-heart tracks!
    favBackendActiveSwitchUntil = Date.now() + 1200;
    await fb.playlist.setActive?.(favPlIdx).catch(() => {});
    await fb.queue?.clear?.().catch(() => {});
    state.playingPlaylistIdx = favPlIdx;
    state.playingTrackIdx = targetPos;
    favLastPlayedPos = targetPos;
    await fb.playlist.playTrack?.(favPlIdx, targetPos).catch(() => {});
    persistFavModeSnapshot();
    pushMiniFloatState();
    return true;
  }

  async function playTrackInActiveContext(tr, origIdx) {
    if (!state.hostAvailable) return;
    if (state.playlistFavOnly) {
      await playInFavPlaybackPlaylist({ startTrack: tr, random: false });
      return;
    }
    favBackendActiveSwitchUntil = Date.now() + 1000;
    await fb.playlist.setActive?.(state.activePlaylistIdx).catch(() => {});
    await fb.playlist.playTrack(state.activePlaylistIdx, origIdx);
  }

  async function playInActiveFullPlaylist({ random = false, direction = 1 } = {}) {
    if (!state.hostAvailable) return false;
    const total = state.playlistTracks.length;
    if (!total) return false;
    let targetPos = 0;
    if (random) {
      const curKey = canonicalTrackKey(state.track);
      const curPos = curKey ? state.playlistTracks.findIndex((t) => canonicalTrackKey(t) === curKey) : -1;
      targetPos = total > 1 ? Math.floor(Math.random() * total) : 0;
      if (total > 1 && targetPos === curPos) targetPos = (targetPos + 1) % total;
    } else if (state.track?.path) {
      const curKey = canonicalTrackKey(state.track);
      const curPos = state.playlistTracks.findIndex((t) => canonicalTrackKey(t) === curKey);
      targetPos = curPos >= 0 ? (curPos + direction + total) % total : 0;
    }
    favBackendActiveSwitchUntil = Date.now() + 1200;
    await fb.playlist.setActive?.(state.activePlaylistIdx).catch(() => {});
    await fb.playlist.playTrack?.(state.activePlaylistIdx, targetPos).catch(() => {});
    return true;
  }

  async function handleTransportToggle() {
    if (!state.hostAvailable) return;
    if (state.playbackState === 'stopped' && state.playlistFavOnly) {
      const ok = await playInFavPlaybackPlaylist({ random: isRandomOrShuffleOrder() });
      if (ok) return;
    }
    await fb.player.toggle().catch(() => {});
  }

  async function executeSkipNow(direction) {
    if (!state.hostAvailable) return;
    skipInFlight = true;
    skipLastExecAt = Date.now();
    try {
      if (state.playlistFavOnly) {
        // Strictly play directly inside [Foomini 红心] — NEVER delegate to fb.player.next() which can bounce to active/cursor playlist!
        const ok = await playInFavPlaybackPlaylist({ random: isRandomOrShuffleOrder(), direction });
        if (ok) return;
      } else if (favPlaybackPlaylistIdx >= 0) {
        // Check live playing playlist from foobar2000; if still inside [Foomini 红心], seamlessly return to full playlist
        const playRes = await fb.playlist.getPlaying?.().catch(() => null);
        const livePlayingPl = playRes?.found ? playRes.index : state.playingPlaylistIdx;
        if (livePlayingPl === favPlaybackPlaylistIdx) {
          const ok = await playInActiveFullPlaylist({ random: isRandomOrShuffleOrder(), direction });
          if (ok) return;
        }
      }
      if (direction < 0) await fb.player.prev().catch(() => {});
      else await fb.player.next().catch(() => {});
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

  function scheduleThrottledSkip(direction) {
    if (!state.hostAvailable) return;
    const elapsed = Date.now() - skipLastExecAt;
    if (skipInFlight || elapsed < SKIP_MIN_INTERVAL_MS) {
      // Coalesce rapid clicks into a single trailing skip so exclusive ASIO/WASAPI DAC never collides!
      skipQueuedDir = direction;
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
    executeSkipNow(direction);
  }

  function handleTransportNext() { scheduleThrottledSkip(1); }
  function handleTransportPrev() { scheduleThrottledSkip(-1); }

  async function playFilteredFavorites() {
    const rows = getFilteredPlaylistRows();
    if (!rows.length) {
      toast('当前筛选结果中没有红心曲目');
      return;
    }
    favPlaybackDirty = true;
    const ok = await playInFavPlaybackPlaylist({ random: isRandomOrShuffleOrder() });
    if (ok) {
      toast(`♥ 开始播放红心歌曲（共 ${rows.length} 首${isRandomOrShuffleOrder() ? ' · 随机/乱序已对齐后端' : ''}）`);
    }
  }

  async function refreshPlaylists() {
    if (!state.hostAvailable) return;
    const [allRes, actRes, playRes] = await Promise.all([
      fb.playlist.getAll(),
      fb.playlist.getActive(),
      fb.playlist.getPlaying(),
    ]);
    if (allRes?.success !== false && Array.isArray(allRes?.playlists)) {
      state.playlists = allRes.playlists;
      const favPl = state.playlists.find((p) => p.name === FAV_PLAYBACK_PLAYLIST_NAME);
      favPlaybackPlaylistIdx = favPl ? favPl.index : -1;
    }
    if (actRes?.found && typeof actRes.index === 'number') {
      // Never let the hidden internal "[Foomini 红心]" playlist hijack the user's visible playlist selector!
      if (actRes.index !== favPlaybackPlaylistIdx) {
        state.activePlaylistIdx = actRes.index;
      } else {
        if (state.activePlaylistIdx < 0 || state.activePlaylistIdx === favPlaybackPlaylistIdx) {
          const fallback = state.playlists.find((p) => p.name === ALL_SONGS_NAME)
            || state.playlists.find((p) => p.name !== FAV_PLAYBACK_PLAYLIST_NAME);
          if (fallback) state.activePlaylistIdx = fallback.index;
        }
        // If user is NOT in favOnly mode (e.g. fresh restart after closing while in favOnly), restore backend active playlist!
        if (!state.playlistFavOnly && state.activePlaylistIdx >= 0 && state.activePlaylistIdx !== favPlaybackPlaylistIdx && Date.now() > favBackendActiveSwitchUntil) {
          favBackendActiveSwitchUntil = Date.now() + 1200;
          fb.playlist.setActive?.(state.activePlaylistIdx).catch(() => {});
        }
      }
    }
    if (playRes?.found && typeof playRes.index === 'number') state.playingPlaylistIdx = playRes.index;
    renderPlaylistTabs();
    await loadActivePlaylistTracks();
    if (state.playlistFavOnly) {
      favPlaybackDirty = true;
      syncFavPlaybackPlaylist({ silent: true }).then(() => pushMiniFloatState()).catch(() => {});
    } else {
      persistFavModeSnapshot();
    }
  }

  async function loadActivePlaylistTracks() {
    if (!state.hostAvailable) return;
    const tracks = await fetchAllTracksFromPlaylist(state.activePlaylistIdx, { maxTracks: 8000 });
    state.playlistTracks = tracks;
    const validCount = state.playlistTracks.length;
    for (const idx of Array.from(state.selectedTrackIndices)) {
      if (idx < 0 || idx >= validCount) state.selectedTrackIndices.delete(idx);
    }
    renderPlaylistTabs();
    renderPlaylistTracks();
  }

  async function ensureActivePlaylistExists() {
    if (!state.hostAvailable) return 0;
    if (!state.playlists.length && fb.playlist?.getAll) {
      const all = await fb.playlist.getAll().catch(() => null);
      if (Array.isArray(all?.playlists)) state.playlists = all.playlists;
    }
    if (!state.playlists.length && fb.playlist?.create) {
      const cr = await fb.playlist.create('默认播放列表').catch(() => null);
      if (typeof cr?.index === 'number') {
        state.activePlaylistIdx = cr.index;
        await fb.playlist.setActive?.(cr.index).catch(() => {});
      }
    }
    return state.activePlaylistIdx;
  }

  async function addPathsToPlaylistWithFeedback(paths, isFolder = false) {
    if (!state.hostAvailable || !paths.length) return;
    const plIdx = await ensureActivePlaylistExists();

    // For folders, prefer non-blocking addAsync + playlist:addComplete so large directories never freeze UI!
    if (isFolder && typeof fb.playlist?.addAsync === 'function' && typeof fb.on === 'function') {
      toast('正在扫描文件夹并添加到播放列表…');
      let off = null;
      let opId = null;
      const donePromise = new Promise((resolve) => {
        off = fb.on('playlist:addComplete', (ev) => {
          if (!ev) return;
          if (!opId || ev.operationId === opId) resolve(ev);
        });
      });

      const init = await fb.playlist.addAsync(plIdx, paths).catch((e) => ({ success: false, error: e?.message }));
      if (init && init.success !== false && init.operationId) {
        opId = init.operationId;
        const ev = await Promise.race([
          donePromise,
          new Promise((r) => setTimeout(() => r(null), 15000)),
        ]);
        try { off?.(); } catch {}
        await refreshPlaylists();
        if (ev && ev.success === false) {
          toast(`添加文件夹失败：${ev.error || '未找到可播放文件'}`);
        } else if (ev && typeof ev.addedCount === 'number') {
          toast(`已从文件夹添加 ${ev.addedCount} 首曲目`);
        } else {
          toast('已添加文件夹到播放列表');
        }
        return;
      }
      try { off?.(); } catch {}
      // Fall through to synchronous playlist.add if addAsync not supported
    }

    const addRes = await fb.playlist.add(plIdx, paths).catch((e) => ({ success: false, error: e?.message }));
    if (addRes && addRes.success === false) {
      toast(`添加失败：${addRes.error || '所选路径不含受支持的音视频文件'}`);
      return;
    }
    await refreshPlaylists();
    const cnt = typeof addRes?.addedCount === 'number' ? addRes.addedCount : paths.length;
    toast(isFolder ? `已从文件夹添加 ${cnt} 首曲目` : `已添加 ${cnt} 个文件到播放列表`);
  }

  async function addFilesToActivePlaylist() {
    if (!state.hostAvailable) {
      toast('请在 foobar2000 中点击「+ 文件」添加本地音视频');
      return;
    }
    const res = await fb.dialog.openFile({
      title: '添加音频 / 视频文件到当前播放列表',
      multiple: true,
      filters: [
        {
          name: '音频与视频文件',
          extensions: [
            'flac', 'wav', 'mp3', 'dsf', 'dff', 'iso', 'cue', 'm4a', 'aac', 'ape', 'tak',
            'ogg', 'opus', 'wv', 'wma', 'alac', 'aif', 'aiff', 'tta', 'mka',
            'mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ts', 'm2ts', 'flv', 'wmv', 'mpg', 'mpeg',
          ],
        },
        { name: '所有文件', extensions: ['*'] },
      ],
    }).catch((e) => ({ success: false, error: e?.message }));

    if (!res || res.canceled) return;
    if (res.success === false) {
      toast(`打开文件对话框失败：${res.error || '未知错误'}`);
      return;
    }
    // Official foo_ui_webview2 v2.3.0 returns `filePaths[]` (also keep legacy fallbacks)
    const paths = Array.isArray(res.filePaths) ? res.filePaths
      : Array.isArray(res.paths) ? res.paths
      : (res.filePath ? [res.filePath] : (res.path ? [res.path] : []));
    if (!paths.length) return;
    await addPathsToPlaylistWithFeedback(paths, false);
  }

  const PLAYABLE_MEDIA_EXT_RX = /\.(flac|wav|wave|mp3|m4a|aac|ogg|oga|opus|ape|wv|tak|tta|dsf|dff|iso|alac|aif|aiff|wma|mpc|mp\+|mka|spx|shn|ofr|ofs|cue|m3u|m3u8|fpl|mp4|mkv|webm|mov|avi|m4v|ts|m2ts|flv|wmv|mpg|mpeg)$/i;

  function joinNativePath(baseDir, child) {
    const c = String(child || '').trim();
    if (!c) return '';
    if (/^[a-zA-Z]:[\\/]|^\\\\/.test(c)) return c;
    const b = String(baseDir || '').replace(/[\\/]+$/, '');
    return b ? `${b}\\${c.replace(/^[\\/]+/, '')}` : c;
  }

  async function collectPlayableFilesInFolder(rootDir) {
    if (!fb.file?.list) return { ok: false, files: [], error: '当前宿主不支持目录遍历 API' };
    const cleanRoot = String(rootDir || '').replace(/^file:\/\//i, '').replace(/[\\/]+$/, '');
    if (!cleanRoot) return { ok: false, files: [], error: '目录路径无效' };

    const foundSet = new Set();
    const visitedDirs = new Set();
    const queue = [cleanRoot];
    const MAX_DIRS = 600;

    const pushCandidateFile = (baseDir, entry) => {
      const raw = typeof entry === 'string' ? entry : (entry?.path || entry?.name || '');
      const full = joinNativePath(baseDir, raw);
      if (full && PLAYABLE_MEDIA_EXT_RX.test(full)) {
        foundSet.add(full);
      }
    };

    const pushCandidateDir = (baseDir, entry) => {
      const raw = typeof entry === 'string' ? entry : (entry?.path || entry?.name || '');
      const full = joinNativePath(baseDir, raw);
      if (!full) return;
      const key = full.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (!visitedDirs.has(key) && visitedDirs.size + queue.length < MAX_DIRS) {
        queue.push(full);
      }
    };

    // Pass 1: try recursive list on rootDir first (fast single C++ recursive_directory_iterator call)
    const rootKey = cleanRoot.replace(/\//g, '\\').toLowerCase();
    visitedDirs.add(rootKey);
    const firstRes = await fb.file.list(cleanRoot, { recursive: true }).catch(() => null);
    if (!firstRes || firstRes.success === false) {
      return { ok: false, files: [], error: firstRes?.error || '读取目录失败' };
    }

    const returnedDirs = [];
    let sawNestedPath = false;
    const checkNested = (p) => {
      const norm = String(p || '').replace(/\//g, '\\').toLowerCase();
      if (norm.startsWith(rootKey + '\\')) {
        const rel = norm.slice(rootKey.length + 1);
        if (rel.includes('\\')) sawNestedPath = true;
      }
    };

    const ingestListing = (curDir, res, collectDirs) => {
      if (Array.isArray(res?.items) && res.items.length) {
        for (const it of res.items) {
          if (it && typeof it === 'object') {
            if (it.isDirectory === true || it.type === 'directory') {
              if (collectDirs) returnedDirs.push([curDir, it]);
            } else {
              const full = joinNativePath(curDir, it.path || it.name || '');
              checkNested(full);
              pushCandidateFile(curDir, it);
            }
          } else if (typeof it === 'string') {
            const full = joinNativePath(curDir, it);
            checkNested(full);
            pushCandidateFile(curDir, it);
          }
        }
      }
      if (Array.isArray(res?.entries) && res.entries.length) {
        for (const it of res.entries) {
          if (it && typeof it === 'object') {
            if (it.isDirectory === true || it.type === 'directory') {
              if (collectDirs) returnedDirs.push([curDir, it]);
            } else {
              const full = joinNativePath(curDir, it.path || it.name || '');
              checkNested(full);
              pushCandidateFile(curDir, it);
            }
          } else if (typeof it === 'string') {
            const full = joinNativePath(curDir, it);
            checkNested(full);
            pushCandidateFile(curDir, it);
          }
        }
      }
      if (Array.isArray(res?.files) && res.files.length) {
        for (const f of res.files) {
          const full = joinNativePath(curDir, typeof f === 'string' ? f : (f?.path || f?.name || ''));
          checkNested(full);
          pushCandidateFile(curDir, f);
        }
      }
      if (collectDirs && Array.isArray(res?.directories)) {
        for (const d of res.directories) returnedDirs.push([curDir, d]);
      }
    };

    ingestListing(cleanRoot, firstRes, true);
    queue.shift(); // remove cleanRoot

    // Fallback BFS: if recursive:true returned subdirectories without descending into them, walk them manually!
    if (returnedDirs.length && !sawNestedPath) {
      for (const [base, d] of returnedDirs) pushCandidateDir(base, d);
      while (queue.length && visitedDirs.size < MAX_DIRS) {
        const cur = queue.shift();
        const key = cur.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
        if (visitedDirs.has(key)) continue;
        visitedDirs.add(key);
        const r = await fb.file.list(cur).catch(() => null);
        if (!r || r.success === false) continue;
        const subDirs = [];
        if (Array.isArray(r.items)) {
          for (const it of r.items) {
            if (it?.isDirectory === true || it?.type === 'directory') subDirs.push(it);
            else pushCandidateFile(cur, it);
          }
        }
        if (Array.isArray(r.entries)) {
          for (const it of r.entries) {
            if (it?.isDirectory === true || it?.type === 'directory') subDirs.push(it);
            else pushCandidateFile(cur, it);
          }
        }
        if (Array.isArray(r.files)) {
          for (const f of r.files) pushCandidateFile(cur, f);
        }
        if (Array.isArray(r.directories)) {
          for (const d of r.directories) subDirs.push(d);
        }
        for (const sd of subDirs) pushCandidateDir(cur, sd);
      }
    }

    let files = Array.from(foundSet);

    // Smart CUE deduplication: if a folder contains a .cue sheet referencing a sibling disc image,
    // skip the duplicate raw image file so tracks aren't added twice!
    const cueFiles = files.filter((f) => /\.cue$/i.test(f));
    if (cueFiles.length && fb.file?.read) {
      const skipImages = new Set();
      for (const cuePath of cueFiles) {
        const dir = cuePath.replace(/[\\/][^\\/]+$/, '');
        const rd = await fb.file.read(cuePath).catch(() => null);
        if (rd && rd.success !== false && typeof rd.content === 'string') {
          const rx = /^\s*FILE\s+"([^"]+)"/gim;
          let m;
          while ((m = rx.exec(rd.content)) !== null) {
            const target = joinNativePath(dir, m[1]).replace(/\//g, '\\').toLowerCase();
            skipImages.add(target);
          }
        }
      }
      if (skipImages.size) {
        files = files.filter((f) => !skipImages.has(f.replace(/\//g, '\\').toLowerCase()));
      }
    }

    files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    return { ok: true, files };
  }

  async function addFolderToActivePlaylist() {
    if (!state.hostAvailable) {
      toast('请在 foobar2000 中点击「+ 目录」添加文件夹');
      return;
    }
    const res = await fb.dialog.openFolder({
      title: '选择要添加到当前播放列表的文件夹',
    }).catch((e) => ({ success: false, error: e?.message }));

    if (!res || res.canceled) return;
    if (res.success === false) {
      toast(`打开目录对话框失败：${res.error || '未知错误'}`);
      return;
    }
    // Official foo_ui_webview2 v2.3.0 returns `folderPath` (also keep legacy fallbacks)
    const dir = res.folderPath || res.path || res.folder || '';
    if (!dir) return;

    toast('正在扫描文件夹内的音视频文件…');
    const scan = await collectPlayableFilesInFolder(dir);
    if (!scan.ok) {
      toast(`扫描目录失败：${scan.error || '请检查目录权限'}`);
      return;
    }
    if (!scan.files.length) {
      toast('所选目录内未找到受支持的音频或视频文件');
      return;
    }

    // Never pass raw directory paths to playlist.addPaths/addPathsAsync (foo_ui_webview2 treats raw
    // directory strings as a single unplayable track entry!) — pass the expanded file paths instead.
    await addPathsToPlaylistWithFeedback(scan.files, true);
  }

  // --- 6. Library Explorer ---
  function mountLibrary(body) {
    body.innerHTML = `
      <div class="lib-nav">
        <button class="mini-btn" data-ltab="albums">专辑</button>
        <button class="mini-btn" data-ltab="artists">艺术家</button>
        <button class="mini-btn" data-ltab="folders">目录</button>
        <input class="glass-input lib-search" type="text" placeholder="搜索媒体库…" value="${escHtml(state.libSearch)}" />
      </div>
      <div class="lib-content"></div>
    `;
    body.querySelectorAll('[data-ltab]').forEach((b) => {
      b.addEventListener('click', () => {
        state.libTab = b.dataset.ltab;
        state.libDrillTracks = null;
        state.libFolderStack = [];
        loadLibraryView();
      });
    });
    const inp = body.querySelector('.lib-search');
    let timer = null;
    inp.addEventListener('input', () => {
      state.libSearch = inp.value;
      clearTimeout(timer);
      timer = setTimeout(() => {
        state.libDrillTracks = null;
        loadLibraryView();
      }, 260);
    });
    loadLibraryView();
  }

  async function loadLibraryView() {
    if (!state.hostAvailable) { renderLibraryView(); return; }
    const q = state.libSearch.trim();
    if (q) {
      const res = await fb.library.search(q, 120);
      state.libDrillTitle = `搜索：${q}`;
      state.libDrillTracks = res?.tracks || res?.items || [];
      renderLibraryView();
      return;
    }
    if (state.libTab === 'albums') {
      const res = await fb.library.getAlbums({ limit: 120, includeCover: false });
      state.libData = res?.albums || [];
    } else if (state.libTab === 'artists') {
      const res = await fb.library.getArtists(150);
      state.libData = res?.items || res?.artists || [];
    } else if (state.libTab === 'folders') {
      if (!state.libFolderStack.length) {
        const res = await fb.library.getRoots();
        state.libData = (res?.roots || []).map((r) => ({ isRoot: true, ...r }));
      } else {
        const top = state.libFolderStack[state.libFolderStack.length - 1];
        const res = await fb.library.browseTree({ rootId: top.rootId, pathId: top.pathId || '', includeFiles: true });
        state.libData = { directories: res?.directories || [], files: res?.files || [] };
      }
    }
    renderLibraryView();
  }

  function renderLibraryView() {
    forEachWidget('library', (body) => {
      body.querySelectorAll('[data-ltab]').forEach((b) => {
        b.style.background = b.dataset.ltab === state.libTab && !state.libSearch.trim() ? 'var(--active-bg)' : '';
      });
      const box = body.querySelector('.lib-content');
      if (!box) return;

      if (!state.hostAvailable) {
        box.innerHTML = '<div class="lyrics-empty"><div class="lyrics-empty-sub">在 foobar2000 中运行后将自动加载本地媒体库</div></div>';
        return;
      }

      if (Array.isArray(state.libDrillTracks)) {
        box.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:6px;flex-wrap:wrap;">
            <button class="mini-btn btn-lib-back">← 返回</button>
            <span style="font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:80px;">${escHtml(state.libDrillTitle)}</span>
            <button class="mini-btn accent-btn btn-lib-batch" title="批量修改此专辑标签与播放增益">批量改标签/增益</button>
            <button class="mini-btn btn-lib-playall">全部播放</button>
          </div>
          <div class="lib-drill-list"></div>
        `;
        box.querySelector('.btn-lib-back').addEventListener('click', () => {
          state.libDrillTracks = null; state.libSearch = ''; loadLibraryView();
        });
        box.querySelector('.btn-lib-batch').addEventListener('click', () => {
          window.TagTools?.openBatchEditor(state.libDrillTracks, { initialTab: 'tags', playlistIdx: null });
        });
        box.querySelector('.btn-lib-playall').addEventListener('click', () => {
          const paths = state.libDrillTracks.map((t) => t.path).filter(Boolean);
          if (paths.length) fb.playlist.replaceAllAndPlay({ playlist: state.activePlaylistIdx, paths, playIndex: 0 });
        });
        const dl = box.querySelector('.lib-drill-list');
        for (const tr of state.libDrillTracks) {
          const row = document.createElement('div');
          row.className = 'lib-row';
          row.innerHTML = `<span class="lib-row-name">${escHtml(tr.title || tr.path)}</span><span class="lib-row-count">${fmtTime(tr.duration)}</span>`;
          row.addEventListener('click', () => state.appearance.touchMode && tr.path && fb.player.playPath(tr.path));
          row.addEventListener('dblclick', () => !state.appearance.touchMode && tr.path && fb.player.playPath(tr.path));
          dl.appendChild(row);
        }
        return;
      }

      if (state.libTab === 'albums') {
        const albums = Array.isArray(state.libData) ? state.libData : [];
        if (!albums.length) {
          box.innerHTML = '<div class="lyrics-empty"><div class="lyrics-empty-sub">媒体库暂无专辑（请在 设置 → 媒体库 中添加音乐文件夹）</div></div>';
          return;
        }
        const grid = document.createElement('div');
        grid.className = 'album-grid';
        for (const al of albums) {
          const tile = document.createElement('div');
          tile.className = 'album-tile';
          tile.innerHTML = `
            <div class="album-tile-art">💿</div>
            <div class="album-tile-name">${escHtml(al.name || al.album || '未知专辑')}</div>
            <div class="album-tile-artist">${escHtml(al.artist || al.albumArtist || '')}</div>
          `;
          tile.addEventListener('click', async () => {
            const trRes = await fb.library.getAlbumTracks(al.name || al.album || '', al.albumArtist || al.artist || '', al.albumId ? { albumId: al.albumId } : undefined);
            state.libDrillTitle = al.name || al.album || '专辑';
            state.libDrillTracks = trRes?.tracks || trRes?.items || [];
            renderLibraryView();
          });
          if (al.samplePath || al.firstTrackPath) {
            fb.artwork.getFb2kUrlByPath(al.samplePath || al.firstTrackPath, 'front', { maxSize: 200 })
              .then((ar) => {
                if (ar?.available && ar.dataUrl) {
                  tile.querySelector('.album-tile-art').innerHTML = `<img loading="lazy" src="${ar.dataUrl}" alt="" />`;
                }
              }).catch(() => {});
          }
          grid.appendChild(tile);
        }
        box.innerHTML = '';
        box.appendChild(grid);
        return;
      }

      if (state.libTab === 'artists') {
        const artists = Array.isArray(state.libData) ? state.libData : [];
        box.innerHTML = '';
        for (const ar of artists) {
          const row = document.createElement('div');
          row.className = 'lib-row';
          row.innerHTML = `<span class="lib-row-name">${escHtml(ar.name || ar.artist)}</span><span class="lib-row-count">${ar.trackCount ?? ''} 首</span>`;
          row.addEventListener('click', async () => {
            const trRes = await fb.library.getArtistTracks(ar.name || ar.artist, 200);
            state.libDrillTitle = ar.name || ar.artist;
            state.libDrillTracks = trRes?.tracks || trRes?.items || [];
            renderLibraryView();
          });
          box.appendChild(row);
        }
        return;
      }

      if (state.libTab === 'folders') {
        box.innerHTML = '';
        if (state.libFolderStack.length) {
          const back = document.createElement('div');
          back.className = 'lib-row';
          back.innerHTML = '<span class="lib-row-name">← 返回上一级</span>';
          back.addEventListener('click', () => { state.libFolderStack.pop(); loadLibraryView(); });
          box.appendChild(back);
        }
        if (Array.isArray(state.libData)) {
          for (const rt of state.libData) {
            const row = document.createElement('div');
            row.className = 'lib-row';
            row.innerHTML = `<span class="lib-row-name">📁 ${escHtml(rt.displayName || rt.absolutePath)}</span><span class="lib-row-count">${rt.trackCount ?? ''}</span>`;
            row.addEventListener('click', () => { state.libFolderStack.push({ rootId: rt.id, pathId: '' }); loadLibraryView(); });
            box.appendChild(row);
          }
        } else if (state.libData) {
          const curRoot = state.libFolderStack[state.libFolderStack.length - 1]?.rootId;
          for (const dir of state.libData.directories || []) {
            const row = document.createElement('div');
            row.className = 'lib-row';
            row.innerHTML = `<span class="lib-row-name">📁 ${escHtml(dir.name)}</span><span class="lib-row-count">${dir.trackCount ?? ''}</span>`;
            row.addEventListener('click', () => { state.libFolderStack.push({ rootId: curRoot, pathId: dir.pathId || dir.name }); loadLibraryView(); });
            box.appendChild(row);
          }
          for (const f of state.libData.files || []) {
            const row = document.createElement('div');
            row.className = 'lib-row';
            row.innerHTML = `<span class="lib-row-name">🎵 ${escHtml(f.title || f.name || f.path)}</span><span class="lib-row-count">${fmtTime(f.duration)}</span>`;
            row.addEventListener('dblclick', () => f.path && fb.player.playPath(f.path));
            box.appendChild(row);
          }
        }
      }
    });
  }

  // --- 7. Track Info & Tagging Actions ---
  function mountTrackInfo(body) {
    body.innerHTML = `
      <div class="info-grid"></div>
      <div class="info-actions">
        <button class="mini-btn accent-btn btn-ti-props" title="手动编辑当前曲目的元数据标签与播放增益">手动编辑标签</button>
        <button class="mini-btn btn-ti-menu" title="呼出原生右键菜单 (MusicBrainz / Picard / 标签)">原生菜单 / 打标</button>
      </div>
    `;
    body.querySelector('.btn-ti-props').addEventListener('click', () => {
      if (!state.track) { toast('当前没有正在播放的曲目'); return; }
      window.TagTools?.openSingleTagEditor(state.track, state.playingPlaylistIdx);
    });
    body.querySelector('.btn-ti-menu').addEventListener('click', (e) => {
      if (state.hostAvailable && state.track) {
        fb.menu.showNativePopup({ mode: 'nowPlaying', x: e.screenX, y: e.screenY }).catch(() => {});
      }
    });
    updateTrackInfoWidgets();
  }

  function updateTrackInfoWidgets() {
    const t = state.track;
    forEachWidget('trackinfo', (body) => {
      const g = body.querySelector('.info-grid');
      if (!g) return;
      if (!t) {
        g.innerHTML = '<div class="lyrics-empty-sub" style="margin:auto;text-align:center;">暂无播放曲目</div>';
        return;
      }
      const bd = getTrackBitDepth(t);
      const rows = [
        ['编码格式', t.codec || '-'],
        ['采样率', fmtSampleRate(t.sampleRate) || '-'],
        ['采样位深', isDsdTrack(t) ? '1-bit DSD' : (bd > 0 ? `${bd}-bit` : '-')],
        ['比特率', t.bitrate ? `${t.bitrate} kbps` : '-'],
        ['声道', t.channels ? `${t.channels} ch` : '-'],
        ['文件大小', fmtSize(t.fileSize)],
        ['专辑艺术家', t.albumArtist || '-'],
        ['流派 / 年份', [t.genre, t.date].filter(Boolean).join(' · ') || '-'],
        ['音轨号', t.trackNumber ? `#${t.trackNumber}` : '-'],
      ];
      g.innerHTML = rows.map(([k, v]) => `<div class="info-kv"><span class="info-k">${k}</span><span class="info-v">${escHtml(v)}</span></div>`).join('');
    });
  }

  // --- 8. Playback Queue ---
  async function addTrackToQueue(track, index, source) {
    if (!track) return;
    if (!state.hostAvailable || !fb.queue) {
      state.queueItems.push({
        title: track.title || track.path?.split(/[\\/]/).pop() || '未知曲目',
        artist: track.artist || '',
        album: track.album || '',
        duration: track.duration || 0,
        path: track.path || '',
      });
      renderQueueWidgets();
      toast(`预览模式：已添加到播放队列「${track.title || '曲目'}」`);
      return;
    }

    let res = null;
    const plIdx = source === 'playlist'
      ? state.activePlaylistIdx
      : (source === 'cover' ? state.playingPlaylistIdx : -1);
    const trIdx = source === 'playlist'
      ? index
      : (source === 'cover' ? state.playingTrackIdx : -1);

    if (plIdx >= 0 && typeof trIdx === 'number' && trIdx >= 0 && fb.queue.add) {
      res = await fb.queue.add({ playlist: plIdx, track: trIdx }).catch((e) => ({ success: false, error: e?.message || String(e) }));
    }
    if ((!res || res.success === false) && track.path && fb.queue.addPaths) {
      const pathArg = (typeof track.subsong === 'number' && track.subsong > 0)
        ? `${track.path}|subsong:${track.subsong}`
        : track.path;
      res = await fb.queue.addPaths([pathArg]).catch((e) => ({ success: false, error: e?.message || String(e) }));
    }

    if (res && res.success !== false) {
      await refreshQueue();
      toast(`已添加到播放队列：${track.title || '曲目'}`);
    } else {
      toast(`添加到播放队列失败：${res?.error || '未知错误'}`);
    }
  }

  function mountQueue(body) {
    body.innerHTML = `
      <div class="queue-toolbar">
        <span class="q-count">0 首排队中</span>
        <div class="q-toolbar-actions">
          <button class="mini-btn btn-q-refresh" title="刷新播放队列">刷新</button>
          <button class="mini-btn btn-q-clear" title="清空全部排队曲目">清空队列</button>
        </div>
      </div>
      <div class="pl-list q-list"></div>
    `;
    body.querySelector('.btn-q-refresh').addEventListener('click', () => refreshQueue());
    body.querySelector('.btn-q-clear').addEventListener('click', async () => {
      if (state.hostAvailable && fb.queue?.clear) {
        const res = await fb.queue.clear().catch(() => null);
        if (res && res.success === false) {
          toast(`清空队列失败：${res.error || '未知错误'}`);
        } else {
          await refreshQueue();
          toast('已清空播放队列');
        }
      } else {
        state.queueItems = [];
        renderQueueWidgets();
      }
    });
    renderQueueWidgets();
    if (state.hostAvailable) refreshQueue();
  }

  async function refreshQueue() {
    if (!state.hostAvailable || !fb.queue?.get) return;
    try {
      const res = await fb.queue.get();
      if (res && res.success !== false) {
        state.queueItems = Array.isArray(res.items)
          ? res.items
          : (Array.isArray(res.tracks) ? res.tracks : (Array.isArray(res.queue) ? res.queue : []));
      }
    } catch {}
    renderQueueWidgets();
  }

  function renderQueueWidgets() {
    forEachWidget('queue', (body) => {
      const cnt = body.querySelector('.q-count');
      const list = body.querySelector('.q-list');
      const clearBtn = body.querySelector('.btn-q-clear');
      if (!cnt || !list) return;
      cnt.textContent = `${state.queueItems.length} 首排队中`;
      if (clearBtn) clearBtn.disabled = state.queueItems.length === 0;
      if (!state.queueItems.length) {
        list.innerHTML = '<div class="lyrics-empty"><div class="lyrics-empty-sub">队列为空，右键任意曲目可“添加到播放队列”</div></div>';
        return;
      }
      list.innerHTML = '';
      state.queueItems.forEach((it, i) => {
        const qIdx = typeof it.queueIndex === 'number' ? it.queueIndex : i;
        const row = document.createElement('div');
        row.className = 'track-row q-row';
        row.title = '双击立即播放此排队曲目';
        row.innerHTML = `
          <span class="track-idx">${i + 1}</span>
          <div class="track-main">
            <div class="track-name">${escHtml(it.title || it.path?.split(/[\\/]/).pop() || '未知曲目')}</div>
            <div class="track-sub">${escHtml([it.artist, it.album].filter(Boolean).join(' · ') || '无内嵌标签')}</div>
          </div>
          ${it.duration ? `<span class="track-dur">${fmtTime(it.duration)}</span>` : ''}
          <div class="q-row-actions">
            ${i > 0 ? '<button class="w-btn btn-q-top" title="移到队首（下一首播放）">↑</button>' : ''}
            <button class="w-btn btn-q-del" title="移出队列">×</button>
          </div>
        `;
        const playThis = async () => {
          if (state.hostAvailable && fb.queue?.playNow) {
            const res = await fb.queue.playNow(qIdx).catch(() => null);
            if (res && res.success === false) {
              toast(`播放队列曲目失败：${res.error || '未知错误'}`);
            } else {
              setTimeout(() => refreshQueue(), 120);
            }
          }
        };
        row.addEventListener('dblclick', (e) => {
          if (e.target.closest('button')) return;
          playThis();
        });
        row.addEventListener('click', (e) => {
          if (!state.appearance.touchMode || e.target.closest('button')) return;
          playThis();
        });
        row.querySelector('.btn-q-top')?.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (state.hostAvailable && fb.queue?.moveToTop) {
            await fb.queue.moveToTop(qIdx).catch(() => {});
            await refreshQueue();
          } else {
            const [moved] = state.queueItems.splice(i, 1);
            if (moved) state.queueItems.unshift(moved);
            renderQueueWidgets();
          }
        });
        row.querySelector('.btn-q-del').addEventListener('click', async (e) => {
          e.stopPropagation();
          if (state.hostAvailable && fb.queue?.remove) {
            await fb.queue.remove(qIdx).catch(() => {});
            await refreshQueue();
          } else {
            state.queueItems.splice(i, 1);
            renderQueueWidgets();
          }
        });
        list.appendChild(row);
      });
    });
  }

  // --- 9. Ambient Clock ---
  function mountClock(body) {
    body.innerHTML = `
      <div class="clock-wrap">
        <div class="clock-time">--:--</div>
        <div class="clock-date">----</div>
      </div>
    `;
    updateClockWidgets();
  }

  function updateClockWidgets(force = false) {
    if (!widgetCache.hasClock) return;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const key = `${now.getDate()}-${hh}:${mm}`;
    if (!force && key === lastClockKey) return;
    lastClockKey = key;
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const dateStr = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')} · ${days[now.getDay()]}`;
    forEachWidget('clock', (body) => {
      const t = body.querySelector('.clock-time');
      const d = body.querySelector('.clock-date');
      if (t) t.textContent = `${hh}:${mm}`;
      if (d) d.textContent = dateStr;
    });
  }

  // ==================== Track Sync & Frosted Cover Palette ====================
  async function onTrackChanged(trackOverride) {
    let track = trackOverride;
    if (!track && state.hostAvailable) {
      const res = await fb.player.getCurrentTrack();
      track = res?.found ? res.track : null;
    }
    state.track = track || null;
    state.duration = track?.duration || 0;
    state.waveform = null;
    state.waveformPath = track?.path || '';

    // Detect video file & resolve bit depth in parallel without stalling initial UI paint
    const vidSeq = ++state.video.seq;
    const quickVideo = !!(track?.path && VIDEO_EXT_RX.test(String(track.path).replace(/\|subsong:\d+$/, '')));
    state.video.active = quickVideo;
    state.video.showVideo = quickVideo;
    state.video.path = track?.path || '';
    state.video.info = null;

    updateCoverWidgets();
    updateTrackInfoWidgets();
    updateTransportWidgets();
    renderPlaylistTracks();

    if (track) {
      resolveTrackBitDepth(track).then(() => {
        if (state.track === track) {
          updateCoverWidgets();
          updateTrackInfoWidgets();
        }
      });

      detectVideoTrack(track).then(({ isVideo, info }) => {
        if (vidSeq !== state.video.seq || state.track !== track) return;
        const changed = (state.video.active !== isVideo) || (!!info && !state.video.info);
        state.video.active = isVideo;
        state.video.showVideo = isVideo;
        state.video.info = info;
        if (changed) renderAllLyrics();
      });
    } else {
      disposeVideoFollowers();
    }

    if (state.hostAvailable && track) {
      try {
        const art = await fb.artwork.getCurrent('front');
        state.coverDataUrl = (art?.available && art.dataUrl) ? art.dataUrl : '';
      } catch {
        state.coverDataUrl = '';
      }
      updateCoverWidgets();
      updateAmbientAlbumCover(state.coverDataUrl);
      await window.PaletteEngine.extractFromDataUrl(state.coverDataUrl);
      if ((state.appearance.themeMode || 'auto') === 'auto') {
        await applyAppearance();
      } else {
        updateVolumeSliderFill();
        drawAllWaveforms(true);
      }
      pushDesktopLyricsState();
      pushMiniFloatState();

      if (track.path && (!track.fileSize || track.fileSize < 90 * 1024 * 1024)) {
        fb.audio.generateFullWaveform(track.path, { resolution: 140, method: 'peak' })
          .then((wf) => {
            if (wf?.status === 'ready' && Array.isArray(wf.waveform) && state.track?.path === track.path) {
              state.waveform = wf.waveform;
              drawAllWaveforms();
            }
          }).catch(() => {});
      }
    } else {
      state.coverDataUrl = '';
      updateAmbientAlbumCover('');
      window.PaletteEngine.reset();
      if ((state.appearance.themeMode || 'auto') === 'auto') {
        await applyAppearance();
      } else {
        updateVolumeSliderFill();
      }
      pushMiniFloatState();
    }

    if (track && !quickVideo && window.TagTools?.autoFillMissingTagsFromFilename) {
      try {
        const autoRes = await window.TagTools.autoFillMissingTagsFromFilename(track, state.playingPlaylistIdx);
        if (autoRes?.updated && state.track === track) {
          updateCoverWidgets();
          updateTrackInfoWidgets();
          renderPlaylistTracks();
          pushDesktopLyricsState();
          pushMiniFloatState();
        }
      } catch {}
    }

    refreshLyricsForCurrentTrack(false);
  }

  // ==================== Widget Catalog & UI Module Modals ====================
  function renderWidgetCatalog() {
    const grid = document.getElementById('widget-catalog-grid');
    if (!grid || !layout) return;
    const counts = layout.getActiveTypes();
    grid.innerHTML = '';
    for (const meta of window.WIDGET_CATALOG) {
      const cnt = counts[meta.type] || 0;
      const card = document.createElement('div');
      card.className = 'cat-item';
      card.innerHTML = `
        <div class="cat-item-top">
          <span class="cat-item-name">${meta.icon} ${meta.title}</span>
          <span class="tech-badge">${cnt > 0 ? `已添加 ×${cnt}` : '未添加'}</span>
        </div>
        <div class="cat-item-desc">${meta.desc}</div>
        <button class="pill-btn primary" style="margin-top:4px;">+ 自动拆分添加</button>
      `;
      card.querySelector('button').addEventListener('click', () => {
        layout.addWidget(meta.type);
        closeModal('modal-widgets');
        toast(`已平铺添加：${meta.title}`);
      });
      grid.appendChild(card);
    }
  }

  async function openUiModulesModal() {
    const list = document.getElementById('ui-modules-list');
    list.innerHTML = '<div style="color:rgba(255,255,255,0.65);font-size:12px;">正在读取已安装的界面模块…</div>';
    openModal('modal-ui-modules');
    if (!state.hostAvailable || !fb.ui?.getModules) {
      list.innerHTML = '<div style="color:rgba(255,255,255,0.65);font-size:12px;">仅在 foobar2000 WebView2 宿主中可用。</div>';
      return;
    }
    const res = await fb.ui.getModules();
    const mods = res?.modules || [];
    list.innerHTML = '';
    for (const m of mods) {
      const row = document.createElement('div');
      row.className = 'mod-item';
      row.innerHTML = `
        <div>
          <div style="font-weight:600;font-size:13px;">${escHtml(m.name)}</div>
          <div style="font-size:11px;color:rgba(255,255,255,0.5);">${m.current ? '当前正在使用' : m.guid}</div>
        </div>
        <button class="pill-btn ${m.current ? '' : 'primary'}" ${m.current ? 'disabled' : ''}>${m.current ? '当前' : '切换并重启'}</button>
      `;
      if (!m.current) {
        row.querySelector('button').addEventListener('click', () => fb.ui.setModule(m.guid));
      }
      list.appendChild(row);
    }
  }

  // ==================== Titlebar & Global Bindings ====================
  function bindTitlebar() {
    const drag = document.getElementById('tb-drag-region');
    drag.addEventListener('pointerdown', (e) => {
      if (e.button === 0 && e.pointerType !== 'touch' && state.hostAvailable) fb.ui.startDrag();
    });
    drag.addEventListener('dblclick', () => state.hostAvailable && fb.ui.toggleMaximize());

    document.getElementById('win-min').addEventListener('click', () => state.hostAvailable && fb.ui.minimize());
    document.getElementById('win-max').addEventListener('click', () => state.hostAvailable && fb.ui.toggleMaximize());
    document.getElementById('win-close').addEventListener('click', () => state.hostAvailable && fb.ui.close());

    document.getElementById('btn-prefs').addEventListener('click', () => {
      if (window.SettingsHub) window.SettingsHub.open('output');
      else openFb2kPreferences();
    });

    document.getElementById('btn-add-widget').addEventListener('click', () => {
      layout.pendingSplitTargetId = null;
      renderWidgetCatalog();
      openModal('modal-widgets');
    });
    document.getElementById('btn-presets').addEventListener('click', () => openModal('modal-presets'));

    const toggleEdit = (force) => {
      const next = typeof force === 'boolean' ? force : !layout.editMode;
      layout.setEditMode(next);
      document.getElementById('btn-edit-mode').classList.toggle('active', next);
      document.getElementById('edit-mode-label').textContent = next ? '完成' : '编辑';
      document.getElementById('edit-banner').classList.toggle('hidden', !next);
    };
    const dlBtn = document.getElementById('btn-desktop-lyrics');
    if (dlBtn) {
      dlBtn.addEventListener('click', () => toggleDesktopLyrics());
      dlBtn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (state.desktopLyricsWindowId && state.desktopLyricsLocked) unlockDesktopLyrics();
      });
    }
    document.getElementById('btn-mini-float')?.addEventListener('click', () => toggleMiniFloat());
    document.getElementById('btn-immersive')?.addEventListener('click', () => setImmersiveMode(!state.immersiveMode));
    document.getElementById('btn-fullscreen')?.addEventListener('click', () => toggleTrueFullscreen());

    document.getElementById('btn-edit-mode').addEventListener('click', () => toggleEdit());
    document.getElementById('btn-touch-mode').addEventListener('click', () => {
      userTouchedModePref = true;
      state.appearance.touchMode = !state.appearance.touchMode;
      saveAppearance();
      applyAppearance();
      toast(state.appearance.touchMode
        ? '已开启触控适配：单击列表播歌 · 放大按钮与进度条 · 支持长按菜单'
        : '已切回桌面键鼠模式');
    });
    // Auto-enable touch mode once if genuine touch pointer detected & user hasn't manually overridden
    window.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' && !userTouchedModePref && !state.appearance.touchMode) {
        state.appearance.touchMode = true;
        applyAppearance();
      }
    }, { passive: true });
    document.getElementById('btn-banner-done').addEventListener('click', () => toggleEdit(false));
    document.getElementById('btn-banner-add').addEventListener('click', () => {
      layout.pendingSplitTargetId = null;
      renderWidgetCatalog();
      openModal('modal-widgets');
    });

    const themeOrder = ['auto', 'dark', 'light'];
    const themeNames = { auto: '随封面自动明暗', dark: '深色模式', light: '浅色模式' };
    document.getElementById('btn-backdrop').addEventListener('click', () => {
      const idx = (themeOrder.indexOf(state.appearance.themeMode || 'auto') + 1) % themeOrder.length;
      state.appearance.themeMode = themeOrder[idx];
      saveAppearance();
      applyAppearance();
      toast(`主题模式：${themeNames[state.appearance.themeMode]}`);
    });

    document.getElementById('btn-ontop').addEventListener('click', async (e) => {
      if (!state.hostAvailable) return;
      const r = await fb.ui.toggleAlwaysOnTop();
      state.alwaysOnTop = !!(r?.alwaysOnTop ?? !state.alwaysOnTop);
      e.currentTarget.classList.toggle('active', state.alwaysOnTop);
      toast(state.alwaysOnTop ? '已开启窗口置顶' : '已取消窗口置顶');
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => { if (e.target === bg) bg.classList.add('hidden'); });
    });

    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        layout.applyPreset(btn.dataset.preset);
        closeModal('modal-presets');
        toast(`已应用平铺预设：${btn.querySelector('strong').textContent}`);
      });
    });

    document.getElementById('sel-theme-mode').addEventListener('change', (e) => {
      state.appearance.themeMode = e.target.value; saveAppearance(); applyAppearance();
    });
    document.getElementById('sel-backdrop').addEventListener('change', (e) => {
      state.appearance.backdrop = e.target.value; saveAppearance(); applyAppearance();
    });
    document.getElementById('rng-bg-bright').addEventListener('input', (e) => {
      const val = Number(e.target.value);
      if (state.resolvedTheme === 'light') state.appearance.bgBrightnessLight = val;
      else state.appearance.bgBrightnessDark = val;
      saveAppearance();
      applyAppearance();
    });
    document.getElementById('sel-bg-spectrum').addEventListener('change', (e) => {
      state.appearance.bgSpectrum = e.target.value; saveAppearance(); applyAppearance();
    });
    document.getElementById('rng-spec-alpha').addEventListener('input', (e) => {
      state.appearance.bgSpecAlpha = Number(e.target.value); saveAppearance(); applyAppearance();
    });
    document.getElementById('rng-spec-blur').addEventListener('input', (e) => {
      state.appearance.bgSpecBlur = Number(e.target.value); saveAppearance(); applyAppearance();
    });
    document.getElementById('rng-alpha').addEventListener('input', (e) => {
      state.appearance.alpha = Number(e.target.value); saveAppearance(); applyAppearance();
    });
    document.getElementById('rng-float-opacity')?.addEventListener('input', (e) => {
      state.appearance.miniFloatOpacity = Number(e.target.value);
      saveAppearance();
      applyAppearance();
      if (state.hostAvailable && state.miniFloatWindowId && fb.ui?.broadcast) {
        fb.ui.broadcast({ type: 'gc:miniFloatOpacity', opacity: state.appearance.miniFloatOpacity }).catch(() => {});
      }
    });
    document.getElementById('rng-bg-blur').addEventListener('input', (e) => {
      state.appearance.bgBlur = Number(e.target.value); saveAppearance(); applyAppearance();
    });
    document.getElementById('chk-card-blur').addEventListener('change', (e) => {
      state.appearance.cardBlur = e.target.checked; saveAppearance(); applyAppearance();
    });
    document.getElementById('chk-touch-mode').addEventListener('change', (e) => {
      userTouchedModePref = true;
      state.appearance.touchMode = e.target.checked; saveAppearance(); applyAppearance();
    });
    document.getElementById('chk-strict-lyrics').addEventListener('change', (e) => {
      state.appearance.strictLyrics = e.target.checked; saveAppearance(); refreshLyricsForCurrentTrack(false);
    });

    document.getElementById('btn-switch-ui').addEventListener('click', () => {
      closeModal('modal-presets');
      openUiModulesModal();
    });
    document.getElementById('btn-reset-layout').addEventListener('click', () => {
      layout.resetDefault();
      closeModal('modal-presets');
      toast('已重置为默认平铺布局');
    });

    document.getElementById('btn-lrc-do-search').addEventListener('click', () => runManualLyricSearch({ eslyricMode: true }));
    document.getElementById('inp-lrc-title').addEventListener('keydown', (e) => e.key === 'Enter' && runManualLyricSearch({ eslyricMode: true }));
    document.getElementById('inp-lrc-artist').addEventListener('keydown', (e) => e.key === 'Enter' && runManualLyricSearch({ eslyricMode: true }));

    // Playlist Context Menu & Action Modal handlers
    document.querySelectorAll('#pl-context-menu [data-pl-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openPlaylistActionModal(btn.dataset.plAct, state.ctxTargetPlaylist);
      });
    });
    // Single-Track Context Menu handlers
    document.querySelectorAll('#track-context-menu [data-tr-act]').forEach((btn) => {
      btn.addEventListener('click', () => handleTrackContextAction(btn.dataset.trAct));
    });
    document.getElementById('btn-pl-action-ok').addEventListener('click', submitPlaylistActionModal);
    document.getElementById('inp-pl-action-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitPlaylistActionModal();
    });
    document.addEventListener('pointerdown', (e) => {
      const plMenu = document.getElementById('pl-context-menu');
      if (plMenu && !plMenu.classList.contains('hidden') && !e.target.closest('#pl-context-menu')) {
        hidePlaylistContextMenu();
      }
      const trMenu = document.getElementById('track-context-menu');
      if (trMenu && !trMenu.classList.contains('hidden') && !e.target.closest('#track-context-menu')) {
        hideTrackContextMenu();
      }
    });

    // When user returns from ESLyric search window, auto-check if new lyric was saved;
    // also keep floating popups (desktop lyrics & mini-float) strictly above main window!
    window.addEventListener('focus', () => {
      if (state.hostAvailable && state.track && state.lyrics.status !== 'loaded') {
        refreshLyricsForCurrentTrack(true);
      }
      broadcastReassertTopmost();
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'F11') {
        e.preventDefault();
        toggleTrueFullscreen();
        return;
      }
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.code === 'Space') {
        e.preventDefault();
        handleTransportToggle();
      } else if (e.key === 'Escape') {
        if (state.video.pseudoFullscreen) {
          exitPseudoVideoFullscreen();
          updateVideoWidgetsHud();
          return;
        }
        const openModals = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)'));
        const plMenuOpen = !document.getElementById('pl-context-menu')?.classList.contains('hidden');
        const trMenuOpen = !document.getElementById('track-context-menu')?.classList.contains('hidden');
        if (openModals.length || plMenuOpen || trMenuOpen || state.playlistPickerOpen || state.batchMode || layout.editMode) {
          hidePlaylistContextMenu();
          hideTrackContextMenu();
          openModals.forEach((m) => m.classList.add('hidden'));
          if (state.playlistPickerOpen) { state.playlistPickerOpen = false; renderPlaylistTabs(); }
          if (state.batchMode) exitBatchMode();
          if (layout.editMode) toggleEdit(false);
          return;
        }
        if (state.trueFullscreen) {
          e.preventDefault();
          setTrueFullscreen(false);
          toast('已退出真全屏（按 F11 可重新进入）', 1300);
        }
      }
    });

    document.addEventListener('fullscreenchange', () => {
      if (!state.hostAvailable) {
        state.trueFullscreen = !!document.fullscreenElement;
        updateFullscreenButtons();
      }
    });

    bindImmersiveUI();
    bindTouchDragScroll();
  }

  // ==================== Mobile-Style Swipe-to-Scroll with Momentum Inertia ====================
  // Essential for phone streaming (Moonlight / Parsec / Steam Link / RDP) where finger swipes
  // arrive as mouse left-drag events rather than native Windows touch scroll gestures!
  function bindTouchDragScroll() {
    const SCROLL_SELECTOR = '.pl-list, .pl-picker-list, .lyrics-scroller, .lib-content, .info-grid, .catalog-grid, .lrc-results-list, .modules-list, .te-scroll-body, .be-scroll-body, .sh-content, .sh-device-list, .sh-dsp-list';
    let inertiaRaf = null;

    const stopInertia = () => {
      if (inertiaRaf !== null) {
        cancelAnimationFrame(inertiaRaf);
        inertiaRaf = null;
      }
    };

    // Capture-phase click suppressor so releasing a swipe NEVER triggers song playback or lyric seek!
    document.addEventListener('click', (e) => {
      if (performance.now() < suppressClickUntil) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    }, true);

    // Pause lyric auto-scroll briefly when user scrolls lyrics with wheel/touch too
    document.addEventListener('wheel', (e) => {
      if (e.target.closest?.('.lyrics-scroller')) {
        userLyricScrollUntil = performance.now() + 3500;
      }
    }, { passive: true });

    document.addEventListener('pointerdown', (e) => {
      if (!state.appearance.touchMode) return;
      if (e.button !== 0) return;
      // Native touchscreens already get hardware pan-y; streaming sends mouse/pen pointer events
      if (e.pointerType === 'touch') {
        if (e.target.closest?.('.lyrics-scroller')) userLyricScrollUntil = performance.now() + 3500;
        return;
      }
      if (e.target.closest('input, textarea, select, button:not(.pl-tab), .waveform-seek, .bsp-splitter, .widget-header, .vol-slider')) {
        return;
      }

      const scroller = e.target.closest(SCROLL_SELECTOR);
      if (!scroller) return;

      const horizontal = scroller.classList.contains('pl-tabs');
      const canScroll = horizontal
        ? (scroller.scrollWidth > scroller.clientWidth + 2)
        : (scroller.scrollHeight > scroller.clientHeight + 2);
      if (!canScroll) return;

      stopInertia();
      const pid = e.pointerId;
      const startPos = horizontal ? e.clientX : e.clientY;
      const startScroll = horizontal ? scroller.scrollLeft : scroller.scrollTop;
      const prevBehavior = scroller.style.scrollBehavior;
      let lastPos = startPos;
      let lastTime = performance.now();
      let velocity = 0; // px / ms (positive means scrolling forward/down)
      let dragging = false;

      const onMove = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        const curPos = horizontal ? ev.clientX : ev.clientY;
        const delta = curPos - startPos;
        if (!dragging) {
          if (Math.abs(delta) < 7) return;
          dragging = true;
          scroller.style.scrollBehavior = 'auto';
          document.body.classList.add('drag-scrolling');
        }
        ev.preventDefault();
        const now = performance.now();
        const dt = Math.max(1, now - lastTime);
        const instV = (lastPos - curPos) / dt; // inverted: finger up -> scrollTop increases
        velocity = velocity * 0.45 + instV * 0.55;
        lastPos = curPos;
        lastTime = now;

        if (horizontal) scroller.scrollLeft = startScroll - delta;
        else scroller.scrollTop = startScroll - delta;

        if (scroller.classList.contains('lyrics-scroller')) {
          userLyricScrollUntil = now + 3500;
        }
      };

      const finish = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        document.body.classList.remove('drag-scrolling');

        if (!dragging) return;
        suppressClickUntil = performance.now() + 340;

        // Discard stale velocity if finger paused before lifting
        if (performance.now() - lastTime > 85) velocity = 0;

        if (Math.abs(velocity) > 0.12) {
          let prevT = performance.now();
          const step = (now) => {
            const dt = Math.min(40, Math.max(4, now - prevT));
            prevT = now;
            const movePx = velocity * dt;
            const before = horizontal ? scroller.scrollLeft : scroller.scrollTop;
            if (horizontal) scroller.scrollLeft += movePx;
            else scroller.scrollTop += movePx;
            const after = horizontal ? scroller.scrollLeft : scroller.scrollTop;

            if (scroller.classList.contains('lyrics-scroller')) {
              userLyricScrollUntil = now + 3500;
            }
            velocity *= Math.pow(0.935, dt / 16.67);
            if (Math.abs(velocity) > 0.035 && Math.abs(after - before) > 0.1) {
              inertiaRaf = requestAnimationFrame(step);
            } else {
              inertiaRaf = null;
              scroller.style.scrollBehavior = prevBehavior;
            }
          };
          inertiaRaf = requestAnimationFrame(step);
        } else {
          scroller.style.scrollBehavior = prevBehavior;
        }
      };

      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
  }

  // ==================== Smart Low-CPU Render Loop & Spectrum Subscription ====================
  function syncSpectrumSubscription() {
    if (!state.hostAvailable || !window.fb?.audio?.subscribeSpectrum) return;
    const needSpec = (state.appearance.bgSpectrum !== 'off')
      || (!state.immersiveMode && widgetCache.spectrumCanvases.length > 0)
      || (state.vinylMode && (state.immersiveMode || widgetCache.vinylCanvases.length > 0));
    if (needSpec && !state.spectrumUnsub) {
      try {
        state.spectrumUnsub = fb.audio.subscribeSpectrum((frame) => {
          const arr = frame?.spectrum;
          if (!Array.isArray(arr) || !arr.length) return;
          const n = state.spectrumTarget.length;
          for (let i = 0; i < n; i++) {
            const srcIdx = Math.min(arr.length - 1, Math.floor((i / n) * arr.length));
            state.spectrumTarget[i] = Math.max(0, Math.min(1, arr[srcIdx]));
          }
          // Let VSync requestAnimationFrame drive smooth 60/120/144+ FPS rendering; only fallback-draw if RAF throttled while unfocused
          const now = performance.now();
          if (!document.hidden && now - lastSpecDraw >= 24) {
            drawAllSpectrums(now);
          }
          wakeRenderLoop();
        }, { bands: 64, fps: 60, backgroundThrottle: false });
      } catch (e) {
        console.warn('Spectrum subscribe failed:', e);
      }
    } else if (!needSpec && state.spectrumUnsub) {
      try { state.spectrumUnsub(); } catch {}
      state.spectrumUnsub = null;
      state.spectrumData.fill(0);
      state.spectrumTarget.fill(0);
      state.spectrumPeaks.fill(0);
      if (bgSpectrumCanvasEl) {
        const ctx = bgSpectrumCanvasEl.getContext('2d');
        ctx && ctx.clearRect(0, 0, bgSpectrumCanvasEl.width, bgSpectrumCanvasEl.height);
      }
      clearVinylSpectrumCanvases();
    }
  }

  function renderFrame(now) {
    rafId = null;
    if (document.hidden) return;
    const playing = state.playbackState === 'playing';
    if (playing && state.duration > 0) {
      const dt = (now - lastPosTick) / 1000;
      if (dt > 0 && dt < 1.5) {
        state.position = Math.min(state.duration, state.position + dt);
        updateSeekTimes(false);
        drawAllWaveforms(false);
        syncLyricHighlight(false);
        updateVideoWidgetsHud();
      }
    }
    lastPosTick = now;
    const specActive = drawAllSpectrums(now);

    // Sleep completely (0% CPU!) when paused/stopped and spectrum has finished decaying
    if (playing || specActive) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  function wakeRenderLoop() {
    if (rafId !== null || document.hidden) return;
    lastPosTick = performance.now();
    rafId = requestAnimationFrame(renderFrame);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastPosTick = performance.now();
      lastSpecDraw = performance.now();
      drawAllWaveforms(true);
      wakeRenderLoop();
      broadcastReassertTopmost();
      // Resync live track/state from foobar2000 after waking from minimized/suspended state
      if (state.hostAvailable && window.fb?.player) {
        Promise.all([
          fb.player.getState().catch(() => null),
          fb.player.getCurrentTrack().catch(() => null),
          fb.player.getPosition().catch(() => null),
          fb.player.getVolume().catch(() => null),
          fb.player.getOrder().catch(() => null),
          fb.player.getCurrentTrackIndex(false).catch(() => null),
        ]).then(([st, trRes, pos, vol, ord, curIdx]) => {
          if (st?.state) state.playbackState = st.state;
          if (pos?.success) {
            state.position = pos.position || 0;
            state.duration = pos.duration || state.duration;
            lastPosTick = performance.now();
          }
          if (vol && typeof vol.volume === 'number') {
            state.volume = Math.round(vol.volume);
            state.muted = !!(vol.muted || vol.isMuted);
          }
          if (ord && typeof ord.order === 'number') state.orderIndex = ord.order;
          if (curIdx?.found) {
            state.playingPlaylistIdx = curIdx.playlist ?? state.playingPlaylistIdx;
            state.playingTrackIdx = curIdx.index ?? state.playingTrackIdx;
          }
          const fresh = trRes?.found ? trRes.track : null;
          const prevKey = canonicalTrackKey(state.track);
          const nextKey = canonicalTrackKey(fresh);
          if (prevKey !== nextKey) {
            onTrackChanged(fresh);
          } else {
            updateTransportWidgets();
            updateCoverWidgets();
            syncLyricHighlight(true);
          }
        }).catch(() => {});
      }
    } else if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  async function initHostBridge() {
    state.hostAvailable = !!(window.fb && typeof fb.isAvailable === 'function' && fb.isAvailable());
    if (!state.hostAvailable) {
      toast('预览模式（在 foobar2000 中加载将接入真实播放器数据）', 3000);
      return;
    }

    try { await fb.ready(); } catch {}
    await window.FavoritesStore?.init(true);
    await window.LyricsEngine?.hydrateSavedLyricOffsets?.();
    if (!loadLyricFontSizeLocal() && fb.config?.get) {
      const cfg = await fb.config.get(LYRIC_FONT_SIZE_KEY).catch(() => null);
      if (cfg?.found && typeof cfg.value === 'number') {
        state.lyricFontSize = clampLyricFontSize(cfg.value);
        try { localStorage.setItem(LYRIC_FONT_SIZE_KEY, String(state.lyricFontSize)); } catch {}
        renderAllLyrics();
      }
    }
    if (!loadSessionModeLocal() && fb.config?.get) {
      const sm = await fb.config.get(SESSION_MODE_KEY).catch(() => null);
      if (sm?.found && sm.value && typeof sm.value === 'object') {
        if (typeof sm.value.vinylMode === 'boolean') {
          setVinylMode(sm.value.vinylMode, { persist: false });
        }
        if (sm.value.immersiveMode) {
          await setImmersiveMode(true, { enterFullscreenOnOpen: false, persist: false });
        }
        try {
          localStorage.setItem(SESSION_MODE_KEY, JSON.stringify({
            immersiveMode: !!state.immersiveMode,
            vinylMode: !!state.vinylMode,
          }));
        } catch {}
      }
    }
    await applyAppearance();
    discoverEslyricCommands();

    const [st, tr, pos, vol, ord, sac, curIdx, fsInfo, winInfo] = await Promise.all([
      fb.player.getState().catch(() => null),
      fb.player.getCurrentTrack().catch(() => null),
      fb.player.getPosition().catch(() => null),
      fb.player.getVolume().catch(() => null),
      fb.player.getOrder().catch(() => null),
      fb.player.getStopAfterCurrent().catch(() => null),
      fb.player.getCurrentTrackIndex(false).catch(() => null),
      fb.ui?.isFullscreen?.().catch(() => null),
      fb.ui?.getAllWindows?.().catch(() => null),
    ]);

    if (fsInfo && (typeof fsInfo.fullscreen === 'boolean' || typeof fsInfo.isFullscreen === 'boolean')) {
      state.trueFullscreen = !!(fsInfo.fullscreen || fsInfo.isFullscreen);
      updateFullscreenButtons();
    }
    if (Array.isArray(winInfo?.windows)) {
      const existingFloat = winInfo.windows.find((w) => !w.isMain && String(w.url || '').includes('mini-float.html'));
      if (existingFloat?.windowId) {
        state.miniFloatWindowId = existingFloat.windowId;
        updateMiniFloatButtons();
      }
    }

    if (st?.state) state.playbackState = st.state;
    if (pos?.success) {
      state.position = pos.position || 0;
      state.duration = pos.duration || state.duration;
      lastPosTick = performance.now();
    }
    if (vol && typeof vol.volume === 'number') {
      state.volume = Math.round(vol.volume);
      state.muted = !!(vol.muted || vol.isMuted);
    }
    if (ord && typeof ord.order === 'number') state.orderIndex = ord.order;
    if (sac && typeof sac.enabled === 'boolean') state.stopAfterCurrent = sac.enabled;
    if (curIdx?.found) {
      state.playingPlaylistIdx = curIdx.playlist ?? -1;
      state.playingTrackIdx = curIdx.index ?? -1;
    }

    await Promise.all([
      onTrackChanged(tr?.found ? tr.track : null),
      refreshPlaylists(),
      refreshQueue(),
    ]);
    setTimeout(() => ensureAndSyncAllSongsPlaylist({ silent: true }), 250);

    syncSpectrumSubscription();
    wakeRenderLoop();

    fb.on('playback:stateChanged', (d) => {
      if (!d) return;
      state.playbackState = d.state || state.playbackState;
      if (typeof d.position === 'number') { state.position = d.position; lastPosTick = performance.now(); }
      if (typeof d.duration === 'number' && d.duration > 0) state.duration = d.duration;
      updateTransportWidgets();
      updateCoverWidgets();
      updateVideoWidgetsHud();
      drawAllWaveforms(true);
      pushDesktopLyricsState();
      wakeRenderLoop();
    });

    fb.on('playback:trackChanged', (d) => {
      state.position = 0;
      lastPosTick = performance.now();
      const incomingTrack = d?.track || (d?.title || d?.path ? d : null);
      if (typeof d?.playlist === 'number') state.playingPlaylistIdx = d.playlist;
      if (typeof d?.index === 'number') state.playingTrackIdx = d.index;
      // Keep playingPlaylistIdx accurate from foobar2000 (playback:trackChanged omits playlist on real host)
      fb.player?.getCurrentTrackIndex?.(false).then((ci) => {
        if (ci?.found) {
          state.playingPlaylistIdx = ci.playlist ?? state.playingPlaylistIdx;
          state.playingTrackIdx = ci.index ?? state.playingTrackIdx;
        }
      }).catch(() => {});
      onTrackChanged(incomingTrack);
      refreshQueue();
      wakeRenderLoop();
    });

    fb.on('playback:time', (d) => {
      if (typeof d?.position === 'number') { state.position = d.position; lastPosTick = performance.now(); }
    });

    fb.on('playback:seeked', (d) => {
      if (typeof d?.position === 'number') {
        state.position = d.position;
        lastPosTick = performance.now();
        updateSeekTimes(true);
        drawAllWaveforms(true);
        syncLyricHighlight(true);
        pushDesktopLyricsState();
        pushMiniFloatState();
      }
    });

    fb.on('window:message', (ev) => {
      const msg = ev?.message;
      if (!msg) return;
      if (msg.type === 'gc:requestLyricsSync') {
        pushDesktopLyricsState();
      } else if (msg.type === 'gc:desktopLyricsLock') {
        state.desktopLyricsLocked = !!msg.locked;
        updateDesktopLyricsButtons();
      } else if (msg.type === 'gc:requestMiniFloatSync') {
        pushMiniFloatState();
      } else if (msg.type === 'gc:focusMainWindow') {
        fb.ui?.restore?.().catch(() => {});
        fb.ui?.focus?.().catch(() => {});
      } else if (msg.type === 'gc:favoritesChanged') {
        window.FavoritesStore?.reloadFromStorage?.();
      } else if (msg.type === 'gc:toggleCurrentHeart') {
        if (state.track) window.FavoritesStore?.toggle(state.track);
      }
    });

    fb.on('window:popupClosed', (ev) => {
      if (ev?.windowId && ev.windowId === state.desktopLyricsWindowId) {
        state.desktopLyricsWindowId = null;
        state.desktopLyricsLocked = false;
        updateDesktopLyricsButtons();
      }
      if (ev?.windowId && ev.windowId === state.miniFloatWindowId) {
        state.miniFloatWindowId = null;
        updateMiniFloatButtons();
      }
    });

    fb.on('playback:volumeChanged', (d) => {
      if (!d) return;
      if (typeof d.volume === 'number') state.volume = Math.round(d.volume);
      state.muted = !!(d.muted || d.isMuted);
      updateTransportWidgets();
    });

    fb.on('playback:orderChanged', (d) => {
      if (typeof d?.order === 'number') {
        state.orderIndex = d.order;
        updateTransportWidgets();
        persistFavModeSnapshot();
      }
    });

    fb.on('playback:stopAfterCurrentChanged', (d) => {
      state.stopAfterCurrent = !!d?.enabled;
      updateTransportWidgets();
    });

    fb.on('playback:queueChanged', () => refreshQueue());

    fb.on('audio:fullWaveformReady', (d) => {
      if (d?.waveform && state.track && (!d.path || d.path === state.track.path)) {
        state.waveform = d.waveform;
        drawAllWaveforms(true);
      }
    });

    for (const ev of ['playlist:activated', 'playlist:itemsAdded', 'playlist:itemsRemoved', 'playlist:itemsReplaced', 'playlist:created', 'playlist:removed', 'playlist:renamed']) {
      fb.on(ev, (evData) => {
        const srcIdx = typeof evData?.playlist === 'number'
          ? evData.playlist
          : (typeof evData?.playlistIndex === 'number' ? evData.playlistIndex : null);
        // Ignore internal [Foomini 红心] activation & self-mutations so UI never flickers and 所有单曲 never rescans
        if (ev === 'playlist:activated' && Date.now() < favBackendActiveSwitchUntil) {
          return;
        }
        if (srcIdx !== null && srcIdx === favPlaybackPlaylistIdx && Date.now() < favPlaybackSelfMutatingUntil) {
          return;
        }
        refreshPlaylists();
        if (ev !== 'playlist:activated' && ev !== 'playlist:renamed' && (srcIdx === null || srcIdx !== favPlaybackPlaylistIdx)) {
          scheduleAllSongsSync(700, srcIdx);
        }
      });
    }
  }

  // ==================== Bootstrap ====================
  document.addEventListener('DOMContentLoaded', () => {
    bgSpectrumCanvasEl = document.getElementById('bg-spectrum-canvas');
    observeCanvas(bgSpectrumCanvasEl);

    const rootEl = document.getElementById('tiling-root');
    layout = new window.LayoutManager(rootEl, {
      onMount(item, body) {
        switch (item.type) {
          case 'cover': mountCover(body); break;
          case 'transport': mountTransport(body); break;
          case 'lyrics': mountLyrics(body); break;
          case 'spectrum': mountSpectrum(body); break;
          case 'playlist': mountPlaylist(body); break;
          case 'library': mountLibrary(body); break;
          case 'trackinfo': mountTrackInfo(body); break;
          case 'queue': mountQueue(body); break;
          case 'clock': mountClock(body); break;
        }
      },
      onResize() {
        drawAllWaveforms(true);
        drawAllSpectrums();
        syncLyricHighlight(true);
      },
      onRequestAdd(targetLeafId) {
        layout.pendingSplitTargetId = targetLeafId;
        renderWidgetCatalog();
        openModal('modal-widgets');
      },
      onLayoutChanged() {
        pruneDisconnectedVideoFollowers();
        rebuildWidgetCache();
        renderWidgetCatalog();
      },
    });

    window.FavoritesStore?.init(false);
    window.FavoritesStore?.onChange(() => {
      updateCoverWidgets();
      renderPlaylistTracks();
      favPlaybackDirty = true;
      if (state.playlistFavOnly && state.hostAvailable) {
        syncFavPlaybackPlaylist({ silent: true, force: true }).then(() => pushMiniFloatState()).catch(() => {});
      }
    });

    window.TagTools?.init({
      getHostAvailable: () => state.hostAvailable,
      getActivePlaylistIdx: () => state.activePlaylistIdx,
      getPlaylistTracks: () => state.playlistTracks,
      getPlaybackSnapshot: () => ({
        state: state.playbackState,
        position: state.position,
        track: state.track,
        playingPlaylistIdx: state.playingPlaylistIdx,
        playingTrackIdx: state.playingTrackIdx,
      }),
      refreshAfterWrite: async () => {
        if (state.hostAvailable) {
          const trRes = await fb.player.getCurrentTrack().catch(() => null);
          if (trRes?.found && trRes.track) state.track = trRes.track;
          await loadActivePlaylistTracks();
        } else {
          renderPlaylistTracks();
        }
        updateCoverWidgets();
        updateTrackInfoWidgets();
      },
      onBatchDeleted: async (tracks, indices) => {
        if (!state.hostAvailable) {
          const idxSet = new Set(indices);
          state.playlistTracks = state.playlistTracks
            .filter((t, i) => !idxSet.has(t.index ?? i))
            .map((t, newIdx) => ({ ...t, index: newIdx }));
        }
        exitBatchMode();
        if (state.hostAvailable) await refreshPlaylists();
      },
      toast,
      openModal,
      closeModal,
      fmtTime,
      fmtSize,
      fmtSampleRate,
      escHtml,
    });

    window.SettingsHub?.init({
      getHostAvailable: () => state.hostAvailable,
      getCurrentTrack: () => state.track,
      openNativePreferences: openFb2kPreferences,
      getDisplayState: () => ({
        miniFloatOpen: !!state.miniFloatWindowId,
        miniFloatOpacity: state.appearance.miniFloatOpacity ?? 88,
        immersiveMode: !!state.immersiveMode,
        trueFullscreen: !!state.trueFullscreen,
      }),
      setMiniFloatOpacity: (val) => {
        state.appearance.miniFloatOpacity = Math.max(10, Math.min(100, Number(val) || 88));
        saveAppearance();
        applyAppearance();
        if (state.hostAvailable && state.miniFloatWindowId && fb.ui?.broadcast) {
          fb.ui.broadcast({ type: 'gc:miniFloatOpacity', opacity: state.appearance.miniFloatOpacity }).catch(() => {});
        }
      },
      toggleMiniFloat,
      resetMiniFloatBounds,
      toggleImmersiveMode: () => setImmersiveMode(!state.immersiveMode),
      toggleTrueFullscreen,
      openModal,
      closeModal,
      toast,
      fmtSampleRate,
      escHtml,
    });

    bindTitlebar();
    loadAppearance();
    layout.loadInitial();
    const savedSessionMode = loadSessionModeLocal();
    if (savedSessionMode) {
      if (typeof savedSessionMode.vinylMode === 'boolean') {
        setVinylMode(savedSessionMode.vinylMode, { persist: false });
      }
      if (savedSessionMode.immersiveMode) {
        setImmersiveMode(true, { enterFullscreenOnOpen: false, persist: false });
      }
    }
    window.addEventListener('beforeunload', () => saveSessionMode());
    setInterval(() => updateClockWidgets(false), 5000);
    wakeRenderLoop();
    initHostBridge();
  });
})();
