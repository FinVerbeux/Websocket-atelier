const $ = id => document.getElementById(id);
let tab, frames = [], seen = new Set(), rec = null, timer = null, queued = false, audit = null;
let rules = [], favs = [];
chrome.storage.local.get(['wsaRules', 'wsaFavs', 'wsaSettings'], s => {
  rules = s.wsaRules || []; favs = s.wsaFavs || [];
  const set = s.wsaSettings || {};
  ['sugg', 'favs', 'rules', 'audit', 'repeat'].forEach(k => { if (set[k] === false) { $('show-' + k).checked = false; applyVisibility(k, false); } });
  renderRules(); renderFavs();
});

const MODULES = { sugg: 'mod-sugg', favs: 'mod-favs', rules: 'mod-rules', audit: 'mod-audit', repeat: 'repeatFields' };
function applyVisibility(key, shown) { $(MODULES[key]).hidden = !shown; }
$('settingsToggle').onclick = () => $('settingsPanel').hidden = !$('settingsPanel').hidden;
Object.keys(MODULES).forEach(k => $('show-' + k).onchange = () => {
  const shown = $('show-' + k).checked;
  applyVisibility(k, shown);
  chrome.storage.local.get('wsaSettings', ({ wsaSettings }) => chrome.storage.local.set({ wsaSettings: { ...wsaSettings, [k]: shown } }));
});
const stamp = () => new Date().toLocaleString('sv').replace(' ', '_').replaceAll(':', '-');
function download(name, text, type = 'text/plain') {
  const a = el('a', '', '');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function applyVars(raw, i) {
  return raw.replace(/"\{\{ts\}\}"|\{\{ts\}\}/g, Date.now()).replaceAll('{{uuid}}', crypto.randomUUID()).replaceAll('{{i}}', i);
}
function buildSendMsg(sock, raw) {
  const msg = { type: 'send', sock, data: raw };
  if (raw.startsWith('hex:')) {
    const h = raw.slice(4).replace(/\s/g, '');
    if (!/^([0-9a-f]{2})+$/i.test(h)) return null;
    msg.hex = h.match(/../g).map(x => parseInt(x, 16));
  }
  return msg;
}
const toTab = (msg, id = tab) => chrome.tabs.sendMessage(id, msg).catch(() => {});
const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, textContent: text });

// Gère le JSON pur et les préfixes type Socket.IO (42["evt",{...}])
function parse(s) {
  const m = /^(\d*)([\[{].*)$/s.exec(s);
  if (!m) return null;
  try { return { prefix: m[1], json: JSON.parse(m[2]) }; } catch { return null; }
}
function typeOf(f) {
  const p = !f.bin && parse(f.data);
  if (!p) return f.bin ? 'binaire' : f.data.slice(0, 20);
  const j = p.json;
  if (Array.isArray(j)) return String(typeof j[0] === 'string' ? j[0] : 'tableau');
  const k = ['type', 'event', 'action', 'cmd', 'op', 't', 'method'].find(k => j[k] !== undefined);
  return k ? String(j[k]) : Object.keys(j).sort().join('+');
}
const isPing = f => /^(ping|pong|heartbeat|[23])$/i.test(typeOf(f));

function visible() {
  const q = $('search').value.toLowerCase(), s = $('sock').value;
  return frames.filter(f => (!s || f.sock === s) && f.data.toLowerCase().includes(q) && !($('noping').checked && isPing(f)));
}

function templates() {
  const map = new Map();
  for (const f of frames) {
    if (f.dir === 'sys' || f.bin || ($('sock').value && f.sock !== $('sock').value)) continue;
    const key = f.dir + ' ' + typeOf(f);
    if (!map.has(key)) map.set(key, { dir: f.dir, name: typeOf(f), items: [] });
    map.get(key).items.push(f);
  }
  return [...map.values()];
}

// Construit une proposition : dernier exemple + valeurs dynamiques déduites
function suggest(t) {
  const last = t.items.at(-1), p = parse(last.data);
  if (!p) return { text: last.data, hint: '' };
  const latest = {};
  const walk = o => { for (const [k, v] of Object.entries(o || {})) v && typeof v === 'object' ? walk(v) : latest[k] = v; };
  frames.forEach(f => { const x = !f.bin && parse(f.data); if (x) walk(x.json); });
  const samples = t.items.map(f => parse(f.data)?.json).filter(Boolean);
  const notes = [];
  const fill = (o, path) => {
    for (const [k, v] of Object.entries(o)) {
      const here = [...path, k], values = samples.map(s => here.reduce((a, c) => a?.[c], s));
      if (v && typeof v === 'object') fill(v, here);
      else if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(v) && new Set(values).size > 1) { o[k] = '{{uuid}}'; notes.push(k + ' : UUID neuf'); }
      else if (typeof v === 'number' && v > 1.5e12 && v < 3e12) { o[k] = '{{ts}}'; notes.push(k + ' : horodatage'); }
      else if (values.length > 1 && values.every((x, i) => Number.isInteger(x) && (!i || x === values[i - 1] + 1))) { o[k] = v + 1; notes.push(k + ' : compteur +1'); }
      else if (/sid|session|token/i.test(k) && latest[k] !== undefined) { o[k] = latest[k]; notes.push(k + ' : dernière valeur vue'); }
      else if (new Set(values).size > 1) notes.push(k + ' : variable (' + [...new Set(values)].slice(-4).join(', ').slice(0, 60) + ')');
    }
  };
  const json = structuredClone(p.json);
  fill(json, []);
  if (t.dir === 'out') {
    const replies = {};
    t.items.forEach(f => {
      const r = frames.slice(frames.indexOf(f) + 1).find(x => x.sock === f.sock && x.dir === 'in' && x.t - f.t < 3000);
      if (r) replies[typeOf(r)] = (replies[typeOf(r)] || 0) + 1;
    });
    const best = Object.entries(replies).sort((a, b) => b[1] - a[1])[0];
    if (best) notes.unshift('Réponse probable : ' + best[0]);
  }
  return { text: p.prefix + JSON.stringify(json), hint: notes.join(' | ') };
}

function analyzeFields(samples, path = [], notes = []) {
  if (!samples.length || typeof samples[0] !== 'object' || samples[0] === null) return notes;
  for (const k of Object.keys(samples[0])) {
    const here = [...path, k], values = samples.map(s => s?.[k]);
    if (values[0] && typeof values[0] === 'object') analyzeFields(values.filter(v => v && typeof v === 'object'), here, notes);
    else {
      const uniq = new Set(values);
      if (uniq.size <= 1) continue;
      if (values.every(v => typeof v === 'number') && values.every((v, i) => !i || v === values[i - 1] + 1)) notes.push(`\`${here.join('.')}\` : compteur incrémental`);
      else if (values.every(v => typeof v === 'number' && v > 1.5e12 && v < 3e12)) notes.push(`\`${here.join('.')}\` : horodatage`);
      else if (values.every(v => typeof v === 'string' && /^[0-9a-f-]{16,}$/i.test(v))) notes.push(`\`${here.join('.')}\` : identifiant variable`);
      else notes.push(`\`${here.join('.')}\` : variable, ex. ${[...uniq].slice(0, 3).map(v => JSON.stringify(v)).join(', ')}`);
    }
  }
  return notes;
}

function buildReport(list, label) {
  const socks = new Map();
  list.forEach(f => { if (!socks.has(f.sock)) socks.set(f.sock, { url: f.url, items: [] }); socks.get(f.sock).items.push(f); });
  const out = [`# Rapport WebSocket — ${label}`, '', `Généré le ${new Date().toLocaleString()}.`, `${socks.size} connexion(s), ${list.length} évènements au total.`];
  for (const info of socks.values()) {
    const msgs = info.items.filter(f => f.dir !== 'sys'), sys = info.items.filter(f => f.dir === 'sys');
    const dur = msgs.length ? ((msgs.at(-1).t - msgs[0].t) / 1000).toFixed(1) : '0';
    out.push('', `## ${info.url}`, '', `${msgs.length} messages applicatifs sur ${dur}s (${msgs.filter(f => f.dir === 'out').length} envoyés, ${msgs.filter(f => f.dir === 'in').length} reçus).`);
    const closes = sys.filter(f => f.code !== undefined);
    if (closes.length) out.push(`Fermetures observées : ${closes.map(f => `code ${f.code}${f.reason ? ' — ' + f.reason : ''}`).join(' ; ')}.`);
    const groups = new Map();
    msgs.forEach(f => { const k = f.dir + ' ' + typeOf(f); if (!groups.has(k)) groups.set(k, { dir: f.dir, name: typeOf(f), items: [] }); groups.get(k).items.push(f); });
    for (const g of groups.values()) {
      out.push('', `### ${g.dir === 'out' ? 'Envoyé' : 'Reçu'} — ${g.name} (${g.items.length}×)`);
      const last = g.items.at(-1);
      out.push('', '```json', last.bin ? `(binaire, hex) ${last.data}` : JSON.stringify(parse(last.data)?.json ?? last.data, null, 2), '```');
      if (!last.bin) {
        const samples = g.items.map(f => parse(f.data)?.json).filter(Boolean);
        const notes = analyzeFields(samples);
        if (notes.length) out.push('', 'Champs variables détectés :', ...notes.map(n => '- ' + n));
      }
    }
  }
  return out.join('\n');
}

function render() {
  queued = false;
  const socks = new Map(frames.map(f => [f.sock, f.url])), current = $('sock').value;
  $('sock').replaceChildren(new Option('Tous les WebSockets (' + socks.size + ')', ''), ...[...socks].map(([id, url]) => new Option(url, id)));
  $('sock').value = socks.has(current) ? current : '';
  const list = $('list'), bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
  const opened = new Set([...list.querySelectorAll('.open')].map(d => d.dataset.id));
  list.replaceChildren(...visible().slice(-300).map(f => {
    const mark = { out: '↑', in: '↓', sys: '•' }[f.dir];
    const tag = f.blocked ? ' ⛔' : f.rule ? ` ✎ (${f.rule})` : '';
    const d = el('div', 'msg ' + f.dir + (f.blocked ? ' blocked' : '') + (opened.has(f.id) ? ' open' : ''), `${mark} ${new Date(f.t).toLocaleTimeString()}${tag}  ${f.data}`);
    d.dataset.id = f.id;
    d.onclick = () => {
      d.classList.toggle('open');
      if (f.dir !== 'sys') { $('editor').value = (f.bin ? 'hex: ' : '') + f.data; $('sock').value = f.sock; }
    };
    return d;
  }));
  if (!frames.length) list.append(el('div', 'msg sys', 'Aucun message. Rechargez la page pour capturer ses WebSockets.'));
  if (bottom) list.scrollTop = list.scrollHeight;
  $('sugg').replaceChildren(...templates().map(t => {
    const b = el('button', t.dir, `${t.dir === 'out' ? '↑' : '↓'} ${t.name} (${t.items.length})`);
    b.onclick = () => { const s = suggest(t); $('editor').value = s.text; $('hint').textContent = s.hint; };
    return b;
  }));
  if (rec?.on) $('rec').textContent = `Arrêter (${rec.frames.length})`;
}
const refresh = () => { if (!queued) { queued = true; setTimeout(render, 200); } };

chrome.runtime.onMessage.addListener((m, sender) => {
  const id = sender.tab?.id;
  if (m.kind === 'frame') {
    if (rec?.on && id === rec.tab && !rec.ids.has(m.id)) { rec.ids.add(m.id); rec.frames.push(m); refresh(); }
    if (id === tab && !seen.has(m.id)) {
      seen.add(m.id); frames.push(m); frames.sort((a, b) => a.t - b.t);
      if (frames.length > 3000) frames.shift();
      refresh();
    }
    if (audit && id === tab && m.sock === audit.sock) {
      if (m.dir === 'in') { const s = audit.sent.find(s => !s.reply && m.t >= s.t); if (s) s.reply = m.t; }
      if (m.dir === 'sys' && m.code !== undefined) { audit.closed = { t: m.t, code: m.code, reason: m.reason }; finishAudit(); }
    }
  }
  if (id === tab && m.kind === 'ready') toTab({ type: 'rules', rules });
  if (rec?.on && id === rec.tab && m.kind === 'ready') toTab({ type: 'guard', on: true }, id);
  if (rec?.on && id === rec.tab && m.kind === 'unload') offer('La page se recharge. L’enregistrement continue ; exporter maintenant ?');
});

function offer(text) { $('bannerText').textContent = text; $('banner').hidden = false; }
function nameFromRec() { let host = 'websocket'; try { host = new URL(rec.frames.find(f => f.url)?.url).hostname; } catch {} return host; }
$('rec').onclick = () => {
  if (rec?.on) {
    rec.on = false; toTab({ type: 'guard', on: false }, rec.tab);
    $('rec').className = ''; $('rec').textContent = 'Enregistrer les logs';
    offer(`${rec.frames.length} messages enregistrés. Exporter ?`);
  } else {
    if (rec && !$('banner').hidden) return offer('Exportez ou ignorez l’enregistrement précédent d’abord.');
    rec = { on: true, tab, frames: [], ids: new Set() };
    $('rec').className = 'on'; $('banner').hidden = true;
    toTab({ type: 'guard', on: true }); refresh();
  }
};
$('exportRaw').onclick = () => download(`${nameFromRec()}_${stamp()}.json`, JSON.stringify(rec.frames, null, 2), 'application/json');
$('exportReport').onclick = () => download(`${nameFromRec()}_${stamp()}.md`, buildReport(rec.frames, 'enregistrement'), 'text/markdown');
$('drop').onclick = () => $('banner').hidden = true;
$('report').onclick = () => download(`${(frames.find(f => f.url) ? new URL(frames.find(f => f.url).url).hostname : 'websocket')}_${stamp()}.md`, buildReport(frames, 'trafic en direct'), 'text/markdown');

function stop() { clearInterval(timer); timer = null; $('send').textContent = 'Envoyer'; }
function send() {
  if (timer) return stop();
  const sock = $('sock').value || frames.findLast(f => f.dir !== 'sys')?.sock;
  const raw = $('editor').value, total = Math.max(1, +$('count').value), target = tab;
  if (!sock || !raw) return $('hint').textContent = 'Choisissez un socket et écrivez un message.';
  let i = 0;
  const once = () => {
    const msg = buildSendMsg(sock, applyVars(raw, ++i));
    if (!msg) { stop(); return $('hint').textContent = 'Hexadécimal invalide.'; }
    toTab(msg, target);
    if (i >= total) stop();
  };
  if (total > 1) { $('send').textContent = 'Arrêter l’envoi'; timer = setInterval(once, Math.max(50, +$('delay').value)); }
  once();
}
$('send').onclick = send;
$('editor').onkeydown = e => { if (e.ctrlKey && e.key === 'Enter') send(); };
$('format').onclick = () => {
  const p = parse($('editor').value);
  if (p) $('editor').value = p.prefix + JSON.stringify(p.json, null, p.prefix ? 0 : 2);
  else $('hint').textContent = 'Ce n’est pas un JSON valide.';
};
$('clear').onclick = () => { frames = []; refresh(); };
['search', 'noping', 'sock'].forEach(i => $(i).oninput = refresh);

const AUDIT_PRESETS = { light: [10, 500], medium: [50, 150], heavy: [300, 40] };
$('auditToggle').onclick = () => $('auditPanel').hidden = !$('auditPanel').hidden;
$('auditPreset').onchange = () => {
  if ($('auditPreset').value === 'custom') return;
  const [c, d] = AUDIT_PRESETS[$('auditPreset').value];
  $('auditCount').value = c; $('auditDelay').value = d;
};
['auditCount', 'auditDelay'].forEach(i => $(i).oninput = () => $('auditPreset').value = 'custom');

$('auditStart').onclick = () => {
  const sock = $('sock').value || frames.findLast(f => f.dir !== 'sys')?.sock;
  const raw = $('editor').value.trim();
  if (!sock) return $('auditStatus').textContent = 'Choisissez un socket d’abord.';
  if (!raw) return $('auditStatus').textContent = 'Écrivez le message à répéter dans l’éditeur.';
  audit = { sock, total: Math.max(1, +$('auditCount').value), delay: Math.max(20, +$('auditDelay').value), raw, sent: [], i: 0, closed: null };
  $('auditStart').hidden = true; $('auditStop').hidden = false;
  auditTick();
};
function auditTick() {
  if (!audit) return;
  if (audit.i >= audit.total) return finishAudit();
  const msg = buildSendMsg(audit.sock, applyVars(audit.raw, ++audit.i));
  if (!msg) { $('auditStatus').textContent = 'Hexadécimal invalide.'; return finishAudit(); }
  audit.sent.push({ t: Date.now(), reply: null });
  toTab(msg);
  $('auditStatus').textContent = `Envoi ${audit.i}/${audit.total}…`;
  audit.timer = setTimeout(auditTick, audit.delay);
}
$('auditStop').onclick = finishAudit;

// --- règles d'interception (match & replace / block) ---
function saveRules() { chrome.storage.local.set({ wsaRules: rules }); toTab({ type: 'rules', rules }); }
function renderRules() {
  $('rules').replaceChildren(...rules.map(r => {
    const row = el('div', 'rule');
    const chk = Object.assign(document.createElement('input'), { type: 'checkbox', checked: r.enabled, onchange: () => { r.enabled = chk.checked; saveRules(); } });
    const desc = r.target === 'field'
      ? `${r.dir} · champ ${r.field}${r.find ? ' = ' + r.find : ''} → ${r.action === 'block' ? 'bloquer' : r.replace}`
      : `${r.dir} · ${r.find} → ${r.action === 'block' ? 'bloquer' : r.replace}`;
    const label = el('span', 'grow', `${r.label || '(sans nom)'} — ${desc}`);
    const del = el('button', '', '×'); del.onclick = () => { rules = rules.filter(x => x !== r); saveRules(); renderRules(); };
    row.append(chk, label, del);
    return row;
  }));
  if (!rules.length) $('rules').append(el('small', '', 'Aucune règle. Ajoutez-en une ci-dessous.'));
}
$('ruleAction').onchange = () => $('ruleReplace').hidden = $('ruleAction').value === 'block';
$('ruleAdd').onclick = () => {
  const target = $('ruleTarget').value, field = $('ruleField').value.trim(), find = $('ruleFind').value.trim();
  if (target === 'field' && !field) return $('hint').textContent = 'Indiquez le champ JSON à cibler.';
  if (target === 'text' && !find) return $('hint').textContent = 'Indiquez le texte ou la regex à cibler.';
  rules.push({
    enabled: true, dir: $('ruleDir').value, target, field, find,
    action: $('ruleAction').value, replace: $('ruleReplace').value, label: $('ruleLabel').value.trim(),
  });
  ['ruleField', 'ruleFind', 'ruleReplace', 'ruleLabel'].forEach(i => $(i).value = '');
  saveRules(); renderRules();
};

// --- favoris ---
function renderFavs() {
  $('favs').replaceChildren(...favs.map(f => {
    const wrap = el('div', 'favbtn');
    const load = el('button', '', f.name); load.onclick = () => $('editor').value = f.text;
    const del = el('button', '', '×'); del.onclick = () => { favs = favs.filter(x => x !== f); chrome.storage.local.set({ wsaFavs: favs }); renderFavs(); };
    wrap.append(load, del);
    return wrap;
  }));
  if (!favs.length) $('favs').append(el('small', '', 'Aucun favori enregistré.'));
}
$('favSave').onclick = () => {
  const name = $('favName').value.trim(), text = $('editor').value;
  if (!name || !text) return $('hint').textContent = 'Donnez un nom et écrivez un message dans l’éditeur.';
  favs.push({ name, text }); $('favName').value = '';
  chrome.storage.local.set({ wsaFavs: favs }); renderFavs();
};
function finishAudit() {
  if (!audit) return;
  clearTimeout(audit.timer);
  const a = audit; audit = null;
  $('auditStart').hidden = false; $('auditStop').hidden = true;
  const replied = a.sent.filter(s => s.reply), lat = replied.map(s => s.reply - s.t).sort((x, y) => x - y);
  const firstDrop = a.sent.findIndex(s => !s.reply);
  const lines = [
    '# Rapport d’audit WebSocket', '',
    `Socket : ${a.sock}`, `Message testé : \`${a.raw}\``,
    `Messages envoyés : ${a.sent.length} (intervalle visé ${a.delay} ms)`,
    `Réponses appariées : ${replied.length} (${a.sent.length ? Math.round(replied.length / a.sent.length * 100) : 0} %)`,
    lat.length ? `Latence min / médiane / max : ${lat[0]} / ${lat[Math.floor(lat.length / 2)]} / ${lat.at(-1)} ms` : 'Aucune réponse appariée à un envoi.',
    firstDrop >= 0 ? `Première absence de réponse : envoi n°${firstDrop + 1}` : 'Chaque envoi a reçu une réponse.',
    a.closed ? `Connexion fermée pendant l’audit, après ${a.sent.filter(s => s.t <= a.closed.t).length} envois : code ${a.closed.code}${a.closed.reason ? ' — ' + a.closed.reason : ''}.` : 'La connexion est restée ouverte pendant tout l’audit.',
  ];
  download(`audit_${stamp()}.md`, lines.join('\n'), 'text/markdown');
  $('auditStatus').textContent = lines.at(-1);
}

async function follow() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!t || t.id === tab) return;
  stop(); tab = t.id; frames = []; seen = new Set(); refresh(); toTab({ type: 'dump' });
}
chrome.tabs.onActivated.addListener(follow);
follow();
