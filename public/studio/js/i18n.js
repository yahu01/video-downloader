// 多语言：界面默认写中文，English 通过「中文 → 英文」词典替换（词典见 en.js）。
// 静态界面文本在启动时登记后自动替换；JS 里动态生成的界面文案用 t('中文') 包一下。
import { bus } from './bus.js';
import { settings, saveSettings } from './settings.js';

export const EN = {};
const ATTRS = ['title', 'placeholder', 'aria-label'];
const CJK = /[\u3400-\u9fff]/;
const cache = new Map();
const statics = [];
let collected = false;
let keys = [];

export function lang() {
  const l = settings.lang;
  if (l === 'zh' || l === 'en') return l;
  return /^zh\b/i.test(navigator.language || '') ? 'zh' : 'en';
}

// 整句优先匹配，找不到整句时再按词条（长词优先）替换
export function t(text) {
  if (typeof text !== 'string' || !text || lang() !== 'en' || !CJK.test(text)) return text;
  if (cache.has(text)) return cache.get(text);
  if (!keys.length) keys = Object.keys(EN).sort((a, b) => b.length - a.length);
  let out = text;
  if (EN[text]) {
    out = EN[text];
  } else {
    for (const key of keys) {
      if (out.includes(key)) out = out.split(key).join(EN[key]);
    }
  }
  if (cache.size > 20000) cache.clear();
  cache.set(text, out);
  return out;
}

export function setDictionary(dict) {
  Object.keys(EN).forEach((k) => delete EN[k]);
  Object.assign(EN, dict || {});
  keys = [];
  cache.clear();
}

// 登记 root 下的静态中文文本（只在首次调用时登记），之后每次调用都按当前语言替换一遍
export function applyLang(root = document) {
  if (!collected) {
    collected = true;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const zh = node.nodeValue.trim();
      if (zh && CJK.test(zh)) statics.push({ node, zh, lead: node.nodeValue.match(/^\s*/)[0], trail: node.nodeValue.match(/\s*$/)[0] });
    }
    for (const elm of root.querySelectorAll('*')) {
      for (const attr of ATTRS) {
        const zh = elm.getAttribute(attr);
        if (zh && CJK.test(zh)) statics.push({ node: elm, attr, zh });
      }
    }
  }
  const en = lang() === 'en';
  for (const entry of statics) {
    const text = en ? t(entry.zh) : entry.zh;
    if (entry.attr) entry.node.setAttribute(entry.attr, text);
    else entry.node.nodeValue = entry.lead + text + entry.trail;
  }
  document.documentElement.lang = en ? 'en' : 'zh-CN';
}

export function setLang(l) {
  cache.clear();
  saveSettings({ lang: l });
  applyLang();
  bus.emit('change:lang');
}
