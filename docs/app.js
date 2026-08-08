/* ReplayVault — hash-routed single-page frontend.
 * No frameworks, no build step. All user-generated strings (titles,
 * usernames, server names, ...) enter the DOM through textContent only —
 * innerHTML is used exclusively for the static SVG icon constants below.
 */
(() => {
'use strict';

/* ════════════════════ Config / API layer ════════════════════ */

const CFG = window.RV_CONFIG || {};
const API_BASE = String(CFG.API_BASE || '').replace(/\/+$/, '');
const DEMO = API_BASE === '';

/* Demo store: demo-data.json holds raw players + full replay objects with
 * API-contract field names. The adapter below reshapes them into the exact
 * per-endpoint responses, so view code is identical in both modes. */
let demoPromise = null;
function demoStore() {
  if (!demoPromise) {
    demoPromise = fetch('./demo-data.json')
      .then((r) => {
        if (!r.ok) throw new Error('Could not load demo-data.json (HTTP ' + r.status + ')');
        return r.json();
      })
      .then((d) => ({
        players: d.players,
        replays: [...d.replays].sort((a, b) => b.uploadedAt - a.uploadedAt),
      }))
      .catch((err) => {
        // Do not memoize failure — a transient error would otherwise break Retry forever.
        demoPromise = null;
        throw err;
      });
  }
  return demoPromise;
}
const demoDelay = () => new Promise((res) => setTimeout(res, 200)); // let skeletons breathe

function toSummary(r) {
  const { protocol, players, sha256, ...summary } = r;
  return summary;
}

function derivePlayer(p, replays) {
  const mine = replays.filter((r) => r.uploaderUuid === p.uuid); // already newest-first
  return {
    uuid: p.uuid,
    username: p.username,
    replayCount: mine.length,
    totalDurationMs: mine.reduce((s, r) => s + r.durationMs, 0),
    firstSeenAt: p.firstSeenAt,
    lastUploadAt: mine.length ? mine[0].uploadedAt : p.firstSeenAt,
  };
}

async function apiGet(path, signal) {
  let res;
  try {
    res = await fetch(API_BASE + path, { signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new Error('Could not reach the ReplayVault API — it may be down, or you are offline.');
  }
  if (!res.ok) {
    let msg = 'The API returned an error (HTTP ' + res.status + ').';
    try {
      const j = await res.json();
      if (j && typeof j.error === 'string') msg = j.error;
    } catch { /* non-JSON error body */ }
    const e = new Error(msg);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

const api = {
  demo: DEMO,

  async searchPlayers(q, signal) {
    if (!DEMO) return apiGet('/api/v1/players?q=' + encodeURIComponent(q), signal);
    const { players, replays } = await demoStore();
    await demoDelay();
    const needle = q.toLowerCase();
    return {
      players: players
        .filter((p) => p.username.toLowerCase().startsWith(needle))
        .map((p) => {
          const d = derivePlayer(p, replays);
          return { uuid: d.uuid, username: d.username, replayCount: d.replayCount, lastUploadAt: d.lastUploadAt };
        })
        .slice(0, 20),
    };
  },

  async getPlayer(uuid, signal) {
    if (!DEMO) return apiGet('/api/v1/players/' + encodeURIComponent(uuid), signal);
    const { players, replays } = await demoStore();
    await demoDelay();
    const p = players.find((x) => x.uuid.toLowerCase() === uuid.toLowerCase());
    if (!p) { const e = new Error('No player with that UUID has uploaded anything.'); e.status = 404; throw e; }
    return derivePlayer(p, replays);
  },

  async getPlayerReplays(uuid, offset, limit, signal) {
    if (!DEMO) {
      return apiGet('/api/v1/players/' + encodeURIComponent(uuid) +
        '/replays?offset=' + offset + '&limit=' + limit, signal);
    }
    const { replays } = await demoStore();
    await demoDelay();
    const mine = replays.filter((r) => r.uploaderUuid.toLowerCase() === uuid.toLowerCase());
    return { total: mine.length, replays: mine.slice(offset, offset + limit).map(toSummary) };
  },

  async getReplay(id, signal) {
    if (!DEMO) return apiGet('/api/v1/replays/' + encodeURIComponent(id), signal);
    const { replays } = await demoStore();
    await demoDelay();
    const r = replays.find((x) => x.id === id);
    if (!r) { const e = new Error('That replay does not exist (or was removed).'); e.status = 404; throw e; }
    return r;
  },

  async getRecent(limit, signal) {
    if (!DEMO) return apiGet('/api/v1/recent?limit=' + limit, signal);
    const { replays } = await demoStore();
    await demoDelay();
    return { replays: replays.slice(0, limit).map(toSummary) };
  },

  downloadUrl(id) {
    return DEMO ? null : API_BASE + '/api/v1/replays/' + encodeURIComponent(id) + '/download';
  },

  thumbUrl(r) {
    return (!DEMO && r.hasThumbnail)
      ? API_BASE + '/api/v1/replays/' + encodeURIComponent(r.id) + '/thumbnail.jpg'
      : null;
  },

  videoUrl(r) {
    return (!DEMO && r.hasVideo)
      ? API_BASE + '/api/v1/replays/' + encodeURIComponent(r.id) + '/video'
      : null;
  },
};

/* ════════════════════ DOM helpers ════════════════════ */

const $ = (sel) => document.querySelector(sel);
const viewEl = $('#view');

/** Create an element. All string children become text nodes (XSS-safe). */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/* Static, trusted SVG snippets — the only innerHTML in this file. */
const ICONS = {
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>',
  film: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M3 9h18M3 15h18M7.5 5v4M16.5 5v4M7.5 15v4M16.5 15v4"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 3 2.5 20h19Z"/><path d="M12 9.5V14"/><path d="M12 16.8v.2"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M12 3v12m0 0 5-5m-5 5-5-5"/><path d="M4 19h16"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.6-5.6L11.7 7.5"/><path d="M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.6 5.6l1.7-1.7"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/></svg>',
};
function icon(name) {
  const span = h('span', { class: 'icon', 'aria-hidden': 'true' });
  span.innerHTML = ICONS[name] || '';
  return span;
}

function hueOf(str) {
  let x = 0;
  for (let i = 0; i < str.length; i++) x = ((x * 31) + str.charCodeAt(i)) >>> 0;
  return x % 360;
}

/* ════════════════════ Formatters ════════════════════ */

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p2 = (n) => String(n).padStart(2, '0');
  return hh ? hh + ':' + p2(mm) + ':' + p2(ss) : p2(mm) + ':' + p2(ss);
}

function fmtDurationWords(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  if (hh) return hh + 'h ' + mm + 'm';
  if (mm) return mm + 'm ' + (s % 60) + 's';
  return s + 's';
}

function fmtSize(bytes) {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1).replace(/\.0$/, '') + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function fmtDateTime(ts) {
  return new Date(ts).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function timeAgo(ts) {
  const diff = Date.now() - ts;
  if (diff < 60000) return 'just now';
  const mn = Math.floor(diff / 60000);
  if (mn < 60) return mn + ' min ago';
  const hr = Math.floor(mn / 60);
  if (hr < 24) return hr + ' h ago';
  const dy = Math.floor(hr / 24);
  if (dy < 31) return dy + ' d ago';
  const mo = Math.floor(dy / 30.4);
  if (mo < 12) return mo + ' mo ago';
  return Math.floor(mo / 12) + ' y ago';
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0', 'aria-hidden': 'true' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    return ok;
  }
}

/* ════════════════════ Toast ════════════════════ */

let toastEl = null;
let toastTimer = 0;
function toast(msg) {
  if (!toastEl) {
    toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('on'), 2400);
}

/* ════════════════════ Shared components ════════════════════ */

function avatar(uuid, name, size) {
  const wrap = h('span', { class: 'avatar', style: '--av:' + size + 'px' });
  const fallback = () => {
    const tile = h('span', {
      class: 'av-fallback',
      style: '--avh:' + hueOf(uuid || name || '?'),
      text: (name || '?').slice(0, 1),
    });
    wrap.replaceChildren(tile);
  };
  if (uuid && !api.demo) {
    const img = h('img', {
      src: 'https://crafthead.net/avatar/' + encodeURIComponent(uuid) + '/64',
      alt: '', loading: 'lazy', width: size, height: size,
    });
    img.addEventListener('error', fallback);
    wrap.append(img);
  } else {
    fallback();
  }
  return wrap;
}

function displayTitle(r) { return r.title || 'Untitled replay'; }

function thumbPlaceholder(r) {
  return h('div', { class: 'thumb-ph', style: '--ph:' + hueOf(r.id) }, icon('film'));
}

function thumbBox(r) {
  const box = h('div', { class: 'thumb' });
  const badge = h('span', { class: 'dur-badge', text: fmtDuration(r.durationMs) });
  const url = api.thumbUrl(r);
  if (url) {
    const img = h('img', { src: url, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => box.replaceChildren(thumbPlaceholder(r), badge));
    box.append(img, badge);
  } else {
    box.append(thumbPlaceholder(r), badge);
  }
  return box;
}

function chip(text, extraClass) {
  return h('span', { class: 'chip' + (extraClass ? ' ' + extraClass : ''), text });
}

function replayCard(r, opts) {
  const showUploader = !opts || opts.showUploader !== false;
  return h('a', { class: 'rcard', href: '#/replay/' + encodeURIComponent(r.id) },
    thumbBox(r),
    h('div', { class: 'rcard-body' },
      h('div', { class: 'rcard-title' + (r.title ? '' : ' untitled'), text: displayTitle(r) }),
      showUploader && h('div', { class: 'rcard-by' },
        avatar(r.uploaderUuid, r.uploaderName, 18),
        h('span', { text: r.uploaderName })),
      h('div', { class: 'rcard-meta' },
        r.hasVideo ? chip('▶ video', 'chip-video') : null,
        chip(fmtDate(r.recordedAt)),
        chip(fmtSize(r.sizeBytes)),
        r.mcVersion ? chip(r.mcVersion) : null,
        r.serverName ? chip(r.serverName, 'chip-server') : null)));
}

function playerCard(p) {
  return h('a', { class: 'pcard', href: '#/player/' + encodeURIComponent(p.uuid) },
    avatar(p.uuid, p.username, 44),
    h('span', {},
      h('span', { class: 'pcard-name', text: p.username }),
      h('span', { class: 'pcard-meta', text:
        p.replayCount + (p.replayCount === 1 ? ' replay' : ' replays') +
        ' · last upload ' + timeAgo(p.lastUploadAt) })));
}

function sectionHead(title, countText) {
  return h('div', { class: 'section-head' },
    h('h2', { text: title }),
    countText != null ? h('span', { class: 'count', text: countText }) : null);
}

function emptyNote(msg) {
  return h('div', { class: 'empty-note', text: msg });
}

function errorBox(err, canRetry) {
  return h('div', { class: 'error-box', role: 'alert' },
    icon('warn'),
    h('div', {},
      h('div', { class: 'error-title', text: err && err.status === 404 ? 'Not found' : 'Something went wrong' }),
      h('div', { class: 'error-msg', text: (err && err.message) || String(err) })),
    canRetry && h('button', { class: 'btn', type: 'button', onclick: () => route() }, 'Retry'));
}

function skeletonReplayCards(n) {
  return Array.from({ length: n }, () =>
    h('div', { class: 'rcard skel-card', 'aria-hidden': 'true' },
      h('div', { class: 'thumb skel' }),
      h('div', { class: 'rcard-body' },
        h('div', { class: 'skel skel-line w85' }),
        h('div', { class: 'skel skel-line w40' }))));
}

function skeletonPlayerCards(n) {
  return Array.from({ length: n }, () =>
    h('div', { class: 'pcard skel-card', 'aria-hidden': 'true' },
      h('span', { class: 'skel skel-av', style: '--av:44px' }),
      h('span', { style: 'flex:1' },
        h('div', { class: 'skel skel-line w60' }),
        h('div', { class: 'skel skel-line w40' }))));
}

let viewerScriptPromise = null;
function loadViewerScript() {
  if (window.RVViewer) return Promise.resolve();
  if (!viewerScriptPromise) {
    viewerScriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'viewer.js';
      s.onload = () => resolve();
      s.onerror = () => { viewerScriptPromise = null; reject(new Error('could not load viewer.js')); };
      document.head.append(s);
    });
  }
  return viewerScriptPromise;
}

function downloadButton(r) {
  const url = api.downloadUrl(r.id);
  if (url) {
    return h('a', { class: 'btn btn-primary', href: url },
      icon('download'), 'Download .mcpr');
  }
  // Demo mode: inert button, tooltip "demo".
  return h('button', {
    class: 'btn btn-primary', type: 'button', title: 'demo', 'aria-disabled': 'true',
    onclick: () => toast('Demo mode — there is no real file behind this button.'),
  }, icon('download'), 'Download .mcpr', h('span', { class: 'demo-tag', text: 'demo' }));
}

/* "How to watch" steps, reused by the detail page and the #/how-to-watch view. */
const REPLAY_DIR = '.minecraft/replay_recordings/';
function howToSteps() {
  const codeEl = h('code', { text: REPLAY_DIR });
  return h('ol', { class: 'steps' },
    h('li', {},
      h('h3', { text: 'Install Fabric and the Replay Mod' }),
      h('p', {},
        'A .mcpr file is not a video — it plays back inside Minecraft. Install ',
        h('a', { href: 'https://fabricmc.net/use/installer/', target: '_blank', rel: 'noopener noreferrer' }, 'Fabric'),
        ' for your Minecraft version, then grab the Replay Mod from ',
        h('a', { href: 'https://www.replaymod.com', target: '_blank', rel: 'noopener noreferrer' }, 'replaymod.com'),
        '.')),
    h('li', {},
      h('h3', { text: 'Download the .mcpr file' }),
      h('p', { text: 'Use the Download button on any replay page here.' })),
    h('li', {},
      h('h3', { text: 'Drop it into your replay folder' }),
      h('p', { text: 'Put the file in this folder inside your Minecraft directory:' }),
      h('div', { class: 'codeline' },
        codeEl,
        h('button', {
          class: 'btn', type: 'button', 'aria-label': 'Copy folder path',
          onclick: async () => toast(await copyText(REPLAY_DIR) ? 'Path copied.' : 'Copy failed — select it manually.'),
        }, icon('copy'), 'Copy'))),
    h('li', {},
      h('h3', { text: 'Open the Replay Viewer' }),
      h('p', { text: 'Launch Minecraft with Fabric, click "Replay Viewer" in the main menu, and pick the replay you downloaded.' })));
}

/* ════════════════════ Views ════════════════════ */

function setView(node, title) {
  document.title = title ? title + ' — ReplayVault' : 'ReplayVault';
  viewEl.replaceChildren(node);
  window.scrollTo(0, 0);
}

/* #/ — home */
async function homeView(signal) {
  const recentGrid = h('div', { class: 'rgrid' }, skeletonReplayCards(8));
  const heroInput = h('input', {
    type: 'search', placeholder: 'Player name…', 'aria-label': 'Search players',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
  });
  const heroForm = h('form', { class: 'hero-search', onsubmit: (e) => {
    e.preventDefault();
    const q = heroInput.value.trim();
    if (q.length < 2) { toast('Type at least 2 characters.'); return; }
    location.hash = '#/search/' + encodeURIComponent(q);
  } }, heroInput, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Search'));

  const page = h('div', {},
    h('section', { class: 'hero' },
      h('h1', {}, 'Press record in game.', h('br'), 'It’s ', h('em', { text: 'public' }), ' here seconds after you leave the server.'),
      h('p', { class: 'hero-blurb' },
        'ReplayVault archives Minecraft ', h('strong', { text: 'Replay Mod' }),
        ' recordings that players explicitly publish. Search a name, browse their replays, download the .mcpr and rewatch the fight from any angle.'),
      heroForm,
      h('p', { class: 'hero-hint' },
        'New here? ', h('a', { href: '#/how-to-watch' }, 'How replays are watched'), '.')),
    sectionHead('Recent uploads'),
    recentGrid);

  setView(page, null);

  try {
    const data = await api.getRecent(12, signal);
    if (signal.aborted) return;
    recentGrid.replaceChildren(
      ...(data.replays.length
        ? data.replays.map((r) => replayCard(r))
        : [emptyNote('Nothing here yet. Press record in game and be the first.')]));
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') return;
    recentGrid.replaceChildren(errorBox(err, true));
  }
}

/* #/search/<query> */
async function searchView(query, signal) {
  const grid = h('div', { class: 'pgrid' }, skeletonPlayerCards(4));
  setView(h('div', {},
    sectionHead('Search results', '“' + query + '”'),
    grid), 'Search “' + query + '”');

  if (query.trim().length < 2) {
    grid.replaceChildren(emptyNote('Type at least 2 characters to search.'));
    return;
  }
  try {
    const data = await api.searchPlayers(query.trim(), signal);
    if (signal.aborted) return;
    grid.replaceChildren(
      ...(data.players.length
        ? data.players.map(playerCard)
        : [emptyNote('No players match “' + query + '”. Names match by prefix — try fewer letters.')]));
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') return;
    grid.replaceChildren(errorBox(err, true));
  }
}

/* #/player/<uuid> */
async function playerView(uuid, signal) {
  const PAGE = 12;

  const headBox = h('div', { class: 'profile-head skel-card', 'aria-hidden': 'true' },
    h('span', { class: 'skel skel-av', style: '--av:88px' }),
    h('div', { style: 'flex:1;min-width:140px' },
      h('div', { class: 'skel skel-line thick w40' }),
      h('div', { class: 'skel skel-line w60' })));
  const statsBox = h('div', { class: 'stats' });
  const grid = h('div', { class: 'rgrid' }, skeletonReplayCards(6));
  const moreRow = h('div', { class: 'load-more-row' });
  const listCount = h('span', { class: 'count' });
  const listHead = h('div', { class: 'section-head' }, h('h2', { text: 'Replays' }), listCount);

  setView(h('div', {}, headBox, statsBox, listHead, grid, moreRow), 'Player');

  let player;
  try {
    player = await api.getPlayer(uuid, signal);
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') return;
    setView(errorBox(err, err.status !== 404), 'Player');
    return;
  }
  if (signal.aborted) return;

  document.title = player.username + ' — ReplayVault';
  headBox.replaceChildren(
    avatar(player.uuid, player.username, 88),
    h('div', {},
      h('h1', { text: player.username }),
      h('div', { class: 'profile-uuid', text: player.uuid })));
  headBox.classList.remove('skel-card');
  headBox.removeAttribute('aria-hidden');

  const stat = (v, k) => h('div', { class: 'stat' },
    h('div', { class: 'v', text: v }), h('div', { class: 'k', text: k }));
  statsBox.append(
    stat(String(player.replayCount), 'replays'),
    stat(fmtDurationWords(player.totalDurationMs), 'recorded'),
    stat(fmtDate(player.firstSeenAt), 'first seen'),
    stat(timeAgo(player.lastUploadAt), 'last upload'));

  let offset = 0;
  let total = 0;
  const moreBtn = h('button', { class: 'btn', type: 'button' }, 'Load more');
  moreBtn.addEventListener('click', () => loadPage(false));

  async function loadPage(first) {
    moreBtn.disabled = true;
    moreBtn.textContent = 'Loading…';
    try {
      const data = await api.getPlayerReplays(uuid, offset, PAGE, signal);
      if (signal.aborted) return;
      total = data.total;
      offset += data.replays.length;
      const cards = data.replays.map((r) => replayCard(r, { showUploader: false }));
      if (first) grid.replaceChildren(...(cards.length ? cards : [emptyNote('No replays uploaded yet.')]));
      else grid.append(...cards);
      listCount.textContent = offset + ' / ' + total;
      moreBtn.disabled = false;
      moreBtn.textContent = 'Load more (' + (total - offset) + ' left)';
      moreRow.replaceChildren(offset < total ? moreBtn : '');
    } catch (err) {
      if (signal.aborted || err.name === 'AbortError') return;
      if (first) grid.replaceChildren(errorBox(err, true));
      else {
        moreBtn.disabled = false;
        moreBtn.textContent = 'Load more';
        toast(err.message || 'Failed to load more replays.');
      }
    }
  }
  await loadPage(true);
}

/* #/replay/<id> */
async function replayView(id, signal) {
  setView(h('div', { class: 'detail-grid', 'aria-hidden': 'true' },
    h('div', { class: 'detail-media' }, h('div', { class: 'thumb skel' })),
    h('div', { class: 'detail-info' },
      h('div', { class: 'skel skel-line thick w85' }),
      h('div', { class: 'skel skel-line w40' }),
      h('div', { class: 'skel skel-line w60' }))), 'Replay');

  let r;
  try {
    r = await api.getReplay(id, signal);
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') return;
    setView(errorBox(err, err.status !== 404), 'Replay');
    return;
  }
  if (signal.aborted) return;

  const shareBtn = h('button', {
    class: 'btn', type: 'button',
    onclick: async () => toast(await copyText(location.href) ? 'Link copied.' : 'Copy failed.'),
  }, icon('link'), 'Copy share link');

  const meta = h('dl', { class: 'meta-grid' });
  const row = (k, vNode) => meta.append(
    h('dt', { text: k }),
    h('dd', {}, vNode));
  row('Recorded', fmtDateTime(r.recordedAt));
  row('Uploaded', fmtDateTime(r.uploadedAt) + ' (' + timeAgo(r.uploadedAt) + ')');
  row('Duration', fmtDuration(r.durationMs));
  row('Size', fmtSize(r.sizeBytes));
  if (r.serverName) row('Server', r.serverName);
  if (r.mcVersion) row('MC version', r.mcVersion);
  if (r.protocol != null) row('Protocol', String(r.protocol));
  if (r.sha256) row('SHA-256', r.sha256);

  const playerStrip = (r.players && r.players.length)
    ? h('div', {},
        sectionHead('Players in this replay', String(r.players.length)),
        h('div', { class: 'players-strip' },
          r.players.map((uuid) => h('a', {
            class: 'avatar-link', href: '#/player/' + encodeURIComponent(uuid), title: uuid,
          }, avatar(uuid, uuid, 32)))))
    : null;

  const viewerHost = h('div', { class: 'viewer-host' });
  const watchBtn = h('button', { class: 'btn btn-primary', type: 'button' }, icon('play') || '▶ ', 'Watch in browser');
  watchBtn.addEventListener('click', async () => {
    if (api.demo) { toast('Demo replays have no real file to play.'); return; }
    watchBtn.disabled = true;
    watchBtn.textContent = 'Loading viewer…';
    try {
      await loadViewerScript();
      window.RVViewer.mount(viewerHost, api.downloadUrl(r.id), r);
      watchBtn.remove();
      viewerHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      watchBtn.disabled = false;
      watchBtn.textContent = 'Watch in browser';
      toast('Viewer failed to load: ' + (err.message || err));
    }
  });

  const videoUrl = api.videoUrl(r);
  const media = videoUrl
    ? (() => {
        const v = h('video', {
          class: 'clip-video', controls: '', playsinline: '', preload: 'metadata',
          src: videoUrl,
        });
        const poster = api.thumbUrl(r);
        if (poster) v.setAttribute('poster', poster);
        return v;
      })()
    : thumbBox(r);

  const page = h('div', {},
    h('div', { class: 'detail-grid' },
      h('div', { class: 'detail-media' }, media),
      h('div', { class: 'detail-info' },
        h('h1', { class: r.title ? '' : 'untitled', text: displayTitle(r) }),
        h('div', { class: 'uploader-row' },
          avatar(r.uploaderUuid, r.uploaderName, 28),
          h('a', { href: '#/player/' + encodeURIComponent(r.uploaderUuid), text: r.uploaderName }),
          h('span', { class: 'when', text: 'uploaded ' + timeAgo(r.uploadedAt) })),
        h('div', { class: 'action-row' }, watchBtn, downloadButton(r), shareBtn),
        meta)),
    h('div', { class: 'viewer-note', text: 'The browser viewer is a top-down tactical playback of the recorded packets — positions, aim and attacks. For the full 3D POV, download the file and open it in the Replay Mod.' }),
    viewerHost,
    playerStrip,
    sectionHead('How do I watch this?'),
    h('div', { class: 'howto' },
      h('p', { class: 'howto-lead', text: 'A .mcpr file opens inside Minecraft with the Replay Mod — free camera, any angle, any speed.' }),
      howToSteps()));

  setView(page, displayTitle(r));
}

/* #/how-to-watch */
function howToView() {
  setView(h('div', { class: 'howto' },
    sectionHead('How to watch a replay'),
    h('p', { class: 'howto-lead' },
      'Replays on ReplayVault are ', h('code', { text: '.mcpr' }),
      ' files — full 3D recordings, not videos. You watch them inside Minecraft itself, with a free camera.'),
    howToSteps(),
    h('div', { class: 'howto-note' },
      'Tip: the Minecraft version of the replay is listed on every replay page. Playback works best when your game version matches the one the replay was recorded on.')),
    'How to watch');
}

function notFoundView() {
  setView(h('div', { class: 'notfound' },
    h('div', { class: 'big', text: '404' }),
    h('p', { text: 'That page does not exist.' }),
    h('a', { class: 'btn', href: '#/' }, 'Back to home')), 'Not found');
}

/* ════════════════════ Router ════════════════════ */

let routeCtrl = null;

function route() {
  if (routeCtrl) routeCtrl.abort();
  routeCtrl = new AbortController();
  const signal = routeCtrl.signal;
  closeDrop();

  const hash = location.hash.replace(/^#/, '') || '/';
  let m;
  if (hash === '/' || hash === '') { homeView(signal); return; }
  if ((m = hash.match(/^\/search\/(.+)$/))) { searchView(safeDecode(m[1]), signal); return; }
  if ((m = hash.match(/^\/player\/([^/]+)\/?$/))) { playerView(safeDecode(m[1]), signal); return; }
  if ((m = hash.match(/^\/replay\/([^/]+)\/?$/))) { replayView(safeDecode(m[1]), signal); return; }
  if (/^\/how-to-watch\/?$/.test(hash)) { howToView(); return; }
  notFoundView();
}

window.addEventListener('hashchange', route);

/* ════════════════════ Header search (debounced dropdown) ════════════════════ */

const searchInput = $('#searchInput');
const searchDrop = $('#searchDrop');
let debounceTimer = 0;
let searchCtrl = null;
let dropButtons = [];
let dropSel = -1;

function closeDrop() {
  // Cancel pending work too, or a late debounce/response reopens the dropdown after navigation.
  clearTimeout(debounceTimer);
  if (searchCtrl) { searchCtrl.abort(); searchCtrl = null; }
  searchDrop.hidden = true;
  searchDrop.replaceChildren();
  searchInput.setAttribute('aria-expanded', 'false');
  searchInput.removeAttribute('aria-activedescendant');
  dropButtons = [];
  dropSel = -1;
}

function openDrop(nodes) {
  searchDrop.replaceChildren(...nodes);
  searchDrop.hidden = false;
  searchInput.setAttribute('aria-expanded', 'true');
  searchInput.removeAttribute('aria-activedescendant');
  dropButtons = [...searchDrop.querySelectorAll('.drop-item')];
  dropButtons.forEach((b, i) => { b.id = 'drop-opt-' + i; });
  dropSel = -1;
}

function renderDrop(players, query) {
  const nodes = players.slice(0, 8).map((p) =>
    h('button', {
      class: 'drop-item', type: 'button', role: 'option',
      onclick: () => {
        closeDrop();
        location.hash = '#/player/' + encodeURIComponent(p.uuid);
      },
    },
      avatar(p.uuid, p.username, 26),
      h('span', { class: 'drop-name', text: p.username }),
      h('span', { class: 'drop-meta', text: p.replayCount + (p.replayCount === 1 ? ' replay' : ' replays') })));

  if (!players.length) {
    nodes.push(h('div', { class: 'drop-note', role: 'option', 'aria-disabled': 'true', text: 'No players match “' + query + '”.' }));
  } else {
    nodes.push(h('button', {
      class: 'drop-item drop-all', type: 'button', role: 'option',
      onclick: () => {
        closeDrop();
        location.hash = '#/search/' + encodeURIComponent(query);
      },
    }, 'See all results →'));
  }
  openDrop(nodes);
}

async function runHeaderSearch(q) {
  if (searchCtrl) searchCtrl.abort();
  searchCtrl = new AbortController();
  try {
    const data = await api.searchPlayers(q, searchCtrl.signal);
    if (searchInput.value.trim() !== q) return; // stale response
    renderDrop(data.players, q);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    openDrop([h('div', { class: 'drop-note', role: 'option', 'aria-disabled': 'true', text: err.message || 'Search failed.' })]);
  }
}

searchInput.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  const q = searchInput.value.trim();
  if (q.length < 2) { closeDrop(); return; }
  debounceTimer = setTimeout(() => runHeaderSearch(q), 250);
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeDrop(); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!dropButtons.length) return;
    e.preventDefault();
    dropSel = e.key === 'ArrowDown'
      ? (dropSel + 1) % dropButtons.length
      : (dropSel - 1 + dropButtons.length) % dropButtons.length;
    dropButtons.forEach((b, i) => {
      b.classList.toggle('sel', i === dropSel);
      b.setAttribute('aria-selected', i === dropSel ? 'true' : 'false');
    });
    searchInput.setAttribute('aria-activedescendant', dropButtons[dropSel].id);
    dropButtons[dropSel].scrollIntoView({ block: 'nearest' });
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (dropSel >= 0 && dropButtons[dropSel]) { dropButtons[dropSel].click(); return; }
    const q = searchInput.value.trim();
    if (q.length >= 2) {
      closeDrop();
      location.hash = '#/search/' + encodeURIComponent(q);
    }
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#headSearch')) closeDrop();
});

/* ════════════════════ Demo banner + footer wiring ════════════════════ */

(function initChrome() {
  const banner = $('#demoBanner');
  const dismissed = (() => {
    try { return sessionStorage.getItem('rv-demo-dismissed') === '1'; } catch { return false; }
  })();
  if (api.demo && !dismissed) {
    banner.hidden = false;
    $('#demoBannerClose').addEventListener('click', () => {
      banner.hidden = true;
      try { sessionStorage.setItem('rv-demo-dismissed', '1'); } catch { /* ignore */ }
    });
  }

  const modLink = $('#modLink');
  const modUrl = String(CFG.MOD_DOWNLOAD_URL || '').trim();
  if (modUrl) {
    modLink.href = modUrl;
    modLink.target = '_blank';
    modLink.rel = 'noopener noreferrer';
  } else {
    modLink.addEventListener('click', (e) => {
      e.preventDefault();
      toast('Mod release link is not published yet — set MOD_DOWNLOAD_URL in config.js.');
    });
  }
})();

/* ════════════════════ Boot ════════════════════ */

route();

})();
