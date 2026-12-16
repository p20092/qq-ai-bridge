# qq-ai-bridge

[English](README.en.md)


![架构图](bot-proof.png)

通过 LLBot（OneBot v11）把 QQ 接到个人 AI 助手的自研桥接程序。

## 架构
QQ 小号 -> LLBot（OneBot v11 WebSocket）-> bridge.mjs
-> inbox/*.json -> AI 助手被唤醒生成回复 -> outbox/*.json -> bridge.mjs -> QQ

## 功能
- 私聊白名单：只接受机主本人的 QQ
- 小群白名单：只接受指定群，群里任何人 @ 机器人即可聊天
- 群里非机主成员只能聊天答疑，不能执行任务，也接触不到私人数据
- 收件箱/发件箱文件队列（原子写入）、断线自动重连、已发送归档防重复

## 使用
1. 把 config.example.json 复制为 config.json，填机主 QQ 和允许的群号
2. 启动 LLBot 并开启 OneBot 正向 WebSocket（默认 ws://127.0.0.1:3001）
3. 运行 node bridge.mjs
4. 测试：node --test bridge.test.mjs

仅个人自用，不对外提供服务。
