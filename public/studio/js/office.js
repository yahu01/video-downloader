// Office 文档生成：自己拼 OOXML + ZIP，不依赖第三方库。
// buildDocx / buildXlsx 产出标准的 .docx / .xlsx，图片直接嵌进文件
import { BRAND } from './config.js';

// ---- ZIP ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflate(data) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const out = new Uint8Array(await new Response(stream).arrayBuffer());
    return out.length < data.length ? out : null;
  } catch {
    return null;
  }
}

// files: [{ name, data: Uint8Array | ArrayBuffer | Blob, raw }]。文本类自动压缩，raw = true（图片等）保持原样
export async function zipFiles(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const file of files) {
    const name = enc.encode(String(file.name).replace(/\\/g, '/'));
    // 字符串按 UTF-8 编码；图片等二进制原样
    const raw = typeof file.data === 'string'
      ? enc.encode(file.data)
      : file.data instanceof Blob
        ? new Uint8Array(await file.data.arrayBuffer())
        : file.data instanceof ArrayBuffer ? new Uint8Array(file.data) : file.data;
    const packed = file.raw ? null : await deflate(raw);
    const body = packed || raw;
    const method = packed ? 8 : 0;
    const crc = crc32(raw);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, method, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, name, body);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, method, true);
    dir.setUint16(12, time, true);
    dir.setUint16(14, date, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, body.length, true);
    dir.setUint32(24, raw.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(dir.buffer, name);
    offset += 30 + name.length + body.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, central.reduce((n, c) => n + c.byteLength, 0), true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// ---- XML 基础 ----
const clean = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
export const esc = (s) => clean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isoDate = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const imageType = (blob) => (/png/i.test(blob?.type || '') ? { ext: 'png', mime: 'image/png' } : { ext: 'jpg', mime: 'image/jpeg' });

const PKG_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DOC_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function packageRels(items) {
  return XML_HEAD + `<Relationships xmlns="${PKG_NS}">` + items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('') + '</Relationships>';
}

function contentTypes(entries) {
  return XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/>'
    + entries.map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`).join('')
    + '</Types>';
}

const CORE = (title) => XML_HEAD
  + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
  + `<dc:title>${esc(title)}</dc:title><dc:creator>${esc(BRAND.name)}</dc:creator><cp:lastModifiedBy>${esc(BRAND.name)}</cp:lastModifiedBy>`
  + `<dcterms:created xsi:type="dcterms:W3CDTF">${isoDate()}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${isoDate()}</dcterms:modified>`
  + '</cp:coreProperties>';

const APP = XML_HEAD + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
  + `<Application>${esc(BRAND.name)}</Application></Properties>`;

// 图像像素尺寸
async function imageSize(blob) {
  const bmp = await createImageBitmap(blob);
  const size = [bmp.width, bmp.height];
  bmp.close();
  return size;
}

// ---- DOCX ----
// 一段文字；换行转成 <w:br/>
const run = (text, { size = 21, bold = false, mono = false, color = '' } = {}) => {
  const lines = String(text ?? '').split('\n');
  const props = (bold ? '<w:b/>' : '') + (color ? `<w:color w:val="${color}"/>` : '')
    + (mono ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>' : '') + `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`;
  const body = lines.map((line, i) => (i ? '<w:br/>' : '') + `<w:t xml:space="preserve">${esc(line)}</w:t>`).join('');
  return `<w:r><w:rPr>${props}</w:rPr>${body}</w:r>`;
};
const para = (runs, { style = '', size = 21, align = '', indent = 0, keepNext = false } = {}) => {
  const text = typeof runs === 'string' ? run(runs, { size }) : runs.join('');
  return '<w:p><w:pPr>' + (style ? `<w:pStyle w:val="${style}"/>` : '') + (keepNext ? '<w:keepNext/>' : '')
    + (align ? `<w:jc w:val="${align}"/>` : '') + (indent ? `<w:ind w:left="${indent}" w:hanging="240"/>` : '') + '</w:pPr>' + text + '</w:p>';
};

const DRAWING_NS = 'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

// 单元格内容：字符串 | { text, image, imageWidthEmu, size, bold, color, mono, align }
async function cellParagraphs(cell, images, { defaultSize = 18 }) {
  if (cell == null || typeof cell !== 'object') return para([run(cell ?? '', { size: defaultSize })]);
  const out = [];
  if (cell.image) {
    images.items.push(cell.image);
    const id = images.items.length;
    const [w, h] = await imageSize(cell.image);
    const cx = cell.imageWidthEmu || 1420000;
    const cy = Math.round((cx * h) / w);
    const n = ++images.seq;
    out.push(para([
      `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Image ${n}"/>`
      + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>`
      + `<pic:nvPicPr><pic:cNvPr id="${n}" name="image${id}"/><pic:cNvPicPr/></pic:nvPicPr>`
      + `<pic:blipFill><a:blip r:embed="rId${id + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
      + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'],
      { keepNext: true },
    ));
  }
  if (cell.text) {
    out.push(para([run(cell.text, { size: cell.size || defaultSize, bold: !!cell.bold, mono: !!cell.mono, color: cell.color || '' })], { align: cell.align || '', keepNext: false }));
  }
  return out.length ? out.join('') : para('');
}

// doc: { title, subtitle, landscape, blocks }
// block: { h1 } | { h2 } | { p, mono?, color? } | { bullets: [] } | { qa: [{ q, a }] } | { spacer } | { pageBreak }
//       | { table: { cols: [{ w, head, center? }], rows: [[cell]], size } }
export async function buildDocx(doc) {
  const images = { items: [], seq: 0 };
  const usable = doc.landscape ? 15398 : 10466;      // A4 去掉页边距后可用宽度（缇）
  const body = [];
  if (doc.title) body.push(para(doc.title, { style: 'Title' }));
  if (doc.subtitle) body.push(para(doc.subtitle, { style: 'Subtitle' }));

  for (const block of doc.blocks || []) {
    if (block.h1) body.push(para(block.h1, { style: 'Heading1' }));
    else if (block.h2) body.push(para(block.h2, { style: 'Heading2' }));
    else if (block.p != null) body.push(para([run(block.p, { mono: !!block.mono, color: block.color || '' })]));
    else if (block.bullets) {
      for (const item of block.bullets) body.push(para('• ' + item, { indent: 1 }));
    } else if (block.qa) {
      for (const item of block.qa) {
        if (item.q) body.push(para([run(item.q, { bold: true })], { keepNext: true }));
        if (item.a) body.push(para(item.a, { color: '444444' }));
      }
    } else if (block.spacer) body.push(para(''));
    else if (block.pageBreak) body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    else if (block.table) {
      const { cols, rows } = block.table;
      const size = block.table.size || 18;
      const scale = usable / cols.reduce((n, c) => n + c.w, 0);
      const widths = cols.map((c) => Math.round(c.w * scale));
      const total = widths.reduce((n, w) => n + w, 0);
      const cellOpen = (i) => `<w:tc><w:tcPr><w:tcW w:w="${widths[i]}" w:type="dxa"/><w:vAlign w:val="top"/></w:tcPr>`;
      const headerRow = '<w:tr><w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>'
        + cols.map((c, i) => `<w:tc><w:tcPr><w:tcW w:w="${widths[i]}" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="EDEDED"/><w:vAlign w:val="center"/></w:tcPr>`
          + para([run(c.head ?? '', { size, bold: true })], { align: c.center ? 'center' : '' }) + '</w:tc>').join('')
        + '</w:tr>';
      const rowsXml = [headerRow];
      for (const row of rows) {
        const cells = [];
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          cells.push(c.center
            ? para([run(row[i] ?? '', { size, mono: true })], { align: 'center' })
            : await cellParagraphs(row[i], images, { defaultSize: size }));
        }
        rowsXml.push('<w:tr><w:trPr><w:cantSplit/></w:trPr>'
          + cells.map((xml, i) => cellOpen(i) + xml + '</w:tc>').join('') + '</w:tr>');
      }
      body.push('<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="' + total + '" w:type="dxa"/><w:tblLayout w:type="fixed"/>'
        + '<w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>'
        + widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('') + '</w:tblGrid>' + rowsXml.join('') + '</w:tbl>');
      body.push(para(''));
    }
  }

  const page = doc.landscape
    ? '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/><w:pgMar w:top="680" w:right="720" w:bottom="680" w:left="720" w:header="360" w:footer="360" w:gutter="0"/>'
    : '<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:right="1440" w:bottom="1000" w:left="1440" w:header="480" w:footer="480" w:gutter="0"/>';
  const documentXml = XML_HEAD
    + `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${DOC_NS}" ${DRAWING_NS}><w:body>`
    + body.join('') + `<w:sectPr>${page}</w:sectPr></w:body></w:document>`;

  const styles = XML_HEAD + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="288" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="40"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="200"/></w:pPr><w:rPr><w:color w:val="666666"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="333333"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>'
    + '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>'
    + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join('')
    + '</w:tblBorders></w:tblPr></w:style></w:styles>';

  const files = [
    { name: '[Content_Types].xml', data: contentTypes([
      ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
      ['word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'],
      ['docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
      ['docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml'],
    ]) },
    { name: '_rels/.rels', data: packageRels([
      ['rId1', DOC_NS + '/officeDocument', 'word/document.xml'],
      ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'],
      ['rId3', DOC_NS + '/extended-properties', 'docProps/app.xml'],
    ]) },
    { name: 'docProps/core.xml', data: CORE(doc.title || '') },
    { name: 'docProps/app.xml', data: APP },
    { name: 'word/styles.xml', data: styles },
  ];
  const docRels = [['rId1', DOC_NS + '/styles', 'styles.xml']];
  for (let i = 0; i < images.items.length; i++) {
    const { ext } = imageType(images.items[i]);
    files.push({ name: `word/media/image${i + 1}.${ext}`, data: images.items[i], raw: true });
    docRels.push([`rId${i + 2}`, DOC_NS + '/image', `media/image${i + 1}.${ext}`]);
  }
  files.push({ name: 'word/_rels/document.xml.rels', data: packageRels(docRels) });
  files.push({ name: 'word/document.xml', data: documentXml });
  return zipFiles(files);
}

// ---- XLSX ----
const colName = (i) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
const ref = (col, row) => `${colName(col)}${row + 1}`;

// 单元格：字符串 | 数字 | { v, bold, wrap, num }
function xcell(value, style) {
  if (value != null && typeof value === 'object') return xcell(value.v, value);
  if (typeof value === 'number' && isFinite(value)) {
    return `<c r="" s="${style?.num ? 3 : 0}"><v>${value}</v></c>`;
  }
  const s = style?.bold ? 1 : style?.wrap ? 2 : 0;
  return `<c r="" t="inlineStr" s="${s}"><is><t xml:space="preserve">${esc(value ?? '')}</t></is></c>`;
}

// sheets: [{ name, cols: [{ w }], rows: [[cell]], images?: [{ col, row, blob, wEmu, hEmu }], rowHeight?: (row) => pt }]
export async function buildXlsx(sheets) {
  const files = [
    { name: '[Content_Types].xml', data: '' },
    { name: '_rels/.rels', data: packageRels([['rId1', DOC_NS + '/officeDocument', 'xl/workbook.xml']]) },
  ];
  const wbRels = [];
  const overrides = [
    ['xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
    ['xl/styles.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml'],
  ];
  const names = [];
  let media = 0;
  for (let s = 0; s < sheets.length; s++) {
    const sheet = sheets[s];
    const n = s + 1;
    wbRels.push([`rId${n}`, DOC_NS + '/worksheet', `worksheets/sheet${n}.xml`]);
    overrides.push([`xl/worksheets/sheet${n}.xml`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml']);
    names.push(`<sheet name="${esc(sheet.name)}" sheetId="${n}" r:id="rId${n}"/>`);

    let rowsXml = '';
    (sheet.rows || []).forEach((row, r) => {
      const ht = sheet.rowHeight?.(row, r);
      const cells = row.map((value, c) => xcell(value, { num: typeof value === 'number' }).replace('r=""', `r="${ref(c, r)}"`));
      rowsXml += `<row r="${r + 1}"${ht ? ` ht="${ht}" customHeight="1"` : ''}>` + cells.join('') + '</row>';
    });
    const cols = (sheet.cols || []).map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.w}" customWidth="1"/>`).join('');
    let drawingRef = '';
    if (sheet.images?.length) {
      overrides.push([`xl/drawings/drawing${n}.xml`, 'application/vnd.openxmlformats-officedocument.drawing+xml']);
      const anchors = [];
      const drawRels = [];
      for (const img of sheet.images) {
        media++;
        const { ext } = imageType(img.blob);
        files.push({ name: `xl/media/image${media}.${ext}`, data: img.blob, raw: true });
        drawRels.push([`rId${drawRels.length + 1}`, DOC_NS + '/image', `../media/image${media}.${ext}`]);
        anchors.push(
          '<xdr:oneCellAnchor><xdr:from>'
          + `<xdr:col>${img.col}</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>${img.row}</xdr:row><xdr:rowOff>38100</xdr:rowOff></xdr:from>`
          + `<xdr:ext cx="${img.wEmu}" cy="${img.hEmu}"/>`
          + `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${media + 1}" name="Picture ${media}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>`
          + `<xdr:blipFill><a:blip r:embed="rId${drawRels.length}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>`
          + `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${img.wEmu}" cy="${img.hEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>`
          + '</xdr:pic><xdr:clientData/></xdr:oneCellAnchor>',
        );
      }
      drawingRef = '<drawing r:id="rId1"/>';
      files.push({ name: `xl/worksheets/_rels/sheet${n}.xml.rels`, data: packageRels([[`rId1`, DOC_NS + '/drawing', `../drawings/drawing${n}.xml`]]) });
      files.push({ name: `xl/drawings/_rels/drawing${n}.xml.rels`, data: packageRels(drawRels) });
      files.push({
        name: `xl/drawings/drawing${n}.xml`,
        data: XML_HEAD + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + DOC_NS + '">' + anchors.join('') + '</xdr:wsDr>',
      });
    }
    files.push({
      name: `xl/worksheets/sheet${n}.xml`,
      data: XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="' + DOC_NS + '">'
        + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        + (cols ? `<cols>${cols}</cols>` : '')
        + `<sheetData>${rowsXml}</sheetData>${drawingRef}</worksheet>`,
    });
  }
  wbRels.push([`rId${sheets.length + 1}`, DOC_NS + '/styles', 'styles.xml']);
  files[0].data = contentTypes(overrides);
  files.push({
    name: 'xl/workbook.xml',
    data: XML_HEAD + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="' + DOC_NS + '">'
      + '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="14000"/></bookViews><sheets>' + names.join('') + '</sheets></workbook>',
  });
  files.push({ name: 'xl/_rels/workbook.xml.rels', data: packageRels(wbRels) });
  files.push({
    name: 'xl/styles.xml',
    data: XML_HEAD + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.00"/></numFmts>'
      + '<fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font></fonts>'
      + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF22252B"/><bgColor indexed="64"/></patternFill></fill></fills>'
      + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="4">'
      + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>'
      + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>'
      + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"><alignment vertical="top"/></xf>'
      + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
  });
  return zipFiles(files);
}
