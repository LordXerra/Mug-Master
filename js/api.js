/* Mug Master - Torn API v2 client.
 * Every call goes through one throttled queue so we never exceed the
 * calls-per-minute setting, however many lookups are waiting. */
(function () {
  const BASE = 'https://api.torn.com/v2';
  let lastCall = 0;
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
    /* Detailed log for a single attack; newest entries first so the mug line is near the top. */
    attackLog(code) {
      return get('/torn/attacklog', { log: code, sort: 'DESC' });
    },
  };

  window.MM.API = API;
})();
