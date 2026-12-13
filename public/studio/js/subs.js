// 智能字幕：把一段声音按停顿切成小块送去语音识别，拼成带时间戳的字幕条；可翻译成中文、手动编辑、导出 SRT。
// 识别用自己的 API Key，或走平台积分（见 aiprovider.js 的 transcribe）
import { S, set, bus } from './bus.js';
import { $, el, icon, clear, fmtClock, fmtRange, uid } from './util.js';
import { t } from './i18n.js';
import * as player from './player.js';
import { range, touch } from './project.js';
import { decodeRange, audioBufferToWav, rmsCurve } from './audio.js';
import { transcribe, chatJSON } from './aiprovider.js';
import { toast, confirmDialog } from './ui.js';
import { openSettings } from './dialogs.js';

const CHUNK = 22;           // 每块的目标时长（秒）
const MAX_CHUNK = 30;       // 再长也必须切开
let subRange = 'all';       // sel | all
let running = null;

const abortErr = () => Object.assign(new Error('已取消'), { name: 'AbortError' });

// ---- 切块：在目标位置前后找一个最安静的点下刀，尽量不把一句话拦腰截断 ----
async function planChunks(a, b) {
  const stereo = await decodeRange(S.project.blob, a, b, 16000);
  const n = stereo.length;
  const ch = stereo.numberOfChannels;
  const mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = stereo.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
  }
  const sr = stereo.sampleRate;
  const duration = n / sr;
  const curve = rmsCurve({ length: n, numberOfChannels: 1, sampleRate: sr, getChannelData: () => mono }, 0.05);
  const bounds = [0];
  while (duration - bounds[bounds.length - 1] > MAX_CHUNK) {
    const target = bounds[bounds.length - 1] + CHUNK;
    let best = target;
    let bestV = Infinity;
    for (let t = target - 4; t <= target + 4 && t < duration - 1; t += 0.05) {
      const v = curve[Math.round(t / 0.05)];
      if (v != null && v < bestV) { bestV = v; best = t; }
    }
    bounds.push(Math.max(bounds[bounds.length - 1] + 6, Math.round(best * 100) / 100));
  }
  bounds.push(duration);
  const holder = new OfflineAudioContext(1, 1, sr);
  const buffer = holder.createBuffer(1, n, sr);
  buffer.copyToChannel(mono, 0);
  return { buffer, bounds };
}

// 只有整段文字、没有时间戳时：按标点断句，再按字数把时长摊开
function splitSentences(text) {
  const out = [];
  let cur = '';
  for (const ch of String(text || '')) {
    cur += ch;
    if (/[。！？!?…；;]\s*$/.test(cur) || /\.\s*$/.test(cur)) {
      out.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

// 过长的句子再按逗号、字数切开
function splitLong(sentences, limit = 42) {
  const out = [];
  for (const s of sentences) {
    const chars = [...s];
    if (chars.length <= limit) { out.push(s); continue; }
    const pieces = s.split(/(?<=[，,、：:])\s*/);
    let buf = '';
    for (const piece of pieces) {
      if (buf && [...buf + piece].length > limit) { out.push(buf.trim()); buf = ''; }
      buf += piece;
    }
    // 单个逗号片段就超长：硬切
    while ([...buf].length > limit) {
      out.push([...buf].slice(0, limit).join('').trim());
      buf = [...buf].slice(limit).join('');
    }
    if (buf.trim()) out.push(buf.trim());
  }
  return out;
}

function spread(text, dur) {
  const pieces = splitLong(splitSentences(text));
  if (!pieces.length) return [];
  const weight = pieces.map((p) => Math.max(2, [...p].length));
  const total = weight.reduce((x, y) => x + y, 0);
  let t = 0;
  const out = [];
  pieces.forEach((p, i) => {
    const d = dur * weight[i] / total;
    // 太短的并入上一条
    if (d < 0.6 && out.length) out[out.length - 1].text += p;
    else out.push({ start: t, end: i === pieces.length - 1 ? dur : t + d, text: p });
    t += d;
  });
  return out;
}

// 整理：按开始时间排序、补最短时长、去掉重叠、切掉过长的条
function tidy(cues, limit) {
  const list = cues.filter((c) => c.text).map((c) => ({ start: c.start, end: c.end, text: c.text })).sort((x, y) => x.start - y.start);
  const out = [];
  for (let c of list) {
    if (c.end <= c.start) c.end = c.start + 2;
    c.end = Math.min(c.end, c.start + 7, limit);
    // 一条太长：按字数摊到它自己的时间里
    const parts = splitLong([c.text], 48);
    if (parts.length > 1) {
      const weight = parts.map((p) => Math.max(2, [...p].length));
      const total = weight.reduce((x, y) => x + y, 0);
      let t = c.start;
      parts.forEach((p, i) => {
        const e = i === parts.length - 1 ? c.end : t + (c.end - c.start) * weight[i] / total;
        out.push({ start: t, end: e, text: p });
        t = e;
      });
      continue;
    }
    out.push(c);
  }
  // 相邻两条重叠时前一条让位；都不早于 0
  for (let i = 0; i < out.length; i++) {
    out[i].start = Math.max(0, out[i].start);
    out[i].end = Math.max(out[i].start + 0.3, out[i].end);
    if (i + 1 < out.length && out[i].end > out[i + 1].start - 0.02) out[i].end = Math.max(out[i].start + 0.3, out[i + 1].start - 0.02);
  }
  return out.filter((c) => c.end - c.start >= 0.2);
}

// 识别 [a, b) 这一段。三路并发，结果按块的先后顺序拼起来
async function transcribeRange(a, b, { signal, onProgress } = {}) {
  const { buffer, bounds } = await planChunks(a, b);
  const count = bounds.length - 1;
  const blocks = new Array(count);
  let done = 0;
  let fatal = null;        // 有一块失败（没积分 / 没登录 / 没 Key）就整批停：剩下的块继续识别也拼不成完整字幕
  const queue = Array.from(blocks, (_, i) => i);    // new Array 的坑：稀疏数组 map 会跳过空洞
  const worker = async () => {
    while (queue.length && !signal?.aborted && !fatal) {
      const i = queue.shift();
      const s = bounds[i];
      const e = bounds[i + 1];
      const dur = e - s;
      const wav = audioBufferToWav(buffer, { trim: { start: s, end: e } });
      let segs;
      try {
        segs = await transcribe({ wav, duration: dur, signal });
      } catch (err) {
        fatal = err;
        return;
      }
      // 模型给了每句的时间戳就照用；只给了整段文字（一条、铺满整块）就按标点摊开
      const timed = segs.length > 1 || (segs.length === 1 && segs[0].end > 0.05 && segs[0].end < dur - 0.25);
      const local = timed ? segs : spread(segs[0]?.text || '', dur);
      blocks[i] = local.map((seg) => ({ start: a + s + seg.start, end: a + s + Math.min(dur, Math.max(seg.start + 0.2, seg.end)), text: seg.text }));
      done++;
      onProgress?.(done / Math.max(1, count), a + e);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (fatal) throw fatal;
  if (signal?.aborted) throw abortErr();
  return tidy(blocks.flat(), b);
}

async function translateCues(cues, signal, onProgress) {
  const out = cues.map((c) => ({ ...c }));
  for (let i = 0; i < cues.length; i += 40) {
    if (signal?.aborted) throw abortErr();
    const group = cues.slice(i, i + 40);
    const data = await chatJSON({
      signal, temperature: 0.2,
      messages: [
        { role: 'system', content: '你是专业的字幕翻译。把用户给的每一条字幕翻译成简体中文：保持口语和语气，简洁自然，长度与原文相近。只输出 JSON：{"items":["第 1 条的译文","第 2 条的译文"]}，条数和顺序必须与原文一致。原文已经是中文的照抄。' },
        { role: 'user', content: JSON.stringify(group.map((c) => c.text)) },
      ],
    });
    const items = Array.isArray(data) ? data : data.items;
    if (Array.isArray(items)) {
      group.forEach((c, k) => { if (typeof items[k] === 'string' && items[k].trim()) out[i + k].text2 = items[k].trim(); });
    }
    onProgress?.((i + group.length) / cues.length);
  }
  return out;
}

// 新字幕并进工程：selection 是一段选区时，只替换与它重叠的旧条；否则全部替换
function merge(oldCues, fresh, selection) {
  if (!selection) return fresh;
  const [a, b] = selection;
  const kept = oldCues.filter((c) => c.end <= a + 0.01 || c.start >= b - 0.01);
  return [...kept, ...fresh].sort((x, y) => x.start - y.start);
}

function fail(err) {
  if (err?.name === 'AbortError') return;
  console.warn(err);
  const code = err?.code;
  // 没积分 / 没登录：账号模块已经弹了充值或登录引导，这里不再叠一条报错
  if (code === 'NO_CREDITS' || code === 'LOGIN_REQUIRED') return;
  if (code === 'NO_KEY' || code === 'NO_PLATFORM_ASR') {
    toast(code === 'NO_PLATFORM_ASR' ? err.message : '请先在「偏好设置 › 智能字幕」里填写语音识别的 API Key', 'warn', 6000);
    openSettings(code === 'NO_PLATFORM_ASR' ? 'ai' : 'asr');
  } else if (code === 'NO_PLATFORM') {
    toast(err.message, 'warn', 6000);
    openSettings('ai');
  } else {
    toast('字幕生成失败：' + (err?.message || '未知错误'), 'err', 7000);
  }
}

// ---- 面板 ----
const cuesOf = () => S.project?.subtitles || [];
function changed() {
  bus.emit('change:subtitles');
  touch();
}

function setProgress(ratio, text) {
  const box = $('subs-progress');
  box.hidden = ratio == null;
  if (ratio == null) return;
  box.querySelector('.bar').style.width = Math.max(0, Math.min(100, ratio)) + '%';
  box.querySelector('span').textContent = text || '';
}

function render() {
  const list = $('subs-list');
  clear(list);
  const cues = cuesOf();
  $('subs-status').textContent = cues.length ? `共 ${cues.length} 条字幕 · 点某一条跳过去，文字可直接改` : '识别并翻译视频语音';
  if (!cues.length) {
    list.append(el('div', { class: 'subs-empty', text: S.project ? '还没有字幕：点「生成全片字幕」开始' : '导入视频后开始' }));
  }
  const bilingual = cues.some((c) => c.text2);
  for (const cue of cues) list.append(cueNode(cue, bilingual));
  markSel();
}

function patchCue(id, patch) {
  const cue = cuesOf().find((c) => c.id === id);
  if (!cue) return;
  Object.assign(cue, patch);
  changed();
}

function removeCue(id) {
  const p = S.project;
  p.subtitles = p.subtitles.filter((c) => c.id !== id);
  if (S.subsSel === id) set({ subsSel: null });
  changed();
}

function cueNode(cue, bilingual) {
  const p = S.project;
  const text = el('textarea', { rows: 2, placeholder: '字幕内容…' });
  text.value = cue.text || '';
  const t2 = el('textarea', { rows: 1, class: 't2', placeholder: '译文（可选）' });
  t2.value = cue.text2 || '';
  t2.hidden = !bilingual;
  const tIn = el('input', { type: 'number', step: '0.01', min: '0', 'aria-label': '开始（秒）', value: cue.start.toFixed(2) });
  const tOut = el('input', { type: 'number', step: '0.01', min: '0', 'aria-label': '结束（秒）', value: cue.end.toFixed(2) });
  const times = el('div', { class: 'cue-times' }, '开始', tIn, '结束', tOut);
  const node = el('div', { class: 'cue', 'data-id': cue.id },
    el('div', { class: 'tc' }, fmtRange(cue.start, cue.end),
      el('button', { type: 'button', class: 'del', title: '删除这条', onclick: (e) => { e.stopPropagation(); removeCue(cue.id); } }, icon('close'))),
    text, t2, times);
  const go = () => {
    set({ subsSel: cue.id });
    player.pause();
    player.seek(cue.start);
    if (S.rightTab !== 'subs') set({ rightTab: 'subs' });
  };
  node.addEventListener('click', (e) => {
    if (e.target === text || e.target === t2 || e.target === tIn || e.target === tOut) return;
    go();
  });
  const saveTimes = () => {
    let s = Number(tIn.value);
    let e = Number(tOut.value);
    if (!isFinite(s) || !isFinite(e)) return;
    s = Math.max(0, Math.min(p.duration, s));
    e = Math.max(s + 0.2, Math.min(p.duration, e));
    patchCue(cue.id, { start: s, end: e });
    tIn.value = s.toFixed(2);
    tOut.value = e.toFixed(2);
  };
  text.addEventListener('change', () => patchCue(cue.id, { text: text.value.trim() }));
  t2.addEventListener('change', () => patchCue(cue.id, { text2: t2.value.trim() }));
  tIn.addEventListener('change', saveTimes);
  tOut.addEventListener('change', saveTimes);
  for (const field of [text, t2, tIn, tOut]) {
    field.addEventListener('keydown', (e) => e.stopPropagation());
    field.addEventListener('focus', () => set({ subsSel: cue.id }));
  }
  return node;
}

function markSel() {
  for (const node of $('subs-list').children) node.classList.toggle('sel', node.dataset.id === S.subsSel);
}

async function run() {
  const p = S.project;
  if (!p) return toast('请先导入视频');
  const useSel = subRange === 'sel';
  const [a, b] = useSel ? [p.inPoint, p.outPoint] : [0, p.duration];
  if (useSel && !(a != null && b != null && b > a)) return toast('请先在时间线上用 I / O 标记选区');
  if (!useSel && p.subtitles.length && !(await confirmDialog({
    title: '重新生成字幕', message: `已有 ${p.subtitles.length} 条字幕，重新生成会替换它们。继续吗？`, okText: '重新生成',
  }))) return;
  const translate = $('subs-translate').checked;
  const ctl = new AbortController();
  running = ctl;
  const btn = $('btn-subs-run');
  btn.textContent = '停止识别';
  player.pause();
  try {
    setProgress(2, '读取音轨…');
    const cues = await transcribeRange(a, b, {
      signal: ctl.signal,
      onProgress: (r, t) => setProgress(4 + (translate ? 56 : 92) * r, `语音识别 ${fmtClock(t)} / ${fmtClock(b)}`),
    });
    if (!cues.length) toast('这段音频里没有识别到人声');
    let final = cues;
    if (translate && cues.length) final = await translateCues(cues, ctl.signal, (r) => setProgress(60 + 38 * r, '翻译成中文…'));
    p.subtitles = merge(p.subtitles, final.map((c) => ({ id: uid('s'), start: c.start, end: c.end, text: c.text, text2: c.text2 || '' })), useSel ? [a, b] : null);
    changed();
    if (!ctl.signal.aborted) toast(`生成 ${final.length} 条字幕${final.some((c) => c.text2) ? '（含译文）' : ''}`, 'ok');
  } catch (err) {
    fail(err);
  } finally {
    if (running === ctl) running = null;
    btn.textContent = '生成全片字幕';
    setProgress(null);
  }
}

function syncCost() {
  const p = S.project;
  const [a, b] = subRange === 'sel' && p?.inPoint != null && p?.outPoint != null && p.outPoint > p.inPoint
    ? [p.inPoint, p.outPoint] : [0, p?.duration || 0];
  const chunks = Math.max(1, Math.ceil((b - a) / 22));
  $('btn-subs-run').title = p ? `${t('预计消耗约')} ${chunks} ${t('积分')}${$('subs-translate').checked ? t('（翻译另计）') : ''}` : '';
}

export function initSubs() {
  for (const btn of document.querySelectorAll('[data-sub-range]')) {
    btn.addEventListener('click', () => {
      subRange = btn.dataset.subRange;
      for (const b of document.querySelectorAll('[data-sub-range]')) b.classList.toggle('on', b === btn);
      $('btn-subs-run').textContent = subRange === 'sel' ? '识别选区' : '生成全片字幕';
      syncCost();
    });
  }
  document.getElementById('subs-translate').addEventListener('change', syncCost);
  $('btn-subs-run').addEventListener('click', () => { if (running) running.abort(); else run(); });
  $('btn-subs-srt').addEventListener('click', () => bus.emit('exportSrt'));
  $('btn-subs-add').addEventListener('click', () => {
    const p = S.project;
    if (!p) return toast('请先导入视频');
    const cue = { id: uid('s'), start: Math.min(p.duration - 0.3, S.t), end: Math.min(p.duration, S.t + 2), text: '', text2: '' };
    p.subtitles.push(cue);
    p.subtitles.sort((x, y) => x.start - y.start);
    set({ subsSel: cue.id });
    changed();
    const node = $('subs-list').querySelector(`[data-id="${cue.id}"]`);
    node?.scrollIntoView({ block: 'center' });
    node?.querySelector('textarea')?.focus();
  });
  $('btn-subs-clear').addEventListener('click', async () => {
    const p = S.project;
    if (!p?.subtitles.length) return;
    if (await confirmDialog({ title: '清空字幕', message: `确定删除全部 ${p.subtitles.length} 条字幕？`, danger: true, okText: '清空' })) {
      p.subtitles = [];
      set({ subsSel: null });
      changed();
    }
  });
  // 时间线字幕轨上点一下就选中那一条（右面板没开字幕页时自动切过去）
  bus.on('projectReady', () => { render(); syncCost(); });
  bus.on('change:subtitles', render);
  bus.on('change:select', syncCost);
  bus.on('change:subsSel', markSel);
  bus.on('change:lang', render);
}
