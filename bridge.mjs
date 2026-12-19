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
const ALLOWED_PRIVATE = new Set((cfg.allowedPrivateIds || []).map(String));
const ALLOWED_GROUPS = new Set((cfg.allowedGroupIds || []).map(String));
const GROUP_REQUIRE_AT = cfg.groupRequireAt !== false;
const TRIGGER_KEYWORDS = (cfg.triggerKeywords || ['muse']).map(k => String(k).toLowerCase()).filter(Boolean);

for (const d of ['inbox', 'outbox', 'sent', 'failed', 'attachments']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });

export function normalizeEvent(ev) {
  if (!ev || ev.post_type !== 'message') return null;
  if (ev.message_type !== 'private' && ev.message_type !== 'group') return null;
  const text = typeof ev.raw_message === 'string' ? ev.raw_message
    : Array.isArray(ev.message) ? ev.message.filter(s => s.type === 'text').map(s => s.data?.text || '').join('')
    : '';
  const atMe = Array.isArray(ev.message) && ev.message.some(seg => seg.type === 'at' && String(seg.data?.qq) === String(ev.self_id));
  const attachments = Array.isArray(ev.message) ? ev.message
    .filter(s => ['image', 'record', 'file', 'video'].includes(s.type))
    .map(s => ({ type: s.type, url: s.data?.url || '', file: s.data?.file || '', name: s.data?.name || '' }))
    : [];
  return {
    at_me: atMe,
    message_id: ev.message_id,
    message_type: ev.message_type,
    user_id: String(ev.user_id),
    group_id: ev.group_id ? String(ev.group_id) : null,
    sender_name: ev.sender?.card || ev.sender?.nickname || '',
    text,
    attachments,
    time: ev.time,
    received_at: new Date().toISOString(),
  };
}

export function normalizeFriendRequest(ev) {
  if (!ev || ev.post_type !== 'request' || ev.request_type !== 'friend') return null;
  return {
    type: 'friend_request',
    user_id: String(ev.user_id),
    comment: ev.comment || '',
    flag: ev.flag,
    time: ev.time,
    received_at: new Date().toISOString(),
  };
}

const GROUP_MEMBERS = new Set();
export function isAllowed(msg) {
  if (!OWNER_QQ) return false;
  if (msg.message_type === 'private') return msg.user_id === OWNER_QQ || ALLOWED_PRIVATE.has(msg.user_id) || GROUP_MEMBERS.has(msg.user_id);
  if (!ALLOWED_GROUPS.has(msg.group_id)) return false;
  // In an allowed group anyone may chat, but only when @-ing the bot
  // (the owner may also trigger without @).
  const called = TRIGGER_KEYWORDS.some(k => (msg.text || '').toLowerCase().includes(k));
  return !GROUP_REQUIRE_AT || msg.at_me || called || msg.user_id === OWNER_QQ;
}

async function downloadAttachments(msg) {
  let i = 0;
  for (const att of msg.attachments || []) {
    i++;
    if (!att.url) continue;
    for (let attempt = 1; attempt <= 3 && !att.local_path; attempt++) {
    try {
      console.log('[bridge] attachment downloading', att.type, att.file || att.name || '', 'attempt', attempt);
      const res = await fetch(att.url, { signal: AbortSignal.timeout(240000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error('http ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 50 * 1024 * 1024) throw new Error('too large');
      const ext = att.type === 'image' ? '.jpg' : att.type === 'record' ? '.amr' : att.type === 'video' ? '.mp4' : (path.extname(att.name || '') || '.bin');
      const name = `${msg.message_id}-${i}${ext}`;
      fs.writeFileSync(path.join(ROOT, 'attachments', name), buf);
      att.local_path = path.join(ROOT, 'attachments', name);
      console.log('[bridge] attachment saved', name, buf.length);
    } catch (e) { console.error('[bridge] attachment download failed', att.type, 'attempt', attempt, e.message); }
    }
  }
}

export function safeRename(src, dst) {
  try { fs.renameSync(src, dst); return true; }
  catch (e) {
    if (e.code !== 'ENOENT') console.error('[bridge] rename failed', src, '->', dst, e.message);
    return false;
  }
}

function atomicWrite(file, obj) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    safeRename(tmp, file);
  } catch (e) {
    console.error('[bridge] atomicWrite failed', file, e.message);
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// Dedupe inbound messages by message_id (duplicate bridge instances or
// WS redelivery must not produce duplicate inbox files / replies).
const seenMessageIds = new Set();
export function isDuplicateMessage(id) {
  if (id === undefined || id === null) return false;
  return seenMessageIds.has(String(id));
}
export function markMessageSeen(id) {
  if (id === undefined || id === null) return;
  seenMessageIds.add(String(id));
  if (seenMessageIds.size > 2000) {
    // Drop oldest half (Set preserves insertion order).
    let n = 1000;
    for (const v of seenMessageIds) { seenMessageIds.delete(v); if (--n <= 0) break; }
  }
}
function seedSeenFromDisk() {
  for (const d of ['inbox', 'processed']) {
    try {
      for (const name of fs.readdirSync(path.join(ROOT, d))) {
        const m = name.match(/-(-?\d+)\.json$/);
        if (m) markMessageSeen(m[1]);
      }
    } catch {}
  }
}

// Single-instance lock via pidfile. Returns false if another live
// bridge already holds it.
const PID_FILE = path.join(ROOT, 'bridge.pid');
export function acquirePidLock(pidFile = PID_FILE) {
  try {
    const existing = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (existing && existing !== process.pid) {
      try { process.kill(existing, 0); return false; } catch {} // stale
    }
  } catch {}
  try { fs.writeFileSync(pidFile, String(process.pid)); } catch (e) {
    console.error('[bridge] pidfile write failed', e.message);
  }
  const cleanup = () => {
    try {
      if (Number(fs.readFileSync(pidFile, 'utf8').trim()) === process.pid) fs.unlinkSync(pidFile);
    } catch {}
  };
  process.once('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { cleanup(); process.exit(0); });
  return true;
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
    setTimeout(() => { if (pending.delete(echo)) reject(new Error('action timeout')); }, 60000);
  });
}

let outboxBusy = false;
async function processOutbox() {
  if (outboxBusy) return;
  outboxBusy = true;
  try {
  const dir = path.join(ROOT, 'outbox');
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    let reply;
    try { reply = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') safeRename(file, path.join(ROOT, 'failed', name)); continue; }
    try {
      if (reply.action === 'set_friend_add_request') {
        await sendAction('set_friend_add_request', { flag: reply.flag, approve: !!reply.approve });
      } else if (reply.message_type === 'group') {
        const msg = reply.voice_file ? [{ type: 'record', data: { file: 'base64://' + fs.readFileSync(reply.voice_file).toString('base64') } }] : reply.text;
        await sendAction('send_group_msg', { group_id: Number(reply.group_id), message: msg });
      } else {
        const msg = reply.voice_file ? [{ type: 'record', data: { file: 'base64://' + fs.readFileSync(reply.voice_file).toString('base64') } }] : reply.text;
        await sendAction('send_private_msg', { user_id: Number(reply.user_id), message: msg });
      }
      safeRename(file, path.join(ROOT, 'sent', name));
      console.log('[bridge] sent', name);
    } catch (e) {
      console.error('[bridge] send failed', name, e.message);
      if (e.message !== 'ws not open') safeRename(file, path.join(ROOT, 'failed', name));
    }
  }
  } finally { outboxBusy = false; }
}

async function refreshGroupMembers() {
  for (const gid of ALLOWED_GROUPS) {
    try {
      const members = await sendAction('get_group_member_list', { group_id: Number(gid) });
      for (const m of members || []) GROUP_MEMBERS.add(String(m.user_id));
      console.log('[bridge] group members synced', gid, GROUP_MEMBERS.size);
    } catch (e) { console.error('[bridge] group member sync failed', gid, e.message); }
  }
}

function connect() {
  const url = TOKEN ? WS_URL + (WS_URL.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(TOKEN) : WS_URL;
  ws = new WebSocket(url);
  ws.onopen = () => { console.log('[bridge] connected to OneBot', WS_URL); refreshGroupMembers(); };
  ws.onmessage = async (event) => {
    let ev; try { ev = JSON.parse(event.data); } catch { return; }
    if (ev.echo && pending.has(ev.echo)) {
      const p = pending.get(ev.echo); pending.delete(ev.echo);
      if (ev.status === 'ok') p.resolve(ev.data); else p.reject(new Error(JSON.stringify(ev)));
      return;
    }
    try {
    const freq = normalizeFriendRequest(ev);
    if (freq) {
      // Never auto-approve: surface to inbox, owner confirms via outbox action.
      const name = `${Date.now()}-friend-request-${freq.user_id}.json`;
      atomicWrite(path.join(ROOT, 'inbox', name), freq);
      console.log('[bridge] friend request', freq.user_id, freq.comment.slice(0, 50));
      return;
    }
    const msg = normalizeEvent(ev);
    if (!msg) return;
    if (isDuplicateMessage(msg.message_id)) { console.log('[bridge] duplicate message skipped', msg.message_id); return; }
    if (!isAllowed(msg)) { console.log('[bridge] ignored message from', msg.user_id); return; }
    markMessageSeen(msg.message_id);
    await downloadAttachments(msg);
    const name = `${Date.now()}-${msg.message_id}.json`;
    atomicWrite(path.join(ROOT, 'inbox', name), msg);
    console.log('[bridge] inbox', name, msg.text.slice(0, 50));
    } catch (e) { console.error('[bridge] onmessage failed', e.message); }
  };
  ws.onclose = () => { console.log('[bridge] ws closed, reconnect in 3s'); setTimeout(connect, 3000); };
  ws.onerror = (e) => console.error('[bridge] ws error', e.message || '');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!OWNER_QQ) { console.error('config.json: ownerQq is required'); process.exit(2); }
  if (!acquirePidLock()) { console.log('[bridge] another instance already running, exiting'); process.exit(0); }
  seedSeenFromDisk();
  connect();
  setInterval(processOutbox, 1000);
  setInterval(refreshGroupMembers, 10 * 60 * 1000);
}
