// 音频：解码音轨得到波形峰值（带最大值金字塔，时间线任意缩放都是 O(像素数)）；按需截取一段 PCM
import { bus } from './bus.js';

let ctx = null;
let cached = null;          // 最近一次完整解码结果，短时间内复用
let cacheTimer = 0;

function getCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  return ctx;
}

export function hasAudioApi() {
  return typeof AudioContext !== 'undefined' || typeof webkitAudioContext !== 'undefined';
}

// 完整解码（小于 1.5GB 的文件）。结果会短暂缓存，供连续的导出 / 识别请求复用
export async function decodeFull(blob) {
  if (cached && cached.blob === blob) return cached.buffer;
  if (blob.size > 1.5 * 1024 ** 3) throw new Error('文件过大，无法在浏览器里解码音轨');
  const data = await blob.arrayBuffer();
  const buffer = await getCtx().decodeAudioData(data);
  cached = { blob, buffer };
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(() => { cached = null; }, 30000);
  return buffer;
}

export function releaseAudioCache() {
  clearTimeout(cacheTimer);
  cached = null;
}

// 波形峰值：每秒 rate 个桶，取左右声道绝对值的最大值；同时生成逐级取最大值的金字塔
export function buildPeaks(buffer, rate = 50) {
  const n = Math.max(1, Math.ceil(buffer.duration * rate));
  const peaks = new Float32Array(n);
  const len = buffer.length;
  for (let ch = 0; ch < Math.min(2, buffer.numberOfChannels); ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const v = Math.abs(data[i]);
      if (v > peaks[(i / len) * n | 0]) peaks[(i / len) * n | 0] = v;
    }
  }
  const pyramid = [peaks];
  let level = peaks;
  while (level.length > 1) {
    const next = new Float32Array(Math.ceil(level.length / 2));
    for (let i = 0; i < next.length; i++) next[i] = Math.max(level[i * 2], level[i * 2 + 1] || 0);
    pyramid.push(next);
    level = next;
  }
  return { peaks, pyramid, rate };
}

// 取 [t0, t1) 秒内的峰值最大值
export function peakAt(peaks, t0, t1) {
  if (!peaks) return 0;
  const n = peaks.peaks.length;
  let i0 = clampInt((t0 * peaks.rate) | 0, 0, n - 1);
  let i1 = clampInt(Math.ceil(t1 * peaks.rate), 0, n);
  if (i1 <= i0) return peaks.peaks[i0];
  // 跨度大时下探到金字塔更粗的一层
  let level = 0;
  while (level < peaks.pyramid.length - 1 && (i1 - i0) / (1 << (level + 1)) > 4) level++;
  const arr = peaks.pyramid[level];
  const a = i0 >> level, b = Math.max(a + 1, i1 >> level);
  let m = 0;
  for (let i = a; i < b && i < arr.length; i++) if (arr[i] > m) m = arr[i];
  return m;
}

const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 截取 [start, end) 秒并重采样到 sampleRate（用于导出 MP3 / 语音识别 / 声音分析）
export async function decodeRange(blob, start, end, sampleRate = 48000) {
  const full = await decodeFull(blob);
  const sr = full.sampleRate;
  const a = Math.max(0, Math.min(full.duration, start));
  const b = Math.max(a, Math.min(full.duration, end));
  const channels = Math.min(2, full.numberOfChannels);
  if (!channels || !(b > a)) throw new Error('没有可截取的音轨');
  const off = Math.round(a * sr);
  const srcFrames = Math.max(1, Math.min(full.length - off, Math.round((b - a) * sr)));
  const src = getCtx().createBuffer(channels, srcFrames, sr);
  for (let ch = 0; ch < channels; ch++) {
    // 片尾不足 srcFrames 个采样时 copyToChannel 自动补零
    src.copyToChannel(full.getChannelData(ch).subarray(off, off + srcFrames), ch);
  }
  if (sr === sampleRate) return src;
  const offline = new OfflineAudioContext(channels, Math.max(1, Math.round((srcFrames * sampleRate) / sr)), sampleRate);
  const node = offline.createBufferSource();
  node.buffer = src;
  node.connect(offline.destination);
  node.start();
  return offline.startRendering();
}

// AudioBuffer → 16-bit PCM WAV
export function audioBufferToWav(buffer, { trim } = {}) {
  const sr = buffer.sampleRate;
  const ch = Math.min(2, buffer.numberOfChannels);
  const a = trim ? Math.max(0, Math.floor(trim.start * sr)) : 0;
  const b = trim ? Math.min(buffer.length, Math.ceil(trim.end * sr)) : buffer.length;
  const frames = Math.max(0, b - a);
  const bytes = 44 + frames * ch * 2;
  const out = new ArrayBuffer(bytes);
  const v = new DataView(out);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, bytes - 8, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  wstr(36, 'data'); v.setUint32(40, frames * ch * 2, true);
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
  let o = 44;
  for (let i = a; i < b; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([out], { type: 'audio/wav' });
}

// 简易响度曲线（每 100ms 的 RMS，dBFS），声音分析没跑 AI 时用它做本地结构
export function rmsCurve(buffer, step = 0.1) {
  const ch = Math.min(2, buffer.numberOfChannels);
  const data = [];
  for (let c = 0; c < ch; c++) data.push(buffer.getChannelData(c));
  const hop = Math.max(1, Math.round(step * buffer.sampleRate));
  const n = Math.ceil(buffer.length / hop);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0, count = 0;
    const s = i * hop, e = Math.min(buffer.length, s + hop);
    for (let j = s; j < e; j++) {
      let acc = 0;
      for (let c = 0; c < ch; c++) acc += data[c][j] * data[c][j];
      sum += acc / ch;
      count++;
    }
    const rms = Math.sqrt(sum / Math.max(1, count));
    out[i] = rms > 1e-6 ? 20 * Math.log10(rms) : -100;
  }
  return out;
}

bus.on('change:project', () => releaseAudioCache());
