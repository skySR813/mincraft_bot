# Minecraft Bot

Mineflayer-based Minecraft Java Edition bot and related tooling, snapshot as of 2026-12-24.

## Layout

- `linux-agent/` — main bot (`agent.js`), operation GUI (`gui.js`, port 3009),
  log viewer (`logs.js`, port 3010), start scripts, external open-pit guards
  (`bedrock_guard.py`, `openpit_guard.py`, `openpit_guard2.py`), and
  `viewer-patch/` (prismarine-viewer negative-Y / third-person camera patch,
  re-apply with `apply-negative-y-patch.py` after `npm install`).
- `discord-bot/` — Discord bot scaffold for sending instructions to the bot.
- `guards/` — nearby-chunk guard and candidate scan/move helpers (2026-12-24).
- `selfcheck/` — self-check harness API used on 2026-12-23.
- `tests/` — fixed-environment tests (from the 2026-12-23 supplied version).

## Notes

- Secrets are not included: `agent.env`, `gui.token`, Discord tokens, logs,
  world data, and runtime state files are excluded. See
  `linux-agent/agent.env.example` for required settings.
- Open-pit digging rules in use: full 16x16 chunks, no scaffold placement
  during normal digging (a few blocks only to escape/move), stop above the
  bedrock layer, protect spawner/vault/chest cells only, stay near the
  previous work area, and do not break houses or surrounding land.
