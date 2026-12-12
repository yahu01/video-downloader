// 拉片台账号与积分：登录 / 注册 / Google 登录、积分余额、充值引导。
// 只在部署于后端（Vercel / 本地 app.py）时有账号体系；纯静态托管下全部接口 404，自动隐藏相关入口
import { S, set, bus } from './bus.js';
import { $, el, icon, clear, fmtClock } from './util.js';
import { modal, toast } from './ui.js';
import { t } from './i18n.js';

export const auth = {
  user: null,          // { name, provider, credits, credit_log, email } | null
  available: true,     // 后端是否存在账号体系（首次探测 404 → false，隐藏入口）
};

export async function refreshMe() {
  try {
    const res = await fetch('/api/studio/me', { credentials: 'same-origin' });
    if (res.status === 404) { auth.available = false; auth.user = null; }
    else {
      const data = await res.json().catch(() => null);
      auth.available = true;
      auth.user = data?.user || null;
    }
  } catch {
    auth.available = false;
    auth.user = null;
  }
  window.__studioCredits = auth.user ? Number(auth.user.credits) || 0 : 0;
  bus.emit('auth:changed', auth.user);
  return auth.user;
}

export const credits = () => (auth.user ? Number(auth.user.credits) || 0 : 0);

// ---- 登录 / 注册弹窗 ----
export function openLogin(mode = 'login') {
  if (!auth.available) return toast('当前部署没有账号体系（纯静态托管）', 'warn', 4000);
  if (auth.user) return openAccount();
  const tabs = el('div', { class: 'seg wide', role: 'tablist' });
  const box = el('div', { class: 'auth-box' });
  const m = modal({ title: t('登录 · 拆片 Studio'), body: el('div', {}, tabs, box) });

  let name = el('input', { type: 'text', placeholder: t('用户名（3–20 字符）'), autocomplete: 'username' });
  let pwd = el('input', { type: 'password', placeholder: t('密码（至少 6 位）'), autocomplete: 'current-password' });
  let name2 = el('input', { type: 'text', placeholder: t('用户名'), autocomplete: 'username' });
  let pwd2 = el('input', { type: 'password', placeholder: t('设置密码（至少 6 位）'), autocomplete: 'new-password' });
  let err = el('p', { class: 'auth-err' });

  const render = (tab) => {
    clear(tabs);
    for (const [key, label] of [['login', '登录'], ['register', '注册']]) {
      const btn = el('button', { type: 'button', text: label, onclick: () => render(key) });
      btn.classList.toggle('on', key === tab);
      tabs.append(btn);
    }
    clear(box);
    clear(err);
    const submit = el('button', { type: 'button', class: 'primary-btn wide' });
    const form = el('div', { class: 'auth-form' });
    if (tab === 'login') {
      form.append(name, pwd);
      submit.textContent = t('登录');
      submit.onclick = async () => {
        submit.disabled = true;
        try {
          const res = await fetch('/api/auth/login', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: name.value.trim(), password: pwd.value }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { err.textContent = data.error || t('登录失败'); return; }
          await refreshMe();
          m.close();
          toast(t('欢迎回来') + '，' + auth.user.name, 'ok');
        } finally { submit.disabled = false; }
      };
    } else {
      form.append(name2, pwd2);
      submit.textContent = t('创建账号');
      submit.onclick = async () => {
        submit.disabled = true;
        try {
          const res = await fetch('/api/auth/register', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: name2.value.trim(), password: pwd2.value }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { err.textContent = data.error || t('注册失败'); return; }
          await refreshMe();
          m.close();
          toast(t('账号已创建，欢迎使用') + '！', 'ok');
        } finally { submit.disabled = false; }
      };
    }
    const google = el('button', { type: 'button', class: 'ghost-btn wide google-btn' },
      googleIcon(), t('使用 Google 账号登录'));
    google.onclick = () => { location.href = '/oauth/google/login?next=' + encodeURIComponent('/studio/'); };
    box.append(form, err, submit, el('div', { class: 'auth-sep' }, el('span', { text: t('或') })), google,
      el('p', { class: 'hint', style: 'margin:10px 2px 0' }, t('登录后可用「平台积分」跑 AI 分析；也可以在偏好设置里改用你自己的 API Key（免积分）。')));
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit.click(); });
  };
  render(mode);
}

function googleIcon() {
  const svg = el('svg:svg', { class: 'i', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  svg.innerHTML = '<path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.1h6.6c-.1 1.1-.8 2.8-2.4 3.9l3.7 2.9c2.2-2 3.6-5 3.6-8.7z"/><path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-6-2.1-7-5.1H1.2v3C3.2 21.3 7.3 24 12 24z"/><path fill="#FBBC05" d="M5 14.3c-.2-.7-.4-1.5-.4-2.3s.1-1.6.4-2.3v-3H1.2C.4 8.3 0 10.1 0 12s.4 3.7 1.2 5.3l3.8-3z"/><path fill="#EA4335" d="M12 4.7c1.8 0 3.4.6 4.6 1.8l3.3-3.3C17.9 1.2 15.2 0 12 0 7.3 0 3.2 2.7 1.2 6.7l3.8 3c1-3 3.8-5 7-5z"/>';
  return svg;
}

// ---- 已登录：账号面板（积分余额 / 流水 / 退出）----
export function openAccount() {
  const u = auth.user;
  const log = el('div', { class: 'credit-log' });
  const entries = u.credit_log || [];
  if (!entries.length) log.append(el('p', { class: 'hint', text: t('暂无积分记录') }));
  for (const item of entries.slice().reverse()) {
    const time = new Date((item.t || 0) * 1000);
    log.append(el('div', { class: 'credit-row' },
      el('span', { class: 'mono dim', text: `${time.getMonth() + 1}/${time.getDate()} ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` }),
      el('span', { class: item.delta >= 0 ? 'plus' : '', text: (item.delta >= 0 ? '+' : '') + item.delta }),
      el('span', { class: 'dim', text: t(item.kind === 'topup' ? '充值' : 'AI 分析') + (item.note ? ' · ' + item.note : '') }),
      el('b', { class: 'mono', text: ' ' + (item.balance ?? '') })));
  }
  const m = modal({
    title: t('账号与积分'),
    body: el('div', {},
      el('div', { class: 'auth-head' },
        el('div', {}, el('b', { text: u.name }), el('div', { class: 'dim small', text: u.email || (u.provider === 'google' ? 'Google' : t('账号密码登录')) })),
        el('div', { class: 'credit-badge' }, icon('spark'), el('b', { class: 'mono', text: String(u.credits || 0) }), t('积分'))),
      el('p', { class: 'hint', style: 'margin:10px 2px' }, t('AI 分析按截图张数扣积分（1 张图 = 1 积分）；使用自己的 API Key 不消耗积分。')),
      log,
      el('div', { class: 'topup-box' },
        el('b', { text: t('充值') }),
        el('p', { class: 'hint', text: t('添加管理员微信，备注「充值」，转账后由管理员到账（通常几分钟）。') }),
        el('p', { class: 'mono', text: t('微信号：XPP_315（示例，可在设置中修改）') }))),
    foot: [
      el('button', { type: 'button', class: 'btn-line danger', text: t('退出登录'), onclick: async () => {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
        await refreshMe();
        m.close();
        toast(t('已退出登录'));
      } }),
      el('button', { type: 'button', class: 'primary-btn', text: t('关闭'), onclick: () => m.close() }),
    ],
  });
}

// ---- 积分不足弹窗 ----
export function openTopup(info = {}) {
  const m = modal({
    title: t('积分不足'),
    body: el('div', {},
      el('p', {}, t(info.need ? `本次 AI 分析需要 ${info.need} 积分` + (info.balance != null ? `，当前余额 ${info.balance}` : '') : '积分余额不足') + t('。两个办法：')),
      el('ol', { class: 'topup-ways' },
        el('li', {}, t('充值积分：添加管理员微信（备注「充值」），转账后几分钟内到账。')),
        el('li', {}, t('免积分：在「偏好设置 › AI」里改用自己的 API Key，费用由服务商结算。'))),
      el('p', { class: 'mono', style: 'margin-top:10px', text: t('微信号：XPP_315（示例，可在设置中修改）') })),
    foot: [
      el('button', { type: 'button', class: 'btn-line', text: t('改用我的 API Key'), onclick: () => { m.close(); bus.emit('openSettings', 'ai'); } }),
      el('button', { type: 'button', class: 'primary-btn', text: t('知道了'), onclick: () => m.close() }),
    ],
  });
}

// 登录态变化时刷新 AI 面板的可用性
bus.on('auth:changed', () => {
  document.body.classList.toggle('logged-in', !!auth.user);
  bus.emit('ai:availability');
});

// 401 / 402 统一处理（aiprovider 调用）
bus.on('auth:loginRequired', () => openLogin('login'));
bus.on('auth:noCredits', (info) => openTopup(info || {}));
