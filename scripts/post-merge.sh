#!/bin/bash
set -e

# Install dependencies to match the merged lockfile.
pnpm install --frozen-lockfile

# NOTE: We intentionally do NOT run `drizzle-kit push` here.
#
# This project's database is NOT managed by the Drizzle schema. It is managed by
# idempotent raw-SQL migrations in artifacts/api-server/src/lib/startupMigrations.ts,
# which run via runOnce(...) every time the API server boots and heal any drift
# between the live database and the Drizzle schema.
#
# Because of that intentional design, the live DB has objects the Drizzle schema
# does not declare (e.g. the companies.employee_pin column, legacy *_fkey
# constraints). `drizzle-kit push` would try to "correct" the DB back to the
# Drizzle schema -- dropping those objects (data loss) -- and it also blocks on
# interactive truncate prompts that hang under the non-interactive post-merge
# runner (stdin is closed). Running it here is both unsafe and broken.
#
# Schema changes are applied automatically: after this script, workflow
# reconciliation restarts the API server, which runs startupMigrations on boot.
