// 声音分析视图：波形 + 结构 / 事件轨道。本地先做静音 / 强音检测；
// AI（用户自己的 Key）再把这段声音拆成对白 / 音乐 / 音效事件，并给出音乐信息和配乐搜索词
import { S, set, bus } from './bus.js';
import { $, el, icon, clear, stripExt, fmtClock, fmtTC, fmtRange, fmtDur, uid, copyText } from './util.js';
import * as player from './player.js';
import { shotsOf, touch } from './project.js';
import { decodeFull, decodeRange, audioBufferToWav, rmsCurve, peakAt } from './audio.js';
import { aiConfig, chatJSON, platformMode } from './aiprovider.js';
import { toast, promptDialog, confirmDialog, segControl, setBusy } from './ui.js';
import { openSettings } from './dialogs.js';

const MONO = '"JetBrains Mono", "Cascadia Code", Consolas, monospace';
const KIND_COLOR = { speech: 'rgba(94,224,160,0.75)', music: 'rgba(178,238,85,0.55)', sfx: 'rgba(79,181,232,0.75)', silence: 'rgba(120,128,145,0.3)', transition: 'rgba(255,209,102,0.8)', hit: 'rgba(255,159,104,0.8)' };
const KIND_LABEL = { speech: '对白', music: '音乐', sfx: '音效', silence: '静音', transition: '转场', hit: '强音' };
const MAX_AI_SECONDS = 120;

const V = {
  sel: null,            // 当前查看的范围 { a, b, title }
  zoom: null,           // 波形显示窗口 { a, b }
  level: 0,             // 缩放档位 0–100
  tab: 'events',        // events | music | search
  src: 'ai',            // 事件来源：ai | local
  aiTab: 'result',      // result | marks
  local: null,          // 本地检测结果
  localKey: null,
  job: null,
  pending: null,         // Shift 拖选中的临时范围
};

const wave = $('av-wave');
const fmtSec = (t) => `${t.toFixed(2)}s`;

function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return { g: canvas.getContext('2d'), w, h, dpr };
}

function niceStep(span, target = 8) {
  const raw = span / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5, 10].find((m) => m * pow >= raw) || 10) * pow;
}

// ---- 本地检测：响度曲线上的静音段与强音段 ----
async function ensureLocal() {
  const p = S.project;
  if (!p) return null;
  if (V.localKey === p.id) return V.local;
  V.localKey = p.id;
  try {
    const buffer = await decodeFull(p.blob);
    const curve = rmsCurve(buffer, 0.05);
    if (S.project !== p) return null;
    let peak = -100;
    let sum = 0;
    let n = 0;
    let quiet = 0;
    for (const v of curve) {
      if (v > peak) peak = v;
      if (v > -90) { sum += v; n++; }
      if (v < -45) quiet++;
    }
    const events = [];
    const scan = (test, kind, label, minLen) => {
      let s = -1;
      for (let i = 0; i <= curve.length; i++) {
        const ok = i < curve.length && test(curve[i]);
        if (ok && s < 0) s = i;
        if (!ok && s >= 0) {
          if ((i - s) * 0.05 >= minLen) events.push({ start: s * 0.05, end: i * 0.05, kind, label });
          s = -1;
        }
      }
    };
    scan((v) => v < -45, 'silence', '静音 / 留白', 0.4);
    scan((v) => v > -10, 'hit', '强音', 0.3);
    events.sort((x, y) => x.start - y.start);
    V.local = { events, peak: Math.round(peak), mean: n ? Math.round(sum / n) : -100, quietRatio: curve.length ? quiet / curve.length : 0 };
  } catch (err) {
    console.warn('本地声音分析失败', err);
    V.local = null;
  }
  if (S.view === 'audio') refresh();
  return V.local;
}

// ---- AI 分析 ----
const AUDIO_PROMPT = [
  '你是专业的声音设计师和音乐编辑。听下面这段影片的声音，分析它的构成。',
  '只输出一个 JSON 对象，不要解释、不要 markdown 代码块。字段：',
  '"summary": 这段声音的总体描述（80–150 字）：对白、音乐、音效之间的关系与整体氛围',
  '"events": 按时间顺序列出声音事件，8–20 条：[{"start": 起始秒数, "end": 结束秒数, "kind": "speech"（对白）| "music"（音乐）| "sfx"（音效）| "silence"（静音）| "transition"（转场）, "label": "事件名称", "note": "一句说明"}]，时间相对这段音频的开头',
  '"structure": 声音 / 音乐的结构分段，2–5 段：[{"start": 秒, "end": 秒, "title": "段落名", "note": "说明"}]',
  '"music": {"present": 是否有音乐, "bpm": 每分钟节拍数（听不出填 0）, "key": "调式", "mood": "情绪", "genres": ["风格"], "instruments": ["主要乐器"]}',
  '"searchTerms": 想找类似配乐时适合的搜索关键词，中英文各 3–5 个',
  '听不出来的字段留空或填 0，不要编造。',
].join('\n');
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const strList = (v) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
const str = (v) => (typeof v === 'string' ? v.trim() : '');

async function monoWav(a, b, sampleRate) {
  const buffer = await decodeRange(S.project.blob, a, b, sampleRate);
  const n = buffer.length;
  const mono = new Float32Array(n);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += d[i] / buffer.numberOfChannels;
  }
  const out = new OfflineAudioContext(1, Math.max(1, n), buffer.sampleRate).createBuffer(1, Math.max(1, n), buffer.sampleRate);
  out.copyToChannel(mono, 0);
  return audioBufferToWav(out);
}

export async function analyzeAudio(a, b, { signal, onProgress } = {}) {
  const p = S.project;
  if (!p) return null;
  const config = aiConfig('audio');
  // 平台积分模式下不需要自己的 Key；平台没开放时 chat() 会给出明确的提示
  if (!config.key && !platformMode()) throw Object.assign(new Error('还没有填写声音分析的 API Key'), { code: 'NO_KEY' });
  const dur = b - a;
  if (dur > MAX_AI_SECONDS + 0.01) throw new Error(`一次最多分析 ${MAX_AI_SECONDS} 秒：请先选一个更短的范围`);
  onProgress?.(0.05, '读取音轨…');
  const wav = await monoWav(a, b, 16000);
  onProgress?.(0.15, 'AI 正在分析声音…');
  const data = await chatJSON({
    config, signal, temperature: 0.2, timeout: 240,
    messages: [
      { role: 'system', content: AUDIO_PROMPT },
      { role: 'user', content: [
        { type: 'text', text: `这段音频长 ${dur.toFixed(1)} 秒，是影片《${stripExt(p.name)}》里 ${fmtRange(a, b)} 的一段。` },
        { type: 'audio', data: wav, mime: 'audio/wav' },
      ] },
    ],
  });
  const abs = (list) => (Array.isArray(list) ? list : []).map((s) => ({
    start: a + Math.max(0, num(s.start)), end: a + Math.min(dur, Math.max(num(s.start) + 0.2, num(s.end))),
    title: str(s.title), label: str(s.label), note: str(s.note), kind: str(s.kind),
  })).filter((s) => s.label || s.title || s.note).sort((x, y) => x.start - y.start);
  p.audioReport = {
    range: { a, b },
    summary: str(data.summary),
    events: abs(data.events).map((s) => ({ ...s, kind: KIND_LABEL[s.kind] ? s.kind : 'sfx' })),
    structure: abs(data.structure),
    music: {
      present: !!data.music?.present, bpm: num(data.music?.bpm), key: str(data.music?.key), mood: str(data.music?.mood),
      genres: strList(data.music?.genres), instruments: strList(data.music?.instruments),
    },
    searchTerms: strList(data.searchTerms),
    model: config.model,
    at: Date.now(),
  };
  touch();
  bus.emit('change:audioReport');
  return p.audioReport;
}

// ---- 范围 / 缩放 ----
function setSel(a, b, title = null, { seek = true } = {}) {
  const p = S.project;
  if (!p) return;
  V.sel = { a: Math.max(0, a), b: Math.min(p.duration, b), title };
  V.level = 0;
  applyZoom();
  if (seek) player.seek(V.sel.a);
  refresh();
}

// 档位 0 = 整个范围；越大窗口越窄。center：缩放中心的时间
function applyZoom(center = null) {
  const { a, b } = V.sel;
  const span = (b - a) / (1 + 19 * (V.level / 100) ** 2);
  let c = center == null ? (a + b) / 2 : center;
  c = Math.max(a + span / 2, Math.min(b - span / 2, c));
  V.zoom = { a: c - span / 2, b: c + span / 2 };
  $('av-zoom').value = String(V.level);
}

// ---- 绘制 ----
function drawWave() {
  const p = S.project;
  const { g, w, h, dpr } = fit(wave);
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#121821';
  g.fillRect(0, 0, w, h);
  if (!p || !V.zoom) return;
  const [a, b] = [V.zoom.a, V.zoom.b];
  const dur = Math.max(0.01, b - a);
  const xOf = (t) => ((t - a) / dur) * w;
  const clip = (x) => Math.max(0, Math.min(w, x));

  g.fillStyle = 'rgba(178,238,85,0.06)';
  g.fillRect(clip(xOf(V.sel.a)), 0, clip(xOf(V.sel.b)) - clip(xOf(V.sel.a)), h);
  if (V.pending) {
    g.fillStyle = 'rgba(79,181,232,0.22)';
    g.fillRect(clip(xOf(V.pending[0])), 0, clip(xOf(V.pending[1])) - clip(xOf(V.pending[0])), h);
  }

  const step = niceStep(dur);
  g.font = `${10 * dpr}px ${MONO}`;
  g.textBaseline = 'top';
  g.lineWidth = 1;
  for (let t = Math.ceil(a / step) * step; t <= b + 1e-6; t += step) {
    const x = Math.round(xOf(t)) + 0.5;
    g.strokeStyle = 'rgba(255,255,255,0.07)';
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
    g.fillStyle = '#5c6470';
    g.fillText(fmtClock(t), x + 4 * dpr, 4 * dpr);
  }

  const mid = h / 2;
  const amp = mid - 14 * dpr;
  if (p.peaks) {
    g.fillStyle = '#4fb5e8';
    for (let x = 0; x < w; x++) {
      const t0 = a + (x / w) * dur;
      const bh = Math.max(dpr, peakAt(p.peaks, t0, t0 + dur / w) * amp);
      g.fillRect(x, mid - bh, 1, bh * 2);
    }
  } else if (p.duration) {
    g.fillStyle = '#5c6470';
    g.textAlign = 'center';
    g.fillText('波形生成中…', w / 2, mid - 6 * dpr);
    g.textAlign = 'left';
  }

  // 事件色带（底部）：AI 事件优先，没有就看本地检测
  const events = V.src === 'ai' ? p.audioReport?.events || [] : V.local?.events || [];
  const stripY = h - 8 * dpr;
  for (const ev of events) {
    const x0 = clip(xOf(ev.start));
    const x1 = clip(xOf(ev.end));
    if (x1 <= x0) continue;
    g.fillStyle = KIND_COLOR[ev.kind] || KIND_COLOR.sfx;
    g.fillRect(x0, stripY, x1 - x0, 8 * dpr);
  }

  for (const m of p.audioMarks || []) {
    const x = Math.round(xOf(m.t));
    if (x < 0 || x > w) continue;
    g.fillStyle = '#ffd166';
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 7 * dpr, 0); g.lineTo(x, 9 * dpr); g.closePath(); g.fill();
  }

  const x = Math.round(xOf(S.t)) + 0.5;
  g.strokeStyle = '#ff4d6d';
  g.lineWidth = dpr;
  g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
}

function laneItems(box, items, cls, onPick) {
  clear(box);
  const span = V.zoom.b - V.zoom.a;
  for (const it of items) {
    const left = ((it.start - V.zoom.a) / span) * 100;
    const width = Math.max(0.5, ((Math.min(it.end, V.zoom.b) - Math.max(it.start, V.zoom.a)) / span) * 100);
    if (width <= 0 || left > 100 || left + width < 0) continue;
    const node = el('div', { class: cls, style: `left:${left}%;width:${width}%`, title: `${fmtRange(it.start, it.end)}${it.title ? ' · ' + it.title : ''}` }, it.title || it.label || '');
    node.addEventListener('click', (e) => { e.stopPropagation(); onPick?.(it); });
    box.append(node);
  }
  if (!box.children.length) box.append(el('span', { class: 'dim small', style: 'position:absolute;left:56px;top:7px' }, '—'));
}

function renderLanes() {
  const p = S.project;
  if (!p) return;
  const r = p.audioReport;
  const structure = r?.structure?.length ? r.structure : shotsOf(p).map((s) => ({ start: s.start, end: s.end, title: `Shot ${String(s.index).padStart(2, '0')}` }));
  laneItems($('av-structure'), structure, 'lane-seg', (it) => player.seek(it.start));
  const events = V.src === 'ai' ? r?.events || [] : V.local?.events || [];
  laneItems($('av-events'), events, 'lane-ev', (it) => player.seek(it.start));
}

function eventRow(ev, withKind) {
  const node = el('div', { class: 'ev', tabindex: '0' },
    el('span', { class: 'tc', text: fmtRange(ev.start, ev.end) }),
    withKind && ev.kind ? el('span', { class: 'kind', style: '--c:' + ((KIND_COLOR[ev.kind] || KIND_COLOR.sfx).replace(/0\.\d+\)$/, '1)')), text: KIND_LABEL[ev.kind] || ev.kind }) : null,
    el('b', { text: ev.label || ev.title || '—' }),
    ev.note ? el('span', { class: 'note', text: ev.note }) : null);
  node.addEventListener('click', () => { player.pause(); player.seek(ev.start); });
  return node;
}

function emptyHint(text, withRun = false) {
  const box = el('div', { class: 'av-empty' }, el('p', { class: 'dim', text }));
  if (withRun) box.append(runButton());
  return box;
}

function runButton() {
  const btn = el('button', { type: 'button', class: 'primary-btn xs' }, icon('spark'), V.job ? '分析中…' : 'AI 分析这段');
  btn.disabled = !!V.job;
  btn.addEventListener('click', runAnalysis);
  return btn;
}

function copyTerm(text) {
  return el('span', { class: 'term', title: '点击复制', onclick: async () => {
    if (await copyText(text)) toast('已复制：' + text, 'ok');
  } }, text, icon('copy'));
}

function renderDetail() {
  const box = $('av-detail');
  clear(box);
  const p = S.project;
  if (!p) return;
  const r = p.audioReport;
  const inRange = r && r.range.a >= V.sel.a - 0.01 && r.range.b <= V.sel.b + 0.01;
  for (const btn of document.querySelectorAll('[data-avtab]')) btn.classList.toggle('on', btn.dataset.avtab === V.tab);

  if (V.tab === 'events') {
    if (!r && !V.local) { box.append(el('p', { class: 'dim', text: '正在检测静音与重音…' })); return; }
    box.append(segControl([['ai', 'AI 事件', !r], ['local', '静音 / 强音', !V.local]], V.src, (k) => { V.src = k; renderDetail(); renderLanes(); drawWave(); }, 'sm'));
    if (V.src === 'ai') {
      if (!r) {
        box.append(el('h2', { text: '声音事件' }), emptyHint('还没有 AI 分析结果：点「AI 分析这段」开始', true));
        return;
      }
      box.append(el('h2', { text: '声音事件' }));
      if (r.summary) box.append(el('p', { text: r.summary }));
      box.append(el('p', { class: 'tc', text: `${fmtRange(r.range.a, r.range.b)} · ${r.model || ''}` }));
      box.append(el('div', { class: 'ev-list' }, ...(r.events.length ? r.events.map((ev) => eventRow(ev, true)) : [el('p', { class: 'dim', text: '没有识别出声音事件' })])));
    } else {
      const l = V.local;
      box.append(el('h2', { text: '静音与强音（本地检测）' }));
      box.append(el('div', { class: 'kv' },
        el('span', { class: 'k', text: '峰值' }), el('b', { text: l.peak + ' dBFS' }),
        el('span', { class: 'k', text: '平均响度' }), el('b', { text: l.mean + ' dBFS' }),
        el('span', { class: 'k', text: '静音占比' }), el('b', { text: Math.round(l.quietRatio * 100) + '%' })));
      box.append(el('div', { class: 'ev-list' }, ...(l.events.length ? l.events.map((ev) => eventRow(ev, true)) : [el('p', { class: 'dim', text: '没有检测到明显的静音或强音' })])));
      if (!inRange) box.append(el('p', { class: 'dim small', style: 'margin-top:10px' }, '用 AI 分析可以进一步拆出对白、音乐、音效。'));
    }
    return;
  }

  if (V.tab === 'music') {
    box.append(el('h2', { text: '音乐结构' }));
    if (!r?.music) { box.append(emptyHint('还没有 AI 分析结果', true)); return; }
    const m = r.music;
    if (!m.present && !m.bpm && !m.genres.length) {
      box.append(el('p', { class: 'dim', text: '这段声音里没有听出音乐。' }));
    } else {
      box.append(el('div', { class: 'kv' },
        el('span', { class: 'k', text: '节拍' }), el('b', { text: m.bpm ? m.bpm + ' BPM' : '—' }),
        el('span', { class: 'k', text: '调式' }), el('b', { text: m.key || '—' }),
        el('span', { class: 'k', text: '情绪' }), el('b', { text: m.mood || '—' }),
        el('span', { class: 'k', text: '风格' }), el('b', { text: m.genres.join('、') || '—' }),
        el('span', { class: 'k', text: '乐器' }), el('b', { text: m.instruments.join('、') || '—' })));
    }
    if (r.structure?.length) {
      box.append(el('h4', { text: '结构' }), el('div', { class: 'ev-list' }, ...r.structure.map((s) => eventRow(s, false))));
    }
    return;
  }

  box.append(el('h2', { text: '音乐搜索词' }));
  if (!r?.searchTerms?.length) { box.append(emptyHint('AI 分析后会给出适合这段声音的配乐搜索关键词', true)); return; }
  box.append(el('p', { class: 'dim', text: '点击复制，到音乐素材站里搜索相近的配乐：' }));
  box.append(el('div', { class: 'term-list' }, ...r.searchTerms.map(copyTerm)));
}

function renderList() {
  const list = $('av-list');
  clear(list);
  const p = S.project;
  if (!p) return;
  const item = (title, meta, a, b) => {
    const node = el('div', { class: 'item' + (V.sel && Math.abs(V.sel.a - a) < 1e-3 && Math.abs(V.sel.b - b) < 1e-3 ? ' on' : '') },
      el('div', { class: 't', text: fmtRange(a, b) }), el('div', { class: 'n', text: title }), meta ? el('div', { class: 'dim small', text: meta }) : null);
    node.addEventListener('click', () => setSel(a, b, title));
    return node;
  };
  list.append(el('div', { class: 'av-list-head dim' }, '范围'));
  list.append(item('整片', p.name ? stripExt(p.name) : '', 0, p.duration));
  list.append(el('div', { class: 'av-list-head dim' }, '镜头'));
  for (const s of shotsOf(p)) list.append(item(`Shot ${String(s.index).padStart(2, '0')}`, fmtDur(s.end - s.start), s.start, s.end));
}

function renderAI() {
  const body = $('av-ai-body');
  clear(body);
  const p = S.project;
  if (!p) return;
  for (const btn of document.querySelectorAll('[data-avai]')) btn.classList.toggle('on', btn.dataset.avai === V.aiTab);
  if (V.aiTab === 'marks') {
    const marks = p.audioMarks || [];
    const add = el('button', { type: 'button', class: 'ghost-btn xs', style: 'margin:10px 12px 4px' }, icon('bookmark'), '在播放头添加标记');
    add.addEventListener('click', addMark);
    body.append(add);
    if (!marks.length) body.append(el('p', { class: 'dim small', style: 'margin:8px 12px' }, '还没有标记：播放到想记的位置点「添加标记」'));
    for (const m of marks) {
      const node = el('div', { class: 'av-mark' },
        el('span', { class: 'tc', text: fmtTC(m.t, p.fps) }),
        el('span', { class: 'grow', text: m.label || '（未命名）' }),
        el('button', { type: 'button', class: 'icon-btn xs', title: '删除', onclick: (e) => { e.stopPropagation(); removeMark(m.id); } }, icon('trash')));
      node.addEventListener('click', () => player.seek(m.t));
      body.append(node);
    }
    return;
  }
  const r = p.audioReport;
  if (!r) {
    body.append(el('div', { class: 'promo' },
      el('h2', { text: '用 AI 拆解这段声音' }),
      el('p', { class: 'dim small', text: '对白、音乐、音效事件，节拍与配乐搜索词。使用你自己的 API Key' }),
      runButton()));
    return;
  }
  const tools = el('div', { class: 'pane-tools' },
    el('button', { type: 'button', title: '重新分析', onclick: runAnalysis }, icon('refresh'), '重新分析'),
    el('button', { type: 'button', title: '复制', onclick: async () => { if (await copyText(reportText(r))) toast('已复制', 'ok'); } }, icon('copy'), '复制'),
    el('button', { type: 'button', title: '删除结果', onclick: async () => {
      if (await confirmDialog({ title: '删除分析结果', message: '删除这段声音的 AI 分析结果？', danger: true, okText: '删除' })) {
        p.audioReport = null;
        touch();
        bus.emit('change:audioReport');
      }
    } }, icon('trash'), '删除'));
  body.append(tools, el('section', { class: 'doc' },
    el('h3', { text: '分析结果' }),
    el('p', { class: 'dim small', text: `${fmtRange(r.range.a, r.range.b)} · ${r.model || ''}` }),
    el('p', { text: r.summary || '（暂无）' })));
}

function reportText(r) {
  return [`声音分析 ${fmtRange(r.range.a, r.range.b)}`, r.summary || '',
    ...(r.events || []).map((e) => `${fmtRange(e.start, e.end)} [${KIND_LABEL[e.kind] || e.kind}] ${e.label}${e.note ? '：' + e.note : ''}`)].join('\n');
}

function refresh() {
  if (S.view !== 'audio') return;
  const p = S.project;
  $('av-name').textContent = p ? p.name : '—';
  if (p?.poster && !V.thumbFor) {
    V.thumbFor = p.id;
    createImageBitmap(p.poster).then((bmp) => {
      const c = $('av-thumb');
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
    }).catch(() => {});
  }
  renderList();
  renderLanes();
  renderDetail();
  renderAI();
  drawWave();
  syncTransport();
}

function syncTransport() {
  const p = S.project;
  $('av-tc').textContent = `${fmtClock(S.t)} / ${fmtClock(p?.duration || 0)}`;
  $('btn-av-play').querySelector('use').setAttribute('href', S.playing ? '#i-pause' : '#i-play');
  $('btn-av-loop').classList.toggle('on', !!player.P.loop);
  $('btn-av-mute').classList.toggle('on', !!player.video.muted);
  $('btn-av-mute').querySelector('use').setAttribute('href', player.video.muted ? '#i-mute' : '#i-volume');
}

// ---- 运行 ----
async function runAnalysis() {
  const p = S.project;
  if (!p || V.job) return;
  const { a, b } = V.sel || { a: 0, b: p.duration };
  const ctl = new AbortController();
  V.job = ctl;
  setBusyAudio(5, '准备中…');
  renderAI();
  renderDetail();
  try {
    await analyzeAudio(a, b, { signal: ctl.signal, onProgress: (r, text) => setBusyAudio(r * 100, text) });
    if (!ctl.signal.aborted) toast('声音分析完成', 'ok');
  } catch (err) {
    if (err?.name !== 'AbortError') {
      console.warn(err);
      const code = err?.code;
      // 没积分 / 没登录：账号模块已经弹了充值或登录引导，这里不再叠一条报错
      if (code === 'NO_CREDITS' || code === 'LOGIN_REQUIRED') { /* 已有引导 */ }
      else if (code === 'NO_KEY' || code === 'NO_PLATFORM') {
        toast(code === 'NO_PLATFORM' ? err.message : '请先在「偏好设置 › 声音分析」里填写 API Key', 'warn', 6000);
        openSettings(code === 'NO_PLATFORM' ? 'ai' : 'audio');
      } else toast('声音分析失败：' + (err?.message || '未知错误'), 'err', 7000);
    }
  } finally {
    V.job = null;
    setBusyAudio(null);
    V.src = 'ai';
    refresh();
  }
}

// 分析进度走状态栏的进度条；按钮文字提示「再点一次取消」
function setBusyAudio(ratio, text) {
  const bar = $('btn-av-analyze');
  bar.classList.toggle('on', ratio != null);
  if (ratio == null) {
    setBusy(null);
    bar.innerHTML = bar.dataset.idle;
    return;
  }
  bar.dataset.idle ||= bar.innerHTML;
  bar.innerHTML = '取消分析';
  setBusy(`声音分析 · ${text}`, ratio);
}

async function addMark() {
  const p = S.project;
  if (!p) return;
  const label = await promptDialog({ title: '添加声音标记', label: `时间 ${fmtTC(S.t, p.fps)}`, placeholder: '标记名称（可留空）' });
  if (label === null) return;
  p.audioMarks = [...(p.audioMarks || []), { id: uid('am'), t: player.snapTo(S.t), label }].sort((x, y) => x.t - y.t);
  touch();
  bus.emit('change:audioReport');
}

function removeMark(id) {
  const p = S.project;
  if (!p) return;
  p.audioMarks = (p.audioMarks || []).filter((m) => m.id !== id);
  touch();
  bus.emit('change:audioReport');
}

// ---- 交互 ----
const timeAt = (e) => {
  const r = wave.getBoundingClientRect();
  const k = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  return V.zoom.a + k * (V.zoom.b - V.zoom.a);
};
let drag = null;
wave.addEventListener('pointerdown', (e) => {
  if (!S.project || e.button !== 0) return;
  wave.setPointerCapture(e.pointerId);
  player.pause();
  drag = { select: e.shiftKey || e.altKey, t0: timeAt(e) };
  if (drag.select) V.pending = [drag.t0, drag.t0];
  else player.seek(player.snapTo(drag.t0));
  drawWave();
});
wave.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const t = timeAt(e);
  if (drag.select) V.pending = [Math.min(drag.t0, t), Math.max(drag.t0, t)];
  else player.seek(player.snapTo(t));
  drawWave();
});
const endDrag = () => {
  if (!drag) return;
  // Shift / Alt 拖选一段：它成为查看与分析的范围
  if (drag.select && V.pending && V.pending[1] - V.pending[0] > 0.2) setSel(V.pending[0], V.pending[1], '选区');
  V.pending = null;
  drag = null;
  drawWave();
};
wave.addEventListener('pointerup', endDrag);
wave.addEventListener('pointercancel', endDrag);
wave.addEventListener('wheel', (e) => {
  if (!S.project) return;
  e.preventDefault();
  const c = timeAt(e);
  V.level = Math.max(0, Math.min(100, V.level + (e.deltaY < 0 ? 12 : -12)));
  applyZoom(c);
  refreshViewOnly();
}, { passive: false });

const refreshViewOnly = () => { drawWave(); renderLanes(); };

for (const btn of document.querySelectorAll('[data-avzoom]')) {
  btn.addEventListener('click', () => {
    V.level = Math.max(0, Math.min(100, V.level + (btn.dataset.avzoom === 'in' ? 20 : -20)));
    applyZoom();
    refreshViewOnly();
  });
}
$('av-zoom').addEventListener('input', () => {
  V.level = Number($('av-zoom').value);
  applyZoom();
  refreshViewOnly();
});
for (const btn of document.querySelectorAll('[data-avtab]')) {
  btn.addEventListener('click', () => { V.tab = btn.dataset.avtab; renderDetail(); });
}
for (const btn of document.querySelectorAll('[data-avai]')) {
  btn.addEventListener('click', () => { V.aiTab = btn.dataset.avai; renderAI(); });
}
$('btn-av-home').addEventListener('click', () => {
  const p = S.project;
  if (p) setSel(0, p.duration, '整片');
  V.tab = 'events';
  V.aiTab = 'result';
  refresh();
});
$('btn-av-import').addEventListener('click', () => $('file-input').click());
$('btn-av-analyze').addEventListener('click', () => { if (V.job) V.job.abort(); else runAnalysis(); });
$('btn-av-play').addEventListener('click', () => player.toggle());
$('btn-av-loop').addEventListener('click', () => {
  if (player.P.loop) player.loopRange(null);
  else if (V.sel) player.loopRange(V.sel.a, V.sel.b);
});
$('btn-av-mark').addEventListener('click', addMark);
$('btn-av-mute').addEventListener('click', () => { player.video.muted = !player.video.muted; syncTransport(); });
$('av-wave-wrap').append(el('div', { class: 'cv-hintbar', text: '点按 / 拖动播放 · Shift + 拖选择一段 · 滚轮缩放' }));

// 在这个视图里，空格 / P / M / Esc 直接作用于声音视图（焦点不在输入框时）
document.addEventListener('keydown', (e) => {
  if (S.view !== 'audio' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); e.stopImmediatePropagation(); player.toggle(); }
  else if (k === 'p') { e.preventDefault(); e.stopImmediatePropagation(); $('btn-av-loop').click(); }
  else if (k === 'm') { e.preventDefault(); e.stopImmediatePropagation(); addMark(); }
}, true);

let drawQueued = false;
function queueDraw() {
  if (drawQueued) return;
  drawQueued = true;
  setTimeout(() => { drawQueued = false; if (S.view === 'audio') { drawWave(); syncTransport(); } }, 0);
}

export function initAudioView() {
  new ResizeObserver(() => { if (S.view === 'audio') drawWave(); }).observe($('av-wave-wrap'));
  bus.on('change:view', (v) => {
    if (v !== 'audio') return;
    const p = S.project;
    if (p && !V.sel) V.sel = { a: 0, b: p.duration, title: '整片' };
    if (p) applyZoom();
    if (p) ensureLocal();
    queueDraw();
    refresh();
  });
  bus.on('change:time', () => { if (S.view === 'audio') queueDraw(); });
  bus.on('change:play', () => { if (S.view === 'audio') syncTransport(); });
  bus.on('loop', () => { if (S.view === 'audio') syncTransport(); });
  bus.on('peaks', () => { if (S.view === 'audio') drawWave(); });
  bus.on('projectReady', () => {
    V.sel = S.project ? { a: 0, b: S.project.duration, title: '整片' } : null;
    V.level = 0;
    V.thumbFor = null;
    $('av-thumb').getContext('2d').clearRect(0, 0, 56, 32);
    if (S.project) applyZoom();
    if (S.view === 'audio') { if (S.project) ensureLocal(); refresh(); }
  });
  bus.on('change:cuts', () => { if (S.view === 'audio') refresh(); });
  bus.on('change:audioReport', () => { if (S.view === 'audio') refresh(); });
  bus.on('change:lang', () => { if (S.view === 'audio') refresh(); });
}
