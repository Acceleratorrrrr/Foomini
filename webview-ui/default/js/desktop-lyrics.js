/**
 * GlassCanvas Native WebView2 Desktop Lyrics Controller
 * Supports 60 FPS Word-by-Word Karaoke (YRC/KRC/ELRC), Bilingual Translation,
 * Dynamic Album Accent Color, Click-Through Lock with Hover Unlock Pill, and Low-CPU Sleep.
 */
(function () {
  const PREFS_KEY = 'glasscanvas.desktopLyrics.prefs.v1';
  const SHARED_KEY = 'glasscanvas:desktopLyrics';

  const prefs = {
    fontSize: 30,
    showTrans: true,
    pillStyle: false,
    align: 'center', // 'left' | 'center' | 'right'
    locked: false,
  };

  const state = {
    hostAvailable: false,
    playbackState: 'stopped',
    position: 0,
    duration: 0,
    lyricOffsetSec: 0,
    track: null,
    lyrics: { status: 'idle', lines: [], synced: false, isWordByWord: false, hasWords: false, source: '' },
    accent: [120, 168, 255],
    activeIdx: -1,
    activeWordSpans: [],
    activeWords: [],
  };

  let lastTick = performance.now();
  let rafId = null;

  const shellEl = document.getElementById('dl-shell');
  const primaryEl = document.getElementById('dl-primary');
  const secondaryEl = document.getElementById('dl-secondary');
  const trackLabelEl = document.getElementById('dl-track-label');
  const playBtnEl = document.getElementById('dl-play');
  const unlockPillEl = document.getElementById('dl-unlock-pill');

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) Object.assign(prefs, JSON.parse(raw));
    } catch {}
    // Always start unlocked unless explicitly re-locked so user can position immediately on open
    prefs.locked = false;
    applyPrefs();
  }

  function savePrefs() {
    const payload = {
      fontSize: prefs.fontSize,
      showTrans: prefs.showTrans,
      pillStyle: prefs.pillStyle,
      align: prefs.align,
    };
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(payload));
    } catch {}
    if (state.hostAvailable && window.fb?.config?.set) {
      fb.config.set(PREFS_KEY, payload).catch(() => {});
    }
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        case b: h = (r - g) / d + 4; break;
      }
      h /= 6;
    }
    return [h, s, l];
  }

  function hslToRgb(h, s, l) {
    if (s === 0) {
      const v = Math.round(l * 255);
      return [v, v, v];
    }
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [
      Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
      Math.round(hue2rgb(p, q, h) * 255),
      Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
    ];
  }

  function boostDesktopAccent(rgb) {
    const r = Math.max(0, Math.min(255, Number(rgb[0]) || 0));
    const g = Math.max(0, Math.min(255, Number(rgb[1]) || 0));
    const b = Math.max(0, Math.min(255, Number(rgb[2]) || 0));
    const [h, s, l] = rgbToHsl(r, g, b);
    // Keep monochrome B&W covers crisp luminous silver-white instead of inventing color
    if (s < 0.08) return [236, 242, 252];
    const nextS = Math.min(0.95, Math.max(0.62, s * 1.1));
    const nextL = Math.min(0.80, Math.max(0.65, l < 0.55 ? 0.68 : l));
    return hslToRgb(h, nextS, nextL);
  }

  function applyAccent(rgb) {
    if (!Array.isArray(rgb) || rgb.length < 3) return;
    state.accent = boostDesktopAccent(rgb);
    const root = document.documentElement.style;
    root.setProperty('--accent-r', String(state.accent[0]));
    root.setProperty('--accent-g', String(state.accent[1]));
    root.setProperty('--accent-b', String(state.accent[2]));
  }

  function applyPrefs() {
    const align = ['left', 'center', 'right'].includes(prefs.align) ? prefs.align : 'center';
    prefs.align = align;
    document.documentElement.style.setProperty('--dl-font-size', `${prefs.fontSize}px`);
    shellEl.classList.toggle('style-pill', !!prefs.pillStyle);
    shellEl.classList.toggle('style-pure', !prefs.pillStyle);
    shellEl.classList.toggle('locked', !!prefs.locked);
    shellEl.classList.toggle('align-left', align === 'left');
    shellEl.classList.toggle('align-center', align === 'center');
    shellEl.classList.toggle('align-right', align === 'right');
    document.querySelectorAll('.dl-align-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.align === align);
    });
    document.getElementById('dl-toggle-trans')?.classList.toggle('active', !!prefs.showTrans);
    document.getElementById('dl-toggle-pill')?.classList.toggle('active', !!prefs.pillStyle);
    document.getElementById('dl-lock')?.classList.toggle('active', !!prefs.locked);
    if (!prefs.locked) {
      unlockPillEl.classList.add('hidden');
    }
    renderActiveLine(true);
  }

  async function setLocked(locked) {
    prefs.locked = !!locked;
    applyPrefs();
    if (!state.hostAvailable || !window.fb?.ui) return;
    try {
      await fb.ui.setClickThrough({ enabled: prefs.locked });
      if (!prefs.locked) {
        await fb.ui.clearClickThroughExcludeRegions().catch(() => {});
      }
      fb.ui.broadcast({ type: 'gc:desktopLyricsLock', locked: prefs.locked }).catch(() => {});
    } catch {}
  }

  async function updateUnlockExcludeRegion(visible) {
    if (!state.hostAvailable || !window.fb?.ui || !prefs.locked) return;
    if (!visible) {
      unlockPillEl.classList.add('hidden');
      await fb.ui.clearClickThroughExcludeRegions().catch(() => {});
      return;
    }
    unlockPillEl.classList.remove('hidden');
    requestAnimationFrame(() => {
      const r = unlockPillEl.getBoundingClientRect();
      if (r.width > 4 && r.height > 4) {
        fb.ui.setClickThroughExcludeRegions({
          regions: [{
            x: Math.floor(r.left - 4),
            y: Math.floor(r.top - 4),
            width: Math.ceil(r.width + 8),
            height: Math.ceil(r.height + 8),
          }],
        }).catch(() => {});
      }
    });
  }

  function updateHeaderControls() {
    const t = state.track;
    trackLabelEl.textContent = t
      ? `${t.title || '未知曲目'}${t.artist ? ' — ' + t.artist : ''}`
      : 'Foomini 桌面歌词';
    playBtnEl.textContent = state.playbackState === 'playing' ? '⏸' : '▶';
  }

  function renderActiveLine(force = false) {
    const l = state.lyrics || {};
    const t = state.track;

    if (!t) {
      state.activeIdx = -1;
      state.activeWordSpans = [];
      state.activeWords = [];
      primaryEl.classList.remove('has-words');
      primaryEl.textContent = 'Foomini · 等待播放';
      secondaryEl.textContent = '';
      return;
    }

    if (l.status === 'instrumental' || l.status === 'no_title_match') {
      state.activeIdx = -1;
      state.activeWordSpans = [];
      state.activeWords = [];
      primaryEl.classList.remove('has-words');
      primaryEl.textContent = `♪ ${t.title || '纯音乐'}`;
      secondaryEl.className = 'dl-secondary is-next';
      secondaryEl.textContent = l.status === 'instrumental' ? '纯音乐 · Instrumental' : (t.artist || '');
      return;
    }

    if (l.status !== 'loaded' || !Array.isArray(l.lines) || !l.lines.length) {
      state.activeIdx = -1;
      state.activeWordSpans = [];
      state.activeWords = [];
      primaryEl.classList.remove('has-words');
      primaryEl.textContent = t.title || '加载歌词中…';
      secondaryEl.className = 'dl-secondary is-next';
      secondaryEl.textContent = t.artist || '';
      return;
    }

    if (!l.synced) {
      state.activeIdx = 0;
      state.activeWordSpans = [];
      state.activeWords = [];
      primaryEl.classList.remove('has-words');
      primaryEl.textContent = l.lines[0]?.text || t.title || '';
      secondaryEl.className = 'dl-secondary is-next';
      secondaryEl.textContent = l.lines[1]?.text || '';
      return;
    }

    let idx = -1;
    const curT = state.position - (state.lyricOffsetSec || 0) + 0.12;
    for (let i = 0; i < l.lines.length; i++) {
      if (l.lines[i].time <= curT) idx = i;
      else break;
    }

    if (idx === state.activeIdx && !force) {
      if (state.activeWords.length) updateKaraokeWords();
      return;
    }
    state.activeIdx = idx;

    if (idx < 0) {
      state.activeWordSpans = [];
      state.activeWords = [];
      primaryEl.classList.remove('has-words');
      primaryEl.textContent = `${t.title || ''}${t.artist ? ' — ' + t.artist : ''}`;
      secondaryEl.className = 'dl-secondary is-next';
      secondaryEl.textContent = l.lines[0]?.text || '';
      return;
    }

    const line = l.lines[idx];
    const hasLineWords = Array.isArray(line.words) && line.words.length >= 1;
    if (hasLineWords) {
      primaryEl.classList.add('has-words');
      primaryEl.innerHTML = line.words
        .map((w) => `<span class="dl-w w-todo" data-t="${escHtml(w.text)}">${escHtml(w.text)}</span>`)
        .join('');
      state.activeWords = line.words;
      state.activeWordSpans = Array.from(primaryEl.querySelectorAll('.dl-w'));
      updateKaraokeWords();
    } else {
      primaryEl.classList.remove('has-words');
      primaryEl.textContent = line.text || '';
      state.activeWords = [];
      state.activeWordSpans = [];
    }

    if (prefs.showTrans && line.trans) {
      secondaryEl.className = 'dl-secondary';
      secondaryEl.textContent = line.trans;
    } else if (l.lines[idx + 1]?.text) {
      secondaryEl.className = 'dl-secondary is-next';
      secondaryEl.textContent = l.lines[idx + 1].text;
    } else {
      secondaryEl.textContent = '';
    }
  }

  function updateKaraokeWords() {
    const words = state.activeWords;
    const spans = state.activeWordSpans;
    if (!words.length || words.length !== spans.length) return;
    const t = state.position - (state.lyricOffsetSec || 0) + 0.04;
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

  function applySyncedPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.playbackState) state.playbackState = payload.playbackState;
    if (typeof payload.position === 'number') {
      state.position = payload.position;
      lastTick = performance.now();
    }
    if (typeof payload.duration === 'number') state.duration = payload.duration;
    if ('track' in payload) state.track = payload.track;
    if (payload.lyrics) state.lyrics = payload.lyrics;
    if (typeof payload.lyricOffsetSec === 'number') state.lyricOffsetSec = payload.lyricOffsetSec;
    if (Array.isArray(payload.accent)) applyAccent(payload.accent);
    updateHeaderControls();
    renderActiveLine(true);
    wakeLoop();
  }

  function frame(now) {
    rafId = null;
    if (state.playbackState === 'playing' && state.duration > 0) {
      const dt = (now - lastTick) / 1000;
      if (dt > 0 && dt < 1.5) {
        state.position = Math.min(state.duration, state.position + dt);
      }
      lastTick = now;
      renderActiveLine(false);
      rafId = requestAnimationFrame(frame);
    } else {
      lastTick = now;
    }
  }

  function wakeLoop() {
    if (rafId !== null || state.playbackState !== 'playing') return;
    lastTick = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function saveBoundsLater() {
    if (!state.hostAvailable || !fb.ui?.getBounds) return;
    setTimeout(async () => {
      try {
        const b = await fb.ui.getBounds();
        if (b && b.success !== false && b.width >= 300 && b.height >= 70) {
          localStorage.setItem('glasscanvas.desktopLyrics.bounds.v1', JSON.stringify({
            x: b.x, y: b.y, width: b.width, height: b.height,
          }));
        }
      } catch {}
    }, 300);
  }

  function bindUI() {
    const startDrag = (e) => {
      if (prefs.locked || e.button !== 0) return;
      if (e.target.closest('button')) return;
      if (state.hostAvailable && fb.ui?.startDrag) {
        fb.ui.startDrag();
        saveBoundsLater();
      }
    };
    document.getElementById('dl-drag-handle').addEventListener('mousedown', startDrag);
    document.getElementById('dl-stage').addEventListener('mousedown', startDrag);

    document.querySelectorAll('[data-edge]').forEach((el) => {
      el.addEventListener('mousedown', (e) => {
        if (prefs.locked || e.button !== 0) return;
        e.stopPropagation();
        if (state.hostAvailable && fb.ui?.startResize) {
          fb.ui.startResize(el.dataset.edge);
          saveBoundsLater();
        }
      });
    });

    document.getElementById('dl-prev').addEventListener('click', () => state.hostAvailable && fb.player.prev());
    document.getElementById('dl-play').addEventListener('click', () => state.hostAvailable && fb.player.toggle());
    document.getElementById('dl-next').addEventListener('click', () => state.hostAvailable && fb.player.next());

    document.getElementById('dl-size-down').addEventListener('click', () => {
      prefs.fontSize = Math.max(18, prefs.fontSize - 2);
      savePrefs();
      applyPrefs();
    });
    document.getElementById('dl-size-up').addEventListener('click', () => {
      prefs.fontSize = Math.min(54, prefs.fontSize + 2);
      savePrefs();
      applyPrefs();
    });
    document.querySelectorAll('.dl-align-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        prefs.align = btn.dataset.align || 'center';
        savePrefs();
        applyPrefs();
      });
    });
    document.getElementById('dl-toggle-trans').addEventListener('click', () => {
      prefs.showTrans = !prefs.showTrans;
      savePrefs();
      applyPrefs();
    });
    document.getElementById('dl-toggle-pill').addEventListener('click', () => {
      prefs.pillStyle = !prefs.pillStyle;
      savePrefs();
      applyPrefs();
    });
    document.getElementById('dl-lock').addEventListener('click', () => setLocked(!prefs.locked));
    unlockPillEl.addEventListener('click', () => setLocked(false));
    document.getElementById('dl-close').addEventListener('click', () => {
      if (state.hostAvailable && fb.ui?.close) fb.ui.close();
    });
  }

  async function initBridge() {
    state.hostAvailable = !!(window.fb && typeof fb.isAvailable === 'function' && fb.isAvailable());
    if (!state.hostAvailable) return;
    try { await fb.ready(); } catch {}

    // Restore desktop lyrics prefs from fb.config if localStorage was empty
    try {
      if (!localStorage.getItem(PREFS_KEY) && fb.config?.get) {
        const cfg = await fb.config.get(PREFS_KEY).catch(() => null);
        if (cfg?.found && cfg.value && typeof cfg.value === 'object') {
          Object.assign(prefs, cfg.value);
          prefs.locked = false;
          applyPrefs();
        }
      }
    } catch {}

    // Ensure transparent frameless overlay stays pinned above all windows (even across Win+D & focus switches)
    try {
      await fb.ui.setBackgroundTransparency({ transparent: true });
      await fb.ui.setPopupBehavior?.({
        keepVisibleOnShowDesktop: true,
        allowMinimize: false,
        showInTaskbar: false,
        showInAltTab: false,
      }).catch(() => {});
      await fb.ui.setAlwaysOnTop(true);
    } catch {}

    let topmostGuardUntil = 0;
    let lastRaiseAt = 0;
    async function ensureTopmost(forceRaise = false) {
      if (!state.hostAvailable || !fb.ui?.setAlwaysOnTop) return;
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
          // Re-promote HWND_TOPMOST Z-order above taskbar/main/other topmost windows without stealing focus
          topmostGuardUntil = Date.now() + 600;
          lastRaiseAt = now;
          await fb.ui.setAlwaysOnTop(false).catch(() => {});
          await fb.ui.setAlwaysOnTop(true).catch(() => {});
        }
      } catch {}
    }

    fb.on('window:alwaysOnTopChanged', (ev) => {
      if (Date.now() < topmostGuardUntil) return;
      if (ev && ev.enabled === false && ev.isAlwaysOnTop === false) {
        ensureTopmost(false);
      }
    });
    window.addEventListener('blur', () => setTimeout(() => ensureTopmost(true), 120));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) ensureTopmost(true);
    });
    setInterval(() => {
      if (!document.hidden) ensureTopmost(false);
    }, 3500);

    // Read initial synced state pushed by main GlassCanvas window
    try {
      const shared = await fb.sharedState.get(SHARED_KEY);
      if (shared?.value) applySyncedPayload(shared.value);
    } catch {}

    // Ask main window for a fresh snapshot in case it hasn't pushed yet
    fb.ui.broadcast({ type: 'gc:requestLyricsSync' }).catch(() => {});

    // Listen to live broadcasts & sharedState updates from main window
    fb.on('window:message', (ev) => {
      const msg = ev?.message;
      if (!msg) return;
      if (msg.type === 'gc:lyricsSync' && msg.payload) {
        applySyncedPayload(msg.payload);
      } else if (msg.type === 'gc:setDesktopLock') {
        setLocked(!!msg.locked);
      } else if (msg.type === 'gc:reassertTopmost') {
        ensureTopmost(true);
      }
    });

    fb.sharedState.onChange((ev) => {
      if (ev?.key === SHARED_KEY && ev.value) {
        applySyncedPayload(ev.value);
      }
    });

    // Direct playback event sync so timing stays locked to foobar2000 with 0 drift!
    fb.on('playback:time', (d) => {
      if (typeof d?.position === 'number') {
        state.position = d.position;
        lastTick = performance.now();
      }
    });
    fb.on('playback:seeked', (d) => {
      if (typeof d?.position === 'number') {
        state.position = d.position;
        lastTick = performance.now();
        renderActiveLine(true);
      }
    });
    fb.on('playback:stateChanged', (d) => {
      if (!d) return;
      if (d.state) state.playbackState = d.state;
      if (typeof d.position === 'number') { state.position = d.position; lastTick = performance.now(); }
      if (typeof d.duration === 'number' && d.duration > 0) state.duration = d.duration;
      updateHeaderControls();
      renderActiveLine(true);
      wakeLoop();
    });

    // Show hover-to-unlock pill when cursor moves over locked click-through desktop lyrics
    fb.on('window:hoverStateChanged', (ev) => {
      if (prefs.locked) {
        updateUnlockExcludeRegion(!!ev?.hovering);
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    loadPrefs();
    bindUI();
    initBridge();
  });
})();
