# PeriodistApp - Documentacion de Arquitectura

> Plataforma agnóstica de automatización periodística con IA
>
> Version: 3.0 | Ultima actualizacion: Noviembre 2026

> **Post-F4 (epica "unificacion del pipeline editorial"):** el monolito
> `App.tsx`, las rutas `/api/pipeline|meta|history|capture|generate|
> imageEdit|pipelineConfig/*` y el editor visual de pipeline fueron
> retirados (−5291 lineas, ver `docs/auditoria-legacy-pipeline.md`).
> Este documento describe la arquitectura REAL actual: un unico pipeline
> de `transmissions` como unico motor (el runtime legacy `AutoPipeline`
> de scheduled jobs fue retirado despues, en PJ-03/Épica J). Las
> secciones historicas que describian el pipeline viejo como "el
> corazon" fueron reescritas o eliminadas.

> **Nota Épica J (deployability + unificación de motor):** este documento
> mezcla la arquitectura actual con la del motor v6 ya retirado. Las
> secciones que describen componentes eliminados (`AutoPipeline`/
> `pipelineService.ts`, `/api/pipeline/*`, `/api/start-capture`,
> `/api/get-transcriptions`, SQLite, Whisper en Python, `audio_capture.py`)
> están marcadas con `⚠️ Sección legacy (motor v6 retirado en Épica J)` y se
> conservan sólo como referencia histórica. El motor canónico es
> **transmissions** (stream_recording + recording_segments +
> analysisEngine + FSM).

---

## Tabla de Contenidos

1. [Vision General de la Plataforma](#1-vision-general-de-la-plataforma)
2. [Arquitectura Tecnica](#2-arquitectura-tecnica)
3. [El Pipeline Unificado](#3-el-pipeline-unificado)
4. [Base de Datos](#4-base-de-datos)
5. [Eventos Socket.IO](#5-eventos-socketio)
6. [API REST - Mapa de Endpoints](#6-api-rest---mapa-de-endpoints)
7. [Frontend - Paginas y rutas](#7-frontend---paginas-y-rutas)
8. [Conexion Meta y canales de publicacion](#8-conexion-meta-y-canales-de-publicacion)
9. [Variables de Entorno](#9-variables-de-entorno---guia-completa)
10. [Rate Limiting](#10-rate-limiting)
11. [Deteccion de Duplicados](#11-deteccion-de-duplicados)
12. [Como Ejecutar el Proyecto](#12-como-ejecutar-el-proyecto)
13. [Encriptacion](#13-encriptacion)
14. [Changelog - Fixes y mejoras aplicados](#14-changelog---fixes-y-mejoras-aplicados)
15. [Sistema de Agentes Custom](#15-sistema-de-agentes-custom)
16. [Plataformas de Streaming y Fuentes Soportadas](#16-plataformas-de-streaming-y-fuentes-soportadas)

---

## 1. Vision General de la Plataforma

PeriodistApp automatiza el ciclo completo de produccion periodistica para cualquier emisora o medio. Desde la captura de audio en vivo de una transmision radial hasta la publicacion de notas con placas visuales en multiples plataformas, todo el proceso es autonomo y esta potenciado por inteligencia artificial. La plataforma es agnóstica: el nombre del medio se configura mediante la variable de entorno `PLATFORM_NAME` (default: "Radio Uno Formosa") y se usa en los system prompts de IA y en las placas generadas.

### El ciclo completo (pipeline unificado, post-F4)

```
   FUENTE (una de tres)        ANALISIS              CONTENIDO
   stream live ─┐          ┌─> analysisEngine  ┌─> noteFactory (nota
   VOD upload ──┼─> ingest─┤   (momentos,       │   unificada, presets
   article URL ─┘          │   quotes, insights)│   tono/estructura)
   chat en vivo ───────────┘        │            └─> imagen: person →
   (pondera el analisis)            v                asset → web → IA
                            transcript_segments /     → placeholder
                            transmission_moments          |
                                     |                    v
                                     v              publications
                               REVIEW HUMANA <── contentMultiplier
                              (/review, editar,    (variantes por red)
                               agentes hooks)
                                     |
                                     v
                            APPROVE → publish_jobs
                            (Zernio) + canal legacy
                            (Drive/webhook/Twitter/Meta)
```

### Las etapas del pipeline unificado

| # | Etapa | Servicio | Descripcion |
|---|-------|----------|-------------|
| 1 | **Ingesta** | `streamRecorderService`, `vodUploadService`, `articleIngestService` | Tres fuentes convergen a `transmissions`: stream en vivo (yt-dlp+ffmpeg), VOD subido/descargado, o articulo web scrapeado (SSRF guard). Agenda via `scheduled_transmissions`. |
| 2 | **Chat en vivo** | `chatIngestionService`, `chatSpikeService` | En lives: ingesta de comentarios (YouTube innertube sin key / Twitch IRC anonimo), ventanas de stats, detector de spikes. El chat **pondera** el analisis (transcript manda, chat aporta contexto). |
| 3 | **Segmentos** | `transmissionSegmentsService` | Texto real transcrito, o segmento virtual en article (~15 ms/char, parrafos recortados a 2000 chars). |
| 4 | **Analisis** | `analysisEngineService`, `liveAnalysisRunner` | Ventanas → utterances, `transcript_segments`, `transmission_moments`, quotes atribuidas e insights. |
| 5 | **Nota** | `noteFactoryService` | Unico generador de nota para live/vod/manual/article; absorbe los presets de tono/estructura del legacy. |
| 6 | **Imagen** | `imageSourceResolver` + `articleImageService` + `imageModelService` | Cadena `person → asset → web → IA → placeholder`. Providers IA: gemini / grok / gpt-image (ideogram, flux, recraft: planned). Resultado registrado en el ledger `assets` (kind='image'). |
| 7 | **Variantes** | `contentMultiplierService` | Multiplicador post-nota: variantes por red social en `publications.content_variants`. |
| 8 | **Review** | `routes/review.ts` | Bandeja humana: editar texto/imagen, generar variantes, approve/reject, batch. |
| 9 | **Publish** | `publishJobService` (Zernio) + `publishService` (legacy) | `publishChannelService` decide el canal: jobs Zernio encolados (worker los despacha) y/o publicacion directa legacy (Drive → webhook → Twitter → Meta). |
| 10 | **Agentes custom** | `agentHookService` | Hooks `post_analysis` / `post_note` / `pre_publish` en el pipeline (CRUD `/api/agents`, tab Agentes en Settings). |

---

## 2. Arquitectura Tecnica

### Stack tecnologico

| Capa | Tecnologia | Version / Detalle |
|------|-----------|-------------------|
| **Runtime** | Node.js + TypeScript | ESM modules (`"type": "module"`) |
| **Backend** | Express.js | Puerto 3001. Sirve API REST + archivos estaticos en produccion. |
| **Frontend** | React 19 + Vite + TypeScript + React Router | Puerto 5173 en desarrollo. Vite hace proxy automatico de `/api/*` y `/socket.io` al backend. App multi-pagina por rutas (ver §7). |
| **Base de datos** | **PostgreSQL via Drizzle ORM + Neon** | `drizzle-orm/neon-serverless` (WebSocket al proxy de Neon). Schema en `src/server/db/schema/`; migraciones curadas en `drizzle/` que corren al boot. Multi-tenant: TODA query de negocio filtra por `tenant_id`. |
| **Comunicacion real-time** | Socket.IO | Rooms `tenant:{id}` + `transmission:{id}`; handshake con JWT + verificacion de membresia (`transmissionSocketService`). |
| **Motor de pipeline** | **transmissions** (único desde Épica J) | `transmissions` + `stream_recordings` + `recording_segments` + `transmissionStateMachine` + `analysisEngineService`. El `AutoPipeline` legacy fue retirado (PJ-03). |
| **IA - Texto/Análisis** | Gemini (principal) + DeepSeek/xAI vía `analysisEngineService`/`aiSdkService` | Análisis de segmentos/ventanas, generación de notas, extracción de insights. |
| **IA - Imagenes** | Registry `imageModelService`: gemini / grok / gpt-image | Generacion de fondos/imagenes de nota. gemini acepta image+prompt (referencias visuales). ideogram/flux/recraft: planned. |
| **IA - Busqueda** | Gemini Grounded Search | Investigacion web con fuentes verificables; Google CSE/DDG de fallback. |
| **Audio** | ffmpeg + yt-dlp + AssemblyAI / OpenAI Whisper API | Captura de streams (`streamRecorderService`); transcripcion con diarizacion (AssemblyAI) o whisper-1. |
| **Render de clips** | **ffmpeg** (`clip_render_jobs`: cut/reframe/subtitles) | Los renders productivos son puro ffmpeg. `clipService` (Remotion) es opt-in local (requiere Chromium). |
| **Imagenes** | @napi-rs/canvas (overlay de texto, logo) + Sharp (resize) | Procesamiento de imagenes: resize, overlay de texto, composicion de placas. |
| **Canvas** | @napi-rs/canvas | Generacion de placas: overlay de texto, gradiente, logo. Drop-in replacement de node-canvas sin compilacion nativa. |

### Estructura de carpetas

Estructura actual (post-Épica J; el tree detallado legacy está más abajo como referencia):

```
periodistapp/
├── src/
│   ├── server/
│   │   ├── index.ts                    # Entry point: Express + Socket.IO + middlewares + init de workers/schedulers
│   │   ├── routes/                     # ~30 modulos REST (ver mapa en §6)
│   │   ├── services/                   # ~100 servicios de negocio
│   │   │   ├── transmissionService.ts      # ciclo de vida de transmissions + eventos socket
│   │   │   ├── transmissionSchedulerService.ts # agenda (scheduled_transmissions) + purga/backup diarios
│   │   │   ├── streamRecorderService.ts    # ingesta live (yt-dlp/ffmpeg por chunk)
│   │   │   ├── vodUploadService.ts         # ingesta de VOD (upload o URL)
│   │   │   ├── articleIngestService.ts     # ingesta de articulo web (F2.1, SSRF guard)
│   │   │   ├── chatIngestionService.ts     # chat en vivo (F1): registry de ingesters, batching, windows
│   │   │   ├── twitchChatIngester.ts       # Twitch IRC anonimo justinfan / OAuth opcional
│   │   │   ├── chatSpikeService.ts         # detector de spikes por ventana (z-score)
│   │   │   ├── analysisEngineService.ts    # ventanas → utterances/momentos/quotes/insights
│   │   │   ├── liveAnalysisRunner.ts       # runner del analisis en vivo + emision socket
│   │   │   ├── noteFactoryService.ts       # nota unificada (presets tono/estructura)
│   │   │   ├── imageSourceResolver.ts      # cadena person→asset→web→IA→placeholder + ledger
│   │   │   ├── articleImageService.ts      # etapas web/IA/placeholder + SSRF guard
│   │   │   ├── imageModelService.ts        # registry de providers IA (gemini/grok/gpt-image)
│   │   │   ├── contentMultiplierService.ts # variantes por red post-nota
│   │   │   ├── assetsService.ts            # ledger editorial de assets
│   │   │   ├── agentHookService.ts         # hooks post_analysis/post_note/pre_publish (F4.3)
│   │   │   ├── publishJobService.ts        # cola publish_jobs (Zernio)
│   │   │   ├── publishChannelService.ts    # decide canal por tenant (legacy/hybrid/zernio)
│   │   │   ├── publishService.ts           # publishToChannels: Drive→webhook→Twitter→Meta
│   │   │   ├── socialConnectionsService.ts # conexiones sociales via Zernio
│   │   │   ├── jobSchedulerService.ts      # tick de mantenimiento billing (PJ-03; AutoPipeline retirado)
│   │   │   ├── jobQueueService/Worker      # cola generica job_queue
│   │   │   ├── clipRenderWorker.ts         # cola de render de clips
│   │   │   ├── publishWorker.ts            # despacha publish_jobs
│   │   │   ├── aiService.ts, searchService.ts
│   │   │   ├── transcriptionService.ts     # AssemblyAI / whisper-1
│   │   │   ├── metaAuthService/metaPublishService/twitterService.ts # canal legacy
│   │   │   ├── databaseService.ts          # facade Drizzle legacy (SYSTEM_TENANT_ID)
│   │   │   ├── rateLimiter.ts, encryptionService.ts
│   │   │   └── ...                         # billing, team, branding, persons, dossiers, clips, alerts
│   │   ├── db/
│   │   │   ├── index.ts                    # pool pg + drizzle
│   │   │   └── schema/                     # ~30 archivos de tablas (ver §4)
│   │   ├── lib/                          # logger, errors, binaries, FSM, helpers puros
│   │   └── middleware/                   # auth, authz, optionalAuth, viewerWriteGuard
│   ├── client/
│   │   ├── main.tsx                      # Entry point + React Router (todas las paginas, §7)
│   │   ├── pages/                        # una pagina por feature (ReviewPage, LiveRoomPage, ...)
│   │   ├── components/                   # ui/, live/, alerts/, settings/, feedback/, Layout, Sidebar
│   │   ├── hooks/                        # useApi, useSocket, useLiveChat, useLiveAlerts, useTransmissionEvents
│   │   ├── contexts/                     # AuthContext
│   │   └── lib/                          # utils, billing, liveChat
│   └── shared/
│       └── types.ts                    # Tipos compartidos entre server y client
├── drizzle/                            # Migraciones SQL curadas (corren al boot)
├── deploy/
│   └── env.vps.example                 # Plantilla documentada de env vars del VPS
├── public/                             # Assets estaticos
├── output/                             # Imagenes generadas (auto-creado)
├── uploads/                            # Temporales de multer (auto-creado)
├── fonts/                              # Tipografias bundled para placas (ffmpeg fontsdir= y placas)
├── remotion/                           # Proyecto Remotion propio (opt-in local)
├── nginx/default.conf.template         # Template envsubst del contenedor frontend
├── scripts/                            # utilidades + verificadores (verify-migration-pglite)
├── tests/                              # vitest — unit/integration con stores in-memory
├── .env                                # Variables de entorno (no versionado)
└── Dockerfile                          # Build multi-stage → un solo contenedor
```

Tree legacy (v6, motor retirado — conservado como referencia):

```
│   │   ├── routes/                     # 6 modulos de rutas REST (v6)
│   │   │   ├── pipeline.ts             # /api/pipeline/* (RETIRADO en Épica J)
│   │   │   ├── meta.ts                 # /api/meta/*
│   │   │   ├── generate.ts             # /api/generate, /api/sendWebhook*
│   │   │   ├── capture.ts              # /api/start-capture (RETIRADO — no existía audio_capture.py)
│   │   │   ├── history.ts              # /api/history/*
│   │   │   ├── jobs.ts                 # /api/jobs (RETIRADO en PJ-03)
│   │   │   └── settings.ts             # /api/settings/*
│   │   ├── services/ (v6)
│   │   │   ├── pipelineService.ts      # AutoPipeline (RETIRADO en PJ-03)
│   │   │   ├── databaseService.ts      # SQLite CRUD (RETIRADO — hoy Drizzle/Neon)
│   │   │   ├── aiService.ts, newsService.ts, topicService.ts, insightService.ts
│   │   │   ├── searchService.ts, imageService.ts, transcriptionService.ts
│   │   │   ├── metaAuthService.ts, metaPublishService.ts, twitterService.ts
│   │   │   ├── scraperService.ts, rateLimiter.ts, deduplicationService.ts
│   │   │   └── encryptionService.ts    # AES-256-GCM para credenciales
│   │   └── data/                       # (v6: SQLite; hoy: raw/uploads/backup)
├── scripts/
│   └── audio_capture.py                # (v6 — nunca estuvo versionado)
```

### Diagrama de dependencias entre servicios

```
INGESTA (routes/transmissions.ts)
  ├── streamRecorderService       live: chunks de audio → transcript_segments
  │     ├── transcriptionService  AssemblyAI / whisper-1
  │     └── liveAnalysisRunner    analisis por ventanas en vivo
  ├── vodUploadService            VOD → misma cadena de analisis
  └── articleIngestService        scrape → segmento virtual → analisis (en la request)
        └── scraperService + publicUrl (SSRF guard)

ANALISIS
  analysisEngineService
    ├── attributedQuotesService   quotes atribuidas a personas
    ├── chatContextService        (chat pondera el contexto — F1)
    ├── searchService             investigacion web
    └── agentHookService          hook post_analysis (F4.3)

NOTA + IMAGEN + VARIANTES
  noteFactoryService              presets tono/estructura + hook post_note
  imageSourceResolver             person → asset → resolveNoteImage → ledger assets
    ├── articleImageService       etapas web/IA/placeholder
    └── imageModelService         providers gemini/grok/gpt-image
  contentMultiplierService        variantes por red → publications.content_variants

REVIEW → PUBLISH
  routes/review.ts approve/batch
    ├── agentHookService          hook pre_publish (F4.3)
    ├── publishJobService         encola publish_jobs (canal Zernio)
    │     └── publishWorker       despacha jobs → socialConnectionsService → zernioService
    └── publishService            canal legacy: Drive → webhook → Twitter → Meta
          ├── metaPublishService / twitterService / googleapis
          └── databaseService     facade Drizzle (SYSTEM_TENANT_ID)

MANTENIMIENTO (tick de billing — PJ-03)
  jobSchedulerService → releaseStaleOperations (cuota) + evaluateTransitions (suscripciones)
  transmissionSchedulerService → scheduled_transmissions → dispara el pipeline unificado
```

---

## 3. El Pipeline Unificado

Desde F4 hay UN solo pipeline productivo — ya no existe un "pipeline
autonomo" operado desde la UI. Toda ingesta (live, VOD, articulo,
agenda) escribe una corrida en `transmissions` y converge al mismo
flujo: segmentos → analisis → nota → imagen → variantes → review →
publish.

> **PJ-03 (Épica J):** el runtime legacy `AutoPipeline` (`pipelineService.ts`)
> que sobrevivía para los scheduled jobs (`/api/jobs` + ScheduledJobsPage)
> fue retirado completo. La agenda programada la cubre
> `scheduled_transmissions` vía `transmissionSchedulerService`; el
> mantenimiento de billing quedó en el tick de `jobSchedulerService`.
> Las subsecciones que describen el motor viejo se conservan sólo como
> referencia histórica.

### Fuentes de ingesta (`routes/transmissions.ts`)

| Fuente | Endpoint | Resultado |
|--------|----------|-----------|
| Stream live | `POST /api/transmissions/start-live` o `/scheduled/:id/start` | `streamRecorderService` graba chunks; `liveAnalysisRunner` analiza por ventanas; `chatIngestionService` ingiere el chat (F1) |
| VOD | `POST /api/transmissions/vod-upload` (multipart `file` o `vodUrl`) | `vodUploadService` → probe ffmpeg → storage → misma cadena de analisis |
| Articulo web | `POST /api/transmissions/article` (`{url}`) | `articleIngestService` scrapea (SSRF guard `publicUrl`), crea segmento virtual y corre el analisis DENTRO de la request (`status='done'` al responder) |
| Agenda | `scheduled_transmissions` + `transmissionSchedulerService` | Dispara la fuente programada; ademas corre purga de retencion del crudo y backup de assets (jobs diarios) |

### Cadena de analisis y contenido

1. **Segmentos** — `transmissionSegmentsService` persiste el texto en
   `transcript_segments` (reales en live/vod; virtual en article:
   ~15 ms/char, parrafos recortados a 2000 chars).
2. **Analisis** — `analysisEngineService` produce utterances,
   `transmission_moments`, quotes atribuidas e insights; el chat
   (`live_chat_*`) pondera el contexto via `chatContextService`. Hook
   `post_analysis` (agentes custom) corre antes de persistir.
3. **Nota** — `noteFactoryService`, unico generador con presets de
   tono/estructura absorbidos del legacy + hook `post_note`.
4. **Imagen** — `imageSourceResolver`: `person → asset → web → IA →
   placeholder`; el resultado se registra en el ledger `assets`
   (kind='image').
5. **Variantes** — `contentMultiplierService` escribe
   `publications.content_variants` por red.
6. **Review** — bandeja `pending_review` (`/review`, `/api/review`);
   los agentes `pre_publish` corren en approve y en batch.
7. **Publish** — `publishChannelService` decide el canal: jobs Zernio
   (`publish_jobs` → `publishWorker`) y/o canal legacy
   `publishToChannels` (Drive → webhook → Twitter → Meta). Estados:
   `pending_review → approved → published`.

### Motor legacy: `AutoPipeline` — RETIRADO en PJ-03 (referencia historica)

> ⚠️ **Retirado en PJ-03 (Épica J).** `pipelineService.ts`/`AutoPipeline`,
> `routes/jobs.ts`, ScheduledJobsPage y sus servicios exclusivos
> (`agentExecutionService`, `insightService`, `topicService`,
> `deduplicationService`) ya no existen. La agenda viva es
> `scheduled_transmissions` vía `transmissionSchedulerService`; los hooks
> de agentes que F4.3 cableaba acá viven hoy en `agentHookService` dentro
> del pipeline unificado. Lo que sigue es referencia historica del motor
> viejo — no describe codigo vigente.

`pipelineService.ts` era el runtime de los scheduled jobs (`/api/jobs`,
ScheduledJobsPage): `jobSchedulerService` instanciaba un `AutoPipeline`
por job activo, con captura por chunks, confirmacion en 2 fases,
generacion de flyer por estrategias y `publishToChannels`. Emitia
`pipeline-update`, `pipeline-node-status` y `history-new-publication` al
room `tenant:{id}`.

### Estado interno (historico)

```typescript
class AutoPipeline {
  private io: Server;                          // Socket.IO para eventos real-time
  public running: boolean;                     // Si el pipeline esta activo
  public config: PipelineConfig;               // Configuracion actual
  private fullTranscription: string;           // Transcripcion completa acumulada
  private chunks: TranscriptionChunk[];        // Chunks individuales con timestamps
  private publishedTopics: string[];           // Temas ya publicados (anti-duplicados en sesion)
  public publishedNotes: PublishedNote[];      // Notas publicadas con sus datos
  private pendingConfirmation: string[];       // Temas esperando confirmacion (fase 2)
  private chunksPerAnalysis: number;           // Cada cuantos chunks analizar (default: 3)
  private chunksSinceLastAnalysis: number;     // Contador de chunks desde ultimo analisis
  private currentStep: string;                 // Paso actual del pipeline
  private captureTimeout: ReturnType<typeof setTimeout> | null;
  private publishingInProgress: boolean;       // Flag para no bloquear captura
}
```

### Configuracion (`PipelineConfig`)

```typescript
interface PipelineConfig {
  url: string;              // URL del stream de audio (YouTube, radio)
  tone: string;             // Tono de la nota: "formal" | "informal" | "urgente" | "editorial"
  structure: string;        // Estructura: "completa" | "breve" | "bullet" | "tweet"
  imageModel: string;       // Modelo de imagen: "gemini" | "grok"
  segmentDuration: number;  // Duracion de cada chunk en segundos (default: 120)
  autoPublish: boolean;     // Si publica automaticamente o espera confirmacion
}
```

### Flujo principal detallado

```
start(config)
  |
  v
continuousCaptureLoop()
  |
  |  [LOOP mientras running === true]
  |
  +--> captureAudioSegment(url, segmentDuration)
  |      |
  |      +--> yt-dlp descarga el stream en tiempo real
  |      +--> ffmpeg convierte a formato compatible con Whisper
  |      +--> Retorna { filePath } con la ruta del archivo .mp3
  |
  +--> [En paralelo] Resuelve transcripcion pendiente del chunk anterior
  |      |
  |      +--> Si hay resultado: onChunkTranscribed()
  |
  +--> transcribeAudio(filePath)  [NO AWAIT - se resuelve en el proximo ciclo]
  |      |
  |      +--> transcriptionService (AssemblyAI o whisper-1 API) procesa el audio
  |      +--> Retorna texto transcrito
  |      +--> Elimina archivo temporal .mp3
  |
  +--> [Siguiente iteracion del loop]

onChunkTranscribed(result, chunkNumber)
  |
  +--> Acumula texto en fullTranscription
  +--> Guarda chunk en array chunks[]
  +--> Persiste en DB (createTranscription)
  +--> Emite evento "transcription" via Socket.IO
  +--> Incrementa chunksSinceLastAnalysis
  |
  +--> Si chunksSinceLastAnalysis >= 3 Y no hay publishing en progreso:
         |
         +--> analyzeAndPublish(latestChunk)  [BACKGROUND - no bloquea captura]

analyzeAndPublish(latestChunk)
  |
  +--> publishingInProgress = true
  |
  +--> analyzeTopicSegments(fullTranscription, latestChunk, publishedTopics, pendingConfirmation)
  |      |
  |      +--> IA analiza los ultimos 8000 caracteres de transcripcion
  |      +--> Retorna lista de segmentos con: topic, summary, status, newsworthy, confidence
  |
  +--> Sistema de confirmacion en 2 fases (ver seccion siguiente)
  |
  +--> Para cada tema CONFIRMADO y NEWSWORTHY:
         |
         +--> processTopicSegment(segment)
                |
                +--> isDuplicateTopic() -- chequeo contra DB (24h)
                +--> isTopicInSession() -- chequeo contra sesion actual
                |
                +--> Si es duplicado: emite "detail" y salta al siguiente
                |
                +--> extractInsights(segment)
                |      +--> Personas mencionadas, datos clave, queries de busqueda
                |
                +--> searchAndEnrich(queries)
                |      +--> Gemini Grounded Search (primario)
                |      +--> Google Custom Search (fallback)
                |      +--> DuckDuckGo (fallback final)
                |      +--> Retorna articulos relevantes con titulo, snippet, URL
                |
                +--> generateNewsCopy(context, transcription)
                |      +--> Genera nota periodistica con tono y estructura configurados
                |
                +--> generateTitle(content)
                |      +--> Genera titulo optimizado para la nota
                |
                +--> generateFlyer(title, imageSource)
                |      +--> Estrategia 1: Imagen de articulo scrapeado
                |      +--> Estrategia 2: IA genera imagen (Nano Banana 2 o Grok)
                |      +--> Estrategia 3: Placeholder con gradiente
                |      +--> processImage(): overlay de texto sobre fondo 1080x1080
                |
                +--> publish(note)
                       +--> Google Drive (sube imagen, obtiene URL publica)
                       +--> Webhook (Make.com / N8N)
                       +--> Twitter (descarga imagen, sube, publica tweet)
                       +--> Meta API (Facebook Pages + Instagram)
                       +--> Persiste en DB (createPublication)
                       +--> Emite eventos Socket.IO
```

### Captura continua sin cortes

La arquitectura de captura esta disenada para no perder ni un segundo de audio. Mientras se transcribe un chunk, el siguiente ya se esta grabando:

```
Tiempo -->

Chunk 1: [========GRAB========][=====TRANSCRIBE=====]
Chunk 2:                       [========GRAB========][=====TRANSCRIBE=====]
Chunk 3:                                             [========GRAB========][=====TRANSCRIBE=====]
Chunk 4:                                                                  [========GRAB========]...
```

**Implementacion tecnica:**

1. El loop principal (`continuousCaptureLoop`) captura audio con `await captureAudioSegment()`
2. Lanza la transcripcion sin `await` (queda como `pendingTranscription`)
3. En la siguiente iteracion, resuelve la transcripcion pendiente mientras graba el nuevo chunk
4. Cuando el pipeline se detiene, resuelve la ultima transcripcion pendiente

```typescript
// Pseudocodigo simplificado del loop
while (this.running) {
  // Grabar chunk actual (BLOCKING)
  const { filePath } = await captureAudioSegment(url, duration);

  // Resolver transcripcion del chunk ANTERIOR (si existe)
  if (pendingTranscription) {
    const prevResult = await pendingTranscription;
    this.onChunkTranscribed(prevResult);
  }

  // Lanzar transcripcion del chunk actual (NON-BLOCKING)
  pendingTranscription = transcribeAudio(filePath);
}
```

### Captura verdaderamente paralela (fire-and-forget)

El análisis y publicación se ejecutan con fire-and-forget: `analyzeAndPublish()` se lanza sin `await`, de modo que la captura NUNCA se detiene. Si durante el análisis y publicación llegan nuevos chunks, al terminar el procesamiento se re-analiza automáticamente con los chunks acumulados.

```
Chunk 1: [====GRAB====][===TRANSCRIBE===]
Chunk 2:              [====GRAB====][===TRANSCRIBE===]
Chunk 3:                            [====GRAB====][===TRANSCRIBE===]
                                         ↑ Análisis en background (fire-and-forget)
Chunk 4:                                          [====GRAB====][===TRANSCRIBE===]
Chunk 5:                                                        [====GRAB====]...
                                                                 ↑ Re-análisis con chunks 4-5 nuevos
```

### Contexto acumulado entre análisis

Cada ronda de análisis acumula contexto de las anteriores:
- `previousAnalysisContext`: resumen de temas ya publicados
- `lastAnalyzedChunkIndex`: sabe qué chunks son nuevos vs ya procesados
- Cuando termina de publicar, verifica si hay `>= chunksPerAnalysis` nuevos y re-analiza

### Operación 24/7

El pipeline está diseñado para operar 24 horas sin intervención:

- **Exponential backoff**: si la captura falla, espera 5s, 10s, 20s... hasta 60s max. Nunca se rinde.
- **Limpieza de memoria**: la transcripción se recorta a los últimos ~50,000 caracteres (~30 min) para evitar consumo desmedido de RAM.
- **Estadísticas periódicas**: cada 10 chunks emite horas capturadas, chunks procesados, notas publicadas.
- **Limpieza de archivos temporales**: cada 20 chunks elimina archivos temp, ai_bg, resized, ref_person mayores a 1 hora.
- **Auto-reconexión**: si el stream se cae, reintenta con backoff. Tras 10+ fallos consecutivos emite warning pero sigue intentando.

### Sistema de confirmacion en 2 fases

Este sistema es crucial para evitar falsos positivos en radio en vivo, donde los conductores frecuentemente hacen tangentes breves y vuelven al tema principal.

#### Problema sin confirmacion

```
Conductor: "Hablando de la nueva obra en la ruta 11..."
Conductor: "Ah, les mando un saludo a los de Clorinda"    <-- Tangente breve
Conductor: "...como deciamos, la obra en la ruta 11..."   <-- Retomo

Sin confirmacion: se hubiera publicado "Saludos a Clorinda" como nota
```

#### Solucion con 2 fases

```
ANALISIS #1 (chunks 1-3):
  Temas detectados:
  - "Obra en ruta 11" -> status: ongoing (siguen hablando)
  - "Inflacion de alimentos" -> status: completed, newsworthy: true
  Accion:
  - "Inflacion de alimentos" se agrega a pendingConfirmation[]

ANALISIS #2 (chunks 4-6):
  La IA recibe: "Temas pendientes de confirmacion: Inflacion de alimentos"
  La IA verifica: "Efectivamente no volvieron a hablar de inflacion"
  Resultado:
  - "Inflacion de alimentos" -> CONFIRMADO -> se publica
  - Si hubieran vuelto a hablar -> se DESCARTA de pendingConfirmation
```

#### Criterios para `COMPLETED`

La IA considera un tema como completado cuando:

- El tema tuvo **desarrollo sustancial** (minimo 2-3 minutos de discusion con datos concretos)
- Los conductores **pasaron a hablar de algo completamente diferente** por varios minutos
- **No hubo indicios** de que vayan a retomarlo (no dijeron "despues volvemos a esto", etc.)
- El tema tiene **datos concretos publicables** (no fue solo opinologia o charla casual)
- Se detectaron **frases de cierre** como "bueno, pasemos a otra cosa", "y eso es lo que hay", "veremos como sigue"

**No se considera completado** cuando:

- Solo hubo una interrupcion breve (saludos, lectura de mensajes de WhatsApp, chistes)
- Estan en pausa comercial o musical
- El conductor dijo explicitamente que va a volver al tema

#### Criterios para `NEWSWORTHY`

La IA evalua si un tema es noticioso segun:

**SI es noticioso:**
- Contiene **informacion verificable**: cifras concretas, declaraciones oficiales, decisiones gubernamentales
- Tiene **relevancia publica**: afecta a ciudadanos, es de interes general para la audiencia
- Incluye **hechos concretos**: inauguraciones, anuncios, medidas, eventos
- Tiene **fuentes identificables**: funcionarios, instituciones, personas publicas

**NO es noticioso:**
- Opiniones personales sin sustento factico
- Rumores o especulaciones sin confirmar
- Charla casual entre conductores
- Anecdotas personales
- Humor, chistes, saludos a oyentes
- Lectura de mensajes del WhatsApp

#### Nivel de confianza (`confidence`)

- **high**: tema con datos concretos, fuentes claras, desarrollo extenso
- **medium**: tema con algunos datos pero puede necesitar mas contexto
- **low**: tema mencionado brevemente o sin datos verificables suficientes

### Generacion de flyer (3 estrategias con fallback)

El sistema intenta generar la mejor imagen posible para la placa, con fallbacks automaticos:

```
Estrategia 1: Imagen de articulo web
  |
  +--> searchAndEnrich() encuentra articulos relacionados
  +--> scraperService.scrapeArticle() extrae la imagen del articulo
  +--> Si la imagen existe y es valida: USAR ESTA
  |
  v (si falla)
Estrategia 2: Imagen generada por IA
  |
  +--> Si imageModel === "gemini":
  |      +--> Nano Banana 2 (gemini-3.1-flash-image-preview) genera imagen
  |      +--> Soporta image+prompt (ver seccion siguiente)
  |      +--> Emite evento flyer_bg { source: "gemini_imagen" }
  |
  +--> Si imageModel === "grok":
  |      +--> xAI Grok genera imagen (solo texto, sin referencia visual)
  |      +--> Emite evento flyer_bg { source: "grok_image" }
  |
  v (si falla)
Estrategia 3: Placeholder con gradiente
  |
  +--> Genera imagen con gradiente usando colores de la plataforma configurada (PLATFORM_NAME)
  +--> Emite evento flyer_bg { source: "placeholder" }
```

### Generación de imágenes con referencia visual (image+prompt)

El sistema busca automáticamente imágenes de referencia relevantes antes de generar el fondo:

1. **Personas mencionadas**: Si la noticia habla de un político, celebridad o figura pública, busca su foto
2. **Temas/eventos**: Busca imágenes del evento, lugar, empresa, logo, etc.
3. **Máximo 3 referencias**: Se descargan como archivos temporales

Luego envía las imágenes + un prompt contextual a **Nano Banana 2** (`gemini-3.1-flash-image-preview`):
- Si hay foto de persona → "Usá la foto adjunta para capturar el rostro y ubicalo en el contexto de la noticia"
- Si hay logo/evento → "Incorporá visualmente la referencia en la composición"
- Si no hay referencia → genera solo con texto

```typescript
// Ejemplo de llamada multimodal a Gemini
const parts = [
  { inlineData: { mimeType: "image/jpeg", data: base64Photo } },  // foto de referencia
  { text: "Fotografía periodística de [persona] en conferencia..." }  // prompt
];

// generationConfig con responseModalities: ["IMAGE", "TEXT"]
```

Fallback: si Gemini falla, intenta con xAI Grok (solo texto, sin imagen de referencia).

Una vez obtenida la imagen de fondo, `processImage()` (imageService.ts) la procesa:

1. Redimensiona a 1080x1080 pixeles
2. Aplica overlay oscuro semitransparente para legibilidad
3. Superpone el titulo con tipografia grande (BebasKai si disponible, sans-serif fallback)
4. Agrega logo de la plataforma configurada (PLATFORM_NAME) en esquina
5. Guarda en `output/` como PNG

### Publicacion multi-plataforma (canal legacy)

`publishToChannels` (`publishService.ts`) es el canal **legacy** de
publicacion: lo llama el approve de `/api/review/:id` cuando
`publishChannelService` decide `legacy`/`hybrid` (o con `forceLegacy`).
(Hasta PJ-03 tambien lo invocaba el `AutoPipeline` de los scheduled
jobs.) Cuando una nota esta lista,
publica en todas las plataformas configuradas, en este orden:

#### 1. Google Drive

```typescript
// Autenticacion con Service Account
const auth = new google.auth.JWT(clientEmail, undefined, privateKey, SCOPES);
// Sube la imagen a la carpeta configurada
const response = await drive.files.create({ requestBody: metadata, media });
// Obtiene URL publica (webContentLink)
const publicUrl = response.data.webContentLink;
```

La URL de Drive es necesaria para Instagram (que no acepta upload directo de imagenes).

#### 2. Webhook (Make.com / N8N)

```typescript
await axios.post(webhookUrl, {
  title,
  datePublished: new Date().toISOString(),
  content,
  imageUrl,
  linkUrl: imageDriveUrl,
  imageDriveUrl
});
```

#### 3. Twitter

```typescript
// 1. Descarga la imagen localmente
// 2. Sube la imagen a Twitter (media/upload)
const mediaId = await twitterClient.v1.uploadMedia(imagePath);
// 3. Publica el tweet con la imagen
await twitterClient.v2.tweet({ text: titulo + "\n\n" + contenido, media: { media_ids: [mediaId] } });
```

#### 4. Meta API (Facebook + Instagram)

```typescript
// Facebook: publicacion directa con foto
await axios.post(`https://graph.facebook.com/v22.0/${pageId}/photos`, {
  url: imageDriveUrl,  // URL publica de la imagen
  caption: titulo + "\n\n" + contenido,
  access_token: pageToken
});

// Instagram: flujo de 2 pasos
// Paso 1: crear media container
const { id: containerId } = await axios.post(
  `https://graph.facebook.com/v22.0/${igAccountId}/media`,
  { image_url: imageDriveUrl, caption: texto, access_token: token }
);

// Paso 2: publicar container (requiere polling hasta status FINISHED)
await axios.post(
  `https://graph.facebook.com/v22.0/${igAccountId}/media_publish`,
  { creation_id: containerId, access_token: token }
);
```

---

## 4. Base de Datos

PeriodistApp usa **PostgreSQL** (Neon serverless, con `pgvector`) via **Drizzle ORM** (`drizzle-orm/neon-serverless`, WebSocket al proxy de Neon). El schema vive en `src/server/db/schema/` y las migraciones SQL curadas en `drizzle/` se aplican al boot. `DATABASE_URL` es la unica conexion; `databaseService.ts` es una facade Drizzle legacy para `settings`/`credentials` que resuelve el tenant via `SYSTEM_TENANT_ID` cuando no se pasa uno explicito.

**Multi-tenant:** todas las tablas de dominio llevan `tenant_id`. El backend nunca toca otra base que la de `DATABASE_URL`.

### Grupos de tablas (schema actual)

| Grupo | Tablas |
|-------|--------|
| **Identidad / tenant** | `tenants`, `users`, `tenant_members`, `tenant_invitations`, `auth_tokens`, `usage_counters`, `audit_log` |
| **Pipeline unificado** | `transmissions`, `transcript_segments`, `transmission_moments`, `transmission_sources`, `scheduled_transmissions`, `transmission_source_events`, `transmission_moment_events` |
| **Chat en vivo (F1)** | `live_chat_messages`, `live_chat_windows`, `live_chat_spikes`, `live_transmission_chat` |
| **Contenido** | `publications` (nota unificada + `content_variants` JSON + `status`), `assets` (ledger editorial: kind image/video/audio/bio + `lifecycle`/`review`), `persons`, `programs`, `conductors`, `guests`, `dossiers`, `clips` |
| **Publish** | `publish_jobs` (cola Zernio), `publish_channels`, `social_connections`, `auto_publish_rules` |
| **Config / agentes** | `settings` (unica clave vigente: `webhook_pipeline`), `custom_agents` (`after_step`: post_analysis/post_note/pre_publish), `agent_executions`, `branding` |
| **Jobs / operacion** | `jobs` (scheduled jobs — tabla legacy sin runtime desde PJ-03), `job_queue` (cola generica), `ai_usage_events` (ledger de costo IA) |
| **Credenciales** | `credentials` (AES-256-GCM, `iv:authTag:ciphertext`), `business_assets` (pages/IG del canal legacy Meta) |

Las tablas viejas `transcriptions`, y las claves `webhook_nuevo_boton`/`webhook_viejo_boton`/`webhook_tercer_boton` de `settings` murieron con las rutas `/api/history|capture|generate*`.

Para el detalle campo-por-campo ver `src/server/db/schema/*.ts` — es la fuente de verdad.

---

## 5. Eventos Socket.IO

Handshake con JWT (`transmissionSocketService`): el cliente se autentica, se verifica la membresia del tenant y se suscribe a rooms. Rooms: `tenant:{tenantId}` (general) y `transmission:{transmissionId}` (una corrida concreta).

### Eventos del pipeline unificado

| Evento | Room | Payload | Emisor |
|--------|------|---------|--------|
| `transmission:status` | `transmission:{id}` + `tenant:{id}` | status de la corrida (created→ingesting→processing→done/error) | `transmissionService` |
| `transmission:updated` | `tenant:{id}` | transmission serializada | `transmissionService` / `liveAnalysisRunner` |
| `transmission:moments` | `transmission:{id}` + `tenant:{id}` | momentos detectados por ventana | `liveAnalysisRunner` |
| `live_chat` | `transmission:{id}` | batch de mensajes de chat | `chatIngestionService` |
| `live_chat_spike` | `transmission:{id}` | spike detectado (z-score, ventana) | `chatSpikeService` |
| `live_alert` | `tenant:{id}` | alerta de live (caida de stream, etc.) | `liveAlertsService` |
| `notification` | `tenant:{id}` | notificacion de UI (publicacion aprobada, job done, etc.) | `notificationService` |

### Eventos del runtime legacy (RETIRADO en PJ-03 — referencia historica)

> ⚠️ `AutoPipeline` murió en PJ-03: los eventos `pipeline-update`,
> `pipeline-node-status` y `history-new-publication` ya no se emiten
> (su consumidora, ScheduledJobsPage, tambien fue retirada).

`AutoPipeline` (via `jobSchedulerService`) emitía — al room del tenant — el wrapper `pipeline-update` (`{event: started|step|detail|transcription|note|flyer|flyer_bg|published|publish_warnings|error|stopped, ...}`), `pipeline-node-status` y `history-new-publication`. Los eventos manuales viejos (`history-new-transcription`, `receive-transcription-update`, `capture-error`, `history-delete-*`) murieron con las rutas de captura/historial.

---

## 6. API REST - Mapa de Endpoints

Todos los endpoints estan bajo `/api/` (puerto 3001). Los mounts y los `register*Routes` viven en `src/server/index.ts`. Auth: JWT via `requireAuth`; `optionalAuth` + `viewerWriteGuard` aplican a todo `/api`.

### Mounts registrados en `index.ts`

| Mount | Router | Para que |
|-------|--------|----------|
| `/api/health` | `health.ts` | Healthcheck publico |
| `/api/auth` | `auth.ts` | register/login/verify/reset/me/tenants/switch-tenant |
| `/api/billing` | `billing.ts` | planes, subscription, usage, checkout, webhooks Stripe/MercadoPago |
| `/api/team` | `team.ts` | miembros, invitaciones, roles |
| `/api/admin` | `admin.ts` | administracion de tenants/plans/jobs/costs |
| `/api/features` | `features.ts` | feature flags por tenant |
| `/api/connections` | `connections.ts` | portfolios + conexiones Meta/Twitter del canal legacy |
| `/api/persons` | `persons.ts` | CRUD personas (fotos p/ resolucion de imagen) |
| `/api/onboarding` | `onboarding.ts` | onboarding inicial del tenant |
| `/api/editorial` | `editorial.ts` | contexto editorial |
| `/api/transmissions` | `transmissions.ts` + `notes.ts` | ciclo de vida transmissions + notas |
| `/api/live` | `live.ts` | estado de lives |
| `/api/publications` | `publications.ts` | listado de publicaciones |
| `/api/assets` | `assets.ts` | ledger assets + upload/regenerate/choose/transition |
| `/api/auto-publish` | `autoPublish.ts` | reglas de auto-publicacion |
| `/api/social-connections` | `socialConnections.ts` | OAuth Zernio (connect/callback/list/delete/sync) |
| `/api/publish-jobs` | `publishJobs.ts` | cola publish_jobs |
| `/api/publish-channels` | `publishChannels.ts` | config de canal por tenant |
| `/api/job-queue` | `jobQueue.ts` | cola generica job_queue |
| `/api/ai-usage` | `aiUsage.ts` | ledger de consumo IA |

### Rutas registradas via `register*Routes` (en `index.ts`)

**Publicas (sin auth, antes del guard):** `registerPublicRoutes` (`public.ts` — API publica de programas/publicaciones) y `registerPublicPageRoutes` (`publicPages.ts` — HTML publico `/p/:slug` + RSS).

**Autenticadas:** `settings` (`/api/settings` — solo `webhook_pipeline` vigente), `agents` (`/api/agents` CRUD + templates, hooks `post_analysis`/`post_note`/`pre_publish`), `branding`, `programs`, `conductors`, `guests`, `review` (`/api/review`), `alerts`, `clips`.

### Pipeline unificado — endpoints clave (camino del smoke)

| Metodo | Ruta | Que hace |
|--------|------|----------|
| POST | `/api/transmissions/start-live` | Inicia live (yt-dlp/ffmpeg + chat + analisis por ventanas) |
| POST | `/api/transmissions/vod-upload` | VOD: multipart `file` o `{vodUrl}` |
| POST | `/api/transmissions/article` | `{url}` → scrape SSRF-guard + segmento virtual + analisis en-request |
| GET | `/api/transmissions` | Lista transmissions (filtros por status/source) |
| GET | `/api/transmissions/sources` | Fuentes disponibles |
| POST | `/api/transmissions/scheduled/:id/start` | Dispara una entrada de agenda |
| GET | `/api/review` | Bandeja `pending_review` |
| POST | `/api/review/:id/generate-variants` | `contentMultiplier` → `content_variants` |
| GET | `/api/review/:id/variants` | Lista variantes por red |
| POST | `/api/review/:id/edit-text` | Edicion humana del texto |
| POST | `/api/review/:id/edit-image` | Edicion de imagen |
| POST | `/api/review/:id/regenerate-variant` | Re-genera una variante |
| POST | `/api/review/:id/approve` | Hooks `pre_publish` → `publish_jobs` (Zernio) + canal legacy |
| POST | `/api/review/:id/publish-preview` | Dry-run de publicacion |
| GET | `/api/assets` | Ledger de assets |
| POST | `/api/assets/upload-image` | Upload manual de imagen |
| POST | `/api/assets/:id/regenerate-image` | Regenera imagen de asset |
| POST | `/api/assets/:id/choose-image` | Elige imagen de asset |
| POST | `/api/assets/:id/transition` | Cambia `lifecycle` del asset |
| GET | `/api/agents` | Lista agentes custom |
| POST | `/api/agents` | Crea agente (hook + prompt + tools) |
| GET | `/api/ai-usage` | Consumo IA por tenant |
| GET | `/api/health` | `{ok, service, version}` |

### Endpoints retirados (F4.2 + PJ-03 — ya no existen)

`/api/pipeline/*`, `/api/meta/*`, `/api/generate`, `/api/generate-from-url`, `/api/generateNewsCopy`, `/api/sendWebhook*`, `/api/start-capture`, `/api/stop-capture`, `/api/history/*`, `/api/get-transcriptions`, `/api/image-edit/*`, `/api/pipeline-config*`, `/api/jobs` (+ ScheduledJobsPage). Detalle del retiro F4.2 en `docs/auditoria-legacy-pipeline.md`; PJ-03 retiró el runtime AutoPipeline de scheduled jobs.

---

## 7. Frontend - Paginas y rutas

El cliente es React 19 + React Router (multi-pagina real, no un monolito). El `App.tsx` monolitico y `PipelineView` se retiraron en F4.2. `Layout` + `Sidebar` compartidos; socket via `useSocket`, `useTransmissionEvents`, `useLiveChat`, `useLiveAlerts`; auth por `AuthContext` + `PrivateRoute`. Dark theme.

### Mapa de rutas (`src/client/main.tsx`)

| Ruta | Pagina | Para que |
|------|--------|----------|
| `/` | `Landing` | Landing publica |
| `/login` `/register` `/forgot-password` `/accept-invite` | auth | Auth publico |
| `/onboarding` | `OnboardingPage` | Onboarding inicial del tenant |
| `/dashboard` | `Dashboard` | Resumen operativo (default al entrar) |
| `/agenda` | `AgendaPage` | `scheduled_transmissions`: programar y disparar transmissions (el unico entry-point UI de ingesta) |
| `/en-vivo` `/en-vivo/:transmissionId` | `LiveRoomPage` | Sala de live: transcript + chat en vivo + momentos + alertas |
| `/review` | `ReviewPage` | Bandeja `pending_review`: editar, variants, approve/reject |
| `/assets` | `AssetsInboxPage` | Inbox del ledger `assets` (approve/regenerate/choose/transition) |
| `/clips` | `ClipsPage` | Clips renderizados |
| `/programs` | `ProgramsPage` | CRUD programas |
| `/persons` | `PersonsPage` | CRUD personas + fotos (source 'person' del resolver de imagen) |
| `/editorial` | `EditorialPage` | Contexto editorial del tenant |
| `/connections/*` | `ConnectionsPage` | Portfolios + cuentas sociales (OAuth Zernio + connect Meta/Twitter del canal legacy) |
| `/publish` | `PublishJobsPage` | Cola `publish_jobs` |
| `/analytics` | `AnalyticsPage` | Metricas |
| `/settings` | `SettingsPage` | Tabs: webhooks (solo `webhook_pipeline`), **Agentes** (CRUD + hooks), branding |
| `/billing` | `BillingPage` | Plan, uso, facturacion |
| `/admin/*` | admin pages | tenants/plans/jobs/costs (solo admin) |

### Notas de UI vs API

- `POST /api/transmissions/article` y `/api/transmissions/vod-upload` **no tienen UI dedicada** — van por API (camino del smoke en `docs/smoke-e2e.md`). La agenda live si tiene UI (`/agenda`).
- El "Pipeline Visual Editor" (`/editor`) de las specs viejas nunca se implemento; el concepto de agentes en nodos fue absorbido por los agentes custom con hooks (§15).

---

## 8. Conexion Meta y canales de publicacion

Las viejas rutas `/api/meta/*` se retiraron en F4.2. Hoy hay DOS canales de publicacion que coexisten; `publishChannelService` decide cual usa cada approve segun la config del tenant (`legacy` | `hybrid` | `zernio`, o `forceLegacy` forzado desde review).

### Canal moderno: Zernio (`/api/social-connections`)

1. `POST /api/social-connections/connect` `{platform}` → devuelve `{authUrl, state}` (state firmado con `ZERNIO_STATE_SECRET`).
2. El frontend redirige al usuario al OAuth de Zernio.
3. `GET /api/social-connections/callback` (sin `requireAuth`: la credencial es el `state` firmado) completa la conexion y redirige al frontend con `?social_connected=<platform>` o `?social_error=<code>`.
4. `GET /api/social-connections` lista las conexiones + cupo del plan; `DELETE /:id` desconecta; `POST /sync` reconcilia con Zernio.
5. En approve, `publishJobService` encola `publish_jobs` por variante/conexion; `publishWorker` las despacha via `socialConnectionsService` → `zernioService`.

### Canal legacy: Meta directo (`/api/connections/portfolios/:id/meta`)

El connect a Meta ahora cuelga de un **portfolio** (`social_portfolios`):

1. El usuario crea un portfolio en `POST /api/connections/portfolios` (o usa uno existente).
2. En `ConnectionsPage` dispara el FB SDK (`META_APP_ID`) → popup `FB.login` con scope `pages_manage_posts,pages_read_engagement,instagram_basic,instagram_content_publish`.
3. `POST /api/connections/portfolios/:id/meta` `{accessToken | code}`:
   - Si viene `code`, lo cambia por access token (`oauth/access_token` con `META_APP_ID`/`META_APP_SECRET`).
   - Exchange a long-lived token (60 dias): `grant_type=fb_exchange_token`.
   - Guarda `META_TOKEN_{portfolioId}` y `META_EXPIRES_{portfolioId}` encriptados en `credentials`.
   - `GET /me/accounts` descubre Facebook Pages → `business_assets` (con `pageAccessToken` en metadata); para cada page consulta `instagram_business_account` y guarda el IG asset vinculado.
4. `POST /api/connections/portfolios/:id/twitter` conecta Twitter por OAuth2 PKCE (`GET /api/connections/twitter/auth-url` da la URL).
5. `DELETE /api/connections/assets/:id` desconecta un asset.

Los tokens siguen siendo AES-256-GCM en `credentials` y NUNCA salen del backend. La renovacion del long-lived token (60 dias) requiere repetir el connect — no hay refresh automatico.

### Publicacion en Instagram (canal legacy)

`metaPublishService` mantiene el flujo de 2 pasos: `POST /{ig}/media` con `image_url` publica → poll `status_code=FINISHED` → `POST /{ig}/media_publish`. La URL publica la provee la subida a Google Drive (`webContentLink`) en `publishToChannels`.

---

## 9. Variables de Entorno - Guia Completa

Todas las variables se configuran en el `.env` de la raiz (dev) o en `deploy/.env` (VPS, nunca versionado). **La fuente de verdad completa y comentada es `deploy/env.vps.example`** — esta tabla resume los grupos; la checklist de lo que falta en el VPS esta en `DEPLOY_VPS.md`.

### Core (obligatorias)

| Variable | Servicio | Descripcion |
|----------|----------|-------------|
| `DATABASE_URL` | `db/index.ts` | Postgres (Neon). Unica conexion DB. |
| `JWT_SECRET` | `middleware/auth` | Firma de tokens de sesion. |
| `ENCRYPTION_KEY` | `encryptionService.ts` | AES-256-GCM (SHA-256 del string → 32 bytes). Generar: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `SYSTEM_TENANT_ID` | `databaseService.ts` | Tenant default para `getSetting()` sin tenant explicito (ej. lookup de `webhook_pipeline` en approve). **Sin ella tira `[DB] SYSTEM_TENANT_ID is not set`.** |
| `FRONTEND_URL` | CORS + redirects OAuth | URL publica del frontend. |
| `ALLOWED_ORIGINS` | CORS | Orígenes permitidos (CSV). |
| `PLATFORM_NAME` | prompts IA + placas | Nombre del medio (default "Radio Uno Formosa"). |

### IA

| Variable | Servicio | Descripcion |
|----------|----------|-------------|
| `DEEPSEEK_API_KEY` | `aiService` | Texto primario. |
| `GEMINI_API_KEY` | `aiService`, `searchService`, imagen | Fallback texto + Grounded Search + provider imagen `gemini`. |
| `OPENAI_API_KEY` | transcripcion whisper-1 + provider imagen `gpt-image` | |
| `XAI_API_KEY` | provider imagen `grok` | |
| `ASSEMBLYAI_API_KEY` | `transcriptionService` | Transcripcion con diarizacion (default; sin ella → whisper-1). |
| `GEMINI_IMAGE_MODEL` / `XAI_IMAGE_MODEL` / `OPENAI_IMAGE_MODEL` | `imageModelService` | Override del modelo por provider. |
| `GOOGLE_SEARCH_API_KEY` + `GOOGLE_SEARCH_CX` | `searchService` | Google CSE (fallback de busqueda). |
| `ANALYSIS_PROVIDER_*` | `analysisProviders` | Override opcional del provider por capacidad. |

### Chat en vivo (F1)

| Variable | Default | Descripcion |
|----------|---------|-------------|
| `CHAT_INGESTION_ENABLED` | ON (`false`/`0` apaga) | Master switch de ingesta de chat. |
| `YOUTUBE_API_KEY` | - | Fallback de innertube para chat de YouTube (no requerida — sin ella usa innertube). |
| `TWITCH_CHAT_ANONYMOUS` | ON | IRC anonimo `justinfan` para Twitch. |
| `TWITCH_OAUTH_TOKEN` + `TWITCH_NICK` | - | OAuth opcional de Twitch. |

### Publish / canales

| Variable | Servicio | Descripcion |
|----------|----------|-------------|
| `ZERNIO_API_KEY` | `zernioService` | API key del canal moderno. |
| `ZERNIO_STATE_SECRET` | social-connections | Firma del `state` OAuth (cae a `JWT_SECRET` si falta). |
| `ZERNIO_BRAND_LOGO_URL` | Zernio connect | Branding en el OAuth. |
| `API_PUBLIC_URL` | callbacks | URL publica del API para webhooks/OAuth. |
| `TWITTER_*` (`TWITTER_CLIENT_ID`, `TWITTER_API_KEY`, `TWITTER_API_SECRET` + OAuth1.0a) | `twitterService`, connections | Canal legacy Twitter. |
| `META_APP_ID` + `META_APP_SECRET` (+ `META_CONFIG_ID`) | connections `/meta` | Connect Meta de portfolio (canal legacy). |
| `GOOGLE_CLIENT_EMAIL` + `GOOGLE_PRIVATE_KEY` + `GOOGLE_FOLDER_ID` | Drive en `publishToChannels` | Upload de imagen + URL publica para IG. |
| `WEBHOOK_URL_PIPELINE` | `publishService` (via `settings.webhook_pipeline`) | Webhook del canal legacy. **Las claves `webhook_*_boton` murieron con las rutas generate*.** |

### Workers / schedulers (default ON — `0`/`false` apaga)

`RENDER_WORKER_ENABLED` (clipRenderWorker), `PUBLISH_WORKER_ENABLED` (publish_jobs), `JOB_QUEUE_WORKER_ENABLED` (job_queue), `RETENTION_PURGE_ENABLED` + `RETENTION_PURGE_INTERVAL_MINUTES` (purga del crudo), `BACKUP_SYNC_ENABLED` + `BACKUP_SYNC_INTERVAL_MINUTES` (backup de assets). Nota `PROCESS_ROLE` pendiente — un solo proceso API+workers.

### Storage / operacion

| Variable | Descripcion |
|----------|-------------|
| `STORAGE_ROOT` | Raiz del crudo (media de transmissions). Montar en volumen persistente en el VPS. |
| `BACKUP_ROOT` | Destino del backup sync diario. |
| `ASSET_SOURCE_ROOT` | Raiz de origen de assets si difiere. |
| `SMTP_*` | Mails (verify/reset/invites). `EMAIL_VERIFICATION_REQUIRED`. |
| `STRIPE_*` | Billing Stripe (webhook secret incluido). |
| `MP_ACCESS_TOKEN` | MercadoPago billing. |
| `TOOLS_DIR` | ffmpeg/yt-dlp fuera de PATH (dev; en Docker van en la imagen). |

### Minimo para funcionar

`DATABASE_URL` + `JWT_SECRET` + `ENCRYPTION_KEY` + `SYSTEM_TENANT_ID` + una key de IA (`DEEPSEEK_API_KEY` o `GEMINI_API_KEY`). Todo lo demas se habilita al configurar sus credenciales; los workers/schedulers se apagan con `=0`/`=false`.

---

## 10. Rate Limiting

PeriodistApp implementa rate limiting con el patron **Token Bucket** para todas las APIs externas. Esto evita exceder los limites de las APIs y recibir errores 429 (Too Many Requests).

### Implementacion (`rateLimiter.ts`)

La clase `RateLimiter` funciona asi:

1. Cada servicio tiene un "bucket" con una capacidad maxima de tokens (`maxTokens`)
2. Cada request consume 1 token del bucket
3. Los tokens se recargan automaticamente a una tasa fija (`refillRate` tokens cada `refillIntervalMs` milisegundos)
4. Si no hay tokens disponibles, la request espera (queue) hasta que se recargue uno
5. El metodo `tryAcquire()` permite intentar sin esperar (retorna `false` si no hay tokens)

```typescript
// Uso tipico en un servicio:
await limiters.deepseek.acquire();  // Espera si no hay tokens
const response = await callDeepSeekAPI(prompt);

// Uso sin bloqueo:
if (limiters.twitter.tryAcquire()) {
  await postTweet(content);
} else {
  console.log("Rate limit alcanzado, reintentando despues...");
}
```

### Tabla de limiters configurados

| Servicio | `maxTokens` | `refillRate` | `refillIntervalMs` | Tasa efectiva | Donde se aplica |
|----------|:-----------:|:------------:|:-------------------:|:-------------:|-----------------|
| `deepseek` | 10 | 1 | 6000 ms (6s) | ~10 req/min | `aiService.ts` - todas las llamadas a DeepSeek |
| `gemini` | 15 | 1 | 4000 ms (4s) | ~15 req/min | `aiService.ts` - llamadas a Gemini, `searchService.ts` - Gemini Grounded Search |
| `metaApi` | 5 | 1 | 12000 ms (12s) | ~5 req/min | `metaAuthService.ts` - operaciones OAuth, `metaPublishService.ts` - publicaciones |
| `twitter` | 3 | 1 | 60000 ms (60s) | ~3 req/min | `twitterService.ts` - publicacion de tweets |
| `googleDrive` | 10 | 1 | 6000 ms (6s) | ~10 req/min | `publishService.ts` - subida de imagenes a Drive |
| `imageGen` | 3 | 1 | 20000 ms (20s) | ~3 req/min | `imageModelService.ts` - generacion de imagenes IA |
| `webSearch` | 10 | 1 | 6000 ms (6s) | ~10 req/min | `searchService.ts` - Google Custom Search y DuckDuckGo |

### Comportamiento del token bucket

```
Ejemplo: limiter de Twitter (maxTokens: 3, refill: 1 cada 60s)

t=0s:   [■ ■ ■]  3 tokens disponibles
t=0s:   Tweet #1 → consume 1 token → [■ ■ _]
t=0s:   Tweet #2 → consume 1 token → [■ _ _]
t=0s:   Tweet #3 → consume 1 token → [_ _ _]
t=0s:   Tweet #4 → SIN TOKENS → entra en cola, espera...
t=60s:  Se recarga 1 token → [■ _ _] → Tweet #4 se ejecuta → [_ _ _]
t=120s: Se recarga 1 token → [■ _ _]
```

El bucket arranca lleno (`maxTokens`), lo que permite una "rafaga" inicial. Despues se estabiliza en la tasa de refill.

---

## 11. Deteccion de Duplicados

> **Alcance:** este mecanismo corria dentro del `AutoPipeline` de los **scheduled jobs** (§3), retirado en PJ-03 junto con `deduplicationService`. En el pipeline unificado la dedup la ejerce la review humana (bandeja `pending_review`). Lo que sigue es referencia historica.

El sistema de deduplicacion opera en dos niveles para evitar publicar la misma noticia dos veces.

### Nivel 1: Sesion (in-memory)

Array `publishedTopics[]` en la instancia de `AutoPipeline` (runtime de scheduled jobs):

```typescript
// En pipelineService.ts
private publishedTopics: string[];  // Se reinicia cuando el pipeline se detiene

// Antes de publicar un tema:
if (isTopicInSession(topic, this.publishedTopics)) {
  this.emit("detail", { message: "Tema ya publicado en esta sesion. Saltando." });
  return;  // No publicar
}
```

### Nivel 2: Base de datos (persistente)

Compara contra publicaciones de las ultimas 24 horas en la tabla `publications`:

```typescript
// En deduplicationService.ts
const result = isDuplicateTopic(topic, summary, hoursBack=24, threshold=0.5);
if (result.isDuplicate) {
  // No publicar - ya existe una publicacion similar
}
```

### Algoritmo de comparacion

#### 1. Normalizacion

```typescript
function normalize(s: string): string {
  return s
    .toLowerCase()                          // Minusculas
    .normalize("NFD")                       // Descomponer acentos
    .replace(/[\u0300-\u036f]/g, "")       // Remover marcas diacriticas
    .replace(/[^a-z0-9\s]/g, "")           // Solo alfanumericos y espacios
    .trim();
}
// "Inflacion de Alimentos" → "inflacion de alimentos"
// "Ruta N° 11" → "ruta n 11"
```

#### 2. Extraccion de palabras significativas

Solo se consideran palabras de mas de 3 caracteres:

```typescript
function significantWords(text: string): string[] {
  return normalize(text).split(/\s+/).filter(w => w.length > 3);
}
// "La inflacion de alimentos sube" → ["inflacion", "alimentos", "sube"]
```

#### 3. Calculo de overlap

```typescript
function wordOverlap(wordsA: string[], wordsB: string[]): number {
  const setB = new Set(wordsB);
  const overlap = wordsA.filter(w => setB.has(w)).length;
  return overlap / Math.min(wordsA.length, wordsB.length);
}
// wordsA: ["inflacion", "alimentos", "sube"]
// wordsB: ["inflacion", "alimentos", "precios"]
// overlap: 2 / min(3, 3) = 0.67 → DUPLICADO (>= 0.5)
```

#### 4. Comparaciones realizadas

Para cada publicacion reciente de la DB:

1. **Titulo vs titulo:** `wordOverlap(topicWords, pubTitleWords)` con peso 1.0
2. **Contenido combinado vs contenido:** `wordOverlap(combinedWords, pubContentWords)` con peso 0.8
3. **Substring directo:** Si el tema normalizado contiene al titulo normalizado (o viceversa), y ambos tienen mas de 5 caracteres, es duplicado con similitud 1.0

Se toma la similitud mas alta de las tres comparaciones.

#### 5. Umbral

- **Threshold por defecto:** `0.50` (50% de overlap en palabras)
- Si la similitud >= 0.50: es duplicado
- Si la similitud < 0.50: no es duplicado

### Verificacion en sesion (`isTopicInSession`)

Complementa la verificacion contra la DB. Usa las mismas funciones de normalizacion y overlap:

1. Comparacion exacta (normalizada)
2. Substring (normalizado)
3. Word overlap >= 0.50

### Cuando se detecta un duplicado

El pipeline emite un evento `detail` informando que el tema fue saltado:

```typescript
this.emit("detail", {
  step: "analyzing",
  sub: "duplicate",
  message: `Tema "${topic}" ya fue publicado (similitud: ${similarity}). Saltando.`,
  icon: "warning"
});
```

---

## 12. Como Ejecutar el Proyecto

### Requisitos del sistema

#### Dependencias de sistema

| Herramienta | Proposito | Instalacion (Windows) |
|-------------|-----------|----------------------|
| **Node.js** (>= 18) | Runtime del backend y build del frontend | `winget install OpenJS.NodeJS.LTS` |
| **ffmpeg** | Procesamiento y conversion de audio | `winget install Gyan.FFmpeg` |
| **yt-dlp** | Descarga de streams de YouTube/radio | `winget install yt-dlp.yt-dlp` |
| **PostgreSQL** | `DATABASE_URL` apunta a Neon o a una instancia accesible | — |

**Notas:**
- La transcripcion ya NO usa Whisper local ni Python: va por API — `ASSEMBLYAI_API_KEY` (con diarizacion) o `OPENAI_API_KEY` (whisper-1). Sin esas keys no hay transcripcion.
- `ffmpeg` y `yt-dlp` son auto-detectados desde `~/tools/` (configurable con `TOOLS_DIR`); en Docker van dentro de la imagen.
- yt-dlp usa `--js-runtimes node` para YouTube (el runtime Node del proyecto).

#### Verificar instalacion

```bash
node --version       # >= 18.x
ffmpeg -version      # cualquier version reciente (puede estar en ~/tools/)
yt-dlp --version     # cualquier version reciente (puede estar en ~/tools/)
```

### Instalacion

```bash
# Clonar el repositorio
git clone <url-del-repo>
cd periodistapp

# Instalar dependencias de Node
npm install

# Crear archivo de configuracion
cp .env.example .env
# Editar .env con tus API keys (ver seccion 9)

# Generar ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# Copiar el resultado al .env
```

### Desarrollo

```bash
# Iniciar backend + frontend en paralelo
npm run dev
```

Esto ejecuta:
- **Backend** (Express + Socket.IO) en `http://localhost:3001`
- **Frontend** (Vite dev server) en `http://localhost:5173`

Vite esta configurado para hacer **proxy automatico** de las rutas `/api/*` y `/socket.io` al backend en puerto 3001, asi que solo necesitas abrir `http://localhost:5173` en el navegador.

### Produccion

```bash
# 1. Compilar el frontend
npm run build:client

# 2. Iniciar el servidor
npm start
# El servidor sirve el frontend compilado desde dist/client/
# Abrir http://localhost:3001
```

En produccion, Express sirve:
- Los archivos estaticos del build de Vite desde `dist/client/`
- Los assets publicos desde `public/`
- Las imagenes generadas desde `output/`

### Estructura de directorios auto-creados

Al ejecutar por primera vez, el servidor crea automaticamente:

```
output/              # Imagenes generadas (placas/flyers) + servidas en /output
uploads/             # Archivos subidos temporalmente (multer)
```

La base de datos es PostgreSQL externa (`DATABASE_URL`) — ya no existe `data/credentials.db`. En el VPS el crudo de transmissions va a `STORAGE_ROOT` y el backup a `BACKUP_ROOT` (volumenes montados).

### Limpieza automatica al iniciar

Al arrancar, el servidor elimina los `.mp3` residuales de `output/` (restos de capturas de jobs anteriores). Ademas corre las migraciones `drizzle/` y arranca los schedulers/workers (§9 flags).

---

## 13. Encriptacion

PeriodistApp usa **AES-256-GCM** para encriptar todas las credenciales sensibles (tokens de Meta, Twitter, etc.) antes de guardarlas en la base de datos PostgreSQL (`credentials`).

### Algoritmo: AES-256-GCM

- **AES-256:** Advanced Encryption Standard con clave de 256 bits
- **GCM:** Galois/Counter Mode - proporciona tanto confidencialidad como autenticacion (AEAD)
- **Ventaja sobre CBC:** GCM incluye autenticacion integrada (AuthTag), lo que detecta cualquier manipulacion del ciphertext

### Derivacion de clave

```typescript
const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;     // 16 bytes = 128 bits
const AUTH_TAG_LENGTH = 16; // 16 bytes = 128 bits

function getEncryptionKey(): Buffer {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error("ENCRYPTION_KEY no configurada en .env");
  // SHA-256 del string del .env → siempre produce 32 bytes (256 bits)
  return crypto.createHash("sha256").update(key).digest();
}
```

La clave del `.env` puede ser cualquier string, pero se recomienda usar 64 caracteres hexadecimales (32 bytes). Independientemente del largo del input, SHA-256 siempre produce una clave de 32 bytes, que es exactamente lo que necesita AES-256.

### Proceso de encriptacion

```typescript
export function encrypt(plaintext: string): string {
  const key = getEncryptionKey();                    // 32 bytes (SHA-256 de ENCRYPTION_KEY)
  const iv = crypto.randomBytes(IV_LENGTH);          // 16 bytes aleatorios unicos
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex"); // 16 bytes de autenticacion

  // Formato: iv:authTag:ciphertext (todo en hexadecimal)
  return `${iv.toString("hex")}:${authTag}:${encrypted}`;
}
```

**Cada encriptacion genera un IV unico aleatorio**, lo que significa que encriptar el mismo texto dos veces produce resultados diferentes. Esto es fundamental para la seguridad.

### Proceso de desencriptacion

```typescript
export function decrypt(encryptedValue: string): string {
  const key = getEncryptionKey();
  const parts = encryptedValue.split(":");      // [iv, authTag, ciphertext]

  if (parts.length !== 3) throw new Error("Formato invalido");

  const iv = Buffer.from(parts[0], "hex");       // Recuperar IV
  const authTag = Buffer.from(parts[1], "hex");   // Recuperar AuthTag
  const encrypted = parts[2];                      // Ciphertext en hex

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);                    // Verificar autenticidad

  let decrypted = decipher.update(encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");             // Si authTag no coincide, lanza error

  return decrypted;
}
```

### Formato de almacenamiento

```
iv:authTag:ciphertext
│    │        │
│    │        └── Datos encriptados (hex, largo variable)
│    └── Tag de autenticacion (32 caracteres hex = 16 bytes)
└── Vector de inicializacion (32 caracteres hex = 16 bytes)
```

**Ejemplo real:**
```
a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6:f0e1d2c3b4a59687f0e1d2c3b4a59687:7890abcdef1234567890abcdef
```

### Seguridad importante

- **Si se pierde la `ENCRYPTION_KEY`, TODAS las credenciales almacenadas son irrecuperables.** No hay forma de desencriptar sin la clave original.
- **Nunca versionar** el archivo `.env` con la `ENCRYPTION_KEY`.
- **Hacer backup** de la `ENCRYPTION_KEY` en un lugar seguro (gestor de passwords, etc.).
- **Si se cambia la `ENCRYPTION_KEY`**, todas las credenciales existentes se vuelven ilegibles. Se deben reconectar todos los servicios (Meta, etc.).
- El **AuthTag** protege contra manipulacion: si alguien modifica el ciphertext en la DB, la desencriptacion falla con error en lugar de producir datos corruptos.

---

## 14. Changelog - Fixes y mejoras aplicados

### Problemas encontrados en testing y sus soluciones

| Problema | Causa raíz | Solución |
|----------|-----------|----------|
| `python` no reconocido en Windows | Windows usa `py` como launcher, no `python` | Auto-detección: prueba `py --version`, fallback a `python` |
| ffmpeg/yt-dlp no encontrados | No estaban en el PATH del sistema | Auto-búsqueda en `~/tools/` antes de buscar en PATH |
| Whisper no encontraba ffmpeg | Whisper usa ffmpeg internamente via subprocess | Se inyecta `TOOLS_DIR` en el PATH del subproceso de Python |
| yt-dlp error "No JS runtime" | yt-dlp 2026 necesita un JS runtime para YouTube | Se agrega `--js-runtimes node` al comando de yt-dlp |
| yt-dlp error "bestaudio not available" | Formato `bestaudio` no disponible sin JS runtime completo | Cambio a `-f "ba/b"` (best audio con fallback) + descarga directa sin pipe |
| Imágenes generadas no encontradas (ENOENT) | Rutas de output relativas a `src/server/` en vez de la raíz del proyecto | Todas las rutas ahora usan `PROJECT_ROOT = path.resolve(__dirname, "..", "..", "..")` |
| Base de datos creada en `src/server/data/` | Misma causa que lo anterior | `DB_PATH` ahora usa `PROJECT_ROOT/data/` |
| Gemini 2.0 Flash deprecado | Google deprecó el modelo | Actualizado a `gemini-2.5-flash` |
| Pipeline se detenía durante análisis | `analyzeAndPublish()` bloqueaba el loop de captura | Cambiado a fire-and-forget con `.catch()`, re-análisis automático al terminar |
| Componentes React huérfanos | 9 archivos en `components/` no se usaban (todo estaba inline en App.tsx) | Eliminados los 9 archivos huérfanos |
| `publish_warnings` no se manejaba en UI | Faltaba el case en el switch de eventos | Agregado handler que muestra warnings en activity cards |
| Meta OAuth usaba ruta inexistente | `window.open('/api/meta/auth')` no existía como endpoint | Implementado flujo completo con FB SDK: FB.init() + FB.login() popup |
| Double response en stop-capture | Tanto `close` como `error` events podían enviar respuesta | Flag `responseSent` para evitar enviar dos respuestas |
| Prompts hardcodeados para Formosa | System prompts mencionaban "Radio Uno Formosa" exclusivamente | Todos los prompts usan `PLATFORM_NAME` env var, agnósticos |
| Modelo de imágenes desactualizado | Usaba `imagen-4.0-generate-001` (no existe) y luego `gemini-2.0-flash-exp` | Actualizado a `gemini-3.1-flash-image-preview` (Nano Banana 2) |
| Solo buscaba fotos de personas | `searchPersonImage` limitado a rostros | Renombrado a `searchReferenceImage`: busca personas, logos, eventos, lugares |
| Sin rate limiting | APIs podían recibir spam de requests | Token bucket por servicio: DeepSeek (10/min), Gemini (15/min), Meta (5/min), Twitter (3/min), etc. |
| Sin detección de duplicados | Mismo tema podía publicarse dos veces | Verificación doble: sesión (in-memory) + DB (últimas 24h) con word overlap >= 50% |
| Sin graceful shutdown | Procesos quedaban colgados al cerrar | Handler SIGTERM/SIGINT que detiene pipeline, mata procesos y cierra servidor |
| package.json incompleto | Faltaban dependencias (axios, canvas, sharp, cheerio, etc.) | Agregadas todas las dependencias reales del proyecto |
| Twitter crasheaba sin credenciales | Se creaba el client aunque no hubiera API keys | Guard: solo crea client si las 4 credenciales existen |
| canvas nativo no compilaba en Windows | El paquete `canvas` requiere compilación C++ | Reemplazado por `@napi-rs/canvas` (precompilado, sin dependencias nativas) |
| Twitch/Kick/FB Live no capturaban audio | FFmpeg no puede abrir URLs de plataformas de streaming directamente | Detectar Twitch, Kick, FB Live, Dailymotion, Vimeo como tipo "youtube" → usar yt-dlp |
| URLs genéricas fallaban | ffmpeg no podía abrir todas las URLs | Fallback inteligente: intenta yt-dlp primero, si falla usa ffmpeg directo |
| Caracteres Unicode escapados en UI | App.tsx tenía `\u00f3` en vez de `ó` | Reemplazados todos los escapes Unicode por caracteres reales |
| Layout angosto (900px) | Todo centrado en columna estrecha | Expandido a 1400px, pipeline en 2 columnas, historial en grilla |
| Activity feed crecía infinitamente | Cada sub-paso se mostraba siempre | Cards colapsables: muestra últimos 3 sub-pasos, expandible |
| Placas no se podían ver en grande | No había preview de la imagen generada | Lightbox fullscreen al hacer click en cualquier imagen de placa |
| Notas publicadas sin detalle | Solo mostraba título y fecha | Modal con imagen completa + texto íntegro al hacer click |
| Historial sin preview | Cards de publicaciones eran solo texto | Cards clickeables que abren modal con placa + nota completa |
| Gemini 2.0 Flash deprecado | Modelo eliminado por Google | Actualizado a Gemini 2.5 Flash para texto |
| Modelo de imágenes no era el último | Usaba modelos viejos | Actualizado a Nano Banana 2 (gemini-3.1-flash-image-preview) con image+prompt |

---

## 15. Sistema de Agentes Custom

> **Post-F4.3:** el modelo de "nodos en un grafo de pipeline" fue reemplazado por **hooks**. El visual editor (`/editor`, `pipeline_configs`, `/api/pipeline-config*`) nunca se implementó — se retiró la spec junto con las rutas. Lo que existe hoy: agentes custom enganchados a 3 puntos fijos del pipeline unificado, vía `agentHookService`.

### Qué es un agente

Un agente custom es una llamada a la API de IA con un system prompt definido por el usuario. Se engancha a un hook del pipeline (`after_step` en `custom_agents`) y procesa el payload de esa etapa.

### Hooks disponibles (`agentHookService`)

| Hook (`after_step`) | Cuándo corre | Payload típico |
|---------------------|--------------|----------------|
| `post_analysis` | Después del `analysisEngineService`, antes de persistir momentos/insights | `{moments, quotes, insights, segments}` |
| `post_note` | Después de `noteFactoryService` | `{title, content, transmissionId}` |
| `pre_publish` | En `POST /api/review/:id/approve` (y en batch approve), antes de encolar `publish_jobs` | `{publication, variants}` |

Los nombres legacy de nodos (ej. `generate_news`, `analyze`) se resuelven via **aliases** a estos hooks al leer `custom_agents.after_step`. Cada ejecución queda logueada en `agent_executions`.

### Flujo de ejecución

```
Etapa del pipeline (ej: nota generada)
    ↓ payload
[Agente Custom: SEO Optimizer]
    ↓ chatCompletion({ systemPrompt, userPrompt: payload })
    ↓ output transformado / efectos
Siguiente etapa del pipeline
```

### Templates predefinidos

`GET /api/agents/templates` expone los templates (Fact Checker, Sentiment Analyzer, SEO Optimizer, Translator, Source Verifier, Headline A/B, Content Enricher, Image Prompt Enhancer) — cada uno con hook default, system prompt y tools sugeridos.

### Cómo se crea un agente

Tab **"Agentes"** en `SettingsPage` o `POST /api/agents`: con template (auto-posiciona el hook + prompt prellenado) o manual (elegir `after_step` + system prompt + tools/temperatura). CRUD completo en `/api/agents`.

### Persistencia

- `custom_agents`: id, name, description, system_prompt, after_step (hook), position, is_enabled, ai_provider, temperature, max_tokens, tools (JSON), template_id, tenant_id, timestamps.
- `agent_executions`: log de cada corrida.
- Los agentes pueden habilitarse/deshabilitarse sin eliminarlos.

---

## 16. Plataformas de Streaming y Fuentes Soportadas

### Detección automática de tipo de fuente

| Plataforma | Detección | Método de captura |
|-----------|-----------|-------------------|
| **YouTube** | `youtube.com`, `youtu.be` | yt-dlp + `--js-runtimes node` |
| **Twitch** | `twitch.tv` | yt-dlp |
| **Kick** | `kick.com` | yt-dlp |
| **Facebook Live** | `facebook.com/live` | yt-dlp |
| **Dailymotion** | `dailymotion.com` | yt-dlp |
| **Vimeo** | `vimeo.com` | yt-dlp |
| **Radio streams** | `.m3u8`, `.mp3`, `.aac`, `shoutcast`, `icecast` | ffmpeg directo |
| **URLs genéricas** | Todo lo demás | yt-dlp primero, fallback a ffmpeg |

### Flujo de captura para YouTube/Twitch/Kick

```
URL → yt-dlp (--js-runtimes node, -f "ba/b", --download-sections, -x --audio-format mp3)
    → archivo MP3 en output/
    → transcripcion por API: AssemblyAI (diarizacion) → whisper-1 fallback
```

### Flujo de captura para radio/streams directos

```
URL → ffmpeg (-i url -t duration -c:a libmp3lame)
    → archivo MP3 en output/
    → transcripcion por API: AssemblyAI (diarizacion) → whisper-1 fallback
```

### Flujo para URLs genéricas (fallback inteligente)

```
URL → intenta yt-dlp primero
    → si falla → intenta ffmpeg directo
    → si ambos fallan → error con exponential backoff
```

### Fuentes no-stream del pipeline unificado

- **VOD** (`POST /api/transmissions/vod-upload`): archivo subido (multer) o `vodUrl` descargada → `vodUploadService` probe ffmpeg → `STORAGE_ROOT` → misma cadena de analisis.
- **Articulo web** (`POST /api/transmissions/article`): scrape con SSRF guard → segmento virtual → analisis en-request.

---

## Apendice: Glosario

| Termino | Significado |
|---------|-------------|
| **Placa / Flyer** | Imagen de 1080x1080 px con titulo superpuesto, usada para publicar en redes sociales |
| **Chunk** | Segmento de audio capturado por el recorder (duracion configurable) |
| **Transmission** | Una corrida del pipeline unificado (live, vod, article, scheduled) registrada en `transmissions` |
| **Pipeline unificado** | El flujo comun post-F4: ingesta → segmentos → analisis → nota → imagen → variantes → review → publish |
| **AutoPipeline** | Motor legacy (`pipelineService.ts`) que ejecutaba scheduled jobs — RETIRADO en PJ-03 |
| **Momento** | `transmission_moments`: unidad detectada por el analysis engine |
| **Ledger de assets** | Tabla `assets`: cada asset editorial con kind + lifecycle + review |
| **Hook de agente** | Punto del pipeline (`post_analysis`/`post_note`/`pre_publish`) donde corre un agente custom |
| **Overlay** | Capa de texto superpuesta sobre la imagen de fondo de la placa |
| **Token Bucket** | Algoritmo de rate limiting basado en tokens que se consumen y recargan |
| **AEAD** | Authenticated Encryption with Associated Data - encriptacion que verifica integridad |
| **Long-lived token** | Token de Meta con duracion de 60 dias (vs. short-lived de 1-2 horas) |
| **Grounded Search** | Busqueda web de Gemini que incluye fuentes verificables en la respuesta |
