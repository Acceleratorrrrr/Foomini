/**
 * Android Native <-> Desktop LyricsEngine (`window.fb`) Adapter
 * Lets desktop `lyrics-core.js` + `lyrics.js` run unmodified inside Android System WebView:
 * - Routes `fb.http.get/post` through native `HttpURLConnection` (custom headers, gzip, zero CORS!)
 * - Routes `fb.file.*` through app-private `filesDir/foomini_profile` (saved lyrics & AMLL index cache)
 * - Routes `fb.config.*` through Android SharedPreferences (offsets, instrumental & preferExternal)
 * - Routes `fb.lyrics.get` through the connected Foomini Cast server `/api/lyrics/{id}` when available
 */
(function (global) {
  const N = global.FoominiNative || null;
  let cbSeq = 1;
  const pendingCbs = new Map();

  global.__foominiResolve = (cbId, data) => {
    const entry = pendingCbs.get(cbId);
    if (!entry) return;
    pendingCbs.delete(cbId);
    entry.resolve(data);
  };

  function callNativeAsync(fnName, ...args) {
    const timeoutMs = (fnName === 'httpRequestAsync' && typeof args[4] === 'number')
      ? Math.max(8000, args[4] + 3500)
      : 16000;
    return new Promise((resolve) => {
      if (!N || typeof N[fnName] !== 'function') {
        resolve(null);
        return;
      }
      const id = `cb_${cbSeq++}`;
      pendingCbs.set(id, { resolve });
      try {
        N[fnName](id, ...args);
      } catch {
        pendingCbs.delete(id);
        resolve(null);
      }
      setTimeout(() => {
        if (pendingCbs.has(id)) {
          pendingCbs.delete(id);
          resolve(null);
        }
      }, timeoutMs);
    });
  }

  global.FoominiAndroidRpc = { callNativeAsync };

  // In-memory fallback FS for headless desktop preview / browser testing when FoominiNative is absent
  const memFs = new Map();
  function normMemPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^android:\/\/profile\/?/i, '').replace(/^\/+/, '');
  }

  let serverLyricsProvider = null;
  global.FoominiAndroidLyricsBridge = {
    setServerLyricsProvider(fn) {
      serverLyricsProvider = typeof fn === 'function' ? fn : null;
    },
  };

  // Expose minimal `window.fb` contract consumed by desktop `lyrics.js`
  if (!global.fb) {
    global.fb = {
      isAvailable() {
        return true;
      },
      on() {
        return () => {};
      },
      misc: {
        async getProfilePath() {
          return { success: true, path: 'android://profile' };
        },
      },
      config: {
        async get(key) {
          if (N && typeof N.kvGet === 'function') {
            try {
              const raw = N.kvGet(String(key));
              const parsed = JSON.parse(raw || '{}');
              if (parsed && parsed.found) return { success: true, found: true, value: parsed.value };
              return { success: true, found: false };
            } catch {}
          }
          try {
            const raw = localStorage.getItem(`fbcfg:${key}`);
            if (raw !== null) return { success: true, found: true, value: JSON.parse(raw) };
          } catch {}
          return { success: true, found: false };
        },
        async set(key, value) {
          const json = JSON.stringify(value);
          if (N && typeof N.kvSet === 'function') {
            try { N.kvSet(String(key), json); } catch {}
          }
          try { localStorage.setItem(`fbcfg:${key}`, json); } catch {}
          return { success: true };
        },
      },
      file: {
        async list(dirPath) {
          if (N && typeof N.profileListAsync === 'function') {
            const res = await callNativeAsync('profileListAsync', String(dirPath || ''));
            return res || { success: false, files: [], items: [] };
          }
          const prefix = normMemPath(dirPath).replace(/\/+$/, '');
          const files = [];
          for (const k of memFs.keys()) {
            const dir = k.includes('/') ? k.slice(0, k.lastIndexOf('/')) : '';
            if (dir.toLowerCase() === prefix.toLowerCase()) {
              files.push(k.includes('/') ? k.slice(k.lastIndexOf('/') + 1) : k);
            }
          }
          return { success: true, files, items: files };
        },
        async read(filePath) {
          if (N && typeof N.profileReadAsync === 'function') {
            const res = await callNativeAsync('profileReadAsync', String(filePath || ''));
            return res || { success: false };
          }
          const k = normMemPath(filePath);
          if (memFs.has(k)) return { success: true, content: memFs.get(k) };
          return { success: false };
        },
        async write(filePath, content) {
          if (N && typeof N.profileWriteAsync === 'function') {
            const res = await callNativeAsync('profileWriteAsync', String(filePath || ''), String(content ?? ''));
            return res || { success: false };
          }
          memFs.set(normMemPath(filePath), String(content ?? ''));
          return { success: true };
        },
        async delete(filePath) {
          if (N && typeof N.profileDeleteAsync === 'function') {
            const res = await callNativeAsync('profileDeleteAsync', String(filePath || ''));
            return res || { success: false };
          }
          memFs.delete(normMemPath(filePath));
          return { success: true };
        },
      },
      lyrics: {
        async get(trackPath, opts) {
          // Only serve PC/NAS server lyrics for 'embedded' or unspecified source;
          // 'file' is skipped so phone-saved cache overrides take priority when preferExternal=true!
          if (opts && opts.source === 'file') return { success: true, available: false };
          if (!serverLyricsProvider) return { success: true, available: false };
          try {
            const res = await serverLyricsProvider(trackPath);
            if (res && res.found && res.text && String(res.text).trim()) {
              return {
                success: true,
                available: true,
                lyrics: String(res.text),
                source: 'embedded',
                sourcePath: res.source || 'server',
              };
            }
          } catch {}
          return { success: true, available: false };
        },
        async exists(trackPath) {
          if (!serverLyricsProvider) return { success: true, sources: [] };
          try {
            const res = await serverLyricsProvider(trackPath, { peekOnly: true });
            if (res && res.found && res.text) {
              return { success: true, sources: ['embedded'] };
            }
          } catch {}
          return { success: true, sources: [] };
        },
      },
      http: {
        async get(url, opts = {}) {
          const timeoutMs = Number(opts?.timeout) || 8000;
          const headersJson = JSON.stringify(opts?.headers || {});
          if (N && typeof N.httpRequestAsync === 'function') {
            return await callNativeAsync('httpRequestAsync', 'GET', String(url), '', headersJson, timeoutMs);
          }
          // Fallback for browser E2E testing (can be intercepted by window.fetch mock!)
          try {
            const r = await fetch(String(url), { method: 'GET', headers: opts?.headers || {} });
            return { success: r.ok, async: false, status: r.status, body: await r.text() };
          } catch (e) {
            return { success: false, async: false, status: 0, body: '', error: String(e?.message || e) };
          }
        },
        async post(url, body, opts = {}) {
          const timeoutMs = Number(opts?.timeout) || 8000;
          const headersJson = JSON.stringify(opts?.headers || {});
          const bodyStr = typeof body === 'string' ? body : JSON.stringify(body ?? '');
          if (N && typeof N.httpRequestAsync === 'function') {
            return await callNativeAsync('httpRequestAsync', 'POST', String(url), bodyStr, headersJson, timeoutMs);
          }
          try {
            const r = await fetch(String(url), { method: 'POST', headers: opts?.headers || {}, body: bodyStr });
            return { success: r.ok, async: false, status: r.status, body: await r.text() };
          } catch (e) {
            return { success: false, async: false, status: 0, body: '', error: String(e?.message || e) };
          }
        },
        async abort() {
          return { success: true };
        },
      },
    };
  }
})(window);
