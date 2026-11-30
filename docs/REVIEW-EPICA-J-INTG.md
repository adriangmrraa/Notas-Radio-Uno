# REVIEW — Integración de Épica J sobre `origin/master`

Resultado de ejecutar `BRIEF-EPICA-J-INTG.md` en el worktree
`epica-j-integ-20261129` (único worktree tocado; el checkout compartido
`C:/Users/Asus/Documents/estabilizacion/periodistapp` no se tocó).

- **Base**: `origin/master` = `39d1bfbb714326ad0457f14d8bd45a186591872b`
- **SHA integrado**: `4486f1ccbd48c64d9c57804e64ef6f0b45c59f36`
  (`origin/backup/epica-j-deployability-review-20261129`)
- **Método**: `git merge --ff-only` — fast-forward limpio, `39d1bfb..4486f1c`,
  sin resolución de semántica (master es ancestro directo).
- **Fecha**: 2026-11-30 (UTC) · Ejecutor: Devin (CLI)
- **Entorno**: Node v22.23.4 · npm 10.8.2 · Windows (MINGW64)

## Commits integrados (17, `39d1bfb..4486f1c`)

| SHA | Commit |
|---|---|
| `b018d18` | fix(deploy): reescribir .env.example en UTF-8 valido y documentar Neon + vars Epica J |
| `931cfa7` | fix(deploy): reparar build de imagen api — postinstall resiliente y fonts/ en runtime |
| `a391753` | fix(deploy): upstream nginx parametrizable via API_UPSTREAM (template envsubst) |
| `feb67d6` | fix(deploy): pm2 en fork de 1 instancia + PROCESS_ROLE en render blueprint |
| `cb2bd47` | fix(security): JWT_SECRET obligatorio en produccion (fail-fast al boot) |
| `819c449` | chore(legacy): eliminar remanentes Prisma/SQLite — el stack es Drizzle |
| `510d484` | docs(deploy): alinear DEPLOY_MANUAL y DEPLOYMENT_EASYPANEL con el stack real (PJ-02) |
| `2fa8ecc` | refactor(pipeline): retirar motor legacy AutoPipeline y sus rutas/servicios exclusivos (PJ-03) |
| `814cc27` | refactor(client): retirar superficie del pipeline legacy (PJ-03) |
| `ed62309` | feat(concurrency): semaforos in-flight en workers + PROCESS_ROLE (PJ-04) |
| `c8576e7` | feat(storage): driver S3 opcional para backup de assets (PJ-05) |
| `6601b9a` | ci: workflow de verificacion + smoke-boot + runbook (PJ-06) |
| `de17618` | docs(epica-j): reporte final PJ-01..PJ-06 con evidencia de gates |
| `ffbc643` | docs(epica-j): brief de la epica de deployability |
| `51ad4df` | merge(review): incorporar epica J para auditoria |
| `3bcab66` | chore(ops): preservar brief de revision epica J |
| `4486f1c` | docs(review): reporte de revision epica J + fix modulo retirado en ARCHITECTURE |

## Archivos cambiados

`git diff 39d1bfb..4486f1c` → **67 archivos, +2671 / −9823**. La masa neta es
negativa: PJ-03 retira el motor legacy (server: `pipelineService`,
`routes/pipeline`, `routes/capture`, `routes/jobs`, `routes/pipelineConfig`,
`agentExecution/insight/deduplication/topicService`; client: `App.tsx`,
`editor/`, `usePipelineState`, `ScheduledJobsPage`, `PipelineView`) y los
remanentes Prisma/SQLite. Lo nuevo: `src/server/lib/` (`jwtSecret`, `envInt`,
`processRole`), `s3BackupStorage`, tests (`s3BackupStorage`,
`workerConcurrency`), scripts (`postinstall-remotion`, `smoke-boot`), CI
(`.github/workflows/ci.yml`), template nginx y docs (`EPICA-J`,
`REVIEW-EPICA-J`, `EJ-BRIEF`).

Detalle completo: `git diff --stat 39d1bfb..4486f1c`.

## Gates — ejecutados en este worktree, con exit code real

| Gate | Comando | Exit | Evidencia |
|---|---|---|---|
| Instalación | `npm ci` | **0** | 1005 paquetes; postinstall-remotion OK |
| Typecheck | `npx tsc --noEmit` | **0** | sin errores (salida vacía) |
| Build | `npm run build` | **0** | vite ✓ 1850 módulos; `tsc -p tsconfig.server.json` ✓; `drizzle-kit generate` → "No schema changes, nothing to migrate" |
| Tests | `npx vitest run` | **0** | `Test Files 59 passed (59)`, `Tests 1081 passed (1081)` — confirma el conteo del reviewer (59/1081). Duración 47.03s |
| Whitespace | `git diff --check` | **0** | limpio; `git diff --check 39d1bfb..4486f1c` → 0 y `git diff --check origin/master..HEAD` → 0 (ver "Corrección" abajo) |
| Smoke boot | `node scripts/smoke-boot.mjs` | **0** | PASS fail-fast sin `JWT_SECRET`; PASS DB inalcanzable muere en migraciones; SKIP boot real (sin `SMOKE_DATABASE_URL`, skip by-design) |
| Migraciones | `node scripts/verify-migration-pglite.mjs` | **0** | 23 migraciones aplican en PGlite (0000–0022) + re-aplicación idempotente verificada |
| Árbol limpio | `git status --porcelain --untracked-files=all` | **vacío** | verificado al final, post-commit del reporte |

Todos los gates corrieron frescos en este worktree y contexto — no se reutilizó
evidencia del review previo (`docs/REVIEW-EPICA-J.md`), cuyos números se
reprodujeron exactamente. Los logs crudos de cada gate se capturaron en
archivos `.integ-*.log` durante la ejecución; la evidencia que queda
versionada es esta tabla (ver "Corrección").

## Corrección (post-reporte)

La versión inicial de este reporte commiteó los logs `.integ-*.log` como
evidencia, siguiendo la convención `.ph07-*.log`. Error propio: esos logs
llevan líneas en blanco al final (salida cruda de vitest/npm) y rompían el
gate de whitespace sobre el rango — `git diff --check origin/master..HEAD`
devolvía **exit 2** con `.integ-vitest.log:225: new blank line at EOF`.

Se retiraron los 7 logs del árbol y del índice (borrados, no sólo
`--cached`) en el commit de esta corrección. Verificado después:

- `git diff --check origin/master..HEAD` → **exit 0**
- `git status --porcelain --untracked-files=all` → **vacío**

La evidencia de gates queda inline en la tabla de arriba (exit codes +
conteos), que es lo que el brief pedía reportar.

## Migraciones

- **Ninguna migración drizzle nueva** en el diff de integración: `drizzle/`
  y `drizzle.config.ts` sin cambios (`git diff --name-status` sólo muestra el
  borrado de `temp-migrations/schema-backup.prisma`, remanente Prisma).
- `drizzle-kit generate` confirma: *"No schema changes, nothing to migrate"*.
- **No se aplicó ninguna migración** contra ninguna base (regla dura).
- Las 23 migraciones existentes (0000–0022) aplican limpio y son idempotentes
  en re-aplicación según el gate PGlite.

## Riesgos (heredados del review, no bloqueantes)

- **Tablas huérfanas conservadas a propósito**: `scheduled_jobs`,
  `job_executions`, `pipeline_configs` quedan en schema sin consumidores.
  `DROP TABLE` es decisión de producto pendiente (irreversible, no requerida
  para deploy).
- **`PROCESS_ROLE=worker` + Socket.IO**: eventos de workers no llegan a
  clientes del proceso `api` (sin adapter compartido) — limitación documentada
  en código y `.env.example`.
- **`npm audit`: 74 vulnerabilidades** en el árbol post-`npm ci` (7 low,
  21 moderate, 41 high, 5 critical) — preexistentes, registradas por la épica,
  fuera de scope.
- **Warnings de build preexistentes**: browserslist desactualizado (8 meses) y
  chunk client >500 kB (753.62 kB min, 199.20 kB gzip).
- **Superficie retirada**: `/api/pipeline/*`, `/api/jobs`, `/api/start-capture`,
  `/api/get-transcriptions`, rutas `pipelineConfig`; client `/editor` →
  `/dashboard`, `/scheduled` → `/agenda`. Cualquier consumidor externo de esos
  endpoints queda fuera (verificado por el review: cero callsites vivos).
- **Env vars nuevas requeridas en deploy**: `PROCESS_ROLE`,
  `MAX_CONCURRENT_TRANSMISSIONS`, `RENDER_MAX_IN_FLIGHT`,
  `PUBLISH_MAX_IN_FLIGHT`, `JOB_QUEUE_MAX_IN_FLIGHT`, `BACKUP_DRIVER`,
  `S3_*`, `API_UPSTREAM`, `PERIODISTAPP_SKIP_REMOTION_INSTALL` — todas
  documentadas en `.env.example`. `JWT_SECRET` es **obligatorio** en
  producción (fail-fast al boot, cubierto por smoke-boot).

## Veredicto

**READY-FOR-INTEGRATION.**

El árbol resultante de `origin/master` + Épica J (`4486f1c`) pasa los 8 gates
del brief con exit code 0 y árbol limpio. Sin migraciones nuevas, sin
conflictos, sin resolución de semántica. Queda para el orquestador en el
próximo tick: push a master y/o deploy — **no ejecutados aquí** (regla dura).
