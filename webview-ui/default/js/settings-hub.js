/**
 * GlassCanvas v2 — First-Level WebView2 Quick Settings Menu
 * Primary Sections: 输出 (Output) · SACD · DSP 管理 (DSP Manager) · 详细设置 (Native fb2k Preferences)
 */
(function (global) {
  let hostApi = null;
  let activeTab = 'output'; // 'output' | 'sacd' | 'dsp'
  let cachedDevices = [];
  let cachedOutputConfig = null;
  let cachedDspChain = [];
  let cachedDspAvailable = [];
  let cachedDspPresets = [];
  let cachedActivePresetIdx = -1;
  let cachedComponents = [];
  let outputSearchText = '';
  let dspSearchText = '';

  function esc(s) {
    return hostApi?.escHtml ? hostApi.escHtml(s) : String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function isHost() {
    return !!(hostApi?.getHostAvailable && hostApi.getHostAvailable());
  }

  function normalizeBufferMs(cfg) {
    if (!cfg) return 1000;
    const raw = cfg.bufferLength ?? cfg.milliseconds ?? 1000;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1000;
    // fb2k native bufferLength is in seconds (0.05..2.0 or up to 30.0); values <= 35 are seconds!
    return raw <= 35 ? Math.round(raw * 1000) : Math.round(raw);
  }

  function getDeviceDisplayName(d) {
    const dev = d.deviceName || d.name || d.deviceId || '默认设备';
    const mod = d.outputName || d.output || '';
    if (mod && !dev.toLowerCase().includes(mod.toLowerCase())) {
      return `${mod} : ${dev}`;
    }
    return dev;
  }

  function isDsdDevice(d) {
    const full = `${d.outputName || ''} ${d.deviceName || ''} ${d.name || ''}`.toLowerCase();
    return /dsd|asio|wasapi|exclusive|独占|transcoder/.test(full);
  }

  // ==================== Loaders (Live fb2k + Graceful Preview Fallback) ====================
  async function loadOutputData() {
    if (isHost() && global.fb?.config) {
      const [devRes, cfgRes, rgRes] = await Promise.all([
        global.fb.config.getOutputDevices?.().catch(() => null),
        global.fb.config.getOutputConfig?.().catch(() => null),
        global.fb.replaygain?.getSettings?.().catch(() => null),
      ]);
      cachedDevices = Array.isArray(devRes?.devices) ? devRes.devices : [];
      cachedOutputConfig = (cfgRes && cfgRes.success !== false) ? cfgRes : null;
      renderOutputPanel(rgRes);
    } else {
      cachedDevices = [
        { outputId: 'wasapi-ex', deviceId: 'dac-1', outputName: 'WASAPI (独占)', deviceName: 'USB Hi-Fi DAC (独占事件)', isCurrent: true },
        { outputId: 'asio-dsd', deviceId: 'asio-1', outputName: 'ASIO+DSD', deviceName: 'ASIO+DSD : USB Audio ASIO Driver', isCurrent: false },
        { outputId: 'wasapi-sh', deviceId: 'spk-1', outputName: '默认输出', deviceName: '主声音驱动程序 (WASAPI 共享)', isCurrent: false },
      ];
      cachedOutputConfig = { outputName: 'WASAPI (独占)', deviceName: 'USB Hi-Fi DAC (独占事件)', bufferLength: 1.0, bitDepth: 32, useDither: false, useFades: true };
      renderOutputPanel({ sourceMode: 'album', processingMode: 'gain_and_peak', preampWithRg: 0, preampWithoutRg: -4.0 });
    }
  }

  async function loadDspData() {
    if (isHost() && global.fb?.dsp) {
      const [chainRes, availRes, presetRes] = await Promise.all([
        global.fb.dsp.getChain?.().catch(() => null),
        global.fb.dsp.getAvailable?.().catch(() => null),
        global.fb.dsp.getPresets?.().catch(() => null),
      ]);
      cachedDspChain = Array.isArray(chainRes?.dsps) ? chainRes.dsps : [];
      cachedDspAvailable = Array.isArray(availRes?.dsps) ? availRes.dsps : [];
      cachedDspPresets = Array.isArray(presetRes?.presets) ? presetRes.presets : [];
      cachedActivePresetIdx = typeof presetRes?.selectedIndex === 'number'
        ? presetRes.selectedIndex
        : (typeof chainRes?.activePresetIndex === 'number' ? chainRes.activePresetIndex : -1);
    } else {
      cachedDspChain = [
        { guid: '{DSP-RESAMP}', name: '重采样器 (SoX / PPHS)' },
        { guid: '{DSP-EQ}', name: '均衡器 (Equalizer)' },
      ];
      cachedDspAvailable = [
        { guid: '{DSP-DSD-PROC}', name: 'DSD Processor', hasConfig: true },
        { guid: '{DSP-RESAMP}', name: '重采样器 (SoX / PPHS)', hasConfig: true },
        { guid: '{DSP-EQ}', name: '均衡器 (Equalizer)', hasConfig: true },
        { guid: '{DSP-CROSSFEED}', name: '交叉馈送 (Crossfeed)', hasConfig: true },
        { guid: '{DSP-VST3}', name: 'VST3 音效适配器', hasConfig: true },
        { guid: '{DSP-LIMITER}', name: '高级限制器 (Advanced Limiter)', hasConfig: false },
      ];
      cachedDspPresets = [{ index: 0, name: '直通纯净' }, { index: 1, name: '耳机听感增强' }];
      cachedActivePresetIdx = 0;
    }
    renderDspPanel();
  }

  async function loadSacdData() {
    if (isHost() && global.fb?.config) {
      const [compRes, devRes, chainRes, availRes, cfgRes] = await Promise.all([
        global.fb.config.getComponents?.().catch(() => null),
        global.fb.config.getOutputDevices?.().catch(() => null),
        global.fb.dsp?.getChain?.().catch(() => null),
        global.fb.dsp?.getAvailable?.().catch(() => null),
        global.fb.config.getOutputConfig?.().catch(() => null),
      ]);
      cachedComponents = Array.isArray(compRes?.components) ? compRes.components : [];
      if (Array.isArray(devRes?.devices)) cachedDevices = devRes.devices;
      if (Array.isArray(chainRes?.dsps)) cachedDspChain = chainRes.dsps;
      if (Array.isArray(availRes?.dsps)) cachedDspAvailable = availRes.dsps;
      if (cfgRes && cfgRes.success !== false) cachedOutputConfig = cfgRes;
    } else {
      if (!cachedDevices.length) await loadOutputData();
      if (!cachedDspAvailable.length) await loadDspData();
      cachedComponents = [
        { name: 'Super Audio CD Decoder', fileName: 'foo_input_sacd.dll', version: '1.5.11' },
        { name: 'DSD Processor', fileName: 'foo_dsd_processor.dll', version: '1.3.2' },
        { name: 'ASIO+DSD Output', fileName: 'foo_out_asio+dsd.dll', version: '0.3.7' },
      ];
    }
    renderSacdPanel();
  }

  // ==================== Render: Output Panel ====================
  function renderOutputPanel(rgSettings) {
    const curDev = cachedDevices.find((d) => d.isCurrent);
    const curName = curDev
      ? getDeviceDisplayName(curDev)
      : (cachedOutputConfig ? getDeviceDisplayName(cachedOutputConfig) : '未检测到当前设备');
    const bufMs = normalizeBufferMs(cachedOutputConfig);
    const clampedBuf = Math.max(50, Math.min(2000, bufMs));

    const summaryEl = document.getElementById('sh-out-current-name');
    if (summaryEl) summaryEl.textContent = curName;

    const metaEl = document.getElementById('sh-out-meta');
    if (metaEl) {
      const isAsioMode = /\basio\b|asio\+/i.test(
        `${curDev?.outputName || ''} ${cachedOutputConfig?.outputName || ''} ${curName}`
      );
      const chips = [{ text: `缓冲 ${bufMs} ms` }];
      if (isAsioMode) {
        chips.push({
          text: '驱动自定位深',
          title: 'ASIO 模式下由硬件驱动接管位深与采样容器，foobar2000 的输出格式选项不生效',
        });
      } else if (cachedOutputConfig?.bitDepth) {
        chips.push({ text: `${cachedOutputConfig.bitDepth}-bit` });
      }
      if (cachedOutputConfig?.useDither && !isAsioMode) chips.push({ text: '抖动开' });
      if (cachedOutputConfig?.useFades) chips.push({ text: '淡入淡出开' });
      metaEl.innerHTML = chips
        .map((c) => `<span class="tech-badge"${c.title ? ` title="${esc(c.title)}"` : ''}>${esc(c.text)}</span>`)
        .join('');
    }

    const bufSlider = document.getElementById('sh-out-buf');
    const bufLbl = document.getElementById('sh-out-buf-val');
    if (bufSlider) bufSlider.value = String(clampedBuf);
    if (bufLbl) bufLbl.textContent = `${bufMs} ms`;

    // Render device list
    const listEl = document.getElementById('sh-out-device-list');
    if (listEl) {
      const q = outputSearchText.trim().toLowerCase();
      const filtered = q
        ? cachedDevices.filter((d) => getDeviceDisplayName(d).toLowerCase().includes(q))
        : cachedDevices;
      listEl.innerHTML = '';
      if (!filtered.length) {
        listEl.innerHTML = '<div class="te-empty-hint">未找到匹配的输出设备</div>';
      } else {
        for (const d of filtered) {
          const isCur = !!d.isCurrent;
          const fullLabel = getDeviceDisplayName(d);
          const isDsdCap = /dsd|asio/i.test(fullLabel);
          const row = document.createElement('button');
          row.className = `sh-dev-item${isCur ? ' active' : ''}`;
          row.innerHTML = `
            <span class="sh-dev-radio">${isCur ? '●' : '○'}</span>
            <div class="sh-dev-info">
              <div class="sh-dev-name">${esc(d.deviceName || d.name || fullLabel)}</div>
              <div class="sh-dev-mod">${esc(d.outputName || d.output || '输出驱动')}${isDsdCap ? ' · 支持直出' : ''}</div>
            </div>
            ${isCur ? '<span class="tech-badge hires">当前使用</span>' : '<span class="sh-dev-switch">切换</span>'}
          `;
          row.addEventListener('click', () => selectOutputDevice(d));
          listEl.appendChild(row);
        }
      }
    }

    // Quick ReplayGain settings in Output panel
    if (rgSettings && rgSettings.success !== false) {
      const sMode = document.getElementById('sh-rg-source');
      const pMode = document.getElementById('sh-rg-proc');
      const pWith = document.getElementById('sh-rg-preamp');
      const pWithLbl = document.getElementById('sh-rg-preamp-val');
      if (sMode && rgSettings.sourceMode != null) sMode.value = String(rgSettings.sourceMode);
      if (pMode && rgSettings.processingMode != null) pMode.value = String(rgSettings.processingMode);
      if (pWith && typeof rgSettings.preampWithRg === 'number') {
        pWith.value = String(rgSettings.preampWithRg);
        if (pWithLbl) pWithLbl.textContent = `${rgSettings.preampWithRg >= 0 ? '+' : ''}${rgSettings.preampWithRg.toFixed(1)} dB`;
      }
    }
  }

  async function selectOutputDevice(dev) {
    if (!dev) return;
    if (isHost() && global.fb?.config?.setOutputDevice) {
      const res = await global.fb.config.setOutputDevice(dev.outputId, dev.deviceId).catch(() => null);
      if (res && res.success === false) {
        hostApi.toast(`切换输出设备失败：${res.error || '未知错误'}`);
        return;
      }
      hostApi.toast(`输出设备已切换至：${getDeviceDisplayName(dev)}`);
      await loadOutputData();
      if (activeTab === 'sacd') renderSacdPanel();
    } else {
      cachedDevices.forEach((d) => { d.isCurrent = (d.outputId === dev.outputId && d.deviceId === dev.deviceId); });
      cachedOutputConfig = { ...cachedOutputConfig, outputName: dev.outputName, deviceName: dev.deviceName };
      hostApi.toast(`预览模式：已切换输出至 ${getDeviceDisplayName(dev)}`);
      renderOutputPanel();
      if (activeTab === 'sacd') renderSacdPanel();
    }
  }

  async function applyOutputBuffer(ms) {
    const val = Math.max(50, Math.min(2000, Math.round(ms)));
    const lbl = document.getElementById('sh-out-buf-val');
    if (lbl) lbl.textContent = `${val} ms`;
    if (isHost() && global.fb?.config?.setOutputBuffer) {
      const res = await global.fb.config.setOutputBuffer(val).catch(() => null);
      if (res && res.success === false) {
        hostApi.toast(`设置缓冲失败：${res.error || '范围 50~2000 ms'}`);
        return;
      }
      hostApi.toast(`输出缓冲长度已设为 ${val} ms`);
    } else {
      if (cachedOutputConfig) cachedOutputConfig.bufferLength = val / 1000;
      hostApi.toast(`预览模式：缓冲长度已设为 ${val} ms`);
    }
  }

  // ==================== Render: SACD Panel ====================
  function renderSacdPanel() {
    const track = hostApi?.getCurrentTrack?.();
    const isPlayingDsd = !!(track && (/dsd|dsf|dff|sacd/i.test(track.codec || '') || (track.sampleRate || 0) >= 2000000));

    // Component status badges
    const compBox = document.getElementById('sh-sacd-components');
    if (compBox) {
      const findComp = (rx) => cachedComponents.find((c) => rx.test(`${c.fileName || ''} ${c.filename || ''} ${c.name || ''}`));
      const sacdComp = findComp(/foo_input_sacd|super audio cd/i);
      const dsdProcComp = findComp(/foo_dsd_processor|dsd processor/i);
      const asioDsdComp = findComp(/foo_out_asio\+dsd|asio\+dsd/i);
      const wasapiComp = findComp(/foo_out_wasapis|wasapi/i);
      const makeBadge = (label, comp) => comp
        ? `<span class="tech-badge hires">${esc(label)} v${esc(comp.version || '已安装')}</span>`
        : `<span class="tech-badge">${esc(label)} 未检测到</span>`;
      compBox.innerHTML = [
        makeBadge('SACD 解码器', sacdComp),
        makeBadge('DSD 处理器', dsdProcComp),
        makeBadge('ASIO+DSD', asioDsdComp),
        makeBadge('WASAPI', wasapiComp),
      ].join('');
    }

    // Current track DSD/PCM telemetry
    const streamEl = document.getElementById('sh-sacd-stream');
    if (streamEl) {
      if (track) {
        const srText = track.sampleRate ? hostApi.fmtSampleRate(track.sampleRate) : '-';
        streamEl.innerHTML = `
          <span class="tech-badge ${isPlayingDsd ? 'hires' : ''}">${isPlayingDsd ? 'DSD 音源' : 'PCM 音源'}</span>
          <span>${esc(track.codec || '未知格式')} · ${esc(srText)}${track.channels ? ` · ${track.channels}ch` : ''}</span>
        `;
      } else {
        streamEl.innerHTML = '<span class="tech-badge">未在播放</span><span>播放 .dsf / .dff / SACD ISO 时自动启用 SACD 解码器</span>';
      }
    }

    // DSD Processor DSP quick toggle
    const dsdAvail = cachedDspAvailable.find((d) => /dsd\s*processor|dsd\s*处理器/i.test(d.name || ''));
    const dsdChainIdx = cachedDspChain.findIndex((d) => (dsdAvail && d.guid === dsdAvail.guid) || /dsd\s*processor|dsd\s*处理器/i.test(d.name || ''));
    const dsdToggleBtn = document.getElementById('btn-sh-sacd-dsdproc');
    const dsdStatusEl = document.getElementById('sh-sacd-dsdproc-status');
    if (dsdStatusEl) {
      dsdStatusEl.textContent = dsdChainIdx >= 0 ? '已在 DSP 链中激活' : (dsdAvail ? '已安装，当前未启用' : '未检测到 DSD Processor 插件');
    }
    if (dsdToggleBtn) {
      dsdToggleBtn.disabled = !dsdAvail && dsdChainIdx < 0;
      dsdToggleBtn.textContent = dsdChainIdx >= 0 ? '停用 DSD Processor' : '启用 DSD Processor';
      dsdToggleBtn.className = dsdChainIdx >= 0 ? 'pill-btn danger' : 'pill-btn primary';
      dsdToggleBtn.onclick = async () => {
        if (dsdChainIdx >= 0) {
          await removeDspAt(dsdChainIdx);
        } else if (dsdAvail) {
          await addDspByGuid(dsdAvail.guid, dsdAvail.name);
        }
        await loadSacdData();
      };
    }

    // DSD / Exclusive direct output devices quick picker
    const dsdDevsEl = document.getElementById('sh-sacd-dsd-devices');
    if (dsdDevsEl) {
      const dsdDevs = cachedDevices.filter(isDsdDevice);
      const list = dsdDevs.length ? dsdDevs : cachedDevices;
      dsdDevsEl.innerHTML = '';
      if (!list.length) {
        dsdDevsEl.innerHTML = '<div class="te-empty-hint">暂无可用输出设备</div>';
      } else {
        for (const d of list) {
          const isCur = !!d.isCurrent;
          const row = document.createElement('button');
          row.className = `sh-dev-item${isCur ? ' active' : ''}`;
          row.innerHTML = `
            <span class="sh-dev-radio">${isCur ? '●' : '○'}</span>
            <div class="sh-dev-info">
              <div class="sh-dev-name">${esc(d.deviceName || d.name || '')}</div>
              <div class="sh-dev-mod">${esc(d.outputName || d.output || '')}</div>
            </div>
            ${isCur ? '<span class="tech-badge hires">当前直出</span>' : '<span class="sh-dev-switch">切换</span>'}
          `;
          row.addEventListener('click', () => selectOutputDevice(d));
          dsdDevsEl.appendChild(row);
        }
      }
    }
  }

  // ==================== Render: DSP Manager Panel ====================
  function renderDspPanel() {
    // Presets select
    const presetSel = document.getElementById('sh-dsp-presets');
    if (presetSel) {
      presetSel.innerHTML = '<option value="">— 选择 DSP 预设 —</option>';
      cachedDspPresets.forEach((p, i) => {
        const name = typeof p === 'string' ? p : (p.name || `预设 ${i + 1}`);
        const idx = typeof p === 'object' && typeof p.index === 'number' ? p.index : i;
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = name;
        if (idx === cachedActivePresetIdx) opt.selected = true;
        presetSel.appendChild(opt);
      });
    }

    // Active chain
    const activeBox = document.getElementById('sh-dsp-active-list');
    const activeCnt = document.getElementById('sh-dsp-active-count');
    if (activeCnt) activeCnt.textContent = `${cachedDspChain.length} 个`;
    if (activeBox) {
      activeBox.innerHTML = '';
      if (!cachedDspChain.length) {
        activeBox.innerHTML = '<div class="te-empty-hint">当前未启用任何 DSP（纯直通模式）</div>';
      } else {
        cachedDspChain.forEach((item, idx) => {
          const row = document.createElement('div');
          row.className = 'sh-dsp-row active';
          row.innerHTML = `
            <span class="sh-dsp-idx">${idx + 1}</span>
            <span class="sh-dsp-name" title="${esc(item.guid || '')}">${esc(item.name || item.guid)}</span>
            <div class="sh-dsp-btns">
              <button class="mini-btn btn-up" title="上移" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button class="mini-btn btn-down" title="下移" ${idx === cachedDspChain.length - 1 ? 'disabled' : ''}>↓</button>
              <button class="mini-btn btn-rem" title="移出 DSP 链">×</button>
            </div>
          `;
          row.querySelector('.btn-up').addEventListener('click', () => moveDspItem(idx, idx - 1));
          row.querySelector('.btn-down').addEventListener('click', () => moveDspItem(idx, idx + 1));
          row.querySelector('.btn-rem').addEventListener('click', () => removeDspAt(idx));
          activeBox.appendChild(row);
        });
      }
    }

    // Available DSPs
    const availBox = document.getElementById('sh-dsp-avail-list');
    if (availBox) {
      const q = dspSearchText.trim().toLowerCase();
      const filtered = q
        ? cachedDspAvailable.filter((d) => (d.name || '').toLowerCase().includes(q))
        : cachedDspAvailable;
      availBox.innerHTML = '';
      if (!filtered.length) {
        availBox.innerHTML = '<div class="te-empty-hint">没有匹配的 DSP 插件</div>';
      } else {
        for (const item of filtered) {
          const inChain = cachedDspChain.some((c) => c.guid === item.guid);
          const row = document.createElement('div');
          row.className = 'sh-dsp-row';
          row.innerHTML = `
            <span class="sh-dsp-name">${esc(item.name || item.guid)}${inChain ? ' <em class="sh-in-chain">已启用</em>' : ''}</span>
            <button class="mini-btn accent-btn btn-add">+ 添加</button>
          `;
          row.querySelector('.btn-add').addEventListener('click', () => addDspByGuid(item.guid, item.name));
          availBox.appendChild(row);
        }
      }
    }
  }

  async function addDspByGuid(guid, name) {
    if (!guid) return;
    if (isHost() && global.fb?.dsp?.addDsp) {
      const r = await global.fb.dsp.addDsp(guid).catch(() => null);
      if (r && r.success === false) {
        hostApi.toast(`添加 DSP 失败：${r.error || '未知错误'}`);
        return;
      }
      hostApi.toast(`已添加 DSP：${name || guid}`);
      await loadDspData();
    } else {
      cachedDspChain.push({ guid, name: name || guid });
      hostApi.toast(`预览模式：已添加 DSP ${name || guid}`);
      renderDspPanel();
    }
  }

  async function removeDspAt(idx) {
    if (idx < 0 || idx >= cachedDspChain.length) return;
    const item = cachedDspChain[idx];
    if (isHost() && global.fb?.dsp?.removeDsp) {
      const r = await global.fb.dsp.removeDsp(idx).catch(() => null);
      if (r && r.success === false) {
        hostApi.toast(`移除 DSP 失败：${r.error || '未知错误'}`);
        return;
      }
      hostApi.toast(`已移除 DSP：${item?.name || ''}`);
      await loadDspData();
    } else {
      cachedDspChain.splice(idx, 1);
      hostApi.toast(`预览模式：已移除 DSP ${item?.name || ''}`);
      renderDspPanel();
    }
  }

  async function moveDspItem(from, to) {
    if (to < 0 || to >= cachedDspChain.length || from === to) return;
    if (isHost() && global.fb?.dsp?.moveDsp) {
      const r = await global.fb.dsp.moveDsp(from, to).catch(() => null);
      if (r && r.success === false) {
        hostApi.toast(`移动 DSP 失败：${r.error || '未知错误'}`);
        return;
      }
      await loadDspData();
    } else {
      const [moved] = cachedDspChain.splice(from, 1);
      cachedDspChain.splice(to, 0, moved);
      renderDspPanel();
    }
  }

  async function clearDspChain() {
    if (!cachedDspChain.length) return;
    if (isHost() && global.fb?.dsp?.setChain) {
      const r = await global.fb.dsp.setChain([]).catch(() => null);
      if (r && r.success === false) {
        hostApi.toast(`清空 DSP 链失败：${r.error || '未知错误'}`);
        return;
      }
      hostApi.toast('已清空全部激活的 DSP（切换为纯直通）');
      await loadDspData();
    } else {
      cachedDspChain = [];
      hostApi.toast('预览模式：已清空全部 DSP');
      renderDspPanel();
    }
  }

  async function applySelectedDspPreset() {
    const sel = document.getElementById('sh-dsp-presets');
    if (!sel || sel.value === '') {
      hostApi.toast('请先选择一个 DSP 预设');
      return;
    }
    const idx = parseInt(sel.value, 10);
    if (isHost() && global.fb?.dsp?.applyPreset) {
      const r = await global.fb.dsp.applyPreset(idx).catch(() => null);
      if (r && r.success === false) {
        hostApi.toast(`应用预设失败：${r.error || '未知错误'}`);
        return;
      }
      hostApi.toast(`已应用 DSP 预设：${sel.options[sel.selectedIndex]?.text || ''}`);
      await loadDspData();
    } else {
      cachedActivePresetIdx = idx;
      hostApi.toast(`预览模式：已应用 DSP 预设 ${sel.options[sel.selectedIndex]?.text || ''}`);
      renderDspPanel();
    }
  }

  // ==================== Render: Float & Display Panel ====================
  function renderFloatDisplayPanel() {
    const st = hostApi?.getDisplayState?.() || {};
    const op = Math.max(10, Math.min(100, Number(st.miniFloatOpacity ?? 88)));
    const slider = document.getElementById('sh-float-opacity');
    const lbl = document.getElementById('sh-float-opacity-val');
    if (slider) slider.value = String(op);
    if (lbl) lbl.textContent = `${op}%`;

    const fBtn = document.getElementById('btn-sh-float-toggle');
    if (fBtn) {
      fBtn.textContent = st.miniFloatOpen ? '关闭浮窗' : '开启浮窗';
      fBtn.className = st.miniFloatOpen ? 'pill-btn danger' : 'pill-btn primary';
    }
    const iBtn = document.getElementById('btn-sh-immersive-toggle');
    if (iBtn) {
      iBtn.textContent = st.immersiveMode ? '退出沉浸模式' : '进入沉浸模式';
      iBtn.className = st.immersiveMode ? 'pill-btn danger' : 'pill-btn primary';
    }
    const fsBtn = document.getElementById('btn-sh-fullscreen-toggle');
    if (fsBtn) {
      fsBtn.textContent = st.trueFullscreen ? '退出真全屏 (Esc)' : '开启真全屏 (F11)';
      fsBtn.className = st.trueFullscreen ? 'pill-btn primary' : 'pill-btn';
    }
    const styleSel = document.getElementById('sh-imm-lyric-style');
    if (styleSel) {
      styleSel.value = st.immLyricStyle === 'classic' ? 'classic' : 'artistic';
    }
    const fontSel = document.getElementById('sh-imm-lyric-font');
    if (fontSel) {
      fontSel.value = st.immLyricFont || 'sans';
    }
    const romChk = document.getElementById('sh-imm-romaji');
    if (romChk) {
      romChk.checked = !!st.immShowRomaji;
    }
  }

  // ==================== Render: Network Streaming & DLNA Cast Panel ====================
  const CAST_LOCAL_BASE = 'http://127.0.0.1:18499';
  const CAST_AUTOSTART_KEY = 'glasscanvas.castAutoStart.v1';
  let cachedCastInfo = null;
  let cachedCastDevices = [];
  let castBusy = false;
  let castAutoStartEnabled = false;
  let castAutoStartHydrated = false;

  function loadCastAutoStartLocal() {
    try {
      const raw = localStorage.getItem(CAST_AUTOSTART_KEY);
      if (raw === '1' || raw === 'true') return true;
      if (raw === '0' || raw === 'false') return false;
    } catch {}
    return null;
  }

  function syncCastAutoStartCheckbox() {
    const chk = document.getElementById('chk-sh-cast-autostart');
    if (chk) chk.checked = !!castAutoStartEnabled;
  }

  async function hydrateCastAutoStart() {
    if (castAutoStartHydrated) {
      syncCastAutoStartCheckbox();
      return castAutoStartEnabled;
    }
    const localVal = loadCastAutoStartLocal();
    if (localVal !== null) castAutoStartEnabled = localVal;
    if (isHost() && global.fb?.config?.get) {
      try {
        const res = await global.fb.config.get(CAST_AUTOSTART_KEY);
        if (res?.found && typeof res.value === 'boolean') {
          castAutoStartEnabled = res.value;
          try { localStorage.setItem(CAST_AUTOSTART_KEY, castAutoStartEnabled ? '1' : '0'); } catch {}
        }
      } catch {}
    }
    castAutoStartHydrated = true;
    syncCastAutoStartCheckbox();
    return castAutoStartEnabled;
  }

  async function setCastAutoStart(enabled) {
    castAutoStartEnabled = !!enabled;
    castAutoStartHydrated = true;
    syncCastAutoStartCheckbox();
    try { localStorage.setItem(CAST_AUTOSTART_KEY, castAutoStartEnabled ? '1' : '0'); } catch {}
    if (isHost() && global.fb?.config?.set) {
      await global.fb.config.set(CAST_AUTOSTART_KEY, castAutoStartEnabled).catch(() => {});
    }
  }

  async function castFetchJson(path, opts = {}) {
    const { timeoutMs = 3500, ...fetchOpts } = opts;
    const url = `${CAST_LOCAL_BASE}${path}`;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = (ctrl && timeoutMs > 0) ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, { ...fetchOpts, cache: 'no-store', ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function probeCastOnline(timeoutMs = 1500) {
    try {
      const info = await castFetchJson('/api/info', { timeoutMs });
      return info && info.ok !== false ? info : null;
    } catch {
      return null;
    }
  }

  function renderCastActionControls(busyLabel = '') {
    const toggleBtn = document.getElementById('btn-sh-cast-toggle');
    const copyBtn = document.getElementById('btn-sh-cast-copy');
    const reloadBtn = document.getElementById('btn-sh-cast-reload');
    const scanBtn = document.getElementById('btn-sh-cast-scan');
    const isOnline = !!cachedCastInfo;
    if (toggleBtn) {
      toggleBtn.disabled = !!castBusy;
      if (busyLabel) {
        toggleBtn.textContent = busyLabel;
        toggleBtn.className = 'pill-btn';
      } else if (isOnline) {
        toggleBtn.textContent = '停止网播服务';
        toggleBtn.className = 'pill-btn danger';
      } else {
        toggleBtn.textContent = '一键启动网播';
        toggleBtn.className = 'pill-btn primary';
      }
    }
    if (copyBtn) copyBtn.disabled = !isOnline;
    if (reloadBtn) reloadBtn.disabled = !isOnline || !!castBusy;
    if (scanBtn) scanBtn.disabled = !isOnline || !!castBusy;
    syncCastAutoStartCheckbox();
  }

  async function resolveCastPaths() {
    let rootDir = '';
    try {
      if (global.fb?.misc?.getFoobarPath) {
        const r = await global.fb.misc.getFoobarPath();
        const raw = typeof r === 'string' ? r : (r?.path || r?.value || '');
        if (raw) {
          rootDir = String(raw).replace(/[\\/]+$/, '').replace(/[\\/]foobar2000\.exe$/i, '');
        }
      }
    } catch {}
    if (!rootDir) {
      try {
        if (global.fb?.misc?.getProfilePath) {
          const r = await global.fb.misc.getProfilePath();
          const raw = typeof r === 'string' ? r : (r?.path || r?.value || '');
          if (raw) {
            rootDir = String(raw).replace(/[\\/]+$/, '').replace(/[\\/]profile$/i, '');
          }
        }
      } catch {}
    }
    if (!rootDir) return null;
    const castDir = `${rootDir}\\FoominiCast`;
    return {
      rootDir,
      castDir,
      exePath: `${castDir}\\FoominiCast.exe`,
      vbsPath: `${castDir}\\Start-Foomini-Cast-Hidden.vbs`,
    };
  }

  async function fileExistsSafe(path) {
    if (!path || !global.fb?.file?.exists) return true;
    try {
      const r = await global.fb.file.exists(path);
      return !!(r === true || r?.exists === true);
    } catch {
      return false;
    }
  }

  async function startCastService({ silent = false } = {}) {
    if (castBusy) return false;
    const already = await probeCastOnline(1200);
    if (already) {
      cachedCastInfo = already;
      if (activeTab === 'cast') await loadCastData(false);
      else renderCastActionControls();
      if (!silent) hostApi.toast(`网播服务已在运行（${already.lanUrl || CAST_LOCAL_BASE}）`);
      return true;
    }
    if (!isHost() || !global.fb?.shell?.spawn) {
      if (!silent) hostApi.toast('仅在 foobar2000 桌面宿主中支持直接拉起本地网播服务');
      return false;
    }

    castBusy = true;
    renderCastActionControls('正在启动网播…');
    try {
      const paths = await resolveCastPaths();
      if (!paths) {
        if (!silent) hostApi.toast('无法定位 Foomini 安装目录');
        return false;
      }
      const hasExe = await fileExistsSafe(paths.exePath);
      if (!hasExe) {
        if (!silent) hostApi.toast(`未找到网播服务端：${paths.exePath}`);
        return false;
      }

      const hasVbs = await fileExistsSafe(paths.vbsPath);
      let launched = false;
      if (hasVbs) {
        const res = await global.fb.shell.spawn('wscript.exe', {
          args: ['//B', '//Nologo', paths.vbsPath],
          cwd: paths.castDir,
        }).catch(() => null);
        if (res && res.success !== false) launched = true;
      }
      if (!launched) {
        const res = await global.fb.shell.spawn(paths.exePath, {
          args: [`--root=${paths.rootDir}`, '--port=18499'],
          cwd: paths.castDir,
        }).catch(() => null);
        if (!res || res.success === false) {
          if (!silent) hostApi.toast(`启动网播服务失败：${res?.error || '未知错误'}`);
          return false;
        }
      }

      // Wait for Kestrel HTTP server to come online (typically ~0.4-1.5s)
      const deadline = Date.now() + 10000;
      let info = null;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        info = await probeCastOnline(1000);
        if (info) break;
      }

      if (info) {
        cachedCastInfo = info;
        if (!silent) hostApi.toast(`Foomini Cast 已启动（${info.lanUrl || CAST_LOCAL_BASE}）`);
        return true;
      }
      if (!silent) hostApi.toast('启动超时：请确认已安装 .NET 8 运行时或查看 FoominiCast 目录');
      return false;
    } finally {
      castBusy = false;
      if (activeTab === 'cast') await loadCastData(!!cachedCastInfo);
      else renderCastActionControls();
    }
  }

  async function stopCastService() {
    if (castBusy) return false;
    castBusy = true;
    renderCastActionControls('正在停止…');
    try {
      try {
        await castFetchJson('/api/shutdown', { method: 'POST', timeoutMs: 2500 });
      } catch (e) {
        const stillUp = await probeCastOnline(800);
        if (stillUp) {
          hostApi.toast(`停止失败：${e?.message || '请确认服务端已更新至最新版本'}`);
          return false;
        }
      }

      const deadline = Date.now() + 4500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 220));
        const up = await probeCastOnline(700);
        if (!up) break;
      }

      cachedCastInfo = null;
      cachedCastDevices = [];
      hostApi.toast('已停止 Foomini Cast 网播服务');
      return true;
    } finally {
      castBusy = false;
      await loadCastData(false);
    }
  }

  async function ensureCastAutoStart() {
    const enabled = await hydrateCastAutoStart();
    if (!enabled || !isHost()) return;
    await startCastService({ silent: true });
  }

  function renderRemoteReceiverPanel() {
    const R = global.FoominiRemote;
    if (!R) return;
    const st = R.getStatus();
    const cfg = st.config || {};
    const chk = document.getElementById('chk-sh-remote-enable');
    const lanInp = document.getElementById('inp-sh-remote-lan');
    const wanInp = document.getElementById('inp-sh-remote-wan');
    const qualSel = document.getElementById('sel-sh-remote-quality');
    const tokInp = document.getElementById('inp-sh-remote-token');
    const wkeyInp = document.getElementById('inp-sh-remote-wkey');
    const titleEl = document.getElementById('sh-remote-status-title');
    const badgesEl = document.getElementById('sh-remote-badges');
    const subEl = document.getElementById('sh-remote-sub-info');

    if (chk) chk.checked = !!cfg.enabled;
    if (lanInp && document.activeElement !== lanInp) lanInp.value = cfg.lanUrl || '';
    if (wanInp && document.activeElement !== wanInp) wanInp.value = cfg.remoteUrl || '';
    if (qualSel) qualSel.value = cfg.quality || 'flac';
    if (tokInp && document.activeElement !== tokInp) tokInp.value = cfg.token || '';
    if (wkeyInp && document.activeElement !== wkeyInp) wkeyInp.value = cfg.writeKey || '';

    if (!st.enabled) {
      if (titleEl) titleEl.textContent = '未启用（当前使用本机曲库）';
      if (badgesEl) badgesEl.innerHTML = '<span class="tech-badge">本地模式</span>';
      if (subEl) subEl.textContent = '开启后，本机 Foomini 将保留全部桌面特性（WASAPI/ASIO/DSD、沉浸歌词、桌面词、迷你浮窗、480 点波形），直接连接家里 NAS 并默认只读不回写。';
    } else if (st.connected && st.serverInfo) {
      const info = st.serverInfo;
      if (titleEl) titleEl.textContent = `已连接 · ${info.name || st.baseUrl}（${st.routeLabel || '远程'}）`;
      if (badgesEl) {
        badgesEl.innerHTML = [
          st.canWrite ? '<span class="tech-badge hires">后门可写</span>' : '<span class="tech-badge hires">严格只读</span>',
          `<span class="tech-badge">${esc(info.playlistCount || 0)} 歌单</span>`,
          `<span class="tech-badge">${esc(info.trackCount || 0)} 首</span>`,
          `<span class="tech-badge">${esc(info.cachedWaveformCount || 0)} 波形缓存</span>`,
        ].join('');
      }
      if (subEl) subEl.textContent = `当前通道：${st.baseUrl} · 歌词索引 ${info.indexedLyricCount || 0} 份 · ${st.canWrite ? '已凭写入密钥解锁服务端回写' : '默认只读保护：绝不改动 NAS 任何文件与收藏'}`;
    } else {
      if (titleEl) titleEl.textContent = `连接失败：${st.error || '请确认 NAS 与 EasyTier 已运行'}`;
      if (badgesEl) badgesEl.innerHTML = '<span class="tech-badge">未连入</span>';
      if (subEl) subEl.textContent = '提示：出差或老家电脑可运行 Start-EasyTier-NoTun.bat 转发至 127.0.0.1:18499（免虚拟网卡、不与 Clash 冲突）。';
    }
  }

  function readRemoteConfigFromInputs() {
    return {
      enabled: !!document.getElementById('chk-sh-remote-enable')?.checked,
      lanUrl: (document.getElementById('inp-sh-remote-lan')?.value || '').trim(),
      remoteUrl: (document.getElementById('inp-sh-remote-wan')?.value || '').trim(),
      quality: document.getElementById('sel-sh-remote-quality')?.value || 'flac',
      token: (document.getElementById('inp-sh-remote-token')?.value || '').trim(),
      writeKey: (document.getElementById('inp-sh-remote-wkey')?.value || '').trim(),
    };
  }

  async function loadCastData(forceScan = false) {
    renderRemoteReceiverPanel();
    await hydrateCastAutoStart();
    const titleEl = document.getElementById('sh-cast-status-title');
    const badgesEl = document.getElementById('sh-cast-badges');
    const infoEl = document.getElementById('sh-cast-lan-info');
    try {
      const info = await castFetchJson('/api/info', { timeoutMs: 2200 });
      cachedCastInfo = info;
      if (titleEl) titleEl.textContent = `运行中 · ${info.lanUrl || 'http://127.0.0.1:18499'}`;
      if (badgesEl) {
        badgesEl.innerHTML = [
          `<span class="tech-badge hires">在线</span>`,
          `<span class="tech-badge">${esc(info.trackCount || 0)} 首</span>`,
          `<span class="tech-badge">${esc(info.playlistCount || 0)} 歌单</span>`,
          `<span class="tech-badge">${info.ffmpegReady ? '无损切片/DoP 就绪' : '直传模式'}</span>`,
        ].join('');
      }
      if (infoEl) {
        infoEl.textContent = `手机 App 打开后会自动发现 ${info.lanUrl}（UDP/HTTP 18499），也可手动输入该地址直连。`;
      }
      renderCastActionControls();
      await loadCastDlnaDevices(forceScan);
    } catch {
      cachedCastInfo = null;
      if (titleEl) titleEl.textContent = '未运行（127.0.0.1:18499）';
      if (badgesEl) badgesEl.innerHTML = '<span class="tech-badge">未启动</span>';
      if (infoEl) infoEl.textContent = '点击下方「一键启动网播」即可后台静默开启（无需 UAC 提权），开启后手机与局域网网播设备可自动发现。';
      renderCastActionControls();
      renderCastDlnaList([]);
    }
  }

  async function loadCastDlnaDevices(refresh = false) {
    const listEl = document.getElementById('sh-cast-dlna-list');
    if (refresh && listEl) listEl.innerHTML = '<div class="te-empty-hint">正在通过 SSDP 扫描局域网 DLNA 设备…</div>';
    try {
      const res = await castFetchJson(`/api/dlna/devices${refresh ? '?refresh=1' : ''}`);
      cachedCastDevices = Array.isArray(res?.devices) ? res.devices : [];
      renderCastDlnaList(cachedCastDevices);
    } catch {
      renderCastDlnaList([]);
    }
  }

  function renderCastDlnaList(devices) {
    const listEl = document.getElementById('sh-cast-dlna-list');
    if (!listEl) return;
    if (!devices.length) {
      listEl.innerHTML = '<div class="te-empty-hint">暂未发现 DLNA 渲染器（请确认设备已开启并处于同一局域网）</div>';
      return;
    }
    listEl.innerHTML = '';
    for (const dev of devices) {
      const row = document.createElement('div');
      row.className = 'sh-dev-item';
      row.style.cursor = 'default';
      const caps = [dev.supportsFlac ? 'FLAC' : '', dev.supportsWav ? 'WAV' : '', dev.supportsDsd ? 'DSD' : ''].filter(Boolean).join(' · ');
      row.innerHTML = `
        <span class="sh-dev-radio">${dev.isHiFiPriority ? '★' : '●'}</span>
        <div class="sh-dev-info">
          <div class="sh-dev-name">${esc(dev.friendlyName || dev.host)}</div>
          <div class="sh-dev-mod">${esc(dev.host || '')}${caps ? ` · ${esc(caps)}` : ''}</div>
        </div>
        <button class="pill-btn primary" data-cast-now="${esc(dev.id)}" style="padding:4px 10px;font-size:12px;">投放当前曲目</button>
      `;
      row.querySelector('[data-cast-now]')?.addEventListener('click', () => castCurrentTrackToDevice(dev));
      listEl.appendChild(row);
    }
  }

  async function castCurrentTrackToDevice(dev) {
    const cur = hostApi?.getCurrentTrack?.();
    if (!cur || !cur.title) {
      hostApi.toast('当前没有正在播放的曲目');
      return;
    }
    try {
      const search = await castFetchJson(`/api/tracks?q=${encodeURIComponent(cur.title)}&limit=20`);
      const match = (search?.tracks || []).find((t) =>
        t.title === cur.title && (!cur.artist || t.artist === cur.artist)
      ) || search?.tracks?.[0];
      if (!match) {
        hostApi.toast('未在网播曲库中找到当前曲目，请先点「重载曲库索引」');
        return;
      }
      await castFetchJson('/api/dlna/play', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.id, trackId: match.id, mode: 'auto' }),
      });
      hostApi.toast(`已投放《${match.title}》至 ${dev.friendlyName}`);
    } catch (e) {
      hostApi.toast(`投放失败：${e?.message || '请检查设备在线状态'}`);
    }
  }

  // ==================== Navigation & Opening ====================
  async function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('#modal-settings-hub [data-sh-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.shTab === tab);
    });
    document.getElementById('sh-pane-output')?.classList.toggle('hidden', tab !== 'output');
    document.getElementById('sh-pane-sacd')?.classList.toggle('hidden', tab !== 'sacd');
    document.getElementById('sh-pane-dsp')?.classList.toggle('hidden', tab !== 'dsp');
    document.getElementById('sh-pane-float')?.classList.toggle('hidden', tab !== 'float');
    document.getElementById('sh-pane-cast')?.classList.toggle('hidden', tab !== 'cast');
    document.getElementById('sh-pane-about')?.classList.toggle('hidden', tab !== 'about');

    if (tab === 'output') await loadOutputData();
    else if (tab === 'sacd') await loadSacdData();
    else if (tab === 'dsp') await loadDspData();
    else if (tab === 'float') renderFloatDisplayPanel();
    else if (tab === 'cast') await loadCastData(false);
  }

  async function open(initialTab = 'output') {
    hostApi.openModal('modal-settings-hub');
    await switchTab(initialTab);
  }

  function bindEvents() {
    document.querySelectorAll('#modal-settings-hub [data-sh-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.shTab));
    });

    // Detailed Settings -> enters native fb2k Preferences!
    const goNativePrefs = () => {
      hostApi.closeModal('modal-settings-hub');
      hostApi.openNativePreferences?.();
    };
    document.getElementById('btn-sh-detailed-nav')?.addEventListener('click', goNativePrefs);
    document.getElementById('btn-sh-sacd-open-native')?.addEventListener('click', goNativePrefs);
    document.getElementById('btn-sh-dsp-open-native')?.addEventListener('click', goNativePrefs);

    // Output controls
    document.getElementById('inp-sh-out-search')?.addEventListener('input', (e) => {
      outputSearchText = e.target.value;
      renderOutputPanel();
    });
    const bufSlider = document.getElementById('sh-out-buf');
    bufSlider?.addEventListener('input', (e) => {
      const lbl = document.getElementById('sh-out-buf-val');
      if (lbl) lbl.textContent = `${e.target.value} ms`;
    });
    bufSlider?.addEventListener('change', (e) => applyOutputBuffer(Number(e.target.value)));
    document.querySelectorAll('[data-buf-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ms = Number(btn.dataset.bufPreset);
        if (bufSlider) bufSlider.value = String(ms);
        applyOutputBuffer(ms);
      });
    });

    const onOutRgMode = async () => {
      const src = document.getElementById('sh-rg-source')?.value;
      const proc = document.getElementById('sh-rg-proc')?.value;
      if (isHost() && global.fb?.replaygain?.setMode) {
        const r = await global.fb.replaygain.setMode(src, proc).catch(() => null);
        if (r && r.success !== false) hostApi.toast('已更新播放增益模式');
      } else {
        hostApi.toast('预览模式：已更新播放增益模式');
      }
    };
    document.getElementById('sh-rg-source')?.addEventListener('change', onOutRgMode);
    document.getElementById('sh-rg-proc')?.addEventListener('change', onOutRgMode);
    document.getElementById('sh-rg-preamp')?.addEventListener('input', async (e) => {
      const v = parseFloat(e.target.value);
      const lbl = document.getElementById('sh-rg-preamp-val');
      if (lbl) lbl.textContent = `${v >= 0 ? '+' : ''}${v.toFixed(1)} dB`;
      if (isHost() && global.fb?.replaygain?.setPreamp) {
        await global.fb.replaygain.setPreamp(v, null).catch(() => {});
      }
    });

    // DSP controls
    document.getElementById('inp-sh-dsp-search')?.addEventListener('input', (e) => {
      dspSearchText = e.target.value;
      renderDspPanel();
    });
    document.getElementById('btn-sh-dsp-apply-preset')?.addEventListener('click', applySelectedDspPreset);
    document.getElementById('btn-sh-dsp-clear')?.addEventListener('click', clearDspChain);
    document.getElementById('btn-sh-dsp-refresh')?.addEventListener('click', loadDspData);

    // Floating Mini-Player & Immersive Display controls
    document.getElementById('sh-float-opacity')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      const lbl = document.getElementById('sh-float-opacity-val');
      if (lbl) lbl.textContent = `${v}%`;
      hostApi.setMiniFloatOpacity?.(v);
    });
    document.getElementById('btn-sh-float-toggle')?.addEventListener('click', async () => {
      await hostApi.toggleMiniFloat?.();
      renderFloatDisplayPanel();
    });
    document.getElementById('btn-sh-float-reset')?.addEventListener('click', async () => {
      await hostApi.resetMiniFloatBounds?.();
      renderFloatDisplayPanel();
    });
    document.getElementById('btn-sh-immersive-toggle')?.addEventListener('click', async () => {
      hostApi.closeModal('modal-settings-hub');
      await hostApi.toggleImmersiveMode?.();
    });
    document.getElementById('btn-sh-fullscreen-toggle')?.addEventListener('click', async () => {
      await hostApi.toggleTrueFullscreen?.();
      renderFloatDisplayPanel();
    });
    document.getElementById('sh-imm-lyric-style')?.addEventListener('change', (e) => {
      hostApi.setImmLyricStyle?.(e.target.value);
      renderFloatDisplayPanel();
    });
    document.getElementById('sh-imm-lyric-font')?.addEventListener('change', (e) => {
      hostApi.setImmLyricFont?.(e.target.value);
      renderFloatDisplayPanel();
    });
    document.getElementById('sh-imm-romaji')?.addEventListener('change', (e) => {
      hostApi.setImmShowRomaji?.(e.target.checked);
      renderFloatDisplayPanel();
    });

    // Network Streaming & Cast controls
    document.getElementById('btn-sh-remote-apply')?.addEventListener('click', async () => {
      const R = global.FoominiRemote;
      if (!R) return;
      const next = readRemoteConfigFromInputs();
      R.saveConfig(next);
      if (next.enabled) {
        hostApi.toast('正在连接远程网播服务…');
        const res = await R.connect();
        renderRemoteReceiverPanel();
        if (res?.ok) {
          hostApi.toast(`已连入 ${res.info?.name || res.baseUrl}（${res.info?.canWrite ? '后门可写' : '只读模式'}）`);
          await hostApi.onRemoteConfigChanged?.();
        } else {
          hostApi.toast(`连接失败：${res?.error || '请检查地址与网络'}`);
        }
      } else {
        R.disconnect();
        renderRemoteReceiverPanel();
        hostApi.toast('已切回本机曲库模式');
        await hostApi.onRemoteConfigChanged?.();
      }
    });
    document.getElementById('btn-sh-remote-test')?.addEventListener('click', async () => {
      const R = global.FoominiRemote;
      if (!R) return;
      const next = readRemoteConfigFromInputs();
      const prev = R.getStatus().config;
      R.saveConfig({ ...next, enabled: true });
      const res = await R.connect();
      if (!next.enabled) {
        R.saveConfig(prev);
        if (!prev.enabled) R.disconnect();
      }
      renderRemoteReceiverPanel();
      if (res?.ok) {
        hostApi.toast(`测试成功：${res.info?.name} · ${res.info?.playlistCount} 歌单 / ${res.info?.trackCount} 首（${res.route}）`);
      } else {
        hostApi.toast(`测试失败：${res?.error || '无法连接'}`);
      }
    });
    document.getElementById('btn-sh-cast-toggle')?.addEventListener('click', () => {
      if (cachedCastInfo) stopCastService();
      else startCastService({ silent: false });
    });
    document.getElementById('chk-sh-cast-autostart')?.addEventListener('change', async (e) => {
      const on = !!e.target.checked;
      await setCastAutoStart(on);
      hostApi.toast(on ? '已开启：下次启动 Foomini 将自动在后台开启网播服务' : '已关闭随 Foomini 自动启动网播服务');
    });
    document.getElementById('btn-sh-cast-refresh')?.addEventListener('click', () => loadCastData(false));
    document.getElementById('btn-sh-cast-scan')?.addEventListener('click', () => loadCastDlnaDevices(true));
    document.getElementById('btn-sh-cast-copy')?.addEventListener('click', async () => {
      const url = cachedCastInfo?.lanUrl || 'http://127.0.0.1:18499';
      try {
        await navigator.clipboard.writeText(url);
        hostApi.toast(`已复制局域网地址：${url}`);
      } catch {
        hostApi.toast(`局域网地址：${url}`);
      }
    });
    document.getElementById('btn-sh-cast-reload')?.addEventListener('click', async () => {
      try {
        const r = await castFetchJson('/api/reload', { method: 'POST' });
        hostApi.toast(`曲库索引已更新：${r.trackCount || 0} 首曲目`);
        await loadCastData(false);
      } catch {
        hostApi.toast('重载失败：请先启动 Foomini Cast 服务');
      }
    });
    document.getElementById('btn-sh-cast-manual-add')?.addEventListener('click', async () => {
      const inp = document.getElementById('inp-sh-cast-manual');
      const url = inp?.value?.trim();
      if (!url) return;
      try {
        const r = await castFetchJson('/api/dlna/devices/manual', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ location: url }),
        });
        if (r?.ok) {
          hostApi.toast(`已添加设备：${r.device?.friendlyName || url}`);
          if (inp) inp.value = '';
          await loadCastDlnaDevices(false);
        }
      } catch {
        hostApi.toast('探测设备失败，请确认描述 XML 地址可达');
      }
    });
  }

  global.SettingsHub = {
    init(api) {
      hostApi = api;
      bindEvents();
      hydrateCastAutoStart().catch(() => {});
    },
    open,
    switchTab,
    refreshDisplay: renderFloatDisplayPanel,
    startCastService,
    stopCastService,
    ensureCastAutoStart,
  };
})(window);
