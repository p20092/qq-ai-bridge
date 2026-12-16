# qq-ai-bridge

[中文](README.md)


![Architecture](bot-proof.png)

Personal AI assistant bridge for QQ via LLBot (OneBot v11).

## Architecture
QQ alt account -> LLBot (OneBot v11 WebSocket) -> bridge.mjs
-> inbox/*.json -> AI agent hook -> outbox/*.json -> bridge.mjs -> QQ reply

## Features
- Private chat whitelist: only the owner QQ
- Group whitelist: only specified group(s), anyone in group can @ the bot to chat
- Non-owner group members can only chat; they cannot run tasks or access private data
- Atomic inbox/outbox file queue, auto-reconnect, send dedup via sent/ archive

## Usage
1. Copy config.example.json to config.json, fill ownerQq and allowedGroupIds
2. Start LLBot with OneBot forward WebSocket (default ws://127.0.0.1:3001)
3. node bridge.mjs
4. Tests: node --test bridge.test.mjs

Personal use only. Not a public service.
