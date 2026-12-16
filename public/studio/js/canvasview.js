// 画布：把镜头画面、静帧、分镜表、文字、画框摆在一张可以无限平移缩放的画布上，整理后导出成图。
// 画布内容存在工程里（p.canvas.items），图片以 Blob 形式一并进本地库
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { SHOT_COLUMNS } from './config.js';
import { $, el, icon, clear, fmtRange, fmtClock, createCanvas, canvasToBlob, uid, sleep } from './util.js';
import * as player from './player.js';
import { shotsOf, shotByKey, touch } from './project.js';
import { listAssets } from './session.js';
import { setBusy, toast } from './ui.js';
import { saveBlob, baseName } from './exporter.js';

const SANS = '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif';
const MONO = '"JetBrains Mono", "Cascadia Code", Consolas, monospace';
const MINE = 'application/x-studio-item';

const world = $('cv-world');
const viewport = $('cv-viewport');
const pad2 = (n) => String(n).padStart(2, '0');

let items = [];             // 当前工程的画布物件（引用 p.canvas.items）
let sel = null;             // 选中的物件 id
let undoStack = [];
let redoStack = [];
let drag = null;
let spaceDown = false;
let previewEl = null;
let previewLoop = null;
const urls = new Map();     // Blob → objectURL

const urlOf = (blob) => {
  if (!blob) return '';
  let url = urls.get(blob);
  if (!url) { url = URL.createObjectURL(blob); urls.set(blob, url); }
  return url;
};

function view() {
  const p = S.project;
  if (p) {
    p.canvas ||= { items: [] };
    p.canvas.items ||= [];
    p.canvas.view ||= { x: 80, y: 80, k: 1, fitted: false };
    return p.canvas.view;
  }
  return { x: 80, y: 80, k: 1 };
}

function applyView() {
  const v = view();
  world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`;
  $('cv-zoom-val').textContent = Math.round(v.k * 100) + '%';
}

function setZoom(k, cx, cy) {
  const v = view();
  const r = viewport.getBoundingClientRect();
  const next = Math.max(0.1, Math.min(4, k));
  // 以（屏幕上的）cx, cy 为中心缩放：保持这个世界点不动
  const px = cx ?? r.width / 2;
  const py = cy ?? r.height / 2;
  v.x = px - ((px - v.x) / v.k) * next;
  v.y = py - ((py - v.y) / v.k) * next;
  v.k = next;
  applyView();
}

function fitAll() {
  const r = viewport.getBoundingClientRect();
  if (!r.width) return;
  const v = view();
  if (!items.length) { Object.assign(v, { x: r.width / 2, y: r.height / 2, k: 1 }); applyView(); return; }
  const x0 = Math.min(...items.map((it) => it.x));
  const y0 = Math.min(...items.map((it) => it.y));
  const x1 = Math.max(...items.map((it) => it.x + widthOf(it)));
  const y1 = Math.max(...items.map((it) => it.y + heightOf(it)));
  const k = Math.max(0.1, Math.min(1.5, (r.width - 96) / Math.max(1, x1 - x0), (r.height - 96) / Math.max(1, y1 - y0)));
  v.k = k;
  v.x = (r.width - (x1 - x0) * k) / 2 - x0 * k;
  v.y = (r.height - (y1 - y0) * k) / 2 - y0 * k;
  v.fitted = true;
  applyView();
}

// ---- 历史记录：每次改动前先记住旧状态，撤销就是回到它 ----
const snapshot = () => items.map((it) => ({ ...it }));
let lastSnapshot = null;          // 最近一次提交后的完整状态；下一次提交时把它压进撤销栈
function commit() {
  if (lastSnapshot) {
    undoStack.push(lastSnapshot);
    if (undoStack.length > 80) undoStack.shift();
    redoStack.length = 0;
  }
  lastSnapshot = snapshot();
  touch();
}
function restore(list) {
  const p = S.project;
  items = list;
  if (p) p.canvas.items = items;
  sel = null;
  lastSnapshot = snapshot();
  renderAll();
  touch();
}
function undo() {
  if (!undoStack.length) return;
  redoStack.push(snapshot());
  restore(undoStack.pop());
}
function redo() {
  if (!redoStack.length) return;
  undoStack.push(snapshot());
  restore(redoStack.pop());
}

// ---- 物件 ----
const byId = (id) => items.find((it) => it.id === id);

function widthOf(it) {
  const node = world.querySelector(`[data-id="${it.id}"]`);
  return it.w || (node ? node.offsetWidth : 0);
}
function heightOf(it) {
  const node = world.querySelector(`[data-id="${it.id}"]`);
  return it.h || (node ? node.offsetHeight : 0);
}

// 新物件落在当前视图的中心附近，按数量错开
function place(w = 480, h = 270) {
  const r = viewport.getBoundingClientRect();
  const v = view();
  const cx = (r.width / 2 - v.x) / v.k;
  const cy = (r.height / 2 - v.y) / v.k;
  const n = items.length % 8;
  return { x: Math.round(cx - w / 2 + n * 26), y: Math.round(cy - h / 2 + n * 20) };
}

// 以长边为基准按视频原始比例缩放：横屏/竖屏/宽银幕都保持真实比例，不写死 16:9
const ITEM_LONG = 480;
function boxFor(bw, bh) {
  if (!bw || !bh) return { w: ITEM_LONG, h: Math.round(ITEM_LONG * 9 / 16) };
  const k = ITEM_LONG / Math.max(bw, bh);
  return { w: Math.max(1, Math.round(bw * k)), h: Math.max(1, Math.round(bh * k)) };
}
function videoRatio() {
  const p = S.project;
  return p?.width && p?.height ? p.width / p.height : 16 / 9;
}

async function imageItem(source, { label, t, range } = {}) {
  let blob;
  let bw = 0, bh = 0;
  if (source instanceof Blob) {
    blob = source;
    const bmp = await createImageBitmap(blob).catch(() => null);
    if (bmp) { bw = bmp.width; bh = bmp.height; bmp.close(); }
  } else {
    blob = await canvasToBlob(source, 'image/jpeg', 0.86);
    bw = source.width; bh = source.height;
  }
  const { w, h } = boxFor(bw, bh);
  const pos = place(w, h);
  return { id: uid('i'), type: 'image', x: pos.x, y: pos.y, w, h, blob, label, t, range };
}

async function addShot(key, { arrange = false, at = null } = {}) {
  const p = S.project;
  const shot = typeof key === 'string' ? shotByKey(key) : key;
  if (!p || !shot) return null;
  const t = shot.start + Math.min(0.06, (shot.end - shot.start) / 3);
  const c = await player.grabCanvas(t, 1280).catch(() => null);
  if (!c) return null;
  const item = await imageItem(c, { label: `Shot ${pad2(shot.index)} · ${fmtRange(shot.start, shot.end)}`, t, range: [shot.start, shot.end] });
  if (at) Object.assign(item, at);
  items.push(item);
  return item;
}

async function addStillAsset(id, at = null) {
  const p = S.project;
  const asset = (await listAssets(p.videoId)).find((a) => a.id === id);
  if (!asset?.blob) return null;
  const item = await imageItem(asset.blob, { label: asset.t != null ? fmtClock(asset.t) : '', t: asset.t });
  if (at) Object.assign(item, at);
  items.push(item);
  return item;
}

function addText(at = null) {
  const pos = place(260, 60);
  items.push({ id: uid('i'), type: 'text', x: pos.x, y: pos.y, text: '双击编辑文字', ...(at || {}) });
}

function addFrame(at = null) {
  const { w, h } = boxFor(videoRatio(), 1);   // 画框尺寸跟随视频比例
  const pos = place(w, h);
  items.push({ id: uid('i'), type: 'frame', x: pos.x, y: pos.y, w, h, ...(at || {}) });
}

function addTable(at = null) {
  const p = S.project;
  const cols = SHOT_COLUMNS.filter((c) => !c.fixed && settings.columns[c.key]);
  const rows = shotsOf(p).slice(0, 80).map((s) => {
    const m = p.shotMeta[s.key] || {};
    return [String(s.index), fmtRange(s.start, s.end), ...cols.map((c) => m[c.key] || '')];
  });
  const pos = place(520, 200);
  items.push({ id: uid('i'), type: 'table', x: pos.x, y: pos.y, cols: ['镜号', '时间码', ...cols.map((c) => c.label)], rows, ...(at || {}) });
}

function removeSelected() {
  const it = byId(sel);
  if (!it) return;
  items = items.filter((x) => x !== it);
  S.project.canvas.items = items;
  sel = null;
  commit();
  renderAll();
}

// ---- 渲染 ----
function renderAll() {
  lastSnapshot = snapshot();       // 数组可能被整体替换过（会话恢复），以渲染时的为准
  clear(world);
  for (const it of items) world.append(nodeOf(it));
  syncSel();
  if (previewEl) previewEl.hidden = true;
}

function resizeHandle() {
  return el('div', { class: 'cv-rs', title: '拖动调整大小' });
}

function nodeOf(it) {
  let node;
  if (it.type === 'image') {
    node = el('div', { class: 'cv-it image', style: `left:${it.x}px;top:${it.y}px;width:${it.w}px` },
      el('img', { src: urlOf(it.blob), alt: '', draggable: 'false' }),
      it.label ? el('div', { class: 'cap', text: it.label }) : null,
      resizeHandle());
  } else if (it.type === 'text') {
    node = el('div', { class: 'cv-it text', style: `left:${it.x}px;top:${it.y}px` }, it.text || '');
    node.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      node.contentEditable = 'true';
      node.focus();
      document.execCommand('selectAll', false, null);
    });
    node.addEventListener('blur', () => {
      node.contentEditable = 'false';
      const text = node.innerText.trim();
      if (text && text !== it.text) { it.text = text; commit(); }
      else node.textContent = it.text || '';
    });
    node.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); node.blur(); }
    });
  } else if (it.type === 'frame') {
    node = el('div', { class: 'cv-it frame', style: `left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px` }, resizeHandle());
  } else {
    const table = el('table', {},
      el('thead', {}, el('tr', {}, ...it.cols.map((c) => el('th', { text: c })))),
      el('tbody', {}, ...it.rows.map((r) => el('tr', {}, ...r.map((v) => el('td', { text: v }))))));
    node = el('div', { class: 'cv-it table', style: `left:${it.x}px;top:${it.y}px` }, table);
  }
  node.dataset.id = it.id;
  return node;
}

function syncSel() {
  for (const node of world.children) node.classList.toggle('sel', node.dataset.id === sel);
  $('btn-cv-undo').disabled = !undoStack.length;
  $('btn-cv-redo').disabled = !redoStack.length;
}

// 点一下画面物件：右上角浮出小窗循环播放它对应的镜头
function showPreview(it) {
  const p = S.project;
  if (!p || it.type !== 'image' || it.t == null) return;
  if (!previewEl) {
    previewEl = el('video', { class: 'cv-preview', muted: true, playsinline: true, title: '点击关闭预览' });
    previewEl.addEventListener('timeupdate', () => {
      if (previewLoop && previewEl.currentTime >= previewLoop[1] - 0.03) previewEl.currentTime = previewLoop[0];
    });
    previewEl.addEventListener('click', () => { previewEl.hidden = true; previewEl.pause(); });
    viewport.append(previewEl);
  }
  const t = it.t;
  previewLoop = it.range || [Math.max(0, t - 2), Math.min(p.duration, t + 2)];
  if (previewEl.src !== player.P.url) previewEl.src = player.P.url;
  previewEl.currentTime = previewLoop[0];
  previewEl.hidden = false;
  previewEl.play().catch(() => {});
}

function stopPreview() {
  if (previewEl) { previewEl.pause(); previewEl.hidden = true; }
}

// ---- 交互 ----
const posOf = (e) => {
  const r = viewport.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
};

viewport.addEventListener('pointerdown', (e) => {
  const target = e.target.closest('.cv-it');
  const editing = e.target.isContentEditable;
  const [sx, sy] = posOf(e);
  // 空格 / 鼠标中键 / 点在空白处：平移画布
  if (e.button === 1 || spaceDown || (!target && e.button === 0)) {
    drag = { kind: 'pan', sx, sy, x0: view().x, y0: view().y };
    viewport.classList.add('panning');
    viewport.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  if (!target || e.button !== 0 || editing) return;
  const it = byId(target.dataset.id);
  if (!it) return;
  viewport.setPointerCapture(e.pointerId);
  sel = it.id;
  syncSel();
  if (e.target.classList.contains('cv-rs')) drag = { kind: 'resize', it, sx, sy, w0: widthOf(it), h0: heightOf(it) };
  else drag = { kind: 'move', it, sx, sy, x0: it.x, y0: it.y, moved: false };
  e.preventDefault();
});

viewport.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const [sx, sy] = posOf(e);
  const dx = sx - drag.sx;
  const dy = sy - drag.sy;
  if (drag.kind === 'pan') {
    const v = view();
    v.x = drag.x0 + dx;
    v.y = drag.y0 + dy;
    applyView();
  } else if (drag.kind === 'move') {
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
    if (!drag.moved) return;
    const k = view().k;
    drag.it.x = Math.round(drag.x0 + dx / k);
    drag.it.y = Math.round(drag.y0 + dy / k);
    const node = world.querySelector(`[data-id="${drag.it.id}"]`);
    if (node) { node.style.left = drag.it.x + 'px'; node.style.top = drag.it.y + 'px'; }
  } else {
    const k = view().k;
    const it = drag.it;
    const fixed = it.type === 'image';
    if (fixed) {
      it.w = Math.max(120, Math.round(drag.w0 + dx / k));
      it.h = Math.round((it.w * drag.h0) / Math.max(1, drag.w0));
    } else {
      it.w = Math.max(80, Math.round(drag.w0 + dx / k));
      it.h = Math.max(40, Math.round(drag.h0 + dy / k));
    }
    const node = world.querySelector(`[data-id="${it.id}"]`);
    if (node) { node.style.width = it.w + 'px'; node.style.height = it.h + 'px'; }
  }
});

const endDrag = () => {
  if (!drag) return;
  const d = drag;
  drag = null;
  viewport.classList.remove('panning');
  if (d.kind === 'move' && !d.moved) showPreview(d.it);     // 没拖动 = 点按预览
  if (d.kind !== 'pan') {
    if (d.kind === 'move') { d.it.x = Math.round(d.it.x); d.it.y = Math.round(d.it.y); }
    commit();
  } else {
    touch();
  }
};
viewport.addEventListener('pointerup', endDrag);
viewport.addEventListener('pointercancel', endDrag);

viewport.addEventListener('wheel', (e) => {
  const v = view();
  const [sx, sy] = posOf(e);
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    setZoom(v.k * Math.exp(-e.deltaY * 0.0022), sx, sy);
  } else {
    // 触控板双指平移 / 鼠标滚轮
    v.x -= e.deltaX;
    v.y -= e.deltaY;
    applyView();
  }
}, { passive: false });

// 从左侧栏拖进来
viewport.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes(MINE)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
viewport.addEventListener('drop', async (e) => {
  const raw = e.dataTransfer?.getData(MINE);
  if (!raw) return;
  e.preventDefault();
  let info;
  try { info = JSON.parse(raw); } catch { return; }
  const [sx, sy] = posOf(e);
  const v = view();
  const at = { x: Math.round((sx - v.x) / v.k), y: Math.round((sy - v.y) / v.k) };
  const n = items.length;
  if (info.kind === 'shot') await addShot(info.key, { at });
  else if (info.kind === 'still') await addStillAsset(info.id, at);
  else if (info.kind === 'table') addTable(at);
  else if (info.kind === 'text') addText(at);
  else if (info.kind === 'frame') addFrame(at);
  if (items.length > n) { commit(); renderAll(); sel = items[items.length - 1].id; syncSel(); }
});

// 画布视图里的按键：Delete 删除、方向键微移、Ctrl+Z 撤销、空格平移
document.addEventListener('keydown', (e) => {
  if (S.view !== 'canvas' || e.defaultPrevented) return;
  if (e.code === 'Space' && !e.target.isContentEditable && !/^(INPUT|TEXTAREA)$/.test(e.target.tagName)) {
    spaceDown = true;
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  if (e.target.isContentEditable || /^(INPUT|TEXTAREA)$/.test(e.target.tagName) || e.ctrlKey || e.metaKey) return;
  const it = byId(sel);
  if ((e.key === 'Delete' || e.key === 'Backspace') && it) { e.preventDefault(); e.stopImmediatePropagation(); removeSelected(); }
  else if (e.key === 'Escape') { sel = null; syncSel(); }
  else if (e.key.startsWith('Arrow') && it) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') it.x -= step;
    if (e.key === 'ArrowRight') it.x += step;
    if (e.key === 'ArrowUp') it.y -= step;
    if (e.key === 'ArrowDown') it.y += step;
    const node = world.querySelector(`[data-id="${it.id}"]`);
    if (node) { node.style.left = it.x + 'px'; node.style.top = it.y + 'px'; }
    commit();
  }
}, true);
document.addEventListener('keyup', (e) => { if (e.code === 'Space') spaceDown = false; });
window.addEventListener('blur', () => { spaceDown = false; });

bus.on('canvasUndo', (isRedo) => { if (S.view === 'canvas') (isRedo ? redo : undo)(); });

// ---- 左侧栏：当前视频的镜头 / 静帧 / 可插入的物件 ----
let openGroups = new Set(['shot', 'still']);
async function renderSide() {
  const box = $('cv-assets');
  clear(box);
  const p = S.project;
  if (!p) {
    box.append(el('div', { class: 'empty-tip', text: '导入视频后，这里列出它的镜头和静帧' }));
    return;
  }
  const group = (key, title, count, content) => {
    const closed = !openGroups.has(key);
    const head = el('div', { class: 'gh', onclick: () => {
      if (openGroups.has(key)) openGroups.delete(key); else openGroups.add(key);
      renderSide();
    } }, icon('chev-right'), title, el('span', { class: 'cnt', text: String(count) }));
    const node = el('div', { class: 'cv-group' + (closed ? ' closed' : '') }, head, el('div', { class: 'gc' }, content));
    head.querySelector('use').setAttribute('href', closed ? '#i-chev-right' : '#i-chev-down');
    return node;
  };
  const row = (thumb, label, info, onAdd) => {
    const node = el('div', { class: 'cv-item', draggable: 'true', title: '拖到画布上，或点 + 添加' },
      thumb ? el('img', { src: thumb, alt: '' }) : icon(info.icon || 'image'),
      el('span', { text: label }),
      el('button', { type: 'button', class: 'icon-btn xs', title: '添加到画布', onclick: (e) => { e.stopPropagation(); onAdd(); } }, icon('plus')));
    node.addEventListener('dblclick', onAdd);
    node.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(MINE, JSON.stringify(info));
      e.dataTransfer.effectAllowed = 'copy';
    });
    return node;
  };
  const shots = shotsOf(p);
  const assets = await listAssets(p.videoId);
  if (S.project !== p) return;
  const stills = assets.filter((a) => a.kind === 'image');
  const add = async (fn) => {
    const p = S.project;
    (p.canvas ||= { items: [] }).items ||= [];
    items = p.canvas.items;
    const n = items.length;
    await fn();
    if (items.length > n) { commit(); renderAll(); sel = items[items.length - 1].id; syncSel(); }
  };
  const shotRows = shots.slice(0, 300).map((s) => row(
    player.thumbURL(p.thumbs[s.key]), `Shot ${pad2(s.index)} · ${fmtRange(s.start, s.end)}`,
    { kind: 'shot', key: s.key }, () => add(() => addShot(s.key))));
  const stillRows = stills.slice(0, 200).map((a) => row(
    player.thumbURL(a.thumb), a.label || '静帧', { kind: 'still', id: a.id }, () => add(() => addStillAsset(a.id))));
  box.append(
    group('shot', '镜头', shots.length, shotRows.length ? shotRows : [el('div', { class: 'dim small', style: 'padding:4px 6px', text: '还没有镜头：先做「镜头探测」' })]),
    group('still', '静帧', stills.length, stillRows.length ? stillRows : [el('div', { class: 'dim small', style: 'padding:4px 6px', text: '还没有静帧：在工作区按 S 截取' })]),
    group('insert', '插入', 3, [
      row(null, '分镜表', { kind: 'table', icon: 'table' }, () => add(async () => addTable())),
      row(null, '文本', { kind: 'text', icon: 'text' }, () => add(async () => addText())),
      row(null, '画框', { kind: 'frame', icon: 'frame' }, () => add(async () => addFrame())),
    ]));
}

// ---- 导出：把画布上的内容画成一张 PNG ----
function wrap(g, text, maxW) {
  const lines = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const ch of para) {
      if (line && g.measureText(line + ch).width > maxW) { lines.push(line); line = ch; } else line += ch;
    }
    lines.push(line);
  }
  return lines;
}

async function exportCanvas() {
  const p = S.project;
  if (!p || !items.length) return toast('画布还是空的：从左侧拖入镜头或静帧');
  setBusy('导出画布…');
  try {
    const pad = 64;
    const x0 = Math.min(...items.map((it) => it.x)) - pad;
    const y0 = Math.min(...items.map((it) => it.y)) - pad;
    const x1 = Math.max(...items.map((it) => it.x + widthOf(it))) + pad;
    const y1 = Math.max(...items.map((it) => it.y + heightOf(it))) + pad;
    const W = Math.min(12000, Math.max(2, Math.round(x1 - x0)));
    const H = Math.min(12000, Math.max(2, Math.round(y1 - y0)));
    const c = createCanvas(W, H);
    const g = c.getContext('2d');
    g.fillStyle = '#f6f6f8';
    g.fillRect(0, 0, W, H);
    for (const it of items) {
      const x = it.x - x0;
      const y = it.y - y0;
      if (it.type === 'image') {
        const bmp = await createImageBitmap(it.blob).catch(() => null);
        if (!bmp) continue;
        g.fillStyle = '#1c1c1f';
        g.fillRect(x, y, it.w, it.h);
        g.drawImage(bmp, x, y, it.w, it.h);
        bmp.close();
        if (it.label) {
          g.font = `500 14px ${MONO}`;
          g.fillStyle = '#2a2a30';
          g.textBaseline = 'top';
          g.fillText(it.label, x, y + it.h + 10);
        }
      } else if (it.type === 'text') {
        g.font = `15px ${SANS}`;
        g.textBaseline = 'top';
        g.fillStyle = '#fff';
        const lines = wrap(g, it.text, 340);
        const w = Math.min(340, Math.max(...lines.map((l) => g.measureText(l).width))) + 24;
        const h = lines.length * 24 + 20;
        g.fillStyle = '#fff';
        g.fillRect(x, y, w, h);
        g.strokeStyle = '#3c3c44';
        g.lineWidth = 1;
        g.strokeRect(x + 0.5, y + 0.5, w, h);
        g.fillStyle = '#1c1c1f';
        lines.forEach((l, i) => g.fillText(l, x + 12, y + 10 + i * 24));
      } else if (it.type === 'frame') {
        g.strokeStyle = '#6aa81f';
        g.lineWidth = 2;
        g.setLineDash([8, 6]);
        g.strokeRect(x + 1, y + 1, it.w - 2, it.h - 2);
        g.setLineDash([]);
      } else if (it.type === 'table') {
        const colW = it.cols.map((name, i) => (i < 2 ? 110 : 220));
        const rowH = 34;
        const tw = colW.reduce((a, b) => a + b, 0);
        const th = (it.rows.length + 1) * rowH;
        g.fillStyle = '#fff';
        g.fillRect(x, y, tw, th);
        g.strokeStyle = '#c9c9d0';
        g.lineWidth = 1;
        g.font = `13px ${SANS}`;
        g.textBaseline = 'middle';
        let cy = y;
        const drawRow = (cells, bold) => {
          let cx = x;
          g.fillStyle = bold ? '#eef0f4' : '#fff';
          g.fillRect(x, cy, tw, rowH);
          cells.forEach((v, i) => {
            g.strokeRect(cx + 0.5, cy + 0.5, colW[i], rowH);
            g.fillStyle = '#1c1c1f';
            g.fillText(String(v), cx + 10, cy + rowH / 2, colW[i] - 16);
            cx += colW[i];
          });
          cy += rowH;
        };
        drawRow(it.cols, true);
        for (const r of it.rows) drawRow(r, false);
      }
    }
    await saveBlob(await canvasToBlob(c, 'image/png'), `${baseName()}_画布.png`);
  } catch (err) {
    console.warn(err);
    toast('导出画布失败：' + err.message, 'err', 5000);
  } finally {
    setBusy(null);
  }
}

// ---- 入口 ----
async function openWithShots(keys) {
  const p = S.project;
  if (!p) return toast('请先导入视频');
  // restoreState 会整体替换 p.canvas：动手前先重新绑定，免得加到换了人的旧数组上
  (p.canvas ||= { items: [] }).items ||= [];
  items = p.canvas.items;
  const shots = keys?.length ? keys.map((k) => shotByKey(k)).filter(Boolean) : shotsOf(p);
  if (!shots.length) return toast('还没有镜头：先做「镜头探测」');
  player.pause();
  stopPreview();
  const list = shots.slice(0, 60);
  setBusy('把镜头放上画布…', 0);
  const added = [];
  const cols = Math.ceil(Math.sqrt(list.length));
  // 网格单元按视频真实比例决定，避免竖屏/宽银幕镜头重叠或留白
  const base = boxFor(videoRatio(), 1);
  const cellW = base.w + 40;
  const cellH = base.h + 76;
  // 放在当前视图左上角往右下排开
  const v = view();
  const r = viewport.getBoundingClientRect();
  const originX = Math.round((60 - v.x) / v.k);
  const originY = Math.round((60 - v.y) / v.k);
  for (let i = 0; i < list.length; i++) {
    const item = await addShot(list[i], { at: { x: originX + (i % cols) * cellW, y: originY + Math.floor(i / cols) * cellH } });
    if (item) added.push(item);
    setBusy('把镜头放上画布…', (i + 1) / list.length);
    if (i % 6 === 5) await sleep(0);
  }
  if (added.length) commit();
  setBusy(null);
  if (S.view === 'canvas') {
    renderAll();
    if (!p.canvas.view?.fitted) fitAll();
    else applyView();
    renderSide();
  } else {
    set({ view: 'canvas' });
  }
}

export function initCanvas() {
  // 侧栏收起后，左上角留一个展开按钮
  $('view-canvas').querySelector('.cv-top').prepend(el('button', { type: 'button', class: 'icon-btn cv-expand', title: '展开素材栏', onclick: () => $('view-canvas').classList.remove('collapsed') }, icon('chev-right')));
  $('btn-cv-back').addEventListener('click', () => set({ view: 'workspace' }));
  $('btn-cv-collapse').addEventListener('click', () => $('view-canvas').classList.add('collapsed'));
  $('btn-cv-export').addEventListener('click', exportCanvas);
  $('btn-cv-zoom-in').addEventListener('click', () => setZoom(view().k * 1.25));
  $('btn-cv-zoom-out').addEventListener('click', () => setZoom(view().k / 1.25));
  $('btn-cv-fit').addEventListener('click', fitAll);
  $('btn-cv-undo').addEventListener('click', undo);
  $('btn-cv-redo').addEventListener('click', redo);
    const addSimple = (fn) => {
    const p = S.project;
    (p.canvas ||= { items: [] }).items ||= [];
    items = p.canvas.items;
    fn();
    commit();
    renderAll();
    sel = items[items.length - 1].id;
    syncSel();
  };
  $('btn-cv-text').addEventListener('click', () => addSimple(() => addText()));
  $('btn-cv-frame').addEventListener('click', () => addSimple(() => addFrame()));

  // 侧栏收起后，鼠标贴到左边缘时再拉出来
  const cv = $('view-canvas');
  viewport.addEventListener('pointermove', (e) => {
    const r = viewport.getBoundingClientRect();
    if (cv.classList.contains('collapsed') && e.clientX - r.left < 6) cv.classList.remove('collapsed');
  });

  bus.on('openCanvas', (keys) => openWithShots(keys));
  bus.on('change:view', (v) => {
    if (v !== 'canvas') { stopPreview(); return; }
    const p = S.project;
    if (p) {
      items = p.canvas.items ||= [];
      renderAll();
      if (!p.canvas.view?.fitted) fitAll();
    }
    applyView();
    renderSide();
  });
  bus.on('projectReady', () => {
    items = S.project?.canvas?.items || [];
    undoStack = [];
    redoStack = [];
    sel = null;
    if (S.view === 'canvas') {
      renderAll();
      applyView();
      renderSide();
    }
    syncSel();
  });
  bus.on('change:cuts', () => { if (S.view === 'canvas') renderSide(); });
  bus.on('change:assets', () => { if (S.view === 'canvas') renderSide(); });
  bus.on('thumbs', () => { if (S.view === 'canvas') renderSide(); });
  syncSel();
}
