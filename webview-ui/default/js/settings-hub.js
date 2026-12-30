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
    document.getElementById('sh-pane-about')?.classList.toggle('hidden', tab !== 'about');

    if (tab === 'output') await loadOutputData();
    else if (tab === 'sacd') await loadSacdData();
    else if (tab === 'dsp') await loadDspData();
    else if (tab === 'float') renderFloatDisplayPanel();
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
  }

  global.SettingsHub = {
    init(api) {
      hostApi = api;
      bindEvents();
    },
    open,
    switchTab,
    refreshDisplay: renderFloatDisplayPanel,
  };
})(window);
