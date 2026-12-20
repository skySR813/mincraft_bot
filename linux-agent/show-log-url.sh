#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Print URLs only in the local terminal. Do not paste the token into chat.
token=$(tr -d '\r\n' < gui.token)
ips=$(
  {
    hostname -I 2>/dev/null || true
    tailscale ip -4 2>/dev/null || true
  } | tr ' ' '\n' | awk 'NF && !seen[$0]++'
)

printed=0
for ip in $ips; do
  case "$ip" in
    100.*) label='Tailscale' ;;
    192.168.*|10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) label='LAN' ;;
    *) continue ;;
  esac
  printf '%s: http://%s:3010/?token=%s\n' "$label" "$ip" "$token"
  printed=1
done

if [ "$printed" -eq 0 ]; then
  echo 'LAN/Tailscale IPが見つかりませんでした。' >&2
  exit 1
fi
