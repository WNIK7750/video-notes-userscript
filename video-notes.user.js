// ==UserScript==
// @name         视频笔记 5
// @namespace    video-notes-userscript
// @version      5.0.7
// @description  中性轻量的视频时间戳笔记工具，支持动态视频、专注模式、搜索、HTML 导出与 JSON 备份
// @author       Video Notes
// @match        *://*/*
// @grant        GM_info
// @sandbox      DOM
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function() {
  'use strict';
  var VERSION = '5.0.7';
  var PAGE_WINDOW = window;
  var INSTALL_MARKER = 'data-video-notes-installed';
  var ACTIVATE_EVENT = 'video-notes:activate';
  var existing = PAGE_WINDOW.__VIDEO_NOTES__;
  if (existing && typeof existing.activate === 'function') {
    existing.activate('reinjection');
    return;
  }
  if (document.documentElement.getAttribute(INSTALL_MARKER)) {
    document.dispatchEvent(new CustomEvent(ACTIVATE_EVENT));
    return;
  }

  /* ========== 全局状态 ========== */
  var S = {
    video: null,
    pageId: '',
    adapter: null,
    mode: '',
    searchKw: '',
    intervals: [],
    originalParent: null,
    originalNext: null,
    renderFloat: null,
    renderPage: null,
    panel: null,
    status: 'idle',
    dismissed: false,
    modeCleanups: [],
    globalCleanups: [],
    navTimer: 0,
    lastUrl: location.href,
    originalPushState: null,
    originalReplaceState: null,
    overlayPosition: null,
    draft: ''
  };

  var STORAGE_KEY = 'video_notes_data';
  var MODE_KEY = 'video_notes_mode';
  var MIGRATION_KEY = 'video_notes_migration_v5';
  var CORRUPT_KEY = 'video_notes_corrupt_backup';
  var UI_KEY = 'video_notes_ui';

  /* ========== 存储层（降级链） ========== */
  function getStore(key) {
    try {
      if (typeof localStorage !== 'undefined') return localStorage.getItem(key);
    } catch(e) {}
    return null;
  }
  function setStore(key, val) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(key, val);
        return localStorage.getItem(key) === val;
      }
    } catch(e) {
      console.warn('[VideoNotes] storage write failed:', e && e.message);
    }
    return false;
  }

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'vn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function validDate(value) {
    return typeof value === 'string' && !isNaN(Date.parse(value)) ? value : new Date().toISOString();
  }

  function normalizeNote(note) {
    if (!note || typeof note !== 'object') return null;
    var timestamp = Number(note.timestamp);
    if (!Number.isFinite(timestamp) || timestamp < 0 || typeof note.content !== 'string') return null;
    var content = note.content.trim();
    if (!content) return null;
    return {
      id: typeof note.id === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(note.id) ? note.id : makeId(),
      pageId: normalizeStoredPageId(typeof note.pageId === 'string' ? note.pageId : ''),
      timestamp: timestamp,
      content: content.slice(0, 20000),
      createdAt: validDate(note.createdAt),
      updatedAt: note.updatedAt ? validDate(note.updatedAt) : undefined
    };
  }

  function normalizeStoredPageId(pageId) {
    if (/^BV[\w]+$/.test(pageId)) return 'bilibili:video:' + pageId + ':p1';
    if (/youtube\.com|youtu\.be/.test(location.hostname) && /^[\w-]{6,}$/.test(pageId) && pageId.indexOf(':') === -1) {
      return 'youtube:video:' + pageId;
    }
    if (/^https?:\/\//.test(pageId)) {
      try {
        var oldUrl = new URL(pageId);
        if (oldUrl.origin === location.origin) {
          oldUrl.hash = '';
          ['t', 'time_continue', 'start', 'utm_source', 'utm_medium', 'utm_campaign'].forEach(function(key) {
            oldUrl.searchParams.delete(key);
          });
          return 'generic:page:' + oldUrl.origin + oldUrl.pathname + oldUrl.search;
        }
      } catch(e) {}
    }
    return pageId;
  }

  function getNotes() {
    var raw = getStore(STORAGE_KEY);
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('notes payload is not an array');
      var seen = {};
      var changed = false;
      var notes = parsed.map(function(note) {
        var normalized = normalizeNote(note);
        if (!normalized) { changed = true; return null; }
        while (seen[normalized.id]) { normalized.id = makeId(); changed = true; }
        seen[normalized.id] = true;
        if (!note.id || note.content !== normalized.content || Number(note.timestamp) !== normalized.timestamp ||
            note.pageId !== normalized.pageId) changed = true;
        return normalized;
      }).filter(Boolean);
      if (changed) setStore(STORAGE_KEY, JSON.stringify(notes));
      return notes;
    } catch(e) {
      setStore(CORRUPT_KEY + '_' + Date.now(), raw);
      setStore(STORAGE_KEY, '[]');
      console.error('[VideoNotes] invalid storage payload:', e);
      return [];
    }
  }
  function saveNotes(notes) {
    if (!Array.isArray(notes)) return false;
    var normalized = notes.map(normalizeNote).filter(Boolean);
    var ok = setStore(STORAGE_KEY, JSON.stringify(normalized));
    if (!ok) toast('保存失败，请检查浏览器存储空间', 'error');
    return ok;
  }
  function getModePref() { return getStore(MODE_KEY) || 'float'; }
  function setModePref(m) { setStore(MODE_KEY, m); }

  function migrateV3() {
    try {
      if (getStore(MIGRATION_KEY) === 'done') return;
      var old = getStore('bilibili_video_notes_v3');
      if (!old) { setStore(MIGRATION_KEY, 'done'); return; }
      var oldNotes = JSON.parse(old);
      if (!Array.isArray(oldNotes) || !oldNotes.length) { setStore(MIGRATION_KEY, 'done'); return; }
      var current = getNotes();
      var changed = false;
      oldNotes.forEach(function(n) {
        var exists = current.some(function(c) {
          return c.pageId === n.bvid && c.timestamp === n.timestamp && c.content === n.content;
        });
        if (!exists) {
          current.push({
            id: makeId(),
            pageId: 'bilibili:video:' + n.bvid + ':p1',
            timestamp: Number(n.timestamp) || 0,
            content: n.content,
            createdAt: n.createdAt || new Date().toISOString()
          });
          changed = true;
        }
      });
      if (!changed || saveNotes(current)) setStore(MIGRATION_KEY, 'done');
    } catch(e) {
      console.warn('[VideoNotes] v3 migration failed:', e && e.message);
    }
  }

  /* ========== 工具函数 ========== */
  function fmt(s) {
    if (!s || !Number.isFinite(Number(s))) return '00:00';
    s = Math.floor(s);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    if (h > 0) return h + ':' + ('0' + m).slice(-2) + ':' + ('0' + sec).slice(-2);
    return ('0' + m).slice(-2) + ':' + ('0' + sec).slice(-2);
  }

  function parseTime(str) {
    if (!str) return null;
    str = str.trim();
    if (!str) return null;
    var parts = str.split(':');
    if (parts.length === 2) {
      var m = parseInt(parts[0], 10);
      var sec = parseFloat(parts[1]);
      if (isNaN(m) || isNaN(sec) || m < 0 || sec < 0 || sec >= 60) return null;
      return m * 60 + sec;
    }
    if (parts.length === 3) {
      var h = parseInt(parts[0], 10);
      var m2 = parseInt(parts[1], 10);
      var sec2 = parseFloat(parts[2]);
      if (isNaN(h) || isNaN(m2) || isNaN(sec2) || h < 0 || m2 < 0 || m2 >= 60 || sec2 < 0 || sec2 >= 60) return null;
      return h * 3600 + m2 * 60 + sec2;
    }
    var v = parseFloat(str);
    return !Number.isFinite(v) || v < 0 ? null : v;
  }

  function esc(t) {
    var d = document.createElement('div');
    d.textContent = t || '';
    return d.innerHTML;
  }

  var htmlPolicy;
  function trustedHtml(value) {
    var source = String(value == null ? '' : value);
    if (htmlPolicy === false) return source;
    if (!htmlPolicy) {
      var factory = window.trustedTypes;
      if (!factory || typeof factory.createPolicy !== 'function') {
        htmlPolicy = false;
        return source;
      }
      try {
        htmlPolicy = factory.createPolicy('video-notes', {
          createHTML: function(input) { return input; }
        });
      } catch(e) {
        try {
          htmlPolicy = factory.createPolicy('default', {
            createHTML: function(input) { return input; }
          });
        } catch(ex) {
          htmlPolicy = false;
          console.warn('[VideoNotes] Trusted Types policy unavailable:', ex && ex.message);
          return source;
        }
      }
    }
    return htmlPolicy.createHTML(source);
  }

  function setHtml(element, value) {
    element.innerHTML = trustedHtml(value);
  }

  function appendHtml(element, value) {
    element.insertAdjacentHTML('beforeend', trustedHtml(value));
  }

  function highlight(text, kw) {
    var e = esc(text);
    if (!kw) return e.replace(/\n/g, '<br>');
    var ek = esc(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try { return e.replace(new RegExp('(' + ek + ')', 'gi'), '<mark>$1</mark>').replace(/\n/g, '<br>'); }
    catch(ex) { return e.replace(/\n/g, '<br>'); }
  }

  function safeScriptJson(value) {
    return JSON.stringify(value)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function safeHttpUrl(value) {
    try {
      var url = new URL(value, location.href);
      return /^(https?):$/.test(url.protocol) ? url.href : '';
    } catch(e) { return ''; }
  }

  function safeFileName(value) {
    return String(value || '视频笔记')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || '视频笔记';
  }

  function toast(msg, type) {
    var el = document.createElement('div');
    el.textContent = msg;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
    el.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);' +
      'background:' + (type === 'error' ? '#ef4444' : 'rgba(17,24,39,.92)') + ';color:#fff;' +
      'padding:10px 22px;border-radius:999px;z-index:999999;font-size:13px;pointer-events:none;' +
      'transition:opacity .3s;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;';
    document.body.appendChild(el);
    setTimeout(function() { el.style.opacity = '0'; }, 1600);
    setTimeout(function() { if (el.parentNode) el.remove(); }, 2000);
  }

  function addInterval(fn, ms) {
    var id = setInterval(fn, ms);
    S.intervals.push(id);
    return id;
  }

  function addModeListener(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    S.modeCleanups.push(function() { target.removeEventListener(type, handler, options); });
  }

  function addGlobalListener(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    S.globalCleanups.push(function() { target.removeEventListener(type, handler, options); });
  }

  function cleanupModeResources() {
    S.modeCleanups.splice(0).forEach(function(dispose) {
      try { dispose(); } catch(e) {}
    });
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }

  function getUiPrefs() {
    try { return JSON.parse(getStore(UI_KEY)) || {}; } catch(e) { return {}; }
  }

  function saveUiPrefs(patch) {
    var prefs = getUiPrefs();
    Object.keys(patch).forEach(function(key) { prefs[key] = patch[key]; });
    setStore(UI_KEY, JSON.stringify(prefs));
  }

  function bindResize(handle, ta, isTop) {
    if (!handle || !ta) return;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('tabindex', '0');
    handle.setAttribute('aria-label', '调整输入框高度');
    handle.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      e.stopPropagation();
      if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
      var startY = e.clientY;
      var startH = ta.offsetHeight;
      document.body.style.cursor = 'ns-resize';
      document.body.style.userSelect = 'none';
      function onMove(ev) {
        var delta = ev.clientY - startY;
        var newH = startH + (isTop ? -delta : delta);
        newH = Math.max(40, Math.min(800, newH));
        ta.style.height = newH + 'px';
      }
      function onUp() {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    });
    handle.addEventListener('keydown', function(e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      var delta = e.key === 'ArrowDown' ? 16 : -16;
      if (isTop) delta *= -1;
      ta.style.height = Math.max(40, Math.min(800, ta.offsetHeight + delta)) + 'px';
    });
  }

  function openTimeModal(duration, callback) {
    var previousFocus = document.activeElement;
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;' +
      'background:rgba(0,0,0,.4);z-index:999999;display:flex;align-items:center;justify-content:center;';

    var box = document.createElement('div');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'vn-time-dialog-title');
    box.style.cssText = 'background:#fff;border-radius:16px;padding:24px;width:320px;' +
      'box-shadow:0 8px 30px rgba(0,0,0,.15);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;';

    var title = document.createElement('div');
    title.id = 'vn-time-dialog-title';
    title.textContent = '指定笔记时间';
    title.style.cssText = 'font-size:15px;font-weight:600;color:#111827;margin-bottom:14px;';

    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'mm:ss 或秒数（留空使用当前进度）';
    input.style.cssText = 'width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #e5e7eb;' +
      'border-radius:10px;font-size:13px;outline:none;margin-bottom:8px;';

    var hint = document.createElement('div');
    hint.textContent = '时间范围：0:00 ~ ' + fmt(duration);
    hint.style.cssText = 'font-size:11px;color:#9ca3af;margin-bottom:14px;';

    var btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

    var cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消';
    cancelBtn.type = 'button';
    cancelBtn.style.cssText = 'padding:8px 16px;background:transparent;color:#6b7280;border:1px solid #e5e7eb;' +
      'border-radius:999px;cursor:pointer;font-size:13px;';

    var confirmBtn = document.createElement('button');
    confirmBtn.textContent = '确认';
    confirmBtn.type = 'button';
    confirmBtn.style.cssText = 'padding:8px 16px;background:#111827;color:#fff;border:none;' +
      'border-radius:999px;cursor:pointer;font-size:13px;font-weight:500;';

    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(confirmBtn);
    box.appendChild(title);
    box.appendChild(input);
    box.appendChild(hint);
    box.appendChild(btnRow);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    input.focus();

    function close() {
      if (overlay.parentNode) overlay.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    }
    function doConfirm() {
      var val = input.value.trim();
      var ts;
      if (!val) {
        var v = S.video || selectBestVideo();
        ts = v ? v.currentTime : 0;
      } else {
        ts = parseTime(val);
      }
      if (ts === null || ts < 0 || (duration && ts > duration)) {
        hint.style.color = '#ef4444';
        hint.textContent = '时间超出范围，请输入 0:00 ~ ' + fmt(duration) + ' 之间的值';
        return;
      }
      callback(ts);
      close();
    }
    confirmBtn.onclick = doConfirm;
    cancelBtn.onclick = close;
    overlay.onclick = function(e) { if (e.target === overlay) close(); };
    input.onkeydown = function(e) {
      if (e.key === 'Enter') { e.preventDefault(); doConfirm(); }
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
  }

  function confirmAction(message, onConfirm) {
    var previousFocus = document.activeElement;
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.38);z-index:2147483640;display:flex;align-items:center;justify-content:center;padding:16px;';
    var box = document.createElement('div');
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'vn-confirm-title');
    box.style.cssText = 'width:min(340px,100%);background:#fff;border:1px solid #e5e5e5;border-radius:16px;padding:20px;box-shadow:0 18px 50px rgba(0,0,0,.18);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;';
    setHtml(box, '<div id="vn-confirm-title" style="font-size:15px;font-weight:600;color:#0d0d0d;margin-bottom:8px">确认操作</div>' +
      '<div style="font-size:13px;line-height:1.6;color:#5d5d5d;margin-bottom:18px"></div>' +
      '<div style="display:flex;justify-content:flex-end;gap:8px"><button type="button" data-cancel>取消</button><button type="button" data-confirm>删除</button></div>');
    box.children[1].textContent = message;
    var cancel = box.querySelector('[data-cancel]');
    var confirmButton = box.querySelector('[data-confirm]');
    [cancel, confirmButton].forEach(function(button) {
      button.style.cssText = 'min-height:38px;padding:8px 16px;border-radius:999px;border:1px solid #e5e5e5;background:#fff;color:#212121;cursor:pointer;font-size:13px;';
    });
    confirmButton.style.background = '#212121';
    confirmButton.style.color = '#fff';
    confirmButton.style.borderColor = '#212121';
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    function close() {
      overlay.remove();
      if (previousFocus && previousFocus.focus) previousFocus.focus();
    }
    cancel.onclick = close;
    confirmButton.onclick = function() { close(); onConfirm(); };
    overlay.onclick = function(e) { if (e.target === overlay) close(); };
    overlay.onkeydown = function(e) { if (e.key === 'Escape') close(); };
    cancel.focus();
  }

  /* ========== 站点适配器 ========== */
  function getBvid() {
    var m = location.pathname.match(/^\/video\/(BV[\w]+)/i);
    if (!m && /^\/festival\//.test(location.pathname)) {
      m = location.search.match(/[?&]bvid=(BV[\w]+)/i);
    }
    return m ? m[1] : '';
  }

  function getBilibiliContentKey() {
    var bvid = getBvid();
    if (bvid) return bvid;
    var av = location.pathname.match(/^\/video\/(av\d+)/i);
    if (av) return av[1].toLowerCase();
    var bangumi = location.pathname.match(/^\/bangumi\/play\/((?:ep|ss)\d+)/i);
    if (bangumi) return bangumi[1].toLowerCase();
    var cheese = location.pathname.match(/^\/cheese\/play\/(ep\d+)/i);
    return cheese ? ('cheese-' + cheese[1].toLowerCase()) : '';
  }

  function isBilibiliVideoRoute(loc) {
    loc = loc || location;
    var path = String(loc.pathname || '');
    if (/^\/video\/(?:BV[\w]+|av\d+)(?:\/|$)/i.test(path)) return true;
    if (/^\/bangumi\/play\/(?:ep|ss)\d+(?:\/|$)/i.test(path)) return true;
    if (/^\/cheese\/play\/ep\d+(?:\/|$)/i.test(path)) return true;
    return /^\/festival\//.test(path) && /(?:^|[?&])bvid=BV[\w]+(?:&|$)/i.test(String(loc.search || ''));
  }

  function getYouTubeId() {
    var m = location.href.match(/[?&]v=([\w-]+)/);
    if (m) return m[1];
    m = location.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)/);
    if (m) return m[1];
    if (/youtu\.be/.test(location.hostname)) {
      var p = location.pathname.split('/');
      return p.filter(Boolean)[0] || '';
    }
    return '';
  }

  function isYouTubeVideoRoute(loc) {
    loc = loc || location;
    var host = String(loc.hostname || '').toLowerCase();
    var path = String(loc.pathname || '');
    var search = String(loc.search || '');
    if (/(^|\.)youtu\.be$/.test(host)) return /^\/[\w-]{6,}(?:\/|$)/.test(path);
    if (!/(^|\.)youtube\.com$/.test(host)) return false;
    if (path === '/watch') return /(?:^|[?&])v=[\w-]{6,}(?:&|$)/.test(search);
    return /^\/(?:shorts|embed|live)\/[\w-]{6,}(?:\/|$)/.test(path);
  }

  function getBilibiliPart() {
    var params = new URLSearchParams(location.search);
    var part = params.get('p');
    var ep = location.pathname.match(/\/bangumi\/play\/(ep\d+|ss\d+)/);
    return ep ? ep[1] : ('p' + (part || '1'));
  }

  function canonicalGenericId() {
    try {
      var url = new URL(location.href);
      url.hash = '';
      ['t', 'time_continue', 'start', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
        'spm_id_from', 'from_source', 'share_source', 'share_medium'].forEach(function(key) {
        url.searchParams.delete(key);
      });
      Array.from(url.searchParams.keys()).forEach(function(key) {
        if (/token|sign|signature|expires|auth|session/i.test(key)) url.searchParams.delete(key);
      });
      return 'generic:page:' + url.origin + url.pathname + (url.search ? url.search : '');
    } catch(e) {
      return 'generic:page:' + location.origin + location.pathname;
    }
  }

  function getVideoSrc(v) {
    if (!v) return '';
    if (v.src && /^https?:\/\//.test(v.src)) return v.src;
    var sources = v.querySelectorAll('source');
    for (var i = 0; i < sources.length; i++) {
      if (sources[i].src && /^https?:\/\//.test(sources[i].src)) return sources[i].src;
    }
    return '';
  }

  function isGenericVideoCandidate(v) {
    if (!v || !v.isConnected) return false;
    if (v.closest && v.closest(
      '[data-video-preview],.bili-video-card,.video-card,.feed-card,.video-page-card,.video-card-reco,' +
      '[class*="hover-preview"],[class*="video-preview"]'
    )) return false;
    var r = v.getBoundingClientRect();
    if (r.width < 320 || r.height < 180) return false;
    if (v.muted && v.loop && !v.controls) return false;
    var duration = Number(v.duration);
    var hasMedia = !!(v.currentSrc || v.src || (Number.isFinite(duration) && duration > 0));
    return !!v.controls && hasMedia;
  }

  var adapters = {
    bilibili: {
      name: 'bilibili',
      match: function() {
        return /(^|\.)bilibili\.com$/i.test(location.hostname) || /^b23\.tv$/i.test(location.hostname);
      },
      isVideoPage: isBilibiliVideoRoute,
      getVideoId: function() {
        var key = getBilibiliContentKey();
        return key ? ('bilibili:video:' + key + ':' + getBilibiliPart()) : '';
      },
      getTitle: function() {
        var el = document.querySelector('h1.video-title, .video-title-href, h1');
        return el ? el.textContent.trim() : document.title;
      },
      getPlayer: function() {
        return document.querySelector('.bpx-player-container')
          || document.querySelector('#bilibili-player')
          || document.querySelector('.bilibili-player-video-wrap');
      },
      getProgress: function() {
        return document.querySelector('.bpx-player-progress-wrap, .bui-area');
      },
      getEmbedUrl: function() {
        var bvid = getBvid();
        if (!bvid) return '';
        var part = getBilibiliPart().match(/^p(\d+)$/);
        var page = part ? part[1] : '1';
        return 'https://player.bilibili.com/player.html?bvid=' + bvid + '&p=' + page + '&page=' + page +
          '&high_quality=1&as_wide=1&danmaku=0&autoplay=0';
      }
    },
    youtube: {
      name: 'youtube',
      match: function() {
        return /(^|\.)youtube\.com$/i.test(location.hostname) || /(^|\.)youtu\.be$/i.test(location.hostname);
      },
      isVideoPage: isYouTubeVideoRoute,
      getVideoId: function() {
        var id = getYouTubeId();
        return id ? ('youtube:video:' + id) : canonicalGenericId();
      },
      getTitle: function() {
        var el = document.querySelector('h1.ytd-watch-metadata, h1.title');
        return el ? el.textContent.trim() : document.title;
      },
      getPlayer: function() {
        return document.querySelector('#movie_player')
          || document.querySelector('.html5-video-player');
      },
      getProgress: function() {
        return document.querySelector('.ytp-progress-bar-container, .ytp-progress-bar');
      },
      getEmbedUrl: function() {
        var id = getYouTubeId();
        if (!id) return '';
        return 'https://www.youtube.com/embed/' + id + '?enablejsapi=1';
      }
    },
    generic: {
      name: 'generic',
      match: function() { return true; },
      isVideoPage: function() { return true; },
      getVideoId: canonicalGenericId,
      getTitle: function() { return document.title; },
      getPlayer: function() { return null; },
      getProgress: function() { return null; },
      getEmbedUrl: function() {
        var v = S.video || selectBestVideo();
        return getVideoSrc(v);
      }
    }
  };

  function detectAdapter() {
    var names = ['bilibili', 'youtube', 'generic'];
    for (var i = 0; i < names.length; i++) {
      if (adapters[names[i]].match()) return adapters[names[i]];
    }
    return adapters.generic;
  }

  /* ========== 视频检测 ========== */
  function selectBestVideo(root) {
    root = root || document;
    var videos;
    if (root.tagName === 'VIDEO') videos = [root];
    else videos = root.querySelectorAll ? root.querySelectorAll('video') : [];
    if (!videos.length) return null;
    var best = null, bestScore = -Infinity;
    for (var i = 0; i < videos.length; i++) {
      if (!videos[i].isConnected) continue;
      var r = videos[i].getBoundingClientRect();
      var area = r.width * r.height;
      var visible = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
      var score = area + (visible ? 100000 : 0) + (!videos[i].paused ? 500000 : 0) +
        (Number.isFinite(videos[i].duration) && videos[i].duration > 30 ? 50000 : 0);
      if (r.width < 160 || r.height < 90) score -= 300000;
      if (score > bestScore) { bestScore = score; best = videos[i]; }
    }
    return best;
  }

  function getVideoInfo() {
    var v = S.video || selectBestVideo();
    if (!v) return null;
    var adapter = S.adapter || detectAdapter();
    return {
      title: adapter.getTitle(),
      url: location.href,
      duration: v.duration || 0,
      currentTime: v.currentTime || 0,
      pageId: adapter.getVideoId()
    };
  }

  function detectPage() {
    var adapter = detectAdapter();
    if (!adapter || !adapter.isVideoPage || !adapter.isVideoPage()) return false;
    var player = adapter.getPlayer ? adapter.getPlayer() : null;
    if (adapter.name !== 'generic' && !player) return false;
    var v = selectBestVideo(player || document);
    if (!v) return false;
    if (adapter.name === 'generic' && !isGenericVideoCandidate(v)) return false;
    S.video = v;
    S.adapter = adapter;
    S.pageId = S.adapter.getVideoId();
    return !!S.pageId;
  }

  /* ========== 进度条标记覆盖（悬浮窗模式） ========== */
  var pbOverlay = null;
  function buildOverlay() {
    if (pbOverlay) pbOverlay.remove();
    var container = S.adapter ? S.adapter.getProgress() : null;
    if (!container) return;
    var notes = getNotes().filter(function(n) { return n.pageId === S.pageId; });
    if (!notes.length) return;

    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:1000;';
    wrap.className = 'vn-pb-overlay';

    notes.forEach(function(n) {
      var v = S.video || selectBestVideo();
      var dur = v ? v.duration : 0;
      if (!dur) return;
      var left = (n.timestamp / dur) * 100;
      var dot = document.createElement('div');
      dot.style.cssText = 'position:absolute;left:' + left + '%;top:0;width:10px;height:100%;' +
        'background:rgba(17,24,39,.7);border-radius:2px;transform:translateX(-50%);pointer-events:auto;cursor:pointer;';
      dot.title = '[' + fmt(n.timestamp) + '] ' + n.content.slice(0, 60);
      dot.onclick = function(e) {
        e.stopPropagation();
        if (v) v.currentTime = n.timestamp;
      };
      wrap.appendChild(dot);
    });

    if (S.overlayPosition === null) S.overlayPosition = container.style.position || '';
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.appendChild(wrap);
    pbOverlay = wrap;
  }

  function removeOverlay() {
    if (pbOverlay) {
      var parent = pbOverlay.parentElement;
      pbOverlay.remove();
      if (parent && S.overlayPosition !== null) parent.style.position = S.overlayPosition;
      pbOverlay = null;
      S.overlayPosition = null;
    }
  }

  function refreshOverlay() {
    removeOverlay();
    buildOverlay();
  }

  /* ========== 全屏模式播放器捕获 ========== */
  function findPlayerContainer(v) {
    if (!v) return null;
    var el = v.parentElement;
    while (el && el !== document.body) {
      var r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && el.children.length <= 6) {
        return el;
      }
      el = el.parentElement;
    }
    return v.parentElement;
  }

  function capturePlayer() {
    var player = S.adapter ? S.adapter.getPlayer() : null;
    if (!player) {
      var v = S.video || selectBestVideo();
      if (v) player = findPlayerContainer(v);
    }
    if (!player) return null;
    S.originalParent = player.parentElement;
    S.originalNext = document.createComment('video-notes-player-anchor');
    S.originalParent.insertBefore(S.originalNext, player);
    return player;
  }

  function restorePlayer() {
    var pw = document.getElementById('vn-pg-player-wrap');
    if (!pw) return;
    var player = pw.firstElementChild;
    if (player && S.originalParent) {
      if (S.originalNext && S.originalNext.parentNode) {
        S.originalNext.parentNode.insertBefore(player, S.originalNext);
        S.originalNext.remove();
      } else if (S.originalParent.isConnected) {
        S.originalParent.appendChild(player);
      } else {
        document.body.appendChild(player);
      }
    }
    if (!player && S.originalNext && S.originalNext.parentNode) S.originalNext.remove();
    S.originalParent = null;
    S.originalNext = null;
  }

  /* ========== 笔记编辑 ========== */
  function doEnterEditMode(note, allNotes, textEl, renderFn) {
    if (textEl.parentNode.getAttribute('data-editing') === '1') return;
    textEl.parentNode.setAttribute('data-editing', '1');
    var orig = note.content;
    var area = document.createElement('div');
    area.style.cssText = 'margin-top:4px;';
    var ta = document.createElement('textarea');
    ta.style.cssText = 'width:100%;min-height:56px;padding:8px 10px;border:1px solid #e5e7eb;' +
      'border-radius:8px;resize:vertical;font-size:13px;font-family:inherit;outline:none;box-sizing:border-box;';
    ta.value = orig;
    var act = document.createElement('div');
    act.style.cssText = 'display:flex;gap:6px;justify-content:flex-end;margin-top:6px;';
    var cancel = document.createElement('button');
    cancel.textContent = '取消';
    cancel.style.cssText = 'padding:5px 14px;background:transparent;color:#6b7280;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:12px;';
    var save = document.createElement('button');
    save.textContent = '确认';
    save.style.cssText = 'padding:5px 14px;background:#111827;color:#fff;border:none;border-radius:999px;cursor:pointer;font-size:12px;';
    act.appendChild(cancel); act.appendChild(save);
    area.appendChild(ta); area.appendChild(act);
    textEl.style.display = 'none';
    textEl.parentNode.insertBefore(area, textEl.nextSibling);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    function doSave() {
      var c = ta.value.trim();
      if (!c) { toast('内容不能为空', 'error'); return; }
      note.content = c; note.updatedAt = new Date().toISOString();
      if (saveNotes(allNotes)) { renderFn(); refreshOverlay(); toast('已更新', 'success'); }
    }
    function doCancel() { area.remove(); textEl.style.display = ''; textEl.parentNode.removeAttribute('data-editing'); }
    save.onclick = doSave;
    cancel.onclick = doCancel;
    ta.onkeydown = function(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); doSave(); }
      if (e.key === 'Escape') { e.preventDefault(); doCancel(); }
    };
  }

  function doEditTimestamp(note, allNotes, renderFn) {
    var v = S.video || selectBestVideo();
    var dur = v ? v.duration : 0;
    openTimeModal(dur, function(ts) {
      note.timestamp = ts;
      note.updatedAt = new Date().toISOString();
      if (saveNotes(allNotes)) {
        renderFn();
        refreshOverlay();
        toast('时间已更新', 'success');
      }
    });
  }

  /* ========== CSS 字符串 ========== */
  function getCSS() {
    return [
      '#vn-root,#vn-pg-root{--vn-bg:#fff;--vn-subtle:#f7f7f8;--vn-hover:#f1f1f1;--vn-text:#0d0d0d;--vn-muted:#5d5d5d;--vn-faint:#8e8e8e;--vn-border:#e5e5e5;--vn-primary:#212121;--vn-danger:#c94747;--vn-focus:#0d0d0d}',
      '#vn-root{position:fixed;top:20px;right:20px;width:380px;max-width:calc(100vw - 16px);max-height:calc(100dvh - 16px);background:var(--vn-bg);border-radius:18px;box-shadow:0 12px 36px rgba(0,0,0,.12);z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:13px;color:var(--vn-text);overflow:hidden;border:1px solid var(--vn-border)}',
      '#vn-root *,#vn-pg-root *{box-sizing:border-box}',
      '#vn-root button,#vn-pg-root button,#vn-root input,#vn-pg-root input,#vn-root textarea,#vn-pg-root textarea{font:inherit}',
      '#vn-root button:focus-visible,#vn-pg-root button:focus-visible,#vn-root input:focus-visible,#vn-pg-root input:focus-visible,#vn-root textarea:focus-visible,#vn-pg-root textarea:focus-visible,[role="separator"]:focus-visible{outline:2px solid var(--vn-focus);outline-offset:2px}',
      '#vn-root.vn-collapsed{width:auto;height:auto}',
      '#vn-root.vn-collapsed .vn-body{display:none}',
      '.vn-hd{display:flex;align-items:center;justify-content:space-between;padding:11px 12px 11px 15px;background:#fff;color:var(--vn-text);cursor:move;user-select:none;border-bottom:1px solid var(--vn-border);touch-action:none}',
      '.vn-title{font-size:14px;font-weight:600}',
      '.vn-hd-btns{display:flex;gap:6px}',
      '.vn-hd-btn{background:transparent;border:none;color:var(--vn-muted);width:34px;height:34px;border-radius:9px;cursor:pointer;font-size:15px;display:flex;align-items:center;justify-content:center}',
      '.vn-hd-btn:hover{background:var(--vn-hover);color:var(--vn-text)}',
      '.vn-body{padding:14px;background:var(--vn-subtle);overflow:auto;max-height:calc(100dvh - 62px)}',
      '.vn-info{padding:10px 12px;background:#fff;border-radius:12px;margin-bottom:12px;border:1px solid #f3f4f6}',
      '.vn-vid-title{font-size:13px;font-weight:600;color:#111827;line-height:1.4;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.vn-vid-meta{font-size:11px;color:#6b7280;display:flex;gap:8px}',
      '.vn-label{font-size:12px;color:#6b7280;margin-bottom:6px}',
      '.vn-input-row{display:flex;gap:8px;margin-bottom:12px}',
      '.vn-input-btns{display:flex;flex-direction:column;gap:6px}',
      '.vn-ta-wrap{position:relative;flex:1;display:flex;min-height:110px}',
      '.vn-ta{flex:1;width:100%;min-height:110px;padding:12px 14px;border:1px solid #e5e7eb;border-radius:12px;resize:none;font-size:13px;font-family:inherit;outline:none}',
      '.vn-ta:focus{border-color:#111827}',
      '.vn-ta-resize{position:absolute;right:4px;width:18px;height:14px;cursor:ns-resize;display:flex;align-items:center;justify-content:center;color:#9ca3af;pointer-events:auto;z-index:2;font-size:10px;line-height:1;user-select:none}',
      '.vn-ta-resize.top{top:4px}',
      '.vn-ta-resize.bot{bottom:4px}',
      '.vn-ta-resize::before{content:"⠿"}',
      '.vn-ta-resize:hover{color:#374151}',
      '.vn-btn-primary{padding:10px 16px;background:#111827;color:#fff;border:none;border-radius:999px;cursor:pointer;font-size:13px;font-weight:500;white-space:nowrap}',
      '.vn-btn-primary:hover{background:#374151}',
      '.vn-btn-secondary{padding:10px 16px;background:transparent;color:#374151;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:13px;white-space:nowrap}',
      '.vn-btn-secondary:hover{background:#f3f4f6}',
      '.vn-search-row{display:flex;align-items:center;gap:8px;margin-bottom:12px}',
      '.vn-search{flex:1;padding:8px 12px;border:1px solid #e5e7eb;border-radius:999px;font-size:12px;outline:none}',
      '.vn-search:focus{border-color:#111827}',
      '.vn-scount{font-size:11px;color:#9ca3af;white-space:nowrap}',
      '.vn-list{max-height:300px;overflow-y:auto;padding-right:4px}',
      '.vn-empty{text-align:center;color:#9ca3af;font-size:12px;padding:20px 0}',
      '.vn-item{background:#fff;border:1px solid #f3f4f6;border-radius:12px;padding:12px;margin-bottom:10px;transition:border-color .15s}',
      '.vn-item:hover{border-color:#e5e7eb}',
      '.vn-item-hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}',
      '.vn-ts{display:inline-flex;background:#f3f4f6;color:#374151;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:500;cursor:pointer}',
      '.vn-ts:hover{background:#111827;color:#fff}',
      '.vn-item-act{display:flex;gap:4px}',
      '.vn-item-btn{padding:2px 8px;background:transparent;color:#9ca3af;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:11px}',
      '.vn-item-btn:hover{color:#374151;background:#f3f4f6}',
      '.vn-item-del:hover{color:#ef4444;border-color:#ef4444}',
      '.vn-item-body{font-size:13px;color:#374151;line-height:1.6;padding-left:6px;word-break:break-word;cursor:text}',
      '.vn-item mark{background:#fef08a;color:#111827;padding:0 2px;border-radius:2px}',
      '.vn-footer{display:flex;gap:8px;justify-content:center;margin-top:12px;flex-wrap:wrap}',
      '.vn-footer-btn{flex:1 1 42%;padding:9px 8px;background:#fff;border:1px solid #e5e7eb;border-radius:999px;color:#374151;cursor:pointer;font-size:12px;font-weight:500;text-align:center}',
      '.vn-footer-btn:hover{background:#f3f4f6}',
      '.vn-list::-webkit-scrollbar{width:5px}',
      '.vn-list::-webkit-scrollbar-thumb{background:#e5e7eb;border-radius:3px}',
      '#vn-pg-root{position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483000;background:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;flex-direction:column}',
      '#vn-pg-root *{box-sizing:border-box}',
      '.vn-pg-nav{min-height:56px;background:#fff;color:var(--vn-text);display:flex;align-items:center;justify-content:space-between;padding:8px 18px;flex-shrink:0;border-bottom:1px solid var(--vn-border)}',
      '.vn-pg-logo{font-size:15px;font-weight:600}',
      '.vn-pg-nav-btns{display:flex;gap:10px}',
      '.vn-pg-nav-btn{min-height:38px;padding:8px 14px;background:transparent;border:1px solid var(--vn-border);color:var(--vn-text);border-radius:999px;cursor:pointer;font-size:13px}',
      '.vn-pg-nav-btn:hover{background:var(--vn-hover)}',
      '.vn-pg-main{display:flex;flex:1;overflow:hidden}',
      '.vn-pg-sidebar{flex:0 0 45%;min-width:280px;max-width:70vw;border-right:1px solid #e5e7eb;display:flex;flex-direction:column;background:#fafafa;flex-shrink:0}',
      '.vn-pg-vid-info{padding:12px 16px;border-bottom:1px solid #e5e7eb;background:#fff;flex-shrink:0}',
      '.vn-pg-vid-title{font-size:14px;font-weight:600;color:#111827;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.vn-pg-vid-meta{font-size:12px;color:#6b7280;display:flex;gap:10px}',
      '.vn-pg-vid-area{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000;padding:12px;overflow:hidden;position:relative}',
      '#vn-pg-player-wrap{width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden}',
      '#vn-pg-player-wrap>*{width:100%!important;height:100%!important;object-fit:contain!important}',
      '#vn-pg-player-wrap video{width:100%!important;height:100%!important;object-fit:contain!important}',
      '.vn-pg-prog-wrap{padding:10px 16px;background:#fff;border-top:1px solid #e5e7eb;flex-shrink:0}',
      '.vn-pg-prog-info{display:flex;justify-content:space-between;font-size:11px;color:#6b7280;margin-bottom:6px;font-variant-numeric:tabular-nums}',
      '.vn-pg-prog-bar{height:8px;background:#e5e7eb;border-radius:4px;position:relative;cursor:pointer}',
      '.vn-pg-prog-fill{height:100%;background:#111827;border-radius:4px;width:0%;transition:width .1s linear}',
      '.vn-pg-prog-tooltip{position:absolute;top:-22px;transform:translateX(-50%);background:#111827;color:#fff;padding:3px 8px;border-radius:6px;font-size:11px;pointer-events:none;display:none;white-space:nowrap;z-index:3}',
      '.vn-pg-input-area{padding:12px 16px;border-top:1px solid #e5e7eb;background:#fafafa;flex-shrink:0}',
      '.vn-pg-input-row{display:flex;gap:8px}',
      '.vn-pg-input-btns{display:flex;flex-direction:column;gap:6px}',
      '.vn-pg-ta-wrap{position:relative;flex:1;display:flex;min-height:90px}',
      '.vn-pg-ta{flex:1;width:100%;min-height:90px;padding:12px 14px;border:1px solid #e5e7eb;border-radius:12px;resize:none;font-size:13px;font-family:inherit;outline:none}',
      '.vn-pg-ta:focus{border-color:#111827}',
      '.vn-pg-ta-resize{position:absolute;right:4px;width:18px;height:14px;cursor:ns-resize;display:flex;align-items:center;justify-content:center;color:#9ca3af;pointer-events:auto;z-index:2;font-size:10px;line-height:1;user-select:none}',
      '.vn-pg-ta-resize.top{top:4px}',
      '.vn-pg-ta-resize.bot{bottom:4px}',
      '.vn-pg-ta-resize::before{content:"⠿"}',
      '.vn-pg-ta-resize:hover{color:#374151}',
      '.vn-pg-add,.vn-pg-time{padding:10px 16px;border:none;border-radius:999px;cursor:pointer;font-size:12px;font-weight:500;white-space:nowrap}',
      '.vn-pg-add{background:#111827;color:#fff}',
      '.vn-pg-add:hover{background:#374151}',
      '.vn-pg-time{background:transparent;color:#374151;border:1px solid #e5e7eb}',
      '.vn-pg-time:hover{background:#f3f4f6}',
      '.vn-pg-resizer{width:8px;background:#f3f4f6;cursor:col-resize;flex-shrink:0;position:relative;transition:background .15s;touch-action:none}',
      '.vn-pg-resizer:hover,.vn-pg-resizer.dragging{background:#d1d5db}',
      '.vn-pg-content{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden}',
      '.vn-pg-content-hd{padding:12px 16px;border-bottom:1px solid #e5e7eb;background:#fff;display:flex;justify-content:space-between;align-items:center;flex-shrink:0}',
      '.vn-pg-content-title{font-size:14px;font-weight:600;color:#111827}',
      '.vn-pg-count{font-size:12px;color:#9ca3af;background:#f3f4f6;padding:3px 10px;border-radius:999px}',
      '.vn-pg-search-row{padding:12px 16px;display:flex;align-items:center;gap:8px;flex-shrink:0}',
      '.vn-pg-search{flex:1;padding:8px 12px;border:1px solid #e5e7eb;border-radius:999px;font-size:12px;outline:none}',
      '.vn-pg-search:focus{border-color:#111827}',
      '.vn-pg-scount{font-size:11px;color:#9ca3af;white-space:nowrap}',
      '.vn-pg-notes{flex:1;overflow-y:auto;padding:12px 16px}',
      '.vn-pg-empty{text-align:center;color:#9ca3af;font-size:12px;padding:40px 0}',
      '.vn-pg-item{background:#fff;border:1px solid #f3f4f6;border-radius:12px;padding:12px;margin-bottom:10px;transition:border-color .15s}',
      '.vn-pg-item:hover{border-color:#e5e7eb}',
      '.vn-pg-item-hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}',
      '.vn-pg-item-ts{display:inline-flex;background:#f3f4f6;color:#374151;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:500;cursor:pointer}',
      '.vn-pg-item-ts:hover{background:#111827;color:#fff}',
      '.vn-pg-item-act{display:flex;gap:4px}',
      '.vn-pg-item-btn{padding:2px 8px;background:transparent;color:#9ca3af;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:11px}',
      '.vn-pg-item-btn:hover{color:#374151;background:#f3f4f6}',
      '.vn-pg-item-del:hover{color:#ef4444;border-color:#ef4444}',
      '.vn-pg-item-body{font-size:13px;color:#374151;line-height:1.6;padding-left:6px;word-break:break-word;cursor:text}',
      '.vn-pg-item mark{background:#fef08a;color:#111827;padding:0 2px;border-radius:2px}',
      '.vn-pg-notes::-webkit-scrollbar{width:5px}',
      '.vn-pg-notes::-webkit-scrollbar-thumb{background:#e5e7eb;border-radius:3px}',
      '@media(max-width:768px){#vn-root{inset:auto 8px 8px 8px!important;width:auto!important;max-height:82dvh;border-radius:18px}.vn-pg-nav{align-items:flex-start}.vn-pg-nav-btns{gap:6px;flex-wrap:wrap;justify-content:flex-end}.vn-pg-nav-btn{padding:7px 10px}.vn-pg-sidebar{width:100%;max-width:100%;min-width:0;flex:0 0 58%;border-right:none;border-bottom:1px solid #e5e7eb}.vn-pg-main{flex-direction:column}.vn-pg-resizer{display:none}.vn-pg-input-row,.vn-input-row{flex-direction:column}.vn-pg-input-btns,.vn-input-btns{flex-direction:row}.vn-pg-add,.vn-pg-time,.vn-btn-primary,.vn-btn-secondary{flex:1;min-height:42px}}',
      '@media(prefers-reduced-motion:reduce){#vn-root *,#vn-pg-root *{scroll-behavior:auto!important;transition:none!important;animation:none!important}}'
    ].join('\n');
  }

  /* ========== 悬浮窗面板 ========== */
  function createFloatPanel() {
    deactivate();
    migrateV3();
    S.status = 'active-float';

    var root = document.createElement('div');
    root.id = 'vn-root';
    var style = document.createElement('style');
    style.textContent = getCSS();
    root.appendChild(style);

    appendHtml(root,
      '<div class="vn-hd" id="vn-hd">' +
        '<span class="vn-title">视频笔记</span>' +
        '<div class="vn-hd-btns">' +
          '<button class="vn-hd-btn" id="vn-collapse">-</button>' +
          '<button class="vn-hd-btn" id="vn-close">x</button>' +
        '</div>' +
      '</div>' +
      '<div class="vn-body">' +
        '<div class="vn-info">' +
          '<div class="vn-vid-title" id="vn-vid-title">加载中...</div>' +
          '<div class="vn-vid-meta"><span id="vn-dur">时长: --:--</span><span id="vn-cur">位置: --:--</span></div>' +
        '</div>' +
        '<div class="vn-label">添加笔记（自动记录当前时间点）</div>' +
        '<div class="vn-input-row">' +
          '<div class="vn-ta-wrap">' +
            '<textarea class="vn-ta" id="vn-ta" placeholder="在此输入笔记内容...\n\n点击「添加」会自动暂停视频并记录当前播放位置"></textarea>' +
            '<div class="vn-ta-resize top" id="vn-ta-rsz-top" title="拖动调整高度"></div>' +
            '<div class="vn-ta-resize bot" id="vn-ta-rsz-bot" title="拖动调整高度"></div>' +
          '</div>' +
          '<div class="vn-input-btns">' +
            '<button class="vn-btn-primary" id="vn-add">添加</button>' +
            '<button class="vn-btn-secondary" id="vn-time">指定时间</button>' +
          '</div>' +
        '</div>' +
        '<div class="vn-search-row">' +
          '<input class="vn-search" id="vn-search" placeholder="搜索笔记...">' +
          '<span class="vn-scount" id="vn-scount"></span>' +
        '</div>' +
        '<div class="vn-list" id="vn-list"><div class="vn-empty">暂无笔记</div></div>' +
        '<div class="vn-footer">' +
          '<button class="vn-footer-btn" id="vn-export">导出 HTML</button>' +
          '<button class="vn-footer-btn" id="vn-export-json">备份 JSON</button>' +
          '<button class="vn-footer-btn" id="vn-import-json">导入 JSON</button>' +
          '<button class="vn-footer-btn" id="vn-page">全屏模式</button>' +
        '</div>' +
      '</div>');

    document.body.appendChild(root);
    S.panel = root;
    root.querySelectorAll('button').forEach(function(button) { button.type = 'button'; });
    root.querySelector('#vn-collapse').setAttribute('aria-label', '折叠或展开笔记面板');
    root.querySelector('#vn-close').setAttribute('aria-label', '关闭视频笔记');
    root.querySelector('#vn-ta').setAttribute('aria-label', '笔记内容');
    root.querySelector('#vn-search').setAttribute('aria-label', '搜索笔记');
    var prefs = getUiPrefs();
    if (Number.isFinite(prefs.floatLeft) && Number.isFinite(prefs.floatTop)) {
      root.style.left = Math.max(8, Math.min(innerWidth - 72, prefs.floatLeft)) + 'px';
      root.style.top = Math.max(8, Math.min(innerHeight - 48, prefs.floatTop)) + 'px';
      root.style.right = 'auto';
    }

    var titleEl = document.getElementById('vn-vid-title');
    var durEl = document.getElementById('vn-dur'), curEl = document.getElementById('vn-cur');
    var ta = document.getElementById('vn-ta'), addBtn = document.getElementById('vn-add');
    var timeBtn = document.getElementById('vn-time');
    var list = document.getElementById('vn-list'), scount = document.getElementById('vn-scount');
    var searchBox = document.getElementById('vn-search');
    var expBtn = document.getElementById('vn-export'), toPage = document.getElementById('vn-page');
    var exportJsonBtn = document.getElementById('vn-export-json'), importJsonBtn = document.getElementById('vn-import-json');
    var collapseBtn = document.getElementById('vn-collapse'), closeBtn = document.getElementById('vn-close');
    var hd = document.getElementById('vn-hd');
    ta.value = S.draft;

    bindResize(document.getElementById('vn-ta-rsz-top'), ta, true);
    bindResize(document.getElementById('vn-ta-rsz-bot'), ta, false);

    function renderList() {
      var all = getNotes();
      var notes = all.filter(function(n) { return n.pageId === S.pageId; }).sort(function(a, b) {
        return a.timestamp - b.timestamp || a.createdAt.localeCompare(b.createdAt);
      });
      var kw = S.searchKw;
      if (kw) {
        notes = notes.filter(function(n) { return n.content.toLowerCase().indexOf(kw.toLowerCase()) !== -1; });
      }
      scount.textContent = kw ? ('找到 ' + notes.length + ' 条') : '';

      if (!notes.length) {
        setHtml(list, '<div class="vn-empty">' + (kw ? '无匹配笔记' : '暂无笔记') + '</div>');
        return;
      }

      var html = '';
      notes.forEach(function(n) {
        html += '<div class="vn-item" data-id="' + esc(n.id) + '" data-ts="' + n.timestamp + '">' +
          '<div class="vn-item-hd">' +
            '<span class="vn-ts" data-ts="' + n.timestamp + '">' + fmt(n.timestamp) + '</span>' +
            '<div class="vn-item-act">' +
              '<button class="vn-item-btn" data-act="edit">编辑</button>' +
              '<button class="vn-item-btn" data-act="ts">时间</button>' +
              '<button class="vn-item-btn vn-item-del" data-act="del">删除</button>' +
            '</div>' +
          '</div>' +
          '<div class="vn-item-body">' + highlight(n.content, kw) + '</div>' +
        '</div>';
      });
      setHtml(list, html);

      list.querySelectorAll('.vn-ts').forEach(function(el) {
        el.onclick = function() {
          var v = S.video || selectBestVideo();
          if (v) v.currentTime = parseFloat(el.dataset.ts);
        };
      });
      list.querySelectorAll('.vn-item-btn').forEach(function(btn) {
        btn.onclick = function(e) {
          e.stopPropagation();
          var item = btn.closest('.vn-item');
          var allNotes = getNotes();
          var note = allNotes.find(function(n) { return n.id === item.dataset.id; });
          if (!note) return;
          var act = btn.dataset.act;
          var body = item.querySelector('.vn-item-body');
          if (act === 'edit') {
            doEnterEditMode(note, allNotes, body, renderList);
          } else if (act === 'ts') {
            doEditTimestamp(note, allNotes, renderList);
          } else if (act === 'del') {
            confirmAction('删除后可通过 JSON 备份恢复。确定删除这条笔记吗？', function() {
              var idx = allNotes.findIndex(function(n) { return n.id === note.id; });
              if (idx !== -1) {
                allNotes.splice(idx, 1);
                if (saveNotes(allNotes)) { renderList(); refreshOverlay(); toast('已删除', 'success'); }
              }
            });
          }
        };
      });
      list.querySelectorAll('.vn-item-body').forEach(function(body) {
        body.ondblclick = function(e) {
          e.stopPropagation();
          var item = body.closest('.vn-item');
          var allNotes = getNotes();
          var note = allNotes.find(function(n) { return n.id === item.dataset.id; });
          if (note) doEnterEditMode(note, allNotes, body, renderList);
        };
      });
    }

    S.renderFloat = renderList;

    function updateInfo() {
      var v = S.video || selectBestVideo();
      var info = getVideoInfo();
      if (info && v) {
        titleEl.textContent = info.title;
        durEl.textContent = '时长: ' + fmt(info.duration);
        curEl.textContent = '位置: ' + fmt(info.currentTime);
      }
    }
    if (S.video) {
      addModeListener(S.video, 'timeupdate', updateInfo);
      addModeListener(S.video, 'durationchange', updateInfo);
      addModeListener(S.video, 'loadedmetadata', updateInfo);
    }
    updateInfo();

    function addNoteAt(ts) {
      var c = ta.value.trim();
      if (!c) { toast('请输入笔记内容', 'error'); return; }
      var v = S.video || selectBestVideo();
      if (v) v.pause();
      var all = getNotes();
      all.push({
        id: makeId(),
        pageId: S.pageId,
        timestamp: ts,
        content: c,
        createdAt: new Date().toISOString()
      });
      if (!saveNotes(all)) return;
      ta.value = '';
      S.draft = '';
      renderList();
      refreshOverlay();
      toast('笔记已保存');
    }

    addBtn.onclick = function() {
      var v = S.video || selectBestVideo();
      addNoteAt(v ? v.currentTime : 0);
    };
    timeBtn.onclick = function() {
      var content = ta.value.trim();
      if (!content) { toast('请先输入笔记内容', 'error'); return; }
      var v = S.video || selectBestVideo();
      var dur = v ? v.duration : 0;
      openTimeModal(dur, function(ts) {
        addNoteAt(ts);
      });
    };
    ta.onkeydown = function(e) { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') addBtn.onclick(); };
    searchBox.oninput = function() { S.searchKw = this.value.trim(); renderList(); };
    searchBox.onkeydown = function(e) {
      if (e.key === 'Escape' && this.value) {
        this.value = '';
        S.searchKw = '';
        renderList();
      }
    };
    expBtn.onclick = exportHtml;
    exportJsonBtn.onclick = exportJsonBackup;
    importJsonBtn.onclick = function() { importJsonBackup(renderList); };
    if (getUiPrefs().collapsed) root.classList.add('vn-collapsed');
    collapseBtn.textContent = root.classList.contains('vn-collapsed') ? '+' : '−';
    collapseBtn.onclick = function() {
      root.classList.toggle('vn-collapsed');
      collapseBtn.textContent = root.classList.contains('vn-collapsed') ? '+' : '−';
      saveUiPrefs({ collapsed: root.classList.contains('vn-collapsed') });
    };
    closeBtn.onclick = dismiss;
    toPage.onclick = function() { S.draft = ta.value; setModePref('page'); createPageMode(); };

    renderList();
    buildOverlay();

    var dragging = false, dx = 0, dy = 0;
    hd.onpointerdown = function(e) {
      if (e.target.tagName === 'BUTTON') return;
      dragging = true;
      dx = e.clientX - root.offsetLeft;
      dy = e.clientY - root.offsetTop;
      hd.style.cursor = 'grabbing';
    };
    function onFloatMove(e) {
      if (!dragging) return;
      root.style.left = Math.max(8, Math.min(innerWidth - 72, e.clientX - dx)) + 'px';
      root.style.top = Math.max(8, Math.min(innerHeight - 48, e.clientY - dy)) + 'px';
      root.style.right = 'auto';
    }
    function onFloatUp() {
      if (dragging) {
        dragging = false;
        hd.style.cursor = 'move';
        saveUiPrefs({ floatLeft: root.offsetLeft, floatTop: root.offsetTop });
      }
    }
    addModeListener(document, 'pointermove', onFloatMove);
    addModeListener(document, 'pointerup', onFloatUp);
  }

  /* ========== 全屏页面模式 ========== */
  function createPageMode() {
    deactivate();
    var player = capturePlayer();
    S.status = 'active-page';
    var root = document.createElement('div');
    root.id = 'vn-pg-root';
    var style = document.createElement('style');
    style.textContent = getCSS();
    root.appendChild(style);

    appendHtml(root,
      '<div class="vn-pg-nav">' +
        '<span class="vn-pg-logo">视频笔记</span>' +
        '<div class="vn-pg-nav-btns">' +
          '<button class="vn-pg-nav-btn" id="vn-pg-float">悬浮窗模式</button>' +
          '<button class="vn-pg-nav-btn" id="vn-pg-exp">导出 HTML</button>' +
          '<button class="vn-pg-nav-btn" id="vn-pg-close">关闭</button>' +
        '</div>' +
      '</div>' +
      '<div class="vn-pg-main">' +
        '<div class="vn-pg-sidebar" id="vn-pg-sidebar">' +
          '<div class="vn-pg-vid-info">' +
            '<div class="vn-pg-vid-title" id="vn-pg-title">加载中...</div>' +
            '<div class="vn-pg-vid-meta">' +
              '<span id="vn-pg-dur">时长: --:--</span>' +
              '<span id="vn-pg-cur">位置: --:--</span>' +
            '</div>' +
          '</div>' +
          '<div class="vn-pg-vid-area"><div id="vn-pg-player-wrap"></div></div>' +
          '<div class="vn-pg-prog-wrap">' +
            '<div class="vn-pg-prog-info">' +
              '<span class="vn-pg-prog-cur" id="vn-pg-progcur">00:00</span>' +
              '<span class="vn-pg-prog-dur" id="vn-pg-progdur">00:00</span>' +
            '</div>' +
            '<div class="vn-pg-prog-bar" id="vn-pg-progbar">' +
              '<div class="vn-pg-prog-tooltip" id="vn-pg-progtip"></div>' +
              '<div class="vn-pg-prog-fill" id="vn-pg-progfill"></div>' +
            '</div>' +
          '</div>' +
          '<div class="vn-pg-input-area">' +
            '<div class="vn-pg-input-row">' +
              '<div class="vn-pg-ta-wrap">' +
                '<textarea class="vn-pg-ta" id="vn-pg-ta" placeholder="输入笔记内容..."></textarea>' +
                '<div class="vn-pg-ta-resize top" id="vn-pg-ta-rsz-top" title="拖动调整高度"></div>' +
                '<div class="vn-pg-ta-resize bot" id="vn-pg-ta-rsz-bot" title="拖动调整高度"></div>' +
              '</div>' +
              '<div class="vn-pg-input-btns">' +
                '<button class="vn-pg-add" id="vn-pg-add">添加</button>' +
                '<button class="vn-pg-time" id="vn-pg-time">指定时间</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="vn-pg-resizer" id="vn-pg-resizer"></div>' +
        '<div class="vn-pg-content">' +
          '<div class="vn-pg-content-hd">' +
            '<span class="vn-pg-content-title">全部笔记</span>' +
            '<span class="vn-pg-count" id="vn-pg-count">0 条</span>' +
          '</div>' +
          '<div class="vn-pg-search-row">' +
            '<input class="vn-pg-search" id="vn-pg-search" placeholder="搜索笔记...">' +
            '<span class="vn-pg-scount" id="vn-pg-scount"></span>' +
          '</div>' +
          '<div class="vn-pg-notes" id="vn-pg-notes"><div class="vn-pg-empty">暂无笔记</div></div>' +
        '</div>' +
      '</div>');

    document.body.appendChild(root);
    root.querySelectorAll('button').forEach(function(button) { button.type = 'button'; });
    root.querySelector('#vn-pg-ta').setAttribute('aria-label', '笔记内容');
    root.querySelector('#vn-pg-search').setAttribute('aria-label', '搜索笔记');

    var pw = document.getElementById('vn-pg-player-wrap');
    if (player && pw) pw.appendChild(player);
    setTimeout(function() { window.dispatchEvent(new Event('resize')); }, 100);
    setTimeout(function() { window.dispatchEvent(new Event('resize')); }, 500);

    bindPageEvents();
  }

  function bindPageEvents() {
    var ta = document.getElementById('vn-pg-ta');
    var addBtn = document.getElementById('vn-pg-add');
    var timeBtn = document.getElementById('vn-pg-time');
    var notesArea = document.getElementById('vn-pg-notes'), countEl = document.getElementById('vn-pg-count');
    var titleEl = document.getElementById('vn-pg-title'), durEl = document.getElementById('vn-pg-dur'), curEl = document.getElementById('vn-pg-cur');
    var progBar = document.getElementById('vn-pg-progbar'), progFill = document.getElementById('vn-pg-progfill');
    var progTip = document.getElementById('vn-pg-progtip'), progCur = document.getElementById('vn-pg-progcur'), progDur = document.getElementById('vn-pg-progdur');
    var floatBtn = document.getElementById('vn-pg-float'), expBtn = document.getElementById('vn-pg-exp'), closeBtn = document.getElementById('vn-pg-close');
    var searchBox = document.getElementById('vn-pg-search'), scount = document.getElementById('vn-pg-scount');
    var sidebar = document.getElementById('vn-pg-sidebar'), resizer = document.getElementById('vn-pg-resizer');
    ta.value = S.draft;
    var savedWidth = Number(getUiPrefs().pageWidth);
    if (Number.isFinite(savedWidth)) sidebar.style.flex = '0 0 ' + Math.max(280, Math.min(innerWidth * 0.7, savedWidth)) + 'px';
    resizer.setAttribute('role', 'separator');
    resizer.setAttribute('tabindex', '0');
    resizer.setAttribute('aria-label', '调整视频区域宽度');
    resizer.setAttribute('aria-orientation', 'vertical');

    bindResize(document.getElementById('vn-pg-ta-rsz-top'), ta, true);
    bindResize(document.getElementById('vn-pg-ta-rsz-bot'), ta, false);

    function renderNotes() {
      var all = getNotes();
      var pageNotes = all.filter(function(n) { return n.pageId === S.pageId; }).sort(function(a, b) {
        return a.timestamp - b.timestamp || a.createdAt.localeCompare(b.createdAt);
      });
      var notes = pageNotes.slice();
      var kw = S.searchKw;
      if (kw) {
        notes = notes.filter(function(n) { return n.content.toLowerCase().indexOf(kw.toLowerCase()) !== -1; });
      }
      scount.textContent = kw ? ('找到 ' + notes.length + ' 条') : '';
      countEl.textContent = notes.length + ' 条';

      if (!notes.length) {
        setHtml(notesArea, '<div class="vn-pg-empty">' + (kw ? '无匹配笔记' : '暂无笔记') + '</div>');
        drawMarkers(pageNotes);
        return;
      }

      var html = '';
      notes.forEach(function(n) {
        html += '<div class="vn-pg-item" data-id="' + esc(n.id) + '" data-ts="' + n.timestamp + '">' +
          '<div class="vn-pg-item-hd">' +
            '<span class="vn-pg-item-ts" data-ts="' + n.timestamp + '">' + fmt(n.timestamp) + '</span>' +
            '<div class="vn-pg-item-act">' +
              '<button class="vn-pg-item-btn" data-act="edit">编辑</button>' +
              '<button class="vn-pg-item-btn" data-act="ts">时间</button>' +
              '<button class="vn-pg-item-btn vn-pg-item-del" data-act="del">删除</button>' +
            '</div>' +
          '</div>' +
          '<div class="vn-pg-item-body">' + highlight(n.content, kw) + '</div>' +
        '</div>';
      });
      setHtml(notesArea, html);

      notesArea.querySelectorAll('.vn-pg-item-ts').forEach(function(el) {
        el.onclick = function() {
          var v = S.video || selectBestVideo();
          if (v) v.currentTime = parseFloat(el.dataset.ts);
        };
      });
      notesArea.querySelectorAll('.vn-pg-item-btn').forEach(function(btn) {
        btn.onclick = function(e) {
          e.stopPropagation();
          var item = btn.closest('.vn-pg-item');
          var allNotes = getNotes();
          var note = allNotes.find(function(n) { return n.id === item.dataset.id; });
          if (!note) return;
          var act = btn.dataset.act;
          var body = item.querySelector('.vn-pg-item-body');
          if (act === 'edit') {
            doEnterEditMode(note, allNotes, body, renderNotes);
          } else if (act === 'ts') {
            doEditTimestamp(note, allNotes, renderNotes);
          } else if (act === 'del') {
            confirmAction('删除后可通过 JSON 备份恢复。确定删除这条笔记吗？', function() {
              var idx = allNotes.findIndex(function(n) { return n.id === note.id; });
              if (idx !== -1) {
                allNotes.splice(idx, 1);
                if (saveNotes(allNotes)) { renderNotes(); toast('已删除', 'success'); }
              }
            });
          }
        };
      });
      notesArea.querySelectorAll('.vn-pg-item-body').forEach(function(body) {
        body.ondblclick = function(e) {
          e.stopPropagation();
          var item = body.closest('.vn-pg-item');
          var allNotes = getNotes();
          var note = allNotes.find(function(n) { return n.id === item.dataset.id; });
          if (note) doEnterEditMode(note, allNotes, body, renderNotes);
        };
      });
      drawMarkers(pageNotes);
    }

    function drawMarkers(notes) {
      progBar.querySelectorAll('.vn-pg-marker').forEach(function(m) { m.remove(); });
      var v = S.video || selectBestVideo();
      var dur = v ? v.duration : 0;
      if (!dur) return;
      notes.forEach(function(n) {
        var m = document.createElement('div');
        m.className = 'vn-pg-marker';
        m.style.cssText = 'position:absolute;left:' + (n.timestamp / dur * 100) + '%;top:-2px;width:10px;height:12px;' +
          'background:#111827;border-radius:2px;transform:translateX(-50%);cursor:pointer;z-index:2;';
        m.title = '[' + fmt(n.timestamp) + '] ' + n.content.slice(0, 60);
        m.onclick = function(e) { e.stopPropagation(); if (v) v.currentTime = n.timestamp; };
        progBar.appendChild(m);
      });
    }

    function updateInfo() {
      var info = getVideoInfo();
      if (info) {
        titleEl.textContent = info.title;
        durEl.textContent = '时长: ' + fmt(info.duration);
        curEl.textContent = '位置: ' + fmt(info.currentTime);
        progDur.textContent = fmt(info.duration);
        progCur.textContent = fmt(info.currentTime);
        if (info.duration) progFill.style.width = ((info.currentTime / info.duration) * 100) + '%';
      }
    }
    if (S.video) {
      addModeListener(S.video, 'timeupdate', updateInfo);
      addModeListener(S.video, 'durationchange', updateInfo);
      addModeListener(S.video, 'loadedmetadata', updateInfo);
    }
    updateInfo();

    function addNoteAt(ts) {
      var c = ta.value.trim();
      if (!c) { toast('请输入笔记内容', 'error'); return; }
      var v = S.video || selectBestVideo();
      if (v) v.pause();
      var all = getNotes();
      all.push({
        id: makeId(),
        pageId: S.pageId,
        timestamp: ts,
        content: c,
        createdAt: new Date().toISOString()
      });
      if (!saveNotes(all)) return;
      ta.value = '';
      S.draft = '';
      renderNotes();
      toast('笔记已保存');
    }

    addBtn.onclick = function() {
      var v = S.video || selectBestVideo();
      addNoteAt(v ? v.currentTime : 0);
    };
    timeBtn.onclick = function() {
      var content = ta.value.trim();
      if (!content) { toast('请先输入笔记内容', 'error'); return; }
      var v = S.video || selectBestVideo();
      var dur = v ? v.duration : 0;
      openTimeModal(dur, function(ts) {
        addNoteAt(ts);
      });
    };
    ta.onkeydown = function(e) { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') addBtn.onclick(); };
    searchBox.oninput = function() { S.searchKw = this.value.trim(); renderNotes(); };
    searchBox.onkeydown = function(e) {
      if (e.key === 'Escape' && this.value) {
        this.value = '';
        S.searchKw = '';
        renderNotes();
      }
    };

    progBar.onclick = function(e) {
      if (e.target.classList.contains('vn-pg-marker')) return;
      var rect = progBar.getBoundingClientRect();
      var pct = (e.clientX - rect.left) / rect.width;
      var v = S.video || selectBestVideo();
      if (v && v.duration) v.currentTime = v.duration * Math.max(0, Math.min(1, pct));
    };
    progBar.onmousemove = function(e) {
      var rect = progBar.getBoundingClientRect();
      var pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      var v = S.video || selectBestVideo();
      var dur = v ? v.duration : 0;
      if (!dur) return;
      progTip.textContent = fmt(dur * pct);
      progTip.style.left = (pct * 100) + '%';
      progTip.style.display = 'block';
    };
    progBar.onmouseleave = function() { progTip.style.display = 'none'; };

    floatBtn.onclick = function() { S.draft = ta.value; restorePlayer(); setModePref('float'); createFloatPanel(); };
    expBtn.onclick = exportHtml;
    closeBtn.onclick = function() { restorePlayer(); dismiss(); };
    S.renderPage = renderNotes;

    renderNotes();

    var dragging = false, startX = 0, startWidth = 0;
    resizer.onpointerdown = function(e) {
      dragging = true; startX = e.clientX; startWidth = sidebar.offsetWidth;
      resizer.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      e.preventDefault();
    };
    function onPageMove(e) {
      if (!dragging) return;
      var newW = startWidth + (e.clientX - startX);
      var minW = 280, maxW = window.innerWidth * 0.7;
      newW = Math.max(minW, Math.min(maxW, newW));
      sidebar.style.flex = '0 0 ' + newW + 'px';
      window.dispatchEvent(new Event('resize'));
    }
    function onPageUp() {
      if (dragging) {
        dragging = false;
        resizer.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        saveUiPrefs({ pageWidth: sidebar.offsetWidth });
      }
    }
    addModeListener(document, 'pointermove', onPageMove);
    addModeListener(document, 'pointerup', onPageUp);
    resizer.onkeydown = function(e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      var next = sidebar.offsetWidth + (e.key === 'ArrowRight' ? 24 : -24);
      next = Math.max(280, Math.min(window.innerWidth * 0.7, next));
      sidebar.style.flex = '0 0 ' + next + 'px';
      saveUiPrefs({ pageWidth: next });
      window.dispatchEvent(new Event('resize'));
    };
  }

  /* ========== 导出 HTML ========== */
  function downloadBlob(blob, fileName) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = safeFileName(fileName);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function() { URL.revokeObjectURL(url); }, 0);
  }

  function exportJsonBackup() {
    var payload = {
      format: 'video-notes-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      notes: getNotes()
    };
    downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
      '视频笔记备份_' + new Date().toISOString().slice(0, 10) + '.json');
    toast('JSON 备份已导出');
  }

  function importJsonBackup(renderFn) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.onchange = function() {
      var file = input.files && input.files[0];
      if (!file) { input.remove(); return; }
      var reader = new FileReader();
      reader.onload = function() {
        try {
          var parsed = JSON.parse(String(reader.result || ''));
          var source = Array.isArray(parsed) ? parsed : parsed.notes;
          if (!Array.isArray(source)) throw new Error('备份中没有笔记数组');
          var incoming = source.map(normalizeNote).filter(function(note) { return note && note.pageId; });
          var current = getNotes();
          var byId = {};
          current.forEach(function(note) { byId[note.id] = note; });
          incoming.forEach(function(note) {
            if (byId[note.id]) note.id = makeId();
            byId[note.id] = note;
          });
          var merged = Object.keys(byId).map(function(id) { return byId[id]; });
          if (saveNotes(merged)) {
            if (typeof renderFn === 'function') renderFn();
            refreshOverlay();
            toast('已导入 ' + incoming.length + ' 条笔记');
          }
        } catch(e) {
          toast('JSON 导入失败：文件格式无效', 'error');
          console.warn('[VideoNotes] import failed:', e && e.message);
        }
        input.remove();
      };
      reader.onerror = function() { toast('无法读取备份文件', 'error'); input.remove(); };
      reader.readAsText(file);
    };
    input.click();
  }

  function buildVideoEmbed(info) {
    var adapter = S.adapter || detectAdapter();
    var embedUrl = '';
    if (adapter && adapter.getEmbedUrl) {
      try { embedUrl = adapter.getEmbedUrl(); } catch(e) {}
    }

    embedUrl = safeHttpUrl(embedUrl);
    if (embedUrl) {
      if (/bilibili\.com\/player\.html/.test(embedUrl)) {
        return {
          type: 'bilibili',
          html: '<div class="vid-wrap" id="vidWrap" data-embed-type="bilibili"><iframe src="' + esc(embedUrl) + '" allowfullscreen allow="autoplay;fullscreen;encrypted-media" frameborder="0"></iframe></div>'
        };
      }
      if (/youtube\.com\/embed\//.test(embedUrl)) {
        return {
          type: 'youtube',
          html: '<div class="vid-wrap" id="vidWrap" data-embed-type="youtube"><iframe src="' + esc(embedUrl) + '" allowfullscreen allow="autoplay;fullscreen;encrypted-media" referrerpolicy="strict-origin-when-cross-origin" frameborder="0"></iframe></div>'
        };
      }
      if (/\.(mp4|webm|ogg|m3u8)(\?|$)/i.test(embedUrl)) {
        return {
          type: 'video',
          html: '<div class="vid-wrap" id="vidWrap" data-embed-type="video"><video src="' + esc(embedUrl) + '" controls preload="metadata" style="width:100%;height:100%;object-fit:contain;background:#000"></video></div>'
        };
      }
    }

    return {
      type: 'fallback',
      html: '<div class="vid-wrap" id="vidWrap" data-embed-type="fallback"><div class="vid-fallback">当前页面无法直接嵌入视频播放器<br><a href="' + esc(safeHttpUrl(info.url)) + '" target="_blank" rel="noopener noreferrer">点击打开原页面</a></div></div>'
    };
  }

  function exportHtml() {
    var notes = getNotes().filter(function(n) { return n.pageId === S.pageId; }).sort(function(a, b) {
      return a.timestamp - b.timestamp || a.createdAt.localeCompare(b.createdAt);
    });
    if (!notes.length) { toast('暂无笔记可导出', 'error'); return; }
    var info = getVideoInfo();
    if (!info) { toast('视频已失效，请重新打开后再导出', 'error'); return; }
    var now = new Date().toLocaleString('zh-CN');
    var safeTitle = esc(info.title);
    var safePageUrl = safeHttpUrl(info.url);
    var dur = info.duration || 0;

    var css = [
      '*{margin:0;padding:0;box-sizing:border-box}',
      'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f7f7f8;min-height:100vh;padding:24px 16px;color:#0d0d0d}',
      'button,input,textarea{font:inherit}button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid #212121;outline-offset:2px}',
      '.wrap{max-width:1200px;margin:0 auto;background:#fff;border-radius:18px;border:1px solid #e5e5e5;overflow:hidden}',
      '.hd{background:#fff;color:#0d0d0d;padding:28px 28px 22px;text-align:left;border-bottom:1px solid #e5e5e5}',
      '.hd h1{font-size:22px;margin-bottom:10px;letter-spacing:-.02em}',
      '.hd p{color:#5d5d5d;font-size:13px;line-height:1.7}',
      '.hd a{color:#212121;text-decoration:underline;text-underline-offset:3px}',
      '.stats{display:flex;gap:24px;padding:12px 28px;background:#fff;border-bottom:1px solid #e5e5e5}',
      '.stat{display:flex;align-items:baseline;gap:7px;text-align:left;padding:0}',
      '.stat-num{font-size:26px;font-weight:700;color:#111827}',
      '.stat-lbl{font-size:12px;color:#8e8e8e;margin-top:2px}',
      '.main{display:flex;flex-direction:column;align-items:stretch}',
      '@media(min-width:801px){.main{flex-direction:row;align-items:flex-start}.note-col{height:var(--vn-note-col-height,auto);max-height:var(--vn-note-col-height,none);overflow:hidden}}',
      '.vid-col{flex:1;min-width:0;display:flex;flex-direction:column}',
      '.vid-wrap{position:relative;width:100%;aspect-ratio:16/9;background:#000;overflow:hidden}',
      '.vid-wrap iframe,.vid-wrap video{width:100%;height:100%;border:none}',
      '.vid-fallback{display:flex;align-items:center;justify-content:center;width:100%;height:100%;background:#111827;color:#fff;text-align:center;padding:20px;flex-direction:column}',
      '.vid-fallback a{color:#6b7280;text-decoration:underline;margin-top:8px}',
      '.vid-fallback strong{font-size:16px;margin-bottom:8px}.vid-fallback p{max-width:520px;color:#d1d5db;font-size:13px;line-height:1.7}.vid-fallback .watch-link{display:inline-flex;align-items:center;justify-content:center;margin-top:16px;padding:9px 16px;border-radius:999px;background:#fff;color:#111827;text-decoration:none;font-weight:600}',
      '.prog-sec{padding:14px 18px;background:#fff;border-top:1px solid #f3f4f6}',
      '.prog-lbl{font-size:12px;color:#6b7280;margin-bottom:8px;display:flex;justify-content:space-between}',
      '.prog-bar{height:8px;background:#e5e7eb;border-radius:4px;position:relative;cursor:pointer}',
      '.prog-fill{height:100%;background:#111827;border-radius:4px;width:0%;transition:width .1s linear}',
      '.prog-dot{position:absolute;top:-3px;width:12px;height:12px;border-radius:50%;background:#111827;transform:translateX(-50%);cursor:pointer;z-index:2;transition:transform .15s}',
      '.prog-dot:hover{transform:translateX(-50%) scale(1.5)}',
      '.prog-tooltip{position:absolute;bottom:14px;transform:translateX(-50%);background:#111827;color:#fff;padding:3px 8px;border-radius:6px;font-size:11px;pointer-events:none;display:none;white-space:nowrap;z-index:3}',
      '.input-sec{padding:14px 18px;border-top:1px solid #f3f4f6;background:#fafafa}',
      '.input-row{display:flex;gap:8px}',
      '.exp-ta-wrap{position:relative;flex:1;display:flex;min-height:90px}',
      '.exp-ta{flex:1;width:100%;min-height:90px;padding:12px 14px;border:1px solid #e5e7eb;border-radius:12px;resize:none;font-size:13px;font-family:inherit;outline:none}',
      '.exp-ta:focus{border-color:#111827}',
      '.exp-ta-resize{position:absolute;right:4px;width:18px;height:14px;cursor:ns-resize;display:flex;align-items:center;justify-content:center;color:#9ca3af;pointer-events:auto;z-index:2;font-size:10px;line-height:1;user-select:none}',
      '.exp-ta-resize.top{top:4px}',
      '.exp-ta-resize.bot{bottom:4px}',
      '.exp-ta-resize::before{content:"⠿"}',
      '.exp-ta-resize:hover{color:#374151}',
      '.input-btns{display:flex;flex-direction:column;gap:6px}',
      '.add-sm{padding:10px 16px;background:#111827;color:#fff;border:none;border-radius:999px;cursor:pointer;font-size:12px;font-weight:500;white-space:nowrap}',
      '.add-sm:hover{background:#374151}',
      '.time-sm{padding:10px 16px;background:transparent;color:#374151;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:12px;white-space:nowrap}',
      '.time-sm:hover{background:#f3f4f6}',
      '.note-col{width:420px;flex-shrink:0;display:flex;flex-direction:column;border-left:1px solid #f3f4f6}',
      '@media(max-width:800px){.note-col{width:100%;height:auto!important;max-height:none!important;overflow:visible;border-left:none;border-top:1px solid #f3f4f6}.note-list{overflow:visible!important}}',
      '.note-hd{padding:16px 20px;border-bottom:1px solid #f3f4f6;display:flex;align-items:center;justify-content:space-between}',
      '.note-hd h2{font-size:15px;font-weight:600;color:#111827}',
      '.note-tools{display:flex;align-items:center;gap:8px}',
      '.badge{font-size:12px;color:#9ca3af;background:#f3f4f6;padding:3px 10px;border-radius:999px}',
      '.collapse-all{display:inline-flex;align-items:center;gap:5px;border:1px solid #e5e7eb;background:#fff;color:#4b5563;border-radius:999px;padding:5px 9px;font:inherit;font-size:12px;cursor:pointer}',
      '.collapse-all:hover{background:#f9fafb;color:#111827;border-color:#d1d5db}',
      '.collapse-all svg{width:14px;height:14px}',
      '.note-list{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:16px 20px}',
      '.note-list{scrollbar-width:thin;scrollbar-color:#d1d5db transparent}',
      '.ncard{border:1px solid #f3f4f6;border-radius:12px;padding:14px;margin-bottom:10px;background:#fff;transition:border-color .15s;position:relative;display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:"time empty actions" "body body body";align-items:center;gap:9px 10px}',
      '.ncard:before{content:"";position:absolute;left:0;top:14px;bottom:14px;width:3px;background:#111827;border-radius:0 2px 2px 0}',
      '.ncard:hover{border-color:#e5e7eb}',
      '.ncard-ts{grid-area:time;display:inline-flex;background:#f3f4f6;color:#374151;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap}',
      '.ncard-ts:hover{background:#111827;color:#fff}',
      '.ncard-act{grid-area:actions;display:flex;gap:4px}',
      '.icon-btn{width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;color:#6b7280;background:transparent;border:1px solid transparent;border-radius:9px;padding:0;cursor:pointer}',
      '.icon-btn:hover{color:#111827;background:#f3f4f6;border-color:#e5e7eb}',
      '.icon-btn:focus-visible,.collapse-all:focus-visible{outline:2px solid #111827;outline-offset:2px}',
      '.icon-btn svg{width:16px;height:16px;pointer-events:none}',
      '.ncard-del:hover{color:#dc2626;background:#fef2f2;border-color:#fecaca}',
      '.ncard-edit-area{grid-column:1/-1;margin-top:2px}',
      '.ncard-edit-ta{width:100%;min-height:56px;padding:8px 10px;border:1px solid #e5e7eb;border-radius:8px;resize:vertical;font-size:13px;font-family:inherit;outline:none;box-sizing:border-box}',
      '.ncard-edit-ta:focus{border-color:#111827}',
      '.ncard-edit-act{display:flex;gap:6px;justify-content:flex-end;margin-top:6px}',
      '.ncard-confirm{padding:5px 14px;background:#111827;color:#fff;border:none;border-radius:999px;cursor:pointer;font-size:12px}',
      '.ncard-cancel{padding:5px 14px;background:transparent;color:#6b7280;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:12px}',
      '.ncard-body{grid-area:body;font-size:13px;color:#374151;line-height:1.7;padding-left:8px;white-space:pre-wrap;word-break:break-word;cursor:text;min-width:0}',
      '.ncard.is-collapsed{grid-template-areas:"time body actions";padding-top:10px;padding-bottom:10px}',
      '.ncard.is-collapsed:before{top:10px;bottom:10px}',
      '.ncard.is-collapsed .ncard-body{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.save-row{display:flex;justify-content:flex-end;padding:10px 18px 14px;background:#fafafa;border-top:1px solid #f3f4f6}',
      '.save-btn{padding:8px 18px;background:#111827;color:#fff;border:none;border-radius:999px;cursor:pointer;font-size:13px;font-weight:500}',
      '.save-btn:hover{background:#374151}',
      '.modal-overlay{position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.4);z-index:99999;display:flex;align-items:center;justify-content:center}',
      '.modal-box{background:#fff;border-radius:16px;padding:24px;width:320px;box-shadow:0 8px 30px rgba(0,0,0,.15)}',
      '.modal-title{font-size:15px;font-weight:600;color:#111827;margin-bottom:14px}',
      '.modal-input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #e5e7eb;border-radius:10px;font-size:13px;outline:none;margin-bottom:8px}',
      '.modal-hint{font-size:11px;color:#9ca3af;margin-bottom:14px}',
      '.modal-btns{display:flex;gap:8px;justify-content:flex-end}',
      '.modal-cancel{padding:8px 16px;background:transparent;color:#6b7280;border:1px solid #e5e7eb;border-radius:999px;cursor:pointer;font-size:13px}',
      '.modal-confirm{padding:8px 16px;background:#111827;color:#fff;border:none;border-radius:999px;cursor:pointer;font-size:13px;font-weight:500}',
      '.ft{text-align:center;padding:20px;color:#8e8e8e;font-size:12px;border-top:1px solid #e5e5e5}',
      '.note-list::-webkit-scrollbar{width:5px}',
      '.note-list::-webkit-scrollbar-thumb{background:#e5e7eb;border-radius:3px}',
      '@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}',
      '@media print{body{padding:0;background:#fff}.wrap{border:none}.vid-wrap,.prog-sec,.input-sec,.save-row,.ncard-act,.collapse-all{display:none!important}.note-col{width:100%;height:auto!important;max-height:none!important;overflow:visible;border:none}.note-list{overflow:visible!important}.main{display:block}.ncard,.ncard.is-collapsed{break-inside:avoid;grid-template-areas:"time empty actions" "body body body"}.ncard.is-collapsed .ncard-body{white-space:pre-wrap;overflow:visible}.ft{margin-top:24px}}'
    ].join('\n');

    var embed = buildVideoEmbed(info);

    var cardsHtml = '';
    notes.forEach(function(n, i) {
      cardsHtml += '<div class="ncard" data-id="' + n.id + '" data-ts="' + n.timestamp + '">' +
        '<div class="ncard-hd">' +
          '<span class="ncard-ts" data-ts="' + n.timestamp + '">' + (i + 1) + ' &middot; ' + fmt(n.timestamp) + '</span>' +
          '<div class="ncard-act">' +
            '<button class="ncard-edit">编辑</button>' +
            '<button class="ncard-del">删除</button>' +
          '</div>' +
        '</div>' +
        '<div class="ncard-body">' + esc(n.content).replace(/\n/g, '<br>') + '</div>' +
      '</div>';
    });

    var scriptLines = [
      '(function(){',
      'var dataNode=document.getElementById("vn-data");',
      'var D=JSON.parse(dataNode.textContent||"[]");',
      'var dur=' + dur + ';',
      'var pageTitle=' + safeScriptJson(info.title || '视频笔记') + ';',
      'var pageUrl=' + safeScriptJson(safePageUrl) + ';',
      'var exportTime=' + safeScriptJson(now) + ';',
      'var $=function(id){return document.getElementById(id)};',
      'var pb=$("progBar"),pf=$("progFill"),pt=$("progTip"),td=$("timeDisp"),tl=$("timelineLabel"),vw=$("vidWrap");',
      'var nl=$("noteList"),nb=$("badge"),cab=$("collapseAllBtn"),ta=$("expTa"),ab=$("addBtn"),tb=$("timeBtn"),sb=$("saveBtn");',
      'var vc=document.querySelector(".vid-col"),nc=document.querySelector(".note-col");',
      'var embedType=' + safeScriptJson(embed.type) + ';',
      'var playerBridge={ready:false,canReadTime:false,currentTime:0,seek:function(){}};',
      'var collapsedNotes=Object.create(null);',
      'var ICONS={collapse:\'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>\',expand:\'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>\',edit:\'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>\',delete:\'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5"/><path d="M14 11v5"/></svg>\'};',
      'function bindResize(h,ta,top){if(!h||!ta)return;h.addEventListener("mousedown",function(e){e.preventDefault();e.stopPropagation();var sy=e.clientY,sh=ta.offsetHeight;document.body.style.cursor="ns-resize";document.body.style.userSelect="none";function move(ev){var d=ev.clientY-sy,nh=sh+(top?-d:d);nh=Math.max(40,Math.min(800,nh));ta.style.height=nh+"px"}function up(){document.removeEventListener("mousemove",move);document.removeEventListener("mouseup",up);document.body.style.cursor="";document.body.style.userSelect=""}document.addEventListener("mousemove",move);document.addEventListener("mouseup",up)})}',
      'function F(s){if(!s||isNaN(s))return"00:00";s=Math.floor(s);var h=Math.floor(s/3600),m=Math.floor((s%3600)/60),x=s%60;if(h>0)return h+":"+("0"+m).slice(-2)+":"+("0"+x).slice(-2);return("0"+m).slice(-2)+":"+("0"+x).slice(-2)}',
      'function P(str){str=str.trim();if(!str)return null;var parts=str.split(":");if(parts.length===2){var m=parseInt(parts[0],10),s=parseFloat(parts[1]);return isNaN(m)||isNaN(s)?null:m*60+s}if(parts.length===3){var h=parseInt(parts[0],10),m=parseInt(parts[1],10),s=parseFloat(parts[2]);return isNaN(h)||isNaN(m)||isNaN(s)?null:h*3600+m*60+s}var v=parseFloat(str);return isNaN(v)?null:v}',
      'function esc(t){var d=document.createElement("div");d.textContent=t;return d.innerHTML}',
      'function timedPageUrl(ts){var u;try{u=new URL(pageUrl);var sec=String(Math.max(0,Math.floor(Number(ts)||0)));if(/(^|\\.)youtube\\.com$/.test(u.hostname)||/(^|\\.)youtu\\.be$/.test(u.hostname)){u.searchParams.delete("start");u.searchParams.set("t",sec+"s")}else if(/(^|\\.)bilibili\\.com$/.test(u.hostname)){u.searchParams.set("t",sec)}return u.toString()}catch(e){return pageUrl}}',
      'function openOriginalAt(ts){var target=timedPageUrl(ts);var opened=window.open(target,"_blank","noopener,noreferrer");if(opened)opened.opener=null}',
      'function syncTimeline(ts,newDuration){ts=Number(ts);if(Number(newDuration)>0&&isFinite(Number(newDuration))){dur=Number(newDuration);drawDots()}if(!isFinite(ts)||ts<0)return;playerBridge.currentTime=ts;var pct=dur>0?Math.max(0,Math.min(100,ts/dur*100)):0;pf.style.width=pct+"%";td.textContent=F(ts)}',
      'function messageTime(data){if(typeof data==="string"){try{data=JSON.parse(data)}catch(e){return null}}if(!data||typeof data!=="object")return null;var info=data.info&&typeof data.info==="object"?data.info:null;var body=data.data&&typeof data.data==="object"?data.data:null;var values=[data.currentTime,data.current_time,data.time,info&&info.currentTime,info&&info.current_time,body&&body.currentTime,body&&body.current_time];for(var i=0;i<values.length;i++){var value=Number(values[i]);if(isFinite(value)&&value>=0)return value}return null}',
      'function setupNativePlayer(v){playerBridge.ready=true;playerBridge.canReadTime=true;if(tl)tl.textContent="笔记时间轴（与播放器双向同步）";playerBridge.seek=function(ts){v.currentTime=ts;var p=v.play();if(p&&typeof p.catch==="function")p.catch(function(){})};function update(){syncTimeline(v.currentTime,v.duration)}v.addEventListener("loadedmetadata",update);v.addEventListener("durationchange",update);v.addEventListener("timeupdate",update);v.addEventListener("seeked",update);update()}',
      'function setupYouTubeFileFallback(ifr){playerBridge.ready=true;playerBridge.canReadTime=false;playerBridge.seek=openOriginalAt;if(tl)tl.textContent="笔记时间轴（点击后在 YouTube 对应时间打开）";var box=document.createElement("div");box.className="vid-fallback";var title=document.createElement("strong");title.textContent="本地文件无法内嵌 YouTube 播放器";var text=document.createElement("p");text.textContent="YouTube 要求嵌入页提供 HTTP 来源。请点击笔记时间或下方标记，在 YouTube 对应时间观看；若通过 HTTP/HTTPS 打开本文件，则可恢复内嵌播放与双向同步。";var link=document.createElement("a");link.className="watch-link";link.href=timedPageUrl(0);link.target="_blank";link.rel="noopener noreferrer";link.textContent="在 YouTube 观看";box.appendChild(title);box.appendChild(text);box.appendChild(link);ifr.replaceWith(box)}',
      'function setupYouTubePlayer(ifr){if(location.protocol==="file:"){setupYouTubeFileFallback(ifr);return}try{var src=new URL(ifr.src);if(location.origin&&location.origin!=="null")src.searchParams.set("origin",location.origin);ifr.src=src.toString()}catch(e){}var mounted=false;function mount(){if(mounted||!window.YT||typeof window.YT.Player!=="function")return;mounted=true;var yt=new window.YT.Player(ifr,{events:{onReady:function(e){playerBridge.ready=true;playerBridge.canReadTime=true;if(tl)tl.textContent="笔记时间轴（与播放器双向同步）";var d=e.target.getDuration();syncTimeline(e.target.getCurrentTime(),d);playerBridge.seek=function(ts){e.target.seekTo(ts,true);e.target.playVideo()};setInterval(function(){try{syncTimeline(e.target.getCurrentTime(),e.target.getDuration())}catch(x){}},250)}}})}playerBridge.seek=function(ts){try{ifr.contentWindow.postMessage(JSON.stringify({event:"command",func:"seekTo",args:[ts,true]}),"https://www.youtube.com");ifr.contentWindow.postMessage(JSON.stringify({event:"command",func:"playVideo",args:[]}),"https://www.youtube.com")}catch(e){}};if(window.YT&&typeof window.YT.Player==="function"){mount()}else{var previous=window.onYouTubeIframeAPIReady;window.onYouTubeIframeAPIReady=function(){if(typeof previous==="function")previous();mount()};if(!document.querySelector("script[data-vn-youtube-api]")){var s=document.createElement("script");s.src="https://www.youtube.com/iframe_api";s.dataset.vnYoutubeApi="1";document.head.appendChild(s)}}}',
      'function setupBilibiliPlayer(ifr){playerBridge.ready=true;playerBridge.canReadTime=false;if(tl)tl.textContent="笔记时间轴（点击跳转；播放器内拖动无法回传）";playerBridge.seek=function(ts){var u;try{u=new URL(ifr.src);u.searchParams.set("t",String(Math.max(0,Math.floor(ts))));u.searchParams.set("autoplay","1");ifr.src=u.toString()}catch(e){}}}',
      'function setupGenericFrame(ifr){playerBridge.ready=true;if(tl)tl.textContent="笔记时间轴（播放器能力受平台限制）";playerBridge.seek=function(ts){try{ifr.contentWindow.postMessage({action:"seek",time:ts},"*")}catch(e){}};window.addEventListener("message",function(e){if(e.source!==ifr.contentWindow)return;var ts=messageTime(e.data);if(ts!==null){playerBridge.canReadTime=true;if(tl)tl.textContent="笔记时间轴（与播放器双向同步）";syncTimeline(ts)}})}',
      'function setupPlayerBridge(){if(!vw)return;var v=vw.querySelector("video");if(v){setupNativePlayer(v);return}var ifr=vw.querySelector("iframe");if(!ifr)return;if(embedType==="youtube"||/youtube\\.com\\/embed/.test(ifr.src||""))setupYouTubePlayer(ifr);else if(embedType==="bilibili"||/bilibili\\.com\\/player\\.html/.test(ifr.src||""))setupBilibiliPlayer(ifr);else setupGenericFrame(ifr)}',
      'function syncColumnHeight(){if(!vc||!nc)return;if(window.matchMedia&&window.matchMedia("(max-width:800px)").matches){nc.style.removeProperty("--vn-note-col-height");return}var h=Math.ceil(vc.getBoundingClientRect().height);if(h>0)nc.style.setProperty("--vn-note-col-height",h+"px")}',
      'function setupColumnHeight(){syncColumnHeight();if(window.ResizeObserver){var ro=new ResizeObserver(syncColumnHeight);ro.observe(vc)}window.addEventListener("resize",syncColumnHeight)}',
      'function makeIconButton(className,label,iconName){var btn=document.createElement("button");btn.type="button";btn.className="icon-btn "+className;btn.setAttribute("aria-label",label);btn.title=label;btn.dataset.icon=iconName;btn.innerHTML=ICONS[iconName];return btn}',
      'function isCollapsed(id){return collapsedNotes[id]===true}',
      'function syncCollapseAllButton(){if(!cab)return;var allCollapsed=D.length>0&&D.every(function(n){return isCollapsed(n.id)});var label=allCollapsed?"\u5168\u90e8\u5c55\u5f00":"\u4e00\u952e\u6298\u53e0";cab.setAttribute("aria-label",label);cab.title=label;cab.dataset.icon=allCollapsed?"expand":"collapse";cab.innerHTML=ICONS[cab.dataset.icon]+"<span data-label>"+label+"</span>"}',
      'function render(){nb.textContent=D.length+" \u6761";nl.innerHTML="";D.sort(function(a,b){return a.timestamp-b.timestamp});D.forEach(function(n,i){var c=document.createElement("div");c.className="ncard";c.dataset.id=n.id;c.dataset.ts=n.timestamp;c.classList.toggle("is-collapsed",isCollapsed(n.id));var ts=document.createElement("button");ts.type="button";ts.className="ncard-ts";ts.dataset.ts=n.timestamp;ts.textContent=(i+1)+" \u00b7 "+F(n.timestamp);var body=document.createElement("div");body.className="ncard-body";body.textContent=n.content;var acts=document.createElement("div");acts.className="ncard-act";var fold=makeIconButton("ncard-fold",isCollapsed(n.id)?"\u5c55\u5f00\u7b14\u8bb0":"\u6298\u53e0\u7b14\u8bb0",isCollapsed(n.id)?"expand":"collapse");var edit=makeIconButton("ncard-edit","\u7f16\u8f91\u7b14\u8bb0","edit");var del=makeIconButton("ncard-del","\u5220\u9664\u7b14\u8bb0","delete");acts.appendChild(fold);acts.appendChild(edit);acts.appendChild(del);c.appendChild(ts);c.appendChild(body);c.appendChild(acts);nl.appendChild(c)});bindCards();syncCollapseAllButton();drawDots();syncColumnHeight()}',
      'function toggleCard(card){if(!card)return;var id=card.dataset.id;collapsedNotes[id]=!isCollapsed(id);card.classList.toggle("is-collapsed",isCollapsed(id));var btn=card.querySelector(".ncard-fold");if(btn){var label=isCollapsed(id)?"\u5c55\u5f00\u7b14\u8bb0":"\u6298\u53e0\u7b14\u8bb0";btn.setAttribute("aria-label",label);btn.title=label;btn.dataset.icon=isCollapsed(id)?"expand":"collapse";btn.innerHTML=ICONS[btn.dataset.icon]}syncCollapseAllButton();syncColumnHeight()}',
      'function toggleAllCards(){var shouldCollapse=D.length>0&&!D.every(function(n){return isCollapsed(n.id)});D.forEach(function(n){collapsedNotes[n.id]=shouldCollapse});render()}',
      'function bindCards(){nl.querySelectorAll(".ncard-ts").forEach(function(el){el.onclick=function(){seekTo(parseFloat(el.dataset.ts))}});nl.querySelectorAll(".ncard-fold").forEach(function(btn){btn.onclick=function(){toggleCard(btn.closest(".ncard"))}});nl.querySelectorAll(".ncard-edit").forEach(function(btn){btn.onclick=function(){editCard(btn.closest(".ncard"))}});nl.querySelectorAll(".ncard-del").forEach(function(btn){btn.onclick=function(){delCard(btn.closest(".ncard"))}})}',
      'function drawDots(){pb.querySelectorAll(".prog-dot").forEach(function(d){d.remove()});D.forEach(function(n){var d=document.createElement("div");d.className="prog-dot";d.style.left=(n.timestamp/dur*100)+"%";d.title="["+F(n.timestamp)+"] "+n.content.slice(0,80);d.onclick=function(e){e.stopPropagation();seekTo(n.timestamp)};pb.appendChild(d)})}',
      'function seekTo(ts){ts=Number(ts);if(!isFinite(ts)||ts<0||(dur&&ts>dur))return;syncTimeline(ts);playerBridge.seek(ts)}',
      'function editCard(card){if(card.getAttribute("data-editing")==="1")return;var wasCollapsed=isCollapsed(card.dataset.id);card.classList.remove("is-collapsed");card.setAttribute("data-editing","1");var body=card.querySelector(".ncard-body");var orig=body.textContent;var area=document.createElement("div");area.className="ncard-edit-area";var ta2=document.createElement("textarea");ta2.className="ncard-edit-ta";ta2.value=orig;var act=document.createElement("div");act.className="ncard-edit-act";var sv=document.createElement("button");sv.type="button";sv.className="ncard-confirm";sv.textContent="\\u786e\\u8ba4";var cc=document.createElement("button");cc.type="button";cc.className="ncard-cancel";cc.textContent="\\u53d6\\u6d88";act.appendChild(cc);act.appendChild(sv);area.appendChild(ta2);area.appendChild(act);body.style.display="none";body.parentNode.insertBefore(area,body.nextSibling);ta2.focus();syncColumnHeight();function save(){var c=ta2.value.trim();if(!c){alert("\\u5185\\u5bb9\\u4e0d\\u80fd\\u4e3a\\u7a7a");return}var i=D.findIndex(function(n){return n.id===card.dataset.id});if(i>=0){D[i].content=c;D[i].updatedAt=new Date().toISOString()}collapsedNotes[card.dataset.id]=wasCollapsed;card.removeAttribute("data-editing");render()}function cancel(){area.remove();body.style.display="";card.removeAttribute("data-editing");card.classList.toggle("is-collapsed",wasCollapsed);syncColumnHeight()}sv.onclick=save;cc.onclick=cancel;ta2.onkeydown=function(e){if((e.ctrlKey||e.metaKey)&&e.key==="Enter"){e.preventDefault();save()}if(e.key==="Escape"){e.preventDefault();cancel()}}}',
      'function delCard(card){if(!confirm("\\u786e\\u5b9a\\u5220\\u9664\\uff1f"))return;var id=card.dataset.id;var i=D.findIndex(function(n){return n.id===id});if(i>=0)D.splice(i,1);delete collapsedNotes[id];render()}',
      'function openModal(callback){var ov=document.createElement("div");ov.className="modal-overlay";var bx=document.createElement("div");bx.className="modal-box";var tt=document.createElement("div");tt.className="modal-title";tt.textContent="\\u6307\\u5b9a\\u7b14\\u8bb0\\u65f6\\u95f4";var inp=document.createElement("input");inp.type="text";inp.className="modal-input";inp.placeholder="mm:ss \\u6216\\u79d2\\u6570\\uff08\\u7559\\u7a7a\\u4f7f\\u7528\\u5f53\\u524d\\u8fdb\\u5ea6\\uff09";var ht=document.createElement("div");ht.className="modal-hint";ht.textContent="\\u65f6\\u95f4\\u8303\\u56f4\\uff1a0:00 ~ "+F(dur);var br=document.createElement("div");br.className="modal-btns";var cb=document.createElement("button");cb.className="modal-cancel";cb.textContent="\\u53d6\\u6d88";var cf=document.createElement("button");cf.className="modal-confirm";cf.textContent="\\u786e\\u8ba4";br.appendChild(cb);br.appendChild(cf);bx.appendChild(tt);bx.appendChild(inp);bx.appendChild(ht);bx.appendChild(br);ov.appendChild(bx);document.body.appendChild(ov);inp.focus();function close(){ov.remove()}function confirm_(){var val=inp.value.trim();var ts;if(!val){ts=parseFloat(pf.style.width)||0;ts=ts/100*dur}else{ts=P(val)}if(ts===null||ts<0||(dur&&ts>dur)){ht.style.color="#ef4444";ht.textContent="\\u65f6\\u95f4\\u8d85\\u51fa\\u8303\\u56f4\\uff0c\\u8bf7\\u8f93\\u5165 0:00 ~ "+F(dur)+" \\u4e4b\\u95f4\\u7684\\u503c";return}callback(ts);close()}cf.onclick=confirm_;cb.onclick=close;ov.onclick=function(e){if(e.target===ov)close()};inp.onkeydown=function(e){if(e.key==="Enter"){e.preventDefault();confirm_()}if(e.key==="Escape"){e.preventDefault();close()}}}',
      'pb.onclick=function(e){if(e.target.classList.contains("prog-dot"))return;var r=pb.getBoundingClientRect(),pct=(e.clientX-r.left)/r.width;seekTo(dur*Math.max(0,Math.min(1,pct)))}',
      'pb.onmousemove=function(e){var r=pb.getBoundingClientRect(),pct=(e.clientX-r.left)/r.width;var ts=dur*Math.max(0,Math.min(1,pct));pt.textContent=F(ts);pt.style.left=(pct*100)+"%";pt.style.display="block"}',
      'pb.onmouseleave=function(){pt.style.display="none"}',
      'function makeId(){return(window.crypto&&crypto.randomUUID)?crypto.randomUUID():"vn-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2)}',
      'ab.onclick=function(){var c=ta.value.trim();if(!c)return;var ts=parseFloat(pf.style.width)||0;ts=ts/100*dur;D.push({id:makeId(),timestamp:ts,content:c,createdAt:new Date().toISOString()});ta.value="";render()}',
      'tb.onclick=function(){var c=ta.value.trim();if(!c){alert("\\u8bf7\\u5148\\u8f93\\u5165\\u7b14\\u8bb0\\u5185\\u5bb9");return}openModal(function(ts){D.push({id:makeId(),timestamp:ts,content:c,createdAt:new Date().toISOString()});D.sort(function(a,b){return a.timestamp-b.timestamp});ta.value="";render()})}',
      'function saveAll(){var modals=document.querySelectorAll(".modal-overlay");modals.forEach(function(m){m.remove()});var edits=document.querySelectorAll(".ncard-edit-area");edits.forEach(function(e){var b=e.previousElementSibling;if(b)b.style.display="";var c=e.closest(".ncard");if(c)c.removeAttribute("data-editing");e.remove()});var dataTag=document.getElementById("vn-data");if(dataTag)dataTag.textContent=JSON.stringify(D).replace(/</g,"\\\\u003c").replace(/>/g,"\\\\u003e").replace(/&/g,"\\\\u0026");var html="<!DOCTYPE html>\\n"+document.documentElement.outerHTML;var blob=new Blob([html],{type:"text/html;charset=utf-8"});var url=URL.createObjectURL(blob);var a=document.createElement("a");a.href=url;a.download=String(pageTitle||"\\u89c6\\u9891\\u7b14\\u8bb0").replace(/[\\\\/:*?\\"<>|\\u0000-\\u001f]/g,"_").slice(0,120)+"_\\u89c6\\u9891\\u7b14\\u8bb0.html";document.body.appendChild(a);a.click();document.body.removeChild(a);URL.revokeObjectURL(url)}',
      'sb.onclick=saveAll',
      'if(cab)cab.onclick=toggleAllCards;',
      'setupPlayerBridge();',
      'render();',
      'setupColumnHeight();',
      'bindResize($("expTaRszTop"),ta,true);bindResize($("expTaRszBot"),ta,false);',
      '})();'
    ];

    var scriptTag = '\n<scr' + 'ipt id="vn-data" type="application/json">' + safeScriptJson(notes) + '</scr' + 'ipt>\n' +
      '<scr' + 'ipt>\n' + scriptLines.join('\n') + '\n</scr' + 'ipt>';

    var html =
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + safeTitle + ' - 视频笔记</title>' +
      '<style>' + css + '</style></head><body>' +
      '<div class="wrap">' +
        '<div class="hd"><h1>视频学习笔记</h1><p>标题：' + safeTitle + '<br>链接：<a href="' + esc(safePageUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(safePageUrl) + '</a><br>导出时间：' + now + '</p></div>' +
        '<div class="stats"><div class="stat"><div class="stat-num">' + notes.length + '</div><div class="stat-lbl">笔记总数</div></div><div class="stat"><div class="stat-num">' + fmt(dur) + '</div><div class="stat-lbl">视频时长</div></div></div>' +
        '<div class="main">' +
          '<div class="vid-col">' +
            embed.html +
            '<div class="prog-sec">' +
              '<div class="prog-lbl"><span id="timelineLabel">笔记时间轴（点击标记跳转）</span><span id="timeDisp">--:--</span></div>' +
              '<div class="prog-bar" id="progBar"><div class="prog-tooltip" id="progTip"></div><div class="prog-fill" id="progFill"></div></div>' +
            '</div>' +
            '<div class="input-sec">' +
              '<div class="input-row">' +
                '<div class="exp-ta-wrap">' +
                  '<textarea class="exp-ta" id="expTa" placeholder="在此添加新笔记..."></textarea>' +
                  '<div class="exp-ta-resize top" id="expTaRszTop" title="拖动调整高度"></div>' +
                  '<div class="exp-ta-resize bot" id="expTaRszBot" title="拖动调整高度"></div>' +
                '</div>' +
                '<div class="input-btns"><button class="add-sm" id="addBtn">添加</button><button class="time-sm" id="timeBtn">指定时间</button></div>' +
              '</div>' +
            '</div>' +
            '<div class="save-row"><button class="save-btn" id="saveBtn">保存全部笔记</button></div>' +
          '</div>' +
          '<div class="note-col">' +
            '<div class="note-hd"><h2>全部笔记</h2><div class="note-tools"><span class="badge" id="badge">' + notes.length + ' 条</span><button type="button" class="collapse-all" id="collapseAllBtn" aria-label="一键折叠" title="一键折叠"></button></div></div>' +
            '<div class="note-list" id="noteList">' + cardsHtml + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="ft">由视频笔记插件自动生成 · 仅供学习参考</div>' +
      '</div>' +
      scriptTag +
      '\n</body></html>';

    var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = safeFileName(info.title) + '_视频笔记.html';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('导出成功');
  }

  /* ========== 生命周期 ========== */
  function deactivate() {
    S.intervals.forEach(function(id) { clearInterval(id); });
    S.intervals = [];
    cleanupModeResources();
    var r = document.getElementById('vn-root');
    if (r) r.remove();
    var p = document.getElementById('vn-pg-root');
    if (p) { restorePlayer(); p.remove(); }
    removeOverlay();
    S.panel = null;
    S.renderFloat = null;
    S.renderPage = null;
    if (S.status !== 'dismissed' && S.status !== 'destroyed') S.status = 'idle';
  }

  function dismiss() {
    S.draft = '';
    S.dismissed = true;
    S.status = 'dismissed';
    deactivate();
  }

  function activate(reason) {
    if (reason === 'reinjection' || reason === 'manual') S.dismissed = false;
    if (S.dismissed) return;
    if (!detectPage()) {
      S.status = 'detecting';
      return;
    }
    migrateV3();
    var pref = getModePref();
    if (pref === 'page') createPageMode();
    else createFloatPanel();
    S.mode = pref;
  }

  function scheduleNavigation(reason) {
    clearTimeout(S.navTimer);
    S.navTimer = setTimeout(function() { handleNavigation(reason); }, 250);
  }

  function handleNavigation(reason) {
    var previousPageId = S.pageId;
    if (!detectPage()) {
      deactivate();
      S.video = null;
      S.adapter = null;
      S.pageId = '';
      S.status = 'detecting';
      return;
    }
    if (previousPageId && previousPageId !== S.pageId) S.dismissed = false;
    if (S.dismissed) return;
    if (previousPageId === S.pageId && (S.panel || document.getElementById('vn-pg-root')) && S.video.isConnected) return;
    deactivate();
    activate(reason || 'navigation');
  }

  function installGlobalLifecycle() {
    if (S.globalCleanups.length) return;
    S.originalPushState = history.pushState;
    S.originalReplaceState = history.replaceState;
    history.pushState = function() {
      var result = S.originalPushState.apply(history, arguments);
      scheduleNavigation('pushState');
      return result;
    };
    history.replaceState = function() {
      var result = S.originalReplaceState.apply(history, arguments);
      scheduleNavigation('replaceState');
      return result;
    };
    S.globalCleanups.push(function() {
      history.pushState = S.originalPushState;
      history.replaceState = S.originalReplaceState;
    });
    addGlobalListener(window, 'popstate', function() { scheduleNavigation('popstate'); });
    addGlobalListener(window, 'hashchange', function() { scheduleNavigation('hashchange'); });
    addGlobalListener(document, 'yt-navigate-finish', function() { scheduleNavigation('youtube'); });
    addGlobalListener(window, 'yt-page-data-updated', function() { scheduleNavigation('youtube-data'); });
    addGlobalListener(window, 'polymer-ready', function() { scheduleNavigation('youtube-polymer'); });
    addGlobalListener(document, ACTIVATE_EVENT, function() { activate('manual'); });

    var observer = new MutationObserver(function(records) {
      var needsCheck = S.video && !S.video.isConnected;
      if (!needsCheck) {
        for (var i = 0; i < records.length && !needsCheck; i++) {
          for (var j = 0; j < records[i].addedNodes.length; j++) {
            var node = records[i].addedNodes[j];
            if (node.nodeType === 1 && (node.tagName === 'VIDEO' || (node.querySelector && node.querySelector('video')))) {
              needsCheck = true;
              break;
            }
          }
        }
      }
      var adapter = detectAdapter();
      var routeCanContainVideo = adapter && adapter.isVideoPage && adapter.isVideoPage();
      if (needsCheck || (S.status === 'detecting' && routeCanContainVideo)) {
        scheduleNavigation('video-dom-change');
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    S.globalCleanups.push(function() { observer.disconnect(); });
  }

  function destroy() {
    S.status = 'destroyed';
    deactivate();
    clearTimeout(S.navTimer);
    S.globalCleanups.splice(0).forEach(function(dispose) {
      try { dispose(); } catch(e) {}
    });
    delete PAGE_WINDOW.__VIDEO_NOTES__;
    delete PAGE_WINDOW.__videoNotesRun;
    document.documentElement.removeAttribute(INSTALL_MARKER);
  }

  function init() {
    try {
      document.documentElement.setAttribute(INSTALL_MARKER, VERSION);
      installGlobalLifecycle();
      S.status = 'detecting';
      if (detectPage()) activate('init');
    } catch(e) {
      console.error('[VideoNotes] Init error:', e);
    }
  }

  PAGE_WINDOW.__VIDEO_NOTES__ = {
    version: VERSION,
    activate: function() { activate('manual'); },
    dismiss: dismiss,
    destroy: destroy,
    getStatus: function() { return S.status; },
    test: Object.freeze({
      fmt: fmt,
      parseTime: parseTime,
      safeScriptJson: safeScriptJson,
      safeFileName: safeFileName,
      isBilibiliVideoRoute: isBilibiliVideoRoute,
      isYouTubeVideoRoute: isYouTubeVideoRoute,
      isGenericVideoCandidate: isGenericVideoCandidate,
      normalizeStoredPageId: normalizeStoredPageId,
      normalizeNote: normalizeNote,
      getNotes: getNotes,
      saveNotes: saveNotes
    })
  };
  PAGE_WINDOW.__videoNotesRun = function() { activate('manual'); };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
