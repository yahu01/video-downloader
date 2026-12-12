// 时间线：刻度尺 + 视频轨（胶片缩略图 / 镜头分段）+ 字幕轨 + 音频波形，画在一块 canvas 上；右侧是音频仪表
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { $, clamp, fmtClock, throttle, onNextFrame } from './util.js';
import * as player from './player.js';
import { addCut, removeCut, moveCut, shotsOf, shotAt, setIn, setOut, clearInOut, range } from './project.js';
import { menu } from './ui.js';
import { peakAt } from './audio.js';

const canvas = $('tl-canvas');
const g = canvas.getContext('2d');
const wrap = $('tl-canvas-wrap');
const scrollbar = $('tl-scrollbar');
const thumbEl = $('tl-thumb');
const meter = $('tl-meter');
const mg = meter.getContext('2d');
const zoomSlider = $('tl-zoom');

const RULER = 26, SUBS = 22, AUDIO = 60;
const MIN_PPS = 2, MAX_PPS = 1200;
const MONO = '"JetBrains Mono", "Cascadia Code", Consolas, monospace';
const STEPS = [[0.04, 0.04], [0.1, 0.02], [0.2, 0.04], [0.5, 0.1], [1, 0.2], [2, 0.5], [5, 1], [10, 2], [15, 5], [30, 5], [60, 10], [120, 30], [300, 60], [600, 60], [1800, 300]];

let W = 0, H = 0, dpr = 1;
let tool = 'select';          // select | cut | inout
let showStrip = true;
let drag = null;              // { kind: 'scrub' | 'cut' | 'inout', ... }
let armedCut = null;          // 被点选、可用 ← → 逐帧微调的剪辑点
let needPaint = false;
let hoverPt = null;

const pps = () => S.pxPerSec;
const xOf = (t) => (t - S.scrollX) * pps();
const tAt = (x) => S.scrollX + x / pps();
const maxScroll = () => Math.max(0, (S.project?.duration || 0) - W / pps());

function requestPaint() {
  if (needPaint) return;
  needPaint = true;
  onNextFrame(() => {
    needPaint = false;
    paint();
  });
}

function resize() {
  const r = wrap.getBoundingClientRect();
  if (!r.width || !r.height) return;
  dpr = Math.min(2, window.devicePixelRatio || 1);
  W = Math.round(r.width);
  H = Math.round(r.height);
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const mr = meter.getBoundingClientRect();
  if (mr.height) {
    meter.height = Math.round(mr.height * dpr);
    meter.width = Math.round(34 * dpr);
  }
  if (S.scrollX > maxScroll()) set({ scrollX: maxScroll() });
  requestPaint();
}
new ResizeObserver(resize).observe(wrap);

// ---- 缩放 / 滚动 ----
function sliderToPps(v) {
  return MIN_PPS * (MAX_PPS / MIN_PPS) ** (v / 100);
}
function ppsToSlider(v) {
  return Math.round(100 * Math.log(v / MIN_PPS) / Math.log(MAX_PPS / MIN_PPS));
}
function syncSlider() {
  zoomSlider.value = String(ppsToSlider(pps()));
}

function setScroll(sec) {
  set({ scrollX: clamp(sec, 0, maxScroll()) });
}

// anchor：缩放时保持不动的时间点，缺省为播放头
function setZoom(newPps, anchorT = S.t, anchorX = null) {
  const p = S.project;
  if (!p) return;
  const value = clamp(newPps, MIN_PPS, MAX_PPS);
  const ax = anchorX == null ? xOf(anchorT) : anchorX;
  set({ pxPerSec: value, scrollX: clamp(anchorT - ax / value, 0, Math.max(0, p.duration - W / value)) });
  syncSlider();
}

export function zoomBy(factor, clientX = null) {
  if (clientX == null) return setZoom(pps() * factor);
  const r = canvas.getBoundingClientRect();
  const x = clientX - r.left;
  setZoom(pps() * factor, tAt(x), x);
}

export function zoomAll() {
  const p = S.project;
  if (p) setZoom(W / p.duration, 0, 0);
}

// 聚焦：入出点选区，否则当前镜头
export function focusSelection() {
  const p = S.project;
  if (!p) return;
  let a = p.inPoint, b = p.outPoint;
  if (a == null || b == null) {
    const shot = shotAt(S.t, p);
    a = shot ? shot.start : 0;
    b = shot ? shot.end : p.duration;
  }
  const pad = (b - a) * 0.08;
  setZoom(W / Math.max(0.5, b - a + pad * 2), a - pad, 0);
}

export function setTool(name) {
  tool = name;
  canvas.classList.toggle('tool-cut', tool === 'cut');
  for (const id of ['btn-tool-select', 'btn-tool-cut', 'btn-tool-inout']) {
    $(id).classList.toggle('on', id === 'btn-tool-' + name);
  }
}

// ---- 绘制 ----
function paint() {
  if (!W) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const p = S.project;
  if (!p || !p.duration) {
    drawMeter();
    return;
  }
  const subsH = p.subtitles.length ? SUBS : 0;
  const vTop = RULER + subsH, vBot = H - AUDIO;
  drawVideo(p, vTop, vBot);
  if (subsH) drawSubs(p, RULER, subsH);
  drawAudio(p, vBot, AUDIO);
  drawRuler(p);
  drawOverlay(p);
  updateScrollbar(p);
  drawMeter();
}

function drawVideo(p, top, bot) {
  g.fillStyle = '#171b21';
  g.fillRect(0, top, W, bot - top);
  const shots = shotsOf(p);
  for (let i = 1; i < shots.length; i += 2) {
    const x0 = Math.max(0, xOf(shots[i].start)), x1 = Math.min(W, xOf(shots[i].end));
    if (x1 > 0 && x0 < W) {
      g.fillStyle = 'rgba(75,181,232,0.07)';
      g.fillRect(x0, top, x1 - x0, bot - top);
    }
  }
  if (showStrip && p.strip.length) drawStrip(p, top, bot);
  const sel = shots.find((s) => s.key === S.shotKey);
  if (sel) {
    const x0 = xOf(sel.start), x1 = xOf(sel.end);
    g.strokeStyle = '#b2ee55';
    g.lineWidth = 1.5;
    g.strokeRect(x0 + 0.75, top + 0.75, x1 - x0 - 1.5, bot - top - 1.5);
  }
  for (const c of p.cuts) {
    const x = Math.round(xOf(c.t)) + 0.5;
    if (x < -2 || x > W + 2) continue;
    const armed = c.id === armedCut;
    g.strokeStyle = armed ? '#f1ffcc' : 'rgba(178,238,85,0.6)';
    g.lineWidth = armed ? 2 : 1;
    g.beginPath(); g.moveTo(x, top); g.lineTo(x, bot); g.stroke();
  }
}

// 胶片缩略图：按各自的时间位置铺在轨道上方；缩得越小取帧越稀，放大后不超过轨道高度
function drawStrip(p, top, bot) {
  const first = p.strip[0].bmp;
  if (!first || !first.width) return;
  const trackH = bot - top - 2;
  const aspect = first.width / first.height;
  const stepT = p.strip.length > 1 ? p.strip[1].t - p.strip[0].t : p.duration;
  const natural = stepT * pps();
  const stride = Math.max(1, Math.ceil(44 / natural));
  let w = natural * stride * 0.94;
  let h = Math.min(trackH, w / aspect);
  if (h === trackH) w = Math.min(w, trackH * aspect);
  const t0 = S.scrollX - stepT, t1 = tAt(W) + stepT;
  for (let i = 0; i < p.strip.length; i += stride) {
    const s = p.strip[i];
    if (s.t < t0 || s.t > t1) continue;
    g.drawImage(s.bmp, xOf(s.t) - w / 2, top + 1, w, h);
  }
}

function drawSubs(p, top, h) {
  g.fillStyle = '#141416';
  g.fillRect(0, top, W, h);
  g.font = `11px ${MONO}`;
  g.textBaseline = 'middle';
  for (const cue of p.subtitles) {
    const x0 = Math.max(0, xOf(cue.start)), x1 = Math.min(W, xOf(cue.end));
    if (x1 < 0 || x0 > W) continue;
    g.fillStyle = cue.id === S.subsSel ? '#3f5a2a' : '#2b2b31';
    g.fillRect(x0 + 1, top + 3, Math.max(1, x1 - x0 - 2), h - 6);
    if (x1 - x0 > 24) {
      g.save();
      g.beginPath(); g.rect(x0 + 4, top, x1 - x0 - 8, h); g.clip();
      g.fillStyle = '#cfd3d9';
      g.fillText(cue.text, x0 + 5, top + h / 2 + 1);
      g.restore();
    }
  }
}

function drawAudio(p, top, h) {
  g.fillStyle = '#121821';
  g.fillRect(0, top, W, h);
  const mid = top + h / 2, amp = h / 2 - 6;
  const peaks = p.peaks;
  g.strokeStyle = 'rgba(255,255,255,0.08)';
  g.beginPath(); g.moveTo(0, mid + 0.5); g.lineTo(W, mid + 0.5); g.stroke();
  if (!peaks) {
    g.fillStyle = '#5a5a63';
    g.font = `11px ${MONO}`;
    g.textBaseline = 'middle';
    g.fillText('无法读取音轨', 10, mid - 10);
    return;
  }
  const playX = xOf(S.t);
  for (const [x0, x1, color] of [[0, playX, '#62cdf6'], [playX, W, '#2f8bbd']]) {
    g.fillStyle = color;
    const a = Math.max(0, Math.ceil(x0)), b = Math.min(W, Math.floor(x1));
    for (let x = a; x < b; x++) {
      const t0 = tAt(x);
      const v = peakAt(peaks, t0, t0 + 1 / pps()) * amp;
      if (v < 0.5) continue;
      g.fillRect(x, mid - v, 1, v * 2);
    }
  }
}

function drawRuler(p) {
  g.fillStyle = '#18181a';
  g.fillRect(0, 0, W, RULER);
  const [step, minor] = STEPS.find(([s]) => s * pps() >= 80) || STEPS[STEPS.length - 1];
  g.strokeStyle = '#3a3a41';
  g.lineWidth = 1;
  g.beginPath();
  for (let t = Math.ceil(S.scrollX / minor) * minor; xOf(t) <= W; t += minor) {
    const x = Math.round(xOf(t)) + 0.5;
    g.moveTo(x, RULER - 6);
    g.lineTo(x, RULER);
  }
  g.stroke();
  g.font = `11px ${MONO}`;
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  g.fillStyle = '#8f8f97';
  for (let t = Math.ceil(S.scrollX / step - 1e-6) * step; xOf(t) <= W; t += step) {
    const x = Math.round(xOf(t)) + 0.5;
    g.strokeStyle = '#4a4a52';
    g.beginPath(); g.moveTo(x, RULER - 12); g.lineTo(x, RULER); g.stroke();
    const label = step < 1 ? fmtClock(t) + '.' + Math.round((t % 1) * 10) : fmtClock(t);
    g.fillText(label, x + 4, 12);
  }
  // 标记
  for (const m of p.markers) {
    const x = xOf(m.t);
    if (x < -40 || x > W + 40) continue;
    g.strokeStyle = '#ffd166';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(x, 2); g.lineTo(x, RULER); g.stroke();
    g.fillStyle = '#ffd166';
    g.fillRect(x, 2, 5, 8);
    if (m.label && pps() > 20) {
      g.font = `10px ${MONO}`;
      g.fillText(m.label, x + 8, 8);
    }
  }
  // 剪辑点三角
  for (const c of p.cuts) {
    const x = xOf(c.t);
    if (x < -8 || x > W + 8) continue;
    g.fillStyle = c.id === armedCut ? '#f1ffcc' : settings.detect.showCuts ? '#b2ee55' : '#8a8a93';
    g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x, 8); g.closePath(); g.fill();
  }
  // 入出点括号
  for (const [t, dir] of [[p.inPoint, 1], [p.outPoint, -1]]) {
    if (t == null) continue;
    const x = xOf(t);
    g.strokeStyle = '#ffd166';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(x + dir * 8, 14); g.lineTo(x, 14); g.lineTo(x, RULER);
    g.stroke();
  }
}

function drawOverlay(p) {
  if (p.inPoint != null) g.fillStyle = 'rgba(0,0,0,0.45)', g.fillRect(0, 0, clamp(xOf(p.inPoint), 0, W), H);
  if (p.outPoint != null) g.fillStyle = 'rgba(0,0,0,0.45)', g.fillRect(clamp(xOf(p.outPoint), 0, W), 0, W, H);
  for (const t of [p.inPoint, p.outPoint]) {
    if (t == null) continue;
    const x = Math.round(xOf(t)) + 0.5;
    g.strokeStyle = '#ffd166';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(x, RULER); g.lineTo(x, H); g.stroke();
  }
  if (hoverPt && !drag) {
    const x = Math.round(xOf(hoverPt.t)) + 0.5;
    g.strokeStyle = 'rgba(255,255,255,0.35)';
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
  }
  const x = Math.round(xOf(S.t)) + 0.5;
  g.strokeStyle = '#ff4d6d';
  g.lineWidth = 1;
  g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
  g.fillStyle = '#ff4d6d';
  g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x + 5, 6); g.lineTo(x, 11); g.lineTo(x - 5, 6); g.closePath(); g.fill();
}

function updateScrollbar(p) {
  const total = p.duration * pps();
  const trackW = scrollbar.clientWidth;
  if (total <= W + 1) {
    thumbEl.style.display = 'none';
    return;
  }
  thumbEl.style.display = 'block';
  const w = Math.max(28, trackW * W / total);
  const f = (S.scrollX * pps()) / total;
  thumbEl.style.width = w + 'px';
  thumbEl.style.left = (f / (1 - W / total)) * (trackW - w) + 'px';
}

const DB_TICKS = [6, 12, 18, 24, 30, 36, 42, 48, 54, 60];
function drawMeter() {
  const w = meter.width, h = meter.height;
  mg.clearRect(0, 0, w, h);
  if (!h) return;
  const levels = S.playing ? player.meterDb() : null;
  mg.font = `${9 * dpr}px ${MONO}`;
  mg.textBaseline = 'middle';
  for (const db of DB_TICKS) {
    const y = h - (db / 66) * h;
    mg.fillStyle = '#5c5c66';
    mg.fillText(String(db), 3 * dpr, y);
    mg.fillStyle = '#3a3a41';
    mg.fillRect(w - 8 * dpr, Math.round(y) , 4 * dpr, 1);
  }
  if (!levels) return;
  levels.forEach((db, i) => {
    const k = clamp((db + 60) / 60, 0, 1);
    const bh = k * (h - 6 * dpr);
    mg.fillStyle = db > -6 ? '#ff5f5f' : db > -18 ? '#ffd166' : '#5ee07a';
    mg.fillRect(w - (20 - i * 9) * dpr, h - bh, 5 * dpr, bh);
  });
}

// ---- 交互 ----
function hitCut(mx) {
  const p = S.project;
  if (!p) return null;
  return p.cuts.find((c) => Math.abs(xOf(c.t) - mx) <= 6) || null;
}

function hitMarker(mx) {
  const p = S.project;
  if (!p) return null;
  return p.markers.find((m) => Math.abs(xOf(m.t) - mx) <= 6) || null;
}

const snapTime = (mx) => player.snapTo(Math.round(tAt(mx) * S.project.fps) / S.project.fps);

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  if (!S.project || e.button !== 0) return;
  const r = canvas.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  // 点在字幕轨上时优先选字幕，不被全轨高的切点线抢走
  const inSubs = !!(S.project.subtitles.length && my >= RULER && my < RULER + SUBS);
  const cut = my < H - AUDIO && !inSubs ? hitCut(mx) : null;
  canvas.setPointerCapture(e.pointerId);
  player.pause();
  if (cut) {
    armedCut = cut.id;
    drag = { kind: 'cut', id: cut.id, lastX: mx, moved: false };
  } else if (tool === 'cut') {
    const added = addCut(snapTime(mx));
    if (added) {
      armedCut = added.id;
      drag = { kind: 'cut', id: added.id, lastX: mx, moved: false };
      player.seek(added.t);
    }
  } else if (tool === 'inout') {
    const t = snapTime(mx);
    setIn(t);
    setOut(t + 1 / S.project.fps);
    drag = { kind: 'inout', lastX: mx };
    player.seek(t);
  } else {
    armedCut = null;
    drag = { kind: 'scrub', lastX: mx };
    canvas.classList.add('scrubbing');
    // 点在字幕轨上：选中那一时刻的字幕条（没有就取消选中）
    if (inSubs) {
      const t = snapTime(mx);
      const cue = S.project.subtitles.find((c) => t >= c.start && t < c.end) || null;
      set({ subsSel: cue ? cue.id : null });
      if (cue && S.rightTab !== 'subs') set({ rightTab: 'subs' });
    }
    player.seek(snapTime(mx));
  }
  if (armedCut == null) hideArmHint();
  requestPaint();
});

canvas.addEventListener('pointermove', (e) => {
  if (!S.project) return;
  const r = canvas.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  hoverPt = { t: tAt(mx), x: mx, y: my };
  if (drag) {
    if (Math.abs(mx - drag.lastX) > 1) drag.moved = true;
    drag.lastX = mx;
    if (drag.kind === 'cut') {
      const cut = S.project.cuts.find((c) => c.id === drag.id);
      if (cut) {
        moveCut(cut.id, snapTime(mx));
        player.seek(cut.t);
        showArmHint();
      }
      startEdgeScroll(mx);
    } else if (drag.kind === 'inout') {
      const t = snapTime(mx);
      if (t > S.project.inPoint) setOut(t);
      player.seek(t);
    } else {
      player.seek(snapTime(mx));
      startEdgeScroll(mx);
    }
  } else {
    canvas.style.cursor = (my < H - AUDIO && hitCut(mx)) ? 'ew-resize' : tool === 'cut' ? 'col-resize' : '';
    if (settings.hoverScrub && my < H - AUDIO) hoverPreview(mx, my, e.clientX, e.clientY);
  }
  requestPaint();
});

const hoverPreview = throttle((mx, my, cx, cy) => {
  if (hoverPt) player.showHoverPreview(hoverPt.t, cx, cy);
}, 70);

canvas.addEventListener('pointerleave', () => {
  hoverPt = null;
  player.hideHoverPreview();
  requestPaint();
});

const endDrag = (e) => {
  const wasScrub = drag && drag.kind === 'scrub';
  const wasCut = drag && drag.kind === 'cut';
  const noMove = drag && !drag.moved;
  stopEdgeScroll();
  drag = null;
  canvas.classList.remove('scrubbing');
  if (e && wasScrub && noMove && e.pointerType === 'touch') { /* 触屏轻点不额外处理 */ }
  if (wasCut && noMove) showArmHint();
  if (!wasCut && armedCut == null) hideArmHint();
  requestPaint();
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', () => endDrag(null));

// 拖到边缘时自动滚动
let edge = null;
function startEdgeScroll(mx) {
  edge = mx < 28 ? -((28 - mx) / 28) : mx > W - 28 ? (mx - (W - 28)) / 28 : 0;
  if (edge && !edgeRaf) edgeRaf = setTimeout(edgeTick, 16);
}
function stopEdgeScroll() {
  edge = null;
}
let edgeRaf = 0;
function edgeTick() {
  edgeRaf = 0;
  if (!drag || !edge) return;
  setScroll(S.scrollX + edge * 18 / pps());
  const mx = edge < 0 ? Math.max(0, drag.lastX) : Math.min(W, drag.lastX);
  if (drag.kind === 'cut') {
    const cut = S.project.cuts.find((c) => c.id === drag.id);
    if (cut) { moveCut(cut.id, snapTime(mx)); player.seek(cut.t); }
  } else player.seek(snapTime(mx));
  edgeRaf = setTimeout(edgeTick, 16);
}

canvas.addEventListener('dblclick', (e) => {
  if (!S.project) return;
  const r = canvas.getBoundingClientRect();
  const my = e.clientY - r.top;
  if (my < RULER || my > H - AUDIO) return;
  player.seek(snapTime(e.clientX - r.left));
  focusSelection();
});

canvas.addEventListener('wheel', (e) => {
  if (!S.project) return;
  e.preventDefault();
  if (e.ctrlKey || e.metaKey || e.altKey) zoomBy(Math.exp(-e.deltaY * 0.002), e.clientX);
  else setScroll(S.scrollX + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * 1.4 / pps());
}, { passive: false });

// 滚动条
let thumbDrag = null;
thumbEl.addEventListener('pointerdown', (e) => {
  const p = S.project;
  if (!p) return;
  thumbDrag = { x: e.clientX, left: parseFloat(thumbEl.style.left) };
  thumbEl.classList.add('drag');
  thumbEl.setPointerCapture(e.pointerId);
  e.preventDefault();
});
thumbEl.addEventListener('pointermove', (e) => {
  if (!thumbDrag || !S.project) return;
  const total = S.project.duration * pps();
  const w = Math.max(28, scrollbar.clientWidth * W / total);
  const left = clamp(thumbDrag.left + e.clientX - thumbDrag.x, 0, scrollbar.clientWidth - w);
  const f = (left / (scrollbar.clientWidth - w)) * (1 - W / total);
  setScroll(f * total / pps());
});
thumbEl.addEventListener('pointerup', () => { thumbDrag = null; thumbEl.classList.remove('drag'); });
scrollbar.addEventListener('pointerdown', (e) => {
  if (e.target === thumbEl || !S.project) return;
  const total = S.project.duration * pps();
  const w = Math.max(28, scrollbar.clientWidth * W / total);
  const left = clamp(e.clientX - scrollbar.getBoundingClientRect().left - w / 2, 0, scrollbar.clientWidth - w);
  setScroll((left / (scrollbar.clientWidth - w)) * (1 - W / total) * total / pps());
});

// 剪辑点微调提示
let armHint = null;
function showArmHint() {
  if (!armHint) {
    armHint = document.createElement('div');
    armHint.className = 'arm-hint';
    armHint.innerHTML = '<kbd>←</kbd><kbd>→</kbd> ±1 帧精修切点 · <kbd>Esc</kbd> 完成';
    wrap.append(armHint);
  }
  armHint.hidden = false;
}
function hideArmHint() {
  if (armHint) armHint.hidden = true;
}

// 剪辑点被点选后：← / → 逐帧微调。返回 true 表示已消费按键
export function nudgeArmed(dir) {
  if (!armedCut) return false;
  const cut = S.project?.cuts.find((c) => c.id === armedCut);
  if (!cut) return false;
  moveCut(cut.id, cut.t + dir / S.project.fps);
  player.seek(cut.t);
  return true;
}

export function disarmCut() {
  if (!armedCut) return false;
  armedCut = null;
  hideArmHint();
  requestPaint();
  return true;
}

// ---- 右键菜单 ----
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 2 || !S.project) return;
  const r = canvas.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  const p = S.project;
  const t = snapTime(mx);
  const cut = my < H - AUDIO ? hitCut(mx) : null;
  const marker = hitMarker(mx);
  const shot = shotAt(t, p);
  const items = [];
  if (cut) {
    items.push({ label: '删除剪辑点', icon: 'trash', danger: true, on: () => { removeCut(cut.id); disarmCut(); } });
    items.push({ label: '在此切点截静帧', icon: 'camera', kbd: 'S', on: () => { player.seek(cut.t); bus.emit('action', 'still'); } });
    items.push({ label: '循环播放当前镜头', icon: 'loop', kbd: 'P', on: () => loopShot(shot) });
    items.push('-');
  } else if (marker) {
    items.push({ label: '编辑标记…', icon: 'edit', on: () => bus.emit('editMarker', marker.id) });
    items.push({ label: '删除标记', icon: 'trash', danger: true, on: () => bus.emit('removeMarker', marker.id) });
    items.push('-');
  } else {
    items.push({ label: '在此添加剪辑点', icon: 'scissors', on: () => addCut(t) });
    items.push({ label: '添加标记', icon: 'flag', kbd: 'M', on: () => { player.seek(t); bus.emit('action', 'marker'); } });
    if (p.markers.length) items.push({ label: '清除所有标记', icon: 'trash', danger: true, on: () => bus.emit('clearMarkers') });
    items.push('-');
  }
  if (p.inPoint != null || p.outPoint != null) items.push({ label: '清除选区', on: clearInOut });
  items.push({ label: '循环播放当前镜头', icon: 'loop', kbd: 'P', on: () => { player.seek(shot.start); player.toggleLoop(true); player.play(); } });
  if (p.inPoint != null && p.outPoint != null) items.push({ label: '循环播放当前选区', on: () => { player.seek(p.inPoint); player.toggleLoop(true); player.play(); } });
  items.push('-');
  items.push({ label: '当前镜头加入片段库', icon: 'film', kbd: 'Shift+M', on: () => bus.emit('action', 'clip') });
  items.push({ label: '当前帧截为静帧', icon: 'camera', kbd: 'S', on: () => bus.emit('action', 'still') });
  items.push({ label: '放大到当前镜头', icon: 'zoom-in', on: focusSelection });
  if (my >= H - AUDIO) items.push({ label: '导出音频 MP3', icon: 'export', on: () => bus.emit('action', 'mp3') });
  menu(items, e.clientX, e.clientY);
});

function loopShot(shot) {
  if (!shot) return;
  player.seek(shot.start);
  player.toggleLoop(true);
  player.play();
}

// ---- 事件 ----
bus.on('change:time', () => {
  const p = S.project;
  if (!p) return;
  const shot = shotAt(S.t, p);
  if (shot && shot.key !== S.shotKey) set({ shotKey: shot.key });
  if (S.playing) {
    const x = xOf(S.t);
    if (x > W - 24 || x < 0) setScroll(S.t - 40 / pps());
  }
  requestPaint();
});
for (const ev of ['change:scroll', 'change:zoom', 'change:cuts', 'change:markers', 'change:inout', 'change:play', 'change:subsSel', 'change:subtitles', 'strip', 'thumbs']) {
  bus.on(ev, requestPaint);
}
bus.on('change:zoom', () => { syncSlider(); requestPaint(); });
bus.on('change:deck', (deck) => { if (deck === 'timeline') setTimeout(resize, 0); });
bus.on('change:project', () => {
  armedCut = null;
  hideArmHint();
  requestPaint();
});
// 工程就绪（时长已知）后让整条时间线铺满可见区域
bus.on('projectReady', (p) => {
  if (!p) return;
  resize();
  if (W) setZoom(W / p.duration, 0, 0);
});
bus.on('change:cuts', () => {
  if (armedCut && !S.project?.cuts.some((c) => c.id === armedCut)) disarmCut();
  const shot = S.project ? shotAt(S.t, S.project) : null;
  if (shot) set({ shotKey: shot.key });
});
bus.on('selectShotAt', (t) => {
  const shot = shotAt(t, S.project);
  if (shot) set({ shotKey: shot.key });
});

zoomSlider.addEventListener('input', () => setZoom(sliderToPps(Number(zoomSlider.value))));
for (const btn of document.querySelectorAll('[data-zoom]')) {
  btn.addEventListener('click', () => zoomBy(btn.dataset.zoom === 'in' ? 1.5 : 1 / 1.5));
}
$('btn-tool-select').addEventListener('click', () => setTool('select'));
$('btn-tool-cut').addEventListener('click', () => setTool(tool === 'cut' ? 'select' : 'cut'));
$('btn-tool-inout').addEventListener('click', () => setTool(tool === 'inout' ? 'select' : 'inout'));
$('btn-strip').addEventListener('click', () => {
  showStrip = !showStrip;
  $('btn-strip').classList.toggle('on', showStrip);
  requestPaint();
});
$('tl-head-video').addEventListener('click', () => $('btn-strip').click());
$('tl-head-audio').addEventListener('click', () => set({ view: 'audio' }));

export const timeline = { resize, focusSelection, zoomAll, zoomBy };
