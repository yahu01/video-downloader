// 拉片台账号与积分：登录 / 注册 / 第三方登录、积分余额与流水、充值引导。
// 账号体系只在有后端的部署（Vercel / 本地 app.py）里存在；纯静态托管下接口 404，相关入口自动隐藏。
// 哪些入口显示（Google 登录、平台积分、充值说明）由 /api/studio/me 下发的 caps 决定，前端不写死
import { bus } from './bus.js';
import { el, icon, clear, append } from './util.js';
import { modal, toast } from './ui.js';
import { t } from './i18n.js';

export const auth = {
  user: null,          // { name, provider, credits, credit_log, email } | null
  available: true,     // 后端是否存在账号体系（首次探测 404 → false，隐藏入口）
  caps: null,          // { platform: {enabled, kind, model, asr}, oauth: [], welcome, welcome_local, topup: {note, price, image} }
};

const caps = () => auth.caps || {};
const platformCaps = () => caps().platform || {};

export const credits = () => (auth.user ? Number(auth.user.credits) || 0 : 0);
// 「N 积分」整句过词典：英文里 1 用单数（1 credit / 2 credits）
export const creditText = (n) => t(`${n} 积分`);

// 服务器每次扣费 / 返还都会在响应头里带回最新余额，不用重新拉 /api/studio/me
export function setCredits(n) {
  if (!auth.user || !Number.isFinite(n)) return;
  auth.user.credits = n;
  window.__studioCredits = n;
  bus.emit('auth:credits', n);
}

export async function refreshMe() {
  try {
    const res = await fetch('/api/studio/me', { credentials: 'same-origin' });
    if (res.status === 404) { auth.available = false; auth.user = null; auth.caps = null; }
    else {
      const data = await res.json().catch(() => null);
      auth.available = true;
      auth.user = data?.user || null;
      auth.caps = data?.caps || null;
    }
  } catch {
    auth.available = false;
    auth.user = null;
    auth.caps = null;
  }
  window.__studioCredits = credits();
  bus.emit('auth:changed', auth.user);
  return auth.user;
}

// 启动：拉一次登录态；如果是第三方登录跳回来的（?oauth=ok|err），提示一下并清掉参数
export async function initAuth() {
  const u = new URL(location.href);
  const result = u.searchParams.get('oauth');
  const user = await refreshMe();
  if (!result) return user;
  u.searchParams.delete('oauth');
  history.replaceState(null, '', u.pathname + u.search + u.hash);
  if (result === 'ok' && user) toast('登录成功，欢迎回来', 'ok');
  else if (result === 'err') toast('第三方登录没有完成：请重试，或改用账号密码登录', 'err', 6000);
  return user;
}

// ---- 充值说明（内容来自后台设置，前端不写死联系方式）----
function topupNodes() {
  const tp = caps().topup || {};
  const out = [];
  if (tp.price) out.push(el('p', { class: 'topup-price' }, el('b', { text: t(tp.price) })));
  if (tp.note) out.push(el('p', { class: 'topup-note', text: t(tp.note) }));
  if (tp.image && /^https?:\/\//i.test(tp.image)) out.push(el('img', { class: 'topup-qr', src: tp.image, alt: t('收款码'), loading: 'lazy' }));
  return out;
}

const NO_TOPUP = '站长还没有设置充值方式。暂时可以在「偏好设置 › AI」里改用自己的 API Key（不消耗积分）。';

// ---- 登录 / 注册弹窗 ----
let loginModal = null;

export function openLogin(mode = 'login') {
  if (!auth.available) return toast('当前部署没有账号体系（纯静态托管）', 'warn', 4000);
  if (auth.user) return openAccount();
  if (loginModal) return loginModal;          // 已经开着就不再叠一个（多个请求同时 401 时）
  const c = caps();
  const oauth = Array.isArray(c.oauth) ? c.oauth : [];
  const box = el('div', { class: 'auth-box' });
  const m = modal({ title: t('登录 · 拆片 Studio'), body: el('div', {}, box), onClose: () => { loginModal = null; } });
  loginModal = m;
  const name = el('input', { type: 'text', placeholder: t('用户名（3–20 字符）'), autocomplete: 'username' });
  const pwd = el('input', { type: 'password', placeholder: t('密码（至少 6 位）'), autocomplete: 'current-password' });
  const name2 = el('input', { type: 'text', placeholder: t('用户名'), autocomplete: 'username' });
  const pwd2 = el('input', { type: 'password', placeholder: t('设置密码（至少 6 位）'), autocomplete: 'new-password' });

  const gift = (n) => el('p', { class: 'auth-gift' }, icon('spark'), el('span', { text: `${t('首次登录即注册，赠送')} ${n} ${t('AI 积分')}` }));
  const oauthRow = [];
  if (oauth.includes('google')) oauthRow.push(oauthButton('google'));
  if (oauth.includes('github')) oauthRow.push(oauthButton('github'));
  const hint = el('p', { class: 'hint', style: 'margin:10px 2px 0' },
    t(platformCaps().enabled
      ? '登录后可用「平台积分」跑 AI 分析（新账号有赠送积分）；也可以在偏好设置里改用自己的 API Key（免积分）。'
      : '登录后可保存积分；AI 分析需要在偏好设置里填自己的 API Key。'));

  const render = (tab) => {
    clear(box);
    const tabs = el('div', { class: 'seg wide', role: 'tablist' });
    const err = el('p', { class: 'auth-err' });
    for (const [key, label] of [['login', '登录'], ['register', '注册']]) {
      const btn = el('button', { type: 'button', text: t(label), onclick: () => render(key) });
      btn.classList.toggle('on', key === tab);
      tabs.append(btn);
    }
    const submit = el('button', { type: 'button', class: 'primary-btn wide' });
    const form = el('div', { class: 'auth-form' });
    let userField, passField, path, okText;
    if (tab === 'login') { userField = name; passField = pwd; path = '/api/auth/login'; okText = '欢迎回来'; }
    else { userField = name2; passField = pwd2; path = '/api/auth/register'; okText = '账号已创建，欢迎使用'; }
    form.append(userField, passField);
    submit.textContent = t(tab === 'login' ? '登录' : '创建账号');
    submit.onclick = async () => {
      submit.disabled = true;
      clear(err);
      try {
        const res = await fetch(path, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: userField.value.trim(), password: passField.value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { err.textContent = t(data.error || (tab === 'login' ? '登录失败' : '注册失败')); return; }
        await refreshMe();
        m.close();
        toast(tab === 'login' ? `${t('欢迎回来')}，${auth.user.name}` : `${t('账号已创建，欢迎使用')}！`, 'ok');
      } catch {
        err.textContent = t('网络异常，请稍后重试');
      } finally { submit.disabled = false; }
    };
    const welcomeLocal = Number(c.welcome_local) || 0;
    append(box, [
      (Number(c.welcome) || 0) > 0 && oauth.length ? gift(c.welcome) : null,
      tabs, form, err, submit,
      (tab === 'register' && welcomeLocal > 0) ? el('p', { class: 'auth-gift small', text: `${t('注册即送')} ${welcomeLocal} ${t('AI 积分')}` }) : null,
      oauthRow.length ? [el('div', { class: 'auth-sep' }, el('span', { text: t('或') })), ...oauthRow] : null,
      hint,
    ]);
    box.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) submit.click(); };
    userField.focus();
  };
  render(mode);
  return m;
}

const NEXT = '/studio/';      // 第三方登录完成后回到拉片台

function oauthButton(provider) {
  const google = provider === 'google';
  const btn = el('button', { type: 'button', class: 'ghost-btn wide oauth-btn' + (google ? ' google-btn' : ' github-btn') });
  btn.append(google ? googleIcon() : githubIcon(), el('span', { text: t(google ? '使用 Google 登录' : '使用 GitHub 登录') }));
  btn.onclick = () => { location.href = `/oauth/${provider}/login?next=${encodeURIComponent(NEXT)}`; };
  return btn;
}

function googleIcon() {
  const svg = el('svg:svg', { class: 'i', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  svg.innerHTML = '<path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.1h6.6c-.1 1.1-.8 2.8-2.4 3.9l3.7 2.9c2.2-2 3.6-5 3.6-8.7z"/><path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-6-2.1-7-5.1H1.2v3C3.2 21.3 7.3 24 12 24z"/><path fill="#FBBC05" d="M5 14.3c-.2-.7-.4-1.5-.4-2.3s.1-1.6.4-2.3v-3H1.2C.4 8.3 0 10.1 0 12s.4 3.7 1.2 5.3l3.8-3z"/><path fill="#EA4335" d="M12 4.7c1.8 0 3.4.6 4.6 1.8l3.3-3.3C17.9 1.2 15.2 0 12 0 7.3 0 3.2 2.7 1.2 6.7l3.8 3c1-3 3.8-5 7-5z"/>';
  return svg;
}

function githubIcon() {
  const svg = el('svg:svg', { class: 'i', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  svg.innerHTML = '<path fill="currentColor" d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.9 1.2 1.9 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3"/>';
  return svg;
}

// ---- 已登录：账号面板（积分余额 / 流水 / 充值 / 退出）----
const KIND = { signup: '注册赠送', topup: '积分充值', ai: 'AI 分析', refund: '分析返还', admin: '人工调整' };

export function openAccount() {
  const u = auth.user;
  if (!u) return openLogin();
  const log = el('div', { class: 'credit-log' });
  const entries = Array.isArray(u.credit_log) ? u.credit_log : [];
  if (!entries.length) log.append(el('p', { class: 'hint', text: t('暂无积分记录') }));
  for (const item of entries.slice().reverse()) {
    const time = new Date((item.t || 0) * 1000);
    const delta = Number(item.delta) || 0;
    const when = `${time.getMonth() + 1}/${time.getDate()} ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
    log.append(el('div', { class: 'credit-row' },
      el('span', { class: 'mono dim when', text: when }),
      el('span', { class: 'mono delta ' + (delta >= 0 ? 'plus' : ''), text: (delta >= 0 ? '+' : '') + delta }),
      el('span', { class: 'what' }, el('b', { text: t(KIND[item.kind] || '积分调整') }), item.note && item.kind !== 'signup' ? ` · ${t(item.note)}` : ''),
      el('span', { class: 'mono dim bal', text: `${t('余额')} ${item.balance ?? ''}` })));
  }
  const ways = topupNodes();
  const m = modal({
    title: t('账号与积分'),
    body: el('div', {},
      el('div', { class: 'auth-head' },
        el('div', {}, el('b', { text: u.name }),
          el('div', { class: 'dim small', text: u.email || (u.provider === 'google' ? 'Google' : u.provider === 'github' ? 'GitHub' : t('账号密码登录')) })),
        el('div', { class: 'credit-badge' }, icon('spark'), el('b', { class: 'mono', text: creditText(credits()) }))),
      el('p', { class: 'hint', style: 'margin:10px 2px' },
        t('每张截图 1 积分，纯文字问答 1 积分；') + t('提交时预扣，失败原额返还') + t('；使用自己的 API Key 不消耗积分。')),
      el('div', { class: 'row', style: 'justify-content:space-between;margin-top:8px' },
        el('b', { text: t('积分记录') }),
        entries.length > 50 ? el('span', { class: 'dim small', text: t('显示最近 100 条记录。') }) : null),
      log,
      el('div', { class: 'topup-box' },
        el('b', { text: t('充值积分') }),
        ...(ways.length ? ways : [el('p', { class: 'hint', text: t(NO_TOPUP) })]))),
    foot: [
      el('button', { type: 'button', class: 'btn-line danger', text: t('退出登录'), onclick: async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
        await refreshMe();
        m.close();
        toast('已退出登录');
      } }),
      el('button', { type: 'button', class: 'primary-btn', text: t('关闭'), onclick: () => m.close() }),
    ],
  });
  return m;
}

// ---- 积分不足弹窗（只开一个）----
let topupModal = null;

export function openTopup(info = {}) {
  if (topupModal) return topupModal;
  const ways = topupNodes();
  const lead = info.need != null
    ? `${t('本次 AI 分析需要')} ${info.need} ${t('积分')}${info.balance != null ? `，${t('当前余额')} ${info.balance}` : ''}。`
    : `${t('积分余额不足')}。`;
  const m = modal({
    title: t('积分不足'),
    body: el('div', {},
      el('p', { text: lead }),
      el('div', { class: 'topup-box' },
        el('b', { text: t('充值积分') }),
        ...(ways.length ? ways : [el('p', { class: 'hint', text: t(NO_TOPUP) })]),
        el('p', { class: 'dim small', text: t('提交时预扣，失败原额返还') })),
      el('p', { class: 'hint', style: 'margin-top:10px' }, t('不想充值？在「偏好设置 › AI」里改用自己的 API Key，费用由服务商结算。'))),
    foot: [
      el('button', { type: 'button', class: 'btn-line', text: t('改用我的 API Key'), onclick: () => { m.close(); bus.emit('openSettings', 'ai'); } }),
      el('button', { type: 'button', class: 'primary-btn', text: t('知道了'), onclick: () => m.close() }),
    ],
    onClose: () => { topupModal = null; },
  });
  topupModal = m;
  return m;
}

// 登录态变化时刷新 AI 面板的可用性
bus.on('auth:changed', () => {
  document.body.classList.toggle('logged-in', !!auth.user);
  bus.emit('ai:availability');
});

// 401 / 402 统一处理（aiprovider 调用）：弹登录 / 弹充值引导
bus.on('auth:loginRequired', () => openLogin('login'));
bus.on('auth:noCredits', (info) => openTopup(info || {}));
