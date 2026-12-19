import test from 'node:test';
import assert from 'node:assert';
process.env.QQ_BRIDGE_CONFIG = new URL('./config.example.json', import.meta.url).pathname;
process.env.QQ_BRIDGE_QUOTE_CACHE = '/tmp/qq-bridge-quote-cache-test.json';
try { (await import('node:fs')).unlinkSync(process.env.QQ_BRIDGE_QUOTE_CACHE); } catch {}
const { normalizeEvent } = await import('./bridge.mjs');

test('normalize private message', () => {
  const m = normalizeEvent({post_type:'message',message_type:'private',message_id:42,user_id:123,raw_message:'你好',sender:{nickname:'测试用户'},time:1});
  assert.equal(m.text,'你好'); assert.equal(m.user_id,'123');
});
test('ignore non-message', () => {
  assert.equal(normalizeEvent({post_type:'notice'}), null);
});
test('segment array text', () => {
  const m = normalizeEvent({post_type:'message',message_type:'group',message_id:1,user_id:2,group_id:3,message:[{type:'text',data:{text:'hi'}},{type:'image',data:{}}]});
  assert.equal(m.text,'hi'); assert.equal(m.group_id,'3');
});

test('at_me detection', () => {
  const m = normalizeEvent({post_type:'message',message_type:'group',message_id:9,user_id:2,group_id:3,self_id:999,message:[{type:'at',data:{qq:'999'}},{type:'text',data:{text:' 在吗'}}]});
  assert.equal(m.at_me, true);
});

const { extractReplyId, cacheQuotedMessage, resolveQuote, buildOutboundMessage, typingParams } = await import('./bridge.mjs');

test('reply id from CQ code and segment', () => {
  assert.equal(extractReplyId({}, '[CQ:reply,id=-123]这个呢'), '-123');
  assert.equal(extractReplyId({message:[{type:'reply',data:{id:456}}]}, ''), '456');
  assert.equal(extractReplyId({}, '普通消息'), null);
});

test('normalize strips reply CQ and records reply_to_id', () => {
  const m = normalizeEvent({post_type:'message',message_type:'group',message_id:10,user_id:2,group_id:3,raw_message:'[CQ:reply,id=99]Muse 这个记一下',sender:{nickname:'甲'},time:1});
  assert.equal(m.reply_to_id, '99');
  assert.equal(m.text, 'Muse 这个记一下');
});

test('quote resolves from cache', async () => {
  cacheQuotedMessage({message_id:99,text:'明天三点老地方',sender_name:'乙',user_id:'7',message_type:'group',group_id:'3',time:1,attachments:[]});
  const msg = {reply_to_id:'99',message_type:'group',group_id:'3',quoted:null};
  await resolveQuote(msg, async () => { throw new Error('should not fetch'); });
  assert.equal(msg.quoted.text, '明天三点老地方');
  assert.equal(msg.quoted.source, 'cache');
});

test('quote falls back to get_msg, then unavailable', async () => {
  const msg = {reply_to_id:'100',message_type:'private',group_id:null,quoted:null};
  await resolveQuote(msg, async () => ({message_type:'private',time:2,sender:{nickname:'丙',user_id:8},message:[{type:'text',data:{text:'原文在此'}}]}));
  assert.equal(msg.quoted.text, '原文在此');
  assert.equal(msg.quoted.source, 'get_msg');
  const miss = {reply_to_id:'101',message_type:'private',group_id:null,quoted:null};
  await resolveQuote(miss, async () => { throw new Error('not found'); });
  assert.equal(miss.quoted.unavailable, true);
});

test('outbound message carries reply segment only when asked', () => {
  assert.equal(buildOutboundMessage({text:'你好'}), '你好');
  const withQuote = buildOutboundMessage({text:'记下了',reply_to_id:99});
  assert.deepEqual(withQuote[0], {type:'reply',data:{id:'99'}});
  assert.equal(withQuote[1].data.text, '记下了');
});

const { mergeMessages, validateOutbound, evaluateHealth, pruneDir, downloadWithResume } = await import('./bridge.mjs');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('burst merge combines text and ids', () => {
  const a = {message_id:1,text:'第一句',attachments:[],at_me:false,reply_to_id:null,quoted:null,time:1,received_at:'t1'};
  const b = {message_id:2,text:'第二句',attachments:[{type:'image'}],at_me:true,reply_to_id:'9',quoted:{text:'原文'},time:2,received_at:'t2'};
  const m = mergeMessages(a,b);
  assert.equal(m.text, '第一句\n第二句');
  assert.equal(m.merged_count, 2);
  assert.deepEqual(m.message_ids, [1,2]);
  assert.equal(m.message_id, 2);
  assert.equal(m.quoted.text, '原文');
  assert.equal(m.at_me, true);
});

test('outbound guard rejects empty, placeholder and flag-like text', () => {
  assert.equal(validateOutbound({user_id:1,text:'你好'}), null);
  assert.ok(validateOutbound({user_id:1,text:'  '}));
  assert.ok(validateOutbound({user_id:1,text:'-'}));
  assert.ok(validateOutbound({user_id:1,text:'--key abc'}));
  assert.ok(validateOutbound({text:'没收件人'}));
  assert.ok(validateOutbound({user_id:1,voice_file:'/nonexistent/x.mp3'}));
});

test('health verdicts', () => {
  const now = Date.now();
  assert.equal(evaluateHealth({ws_connected:true,updated_at:new Date(now).toISOString(),inbox_count:0,outbox_count:0}, now).code, 0);
  assert.equal(evaluateHealth(null, now).code, 2);
  assert.equal(evaluateHealth({ws_connected:false,disconnected_since:new Date(now-20*60000).toISOString(),updated_at:new Date(now).toISOString()}, now).code, 2);
  assert.equal(evaluateHealth({ws_connected:true,updated_at:new Date(now-10*60000).toISOString()}, now).code, 2);
});

test('prune removes old files, keeps protected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'));
  const old = path.join(dir,'old.txt'), keep = path.join(dir,'keep.txt'), fresh = path.join(dir,'fresh.txt');
  for (const f of [old,keep,fresh]) fs.writeFileSync(f,'x');
  const past = new Date(Date.now()-40*24*3600*1000);
  fs.utimesSync(old,past,past); fs.utimesSync(keep,past,past);
  const removed = pruneDir(dir, 30*24*3600*1000, Date.now(), new Set([keep]));
  assert.equal(removed, 1);
  assert.ok(fs.existsSync(keep) && fs.existsSync(fresh) && !fs.existsSync(old));
});

test('download resumes with Range after a cut', async () => {
  const dest = path.join(os.tmpdir(), 'resume-test-' + Date.now() + '.bin');
  let calls = 0;
  const full = Buffer.from('0123456789');
  const mockFetch = async (url, opts) => {
    calls++;
    if (calls === 1) {
      return { ok:true, status:200, headers:{get:(h)=>h==='content-length'?'10':null},
        arrayBuffer: async () => full.subarray(0,4) };
    }
    assert.equal(opts.headers.Range, 'bytes=4-');
    return { ok:true, status:206, headers:{get:(h)=>h==='content-range'?'bytes 4-9/10':null},
      arrayBuffer: async () => full.subarray(4) };
  };
  const size = await downloadWithResume('https://example.invalid/f', dest, mockFetch, 3);
  assert.equal(size, 10);
  assert.equal(fs.readFileSync(dest,'utf8'), '0123456789');
  fs.unlinkSync(dest);
});

test('image outbound builds image segment with optional caption', () => {
  assert.deepEqual(buildOutboundMessage({ image_file: '/tmp/x.png' }, null, 'QUJD'),
    [{ type: 'image', data: { file: 'base64://QUJD' } }]);
  assert.deepEqual(buildOutboundMessage({ image_file: '/tmp/x.png', text: '看' }, null, 'QUJD'),
    [{ type: 'image', data: { file: 'base64://QUJD' } }, { type: 'text', data: { text: '看' } }]);
  assert.equal(buildOutboundMessage({ image_file: '/tmp/x.png', reply_to_id: 9 }, null, 'QUJD')[0].type, 'reply');
});

test('image outbound validation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-'));
  const img = path.join(dir, 'x.png'); fs.writeFileSync(img, 'png');
  assert.equal(validateOutbound({ user_id: 1, image_file: img }), null);
  assert.equal(validateOutbound({ user_id: 1, image_file: img, text: '配文' }), null);
  assert.match(validateOutbound({ user_id: 1, image_file: path.join(dir, 'no.png') }), /not found/);
  assert.match(validateOutbound({ user_id: 1, image_file: img, voice_file: img }), /together/);
});

test('typing params', () => {
  assert.deepEqual(typingParams('123', true), { user_id: 123, event_type: 1 });
  assert.deepEqual(typingParams(123, false), { user_id: 123, event_type: 0 });
});
