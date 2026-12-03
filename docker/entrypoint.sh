#!/bin/sh
set -e
if [ "${DB_MIGRATIONS_RUN:-true}" = "true" ]; then
  echo "Applying database migrations..."
  npx prisma migrate deploy
fi
exec node dist/main.js
