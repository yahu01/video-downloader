// 片段导出（主线程侧）：把转码任务交给 export-worker，负责进度回传与取消。
// worker 加载失败或不支持 WebCodecs 编码时直接报错，由调用方决定是否回退到实时录制
let worker = null;
let seq = 0;
const jobs = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./export-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const msg = e.data;
    const job = jobs.get(msg.id);
    if (!job) return;
    if (msg.type === 'done') {
      jobs.delete(msg.id);
      job.resolve({ blob: new Blob([msg.result], { type: 'video/mp4' }), audioCodec: msg.audioCodec });
    } else if (msg.type === 'progress') {
      job.onProgress?.(msg);
    } else if (msg.type === 'error') {
      jobs.delete(msg.id);
      job.reject(Object.assign(new Error(msg.message), { code: msg.code }));
    }
  };
  worker.onerror = (e) => {
    // worker 模块加载失败或崩溃：所有任务报错，下次调用时重建
    const err = new Error(e.message || '导出模块加载失败');
    for (const job of jobs.values()) job.reject(err);
    jobs.clear();
    worker.terminate();
    worker = null;
  };
  return worker;
}

export const canTranscode = () => typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined';

// source: 视频 Blob / File；opts: { start, end, width, height, fps, audio: { sampleRate, data: [Float32Array] } | null, audioBitrate, onProgress, signal }
// 返回 { blob, audioCodec }；audioCodec 为 null 表示这个浏览器编不了声音，文件里没有音轨
export function exportMp4(source, opts) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const onAbort = () => worker?.postMessage({ type: 'cancel', id });
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    jobs.set(id, {
      onProgress: opts.onProgress,
      resolve: (value) => { opts.signal?.removeEventListener('abort', onAbort); resolve(value); },
      reject: (err) => { opts.signal?.removeEventListener('abort', onAbort); reject(err); },
    });
    try {
      if (!canTranscode()) throw new Error('当前浏览器不支持视频编码（WebCodecs）');
      const transfer = opts.audio ? opts.audio.data.map((d) => d.buffer) : [];
      getWorker().postMessage({
        id, type: 'export', file: source,
        start: opts.start, end: opts.end, width: opts.width, height: opts.height, fps: opts.fps,
        audio: opts.audio || null, audioBitrate: opts.audioBitrate || 128000,
      }, transfer);
    } catch (err) {
      jobs.delete(id);
      reject(err);
    }
  });
}
