#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
  test)
    host="${2:?usage: agent-target.sh test WINDOWS_LAN_IP}"
    sed -i "s/^MC_HOST=.*/MC_HOST=$host/; s/^MC_PORT=.*/MC_PORT=25565/" agent.env
    ;;
  prod)
    sed -i "s/^MC_HOST=.*/MC_HOST=127.0.0.1/; s/^MC_PORT=.*/MC_PORT=25568/" agent.env
    ;;
  *) echo "usage: $0 test WINDOWS_LAN_IP | prod" >&2; exit 2;;
esac
grep -E '^MC_(HOST|PORT|VERSION|AUTH)=' agent.env
