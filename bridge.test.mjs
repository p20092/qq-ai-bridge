import test from 'node:test';
import assert from 'node:assert';
process.env.QQ_BRIDGE_CONFIG = new URL('./config.example.json', import.meta.url).pathname;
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
