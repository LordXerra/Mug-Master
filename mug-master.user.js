// ==UserScript==
// @name         Mug Master
// @namespace    https://lordxerra.github.io/Mug-Master/
// @version      0.20
// @description  Mug target panel on Torn profiles (status, last online, level, life, net worth, bazaar, job, mug history), mug info beside each Russian Roulette game, and a poker table panel that tracks who leaves with chips.
// @author       Xerra
// @match        https://www.torn.com/profiles.php*
// @match        https://www.torn.com/page.php*
// @match        https://www.torn.com/loader.php*
// @match        https://lordxerra.github.io/Mug-Master/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      api.torn.com
// @connect      ffscouter.com
// @run-at       document-idle
// @updateURL    https://lordxerra.github.io/Mug-Master/mug-master.user.js
// @downloadURL  https://lordxerra.github.io/Mug-Master/mug-master.user.js
// ==/UserScript==

/* The script only reads the Torn API with your own key and shows the results.
 * It never clicks, attacks or acts for you. */
(function () {
  'use strict';

  const VERSION = '0.20';
  const API = 'https://api.torn.com/v2';
  const PROFILE_CACHE_SECS = 60;        // re-use a player's lookup for a minute
  const SYNC_EVERY_SECS = 60;           // check for new attacks at most once a minute (↻ checks straight away)
  const BACKFILL_PAGES_PER_VISIT = 10;  // older history is fetched a little at a time
  const AMOUNTS_PER_VISIT = 5;          // mug amounts looked up per profile view

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const now = () => Math.floor(Date.now() / 1000);

  /* ---------------- storage ----------------
   * mm_mugs: { attackId: [endedTs, 'o'|'i', otherPlayerId, amount|null, logCode] }
   *   'o' = you mugged them, 'i' = they mugged you. Amount null = not read yet. */
  const store = {
    get: (k, d) => GM_getValue(k, d),
    set: (k, v) => GM_setValue(k, v),
  };

  /* ---------------- formatting ---------------- */
  const money = n => '$' + Math.round(n).toLocaleString('en-GB');
  function compact(n) {
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'b';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'm';
    if (n >= 1e4) return '$' + (n / 1e3).toFixed(1) + 'k';
    return money(n);
  }
  function ago(ts) {
    const s = Math.max(0, now() - ts);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 86400 * 60) return Math.floor(s / 86400) + 'd ago';
    return Math.floor(s / 86400 / 30) + 'mo ago';
  }
  function countdown(until) {
    let s = Math.max(0, until - now());
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    return (h ? h + 'h ' : '') + String(m).padStart(h ? 2 : 1, '0') + 'm ' + String(s).padStart(2, '0') + 's';
  }
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------------- API (throttled) ---------------- */
  let lastCall = 0;
  let queue = Promise.resolve();
  function api(path, params) {
    const run = async () => {
      const gap = Math.ceil(60000 / store.get('mm_rate', 60));
      const wait = lastCall + gap - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastCall = Date.now();
      const key = store.get('mm_key', '');
      if (!key) throw Object.assign(new Error('No API key set'), { code: 2 });
      const url = new URL(API + path);
      Object.entries(params || {}).forEach(([k, v]) => { if (v !== undefined && v !== null) url.searchParams.set(k, v); });
      url.searchParams.set('comment', 'MugMaster');
      url.searchParams.set('key', key);
      const res = await fetch(url.toString());
      const data = await res.json();
      if (data && data.error) throw Object.assign(new Error(data.error.error), { code: data.error.code });
      return data;
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  /* ---------------- mug history sync ---------------- */
  function recordFrom(a, meId) {
    if (a.result !== 'Mugged') return null;
    if (a.attacker && a.attacker.id === meId) return [a.ended, 'o', a.defender ? a.defender.id : null, null, a.code];
    if (a.defender && a.defender.id === meId) return [a.ended, 'i', a.attacker ? a.attacker.id : null, null, a.code];
    return null;
  }

  async function ensureMe() {
    let me = store.get('mm_me', null);
    if (!me) {
      const d = await api('/user/basic');
      me = { id: d.profile.id, name: d.profile.name };
      store.set('mm_me', me);
    }
    return me;
  }

  /* New attacks since the last check, then a few pages of older history if it isn't all here yet. */
  async function syncAttacks(force) {
    const state = store.get('mm_sync', { last: 0, oldest: null, newest: 0, complete: false });
    if (!force && now() - state.last < SYNC_EVERY_SECS) return false;
    const me = await ensureMe();
    const mugs = store.get('mm_mugs', {});
    const seenAny = new Set(store.get('mm_seen', []));   // attack ids already processed (non-mugs too)
    let changed = false;
    // newest attack time already covered, from either our own sync or the page bridge
    const newestKnown = Math.max(state.newest || 0, ...Object.values(mugs).map(r => r[0]), 0);
    let newestSeen = newestKnown;

    const walk = async (to, stopOnKnown, maxPages) => {
      let pages = 0, oldest = null;
      while (pages < maxPages) {
        const d = await api('/user/attacks', { limit: 100, sort: 'DESC', to, timestamp: now() });
        const rows = d.attacks || [];
        pages++;
        if (!rows.length) return { done: true, oldest };
        let fresh = 0, hitKnown = false;
        for (const a of rows) {
          newestSeen = Math.max(newestSeen, a.ended);
          if (seenAny.has(a.id) || mugs[a.id]) { hitKnown = true; continue; }
          seenAny.add(a.id); fresh++;
          const r = recordFrom(a, me.id);
          if (r) { mugs[a.id] = r; changed = true; }
        }
        const t = Math.min(...rows.map(a => Math.min(a.started, a.ended)));
        oldest = oldest === null ? t : Math.min(oldest, t);
        if (stopOnKnown && (hitKnown || t <= newestKnown)) return { done: false, oldest };
        to = (!fresh || (to !== undefined && t >= to)) ? Math.min(t, to ?? t) - 1 : t;
      }
      return { done: false, oldest, to };
    };

    // 1. newest attacks down to ones already known
    const hasHistory = Object.keys(mugs).length > 0 || state.oldest !== null;
    const top = await walk(undefined, hasHistory, hasHistory ? 50 : BACKFILL_PAGES_PER_VISIT);
    if (!hasHistory && top.oldest !== null) state.oldest = top.oldest;
    if (!hasHistory && top.done) state.complete = true;

    // 2. a slice of older history
    if (!state.complete && hasHistory && state.oldest !== null) {
      const back = await walk(state.oldest, false, BACKFILL_PAGES_PER_VISIT);
      if (back.oldest !== null) state.oldest = Math.min(state.oldest, back.oldest);
      if (back.done) state.complete = true;
    }

    state.last = now();
    state.newest = newestSeen;
    store.set('mm_sync', state);
    store.set('mm_mugs', mugs);
    // keep the processed-id list bounded: ids older than the stored history don't matter
    store.set('mm_seen', [...seenAny].slice(-5000));
    return changed;
  }

  function parseMugAmount(d) {
    for (const e of (d.attacklog && d.attacklog.log) || []) {
      const text = (e.text || '').replace(/<[^>]*>/g, '');
      if (e.action === 'mug' || /mugged/i.test(text)) {
        const m = text.match(/\$\s?([\d,]+)/);
        return m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
      }
    }
    return -1;   // log readable but no mug line: mark so we don't keep retrying
  }

  /* Read the amounts of this player's newest un-read mugs. */
  async function fillAmounts(playerId) {
    const mugs = store.get('mm_mugs', {});
    const todo = Object.entries(mugs)
      .filter(([, r]) => r[2] === playerId && r[3] === null)
      .sort((a, b) => b[1][0] - a[1][0])
      .slice(0, AMOUNTS_PER_VISIT);
    for (const [id, r] of todo) {
      try { r[3] = parseMugAmount(await api('/torn/attacklog', { log: r[4], sort: 'DESC' })); }
      catch (e) {
        // key problems, rate limits, outages and dropped connections: try again on a later visit
        if (e.code === undefined || [0, 2, 5, 8, 9, 14, 17, 24].includes(e.code)) break;
        r[3] = -1;
      }
      const latest = store.get('mm_mugs', {});    // re-read so other tabs' changes aren't lost
      if (latest[id]) { latest[id][3] = r[3]; store.set('mm_mugs', latest); }
    }
    return todo.length;
  }

  function historyWith(playerId) {
    const mugs = store.get('mm_mugs', {});
    const out = { n: 0, total: 0, best: 0, last: 0, unread: 0 };
    const inn = { n: 0, total: 0, best: 0, last: 0, unread: 0 };
    for (const r of Object.values(mugs)) {
      if (r[2] !== playerId) continue;
      const g = r[1] === 'o' ? out : inn;
      g.n++;
      g.last = Math.max(g.last, r[0]);
      if (r[3] === null || r[3] < 0) g.unread++;
      else { g.total += r[3]; g.best = Math.max(g.best, r[3]); }
    }
    return { out, inn };
  }

  /* ---------------- player lookup ---------------- */
  async function lookup(id, force) {
    const cache = store.get('mm_pcache', {});
    const c = cache[id];
    if (!force && c && now() - c.t < PROFILE_CACHE_SECS) return c.d;
    let d;
    try {
      d = await api('/user', { id, selections: 'profile,job,icons', timestamp: now() });
    } catch (e) {
      if (e.code === 2 || e.code === 5) throw e;
      // fall back to separate calls if the combined one is refused
      const [p, j, i] = await Promise.all([api(`/user/${id}/profile`), api(`/user/${id}/job`), api(`/user/${id}/icons`)]);
      d = Object.assign({}, p, j, i);
    }
    d.networth = await networth(id, force);
    // keep the cache small: newest 50 players
    cache[id] = { t: now(), d };
    const keys = Object.keys(cache).sort((a, b) => cache[b].t - cache[a].t);
    keys.slice(50).forEach(k => delete cache[k]);
    store.set('mm_pcache', cache);
    return d;
  }

  /* Last known net worth (public stat; Torn refreshes it only now and then, so cache it for 6 hours). */
  async function networth(id, force) {
    const cache = store.get('mm_nwcache', {});
    const c = cache[id];
    if (!force && c && now() - c.t < 6 * 3600) return c.v;
    let v = null;
    try {
      const d = await api(`/user/${id}/personalstats`, { stat: 'networth' });
      const ps = d.personalstats;
      const hit = Array.isArray(ps) ? ps.find(x => x.name === 'networth')
        : (ps && ps.networth && { value: ps.networth.total !== undefined ? ps.networth.total : ps.networth, timestamp: null });
      if (hit && typeof hit.value === 'number') v = { value: hit.value, ts: hit.timestamp || null };
    } catch (e) { if (e.code === 2 || e.code === 5) throw e; }
    cache[id] = { t: now(), v };
    const keys = Object.keys(cache).sort((a, b) => cache[b].t - cache[a].t);
    keys.slice(200).forEach(k => delete cache[k]);
    store.set('mm_nwcache', cache);
    return v;
  }

  /* ---------------- panel ---------------- */
  const CSS = `
  #mm-panel { background:#1c1f23; color:#e4e6e9; border:1px solid #333a42; border-left:3px solid #6fbf4a; border-radius:6px;
    margin:0 0 10px; padding:7px 10px; font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
  #mm-panel.mm-float { position:fixed; right:16px; bottom:16px; width:340px; z-index:99999; box-shadow:0 6px 24px rgba(0,0,0,.5); }
  #mm-panel .mm-head { display:flex; align-items:center; gap:8px; margin-bottom:5px; }
  #mm-panel .mm-logo { width:16px; height:16px; border-radius:50%; background:#6fbf4a; color:#0d1a07; font-weight:800;
    display:grid; place-items:center; font-size:10px; }
  #mm-panel .mm-title { font-weight:700; }
  #mm-panel .mm-sub { color:#8b929b; font-size:11px; }
  #mm-panel .mm-btns { margin-left:auto; display:flex; gap:6px; }
  #mm-panel button, #mm-panel a.mm-btn { background:#2a2f35; color:#e4e6e9; border:1px solid #3a414a; border-radius:4px;
    padding:2px 8px; font:inherit; font-size:11px; cursor:pointer; text-decoration:none; }
  #mm-panel a.mm-btn.mm-attack { background:#6fbf4a; color:#0d1a07; border-color:#6fbf4a; font-weight:700; }
  #mm-panel .mm-grid { display:grid; grid-template-columns:repeat(6,auto) 1fr; gap:4px 18px; }
  #mm-panel .mm-bar { height:3px; background:#2e333a; border-radius:2px; margin-top:2px; overflow:hidden; }
  #mm-panel .mm-bar i { display:block; height:100%; }
  @media (max-width:700px) { #mm-panel .mm-grid { grid-template-columns:repeat(2,1fr); } }
  #mm-panel .mm-cell .mm-l { color:#8b929b; font-size:10px; text-transform:uppercase; letter-spacing:.4px; }
  #mm-panel .mm-cell .mm-v { font-weight:600; }
  #mm-panel .mm-good { color:#6fbf4a; } #mm-panel .mm-bad { color:#e0574f; } #mm-panel .mm-warn { color:#e0a94f; }
  #mm-panel .mm-dim { color:#8b929b; font-weight:400; }
  #mm-panel .mm-hist { margin-top:5px; padding-top:5px; border-top:1px solid #2e333a; display:grid; gap:2px; }
  #mm-toggle { position:fixed; right:0; top:340px; z-index:99998; background:#6fbf4a; color:#fff; border:none;
    border-radius:6px 0 0 6px; padding:6px 7px 6px 9px; font:800 15px/1 Arial,sans-serif; cursor:pointer;
    box-shadow:-2px 2px 6px rgba(0,0,0,.4); text-shadow:0 1px 1px rgba(0,0,0,.35); }
  #mm-toggle.mm-off { background:#3a414a; color:#c9ced4; }
  #mm-panel .mm-msg { color:#8b929b; }
  #mm-panel .mm-err { color:#e0574f; }
  `;

  function addCss() {
    if (document.getElementById('mm-css')) return;
    const s = document.createElement('style');
    s.id = 'mm-css'; s.textContent = CSS;
    document.head.appendChild(s);
  }

  function waitFor(selectors, ms) {
    return new Promise(resolve => {
      const find = () => selectors.map(s => document.querySelector(s)).find(Boolean);
      const hit = find();
      if (hit) return resolve(hit);
      const obs = new MutationObserver(() => { const h = find(); if (h) { obs.disconnect(); resolve(h); } });
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); resolve(null); }, ms);
    });
  }

  async function mountPanel() {
    addCss();
    let panel = document.getElementById('mm-panel');
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = 'mm-panel';
    const anchor = await waitFor(['.profile-wrapper', '#profileroot', '.content-wrapper .content-title'], 8000);
    if (anchor && anchor.parentNode) {
      if (anchor.matches('.content-title')) anchor.after(panel);
      else anchor.parentNode.insertBefore(panel, anchor);
    } else {
      panel.classList.add('mm-float');
      document.body.appendChild(panel);
    }
    return panel;
  }

  function stars(n) {
    // Torn company ratings run 0-10 stars
    return `<span class="mm-warn">${'★'.repeat(Math.max(0, Math.min(10, n)))}</span><span class="mm-dim">${'★'.repeat(Math.max(0, 10 - n))}</span>`;
  }

  /* Life below full can mean they've just been attacked (and maybe already mugged). */
  function lifeCell(life) {
    if (!life || !life.maximum) return '';
    const pct = Math.round(life.current / life.maximum * 100);
    const cls = pct >= 100 ? 'mm-good' : pct >= 50 ? 'mm-warn' : 'mm-bad';
    const colour = pct >= 100 ? '#6fbf4a' : pct >= 50 ? '#e0a94f' : '#e0574f';
    const tip = pct >= 100 ? 'Full life' : 'Below full life: they may have been attacked recently';
    return `<div class="mm-cell" title="${tip}"><div class="mm-l">Life</div>
      <div class="mm-v ${cls}">${life.current.toLocaleString('en-GB')}<span class="mm-dim"> / ${life.maximum.toLocaleString('en-GB')}</span>
        ${pct >= 100 ? '' : `<span class="mm-dim">(${pct}%)</span>`}</div>
      <div class="mm-bar"><i style="width:${Math.min(100, pct)}%;background:${colour}"></i></div></div>`;
  }

  /* Negative or tiny net worth usually means little cash worth taking. */
  function networthCell(nw) {
    if (!nw) return `<div class="mm-cell"><div class="mm-l">Net worth</div><div class="mm-v mm-dim">?</div></div>`;
    const v = nw.value;
    const cls = v < 0 ? 'mm-bad' : v < 10e6 ? 'mm-warn' : '';
    const txt = (v < 0 ? '−' : '') + compact(Math.abs(v));
    const age = nw.ts ? ago(nw.ts) : '';
    return `<div class="mm-cell" title="Last known net worth${age ? ', updated ' + age : ''}. Torn only refreshes this now and then.">
      <div class="mm-l">Net worth</div><div class="mm-v ${cls}">${txt}${age ? ` <span class="mm-dim">${age}</span>` : ''}</div></div>`;
  }

  let ticker = null;

  function render(panel, id, d, note) {
    const p = d.profile || {};
    const job = d.job;
    const icons = d.icons || [];
    const bazaarIcon = icons.find(i => /bazaar/i.test(i.title || ''));
    const domBazaar = !!document.querySelector('[class*="profile"] [title*="Bazaar" i], [class*="profile"] [aria-label*="Bazaar" i]');
    const bazaarOpen = !!bazaarIcon || domBazaar;

    const st = p.status || {};
    const stateCls = st.state === 'Okay' ? 'mm-good' : (st.state === 'Hospital' || st.state === 'Jail' || st.state === 'Federal') ? 'mm-bad' : 'mm-warn';
    const stateTxt = (st.state === 'Hospital' || st.state === 'Jail') && st.until
      ? `${esc(st.state)} <span class="mm-dim" data-until="${st.until}">${countdown(st.until)}</span>`
      : esc(st.description || st.state || '?');

    const la = p.last_action || {};
    const laCls = la.status === 'Online' ? 'mm-good' : la.status === 'Idle' ? 'mm-warn' : 'mm-dim';

    let jobTxt = '<span class="mm-dim">None</span>';
    if (job && job.type === 'company') {
      jobTxt = `${esc(job.name)} ${stars(job.rating)} <span class="mm-dim">${esc(job.position)} · ${job.days_in_company}d</span>`;
    } else if (job && job.type === 'job') {
      jobTxt = `${esc(job.name)} <span class="mm-dim">· ${esc(job.position)}</span>`;
    }

    const h = historyWith(id);
    const line = (g, verb, cls) => g.n
      ? `<div>${verb} <b>${g.n}×</b> · total <b class="${cls}">${compact(g.total)}</b> · best ${compact(g.best)} · last ${ago(g.last)}` +
        (g.unread ? ` <span class="mm-dim">(${g.unread} amount${g.unread === 1 ? '' : 's'} not read)</span>` : '') + `</div>`
      : '';
    const hist = line(h.out, 'You mugged them', 'mm-good') + line(h.inn, '<span class="mm-bad">They mugged you</span>', 'mm-bad')
      || `<div class="mm-msg">No mugs either way in your stored history.</div>`;

    panel.innerHTML = `
      <div class="mm-head">
        <span class="mm-logo">$</span>
        <div class="mm-title">Mug Master <span class="mm-sub">V${VERSION}${note ? ' · ' + esc(note) : ''}</span></div>
        <div class="mm-btns">
          <a class="mm-btn mm-attack" href="https://www.torn.com/page.php?sid=attack&user2ID=${id}">Attack</a>
          <button data-mm="refresh" title="Look this player up again">↻</button>
          <button data-mm="settings" title="API key and speed">⚙</button>
        </div>
      </div>
      <div class="mm-grid">
        <div class="mm-cell"><div class="mm-l">Status</div><div class="mm-v ${stateCls}">${stateTxt}</div></div>
        <div class="mm-cell"><div class="mm-l">Last online</div><div class="mm-v ${laCls}">${esc(la.status || '?')} <span class="mm-dim">${esc(la.relative || '')}</span></div></div>
        <div class="mm-cell"><div class="mm-l">Level</div><div class="mm-v">${p.level ?? '?'}</div></div>
        ${lifeCell(p.life)}
        ${networthCell(d.networth)}
        <div class="mm-cell"><div class="mm-l">Bazaar</div><div class="mm-v ${bazaarOpen ? 'mm-good' : 'mm-dim'}">${bazaarOpen ? 'Open' : 'Closed'}</div></div>
        <div class="mm-cell"><div class="mm-l">Job</div><div class="mm-v">${jobTxt}</div></div>
      </div>
      <div class="mm-hist">${hist}</div>`;

    clearInterval(ticker);
    ticker = setInterval(() => {
      panel.querySelectorAll('[data-until]').forEach(el => { el.textContent = countdown(+el.dataset.until); });
    }, 1000);
  }

  function message(panel, html, isErr) {
    addCss();
    panel.innerHTML = `<div class="mm-head"><span class="mm-logo">$</span><div class="mm-title">Mug Master</div>
      <div class="mm-btns"><button data-mm="settings" title="API key and speed">⚙</button></div></div>
      <div class="${isErr ? 'mm-err' : 'mm-msg'}">${html}</div>`;
  }

  function askKey() {
    const cur = store.get('mm_key', '');
    const k = prompt('Mug Master: paste your Torn API key (Limited access or higher).\nIt is stored only in Tampermonkey and only sent to api.torn.com.', cur);
    if (k === null) return false;
    const key = k.trim();
    if (key && !/^[A-Za-z0-9]{16}$/.test(key)) { alert('A Torn API key is 16 letters and numbers.'); return false; }
    store.set('mm_key', key);
    store.set('mm_me', null);
    return true;
  }

  function askRate() {
    const r = prompt('Mug Master: most API calls per minute this script may use (10-90).\nTorn allows 100 a minute across all your tools.', store.get('mm_rate', 60));
    if (r === null) return;
    const n = Math.max(10, Math.min(90, parseInt(r, 10) || 60));
    store.set('mm_rate', n);
  }

  /* ---------------- profile page ---------------- */
  async function profilePage() {
    const id = parseInt(new URLSearchParams(location.search).get('XID'), 10);
    if (!id) return;
    const me = store.get('mm_me', null);
    if (me && me.id === id) return;              // no point on your own profile
    const panel = await mountPanel();
    let loaded = false;

    const show = async (force) => {
      if (!store.get('mm_key', '')) {
        message(panel, 'Click ⚙ to add your Torn API key. If you use the Mug Master page, opening it once copies your key and mug history across automatically.');
        return;
      }
      try {
        const d = await lookup(id, force);
        render(panel, id, d, 'checking history…');
        // background: new attacks, then this player's missing amounts
        let note = '';
        try {
          await syncAttacks(force);
          await fillAmounts(id);
        } catch (e) { note = 'history: ' + e.message; }
        render(panel, id, d, note);
      } catch (e) {
        message(panel, e.code === 2 ? 'Your API key was rejected. Click ⚙ to change it.'
          : e.code === 5 ? 'Too many API calls right now. Try ↻ in a moment.'
          : 'Lookup failed: ' + esc(e.message), true);
      }
    };

    // MM tab on the right edge (below the FF Scouter tab) shows / hides the panel.
    const tab = document.createElement('button');
    tab.id = 'mm-toggle';
    tab.textContent = 'MM';
    document.body.appendChild(tab);
    const apply = () => {
      const on = store.get('mm_shown', true);
      panel.style.display = on ? '' : 'none';
      tab.classList.toggle('mm-off', !on);
      tab.title = on ? 'Hide Mug Master' : 'Show Mug Master';
      if (on && !loaded) { loaded = true; show(false); }   // no API calls while hidden
    };
    tab.addEventListener('click', () => { store.set('mm_shown', !store.get('mm_shown', true)); apply(); });

    panel.addEventListener('click', e => {
      const b = e.target.closest('[data-mm]'); if (!b) return;
      if (b.dataset.mm === 'refresh') show(true);
      if (b.dataset.mm === 'settings') {
        if (askKey()) show(true);
      }
    });
    apply();
  }

  /* ---------------- FF Scouter ----------------
   * Fair fight estimates for many players in one call, cached an hour.
   * Uses the FF Scouter key from the Mug Master page if set, otherwise your main key. */
  async function ffFor(ids) {
    const cache = store.get('mm_ffcache', {});
    const todo = ids.filter(id => !cache[id] || now() - cache[id].t > 3600);
    if (todo.length) {
      const key = store.get('mm_ffkey', '') || store.get('mm_key', '');
      try {
        const res = await fetch(`https://ffscouter.com/api/v1/get-stats?key=${encodeURIComponent(key)}&targets=${todo.slice(0, 205).join(',')}`);
        const data = await res.json();
        const got = {};
        if (Array.isArray(data)) data.forEach(r => { got[r.player_id] = r; });
        todo.forEach(id => { cache[id] = { t: now(), f: got[id] && got[id].fair_fight != null ? { ff: got[id].fair_fight, bs: got[id].bs_estimate_human } : null }; });
        const keys = Object.keys(cache).sort((a, b) => cache[b].t - cache[a].t);
        keys.slice(500).forEach(k => delete cache[k]);
        store.set('mm_ffcache', cache);
      } catch (e) { /* FF is a nice-to-have: carry on without it */ }
    }
    const out = {};
    ids.forEach(id => { out[id] = cache[id] ? cache[id].f : null; });
    return out;
  }

  /* ---------------- Russian Roulette lobby ----------------
   * Adds a line under each waiting game: FF, level, status, last online,
   * life, net worth and your mug history with whoever started it. */
  const RR_CSS = `
  .mm-rr { display:flex; flex-wrap:wrap; align-items:center; gap:3px 10px; margin:2px 0 6px; line-height:1.35;
    font:12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; color:#c9ced4; }
  .mm-rr .mm-ff { font-weight:800; padding:0 5px; border-radius:3px; color:#111; }
  .mm-rr .mm-ff.e { background:#6fbf4a; } .mm-rr .mm-ff.m { background:#e0a94f; } .mm-rr .mm-ff.h { background:#e0574f; }
  .mm-rr .mm-ff.n { background:#4a5058; color:#c9ced4; }
  .mm-rr .mm-good { color:#6fbf4a; } .mm-rr .mm-bad { color:#e0574f; } .mm-rr .mm-warn { color:#e0a94f; } .mm-rr .mm-dim { color:#8b929b; }
  .mm-rr b { color:#e4e6e9; }
  .mm-rr-big { box-shadow: inset 3px 0 0 #6fbf4a; }
  `;

  /* The lobby row for a profile link: the nearest ancestor holding a game status and a bet. */
  const RR_STATE = /waiting for an opponent|in progress|playing/i;
  function rrRowOf(a) {
    for (let el = a.parentElement, i = 0; el && el !== document.body && i < 8; el = el.parentElement, i++) {
      if (el.querySelectorAll('a[href*="profiles.php?XID="]').length > 1) return null;
      if (/\$\s?\d/.test(el.textContent) && RR_STATE.test(el.textContent)) return el;
    }
    return null;
  }
  function rrBet(row) {
    const m = row.textContent.match(/\$\s?([\d,]+)/);
    return m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
  }
  /* Where the info line goes: the status cell ("Waiting for an opponent…") if it can be found, otherwise under the name. */
  function rrSpot(row, a) {
    const cells = [...row.querySelectorAll('*')].filter(el =>
      /waiting|opponent|in progress|playing/i.test(el.textContent) && ![...el.children].some(c => /waiting|opponent|in progress|playing/i.test(c.textContent)));
    return cells[0] || a.parentElement;
  }

  function rrLine(id, d, ff, bet) {
    const p = d.profile || {};
    const st = p.status || {};
    const parts = [];
    if (ff) {
      const c = ff.ff <= 2 ? 'e' : ff.ff <= 3.5 ? 'm' : 'h';
      parts.push(`<span class="mm-ff ${c}" title="FF Scouter fair fight${ff.bs ? ' · est. stats ' + esc(ff.bs) : ''}">FF ${ff.ff.toFixed(2)}</span>`);
    } else parts.push(`<span class="mm-ff n" title="No FF Scouter estimate">FF ?</span>`);
    parts.push(`Lv <b>${p.level ?? '?'}</b>`);
    if (st.state === 'Okay') parts.push('<span class="mm-good">Okay</span>');
    else if ((st.state === 'Hospital' || st.state === 'Jail') && st.until) parts.push(`<span class="mm-bad">${esc(st.state)} <span data-until="${st.until}">${countdown(st.until)}</span></span>`);
    else parts.push(`<span class="mm-warn" title="${esc(st.description || '')}">${esc(st.state || '?')}</span>`);
    const la = p.last_action || {};
    parts.push(`<span class="${la.status === 'Online' ? 'mm-good' : la.status === 'Idle' ? 'mm-warn' : 'mm-dim'}">${esc(la.status || '?')}</span>`);
    if (p.life && p.life.maximum) {
      const pct = Math.round(p.life.current / p.life.maximum * 100);
      parts.push(`<span class="${pct >= 100 ? 'mm-good' : pct >= 50 ? 'mm-warn' : 'mm-bad'}" title="Life ${p.life.current.toLocaleString('en-GB')} / ${p.life.maximum.toLocaleString('en-GB')}">Life ${pct}%</span>`);
    }
    if (d.networth) {
      const v = d.networth.value;
      parts.push(`<span class="${v < 0 ? 'mm-bad' : v < 10e6 ? 'mm-warn' : 'mm-dim'}" title="Last known net worth">NW ${v < 0 ? '−' : ''}${compact(Math.abs(v))}</span>`);
    }
    const h = historyWith(id);
    if (h.out.n) parts.push(`<span class="mm-good" title="You mugged them ${h.out.n}×, best ${compact(h.out.best)}, last ${ago(h.out.last)}">Mugged ${h.out.n}× · ${compact(h.out.total)}</span>`);
    if (h.inn.n) parts.push(`<span class="mm-bad" title="They mugged you ${h.inn.n}×">Mugged you ${h.inn.n}×</span>`);
    if (bet && d.networth && d.networth.value > 0 && bet >= d.networth.value * 0.5)
      parts.push(`<span class="mm-warn" title="This bet is at least half their last known net worth">big bet for them</span>`);
    return parts.join('');
  }

  async function rouletteLobby() {
    if (!document.getElementById('mm-rr-css')) {
      const s = document.createElement('style'); s.id = 'mm-rr-css'; s.textContent = RR_CSS; document.head.appendChild(s);
    }
    const shown = () => store.get('mm_rr_shown', true);
    const busy = new Set();
    let running = false, again = false;

    const scan = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        if (!shown() || !store.get('mm_key', '')) return;
        const me = store.get('mm_me', null);
        const games = [];
        for (const a of document.querySelectorAll('a[href*="profiles.php?XID="]')) {
          // (Torn wraps the whole page in "responsive-sidebar-container", so match the real sidebar only)
          if (a.closest('.mm-rr, #sidebarroot, #sidebar, header, #header-root')) continue;
          const id = parseInt((a.getAttribute('href').match(/XID=(\d+)/) || [])[1], 10);
          if (!id || (me && me.id === id)) continue;
          const row = rrRowOf(a);
          if (!row || row.querySelector('.mm-rr')) continue;
          games.push({ id, a, row });
        }
        if (!games.length) return;
        const ff = await ffFor([...new Set(games.map(g => g.id))]);
        for (const g of games) {
          if (busy.has(g.row)) continue;
          busy.add(g.row);
          const line = document.createElement('div');
          line.className = 'mm-rr';
          line.innerHTML = '<span class="mm-dim">Mug Master…</span>';
          rrSpot(g.row, g.a).appendChild(line);
          // Torn's lobby rows are a fixed 32px with overflow hidden, which clips the line: let them grow
          const stopAt = g.row.parentElement && g.row.parentElement.parentElement;
          for (let el = line.parentElement; el && el !== document.body; el = el.parentElement) {
            el.style.height = 'auto'; el.style.maxHeight = 'none'; el.style.overflow = 'visible';
            if (el === stopAt) break;
          }
          try {
            const d = await lookup(g.id, false);
            const bet = rrBet(g.row);
            line.innerHTML = rrLine(g.id, d, ff[g.id], bet);
            const easy = ff[g.id] && ff[g.id].ff <= 2 && (d.profile || {}).status && d.profile.status.state === 'Okay';
            g.row.classList.toggle('mm-rr-big', !!easy);
          } catch (e) {
            line.innerHTML = `<span class="mm-bad">${e.code === 2 ? 'API key rejected' : e.code === 5 ? 'Too many API calls, retrying soon' : esc(e.message)}</span>`;
            if (e.code === 5) setTimeout(() => { line.remove(); scan(); }, 20000);
          } finally {
            // if Torn redraws the row and wipes the line, the next scan adds it back (from cache, no extra calls)
            busy.delete(g.row);
          }
        }
      } finally {
        running = false;
        if (again) { again = false; scan(); }
      }
    };

    // the lobby updates live, so watch for games appearing
    let t = null;
    new MutationObserver(muts => {
      if (muts.every(m => [...m.addedNodes].every(n => n.nodeType === 1 && n.classList && n.classList.contains('mm-rr')))) return;
      clearTimeout(t); t = setTimeout(scan, 400);
    }).observe(document.body, { childList: true, subtree: true });
    setInterval(() => document.querySelectorAll('.mm-rr [data-until]').forEach(el => { el.textContent = countdown(+el.dataset.until); }), 1000);

    // MM tab hides / shows the lines
    addCss();
    const tab = document.createElement('button');
    tab.id = 'mm-toggle'; tab.textContent = 'MM';
    document.body.appendChild(tab);
    const apply = () => {
      const on = shown();
      tab.classList.toggle('mm-off', !on);
      tab.title = on ? 'Hide Mug Master' : 'Show Mug Master';
      document.querySelectorAll('.mm-rr').forEach(el => { el.style.display = on ? '' : 'none'; });
      if (on) scan();
    };
    tab.addEventListener('click', () => { store.set('mm_rr_shown', !shown()); apply(); });
    apply();
    // keep history fresh in the background
    if (store.get('mm_key', '')) syncAttacks(false).catch(() => {});
  }

  /* ---------------- Poker table ----------------
   * Chips at the table can't be mugged; they turn back into cash when a player
   * leaves. This panel lists who's seated (stack, FF, status, net worth, mugs)
   * and keeps a list of players who left, with the stack they left with. */
  const PK_CSS = `
  #mm-poker { position:fixed; right:16px; bottom:16px; width:430px; max-height:70vh; overflow:auto; z-index:99997;
    background:#1c1f23; color:#e4e6e9; border:1px solid #333a42; border-left:3px solid #6fbf4a; border-radius:6px;
    box-shadow:0 6px 24px rgba(0,0,0,.5); font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
  #mm-poker .pk-head { display:flex; align-items:center; gap:8px; padding:6px 10px; border-bottom:1px solid #2e333a; position:sticky; top:0; background:#1c1f23; }
  #mm-poker .pk-head b { font-size:13px; }
  #mm-poker .pk-head button { margin-left:auto; background:#2a2f35; color:#e4e6e9; border:1px solid #3a414a; border-radius:4px; padding:1px 7px; cursor:pointer; }
  #mm-poker h5 { margin:6px 10px 2px; font-size:11px; color:#8b929b; text-transform:uppercase; letter-spacing:.4px; }
  #mm-poker table { width:100%; border-collapse:collapse; }
  #mm-poker td { padding:3px 6px; border-top:1px solid #262a30; vertical-align:top; white-space:nowrap; }
  #mm-poker td.r { text-align:right; }
  #mm-poker a { color:#7fb4ff; text-decoration:none; }
  #mm-poker a.att { color:#0d1a07; background:#6fbf4a; border-radius:3px; padding:0 5px; font-weight:700; }
  #mm-poker .mm-ff { font-weight:800; padding:0 4px; border-radius:3px; color:#111; font-size:11px; }
  #mm-poker .mm-ff.e { background:#6fbf4a; } #mm-poker .mm-ff.m { background:#e0a94f; } #mm-poker .mm-ff.h { background:#e0574f; } #mm-poker .mm-ff.n { background:#4a5058; color:#c9ced4; }
  #mm-poker .mm-good { color:#6fbf4a; } #mm-poker .mm-bad { color:#e0574f; } #mm-poker .mm-warn { color:#e0a94f; } #mm-poker .mm-dim { color:#8b929b; }
  #mm-poker tr.pk-new td { background:#1b2618; }
  #mm-poker .pk-empty { padding:4px 10px 8px; color:#8b929b; }
  `;
  const PK_LEFT_KEEP_SECS = 3 * 3600;   // forget leavers after 3 hours
  const PK_GONE_SECS = 6;               // seat empty this long = they left (ignores redraw flicker)

  function pkMoney(txt) {
    const m = String(txt || '').match(/\$\s?([\d,]+)/);
    return m ? parseInt(m[1].replace(/,/g, ''), 10) : null;
  }
  function ffBadge(f) {
    if (!f) return '<span class="mm-ff n" title="No FF Scouter estimate">?</span>';
    const c = f.ff <= 2 ? 'e' : f.ff <= 3.5 ? 'm' : 'h';
    return `<span class="mm-ff ${c}" title="FF Scouter fair fight${f.bs ? ' · est. stats ' + esc(f.bs) : ''}">${f.ff.toFixed(2)}</span>`;
  }
  function statusShort(p) {
    const st = (p && p.status) || {};
    if (st.state === 'Okay') return '<span class="mm-good">Okay</span>';
    if ((st.state === 'Hospital' || st.state === 'Jail') && st.until) return `<span class="mm-bad">${esc(st.state === 'Hospital' ? 'Hosp' : 'Jail')} <span data-until="${st.until}">${countdown(st.until)}</span></span>`;
    return `<span class="mm-warn" title="${esc(st.description || '')}">${esc(st.state || '?')}</span>`;
  }
  function nwShort(nw) {
    if (!nw) return '<span class="mm-dim">?</span>';
    const v = nw.value;
    return `<span class="${v < 0 ? 'mm-bad' : v < 10e6 ? 'mm-warn' : 'mm-dim'}" title="Last known net worth">${v < 0 ? '−' : ''}${compact(Math.abs(v))}</span>`;
  }
  function mugsShort(id) {
    const h = historyWith(id);
    const bits = [];
    if (h.out.n) bits.push(`<span class="mm-good" title="You mugged them ${h.out.n}×, total ${compact(h.out.total)}, last ${ago(h.out.last)}">${h.out.n}×</span>`);
    if (h.inn.n) bits.push(`<span class="mm-bad" title="They mugged you ${h.inn.n}×">↩${h.inn.n}</span>`);
    return bits.join(' ') || '<span class="mm-dim">–</span>';
  }

  async function pokerTable() {
    if (!document.getElementById('mm-pk-css')) {
      const s = document.createElement('style'); s.id = 'mm-pk-css'; s.textContent = PK_CSS; document.head.appendChild(s);
    }
    addCss();
    const shown = () => store.get('mm_pk_shown', true);
    const me = store.get('mm_me', null);
    const seated = new Map();     // id -> { name, stack, seen }
    const info = {};              // id -> { d, ff } lookups for this visit
    const pending = new Set();
    let left = store.get('mm_pk_left', []).filter(x => now() - x.at < PK_LEFT_KEEP_SECS);

    const box = document.createElement('div');
    box.id = 'mm-poker';
    document.body.appendChild(box);

    const readSeats = () => {
      const out = new Map();
      for (const w of document.querySelectorAll('[class*="playerWrapper___"]')) {
        const a = w.querySelector('a[href*="profiles.php?XID="]');
        if (!a) continue;
        const id = parseInt((a.getAttribute('href').match(/XID=(\d+)/) || [])[1], 10);
        if (!id || (me && me.id === id)) continue;
        const nameEl = w.querySelector('[class*="name___"]');
        const stackEl = w.querySelector('[class*="potString___"]');
        out.set(id, { name: (nameEl ? nameEl.textContent : a.textContent).trim(), stack: stackEl ? pkMoney(stackEl.textContent) : null });
      }
      return out;
    };

    const ensureInfo = async (ids, force) => {
      const todo = ids.filter(id => force || (!info[id] && !pending.has(id)));
      if (!todo.length || !store.get('mm_key', '')) return;
      todo.forEach(id => pending.add(id));
      const ff = await ffFor(todo);
      for (const id of todo) {
        try { info[id] = { d: await lookup(id, force), ff: ff[id] }; }
        catch (e) { info[id] = { err: e.code === 2 ? 'key rejected' : e.code === 5 ? 'too many calls' : e.message, ff: ff[id] }; }
        pending.delete(id);
        render();
      }
    };

    const row = (id, name, stack, extra, isNew) => {
      const i = info[id] || {};
      const p = i.d && i.d.profile;
      return `<tr class="${isNew ? 'pk-new' : ''}">
        <td>${ffBadge(i.ff)} <a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${esc(name)}</a>${p && p.level ? ` <span class="mm-dim">Lv ${p.level}</span>` : ''}</td>
        <td class="r"><b>${stack != null ? compact(stack) : '?'}</b>${extra || ''}</td>
        <td>${i.err ? `<span class="mm-bad">${esc(i.err)}</span>` : p ? statusShort(p) : '<span class="mm-dim">…</span>'}</td>
        <td class="r">${i.d ? nwShort(i.d.networth) : ''}</td>
        <td>${mugsShort(id)}</td>
        <td><a class="att" href="https://www.torn.com/page.php?sid=attack&user2ID=${id}" target="_blank">Attack</a></td>
      </tr>`;
    };

    const render = () => {
      if (!shown()) { box.style.display = 'none'; return; }
      box.style.display = '';
      const seatRows = [...seated.entries()].sort((a, b) => (b[1].stack || 0) - (a[1].stack || 0))
        .map(([id, s]) => row(id, s.name, s.stack)).join('');
      const leftRows = left.slice().sort((a, b) => b.at - a.at)
        .map(x => row(x.id, x.name, x.stack, ` <span class="mm-dim">${ago(x.at)}</span>`, now() - x.at < 120)).join('');
      box.innerHTML = `<div class="pk-head"><b>Mug Master · Poker</b><span class="mm-dim">stack · status · net worth · mugs</span>
          <button data-pk="refresh" title="Look everyone up again">↻</button></div>
        <h5>Left the table (cash on hand now)</h5>
        ${leftRows ? `<table>${leftRows}</table>` : '<div class="pk-empty">Nobody has left since you opened the table. Players who leave show here with the stack they left with.</div>'}
        <h5>Seated (${seated.size})</h5>
        ${seatRows ? `<table>${seatRows}</table>` : '<div class="pk-empty">No players found at this table.</div>'}`;
    };

    box.addEventListener('click', e => {
      if (e.target.closest('[data-pk="refresh"]')) ensureInfo([...seated.keys(), ...left.map(x => x.id)], true);
    });

    // watch the seats: new arrivals get looked up, empty seats become "left"
    const tick = () => {
      const cur = readSeats();
      const t = now();
      let changed = false;
      for (const [id, s] of cur) {
        const old = seated.get(id);
        if (!old || old.stack !== s.stack || old.name !== s.name) changed = true;
        seated.set(id, { ...s, seen: t });
        if (left.some(x => x.id === id)) { left = left.filter(x => x.id !== id); changed = true; }   // came back
      }
      for (const [id, s] of [...seated]) {
        if (cur.has(id) || t - s.seen < PK_GONE_SECS) continue;
        seated.delete(id);
        if (s.stack) {
          left = left.filter(x => x.id !== id);
          left.push({ id, name: s.name, stack: s.stack, at: t });
          ensureInfo([id], true);          // fresh status now they've left
        }
        changed = true;
      }
      left = left.filter(x => t - x.at < PK_LEFT_KEEP_SECS).slice(-30);
      store.set('mm_pk_left', left);
      if (changed) { render(); if (shown()) ensureInfo([...seated.keys(), ...left.map(x => x.id)]); }
    };
    setInterval(tick, 2000);
    setInterval(() => box.querySelectorAll('[data-until]').forEach(el => { el.textContent = countdown(+el.dataset.until); }), 1000);

    // MM tab hides / shows the panel
    const tab = document.createElement('button');
    tab.id = 'mm-toggle'; tab.textContent = 'MM';
    document.body.appendChild(tab);
    const apply = () => {
      const on = shown();
      tab.classList.toggle('mm-off', !on);
      tab.title = on ? 'Hide Mug Master' : 'Show Mug Master';
      render();
      if (on) ensureInfo([...seated.keys(), ...left.map(x => x.id)]);
    };
    tab.addEventListener('click', () => { store.set('mm_pk_shown', !shown()); apply(); });
    tick();
    apply();
    if (store.get('mm_key', '')) syncAttacks(false).catch(() => {});
  }

  /* ---------------- bridge: Mug Master page -> script ----------------
   * When you open the Mug Master page, copy its mug history (with amounts)
   * and, if the script has none, its API key. */
  function readPageDb() {
    return new Promise(resolve => {
      const req = W.indexedDB.open('mugmaster');
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('attacks')) { db.close(); return resolve(null); }
        const r = db.transaction('attacks', 'readonly').objectStore('attacks').getAll();
        r.onsuccess = () => { db.close(); resolve(r.result); };
        r.onerror = () => { db.close(); resolve(null); };
      };
    });
  }

  async function bridgePage() {
    const ls = W.localStorage;
    let pageMe = null, pageKey = '';
    try { pageMe = JSON.parse(ls.getItem('mm.me')); pageKey = JSON.parse(ls.getItem('mm.apiKey') || '""'); } catch (e) { /* page not set up */ }
    if (!pageMe) return;
    if (!store.get('mm_key', '') && pageKey) { store.set('mm_key', pageKey); }
    try { store.set('mm_ffkey', JSON.parse(ls.getItem('mm.ffKey') || '""')); } catch (e) { /* none */ }
    const scriptMe = store.get('mm_me', null);
    if (scriptMe && scriptMe.id !== pageMe.id) return;     // different player: leave both alone
    store.set('mm_me', { id: pageMe.id, name: pageMe.name });

    const rows = await readPageDb();
    if (!rows || !rows.length) return;
    const mugs = store.get('mm_mugs', {});
    let added = 0, amounts = 0;
    let oldest = null;
    for (const a of rows) {
      oldest = oldest === null ? a.started : Math.min(oldest, a.started);
      const r = recordFrom(a, pageMe.id);
      if (!r) continue;
      if (a.amountState === 'done') r[3] = a.amount;
      else if (a.amountState === 'failed') r[3] = -1;
      const cur = mugs[a.id];
      if (!cur) { mugs[a.id] = r; added++; if (r[3] !== null) amounts++; }
      else if (cur[3] === null && r[3] !== null) { cur[3] = r[3]; amounts++; }
    }
    store.set('mm_mugs', mugs);
    const state = store.get('mm_sync', { last: 0, oldest: null, newest: 0, complete: false });
    if (oldest !== null) state.oldest = state.oldest === null ? oldest : Math.min(state.oldest, oldest);
    // the page walks the full history, so if it says it's complete, so are we
    if (JSON.parse(ls.getItem('mm.historyComplete3') || 'false')) state.complete = true;
    store.set('mm_sync', state);

    if (added || amounts) {
      const t = document.createElement('div');
      t.textContent = `Mug Master userscript: copied ${added.toLocaleString('en-GB')} mugs and ${amounts.toLocaleString('en-GB')} amounts for use on Torn.`;
      t.style.cssText = 'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:#1b2618;color:#e4e6e9;border:1px solid #3f6e2a;padding:8px 14px;border-radius:6px;font:13px sans-serif;z-index:9999';
      document.body.appendChild(t);
      setTimeout(() => t.remove(), 5000);
    }
  }

  /* ---------------- start ---------------- */
  GM_registerMenuCommand('Set API key', () => { askKey(); });
  GM_registerMenuCommand('Set API calls per minute', askRate);

  if (location.hostname === 'lordxerra.github.io') {
    bridgePage();
    // the page announces each finished Sync, so new mugs reach Torn without reloading the page
    W.addEventListener('mugmaster:synced', () => { bridgePage(); });
  }
  else if (/profiles\.php/i.test(location.pathname)) profilePage();
  else {
    // Russian Roulette: go by the address if it says so, otherwise by the page heading
    const isRR = () => /russian\s*roulette/i.test(location.href) ||
      [...document.querySelectorAll('h4, h1, h2, .content-title')].some(h => /^\s*russian roulette\s*$/i.test(h.textContent));
    const isPoker = () => /sid=holdem(?!stats)/i.test(location.search) ||
      [...document.querySelectorAll('h4, h1, h2, .content-title')].some(h => /^\s*poker\s*$/i.test(h.textContent));
    let started = false;
    const tryRR = () => {
      if (started) return;
      if (isRR()) { started = true; rouletteLobby(); }
      else if (isPoker()) { started = true; pokerTable(); }
    };
    tryRR();
    if (!started) {
      const obs = new MutationObserver(tryRR);
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => obs.disconnect(), 15000);
      window.addEventListener('hashchange', tryRR);
    }
  }
})();
