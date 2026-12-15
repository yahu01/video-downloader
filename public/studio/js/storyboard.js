// 分镜表 / 故事板：下方工作区的两种镜头视图。表格单元直接可改，改动写回工程的 shotMeta
import { S, set, bus } from './bus.js';
import { settings, saveSettings } from './settings.js';
import { SHOT_COLUMNS } from './config.js';
import { $, el, icon, clear, fmtTC, fmtDur, fmtRange } from './util.js';
import * as player from './player.js';
import { shotsOf, updateShotField, removeCut } from './project.js';
import { menu, toast, confirmDialog } from './ui.js';

const COLS = SHOT_COLUMNS.filter((c) => !c.fixed);
const pad2 = (n) => String(n).padStart(2, '0');
const metaOf = (key) => S.project?.shotMeta?.[key] || {};
const thumbTime = (shot) => shot.start + Math.min(0.06, (shot.end - shot.start) / 3);

const table = $('shot-table');
const tbody = table.tBodies[0];
let editing = false;       // 表格里有单元正在编辑时不整体重绘

// 选中镜头并把播放头放到它的开头
export function selectShot(shot) {
  if (!shot) return;
  player.pause();
  set({ shotKey: shot.key });
  player.seek(shot.start);
}

function loopShot(shot) {
  if (!shot) return;
  player.seek(shot.start);
  player.toggleLoop(true);
  player.play();
}

// ---- 分镜表 ----
function cell(shot, field, value) {
  const td = el('td', { contenteditable: 'true', spellcheck: 'false', 'data-field': field });
  td.textContent = value || '';
  td.addEventListener('focus', () => {
    editing = true;
    if (S.shotKey !== shot.key) set({ shotKey: shot.key });
  });
  td.addEventListener('blur', () => {
    editing = false;
    const text = td.innerText.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if ((metaOf(shot.key)[field] || '') !== text) updateShotField(shot.key, field, text);
    if (td.textContent !== text) td.textContent = text;
  });
  // 单元里的按键不交给全局快捷键；Enter 结束编辑，Shift+Enter 换行，Esc 放弃修改
  td.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); td.blur(); }
    if (e.key === 'Escape') {
      e.preventDefault();
      td.textContent = metaOf(shot.key)[field] || '';
      td.blur();
    }
  });
  // 粘贴纯文本
  td.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, text);
  });
  return td;
}

function row(shot, showThumb, cols) {
  const p = S.project;
  const meta = metaOf(shot.key);
  const tr = el('tr', { 'data-key': shot.key },
    el('td', { class: 'idx', text: 'Shot ' + pad2(shot.index) }));
  if (showThumb) {
    const td = el('td', { class: 'thumb' });
    if (p.thumbs[shot.key]) td.append(thumbImg(shot));
    else td.append(el('div', { class: 'thumb-ph' }));
    tr.append(td);
  }
  tr.append(el('td', { class: 'time' }, fmtTC(shot.start, p.fps),
    el('small', { text: `${fmtRange(shot.start, shot.end)} · ${fmtDur(shot.end - shot.start)}` })));
  for (const c of cols) tr.append(cell(shot, c.key, meta[c.key]));
  // 点缩略图以外的位置 = 选中；双击 = 循环播放这个镜头
  tr.addEventListener('click', (e) => {
    if (e.target.closest('[contenteditable]')) return;
    if (S.shotKey !== shot.key) selectShot(shot);
  });
  tr.addEventListener('dblclick', (e) => {
    if (e.target.closest('[contenteditable]')) return;
    loopShot(shot);
  });
  tr.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    shotMenu(shot, e.clientX, e.clientY);
  });
  return tr;
}

function thumbImg(shot) {
  const img = el('img', { src: player.thumbURL(S.project.thumbs[shot.key]), alt: '', loading: 'lazy', draggable: 'false' });
  img.addEventListener('click', (e) => {
    e.stopPropagation();
    loopShot(shot);
  });
  img.addEventListener('pointerenter', (e) => { if (settings.hoverScrub) player.showHoverPreview(thumbTime(shot), e.clientX, e.clientY); });
  img.addEventListener('pointerleave', () => player.hideHoverPreview());
  return img;
}

function shotMenu(shot, x, y) {
  menu([
    { head: `Shot ${pad2(shot.index)} · ${fmtRange(shot.start, shot.end)}` },
    { label: 'AI 分析本镜', icon: 'spark', on: () => bus.emit('ai:shot', shot.key) },
    { label: '循环播放此镜头', icon: 'loop', on: () => loopShot(shot) },
    { label: '截取镜头静帧', icon: 'camera', on: () => { selectShot(shot); bus.emit('action', 'still'); } },
    { label: '导出此镜头 MP4', icon: 'film', on: () => bus.emit('exportClips', [{ start: shot.start, end: shot.end, label: `Shot ${pad2(shot.index)}` }]) },
    { label: '添加到画布', icon: 'board', on: () => bus.emit('openCanvas', [shot.key]) },
    '-',
    { label: shot.favorite ? '取消收藏' : '收藏此镜头', icon: 'star', on: () => updateShotField(shot.key, 'favorite', !shot.favorite) },
    { label: '清空此镜头的描述', icon: 'text', on: () => {
      for (const c of COLS) updateShotField(shot.key, c.key, '');
      updateShotField(shot.key, 'tags', []);
    } },
    { label: '删除此剪辑点（与下一镜合并）', icon: 'trash', danger: true, disabled: !shot.nextCut, on: () => removeCut(shot.nextCut.id) },
  ], x, y);
}

export function renderTable() {
  const p = S.project;
  clear(table.tHead);
  clear(tbody);
  if (!p) return;
  const showThumb = settings.tableThumbs;
  const cols = COLS.filter((c) => settings.columns[c.key]);
  let shots = shotsOf(p);
  const filter = settings.tableFilter || 'all';
  if (filter === 'fav') shots = shots.filter((s) => metaOf(s.key).favorite);
  else if (filter === 'ai') shots = shots.filter((s) => metaOf(s.key).content);
  else if (filter === 'todo') shots = shots.filter((s) => !metaOf(s.key).content);
  table.tHead.append(el('tr', {},
    el('th', { text: '镜号' }),
    showThumb ? el('th', { text: '画面' }) : null,
    el('th', { text: '时间码' }),
    ...cols.map((c) => el('th', { text: c.label }))));
  const frag = document.createDocumentFragment();
  for (const shot of shots) frag.append(row(shot, showThumb, cols));
  tbody.append(frag);
  syncSelection();
}

// 筛选切换
const filterSel = $('sel-table-filter');
if (filterSel) {
  filterSel.value = settings.tableFilter || 'all';
  filterSel.addEventListener('change', () => {
    saveSettings({ tableFilter: filterSel.value });
    if (!editing) renderTable();
  });
}

function syncSelection() {
  if (!S.project) return;
  let selRow = null;
  for (const tr of tbody.children) {
    const on = tr.dataset.key === S.shotKey;
    tr.classList.toggle('sel', on);
    if (on) selRow = tr;
  }
  if (selRow && S.deck === 'table' && !editing) {
    const r = selRow.getBoundingClientRect();
    const box = $('table-wrap').getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) selRow.scrollIntoView({ block: 'nearest' });
  }
}

// 列设置：显示哪些列、哪些列允许 AI 填写
function openColumns(anchor) {
  const items = [{ head: '显示列' }];
  items.push({ label: '画面', icon: settings.tableThumbs ? 'check' : null, on: () => {
    saveSettings({ tableThumbs: !settings.tableThumbs });
    openColumns(anchor);
  } });
  for (const c of COLS) {
    items.push({ label: c.label, icon: settings.columns[c.key] ? 'check' : null, on: () => {
      saveSettings({ columns: { [c.key]: !settings.columns[c.key] } });
      openColumns(anchor);
    } });
  }
  items.push({ head: 'AI 可填写' });
  for (const c of COLS.filter((x) => x.ai)) {
    items.push({ label: c.label, icon: settings.ai.fill[c.key] ? 'check' : null, on: () => {
      saveSettings({ ai: { fill: { [c.key]: !settings.ai.fill[c.key] } } });
      openColumns(anchor);
    } });
  }
  menu(items, 0, 0, anchor.getBoundingClientRect());
}

function exportMenu(anchor) {
  menu([
    { label: '分镜拼图 JPG', icon: 'image', on: () => bus.emit('makeCollage') },
    { label: '镜头与画面记录 · Word', icon: 'text', on: () => bus.emit('exportDoc', 'shots') },
    { label: '分镜脚本 · Excel', icon: 'table', on: () => bus.emit('exportDoc', 'sheet') },
    { label: '分镜网页 · HTML', icon: 'globe', on: () => bus.emit('exportDoc', 'html') },
  ], 0, 0, anchor.getBoundingClientRect());
}

// ---- 故事板 ----
const cards = new Map();     // shotKey → { img, tags }

function card(shot) {
  const p = S.project;
  const meta = metaOf(shot.key);
  const film = el('canvas');
  const img = el('img', { alt: '', draggable: 'false', loading: 'lazy' });
  const tags = el('div', { class: 'bc-tags' });
  const text = el('textarea', { rows: 2, placeholder: '画面描述…' });
  text.value = meta.content || '';
  const node = el('div', { class: 'shot-card', 'data-key': shot.key, tabindex: '0' },
    el('div', { class: 'thumb' },
      img, film,
      el('span', { class: 'bc-dur', text: fmtDur(shot.end - shot.start) }),
      meta.favorite ? el('span', { class: 'bc-fav' }, icon('star')) : null),
    el('div', { class: 'meta' }, el('b', { text: 'Shot ' + pad2(shot.index) }), el('span', { class: 'dim small', text: fmtRange(shot.start, shot.end) })),
    tags,
    text);
  cards.set(shot.key, { img, tags, node });
  fillCard(shot);
  text.addEventListener('keydown', (e) => e.stopPropagation());
  text.addEventListener('input', () => { text.style.height = 'auto'; text.style.height = text.scrollHeight + 'px'; });
  text.addEventListener('change', () => {
    const value = text.value.trim();
    if ((metaOf(shot.key).content || '') !== value) updateShotField(shot.key, 'content', value);
  });
  text.addEventListener('focus', () => { if (S.shotKey !== shot.key) set({ shotKey: shot.key }); });
  node.addEventListener('click', (e) => {
    if (e.target === text) return;
    if (S.shotKey !== shot.key) selectShot(shot);
  });
  node.addEventListener('dblclick', (e) => { if (e.target !== text) loopShot(shot); });
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    shotMenu(shot, e.clientX, e.clientY);
  });
  const thumbBox = node.querySelector('.thumb');
  thumbBox.addEventListener('pointerenter', () => {
    if (settings.boardAutoplay && !S.playing) player.previewRange(film, shot.start, shot.end).then(() => node.classList.toggle('playing', film.width > 0));
  });
  thumbBox.addEventListener('pointerleave', () => {
    player.stopPreviewRange();
    node.classList.remove('playing');
    film.width = film.height = 0;
  });
  return node;
}

function fillCard(shot) {
  const c = cards.get(shot.key);
  if (!c) return;
  const p = S.project;
  const meta = metaOf(shot.key);
  if (p.thumbs[shot.key] && !c.img.getAttribute('src')) c.img.src = player.thumbURL(p.thumbs[shot.key]);
  const parts = [meta.shotSize, meta.camera, meta.lighting].filter(Boolean);
  clear(c.tags);
  for (const part of parts) c.tags.append(el('span', { text: part }));
  c.node.querySelector('.bc-fav')?.remove();
  if (meta.favorite) c.node.querySelector('.thumb').append(el('span', { class: 'bc-fav' }, icon('star')));
}

export function renderBoard() {
  player.stopPreviewRange();
  const grid = $('board-grid');
  clear(grid);
  cards.clear();
  const p = S.project;
  if (!p) return;
  const shots = shotsOf(p);
  if (!shots.length) {
    const btn = el('button', { class: 'primary-btn xs', style: 'margin-top:6px' }, icon('detect'), '镜头探测');
    btn.addEventListener('click', () => bus.emit('action', 'detect'));
    grid.append(el('div', { class: 'board-empty' },
      el('div', { class: 'dim' }, '还没有镜头：做一次「镜头探测」自动切分，或在时间线上用切点工具（Ctrl+B）手动添加'),
      btn));
    return;
  }
  for (const shot of shots) grid.append(card(shot));
  syncBoardSelection();
}

function syncBoardSelection() {
  for (const [key, c] of cards) c.node.classList.toggle('sel', key === S.shotKey);
}

// ---- 接线 ----
$('btn-cols').addEventListener('click', (e) => openColumns(e.currentTarget));
for (const id of ['btn-export-board', 'btn-export-board2']) $(id).addEventListener('click', (e) => exportMenu(e.currentTarget));
for (const id of ['btn-open-canvas', 'btn-open-canvas2']) $(id).addEventListener('click', () => bus.emit('openCanvas', []));

const chkThumbs = $('chk-thumbs');
const chkAutoplay = $('chk-autoplay');
chkThumbs.checked = settings.tableThumbs;
chkThumbs.addEventListener('change', () => saveSettings({ tableThumbs: chkThumbs.checked }));
chkAutoplay.checked = settings.boardAutoplay;
chkAutoplay.addEventListener('change', () => saveSettings({ boardAutoplay: chkAutoplay.checked }));

bus.on('projectReady', () => { editing = false; renderTable(); renderBoard(); });
bus.on('change:project', () => { editing = false; });
bus.on('change:cuts', () => {
  renderBoard();
  if (!editing) renderTable();
});
bus.on('thumbs', () => {
  if (S.project) for (const shot of shotsOf(S.project)) fillCard(shot);
  if (!editing) renderTable();
});
bus.on('change:select', () => { syncSelection(); syncBoardSelection(); });
bus.on('change:shotfield', ({ key, field, value }) => {
  // 正在编辑的那个单元保持用户输入的内容，其它视图同步刷新
  if (field === 'tags' || field === 'aiDone') return;
  const td = tbody.querySelector(`tr[data-key="${key}"] td[data-field="${field}"]`);
  if (td && document.activeElement !== td) td.textContent = value || '';
  const c = cards.get(key);
  if (!c) return;
  if (field === 'content') {
    const text = c.node.querySelector('textarea');
    if (document.activeElement !== text) text.value = value || '';
  } else fillCard({ key });
});
bus.on('change:settings', (patch) => {
  if (patch?.columns || patch?.tableThumbs != null) renderTable();
});
bus.on('change:lang', () => renderTable());
bus.on('change:deck', (deck) => {
  if (deck !== 'board') player.stopPreviewRange();
  if (deck === 'table') setTimeout(syncSelection, 0);
  if (deck === 'board' && S.project) player.ensureShotThumbs(S.project, shotsOf(S.project)).catch(() => {});
});
bus.on('change:view', (v) => { if (v !== 'workspace') player.stopPreviewRange(); });
bus.on('change:play', (playing) => { if (playing) player.stopPreviewRange(); });

// 表格里按上下键在镜头之间移动（焦点不在单元里时）
$('table-wrap').addEventListener('keydown', (e) => {
  if (e.target.closest('[contenteditable]') || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
  e.preventDefault();
  const shots = shotsOf();
  const i = Math.max(0, shots.findIndex((s) => s.key === S.shotKey));
  selectShot(shots[Math.min(shots.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))]);
});
