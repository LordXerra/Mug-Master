/* Mug Master - Torn API v2 client.
 * Every call goes through one throttled queue so we never exceed the
 * calls-per-minute setting, however many lookups are waiting. */
(function () {
  const BASE = 'https://api.torn.com/v2';
  let lastCall = 0;
  let w3bLast = 0;
  let chain = Promise.resolve();

  class ApiError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  function interval() {
    const perMin = MM.Settings.get('rate', 60);
    return Math.ceil(60000 / perMin);
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  async function rawGet(path, params, keyName) {
    const key = MM.Settings.get(keyName || 'apiKey', '');
    if (!key) throw new ApiError(2, keyName === 'logKey' ? 'No Full access key set.' : 'No API key set. Add one in Settings.');
    const url = new URL(BASE + path);
    Object.entries(params || {}).forEach(([k, v]) => { if (v !== undefined && v !== null) url.searchParams.set(k, v); });
    url.searchParams.set('comment', 'MugMaster');
    url.searchParams.set('key', key);
    const res = await fetch(url.toString());
    if (!res.ok) throw new ApiError(0, 'Torn API returned HTTP ' + res.status);
    const data = await res.json();
    if (data && data.error) throw new ApiError(data.error.code, data.error.error || 'Torn API error');
    return data;
  }

  /* Queue a call; resolves when it has run. Retries once on rate-limit (code 5). */
  function get(path, params, keyName) {
    const run = async () => {
      const wait = lastCall + interval() - Date.now();
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      try {
        return await rawGet(path, params, keyName);
      } catch (e) {
        if (e.code === 5) {          // too many requests - back off and retry once
          await sleep(30000);
          lastCall = Date.now();
          return rawGet(path, params, keyName);
        }
        throw e;
      }
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  }

  const API = {
    ApiError,
    me() { return get('/user/basic'); },
    /* One page (max 100) of the player's attacks, newest first, up to and including time 'to'. */
    attacks(to) {
      // timestamp makes each page a fresh request, so Torn's 29-second cache can't hand back a stale page
      return get('/user/attacks', { limit: 100, sort: 'DESC', to, timestamp: Math.floor(Date.now() / 1000) });
    },
    /* Lifetime mug stats, used to show how much of the history Mug Master holds. */
    /* Pass 'at' (a unix time) to get the values as they stood on that day. */
    mugStats(at) {
      return get('/user/personalstats', { stat: 'moneymugged,largestmug', timestamp: at });
    },
    /* Proves the Full access key can read the personal log. */
    checkLogKey() { return get('/user/log', { limit: 1, timestamp: Math.floor(Date.now() / 1000) }, 'logKey'); },
    /* Every log type Torn has (id + title). */
    logTypes() { return get('/torn/logtypes'); },
    /* Your personal log, filtered to the given log type ids. Uses the separate Full access key.
     * First page: pass 'to'. Following pages: pass the 'nanostamp' cursor from the previous page. */
    userLog(ids, from, to, nanostamp) {
      return get('/user/log', { log: ids.join(','), limit: 100, from, to: nanostamp ? undefined : to, nanostamp, timestamp: Math.floor(Date.now() / 1000) }, 'logKey');
    },
    /* ---- companies ---- */
    companyTypes() { return get('/torn/companies'); },
    /* One page (max 100) of the companies of a type. Torn caches these globally for an hour. */
    companiesOfType(typeId, offset) { return get(`/company/${typeId}/companies`, { limit: 100, offset }); },
    employees(companyId) { return get(`/company/${companyId}/employees`, { timestamp: Math.floor(Date.now() / 1000) }); },

    /* ---- players ---- */
    /* Status, last online, life etc. for any player. */
    profile(id) { return get('/user', { id, selections: 'profile', timestamp: Math.floor(Date.now() / 1000) }); },
    /* Last known net worth: { value, ts } or null. */
    async networth(id) {
      const d = await get(`/user/${id}/personalstats`, { stat: 'networth' });
      const ps = d.personalstats;
      const hit = Array.isArray(ps) ? ps.find(x => x.name === 'networth') : null;
      return hit ? { value: hit.value, ts: hit.timestamp || null } : null;
    },

    /* ---- poker ---- */
    pokerTables() { return get('/torn/pokertables', { timestamp: Math.floor(Date.now() / 1000) }); },

    /* ---- items ---- */
    allItems() { return get('/torn/items'); },

    /* TornW3B (weav3r.dev) community bazaar tracker: every bazaar listing of an item, 100 per page.
     * Separate service, no key needed, own simple spacing so we never hammer it. */
    async bazaarListings(itemId) {
      const all = [];
      let meta = null;
      for (let page = 1; page <= 30; page++) {
        const wait = w3bLast + 700 - Date.now();
        if (wait > 0) await sleep(wait);
        w3bLast = Date.now();
        const res = await fetch(`https://weav3r.dev/api/marketplace/${itemId}?page=${page}`);
        if (!res.ok) throw new ApiError(0, 'TornW3B returned HTTP ' + res.status);
        const d = await res.json();
        meta = meta || d;
        all.push(...(d.listings || []));
        if (!d.has_more) break;
      }
      return { item_id: itemId, item_name: meta && meta.item_name, market_price: meta && meta.market_price,
        bazaar_average: meta && meta.bazaar_average, generated_at: meta && meta.generated_at, listings: all };
    },

    /* FF Scouter estimates for up to 205 players. Uses the FF Scouter key if set, else the main key.
     * Separate service with its own limits, so it doesn't go through the Torn queue. */
    async ffStats(ids) {
      const key = MM.Settings.get('ffKey', '') || MM.Settings.get('apiKey', '');
      if (!key || !ids.length) return {};
      const url = 'https://ffscouter.com/api/v1/get-stats?key=' + encodeURIComponent(key) + '&targets=' + ids.slice(0, 205).join(',');
      const res = await fetch(url);
      const data = await res.json();
      if (!Array.isArray(data)) throw new ApiError(data && data.code, (data && data.error) || 'FF Scouter error');
      const out = {};
      data.forEach(p => { out[p.player_id] = p; });
      return out;
    },

    /* Detailed log for a single attack; newest entries first so the mug line is near the top. */
    attackLog(code) {
      return get('/torn/attacklog', { log: code, sort: 'DESC' });
    },
  };

  window.MM.API = API;
})();
