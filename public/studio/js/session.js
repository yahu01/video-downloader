// 会话：导入 / 打开 / 关闭工程，本地库（视频、工程、素材）读写
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { db } from './db.js';
import { createProject, saveProject, shotsOf, rememberLast } from './project.js';
import * as player from './player.js';
import { decodeFull, buildPeaks } from './audio.js';
import { FPS_PRESETS } from './config.js';
import { detectFps as probeFps } from './detect.js';
import { $, uid, fmtBytes, canvasToBlob, nextTick } from './util.js';
import { toast, setBusy } from './ui.js';

// 本地库索引（不含 blob）
export const library = { videos: [], projects: [] };
let loadToken = 0;

const fingerprintOf = (file) => `${file.name}|${file.size}|${file.lastModified || 0}`;

export async function refreshLibrary() {
  const [videos, projects] = await Promise.all([db.all('videos'), db.all('projects')]);
  library.videos = videos.map((v) => ({ id: v.id, name: v.name, size: v.size, duration: v.duration, width: v.width, height: v.height, addedAt: v.addedAt, lastOpened: v.lastOpened, fingerprint: v.fingerprint }));
  library.projects = projects.map((p) => ({ id: p.id, videoId: p.videoId, name: p.name, duration: p.duration, shotCount: p.shotCount, updatedAt: p.updatedAt }));
  const usage = $('lib-usage');
  if (usage) usage.textContent = fmtBytes(videos.reduce((n, v) => n + (v.size || 0), 0));
  bus.emit('library');
}

// 把视频变成当前工程：载入播放器、探测帧率、后台生成波形 / 缩略图
export async function activate(p) {
  if (S.project) saveProject(S.project);
  player.unload();
  const token = ++loadToken;
  set({ project: p, t: 0, shotKey: null, playing: false, subsSel: null, speed: 1 });
  let duration;
  try {
    duration = await player.load(p.blob);
  } catch (err) {
    set({ project: null });
    toast(err.message || '视频载入失败', 'err', 5000);
    bus.emit('projectReady', null);
    return false;
  }
  Object.assign(p, { duration, width: player.video.videoWidth, height: player.video.videoHeight });
  bus.emit('projectReady', p);
  backgroundAudio(p, token);
  return true;
}

let stripToken = 0;
// 帧率确定之后再生成胶片缩略图（和帧率探测共用一条取帧队列）
async function finishLoad(p) {
  const token = ++stripToken;
  const alive = () => token === stripToken && S.project === p;
  const ok = await player.buildStrip(p, { onProgress: (r) => { if (alive()) setBusy('生成时间线缩略图', r); } });
  if (!ok) return;
  setBusy(null);
  await player.ensureShotThumbs(p, shotsOf(p));
  saveProject(p);
}

async function backgroundAudio(p, token) {
  const alive = () => token === loadToken && S.project === p;
  decodeFull(p.blob)
    .then((buffer) => {
      if (!alive()) return;
      p.peaks = buildPeaks(buffer);
      bus.emit('peaks');
    })
    .catch((err) => {
      console.warn('音轨解码失败', err);
      bus.emit('peaks');
    });
  await nextTick();
  try {
    const poster = await player.grabCanvas(Math.min(0.4, p.duration / 2), 480);
    if (alive() && poster) p.poster = await canvasToBlob(poster, 'image/jpeg', 0.8);
  } catch { /* 封面失败不影响使用 */ }
}

// 帧率：先用容器里的采样间隔，不行再用跳转法实测，最后才用设置里的默认值
async function detectFps(p) {
  if (!settings.fpsAuto) return settings.fps;
  const { fps } = await probeFps(p, () => player.detectFPSBySeeking(FPS_PRESETS));
  return fps || settings.fps;
}

async function restoreState(p) {
  const list = (await db.all('projects')).filter((r) => r.videoId === p.videoId).sort((x, y) => y.updatedAt - x.updatedAt);
  const rec = list[0];
  if (!rec) {
    p.fps = await detectFps(p);
  } else {
    const st = rec.state || {};
    Object.assign(p, {
      id: rec.id,
      fps: st.fps || settings.fps,
      cuts: st.cuts || [],
      markers: st.markers || [],
      inPoint: st.inPoint ?? null,
      outPoint: st.outPoint ?? null,
      shotMeta: st.shotMeta || {},
      subtitles: st.subtitles || [],
      report: st.report || null,
      canvas: st.canvas || { items: [] },
      audioReport: st.audioReport || null,
      audioMarks: st.audioMarks || [],
      detect: st.detect || null,
      thumbs: rec.thumbs || {},
      poster: rec.poster || p.poster,
      updatedAt: rec.updatedAt,
    });
    toast(`已恢复「${p.name}」的拉片进度`);
  }
  bus.emit('change:cuts');
  bus.emit('change:markers');
  bus.emit('change:inout');
  bus.emit('change:subtitles');
  bus.emit('change:audioReport');
  // 记住当前工程；恢复旧工程时 id 已换成旧记录的 id
  rememberLast(p.id);
  return !!rec;
}

// 导入本地文件。同一个文件（名称 + 大小 + 修改时间）再次导入时复用已有工程
export async function importVideo(file, { quiet = false } = {}) {
  if (!file) return null;
  const fingerprint = fingerprintOf(file);
  const known = library.videos.find((v) => v.fingerprint === fingerprint);
  const videoId = known ? known.id : uid('v');
  const p = createProject({ videoId, name: file.name, blob: file });
  p.fingerprint = fingerprint;
  setBusy('载入视频…');
  const ok = await activate(p);
  if (!ok) {
    setBusy(null);
    return null;
  }
  // 新工程：问一下存哪里（1:1 复刻原站）。重新导入已知视频 / 自动化导入不问
  if (!quiet && !known) {
    const { askProjectLocation, rememberBackupHandle, syncProjectBackup } = await import('./project-location.js');
    const picked = await askProjectLocation(file.name);
    if (picked === 'cancel') {
      loadToken++;
      stripToken++;
      player.unload();
      set({ project: null, t: 0, shotKey: null, playing: false, subsSel: null });
      setBusy(null);
      rememberLast(null);
      return null;
    }
    if (picked.choice === 'backup') {
      rememberBackupHandle(videoId, picked.handle);
      db.put('kv', { key: 'backup-handle:' + videoId, handle: picked.handle, name: picked.handle.name }).catch(() => {});
    }
  }
  try {
    const old = known ? await db.get('videos', videoId) : null;
    await db.put('videos', {
      id: videoId, name: file.name, size: file.size, fingerprint, duration: p.duration,
      width: p.width, height: p.height, addedAt: old?.addedAt || Date.now(), lastOpened: Date.now(), blob: file,
    });
  } catch (err) {
    console.warn('写入本地库失败', err);
    p.volatile = true;
    toast(err?.name === 'QuotaExceededError' ? '浏览器存储空间不足：本次没有写入本地库，刷新后需重新导入' : '本地库写入失败，本次进度不会保留', 'err', 6000);
  }
  await refreshLibrary();
  const restored = await restoreState(p);
  if (!restored) {
    const { applyPendingBackup } = await import('./project-location.js');
    if (await applyPendingBackup(p)) {
      setBusy(null);
      finishLoad(p);
      return p;
    }
  }
  if (!restored && !quiet) setStatus('已导入 ' + file.name);
  setBusy(null);
  saveProject(p);
  finishLoad(p);
  return p;
}

function setStatus(text) {
  bus.emit('status', text);
}

// 从本地库打开
export async function openVideo(videoId) {
  const rec = await db.get('videos', videoId);
  if (!rec || !rec.blob) {
    toast('本地库里已经没有这个视频，请重新导入', 'err');
    return null;
  }
  const p = createProject({ videoId, name: rec.name, blob: rec.blob });
  p.fingerprint = rec.fingerprint;
  setBusy('载入视频…');
  const ok = await activate(p);
  if (!ok) {
    setBusy(null);
    return null;
  }
  await restoreState(p);
  setBusy(null);
  db.put('videos', { ...rec, lastOpened: Date.now(), duration: p.duration }).then(refreshLibrary).catch(() => {});
  finishLoad(p);
  return p;
}

export async function closeProject() {
  if (S.project) saveProject(S.project);
  loadToken++;
  stripToken++;
  player.unload();
  set({ project: null, t: 0, shotKey: null, playing: false, subsSel: null });
  setBusy(null);
  rememberLast(null);
  bus.emit('projectReady', null);
}

// 启动时恢复上次的工程；记录失效时退回到最近更新的那个
export async function restoreSession() {
  if (!settings.autoRestore) return null;
  let lastId = null;
  try { lastId = localStorage.getItem('studio.last'); } catch { /* ignore */ }
  const all = await db.all('projects');
  const rec = all.find((r) => r.id === lastId) || [...all].sort((x, y) => y.updatedAt - x.updatedAt)[0];
  if (!rec) return null;
  return openVideo(rec.videoId);
}

// 删除视频及其工程、素材
export async function deleteVideo(videoId) {
  const projects = (await db.all('projects')).filter((p) => p.videoId === videoId);
  const assets = await db.all('assets');
  await db.del('videos', videoId);
  if (projects.length) await db.del('projects', ...projects.map((p) => p.id));
  const assetIds = assets.filter((a) => a.videoId === videoId).map((a) => a.id);
  if (assetIds.length) await db.del('assets', ...assetIds);
  await refreshLibrary();
  bus.emit('assets');
  if (S.project?.videoId === videoId) await closeProject();
}

// ---- 素材（静帧 / 片段 / 拼图 / 长图）----
export async function listAssets(videoId) {
  return (await db.where('assets', 'videoId', videoId)).sort((a, b) => a.addedAt - b.addedAt);
}

export async function addAsset(asset) {
  const record = { id: uid('a'), favorite: false, addedAt: Date.now(), ...asset };
  await db.put('assets', record);
  bus.emit('assets');
  return record;
}

export async function updateAsset(id, patch) {
  const rec = await db.get('assets', id);
  if (!rec) return;
  Object.assign(rec, patch);
  await db.put('assets', rec);
  bus.emit('assets');
}

export async function removeAssets(ids) {
  if (!ids.length) return;
  await db.del('assets', ...ids);
  bus.emit('assets');
}
