#!/usr/bin/env bash
# Fails if prisma/schema.prisma has changes with no migration to match.
#
# One statement is ignored, and only one: CREATE EXTENSION for PostGIS. Diffing
# FROM migrations under Prisma's postgresqlExtensions preview feature does not
# carry extension state across, so the extension always looks missing even when
# the shadow database demonstrably has it. Every other difference — a table, a
# column, an index, an enum value — fails the check.
set -euo pipefail

: "${SHADOW_DATABASE_URL:?set SHADOW_DATABASE_URL to an empty database}"

diff_sql="$(npx prisma migrate diff \
  --from-migrations prisma/migrations \
  --to-schema-datamodel prisma/schema.prisma \
  --shadow-database-url "$SHADOW_DATABASE_URL" \
  --script)"

remaining="$(printf '%s\n' "$diff_sql" \
  | grep -v -E '^CREATE EXTENSION IF NOT EXISTS "postgis"' \
  | grep -v -E '^\s*--' \
  | grep -v -E '^\s*$' || true)"

if [[ -n "$remaining" ]]; then
  echo "Schema has drifted from the committed migrations. Generate a migration for:" >&2
  printf '%s\n' "$remaining" >&2
  exit 1
fi

echo "No drift: schema matches committed migrations."
