// QQ bridge daemon: LLBot (OneBot v11 forward WS) <-> inbox/outbox files.
// Muse hook polls inbox/, wakes the agent, agent writes replies to outbox/.
import fs from 'node:fs';
import crypto from 'node:crypto';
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
const MERGE_WINDOW_MS = cfg.mergeWindowMs ?? 800;
const MERGE_MAX_MS = cfg.mergeMaxMs ?? 10000;

for (const d of ['inbox', 'outbox', 'sent', 'failed', 'attachments', 'attachments/.partial']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });

// --- Quote (reply) restore -------------------------------------------------
// A QQ reply event only carries the quoted message_id, not its text. Keep a
// local id -> message cache (30 days / 10000 entries, adapted from
// wechat-ilink-muse-bridge) and fall back to OneBot get_msg on a miss.
// Only messages the bridge already accepts (allowed) and our own sent
// messages are cached; ordinary group chatter is not collected.
const QUOTE_CACHE_FILE = process.env.QQ_BRIDGE_QUOTE_CACHE || path.join(ROOT, 'quote-cache.json');
const QUOTE_TTL_MS = 30 * 24 * 3600 * 1000;
const QUOTE_CAP = 10000;
const quoteCache = new Map();
let quoteCacheLoaded = false;
let quoteSaveTimer = null;

export function extractReplyId(ev, text = '') {
  if (Array.isArray(ev?.message)) {
    const seg = ev.message.find(s => s.type === 'reply');
    if (seg?.data?.id !== undefined && seg.data.id !== null) return String(seg.data.id);
  }
  const m = String(text).match(/\[CQ:reply,id=(-?\d+)[,\]]/);
  return m ? m[1] : null;
}

export function stripReplyCq(text = '') {
  return String(text).replace(/\[CQ:reply[^\]]*\]/g, '').trim();
}

function loadQuoteCache() {
  if (quoteCacheLoaded) return;
  quoteCacheLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(QUOTE_CACHE_FILE, 'utf8'));
    for (const [id, entry] of Object.entries(raw)) quoteCache.set(String(id), entry);
    pruneQuoteCache();
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[bridge] quote cache unreadable, starting empty:', e.message);
  }
}

function pruneQuoteCache(now = Date.now()) {
  for (const [id, entry] of quoteCache) {
    if (!entry?.cached_at || now - entry.cached_at > QUOTE_TTL_MS) quoteCache.delete(id);
  }
  if (quoteCache.size > QUOTE_CAP) {
    const sorted = [...quoteCache.entries()].sort((a, b) => (a[1].cached_at || 0) - (b[1].cached_at || 0));
    for (const [id] of sorted.slice(0, quoteCache.size - QUOTE_CAP)) quoteCache.delete(id);
  }
}

function saveQuoteCacheSoon() {
  if (quoteSaveTimer) return;
  quoteSaveTimer = setTimeout(() => {
    quoteSaveTimer = null;
    try {
      pruneQuoteCache();
      const tmp = `${QUOTE_CACHE_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(quoteCache)));
      fs.renameSync(tmp, QUOTE_CACHE_FILE);
    } catch (e) { console.error('[bridge] quote cache save failed', e.message); }
  }, 1000);
  quoteSaveTimer.unref?.();
}

export function cacheQuotedMessage(entry) {
  if (!entry || entry.message_id === undefined || entry.message_id === null) return;
  loadQuoteCache();
  quoteCache.set(String(entry.message_id), {
    message_id: String(entry.message_id),
    text: entry.text || '',
    sender_name: entry.sender_name || '',
    user_id: entry.user_id ? String(entry.user_id) : null,
    message_type: entry.message_type || null,
    group_id: entry.group_id ? String(entry.group_id) : null,
    time: entry.time || null,
    attachments: (entry.attachments || []).map(a => ({ type: a.type, name: a.name || '', local_path: a.local_path || '' })),
    cached_at: Date.now(),
  });
  saveQuoteCacheSoon();
}

export function getCachedQuote(id) {
  loadQuoteCache();
  const entry = quoteCache.get(String(id));
  if (!entry) return null;
  if (Date.now() - (entry.cached_at || 0) > QUOTE_TTL_MS) { quoteCache.delete(String(id)); return null; }
  return entry;
}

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
  const replyToId = extractReplyId(ev, text);
  return {
    at_me: atMe,
    message_id: ev.message_id,
    message_type: ev.message_type,
    user_id: String(ev.user_id),
    group_id: ev.group_id ? String(ev.group_id) : null,
    sender_name: ev.sender?.card || ev.sender?.nickname || '',
    text: stripReplyCq(text),
    attachments,
    reply_to_id: replyToId,
    quoted: null,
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

// Download with HTTP Range resume: partial bytes survive across attempts
// (and restarts), so a weak link dying at 90% does not restart from zero.
export async function downloadWithResume(url, dest, fetchImpl = fetch, maxAttempts = 5) {
  const part = path.join(ROOT, 'attachments', '.partial', path.basename(dest) + '.part');
  fs.mkdirSync(path.dirname(part), { recursive: true });
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (have > 0) headers.Range = `bytes=${have}-`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(120000), headers });
      if (res.status === 416 && have > 0) { lastErr = null; break; } // already complete
      if (!res.ok && res.status !== 206) throw new Error('http ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (have + buf.length > 50 * 1024 * 1024) throw new Error('too large');
      if (res.status === 206 && have > 0) fs.appendFileSync(part, buf);
      else fs.writeFileSync(part, buf);
      const total = res.headers?.get?.('content-range')?.match(/\/(\d+)$/)?.[1]
        || (res.status === 200 ? res.headers?.get?.('content-length') : null);
      const size = fs.statSync(part).size;
      if (total && size < Number(total)) throw new Error(`incomplete ${size}/${total}`);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      console.error('[bridge] attachment download attempt', attempt, 'failed:', e.message);
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, Math.min(8000, 1000 * 2 ** (attempt - 1))));
    }
  }
  if (!fs.existsSync(part) || fs.statSync(part).size === 0) throw lastErr || new Error('download failed');
  if (lastErr && maxAttempts > 0 && fs.existsSync(part)) {
    // Attempts exhausted but partial bytes exist: only accept when the last
    // error was not an incomplete transfer.
    if (/^incomplete/.test(lastErr.message)) throw lastErr;
  }
  try { fs.renameSync(part, dest); }
  catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(part, dest); fs.unlinkSync(part); }
  return fs.statSync(dest).size;
}

async function downloadAttachments(msg) {
  let i = 0;
  for (const att of msg.attachments || []) {
    i++;
    if (!att.url) continue;
    const ext = att.type === 'image' ? '.jpg' : att.type === 'record' ? '.amr' : att.type === 'video' ? '.mp4' : (path.extname(att.name || '') || '.bin');
    const name = `${msg.message_id}-${i}${ext}`;
    const dest = path.join(ROOT, 'attachments', name);
    try {
      console.log('[bridge] attachment downloading', att.type, att.file || att.name || '');
      const size = fs.existsSync(dest) ? fs.statSync(dest).size : await downloadWithResume(att.url, dest);
      att.local_path = dest;
      console.log('[bridge] attachment saved', name, size);
    } catch (e) { console.error('[bridge] attachment download failed', att.type, e.message); }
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
    try { flushAllMerges(); } catch {}
    try {
      if (Number(fs.readFileSync(pidFile, 'utf8').trim()) === process.pid) fs.unlinkSync(pidFile);
    } catch {}
  };
  process.once('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { cleanup(); process.exit(0); });
  return true;
}

let ws = null;
let selfId = null;
let echoSeq = 0;
const pending = new Map();

function sendAction(action, params, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('ws not open'));
    const echo = 'bridge-' + (++echoSeq);
    pending.set(echo, { resolve, reject });
    ws.send(JSON.stringify({ action, params, echo }));
    setTimeout(() => { if (pending.delete(echo)) reject(new Error('action timeout')); }, timeoutMs);
  });
}

// Resolve msg.reply_to_id into msg.quoted: local cache first, then OneBot
// get_msg. On failure quoted is {message_id, unavailable:true} so the agent
// knows the original was not retrieved instead of guessing.
export async function resolveQuote(msg, fetchMsg = (id) => sendAction('get_msg', { message_id: Number(id) }, 8000)) {
  if (!msg.reply_to_id) return msg;
  const cached = getCachedQuote(msg.reply_to_id);
  if (cached) { msg.quoted = { ...cached, source: 'cache' }; return msg; }
  try {
    const data = await fetchMsg(msg.reply_to_id);
    const segs = Array.isArray(data?.message) ? data.message : [];
    const text = segs.length
      ? segs.filter(s => s.type === 'text').map(s => s.data?.text || '').join('')
      : stripReplyCq(data?.raw_message || '');
    const entry = {
      message_id: String(msg.reply_to_id),
      text: stripReplyCq(text),
      sender_name: data?.sender?.card || data?.sender?.nickname || '',
      user_id: data?.sender?.user_id ? String(data.sender.user_id) : (data?.user_id ? String(data.user_id) : null),
      message_type: data?.message_type || msg.message_type,
      group_id: data?.group_id ? String(data.group_id) : msg.group_id,
      time: data?.time || null,
      attachments: segs.filter(s => ['image', 'record', 'file', 'video'].includes(s.type))
        .map(s => ({ type: s.type, name: s.data?.name || '', local_path: '' })),
    };
    if (!entry.text && !entry.attachments.length) throw new Error('empty get_msg result');
    cacheQuotedMessage(entry);
    msg.quoted = { ...entry, source: 'get_msg' };
  } catch (e) {
    console.error('[bridge] quote resolve failed', msg.reply_to_id, e.message);
    msg.quoted = { message_id: String(msg.reply_to_id), unavailable: true };
  }
  return msg;
}

// Build the outbound OneBot message, prepending a reply segment when the
// outbox reply carries reply_to_id (QQ supports quoted replies).
export function buildOutboundMessage(reply, voiceBase64 = null, imageBase64 = null) {
  const body = voiceBase64
    ? [{ type: 'record', data: { file: 'base64://' + voiceBase64 } }]
    : imageBase64
      ? [{ type: 'image', data: { file: 'base64://' + imageBase64 } },
         ...(reply.text ? [{ type: 'text', data: { text: reply.text } }] : [])]
      : [{ type: 'text', data: { text: reply.text || '' } }];
  if (reply.reply_to_id !== undefined && reply.reply_to_id !== null && reply.reply_to_id !== '') {
    return [{ type: 'reply', data: { id: String(reply.reply_to_id) } }, ...body];
  }
  // Keep the plain-string form for ordinary text replies (unchanged path).
  return (voiceBase64 || imageBase64) ? body : (reply.text || '');
}


// --- Burst merge （连发合并） --------------------------------------------------
// Hold each accepted message for a short window; further messages from the
// same sender in the same conversation merge into one inbox entry, so the
// agent answers the whole burst once instead of replying per fragment.
export function mergeMessages(base, next) {
  const merged = { ...base };
  merged.text = [base.text, next.text].filter(Boolean).join('\n');
  merged.attachments = [...(base.attachments || []), ...(next.attachments || [])];
  merged.at_me = !!(base.at_me || next.at_me);
  merged.message_ids = [...(base.message_ids || [base.message_id]), next.message_id];
  merged.merged_count = merged.message_ids.length;
  merged.message_id = next.message_id;
  if (next.reply_to_id) { merged.reply_to_id = next.reply_to_id; merged.quoted = next.quoted; }
  merged.time = next.time;
  merged.received_at = next.received_at;
  return merged;
}


// --- Typing indicator （正在输入） -------------------------------------------
// Private chats only (QQ does not surface it in groups). On an accepted
// private message, show "typing" and refresh until our reply is sent or
// 90s pass. Best-effort: failures never affect message flow.
const typingTimers = new Map();
export function typingParams(userId, on) {
  return { user_id: Number(userId), event_type: on ? 1 : 0 };
}
function setTyping(userId, on) {
  sendAction('set_input_status', typingParams(userId, on), 5000).catch(() => {});
}
function startTyping(userId) {
  if (!userId) return;
  stopTyping(userId, false);
  setTyping(userId, true);
  const started = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - started > 90000) { stopTyping(userId, true); return; }
    setTyping(userId, true);
  }, 8000);
  typingTimers.set(String(userId), timer);
}
function stopTyping(userId, notify = true) {
  const key = String(userId);
  const timer = typingTimers.get(key);
  if (timer) { clearInterval(timer); typingTimers.delete(key); }
  if (notify && timer) setTyping(userId, false);
}

const pendingMerge = new Map();
function mergeKey(msg) {
  return msg.message_type === 'group' ? `g:${msg.group_id}:${msg.user_id}` : `p:${msg.user_id}`;
}
function flushMerge(key) {
  const entry = pendingMerge.get(key);
  if (!entry) return;
  pendingMerge.delete(key);
  clearTimeout(entry.timer);
  const name = `${Date.now()}-${entry.msg.message_id}.json`;
  atomicWrite(path.join(ROOT, 'inbox', name), entry.msg);
  console.log('[bridge] inbox', name, entry.msg.merged_count ? `(merged ${entry.msg.merged_count})` : '', (entry.msg.text || '').slice(0, 50));
}
function flushAllMerges() { for (const key of [...pendingMerge.keys()]) flushMerge(key); }
function queueForMerge(msg) {
  if (msg.message_type !== 'group') startTyping(msg.user_id);
  if (!MERGE_WINDOW_MS) { // merging disabled: write immediately
    const name = `${Date.now()}-${msg.message_id}.json`;
    atomicWrite(path.join(ROOT, 'inbox', name), msg);
    console.log('[bridge] inbox', name, (msg.text || '').slice(0, 50));
    return;
  }
  const key = mergeKey(msg);
  const existing = pendingMerge.get(key);
  if (existing && Date.now() - existing.firstAt < MERGE_MAX_MS) {
    existing.msg = mergeMessages(existing.msg, msg);
    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => flushMerge(key), MERGE_WINDOW_MS);
  } else {
    if (existing) flushMerge(key);
    pendingMerge.set(key, { msg, firstAt: Date.now(), timer: setTimeout(() => flushMerge(key), MERGE_WINDOW_MS) });
  }
}

// --- Outbound guard + send ledger （防重复/正文守卫） -------------------------
export function validateOutbound(reply) {
  if (!reply || typeof reply !== 'object') return 'not an object';
  if (reply.action === 'set_friend_add_request') return reply.flag ? null : 'missing flag';
  if (reply.message_type === 'group' && !reply.group_id) return 'missing group_id';
  if (reply.message_type !== 'group' && !reply.user_id) return 'missing user_id';
  if (reply.voice_file && reply.image_file) return 'voice_file and image_file together';
  if (reply.voice_file) {
    try {
      if (fs.statSync(reply.voice_file).size === 0) return 'voice_file empty';
    } catch { return 'voice_file not found'; }
    return null;
  }
  if (reply.image_file) {
    try {
      const size = fs.statSync(reply.image_file).size;
      if (size === 0) return 'image_file empty';
      if (size > 10 * 1024 * 1024) return 'image_file too large';
    } catch { return 'image_file not found'; }
    if (reply.text && /^--/.test(String(reply.text).trim())) return 'text looks like a CLI flag';
    return null;
  }
  const text = typeof reply.text === 'string' ? reply.text : '';
  if (!text.trim()) return 'empty text';
  if (text.trim() === '-') return 'placeholder text';
  if (/^--/.test(text.trim())) return 'text looks like a CLI flag';
  if (text.length > 10000) return 'text too long';
  return null;
}

const LEDGER_FILE = process.env.QQ_BRIDGE_LEDGER || path.join(ROOT, 'sent-ledger.json');
let sendLedger = null;
function loadLedger() {
  if (sendLedger) return sendLedger;
  try { sendLedger = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')); }
  catch { sendLedger = {}; }
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(sendLedger)) if ((v.at || 0) < cutoff) delete sendLedger[k];
  return sendLedger;
}
function saveLedger() {
  try {
    const tmp = `${LEDGER_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(loadLedger()));
    fs.renameSync(tmp, LEDGER_FILE);
  } catch (e) { console.error('[bridge] ledger save failed', e.message); }
}
export function ledgerGet(key) { return loadLedger()[key] || null; }
export function ledgerSet(key, entry) { loadLedger()[key] = { ...entry, at: Date.now() }; saveLedger(); }

// --- Health / status / alerts ----------------------------------------------
const STATUS_FILE = process.env.QQ_BRIDGE_STATUS || path.join(ROOT, 'bridge-status.json');
const status = {
  pid: process.pid,
  started_at: new Date().toISOString(),
  ws_connected: false,
  last_connected_at: null,
  last_event_at: null,
  last_send_at: null,
  last_error: null,
  disconnected_since: null,
};
function writeStatus() {
  try {
    const count = (d) => { try { return fs.readdirSync(path.join(ROOT, d)).filter(n => n.endsWith('.json')).length; } catch { return 0; } };
    atomicWrite(STATUS_FILE, {
      ...status,
      inbox_count: count('inbox'),
      outbox_count: count('outbox'),
      quote_cache_size: quoteCache.size,
      updated_at: new Date().toISOString(),
    });
  } catch (e) { console.error('[bridge] status write failed', e.message); }
}

// Pure health verdict for `node bridge.mjs health`: 0 ok, 1 warn, 2 bad.
export function evaluateHealth(st, now = Date.now()) {
  if (!st) return { code: 2, label: 'BAD', reasons: ['no status file (bridge not running?)'] };
  const reasons = [];
  let code = 0;
  const ageMs = now - Date.parse(st.updated_at || 0);
  if (!st.updated_at || ageMs > 5 * 60 * 1000) { code = 2; reasons.push('status stale >5min'); }
  if (!st.ws_connected) {
    const downMs = st.disconnected_since ? now - Date.parse(st.disconnected_since) : 0;
    if (downMs > 10 * 60 * 1000) { code = 2; reasons.push(`ws disconnected ${Math.round(downMs / 60000)}min`); }
    else { code = Math.max(code, 1); reasons.push('ws disconnected (recent)'); }
  }
  if ((st.outbox_count || 0) > 20) { code = Math.max(code, 1); reasons.push(`outbox backlog ${st.outbox_count}`); }
  if ((st.inbox_count || 0) > 20) { code = Math.max(code, 1); reasons.push(`inbox backlog ${st.inbox_count}`); }
  return { code, label: code === 0 ? 'OK' : code === 1 ? 'WARN' : 'BAD', reasons };
}

// Alert closure: disconnect >10min alerts once, repeats hourly, recovery
// reports once. Alerts land in bridge.log + status for the agent/hook to relay.
let alertState = { alertedAt: 0 };
function checkAlerts() {
  writeStatus();
  if (status.ws_connected) {
    if (alertState.alertedAt) {
      console.log('[bridge] ALERT-RECOVERED ws reconnected');
      alertState.alertedAt = 0;
    }
    return;
  }
  const downMs = status.disconnected_since ? Date.now() - Date.parse(status.disconnected_since) : 0;
  if (downMs > 10 * 60 * 1000 && Date.now() - alertState.alertedAt > 3600 * 1000) {
    console.log(`[bridge] ALERT ws disconnected ${Math.round(downMs / 60000)}min, last_error=${status.last_error || ''}`);
    alertState.alertedAt = Date.now();
  }
}

// --- Retention prune ---------------------------------------------------------
export function pruneDir(dir, maxAgeMs, now = Date.now(), protect = new Set()) {
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const file = path.join(dir, name);
    if (protect.has(file)) continue;
    try {
      const st = fs.statSync(file);
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) { fs.unlinkSync(file); removed++; }
    } catch {}
  }
  return removed;
}
function pruneRetention() {
  const maxAge = 30 * 24 * 3600 * 1000;
  const protect = new Set();
  loadQuoteCache();
  for (const entry of quoteCache.values()) {
    for (const a of entry.attachments || []) if (a.local_path) protect.add(a.local_path);
  }
  let removed = 0;
  removed += pruneDir(path.join(ROOT, 'attachments'), maxAge, Date.now(), protect);
  removed += pruneDir(path.join(ROOT, 'attachments', '.partial'), 7 * 24 * 3600 * 1000);
  for (const d of ['sent', 'failed', 'processed']) removed += pruneDir(path.join(ROOT, d), maxAge);
  // Cap attachments at 500MB, oldest first (quote-referenced files exempt).
  try {
    const dir = path.join(ROOT, 'attachments');
    const files = fs.readdirSync(dir)
      .map(n => ({ file: path.join(dir, n), st: fs.statSync(path.join(dir, n)) }))
      .filter(x => x.st.isFile())
      .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
    let total = files.reduce((sum, x) => sum + x.st.size, 0);
    for (const x of files) {
      if (total <= 500 * 1024 * 1024) break;
      if (protect.has(x.file)) continue;
      fs.unlinkSync(x.file); total -= x.st.size; removed++;
    }
  } catch (e) { console.error('[bridge] prune cap failed', e.message); }
  if (removed) console.log('[bridge] prune removed', removed, 'old files');
  // Rotate bridge.log past 10MB (copy + truncate keeps the append fd valid).
  try {
    const log = path.join(ROOT, 'bridge.log');
    if (fs.statSync(log).size > 10 * 1024 * 1024) {
      fs.copyFileSync(log, log + '.1');
      fs.truncateSync(log, 0);
      console.log('[bridge] log rotated');
    }
  } catch {}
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
    // Guard: never send empty/placeholder/flag-like bodies.
    const invalid = validateOutbound(reply);
    if (invalid) {
      console.error('[bridge] outbound rejected', name, invalid);
      safeRename(file, path.join(ROOT, 'failed', name));
      continue;
    }
    const ledgerKey = String(reply.idempotency_key || (name + ':' + crypto.createHash('sha256').update(JSON.stringify(reply)).digest('hex').slice(0, 16)));
    const prior = ledgerGet(ledgerKey);
    if (prior?.status === 'sent') {
      console.log('[bridge] duplicate outbox skipped (already sent)', name);
      safeRename(file, path.join(ROOT, 'sent', name));
      continue;
    }
    if (prior?.status === 'unknown' || prior?.status === 'sending') {
      // A previous attempt may have been delivered without a receipt;
      // resending risks a duplicate, so park it for a human/agent decision.
      console.error('[bridge] outbox parked, prior attempt outcome unknown', name);
      safeRename(file, path.join(ROOT, 'failed', name));
      continue;
    }
    try {
      ledgerSet(ledgerKey, { status: 'sending' });
      if (reply.action === 'set_friend_add_request') {
        await sendAction('set_friend_add_request', { flag: reply.flag, approve: !!reply.approve });
        ledgerSet(ledgerKey, { status: 'sent' });
      } else {
        const voiceBase64 = reply.voice_file ? fs.readFileSync(reply.voice_file).toString('base64') : null;
        const imageBase64 = reply.image_file ? fs.readFileSync(reply.image_file).toString('base64') : null;
        const msg = buildOutboundMessage(reply, voiceBase64, imageBase64);
        const result = reply.message_type === 'group'
          ? await sendAction('send_group_msg', { group_id: Number(reply.group_id), message: msg })
          : await sendAction('send_private_msg', { user_id: Number(reply.user_id), message: msg });
        ledgerSet(ledgerKey, { status: 'sent', message_id: result?.message_id ?? null });
        if (reply.message_type !== 'group') stopTyping(reply.user_id);
        status.last_send_at = new Date().toISOString();
        // Cache our own sent message so a quote of it resolves immediately.
        if (result?.message_id !== undefined) {
          cacheQuotedMessage({
            message_id: result.message_id,
            text: reply.voice_file ? '[语音]' : reply.image_file ? ('[图片]' + (reply.text ? ' ' + reply.text : '')) : (reply.text || ''),
            sender_name: 'Muse',
            user_id: selfId,
            message_type: reply.message_type,
            group_id: reply.group_id || null,
            time: Math.floor(Date.now() / 1000),
            attachments: reply.voice_file ? [{ type: 'record', name: '', local_path: reply.voice_file }] : reply.image_file ? [{ type: 'image', name: '', local_path: reply.image_file }] : [],
          });
        }
      }
      safeRename(file, path.join(ROOT, 'sent', name));
      console.log('[bridge] sent', name);
    } catch (e) {
      console.error('[bridge] send failed', name, e.message);
      status.last_error = e.message;
      if (e.message === 'ws not open') {
        ledgerSet(ledgerKey, { status: 'failed', error: e.message }); // definitely not sent; retry when ws returns
      } else if (e.message === 'action timeout') {
        ledgerSet(ledgerKey, { status: 'unknown', error: e.message }); // may have been delivered; never auto-resend
        safeRename(file, path.join(ROOT, 'failed', name));
      } else {
        ledgerSet(ledgerKey, { status: 'failed', error: e.message });
        safeRename(file, path.join(ROOT, 'failed', name));
      }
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
  ws.onopen = () => {
    console.log('[bridge] connected to OneBot', WS_URL);
    status.ws_connected = true;
    status.last_connected_at = new Date().toISOString();
    status.disconnected_since = null;
    checkAlerts();
    refreshGroupMembers();
  };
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
    status.last_event_at = new Date().toISOString();
    if (ev.self_id) selfId = String(ev.self_id);
    const msg = normalizeEvent(ev);
    if (!msg) return;
    if (isDuplicateMessage(msg.message_id)) { console.log('[bridge] duplicate message skipped', msg.message_id); return; }
    if (!isAllowed(msg)) { console.log('[bridge] ignored message from', msg.user_id); return; }
    markMessageSeen(msg.message_id);
    await downloadAttachments(msg);
    await resolveQuote(msg);
    cacheQuotedMessage(msg);
    queueForMerge(msg);
    } catch (e) { console.error('[bridge] onmessage failed', e.message); }
  };
  ws.onclose = () => {
    console.log('[bridge] ws closed, reconnect in 3s');
    if (status.ws_connected || !status.disconnected_since) status.disconnected_since = new Date().toISOString();
    status.ws_connected = false;
    writeStatus();
    setTimeout(connect, 3000);
  };
  ws.onerror = (e) => { console.error('[bridge] ws error', e.message || ''); status.last_error = e.message || 'ws error'; };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'health') {
    let st = null;
    try { st = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch {}
    const verdict = evaluateHealth(st);
    console.log(JSON.stringify({ health: verdict.label, reasons: verdict.reasons, status: st }, null, 2));
    process.exit(verdict.code);
  }
  if (!OWNER_QQ) { console.error('config.json: ownerQq is required'); process.exit(2); }
  if (!acquirePidLock()) { console.log('[bridge] another instance already running, exiting'); process.exit(0); }
  seedSeenFromDisk();
  loadQuoteCache();
  pruneRetention();
  writeStatus();
  connect();
  setInterval(processOutbox, 1000);
  setInterval(refreshGroupMembers, 10 * 60 * 1000);
  setInterval(checkAlerts, 60 * 1000);
  setInterval(pruneRetention, 24 * 3600 * 1000);
}
