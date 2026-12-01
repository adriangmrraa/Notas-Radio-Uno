# BRIEF - PeriodistApp: implementar confirmacion en 2 fases (topic confirmation) + insights

Ejecuta esto de punta a punta, autonomo, sin esperar aprobacion. No pidas permiso para nada.

## CONTEXTO (medido, no supuesto)

`origin/master` = `38817b5463a6932a2bc9773b0d65e16edb478df3` (base de este worktree).
Gates de master YA VERIFICADOS con exit codes reales en este worktree:
- `npx tsc --noEmit` => TSC4_EXIT=0
- `npx vitest run` => VITEST_EXIT=0 (72 files / 1502 tests passed)
- `npm run build` => BUILD_EXIT=0, drizzle-kit: "No schema changes, nothing to migrate"
- `node scripts/verify-migration-pglite.mjs` => PGLITE_REAL_EXIT=0 (0025..0030 aplicadas + idempotentes)
- `git diff --check` => limpio

## EL HUECO REAL (esto es lo que hay que implementar)

`src/shared/types.ts` YA DECLARA los contratos pero NADIE los produce. Medido:
- `TopicAnalysisResult` (segments, ongoingTopic, recommendation 'wait'|'publish', reason,
  hasCompletedTopics, completedSegments, newPendingConfirmation, retakenTopics) - declarado en types.ts,
  CERO productores en src/ y tests/.
- `TopicSegment` (topic, summary, status 'completed'|'ongoing', newsworthy, suggestedNotes,
  confidence 'high'|'medium'|'low', startText, endText) - idem, CERO productores.
- `Insights` (topics, people, keyFacts, searchQueries, summary) - idem, CERO productores.

`docs/ARCHITECTURE.md` (seccion "Sistema de confirmacion en 2 fases", linea ~507) YA DOCUMENTA el
comportamiento exacto esperado. `sdd/live-creator-platform/specs/review-and-autopublish/spec.md`
define el flujo editorial alrededor. Nadie lo implemento.

La referencia semantica esta en `origin/claude/automate-transcription-publishing-GiWew`
(rama de OTRO stack - `nueva-carpeta`, better-sqlite3, whisper - NO la integres ni la copies;
solo usa su `service/topicService.js` y `service/insightService.js` como referencia de ALGORITMO).
La logica de referencia:
- `analyzeTopicSegments(fullTranscription, latestChunk, alreadyPublishedTopics, pendingConfirmation)`
  devuelve `{segments, ongoingTopic, recommendation, reason, hasCompletedTopics, completedSegments,
  newPendingConfirmation, retakenTopics}`.
- Regla de 2 fases: un topic "completed" + newsworthy con confidence "high" => CONFIRMADO al toque.
  Con confidence "medium"/"low" en su PRIMERA deteccion => va a `newPendingConfirmation`.
  Si ya estaba pendiente y vuelve como completed => CONFIRMADO. Si estaba pendiente y vuelve como
  "ongoing" => `retakenTopics` (falso positivo evitado, se descarta).
  `topicsSimilar(a,b)` = comparacion tolerante (normalizar, comparar palabras clave).
- `extractInsights(transcriptionText)` => `{topics, people, keyFacts, searchQueries, summary}`.

## QUE HAY QUE ENTREGAR (contrato de datos, no "que compile")

Crea `src/server/services/topicAnalysisService.ts` con la factory y deps inyectables, siguiendo EXACTAMENTE
el patron del repo (ver `src/server/services/analysisEngineService.ts` y
`src/server/services/transmissionSegmentsService.ts`): store propio + deps inyectables, tests sin DB,
TODA query filtra por `tenant_id`, fail-closed.

1) `analyzeTopicSegments(...)`:
   - Input: transcripcion acumulada + ultimo chunk + `alreadyPublishedTopics: string[]` +
     `pendingConfirmation: string[]` (estado de la ronda anterior).
   - Output: EXACTAMENTE `TopicAnalysisResult` de `src/shared/types.ts` (reusar ese tipo, no
     redefinirlo). Los `segments` deben ser `TopicSegment[]`.
   - Usa el proveedor de analisis via `resolveAnalysisProvider('analysis')` de
     `src/server/lib/analysisProviders.ts` - NUNCA hardcodear modelo/API key.
   - Aplica la regla de 2 fases descrita arriba. La persistencia del `pendingConfirmation` entre
     rondas la resuelve el store (ver punto 3) - NO en memoria del proceso.
   - Idioma de los prompts: espanol rioplatense (igual que el resto del repo).

2) `extractInsights(transcriptionText)`:
   - Output: EXACTAMENTE el tipo `Insights` de `src/shared/types.ts`.
   - Mismo proveedor de analisis. `searchQueries` en espanol argentino.

3) Estado persistente de `pendingConfirmation` (tenant-scoped):
   - Reutiliza lo que ya existe si sirve; si NO existe, CREA la tabla minima necesaria en drizzle y la
     migracion siguiente (master ya tiene hasta `0030_users_tenant_nullable.sql` => tu migracion es
     `0031_*`). Numeracion desde 0031, NUNCA toques 0001..0030 (ya aplicadas en produccion).
   - Si agregas migracion: actualiza `drizzle/meta/_journal.json` y el snapshot que corresponda
     (`drizzle/meta/0031_snapshot.json`) - no edites snapshots a mano, regeneralos con drizzle-kit.
   - Reglas de la migracion: `tenant_id` NOT NULL + FK a tenants con ON DELETE CASCADE, indice por
     `tenant_id`, Sentencias idempotentes (IF NOT EXISTS / DO $$ ... EXCEPTION para CREATE TYPE/CONSTRAINT).
   - NO apliques migraciones contra ninguna base real. Prohibido `db push`/`db:migrate` a produccion o
     a una base externa. Verificacion local autorizada: `node scripts/verify-migration-pglite.mjs`.
   - Si NO hace falta tabla nueva (si el estado se puede guardar en algo existente), NO crees migracion:
     justificá en el reporte por que no hace falta.

4) Tests en `tests/topicAnalysisService.test.ts` (y `tests/extractInsights.test.ts` si separas):
   - Deterministas, mockeando el proveedor de analisis y el store (patron de
     `tests/analysisEngine.test.ts` + `tests/helpers/memoryAnalysisEngineStore.ts`).
   - Casos OBLIGATORIOS:
     a) topic completed+newsworthy+confidence high en primera deteccion => `recommendation: 'publish'`,
        `hasCompletedTopics: true`, ese topic en `completedSegments`, y NO en `newPendingConfirmation`.
     b) topic completed+newsworthy+confidence medium en primera deteccion => `recommendation: 'wait'`,
        `hasCompletedTopics: false`, el topic en `newPendingConfirmation`.
     c) topic que estaba en `pendingConfirmation` y vuelve completed => queda CONFIRMADO
        (`hasCompletedTopics: true`) y NO vuelve a `newPendingConfirmation`.
     d) topic que estaba en `pendingConfirmation` y vuelve "ongoing" => aparece en `retakenTopics`
        y NO se publica (falso positivo evitado).
     e) `alreadyPublishedTopics` no se repite como tema a publicar.
     f) `extractInsights` devuelve topics/people/keyFacts/searchQueries/summary con la forma exacta.
     g) Aislamiento multi-tenant: una query con tenant ajeno NO lee/escribe filas de otro tenant
        (fail-closed, 404/empty segun el patron del repo).
     h) IA que devuelve JSON invalido => resultado degradado sin throw (patron `emptyResult` del repo:
        recommendation 'wait', reason con el motivo). NO inventar datos.

5) Contrato de API (si expones endpoint):
   - Si creas ruta, segui el patron de `src/server/routes/live.ts` / `review.ts`: auth +
     `tenant_id` derivado del token, NUNCA del body/query del cliente. Sin secretos, sin inventar
     valores. Si NO creas ruta, no hace falta - pero el servicio debe ser usable por el motor de analisis.

## GATES (exit code REAL, todos en este worktree)

- `NODE_OPTIONS=--max-old-space-size=4096 npx tsc --noEmit` => exit 0 (nunca 8192: OOM 134 en 8 GB)
- `npx vitest run` => exit 0 con el conteo de tests impreso
- `npm run build` => exit 0 y drizzle-kit debe terminar con "No schema changes, nothing to migrate"
  (si genera una migracion nueva, el snapshot quedo desalineado: regeneralo y commitea el snapshot)
- `node scripts/verify-migration-pglite.mjs` => exit 0 (si hay migracion nueva, 0031 aplicada + idempotente)
- `git diff --check` => exit 0

## ENTREGA

- Rama local: `backlog-gates-verify-20261130` (ya existe en este worktree, base origin/master).
- Commits convencionales con PATHS EXPLICITOS (nunca `git add -A`, nunca `git add .`), sin atribucion
  de IA, sin secretos. Un commit por unidad logica.
- NO mergees a master, NO pushees a master, NO deployes, NO apliques migraciones a ninguna base real.
- NO borres ni toques el checkout compartido `C:/Users/Asus/Documents/estabilizacion/periodistapp`.
- Si agregas migracion, REPORTA como bloqueante pendiente la verificacion en produccion (no la apliques).

## REPORTE FINAL (en el mensaje del agente)

- SHA final de cada commit.
- Exit code REAL de cada gate + conteo de tests.
- Archivos creados/modificados.
- Tabla de migraciones (si agregaste alguna: nombre, por que, y que queda pendiente de verificacion en prod).
- Justificacion de por que NO se integro la rama `origin/claude/automate-transcription-publishing-GiWew`
  (stack incompatible) y de por que su logica se porto a mano al stack TS/Drizzle de master.
