// 播放器：主视频负责节目窗画面与时间；预览视频专门用于取帧 / 悬停预览，不打断主画面
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { $, clamp, fmtTC, createCanvas, canvasToBlob, fitSize, nextTick, onNextFrame } from './util.js';
import { sampleFrame, renderScope } from './scopes.js';
import { canUseWebCodecs } from './detect.js';
import { touch } from './project.js';

export const video = document.createElement('video');
video.playsInline = true;
video.preload = 'auto';
export const previewVideo = document.createElement('video');
previewVideo.muted = true;
previewVideo.playsInline = true;
previewVideo.preload = 'auto';

export const P = {
  duration: 0,
  zoom: 1,
  panX: 0,
  panY: 0,
  loop: null,                 // 循环范围 { a, b }
  aids: { bw: false, falseColor: false, grid: false, safe: false, subs: true, scope: 'off' },
  url: null,
};

const stageBox = $('stage');
const stage = $('stage-canvas');
const ctx = stage.getContext('2d');
const scrub = $('stage-scrub');
const scrubFill = scrub.querySelector('i');
const stageScope = $('stage-scope');
const fcCanvas = document.createElement('canvas');
const fcCtx = fcCanvas.getContext('2d');

let actx = null;
let analysers = null;
let tap = null;                  // 给录制导出等用的音频分路
let meterBuf = null;
let needsDraw = false;
let running = false;
let grabChain = Promise.resolve();
let grabPending = 0;
let stripToken = 0;
const thumbUrls = new Map();

new ResizeObserver(resizeStage).observe(stageBox);

function resizeStage() {
  const r = stageBox.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(r.width * dpr));
  const h = Math.max(1, Math.round(r.height * dpr));
  if (stage.width !== w || stage.height !== h) {
    stage.width = w;
    stage.height = h;
    requestDraw();
  }
}

function requestDraw() {
  if (needsDraw) return;
  needsDraw = true;
  onNextFrame(() => {
    needsDraw = false;
    draw();
  });
}

function draw() {
  const W = stage.width, H = stage.height;
  ctx.fillStyle = '#0b0b0d';
  ctx.fillRect(0, 0, W, H);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!S.project || video.readyState < 2 || !vw) return;
  const k = Math.min(W / vw, H / vh) * P.zoom;
  const dw = vw * k, dh = vh * k;
  const dpr = W / Math.max(1, stageBox.clientWidth);
  const dx = (W - dw) / 2 + P.panX * dpr, dy = (H - dh) / 2 + P.panY * dpr;
  ctx.save();
  ctx.filter = P.aids.bw ? 'grayscale(1)' : 'none';
  ctx.drawImage(video, dx, dy, dw, dh);
  ctx.restore();
  if (P.aids.falseColor) drawFalseColor(dx, dy, dw, dh);
  if (P.aids.grid) drawGuides(dx, dy, dw, dh, 'rgba(255,255,255,0.28)', false);
  if (P.aids.safe) drawGuides(dx, dy, dw, dh, 'rgba(255,255,255,0.3)', true);
  if (P.aids.subs) drawSubs(dx, dy, dw, dh);
  bus.emit('frame', video.currentTime);
}

function drawFalseColor(dx, dy, dw, dh) {
  const img = sampleFrame(video, 220, 124);
  if (!img) return;
  if (fcCanvas.width !== img.width || fcCanvas.height !== img.height) {
    fcCanvas.width = img.width;
    fcCanvas.height = img.height;
  }
  renderScope(fcCanvas, img, 'false');
  ctx.drawImage(fcCanvas, dx, dy, dw, dh);
}

function drawGuides(dx, dy, dw, dh, color, safe) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (safe) {
    for (const k of [0.9, 0.8]) ctx.rect(dx + dw * (1 - k) / 2, dy + dh * (1 - k) / 2, dw * k, dh * k);
  } else {
    for (const k of [1 / 3, 2 / 3]) {
      ctx.moveTo(dx + dw * k, dy); ctx.lineTo(dx + dw * k, dy + dh);
      ctx.moveTo(dx, dy + dh * k); ctx.lineTo(dx + dw, dy + dh * k);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawSubs(dx, dy, dw, dh) {
  const cue = S.project?.subtitles?.find((s) => S.t >= s.start && S.t < s.end);
  if (!cue || !cue.text) return;
  const dpr = stage.width / Math.max(1, stageBox.clientWidth);
  ctx.save();
  ctx.font = `600 ${Math.round(Math.max(14, dh * 0.045))}px -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.lineWidth = Math.max(3, dh * 0.008);
  ctx.strokeStyle = 'rgba(0,0,0,0.85)';
  ctx.fillStyle = '#fff';
  const lines = [cue.text, cue.text2].filter(Boolean);
  const lh = dh * 0.055;
  lines.forEach((line, i) => {
    const y = dy + dh - 14 * dpr - (lines.length - 1 - i) * lh;
    ctx.strokeText(line, dx + dw / 2, y);
    ctx.fillText(line, dx + dw / 2, y);
  });
  ctx.restore();
}

// ---- 播放循环：rAF 与定时器谁先到谁触发（rAF 在后台标签页 / 内嵌浏览器里可能不触发）----
let loopCancel = null;
let lastLoopAt = 0;
function loop() {
  loopCancel = null;
  if (!running) return;
  lastLoopAt = performance.now();
  draw();
  const t = video.currentTime;
  if (Math.abs(t - S.t) > 1e-6) set({ t });
  if (P.loop && t >= P.loop.b - 0.5 / (S.project?.fps || 25)) video.currentTime = P.loop.a;
  schedule();
}
function schedule() {
  // rAF 最快 16ms 一次；超过 50ms 没来就说明它被节流了，改由定时器推进
  loopCancel = onNextFrame(loop, Math.max(8, 50 - (performance.now() - lastLoopAt)));
}

function startLoop() {
  if (running) return;
  running = true;
  lastLoopAt = performance.now();
  schedule();
}

function stopLoop() {
  running = false;
  loopCancel?.();
  loopCancel = null;
  requestDraw();
}

video.addEventListener('play', () => {
  set({ playing: true });
  startLoop();
});
video.addEventListener('pause', () => {
  set({ playing: false, t: video.currentTime });
  stopLoop();
});
video.addEventListener('seeked', requestDraw);
video.addEventListener('loadeddata', requestDraw);
video.addEventListener('ended', () => {
  if (P.loop) {
    video.currentTime = P.loop.a;
    video.play().catch(() => {});
  }
});
video.addEventListener('error', () => {
  if (S.project) bus.emit('toast', '视频读取出错，请重新导入', 'err');
});

bus.on('change:time', (t) => {
  scrubFill.style.width = P.duration ? (t / P.duration * 100) + '%' : '0';
});

// ---- 加载 / 卸载 ----
function waitEvent(target, ev, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('等待视频响应超时')); }, timeout);
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('无法读取这个视频，文件可能已损坏或格式不受支持')); };
    function cleanup() { clearTimeout(timer); target.removeEventListener(ev, ok); target.removeEventListener('error', bad); }
    target.addEventListener(ev, ok);
    target.addEventListener('error', bad);
  });
}

// 部分直录的 WebM 在跳到结尾前拿不到时长
async function normalizeDuration() {
  if (isFinite(video.duration) && video.duration > 0) return;
  await new Promise((resolve) => {
    const done = () => { video.removeEventListener('seeked', done); resolve(); };
    video.addEventListener('seeked', done);
    setTimeout(done, 8000);
    video.currentTime = 1e9;
  });
  video.currentTime = 0;
}

export function unload() {
  pause();
  P.loop = null;
  P.zoom = 1;
  P.panX = 0;
  P.panY = 0;
  if (P.url) URL.revokeObjectURL(P.url);
  P.url = null;
  P.duration = 0;
  stopPreviewRange();
  stripToken++;
  frameKey = 0;
  if (frameWorker) frameCall('release', {}).catch(() => {});
  for (const v of [video, previewVideo]) {
    v.pause();
    v.removeAttribute('src');
    v.load();
  }
  requestDraw();
}

export async function load(blob) {
  unload();
  frameKey++;
  frameOk = canUseWebCodecs();
  const url = URL.createObjectURL(blob);
  P.url = url;
  for (const v of [video, previewVideo]) {
    v.src = url;
    v.load();
  }
  await waitEvent(video, 'loadedmetadata');
  await normalizeDuration();
  P.duration = video.duration;
  set({ t: 0, playing: false, speed: 1 });
  video.playbackRate = 1;
  requestDraw();
  return P.duration;
}

// ---- 走带 ----
export function snapTo(time) {
  const n = settings.snap;
  const p = S.project;
  if (!n || !p) return time;
  const eps = n / p.fps;
  const cands = [p.inPoint, p.outPoint, ...p.cuts.map((c) => c.t), ...p.markers.map((m) => m.t)]
    .filter((x) => x != null && Math.abs(x - time) <= eps);
  if (!cands.length) return time;
  return cands.sort((a, b) => Math.abs(a - time) - Math.abs(b - time))[0];
}

export function seek(time, { snap = false } = {}) {
  if (!S.project) return;
  let t = clamp(time, 0, P.duration);
  if (snap) t = snapTo(t);
  set({ t });
  if (Math.abs(video.currentTime - t) > 1e-5) video.currentTime = t;
  else requestDraw();
}

export function snapSeek(frameOffset = 0) {
  const p = S.project;
  if (!p) return;
  seek((Math.round(video.currentTime * p.fps) + frameOffset) / p.fps);
}

export function play() {
  if (!S.project || !video.paused) return Promise.resolve();
  startLoop();
  ensureAudio();
  if (video.ended || video.currentTime >= P.duration - 1e-3) video.currentTime = P.loop ? P.loop.a : 0;
  video.playbackRate = S.speed;
  return video.play().catch(() => stopLoop());
}

export function pause() {
  if (!video.paused) video.pause();
}

export function toggle() {
  if (video.paused) return play();
  pause();
  return Promise.resolve();
}

export function step(dir) {
  if (!S.project) return;
  pause();
  snapSeek(dir);
}

export function setSpeed(v) {
  const speed = clamp(Math.round(v * 10) / 10, 0.1, 8);
  video.playbackRate = speed;
  set({ speed });
}

export function nudgeSpeed(delta) {
  if (video.paused) play();
  setSpeed(S.speed + delta);
}

export function resetSpeed() {
  setSpeed(1);
}

// 循环：优先入出点选区，否则当前镜头
// 音量 / 静音（video 不在 DOM 里也能控制；非法值兜底为 1）
export function setVolume(v) {
  const n = Number(v);
  video.volume = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
  video.muted = video.volume === 0;
  return video.volume;
}

export function setMuted(m) {
  video.muted = !!m;
  return video.muted;
}

export function toggleMute() {
  video.muted = !video.muted;
  return video.muted;
}

export function toggleLoop(force) {
  const p = S.project;
  if (!p) return;
  const on = force === undefined ? !P.loop : !!force;
  if (!on) {
    P.loop = null;
  } else {
    const shot = shotOfTime(S.t);
    if (p.inPoint != null && p.outPoint != null && p.outPoint > p.inPoint) P.loop = { a: p.inPoint, b: p.outPoint };
    else if (shot) P.loop = { a: shot.start, b: shot.end };
    else P.loop = { a: 0, b: P.duration };
  }
  syncTransport();
  bus.emit('loop', P.loop);
}

function shotOfTime(t) {
  const p = S.project;
  const cuts = p.cuts.map((c) => c.t).sort((x, y) => x - y);
  let a = 0;
  for (const c of cuts) {
    if (c <= t + 1e-6) a = c;
    else return { a, b: c };
  }
  return { a, b: P.duration };
}

// 循环指定的范围；a 为空表示关闭循环（声音分析等视图用）
export function loopRange(a, b) {
  if (!S.project) return;
  P.loop = a == null ? null : { a, b };
  syncTransport();
  bus.emit('loop', P.loop);
}

export function jumpCut(dir) {
  const p = S.project;
  if (!p) return;
  const times = p.cuts.map((c) => c.t).sort((x, y) => x - y);
  if (!times.length) return seek(dir > 0 ? P.duration : 0);
  const eps = 0.5 / p.fps;
  const next = dir > 0 ? times.find((x) => x > S.t + eps) : [...times].reverse().find((x) => x < S.t - eps);
  seek(next === undefined ? (dir > 0 ? P.duration : 0) : next);
}

export function gotoShot(dir) {
  const p = S.project;
  if (!p) return;
  const cuts = [0, ...p.cuts.map((c) => c.t).sort((x, y) => x - y), P.duration];
  let i = cuts.findIndex((x, k) => k < cuts.length - 1 && S.t >= x - 1e-6 && S.t < cuts[k + 1] - 1e-6);
  if (i < 0) i = 0;
  i = clamp(i + dir, 0, cuts.length - 2);
  seek(cuts[i]);
  bus.emit('selectShotAt', cuts[i]);
}

function syncTransport() {
  const b = $('btn-loop');
  if (b) b.classList.toggle('on', !!P.loop);
}

// ---- 画面缩放 / 平移 ----
function clampPan() {
  const r = stageBox.getBoundingClientRect();
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !r.width) return;
  const k = Math.min(r.width / vw, r.height / vh) * P.zoom;
  P.panX = clamp(P.panX, Math.min(0, (r.width - vw * k) / 2), Math.max(0, (r.width - vw * k) / 2));
  P.panY = clamp(P.panY, Math.min(0, (r.height - vh * k) / 2), Math.max(0, (r.height - vh * k) / 2));
}

// cx / cy：以舞台 CSS 像素计的缩放中心，缺省为画面中心
export function setZoom(z, cx, cy) {
  const r = stageBox.getBoundingClientRect();
  const old = P.zoom;
  P.zoom = clamp(z, 1, 6);
  if (cx != null && P.zoom !== old) {
    const px = cx - r.width / 2, py = cy - r.height / 2;
    P.panX = px - (px - P.panX) * (P.zoom / old);
    P.panY = py - (py - P.panY) * (P.zoom / old);
  }
  if (P.zoom === 1) { P.panX = 0; P.panY = 0; }
  clampPan();
  stageBox.classList.toggle('zoomed', P.zoom > 1);
  $('osd-zoom').textContent = Math.round(P.zoom * 100) + '%';
  requestDraw();
}

export function toggleZoom() {
  setZoom(P.zoom > 1 ? 1 : 2);
}

export function resetZoom() {
  setZoom(1);
}

// 舞台交互：滚轮缩放、放大后拖拽平移、双击切换缩放
let panState = null;
stage.addEventListener('wheel', (e) => {
  if (!S.project) return;
  e.preventDefault();
  const r = stageBox.getBoundingClientRect();
  const factor = Math.exp(-e.deltaY * 0.0015);
  setZoom(P.zoom * factor, e.clientX - r.left, e.clientY - r.top);
}, { passive: false });
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !S.project) return;
  if (P.zoom > 1) {
    panState = { x: e.clientX, y: e.clientY, px: P.panX, py: P.panY, moved: false };
    stageBox.classList.add('panning');
    stage.setPointerCapture(e.pointerId);
  }
});
stage.addEventListener('pointermove', (e) => {
  if (!panState) return;
  const dx = e.clientX - panState.x, dy = e.clientY - panState.y;
  if (Math.abs(dx) + Math.abs(dy) > 2) panState.moved = true;
  P.panX = panState.px + dx;
  P.panY = panState.py + dy;
  clampPan();
  requestDraw();
});
const endPan = (e) => {
  if (!panState) return;
  const moved = panState.moved;
  panState = null;
  stageBox.classList.remove('panning');
  if (!moved) toggleZoom();
};
stage.addEventListener('pointerup', endPan);
stage.addEventListener('pointercancel', () => { panState = null; stageBox.classList.remove('panning'); });
stage.addEventListener('dblclick', () => { if (S.project) toggleZoom(); });

// 进度条
let scrubDrag = false;
const seekFromEvent = (e) => {
  const r = scrub.getBoundingClientRect();
  seek(((e.clientX - r.left) / r.width) * P.duration, { snap: true });
};
scrub.addEventListener('pointerdown', (e) => {
  if (!S.project) return;
  scrubDrag = true;
  scrub.classList.add('drag');
  scrub.setPointerCapture(e.pointerId);
  seekFromEvent(e);
});
scrub.addEventListener('pointermove', (e) => { if (scrubDrag) seekFromEvent(e); });
scrub.addEventListener('pointerup', () => { scrubDrag = false; scrub.classList.remove('drag'); });

// ---- 画面辅助 ----
export function setAid(name, value) {
  P.aids[name] = value;
  if (name === 'scope') {
    const on = value && value !== 'off';
    stageScope.hidden = !on;
    $('osd-scope-close').hidden = !on;
  }
  const chips = [];
  if (P.aids.bw) chips.push('黑白');
  if (P.aids.falseColor) chips.push('伪色');
  if (P.aids.grid) chips.push('网格');
  if (P.aids.safe) chips.push('安全框');
  if (P.aids.scope !== 'off') chips.push({ luma: '亮度波形', parade: 'RGB 分量', vector: '矢量图' }[P.aids.scope] || '');
  $('osd-aids').textContent = chips.filter(Boolean).join(' · ');
  $('osd-aids').hidden = !chips.length;
  $('stage-osd').hidden = !S.project;
  requestDraw();
}

let lastScopeAt = 0;
bus.on('frame', () => {
  if (P.aids.scope === 'off') return;
  const now = performance.now();
  if (now - lastScopeAt < 66) return;
  lastScopeAt = now;
  renderScope(stageScope, sampleFrame(video, 192, 108), P.aids.scope);
});

// ---- 音频仪表 ----
function ensureAudio() {
  if (actx) {
    if (actx.state === 'suspended') actx.resume();
    return;
  }
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const src = actx.createMediaElementSource(video);
    const split = actx.createChannelSplitter(2);
    analysers = [actx.createAnalyser(), actx.createAnalyser()];
    for (const a of analysers) {
      a.fftSize = 1024;
      a.smoothingTimeConstant = 0.4;
    }
    src.connect(actx.destination);
    src.connect(split);
    split.connect(analysers[0], 0);
    split.connect(analysers[1], 1);
    tap = actx.createMediaStreamDestination();
    src.connect(tap);
    meterBuf = new Float32Array(1024);
  } catch (err) {
    console.warn('音频仪表初始化失败', err);
  }
}

// 供录制导出使用的音频流（第一次调用时建立音频链路）
export function audioStream() {
  ensureAudio();
  return tap ? tap.stream : null;
}

export function meterDb() {
  if (!analysers || video.paused) return [-60, -60];
  return analysers.map((a) => {
    a.getFloatTimeDomainData(meterBuf);
    let peak = 0;
    for (let i = 0; i < meterBuf.length; i++) {
      const v = Math.abs(meterBuf[i]);
      if (v > peak) peak = v;
    }
    return peak > 0 ? Math.max(-60, 20 * Math.log10(peak)) : -60;
  });
}

// ---- 取帧队列（串行，统一走预览视频）----
function seekSettled(v, t) {
  if (v.readyState >= 2 && Math.abs(v.currentTime - t) < 1e-4) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      v.removeEventListener('seeked', finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 8000);
    v.addEventListener('seeked', finish);
    v.currentTime = t;
  });
}

// 页面的动画帧回调停了（后台标签页、内嵌浏览器）：这种环境下闲置过的 <video> 跳转后画面不再更新，取帧前重新加载一次
let lastRaf = 0;
(function rafPing() {
  lastRaf = performance.now();
  requestAnimationFrame(rafPing);
})();
let lastGrabAt = 0;

function reloadPreview() {
  return new Promise((resolve) => {
    const pv = previewVideo;
    const done = () => {
      pv.removeEventListener('loadedmetadata', done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 6000);
    pv.addEventListener('loadedmetadata', done);
    pv.load();
  });
}

function grab(t, fn) {
  grabPending++;
  const job = grabChain.then(async () => {
    if (!P.url) return null;
    const now = performance.now();
    if (now - lastRaf > 1500 && now - lastGrabAt > 6000) await reloadPreview();
    lastGrabAt = performance.now();
    await seekSettled(previewVideo, clamp(t, 0, P.duration));
    return fn(previewVideo);
  });
  grabChain = job.catch(() => {}).finally(() => { grabPending--; });
  return job;
}

// 当前画面原尺寸截图（直接取主视频，所见即所得）
export async function captureStill() {
  if (!video.videoWidth || video.readyState < 2) return null;
  const c = createCanvas(video.videoWidth, video.videoHeight);
  c.getContext('2d').drawImage(video, 0, 0);
  return canvasToBlob(c, 'image/jpeg', 0.92);
}

// ---- WebCodecs 取帧通道（MP4 / MOV）：在 worker 里直接解码，不依赖 <video> 的画面呈现 ----
// 页面在后台或内嵌浏览器里时，<video> 跳转后画面可能不更新；这条路不受影响，而且取到的是精确的那一帧
let frameWorker = null;
let frameSeq = 0;
let frameKey = 0;              // 当前文件的会话编号，换文件后 worker 重新打开
let frameOk = false;           // 当前文件能否走这条通道（失败过就退回 video）
const frameJobs = new Map();

function getFrameWorker() {
  if (frameWorker) return frameWorker;
  frameWorker = new Worker(new URL('./frame-worker.js', import.meta.url), { type: 'module' });
  frameWorker.onmessage = (e) => {
    const msg = e.data;
    const job = frameJobs.get(msg.id);
    if (!job) return;
    frameJobs.delete(msg.id);
    if (msg.type === 'done') job.resolve(msg.result);
    else job.reject(Object.assign(new Error(msg.message), { code: msg.code }));
  };
  frameWorker.onerror = (e) => {
    const err = new Error(e.message || '取帧模块异常');
    for (const job of frameJobs.values()) job.reject(err);
    frameJobs.clear();
    frameWorker?.terminate();
    frameWorker = null;
  };
  return frameWorker;
}

function frameCall(type, payload) {
  return new Promise((resolve, reject) => {
    const id = ++frameSeq;
    let settled = false;
    let watchdog = null;
    const done = (ok, value) => {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      ok ? resolve(value) : reject(value);
    };
    const stalled = () => {
      if (settled) return;
      frameJobs.delete(id);
      try { frameWorker?.terminate(); } catch { /* ignore */ }
      frameWorker = null;                  // 下次调用重建 worker
      done(false, Object.assign(new Error('解码器没有响应'), { code: 'STALL' }));
    };
    frameJobs.set(id, {
      resolve: (v) => done(true, v),
      reject: (err) => done(false, err),
    });
    try {
      getFrameWorker().postMessage({ id, type, ...payload });
      watchdog = setTimeout(stalled, 12000);   // 单帧取帧不应超过 12 秒；卡死就回退 video 取帧
    } catch (err) {
      frameJobs.delete(id);
      done(false, err);
    }
  });
}

// 取某一时刻的 RGBA 像素（{ data, width, height, time }）；这条通道不可用（非 MP4、编码解不了）时返回 null
export async function grabPixels(t, maxW) {
  const p = S.project;
  if (!frameOk || !frameKey || !p) return null;
  try {
    return await frameCall('frame', { key: frameKey, file: p.blob, time: clamp(t, 0, P.duration), maxW });
  } catch (err) {
    console.warn('WebCodecs 取帧不可用，改用 video 取帧', err);
    frameOk = false;
    return null;
  }
}

// 取某一时刻的画面，返回 ImageBitmap：优先 WebCodecs，否则用预览 video 画到画布
async function grabImage(t, maxW) {
  const img = await grabPixels(t, maxW);
  if (img) return createImageBitmap(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height));
  return grab(t, (v) => {
    const [w, h] = maxW ? fitSize(v.videoWidth, v.videoHeight, maxW) : [v.videoWidth, v.videoHeight];
    const c = createCanvas(w, h);
    c.getContext('2d').drawImage(v, 0, 0, w, h);
    return createImageBitmap(c);
  });
}

function bitmapToCanvas(bmp) {
  const c = createCanvas(bmp.width, bmp.height);
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close();
  return c;
}

// 任意时间点的画面，返回 canvas；不打断主画面
export async function grabCanvas(t, maxW = 0) {
  const bmp = await grabImage(t, maxW);
  return bmp ? bitmapToCanvas(bmp) : null;
}

async function jpegAt(t, maxW, quality) {
  const bmp = await grabImage(t, maxW);
  return bmp ? canvasToBlob(bitmapToCanvas(bmp), 'image/jpeg', quality) : null;
}

// ---- 缩略图 ----
export function thumbURL(blob) {
  if (!blob) return '';
  let url = thumbUrls.get(blob);
  if (!url) {
    url = URL.createObjectURL(blob);
    thumbUrls.set(blob, url);
  }
  return url;
}

export function dropThumbURLs() {
  for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
  thumbUrls.clear();
}

// 为镜头生成首帧缩略图（已存在的跳过）
export async function ensureShotThumbs(p, shots, { force = false } = {}) {
  let made = 0;
  for (const shot of shots) {
    if (!force && p.thumbs[shot.key]) continue;
    if (S.project !== p) break;
    const offset = Math.min(0.06, (shot.end - shot.start) / 3);
    const blob = await jpegAt(shot.start + offset, 360, 0.82).catch(() => null);
    if (!blob) break;
    p.thumbs[shot.key] = blob;
    made++;
    await nextTick();
  }
  if (made) {
    bus.emit('thumbs', made);
    touch();          // 缩略图也是工程数据，别只留在内存里
  }
  return made;
}

// 时间线胶片：整片均匀取若干帧
export async function buildStrip(p, { onProgress } = {}) {
  const token = ++stripToken;
  for (const s of p.strip) s.bmp.close?.();
  p.strip = [];
  const count = Math.min(600, Math.max(40, Math.round(p.duration)));
  const stepT = p.duration / count;
  for (let i = 0; i < count; i++) {
    if (token !== stripToken || S.project !== p) return false;
    const t = (i + 0.5) * stepT;
    const bmp = await grabImage(t, 120).catch(() => null);
    if (bmp) p.strip.push({ t, bmp });
    if (i % 10 === 0) {
      onProgress?.((i + 1) / count);
      await nextTick();
    }
  }
  return true;
}

// ---- 悬停预览 ----
const hover = $('hover-preview');
const hoverCanvas = hover.querySelector('canvas');
const hoverLabel = hover.querySelector('span');
let hoverSeq = 0;
let hoverBusy = false;     // 上一张还没取回来就先不排队，鼠标停下的那个时刻会补取
let hoverWant = null;

export function showHoverPreview(t, x, y) {
  if (!S.project) return;
  hover.hidden = false;
  const left = Math.min(window.innerWidth - 214, Math.max(4, x + 14));
  const top = y - 134 < 4 ? y + 18 : y - 134;
  hover.style.left = left + 'px';
  hover.style.top = top + 'px';
  hoverLabel.textContent = fmtTC(t, S.project.fps);
  hoverWant = { t, seq: ++hoverSeq };
  if (hoverBusy) return;
  hoverBusy = true;
  (async () => {
    try {
      while (hoverWant) {
        const { t: want, seq } = hoverWant;
        hoverWant = null;
        const c = await grabCanvas(want, 200);
        if (!c || seq !== hoverSeq) continue;
        if (hoverCanvas.width !== c.width || hoverCanvas.height !== c.height) { hoverCanvas.width = c.width; hoverCanvas.height = c.height; }
        hoverCanvas.getContext('2d').drawImage(c, 0, 0);
      }
    } catch { /* 取不到就算了 */ } finally {
      hoverBusy = false;
    }
  })();
}

export function hideHoverPreview() {
  hoverSeq++;
  hover.hidden = true;
}

// 故事板卡片悬停时循环播放某个镜头
let rangeToken = 0;
export async function previewRange(target, a, b) {
  const token = ++rangeToken;
  await seekSettled(previewVideo, clamp(a, 0, P.duration));
  if (token !== rangeToken) return;
  await previewVideo.play().catch(() => {});
  if (token !== rangeToken || previewVideo.paused) return;
  let last = 0;
  const paint = () => {
    if (token !== rangeToken) return;
    // 用「动画帧 + 定时器」推进：rVFC 在后台标签页 / 内嵌浏览器里可能根本不触发
    if (performance.now() - last >= 33) {
      last = performance.now();
      const v = previewVideo;
      if ((v.currentTime >= b - 0.5 / (S.project?.fps || 25) || v.ended) && !v.seeking) v.currentTime = a;
      const [w, h] = fitSize(v.videoWidth, v.videoHeight, 400);
      if (target.width !== w || target.height !== h) { target.width = w; target.height = h; }
      if (v.readyState >= 2) target.getContext('2d').drawImage(v, 0, 0, w, h);
    }
    onNextFrame(paint, 34);
  };
  paint();
}

export function stopPreviewRange() {
  rangeToken++;
  previewVideo.pause();
}

// ---- 帧率探测（兜底方案）：二分跳转找出两个相邻的换帧时刻，间隔即帧时长 ----
export async function detectFPSBySeeking(presets) {
  if (!P.duration || !P.url) return null;
  const c = createCanvas(32, 18);
  const g = c.getContext('2d', { willReadFrequently: true });
  const sigAt = (t) => grab(t, (v) => {
    g.drawImage(v, 0, 0, 32, 18);
    const d = g.getImageData(0, 0, 32, 18).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0;
    return h;
  });
  const bounds = [];
  let t = Math.min(P.duration * 0.3, 30);
  let sig = await sigAt(t).catch(() => null);
  if (sig == null) return null;
  for (let i = 0; bounds.length < 2 && i < 60; i++) {
    if (t > P.duration - 0.05) break;
    const next = t + 0.02;
    const nextSig = await sigAt(next);
    if (nextSig !== sig) {
      // 在 [t, next] 里二分，逼近换帧时刻
      let lo = t, hi = next;
      while (hi - lo > 0.0004) {
        const mid = (lo + hi) / 2;
        if ((await sigAt(mid)) === sig) lo = mid;
        else hi = mid;
      }
      bounds.push(hi);
      t = hi;
      sig = await sigAt(t);
    } else {
      t = next;
      sig = nextSig;
    }
  }
  if (bounds.length < 2) return null;
  const raw = 1 / (bounds[1] - bounds[0]);
  if (!(raw > 5 && raw < 130)) return null;
  const near = presets.find((f) => Math.abs(f - raw) / f < 0.03);
  return near || Math.round(raw * 100) / 100;
}

export function diagnostics() {
  return {
    zoom: P.zoom,
    aids: { ...P.aids },
    loop: P.loop,
    grabPending,
    frames: { ok: frameOk, key: frameKey },     // WebCodecs 取帧通道状态
    audioReady: !!actx,
    readyState: video.readyState,
    size: [video.videoWidth, video.videoHeight],
  };
}
