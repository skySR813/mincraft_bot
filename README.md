# Minecraft Bot backup (sanitized)

Mineflayer-based Minecraft Java Bot (linux-agent) with GUI/log viewer,
open-pit chunk digging, water-elevator/ladder recovery, no-scaffold rule,
fast `!` game-chat handling, and tiered perception
(near radius 12-16 high frequency / far radius 32 coarse low frequency).

Secrets, tokens, authentication data, logs, state files and world data
are excluded. Copy `linux-agent/agent.env.example` to `agent.env` locally
and set a local token; never commit it.
