// 产品信息与全局常量 —— 改品牌名、口号只需改这一个文件
export const BRAND = {
  name: '拆片 Studio',
  wordmark: '拆片',
  latin: 'Chaipian Studio',
  tagline: '逐帧看片、探测镜头，AI 整片分析与分镜整理',
  home: '/',            // 顶栏 Logo / 官网 跳转地址
  account: '/',         // 「个人中心」跳转地址
};

export const VERSION = '1.0.0';

export const FPS_PRESETS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];

export const ACCEPT_VIDEO = 'video/mp4,video/quicktime,video/webm,video/x-m4v,video/x-matroska,.mp4,.mov,.m4v,.webm,.mkv';

// 分镜表可配置的列；ai 表示该列允许由 AI 填写
export const SHOT_COLUMNS = [
  { key: 'thumb', label: '画面', fixed: true },
  { key: 'shotSize', label: '景别构图', ai: true },
  { key: 'camera', label: '运镜', ai: true },
  { key: 'lighting', label: '灯光', ai: true },
  { key: 'content', label: '画面内容', ai: true },
  { key: 'note', label: '备注', ai: false },
];
