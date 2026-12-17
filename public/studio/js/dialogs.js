// 弹窗：偏好设置、快捷键、帮助 / 关于、工程库、存储占用、运行诊断
import { bus } from './bus.js';
import { settings, saveSettings, resetSettings, DEFAULTS } from './settings.js';
import { BRAND, VERSION, FPS_PRESETS, SHOT_COLUMNS } from './config.js';
import { $, el, icon, clear, fmtBytes, fmtDur, copyText } from './util.js';
import * as player from './player.js';
import { library, openVideo, deleteVideo, closeProject } from './session.js';
import { db, storeSizes, storageEstimate } from './db.js';
import { applyLang, t } from './i18n.js';
import { modal, toast, confirmDialog, promptDialog, segControl } from './ui.js';
import { auth, credits, openLogin, openAccount, openTopup } from './studio-auth.js';
import { canPickDir, pickExportDir, clearExportDir } from './exporter.js';
import { PROVIDERS, aiConfig, saveAiConfig, providersFor, testConnection, testAsr, fetchModels } from './aiprovider.js';
import { engineInfo } from './detect.js';
import { applyLayout } from './shell.js';

// ---- 小零件 ----
const switchEl = (on, onChange) => {
  const node = el('div', { class: 'switch' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(!!on), tabindex: '0' });
  const flip = () => { if (node.classList.contains('disabled')) return; node.classList.toggle('on'); onChange(node.classList.contains('on')); };
  node.addEventListener('click', flip);
  node.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
  return node;
};
// hint 可以是文字，也可以是现成的节点（需要随后动态更新的提示文字）
const rowEl = (label, hint, control) => el('div', { class: 'set-row' },
  el('div', { class: 'lbl' }, label,
    hint == null || hint === false ? null : hint instanceof Node ? hint : el('small', { text: hint })), control);
const group = (title, ...rows) => el('div', { class: 'set-group' }, title ? el('h3', { text: title }) : null, ...rows);

function selectEl(options, value, onChange) {
  const s = el('select', { onchange: () => onChange(s.value) }, ...options.map(([v, label]) => el('option', { value: v, text: label })));
  s.value = value;
  return s;
}
const textInput = (value, onCommit, { type = 'text', placeholder = '' } = {}) =>
  el('input', { type, value: value || '', placeholder, autocomplete: 'off', spellcheck: 'false', onchange: (e) => onCommit(e.target.value.trim()) });
const miniBtn = (label, on) => el('button', { type: 'button', class: 'mini-btn', text: label, onclick: on });

// ---- 偏好设置 ----
const TABS = [['general', '常规'], ['play', '播放与时间线'], ['ai', 'AI 分析'], ['asr', '智能字幕'], ['audio', '声音分析'], ['export', '导出'], ['storage', '存储与诊断']];

// 某项功能（AI 分析 / 语音识别 / 声音分析）的服务商、模型、密钥、接口地址
function providerBlock(use, rebuild) {
  const cfg = aiConfig(use);
  const def = PROVIDERS[cfg.id] || {};
  const modelInput = textInput(cfg.rawModel, (v) => saveAiConfig(use, { model: v }), { placeholder: def.models?.[use] || '' });
  const modelBtn = miniBtn('读取列表', null);
  const keyInput = el('input', {
    type: 'password', value: cfg.rawKey, placeholder: def.family === 'gemini' ? 'AIza…' : 'sk-…',
    autocomplete: 'off', spellcheck: 'false', style: 'flex:1;min-width:0',
    onchange: () => saveAiConfig(use, { key: keyInput.value.trim() }),
  });
  const eye = el('button', { type: 'button', class: 'icon-btn sm', title: '显示 / 隐藏密钥', onclick: () => { keyInput.type = keyInput.type === 'password' ? 'text' : 'password'; } }, icon('eye'));
  const out = el('span', { class: 'small', style: 'margin-left:8px;min-width:0' });
  const testBtn = miniBtn('测试连接', async () => {
    testBtn.disabled = true;
    out.textContent = '连接中…';
    out.style.color = 'var(--text-2)';
    try {
      const text = use === 'asr' ? '连接成功' : await testConnection(aiConfig(use));
      out.textContent = text === '连接成功' ? text : '连接成功 · ' + text;
      out.style.color = 'var(--acc)';
    } catch (err) {
      out.textContent = '失败：' + err.message;
      out.style.color = 'var(--danger)';
    } finally {
      testBtn.disabled = false;
    }
  });
  const keyHint = cfg.key && !cfg.rawKey ? '没有单独填写，正在共用「AI 分析」里同一服务商的密钥'
    : '只保存在这台设备的浏览器里，请求时直接发给服务商';
  return [
    group(null,
      rowEl('服务商', def.note || null, selectEl(providersFor(use).map(([id, p]) => [id, p.label]), cfg.id,
        (id) => { saveAiConfig(use, { provider: id, model: '', baseUrl: '' }); rebuild(); })),
      rowEl('模型', cfg.id === 'lmstudio' ? '填 LM Studio 里已加载的模型名（可点右侧「读取列表」）'
          : def.models?.[use] ? `留空用 ${def.models[use]}` : '填写服务商提供的模型名',
        el('div', { class: 'keyrow' },
          modelInput,
          cfg.id === 'lmstudio' || cfg.id === 'custom' ? miniBtn('读取列表', async () => {
            modelBtn.disabled = true;
            try {
              const ids = await fetchModels(aiConfig(use));
              if (!ids.length) throw new Error('服务商没有返回模型（LM Studio 需要先在开发者页签加载模型）');
              saveAiConfig(use, { model: ids[0] });
              modelInput.value = ids[0];
              toast(`读取到 ${ids.length} 个模型，已选用 ${ids[0]}（可手动改）`, 'ok', 5000);
            } catch (err) {
              toast('读取模型列表失败：' + err.message, 'err', 6000);
            } finally {
              modelBtn.disabled = false;
            }
          }) : null)),
      rowEl('API Key', keyHint, el('div', { class: 'keyrow' }, keyInput, eye)),
      cfg.id === 'custom' || cfg.id === 'lmstudio' || use === 'asr'
        ? rowEl('接口地址', def.baseUrl ? `默认 ${def.baseUrl}` : '例如 https://你的服务/v1',
          textInput(cfg.rawBaseUrl, (v) => saveAiConfig(use, { baseUrl: v }), { placeholder: def.baseUrl || '' }))
        : null,
      rowEl('连接', null, el('div', { class: 'row', style: 'flex-wrap:wrap;justify-content:flex-end' }, testBtn, out)),
      def.keyUrl ? rowEl('获取密钥', null, el('a', { class: 'link-btn', href: def.keyUrl, target: '_blank', rel: 'noopener noreferrer', text: '打开服务商控制台 ›' })) : null,
    ),
  ].filter(Boolean);
}

function pageGeneral() {
  return [
    group('界面',
      rowEl('语言', null, selectEl([['auto', '跟随浏览器'], ['zh', '中文'], ['en', 'English']], settings.lang, (v) => {
        saveSettings({ lang: v });
        applyLang();
        bus.emit('change:lang');
      }))),
    group('工程',
      rowEl('启动时恢复上次的工程', null, switchEl(settings.autoRestore, (v) => saveSettings({ autoRestore: v }))),
      rowEl('自动保存', '剪辑点、分镜、字幕等改动自动写入本地库', switchEl(settings.autoSave, (v) => saveSettings({ autoSave: v }))),
      rowEl('界面布局', '左右面板宽度、时间线高度', miniBtn('恢复默认布局', () => {
        saveSettings({ layout: { ...DEFAULTS.layout } });
        applyLayout();
        toast('已恢复默认布局', 'ok');
      }))),
    group('重置',
      rowEl('恢复全部默认设置', '不影响本地库里的视频、工程和素材', miniBtn('恢复默认…', async () => {
        if (await confirmDialog({ title: '恢复默认设置', message: '所有偏好设置（包括已填写的 API Key）都会恢复默认，确定吗？', danger: true, okText: '恢复默认' })) {
          resetSettings();
          applyLayout();
          bus.emit('change:settings', null);
          toast('已恢复默认设置', 'ok');
        }
      }))),
  ];
}

function pagePlay() {
  const fpsOptions = FPS_PRESETS.map((f) => [String(f), f + ' fps']);
  if (!fpsOptions.some(([v]) => Number(v) === settings.fps)) fpsOptions.push([String(settings.fps), settings.fps + ' fps']);
  return [
    group('帧率',
      rowEl('默认帧率', '片源帧率拿不准时用它', selectEl(fpsOptions, String(settings.fps), (v) => saveSettings({ fps: Number(v) }))),
      rowEl('自动对齐片源帧率', '导入视频时读取片源帧率，覆盖默认值', switchEl(settings.fpsAuto, (v) => saveSettings({ fpsAuto: v }))),
    ),
    group('时间线',
      rowEl('磁吸', '拖动时吸附到剪辑点 / 标记附近', selectEl([['0', '关闭'], ['1', '1 帧'], ['2', '2 帧'], ['5', '5 帧']], String(settings.snap), (v) => saveSettings({ snap: Number(v) }))),
      rowEl('悬停预览', '鼠标停在时间线上时显示对应画面', switchEl(settings.hoverScrub, (v) => saveSettings({ hoverScrub: v }))),
      rowEl('打点时自动暂停', '播放中按 M 添加标记时先停下', switchEl(settings.markerPause, (v) => saveSettings({ markerPause: v }))),
    ),
    group('分镜',
      rowEl('分镜表显示画面列', null, switchEl(settings.tableThumbs, (v) => saveSettings({ tableThumbs: v }))),
      rowEl('故事板悬停自动播放', '鼠标停在卡片上时循环播放那个镜头', switchEl(settings.boardAutoplay, (v) => saveSettings({ boardAutoplay: v }))),
    ),
    group('镜头探测',
      rowEl('默认检测方式', null, segControl([['fast', '速度优先'], ['precise', '精准优先']], settings.detect.mode, (v) => saveSettings({ detect: { mode: v } }))),
    ),
  ];
}

// 账号 / 积分状态变化时，刷新设置页里「平台积分」那一行的文字（只登记一次监听，指向当前打开的那一页）
let syncAccountRow = () => {};
bus.on('auth:changed', () => syncAccountRow());
bus.on('auth:credits', () => syncAccountRow());
// 其它模块通过事件总线打开偏好设置（账号弹窗里的「改用我的 API Key」等）
bus.on('openSettings', (tab) => openSettings(tab));

const ANALYSIS_PRESETS = [
  ['商业广告', '以商业广告导演视角，强调布光、产品呈现与节奏，输出可直接用于提案的表达。'],
  ['电影长片', '以电影导演与摄影指导视角，强调镜头语言、叙事功能、光线与氛围。'],
  ['短视频', '以短视频创作者视角，强调节奏、开头钩子、情绪点与完播率导向。'],
  ['纪录片', '以纪录片导演视角，强调真实感、自然光、现场调度与人物关系。'],
  ['音乐 MV', '以 MV 导演视角，强调音乐卡点、视觉冲击与风格化造型。'],
  ['电商带货', '以带货视频视角，强调卖点展示、口播节奏与转化设计。'],
];

function pageAI(rebuild) {
  const style = el('textarea', { rows: 3, placeholder: '例如：以商业广告导演视角，强调布光与机位' });
  const plat = auth.caps?.platform || { enabled: false };
  // 平台积分 = 原站的「CutGo AI」：后台配好平台 Key 才出现；没配就不给这个入口，免得点开一堆报错
  const showPlatform = plat.enabled || settings.ai.platformOptOut;
  const accountHint = el('small', { class: 'dim' });
  const platformHint = el('small', { class: 'dim' });
  const sync = () => {
    accountHint.textContent = auth.user
      ? `${t('已登录')} ${auth.user.name} · ${t('积分余额')} ${credits()}`
      : t('登录后可用；新账号有赠送积分');
    platformHint.textContent = plat.enabled
      ? t('登录后自动使用：每张截图 1 积分，提交时预扣、失败原额返还；关闭后用下面自己的 API Key')
      : t('平台积分服务还没开放：请先用下面自己的 API Key');
  };
  sync();
  syncAccountRow = sync;
  const platformSwitch = switchEl(plat.enabled && !settings.ai.platformOptOut, (on) => {
    saveSettings({ ai: { platformOptOut: !on } });   // 只记「关闭」这个动作；默认人人都是积分模式
    sync();
    rebuild?.();                             // 重新渲染：下面的服务商设置随开关提示是否在使用
  });
  if (!plat.enabled) platformSwitch.classList.add('disabled');
  style.value = settings.ai.style || '';
  style.addEventListener('change', () => saveSettings({ ai: { style: style.value } }));
  const checks = SHOT_COLUMNS.filter((c) => c.ai).map((c) => {
    const chk = el('input', { type: 'checkbox' });
    chk.checked = settings.ai.fill[c.key] !== false;
    chk.addEventListener('change', () => saveSettings({ ai: { fill: { [c.key]: chk.checked } } }));
    return el('label', { class: 'check' }, chk, c.label);
  });
  const customPresets = () => (Array.isArray(settings.ai.presets) ? settings.ai.presets.filter((p) => p && p.name) : []);
  const presetSel = el('select', { class: 'ghost-btn xs', title: '分析预设' });
  const rebuildPresetSel = () => {
    clear(presetSel);
    presetSel.append(
      el('option', { value: '', text: t('选择预设…') }),
      ...ANALYSIS_PRESETS.map(([name]) => el('option', { value: 'b:' + name, text: name })),
      ...customPresets().map((p) => el('option', { value: 'u:' + p.name, text: '★ ' + p.name })));
  };
  rebuildPresetSel();
  presetSel.addEventListener('change', () => {
    const v = presetSel.value;
    const text = v.startsWith('b:')
      ? ANALYSIS_PRESETS.find(([name]) => name === v.slice(2))?.[1]
      : v.startsWith('u:') ? customPresets().find((p) => p.name === v.slice(2))?.text : null;
    if (!text) return;
    const applyPreset = () => { style.value = text; saveSettings({ ai: { style: text } }); presetSel.value = ''; };
    if (style.value.trim() && style.value.trim() !== text) {
      confirmDialog({ title: t('覆盖分析指令'), message: t('当前已有自定义分析指令，会被预设覆盖。继续吗？'), okText: t('覆盖') }).then((ok) => { if (ok) applyPreset(); });
    } else applyPreset();
  });
  const savePreset = async () => {
    const text = style.value.trim();
    if (!text) { toast('先在下面「分析指令」里写好指令，再存为预设', 'warn', 4000); return; }
    const name = await promptDialog({ title: '保存为预设', label: '预设名称', placeholder: '例如：竖屏带货拆解' });
    if (!name) return;
    saveSettings({ ai: { presets: [...customPresets().filter((p) => p.name !== name), { name, text }] } });
    rebuildPresetSel();
    toast(`已保存预设「${name}」`, 'ok');
  };
  const delPreset = async () => {
    const v = presetSel.value;
    if (!v.startsWith('u:')) { toast('先在预设列表里选中一个自定义预设（★ 开头）再删除', 'warn', 4000); return; }
    const name = v.slice(2);
    if (!(await confirmDialog({ title: '删除预设', message: `删除自定义预设「${name}」？内置预设不受影响。`, danger: true, okText: '删除' }))) return;
    saveSettings({ ai: { presets: customPresets().filter((p) => p.name !== name) } });
    rebuildPresetSel();
    toast('已删除预设', 'ok');
  };
  return [
    ...(showPlatform ? [group(t('平台积分'),
      rowEl(t('使用平台积分跑 AI'), platformHint, platformSwitch),
      rowEl(t('账号与积分'), accountHint,
        el('div', { class: 'row', style: 'justify-content:flex-end' },
          miniBtn(t('充值'), () => openTopup({})),
          miniBtn(t(auth.user ? '账号与积分' : '登录 / 注册'), () => (auth.user ? openAccount() : openLogin())))),
    )] : []),
    ...(plat.enabled && !settings.ai.platformOptOut
      ? [el('p', { class: 'hint', style: 'margin:-4px 2px 12px' }, t('正在使用平台积分：下面的服务商设置暂不使用，改用自己的 Key 就把上面的开关关掉。'))]
      : []),
    ...providerBlock('chat', rebuild),
    group('分析',
      rowEl('AI 可填写的列', '单镜 / 批量分析时让 AI 写哪些字段；分镜表「列设置」里也能改',
        el('div', { class: 'row', style: 'flex-wrap:wrap;gap:12px;justify-content:flex-end' }, ...checks)),
      rowEl('单镜截图帧数', '固定帧数控制积分消耗；自适应按镜头长短取 1–3 帧',
        selectEl([['auto', '自适应（1–3 帧）'], ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => [String(n), `固定 ${n} 帧`])],
          String(settings.ai.shotFrames ?? 'auto'), (v) => saveSettings({ ai: { shotFrames: v } }))),
      rowEl('分析预设', '常用的分析视角，选中即填入下面的指令框；也可把当前指令存成自己的预设（★ 开头）',
        el('div', { class: 'row', style: 'justify-content:flex-end' },
          presetSel, miniBtn('存为预设', savePreset), miniBtn('删除', delPreset))),
      rowEl('输出语言', 'AI 分析结果、整片报告与追问回答使用的语言',
        selectEl([['zh', '中文'], ['en', 'English']], settings.ai.outputLang === 'en' ? 'en' : 'zh', (v) => saveSettings({ ai: { outputLang: v } }))),
      rowEl('分析指令', '只影响分析的侧重点，留空用默认', style),
    ),
  ];
}

const pageAsr = (rebuild) => [
  ...providerBlock('asr', rebuild),
  group('说明',
    el('p', { class: 'hint', text: '长音频会按停顿切成 20 多秒的小块分别识别，再拼成带时间戳的字幕条。识别结果保存在工程里，可以逐条修改并导出 SRT。' })),
];

function pageExport() {
  const dirLabel = el('span', { class: 'dim small', style: 'margin-left:8px' });
  const syncDir = async () => {
    const rec = await db.get('kv', 'exportDir').catch(() => null);
    dirLabel.textContent = rec?.name ? `当前：${rec.name}` : '当前：浏览器下载';
  };
  syncDir();
  return [
    group('片段导出',
      rowEl('默认分辨率', 'MP4 片段的导出尺寸，只缩小不放大',
        selectEl([['source', '原尺寸'], ['1080', '1080p'], ['720', '720p']], String(settings.export.resolution ?? 'source'), (v) => saveSettings({ export: { resolution: v } }))),
    ),
    group('保存位置',
      rowEl('导出文件夹', '选了文件夹后，导出的文件直接写进去（下次需要时浏览器会再问一次授权）',
        el('div', { class: 'row', style: 'flex-wrap:wrap;justify-content:flex-end' },
          canPickDir()
            ? miniBtn('选择文件夹…', async () => { await pickExportDir(); syncDir(); })
            : el('span', { class: 'dim small', text: '当前浏览器不支持选择文件夹' }),
          miniBtn('改为浏览器下载', async () => { await clearExportDir(); syncDir(); toast('已改为浏览器下载', 'ok'); }),
          dirLabel)),
      rowEl('每个视频一个子文件夹', '以视频文件名建子文件夹，导出的内容分门别类', switchEl(settings.export.perVideoDir, (v) => saveSettings({ export: { perVideoDir: v } }))),
    ),
  ];
}

function usageView(sizes, est) {
  const total = sizes.videos + sizes.projects + sizes.assets;
  const parts = [['视频文件', sizes.videos, 'var(--acc)', sizes.counts.videos], ['工程数据', sizes.projects, '#4fb5e8', sizes.counts.projects], ['素材', sizes.assets, '#ffd166', sizes.counts.assets]];
  const bar = el('div', { class: 'usage-bar' }, ...parts.map(([, v, c]) => el('i', { style: `width:${total ? (v / total) * 100 : 0}%;background:${c}` })));
  const legend = el('div', { class: 'usage-legend' }, ...parts.map(([name, v, c, n]) => el('span', {},
    el('i', { style: 'display:inline-block;width:8px;height:8px;border-radius:2px;background:' + c + ';margin-right:6px' }),
    `${name} ${n} 项 · `, el('b', { text: fmtBytes(v) }))));
  return el('div', {},
    el('p', { class: 'dim small', style: 'margin-bottom:2px' }, `本地库共 ${fmtBytes(total)}${est.quota ? ` · 浏览器给这个站点的存储配额约 ${fmtBytes(est.quota)}` : ''}`),
    bar, legend);
}

function pageStorage() {
  const holder = el('div', { class: 'set-group' }, el('h3', { text: '本地库占用' }), el('p', { class: 'dim small', text: '统计中…' }));
  (async () => {
    const [sizes, est] = await Promise.all([storeSizes(), storageEstimate()]);
    clear(holder);
    holder.append(el('h3', { text: '本地库占用' }), usageView(sizes, est),
      rowEl('防止被自动清理', '请浏览器不要在空间紧张时删除这个站点的数据', miniBtn('申请持久存储', async () => {
        try {
          const ok = await navigator.storage?.persist?.();
          toast(ok ? '已获得持久存储，浏览器不会自动清理' : '浏览器没有同意持久存储（通常需要把本站加为书签或经常使用）', ok ? 'ok' : 'warn', 5000);
        } catch (err) {
          toast('申请失败：' + err.message, 'err');
        }
      })));
  })();
  return [
    holder,
    group('清理',
      rowEl('清空全部素材', '静帧、片段、拼图；视频和工程保留', miniBtn('清空素材…', async () => {
        if (await confirmDialog({ title: '清空素材', message: '确定删除所有视频的静帧、片段和拼图？这个操作不能撤销。', danger: true, okText: '清空' })) {
          await db.clear('assets');
          bus.emit('assets');
          toast('已清空素材', 'ok');
        }
      })),
      rowEl('删除全部视频与工程', '本地库里的所有内容', miniBtn('全部删除…', async () => {
        if (await confirmDialog({ title: '删除全部', message: '本地库里的视频、工程、素材都会被删除，且无法恢复。确定吗？', danger: true, okText: '全部删除' })) {
          await closeProject();
          await Promise.all([db.clear('videos'), db.clear('projects'), db.clear('assets')]);
          library.videos = [];
          library.projects = [];
          bus.emit('library');
          bus.emit('assets');
          toast('本地库已清空', 'ok');
        }
      })),
    ),
    group('诊断',
      rowEl('运行诊断', '环境、功能支持情况、最近的错误与日志', miniBtn('查看诊断信息', () => openDiagnostics())),
    ),
  ];
}

const PAGES = {
  general: pageGeneral,
  play: pagePlay,
  ai: (rebuild) => pageAI(rebuild),
  asr: (rebuild) => pageAsr(rebuild),
  audio: (rebuild) => providerBlock('audio', rebuild),
  export: pageExport,
  storage: pageStorage,
};

export function openSettings(tab = 'general') {
  let current = TABS.some(([k]) => k === tab) ? tab : 'general';
  const tabsRow = el('div', { class: 'set-tabs', role: 'tablist' });
  const body = el('div');
  const build = () => {
    clear(tabsRow);
    clear(body);
    for (const [key, label] of TABS) {
      const btn = el('button', { type: 'button', role: 'tab', text: label, onclick: () => { current = key; build(); } });
      btn.classList.toggle('on', key === current);
      tabsRow.append(btn);
    }
    body.append(...[PAGES[current]?.(build) || []].flat(9).filter(Boolean));
  };
  build();
  // 切换服务商或恢复默认后，当前页要按新设置重建
  const onSettings = (patch) => {
    if (patch == null || patch.ai?.provider || patch.ai?.audioProvider || patch.ai?.asr?.provider) build();
  };
  bus.on('change:settings', onSettings);
  const m = modal({
    title: '偏好设置', size: 'lg',
    body: el('div', {}, tabsRow, body),
    foot: [el('button', { type: 'button', class: 'primary-btn', text: '完成', onclick: () => m.close() })],
    onClose: () => bus.off('change:settings', onSettings),
  });
}

// ---- 快捷键 ----
const KEY_GROUPS = [
  ['播放', [['空格', '播放 / 暂停'], ['J / L', '减速 / 加速'], ['K', '恢复 1x'], ['P', '循环当前镜头 / 选区'], ['← / →', '逐帧后退 / 前进'], ['Shift + ← / →', '前后 1 秒'], ['↑ / ↓', '上一 / 下一剪辑点'], ['Home / End', '回到开头 / 到结尾']]],
  ['标记与剪辑', [['I / O', '标记入点 / 出点'], ['Shift + I / O', '跳到入点 / 出点'], ['M', '添加标记'], ['Shift + M', '当前镜头存入片段'], ['Ctrl + B', '在播放头处添加切点'], ['Esc', '取消选区 / 取消操作']]],
  ['画面', [['Z', '画面放大 / 复位'], ['B', '黑白预览'], ['Shift + F', '伪色图'], ['G', '三分网格'], ['S', '当前帧存入静帧'], ['Shift + S', '导出当前帧'], ['Shift + C', '复制当前帧'], ['V', '选择工具']]],
  ['时间线、素材与导出', [['+ / −', '放大 / 缩小时间线'], ['0', '整段铺满'], ['Shift + L', '聚焦选区'], ['Ctrl + E', '导出'], ['Ctrl + A', '全选素材'], ['Delete', '删除所选素材'], ['Ctrl + Z / Ctrl + Shift + Z', '画布里撤销 / 重做']]],
];

export function openShortcuts() {
  const rows = KEY_GROUPS.flatMap(([title, list]) => [
    el('tr', {}, el('th', { colspan: '2', text: title })),
    ...list.map(([keys, label]) => el('tr', {}, el('td', { text: label }),
      el('td', {}, ...keys.split(' / ').flatMap((k, i) => [i ? ' / ' : null, el('kbd', { text: k.trim() })])))),
  ]);
  const m = modal({
    title: '键盘快捷键', size: 'lg',
    body: el('table', { class: 'kbd-table' }, ...rows),
    foot: [el('button', { type: 'button', class: 'primary-btn', text: '知道了', onclick: () => m.close() })],
  });
}

// ---- 帮助 / 关于 ----
export function openHelp() {
  const step = (n, text) => el('li', {}, el('b', { class: 'step-no', text: String(n) }), el('span', { text }));
  const m = modal({
    title: '帮助与关于', size: 'lg',
    body: el('div', {},
      el('div', { class: 'about-mark' }, el('b', { text: BRAND.wordmark }), ' Studio ', el('small', { class: 'dim', text: 'v' + VERSION })),
      el('p', { class: 'dim', text: BRAND.tagline + '。视频只在你的浏览器里处理，不上传。' }),
      el('h3', { class: 'about-h', text: '三步开始' }),
      el('ol', { class: 'steps' },
        step(1, '导入本地视频（MP4 / MOV / WebM / M4V），也可以直接把文件拖进页面。'),
        step(2, '点「镜头探测」自动切分镜头；用 ← → 逐帧看，I / O 标记选区，S 截静帧，Shift + M 存片段。'),
        step(3, '在分镜表 / 故事板里整理每个镜头，Ctrl + E 导出片段、GIF、分镜拼图，或导出 Word / Excel。')),
      el('h3', { class: 'about-h', text: 'AI 功能' }),
      el('p', { class: 'dim', text: '单镜分析、整片分析、智能字幕、声音分析都使用你自己的 API Key（通义千问、Gemini、智谱、OpenAI 或任意兼容接口），在「偏好设置」里填写。密钥只保存在这台设备的浏览器里。没有 Key 时，其余功能全部可用。' }),
      el('h3', { class: 'about-h', text: '常见问题' }),
      el('details', { class: 'fold' }, el('summary', {}, '画面取帧 / 缩略图不准？'),
        el('p', { class: 'dim small', text: 'MP4 / MOV 会用浏览器的 WebCodecs 直接解码取帧，能做到帧级准确；其它格式退回到 <video> 取帧。Chrome / Edge 体验最佳。' })),
      el('details', { class: 'fold' }, el('summary', {}, '刷新后视频还在吗？'),
        el('p', { class: 'dim small', text: '导入的视频会写进浏览器的本地库（IndexedDB），下次打开自动恢复上次的工程。空间不足时可以在「偏好设置 › 存储与诊断」里清理。' })),
      el('details', { class: 'fold' }, el('summary', {}, '为什么提示连不上服务商？'),
        el('p', { class: 'dim small', text: '有的服务商不允许网页直接调用（跨域）。可以换成允许的服务商，或把站点部署在自带 app.py 的环境里，由同站接口转发。' })),
    ),
    foot: [
      el('button', { type: 'button', class: 'btn-line', text: '运行诊断', onclick: () => openDiagnostics() }),
      el('button', { type: 'button', class: 'btn-line', text: '快捷键', onclick: () => openShortcuts() }),
      el('button', { type: 'button', class: 'primary-btn', text: '知道了', onclick: () => m.close() }),
    ],
  });
}

// ---- 工程库 ----
export function openLibrary() {
  const list = el('div', { class: 'pick-list' });
  const urls = [];
  const checked = new Set();          // 批量删除：勾选的视频 id
  const selAll = el('button', { type: 'button', class: 'mini-btn', text: '全选', onclick: () => {
    const boxes = [...list.querySelectorAll('input[type=checkbox]')];
    const selectAll = checked.size < boxes.length;   // 还有没勾的 → 全选；已全勾 → 全不选
    checked.clear();
    for (const b of boxes) { b.checked = selectAll; if (selectAll) checked.add(b.dataset.vid); }
    syncBar();
  } });
  const delSel = el('button', { type: 'button', class: 'mini-btn danger', text: '删除所选', onclick: async () => {
    if (!checked.size) { toast('先勾选要删除的视频', 'warn', 3000); return; }
    if (!(await confirmDialog({ title: '批量删除', message: `删除勾选的 ${checked.size} 个视频和它们的拉片工程、素材？无法恢复。`, danger: true, okText: '删除' }))) return;
    for (const id of [...checked]) await deleteVideo(id);
    checked.clear();
    toast('已删除所选视频', 'ok');
    render();
  } });
  const bar = el('div', { class: 'row', style: 'justify-content:flex-start;margin-bottom:10px' }, selAll, delSel);
  const syncBar = () => {
    selAll.textContent = checked.size ? '全不选' : '全选';
    delSel.textContent = checked.size ? `删除所选（${checked.size}）` : '删除所选';
  };
  let renderSeq = 0;                  // 批量删除会连续触发多次渲染（手动 + library 事件），只留最新一次
  const render = async () => {
    const seq = ++renderSeq;
    const projects = await db.all('projects');
    const videos = [...library.videos].sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
    if (seq !== renderSeq) return;    // 已有更新的渲染排队，交给它
    clear(list);
    list.append(bar);
    if (!videos.length) {
      list.append(el('div', { class: 'empty-tip', text: '本地库里还没有视频：点「导入视频…」，或把文件拖进页面' }));
      return;
    }
    for (const v of videos) {
      const rec = projects.filter((p) => p.videoId === v.id).sort((a, b) => b.updatedAt - a.updatedAt)[0];
      const poster = rec?.poster || Object.values(rec?.thumbs || {})[0];
      let thumb;
      if (poster) {
        const u = URL.createObjectURL(poster);
        urls.push(u);
        thumb = el('img', { src: u, alt: '' });
      } else {
        thumb = el('div', { class: 'pi-ph' }, icon('film'));
      }
      const chk = el('input', { type: 'checkbox', 'aria-label': '选择 ' + v.name });
      chk.dataset.vid = v.id;
      chk.checked = checked.has(v.id);
      chk.addEventListener('change', () => { if (chk.checked) checked.add(v.id); else checked.delete(v.id); syncBar(); });
      const pickCheck = el('label', { class: 'pick-check', title: '勾选后可批量删除' }, chk);
      pickCheck.addEventListener('click', (e) => e.stopPropagation());
      const node = el('div', { class: 'pick-item' }, pickCheck, thumb,
        el('div', { class: 'grow' },
          el('div', { class: 'pi-name', text: v.name }),
          el('div', { class: 'pi-meta', text: `${fmtDur(v.duration || 0)} · ${fmtBytes(v.size || 0)}${v.width ? ' · ' + v.width + '×' + v.height : ''}${rec ? ' · ' + rec.shotCount + ' 个镜头' : ''}` })),
        el('button', { type: 'button', class: 'icon-btn sm', title: '删除视频及其工程', onclick: async (e) => {
          e.stopPropagation();
          if (await confirmDialog({ title: '删除视频', message: `「${v.name}」和它的拉片工程、素材都会从本地库删除，且无法恢复。确定吗？`, danger: true, okText: '删除' })) {
            await deleteVideo(v.id);
            checked.delete(v.id);
            render();
          }
        } }, icon('trash')));
      node.addEventListener('click', async () => { await openVideo(v.id); m.close(); });
      list.append(node);
    }
    syncBar();
  };
  list.append(el('div', { class: 'row', style: 'justify-content:flex-start;margin-bottom:10px' },
    el('button', { type: 'button', class: 'mini-btn', text: '导入工程备份（.cutgo）…', onclick: async () => {
      const inp = el('input', { type: 'file', accept: '.cutgo,application/json', style: 'display:none' });
      inp.addEventListener('change', async () => {
        const f = inp.files?.[0];
        if (!f) return;
        const { importBackupFile } = await import('./project-location.js');
        const { toast } = await import('./ui.js');
        if (await importBackupFile(f, { openVideo, toast })) m.close();
      });
      inp.click();
    } })));
  const m = modal({
    title: '工程库', size: 'lg', body: list,
    foot: [
      el('button', { type: 'button', class: 'btn-line', text: '导入视频…', onclick: () => $('file-input').click() }),
      el('button', { type: 'button', class: 'primary-btn', text: '关闭', onclick: () => m.close() }),
    ],
    onClose: () => { bus.off('library', render); for (const u of urls) URL.revokeObjectURL(u); },
  });
  bus.on('library', render);
  render();
}

// ---- 存储占用 ----
export function openStorage() {
  const body = el('div', {}, el('p', { class: 'dim small', text: '统计中…' }));
  const m = modal({ title: '本地库占用', body, foot: [el('button', { type: 'button', class: 'primary-btn', text: '关闭', onclick: () => m.close() })] });
  (async () => {
    const [sizes, est] = await Promise.all([storeSizes(), storageEstimate()]);
    clear(body);
    body.append(
      usageView(sizes, est),
      el('p', { class: 'hint', style: 'margin-top:12px', text: '视频原文件占大头。要删除不用的视频，到顶栏「工程库」里逐个删除；也可以到「偏好设置 › 存储与诊断」一键清理。' }),
      el('button', { type: 'button', class: 'btn-line', style: 'margin-top:10px', text: '打开偏好设置', onclick: () => { m.close(); openSettings('storage'); } }));
  })();
}

// ---- 运行诊断 ----
export async function openDiagnostics() {
  const yes = (v) => (v ? '支持' : '不支持');
  let persisted = false;
  try { persisted = await navigator.storage?.persisted?.(); } catch { /* ignore */ }
  const block = (title, lines) => el('div', {}, el('h3', { class: 'about-h', text: title }), el('pre', { class: 'diag-block', text: lines.filter(Boolean).join('\n') }));
  const env = [
    `版本        ${BRAND.name} ${VERSION}`,
    `页面        ${location.href}`,
    `浏览器      ${navigator.userAgent}`,
    `语言        ${navigator.language} · 界面 ${settings.lang}`,
    `探测引擎    ${engineInfo()}`,
    `WebCodecs   解码 ${yes(typeof VideoDecoder !== 'undefined')} · 编码 ${yes(typeof VideoEncoder !== 'undefined' && typeof AudioEncoder !== 'undefined')}`,
    `其它        OffscreenCanvas ${yes(typeof OffscreenCanvas !== 'undefined')} · 选择文件夹 ${yes(canPickDir())} · Service Worker ${yes('serviceWorker' in navigator)} · 持久存储 ${yes(persisted)}`,
  ];
  const d = player.diagnostics();
  const playerLines = [
    `WebCodecs 取帧通道  ${d.frames.ok ? '可用' : '不可用（退回 <video> 取帧）'} · 会话 ${d.frames.key}`,
    `视频尺寸    ${d.size.join(' × ') || '—'} · readyState ${d.readyState} · 缩放 ${Math.round(d.zoom * 100)}%`,
    `音频链路    ${d.audioReady ? '已建立' : '未建立'} · 排队中的取帧 ${d.grabPending}`,
    `循环        ${d.loop ? d.loop.a.toFixed(2) + '–' + d.loop.b.toFixed(2) : '关闭'}`,
    `画面辅助    ${JSON.stringify(d.aids)}`,
  ];
  const errs = window.__errs || [];
  const logs = window.__logs || [];
  const m = modal({
    title: '运行诊断', size: 'lg',
    body: el('div', {},
      block('环境', env),
      block('播放器', playerLines),
      block(`错误（${errs.length}）`, errs.length ? errs.slice(-20) : ['没有记录到错误']),
      block(`告警与日志（最近 ${Math.min(30, logs.length)} 条）`, logs.length ? logs.slice(-30) : ['暂无'])),
    foot: [
      el('button', { type: 'button', class: 'btn-line', text: '复制全部', onclick: async () => {
        if (await copyText(m.body.innerText)) toast('诊断信息已复制', 'ok');
      } }),
      el('button', { type: 'button', class: 'primary-btn', text: '关闭', onclick: () => m.close() }),
    ],
  });
}

// 素材栏底部的「占用详情」
bus.on('openStorage', () => openStorage());
