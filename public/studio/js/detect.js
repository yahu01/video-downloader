// 镜头探测调度：优先走 WebCodecs worker（mp4box 解封装 + 解码），不可用时回退到 video 逐点取帧的兼容模式
import { S } from './bus.js';
import { settings } from './settings.js';
import { FPS_PRESETS } from './config.js';
import { ShotDetector, makeFeatures, fillFeatures, thresholdFor, FEATURE_W, FEATURE_H } from './shotfeat.js';

let worker = null;
let seq = 0;
const jobs = new Map();

export const canUseWebCodecs = () =>
  typeof VideoDecoder !== 'undefined' && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./media-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const msg = e.data;
    const j = jobs.get(msg.id);
    if (!j) return;
    if (msg.type === 'progress') j.onProgress?.(msg);
    else {
      jobs.delete(msg.id);
      if (msg.type === 'done') j.resolve(msg.result);
      else j.reject(Object.assign(new Error(msg.message), { code: msg.code }));
    }
  };
  worker.onerror = (e) => {
    console.warn('媒体 worker 异常，改用兼容模式', e.message);
    for (const j of jobs.values()) j.reject(Object.assign(new Error('媒体 worker 异常'), { code: 'WORKER' }));
    jobs.clear();
    worker?.terminate();
    worker = null;
  };
  return worker;
}

function call(type, payload, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    let settled = false;
    let watchdog = null;
    const done = (ok, value) => {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      signal?.removeEventListener('abort', onAbort);
      ok ? resolve(value) : reject(value);
    };
    const onAbort = () => {
      if (settled) return;
      try { worker?.postMessage({ type: 'cancel', id }); } catch { /* ignore */ }
      done(false, abortError());
    };
    jobs.set(id, {
      resolve: (v) => done(true, v),
      reject: (err) => done(false, err),
      onProgress: (msg) => {
        // 有进度就说明解码器还活着，续一次看门狗（最长 25 秒不出帧才算卡死）
        if (watchdog) { clearTimeout(watchdog); watchdog = setTimeout(stalled, 25000); }
        onProgress?.(msg);
      },
    });
    const stalled = () => {
      if (settled) return;
      console.warn('媒体 worker 卡住，终止并回退兼容模式');
      jobs.delete(id);
      try { worker?.terminate(); } catch { /* ignore */ }
      worker = null;                       // 下次调用重建 worker
      done(false, Object.assign(new Error('解码器没有响应'), { code: 'STALL' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    // 探测整片可能很久：这里只盯「连续不出进度」的时间，不限制总时长
    watchdog = setTimeout(stalled, 25000);
    try {
      getWorker().postMessage({ id, type, ...payload });
    } catch (err) {
      jobs.delete(id);
      done(false, err);
    }
  });
}

const abortError = () => Object.assign(new Error('已取消'), { name: 'AbortError' });

// 媒体探测：容器时长、视频编码 / 尺寸 / 帧率。不是 MP4 或环境不支持时返回 null
export async function probeMedia(file) {
  if (!canUseWebCodecs()) return null;
  try {
    return await call('probe', { file });
  } catch {
    return null;
  }
}

// 帧率：优先用容器里的采样间隔，吸附到常见档位
export async function detectFps(p, fallback) {
  const info = await probeMedia(p.blob);
  if (info?.video?.fps > 1) {
    const measured = info.video.fps;
    const nearest = FPS_PRESETS.reduce((best, f) => (Math.abs(f - measured) < Math.abs(best - measured) ? f : best), FPS_PRESETS[0]);
    const fps = Math.abs(nearest - measured) / measured < 0.03 ? nearest : Math.round(measured * 100) / 100;
    return { fps, info };
  }
  return { fps: (await fallback()) || settings.fps, info: null };
}

// ---- 兼容模式：隐藏的 video 倍速播放，按固定间隔取样打分。任何能播放的格式都能跑 ----
const compatVideo = document.createElement('video');
compatVideo.muted = true;
compatVideo.playsInline = true;
compatVideo.preload = 'auto';
const compatCanvas = document.createElement('canvas');
compatCanvas.width = FEATURE_W;
compatCanvas.height = FEATURE_H;
const compatCtx = compatCanvas.getContext('2d', { willReadFrequently: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

function loadMetadata(v) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      v.removeEventListener('loadedmetadata', ok);
      v.removeEventListener('error', bad);
    };
    const bad = () => { cleanup(); reject(new Error('视频无法解码')); };
    const ok = () => { cleanup(); resolve(); };
    const timer = setTimeout(bad, 15000);
    v.addEventListener('loadedmetadata', ok);
    v.addEventListener('error', bad);
  });
}

export async function detectShotsCompat(p, { start = 0, end = p.duration, sensitivity = 100, minShot = 0.5, mode = 'fast', signal, onProgress } = {}) {
  const url = URL.createObjectURL(p.blob);
  const rate = mode === 'precise' ? 15 : 10;             // 每秒取几个样
  const step = 1 / rate;
  const speed = Math.min(8, Math.max(2, rate * 0.6));    // 播放倍速：保证每个采样间隔里至少能拿到一帧
  // 采样间隔大，运动积累的差异也大，阈值相应抬高
  const detector = new ShotDetector({ threshold: thresholdFor(sensitivity) * 1.3, minShot, mode: 'fast', fps: rate });
  const v = compatVideo;
  const samples = [];
  const capture = (t) => {
    compatCtx.drawImage(v, 0, 0, FEATURE_W, FEATURE_H);
    const feat = makeFeatures();
    fillFeatures(feat, compatCtx.getImageData(0, 0, FEATURE_W, FEATURE_H).data);
    samples.push({ t, feat });
  };
  const span = Math.max(0.001, end - start);
  const report = (t) => onProgress?.({ t, ratio: Math.min(1, (t - start) / span) });
  const aborted = () => (signal?.aborted ? abortError() : null);

  // 对 [a, b) 逐点跳转取样。播放取样被节流留下载空档时用它补齐
  const fillRange = async (a, b) => {
    for (let t = a + step * 0.5; t < b; t += step) {
      const err = aborted();
      if (err) throw err;
      await seekSettled(v, t);
      capture(t);
      if (samples.length % 10 === 0) report(t);
    }
  };

  try {
    v.src = url;
    v.playbackRate = speed;
    await loadMetadata(v);
    await seekSettled(v, start);
    // 第一遍：倍速播放，定时器驱动取样（前台标签页下很快）
    try {
      await v.play();
      let lastSample = -Infinity;
      while (!v.ended && !v.paused && v.currentTime < end) {
        const err = aborted();
        if (err) throw err;
        const t = v.currentTime;
        if (t - lastSample >= step) {
          lastSample = t;
          capture(t);
          if (samples.length % 12 === 0) report(t);
        }
        await wait(Math.max(8, (step / speed) * 600));
      }
      v.pause();
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      // 播放被浏览器拦下等情况：全部留给下面的跳转取样
    }
    // 第二遍：补齐过大的空档（页面在后台时定时器被节流，第一遍会漏掉很多）
    samples.sort((x, y) => x.t - y.t);
    let prev = start;
    for (const s of samples) {
      if (s.t - prev > step * 1.5) await fillRange(prev, s.t);
      prev = s.t;
    }
    if (end - prev > step * 0.5) await fillRange(prev, end);
    samples.sort((x, y) => x.t - y.t);
    for (const s of samples) detector.push(s.feat, s.t);
    report(end);
    return { cuts: detector.cuts().filter((x) => x > start && x < end), frames: samples.length, engine: 'compat' };
  } finally {
    v.pause();
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}

// 快速通道：worker 里 mp4box 解封装 + WebCodecs 解码
export function detectShotsWebCodecs(p, opts) {
  const { sensitivity = 100, mode = 'fast', signal, onProgress } = opts;
  return call('detect', {
    file: p.blob,
    start: opts.start ?? 0,
    end: opts.end ?? p.duration,
    sensitivity,
    threshold: thresholdFor(sensitivity),
    minShot: opts.minShot ?? 0.5,
    mode,
    fps: p.fps,
  }, { onProgress, signal });
}

// 统一入口：按设置选引擎；自动模式下 WebCodecs 失败就回退兼容模式
export async function detectShots(p, opts) {
  const { signal, onProgress } = opts;
  const engine = settings.detect.engine;
  if (engine !== 'compat' && canUseWebCodecs()) {
    try {
      return await detectShotsWebCodecs(p, opts);
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'ABORT') throw abortError();
      console.warn('WebCodecs 探测不可用，回退兼容模式：', err.message);
      if (engine === 'webcodecs') throw err;
    }
  } else if (signal?.aborted) {
    throw abortError();
  }
  return detectShotsCompat(p, { ...opts, signal, onProgress });
}

// 当前工程能否走快速通道的粗略判断（给诊断面板用）
export function engineInfo() {
  if (!canUseWebCodecs()) return '兼容模式（video 取帧）';
  return settings.detect.engine === 'compat' ? '兼容模式（video 取帧）' : '智能加速（mp4box + WebCodecs），不可用时自动回退';
}
export { S };
