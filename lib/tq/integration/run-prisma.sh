#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
work="$(mktemp -d)"
cp "$root"/lib/tq/integration/{schema.prisma,prisma.config.mts,prisma.mjs} "$work/"
cd "$work"
npm install --no-audit --no-fund prisma@7.4.1 @prisma/client@7.4.1 @prisma/adapter-libsql@7.4.1
./node_modules/.bin/prisma generate
./node_modules/.bin/prisma db push
node prisma.mjs "$root"
