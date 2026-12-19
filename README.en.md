# qq-ai-bridge

[中文](README.md)

![Architecture](bot-proof.png)

Personal AI assistant bridge for QQ via LLBot (OneBot v11).

## Architecture
QQ alt account -> LLBot (OneBot v11 WebSocket) -> bridge.mjs
-> inbox/*.json -> AI agent hook -> outbox/*.json -> bridge.mjs -> QQ reply

LLBot can run on the same machine as the bridge (default ws://127.0.0.1:3001),
or on an always-on device at home (e.g. a spare phone) reached over Tailscale:
LLBot there listens on 0.0.0.0:3001 with a OneBot token, and
tailscale-forward.mjs forwards local 127.0.0.1:3002 to that device.

## Features
- Private chat whitelist: owner, members of the allowed group(s), allowedPrivateIds
- Group whitelist: only specified group(s); @ the bot or say a trigger keyword to chat
- Group members auto-synced (on connect + every 10 minutes)
- Non-owner members can only chat; they cannot run tasks or access private data
- Attachment downloads (image/record/file/video) into attachments/, with retries
- Friend requests: never auto-approved; surfaced to inbox for owner confirmation,
  then approved/rejected via an outbox action
- Voice replies: set voice_file in outbox; sent as a base64 record segment
  (requires LLBot's @luckylillia-dev/plugin-ffmpeg for SILK conversion; slow)
- Atomic inbox/outbox file queue, auto-reconnect, sent/ archive
- Single-instance pidfile lock and message_id dedupe against duplicate replies

## Usage
1. Copy config.example.json to config.json; fill ownerQq and allowedGroupIds,
   plus onebotToken / allowedPrivateIds / triggerKeywords if needed
2. Start LLBot with OneBot forward WebSocket (default ws://127.0.0.1:3001)
3. node bridge.mjs
4. Tests: node --test bridge.test.mjs tailscale-forward.test.mjs

## Outbox format
- Private text: {"message_type":"private","user_id":"<QQ>","text":"..."}
- Group text: {"message_type":"group","group_id":"<group>","text":"..."}
- Voice: replace text with "voice_file":"/path/to/voice.mp3"
- Friend request: {"action":"set_friend_add_request","flag":"<flag from inbox>","approve":true}

Personal use only. Not a public service.
