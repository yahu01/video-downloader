// media-worker.js —— 模块 worker：mp4box 解封装 + WebCodecs 解码，提供「媒体探测」与「镜头探测」。
// 文件分块顺序读取；moov 在文件尾时，之前读过的数据已被解析器丢弃，从目标关键帧处重新读即可，不会把整个文件留在内存
// 解封装的公共代码在 demux.js，与 export-worker（片段导出）共用
import { openUntilReady, feedRest, videoConfig, videoTimeline, seekVideo, makeSampler, fail, tick } from './demux.js';
import { ShotDetector, FEATURE_W, FEATURE_H, fillFeatures } from './shotfeat.js';

let job = { id: 0, cancelled: false };

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    if (job.id === msg.id) job.cancelled = true;
    return;
  }
  job = { id: msg.id, cancelled: false };
  run(msg).catch((err) => {
    self.postMessage({ id: msg.id, type: 'error', code: err.code || '', message: err.message || String(err) });
  });
};

async function run(msg) {
  if (msg.type === 'probe') return self.postMessage({ id: msg.id, type: 'done', result: await probe(msg) });
  if (msg.type === 'detect') return self.postMessage({ id: msg.id, type: 'done', result: await detect(msg) });
  fail('未知任务：' + msg.type);
}

async function probe(msg) {
  const state = { pos: 0 };
  const f = await openUntilReady(msg.file, state);
  const info = f.getInfo();
  const v = info.videoTracks?.[0] || null;
  const a = info.audioTracks?.[0] || null;
  let fps = 0;
  if (v) {
    const samples = f.getTrackById(v.id)?.samples || [];
    const deltas = [];
    for (let i = 1; i < Math.min(samples.length, 240); i++) deltas.push(samples[i].dts - samples[i - 1].dts);
    if (deltas.length) {
      deltas.sort((x, y) => x - y);
      fps = v.timescale / deltas[deltas.length >> 1];
    } else if (v.duration) {
      fps = (v.nb_samples * v.timescale) / v.duration;
    }
  }
  const result = {
    container: 'mp4',
    // Movie.duration 在这个版本里是「影片时间刻度」为单位的原始值，按视频轨自己的刻度换算最稳
    duration: v && v.timescale ? v.duration / v.timescale : (info.timescale ? info.duration / info.timescale : info.duration || 0),
    video: v && {
      codec: v.codec,
      width: v.video?.width || v.track_width,
      height: v.video?.height || v.track_height,
      fps: Math.round(fps * 100) / 100,
      frames: v.nb_samples,
      timescale: v.timescale,
    },
    audio: a && { codec: a.codec, sampleRate: a.audio?.sample_rate || 0, channels: a.audio?.channel_count || 0 },
  };
  f.stop();
  return result;
}

async function detect(msg) {
  const { file } = msg;
  const start = Math.max(0, msg.start || 0);
  const sensitivity = msg.sensitivity ?? 100;
  const minShot = msg.minShot ?? 0.5;
  const mode = msg.mode === 'precise' ? 'precise' : 'fast';
  const cancelled = () => job.cancelled;
  const state = { pos: 0, done: false, stop: false, over: false };

  const f = await openUntilReady(file, state, cancelled);
  const info = f.getInfo();
  const track = info.videoTracks?.[0];
  if (!track) fail('文件里没有视频轨', 'NO_VIDEO');
  const { config } = videoConfig(f.getTrackById(track.id), track);
  const support = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!support.supported) fail('浏览器不支持解码这种编码（' + track.codec + '）', 'UNSUPPORTED');

  const { timescale, editShift } = videoTimeline(f, track);
  const endT = Math.min(msg.end ?? Infinity, track.duration ? track.duration / timescale : Infinity);

  // 取样：mp4box 每凑够一批就回调，转成待解码块；数据转手后立即释放
  const queue = [];
  f.onSamples = (id, user, samples) => {
    for (const s of samples) {
      if (!s.data) return;
      queue.push(new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round(((s.cts ?? s.dts) - editShift) * 1e6 / timescale),
        data: s.data,
      }));
    }
    f.releaseUsedSamples(id, samples[samples.length - 1].number + 1);
  };
  f.setExtractionOptions(track.id, null, { nbSamples: 40 });
  // seek 用的是媒体时间轴，要加上编辑列表的偏移，免得跳到目标之后的关键帧
  const seeked = seekVideo(f, f.getTrackById(track.id), start + editShift / timescale);
  f.start();
  if (seeked.offset < state.pos) state.pos = seeked.offset;

  const feed = feedRest(file, f, state, cancelled, () => queue.length > 240);

  // ---- 解码 + 逐帧打分 ----
  const sample = makeSampler(FEATURE_W, FEATURE_H);
  const detector = new ShotDetector({ threshold: msg.threshold, minShot, mode, fps: msg.fps || 25 });
  let decoded = 0, seen = 0, lastReport = 0;
  let decoderError = null;
  let wake = null;
  const reorder = [];      // 带双向预测编码的流，解码顺序不等于显示顺序，攒一小批按时间戳排序后再处理
  const process = (frame) => {
    const t = frame.timestamp / 1e6;
    if (t < start - 1e-6 || state.over) {
      frame.close();
      return;
    }
    if (t > endT) {
      frame.close();
      state.over = true;
      return;
    }
    decoded++;
    if (mode === 'fast' && decoded % 2 === 0) {
      frame.close();
      return;
    }
    const rgba = sample(frame);
    frame.close();
    const feat = detector.scratch();
    fillFeatures(feat, rgba);
    detector.push(feat, t);
    seen++;
    const now = performance.now();
    if (now - lastReport > 250) {
      lastReport = now;
      const span = Math.max(0.001, endT - start);
      self.postMessage({ id: msg.id, type: 'progress', t, ratio: Math.min(1, (t - start) / span) });
    }
  };
  const emit = () => {
    if (!reorder.length) return;
    let k = 0;
    for (let i = 1; i < reorder.length; i++) if (reorder[i].timestamp < reorder[k].timestamp) k = i;
    process(reorder.splice(k, 1)[0]);
  };

  const decoder = new VideoDecoder({
    output: (frame) => {
      reorder.push(frame);
      if (reorder.length >= 10) emit();
      if (wake) { const w = wake; wake = null; w(); }
    },
    error: (e) => { decoderError = e; if (wake) { const w = wake; wake = null; w(); } },
  });
  decoder.configure(config);

  try {
    while (true) {
      if (job.cancelled) fail('已取消', 'ABORT');
      if (decoderError) fail('解码失败：' + decoderError.message, 'DECODE');
      if (state.over) {
        state.stop = true;
        break;
      }
      const chunk = queue.shift();
      if (chunk) {
        // 背压：解码器里积压太多时等它吐出几帧再喂
        while (decoder.decodeQueueSize > 8 && !decoderError) await new Promise((r) => { wake = r; });
        if (decoderError) continue;
        if (chunk.timestamp > (endT + 1) * 1e6) {
          state.stop = true;
          break;
        }
        decoder.decode(chunk);
      } else if (state.done) break;
      else await tick();
    }
    await feed;
    if (job.cancelled) fail('已取消', 'ABORT');
    await decoder.flush();
    // 重排序缓冲里还留着最后几帧，先处理完再标记结束
    while (reorder.length) emit();
    state.over = true;
  } finally {
    state.stop = true;
    try { decoder.close(); } catch { /* ignore */ }
    f.stop();
  }

  return {
    cuts: detector.cuts().filter((t) => t > start && t <= endT),
    frames: decoded,
    engine: 'webcodecs',
    codec: track.codec,
  };
}
