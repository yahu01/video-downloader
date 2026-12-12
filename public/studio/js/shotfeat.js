// 镜头探测的公共部分：把缩小的画面提取成特征、计算相邻帧差异、从差异曲线里找切点。
// WebCodecs worker 与兼容模式（video 取帧）共用，保证两种引擎判定一致

// 相邻两帧的综合差异（0–1）：像素亮度差为主，亮度直方图差为辅
export function frameDiff(a, b) {
  let sum = 0;
  const la = a.luma, lb = b.luma;
  for (let i = 0; i < la.length; i++) sum += Math.abs(la[i] - lb[i]);
  let hist = 0;
  for (let k = 0; k < 16; k++) hist += Math.abs(a.hist[k] - b.hist[k]);
  return (0.65 * sum) / (la.length * 255) + 0.175 * hist;
}

// 敏感度 0–100 → 切点阈值。越敏感阈值越低，切点越多
export function thresholdFor(sensitivity) {
  return 0.42 - 0.3 * (Math.max(0, Math.min(100, sensitivity)) / 100);
}

export class ShotDetector {
  constructor({ threshold, minShot = 0.5, mode = 'fast', fps = 25 }) {
    this.T = threshold;
    this.minShot = Math.max(0.04, minShot);
    this.mode = mode;
    this.scores = [];      // 每帧与前一帧的差异
    this.times = [];       // 每帧的时间（秒）
    this.around = [];      // 每帧与往前第二帧的差异，用来识别单帧闪烁
    this.long = [];        // 每帧与 0.6 秒前的差异，用来识别叠化
    this.prev = null;
    this.prev2 = null;
    this.ring = [];
    this.W = mode === 'precise' ? Math.max(4, Math.round((fps || 25) * 0.6)) : 0;
    this.pool = [];
    this.poolIdx = 0;
  }

  // 取一块缓冲区给下一帧用。池比「需要回看的帧数」多，保证轮换到的最老一块已经不再被引用
  scratch(w = FEATURE_W, h = FEATURE_H) {
    const size = this.W + 4;
    while (this.pool.length < size) this.pool.push(makeFeatures(w, h));
    return this.pool[this.poolIdx++ % size];
  }

  // feat: { luma: Float32Array, hist: Float32Array }
  push(feat, t) {
    this.times.push(t);
    if (!this.prev) {
      this.scores.push(0);
      this.around.push(0);
      this.long.push(0);
      this.prev = feat;
      this.ring.push(feat);
      return;
    }
    this.scores.push(frameDiff(feat, this.prev));
    this.around.push(this.prev2 ? frameDiff(feat, this.prev2) : this.scores[this.scores.length - 1]);
    const back = this.ring.length - 1 - this.W;
    this.long.push(this.W && back >= 0 ? frameDiff(feat, this.ring[back]) : 0);
    this.ring.push(feat);
    // 不做叠化检测时只留最近两帧
    while (this.ring.length > this.W + 2) this.ring.shift();
    this.prev2 = this.prev;
    this.prev = feat;
  }

  // 返回切点时间（新镜头第一帧的时间），已按最短镜头合并
  cuts() {
    const n = this.scores.length, T = this.T;
    const out = [];
    const hard = new Uint8Array(n);
    const K = this.mode === 'precise' ? 12 : 6;
    for (let i = 1; i < n; i++) {
      const s = this.scores[i];
      if (s < T) continue;
      // 前一帧与后一帧几乎一样：只是闪了一下，不是切点
      if (this.around[i] < T * 0.6) continue;
      // 与前后邻域的平均差异比不够突出：是持续运动而不是切点
      let left = 0, right = 0, lc = 0, rc = 0;
      for (let j = Math.max(1, i - K); j < i; j++) { left += this.scores[j]; lc++; }
      for (let j = i + 1; j < Math.min(n, i + K + 1); j++) { right += this.scores[j]; rc++; }
      const neighbor = Math.max(left / Math.max(1, lc), right / Math.max(1, rc));
      if (s < neighbor * 1.6 + 0.015) continue;
      out.push(this.times[i]);
      hard[i] = 1;
    }
    // 精准模式：一段时间内画面持续变化但没有任何单帧突变 → 叠化 / 淡入淡出，取变化最大的那帧当切点
    if (this.mode === 'precise') {
      for (let i = 1; i < n; i++) {
        if (this.long[i] < T || this.long[i - 1] >= T) continue;
        let hasHard = false, best = i, bestScore = -1;
        for (let j = Math.max(1, i - this.W); j <= i; j++) {
          if (hard[j]) hasHard = true;
          if (this.scores[j] > bestScore) { bestScore = this.scores[j]; best = j; }
        }
        if (hasHard) continue;
        out.push(this.times[best]);
        i += this.W >> 1;
      }
    }
    out.sort((a, b) => a - b);
    const merged = [];
    for (const t of out) {
      if (!merged.length || t - merged[merged.length - 1] >= this.minShot) merged.push(t);
      else if (merged.length === 1 && t < this.minShot) merged[0] = t;
    }
    return merged.filter((t) => t > 0.04);
  }
}

export const FEATURE_W = 96;
export const FEATURE_H = 54;

export function makeFeatures(w = FEATURE_W, h = FEATURE_H) {
  return { w, h, luma: new Float32Array(w * h), hist: new Float32Array(16) };
}

// 从 RGBA 像素填充特征
export function fillFeatures(feat, rgba) {
  const n = feat.w * feat.h;
  const luma = feat.luma, hist = feat.hist;
  hist.fill(0);
  for (let i = 0; i < n; i++) {
    const y = (rgba[i * 4] * 77 + rgba[i * 4 + 1] * 150 + rgba[i * 4 + 2] * 29) >> 8;
    luma[i] = y;
    hist[y >> 4]++;
  }
  for (let k = 0; k < 16; k++) hist[k] /= n;
}
