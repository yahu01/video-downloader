// Service Worker：缓存应用外壳，离线也能打开拉片台。
// 策略：页面 / 脚本 / 样本以外的界面文件「联网优先」——发版后刷新一次就是最新版，断网才用缓存；
//       图片、音视频缓存优先 + 后台更新；/api 一律走网络。
// （以前所有文件都缓存优先，发版后访客要打开两次才拿到新代码，旧代码配新接口会出各种怪错）
const CACHE = 'studio-v2';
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
  const dest = e.request.destination;
  const media = dest === 'image' || dest === 'video' || dest === 'audio' || dest === 'font';
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request);
      if (!media) {
        // 联网优先：拿到就顺手更新缓存；断网时退回缓存
        const fresh = fetch(e.request).then((res) => {
          if (res.ok) cache.put(e.request, res.clone());
          return res;
        }).catch(() => hit);
        return fresh;
      }
      // 图片 / 音视频体积大、很少变：缓存优先，后台刷新
      const refresh = fetch(e.request).then((res) => {
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      }).catch(() => hit);
      return hit || refresh;
    }),
  );
});
