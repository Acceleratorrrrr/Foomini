/**
 * BSP Tiling Auto-Fill Non-Overlapping Layout Engine (v2)
 *
 * Mathematical Guarantees:
 * - Every node is either a Leaf Pane { type:'leaf', id, widget }
 *   or a Split Container { type:'split', id, dir:'row'|'col', ratio, a, b }.
 * - 100% of the workspace is ALWAYS filled with ZERO gaps and ZERO overlaps.
 * - Resizing the window proportionally scales every split automatically.
 * - Dragging any splitter resizes neighbors smoothly while honoring min sizes.
 * - Deleting any leaf collapses its parent split so its sibling expands to 100%.
 * - Dragging any tile onto another tile's Left/Right/Top/Bottom/Center splits
 *   or swaps them cleanly, auto-collapsing the source location.
 * - Adding a widget splits the chosen (or largest) leaf pane automatically.
 */
(function (global) {
  const STORAGE_KEY = 'glasscanvas.bsp.layout.v2';
  const GUTTER = 8;
  let idSeq = 1;
  const uid = (p) => `${p}-${Date.now().toString(36)}-${idSeq++}`;

  const WIDGET_CATALOG = [
    {
      type: 'cover', title: '专辑封面', icon: '💿',
      desc: '高清专辑封面、动态氛围光晕、黑胶旋转与曲目信息',
      minW: 190, minH: 200,
    },
    {
      type: 'transport', title: '播放控制', icon: '⏯️',
      desc: '波形进度条、播控按钮、循环模式与自适应音量条',
      minW: 260, minH: 108,
    },
    {
      type: 'lyrics', title: '同步歌词', icon: '📝',
      desc: '接入 ESLyric 1.0.8 歌词库与严格歌名校验在线搜词（纯音乐不误配）',
      minW: 220, minH: 160,
    },
    {
      type: 'spectrum', title: '实时频谱', icon: '📊',
      desc: '60 FPS 实时 FFT 音频频谱可视化，点击切换 3 种风格',
      minW: 180, minH: 88,
    },
    {
      type: 'playlist', title: '播放列表', icon: '🎵',
      desc: '多列表切换、曲目筛选、双击播放与原生 fb2k 右键菜单',
      minW: 220, minH: 180,
    },
    {
      type: 'library', title: '媒体库', icon: '📚',
      desc: '浏览专辑封面墙、艺术家、目录树与全库检索',
      minW: 240, minH: 200,
    },
    {
      type: 'trackinfo', title: '音频规格 & 标签', icon: '🎚️',
      desc: '采样率/比特率/DSD/编码详情，快捷呼出属性与打标菜单',
      minW: 200, minH: 140,
    },
    {
      type: 'queue', title: '播放队列', icon: '📑',
      desc: '查看、移除或清空当前播放队列',
      minW: 190, minH: 140,
    },
    {
      type: 'clock', title: '氛围时钟', icon: '🕒',
      desc: '极简毛玻璃桌面时钟与日期',
      minW: 160, minH: 96,
    },
  ];

  function getCatalogItem(type) {
    return WIDGET_CATALOG.find((w) => w.type === type) || { type, title: type, minW: 160, minH: 96 };
  }

  function leaf(widget) {
    return { type: 'leaf', id: uid('leaf'), widget };
  }

  function split(dir, ratio, a, b) {
    return { type: 'split', id: uid('split'), dir, ratio, a, b };
  }

  function buildPresetTree(name) {
    if (name === 'lyricFocus') {
      return split('col', 0.82,
        split('row', 0.33,
          leaf('cover'),
          leaf('lyrics')
        ),
        leaf('transport')
      );
    }

    if (name === 'library') {
      return split('col', 0.83,
        split('row', 0.23,
          split('col', 0.58, leaf('cover'), leaf('trackinfo')),
          split('row', 0.56,
            leaf('library'),
            split('col', 0.54, leaf('playlist'), leaf('lyrics'))
          )
        ),
        leaf('transport')
      );
    }

    if (name === 'touch') {
      // Mobile Streaming / Touch-Friendly Landscape Preset:
      // Top-left Lyrics, Top-right Playlist (easy single-tap), Full-width large bottom Transport
      return split('col', 0.70,
        split('row', 0.50,
          leaf('lyrics'),
          leaf('playlist')
        ),
        leaf('transport')
      );
    }

    // Default: 'studio' (Balanced 3-column — spectrum lives in the translucent backdrop!)
    return split('row', 0.25,
      split('col', 0.62, leaf('cover'), leaf('trackinfo')),
      split('row', 0.60,
        split('col', 0.78, leaf('lyrics'), leaf('transport')),
        leaf('playlist')
      )
    );
  }

  // ==================== Tree Utilities ====================
  function collectLeaves(node, out = []) {
    if (!node) return out;
    if (node.type === 'leaf') out.push(node);
    else {
      collectLeaves(node.a, out);
      collectLeaves(node.b, out);
    }
    return out;
  }

  function findLeaf(node, id) {
    if (!node) return null;
    if (node.type === 'leaf') return node.id === id ? node : null;
    return findLeaf(node.a, id) || findLeaf(node.b, id);
  }

  function computeMinSize(node) {
    if (!node) return { w: 160, h: 96 };
    if (node.type === 'leaf') {
      const m = getCatalogItem(node.widget);
      return { w: m.minW || 160, h: m.minH || 96 };
    }
    const ma = computeMinSize(node.a);
    const mb = computeMinSize(node.b);
    if (node.dir === 'row') {
      return { w: ma.w + mb.w + GUTTER, h: Math.max(ma.h, mb.h) };
    }
    return { w: Math.max(ma.w, mb.w), h: ma.h + mb.h + GUTTER };
  }

  /** Remove leaf with targetId; returns new subtree (or null if root itself was removed). */
  function removeLeafFromTree(node, targetId) {
    if (!node) return null;
    if (node.type === 'leaf') {
      return node.id === targetId ? null : node;
    }
    if (node.a.type === 'leaf' && node.a.id === targetId) return node.b;
    if (node.b.type === 'leaf' && node.b.id === targetId) return node.a;
    const newA = removeLeafFromTree(node.a, targetId);
    if (newA !== node.a) {
      return newA ? { ...node, a: newA } : node.b;
    }
    const newB = removeLeafFromTree(node.b, targetId);
    if (newB !== node.b) {
      return newB ? { ...node, b: newB } : node.a;
    }
    return node;
  }

  /** Split target leaf into a 2-way split with newLeaf placed before or after. */
  function insertRelativeToLeaf(node, targetId, newLeaf, zone) {
    if (!node) return newLeaf;
    if (node.type === 'leaf') {
      if (node.id !== targetId) return node;
      if (zone === 'left')   return split('row', 0.5, newLeaf, node);
      if (zone === 'right')  return split('row', 0.5, node, newLeaf);
      if (zone === 'top')    return split('col', 0.5, newLeaf, node);
      if (zone === 'bottom') return split('col', 0.5, node, newLeaf);
      return node;
    }
    const nextA = insertRelativeToLeaf(node.a, targetId, newLeaf, zone);
    if (nextA !== node.a) return { ...node, a: nextA };
    const nextB = insertRelativeToLeaf(node.b, targetId, newLeaf, zone);
    if (nextB !== node.b) return { ...node, b: nextB };
    return node;
  }

  function validateTree(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'leaf') return typeof node.id === 'string' && typeof node.widget === 'string';
    if (node.type === 'split') {
      return (node.dir === 'row' || node.dir === 'col')
        && typeof node.ratio === 'number' && node.ratio > 0.05 && node.ratio < 0.95
        && validateTree(node.a) && validateTree(node.b);
    }
    return false;
  }

  // ==================== BSP Tiling Manager ====================
  class TilingLayoutManager {
    constructor(rootEl, callbacks) {
      this.rootEl = rootEl;
      this.callbacks = callbacks || {};
      this.tree = null;
      this.domMap = new Map(); // leafId -> cardEl
      this.editMode = false;
      this.pendingSplitTargetId = null;
      this._saveTimer = null;

      this.dropOverlay = document.getElementById('drop-overlay');
      this.dropPreview = document.getElementById('drop-preview');
      this.dropLabel = document.getElementById('drop-label');

      window.addEventListener('resize', () => {
        if (this.callbacks.onResize) this.callbacks.onResize();
      });
    }

    get widgets() {
      return collectLeaves(this.tree).map((l) => ({ id: l.id, type: l.widget }));
    }

    loadInitial() {
      let loaded = null;
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (validateTree(parsed)) loaded = parsed;
        }
      } catch {}
      this.tree = loaded || buildPresetTree('studio');
      this.render();
    }

    applyPreset(name) {
      this.tree = buildPresetTree(name);
      this.render();
      this.scheduleSave();
    }

    resetDefault() {
      localStorage.removeItem(STORAGE_KEY);
      this.applyPreset('studio');
    }

    setEditMode(enabled) {
      this.editMode = !!enabled;
      document.body.classList.toggle('edit-mode', this.editMode);
    }

    scheduleSave() {
      if (this._saveTimer) clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => {
        try {
          if (this.tree) localStorage.setItem(STORAGE_KEY, JSON.stringify(this.tree));
        } catch {}
        if (global.fb?.config && global.fb.isAvailable?.()) {
          global.fb.config.set('glasscanvas.bsp.v2', this.tree).catch(() => {});
        }
      }, 180);
    }

    getActiveTypes() {
      const counts = {};
      for (const l of collectLeaves(this.tree)) {
        counts[l.widget] = (counts[l.widget] || 0) + 1;
      }
      return counts;
    }

    findLargestLeafId() {
      let bestId = null;
      let bestArea = -1;
      for (const [id, card] of this.domMap.entries()) {
        const r = card.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          bestId = id;
        }
      }
      return bestId;
    }

    addWidget(widgetType, targetLeafId = null) {
      const newL = leaf(widgetType);
      if (!this.tree) {
        this.tree = newL;
      } else {
        const tid = targetLeafId || this.pendingSplitTargetId || this.findLargestLeafId();
        const card = tid ? this.domMap.get(tid) : null;
        const rect = card ? card.getBoundingClientRect() : { width: 400, height: 300 };
        const zone = rect.width >= rect.height ? 'right' : 'bottom';
        this.tree = insertRelativeToLeaf(this.tree, tid, newL, zone);
      }
      this.pendingSplitTargetId = null;
      this.render();
      this.scheduleSave();
      return newL;
    }

    removeWidget(leafId) {
      this.tree = removeLeafFromTree(this.tree, leafId);
      this.render();
      this.scheduleSave();
    }

    moveOrSwapLeaf(srcId, dstId, zone) {
      if (!srcId || !dstId || srcId === dstId) return;
      const srcLeaf = findLeaf(this.tree, srcId);
      const dstLeaf = findLeaf(this.tree, dstId);
      if (!srcLeaf || !dstLeaf) return;

      if (zone === 'center') {
        const tmp = srcLeaf.widget;
        srcLeaf.widget = dstLeaf.widget;
        dstLeaf.widget = tmp;
      } else {
        const cloned = { type: 'leaf', id: srcLeaf.id, widget: srcLeaf.widget };
        const pruned = removeLeafFromTree(this.tree, srcId);
        this.tree = insertRelativeToLeaf(pruned, dstId, cloned, zone);
      }
      this.render();
      this.scheduleSave();
    }

    render() {
      this.rootEl.innerHTML = '';
      this.domMap.clear();

      if (!this.tree) {
        const empty = document.createElement('div');
        empty.className = 'tiling-empty';
        empty.innerHTML = `
          <div style="font-size:15px;font-weight:600;">画布上暂无组件</div>
          <div style="font-size:12px;color:var(--text-secondary);">点击下方按钮从组件库添加模块，或应用预设布局</div>
          <div style="display:flex;gap:8px;margin-top:6px;">
            <button class="pill-btn primary" id="btn-empty-add">+ 添加组件</button>
            <button class="pill-btn" id="btn-empty-reset">恢复标准均衡布局</button>
          </div>
        `;
        empty.querySelector('#btn-empty-add').addEventListener('click', () => {
          this.callbacks.onRequestAdd?.(null);
        });
        empty.querySelector('#btn-empty-reset').addEventListener('click', () => this.applyPreset('studio'));
        this.rootEl.appendChild(empty);
        this.callbacks.onLayoutChanged?.();
        return;
      }

      const dom = this.buildNodeDom(this.tree);
      this.rootEl.appendChild(dom);
      this.callbacks.onLayoutChanged?.();
      requestAnimationFrame(() => this.callbacks.onResize?.());
    }

    buildNodeDom(node) {
      if (node.type === 'leaf') {
        return this.buildLeafCard(node);
      }

      const wrap = document.createElement('div');
      wrap.className = `bsp-split dir-${node.dir}`;
      wrap.dataset.splitId = node.id;

      const branchA = document.createElement('div');
      branchA.className = 'bsp-branch';
      branchA.style.flexGrow = String(node.ratio);
      branchA.style.flexShrink = '1';
      branchA.style.flexBasis = '0px';

      const splitter = document.createElement('div');
      splitter.className = 'bsp-splitter';
      splitter.title = node.dir === 'row' ? '左右拖动调整宽度' : '上下拖动调整高度';

      const branchB = document.createElement('div');
      branchB.className = 'bsp-branch';
      branchB.style.flexGrow = String(1 - node.ratio);
      branchB.style.flexShrink = '1';
      branchB.style.flexBasis = '0px';

      branchA.appendChild(this.buildNodeDom(node.a));
      branchB.appendChild(this.buildNodeDom(node.b));
      wrap.appendChild(branchA);
      wrap.appendChild(splitter);
      wrap.appendChild(branchB);

      splitter.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.startSplitterDrag(e, node, wrap, branchA, branchB, splitter);
      });

      return wrap;
    }

    startSplitterDrag(e, splitNode, containerEl, branchA, branchB, splitterEl) {
      splitterEl.classList.add('active');
      const pid = e.pointerId;
      try { if (pid != null) splitterEl.setPointerCapture(pid); } catch {}
      const rect = containerEl.getBoundingClientRect();
      const isRow = splitNode.dir === 'row';
      const totalAvail = Math.max(100, (isRow ? rect.width : rect.height) - GUTTER);

      const minA = computeMinSize(splitNode.a);
      const minB = computeMinSize(splitNode.b);
      const minPxA = isRow ? minA.w : minA.h;
      const minPxB = isRow ? minB.w : minB.h;

      let minRatio = Math.min(0.45, minPxA / totalAvail);
      let maxRatio = Math.max(0.55, 1 - (minPxB / totalAvail));
      if (minRatio > maxRatio) { minRatio = 0.15; maxRatio = 0.85; }
      minRatio = Math.max(0.1, minRatio);
      maxRatio = Math.min(0.9, maxRatio);

      const onMove = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        const pos = isRow ? (ev.clientX - rect.left) : (ev.clientY - rect.top);
        const r = Math.max(minRatio, Math.min(maxRatio, (pos - GUTTER / 2) / totalAvail));
        splitNode.ratio = Number(r.toFixed(4));
        branchA.style.flexGrow = String(splitNode.ratio);
        branchB.style.flexGrow = String(1 - splitNode.ratio);
        this.callbacks.onResize?.();
      };

      const onUp = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        splitterEl.classList.remove('active');
        try { if (pid != null) splitterEl.releasePointerCapture(pid); } catch {}
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        this.scheduleSave();
        this.callbacks.onResize?.();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    }

    buildLeafCard(node) {
      const meta = getCatalogItem(node.widget);
      const card = document.createElement('section');
      card.className = `widget-card widget-${node.widget}`;
      card.dataset.id = node.id;
      card.dataset.type = node.widget;

      card.innerHTML = `
        <div class="widget-header" title="拖动标题栏到其他组件即可拆分或互换位置">
          <div class="widget-title-wrap">
            <svg class="widget-grip" viewBox="0 0 16 16" fill="currentColor">
              <circle cx="5" cy="4" r="1.2"/><circle cx="11" cy="4" r="1.2"/>
              <circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/>
              <circle cx="5" cy="12" r="1.2"/><circle cx="11" cy="12" r="1.2"/>
            </svg>
            <span class="widget-title">${meta.title}</span>
          </div>
          <div class="widget-actions">
            <button class="w-btn w-split" title="在此处拆分并添加组件">+</button>
            <button class="w-btn w-close" title="移除组件（相邻组件自动补满空间）">×</button>
          </div>
        </div>
        <div class="widget-body"></div>
      `;

      this.domMap.set(node.id, card);

      card.querySelector('.w-split').addEventListener('click', (e) => {
        e.stopPropagation();
        this.pendingSplitTargetId = node.id;
        this.callbacks.onRequestAdd?.(node.id);
      });

      card.querySelector('.w-close').addEventListener('click', (e) => {
        e.stopPropagation();
        this.removeWidget(node.id);
      });

      const header = card.querySelector('.widget-header');
      header.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('button, input, select')) return;
        this.startTileDrag(e, node, card);
      });

      this.callbacks.onMount?.({ id: node.id, type: node.widget }, card.querySelector('.widget-body'), card);
      return card;
    }

    startTileDrag(startEv, srcNode, srcCard) {
      const startX = startEv.clientX;
      const startY = startEv.clientY;
      const pid = startEv.pointerId;
      const dragThreshold = startEv.pointerType === 'touch' ? 14 : 7;
      let dragging = false;
      let activeDrop = null; // { targetId, zone }

      const zoneLabels = {
        left: '放到左侧（自动分栏）',
        right: '放到右侧（自动分栏）',
        top: '放到上方（自动分栏）',
        bottom: '放到下方（自动分栏）',
        center: '互换位置',
      };

      const computeZone = (rect, x, y) => {
        const rx = (x - rect.left) / Math.max(1, rect.width);
        const ry = (y - rect.top) / Math.max(1, rect.height);
        const edge = 0.27;
        const dists = [
          { z: 'left', d: rx },
          { z: 'right', d: 1 - rx },
          { z: 'top', d: ry },
          { z: 'bottom', d: 1 - ry },
        ].sort((a, b) => a.d - b.d);
        if (dists[0].d < edge) return dists[0].z;
        return 'center';
      };

      const showPreview = (rect, zone) => {
        let px = rect.left, py = rect.top, pw = rect.width, ph = rect.height;
        if (zone === 'left')   { pw = rect.width * 0.5; }
        if (zone === 'right')  { px = rect.left + rect.width * 0.5; pw = rect.width * 0.5; }
        if (zone === 'top')    { ph = rect.height * 0.5; }
        if (zone === 'bottom') { py = rect.top + rect.height * 0.5; ph = rect.height * 0.5; }

        this.dropOverlay.classList.remove('hidden');
        this.dropPreview.style.left = `${px}px`;
        this.dropPreview.style.top = `${py}px`;
        this.dropPreview.style.width = `${pw}px`;
        this.dropPreview.style.height = `${ph}px`;
        this.dropLabel.style.left = `${px + pw / 2}px`;
        this.dropLabel.style.top = `${py + ph / 2}px`;
        this.dropLabel.textContent = zoneLabels[zone];
      };

      const onMove = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        if (!dragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < dragThreshold) return;
          dragging = true;
          srcCard.classList.add('dragging-source');
        }
        // Hit-test target card
        let hitId = null;
        let hitRect = null;
        for (const [id, card] of this.domMap.entries()) {
          if (id === srcNode.id) continue;
          const r = card.getBoundingClientRect();
          if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
            hitId = id;
            hitRect = r;
            break;
          }
        }
        if (hitId && hitRect) {
          const zone = computeZone(hitRect, ev.clientX, ev.clientY);
          activeDrop = { targetId: hitId, zone };
          showPreview(hitRect, zone);
        } else {
          activeDrop = null;
          this.dropOverlay.classList.add('hidden');
        }
      };

      const onUp = (ev) => {
        if (pid != null && ev.pointerId != null && ev.pointerId !== pid) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        srcCard.classList.remove('dragging-source');
        this.dropOverlay.classList.add('hidden');
        if (dragging && activeDrop) {
          this.moveOrSwapLeaf(srcNode.id, activeDrop.targetId, activeDrop.zone);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    }
  }

  global.WIDGET_CATALOG = WIDGET_CATALOG;
  global.LayoutManager = TilingLayoutManager;
})(window);
