'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '..', 'video-notes.user.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const storage = new Map();

assert.match(source, /bestScore\s*=\s*-Infinity/, '零尺寸视频仍应作为检测候选项');
assert.match(source, /searchParams\.set\("t"/, 'Bilibili 导出跳转应使用官方 t 参数');

const runtimeStart = source.indexOf('var scriptLines = [');
const runtimeArrayStart = source.indexOf('[', runtimeStart);
const runtimeArrayEnd = source.indexOf('\n    ];', runtimeArrayStart);
assert.ok(runtimeStart > 0 && runtimeArrayEnd > runtimeArrayStart, '应能定位导出页运行时代码');
const runtimeLines = vm.runInNewContext(
  source.slice(runtimeArrayStart, runtimeArrayEnd + 6),
  {
    dur: 600,
    embed: { type: 'video' },
    info: { title: '测试视频' },
    safePageUrl: 'https://example.com/video',
    now: '2026-07-24 00:00:00',
    safeScriptJson: JSON.stringify
  }
);
const exportRuntime = runtimeLines.join('\n');

assert.match(exportRuntime, /function syncColumnHeight\(\)/, '导出页应同步左右栏高度');
assert.match(exportRuntime, /new ResizeObserver\(syncColumnHeight\)/, '导出页应监听左栏尺寸变化');
assert.match(exportRuntime, /matchMedia\("\(max-width:800px\)"\)/, '移动端应取消固定栏高');
assert.match(source, /\.note-list\{[^}]*overflow-y:auto[^}]*scrollbar-gutter:stable/, '笔记列表应提供稳定滚动条');
assert.match(source, /overscroll-behavior:contain/, '笔记滚动不应带动整个页面');
assert.match(exportRuntime, /var collapsedNotes=Object\.create\(null\)/, '折叠状态应仅保存在当前页面内存');
assert.match(exportRuntime, /function makeIconButton\(/, '导出页应统一创建图标按钮');
assert.match(exportRuntime, /function toggleCard\(/, '导出页应支持单条笔记折叠');
assert.match(exportRuntime, /function toggleAllCards\(/, '导出页应支持一键折叠');
assert.match(exportRuntime, /aria-label/, '图标按钮应提供无障碍名称');
assert.match(exportRuntime, /classList\.toggle\("is-collapsed"/, '折叠状态应通过语义类控制');
assert.match(source, /id="collapseAllBtn"/, '全部笔记标题旁应提供一键折叠按钮');
assert.match(source, /text-overflow:ellipsis/, '折叠后的笔记预览应限制为一行');
assert.doesNotMatch(exportRuntime, /JSON\.stringify\(collapsedNotes\)/, '导出时不应持久化折叠状态');
assert.doesNotThrow(() => new vm.Script(exportRuntime), '导出页运行时代码应保持语法有效');
assert.match(exportRuntime, /new window\.YT\.Player/, 'YouTube 导出应接入 IFrame Player API');
assert.match(exportRuntime, /addEventListener\("timeupdate"/, '原生视频应同步播放进度');
assert.match(exportRuntime, /location\.protocol==="file:"/, 'YouTube 本地文件导出应启用错误 153 降级方案');
assert.match(exportRuntime, /setupYouTubeFileFallback/, 'YouTube 本地文件导出应提供官网时间点跳转');
assert.match(exportRuntime, /searchParams\.set\("origin",location\.origin\)/, 'YouTube HTTP 导出应声明嵌入来源');
const bilibiliRuntime = exportRuntime.slice(
  exportRuntime.indexOf('function setupBilibiliPlayer'),
  exportRuntime.indexOf('function setupGenericFrame')
);
assert.doesNotMatch(bilibiliRuntime, /messageTime|addEventListener\("message"/, 'Bilibili 不应依赖未公开的进度消息');
assert.match(
  source,
  /referrerpolicy="strict-origin-when-cross-origin"/,
  'YouTube iframe 应使用官方建议的 Referrer Policy'
);

const localStorage = {
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null;
  },
  setItem(key, value) {
    storage.set(key, String(value));
  },
  removeItem(key) {
    storage.delete(key);
  }
};

const document = {
  readyState: 'loading',
  addEventListener() {},
  documentElement: {
    attributes: new Map(),
    getAttribute(name) {
      return this.attributes.get(name) || null;
    },
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    },
    removeAttribute(name) {
      this.attributes.delete(name);
    }
  },
  createElement() {
    return { textContent: '', innerHTML: '' };
  }
};

const window = {
  crypto: { randomUUID: crypto.randomUUID },
  addEventListener() {},
  removeEventListener() {}
};

const context = {
  window,
  unsafeWindow: window,
  document,
  localStorage,
  location: {
    href: 'https://www.youtube.com/watch?v=abc123XYZ_0&t=120&utm_source=test',
    hostname: 'www.youtube.com',
    origin: 'https://www.youtube.com',
    pathname: '/watch',
    search: '?v=abc123XYZ_0&t=120&utm_source=test'
  },
  history: {},
  console,
  URL,
  URLSearchParams,
  Number,
  Date,
  Math,
  JSON,
  Object,
  Array,
  String,
  RegExp,
  setTimeout,
  clearTimeout
};

vm.createContext(context);
vm.runInContext(source, context, { filename: sourcePath });

const api = window.__VIDEO_NOTES__.test;

assert.equal(window.__VIDEO_NOTES__.version, '5.0.8');
assert.match(source, /innerHTML\s*=\s*trustedHtml\(value\)/, '页面 HTML 写入应经过 Trusted Types 兼容层');
assert.match(source, /insertAdjacentHTML\('beforeend',\s*trustedHtml\(value\)\)/, '追加 UI 应经过 Trusted Types 兼容层');
assert.match(source, /selectBestVideo\(player \|\| document\)/, '正式平台应只在主播放器中选择视频');

assert.equal(api.isBilibiliVideoRoute({
  pathname: '/',
  search: ''
}), false, 'Bilibili 首页不得触发');
assert.equal(api.isBilibiliVideoRoute({
  pathname: '/v/popular/all',
  search: ''
}), false, 'Bilibili 视频列表页不得触发');
assert.equal(api.isBilibiliVideoRoute({
  pathname: '/video/BV1xx411c7mU/',
  search: ''
}), true, 'Bilibili BV 视频详情页应触发');
assert.equal(api.isBilibiliVideoRoute({
  pathname: '/bangumi/play/ep123456',
  search: ''
}), true, 'Bilibili 番剧播放页应触发');
assert.equal(api.isBilibiliVideoRoute({
  pathname: '/festival/example',
  search: '?bvid=BV1xx411c7mU'
}), true, 'Bilibili 节庆正式播放页应触发');

assert.equal(api.isYouTubeVideoRoute({
  hostname: 'www.youtube.com',
  pathname: '/',
  search: ''
}), false, 'YouTube 首页不得触发');
assert.equal(api.isYouTubeVideoRoute({
  hostname: 'www.youtube.com',
  pathname: '/results',
  search: '?search_query=test'
}), false, 'YouTube 搜索页不得触发');
assert.equal(api.isYouTubeVideoRoute({
  hostname: 'www.youtube.com',
  pathname: '/watch',
  search: '?v=abc123XYZ_0'
}), true, 'YouTube watch 视频页应触发');
assert.equal(api.isYouTubeVideoRoute({
  hostname: 'www.youtube.com',
  pathname: '/shorts/abc123XYZ_0',
  search: ''
}), true, 'YouTube Shorts 视频页应触发');

function genericVideo(overrides = {}) {
  return {
    isConnected: true,
    controls: true,
    muted: false,
    loop: false,
    currentSrc: 'https://example.com/video.mp4',
    src: '',
    duration: 120,
    closest() { return null; },
    getBoundingClientRect() {
      return { width: 960, height: 540 };
    },
    ...overrides
  };
}

assert.equal(api.isGenericVideoCandidate(genericVideo()), true, '标准 HTML5 主视频应触发');
assert.equal(api.isGenericVideoCandidate(genericVideo({
  controls: false,
  muted: true,
  loop: true
})), false, '静音循环预览不得触发');
assert.equal(api.isGenericVideoCandidate(genericVideo({
  closest() { return {}; }
})), false, '视频卡片中的预览不得触发');
assert.equal(api.isGenericVideoCandidate(genericVideo({
  getBoundingClientRect() { return { width: 240, height: 135 }; }
})), false, '小尺寸预览不得触发');

assert.equal(api.fmt(0), '00:00');
assert.equal(api.fmt(3661), '1:01:01');
assert.equal(api.fmt(Infinity), '00:00');

assert.equal(api.parseTime('01:30'), 90);
assert.equal(api.parseTime('1:02:03'), 3723);
assert.equal(api.parseTime('90'), 90);
assert.equal(api.parseTime('1:99'), null);
assert.equal(api.parseTime('-1'), null);
assert.equal(api.parseTime('Infinity'), null);

const malicious = [{ content: '</script><img src=x onerror=alert(1)>\u2028' }];
const encoded = api.safeScriptJson(malicious);
assert.equal(encoded.includes('</script>'), false);
assert.deepEqual(JSON.parse(encoded), malicious);

assert.equal(api.safeFileName('a/b:c*?"<>|'), 'a_b_c______');
assert.equal(
  api.normalizeStoredPageId('abc123XYZ_0'),
  'youtube:video:abc123XYZ_0'
);

storage.set('video_notes_data', JSON.stringify([
  { pageId: 'abc123XYZ_0', timestamp: 10, content: ' 第一条 ' },
  { pageId: 'abc123XYZ_0', timestamp: 'bad', content: '坏数据' },
  null
]));
const normalized = api.getNotes();
assert.equal(normalized.length, 1);
assert.equal(normalized[0].content, '第一条');
assert.match(normalized[0].id, /^[A-Za-z0-9_-]{6,128}$/);
assert.equal(normalized[0].pageId, 'youtube:video:abc123XYZ_0');

const duplicateTime = [
  {
    id: 'note-one',
    pageId: 'youtube:video:abc123XYZ_0',
    timestamp: 20,
    content: 'A',
    createdAt: new Date().toISOString()
  },
  {
    id: 'note-two',
    pageId: 'youtube:video:abc123XYZ_0',
    timestamp: 20,
    content: 'B',
    createdAt: new Date().toISOString()
  }
];
assert.equal(api.saveNotes(duplicateTime), true);
assert.deepEqual(api.getNotes().map((note) => note.id), ['note-one', 'note-two']);

assert.equal(source.includes('window.__videoNotesRun === true'), false);
assert.equal(source.includes("safeScriptJson(notes)"), true);

console.log('video-notes v5 core tests passed');
