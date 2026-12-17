/* Mug Master - Bazaar Sales tab.
 * Bazaar listings come from TornW3B (weav3r.dev), a community tracker, because
 * Torn's own item market is anonymous. Sellers are then looked up on Torn for
 * status, last online, life and net worth. Watched sellers are re-checked so a
 * drop in stock (a sale, so fresh cash) stands out. */
(function () {
  const { DB, Settings, API } = MM;
  const U = MM.ui;
  const $ = id => document.getElementById(id);
  const now = () => Math.floor(Date.now() / 1000);

  const ITEMS_CACHE_SECS = 7 * 86400;
  const LISTINGS_CACHE_SECS = 120;      // TornW3B data is minutes old anyway
  const PROFILE_CACHE_SECS = 60;
  const NETWORTH_CACHE_SECS = 6 * 3600;

  const bz = {
    items: [],              // [{id, name, type}]
    current: null,          // item id shown in Top sellers
    listings: {},           // itemId -> { t, data }
    profiles: {},           // playerId -> { t, p }
    networth: Settings.get('bzNetworth', {}),   // playerId -> { t, v }
    started: false,
    busy: false,
    timer: null,
    scan: [],
    ff: {},                 // playerId -> { t, f }  FF Scouter estimates (f null = none)
    ffBusy: false,
    ffError: null,
  };

  const watchedItems = () => Settings.get('bzItems', [206]);            // 206 = Xanax
  const watch = () => Settings.get('bzWatch', []);
  const saveWatch = w => Settings.set('bzWatch', w);
  const hide = () => Settings.get('bzHide', { hosp: false, travel: false, online: false });
  const itemName = id => (bz.items.find(i => i.id === id) || {}).name || (bz.listings[id] && bz.listings[id].data.item_name) || ('Item ' + id);
  const bazaarUrl = id => 'https://www.torn.com/bazaar.php?userId=' + id;

  /* ---------------- data ---------------- */
  async function loadItems() {
    let c = await DB.kvGet('items');
    if (!c || now() - c.t > ITEMS_CACHE_SECS) {
      const d = await API.allItems();
      const list = (d.items || []).filter(i => i.is_tradable !== false).map(i => ({ id: i.id, name: i.name, type: i.type }));
      c = { t: now(), list };
      await DB.kvSet('items', c);
    }
    bz.items = c.list.sort((a, b) => a.name.localeCompare(b.name));
    $('bzItemList').innerHTML = bz.items.map(i => `<option value="${U.esc(i.name)}"></option>`).join('');
  }

  async function listings(itemId, force) {
    const c = bz.listings[itemId];
    if (!force && c && now() - c.t < LISTINGS_CACHE_SECS) return c.data;
    const data = await API.bazaarListings(itemId);
    bz.listings[itemId] = { t: now(), data };
    return data;
  }

  /* One row per seller: total stock, lowest price, total value, freshest check. */
  // Listings priced far above market are parked stock nobody buys; they'd swamp the rankings.
  const PARKED_FACTOR = 2;

  function sellersOf(data) {
    const map = new Map();
    const market = data.market_price || data.bazaar_average || 0;
    for (const l of data.listings) {
      if (market && l.price > market * PARKED_FACTOR) continue;
      let s = map.get(l.player_id);
      if (!s) { s = { id: l.player_id, name: l.player_name, qty: 0, low: Infinity, value: 0, checked: 0, updated: 0 }; map.set(l.player_id, s); }
      s.qty += l.quantity;
      s.low = Math.min(s.low, l.price);
      s.value += l.total_value != null ? l.total_value : l.price * l.quantity;
      s.checked = Math.max(s.checked, l.last_checked || 0);
      s.updated = Math.max(s.updated, l.content_updated || 0);
    }
    return [...map.values()];
  }

  async function profile(id, force) {
    const c = bz.profiles[id];
    if (!force && c && now() - c.t < PROFILE_CACHE_SECS) return c.p;
    const d = await API.profile(id);
    bz.profiles[id] = { t: now(), p: d.profile };
    return d.profile;
  }

  async function networthOf(id) {
    const c = bz.networth[id];
    if (c && now() - c.t < NETWORTH_CACHE_SECS) return c.v;
    let v = null;
    try { v = await API.networth(id); } catch (e) { if (e.code === 2 || e.code === 5) throw e; }
    bz.networth[id] = { t: now(), v };
    // keep the stored cache small
    const keys = Object.keys(bz.networth).sort((a, b) => bz.networth[b].t - bz.networth[a].t);
    keys.slice(300).forEach(k => delete bz.networth[k]);
    Settings.set('bzNetworth', bz.networth);
    return v;
  }

  async function lookupPlayers(ids, label) {
    for (let i = 0; i < ids.length; i++) {
      U.status(`${label} ${i + 1} of ${ids.length}…`, i / ids.length);
      await profile(ids[i]);
      await networthOf(ids[i]);
    }
    U.status('');
  }

  async function guarded(fn) {
    if (bz.busy) return;
    if (!Settings.get('apiKey', '')) { U.status('Add your API key in Settings first.', 0, true); return; }
    bz.busy = true;
    document.querySelectorAll('#tab-bazaar .btn').forEach(b => b.disabled = true);
    try { await fn(); }
    catch (e) { U.status('Bazaar Sales: ' + e.message, 0, true); }
    finally {
      bz.busy = false;
      document.querySelectorAll('#tab-bazaar .btn').forEach(b => b.disabled = false);
      renderAll();
    }
  }

  /* ---------------- shared cells ---------------- */
  function countdown(until) {
    let s = Math.max(0, until - now());
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    return (h ? h + 'h ' : '') + m + 'm ' + String(s).padStart(2, '0') + 's';
  }
  function statusCell(p) {
    if (!p) return '<span class="faction">–</span>';
    const st = p.status || {};
    const s = st.state;
    const cls = s === 'Okay' ? 'st-good' : (s === 'Hospital' || s === 'Jail' || s === 'Federal') ? 'st-bad' : 'st-warn';
    if ((s === 'Hospital' || s === 'Jail') && st.until) {
      return `<span class="${cls}">${s}</span> <span class="faction" data-until="${st.until}">${countdown(st.until)}</span>`;
    }
    // keep it short; the full description (e.g. "Traveling to South Africa") is on hover
    const short = s === 'Traveling' ? 'Travelling' : (s || '?');
    return `<span class="${cls}" title="${U.esc(st.description || '')}">${U.esc(short)}</span>`;
  }
  function onlineCell(p) {
    if (!p || !p.last_action) return '<span class="faction">–</span>';
    const la = p.last_action;
    const cls = la.status === 'Online' ? 'st-good' : la.status === 'Idle' ? 'st-warn' : 'st-dim';
    return `<span class="${cls}">${U.esc(la.status)}</span> <span class="faction">${la.timestamp ? U.fmtAgo(la.timestamp) : U.esc(la.relative || '')}</span>`;
  }
  function lifeCell(p) {
    if (!p || !p.life || !p.life.maximum) return '<span class="faction">–</span>';
    const pct = Math.round(p.life.current / p.life.maximum * 100);
    const cls = pct >= 100 ? 'st-good' : pct >= 50 ? 'st-warn' : 'st-bad';
    return `<span class="${cls}" title="${p.life.current.toLocaleString('en-GB')} / ${p.life.maximum.toLocaleString('en-GB')}">${pct}%</span>`;
  }
  function nwCell(id) {
    const c = bz.networth[id];
    if (!c) return '<span class="faction">–</span>';
    if (!c.v) return '<span class="faction">?</span>';
    const v = c.v.value;
    const cls = v < 0 ? 'st-bad' : v < 10e6 ? 'st-warn' : '';
    return `<span class="${cls}" title="${c.v.ts ? 'Updated ' + U.fmtAgo(c.v.ts) : ''}">${v < 0 ? '−' : ''}${U.fmtCompact(Math.abs(v))}</span>`;
  }
  function mugsCell(id) {
    const m = U.mugsWith(id);
    if (!m.out && !m.inn) return '<span class="faction">–</span>';
    return (m.out ? `<span class="money-out">${m.out}× ${U.fmtCompact(m.outTotal)}</span>` : '') +
      (m.inn ? ` <span class="money-in" title="They mugged you">↩ ${m.inn}×</span>` : '');
  }
  /* FF badge + name + level, so you can judge a seller without opening their profile. */
  function sellerCell(s) {
    const c = bz.ff[s.id];
    const f = c && c.f;
    let badge;
    if (f && f.fair_fight != null) {
      const v = f.fair_fight;
      const cls = v <= 2 ? 'ff-easy' : v <= 3.5 ? 'ff-mid' : 'ff-hard';
      badge = `<span class="ff ${cls}" title="FF Scouter fair fight${f.bs_estimate_human ? ' · est. stats ' + U.esc(f.bs_estimate_human) : ''}">${v.toFixed(2)}</span>`;
    } else {
      const why = c ? 'No FF Scouter estimate for this player' : bz.ffError ? 'FF Scouter: ' + U.esc(bz.ffError) : 'Fetching FF…';
      badge = `<span class="ff ff-none" title="${why}">${c ? '?' : bz.ffError ? '!' : '…'}</span>`;
    }
    const p = bz.profiles[s.id] && bz.profiles[s.id].p;
    const lvl = p && p.level ? ` <span class="lvl" title="Level">Lv ${p.level}</span>` : '';
    // name colour: red while in hospital, green while travelling or abroad
    const st = p && p.status && p.status.state;
    const nameCls = st === 'Hospital' ? 'name-hosp' : (st === 'Traveling' || st === 'Abroad') ? 'name-travel' : '';
    return `<span data-seller="${s.id}"></span>${badge} <a class="${nameCls}" href="${U.profileUrl(s.id)}" target="_blank" rel="noopener" title="${U.esc(s.name)} [${s.id}]">${U.esc(s.name)}</a>${lvl}`;
  }

  /* After each render, fetch FF for any seller on screen we don't have yet (one call for up to 205). */
  let ffTimer = null;
  function queueFF() {
    clearTimeout(ffTimer);
    ffTimer = setTimeout(async () => {
      if (bz.ffBusy) return;
      // after a rejected key, wait until a different key is saved instead of retrying every render
      const keyNow = Settings.get('ffKey', '') || Settings.get('apiKey', '');
      if (bz.ffBadKey && bz.ffBadKey === keyNow) return;
      const ids = [...new Set([...document.querySelectorAll('#tab-bazaar [data-seller]')].map(e => +e.dataset.seller))]
        .filter(id => !bz.ff[id] || now() - bz.ff[id].t > 3600)
        .slice(0, 205);
      if (!ids.length) return;
      bz.ffBusy = true;
      try {
        const got = await API.ffStats(ids);
        ids.forEach(id => { bz.ff[id] = { t: now(), f: got[id] || null }; });
        bz.ffError = null;
        bz.ffBadKey = null;
      } catch (e) {
        bz.ffBadKey = keyNow;                    // retried automatically once the key changes
        bz.ffError = e.message;
        U.status('FF Scouter: ' + e.message + '. Check Settings → FF Scouter key.', 0, true);
      } finally {
        bz.ffBusy = false;
      }
      renderAll();
    }, 250);
  }
  function actions(id, itemId, watched) {
    return `<span class="actions">
      <a href="#" data-watch="${id}" data-item="${itemId}" title="${watched ? 'Stop watching' : 'Watch this seller’s stock'}">${watched ? '★' : '☆'}</a>
      <a href="${bazaarUrl(id)}" target="_blank" rel="noopener">Bazaar</a>
      <a href="${U.attackUrl(id)}" target="_blank" rel="noopener">Attack</a></span>`;
  }
  function passesFilters(id) {
    const c = bz.profiles[id];
    if (!c) return true;                   // not looked up yet: can't filter
    const h = hide(), p = c.p;
    const st = p.status && p.status.state;
    if (h.hosp && ['Hospital', 'Jail', 'Federal'].includes(st)) return false;
    if (h.travel && ['Traveling', 'Abroad'].includes(st)) return false;
    if (h.online && p.last_action && p.last_action.status === 'Online') return false;
    return true;
  }
  const isWatched = (id, itemId) => watch().some(w => w.id === id && w.itemId === itemId);

  /* ---------------- item chips ---------------- */
  function renderChips() {
    $('bzChips').innerHTML = watchedItems().map(id =>
      `<span class="chip ${id === bz.current ? 'on' : ''}" data-item="${id}">${U.esc(itemName(id))}<b data-remove="${id}" title="Remove">×</b></span>`).join('');
  }

  function addItem() {
    const q = $('bzItemSearch').value.trim().toLowerCase();
    if (!q) return;
    const it = bz.items.find(i => i.name.toLowerCase() === q) || bz.items.find(i => i.name.toLowerCase().includes(q));
    if (!it) { U.status('No tradable item called "' + $('bzItemSearch').value + '"', 0, true); return; }
    const list = watchedItems();
    if (!list.includes(it.id)) { list.push(it.id); Settings.set('bzItems', list); }
    $('bzItemSearch').value = '';
    selectItem(it.id);
  }

  /* ---------------- top sellers ---------------- */
  function selectItem(id) {
    bz.current = id;
    renderChips();
    // listings, then the top sellers' status straight away
    guarded(async () => { await listings(id); await lookupCurrent(); });
  }

  function topSellers() {
    const c = bz.listings[bz.current];
    if (!c) return [];
    const by = Settings.get('bzRank', 'value');
    return sellersOf(c.data).sort((a, b) => by === 'qty' ? b.qty - a.qty : b.value - a.value);
  }

  function renderTop() {
    const c = bz.listings[bz.current];
    const info = $('bzInfo');
    if (!c) {
      info.textContent = bz.current ? '' : 'Pick an item above to see who is selling it in their bazaar.';
      $('bzTop').querySelector('tbody').innerHTML = '';
      return;
    }
    const d = c.data;
    const all = topSellers();
    const n = Settings.get('bzTopN', 10);
    const rows = all.filter(s => passesFilters(s.id)).slice(0, n);
    info.innerHTML = `<strong>${U.esc(d.item_name || itemName(bz.current))}</strong> · market ${U.fmtMoney(d.market_price || 0)}
      · bazaar average ${U.fmtMoney(d.bazaar_average || 0)} · ${all.length.toLocaleString('en-GB')} sellers
      · TornW3B data from ${d.generated_at ? U.fmtAgo(d.generated_at) : '?'}
      <span title="Listings priced over ${PARKED_FACTOR}× the market price aren't really for sale, so they're left out.">· overpriced listings ignored</span>`;
    $('bzTop').querySelector('tbody').innerHTML = rows.map((s, i) => {
      const p = bz.profiles[s.id] && bz.profiles[s.id].p;
      return `<tr>
        <td class="num">${i + 1}</td>
        <td>${sellerCell(s)}</td>
        <td class="num">${s.qty.toLocaleString('en-GB')}</td>
        <td class="num">${U.fmtMoney(s.low)}</td>
        <td class="num money-out">${U.fmtCompact(s.value)}</td>
        <td class="num faction" title="Stock last changed ${s.updated ? U.fmtAgo(s.updated) : '?'}">${s.checked ? U.fmtAgo(s.checked) : '?'}</td>
        <td>${statusCell(p)}</td>
        <td>${onlineCell(p)}</td>
        <td class="num">${lifeCell(p)}</td>
        <td class="num">${nwCell(s.id)}</td>
        <td>${mugsCell(s.id)}</td>
        <td>${actions(s.id, bz.current, isWatched(s.id, bz.current))}</td></tr>`;
    }).join('') || `<tr><td colspan="12" class="emp-msg">No sellers left after the filters.</td></tr>`;
  }

  async function lookupCurrent() {
    if (!bz.current) return;
    await listings(bz.current);
    const n = Settings.get('bzTopN', 10);
    // look up enough sellers that the filtered top N can still be filled
    const ids = topSellers().slice(0, n * 2).map(s => s.id).filter(id => !bz.profiles[id] || now() - bz.profiles[id].t > PROFILE_CACHE_SECS);
    await lookupPlayers(ids, 'Looking up sellers');
  }
  function lookupTop() { guarded(lookupCurrent); }

  /* ---------------- watched sellers ---------------- */
  function toggleWatch(id, itemId) {
    let w = watch();
    if (w.some(x => x.id === id && x.itemId === itemId)) {
      w = w.filter(x => !(x.id === id && x.itemId === itemId));
    } else {
      const c = bz.listings[itemId];
      const s = c && sellersOf(c.data).find(x => x.id === id);
      w.push({ id, itemId, name: s ? s.name : String(id), qty: s ? s.qty : 0, start: s ? s.qty : 0,
        changedAt: null, drop: 0, low: s ? s.low : 0, seen: false, history: [] });
    }
    saveWatch(w);
    renderAll();
  }

  async function recheckWatch(silent) {
    const w = watch();
    if (!w.length) return;
    const items = [...new Set(w.map(x => x.itemId))];
    let drops = 0;
    for (const itemId of items) {
      if (!silent) U.status('Re-checking ' + itemName(itemId) + '…', 0);
      const d = await listings(itemId, true);
      const sellers = new Map(sellersOf(d).map(s => [s.id, s]));
      for (const x of w.filter(x => x.itemId === itemId)) {
        const s = sellers.get(x.id);
        const qty = s ? s.qty : 0;                        // gone from the list: sold out (or bazaar closed)
        if (qty < x.qty) {
          x.drop = x.qty - qty;
          x.dropValue = x.drop * (x.low || (s && s.low) || 0);
          x.changedAt = now();
          x.seen = false;
          x.history.unshift({ t: now(), from: x.qty, to: qty });
          x.history = x.history.slice(0, 10);
          drops++;
        } else if (qty > x.qty) {
          x.history.unshift({ t: now(), from: x.qty, to: qty });
          x.history = x.history.slice(0, 10);
        }
        x.qty = qty;
        if (s) { x.low = s.low; x.name = s.name; }
      }
    }
    saveWatch(w);
    await lookupPlayers(w.map(x => x.id).filter((id, i, a) => a.indexOf(id) === i), 'Checking watched sellers');
    Settings.set('bzLastCheck', now());
    if (drops) document.title = `(${drops}) Stock dropped · Mug Master`;
  }

  function renderWatch() {
    const w = watch();
    const last = Settings.get('bzLastCheck', 0);
    $('bzWatchNote').textContent = w.length
      ? `${w.length} watched · last re-checked ${last ? U.fmtAgo(last) : 'never'}`
      : 'Click ☆ Watch on a seller to track their stock here. A drop means they just sold something, so they have fresh cash.';
    $('bzWatch').querySelector('tbody').innerHTML = w.map(x => {
      const p = bz.profiles[x.id] && bz.profiles[x.id].p;
      const fresh = x.changedAt && !x.seen;
      const change = x.changedAt
        ? `<span class="st-bad">▼ ${x.drop}</span> <span class="faction">${U.fmtAgo(x.changedAt)}${x.dropValue ? ' · ~' + U.fmtCompact(x.dropValue) : ''}</span>`
        : '<span class="faction">no sales seen</span>';
      return `<tr class="${fresh ? 'dropped' : ''}" data-row="${x.id}:${x.itemId}">
        <td>${sellerCell(x)}</td>
        <td>${U.esc(itemName(x.itemId))}</td>
        <td class="num">${x.qty.toLocaleString('en-GB')} <span class="faction">of ${x.start}</span></td>
        <td>${change}</td>
        <td>${statusCell(p)}</td>
        <td>${onlineCell(p)}</td>
        <td class="num">${lifeCell(p)}</td>
        <td>${actions(x.id, x.itemId, true)}</td></tr>`;
    }).join('');
    $('bzWatchWrap').classList.toggle('hidden', !w.length);
  }

  function setAuto() {
    clearInterval(bz.timer);
    const mins = Settings.get('bzAuto', 0);
    $('bzAuto').value = mins;
    if (!mins) return;
    bz.timer = setInterval(() => {
      // only while the Bazaar Sales tab is showing, and nothing else is running
      if (!$('tab-bazaar').classList.contains('active') || bz.busy || U.isBusy()) return;
      guarded(() => recheckWatch(true));
    }, mins * 60000);
  }

  /* ---------------- bulk scan ---------------- */
  function scan() {
    guarded(async () => {
      const min = (parseFloat($('bzMin').value) || 0) * 1e6;
      Settings.set('bzMinM', parseFloat($('bzMin').value) || 0);
      const out = [];
      const items = watchedItems();
      for (let i = 0; i < items.length; i++) {
        U.status(`Scanning ${itemName(items[i])} (${i + 1} of ${items.length})…`, i / items.length);
        const d = await listings(items[i]);
        sellersOf(d).filter(s => s.value >= min).forEach(s => out.push(Object.assign({ itemId: items[i] }, s)));
      }
      bz.scan = out.sort((a, b) => b.value - a.value);
      // status for the biggest ones only, to keep API use sensible
      await lookupPlayers([...new Set(bz.scan.slice(0, 20).map(s => s.id))], 'Looking up sellers');
    });
  }

  function renderScan() {
    const min = Settings.get('bzMinM', 100);
    $('bzScanNote').textContent = bz.scan.length
      ? `${bz.scan.length} bazaar stocks worth ${U.fmtCompact(min * 1e6)} or more across your ${watchedItems().length} items (status shown for the top 20).`
      : '';
    $('bzScan').querySelector('tbody').innerHTML = bz.scan.filter(s => passesFilters(s.id)).map(s => {
      const p = bz.profiles[s.id] && bz.profiles[s.id].p;
      return `<tr>
        <td>${U.esc(itemName(s.itemId))}</td>
        <td>${sellerCell(s)}</td>
        <td class="num">${s.qty.toLocaleString('en-GB')}</td>
        <td class="num">${U.fmtMoney(s.low)}</td>
        <td class="num money-out">${U.fmtCompact(s.value)}</td>
        <td>${statusCell(p)}</td>
        <td>${onlineCell(p)}</td>
        <td class="num">${nwCell(s.id)}</td>
        <td>${actions(s.id, s.itemId, isWatched(s.id, s.itemId))}</td></tr>`;
    }).join('');
    $('bzScanWrap').classList.toggle('hidden', !bz.scan.length);
  }

  function renderAll() { renderChips(); renderTop(); renderWatch(); renderScan(); queueFF(); }

  /* ---------------- wiring ---------------- */
  function bind() {
    $('bzAdd').addEventListener('click', addItem);
    $('bzItemSearch').addEventListener('keydown', e => { if (e.key === 'Enter') addItem(); });
    $('bzChips').addEventListener('click', e => {
      const rm = e.target.closest('[data-remove]');
      if (rm) {
        const id = +rm.dataset.remove;
        Settings.set('bzItems', watchedItems().filter(x => x !== id));
        if (bz.current === id) bz.current = null;
        renderAll();
        return;
      }
      const c = e.target.closest('[data-item]');
      if (c) selectItem(+c.dataset.item);
    });
    $('bzRank').value = Settings.get('bzRank', 'value');
    $('bzRank').addEventListener('change', e => { Settings.set('bzRank', e.target.value); renderTop(); queueFF(); lookupTop(); });
    $('bzTopN').value = Settings.get('bzTopN', 10);
    $('bzTopN').addEventListener('change', e => { Settings.set('bzTopN', +e.target.value); renderTop(); queueFF(); lookupTop(); });
    $('bzLookup').addEventListener('click', () => { if (bz.current) lookupTop(); else U.status('Pick an item first.', 0, true); });
    $('bzRefresh').addEventListener('click', () => { if (bz.current) guarded(() => listings(bz.current, true)); });

    const h = hide();
    ['hosp', 'travel', 'online'].forEach(k => {
      const cb = $('bzHide-' + k);
      cb.checked = !!h[k];
      cb.addEventListener('change', () => { const x = hide(); x[k] = cb.checked; Settings.set('bzHide', x); renderAll(); });
    });

    $('tab-bazaar').addEventListener('click', e => {
      const a = e.target.closest('[data-watch]');
      if (a) { e.preventDefault(); toggleWatch(+a.dataset.watch, +a.dataset.item); return; }
      const row = e.target.closest('tr.dropped');
      if (row && !e.target.closest('a')) {            // clicking a highlighted row marks it as seen
        const [id, itemId] = row.dataset.row.split(':').map(Number);
        const w = watch(); const x = w.find(y => y.id === id && y.itemId === itemId);
        if (x) { x.seen = true; saveWatch(w); }
        if (!watch().some(y => y.changedAt && !y.seen)) document.title = 'Mug Master';
        renderWatch();
      }
    });
    $('bzRecheck').addEventListener('click', () => guarded(() => recheckWatch(false)));
    $('bzAuto').addEventListener('change', e => { Settings.set('bzAuto', +e.target.value); setAuto(); });
    $('bzMin').value = Settings.get('bzMinM', 100);
    $('bzScanBtn').addEventListener('click', scan);

    setInterval(() => {
      document.querySelectorAll('#tab-bazaar [data-until]').forEach(el => { el.textContent = countdown(+el.dataset.until); });
    }, 1000);

    $('mainTabs').addEventListener('click', e => { if (e.target.closest('[data-tab="bazaar"]')) start(); });
  }

  async function start() {
    if (bz.started) return;
    if (!Settings.get('apiKey', '')) { $('bzInfo').textContent = 'Add your API key in Settings first.'; return; }
    bz.started = true;
    try { await loadItems(); }
    catch (e) { bz.started = false; U.status("Couldn't load the item list: " + e.message, 0, true); }
    renderAll();
    if (!bz.current && watchedItems().length) selectItem(watchedItems()[0]);
  }

  bind();
  setAuto();
  renderAll();
})();
