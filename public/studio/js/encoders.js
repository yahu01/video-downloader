// 编码器：GIF（自带实现：中位切分调色板 + 有序抖动查表 + LZW）、MP3（lamejs，用到时才加载脚本）
import { nextTick } from './util.js';

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const MP3_RATES = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];

// ---- 调色板 ----
// 中位切分：从各帧采样，反复切「样本数 × 色域」最大的盒子，直到得到 colors 个盒子，每盒取平均色
function buildPalette(frames, colors) {
  let total = 0;
  for (const f of frames) total += f.width * f.height;
  const stride = Math.max(1, Math.ceil(total / 200000));
  const count = frames.reduce((n, f) => n + Math.ceil((f.width * f.height) / stride), 0);
  const samples = new Uint8Array(count * 3);
  const idx = new Uint32Array(count);
  let k = 0;
  for (const f of frames) {
    const d = f.data;
    const n = f.width * f.height;
    for (let i = 0; i < n; i += stride) {
      samples[k * 3] = d[i * 4];
      samples[k * 3 + 1] = d[i * 4 + 1];
      samples[k * 3 + 2] = d[i * 4 + 2];
      idx[k] = k;
      k++;
    }
  }
  const measure = (box) => {
    const min = [255, 255, 255], max = [0, 0, 0];
    for (let i = box.start; i < box.end; i++) {
      const p = idx[i] * 3;
      for (let c = 0; c < 3; c++) {
        const v = samples[p + c];
        if (v < min[c]) min[c] = v;
        if (v > max[c]) max[c] = v;
      }
    }
    let ch = 0;
    for (let c = 1; c < 3; c++) if (max[c] - min[c] > max[ch] - min[ch]) ch = c;
    box.ch = ch;
    box.range = max[ch] - min[ch];
    box.score = (box.end - box.start) * (box.range + 1);
  };
  const boxes = [{ start: 0, end: count }];
  measure(boxes[0]);
  while (boxes.length < colors) {
    let pick = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].end - boxes[i].start > 1 && (pick < 0 || boxes[i].score > boxes[pick].score)) pick = i;
    }
    if (pick < 0 || boxes[pick].range === 0) break;
    const box = boxes[pick];
    const ch = box.ch;
    idx.subarray(box.start, box.end).sort((a, b) => samples[a * 3 + ch] - samples[b * 3 + ch]);
    const mid = (box.start + box.end) >> 1;
    const left = { start: box.start, end: mid };
    const right = { start: mid, end: box.end };
    measure(left);
    measure(right);
    boxes.splice(pick, 1, left, right);
  }
  const palette = new Uint8Array(256 * 3);
  boxes.forEach((box, n) => {
    let r = 0, g = 0, b = 0;
    for (let i = box.start; i < box.end; i++) {
      const p = idx[i] * 3;
      r += samples[p];
      g += samples[p + 1];
      b += samples[p + 2];
    }
    const m = (box.end - box.start) || 1;
    palette[n * 3] = Math.round(r / m);
    palette[n * 3 + 1] = Math.round(g / m);
    palette[n * 3 + 2] = Math.round(b / m);
  });
  // 没用到的槽位填成最后一个颜色，免得黑色像素被吸到全黑的空槽
  for (let n = boxes.length; n < 256; n++) {
    palette[n * 3] = palette[(boxes.length - 1) * 3];
    palette[n * 3 + 1] = palette[(boxes.length - 1) * 3 + 1];
    palette[n * 3 + 2] = palette[(boxes.length - 1) * 3 + 2];
  }
  return { palette, size: boxes.length };
}

// 5 位精度的反查表（32×32×32）：每个格子预先找好调色板里离它最近的颜色下标
function buildLut(palette, size) {
  const lut = new Uint8Array(32768);
  for (let i = 0; i < 32768; i++) {
    const r = ((i >> 10) & 31) * 255 / 31;
    const g = ((i >> 5) & 31) * 255 / 31;
    const b = (i & 31) * 255 / 31;
    let best = 0, bestD = Infinity;
    for (let n = 0; n < size; n++) {
      const dr = r - palette[n * 3], dg = g - palette[n * 3 + 1], db = b - palette[n * 3 + 2];
      const d = dr * dr * 0.9 + dg * dg * 1.2 + db * db * 0.9;    // 人眼对绿色更敏感
      if (d < bestD) { bestD = d; best = n; }
    }
    lut[i] = best;
  }
  return lut;
}

// GIF 的 LZW：码长从 9 位起，字典满 4096 时发清除码重来。
// 解码端在自己「下一个空位」达到 2^码长 时把码长加一，比编码端晚记一项，所以这里要等 next 超过 2^码长 再加
function lzwEncode(pixels) {
  const codes = new Int32Array(1 << 20);
  const stamps = new Int32Array(1 << 20);
  let gen = 1;
  const out = [];
  let acc = 0, bits = 0;
  const emit = (code, size) => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      bits -= 8;
    }
  };
  const CLEAR = 256, END = 257;
  let size = 9, next = 258, prefix = pixels[0];
  emit(CLEAR, 9);
  for (let i = 1; i < pixels.length; i++) {
    const k = pixels[i];
    const key = (prefix << 8) | k;
    const found = stamps[key] === gen ? codes[key] : -1;
    if (found >= 0) {
      prefix = found;
      continue;
    }
    emit(prefix, size);
    if (next < 4096) {
      codes[key] = next++;
      stamps[key] = gen;
      if (next > (1 << size) && size < 12) size++;
    } else {
      emit(CLEAR, size);
      gen++;
      next = 258;
      size = 9;
    }
    prefix = k;
  }
  emit(prefix, size);
  emit(END, size);
  if (bits) out.push(acc & 0xff);
  return new Uint8Array(out);
}

// 把一帧 RGBA 像素转成调色板下标（加 4×4 有序抖动，减轻色带）
// dither：抖动幅度 0–8（0 = 关闭；幅度越大色带越轻，但文件也越大）
function quantize(frame, lut, idx, dither = 8) {
  const { width, height, data } = frame;
  const lim = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0; y < height; y++) {
    const row = (y & 3) * 4;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const d = (BAYER[row + (x & 3)] - 7.5) * (dither / 8);
      const r = lim(data[i] + d) >> 3, g = lim(data[i + 1] + d) >> 3, b = lim(data[i + 2] + d) >> 3;
      idx[y * width + x] = lut[(r << 10) | (g << 5) | b];
    }
  }
  return idx;
}

// frames: [{ width, height, data(RGBA) }]；delays: 每帧时长（毫秒）
export async function encodeGif(frames, delays, { maxColors = 256, dither = 8, onProgress } = {}) {
  if (!frames.length) throw new Error('没有可编码的画面');
  const { width, height } = frames[0];
  const { palette, size } = buildPalette(frames, Math.min(256, maxColors));
  const lut = buildLut(palette, Math.max(1, size));
  // 固定 256 色的全局色表（LZW 起始码长 8 位与它对应）
  const head = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, width & 255, width >> 8, height & 255, height >> 8, 0xf7, 0, 0];
  const parts = [new Uint8Array(head), palette];
  // Netscape 扩展：无限循环
  parts.push(new Uint8Array([0x21, 0xff, 0x0b, ...'NETSCAPE2.0'.split('').map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0]));
  const idx = new Uint8Array(width * height);
  for (let n = 0; n < frames.length; n++) {
    quantize(frames[n], lut, idx, dither);
    const lzw = lzwEncode(idx);
    const delay = Math.max(2, Math.round((delays[n] || 100) / 10));
    parts.push(new Uint8Array([0x21, 0xf9, 4, 0x04, delay & 255, delay >> 8, 0, 0]));
    parts.push(new Uint8Array([0x2c, 0, 0, 0, 0, width & 255, width >> 8, height & 255, height >> 8, 0, 8]));
    for (let off = 0; off < lzw.length; off += 255) {
      const n2 = Math.min(255, lzw.length - off);
      parts.push(new Uint8Array([n2]), lzw.subarray(off, off + n2));
    }
    parts.push(new Uint8Array([0]));
    onProgress?.((n + 1) / frames.length);
    if (n % 4 === 3) await nextTick();
  }
  parts.push(new Uint8Array([0x3b]));
  return new Blob(parts, { type: 'image/gif' });
}

// ---- MP3 ----
let lamePromise = null;

function loadLame() {
  lamePromise ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../vendor/lamejs/lame.all.js', import.meta.url).href;
    s.onload = () => (window.lamejs ? resolve(window.lamejs) : reject(new Error('MP3 编码器加载失败')));
    s.onerror = () => {
      lamePromise = null;
      reject(new Error('MP3 编码器加载失败'));
    };
    document.head.append(s);
  });
  return lamePromise;
}

const toInt16 = (f32) => {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
};

// AudioBuffer → MP3
export async function encodeMp3(buffer, { bitrate = 192, onProgress } = {}) {
  const lamejs = await loadLame();
  if (!MP3_RATES.includes(bitrate)) bitrate = 192;
  const channels = Math.min(2, buffer.numberOfChannels);
  const enc = new lamejs.Mp3Encoder(channels, buffer.sampleRate, bitrate);
  const data = [];
  for (let c = 0; c < channels; c++) data.push(buffer.getChannelData(c));
  const parts = [];
  const block = 1152;
  for (let off = 0; off < buffer.length; off += block) {
    const left = toInt16(data[0].subarray(off, Math.min(buffer.length, off + block)));
    const right = channels > 1 ? toInt16(data[1].subarray(off, Math.min(buffer.length, off + block))) : null;
    const out = channels > 1 ? enc.encodeBuffer(left, right) : enc.encodeBuffer(left);
    if (out.length) parts.push(new Int8Array(out));
    if (onProgress && off % (block * 40) === 0) {
      onProgress(off / buffer.length);
      await nextTick();
    }
  }
  const tail = enc.flush();
  if (tail.length) parts.push(new Int8Array(tail));
  return new Blob(parts, { type: 'audio/mpeg' });
}
