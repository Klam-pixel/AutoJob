#!/bin/bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
export PATH="/opt/homebrew/bin:${PATH:-/usr/bin:/bin}"
exec node src/cli.js "$@"
