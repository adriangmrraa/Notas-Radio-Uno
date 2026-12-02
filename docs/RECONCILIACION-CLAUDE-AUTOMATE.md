# Reconciliacion - rama huerfana `claude/automate-transcription-publishing-GiWew`

> **Veredicto: la rama NO es integrable con `origin/master` - y no hace falta integrarla.**
> Es el proyecto legacy **"Notas Radio Uno"** (`package.json` -> `"name": "nueva-carpeta"`), otro
> stack y otra historia. Todo su contenido funcional **ya esta portado nativamente** al stack
> TypeScript/Drizzle de `master`, en general con mas alcance (multi-tenant, persistido en
> Postgres, con tests). El unico delta residual real es de **cableado**, no de codigo faltante:
> `topicAnalysisService` (la confirmacion en 2 fases) existe en `master` pero **no lo invoca
> ningun codigo de produccion**.
>
> Medicion: `origin/master` = `6a51f63` - rama huerfana = `617b66f` - raiz `master` = `95d74b4a`
> - raiz huerfana = `9883664` - `git merge-base` = **vacio** - `git cherry` = 14 lineas `+`
> (falso positivo: al no haber historia compartida, `cherry` no puede emparejar parches).

---

## 1. Por que no se integro (y por que no debe integrarse)

| Hecho medido | Comando | Resultado |
|---|---|---|
| Raices distintas | `git rev-list --max-parents=0 <rama>` | `9883664` ("Initial commit of Notas Radio Uno project") vs `95d74b4a` en master |
| Sin base de merge | `git merge-base master <rama>` | vacio -> `git merge` => `fatal: refusing to merge unrelated histories` (EXIT 128) |
| Otro proyecto | `git show <rama>:package.json` | `"name": "nueva-carpeta"` - deps `better-sqlite3`, `whisper`, `twitter-api-v2` - `main: app.js` |
| Otro stack | arbol de la rama | `server.js` + `service/*.js` + `scripts/*.js` + `public/app.js` (JS plano) - **sin `src/`, sin TS, sin Drizzle, sin `tests/`** |
| 254 vs 705 archivos | `git ls-tree -r --name-only` | huerfana 254 - master 705 |
| Solo 6 archivos en comun | `comm -12` de los dos `ls-tree` | `.env.example`, `.gitignore`, `DOCUMENTACION_TECNICA.md`, `package.json`, `package-lock.json`, `public/logo.png` |

**Opcion (a) `cherry-pick -n`**: portar los 14 commits sobre master inyectaria un segundo
`server.js`/`service/`/`public/` JS plano que **no compila bajo el `tsconfig` de master** y no
importa nada del codigo TS: 5000+ lineas huerfanas que nadie ejecuta. Los 6 archivos que si
se solapan (`package.json`, `package-lock.json`) traerian **conflictos duros** de dependencias
(`cohere`/`better-sqlite3`/`whisper` vs el stack Vercel AI SDK + Drizzle) y romperian el build.
**Opcion (b) `--allow-unrelated-histories`**: mezcla dos raices y duplica el proyecto entero.

-> La opcion correcta era **(c) re-implementar el slice contra la API actual de master**, y es
exactamente lo que ya hizo `BRIEF-topic-confirmation.md` (ver seccion 3).

---

## 2. Tabla de reconciliacion: los 14 commits -> su equivalente en `master`

Cada commit de la rama huerfana, con su equivalente nativo medido en `origin/master`.

| # | Commit huerfano | Que aportaba | Equivalente en `master` (con evidencia) | Estado |
|---|---|---|---|---|
| 1 | `3b35e49` pipeline transcripcion->publicacion autonomo | Pipeline de 8 pasos: captura -> transcripcion -> analisis de temas -> insights -> busqueda -> nota -> titulo -> flyer -> publish | **Cadena unificada** `docs/ARCHITECTURE.md` seccion 3: `streamRecorderService` -> `analysisEngineService` -> `noteFactoryService` -> `imageSourceResolver` -> `contentMultiplierService` -> review `pending_review` -> `publishChannelService`/`publishWorker`. Cableada en `src/server/index.ts:285-329` (`initLiveAnalysisRunner`, `initPublishWorker`, `initTransmissionScheduler`) | PORTADO (y mas avanzado: multi-tenant, review humana, ledger `assets`) |
| 2 | `210d72e` captura paralela continua + segmentacion por tema con IA | `continuousCaptureLoop()` en chunks de 120 s + `topicService.analyzeTopicSegments` | `liveAnalysisRunner` (PE-04) corre el analisis por ventanas mientras `streamRecorderService` graba; `analysisEngineService` (PE-02) escribe `transmission_segments` (unidades tematicas) via `transmissionSegmentsService` (PE-06); agenda por `transmissionSchedulerService` (PD-03) | PORTADO |
| 3 | `318d46f` **confirmacion en 2 fases** (anti falso positivo de tangentes) | `pendingConfirmation` en memoria: fase 1 `completed`+`newsworthy`+`confidence medium/low` => pendiente; fase 2 si vuelve `completed` => confirmado; si vuelve `ongoing` => `retakenTopics` | **`src/server/services/topicAnalysisService.ts`** (599 lineas, `e75c13c`): `analyzeTopicSegments` aplica la regla exacta (`completedSegments`/`newPendingConfirmation`/`retakenTopics`), estado **persistido** en `topic_pending_confirmations` (`drizzle/0031_topic_pending_confirmations.sql`, tenant-scoped, sobrevive restarts). Mismo contrato `TopicAnalysisResult` en `src/shared/types.ts:113` | CODIGO PRESENTE, CABLEADO PENDIENTE (seccion 4) |
| 4 | `89452db` activity feed con notification cards | Feed de tarjetas en el front | `src/server/services/notificationService.ts` - notificaciones **persistidas en DB** + push por Socket.IO a `tenant:{id}` | PORTADO (y persistente) |
| 5 | `1830526` visibilidad granular realtime con sub-step events | `emit('step', {step, sub, message})` - 10 steps x 32 subs | `liveAnalysisRunner` emite `transmission:updated` + `transmission:moments` (rooms `transmission:{id}` y `tenant:{id}`); `publishWorker` emite progreso de publicacion; cliente en `useTransmissionEvents` / `LiveRoomPage` | PORTADO (modelo de eventos por dominio, no por sub-step) |
| 6 | `75d5092` persistir todo el contenido generado + UI de historial | SQLite + historial en el front | Ledger editorial `assets` (`assetsService`, PF-10) sobre `clips`/`publications`; `publications.content_variants` por red; historial en `ReviewPage` (editHistory) + `PublishJobsPage` | PORTADO (Postgres + ledger, no SQLite) |
| 7 | `bfb39de` Meta OAuth popup + DB cifrada + publishing FB/IG | Popup de Facebook + credenciales encriptadas + publicacion directa | `metaAuthService` + `metaPublishService` (graph.facebook.com, `pages_manage_posts` / `instagram_content_publish`), credenciales AES-256-GCM en `credentials`, connect por portfolio | PORTADO |
| 8 | `f4f92ab` image APIs -> Google Imagen + Grok | `generateWithGemini` / `generateWithGrok` con prompts estrategicos | `src/server/services/imageModelService.ts` - registry `gemini` + `grok` + `gpt-image` con fallback por tenant. **El propio archivo dice en la linea 191: *"(gemini/grok portados de pipelineService)"*** | PORTADO (port explicito, con tests `imageModels.test.ts`) |
| 9 | `d70b23a` Cohere -> DeepSeek/Gemini + overhaul de UI | `scripts/aiService.js` con DeepSeek primario y Gemini fallback | `src/server/services/aiProviders.ts` (`deepseek`/`google`/`openai`/`openrouter`) + `src/server/lib/analysisProviders.ts` (registry por proceso) + `aiSdkService`. Cohere **eliminado** del repo | PORTADO (y ampliado con OpenRouter) |
| 10 | `617b66f` Gemini grounded search para investigacion web | `geminiGroundedSearch()` con `groundingMetadata`/`groundingChunks` | `src/server/services/searchService.ts` - misma estrategia y mismo parseo de `groundingMetadata`, con fallbacks Google Custom Search -> DuckDuckGo | PORTADO (codigo equivalente) |
| 11 | `d9f5348` overlay de flyer consistente, solo fondo por IA | Overlay fijo en codigo, fondo generado por IA | `articleImageService` (`buildNoteImagePrompt` puro) + `quoteFlyerService` + `imageSourceResolver` (`person -> asset -> web -> IA -> placeholder`) | PORTADO |
| 12 | `6da508c` split de activity cards (captura vs processing) | Separar tarjetas de captura y de procesamiento | Modelo de eventos por dominio en `master` (segments/moments vs jobs) - la separacion ya es estructural | PORTADO (resuelto por diseno) |
| - | `f797243`, `9883664` | Initial commit + `.gitignore` del proyecto legacy | - | irrelevante |

**Resultado: 11 de 12 commits con contenido semantico estan portados; el #12 no aplica; el #3
tiene el codigo en `master` pero sin cablear.**

---

## 3. Evidencia de que la portada fue intencional y documentada

- `BRIEF-topic-confirmation.md` (en `master`) dice textualmente:
  > *"La referencia semantica esta en `origin/claude/automate-transcription-publishing-GiWew`
  > (rama de OTRO stack - `nueva-carpeta`, better-sqlite3, whisper - **NO la integres ni la copies**;
  > solo usa su `service/topicService.js` y `service/insightService.js` como referencia de ALGORITMO)."*
- `src/server/services/imageModelService.ts:191`: *"(gemini/grok portados de pipelineService)"*.
- `src/server/services/articleImageService.ts:26-27`: *"El prompt lo construye `buildNoteImagePrompt`
  (puro), en la linea del `buildImagePrompt` del legacy."*
- `src/server/services/topicAnalysisService.ts:5-18` documenta la regla de 2 fases contra
  `docs/ARCHITECTURE.md` seccion "Sistema de confirmacion en 2 fases".
- `docs/ARCHITECTURE.md` seccion 3 marca el motor legacy `AutoPipeline` como **"RETIRADO en PJ-03"** y
  describe el pipeline unificado que lo reemplazo.

O sea: la reconciliacion **ya se hizo** - a mano, contra la API actual de master, como pedia la
opcion (c) de este ticket. Repetirla por la via (a)/(b) seria un retroceso.

---

## 4. Delta residual real: `topicAnalysisService` existe pero no esta cableado

Medido sobre `origin/master` (`6a51f63`):

```
git grep -n -F 'topicAnalysisService' origin/master -- .
  -> BRIEF-topic-confirmation.md (brief)
  -> drizzle/0031_topic_pending_confirmations.sql (comentario)
  -> src/server/db/schema/topicAnalysis.ts (comentario)
  -> src/server/services/topicAnalysisService.ts (el propio archivo)
  -> (NADA en src/server/index.ts, routes, ni ningun otro servicio)
```

- **599 lineas** de logica de negocio + **migracion `0031`** + tabla `topic_pending_confirmations`
  + **2 suites de tests** (`tests/topicAnalysisService.test.ts` con 10 casos de la regla de 2 fases,
  `tests/extractInsights.test.ts`).
- **Cero importadores en produccion.** La unica forma de invocarlo es
  `import { topicAnalysisService }` desde un consumidor que **no existe**.
- El motor real (`analysisEngineService`) tiene su propio camino de analisis que escribe
  `transmission_segments` con `topic`/`summary`/`confidence` (numerico) pero **no** aplica la regla
  de 2 fases ni el gate `newsworthy`.

**Consecuencia:** en produccion, la confirmacion en 2 fases - el mecanismo que evita publicar
"Saludos a Clorinda" cuando el tema real era la obra en la ruta 11 - **no corre**. Hoy la
proteccion real es la review humana (`pending_review`), segun `docs/ARCHITECTURE.md` seccion 11
(*"En el pipeline unificado la dedup la ejerce la review humana"*). O sea: no es un bug de
publicacion, es **funcionalidad construida y pagada pero no conectada**.

### Como cerrarlo (propuesta, no aplicada en este ticket)

El hook natural es `analysisEngineService`: hoy escribe cada segmento a `transmission_segments`
con su `confidence` numerico. El servicio de 2 fases produce `TopicSegment` con
`status: 'completed'|'ongoing'` + `newsworthy` + `confidence: 'high'|'medium'|'low'`, que es
justo el contrato que `src/shared/types.ts` ya declara.

1. Extraer de `analysisEngineService` la decision de publicacion y delegarla en
   `topicAnalysisService.analyzeTopicSegments(...)` (el servicio ya es fail-closed: IA caida =>
   `recommendation: 'wait'` sin throw).
2. `transmission_segments` no tiene columna de estado => migracion `0032` para
   `status`/`newsworthy` (o guardar el resultado de la 2-fases en la tabla ya existente
   `topic_pending_confirmations`, que tiene `tenant_id` + `transmission_id` + `topic`).
3. Test de integracion en `tests/analysisEngine.test.ts` con el patron de deps inyectables
   (mockear `callModel` y el store, como hace `tests/helpers/memoryTopicAnalysisStore.ts`).
4. Gates: `npx tsc --noEmit` + `npm run build` + suite completa, y
   `node scripts/verify-migration-pglite.mjs` si hay migracion nueva.

Esto **no** se hizo en este ticket a proposito: es un slice de producto nuevo (cambia que se
publica automaticamente), no una reconciliacion de ramas, y master estaba con una sesion humana
activa. Queda como card sister.

---

## 5. Estado final de la rama en `origin`

La rama se deja **intacta** en `origin` (no se borra, no se mergea, no se force-pushea):

```
origin/claude/automate-transcription-publishing-GiWew = 617b66f
```

Sigue apareciendo en `git branch -r --no-merged origin/master` porque no comparte historia - eso
es **esperado y correcto** para una rama de otro proyecto, no un backlog pendiente. Para sacarla
del backlog hay que borrarla en `origin` (decision del owner: es el repo `adriangmrraa/Notas-Radio-Uno`,
que es el mismo repo que aloja `master`; borrarla es una operacion destructiva que requiere
confirmacion explicita).
