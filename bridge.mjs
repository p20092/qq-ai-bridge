// QQ bridge daemon: LLBot (OneBot v11 forward WS) <-> inbox/outbox files.
// Muse hook polls inbox/, wakes the agent, agent writes replies to outbox/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const cfgPath = process.env.QQ_BRIDGE_CONFIG || path.join(ROOT, 'config.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
const WS_URL = cfg.onebotWsUrl || 'ws://127.0.0.1:3001/';
const TOKEN = cfg.onebotToken || '';
const OWNER_QQ = String(cfg.ownerQq || '');
const ALLOWED_GROUPS = new Set((cfg.allowedGroupIds || []).map(String));
const GROUP_REQUIRE_AT = cfg.groupRequireAt !== false;

for (const d of ['inbox', 'outbox', 'sent', 'failed']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });

export function normalizeEvent(ev) {
  if (!ev || ev.post_type !== 'message') return null;
  if (ev.message_type !== 'private' && ev.message_type !== 'group') return null;
  const text = typeof ev.raw_message === 'string' ? ev.raw_message
    : Array.isArray(ev.message) ? ev.message.filter(s => s.type === 'text').map(s => s.data?.text || '').join('')
    : '';
  const atMe = Array.isArray(ev.message) && ev.message.some(seg => seg.type === 'at' && String(seg.data?.qq) === String(ev.self_id));
  return {
    at_me: atMe,
    message_id: ev.message_id,
    message_type: ev.message_type,
    user_id: String(ev.user_id),
    group_id: ev.group_id ? String(ev.group_id) : null,
    sender_name: ev.sender?.card || ev.sender?.nickname || '',
    text,
    time: ev.time,
    received_at: new Date().toISOString(),
  };
}

export function isAllowed(msg) {
  if (!OWNER_QQ) return false;
  if (msg.message_type === 'private') return msg.user_id === OWNER_QQ;
  if (!ALLOWED_GROUPS.has(msg.group_id)) return false;
  // In an allowed group anyone may chat, but only when @-ing the bot
  // (the owner may also trigger without @).
  return !GROUP_REQUIRE_AT || msg.at_me || msg.user_id === OWNER_QQ;
}

function atomicWrite(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

let ws = null;
let echoSeq = 0;
const pending = new Map();

function sendAction(action, params) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('ws not open'));
    const echo = 'bridge-' + (++echoSeq);
    pending.set(echo, { resolve, reject });
    ws.send(JSON.stringify({ action, params, echo }));
    setTimeout(() => { if (pending.delete(echo)) reject(new Error('action timeout')); }, 15000);
  });
}

async function processOutbox() {
  const dir = path.join(ROOT, 'outbox');
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    let reply;
    try { reply = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { fs.renameSync(file, path.join(ROOT, 'failed', name)); continue; }
    try {
      if (reply.message_type === 'group') {
        await sendAction('send_group_msg', { group_id: Number(reply.group_id), message: reply.text });
      } else {
        await sendAction('send_private_msg', { user_id: Number(reply.user_id), message: reply.text });
      }
      fs.renameSync(file, path.join(ROOT, 'sent', name));
      console.log('[bridge] sent', name);
    } catch (e) {
      console.error('[bridge] send failed', name, e.message);
      if (e.message !== 'ws not open') fs.renameSync(file, path.join(ROOT, 'failed', name));
    }
  }
}

function connect() {
  const url = TOKEN ? WS_URL + (WS_URL.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(TOKEN) : WS_URL;
  ws = new WebSocket(url);
  ws.onopen = () => console.log('[bridge] connected to OneBot', WS_URL);
  ws.onmessage = (event) => {
    let ev; try { ev = JSON.parse(event.data); } catch { return; }
    if (ev.echo && pending.has(ev.echo)) {
      const p = pending.get(ev.echo); pending.delete(ev.echo);
      if (ev.status === 'ok') p.resolve(ev.data); else p.reject(new Error(JSON.stringify(ev)));
      return;
    }
    const msg = normalizeEvent(ev);
    if (!msg) return;
    if (!isAllowed(msg)) { console.log('[bridge] ignored message from', msg.user_id); return; }
    const name = `${Date.now()}-${msg.message_id}.json`;
    atomicWrite(path.join(ROOT, 'inbox', name), msg);
    console.log('[bridge] inbox', name, msg.text.slice(0, 50));
  };
  ws.onclose = () => { console.log('[bridge] ws closed, reconnect in 3s'); setTimeout(connect, 3000); };
  ws.onerror = (e) => console.error('[bridge] ws error', e.message || '');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!OWNER_QQ) { console.error('config.json: ownerQq is required'); process.exit(2); }
  connect();
  setInterval(processOutbox, 1000);
}
