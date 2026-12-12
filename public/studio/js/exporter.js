// 导出与素材写入：静帧、片段（MP4 / GIF）、音频（MP3）、分镜拼图 / 静帧长图、Word / Excel / 网页文档、SRT。
// 保存位置：浏览器下载，或用户选定的文件夹（File System Access API）
import { S, bus } from './bus.js';
import { settings, saveSettings } from './settings.js';
import { BRAND } from './config.js';
import {
  el, icon, download, safeName, stripExt, fmtTC, fmtClock, fmtDur, fmtRange,
  canvasToBlob, blobToDataURL, createCanvas, sleep, nextTick, escapeHTML, formatError, onNextFrame,
} from './util.js';
import * as player from './player.js';
import { db } from './db.js';
import { addAsset, updateAsset, removeAssets, listAssets } from './session.js';
import { shotsOf, shotAt, shotMeta } from './project.js';
import { decodeRange } from './audio.js';
import { exportMp4 } from './mp4export.js';
import { encodeGif, encodeMp3 } from './encoders.js';
import { renderCollage, renderContactSheet } from './collage.js';
import { buildDocx, buildXlsx, zipFiles } from './office.js';
import { toast, setBusy, modal, segControl } from './ui.js';

export const baseName = () => safeName(stripExt(S.project?.name || 'video'));
const fpsOf = () => S.project?.fps || settings.fps;
export const tcName = (t) => fmtTC(t, fpsOf()).replace(/:/g, '-');
const clipName = (a, b) => `${tcName(a)}-${tcName(b)}`;
const pad2 = (n) => String(n).padStart(2, '0');
const abortErr = () => Object.assign(new Error('已取消'), { name: 'AbortError' });

// ---- 保存位置 ----
const DIR_KEY = 'exportDir';
export const canPickDir = () => typeof window !== 'undefined' && 'showDirectoryPicker' in window;

// 用户选过的导出目录。句柄存在本地库里，但每次新会话都要用户重新授权
async function savedDir() {
  if (!canPickDir()) return null;
  try {
    return (await db.get('kv', DIR_KEY))?.handle || null;
  } catch {
    return null;
  }
}

// 只在句柄仍有效且已授权时返回目录（不能在非用户手势里弹授权框）
async function grantedDir() {
  const dir = await savedDir();
  if (!dir) return null;
  try {
    return (await dir.queryPermission({ mode: 'readwrite' })) === 'granted' ? dir : null;
  } catch {
    return null;
  }
}

// 弹授权框；必须在用户手势（点击）后尽快调用
async function authorizeDir() {
  const dir = await savedDir();
  if (!dir) return false;
  try {
    if ((await dir.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
    return (await dir.requestPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

export async function pickExportDir() {
  if (!canPickDir()) {
    toast('当前浏览器不支持选择文件夹，导出会走浏览器下载');
    return null;
  }
  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite', id: 'studio-export' });
    await db.put('kv', { key: DIR_KEY, handle: dir, name: dir.name });
    toast(`导出位置已设为「${dir.name}」`, 'ok');
    bus.emit('exportDir', dir.name);
    return dir;
  } catch (err) {
    if (err.name !== 'AbortError') toast('选择文件夹失败：' + formatError(err), 'err');
    return null;
  }
}

export async function clearExportDir() {
  await db.del('kv', DIR_KEY);
  bus.emit('exportDir', null);
}

async function targetDir() {
  const dir = await grantedDir();
  if (!dir || !settings.export.perVideoDir || !S.project) return dir;
  try {
    return await dir.getDirectoryHandle(safeName(stripExt(S.project.name)), { create: true });
  } catch {
    return dir;
  }
}

// 同名文件自动加 (1) (2)
async function uniqueName(dir, name) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
    try {
      await dir.getFileHandle(candidate);
    } catch {
      return candidate;
    }
  }
  return `${stem} (${Date.now() % 10000})${ext}`;
}

async function writeFiles(files) {
  const dir = await targetDir();
  if (!dir) return null;
  const names = [];
  for (const f of files) {
    const name = await uniqueName(dir, f.name);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(f.blob);
    await writable.close();
    names.push(name);
  }
  return names;
}

// 保存一组文件：有已授权的目录就写进去，否则走浏览器下载（多个文件逐个触发，避免被浏览器拦截）
export async function saveMany(files, { zipName } = {}) {
  const list = files.filter((f) => f?.blob);
  if (!list.length) return 0;
  try {
    const names = await writeFiles(list);
    if (names) {
      toast(names.length === 1 ? `已保存：${names[0]}` : `已保存 ${names.length} 个文件到导出文件夹`, 'ok');
      return names.length;
    }
  } catch (err) {
    console.warn('写入导出文件夹失败，改为下载', err);
    toast('写入文件夹失败：' + formatError(err) + '，已改为浏览器下载', 'err', 5000);
  }
  if (zipName && list.length > 1) {
    download(await zipFiles(list.map((f) => ({ name: f.name, data: f.blob, raw: true }))), zipName);
    toast(`已导出：${zipName}（共 ${list.length} 个文件）`, 'ok');
    return list.length;
  }
  for (let i = 0; i < list.length; i++) {
    download(list[i].blob, list[i].name);
    if (i < list.length - 1) await sleep(700);
  }
  toast(list.length === 1 ? `已导出：${list[0].name}` : `已导出 ${list.length} 个文件，请查看浏览器下载`, 'ok');
  return list.length;
}

export async function saveBlob(blob, filename) {
  return (await saveMany([{ blob, name: filename }])) ? filename : null;
}

// ---- 静帧 ----
const stillName = (t) => `${baseName()}_${tcName(t)}.jpg`;

export async function makeThumb(blob, maxW = 320) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, maxW / bmp.width);
  const c = createCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return canvasToBlob(c, 'image/jpeg', 0.75);
}

async function frameAt(t) {
  const canvas = await player.grabCanvas(t);
  return canvasToBlob(canvas, 'image/jpeg', 0.92);
}

// 当前画面（所见即所得）存入素材 › 图片
export async function addStill(t = S.t) {
  const p = S.project;
  if (!p) return false;
  const blob = await frameAt(t).catch(() => player.captureStill());
  if (!blob) {
    toast('当前画面不可用', 'err');
    return false;
  }
  await addAsset({ kind: 'image', videoId: p.videoId, t, label: fmtClock(t), blob, thumb: await makeThumb(blob), name: stillName(t) });
  return true;
}

// 任意时间点的静帧，不打断节目窗。镜头探测自动生成的会原地替换同一帧的旧素材
export async function addStillAt(t, { label } = {}) {
  const p = S.project;
  if (!p) return null;
  const blob = await frameAt(t).catch(() => null);
  if (!blob) return null;
  const half = 0.5 / p.fps;
  const old = (await listAssets(p.videoId)).find((a) => a.kind === 'image' && a.auto && Math.abs((a.t ?? -1) - t) < half);
  const record = {
    kind: 'image', videoId: p.videoId, t, label: label ?? fmtClock(t), blob,
    thumb: await makeThumb(blob), name: stillName(t), auto: true,
  };
  if (old) {
    await updateAsset(old.id, record);
    return { ...record, id: old.id };
  }
  return addAsset(record);
}

export async function exportFrameNow(t = S.t) {
  if (!S.project) return;
  const blob = await frameAt(t).catch(() => player.captureStill());
  if (blob) await saveBlob(blob, `${baseName()}_frame_${tcName(t)}.jpg`);
  else toast('当前画面不可用', 'err');
}

// ---- 片段 ----
// 把入出点选区（没有则当前镜头）存入素材 › 视频
export async function addCurrentClip() {
  const p = S.project;
  if (!p) return null;
  const hasSel = p.inPoint != null && p.outPoint != null && p.outPoint > p.inPoint;
  const shot = shotAt(S.t, p);
  const [a, b] = hasSel ? [p.inPoint, p.outPoint] : shot ? [shot.start, shot.end] : [0, p.duration];
  const label = hasSel ? `选区 ${fmtClock(a)}–${fmtClock(b)}` : `Shot ${pad2(shot.index)}`;
  const canvas = await player.grabCanvas(a + Math.min(0.06, (b - a) / 3), 360).catch(() => null);
  await addAsset({
    kind: 'clip', videoId: p.videoId, key: hasSel ? null : shot.key, label, start: a, end: b,
    thumb: canvas ? await canvasToBlob(canvas, 'image/jpeg', 0.82) : null,
  });
  toast(`已存入片段 ${fmtRange(a, b)}`, 'ok');
  return { start: a, end: b, label };
}

// 镜头探测的输出：silent 表示由流程自动调用（算作自动素材，重新探测时被替换）
export async function addClip(shot, { silent } = {}) {
  const p = S.project;
  if (!p || !shot) return null;
  const record = {
    kind: 'clip', videoId: p.videoId, key: shot.key, label: `Shot ${pad2(shot.index)}`,
    start: shot.start, end: shot.end, thumb: p.thumbs[shot.key] || null, auto: true,
  };
  const old = (await listAssets(p.videoId)).find((a) => a.kind === 'clip' && a.key === shot.key);
  if (old) {
    await updateAsset(old.id, record);
    return old.id;
  }
  return (await addAsset(record)).id;
}

// 重新探测后，清掉不再对得上的自动素材（手动添加的不动）
export async function pruneAutoAssets() {
  const p = S.project;
  if (!p) return 0;
  const shots = shotsOf(p);
  const keys = new Set(shots.map((s) => s.key));
  const times = shots.map((s) => s.start + Math.min(0.06, (s.end - s.start) / 3));
  const half = 0.5 / p.fps;
  const stale = (await listAssets(p.videoId)).filter((a) => {
    if (!a.auto) return false;
    if (a.kind === 'clip') return !keys.has(a.key);
    if (a.kind === 'image') return !times.some((t) => Math.abs(t - (a.t ?? -1)) < half);
    return false;
  });
  if (stale.length) await removeAssets(stale.map((a) => a.id));
  return stale.length;
}

// 导出分辨率：source = 原尺寸，否则把短边缩到指定像素（只缩不放）
function outSize(res) {
  const p = S.project;
  const n = Number(res);
  if (!n) return [p.width, p.height];
  const short = Math.min(p.width, p.height);
  const k = short > n ? n / short : 1;
  return [Math.max(2, Math.round((p.width * k) / 2) * 2), Math.max(2, Math.round((p.height * k) / 2) * 2)];
}

// 取一段声音的 PCM（48kHz，最多双声道）；没有音轨或解不出来时返回 null
async function pcmOf(start, end) {
  const p = S.project;
  try {
    const buffer = await decodeRange(p.blob, start, end, 48000);
    const data = [];
    for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) data.push(buffer.getChannelData(c));
    return data.length ? { sampleRate: buffer.sampleRate, data } : null;
  } catch {
    return null;
  }
}

// ---- MP4：转码导出；解不了封装的格式回退到实时录制（WebM）----
export async function exportClipMp4({ start, end, onProgress, signal }) {
  const p = S.project;
  const [w, h] = outSize(settings.export.resolution);
  const audio = await pcmOf(start, end);
  try {
    const { blob, audioCodec } = await exportMp4(p.blob, {
      start, end, width: w, height: h, fps: p.fps, audio, signal,
      onProgress: ({ ratio, stage }) => onProgress?.(ratio, stage === 'audio' ? '编码声音…' : '编码画面…'),
    });
    if (audio && !audioCodec) toast('当前浏览器不支持 AAC / Opus 编码，导出的片段没有声音', 'warn', 6000);
    else if (audioCodec === 'opus') toast('声音已用 Opus 编码（浏览器不支持 AAC），个别播放器可能不认', 'warn', 6000);
    return { blob, ext: 'mp4' };
  } catch (err) {
    if (err.code === 'ABORT' || err.name === 'AbortError') throw abortErr();
    console.warn('转码导出失败，回退到实时录制', err);
    toast('这个文件无法直接转码（' + err.message + '），改用实时录制导出为 WebM', 'warn', 6000);
    return exportClipRecorder({ start, end, onProgress });
  }
}

function seekSettled(v, t) {
  if (v.readyState >= 2 && Math.abs(v.currentTime - t) < 1e-4) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      v.removeEventListener('seeked', finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 8000);
    v.addEventListener('seeked', finish);
    v.currentTime = t;
  });
}

// 实时录制兜底：能播就能导（WebM 等无法解封装的格式）。画面取自临时画布，声音取自播放器的音频分路
async function exportClipRecorder({ start, end, onProgress }) {
  if (typeof MediaRecorder === 'undefined') throw new Error('当前浏览器不支持视频编码，无法导出视频片段');
  const p = S.project;
  const v = player.video;
  const w = Math.min(1280, p.width) & ~1;
  const h = Math.max(2, Math.round(((w * p.height) / p.width / 2)) * 2);
  const canvas = createCanvas(w, h);
  const g = canvas.getContext('2d');
  const loop = player.P.loop;
  player.P.loop = null;
  player.pause();
  player.setSpeed(1);
  await seekSettled(v, start);
  const stream = canvas.captureStream(Math.min(30, Math.round(p.fps) || 25));
  for (const track of player.audioStream()?.getAudioTracks() || []) stream.addTrack(track);
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8e6 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise((resolve) => { rec.onstop = resolve; });
  const span = Math.max(0.001, end - start);
  let running = true;
  try {
    g.drawImage(v, 0, 0, w, h);
    rec.start(250);
    await player.play();
    while (running) {
      if (v.readyState >= 2) g.drawImage(v, 0, 0, w, h);
      const t = v.currentTime;
      onProgress?.(Math.min(1, (t - start) / span), '实时录制…');
      if (t >= end - 0.02 || v.ended) break;
      await new Promise((r) => onNextFrame(r, 33));
    }
  } finally {
    running = false;
    player.pause();
    player.P.loop = loop;
    if (rec.state !== 'inactive') rec.stop();
  }
  await stopped;
  return { blob: new Blob(chunks, { type: rec.mimeType || 'video/webm' }), ext: 'webm' };
}

// 右键「导出音频 MP3」：入出点选区，没有则当前镜头
export async function exportMp3Now() {
  const p = S.project;
  if (!p) return;
  const hasSel = p.inPoint != null && p.outPoint != null && p.outPoint > p.inPoint;
  const shot = shotAt(S.t, p);
  const [a, b] = hasSel ? [p.inPoint, p.outPoint] : shot ? [shot.start, shot.end] : [0, p.duration];
  player.pause();
  try {
    const r = await exportClipMp3({ start: a, end: b, onProgress: (ratio, text) => setBusy(text, ratio) });
    await saveBlob(r.blob, `${baseName()}_${clipName(a, b)}.mp3`);
  } catch (err) {
    toast('导出失败：' + err.message, 'err', 5000);
  } finally {
    setBusy(null);
  }
}

// ---- GIF ----
export async function exportClipGif({ start, end, onProgress, cancelled, width = 480, rate = 10, dither = 4 }) {
  const span = end - start;
  const count = Math.min(200, Math.max(2, Math.round(span * rate)));
  // 帧数到了上限的长片段每帧照样占体积：宽度收一收，免得动辄十几兆
  if (width === 480 && count >= 150) width = 360;
  const step = span / count;
  const frames = [];
  for (let i = 0; i < count; i++) {
    if (cancelled?.()) throw abortErr();
    const c = await player.grabCanvas(start + (i + 0.5) * step, width).catch(() => null);
    if (!c) continue;
    frames.push(c.getContext('2d').getImageData(0, 0, c.width, c.height));
    onProgress?.((i + 1) / (count * 2), '截取画面…');
    if (i % 6 === 5) await nextTick();
  }
  const blob = await encodeGif(frames, frames.map(() => step * 1000), {
    dither,
    onProgress: (r) => onProgress?.(0.5 + r / 2, '编码 GIF…'),
  });
  return { blob, ext: 'gif' };
}

// ---- MP3 ----
export async function exportClipMp3({ start, end, onProgress }) {
  const p = S.project;
  let buffer;
  try {
    buffer = await decodeRange(p.blob, start, end, 44100);
  } catch {
    throw new Error('这段视频没有音轨，或音轨无法解码');
  }
  const blob = await encodeMp3(buffer, { bitrate: 192, onProgress: (r) => onProgress?.(r, '编码 MP3…') });
  return { blob, ext: 'mp3' };
}

// ---- 分镜拼图 / 静帧长图 ----
// silent：由导出流程调用，只返回文件、不落素材不保存
// auto：由镜头探测调用，落一条自动素材（重新探测时替换），不下载、不占状态栏
export async function makeCollage({ columns = 3, silent, auto } = {}) {
  const p = S.project;
  if (!p) return null;
  const shots = shotsOf(p);
  if (!shots.length) {
    toast('还没有镜头，请先做「镜头探测」');
    return null;
  }
  if (!silent && !auto) setBusy('生成分镜拼图…', null);
  const items = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const meta = shotMeta(s.key) || {};
    const image = await player.grabCanvas(s.start + Math.min(0.06, (s.end - s.start) / 3), 640).catch(() => null);
    const tags = [['景别', meta.shotSize], ['运镜', meta.camera], ['灯光', meta.lighting]].filter(([, v]) => v).map(([k, v]) => `${k}：${v}`).join('　');
    items.push({
      image,
      caption: [`Shot ${pad2(s.index)}`, `${fmtRange(s.start, s.end)} · ${fmtDur(s.end - s.start)}`],
      text: [meta.content, tags].filter(Boolean).join('\n'),
    });
    if (i % 8 === 7) await nextTick();
  }
  const blob = await renderCollage(items, {
    columns, title: stripExt(p.name), subtitle: `${p.width}×${p.height} · ${p.fps}fps`,
  });
  const name = `${baseName()}_分镜拼图.jpg`;
  if (auto) {
    const old = (await listAssets(p.videoId)).find((a) => a.kind === 'collage' && a.auto);
    const record = { kind: 'collage', videoId: p.videoId, label: `分镜拼图 · ${shots.length} 镜`, blob, thumb: await makeThumb(blob), name, auto: true };
    if (old) await updateAsset(old.id, record);
    else await addAsset(record);
  } else if (!silent) {
    const old = (await listAssets(p.videoId)).find((a) => a.kind === 'collage' && a.auto);
    const record = { kind: 'collage', videoId: p.videoId, label: `分镜拼图 · ${shots.length} 镜`, blob, thumb: await makeThumb(blob), name, auto: true };
    if (old) await updateAsset(old.id, record);
    else await addAsset(record);
    await saveBlob(blob, name);
    setBusy(null);
  }
  return { blob, name };
}

export async function makeContactSheet({ ids } = {}) {
  const p = S.project;
  if (!p) return null;
  const all = (await listAssets(p.videoId)).filter((a) => a.kind === 'image');
  const stills = ids?.length ? all.filter((a) => ids.includes(a.id)) : all;
  if (!stills.length) {
    toast(ids?.length ? '所选素材里没有静帧' : '还没有静帧：播放到想要的画面按 S 截一张');
    return null;
  }
  setBusy('生成静帧长图…', null);
  const items = stills.map((a) => ({
    image: a.blob,
    caption: [`${fmtTC(a.t ?? 0, p.fps)}${a.label && !/^\d+:\d+$/.test(a.label) ? ' · ' + a.label : ''}`],
    text: shotMeta(shotAt(a.t ?? 0, p)?.key)?.content || '',
  }));
  const blob = await renderContactSheet(items, { title: `${stripExt(p.name)} · 静帧记录` });
  const name = `${baseName()}_静帧长图${stills.length > 1 ? `_${stills.length}张` : ''}.jpg`;
  await addAsset({ kind: 'contact', videoId: p.videoId, label: `静帧长图 · ${stills.length} 张`, blob, thumb: await makeThumb(blob), name });
  await saveBlob(blob, name);
  setBusy(null);
  return name;
}

// ---- 文档：Word / Excel / 网页（共用一份分镜数据）----
function shotRows() {
  const p = S.project;
  return shotsOf(p).map((s) => {
    const m = shotMeta(s.key) || {};
    return {
      index: s.index, start: s.start, end: s.end, dur: s.end - s.start,
      tc: `${fmtTC(s.start, p.fps)} – ${fmtTC(s.end, p.fps)}`,
      clock: fmtRange(s.start, s.end),
      shotSize: m.shotSize || '', camera: m.camera || '', lighting: m.lighting || '',
      content: m.content || '', note: m.note || '',
      tags: m.tags || [], favorite: !!m.favorite, thumb: p.thumbs[s.key] || null,
    };
  });
}

function docSubtitle() {
  const p = S.project;
  return `${p.width}×${p.height} · ${p.fps}fps · ${fmtClock(p.duration)} · 共 ${shotsOf(p).length} 个镜头 · 由 ${BRAND.name} 生成`;
}

async function shotsDoc() {
  const on = (k) => !!settings.columns[k];
  const cols = [{ w: 2300, head: '画面' }, { w: 620, head: '镜号', center: true }, { w: 1900, head: '时间码' }];
  if (on('shotSize')) cols.push({ w: 1700, head: '景别构图' });
  if (on('camera')) cols.push({ w: 1700, head: '运镜' });
  if (on('lighting')) cols.push({ w: 1600, head: '灯光' });
  if (on('content')) cols.push({ w: 3400, head: '画面内容' });
  if (on('note')) cols.push({ w: 1700, head: '备注' });
  const rows = shotRows().map((r) => {
    const cells = [
      r.thumb ? { image: r.thumb, imageWidthEmu: 1234448 } : '',
      String(r.index),
      { text: `${r.clock}\n${r.dur.toFixed(1)}s`, mono: true },
    ];
    if (on('shotSize')) cells.push(r.shotSize);
    if (on('camera')) cells.push(r.camera);
    if (on('lighting')) cells.push(r.lighting);
    if (on('content')) cells.push(r.content);
    if (on('note')) cells.push(r.note);
    return cells;
  });
  return buildDocx({
    title: `${stripExt(S.project.name)} · 镜头与画面记录`,
    subtitle: docSubtitle(),
    landscape: true,
    blocks: [{ table: { cols, rows } }],
  });
}

async function filmDoc() {
  const p = S.project;
  const r = p.report || {};
  const blocks = [{ h1: '影片概括' }, { p: r.overview || '（暂无）' }];
  if (r.structure?.length) {
    blocks.push({ h1: '叙事结构与节奏' });
    for (const seg of r.structure) {
      const tc = seg.start != null ? fmtRange(seg.start, seg.end ?? p.duration) : '';
      blocks.push({ h2: [seg.title, tc].filter(Boolean).join('　') }, { p: seg.note || seg.text || '' });
    }
  }
  blocks.push({ h1: '视听风格' }, { p: r.style || '（暂无）' });
  if (r.takeaways?.length) blocks.push({ h1: '可借鉴之处' }, { bullets: r.takeaways });
  if (r.chat?.length) blocks.push({ h1: '继续追问' }, { qa: r.chat });
  return buildDocx({
    title: `${stripExt(p.name)} · 整片分析`,
    subtitle: [docSubtitle(), r.model ? `分析模型：${r.model}` : ''].filter(Boolean).join(' · '),
    blocks,
  });
}

async function shotsSheet() {
  const p = S.project;
  const on = (k) => !!settings.columns[k];
  const head = ['画面', '镜号', '开始', '结束', '时长(秒)'];
  const cols = [{ w: 20 }, { w: 8 }, { w: 15 }, { w: 15 }, { w: 11 }];
  const keys = [];
  for (const [key, label, w] of [['shotSize', '景别构图', 18], ['camera', '运镜', 18], ['lighting', '灯光', 16], ['content', '画面内容', 46], ['note', '备注', 22]]) {
    if (!on(key)) continue;
    keys.push(key);
    head.push(label);
    cols.push({ w });
  }
  // 缩略图按视频宽高比放进第一列；竖屏视频按高度封顶
  const ih = Math.min(110, (170 * p.height) / p.width);
  const iw = (ih * p.width) / p.height;
  const hEmu = Math.round(ih * 9525), wEmu = Math.round(iw * 9525);
  const rowHeight = (row, r) => (r === 0 ? 22 : Math.round(hEmu / 12700) + 6);
  const rows = shotRows();
  const sheets = [{
    name: '分镜脚本', cols,
    rows: [head.map((v) => ({ v, bold: true })), ...rows.map((r, i) => [null, r.index, fmtTC(r.start, p.fps), fmtTC(r.end, p.fps), Math.round(r.dur * 100) / 100, ...keys.map((k) => r[k])])],
    images: rows.map((r, i) => (r.thumb ? { col: 0, row: i + 1, blob: r.thumb, wEmu, hEmu } : null)).filter(Boolean),
    rowHeight,
  }];
  const stills = (await listAssets(p.videoId)).filter((a) => a.kind === 'image');
  if (stills.length) {
    sheets.push({
      name: '静帧记录',
      cols: [{ w: 20 }, { w: 16 }, { w: 10 }, { w: 60 }],
      rows: [
        ['画面', '时间码', '所属镜头', '画面说明'].map((v) => ({ v, bold: true })),
        ...stills.map((a) => {
          const shot = shotAt(a.t ?? 0, p);
          return [null, fmtTC(a.t ?? 0, p.fps), shot ? `Shot ${pad2(shot.index)}` : '', shotMeta(shot?.key)?.content || ''];
        }),
      ],
      images: stills.map((a, i) => (a.blob ? { col: 0, row: i + 1, blob: a.blob, wEmu, hEmu } : null)).filter(Boolean),
      rowHeight,
    });
  }
  if (p.subtitles?.length) {
    sheets.push({
      name: '字幕',
      cols: [{ w: 8 }, { w: 14 }, { w: 14 }, { w: 60 }, { w: 60 }],
      rows: [
        ['序号', '开始', '结束', '原文', '译文'].map((v) => ({ v, bold: true })),
        ...p.subtitles.map((c, i) => [i + 1, c.start.toFixed(2), c.end.toFixed(2), c.text || '', c.text2 || '']),
      ],
    });
  }
  return buildXlsx(sheets);
}

async function storyboardHtml() {
  const p = S.project;
  const cards = [];
  for (const r of shotRows()) {
    const src = r.thumb ? await blobToDataURL(r.thumb) : '';
    const tags = [['景别构图', r.shotSize], ['运镜', r.camera], ['灯光', r.lighting]]
      .filter(([, v]) => v)
      .map(([k, v]) => `<span class="tag"><b>${k}</b>${escapeHTML(v)}</span>`).join('');
    cards.push(`<article class="card">
  <div class="frame">${src ? `<img src="${src}" alt="Shot ${r.index}" loading="lazy">` : ''}<span class="no">Shot ${pad2(r.index)}</span>${r.favorite ? '<span class="fav">★</span>' : ''}</div>
  <div class="tc">${r.tc} · ${r.dur.toFixed(1)}s</div>
  ${tags ? `<div class="tags">${tags}</div>` : ''}
  ${r.content ? `<p>${escapeHTML(r.content).replace(/\n/g, '<br>')}</p>` : ''}
  ${r.note ? `<p class="note">备注：${escapeHTML(r.note)}</p>` : ''}
</article>`);
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHTML(stripExt(p.name))} · 分镜</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; background: #111113; color: #e6e6ea; font: 14px/1.6 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif; }
header { position: sticky; top: 0; z-index: 1; padding: 14px 24px; background: rgba(17, 17, 19, 0.92); backdrop-filter: blur(8px); border-bottom: 1px solid #26262b; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
header h1 { font-size: 16px; margin: 0; }
header .meta { color: #9a9aa3; font-size: 12px; }
header button { margin-left: auto; background: #b2ee55; color: #141a06; border: 0; border-radius: 6px; padding: 6px 12px; font: inherit; font-weight: 600; cursor: pointer; }
main { padding: 20px 24px 60px; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
.card { background: #1c1c1f; border: 1px solid #26262b; border-radius: 10px; overflow: hidden; }
.frame { position: relative; aspect-ratio: 16 / 9; background: #000; }
.frame img { width: 100%; height: 100%; object-fit: contain; display: block; }
.no, .fav { position: absolute; top: 8px; padding: 1px 7px; border-radius: 4px; font: 600 12px/18px "JetBrains Mono", Consolas, monospace; background: rgba(0, 0, 0, 0.62); }
.no { left: 8px; color: #b2ee55; }
.fav { right: 8px; color: #ffd166; }
.tc { padding: 8px 12px 0; font: 12px/1.5 "JetBrains Mono", Consolas, monospace; color: #9a9aa3; }
.tags { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 12px 0; }
.tag { font-size: 12px; background: #242428; border-radius: 4px; padding: 1px 7px; }
.tag b { color: #9a9aa3; font-weight: 500; margin-right: 5px; }
.card p { margin: 6px 12px 12px; white-space: pre-wrap; }
.card p.note { color: #9a9aa3; }
footer { padding: 24px; text-align: center; color: #6f6f78; font-size: 12px; }
@media print { header button { display: none; } body { background: #fff; color: #111; } .card { break-inside: avoid; border-color: #ddd; } .meta, .tc, .tag b, .card p.note { color: #666; } }
</style>
</head>
<body>
<header><h1>${escapeHTML(stripExt(p.name))} · 分镜</h1><span class="meta">${p.width}×${p.height} · ${p.fps}fps · ${fmtClock(p.duration)} · 共 ${cards.length} 个镜头</span><button onclick="print()">打印 / 存为 PDF</button></header>
<main>${cards.join('')}</main>
<footer>made with ${BRAND.name}</footer>
</body>
</html>`;
}

// 字幕 → SRT 文本
export function srtText(cues) {
  const stamp = (t) => {
    const ms = Math.max(0, Math.round(t * 1000));
    return `${pad2(Math.floor(ms / 3600000))}:${pad2(Math.floor(ms / 60000) % 60)}:${pad2(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
  };
  return cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${[c.text, c.text2].filter(Boolean).join('\n')}\n`).join('\n');
}

export async function exportSrt() {
  const p = S.project;
  if (!p) return;
  if (!p.subtitles?.length) return toast('还没有字幕');
  await saveBlob(new Blob(['\ufeff' + srtText(p.subtitles)], { type: 'text/plain;charset=utf-8' }), `${baseName()}.srt`);
}

// 文档导出：film = 整片分析 Word；shots = 镜头与画面记录 Word；sheet = 分镜脚本 Excel；html = 分镜网页
export async function exportDoc(kind) {
  const p = S.project;
  if (!p) return toast('请先导入视频');
  if (kind === 'film' && !p.report) return toast('还没有整片分析结果：先在右侧「整片分析」里生成');
  setBusy('生成文档…', null);
  try {
    let blob, name;
    if (kind === 'film') {
      blob = await filmDoc();
      name = `${baseName()}_整片分析.docx`;
    } else if (kind === 'shots') {
      blob = await shotsDoc();
      name = `${baseName()}_镜头与画面记录.docx`;
    } else if (kind === 'sheet') {
      blob = await shotsSheet();
      name = `${baseName()}_分镜脚本.xlsx`;
    } else {
      blob = new Blob([await storyboardHtml()], { type: 'text/html;charset=utf-8' });
      name = `${baseName()}_分镜.html`;
    }
    await saveBlob(blob, name);
  } catch (err) {
    console.error(err);
    toast('导出失败：' + err.message, 'err', 5000);
  } finally {
    setBusy(null);
  }
}

// 批量导出片段为视频（素材栏「导出」、右键「导出此片段」）
export async function exportClips(clips) {
  const p = S.project;
  if (!p) return;
  const list = (clips || []).filter(Boolean);
  if (!list.length) return toast('请先选择要导出的片段');
  player.pause();
  const files = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    try {
      const { blob, ext } = await exportClipMp4({
        start: c.start, end: c.end,
        onProgress: (r, text) => setBusy(`导出片段 ${i + 1}/${list.length}${text ? ' · ' + text : ''}`, r),
      });
      files.push({ blob, name: `${baseName()}_${safeName(c.label || 'clip')}_${clipName(c.start, c.end)}.${ext}` });
    } catch (err) {
      console.warn('片段导出失败', err);
      toast(`片段「${c.label || ''}」导出失败：${err.message}`, 'err', 5000);
    }
  }
  setBusy(null);
  if (files.length) await saveMany(files);
}

// ---- 导出对话框（Ctrl+E）----
export function openExportDialog() {
  const p = S.project;
  if (!p) return toast('请先导入视频');
  player.pause();
  const hasSel = p.inPoint != null && p.outPoint != null && p.outPoint > p.inPoint;
  const shot = shotAt(S.t, p) || { index: 1, start: 0, end: p.duration };
  const state = { scope: hasSel ? 'sel' : 'shot', pick: new Set(['mp4']), resolution: String(settings.export.resolution ?? 'source') };
  const job = { ctl: null, cancelled: false };
  const rangeOf = (scope) => (scope === 'sel' ? [p.inPoint, p.outPoint] : scope === 'shot' ? [shot.start, shot.end] : [0, p.duration]);

  const preview = el('img', { alt: '' });
  const info = el('div', { class: 'mono small ex-range' });
  const metas = { mp4: el('span', { class: 'ei-meta' }), gif: el('span', { class: 'ei-meta' }), mp3: el('span', { class: 'ei-meta' }) };
  const resSel = el('select', {
    'aria-label': '导出分辨率',
    onclick: (e) => e.stopPropagation(),
    onchange: () => {
      state.resolution = resSel.value;
      saveSettings({ export: { resolution: resSel.value } });
      sync();
    },
  }, ...[['source', '原尺寸'], ['1080', '1080p'], ['720', '720p']].map(([v, label]) => el('option', { value: v, text: label })));
  resSel.value = state.resolution;

  const item = (key, ic, name, metaNode, extra) => {
    const chk = el('input', { type: 'checkbox' });
    chk.checked = state.pick.has(key);
    const node = el('label', { class: 'export-item' + (chk.checked ? ' sel' : '') },
      chk, icon(ic),
      el('div', { class: 'grow' }, el('div', { class: 'ei-head' }, el('span', { class: 'ei-name', text: name }), extra || null), metaNode));
    chk.addEventListener('change', () => {
      if (chk.checked) state.pick.add(key);
      else state.pick.delete(key);
      node.classList.toggle('sel', chk.checked);
      syncBtn();
    });
    return node;
  };

  const dirLabel = el('span', { class: 'dim small ex-dir' });
  const syncDir = async () => {
    const d = await savedDir();
    dirLabel.textContent = d ? `文件夹「${d.name}」（未授权时自动改为下载）` : '浏览器下载';
  };
  syncDir();
  bus.on('exportDir', syncDir);

  const bar = el('div', { class: 'bar' });
  const liveText = el('span', { class: 'dim small' });
  const live = el('div', { class: 'detect-live' }, el('div', { class: 'progress' }, bar), liveText);
  live.hidden = true;

  const goBtn = el('button', { type: 'button', class: 'primary-btn', text: '导出' });
  const closeBtn = el('button', { type: 'button', class: 'btn-line', text: '取消' });
  const m = modal({
    title: '导出',
    body: [
      el('div', { class: 'ex-top' },
        el('div', { class: 'ex-thumb' }, preview),
        el('div', { class: 'grow' },
          info,
          segControl([['sel', hasSel ? '选区' : '选区（先按 I / O 标记）', !hasSel], ['shot', '当前镜头'], ['all', '整段']],
            state.scope, (k) => { state.scope = k; sync(); }, 'wide ex-seg'))),
      el('div', { class: 'fld-head', style: 'margin:14px 0 6px' }, el('span', { text: '导出内容' }), el('span', { class: 'dim small', text: '可多选' })),
      el('div', { class: 'export-list' },
        item('mp4', 'film', 'MP4 视频', metas.mp4, resSel),
        item('gif', 'board', 'GIF 动图', metas.gif),
        item('mp3', 'audio', 'MP3 音频', metas.mp3),
        item('jpg', 'camera', '当前帧 JPG', el('span', { class: 'ei-meta', text: `${p.width}×${p.height} · ${fmtTC(S.t, p.fps)} · 不随范围变化` })),
        item('collage', 'image', '分镜拼图 JPG', el('span', { class: 'ei-meta', text: `全片 ${shotsOf(p).length} 个镜头` }))),
      el('div', { class: 'ex-save' },
        el('span', { class: 'dim small', text: '保存到' }), dirLabel,
        canPickDir() ? el('button', { type: 'button', class: 'mini-btn', text: '更改…', onclick: async () => { await pickExportDir(); syncDir(); } }) : null),
      live,
    ],
    foot: [closeBtn, goBtn],
    onClose: () => {
      job.cancelled = true;
      job.ctl?.abort();
      bus.off('exportDir', syncDir);
    },
  });

  let seq = 0;
  const sync = () => {
    const [a, b] = rangeOf(state.scope);
    const dur = b - a;
    info.textContent = `${fmtTC(a, p.fps)} – ${fmtTC(b, p.fps)} · ${fmtDur(dur)}`;
    const [w, h] = outSize(state.resolution);
    metas.mp4.textContent = `H.264 + AAC · ${w}×${h}`;
    metas.gif.textContent = `480px 宽 · 10fps · ${Math.min(200, Math.max(2, Math.round(dur * 10)))} 帧`;
    metas.mp3.textContent = `192kbps · 仅声音`;
    const my = ++seq;
    player.grabCanvas(a + Math.min(0.05, dur / 2), 128)
      .then((c) => { if (my === seq && c) preview.src = c.toDataURL('image/jpeg', 0.7); })
      .catch(() => {});
  };
  const setLive = (ratio, text) => {
    live.hidden = false;
    bar.style.width = ratio == null ? '100%' : Math.round(ratio * 100) + '%';
    bar.parentElement.classList.toggle('indeterminate', ratio == null);
    if (text) liveText.textContent = text;
  };
  const syncBtn = () => {
    goBtn.textContent = state.pick.size ? `导出 ${state.pick.size} 项` : '导出';
    goBtn.disabled = !state.pick.size || !!job.ctl;
  };

  closeBtn.addEventListener('click', () => { if (job.ctl) job.ctl.abort(); else m.close(); });
  goBtn.addEventListener('click', async () => {
    if (!state.pick.size || job.ctl) return;
    const ctl = new AbortController();
    job.ctl = ctl;
    job.cancelled = false;
    const perm = authorizeDir();          // 趁用户手势还有效，先把导出目录的授权要下来
    const [a, b] = rangeOf(state.scope);
    goBtn.disabled = true;
    closeBtn.textContent = '取消导出';
    const progress = (ratio, text) => setLive(ratio, text);
    const files = [];
    const base = `${baseName()}_${clipName(a, b)}`;
    try {
      for (const key of state.pick) {
        if (ctl.signal.aborted) throw abortErr();
        if (key === 'mp4') {
          const r = await exportClipMp4({ start: a, end: b, onProgress: progress, signal: ctl.signal });
          files.push({ blob: r.blob, name: `${base}.${r.ext}` });
        } else if (key === 'gif') {
          const r = await exportClipGif({ start: a, end: b, onProgress: progress, cancelled: () => ctl.signal.aborted });
          files.push({ blob: r.blob, name: `${base}.gif` });
        } else if (key === 'mp3') {
          const r = await exportClipMp3({ start: a, end: b, onProgress: progress });
          files.push({ blob: r.blob, name: `${base}.mp3` });
        } else if (key === 'jpg') {
          files.push({ blob: await frameAt(S.t), name: `${baseName()}_frame_${tcName(S.t)}.jpg` });
        } else if (key === 'collage') {
          setLive(null, '生成分镜拼图…');
          const r = await makeCollage({ silent: true });
          if (r) files.push(r);
        }
      }
      setLive(null, '保存…');
      await perm;
      await saveMany(files);
      setLive(1, files.length ? `完成 · ${files.length} 个文件` : '没有可导出的内容');
      setTimeout(() => { if (job.ctl === ctl) m.close(); }, 600);
    } catch (err) {
      if (err.name === 'AbortError') setLive(0, '已取消导出');
      else {
        console.warn(err);
        setLive(0, '导出失败');
        toast('导出失败：' + err.message, 'err', 5000);
      }
    } finally {
      job.ctl = null;
      closeBtn.textContent = '取消';
      syncBtn();
    }
  });
  sync();
  syncBtn();
}

// ---- 接线 ----
bus.on('openExport', () => openExportDialog());
bus.on('exportDoc', (kind) => exportDoc(kind));
bus.on('exportClips', (clips) => exportClips(clips));
bus.on('exportMp3', () => exportMp3Now());
bus.on('makeContactSheet', (ids) => makeContactSheet({ ids }));
bus.on('makeCollage', () => makeCollage());
bus.on('exportSrt', () => exportSrt());
