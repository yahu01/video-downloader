// export-worker.js —— 模块 worker：把 MP4 的一段重新编码成 MP4（H.264 画面 + AAC / Opus 声音）。
// mp4box 解封装 → VideoDecoder 解码 →（需要时缩放）→ VideoEncoder 编码 → mp4-muxer 封装；声音由主线程解码成 PCM 后送来。
// 比实时录制快得多，也不占用节目窗。非 MP4 或浏览器解不了的编码，主线程会回退到实时录制
import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer/mp4-muxer.js';
import { openUntilReady, feedRest, videoConfig, videoTimeline, seekVideo, fail, tick } from './demux.js';

let job = { id: 0, cancelled: false };

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    if (job.id === msg.id) job.cancelled = true;
    return;
  }
  job = { id: msg.id, cancelled: false };
  exportClip(msg).catch((err) => {
    self.postMessage({ id: msg.id, type: 'error', code: err.code || '', message: err.message || String(err) });
  });
};

// 按分辨率选码率与起始级别，再逐个试配置（基线 → 主 → 高 × 级别由低到高），取浏览器支持的第一档。
// 各家编码器认的级别并不齐全（例如有的不认 3.2），所以不能只试一个
async function pickVideoConfig(width, height, fps) {
  const mb = Math.ceil(width / 16) * Math.ceil(height / 16);
  const need = mb > 8192 ? 0x33 : mb > 3600 ? 0x28 : 0x1f;       // 5.1 / 4.0 / 3.1
  const bitrate = Math.round(Math.min(40e6, Math.max(1.2e6, width * height * fps * 0.11)) / 1000) * 1000;
  const base = {
    width, height, framerate: Math.round(fps * 100) / 100, bitrate,
    bitrateMode: 'variable', latencyMode: 'quality', avc: { format: 'avc' },
  };
  const levels = [...new Set([need, 0x28, 0x33])].filter((l) => l >= need);
  const notes = [];
  for (const profile of ['42', '4d', '64']) {
    for (const level of levels) {
      const config = { ...base, codec: `avc1.${profile}00${level.toString(16).padStart(2, '0')}` };
      let support;
      try {
        support = await VideoEncoder.isConfigSupported(config);
      } catch (err) {
        notes.push(config.codec + ': ' + err.message);
        continue;
      }
      if (support.supported) return config;
      notes.push(config.codec);
    }
  }
  fail('当前浏览器不支持 H.264 视频编码 [' + notes.join(' | ') + ']', 'NO_ENCODER');
}

async function pickAudioConfig(sampleRate, channels, bitrate) {
  for (const codec of ['mp4a.40.2', 'opus']) {
    const config = { codec, sampleRate, numberOfChannels: channels, bitrate: codec === 'opus' ? Math.min(96000, bitrate) : bitrate };
    const support = await AudioEncoder.isConfigSupported(config).catch(() => null);
    if (support?.supported) return config;
  }
  return null;
}

// 等编码器把积压吐到 limit 以下
function waitEncoder(encoder, limit) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      encoder.removeEventListener('dequeue', finish);
      clearTimeout(timer);
      resolve();
    };
    encoder.addEventListener('dequeue', finish);
    const timer = setTimeout(finish, 250);
    if (encoder.encodeQueueSize <= limit) finish();
  });
}

async function exportClip(msg) {
  const { file } = msg;
  const start = Math.max(0, msg.start || 0);
  const end = msg.end;
  if (!(end > start)) fail('导出范围无效');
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
  const endT = Math.min(end, track.duration ? track.duration / timescale : Infinity);
  const width = Math.max(2, Math.round(msg.width / 2) * 2);
  const height = Math.max(2, Math.round(msg.height / 2) * 2);
  const fps = msg.fps || 25;
  const vconfig = await pickVideoConfig(width, height, fps);

  const audio = msg.audio || null;
  const channels = audio ? Math.min(2, audio.data.length) : 0;
  const aconfig = audio && channels ? await pickAudioConfig(audio.sampleRate, channels, msg.audioBitrate || 128000) : null;

  // ---- 封装器与编码器 ----
  let encError = null;
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height },
    audio: aconfig ? { codec: aconfig.codec === 'opus' ? 'opus' : 'aac', numberOfChannels: aconfig.numberOfChannels, sampleRate: aconfig.sampleRate } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });
  const venc = new VideoEncoder({
    output: (chunk, meta) => {
      try { muxer.addVideoChunk(chunk, meta); } catch (err) { encError = err; }
    },
    error: (e) => { encError = e; },
  });
  let aenc = null;
  if (aconfig) {
    aenc = new AudioEncoder({
      output: (chunk, meta) => {
        try { muxer.addAudioChunk(chunk, meta); } catch (err) { encError = err; }
      },
      error: (e) => { encError = e; },
    });
    aenc.configure(aconfig);
  }
  venc.configure(vconfig);

  // 取样：mp4box 每凑够一批就回调，转成待解码块；数据转手后立即释放
  const queue = [];
  f.onSamples = (id, user, samples) => {
    for (const s of samples) {
      if (!s.data) continue;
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

  // ---- 解码 → 缩放 → 编码 ----
  let scaleCanvas = null;
  const scaled = (frame) => {
    scaleCanvas ||= new OffscreenCanvas(width, height);
    const g = scaleCanvas.getContext('2d', { alpha: false });
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(frame, 0, 0, width, height);
    return new VideoFrame(scaleCanvas, { timestamp: frame.timestamp, duration: frame.duration });
  };
  let encoded = 0, lastReport = 0;
  let decoderError = null;
  let wake = null;
  let outCount = 0;          // 解码器已吐出的帧数：长时间不增长说明解码器卡死了
  const gop = Math.max(1, Math.round(fps * 2));
  const reorder = [];      // 带双向预测编码的流，解码顺序不等于显示顺序，攒一批按时间戳排序后再处理
  const emit = () => {
    if (!reorder.length) return;
    let k = 0;
    for (let i = 1; i < reorder.length; i++) if (reorder[i].timestamp < reorder[k].timestamp) k = i;
    const frame = reorder.splice(k, 1)[0];
    const t = frame.timestamp / 1e6;
    if (t < start - 1e-6 || state.over || encError) {
      frame.close();
      return;
    }
    if (t >= endT - 1e-6) {
      frame.close();
      state.over = true;
      return;
    }
    const sameSize = frame.displayWidth === width && frame.displayHeight === height && frame.rotation === 0;
    const out = sameSize ? frame : scaled(frame);
    venc.encode(out, { keyFrame: encoded % gop === 0 });
    if (out !== frame) out.close();
    frame.close();
    encoded++;
    const now = performance.now();
    if (now - lastReport > 250) {
      lastReport = now;
      const span = Math.max(0.001, endT - start);
      self.postMessage({ id: msg.id, type: 'progress', stage: 'video', t, ratio: Math.min(1, (t - start) / span) });
    }
  };
  const decoder = new VideoDecoder({
    output: (frame) => {
      outCount++;
      reorder.push(frame);
      if (reorder.length >= 16) emit();
      if (wake) { const w = wake; wake = null; w(); }
    },
    error: (e) => { decoderError = e; if (wake) { const w = wake; wake = null; w(); } },
  });
  decoder.configure(config);

  const progress = (stage, ratio) => self.postMessage({ id: msg.id, type: 'progress', stage, ratio });
  try {
    while (true) {
      if (job.cancelled) fail('已取消', 'ABORT');
      if (decoderError) fail('解码失败：' + decoderError.message, 'DECODE');
      if (encError) fail('视频编码失败：' + encError.message, 'ENCODE');
      if (state.over) {
        state.stop = true;
        break;
      }
      const chunk = queue.shift();
      if (chunk) {
        // 背压：解码器 / 编码器里积压太多时等它们消化。约 6 秒毫无进展视为解码器卡死，
        // 报错让主线程回退实时录制，而不是永远挂起（等待中也要能响应取消）
        let idle = 0;
        let lastOut = outCount;
        while (decoder.decodeQueueSize > 8 && !decoderError) {
          await Promise.race([new Promise((r) => { wake = r; }), new Promise((r) => setTimeout(r, 2000))]);
          wake = null;
          if (job.cancelled) fail('已取消', 'ABORT');
          if (outCount === lastOut) {
            if (++idle >= 3) fail('解码器没有响应', 'DECODE');
          } else {
            idle = 0;
            lastOut = outCount;
          }
        }
        if (decoderError) continue;
        if (chunk.timestamp > (endT + 1) * 1e6) {
          state.stop = true;
          break;
        }
        decoder.decode(chunk);
        if (venc.encodeQueueSize > 6) await waitEncoder(venc, 3);
      } else if (state.done) break;
      else await tick();
    }
    await feed;
    if (job.cancelled) fail('已取消', 'ABORT');
    // 冲刷也可能卡死：15 秒不出结果按解码失败处理
    let flushed = false;
    await Promise.race([
      decoder.flush().then(() => { flushed = true; }),
      new Promise((r) => setTimeout(r, 15000)),
    ]);
    if (!flushed) fail('解码器没有响应', 'DECODE');
    // 重排序缓冲里还留着最后几帧（带双向预测的流解码顺序不等于显示顺序），先全部编码完再标记结束
    while (reorder.length) emit();
    state.over = true;
    if (decoderError) fail('解码失败：' + decoderError.message, 'DECODE');
    if (encError) fail('视频编码失败：' + encError.message, 'ENCODE');

    // ---- 声音：平面 PCM → 每 100ms 一块 AudioData ----
    if (aenc && audio) {
      progress('audio', 0);
      const chans = audio.data.slice(0, channels);
      const frames = Math.min(...chans.map((c) => c.length));
      const block = Math.max(1, Math.round(audio.sampleRate * 0.1));
      const buf = new Float32Array(block * channels);
      for (let off = 0; off < frames; off += block) {
        if (job.cancelled) fail('已取消', 'ABORT');
        const n = Math.min(block, frames - off);
        const data = n === block ? buf : new Float32Array(n * channels);
        for (let c = 0; c < channels; c++) data.set(chans[c].subarray(off, off + n), c * n);
        const ad = new AudioData({
          format: 'f32-planar', sampleRate: audio.sampleRate, numberOfFrames: n, numberOfChannels: channels,
          timestamp: Math.round((off / audio.sampleRate) * 1e6), data,
        });
        aenc.encode(ad);
        ad.close();
        if (aenc.encodeQueueSize > 20) await waitEncoder(aenc, 8);
        if (off % (block * 30) === 0) progress('audio', off / frames);
      }
      await aenc.flush();
    }
    progress('video', 1);
    await venc.flush();
    if (encError) fail('视频编码失败：' + encError.message, 'ENCODE');
    muxer.finalize();
  } finally {
    state.stop = true;
    try { decoder.close(); } catch { /* ignore */ }
    try { venc.close(); } catch { /* ignore */ }
    try { aenc?.close(); } catch { /* ignore */ }
    f.stop();
  }

  const buffer = muxer.target.buffer;
  self.postMessage({ id: msg.id, type: 'done', result: buffer, audioCodec: aconfig ? aconfig.codec : null }, [buffer]);
}
