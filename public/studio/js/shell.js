// 外壳：顶栏、左右 / 下方标签页、可拖拽分隔条、走带按钮、时间码、拖入导入
import { S, set, bus } from './bus.js';
import { settings, saveSettings } from './settings.js';
import { BRAND } from './config.js';
import { $, $$, clamp, fmtTC, uid } from './util.js';
import { db } from './db.js';
import * as player from './player.js';
import { importVideo, refreshLibrary } from './session.js';
import { auth, initAuth, openLogin, openAccount, creditText } from './studio-auth.js';
import { t } from './i18n.js';
import { acts } from './actions.js';
import { toast, setBusy } from './ui.js';

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)$/i;
const isVideo = (f) => f.type.startsWith('video/') || VIDEO_EXT.test(f.name);

export function applyLayout() {
  const ws = $('view-workspace');
  ws.style.setProperty('--left-w', settings.layout.left + 'px');
  ws.style.setProperty('--right-w', settings.layout.right + 'px');
  ws.style.setProperty('--deck-h', settings.layout.deck * 100 + '%');
}

function bindTabs(attr, stateKey, apply) {
  const btns = $$(`[${attr}]`);
  for (const btn of btns) btn.addEventListener('click', () => set({ [stateKey]: btn.getAttribute(attr) }));
  bus.on('change:' + stateKey, (value) => {
    for (const btn of btns) btn.classList.toggle('on', btn.getAttribute(attr) === value);
    apply?.(value);
  });
}

function showOnly(pairs, value) {
  for (const [id, key] of pairs) $(id).hidden = key !== value;
}

// 可拖拽分隔条；双击恢复默认
function initSplit(handle, { axis, get, set: apply, min, max, reset }) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = axis === 'x' ? e.clientX : e.clientY;
    const base = get();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('active');
    const move = (ev) => apply(clamp(base + (axis === 'x' ? ev.clientX : ev.clientY) - start, min, max));
    const up = () => {
      handle.classList.remove('active');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      saveSettings({ layout: { ...settings.layout } });
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('dblclick', () => {
    apply(reset);
    saveSettings({ layout: { ...settings.layout } });
  });
}

function updateTc() {
  const p = S.project;
  const fps = p?.fps || settings.fps;
  $('tc-cur').textContent = fmtTC(S.t, fps);
  $('tc-total').textContent = ' / ' + fmtTC(p?.duration || 0, fps);
}

async function importFiles(files) {
  // .cutgo 工程备份：交给恢复流程
  const cutgo = files.find((f) => /\.cutgo$/i.test(f.name));
  if (cutgo) {
    const { importBackupFile } = await import('./project-location.js');
    const { openVideo } = await import('./session.js');
    const { toast } = await import('./ui.js');
    await importBackupFile(cutgo, { openVideo, toast });
    const rest = files.filter((f) => f !== cutgo && isVideo(f));
    if (rest.length) await importVideo(rest[0]);
    return;
  }
  const list = files.filter(isVideo);
  if (!list.length) {
    if (files.length) toast('请拖入视频或 .cutgo 工程文件', 'err');
    return;
  }
  await importVideo(list[0]);
  for (const extra of list.slice(1)) {
    // 其余文件只放进本地库，不打断当前工程
    try {
      await db.put('videos', {
        id: uid('v'), name: extra.name, size: extra.size, fingerprint: `${extra.name}|${extra.size}|${extra.lastModified || 0}`,
        addedAt: Date.now(), lastOpened: 0, blob: extra,
      });
    } catch (err) {
      console.warn(err);
    }
  }
  refreshLibrary();
}

export function initShell() {
  document.title = `${BRAND.name}｜网页版 · 专业拉片台`;
  $('bn-brand').innerHTML = `<b>${BRAND.wordmark}</b><span>Studio</span>`;
  $('bn-brand').title = BRAND.name;

  applyLayout();
  bindTabs('data-ltab', 'leftTab', (v) => showOnly([['pane-assets', 'assets'], ['pane-scopes', 'scopes']], v));
  bindTabs('data-rtab', 'rightTab', (v) => showOnly([['pane-ai', 'ai'], ['pane-subs', 'subs']], v));
  bindTabs('data-aimode', 'aiMode', (v) => showOnly([['ai-shot', 'shot'], ['ai-film', 'film']], v));
  bindTabs('data-dtab', 'deck', (v) => {
    showOnly([['tl-wrap', 'timeline'], ['table-wrap', 'table'], ['board-wrap', 'board']], v);
    showOnly([['deck-tools-timeline', 'timeline'], ['deck-tools-table', 'table'], ['deck-tools-board', 'board']], v);
  });
  bindTabs('data-view', 'view', (v) => {
    showOnly([['view-workspace', 'workspace'], ['view-audio', 'audio'], ['view-canvas', 'canvas']], v);
    if (v !== 'workspace') player.pause();
    bus.emit('view', v);
  });

  const ws = $('view-workspace');
  initSplit($('split-left'), {
    axis: 'x', min: 200, max: 520, reset: 280,
    get: () => settings.layout.left,
    set: (v) => { settings.layout.left = Math.round(v); applyLayout(); },
  });
  initSplit($('split-right'), {
    axis: 'x', min: 220, max: 560, reset: 300,
    get: () => window.innerWidth - settings.layout.right,
    set: (v) => { settings.layout.right = Math.round(clamp(window.innerWidth - v, 220, 560)); applyLayout(); },
  });
  initSplit($('split-deck'), {
    axis: 'y', min: 0.15, max: 0.8, reset: 0.4,
    get: () => window.innerHeight - settings.layout.deck * window.innerHeight,
    set: (v) => { settings.layout.deck = Math.round(clamp((window.innerHeight - v) / window.innerHeight, 0.15, 0.8) * 100) / 100; applyLayout(); },
  });

  // 走带按钮
  for (const btn of $$('[data-act]')) {
    btn.addEventListener('click', () => acts[btn.dataset.act]?.(btn));
  }
  bus.on('change:play', () => {
    $('btn-play').querySelector('use').setAttribute('href', S.playing ? '#i-pause' : '#i-play');
    $('btn-play').classList.toggle('on', S.playing);
    $('speed-val').textContent = S.speed.toFixed(1) + 'x';
  });
  bus.on('change:time', updateTc);
  bus.on('change:loop', (loop) => acts.syncAids?.());
  bus.on('status', (text) => { $('status-text').textContent = text; });

  const EMPTY_TITLE = '网页版 · 面向本地视频的专业拉片台';
  bus.on('projectReady', (p) => {
    $('stage-empty').hidden = !!p;
    $('mon-import').hidden = !p;
    $('stage-osd').hidden = !p;
    $('btn-detect').disabled = !p;
    $('mon-title').textContent = p ? `${p.name} · ${p.width}×${p.height} · ${p.fps}fps` : EMPTY_TITLE;
    $('mon-title').title = p ? `${p.name}\n${p.duration.toFixed(2)} 秒 · ${p.width}×${p.height} · ${p.fps} fps${p.volatile ? '\n未写入本地库，刷新后需重新导入' : ''}` : '';
    document.title = p ? `${p.name} — ${BRAND.name}` : `${BRAND.name}｜网页版 · 专业拉片台`;
    updateTc();
  });

  // 导入
  const pick = () => $('file-input').click();
  $('bn-import').addEventListener('click', pick);
  $('btn-empty-import').addEventListener('click', pick);
  $('mon-import').addEventListener('click', pick);
  $('file-input').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    await importFiles(files);
  });
  $('btn-demo').addEventListener('click', async () => {
    setBusy('载入示例项目…');
    try {
      const res = await fetch('./demo/demo.mp4');
      if (!res.ok) throw new Error('示例文件不存在');
      const blob = await res.blob();
      await importVideo(new File([blob], '示例广告.mp4', { type: 'video/mp4', lastModified: 1 }), { quiet: true });
      if (S.project) bus.emit('status', '已打开示例项目');
    } catch (err) {
      toast('示例项目加载失败：' + err.message, 'err');
    }
    setBusy(null);
  });

  // 拖入导入
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    dragDepth++;
    $('drag-mask').hidden = false;
  });
  window.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) { dragDepth = 0; $('drag-mask').hidden = true; }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('drag-mask').hidden = true;
    if (e.dataTransfer?.files?.length) await importFiles([...e.dataTransfer.files]);
  });

  // 顶栏
  $('bn-settings').addEventListener('click', () => acts.settings());
  $('bn-keys').addEventListener('click', () => acts.shortcuts());
  $('bn-help').addEventListener('click', () => acts.help());
  $('bn-library').addEventListener('click', () => acts.library());
  $('bn-export').addEventListener('click', (e) => acts.exportMenu(e.currentTarget));

  // 音量 / 静音（记忆在设置里）
  const vol = $('vol-slider');
  const muteBtn = $('btn-mute');
  const syncMuteUI = () => {
    muteBtn.innerHTML = settings.muted || settings.volume === 0
      ? '<svg class="i"><use href="#i-mute"/></svg>'
      : '<svg class="i"><use href="#i-volume"/></svg>';
    vol.value = String(settings.muted ? 0 : settings.volume);
  };
  player.setVolume(settings.muted ? 0 : settings.volume);
  player.setMuted(!!settings.muted);
  syncMuteUI();
  vol.addEventListener('input', () => {
    settings.volume = Number(vol.value);
    settings.muted = settings.volume === 0;
    player.setVolume(settings.volume);
    player.setMuted(settings.muted);
    syncMuteUI();
  });
  muteBtn.addEventListener('click', () => {
    settings.muted = !settings.muted;
    player.setMuted(settings.muted);
    syncMuteUI();
  });
  $('bn-lang').addEventListener('click', () => acts.toggleLang());
  bus.on('change:lang', () => { $('bn-lang').textContent = acts.nextLangLabel(); });

  // 拉片台账号体系（后端部署时可用；纯静态托管下按钮自动隐藏）
  const account = $('bn-account');
  const syncAuth = () => {
    const u = auth.user;
    if (!auth.available) { account.hidden = true; return; }
    account.hidden = false;
    $('bn-account-label').textContent = u ? `${u.name} · ${creditText(Number(u.credits) || 0)}` : t('登录');
    account.title = u ? `${t('已登录')}：${u.name}` : t('登录 / 注册');
    account.classList.toggle('logged-out', !u);
  };
  initAuth().then(syncAuth);
  bus.on('auth:changed', syncAuth);
  bus.on('auth:credits', syncAuth);       // 每次扣费 / 返还后顶栏余额立刻更新
  bus.on('change:lang', syncAuth);
  account.addEventListener('click', () => (auth.user ? openAccount() : openLogin()));
}
