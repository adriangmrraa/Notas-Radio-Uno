# RESULT-T_A73E432C — Verificación de migraciones 0025→0031 contra datos reales

- Fecha: 2026-12-01 (ART)
- Rama: `t_a73e432c-migration-verify` @ `95af571` (= `origin/master`)
- Base del veredicto: `95af571` hacia `vps/main`
- Evidencia: `docs/results/logs-t_a73e432c/` (logs crudos citados inline)

---

## (a) Estado real de prod medido

La base de prod es **Neon Postgres** (`*.neon.tech/periodistapp`, relevado read-only desde `docker inspect periodistapp-web` en `srv2180406`; la credencial nunca se imprimió ni se guardó en archivos del repo).

Clonado read-only con `pg_dump` (PostgreSQL 18.3 local → `pg_dump.exe "$DATABASE_URL" --no-owner --no-privileges`, **EXIT=0**, dump de 219.271 bytes) y restaurado en un cluster PostgreSQL 18.3 efímero local (`initdb` + `postgres -p 5442`, auth trust, `fsync=off`).

**Desviaciones del restore local (documentadas, no afectan a las migraciones 0025-0031):**
1. `CREATE EXTENSION vector` omitido: pgvector no está instalado en el PostgreSQL 18 local. `face_embeddings` (única tabla con `vector(512)`) tiene **0 filas** en prod (verificado en el bloque COPY del dump) y ninguna migración 0025-0031 la referencia. Columna restaurada como `text`.
2. 739 líneas `ALTER COLUMN ... SET (pg_attver=...)` eliminadas: artefacto del dump de Neon, parámetro no reconocido por PG 18 vanilla (`unrecognized parameter "pg_attver"`).

Estado de la base clonada (= estado real de prod), medido con `psql` (`logs/pre_state.txt`):

| Métrica | Valor |
|---|---|
| `drizzle.__drizzle_migrations` | **25 filas**, max `created_at` = `1795311981800` |
| Última migración aplicada | hash `e6b698cd…` = sha256(`drizzle/0024_young_tag.sql`) → prod aplicó **0000–0024** |
| `users` | 2 (2 con `tenant_id`, 0 nulos, 0 huérfanos) |
| `tenants` / `persons` / `user_tenants` | 2 / 2 / 2 |
| `transmissions`, `guests`, `guest_dossiers`, `scheduled_jobs`, `job_queue`, `publish_jobs`, `zernio_profiles`, `face_embeddings` | **0 filas** |
| `usage_records` | **1 fila** |
| `users.tenant_id` nulabilidad | **`is_nullable = YES` ya en prod** (antes de 0030) |

Cómo se midió: pg_dump read-only por SSH→Neon + restore local + `psql` sobre el clon. Los conteos del clon son los de prod (dump íntegro, restore EXIT=0, `restore.log`/`restore2.log` sin errores).

---

## (b) Verificación contra datos reales

### Vía A — cadena literal 0025→0031 con `psql -v ON_ERROR_STOP=1` (una sentencia por archivo)

Logs: `apply_chain.log`, `pre_0029.txt`, `post_0029.txt`, `pre_0030.txt`, `post_chain.txt`. **Todos EXIT=0.**

- **0025–0028**: aplican limpio (EXIT=0 c/u). Crea `scheduled_jobs.program_id`+FK, `person_appearances`, `person_transmission`, `editorial_profile_versions`, `admin_impersonations`, `ai_cost_records`, `jobs_queue`, `tenant_quotas`, `asset_persons`, `image_models`, `guest_dossiers.person_id`+FK, índices y `JobExecutionStatus.skipped_quota`.
- **0029 backfill**: `usage_records`=1 → **`tenant_quotas` 0→1 fila** (period `2026-11`, `pipeline_hours=0.00`, `storage_mb=0.00`). `person_transmission` 0 filas insertadas (`guests`=0). `guest_dossiers.person_id` updates: 0 (`guest_dossiers`=0). El backfill toca exactamente lo esperado para el volumen real.
- **0030**: `users`=2, todas con `tenant_id` válido, 0 nulos, 0 huérfanos → `ALTER ... DROP NOT NULL` EXIT=0. La columna **ya era nullable en prod** → el ALTER es un no-op efectivo.
- **0031**: crea `topic_pending_confirmations` + 2 FKs (`tenants`, `transmissions`) + índices, sin conflicto contra tablas pobladas (`post_chain.txt`: 3 índices, 2 FKs, 0 filas).

Después de la vía A inserté manualmente en `__drizzle_migrations` las 7 filas que el migrator registra (hash = sha256 del `.sql`, `created_at` = `when` del journal; `journal_inserts.sql`) → 32 filas, max `created_at`=`1796095116494` (0031). Esto reproduce exactamente lo que el migrator escribe (`node_modules/drizzle-orm/pg-core/dialect.js:67`).

### Vía B — el migrator REAL de drizzle (lo que va a correr en prod)

Script commiteado y re-ejecutable: `scripts/verify-migrations-real-clone.mjs` (driver `node-postgres`; el guard de migraciones vive en `pg-core/dialect.migrate`, compartido por neon-serverless — el code path es idéntico). Clon fresco `prod_clone2` (25 migraciones, mismo dump).

`node scripts/verify-migrations-real-clone.mjs prod_clone2` → **`migrate() OK in 48ms`, EXIT=0** (`migrator_run1.log`).

Resultado en `drizzle.__drizzle_migrations` (`migrator_state.txt`): **26 filas (+1 sola)**. La única fila nueva es hash `2fd31a36…` = sha256(`0031_topic_pending_confirmations.sql`), `created_at`=`1796095116494`.

**0025, 0026, 0027, 0028, 0029 y 0030 fueron SALTEADAS silenciosamente.** Objetos ausentes después del "deploy" simulado:

`person_appearances`, `person_transmission`, `editorial_profile_versions`, `admin_impersonations`, `ai_cost_records`, `jobs_queue`, `tenant_quotas`, `asset_persons`, `image_models`, `scheduled_jobs.program_id`, `guest_dossiers.person_id` — todos inexistentes (`migrator_state.txt`).

**Causa raíz (medida, no inferida):** `pg-core/dialect.js:57-67` — el migrator aplica una migración solo si `lastDbMigration.created_at < migration.folderMillis`, donde `created_at` guarda el `when` de generación del journal (NO la fecha real de aplicación) y `folderMillis` es el `when` de cada entrada. En prod, max `created_at` = `1795311981800` (journal `when` de **0024**, 2026-11-22). Las entradas 0025–0030 tienen `when` ≈ `1794194-1794195` (**2026-11-09**, generadas en la rama gurnard antes del merge) → todas `<` → skip. Solo **0031** tiene `when`=`1796095116494` (2026-12-01) → aplica.

Segunda corrida del migrator: `migrate() OK in 19ms`, sigue en 26 filas → **idempotente a nivel journal** (`migrator_run2.log`).

### Idempotencia sobre base con datos (§3.3)

Re-aplicación con `psql` de **0029, 0030, 0031** sobre la base ya migrada (`idem_reapply.log`): **EXIT=0 las tres**, conteos idénticos antes/después (`idem_before.txt` = `idem_after.txt`: `tenant_quotas`=1, `person_transmission`=0, `guest_dossiers.person_id` seteados=0, `topic_pending_confirmations`=0). No duplican filas ni fallan.

La cadena completa 0025-0031 **no es re-aplicable por SQL** (0025 tiene `ADD CONSTRAINT` sin `IF NOT EXISTS`; 0026/0027/0028 tienen `CREATE TABLE` sin `IF NOT EXISTS`) — por diseño: la barrera de idempotencia es el journal de drizzle, no el SQL. El verify PGlite aplicaba archivos en orden sobre base vacía, por eso no detectó nada de esto.

### Smoke funcional (§3.4)

- **Migraciones**: verificado con el migrator real (Vía B) — es el mismo `dialect.migrate` que usa `runMigrations()` vía `neon-serverless/migrator`.
- **HTTP `/api/health`**: **NO VERIFICADO** — el server usa `@neondatabase/serverless` (Pool sobre WebSocket `wss://<host>/v2`); contra un Postgres local plano falla `SELECT 1` con `ECONNREFUSED 127.0.0.1:443` y el proceso sale antes de escuchar (`server_smoke.log`, SERVER_EXIT=1). No existe staging en el VPS y apuntar al `DATABASE_URL` de prod está prohibido. Dato útil: `healthService` reporta `applied` vs `expected`=32 entradas del journal → tras un deploy real se observaría `applied=26, expected=32` (degraded) y cualquier query a las tablas faltantes daría `42P01`.
- `npx tsc --noEmit`: **EXIT=0** (`tsc.log`).

---

## (c) Diferencias entre base vacía y base con datos

1. **El riesgo real no era el contenido de las filas sino el estado del journal.** La base de prod es casi vacía (2 users, 1 usage_record, 0 transmissions), así que el backfill y los ALTERs son trivialmente seguros — medido arriba. Pero prod tiene **25 filas en `__drizzle_migrations` con `created_at` = `when` de generación**, y 0025-0030 fueron generadas con `when` más viejo que 0024. PGlite-en-vacío aplica los `.sql` en orden y nunca evalúa este guard → por eso el gate anterior dio verde.
2. **El deploy no va a fallar ruidosamente**: `runMigrations()` corre las pendientes en UNA transacción; como solo "ve" pendiente a 0031, la aplica y el server bootea OK. El daño es silencioso: schema incompleto hasta que una feature toque `jobs_queue`, `tenant_quotas`, `person_appearances`, etc.
3. En base vacía, `users.tenant_id` ya era nullable en prod — 0030 es no-op; el ALTER de nulabilidad **no** era el riesgo aquí.

---

## (d) Veredicto

**VEREDICTO: NO-GO**

Desplegar `95af571` a `vps/main` tal cual deja prod con 6 migraciones (0025-0030) sin aplicar — el migrator las saltea por el guard de `folderMillis` — y el server arrancaría "exitoso" con tablas/columnas faltantes.

Condición para GO (a decidir por el operador, fuera de este brief): alinear el journal antes del deploy — p.ej. regenerar los `when` de 0025-0030 en `drizzle/meta/_journal.json` para que sean `> 1795311981800`, o aplicar 0025-0030 manualmente en prod e insertar sus filas de journal — y re-verificar con `scripts/verify-migrations-real-clone.mjs` que el migrator aplique las 7.

---

## (e) Plan de rollback si el deploy falla a mitad

El push a `vps/main` dispara `post-receive` → `checkout -f main` + `docker compose up -d --build` en `/opt/periodistapp/app`.

1. **Código**: revertir el ref — `git push vps d43bfd2:refs/heads/main` (vps/main actual) dispara el mismo hook y redeploya el build anterior; o en el VPS `git --work-tree=/opt/periodistapp/app checkout -f d43bfd2 && docker compose --env-file deploy/.env up -d --build` desde `/opt/periodistapp/app`.
2. **Base de datos**: el migrator aplica el set pendiente en UNA transacción → all-or-nothing por corrida; el escenario real de este NO-GO es "deploy "exitoso" con schema incompleto", no una migración a mitad. Si igual hubiera que deshacer 0031:
   ```sql
   DROP TABLE IF EXISTS public.topic_pending_confirmations;  -- cae FKs e índices
   DELETE FROM drizzle.__drizzle_migrations WHERE hash = '2fd31a36b36bda496e44a63944eba2146df968044322b7fadc9ba1c4de9cbd0b';
   ```
   Si un deploy corregido aplicara 0025-0030 y hubiera que volver: dropear las tablas nuevas (`person_appearances`, `person_transmission`, `editorial_profile_versions`, `admin_impersonations`, `ai_cost_records`, `jobs_queue`, `tenant_quotas`, `asset_persons`, `image_models`), las columnas/FKs agregadas (`scheduled_jobs.program_id`, `guest_dossiers.person_id`, `job_executions.transmission_id`, `programs.editorial_overrides`, columnas de `tenants`/`plans`/`subscriptions`), y borrar las 7 filas de journal. Todo aditivo: no hay drops ni rewrites de datos en la cadena.
3. **Contención**: si el server nuevo crash-loops (`process.exit(1)` en `runMigrations`), el compose queda con el contenedor caído — el paso 1 restaura el código previo y `up -d --build` lo levanta.

---

## Comandos de verificación (exit codes reales)

| Paso | Comando | Exit |
|---|---|---|
| pg_dump prod (read-only) | `pg_dump.exe "$DATABASE_URL" --no-owner --no-privileges` | 0 |
| restore clon ×2 | `psql -v ON_ERROR_STOP=1 -f prod_dump_local.sql` | 0 / 0 |
| apply 0025-0028, 0029, 0030, 0031 (psql) | `psql -v ON_ERROR_STOP=1 -q -f drizzle/NNNN.sql` | 0 c/u |
| re-apply 0029/0030/0031 | idem | 0 c/u |
| migrator real (node-postgres) | `node scripts/verify-migrations-real-clone.mjs prod_clone2` | 0 (aplicó solo 0031) |
| re-run migrator | idem | 0 (sin cambios, 26 filas) |
| server HTTP smoke | `npx tsx src/server/index.ts` c/ DATABASE_URL local | 1 — NO VERIFICADO (driver Neon ws) |
| typecheck | `npx tsc --noEmit` | 0 |
