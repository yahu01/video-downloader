// 拼图：分镜拼图（每个镜头一张图 + 时间码 + 分镜信息）与静帧长图（把多张静帧竖向拼成一张）
import { BRAND } from './config.js';
import { canvasToBlob, createCanvas } from './util.js';

const SANS = '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif';
const MONO = '"JetBrains Mono", "Cascadia Code", Consolas, "Courier New", monospace';

function loadBitmap(source) {
  if (typeof source === 'string') return fetch(source).then((r) => r.blob()).then((b) => createImageBitmap(b));
  if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) return Promise.resolve(source);
  return createImageBitmap(source);
}

// 按字符折行（中文没有空格，逐字量宽度最稳）
function wrapText(g, text, maxWidth) {
  const lines = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const ch of para) {
      if (line && g.measureText(line + ch).width > maxWidth) {
        lines.push(line);
        line = ch;
      } else {
        line += ch;
      }
    }
    lines.push(line);
  }
  return lines;
}

// 等比缩放并居中放进目标框（不足处留黑边）
function drawContain(g, bmp, x, y, w, h) {
  g.fillStyle = '#000';
  g.fillRect(x, y, w, h);
  const k = Math.min(w / bmp.width, h / bmp.height);
  const dw = bmp.width * k, dh = bmp.height * k;
  g.drawImage(bmp, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

// 分镜拼图。items: [{ image, caption: [行], text: '描述', maxLines }]
export async function renderCollage(items, { columns = 3, title = '', subtitle = '', width = 1800, maxLines = 5 } = {}) {
  const list = items.filter(Boolean);
  const cols = Math.max(1, Math.min(columns, list.length || 1));
  const MARGIN = 48, GAP = 22, CAP_H = 54, LINE_H = 26, PAD = 16;
  const cellW = Math.floor((width - MARGIN * 2 - GAP * (cols - 1)) / cols);
  const imgH = Math.round(cellW * 9 / 16);
  const bitmaps = await Promise.all(list.map((it) => (it.image ? loadBitmap(it.image).catch(() => null) : null)));

  // 先排版文字，才知道每一行多高
  const measure = createCanvas(8, 8).getContext('2d');
  const cells = list.map((it, i) => {
    measure.font = `15px ${SANS}`;
    const text = it.text ? wrapText(measure, it.text, cellW - 6).slice(0, it.maxLines || maxLines) : [];
    return { bmp: bitmaps[i], caption: it.caption || [], text, h: CAP_H + text.length * LINE_H + PAD };
  });
  const rows = [];
  for (let i = 0; i < cells.length; i += cols) {
    const row = cells.slice(i, i + cols);
    rows.push({ cells: row, h: Math.max(...row.map((c) => c.h)) });
  }
  const headH = title ? 112 : 36;
  const height = headH + rows.reduce((n, r) => n + imgH + r.h + GAP, 0) + 64;
  const canvas = createCanvas(width, height);
  const g = canvas.getContext('2d');
  g.fillStyle = '#15171b';
  g.fillRect(0, 0, width, height);

  if (title) {
    g.fillStyle = '#f2f2f5';
    g.font = `600 32px ${SANS}`;
    g.textBaseline = 'alphabetic';
    g.fillText(title, MARGIN, 62);
    g.fillStyle = '#9a9aa3';
    g.font = `15px ${MONO}`;
    g.fillText(`${subtitle}  ·  共 ${list.length} 个镜头`, MARGIN, 90);
  }

  let y = headH;
  for (const row of rows) {
    row.cells.forEach((cell, col) => {
      const x = MARGIN + col * (cellW + GAP);
      if (cell.bmp) drawContain(g, cell.bmp, x, y, cellW, imgH);
      else {
        g.fillStyle = '#22252b';
        g.fillRect(x, y, cellW, imgH);
      }
      let ty = y + imgH + 24;
      g.font = `600 15px ${MONO}`;
      cell.caption.forEach((line, li) => {
        g.fillStyle = li === 0 ? '#b2ee55' : '#b9b9c2';
        g.fillText(line, x, ty);
        ty += li === 0 ? 24 : 20;
      });
      g.font = `15px ${SANS}`;
      g.fillStyle = '#dfe0e5';
      for (const line of cell.text) {
        g.fillText(line, x, ty + 18);
        ty += LINE_H;
      }
    });
    y += imgH + row.h + GAP;
  }

  g.fillStyle = '#6f6f78';
  g.font = `13px ${MONO}`;
  g.fillText(`made with ${BRAND.name}`, MARGIN, height - 26);
  for (const bmp of bitmaps) bmp?.close?.();
  return canvasToBlob(canvas, 'image/jpeg', 0.9);
}

// 静帧长图。items: [{ image, caption: [行], text }]
export async function renderContactSheet(items, { title = '', width = 760 } = {}) {
  const MARGIN = 28, GAP = 26, CAP_H = 50, LINE_H = 25;
  const inner = width - MARGIN * 2;
  const bitmaps = await Promise.all(items.map((it) => loadBitmap(it.image).catch(() => null)));
  const measure = createCanvas(8, 8).getContext('2d');
  measure.font = `15px ${SANS}`;
  const blocks = items.map((it, i) => {
    const bmp = bitmaps[i];
    const imgH = bmp ? Math.round((bmp.height / bmp.width) * inner) : 200;
    const text = it.text ? wrapText(measure, it.text, inner).slice(0, 8) : [];
    return { bmp, imgH, caption: it.caption || [], text };
  });
  const headH = title ? 96 : 28;
  const height = headH + blocks.reduce((n, b) => n + b.imgH + CAP_H + b.text.length * LINE_H + GAP, 0) + 50;
  const canvas = createCanvas(width, height);
  const g = canvas.getContext('2d');
  g.fillStyle = '#15171b';
  g.fillRect(0, 0, width, height);
  if (title) {
    g.fillStyle = '#f2f2f5';
    g.font = `600 26px ${SANS}`;
    g.fillText(title, MARGIN, 52);
    g.fillStyle = '#9a9aa3';
    g.font = `14px ${MONO}`;
    g.fillText(`共 ${items.length} 张静帧`, MARGIN, 78);
  }
  let y = headH;
  for (const b of blocks) {
    if (b.bmp) drawContain(g, b.bmp, MARGIN, y, inner, b.imgH);
    let ty = y + b.imgH + 24;
    g.font = `600 14px ${MONO}`;
    for (const line of b.caption) {
      g.fillStyle = '#b2ee55';
      g.fillText(line, MARGIN, ty);
      ty += 20;
    }
    g.font = `15px ${SANS}`;
    g.fillStyle = '#dfe0e5';
    for (const line of b.text) {
      g.fillText(line, MARGIN, ty + 12);
      ty += LINE_H;
    }
    y = ty + GAP;
  }
  g.fillStyle = '#6f6f78';
  g.font = `13px ${MONO}`;
  g.fillText(`made with ${BRAND.name}`, MARGIN, height - 22);
  for (const bmp of bitmaps) bmp?.close?.();
  return canvasToBlob(canvas, 'image/jpeg', 0.9);
}
