# Deploy en VPS — PeriodistApp (estado real, 2026-11-22)

Documentación del despliegue **efectivo** en el VPS de producción/pruebas.
Las guías `DEPLOY_MANUAL.md` (PM2+Nginx) y `DEPLOYMENT_GUIDE.md` (EasyPanel)
son genéricas y NO describen esta instalación.

> **Post-F4** (épica "unificación del pipeline editorial"): el código del
> VPS corre UN solo pipeline — `transmissions` → análisis → nota →
> imagen/variantes → review → publish. El pipeline legacy fue retirado
> (−5291 líneas: rutas `/api/pipeline|meta|history|capture|generate|
> imageEdit|pipelineConfig/*`, `App.tsx` monolito, `PipelineView`,
> editor de nodos, `usePipelineState`, `components/ai`). Ver
> [Arquitectura](#arquitectura) y `docs/ARCHITECTURE.md`.

## Estado actual: MODO TEST en producción

El VPS corre PeriodistApp como entorno de **pruebas con URL pública real**.
Decisiones tomadas para esta etapa (pendientes de revisar antes de uso comercial):

| Decisión | Estado | Cuándo revisarla |
|---|---|---|
| Dominio `sslip.io` (sin dominio propio) | Temporal | Al comprar dominio propio |
| Base Neon dedicada `periodistapp` en el proyecto Neon de dev | Temporal | Migrar a proyecto Neon de producción o Postgres propio |
| `EMAIL_VERIFICATION_REQUIRED=false` (registro auto-verificado, login sin chequeo de email) | Temporal — NO hay sistema de mailing real | Al implementar envío de mails para uso comercial |
| Sin backups automáticos de la DB | Pendiente | Antes de datos reales de clientes |

## Infraestructura

- **VPS**: Hostinger KVM 2 — 2 vCPU, 8 GB RAM, 100 GB disco (~80% usado al 2026-11-21, revisar)
- **OS**: Ubuntu 26.04 LTS — SSH solo por clave (`ssh vps` → `root@189.24.2.143`)
- **Firewall**: ufw solo 22/80/443; fail2ban activo
- **Edge**: Caddy 2 (contenedor `app-caddy-1` del stack dentalogic) es el único dueño de 80/443 y termina TLS automático (Let's Encrypt)

## URL pública

```
https://periodistapp.189.24.2.143.sslip.io
```

`sslip.io` resuelve cualquier subdominio a la IP embebida — dominio gratis y
válido para HTTPS. Funciona mientras la IP del VPS no cambie.

## Arquitectura

```
Internet → Caddy (:443, TLS) → periodistapp-web:3001 → Express + Socket.IO
                                              ├─ sirve frontend React (dist/client)
                                              ├─ API /api/*
                                              ├─ pipeline unificado + schedulers
                                              └─ workers background
DB: Neon PostgreSQL (externa, por WebSocket) — NO hay Postgres en el VPS
Volúmenes Docker: periodistapp_web-uploads, periodistapp_web-output
```

Un solo contenedor `periodistapp-web` (el server Express sirve el frontend
estático y corre los workers). Compose project `periodistapp`, separado del
stack `app` de dentalogic — comparten solo la capa de edge (Caddy).

### Pipeline unificado (post-F4)

Toda ingesta converge al mismo pipeline — no hay pipeline paralelo:

| Etapa | Qué corre | Servicio |
|---|---|---|
| Ingesta | Stream live (YouTube/Twitch/Kick/radio), VOD upload o URL de artículo web | `streamRecorderService`, `vodUploadService`, `articleIngestService` (SSRF guard `publicUrl`) |
| Chat en vivo | Comentarios del live ponderan el análisis; detector de spikes | `chatIngestionService` (YouTube innertube / Twitch IRC anónimo), `chatSpikeService` |
| Segmentos | Texto real o segmento virtual (~15 ms/char, párrafos ≤2000 chars en article) | `transmissionSegmentsService`, `processTextSegment` |
| Análisis | Ventanas → utterances/segments/moments/quotes + insights | `analysisEngineService`, `liveAnalysisRunner` |
| Nota | Un solo generador con presets de tono/estructura | `noteFactoryService` |
| Imagen | person → asset → web → IA → placeholder | `imageSourceResolver` + `articleImageService` + `imageModelService` (gemini/grok/gpt-image) |
| Variantes | Multiplicador post-nota por red | `contentMultiplierService` |
| Publish | Review humana → approve → canales | `review.ts` → `enqueueForApproval` (jobs Zernio) + `publishToChannels` (legacy directo) |

### Agentes custom (F4.3)

Los agentes del tenant corren en **hook points** del pipeline (columna
`custom_agents.after_step`): `post_analysis` (dentro de
`analyzeAndPersistWindow`), `post_note` (en `generateNote`, sobre el
borrador) y `pre_publish` (en `POST /api/review/:id/approve` y en el
batch, ANTES de encolar jobs). Filas legacy con `after_step` de nodo
viejo se resuelven por alias. CRUD en `GET/POST/PUT/DELETE /api/agents`
y tab **Agentes** en Settings.

### Qué quedó del legacy

- `pipelineService.ts` (`AutoPipeline`) **sobrevive sólo como runtime de
  scheduled jobs**: `jobSchedulerService` lo instancia para los jobs de
  `/api/jobs` (ScheduledJobsPage). No hay rutas `/api/pipeline/*` ni UI.
- `publishService.ts` (`publishToChannels`) sigue siendo el canal
  **legacy** de publicación (Drive → webhook → Twitter → Meta) cuando
  `publishChannelService` decide `legacy`/`hybrid`, o con `forceLegacy`.
- `settings/webhooks` quedó sólo con `webhook_pipeline` (las otras tres
  keys murieron con `/api/sendWebhook*`).

### Schedulers y workers (single process, todos default ON)

- `transmissionScheduler` — agenda (`scheduled_transmissions`), purga de
  retención del crudo y backup de assets (jobs diarios, ver env).
- `clipRenderWorker`, `publishWorker`, `jobQueueWorker` — colas de clips,
  publish_jobs (Zernio) y job_queue genérica (`*_ENABLED=0` los apaga).
- `jobScheduler` — scheduled jobs legacy (AutoPipeline, ver arriba).
- `initDossierScheduler` — dossiers de invitados.

## Deploy (metodología bare-repo + hook)

Igual que dentalogic:

- Bare repo en el VPS: `/opt/periodistapp/repo.git`
- Worktree: `/opt/periodistapp/app`
- Hook `post-receive`: en push a `main` hace checkout y
  `docker compose --env-file deploy/.env up -d --build`
- Remote local `vps` → `vps:/opt/periodistapp/repo.git`

**Deploy de una nueva versión** (desde el worktree local):

```bash
cd C:\Users\Asus\orca\workspaces\periodistapp\kelp
git push vps kelp:main
```

El hook buildea la imagen (`periodistapp-web`) y recrea el contenedor.
Tarda varios minutos (npm ci + vite build + tsc).

## Variables de entorno

Viven en `/opt/periodistapp/app/deploy/.env` (chmod 600, gitignored, fuera
de git). Plantilla documentada en `deploy/env.vps.example` (actualizada
post-F4 con todas las vars nuevas — ver sección siguiente).

Críticas:

- `DATABASE_URL` — Neon `periodistapp` (NO la `neondb` de dev)
- `JWT_SECRET`, `ENCRYPTION_KEY` — secretos propios del deploy
- `SYSTEM_TENANT_ID` — UUID del tenant principal; los paths legacy
  (`getSetting` sin tenant, p.ej. el lookup de `webhook_pipeline` en
  cada approve) lanzan sin ella
- `FRONTEND_URL` / `ALLOWED_ORIGINS` — la URL sslip
- `EMAIL_VERIFICATION_REQUIRED=false` — modo test (ver tabla arriba)
- API keys de providers IA (deepseek/gemini/openai/xai), AssemblyAI, etc.

## Checklist: env vars que faltan en el VPS (post-F4)

El `.env` de prod ya tiene `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`,
`OPENAI_API_KEY`, `XAI_API_KEY`, `GOOGLE_SEARCH_API_KEY`/`CX`. Comparando
contra lo que el código nuevo requiere (`deploy/env.vps.example`):

**Para agregar (features nuevas degradan sin ellas, pero se pierde
funcionalidad):**

| Var | Para qué | Si falta |
|---|---|---|
| `YOUTUBE_API_KEY` | Fallback del chat ingester cuando YouTube bloquea la IP del VPS (innertube es el path primario, sin key) | El live chat funciona igual hasta que YouTube rate-limitée/consent-bloquee la IP — ahí la transmisión sigue SIN chat |
| `ZERNIO_API_KEY` | Canal moderno de publicación vía `/api/social-connections` + `publish_jobs` | `/api/social-connections` responde "no configurado"; approve cae al canal legacy (`publishToChannels`) |
| `ZERNIO_STATE_SECRET` | Firma del state OAuth de Zernio | Default `JWT_SECRET` — OK, pero conviene separarlo |
| `STORAGE_ROOT` / `BACKUP_ROOT` | Apuntar crudos y backups de assets a volúmenes montados | Van dentro del contenedor (`data/raw`, `data/backup`) → **se pierden en cada redeploy** |
| `TWITCH_OAUTH_TOKEN` / `TWITCH_NICK` | Upgrade de fiabilidad del chat Twitch | Default IRC anónimo (`justinfan`) — funciona, más frágil ante bans |
| `TWITTER_CLIENT_ID` | Flujo "Conectar Twitter" OAuth 2.0 en `/connections` | El botón de conexión no funciona (la publicación legacy usa `TWITTER_APP_*`) |
| `TWITTER_API_KEY` / `TWITTER_API_SECRET` | Detección del canal directo Twitter en `publishChannelService` | Canal Twitter no se detecta como "directo" (vía Zernio o legacy) |
| `MP_ACCESS_TOKEN` | MercadoPago como provider de billing | Stripe es el único provider activo |

**NO agregar (planned, sin implementación):** `FLUX_*`, `IDEOGRAM_*`,
`RECRAFT_*` — los providers de imagen quedaron planned en F3.2; promoverlos
a `IMAGE_MODEL_REGISTRY` antes de sumar las keys.

**Ya cubiertas por defaults (no tocar):** `CHAT_INGESTION_ENABLED` (ON),
`TWITCH_CHAT_ANONYMOUS` (ON), `RETENTION_PURGE_*` / `BACKUP_SYNC_*` (ON,
24 h), `RENDER/PUBLISH/JOB_QUEUE_WORKER_ENABLED` (ON — sólo `=0` para un
proceso API-only).

## Base de datos

- Proyecto Neon de dev, **database separada `periodistapp`** (creada
  2026-11-21). La `neondb` de dev NO se usa: estaba desactualizada
  (30/58 tablas) y es compartida con experimentos.
- Extensión `vector` (pgvector) instalada manualmente — la migración
  squashed del Dockerfile no la creaba; las migraciones curadas de
  `drizzle/` sí (`0006`).
- Migraciones Drizzle corren solas al boot del container. La imagen
  shippea `drizzle/` curado (fix `c499484`): el Dockerfile NO debe
  regenerar migraciones sin copiar `drizzle/` primero.
- Tracking: `drizzle.__drizzle_migrations` (schema `drizzle`). OJO: el
  fallback `markExistingMigrationsAsApplied` del código escribe en
  `public."__drizzle_migrations"` — esquema distinto, no usar para
  verificar estado.

## Edge / Caddy (PUNTO DÉBIL CONOCIDO)

- Caddy importa `/etc/caddy/sites/*.caddy` (montado desde
  `/opt/edge/sites/` en el host). La ruta de periodistapp es
  `/opt/edge/sites/periodistapp.caddy` → `reverse_proxy periodistapp-web:3001`.
- **El mecanismo `import` + el volumen `/opt/edge/sites` fueron aplicados
  por un deploy del stack dentalogic** (commit que ya estaba en su bare
  repo del VPS). El repo LOCAL de dentalogic no tiene ese commit.
- **Riesgo**: si alguien pushea `main` de dentalogic sin ese cambio, el
  próximo deploy de dentalogic puede eliminar el import/mount y periodistapp
  pierde su ruta pública (las apps siguen vivas internamente).
- Pendiente: volver el edge independiente de dentalogic (Caddy propio o
  config versionada fuera de su repo).

## Verificación

```bash
# Health (DB + migraciones + providers IA)
curl -s https://periodistapp.189.24.2.143.sslip.io/api/health

# Estado de contenedores
ssh vps "docker ps --format '{{.Names}} {{.Status}}'"

# Logs
ssh vps "docker logs periodistapp-web --tail 100 -f"

# SSH
ssh -o BatchMode=yes vps true
```

`/api/health` debe devolver `status: "ok"` con
`migrations: { status: "up", applied: N, expected: N }` (N = cantidad de
migraciones curadas en `drizzle/` — crece con cada épica).

## Smoke E2E post-deploy

Después de cada deploy, correr el camino feliz del pipeline unificado
documentado en **[docs/smoke-e2e.md](docs/smoke-e2e.md)**: ingesta
(article URL o VOD) → análisis → nota → variantes → imagen/assets →
review → approve → publish, con las queries SQL para verificar cada
etapa en la DB (`transmissions`, `transcript_segments`, `publications`,
`assets`, `ai_usage_events`, `publish_jobs`).

## Notas operativas

- El Dockerfile usa `npm ci --ignore-scripts` (el postinstall de remotion
  rompe el build sin `remotion/` en contexto) y copia `fonts/` al runtime.
- Disco VPS al ~80%: antes de sumar stacks, limpiar imágenes viejas
  (`docker image prune`) revisando qué no borrar (volúmenes de datos).
- `deploy/.env` NUNCA se commitea. Ante la duda, regenerar secretos.
