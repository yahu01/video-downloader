// 快捷键：全局 keydown → 动作表。弹窗打开时不响应编辑类快捷键
import { S, set, bus } from './bus.js';
import { isTextInput } from './util.js';
import { hasModal } from './ui.js';
import { acts } from './actions.js';
import * as player from './player.js';
import { setTool } from './timeline.js';
import { selectAllAssets, deleteSelectedAssets } from './assets.js';

export function initKeys() {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || hasModal()) return;
    // 正在输入（输入框、文本域、表格单元）时不抢快捷键，方向键 / Ctrl+A / Ctrl+B 等留给文本编辑
    if (isTextInput(e.target)) return;
    const k = e.key;
    const mod = e.ctrlKey || e.metaKey;
    const low = k.toLowerCase();
    const run = (fn) => { e.preventDefault(); fn(); };

    if (mod) {
      if (low === 'e') return run(() => bus.emit('openExport'));
      if (low === 'b') return run(() => acts.addCutAtPlayhead());
      if (low === 'a') return run(() => selectAllAssets(true));
      if (low === 'z') { bus.emit('canvasUndo', e.shiftKey); return; }
      return;
    }
    if (!k) return;

    switch (k) {
      case ' ': return run(() => acts.play());
      case 'Escape': acts.cancel(); return;
      case 'ArrowLeft':
        if (acts.nudge(-1)) return run(() => {});
        return run(() => (e.shiftKey ? seekBy(-1) : acts.stepBack()));
      case 'ArrowRight':
        if (acts.nudge(1)) return run(() => {});
        return run(() => (e.shiftKey ? seekBy(1) : acts.stepFwd()));
      case 'ArrowUp': return run(() => acts.prevCut());
      case 'ArrowDown': return run(() => acts.nextCut());
      case 'Home': return run(() => acts.goStart());
      case 'End': return run(() => acts.goEnd());
      case '+': case '=': return run(() => acts.zoomIn());
      case '-': case '_': return run(() => acts.zoomOut());
      case '0': return run(() => acts.zoomAll());
      case 'Delete': case 'Backspace': return run(() => deleteSelectedAssets());
      default: break;
    }
    if (e.altKey) return;
    switch (low) {
      case 'i': return run(() => (e.shiftKey ? acts.gotoIn() : acts.inPoint()));
      case 'o': return run(() => (e.shiftKey ? acts.gotoOut() : acts.outPoint()));
      case 'p': return run(() => acts.loop());
      case 'j': return run(() => acts.slow());
      case 'k': return run(() => acts.resetSpeed());
      case 'l': return run(() => (e.shiftKey ? acts.focus() : acts.fast()));
      case 'v': return run(() => setTool('select'));
      case 'z': return run(() => acts.zoom());
      case 'b': return run(() => acts.toggleBW());
      case 'f': if (e.shiftKey) return run(() => acts.toggleFalse()); return;
      case 'g': return run(() => acts.toggleGrid());
      case 'm': return run(() => (e.shiftKey ? bus.emit('action', 'clip') : acts.marker()));
      case 's': return run(() => (e.shiftKey ? acts.exportFrame() : bus.emit('action', 'still')));
      case 'c': if (e.shiftKey) return run(() => acts.copyFrame()); return;
      default:
    }
  });
}

function seekBy(sec) {
  player.seek(Math.max(0, S.t + sec));
}
