/* All queries use the same Python functions as the local site. */
let engineReady;
let queue = Promise.resolve();
const status = (text) => postMessage({type: 'status', text});

async function checkedFetch(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`数据加载失败（${response.status}），请刷新重试。`);
  return response;
}

async function loadDatabase(manifest) {
  const url = new URL(manifest.database.file, self.location.href).href;
  let cache;
  let response;
  try {
    cache = await caches.open('kpl-pages-data-v1');
    response = await cache.match(url);
  } catch (_) { /* Storage can be unavailable in private browsing. */ }
  let bytes;
  if (response) {
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    response = await checkedFetch(url);
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.length;
      status(`正在加载查询数据 · ${Math.min(100, Math.round(length / manifest.database.bytes * 100))}%`);
    }
    bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  }
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
  if (hash !== manifest.database.sha256) {
    if (cache) await cache.delete(url);
    throw new Error('查询数据校验失败，请刷新重试。');
  }
  if (cache && !await cache.match(url)) {
    try {
      await cache.put(url, new Response(bytes));
      for (const key of await cache.keys()) if (key.url !== url) await cache.delete(key);
    } catch (_) { /* Quota failure must not prevent browsing. */ }
  }
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

async function initialize(manifest) {
  status('正在准备查询数据…');
  const database = loadDatabase(manifest);
  const files = checkedFetch(new URL(manifest.engine, self.location.href)).then(r => r.json());
  importScripts('vendor/pyodide/pyodide.js');
  const py = await loadPyodide({indexURL: new URL('vendor/pyodide/', self.location.href).href});
  await py.loadPackage('sqlite3');
  const FS = py.FS;
  FS.mkdirTree('/kpl/data');
  for (const [name, content] of Object.entries(await files)) {
    const path = '/kpl/' + name;
    FS.mkdirTree(path.substring(0, path.lastIndexOf('/')));
    FS.writeFile(path, content);
  }
  FS.writeFile('/kpl/kpl.db', await database, {canOwn: true});
  status('正在打开数据集…');
  py.runPython("import sys\nsys.path.insert(0, '/kpl')\nimport pages_bridge\n");
  status('');
  return py;
}

onmessage = ({data}) => {
  if (data.type === 'init') {
    engineReady = initialize(data.manifest);
    engineReady.then(() => postMessage({type:'ready'})).catch(error => postMessage({type:'fatal', error:error.message}));
  } else if (data.type === 'query') {
    queue = queue.then(async () => {
      try {
        const py = await engineReady;
        py.globals.set('_request_url', data.url);
        const json = py.runPython('pages_bridge.request(_request_url)');
        postMessage({type:'result', id:data.id, json});
      } catch (error) {
        postMessage({type:'result', id:data.id, error:error.message});
      }
    });
  }
};
