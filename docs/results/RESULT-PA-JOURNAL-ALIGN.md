# RESULT-PA-JOURNAL-ALIGN — Alineación del journal drizzle para destrabar el deploy de 95af571

- Fecha: 2026-12-01 (ART)
- Rama: `pa-journal-align-20261201` (base `cc0f751` = master `95af571` + verificación T_A73E432C)
- Delta sobre `BRIEF-T_A73E432C.md`: corrige la causa raíz del NO-GO — los `when` del journal de 0025-0030 quedaron con timestamps de la rama gurnard (`~1794194`) menores que el `created_at` máximo de prod (`1795311981800` = `when` de 0024), y el guard `folderMillis` del migrator las salteaba.
- Evidencia: `docs/results/logs-pa-journal-align/` (logs crudos citados inline)

---

## Cambio realizado

`drizzle/meta/_journal.json` — solo el campo `when` de las entradas 0025-0030. Tags, idx, breakpoints y snapshots intactos (verificado con `git diff`: 6 líneas `when` cambiadas, nada más).

| idx | tag | when antes | when después |
|---|---|---|---|
| 24 | `0024_young_tag` | 1795311981800 | 1795311981800 (sin tocar) |
| 25 | `0025_jobs_program_id` | 1794194328049 | 1795400000001 |
| 26 | `0026_core_t1` | 1794195066394 | 1795400060002 |
| 27 | `0027_saas_t2` | 1794195126457 | 1795400120003 |
| 28 | `0028_publish_t3` | 1794195150538 | 1795400180004 |
| 29 | `0029_backfill` | 1794195218277 | 1795400240005 |
| 30 | `0030_users_tenant_nullable` | 1794195268564 | 1795400300006 |
| 31 | `0031_topic_pending_confirmations` | 1796095116494 | 1796095116494 (sin tocar) |

Los nuevos `when` son estrictamente crecientes entre sí, `> 1795311981800` (último `created_at` de prod) y `< 1796095116494` (when de 0031). No hizo falta tocar 0024 ni 0031 ni los snapshots: el ordenamiento es posible dentro del rango pedido.

## Verificación contra clon local de prod

Procedimiento idéntico al de BRIEF-T_A73E432C: `pg_dump` read-only desde prod (Neon, URL obtenida por `ssh vps` + `docker inspect periodistapp-web`, nunca impresa) → EXIT=0, dump 224.615 bytes → restore en cluster PostgreSQL 18.3 efímero local (`initdb` + `postgres -p 5442`, auth trust) con las mismas dos salvedades documentadas antes (sin `vector` extension — `face_embeddings` tiene 0 filas — y sin líneas `pg_attver`).

**Desviación menor del dump**: esta vez el restore necesitó además `public.vector(512)` → `text` en `face_embeddings.embedding` (misma salvedad ya documentada en RESULT-T_A73E432C; la tabla tiene 0 filas y ninguna migración 0025-0031 la referencia).

### Migrator real (`scripts/verify-migrations-real-clone.mjs`, driver node-postgres = mismo `dialect.migrate` que `runMigrations()`)

| Paso | Comando | Exit | Resultado |
|---|---|---|---|
| Estado pre | `psql ... select count(*), max(created_at) from drizzle.__drizzle_migrations` | 0 | **25 filas**, max `created_at`=`1795311981800` (`pre_state.txt`) |
| Corrida 1 | `node scripts/verify-migrations-real-clone.mjs prod_clone` | **0** | `migrate() OK in 1409ms` (`migrator_run1.log`) |
| Estado post | idem | 0 | **32 filas**, max `created_at`=`1796095116494` (`post_state.txt`, `journal_tail.txt`) |
| Objetos | `psql ... to_regclass(...)` | 0 | los **11 objetos presentes** (`objects_check.txt`) |
| Corrida 2 (idempotencia) | `node scripts/verify-migrations-real-clone.mjs prod_clone` | **0** | `migrate() OK in 21ms`, sigue en **32 filas** (`migrator_run2.log`, `second_run_state.txt`) |

**Journal de 25 a 32 filas**: el migrator aplicó las 7 pendientes (0025, 0026, 0027, 0028, 0029, 0030, 0031) — antes del fix solo aplicaba 0031 y quedaba en 26.

**Objetos verificados presentes** (`objects_check.txt`, todos `t`/count=1):
`person_appearances`, `person_transmission`, `editorial_profile_versions`, `admin_impersonations`, `ai_cost_records`, `jobs_queue`, `tenant_quotas`, `asset_persons`, `image_models`, `topic_pending_confirmations`, `scheduled_jobs.program_id`, `guest_dossiers.person_id`.

Filas de datos post-migración (`second_run_state.txt`): `tenant_quotas`=1 (backfill 0029 sobre `usage_records`=1, igual que en la medición anterior), `person_transmission`=0 (`guests`=0 en prod).

## Gates

| Gate | Comando | Exit | Detalle |
|---|---|---|---|
| Typecheck | `npx tsc --noEmit` | **0** | log vacío |
| Tests | `npx vitest run` | **0** | **74 files / 1517 tests passed** (92.46s) |
| Build | `npm run build` | **0** | `No schema changes, nothing to migrate` |
| drizzle-kit | `npx drizzle-kit generate` | **0** | `No schema changes` — no creó migración nueva ni desalineó el journal (solo persiste mi edición de `when`) |
| Whitespace | `git diff --check` | **0** | limpio |

Todos con `NODE_OPTIONS=--max-old-space-size=4096`.

## Diferencia clave vs RESULT-T_A73E432C

Mismo clon de prod (25 migraciones aplicadas, datos casi vacíos), mismo migrator real: **antes** `migrate() OK` pero +1 sola fila (0031) y 11 objetos ausentes; **ahora** +7 filas y los 11 objetos presentes. El único cambio es el `when` del journal — confirma que el NO-GO era exclusivamente el guard `folderMillis`, no los datos ni el SQL.

## Confirmaciones

- **Nada se aplicó contra prod**: el pg_dump fue read-only; todo DDL/DML corrió contra el cluster local efímero (`127.0.0.1:5442`). Cero escrituras en prod, cero `createdb`/`dropdb` remoto.
- No se tocó `vps/main` ni `origin/master`: solo esta rama.
- No se imprimió ni guardó `DATABASE_URL` (extraída a archivo temporal fuera del repo, usada solo por pg_dump, no commiteada).
- No se editaron snapshots, tags, idx ni breakpoints.

## Veredicto

**VEREDICTO: GO**

Con los `when` alineados, el migrator real aplica las 7 migraciones pendientes sobre una base con el estado real de prod (25 filas en `__drizzle_migrations`) y deja el journal en 32 filas con todos los objetos presentes; la segunda corrida es no-op. El deploy de `95af571` (+ este commit de journal) a `vps/main` ya no deja el schema incompleto.

## Plan de rollback

1. **Código**: revertir el ref — `git push vps <sha-anterior>:refs/heads/main` (el hook `post-receive` redeploya) o en el VPS `git --work-tree=/opt/periodistapp/app checkout -f <sha> && docker compose --env-file deploy/.env up -d --build`.
2. **Journal en prod** (si el deploy aplica las migraciones y hubiera que deshacer): el migrator corre las 7 pendientes en UNA transacción (all-or-nothing por corrida). Si aplicó y hay que volver: dropear las tablas nuevas (`person_appearances`, `person_transmission`, `editorial_profile_versions`, `admin_impersonations`, `ai_cost_records`, `jobs_queue`, `tenant_quotas`, `asset_persons`, `image_models`, `topic_pending_confirmations`), revertir columnas/FKs agregadas (`scheduled_jobs.program_id`, `guest_dossiers.person_id`, `job_executions.transmission_id`, `programs.editorial_overrides`, columnas de `tenants`/`plans`/`subscriptions`), y borrar las 7 filas de `drizzle.__drizzle_migrations` con `created_at` entre `1795400000001` y `1796095116494`. Todo aditivo: no hay drops ni rewrites de datos en la cadena.
3. **Contención**: si el server crash-loopea en `runMigrations`, el paso 1 restaura el build previo.
