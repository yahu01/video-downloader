// 工程模型：一个打开的视频 = 一个工程。剪辑点 / 标记 / 入出点 / 分镜字段 / 字幕 / 报告都挂在工程上
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { db } from './db.js';
import { uid, debounce } from './util.js';

export function createProject({ id, videoId, name, blob }) {
  return {
    id: id || uid('p_'),
    videoId: videoId || null,
    name,
    blob,
    url: null,
    duration: 0,
    fps: settings.fps,
    width: 0,
    height: 0,
    cuts: [],                 // [{ id, t, source: 'detect' | 'manual' }]
    markers: [],              // [{ id, t, label, color }]
    inPoint: null,
    outPoint: null,
    shotMeta: {},             // shotKey → { content, shotSize, lighting, style, camera, tone, voice, aiPrompt, note, tags, favorite, aiDone }
    thumbs: {},               // shotKey → Blob（不进 JSON）
    poster: null,             // 封面 Blob
    subtitles: [],            // [{ id, start, end, text, text2 }]
    report: null,             // 整片分析结果 { overview, structure, style, takeaways, chat, model }
    canvas: { items: [] },     // 画布（画布视图里的图片 / 文本 / 画框 / 表格）
    audioReport: null,        // 声音分析结果
    audioMarks: [],           // 我的标记（声音分析）
    detect: null,
    strip: [],                // 时间线胶片 [{ t, bmp }]
    peaks: null,              // 波形峰值
    peakRate: 50,
    volatile: false,          // 没能写进本地库（刷新后需要重新导入）
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

// 剪辑点 → 镜头列表。镜头 key 取「它的起始剪辑点」，这样插入 / 拖动剪辑点后已有字段不丢
export function shotsOf(p = S.project) {
  if (!p) return [];
  const cuts = [...p.cuts].sort((a, b) => a.t - b.t);
  const out = [];
  let start = 0;
  let key = 'head';
  let prevCut = null;
  for (const cut of cuts) {
    if (cut.t - start < 1e-4) { prevCut = cut; continue; }
    out.push({ key, index: out.length + 1, start, end: cut.t, prevCut, nextCut: cut });
    start = cut.t;
    key = 'c' + cut.id;
    prevCut = cut;
  }
  if (p.duration - start > 1e-4) out.push({ key, index: out.length + 1, start, end: p.duration, prevCut, nextCut: null });
  return out;
}

export function shotAt(t, p = S.project) {
  const shots = shotsOf(p);
  for (const s of shots) if (t < s.end) return s;
  return shots[shots.length - 1] || null;
}

export function shotByKey(key) {
  return shotsOf().find((s) => s.key === key) || null;
}

export function snapFrame(t, fps = S.project?.fps || 25) {
  return Math.round(t * fps) / fps;
}

function emitCuts(reason) {
  S.project.updatedAt = Date.now();
  bus.emit('change:cuts', reason);
  touch();
}

export function addCut(t, source = 'manual') {
  const p = S.project;
  if (!p) return null;
  const fd = 1 / p.fps;
  const time = Math.round(t / fd) * fd;
  if (time < fd * 0.5 || time > p.duration - fd * 0.5) return null;
  const near = p.cuts.find((c) => Math.abs(c.t - time) < fd * 0.5);
  if (near) return near;
  const cut = { id: uid('c'), t: time, source };
  p.cuts.push(cut);
  emitCuts('add');
  return cut;
}

export function removeCut(id) {
  const p = S.project;
  if (!p) return;
  p.cuts = p.cuts.filter((c) => c.id !== id);
  emitCuts('remove');
}

export function moveCut(id, t) {
  const p = S.project;
  if (!p) return;
  const fd = 1 / p.fps;
  const cut = p.cuts.find((c) => c.id === id);
  if (!cut) return;
  const others = p.cuts.filter((c) => c.id !== id).map((c) => c.t).sort((a, b) => a - b);
  const lo = [...others.filter((x) => x < cut.t), 0].pop() + fd;
  const hi = [...others.filter((x) => x > cut.t), p.duration].shift() - fd;
  cut.t = Math.round(Math.min(hi, Math.max(lo, t)) / fd) * fd;
  cut.source = 'manual';
  emitCuts('move');
  return cut;
}

// 镜头探测结果落库：替换之前探测生成的切点，手工切点保留
export function setCuts(times, meta = null) {
  const p = S.project;
  if (!p) return;
  const fd = 1 / p.fps;
  const manual = p.cuts.filter((c) => c.source === 'manual');
  const kept = [];
  for (const raw of times) {
    const t = Math.round(raw / fd) * fd;
    if (t < fd || t > p.duration - fd) continue;
    if (manual.some((c) => Math.abs(c.t - t) < fd * 0.5) || kept.some((c) => Math.abs(c.t - t) < fd * 0.5)) continue;
    kept.push({ id: uid('c'), t, source: 'detect' });
  }
  p.cuts = [...manual, ...kept];
  p.detect = meta ? { ...meta, at: Date.now() } : p.detect;
  emitCuts('detect');
  return kept.length;
}

export function addMarker(t, label = '') {
  const p = S.project;
  if (!p) return null;
  const m = { id: uid('m'), t: snapFrame(t), label, color: 'acc' };
  p.markers.push(m);
  p.markers.sort((a, b) => a.t - b.t);
  bus.emit('change:markers');
  touch();
  return m;
}

export function updateMarker(id, patch) {
  const m = S.project?.markers.find((x) => x.id === id);
  if (!m) return;
  Object.assign(m, patch);
  bus.emit('change:markers');
  touch();
}

export function removeMarker(id) {
  const p = S.project;
  if (!p) return;
  p.markers = p.markers.filter((x) => x.id !== id);
  bus.emit('change:markers');
  touch();
}

export function setIn(t = S.t) {
  const p = S.project;
  if (!p) return;
  if (p.inPoint != null && Math.abs(p.inPoint - t) < 1e-4) p.inPoint = null;
  else {
    p.inPoint = snapFrame(t);
    if (p.outPoint != null && p.outPoint <= p.inPoint) p.outPoint = null;
  }
  bus.emit('change:inout');
  touch();
}

export function setOut(t = S.t) {
  const p = S.project;
  if (!p) return;
  if (p.outPoint != null && Math.abs(p.outPoint - t) < 1e-4) p.outPoint = null;
  else {
    p.outPoint = snapFrame(t);
    if (p.inPoint != null && p.inPoint >= p.outPoint) p.inPoint = null;
  }
  bus.emit('change:inout');
  touch();
}

export function clearInOut() {
  const p = S.project;
  if (!p) return;
  p.inPoint = null;
  p.outPoint = null;
  bus.emit('change:inout');
  touch();
}

// 选区（入出点），没有则返回整片
export function range(p = S.project) {
  if (!p) return { a: 0, b: 0 };
  if (p.inPoint != null && p.outPoint != null) return { a: p.inPoint, b: p.outPoint };
  return { a: 0, b: p.duration };
}

// 循环范围：优先入出点，其次是当前镜头
export function loopRange() {
  const p = S.project;
  if (!p) return null;
  if (p.inPoint != null && p.outPoint != null) return { a: p.inPoint, b: p.outPoint };
  const shot = shotAt(S.t, p);
  return shot ? { a: shot.start, b: shot.end } : null;
}

export function shotMeta(key, create = false) {
  const p = S.project;
  if (!p?.shotMeta) return null;
  if (!p.shotMeta[key] && create) {
    p.shotMeta[key] = { content: '', shotSize: '', lighting: '', style: '', camera: '', tone: '', voice: '', aiPrompt: '', note: '', tags: [], favorite: false, aiDone: false };
  }
  return p.shotMeta[key] || null;
}

export function updateShotField(key, field, value) {
  const meta = shotMeta(key, true);
  if (!meta) return;
  meta[field] = value;
  S.project.updatedAt = Date.now();
  bus.emit('change:shotfield', { key, field, value });
  touch();
}

export const saveNow = debounce(() => saveProject(), 800);
export function touch() {
  if (settings.autoSave && S.project) saveNow();
}

// ---- 持久化 ----
export function serialize(p) {
  return {
    cuts: p.cuts,
    markers: p.markers,
    inPoint: p.inPoint,
    outPoint: p.outPoint,
    shotMeta: p.shotMeta,
    subtitles: p.subtitles,
    report: p.report,
    canvas: p.canvas,
    audioReport: p.audioReport,
    audioMarks: p.audioMarks,
    detect: p.detect,
    fps: p.fps,
  };
}

export async function saveProject(p = S.project) {
  if (!p || p.volatile) return false;
  try {
    await db.put('projects', {
      id: p.id,
      videoId: p.videoId,
      name: p.name,
      duration: p.duration,
      fps: p.fps,
      width: p.width,
      height: p.height,
      shotCount: p.cuts.length + 1,
      state: serialize(p),
      thumbs: p.thumbs,
      poster: p.poster,
      updatedAt: p.updatedAt,
    });
    // 有本地工程备份（.cutgo 文件）时同步更新一份，失败静默
    import('./project-location.js').then((m) => m.syncProjectBackup(p)).catch(() => {});
    return true;
  } catch (err) {
    console.warn('工程保存失败', err);
    return false;
  }
}

export async function findProject(videoId) {
  const list = await db.all('projects');
  return list.filter((p) => p.videoId === videoId).sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
}

export function rememberLast(projectId) {
  try {
    if (projectId) localStorage.setItem('studio.last', projectId);
    else localStorage.removeItem('studio.last');
  } catch { /* ignore */ }
}

export function lastProjectId() {
  try { return localStorage.getItem('studio.last'); } catch { return null; }
}
