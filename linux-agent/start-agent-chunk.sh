#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
set -a
. ./agent.chunk.env
set +a
while true; do
  node agent.js
  code=$?
  if [ "$code" -eq 0 ]; then exit 0; fi
  echo "agent exited code=$code; restarting in 5s"
  sleep 5
done
