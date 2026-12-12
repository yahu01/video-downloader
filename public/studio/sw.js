// Service Worker：缓存应用外壳，离线也能打开拉片台。
// 策略：界面文件（HTML/JS/CSS/图标/示例视频）cache-first + 后台更新；/api 一律走网络。
const CACHE = 'studio-v1';
const SHELL = [
  './', './index.html', './studio.css', './manifest.webmanifest', './icons/favicon.svg', './icons/icon-192.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/api/') || url.pathname.includes('/__dev/')) return;
  // 模块脚本内容会变：缓存优先但立刻后台刷新，下次打开用新版
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request);
      const refresh = fetch(e.request).then((res) => {
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      }).catch(() => hit);
      return hit || refresh;
    }),
  );
});
