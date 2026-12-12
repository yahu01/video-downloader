// 示波器与画面色板：亮度波形 / RGB 分量 / 矢量图 / 伪色图。纯 canvas 实现，无依赖。
// 外部按视频帧调用：img = sampleFrame(video)；renderScope(canvas, img, 'luma' | 'parade' | 'vector' | 'false')

const SANS = '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const C_LINE = '#3a3a3f';
const C_TEXT = '#8a8a90';
const CH_COLOR = [[255, 90, 90], [94, 224, 122], [90, 169, 255]];
const fontOf = (px, dpr) => Math.round(px * dpr) + 'px ' + SANS;
const mix = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);

let sampleCanvas = null;
let sampleCtx = null;

// 把视频当前帧等比缩到约 sampleW×sampleH 的小图，返回 ImageData；源没准备好时返回 null
export function sampleFrame(source, sampleW = 192, sampleH = 108) {
  const w = source.videoWidth || source.naturalWidth || source.width;
  const h = source.videoHeight || source.naturalHeight || source.height;
  if (!w || !h) return null;
  if (source.tagName === 'VIDEO' && source.readyState < 2) return null;
  if (!sampleCanvas) {
    sampleCanvas = document.createElement('canvas');
    sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  }
  const k = Math.min(sampleW / w, sampleH / h);
  const sw = Math.max(2, Math.round(w * k));
  const sh = Math.max(2, Math.round(h * k));
  if (sampleCanvas.width !== sw || sampleCanvas.height !== sh) {
    sampleCanvas.width = sw;
    sampleCanvas.height = sh;
  }
  try {
    sampleCtx.drawImage(source, 0, 0, sw, sh);
    return sampleCtx.getImageData(0, 0, sw, sh);
  } catch {
    return null;
  }
}

export function rgbToHex(r, g, b) {
  const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}

// ---- 小缓冲画布：先在小图上逐像素写入，再一次放大绘制 ----
function makeBuffer(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d');
  return { canvas, g, img: g.createImageData(w, h), w, h };
}

// 按设备像素比设置画布尺寸并清空；不在文档里的画布按自身尺寸绘制
function fitCanvas(canvas) {
  const attached = canvas.clientWidth > 0;
  const dpr = attached ? Math.min(2, window.devicePixelRatio || 1) : 1;
  const w = Math.max(1, Math.round((canvas.clientWidth || canvas.width) * dpr));
  const h = Math.max(1, Math.round((canvas.clientHeight || canvas.height) * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  return { g, w, h, dpr };
}

const waveLuma = makeBuffer(192, 108);
const waveRGB = [makeBuffer(64, 108), makeBuffer(64, 108), makeBuffer(64, 108)];

// 把 img 第 x0–x1 列的亮度（或某个通道）统计成波形，写进 buf
function fillWave(buf, img, x0, x1, channel, color) {
  const { data, width, height } = img;
  const counts = new Float32Array(buf.w * buf.h);
  const span = Math.max(1, x1 - x0);
  let max = 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const i = (row + x) * 4;
      const v = channel < 0 ? (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8 : data[i + channel];
      const cell = Math.min(buf.h - 1, (v * buf.h / 256) | 0) * buf.w + (((x - x0) * buf.w / span) | 0);
      const c = ++counts[cell];
      if (c > max) max = c;
    }
  }
  const out = buf.img.data;
  const k = Math.pow(1 / (max * 0.55 + 1), 0.42);
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i];
    const o = i * 4;
    if (!c) { out[o + 3] = 0; continue; }
    out[o] = color[0]; out[o + 1] = color[1]; out[o + 2] = color[2];
    out[o + 3] = Math.min(255, Math.round(255 * Math.pow(c, 0.42) * k));
  }
  buf.g.putImageData(buf.img, 0, 0);
}

function drawScale(g, x, top, h, dpr) {
  g.strokeStyle = C_LINE;
  g.lineWidth = 1;
  g.fillStyle = C_TEXT;
  g.font = fontOf(11, dpr);
  g.textAlign = 'right';
  g.textBaseline = 'middle';
  for (const v of [0, 25, 50, 75, 100]) {
    const y = Math.round(top + h * (1 - v / 100)) + 0.5;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + 26 * dpr, y); g.stroke();
    g.fillText(String(v), x - 4 * dpr, y);
  }
}

function label(g, text, x, y, dpr, color = C_TEXT) {
  g.fillStyle = color;
  g.font = fontOf(11, dpr);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, x, y);
}

function drawWaveScope(g, w, h, dpr, img, parade) {
  const padL = 34 * dpr, padR = 8 * dpr, padT = 6 * dpr, padB = parade ? 18 * dpr : 6 * dpr;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  drawScale(g, padL, padT, plotH, dpr);
  if (!img) {
    label(g, '无信号', padL + plotW / 2, padT + plotH / 2, dpr);
    return;
  }
  g.imageSmoothingEnabled = true;
  if (!parade) {
    fillWave(waveLuma, img, 0, img.width, -1, [216, 216, 220]);
    g.drawImage(waveLuma.canvas, padL, padT, plotW, plotH);
    return;
  }
  const third = img.width / 3;
  for (let c = 0; c < 3; c++) {
    fillWave(waveRGB[c], img, Math.floor(third * c), Math.floor(third * (c + 1)), c, CH_COLOR[c]);
    const x = padL + plotW * c / 3;
    g.drawImage(waveRGB[c].canvas, x, padT, plotW / 3, plotH);
    if (c) {
      g.strokeStyle = C_LINE;
      g.beginPath(); g.moveTo(Math.round(x) + 0.5, padT); g.lineTo(Math.round(x) + 0.5, padT + plotH); g.stroke();
    }
    label(g, 'RGB'[c], x + plotW / 6, padT + plotH + 9 * dpr, dpr, `rgb(${CH_COLOR[c].join(',')})`);
  }
}

// 75% 彩条 → YCbCr(BT.709)。矢量图目标框用同一公式计算，保证标准色落在框内
function toCbCr709(r, g, b) {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return [(b - y) / 1.8556, (r - y) / 1.5748];
}
const TARGETS = [
  { name: 'R', rgb: [191, 0, 0] }, { name: 'MG', rgb: [191, 0, 191] }, { name: 'B', rgb: [0, 0, 191] },
  { name: 'CY', rgb: [0, 191, 191] }, { name: 'G', rgb: [0, 191, 0] }, { name: 'YL', rgb: [191, 191, 0] },
];
const VEC_N = 200;
const vecBuf = makeBuffer(VEC_N, VEC_N);
// 密度色带：暗绿 → 亮绿 → 黄 → 白
const vecLut = Array.from({ length: 64 }, (_, i) => {
  const k = i / 63;
  if (k < 0.45) return mix([26, 92, 44], [75, 209, 79], k / 0.45);
  if (k < 0.8) return mix([75, 209, 79], [232, 226, 58], (k - 0.45) / 0.35);
  return mix([232, 226, 58], [255, 255, 255], (k - 0.8) / 0.2);
});

function fillVector(img) {
  const data = img.data;
  const n = VEC_N;
  const counts = new Uint16Array(n * n);
  let max = 1;
  const half = n / 2 - 1;
  for (let i = 0; i < data.length; i += 4) {
    const [cb, cr] = toCbCr709(data[i], data[i + 1], data[i + 2]);
    const x = (half + cb / 150 * half) | 0;
    const y = (half - cr / 150 * half) | 0;
    if (x < 0 || y < 0 || x >= n || y >= n) continue;
    const c = ++counts[y * n + x];
    if (c > max) max = c;
  }
  const out = vecBuf.img.data;
  const scale = 63 / Math.log(1 + max);
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i];
    const o = i * 4;
    if (!c) { out[o + 3] = 0; continue; }
    const level = Math.min(63, Math.round(Math.log(1 + c) * scale));
    const col = vecLut[level];
    out[o] = col[0]; out[o + 1] = col[1]; out[o + 2] = col[2];
    out[o + 3] = 150 + level * 1.65;
  }
  vecBuf.g.putImageData(vecBuf.img, 0, 0);
}

function drawVectorScope(g, w, h, dpr, img) {
  const cx = w / 2, cy = h / 2;
  const r = Math.min(w, h) / 2 - 20 * dpr;
  g.strokeStyle = C_LINE;
  g.lineWidth = 1;
  for (const k of [1, 0.5]) {
    g.beginPath(); g.arc(cx, cy, r * k, 0, Math.PI * 2); g.stroke();
  }
  g.beginPath(); g.moveTo(cx - r, cy); g.lineTo(cx + r, cy); g.moveTo(cx, cy - r); g.lineTo(cx, cy + r); g.stroke();
  if (img) {
    fillVector(img);
    g.imageSmoothingEnabled = true;
    g.drawImage(vecBuf.canvas, cx - r, cy - r, r * 2, r * 2);
  } else {
    label(g, '无信号', cx, cy, dpr);
  }
  g.font = fontOf(10, dpr);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const box = 4.5 * dpr;
  for (const t of TARGETS) {
    const [cb, cr] = toCbCr709(t.rgb[0], t.rgb[1], t.rgb[2]);
    const x = cx + cb / 150 * r, y = cy - cr / 150 * r;
    g.strokeStyle = 'rgba(200,200,205,0.55)';
    g.strokeRect(x - box, y - box, box * 2, box * 2);
    g.beginPath(); g.moveTo(x, y - box); g.lineTo(x, y - box - 3 * dpr); g.stroke();
    g.fillStyle = C_TEXT;
    g.fillText(t.name, x + (x > cx ? 11 : -11) * dpr, y + (y > cy ? 10 : -10) * dpr);
  }
}

// 伪色：按亮度分 16 档色带（IRE 0–100）
const FALSE_LUT = [
  [0, 0, 0], [18, 0, 60], [40, 0, 120], [75, 0, 170], [110, 0, 210], [0, 60, 220], [0, 120, 225], [0, 165, 150],
  [0, 170, 90], [60, 180, 60], [150, 190, 45], [215, 200, 40], [235, 165, 35], [230, 110, 35], [225, 60, 50], [245, 245, 245],
];
const falseBuf = { canvas: null, g: null, img: null };

function drawFalse(g, w, h, dpr, img) {
  if (!img) {
    label(g, '无信号', w / 2, h / 2, dpr);
    return;
  }
  if (!falseBuf.canvas) falseBuf.canvas = document.createElement('canvas');
  const c = falseBuf.canvas;
  if (c.width !== img.width || c.height !== img.height) {
    c.width = img.width;
    c.height = img.height;
    falseBuf.g = c.getContext('2d');
    falseBuf.img = falseBuf.g.createImageData(img.width, img.height);
  }
  const src = img.data, out = falseBuf.img.data;
  for (let i = 0; i < src.length; i += 4) {
    const y = (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8;
    const col = FALSE_LUT[Math.min(15, y >> 4)];
    out[i] = col[0]; out[i + 1] = col[1]; out[i + 2] = col[2]; out[i + 3] = 255;
  }
  falseBuf.g.putImageData(falseBuf.img, 0, 0);
  const k = Math.min(w / img.width, h / img.height);
  const dw = img.width * k, dh = img.height * k;
  g.imageSmoothingEnabled = true;
  g.drawImage(c, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

// 在 canvas 上绘制指定示波器。返回 false 表示当前没有画面（画的是空刻度盘）
export function renderScope(canvas, imageData, mode) {
  if (!canvas) return false;
  const { g, w, h, dpr } = fitCanvas(canvas);
  if (mode === 'luma') drawWaveScope(g, w, h, dpr, imageData, false);
  else if (mode === 'parade') drawWaveScope(g, w, h, dpr, imageData, true);
  else if (mode === 'vector') drawVectorScope(g, w, h, dpr, imageData);
  else drawFalse(g, w, h, dpr, imageData);
  return !!imageData;
}

// 画面色板：主色提取（粗直方图 + 就近合并），按占比降序
export function extractPalette(img, options = {}) {
  if (!img) return [];
  const max = options.max || 6;
  const data = img.data;
  const bins = new Uint32Array(4096);
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (options.excludeNeutral) {
      const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
      if (hi < 36 || lo > 224 || (hi && (hi - lo) / hi < 0.14)) continue;
    }
    bins[((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)]++;
    total++;
  }
  if (!total) return [];
  const order = [];
  for (let i = 0; i < bins.length; i++) if (bins[i]) order.push([bins[i], i]);
  order.sort((a, b) => b[0] - a[0]);
  const clusters = [];
  const limit = (options.merge ?? 40) ** 2;
  for (const [count, i] of order) {
    const r = ((i >> 8) & 15) * 17 + 8, g = ((i >> 4) & 15) * 17 + 8, b = (i & 15) * 17 + 8;
    const hit = clusters.find((cl) => (cl.r - r) ** 2 + (cl.g - g) ** 2 + (cl.b - b) ** 2 < limit);
    if (hit) {
      const k = count / (hit.n + count);
      hit.r += (r - hit.r) * k; hit.g += (g - hit.g) * k; hit.b += (b - hit.b) * k;
      hit.n += count;
    } else {
      clusters.push({ r, g, b, n: count });
    }
  }
  return clusters
    .filter((cl) => cl.n / total >= (options.minRatio ?? 0.012))
    .sort((a, b) => b.n - a.n)
    .slice(0, max)
    .map((cl) => ({ hex: rgbToHex(cl.r, cl.g, cl.b), ratio: cl.n / total }));
}

// 把四个示波器拼成一张长图（导出用）
export function renderScopesSheet(img, title = '') {
  const W = 640, blockH = 250, headH = 44;
  const sheet = document.createElement('canvas');
  sheet.width = W;
  sheet.height = headH + blockH * 4;
  const g = sheet.getContext('2d');
  g.fillStyle = '#141416';
  g.fillRect(0, 0, W, sheet.height);
  g.textBaseline = 'middle';
  g.fillStyle = '#e8e8ec';
  g.font = 'bold 18px ' + SANS;
  g.fillText(title, 16, headH / 2);
  g.font = '13px ' + SANS;
  const tmp = document.createElement('canvas');
  tmp.width = W - 32;
  tmp.height = blockH - 32;
  [['luma', '亮度波形'], ['parade', 'RGB 分量'], ['vector', '矢量图'], ['false', '伪色图']].forEach(([mode, name], i) => {
    const y = headH + i * blockH;
    g.fillStyle = '#8a8a90';
    g.fillText(name, 16, y + 14);
    renderScope(tmp, img, mode);
    g.drawImage(tmp, 16, y + 26);
    g.strokeStyle = '#2a2a2f';
    g.beginPath(); g.moveTo(0, y + blockH - 0.5); g.lineTo(W, y + blockH - 0.5); g.stroke();
  });
  return sheet;
}
