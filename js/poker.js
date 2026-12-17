/* Mug Master - Poker tab.
 * Torn's API lists active poker tables (name, blinds, seats filled, speed) but
 * not who is sitting at them. This shows the tables so you can pick a busy,
 * high-stakes one; the userscript does the per-player work at the table. */
(function () {
  const { Settings, API } = MM;
  const U = MM.ui;
  const $ = id => document.getElementById(id);
  const REFRESH_SECS = 60;

  let tables = [], fetchedAt = 0, timer = null, busy = false;

  function render() {
    const hideEmpty = $('pkHideEmpty').checked;
    const minBB = +$('pkMinBB').value;
    const rows = tables
      .filter(t => !hideEmpty || (t.players && t.players.current > 0))
      .filter(t => (t.blinds ? t.blinds.big : 0) >= minBB)
      .sort((a, b) => (b.blinds.big - a.blinds.big) || (b.players.current - a.players.current));
    $('pkTable').querySelector('tbody').innerHTML = rows.map(t => {
      const cur = t.players.current, max = t.players.maximum || 1;
      return `<tr>
        <td>${U.esc(t.name)}</td>
        <td class="num">${U.fmtMoney(t.blinds.small)}</td>
        <td class="num"><b>${U.fmtMoney(t.blinds.big)}</b></td>
        <td><span class="seats"><span class="bar"><i style="width:${Math.round(cur / max * 100)}%"></i></span>${cur} / ${max}</span></td>
        <td class="num">${t.speed ?? ''}</td>
      </tr>`;
    }).join('') || `<tr><td colspan="5" class="faction">No tables match.</td></tr>`;
    const seated = tables.reduce((n, t) => n + (t.players ? t.players.current : 0), 0);
    $('pkNote').textContent = fetchedAt
      ? `${tables.length} tables · ${seated} players seated · updated ${U.fmtAgo(fetchedAt)} · refreshes every minute while this tab is open`
      : '';
  }

  async function load() {
    if (busy) return;
    if (!Settings.get('apiKey', '')) { $('pkNote').textContent = 'Add your API key in Settings first.'; return; }
    busy = true;
    try {
      const d = await API.pokerTables();
      tables = (d.pokertables || []).filter(t => t && t.blinds && t.players);
      fetchedAt = Math.floor(Date.now() / 1000);
      render();
    } catch (e) {
      $('pkNote').textContent = 'Could not load tables: ' + e.message;
    } finally { busy = false; }
  }

  function start() {
    load();
    clearInterval(timer);
    timer = setInterval(() => { if ($('tab-poker').classList.contains('active') && !U.isBusy()) load(); }, REFRESH_SECS * 1000);
  }

  $('pkHideEmpty').checked = Settings.get('pkHideEmpty', true);
  $('pkMinBB').value = String(Settings.get('pkMinBB', 0));
  $('pkHideEmpty').addEventListener('change', e => { Settings.set('pkHideEmpty', e.target.checked); render(); });
  $('pkMinBB').addEventListener('change', e => { Settings.set('pkMinBB', +e.target.value); render(); });
  $('pkRefresh').addEventListener('click', load);
  $('mainTabs').addEventListener('click', e => { if (e.target.closest('[data-tab="poker"]')) start(); });
  if ($('tab-poker').classList.contains('active')) start();
})();
