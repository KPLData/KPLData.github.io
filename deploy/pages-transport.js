/* Loaded only in the GitHub Pages build. The local HTTP site is unchanged. */
(() => {
  let worker;
  let sequence = 0;
  let ready;
  let banner;
  const pending = new Map();
  const manifest = window.KPL_PAGES_MANIFEST;
  const preset = window.KPL_PAGES_PRELOAD;
  function key(url) {
    const parsed = new URL(url, location.href);
    parsed.searchParams.sort();
    return parsed.pathname + parsed.search;
  }
  function status(text) {
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'pages-data-status';
      banner.setAttribute('role', 'status');
      banner.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:1000;padding:10px 18px;border:1px solid #d8c69c;border-radius:10px;background:#fffaf0;color:#756039;box-shadow:0 3px 16px #0001;font-size:14px;max-width:90vw;text-align:center;';
      document.body.appendChild(banner);
    }
    banner.textContent = text;
    banner.hidden = !text;
  }
  function start() {
    if (ready) return ready;
    ready = new Promise((resolve, reject) => {
      worker = new Worker(`/pages-worker.js?v=${manifest.revision}`);
      const fail = message => {
        const error = new Error(message || '查询数据未能加载，请刷新重试。');
        for (const p of pending.values()) p.reject(error);
        pending.clear();
        worker.terminate();
        worker = null;
        ready = null;
        status(error.message);
        reject(error);
      };
      worker.onerror = event => fail(event.message);
      worker.onmessage = ({data}) => {
        if (data.type === 'status') status(data.text);
        if (data.type === 'ready') resolve();
        if (data.type === 'fatal') fail(data.error);
        if (data.type === 'result') {
          const p = pending.get(data.id);
          if (!p) return;
          pending.delete(data.id);
          if (data.error) p.reject(new Error(data.error));
          else p.resolve(new Response(data.json, {headers:{'Content-Type':'application/json'}}));
        }
      };
      worker.postMessage({type:'init', manifest});
    });
    return ready;
  }
  window.KPLPages = {
    async fetch(url) {
      const normalized = key(url);
      if (Object.hasOwn(preset, normalized)) return new Response(JSON.stringify(preset[normalized]), {headers:{'Content-Type':'application/json'}});
      await start();
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, {resolve, reject});
        worker.postMessage({type:'query', id, url:normalized});
      });
    }
  };
  setTimeout(() => start().catch(() => {}), 1500);
})();
