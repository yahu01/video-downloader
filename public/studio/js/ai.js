// AI 分析：单镜分析（看截图填分镜字段）、批量分析、整片分析（报告 + 补全分镜）、继续追问。
// 模型由用户自己的 API Key 提供（见 aiprovider.js）；没有 Key 时拉片、探测、导出照常可用
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { t } from './i18n.js';
import { SHOT_COLUMNS, BRAND } from './config.js';
import {
  $, el, icon, clear, fmtClock, fmtDur, fmtRange, stripExt, canvasToBlob, copyText, nextTick,
} from './util.js';
import * as player from './player.js';
import { shotsOf, shotByKey, shotMeta, updateShotField, removeCut, touch } from './project.js';
import { renderCollage } from './collage.js';
import { aiConfig, chat, chatJSON, FATAL_CODES, platformMode } from './aiprovider.js';
import { credits } from './studio-auth.js';
import { toast, confirmDialog } from './ui.js';
import { saveSettings } from './settings.js';
import { openSettings } from './dialogs.js';

const FIELDS = SHOT_COLUMNS.filter((c) => c.ai);
const LABEL = Object.fromEntries(SHOT_COLUMNS.map((c) => [c.key, c.label]));
// 本镜预计消耗的积分：与 analyzeShot 的截图数一致（<1.2s 取 1 帧，<4s 取 2 帧，其余 3 帧）
const shotCost = (shot) => {
  if (!shot) return 0;
  const fixed = parseInt(settings.ai.shotFrames, 10);
  if (Number.isFinite(fixed) && fixed >= 1) return Math.min(8, fixed);
  const dur = shot.end - shot.start;
  return dur < 1.2 ? 1 : dur < 4 ? 2 : 3;
};
const costHint = (n) => ` · ${t('预计')} ${n} ${t('积分')}`;
const batchCost = () => shotsOf().filter((s) => !shotMeta(s.key)?.aiDone).reduce((sum, s) => sum + shotCost(s), 0);
const SPEC = {
  content: '"content": 画面内容：人物、动作、环境、情绪，2–4 句话',
  shotSize: '"shotSize": 景别与构图，如「中景 · 三分法 · 浅景深」（10–30 字）',
  lighting: '"lighting": 布光与影调，如「侧逆光 · 暖色调 · 高反差」（10–30 字）',
  style: '"style": 画面风格，如「写实纪录片 / 商业广告 / 赛博朋克」（10–30 字）',
  camera: '"camera": 机位与运镜，如「低角度 · 缓慢推近」（10–30 字）',
  tone: '"tone": 色调，如「冷蓝调 / 暖黄复古 / 高饱和」（10–30 字）',
  voice: '"voice": 声音，如「环境自然声 / 旁白 / 节奏配乐 / 静音」（10–30 字）',
  aiPrompt: '"aiPrompt": 可用于 AI 视频生成的描述词，英文或中文短句，概括画面主体、镜头与环境（20–60 字）',
};
const pad2 = (n) => String(n).padStart(2, '0');
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// 允许 AI 填写的列：列在显示、且「列设置 › AI 可填写」里勾了
const aiFields = () => FIELDS.filter((c) => settings.columns[c.key] && settings.ai.fill[c.key] !== false).map((c) => c.key);
const styleText = () => (settings.ai.style || '').trim();
// 输出语言：默认中文；选英文时在提示词末尾加一条硬性要求（标签也用英文）
const langText = () => (settings.ai.outputLang === 'en'
  ? 'All output must be written in English, including every field value and the tags array.'
  : '');

// 把模型结果写进一个镜头。force：覆盖已有内容；否则只填空着的字段
function applyShot(key, data, fields, force) {
  const meta = shotMeta(key, true);
  if (!meta) return 0;
  let wrote = 0;
  for (const f of fields) {
    const v = str(data[f]);
    if (!v || (!force && meta[f])) continue;
    updateShotField(key, f, v);
    wrote++;
  }
  const tags = (Array.isArray(data.tags) ? data.tags : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 8);
  if (tags.length) {
    updateShotField(key, 'tags', force ? [...new Set(tags)] : [...new Set([...(meta.tags || []), ...tags])]);
    wrote++;
  }
  if (wrote) updateShotField(key, 'aiDone', true);
  return wrote;
}

// ---- 单镜分析 ----
export async function analyzeShot(shot, { force = false, signal } = {}) {
  if (!S.project || !shot) return null;
  const fields = aiFields();
  if (!fields.length) throw new Error('没有可由 AI 填写的列：在分镜表右上「列设置 › AI 可填写」里勾选');
  if (!force && shotMeta(shot.key)?.aiDone) return null;
  const dur = shot.end - shot.start;
  const fixed = parseInt(settings.ai.shotFrames, 10);
  const marks = Number.isFinite(fixed) && fixed >= 1
    ? Array.from({ length: Math.min(8, fixed) }, (_, i) => (i + 0.5) / Math.min(8, fixed))
    : dur < 1.2 ? [0.5] : dur < 4 ? [0.25, 0.75] : [0.12, 0.5, 0.88];
  const parts = [{
    type: 'text',
    text: `这是影片里的一个镜头：第 ${shot.index} 镜，时长 ${dur.toFixed(1)} 秒，时间 ${fmtRange(shot.start, shot.end)}。` +
      (marks.length > 1 ? `下面是按时间顺序截取的 ${marks.length} 帧画面。` : '下面是这个镜头的一帧画面。'),
  }];
  for (const k of marks) {
    const c = await player.grabCanvas(shot.start + dur * k, 512).catch(() => null);
    if (c) parts.push({ type: 'image', data: await canvasToBlob(c, 'image/jpeg', 0.8) });
  }
  if (parts.length < 2) throw new Error('取不到这个镜头的画面');
  const sys = [
    '你是专业的影视拉片助手。根据截图，用简洁、具体、面向创作者的中文描述这个镜头。',
    '只输出一个 JSON 对象，不要解释、不要 markdown 代码块。字段：',
    ...fields.map((f) => SPEC[f]),
    '"tags": 3–5 个短标签组成的数组，例如 ["手持", "逆光", "特写"]',
    '看不准的字段填空字符串，不要编造。',
    styleText() ? '分析视角 / 风格要求：' + styleText() : '',
    langText(),
  ].filter(Boolean).join('\n');
  const data = await chatJSON({ signal, messages: [{ role: 'system', content: sys }, { role: 'user', content: parts }] });
  applyShot(shot.key, data, fields, force);
  bus.emit('ai:done', { key: shot.key });
  return data;
}

// ---- 批量分析：还没分析过的镜头逐个来，三路并发 ----
export async function analyzeBatch({ force = false, signal, onProgress } = {}) {
  const todo = shotsOf().filter((s) => force || !shotMeta(s.key)?.aiDone);
  const queue = [...todo];
  const before = credits();
  let done = 0;
  let failed = 0;
  let fatal = null;       // 致命错误（没积分 / 没登录 / 没 Key）：记下来，所有 worker 一起停
  const worker = async () => {
    while (queue.length && !signal?.aborted && !fatal) {
      const shot = queue.shift();
      try {
        await analyzeShot(shot, { force, signal });
      } catch (err) {
        if (err.name === 'AbortError' || FATAL_CODES.has(err.code)) { fatal = err; return; }
        failed++;
        console.warn('镜头分析失败', shot.index, err);
      }
      done++;
      onProgress?.(done / Math.max(1, todo.length), shot.index);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (fatal) throw fatal;
  // 平台积分模式下，报一下这一批实际花了多少积分
  const spent = platformMode() ? Math.max(0, before - credits()) : 0;
  return { total: todo.length, failed, spent };
}

// ---- 整片分析 ----
function shotLines(shots, fields) {
  return shots.map((s) => {
    const m = shotMeta(s.key) || {};
    const info = fields.map((f) => (m[f] ? `${LABEL[f]}：${m[f]}` : '')).filter(Boolean).join('；');
    return `Shot ${pad2(s.index)} | ${fmtClock(s.start)}–${fmtClock(s.end)} | ${fmtDur(s.end - s.start)}${info ? ' | ' + info : ''}`;
  });
}

export async function analyzeFilm({ signal, onProgress } = {}) {
  const p = S.project;
  if (!p) return null;
  const shots = shotsOf(p);
  if (!shots.length) throw new Error('需先有镜头：请先执行「镜头探测」');
  const config = aiConfig();
  const fields = aiFields();
  // 画面：每镜一帧，最多 24 镜，拼成带镜号的画面总览图（每张最多 12 格）
  const stride = Math.max(1, Math.ceil(shots.length / 24));
  const pick = shots.filter((_, i) => i % stride === 0).slice(0, 24);
  const items = [];
  for (let i = 0; i < pick.length; i++) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
    const s = pick[i];
    const c = await player.grabCanvas(s.start + Math.min(0.06, (s.end - s.start) / 3), 480).catch(() => null);
    if (c) items.push({ image: c, caption: [`Shot ${pad2(s.index)}`, fmtRange(s.start, s.end)] });
    onProgress?.(0.05 + 0.2 * ((i + 1) / pick.length), `截取镜头画面 ${i + 1}/${pick.length}`);
    if (i % 4 === 3) await nextTick();
  }
  const sheets = [];
  for (let i = 0; i < items.length; i += 12) sheets.push(await renderCollage(items.slice(i, i + 12), { columns: 4, width: 1600 }));
  // 还没有任何描述的镜头，请模型顺带补上
  const need = fields.length ? shots.filter((s) => !fields.some((f) => shotMeta(s.key)?.[f])).slice(0, 150) : [];
  const sys = [
    '你是资深的导演和拉片讲师。下面给你一部影片（短片、广告或片段）的镜头清单和部分画面截图，请完成整体分析。',
    '只输出一个 JSON 对象，不要解释、不要 markdown 代码块。字段：',
    '"overview": 影片概括（150–300 字）：类型、主题、目标观众、核心创意',
    '"structure": 叙事结构与节奏，分 3–6 段：[{"start": 起始秒数, "end": 结束秒数, "title": "段落名", "text": "这一段的作用与手法（50–120 字）"}]，起止时间参照镜头清单',
    '"style": 视听风格（100–200 字）：影调、色彩、镜头语言、节奏、声音',
    '"takeaways": 可借鉴之处，3–6 条，每条一句话',
    need.length ? `"shots": 为下列还没有描述的镜头补充分镜：[{"index": 镜号, ${fields.map((f) => `"${f}": "…"`).join(', ')}}]。需要补的镜号共 ${need.length} 个：${need.slice(0, 60).map((s) => s.index).join('、')}${need.length > 60 ? ' 等' : ''}；只写画面总览图里看得到的镜头，看不到的镜号省略` : '',
    styleText() ? '分析视角 / 风格要求：' + styleText() : '',
    langText(),
  ].filter(Boolean).join('\n');
  const lines = shotLines(shots, fields);
  const user = [
    `影片：《${stripExt(p.name)}》，时长 ${fmtClock(p.duration)}，${p.width}×${p.height}，共 ${shots.length} 个镜头。`,
    '镜头清单：',
    ...lines,
    sheets.length ? `随附 ${sheets.length} 张画面总览图（每格标了镜号和时间）。` : '',
  ].filter(Boolean).join('\n');
  const parts = [{ type: 'text', text: user }];
  for (const b of sheets) parts.push({ type: 'image', data: b });
  onProgress?.(0.3, 'AI 正在分析整片…');
  const data = await chatJSON({ signal, timeout: 300, messages: [{ role: 'system', content: sys }, { role: 'user', content: parts }] });

  const structure = (Array.isArray(data.structure) ? data.structure : [])
    .map((seg) => ({
      start: Number(seg.start) || 0, end: Number(seg.end) || 0,
      title: str(seg.title), note: str(seg.text || seg.note),
    }))
    .filter((s) => s.title || s.note)
    .sort((a, b) => a.start - b.start);
  p.report = {
    overview: str(data.overview),
    structure,
    style: str(data.style),
    takeaways: (Array.isArray(data.takeaways) ? data.takeaways : []).map((x) => str(x)).filter(Boolean).slice(0, 12),
    chat: [],
    model: config.model,
    at: Date.now(),
  };
  let filled = 0;
  for (const s of Array.isArray(data.shots) ? data.shots : []) {
    const shot = shots.find((x) => x.index === Number(s.index));
    if (shot && applyShot(shot.key, s, fields, false)) filled++;
  }
  touch();
  bus.emit('change:report');
  return { report: p.report, filled };
}

// ---- 继续追问 ----
function filmContext() {
  const p = S.project;
  const r = p.report;
  return [
    `影片：《${stripExt(p.name)}》，时长 ${fmtClock(p.duration)}，共 ${shotsOf(p).length} 个镜头。`,
    `影片概括：${r.overview || '（暂无）'}`,
    `视听风格：${r.style || '（暂无）'}`,
    '叙事结构：',
    ...r.structure.map((s) => `- ${fmtRange(s.start, s.end || p.duration)} ${s.title}：${s.note}`),
    '镜头清单：',
    ...shotLines(shotsOf(p), aiFields()),
  ].join('\n');
}

export async function askFilm(question, { signal } = {}) {
  const p = S.project;
  if (!p?.report) throw new Error('请先做整片分析');
  const messages = [{
    role: 'system',
    content: '你是资深的导演和拉片讲师。根据下面这部影片的拉片资料回答问题，用中文，条理清晰；' +
      '提到具体镜头时写上镜号和时间码；资料里没有的不要编造。' +
      (settings.ai.outputLang === 'en' ? ' Answer in English.' : '') + '\n\n' + filmContext(),
  }];
  for (const item of p.report.chat.slice(-8)) {
    messages.push({ role: 'user', content: item.q }, { role: 'assistant', content: item.a });
  }
  messages.push({ role: 'user', content: question });
  const answer = (await chat({ signal, messages })).trim();
  p.report.chat.push({ q: question, a: answer });
  touch();
  bus.emit('change:report');
  return answer;
}

export function reportText() {
  const p = S.project;
  const r = p?.report;
  if (!r) return '';
  const out = [`《${stripExt(p.name)}》整片分析`, '', '【影片概括】', r.overview || '', ''];
  if (r.structure?.length) {
    out.push('【叙事结构与节奏】');
    r.structure.forEach((s, i) => out.push(`${i + 1}. ${fmtRange(s.start, s.end || p.duration)} ${s.title}`, `   ${s.note}`));
    out.push('');
  }
  out.push('【视听风格】', r.style || '', '');
  if (r.takeaways?.length) out.push('【可借鉴之处】', ...r.takeaways.map((x, i) => `${i + 1}. ${x}`), '');
  out.push(`由 ${BRAND.name} 生成${r.model ? ' · ' + r.model : ''}`);
  return out.join('\n');
}

// ---- 面板 ----
const INPUTS = [['f-content', 'content'], ['f-shotSize', 'shotSize'], ['f-camera', 'camera'], ['f-lighting', 'lighting'], ['f-note', 'note']];
let job = null;            // 正在跑的任务（同一时间只跑一个）
let editKey = null;        // 输入框获得焦点时所在的镜头：失焦保存时播放头可能已经移到别的镜头

const currentShot = () => (S.project ? shotByKey(S.shotKey) || shotsOf()[0] || null : null);

function setProgress(id, ratio, text) {
  const box = typeof id === 'string' ? $(id) : id;
  box.hidden = ratio == null;
  if (ratio == null) return;
  box.querySelector('.bar').style.width = Math.max(0, Math.min(100, ratio)) + '%';
  const label = box.querySelector('span');
  if (label && text) label.textContent = text;
}

function fail(err) {
  if (err?.name === 'AbortError') return;
  console.warn(err);
  const code = err?.code;
  // 没积分 / 没登录：账号模块已经弹了充值或登录引导，这里不再叠一条报错
  if (code === 'NO_CREDITS' || code === 'LOGIN_REQUIRED') return;
  if (code === 'NO_KEY' || code === 'NO_URL' || code === 'NO_PLATFORM') {
    toast(code === 'NO_PLATFORM' ? err.message : '请先在「偏好设置 › AI」里填写 API Key', 'warn', 6000);
    openSettings('ai');
    return;
  }
  toast('AI 分析失败：' + (err?.message || '未知错误'), 'err', 7000);
}

function begin() {
  job?.abort();
  job = new AbortController();
  return job;
}
const end = (ctl) => { if (job === ctl) job = null; };

// 按钮换成「进行中」的样子；on = false 时恢复原来的内容
function busyBtn(btn, on, text) {
  btn.classList.toggle('btn-running', on);
  if (on) {
    btn.dataset.idle ||= btn.innerHTML;
    btn.innerHTML = text;
  } else if (btn.dataset.idle) {
    btn.innerHTML = btn.dataset.idle;
  }
}

export function syncShotPanel() {
  const p = S.project;
  const shot = currentShot();
  const has = !!p;
  const busy = !!job;
  // 「分析本镜」「批量分析」在运行期间保持可点：再点一次 = 停止
  $('btn-ai-shot').disabled = !has;
  $('btn-ai-all').disabled = !has;
  for (const id of ['btn-ai-prev', 'btn-ai-next', 'btn-ai-fav', 'btn-ai-del']) $(id).disabled = !has || busy;
  if (shot) {
    $('ai-shot-title').textContent = `Shot ${pad2(shot.index)}`;
    $('ai-shot-tc').textContent = `${fmtRange(shot.start, shot.end)} · ${fmtDur(shot.end - shot.start)}` +
      (platformMode() ? costHint(shotCost(shot)) : '');
  } else {
    $('ai-shot-title').textContent = has ? '全片' : '—';
    $('ai-shot-tc').textContent = has ? '还没有剪辑点：做一次「镜头探测」或手动添加切点' : '导入视频后开始';
  }
  // 批量分析按钮上标出还没分析过的镜头总共要多少积分
  $('btn-ai-all').title = has && platformMode() ? `${t('预计')} ${batchCost()} ${t('积分')}` : '';
  const meta = (shot && shotMeta(shot.key)) || {};
  const active = document.activeElement;
  for (const [id, field] of INPUTS) {
    const input = $(id);
    // 正在编辑的那个输入框不动（它属于获得焦点时的那个镜头）
    if (input !== active) input.value = meta[field] || '';
    input.closest('.fld').hidden = !settings.columns[field];
  }
  renderTags(meta.tags || []);
  const fav = $('btn-ai-fav');
  fav.classList.toggle('on', !!meta.favorite);
  fav.title = meta.favorite ? '取消收藏' : '收藏此镜头';
  $('btn-ai-del').disabled = !has || busy || !shot?.nextCut;
  $('btn-ai-del').title = shot?.nextCut ? '去掉这个镜头结尾的剪辑点，与下一镜合并' : '最后一个镜头没有可合并的下一镜';
}

function renderTags(tags) {
  const box = $('ai-tags');
  clear(box);
  const shot = currentShot();
  if (!tags.length) {
    box.append(el('span', { class: 'dim small', text: shot ? '暂无标签' : '—' }));
    return;
  }
  for (const tag of tags) {
    box.append(el('span', { class: 'chip' }, tag,
      el('button', { type: 'button', title: '删除标签', disabled: !shot, onclick: () => updateShotField(shot.key, 'tags', tags.filter((x) => x !== tag)) }, icon('close'))));
  }
}

function addTag() {
  const shot = currentShot();
  const value = $('ai-tag-input').value.trim();
  if (!shot || !value) return;
  const tags = shotMeta(shot.key, true)?.tags || [];
  if (!tags.includes(value)) updateShotField(shot.key, 'tags', [...tags, value]);
  $('ai-tag-input').value = '';
  $('ai-tag-input').focus();
}

export function syncFilmPanel() {
  const p = S.project;
  const r = p?.report;
  const hasShots = !!p && shotsOf(p).length > 0;
  $('film-empty').hidden = !!r;
  $('film-body').hidden = !r;
  $('btn-ai-film').disabled = !hasShots || !!job;
  // 整片分析：画面总览图张数 = 消耗的积分（每张图 1 积分）
  let filmCost = 0;
  if (hasShots) {
    const n = shotsOf(p).length;
    const stride = Math.max(1, Math.ceil(n / 24));
    filmCost = Math.ceil(Math.min(24, Math.ceil(n / stride)) / 12);
  }
  $('film-hint').textContent = !p ? '导入视频后开始'
    : hasShots ? `将读取 ${shotsOf(p).length} 个镜头的画面与分镜信息，生成报告并补全分镜` +
      (platformMode() ? costHint(filmCost) : '')
    : '需先有镜头：请先执行「镜头探测」';
  if (!r) return;
  $('film-overview').textContent = r.overview || '（暂无）';
  $('film-style').textContent = r.style || '（暂无）';
  const st = $('film-structure');
  clear(st);
  if (!r.structure?.length) st.append(el('p', { class: 'ai-empty', text: '（暂无）' }));
  for (const seg of r.structure) {
    const chip = el('span', { class: 'tcchip', title: '跳到这一段', onclick: () => player.seek(seg.start || 0) }, fmtRange(seg.start || 0, seg.end || p.duration));
    st.append(el('div', { class: 'ai-st' },
      el('div', { class: 'row', style: 'gap:8px' }, el('span', { class: 'st-title', text: seg.title || '（未命名）' }), chip),
      seg.note ? el('p', { text: seg.note }) : null));
  }
  const tk = $('film-takeaways');
  clear(tk);
  for (const item of r.takeaways || []) tk.append(el('li', { text: item }));
  const chat = $('film-chat');
  clear(chat);
  for (const item of r.chat || []) {
    chat.append(el('div', { class: 'qa' }, el('div', { class: 'q', text: item.q }), el('div', { class: 'a', text: item.a })));
  }
  if (!(r.chat || []).length) chat.append(el('p', { class: 'ai-empty', text: '可以追问布光、机位、节奏、如何复刻等问题' }));
}

async function runShot(force = false) {
  const shot = currentShot();
  if (!shot) return;
  const ctl = begin();
  const btn = $('btn-ai-shot');
  busyBtn(btn, true, '停止');
  setProgress('ai-progress', 50, `Shot ${pad2(shot.index)} 分析中…`);
  syncShotPanel();
  try {
    await analyzeShot(shot, { force, signal: ctl.signal });
  } catch (err) {
    fail(err);
  } finally {
    end(ctl);
    busyBtn(btn, false);
    setProgress('ai-progress', null);
    syncShotPanel();
    syncFilmPanel();
  }
}

async function runBatch() {
  if (!S.project) return;
  const ctl = begin();
  const btn = $('btn-ai-all');
  busyBtn(btn, true, '停止');
  let last = 0;
  try {
    const res = await analyzeBatch({
      signal: ctl.signal,
      onProgress: (ratio, index) => {
        const now = performance.now();
        if (now - last > 150 || ratio >= 1) {
          last = now;
          setProgress('ai-progress', Math.round(ratio * 100), `批量分析 · 当前 Shot ${pad2(index)} · ${Math.round(ratio * 100)}%`);
        }
      },
    });
    if (!ctl.signal.aborted) {
      if (!res.total) toast('所有镜头都已分析过');
      else toast(`批量分析完成：${res.total - res.failed} 个成功${res.failed ? `，${res.failed} 个失败` : ''}${res.spent ? `，消耗 ${res.spent} 积分` : ''}`, res.failed ? 'warn' : 'ok', 5000);
    }
  } catch (err) {
    fail(err);
  } finally {
    end(ctl);
    busyBtn(btn, false);
    setProgress('ai-progress', null);
    syncShotPanel();
  }
}

async function runFilm() {
  if (!S.project) return;
  const ctl = begin();
  const rerun = $('btn-film-rerun');
  busyBtn(rerun, true, '停止');
  setProgress('film-progress', 2, '准备中…');
  syncFilmPanel();
  try {
    const { filled } = await analyzeFilm({
      signal: ctl.signal,
      onProgress: (ratio, text) => setProgress('film-progress', ratio * 100, text),
    });
    if (!ctl.signal.aborted) {
      setProgress('film-progress', 100, '完成');
      toast(filled ? `整片分析完成，并补全了 ${filled} 个镜头的分镜` : '整片分析完成', 'ok', 5000);
      set({ aiMode: 'film' });
    }
  } catch (err) {
    fail(err);
  } finally {
    end(ctl);
    busyBtn(rerun, false);
    setProgress('film-progress', null);
    syncFilmPanel();
  }
}

async function runAsk(text) {
  const question = (text ?? $('film-ask').value).trim();
  if (!question || job) return;
  $('film-ask').value = '';
  const ctl = begin();
  const btn = $('btn-film-send');
  busyBtn(btn, true, '思考中…');
  setProgress('film-progress', 100, 'AI 正在回答…');
  const chatBox = $('film-chat');
  const typing = el('div', { class: 'qa' }, el('div', { class: 'q', text: question }), el('div', { class: 'a dim', text: '思考中…' }));
  chatBox.append(typing);
  chatBox.parentElement.scrollTop = chatBox.parentElement.scrollHeight;
  try {
    await askFilm(question, { signal: ctl.signal });
  } catch (err) {
    fail(err);
    typing.remove();
  } finally {
    end(ctl);
    busyBtn(btn, false);
    setProgress('film-progress', null);
    syncFilmPanel();
    chatBox.parentElement.scrollTop = chatBox.parentElement.scrollHeight;
  }
}

export function initAI() {
  for (const [id, field] of INPUTS) {
    const input = $(id);
    input.addEventListener('focus', () => { editKey = currentShot()?.key || null; });
    const save = () => {
      const value = input.value.trim();
      if (editKey && (shotMeta(editKey)?.[field] || '') !== value) updateShotField(editKey, field, value);
    };
    // 回车（单行输入框）先保存；失焦时再保存一次，并把输入框切回当前镜头的内容
    input.addEventListener('change', save);
    input.addEventListener('blur', () => {
      save();
      editKey = null;
      syncShotPanel();
    });
  }
  const style = $('ai-style-text');
  style.value = settings.ai.style || '';
  style.addEventListener('change', () => saveSettings({ ai: { style: style.value } }));
  style.addEventListener('keydown', (e) => e.stopPropagation());

  $('btn-ai-tag').addEventListener('click', addTag);
  $('ai-tag-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addTag(); }
  });
  $('btn-ai-shot').addEventListener('click', () => {
    if (job) { job.abort(); return; }          // 分析中再点一次 = 停止
    runShot(shotMeta(currentShot()?.key)?.aiDone ? true : false);
  });
  $('btn-ai-all').addEventListener('click', () => { if (job) job.abort(); else runBatch(); });
  $('btn-ai-prev').addEventListener('click', () => player.gotoShot(-1));
  $('btn-ai-next').addEventListener('click', () => player.gotoShot(1));
  $('btn-ai-copy').addEventListener('click', async () => {
    const shot = currentShot();
    if (!shot) return;
    const m = shotMeta(shot.key) || {};
    const text = [m.content, m.shotSize && `景别：${m.shotSize}`, m.lighting && `灯光：${m.lighting}`, m.style && `风格：${m.style}`, m.camera && `运镜：${m.camera}`, m.tone && `色调：${m.tone}`, m.voice && `声音：${m.voice}`, m.aiPrompt && `AI描述词：${m.aiPrompt}`].filter(Boolean).join('\n');
    if (text && (await copyText(text))) toast('已复制', 'ok');
    else toast('没有可复制的内容');
  });
  $('btn-ai-fav').addEventListener('click', () => {
    const shot = currentShot();
    if (shot) updateShotField(shot.key, 'favorite', !shotMeta(shot.key)?.favorite);
  });
  $('btn-ai-del').addEventListener('click', async () => {
    // 「删除此镜头」= 去掉它结尾的剪辑点，与下一镜合并
    const shot = currentShot();
    if (!shot?.nextCut) return;
    if (await confirmDialog({ title: '删除此镜头', message: `将移除 ${fmtRange(shot.start, shot.end)} 结尾的剪辑点，这个镜头与下一镜合并。`, okText: '删除', danger: true })) {
      removeCut(shot.nextCut.id);
    }
  });

  $('btn-ai-film').addEventListener('click', () => { if (!job) runFilm(); });
  $('btn-film-rerun').addEventListener('click', () => { if (job) job.abort(); else runFilm(); });
  $('btn-film-copy').addEventListener('click', async () => { if (await copyText(reportText())) toast('已复制整片分析', 'ok'); });
  $('btn-film-export').addEventListener('click', () => bus.emit('exportDoc', 'film'));
  $('btn-film-send').addEventListener('click', () => runAsk());
  $('film-ask').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); runAsk(); }
  });

  bus.on('projectReady', () => { editKey = null; syncShotPanel(); syncFilmPanel(); });
  bus.on('change:select', syncShotPanel);
  bus.on('ai:availability', () => { syncShotPanel(); syncFilmPanel(); });
  bus.on('change:cuts', () => { syncShotPanel(); syncFilmPanel(); });
  bus.on('change:shotfield', syncShotPanel);
  bus.on('change:report', syncFilmPanel);
  bus.on('change:lang', () => { syncShotPanel(); syncFilmPanel(); });
  bus.on('change:settings', (patch) => {
    if (patch?.columns || patch?.ai?.fill) syncShotPanel();
    if (patch?.ai?.style != null) style.value = patch.ai.style;
  });
  bus.on('ai:shot', (key) => {
    // 分镜表 / 故事板右键「AI 分析本镜」：先选中再分析
    const shot = shotByKey(key);
    if (!shot) return;
    set({ shotKey: key, rightTab: 'ai', aiMode: 'shot' });
    if (!job) runShot(true);
  });
}
