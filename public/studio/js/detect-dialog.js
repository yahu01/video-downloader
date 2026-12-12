// 镜头探测弹窗：探测范围 / 检测方式 / 敏感度 / 最短镜头 / 输出内容，带进度与取消
import { S } from './bus.js';
import { settings, saveSettings } from './settings.js';
import { el, fmtClock } from './util.js';
import * as player from './player.js';
import { setCuts, shotsOf } from './project.js';
import { detectShots, engineInfo } from './detect.js';
import { addStillAt, addClip, makeCollage, pruneAutoAssets } from './exporter.js';
import { modal, confirmDialog, toast } from './ui.js';

function seg(options, value, onPick) {
  const box = el('div', { class: 'seg sm' });
  for (const [key, label, disabled] of options) {
    const btn = el('button', { type: 'button', text: label, disabled: !!disabled, onclick: () => {
      for (const b of box.children) b.classList.toggle('on', b === btn);
      onPick(key);
    } });
    btn.classList.toggle('on', key === value);
    box.append(btn);
  }
  return box;
}

export function openDetectDialog() {
  const p = S.project;
  if (!p) return;
  const d = settings.detect;
  const hasSel = p.inPoint != null && p.outPoint != null && p.outPoint > p.inPoint;
  const state = {
    scope: hasSel ? 'sel' : 'all',
    mode: d.mode,
    sensitivity: d.sensitivity,
    minShot: d.minShot,
    outputs: { stills: true, clips: true, collage: false },
  };
  let running = null;

  const sensVal = el('span', { class: 'sens-val', text: d.sensitivity + '%' });
  const sens = el('input', { type: 'range', min: '0', max: '100', step: '1', value: String(d.sensitivity), 'aria-label': '敏感度' });
  sens.addEventListener('input', () => {
    state.sensitivity = Number(sens.value);
    sensVal.textContent = sens.value + '%';
  });
  const minShot = el('input', { type: 'number', min: '0', step: '0.1', value: String(d.minShot), 'aria-label': '最短镜头' });
  minShot.addEventListener('change', () => { state.minShot = Math.max(0, Number(minShot.value) || 0); });

  const out = (key, label, checked) => {
    const box = el('label', { class: 'check' });
    const chk = el('input', { type: 'checkbox' });
    chk.checked = checked;
    chk.addEventListener('change', () => { state.outputs[key] = chk.checked; });
    box.append(chk, label);
    return box;
  };
  const bar = el('div', { class: 'bar' });
  const liveText = el('span', { class: 'dim small', text: '' });
  const live = el('div', { class: 'detect-live' }, el('div', { class: 'progress' }, bar), liveText);
  live.hidden = true;

  const body = el('div', {},
    el('div', { class: 'detect-opt' },
      el('span', { class: 'lbl', text: '探测范围' }),
      seg([['all', '探测全片'], ['sel', hasSel ? `探测选区 ${fmtClock(p.inPoint)}–${fmtClock(p.outPoint)}` : '探测选区（先用 I / O 标记）', !hasSel]], state.scope, (k) => { state.scope = k; }),
      el('span', { class: 'lbl', text: '检测方式' }),
      seg([['fast', '速度优先'], ['precise', '精准优先']], state.mode, (k) => { state.mode = k; }),
      el('span', { class: 'lbl', text: '敏感度' }),
      el('div', { class: 'row' }, sens, sensVal),
      el('span', { class: 'lbl', text: '最短镜头' }),
      el('div', { class: 'row' }, minShot, el('span', { class: 'dim small', text: '秒 · 短于它的镜头会并入相邻镜头' })),
      el('span', { class: 'lbl', text: '引擎' }),
      el('span', { class: 'dim small', text: engineInfo() }),
      el('span', { class: 'lbl full', text: '输出内容' }),
      el('div', { class: 'out-chks full' },
        out('stills', '静帧', true), out('clips', '镜头片段', true), out('collage', '分镜拼图', false)),
    ),
    el('p', { class: 'dim small', style: 'margin-top:10px' }, '检测在浏览器本地完成，不上传视频。重新检测会更新时间线剪辑点，并替换上次自动生成的素材；手动添加的内容不受影响。'),
    live);

  const startBtn = el('button', { type: 'button', class: 'primary-btn', text: '开始探测' });
  const cancelBtn = el('button', { type: 'button', class: 'btn-line', text: '取消' });
  const m = modal({ title: '镜头探测', body, closable: false, foot: [cancelBtn, startBtn] });

  cancelBtn.addEventListener('click', () => {
    if (running) running.abort();
    else m.close();
  });
  startBtn.addEventListener('click', () => {
    if (running) running.abort();
    else run();
  });

  const setLive = (ratio, text) => {
    live.hidden = false;
    bar.style.width = ratio == null ? '100%' : Math.round(ratio * 100) + '%';
    bar.parentElement.classList.toggle('indeterminate', ratio == null);
    liveText.textContent = text;
  };

  async function run() {
    if (p.cuts.length && !(await confirmDialog({
      title: '重新检测',
      message: '将扫描整段视频并更新时间线剪辑点，上次检测自动生成的素材会被替换（手动编辑的分镜内容保留）。继续吗？',
      okText: '重新检测',
    }))) return;
    const ctl = new AbortController();
    running = ctl;
    startBtn.textContent = '取消探测';
    startBtn.classList.replace('primary-btn', 'btn-line');
    cancelBtn.disabled = true;
    const [a, b] = state.scope === 'sel' ? [p.inPoint, p.outPoint] : [0, p.duration];
    player.pause();
    try {
      const res = await detectShots(p, {
        start: a, end: b, sensitivity: state.sensitivity, minShot: state.minShot, mode: state.mode, signal: ctl.signal,
        onProgress: ({ ratio, t }) => setLive(ratio, `扫描视频结构… ${fmtClock(t)} / ${fmtClock(b)}`),
      });
      setLive(null, '整理镜头…');
      const added = setCuts(res.cuts, { sensitivity: state.sensitivity, mode: state.mode, engine: res.engine });
      saveSettings({ detect: { sensitivity: state.sensitivity, minShot: state.minShot, mode: state.mode } });
      const shots = shotsOf(p);
      await player.ensureShotThumbs(p, shots, { force: true });
      await pruneAutoAssets();
      const total = shots.length + (state.outputs.stills ? shots.length : 0);
      let done = 0;
      const tick = (label) => setLive(done / Math.max(1, total), label);
      if (state.outputs.clips) {
        for (const shot of shots) {
          await addClip(shot, { silent: true });
          done++;
          tick('存入镜头片段…');
        }
      }
      if (state.outputs.stills) {
        for (const shot of shots) {
          await addStillAt(shot.start + Math.min(0.06, (shot.end - shot.start) / 3), { label: `Shot ${shot.index} ${fmtClock(shot.start)}`, silent: true });
          done++;
          tick('截取镜头静帧…');
        }
      }
      if (state.outputs.collage) {
        setLive(null, '生成分镜拼图…');
        await makeCollage({ auto: true });
      }
      setLive(1, '完成');
      startBtn.textContent = '重新检测';
      toast(`检测到 ${added} 个剪辑点，全片共 ${shots.length} 个镜头`, 'ok');
    } catch (err) {
      if (err.name === 'AbortError') setLive(0, '已取消探测');
      else {
        console.warn(err);
        toast('镜头探测失败：' + err.message, 'err');
        setLive(0, '探测失败');
      }
      startBtn.textContent = '重新检测';
    } finally {
      running = null;
      startBtn.classList.replace('btn-line', 'primary-btn');
      cancelBtn.disabled = false;
      cancelBtn.textContent = '关闭';
    }
  }
}
