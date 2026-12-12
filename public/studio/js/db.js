// IndexedDB 本地库：videos（视频文件）、projects（工程）、assets（静帧/片段/拼图）、kv（目录句柄等）
const NAME = 'studio-db';
const VER = 2;
let dbp = null;

export function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('videos')) db.createObjectStore('videos', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('assets')) {
        const s = db.createObjectStore('assets', { keyPath: 'id' });
        s.createIndex('kind', 'kind');
      }
      // v2：素材按视频归属（旧版误建为 projectId）
      const assets = req.transaction.objectStore('assets');
      if (!assets.indexNames.contains('videoId')) assets.createIndex('videoId', 'videoId');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbp = null; reject(req.error); };
    req.onblocked = () => { dbp = null; reject(new Error('本地库被其他标签页占用，请关闭其他拉片台页面后重试')); };
  });
  return dbp;
}

// 在一个事务里执行若干请求，事务完成后按顺序返回结果
function withStore(store, mode, run) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    let requests;
    try {
      requests = run(t.objectStore(store)) || [];
    } catch (err) {
      reject(err);
      return;
    }
    const results = requests.map(() => undefined);
    requests.forEach((r, i) => { r.onsuccess = () => { results[i] = r.result; }; });
    t.oncomplete = () => resolve(results);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('存储操作被中止'));
  }));
}

export const db = {
  put: (store, ...vals) => withStore(store, 'readwrite', (s) => vals.map((v) => s.put(v))),
  get: async (store, key) => (await withStore(store, 'readonly', (s) => [s.get(key)]))[0],
  del: (store, ...keys) => withStore(store, 'readwrite', (s) => keys.map((k) => s.delete(k))),
  all: async (store) => (await withStore(store, 'readonly', (s) => [s.getAll()]))[0] || [],
  where: async (store, index, value) => (await withStore(store, 'readonly', (s) => [s.index(index).getAll(value)]))[0] || [],
  count: async (store) => (await withStore(store, 'readonly', (s) => [s.count()]))[0],
  clear: (store) => withStore(store, 'readwrite', (s) => [s.clear()]),
};

// 各仓库占用的字节数与记录数
export async function storeSizes() {
  const [videos, projects, assets] = await Promise.all([db.all('videos'), db.all('projects'), db.all('assets')]);
  const blobSize = (b) => (b && typeof b.size === 'number' ? b.size : 0);
  return {
    videos: videos.reduce((n, v) => n + blobSize(v.blob), 0),
    projects: projects.reduce((n, p) => n + JSON.stringify(p.state || {}).length + blobSize(p.thumb) + blobSize(p.poster), 0),
    assets: assets.reduce((n, a) => n + blobSize(a.blob), 0),
    counts: { videos: videos.length, projects: projects.length, assets: assets.length },
  };
}

export async function storageEstimate() {
  try {
    const est = await navigator.storage?.estimate?.();
    return { usage: est?.usage || 0, quota: est?.quota || 0 };
  } catch {
    return { usage: 0, quota: 0 };
  }
}
