# qq-ai-bridge

[English](README.en.md)

![架构图](bot-proof.png)

通过 LLBot（OneBot v11）把 QQ 接到个人 AI 助手的自研桥接程序。

## 架构
QQ 小号 -> LLBot（OneBot v11 WebSocket）-> bridge.mjs
-> inbox/*.json -> AI 助手被唤醒生成回复 -> outbox/*.json -> bridge.mjs -> QQ

LLBot 可以和桥跑在同一台机器上（默认 ws://127.0.0.1:3001），
也可以跑在家里另一台常开设备上（比如旧手机），通过 Tailscale 连回来：
家里设备上 LLBot 监听 0.0.0.0:3001 并设置 OneBot token，
桥这边用 tailscale-forward.mjs 把本地 127.0.0.1:3002 转发到那台设备。

## 功能
- 私聊白名单：机主本人、指定小群成员、allowedPrivateIds 里的好友
- 小群白名单：只接受指定群，群里 @ 机器人或喊触发词即可聊天
- 群成员自动同步（连接时 + 每 10 分钟），新成员也能私聊
- 群里非机主成员只能聊天答疑，不能执行任务，也接触不到私人数据
- 附件下载：图片/语音/文件/视频自动下载到 attachments/，带重试
- 好友申请：不自动通过，写入 inbox 等机主确认，再用 outbox 动作通过/拒绝
- 语音回复：outbox 里写 voice_file，桥以 base64 record 段发出
  （需要 LLBot 装 @luckylillia-dev/plugin-ffmpeg 做 SILK 转换，发送较慢）
- 收件箱/发件箱文件队列（原子写入）、断线自动重连、已发送归档
- 单实例 pidfile 锁、message_id 去重，防重复回复

## 使用
1. 把 config.example.json 复制为 config.json，填机主 QQ、允许的群号，
   需要时填 onebotToken / allowedPrivateIds / triggerKeywords
2. 启动 LLBot 并开启 OneBot 正向 WebSocket（默认 ws://127.0.0.1:3001）
3. 运行 node bridge.mjs
4. 测试：node --test bridge.test.mjs tailscale-forward.test.mjs

## outbox 格式
- 文字私聊：{"message_type":"private","user_id":"<QQ>","text":"..."}
- 文字群聊：{"message_type":"group","group_id":"<群号>","text":"..."}
- 语音：把 text 换成 "voice_file":"/path/to/voice.mp3"
- 好友申请处理：{"action":"set_friend_add_request","flag":"<inbox里的flag>","approve":true}

仅个人自用，不对外提供服务。
