# qq-ai-bridge

[English](README.en.md)

![架构图](bot-proof.png)

通过 LLBot（OneBot v11）把 QQ 接到个人 AI 助手的自研桥接程序。

## 在 Muse 里快速部署
把这句话发给你的 Muse：
```
帮我用 qq-ai-bridge 把 QQ 接入你：https://github.com/p20092/qq-ai-bridge
```
它会按仓库根目录的 AGENTS.md 自己完成部署，你只需要在扫码登录
和填机主 QQ 号两步配合。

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
- 附件下载：图片/语音/文件/视频自动下载到 attachments/，HTTP Range 断点续传 + 指数退避重试
- 好友申请：不自动通过，写入 inbox 等机主确认，再用 outbox 动作通过/拒绝
- 语音/图片回复：outbox 里写 voice_file 或 image_file（图片可带 text 配文），桥以 base64 段发出
  （需要 LLBot 装 @luckylillia-dev/plugin-ffmpeg 做 SILK 转换，发送较慢）
- 输入状态：收到私聊立即显示「对方正在输入」，回复发出自动熄灭（群聊 QQ 不显示）
- 引用还原：入站引用自动还原被引原文（本地缓存 30 天/1 万条 + OneBot get_msg 兜底，查不到标记 unavailable 不瞎猜）；outbox 写 reply_to_id 可带引用回复
- 连发合并：同一人 2 秒内连发的消息合并成一条 inbox（config mergeWindowMs 可调，0 关闭），只回一轮
- 发送防重复 + 正文守卫：发送账本记录每条 outbox 的结果，超时（可能已送达）绝不自动重发；空正文、占位符、以 -- 开头的正文拒绝发送
- health 自检：node bridge.mjs health 看连接状态、队列积压、引用缓存，退出码 0/1/2；断线超 10 分钟告警一次、每小时复报、恢复报平安（bridge.log + bridge-status.json）
- 保留清理：attachments/sent/failed/processed 保留 30 天，附件总量上限 500MB（引用缓存指着的文件豁免），bridge.log 超 10MB 轮转
- 收件箱/发件箱文件队列（原子写入）、断线自动重连、已发送归档
- 单实例 pidfile 锁、message_id 去重，防重复回复

## 使用
1. 把 config.example.json 复制为 config.json，填机主 QQ、允许的群号，
   需要时填 onebotToken / allowedPrivateIds / triggerKeywords
2. 启动 LLBot 并开启 OneBot 正向 WebSocket（默认 ws://127.0.0.1:3001）
3. 运行 node bridge.mjs
4. 测试：node --test bridge.test.mjs tailscale-forward.test.mjs

## outbox 格式
- 文字私聊：{"message_type":"private","user_id":"123456","text":"..."}
- 文字群聊：{"message_type":"group","group_id":"123456789","text":"..."}
- 语音：把 text 换成 "voice_file":"/path/to/voice.mp3"
- 好友申请处理：{"action":"set_friend_add_request","flag":"<inbox里的flag>","approve":true}
- 带引用回复：outbox 里加 "reply_to_id":<被引消息id>

## 已知限制（先说丑话）
- LLBot 是非官方协议客户端，登录态可能被 QQ 风控踢下线，需要重新扫码。
  把 LLBot 跑在家里常开设备（旧手机/盒子）上、用家庭宽带 IP 登录，
  比跑在云服务器上稳定得多；云端出口 IP 轮换是反复掉线的常见原因。
- 语音发送要经 SILK 转换，慢，且偶发超时；超时不代表没发出去，
  账本会把这类标记为 unknown 并停发，避免对方收到两条。
- 引用还原依赖本地缓存和 get_msg，缓存建立之前、又查不到的旧消息
  还原不了，会明确标记 unavailable。
- 连发合并会给每条消息加最多 mergeWindowMs（默认 2 秒）的等待。
- 附件从腾讯服务器下载的速度取决于桥所在网络，跨国链路可能很慢。

## 事故手记
- 云端跑 LLBot 时登录反复掉线、半夜要扫码：出口 IP 轮换触发风控。
  解法是把 LLBot 搬到家里旧手机，桥留在云端用 Tailscale 连回来。
- 发送超时后手动重发，对方收到两条：服务端收了消息却没回回执。
  现在发送账本对超时一律标记 unknown、绝不自动重发。
- 把 token 粘进聊天里配置：错误做法。token 只进 config.json，
  不进聊天、不进仓库、不进日志。

## 安全说明
- config.json 含 OneBot token，等同密码：只留在本地，永远不要提交或分享。
- 白名单在代码层强制：名单外私聊直接忽略，群聊只接受指定群；
  非机主只能聊天答疑，命令和私人数据只认机主。
- 好友申请永不自动通过，必须机主确认。

仅个人自用，不对外提供服务。
