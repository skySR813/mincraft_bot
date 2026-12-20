#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
set -a
. ./agent.env
set +a
exec node agent.js
