/* Mug Master - main page logic. */
(function () {
  const VERSION = '0.13';
  // Earlier V0.1 builds could end the history walk early. A new flag name
  // makes those copies check once more for older attacks.
  const HISTORY_FLAG = 'historyComplete3';
  const { DB, Settings, API } = MM;
  const $ = id => document.getElementById(id);
  // text size first, so the page doesn't jump after loading
  const applyZoom = z => document.documentElement.style.setProperty('--zoom', z);
  applyZoom(Settings.get('zoom', 1.15));
  const minOf = (arr, f) => arr.reduce((m, x) => Math.min(m, f(x)), Infinity);
  const maxOf = (arr, f) => arr.reduce((m, x) => Math.max(m, f(x)), -Infinity);

  const state = {
    attacks: [],          // every stored attack
    me: Settings.get('me', null),
    dir: 'out',           // out = who I've mugged, in = who mugged me
    view: 'players',      // players | mugs
    range: 0,             // days, 0 = all time
    search: '',
    sort: { players: { key: 'total', asc: false }, mugs: { key: 'ended', asc: false } },
    busy: false,
    cancel: false,
  };

  /* ---------------- formatting ---------------- */
  const fmtMoney = n => (n === null || n === undefined) ? '' : '$' + Math.round(n).toLocaleString('en-GB');
  function fmtCompact(n) {
    const a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'b';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'm';
    if (a >= 1e4) return '$' + (n / 1e3).toFixed(1) + 'k';
    return fmtMoney(n);
  }
  function fmtAgo(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 86400 * 60) return Math.floor(s / 86400) + 'd ago';
    return Math.floor(s / 86400 / 30) + 'mo ago';
  }
  function fmtDate(ts) {
    const d = new Date(ts * 1000);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) + ' ' +
      d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const profileUrl = id => 'https://www.torn.com/profiles.php?XID=' + id;
  const attackUrl = id => 'https://www.torn.com/loader.php?sid=attack&user2ID=' + id;
  const logUrl = code => 'https://www.torn.com/loader.php?sid=attackLog&ID=' + code;

  /* ---------------- status bar ---------------- */
  function status(text, frac, isError) {
    const bar = $('statusbar');
    if (!text) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    $('statusText').textContent = text;
    $('statusText').classList.toggle('error', !!isError);
    $('progressFill').style.width = (frac === undefined ? 0 : Math.min(100, frac * 100)) + '%';
  }

  function setBusy(b) {
    state.busy = b;
    state.cancel = false;
    $('syncBtn').textContent = b ? 'Stop' : 'Sync';
    $('syncBtn').classList.toggle('danger', b);
    $('syncBtn').classList.toggle('primary', !b);
    ['backfillBtn', 'amountsBtn', 'importFile', 'clearBtn', 'saveKey', 'saveLogKey', 'fillLogBtn'].forEach(id => $(id).disabled = b);
  }

  /* ---------------- attack records ---------------- */
  function slimPlayer(p) {
    if (!p) return null;
    return { id: p.id, name: p.name, level: p.level, faction: p.faction ? { id: p.faction.id, name: p.faction.name } : null };
  }
  function slimAttack(a) {
    return {
      id: a.id, code: a.code, started: a.started, ended: a.ended,
      attacker: slimPlayer(a.attacker), defender: slimPlayer(a.defender),
      result: a.result, respect_gain: a.respect_gain, respect_loss: a.respect_loss,
      stealthed: !!a.is_stealthed,
      amount: null,
      amountState: a.result === 'Mugged' ? 'pending' : 'na',
    };
  }

  function isMyMugOut(a) { return a.result === 'Mugged' && a.attacker && state.me && a.attacker.id === state.me.id; }
  function isMyMugIn(a) { return a.result === 'Mugged' && a.defender && state.me && a.defender.id === state.me.id; }

  async function reload() {
    state.attacks = await DB.getAll();
    render();
    renderHistoryInfo();
    renderLogInfo();
  }

  /* ---------------- syncing ---------------- */
  async function checkKey() {
    const data = await API.me();
    state.me = { id: data.profile.id, name: data.profile.name, level: data.profile.level };
    Settings.set('me', state.me);
    renderWho();
    return state.me;
  }

  /* Torn pages attacks by time. The 'to' limit is inclusive, so pages overlap at
   * the edges; duplicates are skipped by id. If a page brings nothing new, step
   * one second further back so the walk can never stall. */
  function nextTo(rows, prevTo, gotNew) {
    const t = Math.min(minOf(rows, r => r.started), minOf(rows, r => r.ended));
    if (!gotNew || (prevTo !== undefined && t >= prevTo)) return Math.min(t, prevTo ?? t) - 1;
    return t;
  }

  /* Walk backwards from the oldest stored attack, saving each page as it arrives. */
  async function backfill() {
    const known = new Set(state.attacks.map(a => a.id));
    let to = state.attacks.length ? minOf(state.attacks, a => a.started) : undefined;
    let pages = 0, added = 0, emptyRuns = 0;
    while (!state.cancel) {
      status('Fetching older attacks… ' + added + ' found so far', 0);
      const data = await API.attacks(to);
      const rows = data.attacks || [];
      // Only an empty page proves we've reached the start: Torn can return short pages mid-history.
      if (!rows.length) { Settings.set(HISTORY_FLAG, true); break; }
      const fresh = rows.filter(a => !known.has(a.id)).map(slimAttack);
      if (fresh.length) {
        await DB.putMany(fresh);
        state.attacks.push(...fresh);
        fresh.forEach(a => known.add(a.id));
        added += fresh.length;
        emptyRuns = 0;
      } else if (++emptyRuns > 20) { Settings.set(HISTORY_FLAG, true); break; }
      to = nextTo(rows, to, fresh.length > 0);
      pages++;
      if (pages % 5 === 0) render();
    }
    return added;
  }

  /* Fetch everything newer than what we have. Held in memory until it meets
   * known attacks, so an interrupted sync never leaves a hole in the history. */
  async function syncNew() {
    const known = new Set(state.attacks.map(a => a.id));
    const buffer = [];
    const seen = new Set();
    let to;
    while (!state.cancel) {
      status('Checking for new attacks… ' + buffer.length + ' new', 0);
      const data = await API.attacks(to);
      const rows = data.attacks || [];
      let reachedKnown = !rows.length;
      let gotNew = false;
      for (const a of rows) {
        if (known.has(a.id)) { reachedKnown = true; continue; }
        if (!seen.has(a.id)) { seen.add(a.id); buffer.push(slimAttack(a)); gotNew = true; }
      }
      if (reachedKnown) {
        await DB.putMany(buffer);
        state.attacks.push(...buffer);
        return buffer.length;
      }
      to = nextTo(rows, to, gotNew);
    }
    return 0;  // cancelled: nothing saved, next sync starts again cleanly
  }

  /* Pull the amount stolen out of each mug's detailed log. */
  /* Returns { amount } or { error } describing why no amount was found. */
  function parseMugAmount(logData) {
    const log = (logData.attacklog && logData.attacklog.log) || [];
    if (!log.length) return { error: 'Torn returned an empty log for this attack.' };
    for (const e of log) {
      const text = (e.text || '').replace(/<[^>]*>/g, '');
      if (e.action === 'mug' || /mugged/i.test(text)) {
        const m = text.match(/\$\s?([\d,]+)/);
        if (m) return { amount: parseInt(m[1].replace(/,/g, ''), 10) };
        return { error: 'Mug line had no amount: "' + text.slice(0, 120) + '"' };
      }
    }
    return { error: 'No mug line in the log. Its ' + log.length + ' lines start: "' + (log[0].text || '').replace(/<[^>]*>/g, '').slice(0, 100) + '"' };
  }

  // Torn error codes that mean "try again later" rather than "this log can't be read".
  const TEMPORARY = new Set([0, 5, 8, 9, 14, 17, 24]);

  async function lookupAmounts() {
    const todo = state.attacks
      .filter(a => a.amountState === 'pending' && (isMyMugOut(a) || isMyMugIn(a)))
      .sort((a, b) => b.ended - a.ended);
    let done = 0;
    for (const a of todo) {
      if (state.cancel) break;
      status('Looking up mug amounts… ' + done + ' of ' + todo.length, done / todo.length);
      try {
        const r = parseMugAmount(await API.attackLog(a.code));
        if (r.error) { a.amountState = 'failed'; a.amountError = r.error; }
        else { a.amount = r.amount; a.amountState = 'done'; delete a.amountError; }
      } catch (e) {
        // key problems, rate limits, outages and dropped connections: stop and leave the rest pending
        if (e.code === 2 || e.code === undefined || TEMPORARY.has(e.code)) {
          throw new Error((e.code === undefined ? 'Connection to Torn failed' : e.message) + '. Amounts not yet read stay queued for the next Sync');
        }
        a.amountState = 'failed';
        a.amountError = 'Torn error ' + e.code + ': ' + e.message;
      }
      await DB.put(a);
      done++;
      if (done % 10 === 0) render();
    }
    return done;
  }

  /* ---------- old amounts from the personal log (optional Full access key) ----------
   * Torn deletes detailed attack logs after several months ("Incorrect log ID"),
   * but your personal log still records each mug and how much it took. */
  function logAmount(data) {
    const entries = Object.entries(data || {}).filter(([, v]) => typeof v === 'number' && v > 0);
    const pick = entries.find(([k]) => /mug/i.test(k)) || entries.find(([k]) => /money|amount|stole|cash/i.test(k));
    return pick ? pick[1] : null;
  }

  async function recoverFromLog() {
    if (!Settings.get('logKey', '')) return 0;
    const missing = state.attacks.filter(a => a.amountState === 'failed' && (isMyMugOut(a) || isMyMugIn(a)));
    if (!missing.length) return 0;
    status('Reading old mug amounts from your personal log…', 0);

    let ids = Settings.get('mugLogTypes', null);
    if (!ids || !ids.length) {
      const lt = await API.logTypes();
      ids = (lt.logtypes || []).filter(t => /mug/i.test(t.title)).map(t => t.id);
      Settings.set('mugLogTypes', ids);
    }
    if (!ids.length) throw new Error("Couldn't find Torn's mug log types");

    const from = minOf(missing, a => a.ended) - 120;
    const to = maxOf(missing, a => a.ended) + 120;
    let nano, pages = 0, read = 0, filled = 0, sample = null;
    const seen = new Set();
    while (!state.cancel && pages < 200) {
      const d = await API.userLog(ids, from, to, nano);
      const logs = d.log || [];
      pages++;
      let fresh = 0;
      for (const e of logs) {
        if (seen.has(e.id)) continue;
        seen.add(e.id); read++; fresh++;
        if (!sample) sample = e;
        const amt = logAmount(e.data);
        if (amt === null) continue;
        const blob = JSON.stringify(e.data || {}) + JSON.stringify(e.params || {});
        const near = missing.filter(a => a.amountState === 'failed' && Math.abs(a.ended - e.timestamp) <= 10);
        const withId = near.filter(a => { const p = otherPartyOf(a); return p && blob.includes(String(p.id)); });
        const pool = withId.length ? withId : near.filter(a => Math.abs(a.ended - e.timestamp) <= 3);
        if (!pool.length || (!withId.length && pool.length > 1)) continue;
        const a = pool.sort((x, y) => Math.abs(x.ended - e.timestamp) - Math.abs(y.ended - e.timestamp))[0];
        a.amount = amt; a.amountState = 'done'; a.amountSource = 'log'; delete a.amountError;
        await DB.put(a);
        filled++;
      }
      status('Reading old mug amounts from your personal log… ' + filled + ' of ' + missing.length + ' found', filled / missing.length);
      nano = d._metadata && d._metadata.nanostamp;
      // stop at the end, or when the cursor only hands back entries already read
      if (!logs.length || !fresh || !nano || minOf(logs, e => e.timestamp) <= from) break;
      if (!missing.some(a => a.amountState === 'failed')) break;   // everything filled
    }
    // keep one raw entry so an unexpected log format can be diagnosed
    if (!filled && sample) Settings.set('logSample', sample);
    Settings.set('logResult', { read, filled, missing: missing.length, at: Math.floor(Date.now() / 1000) });
    return filled;
  }

  function otherPartyOf(a) { return isMyMugOut(a) ? a.defender : a.attacker; }

  async function runTask(label, fn) {
    if (state.busy) { state.cancel = true; status('Stopping…'); return; }
    if (!Settings.get('apiKey', '')) { switchTab('settings'); status('Add your API key first.', 0, true); return; }
    setBusy(true);
    try {
      if (!state.me) await checkKey();
      await fn();
      if (state.cancel) status('Stopped.'); else status('');
    } catch (e) {
      status(label + ' failed: ' + e.message, 0, true);
    } finally {
      setBusy(false);
      render();
      renderHistoryInfo();
      renderLogInfo();
    }
  }

  function fullSync() {
    return runTask('Sync', async () => {
      if (!state.attacks.length) await backfill();
      else {
        await syncNew();
        if (!Settings.get(HISTORY_FLAG, false) && !state.cancel) await backfill();
      }
      try {
        const toMap = st => { const m = {}; (st.personalstats || []).forEach(x => { m[x.name] = x.value; }); return m; };
        const lt = toMap(await API.mugStats());
        // The same stats as they stood when Mug Master's history begins, so coverage compares like with like.
        const mine = state.attacks.filter(isMyMugOut);
        if (mine.length) {
          const from = minOf(mine, a => a.ended);
          lt.start = Object.assign({ ts: from }, toMap(await API.mugStats(from)));
        }
        Settings.set('lifetime', lt);
      } catch (e) { /* coverage line is optional */ }
      render();
      if (!state.cancel) await lookupAmounts();
      if (!state.cancel) await recoverFromLog();
      Settings.set('lastSync', Math.floor(Date.now() / 1000));
      window.dispatchEvent(new Event('mugmaster:synced'));   // lets the userscript copy the new history
      renderWho();
    });
  }

  /* ---------------- reports ---------------- */
  function currentMugs() {
    const cutoff = state.range ? Date.now() / 1000 - state.range * 86400 : 0;
    const out = state.dir === 'out';
    const q = state.search.trim().toLowerCase();
    return state.attacks.filter(a => {
      if (!(out ? isMyMugOut(a) : isMyMugIn(a))) return false;
      if (a.ended < cutoff) return false;
      if (q) {
        const p = out ? a.defender : a.attacker;
        const hay = p ? (p.name + ' ' + p.id + ' ' + (p.faction ? p.faction.name : '')).toLowerCase() : 'someone stealthed';
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function otherParty(a) { return state.dir === 'out' ? a.defender : a.attacker; }

  function groupByPlayer(mugs) {
    const map = new Map();
    for (const a of mugs) {
      const p = otherParty(a);
      const key = p ? p.id : 'stealth';
      let g = map.get(key);
      if (!g) {
        g = { id: p ? p.id : null, name: p ? p.name : 'Stealthed muggers', level: p ? p.level : null,
          faction: p ? p.faction : null, count: 0, total: 0, known: 0, best: 0, last: 0 };
        map.set(key, g);
      }
      g.count++;
      if (a.amountState === 'done') { g.total += a.amount; g.known++; g.best = Math.max(g.best, a.amount); }
      if (a.ended > g.last) {                  // keep the most recent name / level / faction
        g.last = a.ended;
        if (p) { g.name = p.name; g.level = p.level; g.faction = p.faction; }
      }
    }
    for (const g of map.values()) g.avg = g.known ? g.total / g.known : 0;
    return [...map.values()];
  }

  function renderTiles(mugs) {
    const out = state.dir === 'out';
    const known = mugs.filter(a => a.amountState === 'done');
    const total = known.reduce((s, a) => s + a.amount, 0);
    const best = known.reduce((b, a) => (!b || a.amount > b.amount) ? a : b, null);
    const players = new Set(mugs.map(a => { const p = otherParty(a); return p ? p.id : 'stealth'; })).size;
    const bestP = best ? otherParty(best) : null;
    const tiles = [
      { label: out ? 'Total taken' : 'Total lost', value: fmtCompact(total), money: true, sub: fmtMoney(total) },
      { label: out ? 'Mugs' : 'Times mugged', value: mugs.length.toLocaleString('en-GB'),
        sub: mugs.length ? 'last ' + fmtAgo(maxOf(mugs, a => a.ended)) : '' },
      { label: 'Average', value: fmtCompact(known.length ? total / known.length : 0), money: true },
      { label: out ? 'Biggest mug' : 'Biggest loss', value: best ? fmtCompact(best.amount) : '$0', money: true,
        sub: best ? (bestP ? bestP.name : 'stealthed') + ' · ' + fmtAgo(best.ended) : '' },
      { label: out ? 'Players mugged' : 'Muggers', value: players.toLocaleString('en-GB') },
    ];
    $('tiles').className = 'tiles dir-' + state.dir;
    $('tiles').innerHTML = tiles.map(t => `<div class="tile"><div class="label">${t.label}</div>
      <div class="value ${t.money ? 'money' : ''}">${t.value}</div><div class="sub">${esc(t.sub || '')}&nbsp;</div></div>`).join('');
  }

  function playerCell(p, fallbackName) {
    if (!p || p.id === null || p.id === undefined) return `<span class="pill stealth">${esc(fallbackName || 'Stealthed')}</span>`;
    const fac = p.faction ? `<div class="faction">${esc(p.faction.name)}</div>` : '';
    return `<a href="${profileUrl(p.id)}" target="_blank" rel="noopener">${esc(p.name)}</a> <span class="faction">[${p.id}]</span>${fac}`;
  }
  function actionLinks(id) {
    if (!id) return '';
    return `<span class="actions"><a href="${profileUrl(id)}" target="_blank" rel="noopener">Profile</a>` +
      `<a href="${attackUrl(id)}" target="_blank" rel="noopener">Attack</a></span>`;
  }
  function amountCell(a) {
    if (a.amountState === 'done') return `<td class="num money">${fmtMoney(a.amount)}</td>`;
    if (a.amountState === 'failed') return `<td class="num unknown" title="${esc(a.amountError || 'The log could not be read (reason not recorded: try Look up missing mug amounts in Settings)')}">unknown ⓘ</td>`;
    return `<td class="num unknown">not checked</td>`;
  }

  const COLS = {
    players: [
      { key: 'name', label: 'Player' },
      { key: 'level', label: 'Level', num: true },
      { key: 'count', label: 'Mugs', num: true },
      { key: 'total', label: 'Total', num: true },
      { key: 'avg', label: 'Average', num: true },
      { key: 'best', label: 'Best', num: true },
      { key: 'last', label: 'Last mug', num: true },
      { key: null, label: '' },
    ],
    mugs: [
      { key: 'ended', label: 'When' },
      { key: 'name', label: 'Player' },
      { key: 'level', label: 'Level', num: true },
      { key: 'amount', label: 'Amount', num: true },
      { key: 'respect', label: 'Respect', num: true },
      { key: null, label: '' },
    ],
  };

  function sortRows(rows, getter) {
    const s = state.sort[state.view];
    const dir = s.asc ? 1 : -1;
    return rows.sort((a, b) => {
      const x = getter(a, s.key), y = getter(b, s.key);
      if (typeof x === 'string' || typeof y === 'string') return String(x).localeCompare(String(y)) * dir;
      return ((x ?? -1) - (y ?? -1)) * dir;
    });
  }

  function renderTable(mugs) {
    const cols = COLS[state.view];
    const s = state.sort[state.view];
    const table = $('reportTable');
    table.querySelector('thead').innerHTML = '<tr>' + cols.map(c =>
      `<th class="${c.num ? 'num' : ''} ${c.key && c.key === s.key ? 'sorted' + (s.asc ? ' asc' : '') : ''}"
        ${c.key ? `data-key="${c.key}"` : ''}>${c.label}</th>`).join('') + '</tr>';

    let html = '';
    if (state.view === 'players') {
      const rows = sortRows(groupByPlayer(mugs), (g, k) => k === 'name' ? g.name.toLowerCase() : g[k]);
      html = rows.map(g => `<tr>
        <td>${g.id ? playerCell(g) : playerCell(null, g.name)}</td>
        <td class="num">${g.level ?? ''}</td>
        <td class="num">${g.count}</td>
        <td class="num money">${fmtMoney(g.total)}${g.known < g.count ? ` <span class="pill" title="${g.count - g.known} of ${g.count} mug amounts are missing (not looked up yet, or the log couldn't be read), so they aren't in this total.">${g.count - g.known} missing</span>` : ''}</td>
        <td class="num">${fmtMoney(g.avg)}</td>
        <td class="num">${fmtMoney(g.best)}</td>
        <td class="num" title="${fmtDate(g.last)}">${fmtAgo(g.last)}</td>
        <td>${actionLinks(g.id)}</td></tr>`).join('');
    } else {
      const rows = sortRows(mugs.slice(), (a, k) => {
        const p = otherParty(a);
        if (k === 'name') return p ? p.name.toLowerCase() : '';
        if (k === 'level') return p ? p.level : null;
        if (k === 'amount') return a.amountState === 'done' ? a.amount : null;
        if (k === 'respect') return state.dir === 'out' ? a.respect_gain : a.respect_loss;
        return a[k];
      });
      html = rows.map(a => {
        const p = otherParty(a);
        const resp = state.dir === 'out' ? a.respect_gain : a.respect_loss;
        return `<tr>
          <td title="${fmtAgo(a.ended)}">${fmtDate(a.ended)}</td>
          <td>${playerCell(p)}</td>
          <td class="num">${p ? p.level : ''}</td>
          ${amountCell(a)}
          <td class="num">${resp ? resp.toFixed(2) : ''}</td>
          <td><span class="actions"><a href="${logUrl(a.code)}" target="_blank" rel="noopener">Log</a></span>${p ? actionLinks(p.id) : ''}</td></tr>`;
      }).join('');
    }
    table.querySelector('tbody').innerHTML = html;

    const empty = $('emptyMsg');
    if (!mugs.length) {
      empty.classList.remove('hidden');
      empty.textContent = !Settings.get('apiKey', '') ? 'Add your API key in Settings, then press Sync.'
        : !state.attacks.length ? 'No history yet. Press Sync to fetch your attacks.'
        : state.search || state.range ? 'No mugs match these filters.'
        : state.dir === 'out' ? "You haven't mugged anyone yet." : 'Nobody has mugged you yet.';
    } else empty.classList.add('hidden');
  }

  function render() {
    const mugs = currentMugs();
    renderTiles(mugs);
    renderTable(mugs);
    const pending = mugs.filter(a => a.amountState === 'pending').length;
    const failed = mugs.filter(a => a.amountState === 'failed').length;
    const notes = [];
    if (pending) notes.push(pending + ' mug amount' + (pending === 1 ? '' : 's') + ' not looked up yet. They are fetched during Sync, and totals leave them out until then.');
    if (failed) notes.push(failed + ' mug log' + (failed === 1 ? '' : 's') + " could not be read, so " + (failed === 1 ? 'its amount is' : 'their amounts are') + ' unknown.');
    $('pendingNote').textContent = notes.join(' ');
    renderCoverage();
  }

  /* How much of Torn's own mug total the stored history accounts for. */
  function renderCoverage() {
    const el = $('coverage');
    const lt = Settings.get('lifetime', null);
    if (state.dir !== 'out' || !lt || lt.moneymugged === undefined) { el.classList.add('hidden'); return; }
    const all = state.attacks.filter(isMyMugOut);
    const known = all.filter(a => a.amountState === 'done');
    const held = known.reduce((s, a) => s + a.amount, 0);
    const best = known.reduce((m, a) => Math.max(m, a.amount), 0);
    const st = lt.start;
    let html = `<strong>Torn lifetime:</strong> ${fmtMoney(lt.moneymugged)} mugged, largest ${fmtMoney(lt.largestmug)}.`;
    if (st && st.moneymugged !== undefined) {
      const since = fmtDate(st.ts).split(' ').slice(0, 3).join(' ');
      const windowTotal = Math.max(0, lt.moneymugged - st.moneymugged);
      const pct = windowTotal ? Math.min(100, held / windowTotal * 100) : 100;
      html += ` <strong>Since ${since}</strong> (as far back as Torn keeps): Torn counts ${fmtMoney(windowTotal)} mugged,
        Mug Master holds ${fmtMoney(held)} (${pct.toFixed(1)}%) from ${all.length.toLocaleString('en-GB')} mugs.`;
      if (best < lt.largestmug) {
        html += (st.largestmug !== undefined && st.largestmug >= lt.largestmug)
          ? ` Your largest mug of ${fmtMoney(lt.largestmug)} was before ${since}, so Torn no longer has it.`
          : ` Your largest mug of ${fmtMoney(lt.largestmug)} was after ${since} but isn't among the amounts read yet.`;
      }
    } else {
      html += ` <strong>Mug Master holds:</strong> ${fmtMoney(held)}, largest ${fmtMoney(best)}, from ${all.length.toLocaleString('en-GB')} mugs.`;
    }
    el.classList.remove('hidden');
    el.innerHTML = html;
  }

  /* ---------------- header / settings ---------------- */
  function renderWho() {
    $('whoami').textContent = state.me ? state.me.name + ' [' + state.me.id + ']' : (Settings.get('apiKey', '') ? 'Key set' : 'No API key set');
    const ls = Settings.get('lastSync', 0);
    $('lastSync').textContent = ls ? 'Synced ' + fmtAgo(ls) : 'Never synced';
  }

  function renderHistoryInfo() {
    const mine = state.attacks.filter(a => isMyMugOut(a) || isMyMugIn(a));
    const oldest = state.attacks.length ? minOf(state.attacks, a => a.started) : 0;
    $('historyInfo').textContent = state.attacks.length
      ? `${state.attacks.length.toLocaleString('en-GB')} attacks stored (${mine.length.toLocaleString('en-GB')} mugs), going back to ${fmtDate(oldest)}. ` +
        (Settings.get(HISTORY_FLAG, false) ? 'Everything Torn still keeps has been fetched. Torn only keeps about a year of attacks, so sync at least every few months and Mug Master will hold on to older ones for you.' : 'Older history is still to fetch.')
      : 'Nothing stored yet.';
    $('backfillBtn').disabled = state.busy || Settings.get(HISTORY_FLAG, false);
  }

  function renderLogInfo() {
    const r = Settings.get('logResult', null);
    const failed = state.attacks.filter(a => a.amountState === 'failed' && (isMyMugOut(a) || isMyMugIn(a))).length;
    let t = failed ? failed.toLocaleString('en-GB') + " mug amount" + (failed === 1 ? '' : 's') + " can't be read from attack logs."
      : 'No missing mug amounts.';
    if (r) {
      t += ` Last log check (${fmtAgo(r.at)}) read ${r.read} log entries and filled ${r.filled} of ${r.missing}.`;
      const smp = Settings.get('logSample', null);
      if (!r.filled && r.read && smp) {
        t += ' Example entry: ' + JSON.stringify({ title: smp.details && smp.details.title, data: smp.data }).slice(0, 300);
      }
    }
    $('logInfo').textContent = t;
  }

  function renderRate() {
    const r = Settings.get('rate', 60);
    $('rateLimit').value = r;
    $('rateVal').textContent = r + ' calls/min';
  }

  function switchTab(name) {
    document.querySelectorAll('#mainTabs .tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  }

  function exportData() {
    const blob = new Blob([JSON.stringify({
      app: 'MugMaster', version: VERSION, exported: Math.floor(Date.now() / 1000),
      me: state.me, historyComplete: Settings.get(HISTORY_FLAG, false), attacks: state.attacks,
    })], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'mugmaster-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function importData(file) {
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== 'MugMaster' || !Array.isArray(data.attacks)) throw new Error('This is not a Mug Master backup.');
      if (state.me && data.me && data.me.id !== state.me.id) throw new Error('This backup belongs to ' + data.me.name + ', not you.');
      const byId = new Map(state.attacks.map(a => [a.id, a]));
      const merged = data.attacks.map(a => {
        const cur = byId.get(a.id);
        return (cur && cur.amountState === 'done') ? cur : a;   // never lose a looked-up amount
      });
      await DB.putMany(merged);
      if (!state.me && data.me) { state.me = data.me; Settings.set('me', data.me); }
      await reload();
      renderWho();
      status('Imported ' + data.attacks.length.toLocaleString('en-GB') + ' attacks.');
      setTimeout(() => status(''), 4000);
    } catch (e) {
      status('Import failed: ' + e.message, 0, true);
    }
  }

  /* ---------------- wiring ---------------- */
  function bind() {
    $('appVersion').textContent = 'V' + VERSION;
    $('footVersion').textContent = 'V' + VERSION;

    $('mainTabs').addEventListener('click', e => {
      const t = e.target.closest('.tab');
      if (t && !t.disabled) switchTab(t.dataset.tab);
    });
    $('dirTabs').addEventListener('click', e => {
      const b = e.target.closest('.subtab'); if (!b) return;
      state.dir = b.dataset.dir;
      document.querySelectorAll('#dirTabs .subtab').forEach(x => x.classList.toggle('active', x === b));
      render();
    });
    $('viewSeg').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      state.view = b.dataset.view;
      document.querySelectorAll('#viewSeg button').forEach(x => x.classList.toggle('active', x === b));
      render();
    });
    $('rangeSeg').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      state.range = +b.dataset.range;
      document.querySelectorAll('#rangeSeg button').forEach(x => x.classList.toggle('active', x === b));
      render();
    });
    $('search').addEventListener('input', e => { state.search = e.target.value; render(); });
    $('reportTable').querySelector('thead').addEventListener('click', e => {
      const th = e.target.closest('th[data-key]'); if (!th) return;
      const s = state.sort[state.view];
      if (s.key === th.dataset.key) s.asc = !s.asc;
      else { s.key = th.dataset.key; s.asc = th.dataset.key === 'name'; }
      render();
    });

    $('syncBtn').addEventListener('click', fullSync);
    $('backfillBtn').addEventListener('click', () => runTask('Fetching history', async () => { await backfill(); }));
    $('amountsBtn').addEventListener('click', () => runTask('Amount lookup', async () => {
      state.attacks.forEach(a => { if (a.amountState === 'failed') a.amountState = 'pending'; });  // retry failures too
      await lookupAmounts();
    }));

    $('apiKey').value = Settings.get('apiKey', '');
    $('toggleKey').addEventListener('click', () => {
      const i = $('apiKey'); const show = i.type === 'password';
      i.type = show ? 'text' : 'password'; $('toggleKey').textContent = show ? 'Hide' : 'Show';
    });
    $('saveKey').addEventListener('click', async () => {
      const key = $('apiKey').value.trim();
      const res = $('keyResult');
      if (!/^[A-Za-z0-9]{16}$/.test(key)) { res.className = 'hint err'; res.textContent = 'A Torn API key is 16 letters and numbers.'; return; }
      const prevMe = state.me;
      Settings.set('apiKey', key);
      res.className = 'hint'; res.textContent = 'Checking…';
      try {
        await API.attacks();                 // proves Limited access
        const p = (await API.me()).profile;
        if (prevMe && state.attacks.length && prevMe.id !== p.id) {
          res.className = 'hint err';
          res.textContent = 'This key belongs to ' + p.name + ', but the stored history is ' + prevMe.name + "'s. Clear all data before switching player.";
          return;
        }
        const me = await checkKey();
        res.className = 'hint ok'; res.textContent = 'Key works. Signed in as ' + me.name + ' [' + me.id + '].';
      } catch (e) {
        res.className = 'hint err';
        res.textContent = e.code === 16 ? 'This key does not have enough access. Use a Limited, Full or custom key that includes attacks.'
          : 'Key check failed: ' + e.message;
      }
      render();
    });

    $('textSize').value = String(Settings.get('zoom', 1.15));
    $('textSize').addEventListener('change', e => { Settings.set('zoom', +e.target.value); applyZoom(+e.target.value); });

    $('ffKey').value = Settings.get('ffKey', '');
    $('saveFfKey').addEventListener('click', () => {
      const key = $('ffKey').value.trim();
      const res = $('ffKeyResult');
      if (key && !/^[A-Za-z0-9]{16}$/.test(key)) { res.className = 'hint err'; res.textContent = 'A key is 16 letters and numbers.'; return; }
      if (key) Settings.set('ffKey', key); else Settings.remove('ffKey');
      res.className = 'hint ok'; res.textContent = key ? 'Saved. FF Scouter lookups will use this key.' : 'Cleared. FF Scouter lookups will use your main key.';
      status('');
    });

    $('logKey').value = Settings.get('logKey', '');
    $('toggleLogKey').addEventListener('click', () => {
      const i = $('logKey'); const show = i.type === 'password';
      i.type = show ? 'text' : 'password'; $('toggleLogKey').textContent = show ? 'Hide' : 'Show';
    });
    $('saveLogKey').addEventListener('click', async () => {
      const key = $('logKey').value.trim();
      const res = $('logKeyResult');
      if (!key) { Settings.remove('logKey'); res.className = 'hint'; res.textContent = 'Full access key removed.'; return; }
      if (!/^[A-Za-z0-9]{16}$/.test(key)) { res.className = 'hint err'; res.textContent = 'A Torn API key is 16 letters and numbers.'; return; }
      Settings.set('logKey', key);
      res.className = 'hint'; res.textContent = 'Checking…';
      try {
        await API.checkLogKey();
        res.className = 'hint ok'; res.textContent = 'Key can read your personal log. Click Fill old amounts from my log.';
      } catch (e) {
        Settings.remove('logKey');
        res.className = 'hint err';
        res.textContent = e.code === 16 ? 'This key does not have Full access, so it cannot read your log.' : 'Key check failed: ' + e.message;
      }
    });
    $('fillLogBtn').addEventListener('click', () => runTask('Reading your log', async () => {
      if (!Settings.get('logKey', '')) throw new Error('Add a Full access key above first');
      const n = await recoverFromLog();
      renderLogInfo();
      if (!state.cancel) { status('Filled ' + n + ' old mug amount' + (n === 1 ? '' : 's') + ' from your log.'); }
    }));

    $('rateLimit').addEventListener('input', e => { Settings.set('rate', +e.target.value); renderRate(); });
    $('exportBtn').addEventListener('click', exportData);
    $('importFile').addEventListener('change', e => { if (e.target.files[0]) importData(e.target.files[0]); e.target.value = ''; });
    $('clearBtn').addEventListener('click', async () => {
      if (!confirm('Delete all stored attacks and mug amounts from this browser? Export a backup first if you want to keep them.')) return;
      await DB.clear();
      ['me', HISTORY_FLAG, 'lastSync', 'lifetime'].forEach(k => Settings.remove(k));
      state.me = null;
      await reload();
      renderWho();
    });
  }

  // Shared helpers for the other tabs (companies.js).
  MM.ui = {
    status, fmtMoney, fmtCompact, fmtAgo, fmtDate, esc, profileUrl, attackUrl, minOf, maxOf,
    isBusy: () => state.busy,
    /* Your stored mugs with one player, both ways. */
    mugsWith(id) {
      const r = { out: 0, outTotal: 0, inn: 0, innTotal: 0, last: 0 };
      for (const a of state.attacks) {
        if (isMyMugOut(a) && a.defender && a.defender.id === id) { r.out++; if (a.amountState === 'done') r.outTotal += a.amount; r.last = Math.max(r.last, a.ended); }
        else if (isMyMugIn(a) && a.attacker && a.attacker.id === id) { r.inn++; if (a.amountState === 'done') r.innTotal += a.amount; }
      }
      return r;
    },
  };

  bind();
  renderRate();
  renderWho();
  reload();
  setInterval(renderWho, 60000);
})();
