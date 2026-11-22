# Auditoría del pipeline legacy — F4.1

> Estado post-F3.3 (branch `feat/f3-ui-f4-audit`). Documento de auditoría:
> **no modifica código**. Inventario completo de rutas `/api/*` registradas en
> `src/server/index.ts`, páginas/componentes del pipeline legacy en el cliente
> y servicios acoplados, con destino clasificado por fila.
>
> Clasificaciones: `conservar` · `absorbida(F2/F3)` · `borrar(F4.2)` ·
> `migrar(F4.3)` · `investigar`.
>
> Método: enumeración de mounts en `index.ts` + grep de callers en
> `src/client/**` y `src/server/**` (fetch/fetchApi + imports). Toda fila
> `borrar(F4.2)` cita su evidencia de cero callers vivos.

## Resumen

| Clasificación | Rutas | Cliente | Servicios |
|---------------|-------|---------|-----------|
| conservar     | 26    | resto del árbol | 5 |
| absorbida(F2/F3) | 0 | 0 | 1 (parcial) |
| borrar(F4.2)  | 9     | 6       | 2 |
| migrar(F4.3)  | 0     | 0       | 3 |
| investigar    | 3     | 3       | 1 |

Hallazgo principal: el **UI** del pipeline legacy está muerto (`App.tsx`
no figura en el router de `main.tsx`), pero el **engine** sigue vivo por
dos puertas traseras — `PipelineProvider` pollea `/api/pipeline/status`
cada 30s para toda la app y `jobSchedulerService` instancia `AutoPipeline`
para los jobs programados. F4.2 puede borrar las rutas y el UI muerto;
el engine (`pipelineService`) requiere migración previa de scheduled jobs
→ `investigar`.

## 1. Rutas `/api/*` (todas las registradas en `index.ts`)

### 1.1 Plataforma / billing / admin — `conservar`

| Ruta | Módulo | Destino | Nota |
|------|--------|---------|------|
| `/api/health` | `routes/health.ts` | conservar | PI-06 |
| `/api/auth/*` | `routes/auth.ts` | conservar | login/register/JWT |
| `/api/billing/*` + `/api/billing/webhook/stripe` | `routes/billing.ts` | conservar | Épica B; webhook con raw body |
| `/api/team/*` | `routes/team.ts` | conservar | invitaciones/roles |
| `/api/admin/*` | `routes/admin.ts` | conservar | super-admin plataforma |
| `/api/features/*` | `routes/features.ts` | conservar | tenant_features |
| `/api/connections/*` | `routes/connections.ts` | conservar | |
| `/api/jobs/*` | `routes/jobs.ts` | conservar | scheduled jobs (caller vivo: `ScheduledJobsPage`; **usa AutoPipeline** — ver §3) |
| `/api/onboarding/*` | `routes/onboarding.ts` | conservar | |
| `/api/persons/*` | `routes/persons.ts` | conservar | personas + fotos (patrón multer reutilizado en F3.3) |

### 1.2 Pipeline nuevo (F1/F2/F3 + PF/PG/PI) — `conservar`

El brief manda tratar programs/conductors/guests/branding/review/clips
como pipeline nuevo. Todas tienen callers vivos.

| Ruta | Módulo | Destino | Nota |
|------|--------|---------|------|
| `/api/programs/*` | `routes/programs.ts` | conservar | nuevo pipeline |
| `/api/conductors/*` | `routes/conductors.ts` | conservar | nuevo pipeline |
| `/api/guests/*`, `/api/dossiers` | `routes/guests.ts` | conservar | nuevo pipeline |
| `/api/branding/*` | `routes/branding.ts` | conservar | nuevo pipeline |
| `/api/review/*` | `routes/review.ts` | conservar | nuevo pipeline; `approve` publica vía `publishService` (canal legacy → §3) |
| `/api/clips/*`, `/api/render-jobs/*` | `routes/clips.ts` | conservar | nuevo pipeline |
| `/api/transmissions/*` | `routes/transmissions.ts` | conservar | F2: scheduled, VOD upload, `/sources`, `/retention`, start live |
| `POST /api/transmissions/article` | `routes/transmissions.ts` | conservar | F2.1 ingesta de artículo web (`articleIngestService`) |
| `POST /api/transmissions/:id/notes` | `routes/notes.ts` | conservar | F2 notas manuales |
| `/api/live/transmissions/:id`, `…/chat`, `…/mark`, `…/stop` | `routes/live.ts` | conservar | F1 sala en vivo + chat |
| `/api/publications/:id/quote-flyers`, `…/variants` | `routes/publications.ts` | conservar | PF-07 |
| `/api/assets*` (list/sync/transition/edit-text/apply-text/regenerate) | `routes/assets.ts` | conservar | PF-10 ledger editorial |
| `POST /api/assets/upload-image` | `routes/assets.ts` | conservar | **F3.3 nuevo** — upload → ledger `kind='image'` draft |
| `POST /api/assets/:id/regenerate-image` | `routes/assets.ts` | conservar | **F3.3 nuevo** — `resolveImageSource` + write-through a `publications` |
| `POST /api/assets/:id/choose-image` | `routes/assets.ts` | conservar | **F3.3 nuevo** — asigna imagen aprobada a una publicación |
| `/api/auto-publish/*` | `routes/autoPublish.ts` | conservar | PG-03 |
| `/api/social-connections/*` | `routes/socialConnections.ts` | conservar | PG-04 Zernio (reemplaza OAuth Meta suelto) |
| `/api/publish-jobs/*` | `routes/publishJobs.ts` | conservar | PG-05 |
| `/api/publish-channels/*` | `routes/publishChannels.ts` | conservar | PG-07 migración legacy→Zernio |
| `/api/job-queue/*` | `routes/jobQueue.ts` | conservar | PI-01 |
| `/api/ai-usage/*` | `routes/aiUsage.ts` | conservar | PI-03 |
| `/api/settings/alert-keywords` | `routes/alerts.ts` | conservar | caller vivo: `AlertKeywordsSettings` ← `SettingsPage` |
| `/api/public/programs/*` | `routes/public.ts` | conservar | feed/SPA público |
| `/p/:slug`, `/p/:slug/nota/:pubId` | `routes/publicPages.ts` | conservar | páginas públicas SSR |

### 1.3 Legacy pipeline — `borrar(F4.2)`

Todos los callers citados son `src/client/App.tsx`, monolito muerto
(cero imports — no está en `main.tsx` ni en el router). Excepción
mencionada: `/api/pipeline/status` también la pollea el `PipelineProvider`
vestigial — su remoción es parte del mismo pase F4.2.

| Ruta | Módulo | Destino | Evidencia (cero callers vivos) |
|------|--------|---------|------------------------------|
| `POST /api/pipeline/start`, `POST /api/pipeline/stop`, `GET /api/pipeline/status`, `GET /api/pipeline/options` | `routes/pipeline.ts` | borrar(F4.2) | `start`/`stop`/`options`: sólo `App.tsx` muerto + acciones `usePipelineState` sin consumidores vivos. `status`: caller único = `PipelineProvider` (polling vestigial, §2) |
| `GET/POST /api/meta/{status,config,connect,disconnect,publish}` | `routes/meta.ts` | borrar(F4.2) | callers: sólo `App.tsx` (MetaConnection, líneas 481-534). OAuth Meta reemplazado por `/api/social-connections` (Zernio). **OJO**: `metaAuthService`/`metaPublishService` NO se borran — los consume el canal legacy de publicación (§3) |
| `GET/PUT/POST/DELETE /api/history/*` | `routes/history.ts` | borrar(F4.2) | callers: sólo `App.tsx` (History tab, líneas 930-1003). Función absorbida por `/api/review` + `/api/publications` + `/api/assets` |
| `POST /api/start-capture`, `POST /api/stop-capture` | `routes/capture.ts` | borrar(F4.2) | callers: sólo `App.tsx` (líneas 754-765). Además spawnea `python scripts/audio_capture.py` — captura de audio local no apta para VPS; reemplazada por transmisiones stream/VOD (F2) |
| `POST /api/generate` | `routes/generate.ts` | borrar(F4.2) | caller: sólo `App.tsx:729`. Placas con branding → función absorbida por quote-flyers PF-07 |
| `POST /api/generate-from-url` | `routes/generate.ts` | borrar(F4.2) | caller: sólo `App.tsx:740`. Scrape→placa; ingesta absorbida por `/api/transmissions/article` (F2.1) |
| `POST /api/sendWebhook`, `POST /api/sendWebhookNuevoBoton`, `POST /api/generateNewsCopy` | `routes/generate.ts` | borrar(F4.2) | callers: sólo `App.tsx` (líneas 778, 842, 866). Son los consumidores de los webhooks de `settings.ts` (§1.4) |
| `POST /api/images/edit` | `routes/imageEdit.ts` | borrar(F4.2) | caller: `ImageEditModal` ← sólo `App.tsx:299`. Edición de imagen del pipeline nuevo vive en `/api/review/:id/edit-image` |
| `GET /api/get-transcriptions` | inline en `index.ts` | borrar(F4.2) | cero callers en `src/client` y `tests` (grep `get-transcriptions` → 0 hits). Lee `output/transcripciones.json` — archivo que `index.ts` resetea en cada boot (§3) |

### 1.4 Acoplados al legacy pero con callers vivos — `investigar`

| Ruta | Módulo | Destino | Evidencia |
|------|--------|---------|-----------|
| `GET/POST /api/settings/webhooks` | `routes/settings.ts` | investigar | caller vivo: `SettingsPage` (tab Webhooks). Pero los valores guardados sólo los lee `generate.ts` (`getWebhookViejoBoton` etc.) — si F4.2 borra `generate.ts`, quedan como config muerta. Decidir: borrar junto a generate o migrar el tab a otra settings |
| `/api/agents*` (CRUD + templates) | `routes/agents.ts` | investigar | callers vivos: `PipelineEditor` + `AgentConfigModal` (`/editor` en sidebar). Editan agentes del pipeline **legacy** — su destino sigue al de `pipelineService`/`pipelineConfig` |
| `/api/pipeline-config*` (GET/PUT/reset/nodes) | `routes/pipelineConfig.ts` | investigar | caller vivo: `PipelineEditor` (`/editor`). Persiste la config del pipeline legacy; si el engine migra (F4.3) o muere (F4.2), esta superficie se redefine |

## 2. Páginas / componentes del cliente

### 2.1 `borrar(F4.2)` — árbol muerto (cero imports vivos)

`src/client/App.tsx` no está importada por nadie ni registrada en el
router (`main.tsx` sólo importa `./App.css`). Todo lo que cuelga de ella
exclusivamente está muerto:

| Archivo | Destino | Evidencia |
|---------|---------|-----------|
| `src/client/App.tsx` (PipelineControl, MetaConnection, WebhookSettingsSection, GenerateSection, CaptureSection, History inline) | borrar(F4.2) | `grep "import.*App"` → sólo `main.tsx:39` (`import './App.css'`). Cero `<App/>` |
| `src/client/components/pipeline/PipelineView.tsx` | borrar(F4.2) | único render: `App.tsx:247` (muerto) |
| `src/client/components/ImageEditModal.tsx` | borrar(F4.2) | único render: `App.tsx:299` (muerto) |
| `src/client/components/ai/StreamMessage.tsx` | borrar(F4.2) | cero importers (`grep -l StreamMessage` → sólo sí mismo) |
| `src/client/components/ai/MarkdownViewer.tsx` | borrar(F4.2) | importers: `StreamMessage` + `App.tsx` (ambos muertos) |
| `src/client/components/ai/TypingIndicator.tsx` | borrar(F4.2) | importer único: `StreamMessage` (muerto) |

### 2.2 `investigar` — cableado vivo, propósito legacy

| Archivo | Destino | Evidencia |
|---------|---------|-----------|
| `src/client/hooks/usePipelineState.tsx` (`PipelineProvider` + `usePipelineState`) | investigar | importado por `main.tsx` — envuelve TODA la app y pollea `/api/pipeline/status` cada 30s + escucha socket `pipeline-update`. Consumidores reales: `App.tsx` (muerto) y `PipelineEditor` (`nodeStatuses`). Vestigial: su razón de ser muere con el pipeline → sacar el provider en F4.2 junto a las rutas |
| `src/client/editor/` (`PipelineEditor` + `components/{AgentConfigModal,NodeInspector,NodePalette,PipelineNode}`) | investigar | ruta viva `/editor` (sidebar "Pipeline", feature `pipeline_editor`). Edita config/agentes del pipeline legacy (§1.4) — su destino sigue al engine |
| `src/client/App.css` | investigar | importado por `main.tsx`. Estilos del monolito legacy (`card-pipeline`, `meta-*`, …) pero páginas vivas podrían reutilizar clases genéricas — requiere auditoría de clases antes de borrar |

### 2.3 `conservar` — todo lo demás

Todas las páginas de `main.tsx` están ruteadas (verificado: ninguna página
de `src/client/pages/**` falta en el router). `components/live/*`,
`components/alerts/AlertKeywordsSettings`, `components/feedback`,
`billing`, `team`, `Layout/Sidebar/…`, `hooks/useSocket`, `types/index.ts`
(compartido por live) → `conservar`.

## 3. Servicios y módulos acoplados al legacy

| Módulo | Destino | Evidencia |
|--------|---------|-----------|
| `services/pipelineService.ts` (`AutoPipeline`) | investigar | **No borrable aún**: `jobSchedulerService.ts:4` lo instancia para scheduled jobs vivos (`/api/jobs`, `ScheduledJobsPage` con `pipelineConfig`); `liveAlertsService` referencia su `detectAndEmitAlerts`. Las rutas `/api/pipeline/*` sí son borrables — el engine necesita migrar scheduled jobs al pipeline nuevo o morir con ellos (decisión F4.2/F4.3) |
| `services/pipelineService` etapa imagen | absorbida(F2/F3) | `articleImageService` extrajo la etapa de imagen (`resolveNoteImage`, placeholder); `imageModelService` portó gemini/grok + gpt-image (F3.2); `imageSourceResolver` es la cadena F3.1 — el código legacy de imagen quedó absorbido |
| `services/publishService.ts` | migrar(F4.3) | canal 'legacy'/'hybrid' **vivo**: `review.ts` approve → `publishToAllMeta` cuando `publishChannelService` decide 'legacy'. Muere cuando la migración Zernio (PG-07) cubra a todos los tenants |
| `services/metaPublishService.ts` / `metaAuthService.ts` / `twitterService.ts` | migrar(F4.3) | consumidos por `publishService`/`publishJobService`/`publishChannelService` — infraestructura del canal legacy activo. Las RUTAS `meta.ts` sí son borrables (§1.3): sólo exponían el OAuth suelto que Zernio reemplaza |
| `services/transcriptionService.ts` | conservar | callers vivos: `clipService`, `analysisEngineService`, `streamSources` |
| `services/imageService.ts`, `newsService.ts`, `noteFactoryService.ts` | conservar | callers vivos: `review.ts`, `notes.ts`, `quoteFlyerService`, `notePromptPresets` |
| `scripts/audio_capture.py` | borrar(F4.2) | spawneado por `capture.ts:107` — captura de audio local, no apta VPS; sin callers vivos |
| `output/transcripciones.json` | borrar(F4.2) | escrito/reseteado en boot por `index.ts:94-123`, leído sólo por `/api/get-transcriptions` (cero callers) |
| `uploads/` (multer disk dest de `index.ts:150`) | borrar(F4.2) | sólo alimenta `upload.single('image')` de `/api/generate` (muerto) |

## 4. Notas para F4.2 / F4.3

1. **Orden de borrado seguro**: primero `App.tsx` + componentes muertos +
   `PipelineProvider` (y su polling), después las rutas §1.3 — el provider
   es el único caller vivo de `/api/pipeline/status`.
2. **`pipelineService` no entra en el borrado**: `jobSchedulerService` lo
   instancia. F4.2 borra rutas/UI; la decisión engine (migrar scheduled
   jobs al pipeline nuevo vs. retirar la feature) es F4.3.
3. **No confundir ruta con servicio**: borrar `meta.ts`/`generate.ts` no
   toca `metaPublishService`/`publishService` — el canal legacy de
   publicación sigue vivo por diseño PG-07 (`migrar(F4.3)`).
4. **`settings/webhooks` y `agents`/`pipeline-config`** quedan marcados
   `investigar`: tienen UI viva pero alimentan circuitos legacy. Si F4.2
   confirma muerte de `generate.ts`/`pipelineService`, el tab Webhooks y
   `/editor` pierden su consumidor — se deciden en el mismo batch.
