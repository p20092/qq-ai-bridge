# AGENTS.md — qq-ai-bridge 部署契约

给接手部署的 AI 助理（Muse 等）看的。目标：把 QQ 小号通过
LLBot（OneBot v11）接进助理，机主私聊 + 指定小群聊天。

## 部署步骤
1. 先确认机主有 QQ 小号（不要用主号，协议登录有风控风险）、
   指定小群号、LLBot 跑在哪（优先家里常开设备：旧手机/盒子，
   家庭宽带 IP 登录最稳；云服务器出口 IP 轮换会反复掉线）。
2. LLBot 开启 OneBot v11 正向 WebSocket，设置 access token。
   跨设备时 LLBot 监听 0.0.0.0 并设 token，桥侧用
   tailscale-forward.mjs 转发，不要把 OneBot 端口裸露公网。
3. 复制 config.example.json 为 config.json，填 ownerQq、
   allowedGroupIds、onebotWsUrl、onebotToken。
   token 只进 config.json：不让机主把 token 粘进聊天，
   不把 config.json 提交到任何仓库。
4. node --test bridge.test.mjs tailscale-forward.test.mjs 全过后
   再启动 node bridge.mjs，node bridge.mjs health 应为 OK。
5. 端到端验证：机主私聊、群里 @、引用一条旧消息提问、
   连发两条只回一轮、好友申请不自动通过。逐项验证再报完成。

## 运行规则
- 白名单代码层强制；非机主只能聊天答疑，命令与私人数据只认机主。
- 好友申请永不自动通过，等机主确认。
- 发送超时标记 unknown，绝不自动重发（可能已送达）。
- 掉线告警看 bridge.log 的 ALERT / ALERT-RECOVERED 与
  bridge-status.json；需要扫码时先确认机主在场再生成二维码，
  二维码会过期，不要半夜发。
- 改桥代码后先跑测试，再重启，重启后查 health 与日志确认重连。
