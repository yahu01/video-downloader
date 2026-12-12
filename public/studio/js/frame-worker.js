// frame-worker.js —— 模块 worker：按时间点取画面（mp4box 解封装 + WebCodecs 解码，缩放后回传像素）。
// 不依赖 <video> 的画面呈现，页面在后台或内嵌浏览器里也能取到准确的帧；同一文件的连续请求复用解析器和解码器，
// 顺序取帧（胶片缩略图、GIF）时一路往后解即可，不用反复跳转
import { openUntilReady, videoConfig, videoTimeline, seekVideo, makeSampler, fail, tick } from './demux.js';

const CHUNK = 1024 * 1024;
const JUMP = 2.5;            // 目标离已解码位置超过这么多秒，就重新跳到关键帧，而不是顺序解过去
const REORDER = 12;          // 带双向预测的流解码顺序不等于显示顺序：攒一批，每次取时间戳最小的
const IDLE_MS = 10 * 60 * 1000;   // 这么久没有请求就关掉会话，释放解码器和读进来的数据
let session = null;
let chain = Promise.resolve();
let idleTimer = 0;

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'frame') {
    chain = chain.then(() => serve(msg)).catch((err) => {
      self.postMessage({ id: msg.id, type: 'error', code: err.code || '', message: err.message || String(err) });
    });
  } else if (msg.type === 'release') {
    chain = chain.then(async () => {
      await closeSession();
      self.postMessage({ id: msg.id, type: 'done', result: null });
    }).catch(() => {});
  }
};

async function closeSession() {
  const st = session;
  session = null;
  if (!st) return;
  st.closed = true;
  try { st.decoder?.close(); } catch { /* ignore */ }
  for (const frame of st.reorder) frame.close();
  st.reorder.length = 0;
  st.held?.close();
  st.held = null;
  try { st.parser?.stop(); } catch { /* ignore */ }
}

async function openSession(msg) {
  const st = {
    key: msg.key, file: msg.file, parser: null, pos: 0, eof: false, closed: false,
    queue: [], feed: null, feedDone: true, feedError: null,
    decoder: null, decoderError: null, wake: null, outCount: 0, reorder: [],
    decodedUntil: -Infinity, maxTime: -Infinity, lastTime: null, held: null, needKey: false,
    done: false, emit: null, samplers: new Map(),
  };
  st.parser = await openUntilReady(msg.file, st);
  if (st.closed) return st;
  const info = st.parser.getInfo();
  const track = info.videoTracks?.[0];
  if (!track) fail('文件里没有视频轨', 'NO_VIDEO');
  const { config } = videoConfig(st.parser.getTrackById(track.id), track);
  const support = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!support.supported) fail('浏览器不支持解码这种编码（' + track.codec + '）', 'UNSUPPORTED');
  const { timescale, editShift } = videoTimeline(st.parser, track);
  st.editShift = editShift / timescale;      // 换成秒（原始值的单位是轨道时间刻度）
  st.videoTrak = st.parser.getTrackById(track.id);
  st.parser.onSamples = (id, user, samples) => {
    const last = samples[samples.length - 1];
    if (last.data) {
      st.queue.push(new EncodedVideoChunk({
        type: last.is_sync ? 'key' : 'delta',
        timestamp: Math.round(((last.cts ?? last.dts) - editShift) * 1e6 / timescale),
        data: last.data,
      }));
    }
    st.parser.releaseUsedSamples(id, last.number + 1);
  };
  // 每读到一个小样就立刻交出来：攒批的话，跳转时解析器会以为批里的小样还在手里而直接跳过它们（含关键帧）
  st.parser.setExtractionOptions(track.id, null, { nbSamples: 1 });
  st.config = config;
  st.decoder = makeDecoder(st, config);
  return st;
}

function makeDecoder(st, config) {
  const decoder = new VideoDecoder({
    output: (frame) => {
      st.reorder.push(frame);
      st.outCount++;
      // 攒够一批就在这里先消化：硬解的输出画面数量有限，攥着不释放会把解码器卡住
      if (st.reorder.length >= REORDER) emitOne(st);
      if (st.wake) { const w = st.wake; st.wake = null; w(); }
    },
    error: (e) => {
      st.decoderError = e;
      if (st.wake) { const w = st.wake; st.wake = null; w(); }
    },
  });
  decoder.configure(config);
  return decoder;
}

// 持续把文件读给解析器；队列里攒够了或当前请求已满足时先不读，等消费者消化
function ensureFeed(st) {
  if (!st.feedDone) return;
  st.eof = false;
  st.feedDone = false;
  st.feed = (async () => {
    while (!st.closed) {
      while (!st.closed && (st.queue.length >= 48 || st.done)) await tick();
      if (st.closed) break;
      if (st.pos >= st.file.size) {
        st.eof = true;
        break;
      }
      const end = Math.min(st.file.size, st.pos + CHUNK);
      const buf = await st.file.slice(st.pos, end).arrayBuffer();
      if (st.closed) break;
      buf.fileStart = st.pos;
      try {
        // appendBuffer 返回「下一段该从哪里读」：通常是这段的末尾，但解析器缺前面某个采样的数据时会指回前面，要照办
        const next = st.parser.appendBuffer(buf, end >= st.file.size);
        if (next != null && Number.isFinite(next) && next !== buf.fileStart && next <= st.file.size) {
          st.repeat = next === st.lastWant ? (st.repeat || 0) + 1 : 0;
          st.lastWant = next;
          st.pos = st.repeat > 3 ? end : next;
        } else st.pos = end;
      } catch (err) {
        st.feedError = err;
        break;
      }
      await tick();
    }
    st.feedDone = true;
  })();
}

// 从重排序缓冲里取时间戳最小的一帧交给当前请求处理；没有请求在等就直接释放
function emitOne(st) {
  if (!st.reorder.length) return;
  let k = 0;
  for (let i = 1; i < st.reorder.length; i++) if (st.reorder[i].timestamp < st.reorder[k].timestamp) k = i;
  const frame = st.reorder.splice(k, 1)[0];
  const t = frame.timestamp / 1e6;
  st.decodedUntil = Math.max(st.decodedUntil, t);
  st.maxTime = Math.max(st.maxTime, t);
  if (st.emit) st.emit(frame);
  else frame.close();
}

// 等解码器吐出画面，带超时：万一某种编码不出画面也不能卡死
function parked(st) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      st.wake = null;
      resolve();
    };
    st.wake = finish;
    const timer = setTimeout(finish, 1500);
  });
}

// 跳到不晚于 t 的关键帧，丢掉解码器里上一段的残留
function seekTo(st, t) {
  st.queue.length = 0;
  for (const frame of st.reorder) frame.close();
  st.reorder.length = 0;
  st.held?.close();
  st.held = null;
  try { st.decoder.close(); } catch { /* ignore */ }
  st.decoderError = null;
  // seek 用的是媒体时间轴，要加上编辑列表的偏移，免得跳到目标之后的关键帧
  const seeked = seekVideo(st.parser, st.videoTrak, t + (st.editShift || 0));
  st.parser.start();
  st.pos = seeked.offset;
  st.eof = false;
  st.decoder = makeDecoder(st, st.config);
  st.decodedUntil = -Infinity;
  st.needKey = false;
}

// 取显示时间不晚于 t 的最后一帧，缩到最长边不超过 maxW（0 = 原尺寸）。返回 RGBA 像素
async function grab(st, t, maxW) {
  if (st.feedError) throw st.feedError;
  // 目标不早于最后一帧：直接给最后一帧（读过文件尾后才知道最后一帧在哪）
  const atEnd = st.lastTime != null && t >= st.lastTime - 1e-6;
  if (atEnd) t = st.lastTime;
  // 上一个请求留下的「目标之后的第一帧」正好可以作为这次的结果，接着往后解就行（它之后不能已经有帧被丢掉）
  const heldTime = st.held ? st.held.timestamp / 1e6 : Infinity;
  const reuse = !atEnd && !!st.held && t >= heldTime - 1e-6 && st.decodedUntil <= heldTime + 1e-6;
  const reached = Math.max(st.decodedUntil, st.reorder.reduce((m, f) => Math.max(m, f.timestamp / 1e6), -Infinity));
  const head = st.queue[0];
  // 目标在已解码位置之前、离得太远、解码器出错，或冲刷之后队首不是关键帧：重新跳转
  if (st.decoderError || atEnd || (st.needKey && !(head && head.type === 'key'))
    || (!reuse && (t < st.decodedUntil - 1e-6 || t > reached + JUMP))) {
    seekTo(st, t);
  }

  let best = null;                           // 不晚于 t 的最后一帧
  let firstAfter = null;                     // t 之后的第一帧，留给下一个请求
  if (reuse) {
    best = st.held;
    st.held = null;
  }
  st.done = false;
  st.emit = (frame) => {
    if (frame.timestamp / 1e6 <= t + 1e-6) {
      best?.close();
      best = frame;
    } else {
      if (firstAfter) frame.close();
      else firstAfter = frame;
      st.done = true;
    }
  };
  ensureFeed(st);
  try {
    while (!st.done) {
      if (st.feedError) fail('读取文件出错：' + st.feedError.message, 'READ');
      if (st.decoderError) fail('解码失败：' + st.decoderError.message, 'DECODE');
      const chunk = st.queue.shift();
      if (chunk) {
        if (chunk.timestamp > (t + 2) * 1e6) {
          // 读得比目标远多了，后面的是留给下次请求的；先把解码器里现有的帧吐出来
          st.queue.unshift(chunk);
          break;
        }
        // 背压：解码器里积压太多时等它吐出几帧再喂；等了几轮也没有新画面就当它卡死了
        for (let round = 0; st.decoder.decodeQueueSize > 8 && !st.decoderError; round++) {
          const outAt = st.outCount;
          await parked(st);
          if (st.outCount === outAt && round >= 3) fail('解码器没有响应', 'DECODE');
        }
        st.decoder.decode(chunk);
        if (chunk.type === 'key') st.needKey = false;
      } else if (st.eof || st.feedError) break;
      else await tick();
    }
    if (st.feedError) fail('读取文件出错：' + st.feedError.message, 'READ');
    if (!st.done) {
      // 没等到目标之后的那一帧（读到文件尾，或画面还堵在解码器里）：把解码器里的画面全吐出来。
      // 冲刷之后解码器只收关键帧，所以记一笔 needKey
      await st.decoder.flush();
      st.needKey = true;
      while (st.reorder.length) emitOne(st);
    }
  } finally {
    st.emit = null;
  }
  if (st.decoderError) fail('解码失败：' + st.decoderError.message, 'DECODE');
  if (st.eof && st.feedDone) st.lastTime = st.maxTime;
  // t 之后的第一帧留给下一个请求；目标早于第一帧时退而给第一帧
  const pick = best || firstAfter;
  st.held?.close();
  st.held = firstAfter && firstAfter !== pick ? firstAfter : null;
  if (!pick) return null;
  const out = toPixels(st, pick, maxW);
  const time = pick.timestamp / 1e6;
  pick.close();
  return { ...out, time };
}

// VideoFrame → RGBA。小图走 WebGL 采样；原尺寸、或带旋转信息的帧走 2D 画布
function toPixels(st, frame, maxW) {
  const rotation = frame.rotation || 0;
  const dw = frame.displayWidth, dh = frame.displayHeight;
  const square = rotation === 0 || rotation === 180;
  const vw = square ? dw : dh, vh = square ? dh : dw;      // 旋转前的可见尺寸
  if (maxW && rotation === 0) {
    const k = Math.min(1, maxW / Math.max(dw, dh));
    const w = Math.max(1, Math.round(dw * k)), h = Math.max(1, Math.round(dh * k));
    const cacheKey = w + 'x' + h;
    let sampler = st.samplers.get(cacheKey);
    if (!sampler) {
      sampler = makeSampler(w, h);
      st.samplers.set(cacheKey, sampler);
    }
    return { data: sampler(frame).slice(), width: w, height: h };
  }
  const k = Math.min(1, maxW ? maxW / Math.max(dw, dh) : 1);
  const w = Math.max(1, Math.round(dw * k)), h = Math.max(1, Math.round(dh * k));
  const canvas = new OffscreenCanvas(w, h);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (rotation) {
    g.translate(w / 2, h / 2);
    g.rotate((rotation * Math.PI) / 180);
    g.drawImage(frame, (-vw * k) / 2, (-vh * k) / 2, vw * k, vh * k);
  } else {
    g.drawImage(frame, 0, 0, w, h);
  }
  const img = g.getImageData(0, 0, w, h);
  return { data: new Uint8Array(img.data.buffer), width: w, height: h };
}

async function serve(msg) {
  if (!session || session.key !== msg.key) {
    await closeSession();
    session = await openSession(msg);
  }
  if (session.closed) fail('会话已关闭', 'ABORT');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { chain = chain.then(() => closeSession()).catch(() => {}); }, IDLE_MS);
  try {
    const result = await grab(session, Math.max(0, msg.time || 0), msg.maxW || 0);
    self.postMessage({ id: msg.id, type: 'done', result }, result ? [result.data.buffer] : []);
  } catch (err) {
    // 这个文件解不了：关掉会话，下次请求会重新打开或由调用方回退
    await closeSession();
    throw err;
  }
}
