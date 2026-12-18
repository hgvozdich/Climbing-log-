/* Supabase-backed storage for the climbing log.
   Exposes window.claude.use(name) with the same small surface the app already uses:
   db (collection().onSnapshot, doc().set/delete), assets (upload), downloads (save).
   Data is cached on the device and writes queue offline, then sync when back online. */
(() => {
  const CFG = window.APP_CONFIG || {};
  const sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  window.sb = sb;
  const COLLS = ['days', 'training', 'goals', 'places', 'settings', 'checks', 'beta'];
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d } catch { return d } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch {} }
  };
  const store = LS.get('store', Object.fromEntries(COLLS.map(c => [c, {}])));
  for (const c of COLLS) store[c] = store[c] || {};
  let outbox = LS.get('outbox', []);
  const subs = {};
  let uid = null, fresh = false;
  const signed = LS.get('signed', {});

  const snap = c => ({
    docs: Object.entries(store[c]).map(([id, data]) => ({ id, data: () => data })),
    metadata: { fromCache: !fresh, hasPendingWrites: outbox.length > 0 }
  });
  const emit = c => (subs[c] || []).forEach(f => { try { f(snap(c)) } catch (e) { console.error(e) } });
  const save = () => { LS.set('store', store); LS.set('outbox', outbox) };

  async function pull() {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from('docs').select('coll,id,data').range(from, from + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) break;
    }
    for (const c of COLLS) store[c] = {};
    for (const r of rows) if (store[r.coll]) store[r.coll][r.id] = r.data;
    for (const o of outbox) { if (o.op === 'set') store[o.coll][o.id] = o.data; else delete store[o.coll][o.id] }
    fresh = true; save(); COLLS.forEach(emit);
    signPhotos();
  }
  let flushing = false;
  async function flush() {
    if (flushing || !uid || !navigator.onLine) return;
    flushing = true;
    try {
      while (outbox.length) {
        const o = outbox[0];
        const q = o.op === 'set'
          ? sb.from('docs').upsert({ user_id: uid, coll: o.coll, id: o.id, data: o.data, updated_at: new Date().toISOString() })
          : sb.from('docs').delete().match({ coll: o.coll, id: o.id });
        const { error } = await q;
        if (error) { console.error(error); break }
        outbox.shift(); save();
      }
    } finally { flushing = false; setStatus() }
  }
  addEventListener('online', () => { flush(); pull().catch(() => {}) });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && uid) { flush(); pull().catch(() => {}) } });

  function setStatus() {
    const el = document.getElementById('sync'); if (!el) return;
    el.textContent = !navigator.onLine ? 'Offline: changes are saved on this phone and will sync later' : outbox.length ? `Syncing ${outbox.length} change${outbox.length > 1 ? 's' : ''}…` : '';
    el.hidden = !el.textContent;
  }
  addEventListener('offline', setStatus);

  const db = {
    collection: c => ({
      onSnapshot(next) { (subs[c] = subs[c] || []).push(next); setTimeout(() => next(snap(c))); return () => { subs[c] = subs[c].filter(f => f !== next) } }
    }),
    doc: p => {
      const [c, id] = p.split('/');
      return {
        async set(data) { store[c][id] = JSON.parse(JSON.stringify(data)); outbox = outbox.filter(o => !(o.coll === c && o.id === id)); outbox.push({ op: 'set', coll: c, id, data: store[c][id] }); save(); emit(c); setStatus(); flush() },
        async delete() { delete store[c][id]; outbox = outbox.filter(o => !(o.coll === c && o.id === id)); outbox.push({ op: 'del', coll: c, id }); save(); emit(c); setStatus(); flush() }
      }
    }
  };

  // photos: private bucket, shown through signed links that last a week
  window.photoUrl = id => (signed[id] && signed[id].exp > Date.now()) ? signed[id].url : '';
  async function signPhotos() {
    const ids = [...new Set(Object.values(store.days).flatMap(d => d.photos || []))].filter(id => !(signed[id] && signed[id].exp > Date.now() + 864e5));
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await sb.storage.from('photos').createSignedUrls(ids.slice(i, i + 100), 7 * 86400);
      if (error) { console.error(error); return }
      for (const r of data) if (r.signedUrl) signed[r.path] = { url: r.signedUrl, exp: Date.now() + 7 * 864e5 - 36e5 };
    }
    LS.set('signed', signed);
    if (ids.length) emit('days');
  }
  const assets = {
    async upload(blob) {
      if (!navigator.onLine) throw { message: 'Photos need a connection to upload.' };
      const path = `${uid}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const { error } = await sb.storage.from('photos').upload(path, blob, { contentType: blob.type || 'image/jpeg' });
      if (error) throw { message: error.message };
      const { data } = await sb.storage.from('photos').createSignedUrl(path, 7 * 86400);
      if (data) { signed[path] = { url: data.signedUrl, exp: Date.now() + 7 * 864e5 - 36e5 }; LS.set('signed', signed) }
      return { id: path };
    }
  };
  const downloads = {
    async save({ filename, data }) { const a = document.createElement('a'); a.href = URL.createObjectURL(data); a.download = filename; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 1000) }
  };

  // sign-in gate
  async function gate() {
    if (!document.body) await new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true }));
    return new Promise(resolve => {
      const box = document.createElement('div');
      box.id = 'gate';
      box.innerHTML = `<form id="gf" autocomplete="on"><h1>Climbing log</h1><p class="note">Sign in to load your log. You only need to do this once on each device.</p>
        <label>Email<input type="email" id="g-email" autocomplete="username" required></label>
        <label>Password<input type="password" id="g-pass" autocomplete="current-password" minlength="8" required></label>
        <div class="acts"><button class="btn" type="submit">Sign in</button><button class="btn ghost" type="button" id="g-new">Create account</button></div>
        <p class="note" id="g-msg" role="status"></p></form>`;
      document.body.append(box);
      const msg = t => box.querySelector('#g-msg').textContent = t;
      const val = () => [box.querySelector('#g-email').value.trim(), box.querySelector('#g-pass').value];
      box.querySelector('#gf').addEventListener('submit', async ev => {
        ev.preventDefault(); const [email, password] = val(); msg('Signing in…');
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error) return msg(error.message);
        box.remove(); resolve(data.user);
      });
      box.querySelector('#g-new').addEventListener('click', async () => {
        const [email, password] = val(); if (!email || password.length < 8) return msg('Enter your email and a password of at least 8 characters.');
        msg('Creating account…');
        const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } });
        if (error) return msg(error.message);
        if (data.session) { box.remove(); resolve(data.user) } else msg('Check your email and tap the confirmation link, then come back here and sign in.');
      });
    });
  }
  window.signOut = async () => { await sb.auth.signOut(); localStorage.clear(); location.reload() };

  const ready = (async () => {
    const { data } = await sb.auth.getSession();
    let user = data.session?.user;
    if (!user && !Object.keys(store.days).length) user = await gate();
    else if (!user && navigator.onLine) user = await gate();
    uid = user?.id || LS.get('uid', null); LS.set('uid', uid);
    setStatus();
    if (navigator.onLine) { await flush(); pull().catch(e => console.error(e)) }
    return true;
  })();

  window.claude = {
    async use(name) {
      await ready;
      return { db, assets, downloads }[name] || null;
    }
  };
})();
