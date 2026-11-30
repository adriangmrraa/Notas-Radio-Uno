# REVIEW — Épica J: Deployability + Unificación de motor

Revisión de `origin/epica-j-deployability` ejecutada en el worktree
`epica-j-deployability-review` según `BRIEF-epica-j-deployability-review.md`.

- **Rama revisada**: `origin/epica-j-deployability` — tip `ffbc643312b2e56393dbcf9b20c3479312435df5`
- **Base**: `master @ 39d1bfbb714326ad0457f14d8bd45a186591872b`
- **Árbol revisado**: merge no-ff `51ad4df` + commit del brief `3bcab66` (HEAD al
  iniciar la review: `3bcab66224c108157ef94c5fc1b7ea1d6bedb129`)
- **Fecha**: 2026-11-29 · Reviewer: Devin (CLI)

## Commits revisados (14, `39d1bfbb..ffbc643`)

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

## Diff

`git diff 39d1bfbb..HEAD` → **66 archivos, +2534 / −9823**. La masa neta es
negativa porque PJ-03 retira el motor legacy (server −3740: `pipelineService`,
`routes/pipeline`, `routes/capture`, `routes/jobs`, `routes/pipelineConfig`,
`agentExecution/insight/deduplication/topicService`; client −3285: `App.tsx`,
`editor/`, `usePipelineState`, `ScheduledJobsPage`, `PipelineView`) y los
remanentes Prisma (−1002). Lo nuevo son lib/ (`jwtSecret`, `envInt`,
`processRole`), `s3BackupStorage`, tests (494 líneas), scripts
(`postinstall-remotion`, `smoke-boot`), CI y docs.

## Gates (ejecutados en este worktree, Node v22.23.4 / npm 10.8.2)

| Gate | Comando | Exit | Evidencia |
|---|---|---|---|
| Typecheck | `npx tsc --noEmit` | **0** | sin errores |
| Build | `npm run build` | **0** | vite ✓ 1850 módulos; `tsc -p tsconfig.server.json` ✓; `drizzle-kit generate` → "No schema changes, nothing to migrate" |
| Whitespace | `git diff --check` | **0** | working tree limpio; también `git diff --check 39d1bfbb..HEAD` → 0 |
| Tests (extra) | `npx vitest run` | **0** | `Test Files 59 passed (59)`, `Tests 1081 passed (1081)` — coincide con la evidencia declarada por la épica |
| Smoke boot (extra) | `node scripts/smoke-boot.mjs` | **0** | PASS fail-fast sin `JWT_SECRET`; PASS DB inalcanzable muere en migraciones; SKIP boot real (sin `SMOKE_DATABASE_URL`) |
| Migraciones (extra) | `node scripts/verify-migration-pglite.mjs` | **0** | 23 migraciones aplican en PGlite + re-aplicación idempotente verificada |

Preparación del entorno: el working tree traía `package-lock.json` modificado
(se removía `@aws-sdk/client-s3` y sus transitivas, −396 líneas) y
`node_modules` sin `@aws-sdk`. Como `package.json` sí declara la dependencia
(lockfile commiteado consistente), la modificación era un resto de un install
previo al merge → se descartó (`git checkout -- package-lock.json`) y se
resincronizó con `npm ci` (EXIT 0). **El lockfile commiteado no se tocó.**

## Migraciones

- **Ninguna migración nueva** en la rama (`drizzle/` y `src/server/db/` sin
  cambios; `drizzle-kit generate` confirma "No schema changes").
- Las 23 migraciones existentes (0000–0022) aplican limpio en PGlite y son
  idempotentes en re-aplicación.
- Tablas huérfanas conservadas **a propósito** (documentado en `docs/EPICA-J.md`):
  `scheduled_jobs`, `job_executions`, `pipeline_configs` quedan en schema sin
  consumidores de código. `DROP TABLE` queda como decisión de producto
  (irreversible, no requerida para deploy).
- `transmissionMeteringService` migra su checker de "transmisión activa" de un
  registro en memoria del pipeline legacy a consulta real a `transmissions`
  (`status IN scheduled|waiting|live|processing`, refs no-UUID = stale) —
  semántica de liberación de cuota correcta sin depender del motor viejo.

## Contratos

**Env vars nuevas** (todas documentadas en `.env.example`, que quedó UTF-8
válido — verificado): `PROCESS_ROLE` (all|api|worker, default all),
`MAX_CONCURRENT_TRANSMISSIONS` (5), `RENDER_MAX_IN_FLIGHT` (2),
`PUBLISH_MAX_IN_FLIGHT` (3), `JOB_QUEUE_MAX_IN_FLIGHT` (3),
`BACKUP_DRIVER` (fs|s3), `S3_BUCKET/REGION/ENDPOINT/ACCESS_KEY/SECRET_KEY/PREFIX`,
`API_UPSTREAM` (nginx template), `PERIODISTAPP_SKIP_REMOTION_INSTALL` (CI).

**Superficie retirada**: `/api/pipeline/*`, `/api/jobs`, `/api/start-capture`,
`/api/get-transcriptions`, rutas `pipelineConfig`; client `/editor` →
redirect `/dashboard`, `/scheduled` → redirect `/agenda`. Verificado: cero
imports vivos a los módulos borrados (sólo comentarios históricos) y cero
callsites del cliente a los endpoints retirados.

**Contratos de deploy**: pm2 `fork`/1 instancia; `Dockerfile` con postinstall
resiliente + `fonts/` en runtime (sin Chromium — Remotion opt-in local,
decisión documentada); `Dockerfile.frontend` con template envsubst
`API_UPSTREAM` + `resolver 127.0.0.11`; `render.yaml` con `PROCESS_ROLE=all` y
`JWT_SECRET`/`ENCRYPTION_KEY` via `generateValue`.

## Seguridad

- `JWT_SECRET`: los 6 callsites con fallback público pasan por
  `lib/jwtSecret.ts` — fail-fast en producción, verificado por smoke-boot
  caso 1. `ZERNIO_STATE_SECRET` cae a `jwtSecret()` (mismo guard).
- `S3BackupStorage`: guard anti-traversal (vacías, NUL, absolutas, backslash,
  `..`) antes de tocar el bucket; credenciales sólo si AMBAS están (preserva
  la cadena IAM/env); destino write-only; `forcePathStyle` sólo con endpoint
  custom (R2/MinIO).
- `.env.example` ya no está corrupto (UTF-8 válido; dotenv lo parsea).
- `npm audit`: 74 vulnerabilidades en el árbol (7 low, 21 mod, 41 high,
  5 critical) — **preexistentes**, no introducidas por `@aws-sdk/client-s3`;
  registrado por la épica, fuera de scope.

## Observaciones menores (no bloqueantes)

- `docs/ARCHITECTURE.md` listaba `pipelineConfig` como módulo vivo de routes
  en el árbol "actual" — corregido en esta review (commit aparte).
- `docs/EPICA-J.md` menciona `EJ-BRIEF.md` como "único untracked" pero quedó
  commiteado en `ffbc643` — desfasaje cosmético del reporte.
- `tsconfig.json` no incluye `tests/` en `tsc --noEmit` (preexistente); los
  tests corren vía vitest/esbuild.
- Con `PROCESS_ROLE=worker`, eventos Socket.IO de workers no llegan a clientes
  del proceso `api` (sin adapter compartido) — limitación documentada en
  código y `.env.example`, no ocultada.
- `npm warn` por browserslist desactualizado y chunks >500 kB en el client —
  preexistentes.

## Recomendación

**APROBAR para merge a master.** La rama corrige defectos de deploy reales
(postinstall Docker, PM2 cluster, nginx hardcodeado, `.env.example` inválido,
JWT fallback), retira el motor legacy con cirugía limpia (cero refs vivas,
redirects en client, tablas conservadas), agrega controles de concurrencia y
un driver S3 bien acotado, y deja CI + smoke-boot funcionando. Todos los gates
del brief y los adicionales de la épica pasan en este worktree con los mismos
números declarados.

Condiciones sugeridas post-merge (no bloqueantes): decidir el `DROP TABLE` de
las 3 tablas huérfanas, evaluar adapter de sockets si se separa
`PROCESS_ROLE` en producción, y agendar el audit de las 74 vulns
preexistentes.
