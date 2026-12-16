# GURNARD-RECONCILE-NOTES — merge `backup/gurnard-d6fe021` → `origin/master`

Fecha: 2026-12-16 · Worktree: `pa-gurnard-rebase-20261216` · Merge: `--no-ff`

## Contexto que gobierna todas las decisiones

`origin/master` (`8d7d58d`) **ya contiene una reconciliación previa de esta
misma línea gurnard**: las migraciones `drizzle/0026_core_t1.sql` …
`0030_users_tenant_nullable.sql` llevan encabezados "reconciliación
gurnard→master" y el schema de master ya exporta todas las tablas que la
rama gurnard creaba (`persons`, `person_photos`, `face_embeddings`,
`person_program`, `person_appearances`, `user_tenants`, `tenant_quotas`,
`quota_operations`, `billing_events`, `tenant_features`, `jobs_queue`,
`ai_cost_records`, `admin_impersonations`, `editorial_profiles`,
`editorial_profile_versions`, `assets`, `asset_persons`, `image_models`,
`pipeline_configs`).

Verificado: `git grep` sobre `origin/master:src/server/db/schema/` — las 21
tablas del delta gurnard existen en master, y los servicios equivalentes
están implementados y evolucionados:

| Capacidad gurnard (T1/T2/T3) | Equivalente en master |
|---|---|
| `quotaService` + `tenant_quotas` | `transmissionMeteringService` (`usage_cycles` + `quota_operations`, idempotente por `operationId`) |
| `jobsQueueService` + `jobs_queue` | `jobQueueService`/`jobQueueWorker` + `job_queue` |
| `aiCostMeter` + `ai_cost_records` | `aiUsageService` + `ai_usage_events` (ledger por llamada, PI-03) |
| `billingEventsService` | `billingService`/`subscriptionLifecycleService` (billing_events) |
| `subscriptionMachine` + `dunningService` | `subscriptionLifecycleService` (dunningAttempts, past_due, gracia 7d, suspensión) |
| `inviteService` + `team.ts` | `teamService` + `teamInvitations` + `AcceptInvite.tsx` (PA-02/PA-03) |
| `featureFlagService` | `tenantFeaturesService` + `routes/features.ts` |
| `adminService`/`routes/admin` (T2) | `adminService` PA-06…PA-11 + `requirePlatformAdmin` en `middleware/authz.ts` |
| `personService` + `routes/people` | `persons.ts` schema + `routes/persons.ts` + `personIdentityService` + `faceEnrollmentService` |
| `faceService` + `cosine.ts` (fallback jsonb) | `faceDetectionService`/`faceModels` onnxruntime in-process + pgvector nativo (`face_embeddings` es `vector(512)`) |
| `editorialProfileService` + `promptBuilderService` | `editorialProfiles.ts` + `editorialService` + `editorialPromptService` |
| `poststreamAnalysisService` | `liveAnalysisRunner` + `analysisEngineService` |
| `frameSamplerService` | `personIdentityService` (muestreo de frames por speaker) + `videoMotionService` |
| `recordingPurgeService` | `rawRetentionService` (`purgeExpiredRecordings`, respeta `raw_retention_days`) |
| `vodIngestService` | `vodUploadService` + `ingestUrlService` |
| `attributionService` | `personIdentityService` + `attributedQuotesService` |
| `platformMetricsService` | `adminService.getPlatformStats` |
| `engine.ts` (PROCESS_ROLE split) | `lib/processRole.ts` + `isWorkerRole` + workers propios (`jobQueueWorker`, `publishWorker`, `clipRenderWorker`, `transmissionSchedulerService`, `liveAnalysisRunner`) |
| `routes/generate.ts`, `pipelineService.ts` | borrados en master (sucedidos por `articleImageService`, `imageModelService`, `clipGenerationService`, etc.) |

Gurnard **no agregó tests** (diff merge-base..gurnard sin archivos `tests/`).

## Decisiones por archivo

### Migraciones drizzle — gurnard 0005–0011 NO se portan

- `0005_core_t1` … `0009_users_tenant_nullable` → **superadas** por
  `0026`–`0030` de master (mismo contenido reconciliado; `0030` es
  byte-idéntica a `0009`). Las versiones master omiten los `CREATE TABLE`
  de tablas que ya existían en su lineage y conservan columnas/tablas
  exclusivas (`person_appearances`, `admin_impersonations`,
  `asset_persons`, `image_models`, `editorial_profile_versions`,
  `person_transmission`, `transmission_segments`, `jobs_queue`,
  `ai_cost_records`, `tenant_quotas`).
- `0010_transmissions_pipeline_config` → **no-op**: `transmissions.pipeline_config`
  ya existe en master (`schema/transmissions.ts`, creada en `0008_supreme_ghost_rider`).
- `0011_plans_seed` → **superada**: master seedea planes vía
  `scripts/seed-plans.ts` + `planService` + `tests/planSeeds.test.ts`,
  no por migración.
- `meta/_journal.json` → versión de master (las entradas gurnard
  `0005`–`0011` se eliminaron junto a sus `.sql`; los `when` del journal
  gurnard además romperían el migrator — ver `docs/results/RESULT-T_A73E432C.md`).
- `meta/0005_snapshot.json`–`0010_snapshot.json` (lado gurnard) →
  descartados; snapshots en conflicto `0006`–`0010` → **ours (master)**.

### Conflictos de código — `ours` (master) en todos

Todos los `UU`/`AA` de `src/server/**` se resolvieron con el lado master:
su versión ya es la evolución testeada de las mismas features T1/T2/T3
(admin console PA-06…PA-11, team/invites PA-02/03, billing lifecycle,
metering, ledger de assets PF-10, schedule rules). El lado gurnard era la
misma funcionalidad en iteración anterior.

`DU` (modify/delete): `routes/generate.ts` y `services/pipelineService.ts`
→ **borrados** (master los eliminó; su rol lo cubren los servicios
emergidos).

### Excepción — `remotion/src/Root.tsx`: UNIÓN

Se conservaron los imports/compositions de master (`MomentVideo`,
`BroadcastClip`) **y** el de gurnard (`LiveClipOverlay` + su
`<Composition>` ya presente en el cuerpo fusionado). `LiveClipOverlay.tsx`
queda registrado como composition disponible (overlay alpha 1080×1920
para clips del crudo — T-31/D6). Ningún servicio de master lo invoca hoy
(master quema branding por ffmpeg en `clipSubtitleService`); se conserva
como asset de la línea gurnard, documentado acá.

`NewsClip.tsx`/`QuoteClip.tsx`: se conserva el merge limpio (font loading
defensivo de gurnard, aditivo).

### Archivos gurnard-only dropeados (duplican capacidades de master)

`src/server/db/schema/{people,saas,editorial}.ts`, `src/server/engine.ts`,
`src/server/routes/people.ts`, y los servicios `aiCostMeter`,
`attributionService`, `billingEventsService`, `dunningService`,
`editorialProfileService`, `faceService`, `featureFlagService`,
`frameSamplerService`, `inviteService`, `jobsQueueService`,
`personService`, `platformMetricsService`, `poststreamAnalysisService`,
`promptBuilderService`, `quotaService`, `recordingPurgeService`,
`subscriptionMachine`, `vodIngestService`. Todos importaban el schema
paralelo de gurnard (`people.ts`/`saas.ts`/`editorial.ts`), cuyas tablas
ya existen en master con forma propia — mantenerlos habría creado
definiciones duplicadas y una segunda maquinaria de cuota/jobs/costos
escribiendo tablas distintas de las que usan los flujos de master
(`usage_cycles`/`quota_operations`, `job_queue`, `ai_usage_events`).

`temp-migrations/` → dropeado (copias scratch de migraciones ya
resueltas en `drizzle/`).

### Archivos gurnard-only conservados

- `AUDIT-BRIEF.md`, `PERIODISTAPP-KANBAN.md`, `BRIEF-pa-gurnard-rebase.md` — docs de la línea.
- `sdd/live-creator-platform/**` (HANDOFF, design/gate1-pgvector, tasks) — docs SDD.
- `Dockerfile.face`, `face/main.py`, `face/requirements.txt` — microservicio
  Python InsightFace (alternativa a la implementación in-process de master;
  se conserva como artefacto, `.gitignore` ajustado con `!face/**/*.py`).
- `src/server/lib/cosine.ts` — util de fallback GATE-1 (pgvector no
  disponible); hoy sin importadores tras el drop de `faceService`, se
  conserva por estar referenciado en `sdd/live-creator-platform/design/gate1-pgvector.md`.
- `remotion/src/compositions/LiveClipOverlay.tsx` — ver excepción arriba.

### Fix de merge limpio contaminado

- `services/usageTracker.ts` → restaurado a versión master: el merge
  limpio había incorporado hunks gurnard que delegaban en `quotaService`/
  `aiCostMeter` (módulos dropeados) y duplicaban la cuota que master
  resuelve en `transmissionMeteringService`.
- `services/emailService.ts` → restaurado a versión master: el merge
  duplicaba `sendTeamInviteEmail`, `sendPaymentFailedEmail` y
  `sendSubscriptionSuspendedEmail` (las versiones master, con branding,
  ya existían → duplicate export).
- `services/notificationService.ts` → restaurado a versión master: los
  agregados gurnard (`emitToTenant`, `emitTransmissionEvent`,
  `INTERNAL_EMIT_SECRET`) quedaron sin consumidores — master emite por
  `notify`/`jobNotify` y helpers locales por worker.

## Migraciones — estado

No se aplicó ninguna migración a ninguna base. Estado: las 7 migraciones
SQL de gurnard no existen en el árbol final; el lineage de master
(`0000`–`0031`) ya las contiene reconciliadas como `0025`–`0031`.
**Advertencia heredada (no introducida por este merge)**: el journal de
master tiene `when` de 0025–0030 anteriores al último `created_at` de
prod → el migrator los skipea; documentado en
`docs/results/RESULT-T_A73E432C.md`. Queda como issue de prod aparte.

## Preguntas abiertas para el humano

1. Las tablas `tenant_quotas`, `jobs_queue`, `ai_cost_records` existen en
   master sin escritores (sus servicios viven en la rama gurnard
   dropeada). Si se quieren activar, hay que portarlas a los servicios
   master (`transmissionMeteringService`, `jobQueueWorker`,
   `aiUsageService`) — decisión de producto, no de merge.
2. `LiveClipOverlay` quedó registrada pero sin consumidor; si el pipeline
   de clips de master debe usar overlay alpha remotion en vez de
   `clipSubtitleService`, es un slice nuevo.
3. `face/` (Python) vs `faceDetectionService` (onnxruntime in-process):
   quedan ambas en el repo; conviene decidir una y retirar la otra.
