// 入口：按顺序初始化各模块；window.Studio 暴露给控制台做排查
import { $ } from './util.js';
import { BRAND, VERSION } from './config.js';
import { applyLang } from './i18n.js';
import './en.js';
import { S } from './bus.js';
import { settings } from './settings.js';
import { setBusy, toast } from './ui.js';
import { initShell } from './shell.js';
import { initKeys } from './shortcuts.js';
import { initAssets } from './assets.js';
import { acts } from './actions.js';
import * as player from './player.js';
import './timeline.js';
import { refreshLibrary, restoreSession, openVideo, importVideo } from './session.js';
import { detectShots, probeMedia, detectShotsWebCodecs } from './detect.js';
import { detectShotsCompat } from './detect.js';
import { db } from './db.js';
import * as exporter from './exporter.js';
import { openDetectDialog } from './detect-dialog.js';
import { exportMp4 } from './mp4export.js';
import './storyboard.js';
import { initAI } from './ai.js';
import { initSubs } from './subs.js';
import { initScopes } from './scopepanel.js';
import { initAudioView } from './audioview.js';
import { initCanvas } from './canvasview.js';
import { openSettings } from './dialogs.js';
import './studio-auth.js';

applyLang();
initShell();
initKeys();
initAssets();
initScopes();
initAI();
initSubs();
initAudioView();
initCanvas();

// 启动：读取本地库 → 恢复上次工程（或打开链接里指定的工程）
refreshLibrary()
  .then(async () => {
    const q = new URLSearchParams(location.search);
    if (q.get('p')) {
      const p = await openVideo(q.get('p'));
      if (p && q.get('t')) player.seek(Number(q.get('t')) || 0);
      return;
    }
    await restoreSession();
  })
  .catch((err) => console.warn('会话恢复失败', err))
  .finally(() => setBusy(null));

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
if (settings.showDebug) document.body.classList.add('has-debug');

// window.Studio：控制台排查用的调试入口（与「显示 Debug 按钮」无关，不含任何敏感信息）
window.Studio = { S, acts, player, settings, BRAND, VERSION, detectShots, probeMedia, detectShotsWebCodecs, detectShotsCompat, db, exporter, openDetectDialog, exportMp4, openSettings, importVideo };
