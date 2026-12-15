// 工程保存位置：导入视频时选择存哪里（1:1 复刻原站交互）。
// 「当前浏览器」= 照常存 IndexedDB；「创建本地工程备份」= 额外选一个位置保存 .cutgo 文件留作建档，
// 之后每次工程保存都会尝试同步更新这份备份。纯前端功能，无后端也能用。
import { bus } from './bus.js';
import { el } from './util.js';
import { modal } from './ui.js';
import { t } from './i18n.js';

export const canBackup = () => typeof window !== 'undefined' && 'showSaveFilePicker' in window;

async function storageGB() {
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota) return (est.quota / 1024 ** 3).toFixed(1);
  } catch { /* ignore */ }
  return null;
}

/**
 * 弹出「工程保存位置」对话框。
 * 返回 'browser' | 'cancel' | { choice: 'backup', handle }
 */
export function askProjectLocation(fileName) {
  return new Promise((resolve) => {
    let choice = 'browser';          // 默认当前浏览器
    let decided = false;

    const optBrowser = el('div', { class: 'save-opt on', role: 'radio', 'aria-checked': 'true', tabindex: '0' },
      el('span', { class: 'save-dot' }),
      el('div', { class: 'save-opt-body' },
        el('div', { class: 'save-opt-head' },
          el('b', { text: t('当前浏览器') }),
          el('span', { class: 'save-tag', text: t('默认') })),
        el('div', { class: 'save-opt-desc' }, t('在这台电脑的当前浏览器继续拉片。')),
        el('div', { class: 'save-opt-desc quota', text: t('浏览器预计可用约 … GB') })));
    const optBackup = el('div', { class: 'save-opt', role: 'radio', 'aria-checked': 'false', tabindex: '0' },
      el('span', { class: 'save-dot' }),
      el('div', { class: 'save-opt-body' },
        el('div', { class: 'save-opt-head' }, el('b', { text: t('创建本地工程备份') })),
        el('div', { class: 'save-opt-desc' },
          canBackup()
            ? t('选一个位置保存 .cutgo 文件，留作建档备份。之后每次保存工程都会同步更新这份备份。')
            : t('选一个位置保存 .cutgo 文件，留作建档备份。（当前浏览器不支持，已自动改存当前浏览器）'))));

    const pick = (which) => {
      choice = which;
      optBrowser.classList.toggle('on', which === 'browser');
      optBackup.classList.toggle('on', which === 'backup');
      optBrowser.setAttribute('aria-checked', String(which === 'browser'));
      optBackup.setAttribute('aria-checked', String(which === 'backup'));
    };
    optBrowser.addEventListener('click', () => pick('browser'));
    optBackup.addEventListener('click', () => { if (canBackup()) pick('backup'); });
    optBrowser.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick('browser'); } });
    optBackup.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (canBackup()) pick('backup'); } });
    if (!canBackup()) { optBackup.classList.add('disabled'); optBackup.setAttribute('aria-disabled', 'true'); }

    storageGB().then((gb) => {
      const node = optBrowser.querySelector('.quota');
      if (node) node.textContent = gb ? t('浏览器预计可用约') + ` ${gb} GB` : t('浏览器预计可用约 … GB');
    });

    const m = modal({
      title: t('工程保存位置'),
      body: el('div', { class: 'save-dialog' },
        el('p', { class: 'save-file', text: fileName }),
        optBrowser, optBackup,
        el('p', { class: 'hint', style: 'margin-top:12px' },
          t('创建后，切点、标记和分镜会自动保存到当前浏览器。'))),
      closable: false,
      foot: [
        el('button', { type: 'button', class: 'btn-line', text: t('取消导入'), onclick: () => { decided = true; resolve('cancel'); m.close(); } }),
        el('button', {
          type: 'button', class: 'primary-btn', text: t('创建工程'), onclick: () => {
            decided = true;
            if (choice === 'backup') {
              const base = fileName.replace(/\.[^.]+$/, '');
              window.showSaveFilePicker({
                suggestedName: base + '.cutgo',
                types: [{ description: t('拆片工程备份'), accept: { 'application/json': ['.cutgo'] } }],
              }).then((handle) => { resolve({ choice: 'backup', handle }); m.close(); })
                .catch(() => { resolve('browser'); m.close(); });   // 取消保存框 → 仍存当前浏览器
            } else {
              resolve('browser');
              m.close();
            }
          },
        }),
      ],
      onClose: () => { if (!decided) resolve('cancel'); },
    });
  });
}

const backupHandles = new Map();     // videoId → FileSystemFileHandle
const lastBackupWrite = new Map();   // videoId → ts

/** 记住某工程的备份位置（导入时调用） */
export function rememberBackupHandle(videoId, handle) {
  backupHandles.set(videoId, handle);
}

/** 把工程写成 .cutgo 备份文件（带 10 秒节流；权限过期/失败都静默跳过，不打扰拉片） */
export async function syncProjectBackup(p, force = false) {
  if (!p || p.volatile) return;
  const handle = backupHandles.get(p.videoId);
  if (!handle) return;
  const now = Date.now();
  const last = lastBackupWrite.get(p.videoId) || 0;
  if (!force && now - last < 10000) return;          // 节流：拖动进度条时别每次都写盘
  lastBackupWrite.set(p.videoId, now);
  try {
    if (handle.queryPermission && await handle.queryPermission({ mode: 'readwrite' }) !== 'granted') return;
    const { serialize } = await import('./project.js');
    const data = {
      app: 'chaipian-studio', type: 'project-backup', version: 1, savedAt: new Date().toISOString(),
      video: { name: p.name, size: p.blob?.size || null, fingerprint: p.fingerprint || null,
               duration: p.duration, width: p.width, height: p.height, fps: p.fps },
      state: serialize(p),
    };
    const w = await handle.createWritable();
    await w.write(JSON.stringify(data, null, 2));
    await w.close();
  } catch { /* 静默：备份失败不影响拉片 */ }
}

// ---- 导入 .cutgo 工程备份（恢复）----
const PENDING_KEY = (fp) => 'pending-backup:' + fp;

/** 拖入/选择 .cutgo 文件：匹配本地视频则立即恢复并打开；否则记住，等视频导入时自动恢复 */
export async function importBackupFile(file, { openVideo, toast } = {}) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    toast('这不是有效的工程备份文件（需要 .cutgo / JSON）', 'err');
    return false;
  }
  if (data?.type !== 'project-backup' || !data.state) {
    toast('这不是本站导出的工程备份', 'err');
    return false;
  }
  const fp = data.video?.fingerprint || '';
  const { library, openVideo: open } = await import('./session.js');
  const video = library.videos.find((v) => v.fingerprint === fp)
    || (data.video?.name && library.videos.find((v) => v.name === data.video.name && v.size === data.video.size));
  if (video) {
    const p = await open(video.id);
    if (!p) return false;
    const fresh = data.savedAt && p.updatedAt && data.savedAt > new Date(p.updatedAt).toISOString();
    const apply = fresh || !p.updatedAt || await confirmDialog({
      title: '应用备份',
      message: `本地工程比备份新。确定用备份文件「${file.name}」里的进度覆盖当前工程吗？`,
      okText: '用备份覆盖',
    });
    if (apply) {
      Object.assign(p, {
        cuts: data.state.cuts || [], markers: data.state.markers || [],
        inPoint: data.state.inPoint ?? null, outPoint: data.state.outPoint ?? null,
        shotMeta: data.state.shotMeta || {}, subtitles: data.state.subtitles || [],
        report: data.state.report || null, canvas: data.state.canvas || { items: [] },
        audioReport: data.state.audioReport || null, audioMarks: data.state.audioMarks || [],
        detect: data.state.detect || null, fps: data.state.fps || p.fps,
        updatedAt: Date.now(),
      });
      const { saveProject, touch } = await import('./project.js');
      await saveProject(p);
      bus.emit('change:cuts'); bus.emit('change:markers'); bus.emit('change:subtitles');
      bus.emit('change:report'); bus.emit('change:audioReport');
      touch();
    }
    toast(`已恢复「${p.name}」的工程备份`, 'ok');
    return true;
  }
  // 本地库里没有对应视频：记住备份，等视频导入时自动恢复
  if (!fp) { toast('备份里没有视频指纹，无法关联视频', 'err'); return false; }
  const { db } = await import('./db.js');
  await db.put('kv', { key: PENDING_KEY(fp), state: data.state, savedAt: data.savedAt, video: data.video });
  toast(`备份已记住。导入「${data.video?.name || '对应的视频'}」后会自动恢复这份进度`, 'ok', 6000);
  return true;
}

/** 导入视频后：若存在按指纹记住的待恢复备份，就应用到这个新工程 */
export async function applyPendingBackup(p) {
  if (!p?.fingerprint) return false;
  try {
    const { db } = await import('./db.js');
    const rec = await db.get('kv', PENDING_KEY(p.fingerprint));
    if (!rec?.state) return false;
    Object.assign(p, {
      cuts: rec.state.cuts || [], markers: rec.state.markers || [],
      inPoint: rec.state.inPoint ?? null, outPoint: rec.state.outPoint ?? null,
      shotMeta: rec.state.shotMeta || {}, subtitles: rec.state.subtitles || [],
      report: rec.state.report || null, canvas: rec.state.canvas || { items: [] },
      audioReport: rec.state.audioReport || null, audioMarks: rec.state.audioMarks || [],
      detect: rec.state.detect || null, fps: rec.state.fps || p.fps,
      updatedAt: Date.now(),
    });
    await db.delete('kv', PENDING_KEY(p.fingerprint));
    const { saveProject, touch } = await import('./project.js');
    await saveProject(p);
    bus.emit('change:cuts'); bus.emit('change:markers'); bus.emit('change:subtitles');
    bus.emit('change:report'); bus.emit('change:audioReport');
    touch();
    return true;
  } catch {
    return false;
  }
}
