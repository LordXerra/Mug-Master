/* Mug Master - Companies tab.
 * Pick company types, list their companies (filtered by stars), and open one
 * to see its employees with status, last online, FF Scouter estimates and
 * your mug history with each. */
(function () {
  const { DB, Settings, API } = MM;
  const U = MM.ui;
  const $ = id => document.getElementById(id);
  const now = () => Math.floor(Date.now() / 1000);

  const TYPES_CACHE_SECS = 7 * 86400;     // company types hardly ever change
  const LIST_CACHE_SECS = 3600;           // Torn caches company lists for an hour anyway
  const EMP_CACHE_SECS = 60;

  const co = {
    types: [],
    companies: [],
    sort: { key: 'rating', asc: false },
    open: null,          // company id whose employees are shown
    emp: {},             // companyId -> { t, list, ff, ffError }
    loading: false,
    started: false,
  };

  const selected = () => new Set(Settings.get('coTypes', []));
  const minStars = () => Settings.get('coMinStars', 7);
  const companyUrl = id => 'https://www.torn.com/joblist.php#/p=corpinfo&ID=' + id;

  /* ---------------- company types ---------------- */
  async function loadTypes() {
    let cached = await DB.kvGet('companyTypes');
    if (!cached || now() - cached.t > TYPES_CACHE_SECS) {
      const d = await API.companyTypes();
      const list = (d.companies || []).map(c => ({ id: c.id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name));
      cached = { t: now(), list };
      await DB.kvSet('companyTypes', cached);
    }
    co.types = cached.list;
    renderTypes();
  }

  function renderTypes() {
    const sel = selected();
    $('coTypes').innerHTML = co.types.map(t =>
      `<button class="chip ${sel.has(t.id) ? 'on' : ''}" data-type="${t.id}">${U.esc(t.name)}</button>`).join('');
    $('coTypeCount').textContent = sel.size ? sel.size + ' selected' : 'none selected';
  }

  /* ---------------- company lists ---------------- */
  function slimCompany(c) {
    return {
      id: c.id, name: c.name, typeId: c.type.id, typeName: c.type.name, rating: c.rating,
      hired: c.employees.hired, capacity: c.employees.capacity,
      daily: c.income.daily, weekly: c.income.weekly, daysOld: c.days_old,
      director: c.director ? { id: c.director.id, name: c.director.name, la: c.director.last_action } : null,
    };
  }

  async function loadType(typeId, force) {
    const key = 'companies:' + typeId;
    const cached = await DB.kvGet(key);
    if (!force && cached && now() - cached.t < LIST_CACHE_SECS) return cached.list;
    const list = [];
    let offset = 0;
    const name = (co.types.find(t => t.id === typeId) || {}).name || 'companies';
    for (;;) {
      U.status(`Loading ${name}… ${list.length} companies so far`, 0);
      const d = await API.companiesOfType(typeId, offset);
      const rows = d.companies || [];
      list.push(...rows.map(slimCompany));
      const total = d._metadata && d._metadata.total;
      offset += rows.length;
      if (rows.length < 100 || (total && offset >= total)) break;
    }
    await DB.kvSet(key, { t: now(), list });
    return list;
  }

  async function loadCompanies(force) {
    if (co.loading || U.isBusy()) return;
    const sel = [...selected()];
    if (!sel.length) { co.companies = []; renderCompanies(); return; }
    if (!Settings.get('apiKey', '')) { U.status('Add your API key in Settings first.', 0, true); return; }
    co.loading = true;
    $('coLoad').disabled = true;
    try {
      const all = [];
      for (let i = 0; i < sel.length; i++) {
        all.push(...await loadType(sel[i], force));
        U.status('Loading companies…', (i + 1) / sel.length);
      }
      co.companies = all;
      Settings.set('coLoadedAt', now());
      U.status('');
    } catch (e) {
      U.status('Loading companies failed: ' + e.message, 0, true);
    } finally {
      co.loading = false;
      $('coLoad').disabled = false;
      renderCompanies();
    }
  }

  /* ---------------- company table ---------------- */
  const COLS = [
    { key: 'name', label: 'Company' },
    { key: 'typeName', label: 'Type' },
    { key: 'rating', label: 'Stars', num: true },
    { key: 'hired', label: 'Staff', num: true },
    { key: 'daily', label: 'Daily income', num: true },
    { key: 'weekly', label: 'Weekly income', num: true },
    { key: 'director', label: 'Director' },
    { key: 'daysOld', label: 'Age', num: true },
  ];

  function visibleCompanies() {
    const q = $('coSearch').value.trim().toLowerCase();
    const min = minStars();
    const s = co.sort, dir = s.asc ? 1 : -1;
    return co.companies
      .filter(c => c.rating >= min && (!q || c.name.toLowerCase().includes(q) || String(c.id) === q))
      .sort((a, b) => {
        let x = a[s.key], y = b[s.key];
        if (s.key === 'director') { x = a.director ? a.director.name : ''; y = b.director ? b.director.name : ''; }
        if (typeof x === 'string') return x.localeCompare(y) * dir;
        return ((x ?? -1) - (y ?? -1)) * dir || (b.daily - a.daily);
      });
  }

  function laCell(la) {
    if (!la) return '';
    const cls = la.status === 'Online' ? 'st-good' : la.status === 'Idle' ? 'st-warn' : 'st-dim';
    return `<span class="${cls}">${U.esc(la.status)}</span> <span class="faction">${la.timestamp ? U.fmtAgo(la.timestamp) : U.esc(la.relative || '')}</span>`;
  }

  function renderCompanies() {
    const rows = visibleCompanies();
    const table = $('coTable');
    table.querySelector('thead').innerHTML = '<tr>' + COLS.map(c =>
      `<th class="${c.num ? 'num' : ''} ${c.key === co.sort.key ? 'sorted' + (co.sort.asc ? ' asc' : '') : ''}" data-key="${c.key}">${c.label}</th>`).join('') + '</tr>';

    table.querySelector('tbody').innerHTML = rows.slice(0, 500).map(c => {
      const open = co.open === c.id;
      return `<tr class="co-row ${open ? 'open' : ''}" data-co="${c.id}">
        <td><span class="caret">${open ? '▾' : '▸'}</span> <a href="${companyUrl(c.id)}" target="_blank" rel="noopener">${U.esc(c.name)}</a></td>
        <td>${U.esc(c.typeName)}</td>
        <td class="num"><span class="stars">${c.rating}★</span></td>
        <td class="num">${c.hired}/${c.capacity}</td>
        <td class="num">${U.fmtMoney(c.daily)}</td>
        <td class="num">${U.fmtMoney(c.weekly)}</td>
        <td>${c.director ? `<a href="${U.profileUrl(c.director.id)}" target="_blank" rel="noopener">${U.esc(c.director.name)}</a> ${laCell(c.director.la)}` : ''}</td>
        <td class="num">${c.daysOld.toLocaleString('en-GB')}d</td></tr>` +
        (open ? `<tr class="emp-row"><td colspan="${COLS.length}" id="emp-${c.id}">${employeesHtml(c.id)}</td></tr>` : '');
    }).join('');

    const empty = $('coEmpty');
    const sel = selected();
    if (!rows.length) {
      empty.classList.remove('hidden');
      empty.textContent = !sel.size ? 'Pick one or more company types above, then press Load companies.'
        : !co.companies.length ? 'Press Load companies to fetch the selected types.'
        : 'No companies match these filters.';
    } else empty.classList.add('hidden');

    const shown = Math.min(rows.length, 500);
    const at = Settings.get('coLoadedAt', 0);
    $('coNote').textContent = co.companies.length
      ? `${shown.toLocaleString('en-GB')}${rows.length > 500 ? ' of ' + rows.length.toLocaleString('en-GB') : ''} companies shown, ` +
        `from ${co.companies.length.toLocaleString('en-GB')} loaded${at ? ' ' + U.fmtAgo(at) : ''}. Click a company to see its employees.`
      : '';
  }

  /* ---------------- employees ---------------- */
  async function openCompany(id) {
    co.open = co.open === id ? null : id;
    renderCompanies();
    if (co.open === null) return;
    const cached = co.emp[id];
    if (cached && now() - cached.t < EMP_CACHE_SECS) return;
    co.emp[id] = { t: now(), list: null };
    try {
      const d = await API.employees(id);
      const list = d.employees || [];
      co.emp[id] = { t: now(), list, ff: {} };
      if (co.open === id) fillEmployees(id);
      try { co.emp[id].ff = await API.ffStats(list.map(e => e.id)); }
      catch (e) { co.emp[id].ffError = e.message; }
    } catch (e) {
      co.emp[id] = { t: 0, error: e.message };
    }
    if (co.open === id) fillEmployees(id);
  }

  function fillEmployees(id) {
    const cell = $('emp-' + id);
    if (cell) cell.innerHTML = employeesHtml(id);
  }

  function statusCell(st) {
    if (!st) return '';
    const s = st.state;
    const cls = s === 'Okay' ? 'st-good' : (s === 'Hospital' || s === 'Jail' || s === 'Federal') ? 'st-bad' : 'st-warn';
    if ((s === 'Hospital' || s === 'Jail') && st.until) {
      return `<span class="${cls}">${s}</span> <span class="faction" data-until="${st.until}">${countdown(st.until)}</span>`;
    }
    return `<span class="${cls}">${U.esc(st.description || s)}</span>`;
  }

  function countdown(until) {
    let s = Math.max(0, until - now());
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    return (h ? h + 'h ' : '') + m + 'm ' + String(s).padStart(2, '0') + 's';
  }

  function ffCell(f) {
    if (!f || f.fair_fight == null) return '<span class="faction">–</span>';
    const v = f.fair_fight;
    const cls = v <= 2 ? 'ff-easy' : v <= 3.5 ? 'ff-mid' : 'ff-hard';
    return `<span class="ff ${cls}" title="${f.last_updated ? 'Updated ' + U.fmtAgo(f.last_updated) : ''}">${v.toFixed(2)}</span>`;
  }

  function employeesHtml(id) {
    const e = co.emp[id];
    if (!e || (!e.list && !e.error)) return '<div class="emp-msg">Loading employees…</div>';
    if (e.error) return `<div class="emp-msg err">Couldn't load employees: ${U.esc(e.error)}</div>`;

    const hide = Settings.get('coHide', { hosp: false, travel: false, online: false });
    const rank = st => st && st.state === 'Okay' ? 0 : 1;
    const ff = e.ff || {};
    const list = e.list
      .filter(p => !(hide.hosp && p.status && ['Hospital', 'Jail', 'Federal'].includes(p.status.state)))
      .filter(p => !(hide.travel && p.status && ['Traveling', 'Abroad'].includes(p.status.state)))
      .filter(p => !(hide.online && p.last_action && p.last_action.status === 'Online'))
      .sort((a, b) => rank(a.status) - rank(b.status) ||
        ((ff[a.id] && ff[a.id].fair_fight) ?? 99) - ((ff[b.id] && ff[b.id].fair_fight) ?? 99));

    const rows = list.map(p => {
      const f = ff[p.id];
      const m = U.mugsWith(p.id);
      const mugs = (m.out ? `<span class="money-out">${m.out}× ${U.fmtCompact(m.outTotal)}</span>` : '') +
        (m.inn ? ` <span class="money-in" title="They mugged you">↩ ${m.inn}× ${U.fmtCompact(m.innTotal)}</span>` : '');
      return `<tr>
        <td><a href="${U.profileUrl(p.id)}" target="_blank" rel="noopener">${U.esc(p.name)}</a> <span class="faction">[${p.id}]</span></td>
        <td>${U.esc(p.position && p.position.name)}</td>
        <td class="num">${p.days_in_company}d</td>
        <td>${statusCell(p.status)}</td>
        <td>${laCell(p.last_action)}</td>
        <td class="num">${ffCell(f)}</td>
        <td class="num">${f && f.bs_estimate_human ? U.esc(f.bs_estimate_human) : '<span class="faction">–</span>'}</td>
        <td>${mugs || '<span class="faction">–</span>'}</td>
        <td><span class="actions"><a href="${U.attackUrl(p.id)}" target="_blank" rel="noopener">Attack</a></span></td></tr>`;
    }).join('');

    const hiddenCount = e.list.length - list.length;
    const ffNote = e.ffError ? `<span class="err">FF Scouter: ${U.esc(e.ffError)}</span>`
      : `FF and stat estimates from FF Scouter.`;
    return `<div class="emp-head">
        <label><input type="checkbox" data-hide="hosp" ${hide.hosp ? 'checked' : ''}> Hide hospital / jail</label>
        <label><input type="checkbox" data-hide="travel" ${hide.travel ? 'checked' : ''}> Hide travelling / abroad</label>
        <label><input type="checkbox" data-hide="online" ${hide.online ? 'checked' : ''}> Hide online</label>
        <span class="emp-note">${e.list.length} employees${hiddenCount ? ', ' + hiddenCount + ' hidden' : ''} · ${ffNote}</span>
        <button class="btn small" data-reload="${id}">↻</button>
      </div>
      <table class="emp-table"><thead><tr>
        <th>Employee</th><th>Position</th><th class="num">In company</th><th>Status</th><th>Last online</th>
        <th class="num">FF</th><th class="num">Est. stats</th><th>Mugs</th><th></th>
      </tr></thead><tbody>${rows || '<tr><td colspan="9" class="emp-msg">Nobody left after the filters.</td></tr>'}</tbody></table>`;
  }

  /* ---------------- wiring ---------------- */
  function bind() {
    $('coTypes').addEventListener('click', e => {
      const b = e.target.closest('[data-type]'); if (!b) return;
      const sel = selected();
      const id = +b.dataset.type;
      sel.has(id) ? sel.delete(id) : sel.add(id);
      Settings.set('coTypes', [...sel]);
      renderTypes();
      // keep only loaded companies of still-selected types
      co.companies = co.companies.filter(c => sel.has(c.typeId));
      renderCompanies();
    });
    $('coStars').value = minStars();
    $('coStars').addEventListener('change', e => { Settings.set('coMinStars', +e.target.value); renderCompanies(); });
    $('coSearch').addEventListener('input', renderCompanies);
    $('coLoad').addEventListener('click', () => loadCompanies(false));
    $('coRefresh').addEventListener('click', () => loadCompanies(true));

    const table = $('coTable');
    table.querySelector('thead').addEventListener('click', e => {
      const th = e.target.closest('th[data-key]'); if (!th) return;
      const k = th.dataset.key;
      if (co.sort.key === k) co.sort.asc = !co.sort.asc;
      else { co.sort.key = k; co.sort.asc = k === 'name' || k === 'typeName' || k === 'director'; }
      renderCompanies();
    });
    table.querySelector('tbody').addEventListener('click', e => {
      if (e.target.closest('a')) return;                     // let links open
      const rel = e.target.closest('[data-reload]');
      if (rel) { const id = +rel.dataset.reload; delete co.emp[id]; co.open = null; openCompany(id); return; }
      const row = e.target.closest('tr.co-row');
      if (row) openCompany(+row.dataset.co);
    });
    table.querySelector('tbody').addEventListener('change', e => {
      const cb = e.target.closest('[data-hide]'); if (!cb) return;
      const hide = Settings.get('coHide', { hosp: false, travel: false, online: false });
      hide[cb.dataset.hide] = cb.checked;
      Settings.set('coHide', hide);
      if (co.open) fillEmployees(co.open);
    });

    // live hospital / jail countdowns
    setInterval(() => {
      document.querySelectorAll('#tab-companies [data-until]').forEach(el => { el.textContent = countdown(+el.dataset.until); });
    }, 1000);

    // first time the tab is opened: load types and any cached companies
    $('mainTabs').addEventListener('click', e => {
      const t = e.target.closest('[data-tab="companies"]');
      if (t) start();
    });
  }

  async function start() {
    if (co.started) return;
    co.started = true;
    if (!Settings.get('apiKey', '')) {
      $('coTypes').innerHTML = '<span class="faction">Add your API key in Settings to load company types.</span>';
      co.started = false;
      return;
    }
    try {
      await loadTypes();
      // show whatever is still cached without new calls
      const all = [];
      for (const id of selected()) {
        const c = await DB.kvGet('companies:' + id);
        if (c) all.push(...c.list);
      }
      co.companies = all;
      renderCompanies();
    } catch (e) {
      co.started = false;
      $('coTypes').innerHTML = `<span class="err">Couldn't load company types: ${U.esc(e.message)}</span>`;
    }
  }

  bind();
  renderCompanies();
})();
