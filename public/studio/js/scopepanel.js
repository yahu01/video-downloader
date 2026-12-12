// 示波与色彩面板：跟随节目窗画面实时绘制亮度波形 / RGB 分量 / 矢量图 / 伪色图，并提取画面主色
import { S, bus } from './bus.js';
import { $, el, clear, canvasToBlob, fmtTC, stripExt } from './util.js';
import * as player from './player.js';
import { sampleFrame, renderScope, renderScopesSheet, extractPalette } from './scopes.js';
import { modal, toast, menu } from './ui.js';
import { saveBlob } from './exporter.js';

const SCOPES = [['luma', '亮度波形'], ['parade', 'RGB 分量'], ['vector', '矢量图'], ['false', '伪色图']];
let lastImage = null;       // 最近一次采样的画面（导出用）
let lastAt = 0;
let queued = false;

function update(force = false) {
  const now = performance.now();
  if (!force && now - lastAt < 80) return;     // 每秒约 12 次，够看又不占 CPU
  lastAt = now;
  if (!S.project || S.leftTab !== 'scopes') return;
  const img = sampleFrame(player.video, 192, 108);
  if (!img) return;
  lastImage = img;
  for (const [mode, id] of [['luma', 'scope-luma'], ['parade', 'scope-parade'], ['vector', 'scope-vector'], ['false', 'scope-false']]) {
    if (!$(id).clientWidth) continue;          // 面板没显示时不画
    renderScope($(id), img, mode);
  }
  renderPalette(img);
}

function renderPalette(img) {
  const box = $('palette');
  const colors = extractPalette(img, { max: 6, excludeNeutral: true });
  clear(box);
  if (!colors.length) return;
  for (const c of colors) {
    const pct = (c.ratio * 100).toFixed(1) + '%';
    box.append(el('div', {
      class: 'sw', style: 'background:' + c.hex, title: `${c.hex} · 占比约 ${pct} · 点击复制`,
      onclick: async () => {
        try { await navigator.clipboard.writeText(c.hex); toast('已复制 ' + c.hex, 'ok'); }
        catch { toast('复制失败：浏览器未授予剪贴板权限', 'err'); }
      },
    }, el('i', { text: pct })));
  }
}

// 放大看某一种示波器（可导出 PNG）
function expand(mode) {
  const p = S.project;
  const name = Object.fromEntries(SCOPES)[mode] || '伪色图';
  const canvas = el('canvas', { class: 'scope-big' });
  const size = () => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.min(960, window.innerWidth - 120);
    const h = mode === 'false' ? Math.round(w * 9 / 16) : Math.round(w * 0.45);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    const img = lastImage || (p ? sampleFrame(player.video, 480, 270) : null);
    if (img) renderScope(canvas, img, mode);
  };
  size();
  let timer = 0;
  const m = modal({
    title: name, size: 'lg',
    body: el('div', { class: 'scope-expand' }, canvas),
    onClose: () => clearInterval(timer),
    foot: [
      el('button', { type: 'button', class: 'btn-line', text: '复制图片', onclick: async () => {
        try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': await canvasToBlob(canvas, 'image/png') })]); toast('已复制图片', 'ok'); }
        catch { toast('复制失败：浏览器未授予剪贴板权限', 'err'); }
      } }),
      el('button', { type: 'button', class: 'primary-btn', text: '导出 PNG', onclick: async () => {
        await saveBlob(await canvasToBlob(canvas, 'image/png'), `${stripExt(p?.name || 'frame')}_${name}_${fmtTC(S.t, p?.fps || 25).replace(/:/g, '-')}.png`);
      } }),
    ],
  });
  // 画面在变，放大窗里跟着刷新
  timer = setInterval(() => { if (S.leftTab !== 'scopes') lastImage = sampleFrame(player.video, 480, 270); size(); }, 250);
}

function exportScopes() {
  const p = S.project;
  if (!p) return toast('请先导入视频');
  const img = lastImage || sampleFrame(player.video, 480, 270);
  if (!img) return toast('当前画面不可用', 'err');
  const t = fmtTC(S.t, p.fps).replace(/:/g, '-');
  canvasToBlob(renderScopesSheet(img, `${stripExt(p.name)} · ${fmtTC(S.t, p.fps)}`), 'image/png')
    .then((blob) => saveBlob(blob, `${stripExt(p.name)}_示波_${t}.png`));
}

export function initScopes() {
  bus.on('frame', () => { if (!queued) { queued = true; setTimeout(() => { queued = false; update(); }, 0); } });
  bus.on('change:leftTab', (tab) => { if (tab === 'scopes') update(true); });
  bus.on('projectReady', () => { lastImage = null; clear($('palette')); if (S.leftTab === 'scopes') update(true); });
  for (const btn of document.querySelectorAll('[data-scope-expand]')) {
    btn.addEventListener('click', () => expand(btn.dataset.scopeExpand));
  }
  $('btn-scopes-export').addEventListener('click', exportScopes);
  // 色板上右键：复制全部主色
  $('palette').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const hexes = [...$('palette').children].map((n) => n.title.split(' ')[0]);
    if (!hexes.length) return;
    menu([{ label: '复制全部 HEX', icon: 'copy', on: async () => {
      try { await navigator.clipboard.writeText(hexes.join(' ')); toast('已复制 ' + hexes.length + ' 个颜色', 'ok'); }
      catch { toast('复制失败', 'err'); }
    } }], e.clientX, e.clientY);
  });
  const closeBtn = $('osd-scope-close');
  closeBtn.addEventListener('click', () => player.setAid('scope', 'off'));
}
