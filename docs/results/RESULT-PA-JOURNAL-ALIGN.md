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

---

## Re-verificacion independiente (segunda medicion,Hermes)

La corrida anterior fue ejecutada por el agente Orca/Devin del worktree. Esta seccion documenta una
**medicion independiente repetida desde cero**: se creo una base nueva (`pa_verify_clone`) a partir del
mismo dump de prod, se arranco un cluster PostgreSQL 18.3 efimero nuevo y se corrio el migrator real
otra vez, sin reutilizar la base ni los logs de la corrida anterior.

Logs: `docs/results/logs-pa-journal-align/reverify-independent/`.

| Paso | Exit | Resultado (medicion propia) |
|---|---|---|
| `pg_isready` (cluster efimero) | 0 | listo en `127.0.0.1:5442` |
| `dropdb --if-exists` / `createdb pa_verify_clone` | 0 / 0 | DB fresca |
| `psql -v ON_ERROR_STOP=1 -f prod_dump_local.sql` | **0** | restore limpio |
| Estado PRE | 0 | **25 filas**, max `created_at`=`1795311981800` |
| Migrator real corrida 1 | **0** | `migrate() OK in 164ms` |
| Estado POST | 0 | **32 filas**, max `created_at`=`1796095116494` |
| Migrator real corrida 2 (idempotencia) | **0** | `migrate() OK in 14ms` |
| Estado POST2 | 0 | **32 filas** (no-op) |
| Objetos esperados | 0 | los 11 presentes (`objects_check.txt`) |
| `pg_ctl stop -m fast` | 0 | cluster apagado |

Gates re-corridos por esta misma medicion (no heredados de la corrida anterior), todos con
`NODE_OPTIONS=--max-old-space-size=4096`:

| Gate | Exit | Detalle |
|---|---|---|
| `npx tsc --noEmit` | **0** | log vacio |
| `npx vitest run` | **0** | **74 files / 74 passed** (81.91s) |
| `npx drizzle-kit generate` | **0** | `No schema changes, nothing to migrate` |
| `npm run build` | **0** | `No schema changes, nothing to migrate` |
| `git diff --check` / `git diff --check HEAD` | **0** / **0** | limpio |

**El journal no se desalineo**: sha256 de `drizzle/meta/_journal.json` antes de los gates
(`cb4ed0a9710802d4fb85a0ed205cfce603aa77b7c4217ca4417a05fb285248f9`) es IDENTICO despues de
`drizzle-kit generate` y despues de `npm run build`. `git status --porcelain` = 0 lineas.

Validacion formal de los bounds del journal (script de comprobacion, no lectura a ojo):

- `ALL_GT_0024` = True (cada `when` de 0025-0030 > 1795311981800)
- `ALL_LT_0031` = True (cada `when` de 0025-0030 < 1796095116494)
- `STRICTLY_INCREASING` = True entre 0025..0030
- `IDX_24_UNTOUCHED` = True, `IDX_31_UNTOUCHED` = True
- `git diff cc0f751 --name-only -- drizzle/meta/` devuelve **solo** `drizzle/meta/_journal.json`:
  ningun `*_snapshot.json` fue tocado.

Estado de entrega verificado por lectura:

- `HEAD` = `0cba10ab7bef64cf08c9fd64546916234d642514`; `origin/pa-journal-align-20261201` = mismo sha
  (`git merge-base --is-ancestor HEAD origin/pa-journal-align-20261201` = OK).
- `vps/main` sigue en `d43bfd250de9aa59c6df21d96d7f7ddd1e1b8f7e` — **sin tocar**, ningun deploy disparado.
- `origin/master` sin tocar.
- Commit con paths explicitos (`git add <paths>`), sin `Co-Authored-By` ni atribucion de IA.
- Scan de secretos sobre el delta commiteado: **sin coincidencias** de `DATABASE_URL=`, URLs con
  credenciales embebidas (`://user:pass@`), `ep-...` de Neon, `AKIA...`, `sk-...` ni claves privadas PEM.
  Las unicas coincidencias de una busqueda laxa son placeholders de los propios tests (`SECRETO@host`,
  "sin YOUTUBE_API_KEY") dentro de `vitest.log`.

---

## Nota de concurrencia en el worktree (registrado por transparencia)

Durante la re-verificacion otro worker (el orquestador cron `2280e36ee3aa` / delivery loop) opero
**sobre el mismo worktree Orca** en paralelo. Medido:

- `git reflog` muestra un commit ajeno a esta sesion: `60b096d` — *"chore(ops): logs de reverificacion de
  journal 0025-0031 y cadena de migracion"* (04:40), committed sobre este mismo HEAD.
- Ese commit **normalizo whitespace** en los `.txt`/`.log` de evidencia (borrando lineas en blanco al final
  de los .txt de psql) y **arrastro un archivo de sonda temporal** (`zz_probe.txt`) que esta sesion habia
  creado para diagnosticar. El archivo de sonda fue removido en `15f2ba6`.
- **El contenido semantico de la evidencia NO fue alterado**: `git diff -w cc0f751 HEAD -- docs/results/logs-t_a73e432c/`
  devuelve solo eliminaciones de lineas en blanco finales (y la alta/baja del archivo de sonda), sin cambios
  en ningun dato medido. `pre_state.txt` sigue mostrando 25 filas / `1795311981800`; `post_state.txt` sigue
  mostrando 32 filas / `1796095116494`; `objects_check.txt` sigue con los 11 objetos en `t`.
- **El fix del journal no fue tocado** por ese commit: `git show HEAD:drizzle/meta/_journal.json` mantiene
  `[1795311981800, 1795400000001, 1795400060002, 1795400120003, 1795400180004, 1795400240005, 1795400300006, 1796095116494]`
  para idx 24..31.

Conclusion: la colision fue de logs/espacio de trabajo, no del entregable. El cambio funcional (los `when`)
y la evidencia medida siguen intactos y verificados.

---

## Estado de CI en GitHub (medido, NO VERIFICADO como verde)

El CI del repo (`.github/workflows/ci.yml`) corre en push a `master`/`main` y tiene los mismos gates que
esta sesion (`tsc` -> `vitest run` -> `build` -> PGlite -> smoke-boot).

| Run | head_sha | Resultado | Paso que fallo |
|---|---|---|---|
| `46575036836` | `95af571b` (**baseline**, sin este cambio) | **failure** | `Tests` |
| `46601508581` | `15f2ba62` (master con este cambio) | **failure** | `Tests` |

Ambos runs fallan en el **mismo paso** y con **los mismos 3 archivos de test**:
`tests/analysisEngine.test.ts`, `tests/noteFactory.test.ts`, `tests/rawStorageService.test.ts`
— los tres con `AssertionError: promise resolved "undefined" instead of rejecting`.
Resumen identico en los dos runs: **`Test Files 3 failed | 71 passed (74)`**.

**Conclusion**: el fallo de CI es **PREEXISTENTE en el baseline** y NO fue introducido por este cambio.
La causa es que los tests de CI asumen rejection de promesas que en el runner de GitHub no rechazan
(`rawStorageService` / `noteFactory` / `analysisEngine` dependen de un rejection de S3/red que en CI no
ocurre). Localmente en esta PC los 74 archivos pasan (`1517/1517`, exit 0) — la diferencia es de entorno,
no de codigo.

**Este cambio no toca codigo de producto**: el delta funcional es exclusivamente
`drizzle/meta/_journal.json` (6 valores `when`). Ningun archivo bajo `src/`, `tests/`, `scripts/` o
`package.json` fue modificado. Aun asi, **el CI de GitHub esta en ROJO** y eso queda reportado aca como
**NO VERIFICADO**, no como verde: la causa exacta del rejection ausente en el runner de CI requiere un
triage propio (no es parte de esta tarjeta, que es de alineacion del journal).

Ademas, otro worker commiteo y **pusheo a `origin/master`** (`15f2ba6`) mientras esta sesion corria — el
brief de esta tarjeta pedia push **solo** a `origin/pa-journal-align-20261201`. Estado medido al cierre:

- `origin/master` = `15f2ba62d683e28e8ac2ebd1c174662b398d863f` (contiene el fix del journal y la evidencia).
- `origin/pa-journal-align-20261201` = `48eded239d68631c8d96daef30fed953b83229ca` (rama de esta tarjeta).
- `git log HEAD..origin/master` = **vacio** (master no tiene nada que esta rama no tenga en lo funcional).
- **`vps/main` = `d43bfd250de9aa59c6df21d96d7f7ddd1e1b8f7e` — SIN CAMBIOS: no se disparo ningun deploy a
  produccion.** El unico push a `vps/*` sigue siendo un acto aparte con firma del operador.
