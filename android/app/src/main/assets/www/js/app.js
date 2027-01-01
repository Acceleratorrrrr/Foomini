(function () {
  const N = window.FoominiNative || null;
  const callNativeAsync = window.FoominiAndroidRpc?.callNativeAsync || (() => Promise.resolve(null));

  async function apiGet(path, timeoutMs = 10000) {
    if (!state.serverUrl) return null;
    const url = `${state.serverUrl.replace(/\/+$/, '')}${path}`;
    if (N?.httpGetWithTimeoutAsync) return await callNativeAsync('httpGetWithTimeoutAsync', url, timeoutMs);
    if (N?.httpGetAsync) return await callNativeAsync('httpGetAsync', url);
    try {
      const r = await fetch(url);
      return await r.json();
    } catch { return null; }
  }

  async function apiGetUrl(fullUrl, timeoutMs = 6000) {
    if (N?.httpGetWithTimeoutAsync) return await callNativeAsync('httpGetWithTimeoutAsync', fullUrl, timeoutMs);
    if (N?.httpGetAsync) return await callNativeAsync('httpGetAsync', fullUrl);
    try {
      const r = await fetch(fullUrl);
      return await r.json();
    } catch { return null; }
  }

  async function apiPost(path, bodyObj) {
    if (!state.serverUrl) return null;
    const url = `${state.serverUrl.replace(/\/+$/, '')}${path}`;
    const payload = JSON.stringify(bodyObj || {});
    if (N?.httpPostAsync) return await callNativeAsync('httpPostAsync', url, payload);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload });
      return await r.json();
    } catch { return null; }
  }

  const state = {
    serverUrl: '',
    lanServerUrl: '',
    remoteServerUrl: '',
    isRemoteRoute: false,
    streamQuality: 'auto',
    serverOnline: false,
    serverCanWrite: false,
    serverName: '',
    keepaliveTimer: null,
    playback: { state: 'stopped', position: 0, duration: 0, volume: 100, playMode: 'order', outputRoute: 'LOCAL_AUTO', outputBadge: '本机直出' },
    trackIdLoaded: '',
    showLyrics: false,
    lyrics: [],
    lyricsObj: null,
    lyricsLoadSeq: 0,
    lyricOffsetSec: 0,
    activeLyricIdx: -1,
    lrcSearchSeq: 0,
    lrcLastSearchedTrackId: '',
    waveform: null,
    dlnaDevices: [],
    libTab: 'playlists', // playlists | albums | favorites | local
    libContext: null,    // { type: 'playlist'|'album', id, title }
    libTracks: [],
    playlists: [],
    albums: [],
    localTracks: [],
    searchQuery: '',
    accentRgb: [112, 184, 255],
  };

  const $ = (id) => document.getElementById(id);
  let toastTimer = null;

  function toast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function fmtSr(sr) {
    if (!sr) return '';
    if (sr >= 1000000) return `${(sr / 1000000).toFixed(1)}MHz`;
    const k = sr / 1000;
    return Number.isInteger(k) ? `${k}kHz` : `${k.toFixed(1)}kHz`;
  }

  // On Android WebView (https://appassets.androidplatform.net), route PC covers through
  // our native same-origin HTTPS proxy (/pc-cover/<id>.jpg) so Mixed-Content / PNA / CORS NEVER block covers!
  function toSafeCoverUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    if (location.hostname === 'appassets.androidplatform.net') {
      const m = /\/api\/cover\/([^/?#]+)/i.exec(s);
      if (m) return `https://appassets.androidplatform.net/pc-cover/${m[1]}`;
    }
    return s;
  }

  // ==================== Dynamic Cover Palette Accent ====================
  function extractAccentFromImg(imgEl) {
    try {
      const c = document.createElement('canvas');
      c.width = 28; c.height = 28;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(imgEl, 0, 0, 28, 28);
      const data = ctx.getImageData(0, 0, 28, 28).data;
      let bestScore = -1, br = 112, bg = 184, bb = 255;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const lum = (max + min) / 510;
        const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
        if (lum < 0.22 || lum > 0.86) continue;
        const sc = sat * 1.4 + (1 - Math.abs(lum - 0.56)) * 0.6;
        if (sc > bestScore) { bestScore = sc; br = r; bg = g; bb = b; }
      }
      // Lift dark accents cleanly for dark-glass readability
      const boost = Math.max(1, 168 / Math.max(br, bg, bb, 1));
      state.accentRgb = [
        Math.min(255, Math.round(br * boost)),
        Math.min(255, Math.round(bg * boost)),
        Math.min(255, Math.round(bb * boost)),
      ];
      document.documentElement.style.setProperty('--accent', state.accentRgb.join(', '));
      drawWaveform();
    } catch {}
  }

  // ==================== Desktop-Grade Multi-Source Lyrics Engine Integration ====================
  const serverLyricsCache = new Map(); // pathKey -> { found, text, format, source }

  function toLyricsTrack(tr) {
    if (!tr) return null;
    const pathKey = tr.isLocal
      ? (tr.localUri || `android-local://${tr.id}`)
      : `foomini-cast://${tr.id}`;
    return {
      path: pathKey,
      subsong: 0,
      title: tr.title || '',
      artist: tr.artist || '',
      album: tr.album || '',
      duration: Number(tr.duration) || 0,
      _rawTrack: tr,
    };
  }

  function getCurrentLyricsTrack() {
    return toLyricsTrack(state.playback?.track || null);
  }

  window.FoominiAndroidLyricsBridge?.setServerLyricsProvider(async (trackPath, opts = {}) => {
    const key = String(trackPath || '');
    if (!key.startsWith('foomini-cast://')) return { found: false };
    if (serverLyricsCache.has(key)) return serverLyricsCache.get(key);
    if (opts?.peekOnly || !state.serverUrl) return { found: false };
    const trackId = key.slice('foomini-cast://'.length);
    const lyr = await apiGet(`/api/lyrics/${encodeURIComponent(trackId)}`);
    const result = lyr ? {
      found: !!(lyr.found && lyr.text),
      instrumental: !!lyr.instrumental,
      preferExternal: !!lyr.preferExternal,
      offsetSec: Number(lyr.offsetSec) || 0,
      hasOffset: !!lyr.hasOffset,
      text: lyr.text || '',
      format: lyr.format || '',
      source: lyr.source || '服务端歌词',
    } : { found: false, instrumental: false };
    serverLyricsCache.set(key, result);
    if (serverLyricsCache.size > 40) {
      const oldest = serverLyricsCache.keys().next().value;
      if (oldest) serverLyricsCache.delete(oldest);
    }
    return result;
  });

  function fmtOffsetSec(sec) {
    const v = window.LyricsEngine?.roundOffsetSec ? window.LyricsEngine.roundOffsetSec(sec || 0) : Math.round((Number(sec) || 0) * 10) / 10;
    if (v === 0) return '0.0s';
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}s`;
  }

  function updateLyricsStatusUi() {
    const bar = $('lyrics-meta-bar');
    const srcEl = $('lrc-sheet-source');
    const resetBtn = $('btn-lrc-delay-reset');
    const minusBtn = $('btn-lrc-delay-minus');
    const plusBtn = $('btn-lrc-delay-plus');
    const instBtn = $('btn-lrc-inst');

    const obj = state.lyricsObj;
    const tr = getCurrentLyricsTrack();
    const offset = window.LyricsEngine?.roundOffsetSec ? window.LyricsEngine.roundOffsetSec(state.lyricOffsetSec || 0) : 0;
    const offsetLabel = fmtOffsetSec(offset);
    const canDelay = !!(obj && obj.status === 'loaded' && obj.synced && state.lyrics.length);
    const isInst = !!(tr && window.LyricsEngine?.isManualInstrumental?.(tr));

    if (bar) {
      const srcTxt = obj?.source ? esc(obj.source) : '轻触返回封面 · 长按搜词 / 调延迟';
      const offBadge = (canDelay && offset !== 0) ? `<span class="lrc-off-pill">${esc(offsetLabel)}</span>` : '';
      bar.innerHTML = `${srcTxt}${offBadge}`;
    }
    if (srcEl) {
      if (obj?.status === 'loading') srcEl.textContent = '正在多源自动匹配歌词…';
      else if (obj?.status === 'loaded') srcEl.textContent = `当前来源：${obj.source || '已匹配'}`;
      else if (obj?.status === 'instrumental') srcEl.textContent = obj.source || '纯音乐';
      else srcEl.textContent = '暂未匹配到同步歌词 · 可手动搜索选用';
    }
    if (resetBtn) {
      resetBtn.textContent = offsetLabel;
      resetBtn.disabled = !canDelay;
      resetBtn.classList.toggle('nonzero', canDelay && offset !== 0);
    }
    if (minusBtn) minusBtn.disabled = !canDelay;
    if (plusBtn) plusBtn.disabled = !canDelay;
    if (instBtn) {
      instBtn.classList.toggle('active', isInst);
      instBtn.textContent = isInst ? '取消纯音乐' : '标为纯音乐';
    }
  }

  function renderLyricsDom() {
    const box = $('lyrics-scroll');
    if (!box) return;
    state.activeLyricIdx = -1;
    updateLyricsStatusUi();
    const obj = state.lyricsObj;

    if (obj?.status === 'loading') {
      box.innerHTML = '<div class="lyrics-empty">正在精准匹配歌词…<br><small style="opacity:0.6;font-size:12px;">轻触返回封面 · 长按手动搜词</small></div>';
      return;
    }
    if (obj?.status === 'instrumental') {
      box.innerHTML = `<div class="lyrics-empty">🎼 ${esc(obj.source || '纯音乐')}<br><small style="opacity:0.6;font-size:12px;">长按可手动搜词或取消纯音乐标记</small></div>`;
      return;
    }
    if (!state.lyrics.length) {
      box.innerHTML = '<div class="lyrics-empty">暂无同步歌词<br><small style="opacity:0.6;font-size:12px;">长按此处手动搜索歌词 · 轻触返回封面</small></div>';
      return;
    }
    box.innerHTML = state.lyrics.map((l, i) => `
      <div class="lrc-line" data-idx="${i}">
        ${esc(l.text)}
        ${l.trans ? `<span class="lrc-trans">${esc(l.trans)}</span>` : ''}
      </div>
    `).join('');
  }

  function syncLyricHighlight(posSec, force = false) {
    if (!state.showLyrics || !state.lyrics.length) return;
    const obj = state.lyricsObj;
    if (obj && obj.synced === false) return;
    // Matches desktop sign convention: +0.1s delays lyrics (requires playback to advance 0.1s further)
    const effectivePos = (Number(posSec) || 0) - (Number(state.lyricOffsetSec) || 0) + 0.08;
    let idx = -1;
    for (let i = 0; i < state.lyrics.length; i++) {
      if (state.lyrics[i].time <= effectivePos) idx = i;
      else break;
    }
    if (!force && idx === state.activeLyricIdx) return;
    state.activeLyricIdx = idx;
    const box = $('lyrics-scroll');
    if (!box) return;
    box.querySelectorAll('.lrc-line.active').forEach((n) => n.classList.remove('active'));
    if (idx < 0) return;
    const cur = box.querySelector(`.lrc-line[data-idx="${idx}"]`);
    if (cur) {
      cur.classList.add('active');
      cur.scrollIntoView({ behavior: force ? 'auto' : 'smooth', block: 'center' });
    }
  }

  function applyLoadedLyricsResult(lrcTrack, res) {
    state.lyricsObj = res || { status: 'not_found', lines: [], synced: false, source: '' };
    state.lyrics = Array.isArray(res?.lines) ? res.lines : [];
    const savedOff = (lrcTrack && window.LyricsEngine?.getSavedLyricOffset)
      ? window.LyricsEngine.getSavedLyricOffset(lrcTrack)
      : null;
    if (res?.status === 'loaded' && res?.synced) {
      state.lyricOffsetSec = savedOff !== null ? savedOff : (Number(res.delaySec) || 0);
    } else {
      state.lyricOffsetSec = 0;
    }
    renderLyricsDom();
    if (state.showLyrics) {
      syncLyricHighlight(state.playback.position || 0, true);
    }
  }

  function adjustLyricOffset(deltaSec, reset = false) {
    const obj = state.lyricsObj;
    const lrcTrack = getCurrentLyricsTrack();
    if (!obj || obj.status !== 'loaded' || !obj.synced || !lrcTrack) {
      toast('当前没有可调延迟的时间轴歌词');
      return;
    }
    const round = window.LyricsEngine?.roundOffsetSec || ((x) => Math.round(x * 10) / 10);
    const next = reset ? 0 : round((state.lyricOffsetSec || 0) + deltaSec);
    state.lyricOffsetSec = next;
    if (!state.playback?.track?.isLocal && !state.serverCanWrite) {
      // Strictly Read-Only mode: adjust only in memory for this playback, never mutate NAS!
      updateLyricsStatusUi();
      syncLyricHighlight(state.playback.position || 0, true);
      toast(next === 0 ? '歌词延迟已临时归零（只读模式，不回写服务端）' : `歌词延迟：${fmtOffsetSec(next)}（只读临时生效）`);
      return;
    }
    window.LyricsEngine?.setSavedLyricOffset?.(lrcTrack, next);
    if (!state.playback?.track?.isLocal && state.serverCanWrite) {
      apiPost(`/api/lyrics/${encodeURIComponent(state.playback.track.id)}/meta`, { offsetSec: next }).catch(() => {});
    }
    // Keep saved phone-local .lrc [offset:] tag in sync if user saved custom lyrics
    if (obj.isSaved && obj.localSource === 'eslyric' && obj.rawText && window.LyricsEngine?.applyOffsetTagToLrc) {
      const updatedRaw = window.LyricsEngine.applyOffsetTagToLrc(obj.rawText, next);
      obj.rawText = updatedRaw;
      if (obj.sourcePath && !/\.ttml$/i.test(obj.sourcePath)) {
        window.fb?.file?.write?.(obj.sourcePath, updatedRaw).catch(() => {});
      }
    }
    updateLyricsStatusUi();
    syncLyricHighlight(state.playback.position || 0, true);
    toast(next === 0 ? '歌词延迟已归零（已记忆）' : `歌词延迟：${fmtOffsetSec(next)}（已记忆）`);
  }

  async function toggleManualInstrumental() {
    const lrcTrack = getCurrentLyricsTrack();
    if (!lrcTrack || !window.LyricsEngine) return;
    if (!state.playback?.track?.isLocal && !state.serverCanWrite) {
      toast('当前为只读模式（服务端未开启纯音乐修改权限）');
      return;
    }
    const already = window.LyricsEngine.isManualInstrumental(lrcTrack) || state.lyricsObj?.status === 'instrumental';
    if (!state.playback?.track?.isLocal && state.serverCanWrite) {
      await apiPost(`/api/lyrics/${encodeURIComponent(state.playback.track.id)}/meta`, { instrumental: !already }).catch(() => {});
      serverLyricsCache.delete(lrcTrack.path);
    } else {
      window.LyricsEngine.setManualInstrumental(lrcTrack, !already);
    }
    toast(!already ? '已标记为纯音乐' : '已取消纯音乐标记，正在重新匹配…');
    await loadLyricsForCurrentTrack({ forceRefreshLocal: false });
  }

  function openLyricsSearchSheet() {
    const tr = state.playback?.track;
    const lrcTrack = toLyricsTrack(tr);
    if (!lrcTrack) {
      toast('当前没有正在播放的曲目');
      return;
    }
    updateLyricsStatusUi();
    const cleaned = window.LyricsCore?.cleanSearchQuery
      ? window.LyricsCore.cleanSearchQuery(lrcTrack.title, lrcTrack.artist)
      : { title: lrcTrack.title, artist: lrcTrack.artist };
    const titleInp = $('inp-lrc-title');
    const artistInp = $('inp-lrc-artist');
    if (titleInp) titleInp.value = cleaned.title || lrcTrack.title || '';
    if (artistInp) artistInp.value = cleaned.artist || lrcTrack.artist || '';
    openSheet('sheet-lyrics');
    if (state.lrcLastSearchedTrackId !== tr.id) {
      runManualLyricsSearch();
    }
  }

  async function runManualLyricsSearch() {
    const listEl = $('lrc-results-list');
    const lrcTrack = getCurrentLyricsTrack();
    const title = ($('inp-lrc-title')?.value || '').trim();
    const artist = ($('inp-lrc-artist')?.value || '').trim();
    if (!title) {
      toast('请输入歌曲名');
      return;
    }
    if (!window.LyricsEngine?.searchEslyricSources) {
      if (listEl) listEl.innerHTML = '<div class="empty-hint">歌词搜索引擎未就绪</div>';
      return;
    }
    const seq = ++state.lrcSearchSeq;
    const dur = Number(lrcTrack?.duration) || Number(state.playback?.duration) || 0;
    state.lrcLastSearchedTrackId = state.playback?.track?.id || '';
    if (listEl) listEl.innerHTML = '<div class="empty-hint">正在并行搜索 AMLL / QQ / 网易云 / 酷狗 / LRCLIB…</div>';

    try {
      const cands = await window.LyricsEngine.searchEslyricSources(title, artist, dur);
      if (seq !== state.lrcSearchSeq) return;
      renderLyricsCandidates(cands || [], lrcTrack);
    } catch {
      if (seq !== state.lrcSearchSeq) return;
      if (listEl) listEl.innerHTML = '<div class="empty-hint">搜索失败，请检查网络连接后重试</div>';
    }
  }

  function renderLyricsCandidates(cands, lrcTrack) {
    const listEl = $('lrc-results-list');
    if (!listEl) return;
    if (!cands.length) {
      listEl.innerHTML = '<div class="empty-hint">未找到匹配的歌词候选，可尝试精简歌名或留空歌手</div>';
      return;
    }
    listEl.innerHTML = '';
    const dur = Number(lrcTrack?.duration) || Number(state.playback?.duration) || 0;

    cands.slice(0, 18).forEach((c) => {
      const card = document.createElement('div');
      card.className = 'lrc-cand-card';

      const srcCls = c.isLocal ? 'local' : (String(c.source || '').includes('AMLL') ? 'amll' : 'src');
      const badges = [`<span class="lrc-tag ${srcCls}">${esc(c.source || '在线')}</span>`];
      if (c.isWordByWordHint || c.isWordByWord || c.formatHint === 'ttml' || c.formatHint === 'yrc' || c.formatHint === 'krc' || c.formatHint === 'qrc') {
        badges.push('<span class="lrc-tag wbw">逐字</span>');
      } else {
        badges.push('<span class="lrc-tag">逐行</span>');
      }
      if (c.hasTrans) badges.push('<span class="lrc-tag trans">双语</span>');
      if (dur > 0 && c.duration > 0) {
        const diff = Math.abs(c.duration - dur);
        const dCls = diff <= 3.5 ? 'dur-ok' : (diff >= 8 ? 'dur-warn' : '');
        badges.push(`<span class="lrc-tag ${dCls}">Δ${diff.toFixed(1)}s</span>`);
      }

      card.innerHTML = `
        <div class="lrc-cand-top">
          <div class="lrc-cand-info">
            <div class="lrc-cand-title">${esc(c.title || '未知标题')}</div>
            <div class="lrc-cand-sub">${esc([c.artist, c.album].filter(Boolean).join(' · ') || '未知歌手')}</div>
            <div class="lrc-cand-badges">${badges.join('')}</div>
          </div>
          <div class="lrc-cand-actions">
            <button class="mini-btn btn-c-preview" type="button">预览</button>
            <button class="mini-btn primary btn-c-apply" type="button">选用</button>
          </div>
        </div>
        <div class="lrc-cand-preview hidden"></div>
      `;

      let fetchedCache = null;
      const loadCandLyrics = async () => {
        if (fetchedCache) return fetchedCache;
        fetchedCache = await c.fetchLyrics();
        return fetchedCache;
      };

      const previewEl = card.querySelector('.lrc-cand-preview');
      card.querySelector('.btn-c-preview')?.addEventListener('click', async () => {
        if (!previewEl.classList.contains('hidden')) {
          previewEl.classList.add('hidden');
          return;
        }
        previewEl.classList.remove('hidden');
        previewEl.textContent = '正在加载歌词预览…';
        const f = await loadCandLyrics();
        const rawMain = f?.rawMain || f?.main || '';
        const rawTrans = f?.rawTrans || f?.trans || '';
        if (!rawMain) {
          previewEl.textContent = '未能获取到歌词内容';
          return;
        }
        const parsed = window.LyricsEngine.parseLrcText(rawMain, rawTrans, f.format || '', { trackDuration: dur });
        if (!parsed.lines.length) {
          previewEl.textContent = '内容为空';
          return;
        }
        previewEl.textContent = parsed.lines.slice(0, 18)
          .map((l) => (l.trans ? `${l.text}\n  ${l.trans}` : l.text))
          .join('\n');
      });

      card.querySelector('.btn-c-apply')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '应用中…';
        try {
          const f = await loadCandLyrics();
          const rawMain = f?.rawMain || f?.main || '';
          const rawTrans = f?.rawTrans || f?.trans || '';
          if (!rawMain) {
            toast('拉取该歌词失败，请换一条候选');
            btn.disabled = false;
            btn.textContent = '选用';
            return;
          }
          const curTrack = getCurrentLyricsTrack();
          if (!curTrack) return;
          const parsed = window.LyricsEngine.parseLrcText(rawMain, rawTrans, f.format || '', {
            trackDuration: curTrack.duration,
            trackTitle: curTrack.title,
          });
          if (!parsed.lines.length) {
            toast('解析歌词为空，请换一条候选');
            btn.disabled = false;
            btn.textContent = '选用';
            return;
          }

          const rawLrc = window.LyricsEngine.serializeBilingualLrc(parsed.lines, nextOffset);
          const rawTtml = (f.format === 'ttml' && /<tt\b/i.test(rawMain)) ? rawMain : '';
          const isRemoteRo = !state.playback?.track?.isLocal && !state.serverCanWrite;
          let rep = null;
          if (!isRemoteRo) {
            window.LyricsEngine.setManualInstrumental(curTrack, false);
            if (!state.playback?.track?.isLocal && state.serverCanWrite) {
              await apiPost(`/api/lyrics/${encodeURIComponent(state.playback.track.id)}`, {
                text: rawTtml || rawLrc,
                format: rawTtml ? 'ttml' : 'lrc',
              }).catch(() => {});
              await apiPost(`/api/lyrics/${encodeURIComponent(state.playback.track.id)}/meta`, {
                offsetSec: nextOffset,
                instrumental: false,
                preferExternal: true,
              }).catch(() => {});
              serverLyricsCache.delete(curTrack.path);
              rep = { success: true, lrcText: rawLrc };
            } else {
              rep = await window.LyricsEngine.saveAndReplaceLyrics(curTrack, {
                lrcText: rawLrc,
                rawTtml,
                delaySec: nextOffset,
                previousLyrics: state.lyricsObj,
              });
            }
          }

          const appliedObj = {
            status: 'loaded',
            source: `${c.source || '手动选用'}${parsed.isWordByWord ? ' · 逐字' : ''}${isRemoteRo ? '（只读临时预览）' : '（已保存）'}`,
            sourcePath: rep?.eslyricPath || '',
            isSaved: !!rep?.success,
            localSource: isRemoteRo ? 'preview' : 'eslyric',
            synced: parsed.synced,
            isWordByWord: parsed.isWordByWord,
            hasWords: parsed.hasWords,
            hasTrans: parsed.hasTrans,
            format: parsed.format,
            delaySec: nextOffset,
            lines: parsed.lines,
            rawText: rep?.lrcText || rawLrc,
          };
          state.lyricOffsetSec = nextOffset;
          state.lyricsObj = appliedObj;
          state.lyrics = parsed.lines;
          renderLyricsDom();
          if (state.showLyrics) syncLyricHighlight(state.playback.position || 0, true);
          closeSheet('sheet-lyrics');
          toast(isRemoteRo ? `已临时套用（只读模式，不回写服务端）` : `已选用并保存：${c.title || curTrack.title}`);
        } catch {
          toast('选用歌词失败，请重试');
          btn.disabled = false;
          btn.textContent = '选用';
        }
      });

      listEl.appendChild(card);
    });
  }

  async function loadLyricsForCurrentTrack({ forceRefreshLocal = false } = {}) {
    const tr = state.playback?.track;
    const lrcTrack = toLyricsTrack(tr);
    const seq = ++state.lyricsLoadSeq;
    state.lyrics = [];
    state.lyricOffsetSec = 0;
    state.lrcLastSearchedTrackId = '';
    if (!lrcTrack) {
      state.lyricsObj = null;
      renderLyricsDom();
      return;
    }
    state.lyricsObj = { status: 'loading', lines: [], synced: false, source: '正在匹配歌词…' };
    renderLyricsDom();

    if (!window.LyricsEngine?.loadLyricsForTrack) {
      state.lyricsObj = { status: 'not_found', lines: [], synced: false, source: '' };
      renderLyricsDom();
      return;
    }

    try {
      // For NAS/PC server tracks, first inspect server lyrics metadata (desktop instrumental & exact offset!)
      let srvMeta = null;
      if (!tr.isLocal && state.serverUrl) {
        const key = lrcTrack.path;
        if (forceRefreshLocal) serverLyricsCache.delete(key);
        const lyr = await apiGet(`/api/lyrics/${encodeURIComponent(tr.id)}`);
        if (seq !== state.lyricsLoadSeq || state.trackIdLoaded !== tr.id) return;
        srvMeta = lyr ? {
          found: !!(lyr.found && lyr.text),
          instrumental: !!lyr.instrumental,
          preferExternal: !!lyr.preferExternal,
          offsetSec: Number(lyr.offsetSec) || 0,
          hasOffset: !!lyr.hasOffset,
          text: lyr.text || '',
          format: lyr.format || '',
          source: lyr.source || '服务端歌词',
        } : null;
        if (srvMeta) serverLyricsCache.set(key, srvMeta);
        if (srvMeta?.instrumental) {
          applyLoadedLyricsResult(lrcTrack, {
            status: 'instrumental',
            lines: [],
            synced: false,
            source: '服务端纯音乐标记（已同步电脑端）',
          });
          return;
        }
      }

      const res = await window.LyricsEngine.loadLyricsForTrack(lrcTrack, {
        strict: true,
        allowOnline: true,
        forceRefreshLocal,
      });
      if (seq !== state.lyricsLoadSeq) return;
      if (state.trackIdLoaded !== tr.id) return;
      if (srvMeta?.hasOffset && res?.status === 'loaded' && res.synced) {
        res.delaySec = srvMeta.offsetSec;
      }
      applyLoadedLyricsResult(lrcTrack, res);
      if (srvMeta?.hasOffset && res?.status === 'loaded' && res.synced) {
        state.lyricOffsetSec = srvMeta.offsetSec;
        updateLyricsStatusUi();
        if (state.showLyrics) syncLyricHighlight(state.playback.position || 0, true);
      }
    } catch {
      if (seq !== state.lyricsLoadSeq) return;
      state.lyricsObj = { status: 'not_found', lines: [], synced: false, source: '' };
      renderLyricsDom();
    }
  }

  // ==================== 480-pt Waveform Canvas ====================
  function drawWaveform() {
    const canvas = $('waveform-canvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(rect.width * dpr);
    const ch = Math.round(rect.height * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw; canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);

    const dur = Number(state.playback.duration) || 0;
    const pos = Number(state.playback.position) || 0;
    const ratio = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
    const [ar, ag, ab] = state.accentRgb;

    const wf = state.waveform;
    if (Array.isArray(wf) && wf.length >= 16) {
      const bars = Math.min(wf.length, Math.max(48, Math.floor(rect.width / 3.8)));
      const step = cw / bars;
      const barW = Math.max(1.8 * dpr, step * 0.6);
      const midY = ch / 2;
      const split = Math.floor(ratio * bars);

      for (let i = 0; i < bars; i++) {
        const b0 = Math.floor((i / bars) * wf.length);
        const b1 = Math.max(b0 + 1, Math.floor(((i + 1) / bars) * wf.length));
        let peak = 0;
        for (let k = b0; k < b1; k++) peak = Math.max(peak, Math.abs(wf[k]));
        const h = Math.max(3 * dpr, Math.pow(peak, 0.82) * (ch * 0.84));
        const x = i * step + (step - barW) * 0.5;
        ctx.fillStyle = i <= split ? `rgba(${ar},${ag},${ab},0.96)` : 'rgba(255,255,255,0.22)';
        ctx.beginPath();
        ctx.roundRect(x, midY - h / 2, barW, h, barW / 2);
        ctx.fill();
      }
    } else {
      const cy = ch / 2;
      const trackH = 4 * dpr;
      ctx.fillStyle = 'rgba(255,255,255,0.18)';
      ctx.beginPath();
      ctx.roundRect(0, cy - trackH / 2, cw, trackH, trackH / 2);
      ctx.fill();

      const fillW = Math.max(trackH, ratio * cw);
      ctx.fillStyle = `rgb(${ar},${ag},${ab})`;
      ctx.beginPath();
      ctx.roundRect(0, cy - trackH / 2, fillW, trackH, trackH / 2);
      ctx.fill();
    }
  }

  // ==================== Native State Renderer ====================
  function onNativeState(st) {
    if (!st || typeof st !== 'object') return;
    state.playback = st;
    const tr = st.track || null;

    // Top Output Pill
    const pill = $('btn-output-pill');
    const pillTxt = $('output-pill-text');
    if (pill && pillTxt) {
      pillTxt.textContent = st.outputBadge || '本机直出';
      pill.classList.toggle('exclusive', st.activeSink === 'USB_UAC' || st.activeSink === 'ANDROID_BITPERF');
      pill.classList.toggle('dlna', st.outputRoute === 'DLNA_CAST');
    }

    // Play/Pause button & cover animation
    const iconPlay = $('icon-play');
    if (iconPlay) {
      iconPlay.innerHTML = st.playing
        ? '<rect x="6" y="5" width="4.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.2"/>'
        : '<path d="M8 5v14l11-7z"/>';
    }
    $('cover-frame')?.classList.toggle('paused', !st.playing);

    // Times & Waveform
    $('time-cur').textContent = fmtTime(st.position);
    $('time-dur').textContent = fmtTime(st.duration || tr?.duration || 0);
    drawWaveform();
    syncLyricHighlight(st.position || 0);

    // Volume / Bit-Perfect Fixed indicator
    const volRow = $('volume-row');
    const isFixedBitPerf = (st.activeSink === 'USB_UAC' && (st.usbFixedVolume || st.activeIsDop))
      || st.activeSink === 'ANDROID_BITPERF';
    if (volRow) {
      volRow.classList.toggle('fixed-bitperf', isFixedBitPerf);
      $('vol-slider').value = String(st.volume ?? 100);
      $('vol-label').textContent = isFixedBitPerf
        ? (st.activeIsDop ? 'DoP 100%' : '满电平 100%')
        : `${st.volume ?? 100}%`;
    }

    // Play mode indicator
    const modeBtn = $('btn-mode');
    if (modeBtn) {
      modeBtn.classList.toggle('active', st.playMode !== 'order');
      modeBtn.title = st.playMode === 'shuffle' ? '随机播放' : (st.playMode === 'repeat_one' ? '单曲循环' : '顺序播放');
    }

    // Track switched -> reload cover, lyrics, waveform
    if (tr && tr.id !== state.trackIdLoaded) {
      state.trackIdLoaded = tr.id;
      $('now-title').textContent = tr.title || '未知曲目';
      $('now-artist').textContent = tr.album ? `${tr.artist} · ${tr.album}` : (tr.artist || '');
      $('hires-badge')?.classList.toggle('hidden', !tr.isHiRes && !tr.isDsd);
      $('btn-now-fav')?.classList.toggle('active', !!tr.favorite);

      const fmtParts = [tr.codec || tr.ext?.toUpperCase()];
      if (tr.sampleRate) fmtParts.push(fmtSr(tr.sampleRate));
      if (tr.bitDepth) fmtParts.push(tr.isDsd ? '1-bit DSD' : `${tr.bitDepth}-bit`);
      $('spec-format').textContent = fmtParts.filter(Boolean).join(' · ') || '无损';

      const img = $('now-cover');
      const empty = $('now-cover-empty');
      const safeCover = toSafeCoverUrl(tr.coverUrl);
      if (safeCover) {
        img.onload = () => {
          img.classList.remove('hidden');
          empty.classList.add('hidden');
          $('ambient-bg').style.backgroundImage = `url("${safeCover}")`;
          extractAccentFromImg(img);
        };
        img.onerror = () => {
          img.classList.add('hidden');
          empty.classList.remove('hidden');
          $('ambient-bg').style.backgroundImage = '';
        };
        img.src = safeCover;
      } else {
        img.classList.add('hidden');
        empty.classList.remove('hidden');
        $('ambient-bg').style.backgroundImage = '';
      }

      loadTrackLyricsAndWaveform(tr);
    }

    // Active route spec chip
    const rChip = $('spec-route-chip');
    if (rChip) {
      if (st.activeSink === 'USB_UAC') {
        rChip.textContent = st.activeIsDop ? 'USB DoP 独占' : `USB 独占 ${fmtSr(st.activeSampleRate)}`;
        rChip.classList.remove('hidden');
      } else if (st.activeSink === 'ANDROID_BITPERF') {
        rChip.textContent = 'Bit-Perfect 直通';
        rChip.classList.remove('hidden');
      } else if (st.outputRoute === 'DLNA_CAST') {
        rChip.textContent = 'LAN 无损直推';
        rChip.classList.remove('hidden');
      } else {
        rChip.classList.add('hidden');
      }
    }

    renderOutputSheetState(st);
  }

  async function loadTrackLyricsAndWaveform(tr) {
    state.waveform = null;
    drawWaveform();
    if (!tr) {
      state.lyrics = [];
      state.lyricsObj = null;
      renderLyricsDom();
      return;
    }

    // Always run full multi-source lyrics matcher (works for BOTH PC/NAS streamed tracks & phone-local tracks!)
    const lyricsPromise = loadLyricsForCurrentTrack({ forceRefreshLocal: false });

    // Fetch 480-pt waveform from server when streaming from PC/NAS
    if (!tr.isLocal && state.serverUrl) {
      apiGet(`/api/waveform/${encodeURIComponent(tr.id)}`).then((wf) => {
        if (state.trackIdLoaded !== tr.id) return;
        if (wf?.found && Array.isArray(wf.rms)) {
          state.waveform = wf.rms;
          drawWaveform();
        }
      }).catch(() => {});
    }
    await lyricsPromise;
  }

  function renderOutputSheetState(st) {
    const dac = st.usbDac;
    const usbBadge = $('usb-status-badge');
    const usbDetail = $('usb-dac-detail');
    if (usbBadge && usbDetail) {
      if (!dac) {
        usbBadge.textContent = '未插入';
        usbBadge.className = 'badge';
        usbDetail.textContent = '插入 USB DAC（台式解码耳放 / 数字界面 / 便携小尾巴）后可一键开启硬件独占，彻底绕过安卓 SRC。';
      } else if (!dac.hasPermission) {
        usbBadge.textContent = '待授权独占';
        usbBadge.className = 'badge warn';
        usbDetail.textContent = `已识别 ${dac.productName}（VID:${dac.vendorId} PID:${dac.productId}），点击下方按钮授予 USB 独占权限。`;
      } else {
        usbBadge.textContent = st.activeSink === 'USB_UAC' ? '独占运行中' : `UAC${dac.uacVersion} 就绪`;
        usbBadge.className = 'badge ok';
        const rates = (dac.supportedRates || []).slice(0, 6).map(fmtSr).join(' / ');
        usbDetail.textContent = `${dac.productName} · UAC${dac.uacVersion} · 最高 ${dac.maxBitDepth}-bit · 支持 ${rates || '44.1k~384k'}`;
      }
    }

    $('btn-usb-exclusive')?.classList.toggle('active', st.outputRoute === 'USB_EXCLUSIVE' || st.activeSink === 'USB_UAC');
    $('btn-android-bp')?.classList.toggle('active', st.outputRoute === 'ANDROID_BITPERF' || st.activeSink === 'ANDROID_BITPERF');
    $('btn-local-std')?.classList.toggle('active', st.outputRoute === 'LOCAL_AUTO' && st.activeSink === 'AUDIOTRACK');

    const chkFixed = $('chk-usb-fixed');
    const chkDop = $('chk-usb-dop');
    const chkGap = $('chk-dlna-gapless');
    const chkDsd = $('chk-dlna-dsd');
    if (chkFixed) chkFixed.checked = !!st.usbFixedVolume;
    if (chkDop) chkDop.checked = !!st.usbPreferDop;
    if (chkGap) chkGap.checked = !!st.dlnaGapless;
    if (chkDsd) chkDsd.checked = !!st.dlnaPreferDsd;

    renderDlnaList();
  }

  function renderDlnaList() {
    const box = $('dlna-list');
    if (!box) return;
    const activeId = state.playback?.activeDlna?.id || '';
    if (!state.dlnaDevices.length) {
      box.innerHTML = '<div class="empty-hint">暂未发现 DLNA 渲染器（请确认设备已开机并处于同一局域网）</div>';
      return;
    }
    box.innerHTML = state.dlnaDevices.map((d) => {
      const active = state.playback.outputRoute === 'DLNA_CAST' && d.id === activeId;
      const caps = [d.supportsFlac ? 'FLAC' : '', d.supportsWav ? 'WAV' : '', d.supportsDsd ? 'DSD' : ''].filter(Boolean).join(' · ');
      return `
        <div class="dev-item${active ? ' active' : ''}" data-dlna-id="${esc(d.id)}">
          <div class="dev-info">
            <div class="dev-name">${d.isHiFiPriority ? '★ ' : ''}${esc(d.friendlyName)}</div>
            <div class="dev-meta">${esc(d.host)}${caps ? ` · ${caps}` : ''}${active ? ' · 正在无损直推' : ''}</div>
          </div>
          <button class="mini-btn${active ? '' : ' primary'}" type="button">${active ? '切回本机' : '投放'}</button>
        </div>
      `;
    }).join('');

    box.querySelectorAll('.dev-item').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.dataset.dlnaId;
        const active = state.playback.outputRoute === 'DLNA_CAST' && state.playback?.activeDlna?.id === id;
        if (active) {
          N?.selectOutputRoute?.('LOCAL_AUTO', '');
          toast('已切回本机播放');
        } else {
          const dev = state.dlnaDevices.find((x) => x.id === id);
          N?.selectOutputRoute?.('DLNA_CAST', id);
          if (dev?.location) N?.saveConfig?.(JSON.stringify({ lastDlnaLocation: dev.location }));
          toast(`已切换投放至 ${dev?.friendlyName || 'DLNA 设备'}`);
        }
      });
    });
  }

  // ==================== Library Rendering & Dual-URL Auto-Switch ====================
  function startServerKeepalive() {
    if (state.keepaliveTimer) clearInterval(state.keepaliveTimer);
    state.keepaliveTimer = setInterval(() => {
      if (state.serverOnline && state.serverUrl) {
        apiGet('/api/ping', 4000).catch(() => {});
      }
    }, 25000);
  }

  function updateServerBadgeUi() {
    const badge = $('server-mode-badge');
    const sub = $('server-perm-sub');
    if (badge) {
      if (!state.serverOnline) {
        badge.textContent = '未连入';
        badge.className = 'badge';
      } else {
        const route = state.isRemoteRoute ? '异地' : '局域网';
        const perm = state.serverCanWrite ? '可写' : '只读';
        badge.textContent = `${route} · ${perm}`;
        badge.className = state.serverCanWrite ? 'badge warn' : 'badge ok';
      }
    }
    if (sub) {
      sub.textContent = state.serverOnline
        ? `已连入 ${state.serverName || state.serverUrl} · ${state.serverCanWrite ? '后门可写模式' : '默认严格只读（不回写服务端）'}`
        : '默认严格只读不回写 · 局域网与 EasyTier 异地自动切换';
    }
  }

  async function connectServer(url, silent = false, isRemote = false) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    if (!clean) return false;
    const info = await apiGetUrl(`${clean}/api/info`, isRemote ? 5500 : 1600);
    if (info && info.ok) {
      state.serverUrl = clean;
      state.isRemoteRoute = !!isRemote;
      state.serverOnline = true;
      state.serverCanWrite = info.canWrite === true;
      state.serverName = info.name || clean;
      $('server-dot')?.classList.add('online');
      N?.saveConfig?.(JSON.stringify({
        activeServerUrl: clean,
        isRemoteRoute: !!isRemote,
      }));
      updateServerBadgeUi();
      startServerKeepalive();
      if (!silent) {
        toast(`已连接 ${info.name}（${isRemote ? '异地' : '局域网'} · ${state.serverCanWrite ? '后门可写' : '只读模式'} · ${info.trackCount} 首）`);
      }
      await loadLibraryView();
      return true;
    }
    return false;
  }

  async function connectBestAvailableServer(silent = false) {
    const lan = String(state.lanServerUrl || '').trim().replace(/\/+$/, '');
    const rem = String(state.remoteServerUrl || '').trim().replace(/\/+$/, '');
    if (lan && await connectServer(lan, silent, false)) return true;
    if (rem && rem !== lan && await connectServer(rem, silent, true)) return true;
    state.serverOnline = false;
    state.serverCanWrite = false;
    $('server-dot')?.classList.remove('online');
    updateServerBadgeUi();
    if (!silent) toast('连接失败，请确认 NAS/电脑已启动且 EasyTier 隧道在线');
    return false;
  }

  async function discoverAndAutoConnect(silent = false) {
    const list = await callNativeAsync('discoverServersAsync');
    const arr = Array.isArray(list) ? list : [];
    const box = $('server-found-list');
    if (box) {
      if (!arr.length) {
        box.innerHTML = '<div class="empty-hint">未自动发现电脑端，请确认已运行 Start-Foomini-Cast.bat 并放行防火墙 18499 端口</div>';
      } else {
        box.innerHTML = arr.map((s) => `
          <div class="dev-item" data-srv-url="${esc(s.url)}">
            <div class="dev-info">
              <div class="dev-name">${esc(s.name)}</div>
              <div class="dev-meta">${esc(s.url)} · ${s.trackCount || 0} 首曲目</div>
            </div>
            <button class="mini-btn primary" type="button">连接</button>
          </div>
        `).join('');
        box.querySelectorAll('.dev-item').forEach((el) => {
          el.addEventListener('click', async () => {
            state.lanServerUrl = el.dataset.srvUrl || '';
            if ($('inp-server-url')) $('inp-server-url').value = state.lanServerUrl;
            N?.saveConfig?.(JSON.stringify({ serverUrl: state.lanServerUrl }));
            if (await connectServer(state.lanServerUrl, false, false)) closeSheet('sheet-server');
          });
        });
      }
    }
    if (!state.serverOnline && arr.length > 0) {
      state.lanServerUrl = arr[0].url;
      if ($('inp-server-url')) $('inp-server-url').value = state.lanServerUrl;
      N?.saveConfig?.(JSON.stringify({ serverUrl: state.lanServerUrl }));
      await connectServer(arr[0].url, silent, false);
    }
  }

  async function loadLibraryView() {
    const listEl = $('lib-list');
    const crumb = $('lib-breadcrumb');
    if (!listEl) return;

    if (state.libTab === 'local') {
      crumb.classList.add('hidden');
      const arr = await callNativeAsync('scanLocalAudioAsync');
      state.localTracks = Array.isArray(arr) ? arr : [];
      const q = state.searchQuery.toLowerCase();
      const filtered = q ? state.localTracks.filter((t) => `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q)) : state.localTracks;
      renderTrackRows(filtered);
      return;
    }

    if (!state.serverOnline) {
      crumb.classList.add('hidden');
      listEl.innerHTML = `
        <div class="empty-card">
          <p>尚未连接到电脑端 Foomini 曲库</p>
          <button id="btn-lib-connect-2" class="glass-btn primary" type="button">扫描 / 连接电脑</button>
        </div>
      `;
      $('btn-lib-connect-2')?.addEventListener('click', () => openSheet('sheet-server'));
      return;
    }

    if (state.searchQuery.trim() && !state.libContext) {
      crumb.classList.add('hidden');
      const res = await apiGet(`/api/tracks?q=${encodeURIComponent(state.searchQuery.trim())}&limit=200`);
      state.libTracks = res?.tracks || [];
      renderTrackRows(state.libTracks);
      return;
    }

    if (state.libTab === 'favorites') {
      crumb.classList.add('hidden');
      const res = await apiGet(`/api/tracks?favOnly=true&limit=500${state.searchQuery ? `&q=${encodeURIComponent(state.searchQuery)}` : ''}`);
      state.libTracks = res?.tracks || [];
      renderTrackRows(state.libTracks);
      return;
    }

    if (state.libContext) {
      crumb.classList.remove('hidden');
      $('lib-crumb-title').textContent = state.libContext.title;
      const q = state.searchQuery ? `&q=${encodeURIComponent(state.searchQuery)}` : '';
      const path = state.libContext.type === 'playlist'
        ? `/api/playlists/${encodeURIComponent(state.libContext.id)}/tracks?limit=500${q}`
        : `/api/tracks?album=${encodeURIComponent(state.libContext.id)}&limit=500${q}`;
      const res = await apiGet(path);
      state.libTracks = res?.tracks || [];
      renderTrackRows(state.libTracks);
      return;
    }

    crumb.classList.add('hidden');
    if (state.libTab === 'playlists') {
      const res = await apiGet('/api/playlists');
      state.playlists = res?.playlists || [];
      listEl.innerHTML = state.playlists.map((p) => `
        <div class="row-item" data-pl-id="${esc(p.id)}" data-pl-name="${esc(p.name)}">
          <img class="row-thumb" src="${esc(toSafeCoverUrl(p.coverUrl))}" onerror="this.style.visibility='hidden'" />
          <div class="row-info">
            <div class="row-title">${esc(p.name)}</div>
            <div class="row-sub">${p.trackCount} 首曲目</div>
          </div>
          <span class="row-tag">›</span>
        </div>
      `).join('') || '<div class="empty-hint">暂无歌单</div>';
      listEl.querySelectorAll('[data-pl-id]').forEach((el) => {
        el.addEventListener('click', () => {
          state.libContext = { type: 'playlist', id: el.dataset.plId, title: el.dataset.plName };
          loadLibraryView();
        });
      });
    } else if (state.libTab === 'albums') {
      const res = await apiGet('/api/albums');
      state.albums = res?.albums || [];
      listEl.innerHTML = state.albums.slice(0, 200).map((a) => `
        <div class="row-item" data-alb-name="${esc(a.name)}">
          <img class="row-thumb" src="${esc(toSafeCoverUrl(a.coverUrl))}" onerror="this.style.visibility='hidden'" />
          <div class="row-info">
            <div class="row-title">${esc(a.name)}</div>
            <div class="row-sub">${esc(a.artist || '群星')} · ${a.trackCount} 首</div>
          </div>
          ${a.isDsd ? '<span class="row-tag dsd">DSD</span>' : (a.isHiRes ? '<span class="row-tag hr">Hi-Res</span>' : '')}
        </div>
      `).join('') || '<div class="empty-hint">暂无专辑</div>';
      listEl.querySelectorAll('[data-alb-name]').forEach((el) => {
        el.addEventListener('click', () => {
          state.libContext = { type: 'album', id: el.dataset.albName, title: el.dataset.albName };
          loadLibraryView();
        });
      });
    }
  }

  function renderTrackRows(tracks) {
    const listEl = $('lib-list');
    if (!tracks.length) {
      listEl.innerHTML = '<div class="empty-hint">没有匹配的曲目</div>';
      return;
    }
    const curId = state.playback?.track?.id || '';
    listEl.innerHTML = tracks.map((t, idx) => {
      const tag = t.isDsd
        ? '<span class="row-tag dsd">DSD</span>'
        : (t.isHiRes ? '<span class="row-tag hr">HR</span>' : `<span class="row-tag">${esc((t.ext || t.codec || '').toUpperCase().slice(0, 4))}</span>`);
      const favDot = t.favorite ? '<span class="row-heart" title="红心收藏">♥</span>' : '';
      return `
        <div class="row-item${t.id === curId ? ' playing' : ''}" data-tr-idx="${idx}">
          <img class="row-thumb" loading="lazy" src="${esc(toSafeCoverUrl(t.coverUrl))}" onerror="this.style.visibility='hidden'" />
          <div class="row-info">
            <div class="row-title">${esc(t.title)}</div>
            <div class="row-sub">${esc(t.artist)} · ${fmtTime(t.duration)}</div>
          </div>
          ${favDot}
          ${tag}
        </div>
      `;
    }).join('');
    listEl.querySelectorAll('[data-tr-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        const idx = parseInt(el.dataset.trIdx, 10);
        N?.setQueueAndPlay?.(JSON.stringify(tracks), idx, state.serverUrl);
        switchNav('now');
      });
    });
  }

  // ==================== Navigation & Sheets ====================
  function switchNav(name) {
    document.querySelectorAll('.nav-tab[data-nav]').forEach((b) => b.classList.toggle('active', b.dataset.nav === name));
    $('view-now')?.classList.toggle('active', name === 'now');
    $('view-lib')?.classList.toggle('active', name === 'lib');
    if (name === 'lib') loadLibraryView();
  }

  function openSheet(id) {
    $(id)?.classList.remove('hidden');
    if (id === 'sheet-output' && !state.dlnaDevices.length) scanDlna();
    if (id === 'sheet-server') discoverAndAutoConnect(true);
    if (id === 'sheet-queue') renderQueueSheet();
  }

  function closeSheet(id) {
    $(id)?.classList.add('hidden');
  }

  async function scanDlna() {
    const box = $('dlna-list');
    if (box) box.innerHTML = '<div class="empty-hint">正在通过 SSDP 扫描局域网 DLNA / UPnP 设备…</div>';
    const arr = await callNativeAsync('scanDlnaAsync');
    state.dlnaDevices = Array.isArray(arr) ? arr : [];
    renderDlnaList();
  }

  function renderQueueSheet() {
    const raw = N?.getQueue?.();
    let q = [];
    try { q = JSON.parse(raw || '[]'); } catch {}
    $('queue-sub').textContent = `${q.length} 首曲目`;
    const box = $('queue-list');
    const curIdx = state.playback?.queueIndex ?? -1;
    if (!q.length) {
      box.innerHTML = '<div class="empty-hint">当前队列为空</div>';
      return;
    }
    box.innerHTML = q.map((t, i) => `
      <div class="dev-item${i === curIdx ? ' active' : ''}" data-q-idx="${i}">
        <div class="dev-info">
          <div class="dev-name">${esc(t.title)}</div>
          <div class="dev-meta">${esc(t.artist)} · ${fmtTime(t.duration)}</div>
        </div>
      </div>
    `).join('');
    box.querySelectorAll('[data-q-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        N?.playQueueIndex?.(parseInt(el.dataset.qIdx, 10));
        closeSheet('sheet-queue');
      });
    });
  }

  // ==================== Event Bindings ====================
  function bindUi() {
    document.querySelectorAll('.nav-tab[data-nav]').forEach((b) => {
      b.addEventListener('click', () => switchNav(b.dataset.nav));
    });
    $('btn-nav-cast')?.addEventListener('click', () => openSheet('sheet-output'));
    $('btn-output-pill')?.addEventListener('click', () => openSheet('sheet-output'));
    $('btn-server-open')?.addEventListener('click', () => openSheet('sheet-server'));
    $('btn-lib-connect')?.addEventListener('click', () => openSheet('sheet-server'));
    $('btn-queue')?.addEventListener('click', () => openSheet('sheet-queue'));

    document.querySelectorAll('[data-close-sheet]').forEach((b) => {
      b.addEventListener('click', () => closeSheet(b.dataset.closeSheet));
    });
    document.querySelectorAll('.sheet-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => { if (e.target === bg) bg.classList.add('hidden'); });
    });

    // Cover <-> Lyrics gestures:
    // - Tap cover -> open lyrics
    // - Tap lyrics (any non-scroll short tap) -> return to cover
    // - Long-press lyrics (460ms hold without moving >10px, or right-click) -> open lyrics search & delay sheet
    function setShowLyrics(show) {
      state.showLyrics = !!show;
      $('cover-stage')?.classList.toggle('hidden', state.showLyrics);
      $('lyrics-stage')?.classList.toggle('hidden', !state.showLyrics);
      if (state.showLyrics) syncLyricHighlight(state.playback.position || 0, true);
    }

    $('cover-stage')?.addEventListener('click', () => {
      setShowLyrics(true);
    });

    const lyricsStage = $('lyrics-stage');
    if (lyricsStage) {
      let lpTimer = null;
      let lpFired = false;
      let ptrMoved = false;
      let ptrActive = false;
      let startX = 0;
      let startY = 0;
      let suppressNextClickUntil = 0;

      const cancelLp = () => {
        if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
      };

      const onPressStart = (x, y) => {
        cancelLp();
        ptrActive = true;
        lpFired = false;
        ptrMoved = false;
        startX = x;
        startY = y;
        lpTimer = setTimeout(() => {
          lpTimer = null;
          if (!ptrActive || ptrMoved) return;
          lpFired = true;
          suppressNextClickUntil = Date.now() + 700;
          try { navigator.vibrate?.(18); } catch {}
          openLyricsSearchSheet();
        }, 460);
      };

      const onPressMove = (x, y) => {
        if (!ptrActive) return;
        if (Math.hypot(x - startX, y - startY) > 10) {
          ptrMoved = true;
          cancelLp();
        }
      };

      const onPressEnd = () => {
        cancelLp();
        if (ptrMoved || lpFired) {
          suppressNextClickUntil = Date.now() + 450;
        }
        ptrActive = false;
      };

      $('lyrics-scroll')?.addEventListener('scroll', () => {
        if (ptrActive) {
          ptrMoved = true;
          cancelLp();
        }
      }, { passive: true });

      lyricsStage.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        onPressStart(e.clientX, e.clientY);
      }, { passive: true });
      lyricsStage.addEventListener('pointermove', (e) => {
        onPressMove(e.clientX, e.clientY);
      }, { passive: true });
      lyricsStage.addEventListener('pointerup', onPressEnd, { passive: true });
      lyricsStage.addEventListener('pointercancel', onPressEnd, { passive: true });

      lyricsStage.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        cancelLp();
        ptrActive = false;
        if (!lpFired) {
          suppressNextClickUntil = Date.now() + 700;
          openLyricsSearchSheet();
        }
      });

      lyricsStage.addEventListener('click', (e) => {
        if (Date.now() < suppressNextClickUntil || lpFired || ptrMoved) {
          e.preventDefault();
          e.stopPropagation();
          lpFired = false;
          ptrMoved = false;
          return;
        }
        setShowLyrics(false);
      });
    }

    // Lyrics Search & Delay Sheet actions
    $('btn-lrc-delay-minus')?.addEventListener('click', () => adjustLyricOffset(-0.1, false));
    $('btn-lrc-delay-reset')?.addEventListener('click', () => adjustLyricOffset(0, true));
    $('btn-lrc-delay-plus')?.addEventListener('click', () => adjustLyricOffset(0.1, false));
    $('btn-lrc-rematch')?.addEventListener('click', async () => {
      const lrcTrack = getCurrentLyricsTrack();
      if (!lrcTrack) return;
      serverLyricsCache.delete(lrcTrack.path);
      toast('正在重新自动匹配歌词…');
      await loadLyricsForCurrentTrack({ forceRefreshLocal: true });
    });
    $('btn-lrc-inst')?.addEventListener('click', () => toggleManualInstrumental());
    $('btn-lrc-search')?.addEventListener('click', () => runManualLyricsSearch());
    ['inp-lrc-title', 'inp-lrc-artist'].forEach((id) => {
      $(id)?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') runManualLyricsSearch();
      });
    });

    // Transport
    $('btn-play')?.addEventListener('click', () => N?.togglePlayPause?.());
    $('btn-prev')?.addEventListener('click', () => N?.previous?.());
    $('btn-next')?.addEventListener('click', () => N?.next?.());
    $('btn-mode')?.addEventListener('click', () => {
      const order = ['order', 'shuffle', 'repeat_one'];
      const cur = order.indexOf(state.playback.playMode || 'order');
      const nextMode = order[(cur + 1) % order.length];
      N?.setPlayMode?.(nextMode);
      toast(nextMode === 'shuffle' ? '随机播放' : (nextMode === 'repeat_one' ? '单曲循环' : '顺序播放'));
    });

    // Favorite toggle (strictly read-only unless server backdoor is explicitly unlocked!)
    $('btn-now-fav')?.addEventListener('click', async () => {
      const tr = state.playback?.track;
      if (!tr || tr.isLocal) return;
      if (!state.serverCanWrite) {
        toast('当前为只读模式（服务端未开启红心回写权限）');
        return;
      }
      const r = await apiPost('/api/favorites/toggle', { trackId: tr.id });
      if (r?.ok) {
        tr.favorite = !!r.favorite;
        const hit = state.libTracks.find((x) => x.id === tr.id);
        if (hit) hit.favorite = !!r.favorite;
        $('btn-now-fav').classList.toggle('active', !!r.favorite);
        toast(r.favorite ? '已加入红心收藏' : '已取消红心');
      } else {
        toast('服务端拒绝写入（只读模式）');
      }
    });

    // Waveform Seek
    const wfWrap = $('waveform-wrap');
    const handleSeekPtr = (e) => {
      const dur = Number(state.playback.duration) || Number(state.playback?.track?.duration) || 0;
      if (dur <= 0) return;
      const rect = wfWrap.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      N?.seekTo?.(ratio * dur);
    };
    wfWrap?.addEventListener('click', handleSeekPtr);

    // Volume
    $('vol-slider')?.addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      $('vol-label').textContent = `${v}%`;
      N?.setVolume?.(v);
    });

    // USB Exclusive & Bit-Perfect actions
    $('btn-usb-exclusive')?.addEventListener('click', () => {
      const dac = state.playback?.usbDac;
      if (!dac) { toast('未检测到 USB DAC，请检查 OTG 线缆连接'); return; }
      if (!dac.hasPermission) {
        N?.requestUsbPermission?.();
        toast('请在系统弹窗中允许 Foomini 独占访问 USB 音频设备');
      }
      N?.selectOutputRoute?.('USB_EXCLUSIVE', '');
    });
    $('btn-android-bp')?.addEventListener('click', () => {
      N?.selectOutputRoute?.('ANDROID_BITPERF', '');
      toast('已切换至 Android 14+ 系统原生 Bit-Perfect');
    });
    $('btn-local-std')?.addEventListener('click', () => {
      N?.selectOutputRoute?.('LOCAL_AUTO', '');
      toast('已切换至本机直出模式');
    });

    const saveAudioPrefs = () => {
      N?.saveConfig?.(JSON.stringify({
        usbFixedVolume: !!$('chk-usb-fixed')?.checked,
        usbPreferDop: !!$('chk-usb-dop')?.checked,
        dlnaPreferDsd: !!$('chk-dlna-dsd')?.checked,
        dlnaGapless: !!$('chk-dlna-gapless')?.checked,
      }));
    };
    ['chk-usb-fixed', 'chk-usb-dop', 'chk-dlna-dsd', 'chk-dlna-gapless'].forEach((id) => {
      $(id)?.addEventListener('change', saveAudioPrefs);
    });

    // DLNA actions
    $('btn-dlna-scan')?.addEventListener('click', scanDlna);
    $('btn-dlna-add')?.addEventListener('click', async () => {
      const url = $('inp-dlna-manual')?.value?.trim();
      if (!url) return;
      const res = await callNativeAsync('addManualDlnaAsync', url);
      if (res?.ok && res.device) {
        if (!state.dlnaDevices.some((d) => d.id === res.device.id)) state.dlnaDevices.unshift(res.device);
        renderDlnaList();
        $('inp-dlna-manual').value = '';
        toast(`已添加设备：${res.device.friendlyName}`);
      } else {
        toast('无法解析该设备的描述 XML');
      }
    });

    // Server actions (Dual LAN + EasyTier Remote + Quality + Token + Optional Write-Key)
    $('btn-server-scan')?.addEventListener('click', () => discoverAndAutoConnect(false));
    $('btn-server-connect')?.addEventListener('click', async () => {
      state.lanServerUrl = ($('inp-server-url')?.value || '').trim().replace(/\/+$/, '');
      state.remoteServerUrl = ($('inp-remote-url')?.value || '').trim().replace(/\/+$/, '');
      state.streamQuality = $('sel-stream-quality')?.value || 'auto';
      const accessToken = ($('inp-access-token')?.value || '').trim();
      const writeKey = ($('inp-write-key')?.value || '').trim();
      N?.saveConfig?.(JSON.stringify({
        serverUrl: state.lanServerUrl,
        remoteServerUrl: state.remoteServerUrl,
        streamQuality: state.streamQuality,
        accessToken,
        writeKey,
      }));
      if (await connectBestAvailableServer(false)) closeSheet('sheet-server');
    });

    // Library tabs & search
    document.querySelectorAll('[data-lib-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        document.querySelectorAll('[data-lib-tab]').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        state.libTab = b.dataset.libTab;
        state.libContext = null;
        loadLibraryView();
      });
    });
    $('btn-lib-back')?.addEventListener('click', () => {
      state.libContext = null;
      loadLibraryView();
    });
    $('btn-lib-play-all')?.addEventListener('click', () => {
      if (!state.libTracks.length) return;
      N?.setQueueAndPlay?.(JSON.stringify(state.libTracks), 0, state.serverUrl);
      switchNav('now');
    });
    let searchTimer = null;
    $('lib-search')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadLibraryView(), 220);
    });

    window.addEventListener('resize', drawWaveform);
  }

  // Native Event Hook
  window.__foominiOnNativeEvent = (ev, payload) => {
    if (ev === 'state') onNativeState(payload);
    else if (ev === 'usbPermission') {
      toast(payload?.granted ? '已获得 USB DAC 硬件独占权限' : '未授予 USB 独占权限');
    } else if (ev === 'usbAttached') {
      toast('检测到 USB DAC，点击顶部状态栏可启用硬件独占');
    }
  };

  // Boot
  async function boot() {
    bindUi();
    drawWaveform();
    try {
      await window.LyricsEngine?.hydrateSavedLyricOffsets?.();
    } catch {}
    try {
      const cfg = JSON.parse(N?.getSavedConfig?.() || '{}');
      state.lanServerUrl = (cfg.serverUrl || '').trim();
      state.remoteServerUrl = (cfg.remoteServerUrl || '').trim();
      state.streamQuality = cfg.streamQuality || 'auto';
      if ($('inp-server-url')) $('inp-server-url').value = state.lanServerUrl;
      if ($('inp-remote-url')) $('inp-remote-url').value = state.remoteServerUrl;
      if ($('sel-stream-quality')) $('sel-stream-quality').value = state.streamQuality;
      if ($('inp-access-token')) $('inp-access-token').value = cfg.accessToken || '';
      if ($('inp-write-key')) $('inp-write-key').value = cfg.writeKey || '';

      if (state.lanServerUrl || state.remoteServerUrl) {
        await connectBestAvailableServer(true);
      }
      const initSt = JSON.parse(N?.getState?.() || '{}');
      if (initSt && Object.keys(initSt).length) onNativeState(initSt);
    } catch {}
    if (!state.serverOnline) {
      discoverAndAutoConnect(true);
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
