// 动作表：走带按钮、快捷键、右键菜单触发的动作都集中在这里
import { S, set, bus } from './bus.js';
import { settings } from './settings.js';
import { $, copyText, fmtTC } from './util.js';
import * as player from './player.js';
import { timeline, nudgeArmed, disarmCut, setTool } from './timeline.js';
import { addMarker, updateMarker, removeMarker, setIn, setOut, clearInOut, addCut } from './project.js';
import { toast, menu, promptDialog, confirmDialog } from './ui.js';
import { lang, setLang } from './i18n.js';
import { exportFrameNow, addStill, addCurrentClip } from './exporter.js';
import { openDetectDialog } from './detect-dialog.js';
import { openSettings, openShortcuts, openHelp, openLibrary } from './dialogs.js';

const needProject = () => {
  if (!S.project) toast('请先导入视频');
  return !S.project;
};

// ---- 走带 ----
const acts = {
  goStart: () => player.seek(0),
  goEnd: () => player.seek(player.P.duration),
  prevCut: () => player.jumpCut(-1),
  nextCut: () => player.jumpCut(1),
  play: () => player.toggle(),
  stepBack: () => player.step(-1),
  stepFwd: () => player.step(1),
  slow: () => player.nudgeSpeed(-0.1),
  fast: () => player.nudgeSpeed(0.1),
  resetSpeed: () => player.resetSpeed(),
  loop: () => player.toggleLoop(),
  zoom: () => player.toggleZoom(),
  gotoShot: (dir) => player.gotoShot(dir),

  // ---- 画面辅助 ----
  aids(btn) {
    const a = player.P.aids;
    const item = (label, on, run) => ({ label, icon: on ? 'check' : null, on: run });
    const r = btn?.getBoundingClientRect();
    menu([
      item('黑白预览  B', a.bw, () => acts.toggleBW()),
      item('伪色图  Shift+F', a.falseColor, () => acts.toggleFalse()),
      item('三分网格  G', a.grid, () => acts.toggleGrid()),
      item('安全框', a.safe, () => acts.toggleSafe()),
      item('字幕叠加', a.subs, () => acts.toggleSubs()),
      '-',
      { label: '悬浮示波', icon: 'audio', on: null },
      ...[['off', '关闭'], ['luma', '亮度波形'], ['parade', 'RGB 分量'], ['vector', '矢量图']].map(([mode, label]) =>
        ({ label: '　' + label, icon: a.scope === mode ? 'check' : null, on: () => acts.setScope(mode) })),
    ], 0, 0, r);
  },
  toggleBW: () => player.setAid('bw', !player.P.aids.bw),
  toggleFalse: () => player.setAid('falseColor', !player.P.aids.falseColor),
  toggleGrid: () => player.setAid('grid', !player.P.aids.grid),
  toggleSafe: () => player.setAid('safe', !player.P.aids.safe),
  toggleSubs: () => player.setAid('subs', !player.P.aids.subs),
  setScope: (mode) => player.setAid('scope', mode),
  syncAids() {
    $('btn-loop').classList.toggle('on', !!player.P.loop);
  },

  // ---- 标记 / 入出点 / 剪辑点 ----
  marker() {
    if (needProject()) return;
    const wasPlaying = S.playing;
    const m = addMarker(S.t);
    if (settings.markerPause && wasPlaying) player.pause();
    bus.emit('status', `已添加标记 ${fmtTC(m.t, S.project.fps)}`);
  },
  async editMarker(id) {
    const m = S.project?.markers.find((x) => x.id === id);
    if (!m) return;
    const label = await promptDialog({ title: '编辑标记', label: `时间 ${fmtTC(m.t, S.project.fps)}`, value: m.label, placeholder: '标记名称（可留空）' });
    if (label !== null) updateMarker(id, { label });
  },
  removeMarker: (id) => removeMarker(id),
  async clearMarkers() {
    if (!S.project?.markers.length) return;
    if (await confirmDialog({ title: '清除所有标记', message: `确定删除全部 ${S.project.markers.length} 个标记？`, danger: true, okText: '清除' })) {
      S.project.markers = [];
      bus.emit('change:markers');
    }
  },
  inPoint: () => { if (!needProject()) setIn(player.snapTo(S.t)); },
  outPoint: () => { if (!needProject()) setOut(player.snapTo(S.t)); },
  gotoIn: () => { if (S.project?.inPoint != null) player.seek(S.project.inPoint); },
  gotoOut: () => { if (S.project?.outPoint != null) player.seek(S.project.outPoint); },
  clearSelection: () => clearInOut(),
  addCutAtPlayhead: () => {
    if (needProject()) return;
    const cut = addCut(S.t);
    if (cut) bus.emit('status', `已在 ${fmtTC(cut.t, S.project.fps)} 添加剪辑点`);
    else toast('这里已经有剪辑点了');
  },

  // ---- 时间线 ----
  zoomIn: () => timeline.zoomBy(1.5),
  zoomOut: () => timeline.zoomBy(1 / 1.5),
  zoomAll: () => timeline.zoomAll(),
  focus: () => timeline.focusSelection(),
  toolSelect: () => setTool('select'),
  nudge: (dir) => nudgeArmed(dir),
  cancel() {
    if (disarmCut()) return true;
    if (S.assetsSel.size) { set({ assetsSel: new Set() }); return true; }
    if (S.project && (S.project.inPoint != null || S.project.outPoint != null)) { clearInOut(); return true; }
    return false;
  },

  // ---- 素材 ----
  still() {
    if (needProject()) return;
    addStill().then((ok) => { if (ok) bus.emit('status', `已存入静帧 ${fmtTC(S.t, S.project.fps)}`); });
  },
  exportFrame: () => exportFrameNow(),
  clip: () => { if (!needProject()) addCurrentClip(); },
  export: () => bus.emit('openExport'),
  mp3: () => bus.emit('exportMp3'),
  copyFrame: async () => {
    if (needProject()) return;
    const blob = await player.captureStill();
    if (!blob) return toast('当前画面不可用', 'err');
    const png = await new Promise((r) => {
      const c = document.createElement('canvas');
      c.width = player.video.videoWidth; c.height = player.video.videoHeight;
      c.getContext('2d').drawImage(player.video, 0, 0);
      c.toBlob(r, 'image/png');
    });
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); toast('当前帧已复制到剪贴板', 'ok'); }
    catch { toast('复制失败：浏览器未授予剪贴板权限', 'err'); }
  },
  async copyTimeLink() {
    if (needProject()) return;
    const url = `${location.origin + location.pathname}?p=${encodeURIComponent(S.project.videoId)}&t=${S.t.toFixed(3)}`;
    if (await copyText(url)) toast('时间链接已复制', 'ok');
  },
  detect: () => { if (!needProject()) openDetectDialog(); },

  // ---- 顶栏 ----
  exportMenu(anchor) {
    if (!S.project) return needProject();
    const r = anchor.getBoundingClientRect();
    menu([
      { label: '整片分析 · Word', icon: 'text', disabled: !S.project.report, on: () => bus.emit('exportDoc', 'film') },
      { label: '镜头与画面记录 · Word', icon: 'text', on: () => bus.emit('exportDoc', 'shots') },
      { label: '分镜脚本 · Excel', icon: 'table', on: () => bus.emit('exportDoc', 'sheet') },
      { label: '分镜网页 · HTML', icon: 'globe', on: () => bus.emit('exportDoc', 'html') },
      '-',
      { label: '导出片段 / 帧 / 音频…', icon: 'export', kbd: 'Ctrl+E', on: () => bus.emit('openExport') },
    ], 0, 0, r);
  },
  settings: () => openSettings(),
  shortcuts: () => openShortcuts(),
  help: () => openHelp(),
  library: () => openLibrary(),
  toggleLang: () => setLang(lang() === 'en' ? 'zh' : 'en'),
  nextLangLabel: () => (lang() === 'en' ? '中文' : 'EN'),
};

bus.on('action', (name, arg) => acts[name]?.(arg));
bus.on('editMarker', (id) => acts.editMarker(id));
bus.on('removeMarker', (id) => acts.removeMarker(id));
bus.on('clearMarkers', () => acts.clearMarkers());

export { acts };
