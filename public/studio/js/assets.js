// 素材栏：视频（镜头片段）/ 图片（静帧）/ 分镜（拼图、长图）三类；网格 / 列表、缩略图大小、多选 / 删除 / 导出
import { S, set, bus } from './bus.js';
import { settings, saveSettings } from './settings.js';
import { $, el, icon, clear, fmtDur, fmtClock, fmtTC, sleep } from './util.js';
import * as player from './player.js';
import { listAssets, removeAssets, updateAsset } from './session.js';
import { saveBlob, baseName } from './exporter.js';
import { viewImage, menu, toast, confirmDialog } from './ui.js';

let assets = [];          // 当前视频的全部素材
let urls = new Map();     // blob → objectURL
let anchor = null;        // Shift 连续多选的起点
let lastList = [];

const urlFor = (blob) => {
  if (!blob) return '';
  let url = urls.get(blob);
  if (!url) {
    url = URL.createObjectURL(blob);
    urls.set(blob, url);
  }
  return url;
};

function currentList() {
  const tab = S.assetsTab;
  if (tab === 'videos') return assets.filter((a) => a.kind === 'clip');
  if (tab === 'images') return assets.filter((a) => a.kind === 'image');
  return assets.filter((a) => a.kind === 'collage' || a.kind === 'contact');
}

async function reload() {
  const p = S.project;
  assets = p ? await listAssets(p.videoId) : [];
  const keep = new Set(assets.flatMap((a) => [a.thumb, a.blob]).filter(Boolean));
  for (const [blob, url] of urls) {
    if (!keep.has(blob)) {
      URL.revokeObjectURL(url);
      urls.delete(blob);
    }
  }
  if (anchor && !assets.some((a) => a.id === anchor.id)) anchor = null;
  render();
}

function render() {
  const grid = $('assets-grid');
  clear(grid);
  lastList = currentList();
  $('cnt-videos').textContent = assets.filter((a) => a.kind === 'clip').length;
  $('cnt-images').textContent = assets.filter((a) => a.kind === 'image').length;
  $('cnt-boards').textContent = assets.filter((a) => a.kind !== 'clip' && a.kind !== 'image').length;
  $('assets-empty').hidden = lastList.length > 0;
  $('assets-empty').textContent = S.project ? '暂无素材' : '导入视频后，按 S 截静帧、Shift+M 存片段';
  grid.dataset.size = settings.assetSize;
  grid.classList.toggle('list', settings.assetLayout === 'list');
  grid.hidden = !lastList.length;
  for (const a of lastList) grid.append(card(a));
  for (const btn of document.querySelectorAll('[data-atab]')) btn.classList.toggle('on', btn.dataset.atab === S.assetsTab);
}

function card(a) {
  const fps = S.project?.fps || 25;
  const thumbUrl = urlFor(a.thumb);
  const node = el('div', {
    class: 'asset' + (S.assetsSel.has(a.id) ? ' sel' : '') + (a.favorite ? ' is-fav' : ''),
    'data-id': a.id,
    title: a.label || '',
  },
  el('div', { class: 'thumb' },
    thumbUrl ? el('img', { src: thumbUrl, alt: '', draggable: 'false' }) : el('div', { class: 'thumb-ph' }, icon(a.kind === 'clip' ? 'play' : 'film')),
    a.kind === 'clip' ? el('span', { class: 'dur', text: fmtDur(a.end - a.start) }) : a.t != null ? el('span', { class: 'dur', text: fmtClock(a.t) }) : null,
    el('span', { class: 'fav' }, icon('star'))),
  el('div', { class: 'cap' }, el('span', { text: a.label || '未命名' }), el('small', { text: a.kind === 'image' ? fmtTC(a.t, fps) : '' })));
  node.addEventListener('click', (e) => select(a, e));
  node.addEventListener('dblclick', () => open(a));
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    contextMenu(a, e.clientX, e.clientY);
  });
  return node;
}

function select(a, e) {
  const next = new Set(e.shiftKey || e.ctrlKey || e.metaKey ? S.assetsSel : []);
  if (e.shiftKey && anchor && lastList.some((x) => x.id === anchor.id)) {
    const i0 = lastList.findIndex((x) => x.id === anchor.id);
    const i1 = lastList.findIndex((x) => x.id === a.id);
    for (const x of lastList.slice(Math.min(i0, i1), Math.max(i0, i1) + 1)) next.add(x.id);
  } else if (e.ctrlKey || e.metaKey) {
    if (next.has(a.id)) next.delete(a.id);
    else next.add(a.id);
    anchor = a;
  } else {
    next.clear();
    next.add(a.id);
    anchor = a;
  }
  set({ assetsSel: next });
  if (a.kind === 'clip' || a.t != null) player.seek(a.kind === 'clip' ? a.start : a.t);
}

function open(a) {
  if (a.kind === 'clip') {
    player.seek(a.start);
    player.toggleLoop(true);
    player.play();
    return;
  }
  if (!a.blob) return;
  viewImage(urlFor(a.blob), {
    name: a.label,
    actions: [
      { label: '复制图片', on: async () => {
        try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': a.blob })]); toast('已复制图片', 'ok'); }
        catch { toast('复制失败：浏览器未授予剪贴板权限', 'err'); }
      } },
      { label: a.kind === 'image' ? '生成静帧长图' : '打开', on: () => (a.kind === 'image' ? bus.emit('makeContactSheet', null) : download(a)) },
      { label: '下载', primary: true, on: () => download(a) },
    ],
  });
}

async function download(a) {
  await saveBlob(a.blob, a.name || `${baseName()}_${(a.label || 'asset').replace(/[\\/:*?"<>|]/g, '_')}.jpg`);
}

function contextMenu(a, x, y) {
  menu([
    { label: '循环此片段', icon: 'loop', disabled: a.kind !== 'clip', on: () => open(a) },
    { label: '打开', icon: 'expand', disabled: a.kind === 'clip' || !a.blob, on: () => open(a) },
    { label: '复制图片', icon: 'copy', disabled: !a.blob, on: async () => {
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': a.blob })]); toast('已复制图片', 'ok'); }
      catch { toast('复制失败', 'err'); }
    } },
    { label: '下载', icon: 'download', disabled: a.kind === 'clip' || !a.blob, on: () => download(a) },
    { label: a.kind === 'image' ? '生成静帧长图' : null, icon: 'image', on: () => bus.emit('makeContactSheet', S.assetsSel.has(a.id) && S.assetsSel.size > 1 ? [...S.assetsSel] : null) },
    '-',
    { label: a.favorite ? '取消收藏' : '收藏', icon: 'star', on: () => updateAsset(a.id, { favorite: !a.favorite }) },
    { label: a.kind === 'clip' ? '导出此片段 MP4' : null, icon: 'export', on: () => bus.emit('exportClips', [a]) },
    { label: '删除', icon: 'trash', danger: true, on: () => removeAssets([a.id]) },
  ], x, y);
}

export async function selectAllAssets() {
  if (!S.project) return;
  set({ assetsSel: new Set(currentList().map((a) => a.id)) });
}

export async function deleteSelectedAssets() {
  const ids = [...S.assetsSel];
  if (!ids.length) return;
  if (await confirmDialog({ title: '删除所选', message: `确定删除选中的 ${ids.length} 项素材？`, danger: true, okText: '删除' })) {
    await removeAssets(ids);
    set({ assetsSel: new Set() });
  }
}

export async function exportSelectedAssets() {
  const list = currentList().filter((a) => S.assetsSel.has(a.id));
  if (!list.length) return toast('请先选择要导出的素材');
  const clips = list.filter((a) => a.kind === 'clip');
  if (clips.length) return bus.emit('exportClips', clips);
  for (const a of list) {
    await download(a);
    await sleep(400);
  }
}

export function initAssets() {
  for (const btn of document.querySelectorAll('[data-atab]')) {
    btn.addEventListener('click', () => {
      anchor = null;
      set({ assetsTab: btn.dataset.atab, assetsSel: new Set() });
    });
  }
  $('btn-assets-all').addEventListener('click', selectAllAssets);
  $('btn-assets-del').addEventListener('click', deleteSelectedAssets);
  $('btn-assets-export').addEventListener('click', exportSelectedAssets);
  $('btn-lib-storage').addEventListener('click', () => bus.emit('openStorage'));
  const size = $('assets-size');
  size.value = String({ sm: 0, md: 1, lg: 2 }[settings.assetSize] ?? 1);
  size.addEventListener('input', () => saveSettings({ assetSize: ['sm', 'md', 'lg'][Number(size.value)] }));
  const layoutBtn = $('btn-assets-layout');
  const syncLayout = () => layoutBtn.querySelector('use').setAttribute('href', settings.assetLayout === 'list' ? '#i-grid' : '#i-list');
  layoutBtn.addEventListener('click', () => saveSettings({ assetLayout: settings.assetLayout === 'list' ? 'grid' : 'list' }));
  syncLayout();

  bus.on('assets', reload);
  bus.on('change:assetsTab', render);
  bus.on('change:assetsSel', () => {
    for (const node of $('assets-grid').children) node.classList.toggle('sel', S.assetsSel.has(node.dataset.id));
  });
  bus.on('projectReady', () => {
    set({ assetsSel: new Set() });
    reload();
  });
  bus.on('change:settings', (patch) => { if (patch?.assetLayout) syncLayout(); });
  bus.on('change:lang', render);
}
