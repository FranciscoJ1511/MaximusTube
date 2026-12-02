// MaximusTube AdShield — three layers on top of TizenTube's JSON.parse filter.
//  1. Prune ad keys from every response path (JSON.parse is covered by adblock.js;
//     here: Response.json(), XHR responseType 'json', and nested player responses).
//  2. Block ad / ad-tracking requests (fetch + XHR) with an empty answer.
//  3. Watchdog: if an ad still starts playing, mute it, jump to its end and press "Skip".
// Everything is gated by the existing 'enableAdBlock' setting.
// Target: Tizen 4 (Chromium ~56): no optional chaining at runtime (Babel handles it), keep it cheap.

import { configRead } from '../config.js';

function enabled() {
  try {
    return configRead('enableAdBlock') !== false;
  } catch (e) {
    return true;
  }
}

// ---------------------------------------------------------------- layer 1: prune
const AD_KEYS = {
  adPlacements: [],
  adSlots: [],
  playerAds: false,
  adBreakHeartbeatParams: null,
  adBreakParams: null,
  adBreakRenderer: null,
  adInfoRenderer: null,
  instreamAdPlayerOverlayRenderer: null,
  adSlotRenderer: null
};
const AD_KEY_LIST = Object.keys(AD_KEYS);
const MAX_DEPTH = 7;

function pruneObject(obj, depth) {
  if (!obj || typeof obj !== 'object' || depth > MAX_DEPTH) return 0;
  let removed = 0;

  if (Array.isArray(obj)) {
    for (let i = obj.length - 1; i >= 0; i--) {
      const item = obj[i];
      if (item && typeof item === 'object' && !Array.isArray(item) && (item.adSlotRenderer || item.adBreakRenderer)) {
        obj.splice(i, 1);
        removed++;
      } else {
        removed += pruneObject(item, depth + 1);
      }
    }
    return removed;
  }

  for (let k = 0; k < AD_KEY_LIST.length; k++) {
    const key = AD_KEY_LIST[k];
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const val = obj[key];
      const isEmpty = val === AD_KEYS[key] || (Array.isArray(val) && val.length === 0);
      if (!isEmpty) {
        obj[key] = Array.isArray(AD_KEYS[key]) ? [] : AD_KEYS[key];
        removed++;
      }
    }
  }

  // Only descend into keys that can carry nested player / browse responses.
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const val = obj[key];
    if (val && typeof val === 'object') removed += pruneObject(val, depth + 1);
  }
  return removed;
}

export function pruneAds(data) {
  if (!enabled() || !data || typeof data !== 'object') return data;
  // Only walk YouTube API-shaped payloads, not every JSON blob on the page.
  if (!(data.responseContext || data.playerResponse || data.adPlacements || data.adSlots ||
        data.playabilityStatus || Array.isArray(data))) return data;
  try {
    const n = pruneObject(data, 0);
    if (n) stats.pruned += n;
  } catch (e) { /* never break the page */ }
  return data;
}

const stats = { pruned: 0, blocked: 0, skipped: 0 };
window.__maximusAdShield = stats;

// JSON.parse also covered here for nested cases the original filter misses.
const prevParse = JSON.parse;
JSON.parse = function () {
  return pruneAds(prevParse.apply(this, arguments));
};
window.JSON.parse = JSON.parse;
for (const key in window._yttv) {
  const ctx = window._yttv[key];
  if (ctx && ctx.JSON && ctx.JSON.parse) ctx.JSON.parse = JSON.parse;
}

if (window.Response && Response.prototype.json) {
  const origJson = Response.prototype.json;
  Response.prototype.json = function () {
    return origJson.apply(this, arguments).then(pruneAds);
  };
}

// ---------------------------------------------------------------- layer 2: block
const BLOCK_RE = /(doubleclick\.net|googlesyndication\.com|googleadservices\.com|\/pagead\/|\/api\/stats\/ads|\/ptracking|\/get_midroll_info|\/youtubei\/v1\/player\/ad_break|[?&]ad_type=|\/ad_data_204|\/aclk\?)/i;

function shouldBlock(url) {
  if (!url || !enabled()) return false;
  return BLOCK_RE.test(String(url));
}

if (window.fetch) {
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url);
    if (shouldBlock(url)) {
      stats.blocked++;
      if (window.Response) return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('{}') });
    }
    return origFetch.apply(this, arguments);
  };
}

const XHR = window.XMLHttpRequest;
if (XHR) {
  const origOpen = XHR.prototype.open;
  const origSend = XHR.prototype.send;

  XHR.prototype.open = function (method, url) {
    this.__mxBlocked = shouldBlock(url);
    return origOpen.apply(this, arguments);
  };

  XHR.prototype.send = function () {
    if (!this.__mxBlocked) return origSend.apply(this, arguments);
    stats.blocked++;
    const xhr = this;
    const fake = { readyState: 4, status: 200, statusText: 'OK', responseText: '{}', response: xhr.responseType === 'json' ? {} : '{}' };
    for (const key in fake) {
      try { Object.defineProperty(xhr, key, { configurable: true, get: () => fake[key] }); } catch (e) {}
    }
    setTimeout(() => {
      ['readystatechange', 'load', 'loadend'].forEach((type) => {
        const handler = xhr['on' + type];
        try { if (typeof handler === 'function') handler.call(xhr, { type: type, target: xhr }); } catch (e) {}
        try { xhr.dispatchEvent(new Event(type)); } catch (e) {}
      });
    }, 0);
  };

  // responseType 'json' skips JSON.parse entirely, so prune the parsed object.
  const desc = Object.getOwnPropertyDescriptor(XHR.prototype, 'response');
  if (desc && desc.get && desc.configurable) {
    Object.defineProperty(XHR.prototype, 'response', {
      configurable: true,
      get: function () {
        const value = desc.get.call(this);
        if (this.responseType === 'json' && value && typeof value === 'object' && !this.__mxPruned) {
          this.__mxPruned = true;
          pruneAds(value);
        }
        return value;
      }
    });
  }
}

// ---------------------------------------------------------------- layer 3: watchdog
const AD_CLASS_RE = /\b(ad-showing|ad-interrupting)\b/;
const AD_UI_SELECTOR = [
  'ytlr-ad-badge-renderer',
  'ytlr-ad-info-renderer',
  'ytlr-skip-ad-renderer',
  'ytlr-instream-ad-player-overlay-renderer',
  '.ytp-ad-player-overlay',
  '.ytp-ad-module .ytp-ad-text',
  '[class*="ad-badge"]',
  '[class*="AdBadge"]'
].join(',');
const SKIP_SELECTOR = [
  '.ytp-ad-skip-button',
  '.ytp-ad-skip-button-modern',
  '.ytp-skip-ad-button',
  'ytlr-skip-button-renderer',
  'ytlr-skip-ad-renderer [role="button"]',
  'ytlr-skip-ad-renderer',
  '[class*="skip-ad"]',
  '[class*="SkipAd"]'
].join(',');

let adActive = false;
let savedMuted = false;
let savedRate = 1;

function isVisible(el) {
  return !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
}

function adIsPlaying(player) {
  if (player && AD_CLASS_RE.test(player.className || '')) return true;
  const ui = document.querySelector(AD_UI_SELECTOR);
  return isVisible(ui);
}

function pressSkip() {
  const buttons = document.querySelectorAll(SKIP_SELECTOR);
  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i];
    if (!isVisible(b)) continue;
    try { b.click(); } catch (e) {}
    try {
      ['keydown', 'keyup'].forEach((type) => {
        const ev = document.createEvent('Event');
        ev.initEvent(type, true, true);
        ev.keyCode = 13; ev.which = 13; ev.key = 'Enter';
        b.dispatchEvent(ev);
      });
    } catch (e) {}
    return true;
  }
  return false;
}

function tick() {
  if (!enabled()) return;
  const video = document.querySelector('video');
  if (!video) return;
  const player = document.querySelector('.html5-video-player');

  if (adIsPlaying(player)) {
    if (!adActive) {
      adActive = true;
      savedMuted = video.muted;
      savedRate = video.playbackRate || 1;
      stats.skipped++;
      console.info('[MaximusTube] ad detected, skipping');
    }
    video.muted = true;
    try { video.playbackRate = 16; } catch (e) {}
    if (isFinite(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.3) {
      try { video.currentTime = video.duration - 0.1; } catch (e) {}
    }
    pressSkip();
  } else if (adActive) {
    adActive = false;
    video.muted = savedMuted;
    try { video.playbackRate = savedRate === 16 ? 1 : savedRate; } catch (e) {}
  }
}

setInterval(tick, 250);
