# BRIEF-T_A73E432C - Verificar migraciones 0025 a 0031 de PeriodistApp contra DATOS REALES (veredicto GO/NO-GO para desplegar 95af571 a vps/main)

- Tarjeta kanban: `t_a73e432c` (board `default`, prioridad 85, assignee `devin-orchestrator`)
- Worktree Orca (tu cwd): `C:/Users/Asus/orca/workspaces/periodistapp/t-a73e432c-migration-verify`
- Rama: `t_a73e432c-migration-verify` - base: `origin/master` @ `95af571bb362efab339e24c5c9c1d8705514a09b` (`merge(topic-analysis): confirmar temas en 2 fases y extraer insights`)
- Repo: `adriangmrraa/Notas-Radio-Uno` (remote `origin`). Remote `periodistapp` (= `adriangmrraa/PeriodistApp-6.0`) es OTRO repo: NO publicar ahi. Remote `vps` = `vps:/opt/periodistapp/repo.git` (VPS de produccion).
- Default branch = `master` (NO existe `origin/main`).

---

## 1. Objetivo

El codigo de `95af571` ya esta integrado y gateado. Lo que falta - y es un BLOQUEANTE DE PRODUCCION - es probar que la cadena de migraciones 0025 -> 0031 se puede aplicar sobre una base CON FILAS REALES, y no sobre una base vacia.

La verificacion que ya se corrio fue PGlite en memoria sobre base VACIA (verde, idempotente, `OK`). Eso NO prueba:
- el backfill sobre las filas que ya existen en prod,
- un `ALTER TABLE` de nulabilidad sobre una columna POBLADA (puede fallar por datos preexistentes),
- constraints/FKs que choquen con filas preexistentes,
- `0031_topic_pending_confirmations` contra tablas ya pobladas (`persons`, `transmissions`, ...).

Entregable: un informe con veredicto GO o NO-GO para desplegar `95af571` a `vps/main`, mas el plan de rollback. NO despliegues. El push a `vps/main` es un acto aparte, con autorizacion del operador.

---

## 2. Estado medido (leido, no inventado) - 2026-12-01 ~01:3x ART

- `origin/master` = `95af571` (contiene el merge de `topic-analysis` + las migraciones 0025 a 0030 de gurnard + 0031).
- `vps/main` = `d43bfd2` -> 52 commits atras de master.
- El hook `post-receive` de `/opt/periodistapp/repo.git/hooks/post-receive` hace `git --work-tree=/opt/periodistapp/app checkout -f main` + `docker compose --env-file deploy/.env up -d --build` sobre `refs/heads/main` => cualquier push a `vps/main` = deploy + boot, y `runMigrations()` (`src/server/db/migrate.ts`) aplica las migraciones pendientes contra el `DATABASE_URL` real al arrancar.
- PROD (consultado read-only a `drizzle.__drizzle_migrations` desde el contenedor `periodistapp-web`; OJO: el contenedor `app-app-1` es OTRA app - Next.js/Mastra/pnpm - no confundir):
  - `PROD_TOTAL_MIGRATIONS=25`, ultima aplicada `2026-11-22T01:46:21.800Z`.
  - Tablas presentes: `persons`, `user_tenants`, `transmissions`, `job_queue`, `publish_jobs`, `zernio_profiles`. `users.tenant_id` ya existe.
  - `topic_pending_confirmations` NO existe (es 0031, esperada).
- => prod esta 7 migraciones atras: `0025_jobs_program_id`, `0026_core_t1`, `0027_saas_t2`, `0028_publish_t3`, `0029_backfill`, `0030_users_tenant_nullable`, `0031_topic_pending_confirmations`.

---

## 3. Procedimiento obligatorio (en este orden)

### 3.1 Preparar una base CON DATOS REALES - sin tocar prod

Preferencia (la mas segura): CLON LOCAL.

1. `pg_dump` READ-ONLY desde prod por SSH -> archivo dump local. Nunca escribir en prod, nunca `createdb` en el servidor de prod, nunca DDL/DML contra la base de prod.
2. Restaurar ese dump en un cluster PostgreSQL 18 efimero LOCAL (esta PC tiene PostgreSQL 18 nativo, sin Docker).

Herramientas disponibles en esta PC:
- `C:/Program Files/PostgreSQL/18/bin/` -> `pg_dump.exe`, `psql.exe`, `initdb.exe`, `createdb.exe`, `postgres.exe` (18.3).
- SSH a prod funciona: `ssh vps` (host `srv2180406`).

Patron de cluster efimero nativo en Windows (importante: `pg_ctl start` se cuelga sin consola):

```bash
# 1) initdb con auth trust (no pide password ni TTY)
"C:/Program Files/PostgreSQL/18/bin/initdb.exe" -D "<dir_cluster>" -U postgres --auth=trust -E UTF8 --no-locale
# 2) arrancar el postmaster DIRECTAMENTE (no pg_ctl start), stdin a DEVNULL y log a archivo
"C:/Program Files/PostgreSQL/18/bin/postgres.exe" -D "<dir_cluster>" -p 5442 -c listen_addresses=127.0.0.1 -c fsync=off -c full_page_writes=off
# 3) restaurar el dump
"C:/Program Files/PostgreSQL/18/bin/createdb.exe" -h 127.0.0.1 -p 5442 -U postgres prod_clone
"C:/Program Files/PostgreSQL/18/bin/psql.exe" -h 127.0.0.1 -p 5442 -U postgres -d prod_clone -v ON_ERROR_STOP=1 -q -f "<dump.sql>"
# 4) apagar al terminar
"C:/Program Files/PostgreSQL/18/bin/pg_ctl.exe" -D "<dir_cluster>" kill TERM
```

- `pg_dump` desde prod: el servidor puede ser de version anterior a 18 (pg_dump 18 puede dumpear servidores mas viejos). Si falla por version, medí y reportá el error exacto.
- Si el dump falla (permisos, tamaño, red) o el restore local es inviable: NO improvises. Reportá el comando que fallo y el mensaje textual, y pedí decisión. No saltees el paso ni declares GO sin evidencia.
- Alternativa aceptable si el dump local resulta inviable: usar un entorno de STAGING en el VPS SI existe (revisá `/opt/periodistapp/` y los compose files por SSH). Si solo existe prod, NO apliques migraciones ahi.

### 3.2 Aplicar la cadena 0025 a 0031 completa sobre la base clonada

- Aplica los archivos `drizzle/*.sql` EN ORDEN (0025, 0026, 0027, 0028, 0029, 0030, 0031), partiendo de una base clonada que tiene 25 migraciones aplicadas.
- Usa `psql -v ON_ERROR_STOP=1` y una sentencia por archivo: si una falla, la cadena entera aborta y el gate debe abortarse (una cadena que no aplica limpia midio otra cosa).
- Medí y reportá con numeros reales:
  - cuantas filas toco el backfill de 0029 (esperadas vs reales; conta antes/despues con `SELECT count(*)`),
  - que hizo el `ALTER` de 0030 sobre `users.tenant_id` ya poblada: fallo por datos preexistentes? cuantas filas quedaron con `tenant_id` nulo?,
  - si 0031 crea `topic_pending_confirmations` con sus FKs e indices sin conflicto contra `persons`/`transmissions` ya poblados,
  - el estado de las 7 migraciones en `drizzle.__drizzle_migrations` de la base clonada (hash/tag esperado por fila).
- ANTES de aplicar 0030, inspecciona si existen filas en `users` que quedarian huerfanas (`tenant_id` nulo o `tenant_id` sin `tenant` valida). Si el `ALTER` va a fallar, ESO es el hallazgo: medilo y reportalo, no lo fuerces con un `DROP NOT NULL` improvisado.

### 3.3 Idempotencia sobre la base CON DATOS

- Re-aplica 0029, 0030 y 0031 (y la cadena completa si es facil) una segunda vez sobre la base ya migrada.
- Confirma que NO duplican filas, NO fallan y NO alteran el resultado. Esto es justo lo que PGlite en base vacia no podia probar.
- Registra el conteo de filas antes/despues de la re-aplicacion.

### 3.4 Smoke funcional sobre la base clonada

- Arranca el server contra la base CLONADA (NO prod) y comprueba que `/api/health` reporta las migraciones correctas y que `runMigrations()` NO intenta re-aplicar lo ya aplicado (el guard usa `__drizzle_migrations` con `hash = tag`).
- Si el server exige un `DATABASE_URL` que no podes supplied sin secreto: usa el de la base local y NO imprimas/copies ninguna credencial a archivos, logs o reportes. Si el arranque es impractical (p.ej. requiere servicios externos), dilo como NO VERIFICADO con el motivo, y segui con el resto.

### 3.5 Informe y veredicto

Escribi el informe en `docs/results/RESULT-T_A73E432C.md` (en este worktree) con:
- (a) estado real de prod medido (migraciones aplicadas, tablas, filas relevantes) y como lo mediste,
- (b) que se verifico contra datos reales (backfill, ALTER, 0031, idempotencia, smoke), con numeros y comandos,
- (c) diferencias entre base vacia y base con datos (este es el valor de este trabajo),
- (d) veredicto GO / NO-GO para desplegar `95af571` a `vps/main`, explicito y en una linea,
- (e) plan de rollback si el deploy falla a mitad.

---

## 4. Reglas duras

- NUNCA aplicar migraciones contra la base de produccion. Cero DDL/DML de la cadena 0025 a 0031 contra prod. Cero `createdb`/`dropdb` en el servidor de prod.
- NUNCA hacer `git push` a `vps/main` ni a `origin/master`. Solo commits en tu rama. Si crees que el veredicto es GO, no lo ejecutes: es un acto aparte con autorizacion.
- NUNCA tocar el checkout compartido `C:/Users/Asus/Documents/estabilizacion/periodistapp` (es compartido con otras sesiones). Todo en este worktree.
- NUNCA tocar `src/modules/payments/`, `/admin/solicitudes`, `/admin/pagos` ni ningun otro modulo de producto: este trabajo es de VERIFICACION, no de features.
- CERO secretos en logs, archivos o reportes: el `DATABASE_URL` no se imprime, no se copia a un archivo, no va al informe. Si un comando lo imprime, enmascaralo.
- `git add` con paths explicitos, nunca `-A`/`-fd`. Commits convencionales, sin atribucion de IA, sin `Co-Authored-By`.
- PROHIBIDO INVENTAR: si un numero no lo mediste, no lo escribas. Si un paso no se pudo correr, va explicitamente como NO VERIFICADO con el motivo, no como verde.
- Si el clon de prod no es viable por tamaño/permisos/red: reporta el bloqueo exacto (comando + mensaje) y pedi decisión. No saltees la verificacion.

## 5. Criterio de aceptacion (machine-checkable)

El trabajo esta terminado solo si, en disco, existe:

1. `docs/results/RESULT-T_A73E432C.md` en este worktree, con las secciones (a) a (e) y una linea de veredicto EXACTAMENTE `VEREDICTO: GO` o `VEREDICTO: NO-GO`.
2. El script o scripts de verificacion que usaste, commiteados en la rama (con paths explicitos), re-ejecutable.
3. Los logs de las mediciones clave (conteos de filas antes/despues, salida de la re-aplicacion idempotente) referenciados desde el informe (inline o como archivos `*.log` en el worktree).
4. Salida de los comandos de verificacion con exit code real citado en el informe (no "parecio bien").
5. `git status --porcelain` con solo los archivos que commiteaste, y `git log --oneline origin/master..HEAD` mostrando tus commits.
6. Si algo quedo NO VERIFICADO, el informe lo dice en esa misma linea. Un informe sin "NO VERIFICADO" que no haya ocurrido es un informe invalido.

## 6. Contexto de gates (ya verdes sobre 95af571 - NO rehacer)

`npx tsc --noEmit` EXIT 0; `npx vitest run` EXIT 0 (74 files / 1517 tests); `npm run build` EXIT 0 ("No schema changes"); `node scripts/verify-migration-pglite.mjs` EXIT 0 (0031 aplicada + idempotente sobre base vacia); `git diff --check` EXIT 0. CI GitHub: run `46575036836` sobre `95af571`.

Si escribis codigo de producto nuevo, corre los gates del repo sobre TU arbol (`npx tsc --noEmit`, `npm run build`, `npx vitest run`) con exit code real. Si solo escribis scripts de verificacion: `npx tsc --noEmit` + ejecutar el script y citar su exit code.

## 7. Como reportas

Al terminar, deja el resultado en el informe y responde en el chat del terminal con un resumen corto: que se aplico, cuantas filas cambio el backfill, que diferencias aparecieron entre base vacia y base con datos, y la linea `VEREDICTO: GO` o `VEREDICTO: NO-GO`. NO esperes aprobacion para terminar el trabajo: corre todo de punta a punta, de forma automatica, sin pedir permisos. Si un bloqueo real aparece, documentalo con el comando y el mensaje y segui con todo lo demas que si se pueda hacer.
