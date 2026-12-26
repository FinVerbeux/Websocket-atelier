(() => {
  const Native = window.WebSocket, nativeSend = Native.prototype.send;
  const realAdd = Native.prototype.addEventListener, realRemove = Native.prototype.removeEventListener;
  const uid = Math.random().toString(36).slice(2, 8);
  const socks = new Map(), ids = new WeakMap(), buffer = [];
  let n = 0, seq = 0, guard = false, rules = [];
  const post = msg => window.postMessage({ __wsa: 'page', msg }, '*');
  const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join(' ');

  async function log(ws, dir, data, extra) {
    const ev = Object.assign({ kind: 'frame', id: uid + ':' + (++seq), sock: ids.get(ws), url: ws.url, dir, t: Date.now(), bin: false }, extra);
    if (typeof data !== 'string' && dir !== 'sys') {
      ev.bin = true;
      const buf = data instanceof Blob ? await data.arrayBuffer()
        : ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;
      data = hex(buf);
    }
    ev.data = data;
    buffer.push(ev); if (buffer.length > 1000) buffer.shift();
    post(ev);
  }

  // --- moteur de règles (match & replace / block), appliqué aux deux sens ---
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  function setPath(o, p, v) {
    const ks = p.split('.'); let cur = o;
    for (let i = 0; i < ks.length - 1; i++) { cur = cur?.[ks[i]]; if (cur == null) return false; }
    if (cur == null) return false;
    cur[ks.at(-1)] = v; return true;
  }
  const applyVars = s => s.replace('{{ts}}', Date.now()).replace('{{uuid}}', crypto.randomUUID());
  function applyRules(dir, raw) {
    if (typeof raw !== 'string') return { data: raw, changed: false, blocked: false };
    let data = raw, changed = false, label;
    for (const r of rules) {
      if (!r.enabled || (r.dir !== 'both' && r.dir !== dir)) continue;
      if (r.target === 'text') {
        const m = /^\/(.*)\/([a-z]*)$/i.exec(r.find || '');
        const re = m ? new RegExp(m[1], m[2].includes('g') ? m[2] : m[2] + 'g') : null;
        const hit = re ? re.test(data) : !!(r.find && data.includes(r.find));
        if (re) re.lastIndex = 0;
        if (!hit) continue;
        if (r.action === 'block') return { data, changed, blocked: true, label: r.label || 'bloqué' };
        data = re ? data.replace(re, applyVars(r.replace ?? '')) : data.split(r.find).join(applyVars(r.replace ?? ''));
        changed = true; label = r.label || 'texte modifié';
      } else {
        const m = /^(\d*)([[{].*)$/s.exec(data);
        if (!m) continue;
        let json; try { json = JSON.parse(m[2]); } catch { continue; }
        const cur = getPath(json, r.field || '');
        if (cur === undefined) continue;
        if (r.find && String(cur) !== r.find) continue;
        if (r.action === 'block') return { data, changed, blocked: true, label: r.label || `bloqué (${r.field})` };
        if (setPath(json, r.field, applyVars(r.replace ?? ''))) { data = m[1] + JSON.stringify(json); changed = true; label = r.label || `${r.field} → ${r.replace}`; }
      }
    }
    return { data, changed, blocked: false, label };
  }

  function hook(ws) {
    if (ids.has(ws)) return;
    const id = uid + '-' + (++n); ids.set(ws, id); socks.set(id, ws);
    const listeners = new Set();
    let onmessageProp = null;
    ws.addEventListener = (type, l, o) => type === 'message' ? listeners.add(l) : realAdd.call(ws, type, l, o);
    ws.removeEventListener = (type, l, o) => type === 'message' ? listeners.delete(l) : realRemove.call(ws, type, l, o);
    Object.defineProperty(ws, 'onmessage', { configurable: true, get: () => onmessageProp, set: v => { onmessageProp = v; } });

    realAdd.call(ws, 'open', () => log(ws, 'sys', 'connexion ouverte'));
    realAdd.call(ws, 'error', () => log(ws, 'sys', 'erreur socket', { error: true }));
    realAdd.call(ws, 'close', e => { log(ws, 'sys', 'fermée (' + e.code + ') ' + e.reason, { code: e.code, reason: e.reason }); socks.delete(id); });
    realAdd.call(ws, 'message', e => {
      const r = applyRules('in', e.data);
      if (r.blocked) return log(ws, 'sys', `message reçu bloqué par une règle (${r.label})`, { blocked: true });
      log(ws, 'in', r.data, r.changed ? { rule: r.label } : {});
      const ev = r.changed ? new MessageEvent('message', { data: r.data, origin: e.origin, lastEventId: e.lastEventId }) : e;
      try { onmessageProp?.call(ws, ev); } catch {}
      listeners.forEach(l => { try { (typeof l === 'function' ? l.call(ws, ev) : l.handleEvent(ev)); } catch {} });
    });
  }
  Native.prototype.send = function (data) {
    hook(this);
    const r = applyRules('out', data);
    if (r.blocked) return log(this, 'sys', `envoi bloqué par une règle (${r.label})`, { blocked: true });
    const result = nativeSend.call(this, r.data);
    log(this, 'out', r.data, r.changed ? { rule: r.label } : {});
    return result;
  };
  window.WebSocket = new Proxy(Native, {
    construct(T, args, NT) { const ws = Reflect.construct(T, args, NT); hook(ws); return ws; }
  });

  addEventListener('message', e => {
    if (e.source !== window || e.data?.__wsa !== 'cmd') return;
    const c = e.data.cmd;
    if (c.type === 'dump') buffer.forEach(post);
    if (c.type === 'guard') guard = c.on;
    if (c.type === 'rules') rules = c.rules || [];
    if (c.type === 'send') {
      const ws = socks.get(c.sock);
      if (ws?.readyState !== 1) return;
      ws.send(c.hex ? new Uint8Array(c.hex).buffer : c.data);
    }
  });
  addEventListener('beforeunload', e => { if (guard) { e.preventDefault(); e.returnValue = ''; } });
  addEventListener('pagehide', () => { if (n) post({ kind: 'unload' }); });
  post({ kind: 'ready' });
})();
