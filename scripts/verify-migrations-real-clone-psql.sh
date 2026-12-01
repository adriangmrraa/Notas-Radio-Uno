#!/usr/bin/env bash
# verify-migrations-real-clone-psql.sh — aplica la cadena drizzle 0025->0031
# con psql -v ON_ERROR_STOP=1, una sentencia por archivo, sobre una base
# PostgreSQL local que ya tiene las 25 migraciones de prod (ver
# BRIEF-T_A73E432C). Mide backfill 0029, ALTER 0030 y objetos de 0031.
#
# Uso:  PGPORT=5442 PGUSER=postgres PGDATABASE=prod_clone bash scripts/verify-migrations-real-clone-psql.sh
# Requiere: cluster efimero local con el dump de prod restaurado.
set -u
PSQL="${PSQL:-psql}"
PORT="${PGPORT:-5442}"
USER_="${PGUSER:-postgres}"
DB="${PGDATABASE:-prod_clone}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

run() { "$PSQL" -h 127.0.0.1 -p "$PORT" -U "$USER_" -d "$DB" -v ON_ERROR_STOP=1 -q -f "$1"; }
q()   { "$PSQL" -h 127.0.0.1 -p "$PORT" -U "$USER_" -d "$DB" -P pager=off -c "$1"; }

echo "== pre-state =="
q "select count(*) as applied_migrations from drizzle.__drizzle_migrations;"

for f in 0025_jobs_program_id 0026_core_t1 0027_saas_t2 0028_publish_t3; do
  echo "== apply $f =="
  run "$ROOT/drizzle/$f.sql" || { echo "FAIL $f"; exit 1; }
done

echo "== pre-0029 =="
q "select 'usage_records' t,count(*) from usage_records union all select 'tenant_quotas',count(*) from tenant_quotas union all select 'guests',count(*) from guests union all select 'person_transmission',count(*) from person_transmission;"

echo "== apply 0029_backfill =="
run "$ROOT/drizzle/0029_backfill.sql" || { echo "FAIL 0029"; exit 1; }
q "select 'tenant_quotas' t,count(*) from tenant_quotas union all select 'person_transmission',count(*) from person_transmission;"

echo "== pre-0030 (users.tenant_id) =="
q "select count(*) total, count(tenant_id) with_tenant, count(*) filter (where tenant_id is null) null_tenant from users; select is_nullable from information_schema.columns where table_name='users' and column_name='tenant_id';"

echo "== apply 0030 =="
run "$ROOT/drizzle/0030_users_tenant_nullable.sql" || { echo "FAIL 0030"; exit 1; }
echo "== apply 0031 =="
run "$ROOT/drizzle/0031_topic_pending_confirmations.sql" || { echo "FAIL 0031"; exit 1; }

echo "== post-state =="
q "select 'topic_pending_confirmations' t,count(*) from topic_pending_confirmations union all select 'tpc_fks',count(*) from information_schema.table_constraints where table_name='topic_pending_confirmations' and constraint_type='FOREIGN KEY' union all select 'person_appearances',count(*) from person_appearances union all select 'jobs_queue',count(*) from jobs_queue union all select 'tenant_quotas',count(*) from tenant_quotas;"
echo "DONE"
