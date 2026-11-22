# Smoke E2E — pipeline unificado (post-F4)

Camino feliz verificable del pipeline post-F4, pensado para correr **después
de cada deploy** (VPS) o en local. Cubre: ingesta → análisis → nota →
variantes → imagen/assets → review → approve → publish.

> Todo endpoint pide JWT salvo `/api/health`. Para el smoke por curl,
> obtener el token con `POST /api/auth/login`
> (`{email, password}` → `token`) y usar `Authorization: Bearer $TOKEN`.
> Todas las llamadas requieren suscripción activa del tenant donde aplique.

```bash
BASE=https://periodistapp.189.24.2.143.sslip.io   # o http://localhost:3001
TOKEN=<jwt de login>
```

## 0. Pre-check (sin auth, <1 min)

```bash
curl -s $BASE/api/health
```

Esperado: `status:"ok"`, `migrations:{status:"up", applied:N, expected:N}`
y providers IA configurados reportados sin exponer secretos.

## 1. Ingesta — elegir UN camino

### 1a. Artículo web (el más rápido — síncrono, sin media)

```bash
curl -s -X POST $BASE/api/transmissions/article \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url": "https://<medio-real>/nota-real", "name": "smoke F4"}'
```

Esperado `201`: `transmission` con `source:"article"`, `status:"done"`
(el scrape + análisis corren DENTRO de la request) + `analysis` con
`utterancesInserted/segmentsWritten/momentsWritten/quotesWritten`.

Requisitos: scraper sin key (SSRF guard `publicUrl` rechaza IPs
privadas) + un provider de texto (`GEMINI_API_KEY` o `DEEPSEEK_API_KEY`).

### 1b. VOD upload (video local o URL descargable)

```bash
curl -s -X POST $BASE/api/transmissions/vod-upload \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@/path/video.mp4" -F "name=smoke F4"
# o con JSON: -d '{"vodUrl": "https://..."}' en vez del -F
```

Esperado `201` con la transmisión; el procesamiento (transcripción →
segmentos → análisis) sigue en background — chequear status hasta `done`.

Requisitos: `ASSEMBLYAI_API_KEY` (diarización) u `OPENAI_API_KEY`
(whisper-1); `ffprobe` en el contenedor (viene en la imagen).

### 1c. Live stream (camino completo con chat — tarda minutos)

```bash
curl -s -X POST $BASE/api/transmissions/start-live \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"streamUrl": "https://www.youtube.com/watch?v=<live>", "durationMinutes": 5}'
```

o desde la UI: **Agenda** (`/agenda`) → entrada programada → botón start
(`POST /api/transmissions/scheduled/:id/start`). Seguirlo en
**Sala en vivo** (`/en-vivo/:transmissionId`): transcript en tiempo real,
panel de chat (`live_chat`), indicador de spike (`live_chat_spike`) y
marks. Cerrar con `POST /api/live/transmissions/:id/stop` o el botón de
la sala.

Requisitos: `yt-dlp`+`ffmpeg` (en la imagen), transcripción igual que 1b.
Chat: sin credenciales (innertube de YouTube / IRC anónimo de Twitch);
`YOUTUBE_API_KEY` es sólo fallback si la IP sale bloqueada.

## 2. Verificar el análisis en DB

```sql
-- la corrida y su estado final
SELECT id, source, status, created_at FROM transmissions
  WHERE tenant_id = :tid ORDER BY created_at DESC LIMIT 3;

-- texto segmentado (VOD/live: transcript_segments; article: segmento virtual)
SELECT count(*) FROM transcript_segments WHERE transmission_id = :tid;

-- análisis: momentos/quotes/segmentos detectados
SELECT count(*) FROM transmission_moments  WHERE transmission_id = :tid;
SELECT count(*) FROM transmission_segments WHERE transmission_id = :tid;

-- chat (sólo camino live)
SELECT count(*), platform FROM live_chat_messages
  WHERE transmission_id = :tid GROUP BY platform;

-- uso de IA de esta corrida (costo/modelo/etapa auditables)
SELECT event_type, provider, model FROM ai_usage_events
  WHERE tenant_id = :tid ORDER BY created_at DESC LIMIT 20;
```

## 3. Nota + variantes + imagen

La nota del pipeline llega a `publications` (`source:'pipeline'` o
`'scheduled'`, `status='pending_review'`). También se puede generar una
nota manual por rubro: `POST /api/transmissions/:id/notes`.

```bash
# bandeja de revisión (UI: /review)
curl -s $BASE/api/review -H "Authorization: Bearer $TOKEN"

# variantes por red del multiplicador (UI: tabs por red en /review)
curl -s $BASE/api/review/:pubId/variants -H "Authorization: Bearer $TOKEN"
# generar/regenerar: POST /api/review/:pubId/generate-variants | /regenerate-variant
# alternativa directa:  POST /api/publications/:pubId/variants
```

```sql
SELECT id, title, status, source, image_url,
       jsonb_object_keys(coalesce(content_variants,'{}'::jsonb)) AS variant
  FROM publications WHERE tenant_id = :tid ORDER BY created_at DESC LIMIT 5;

-- trazabilidad en el ledger editorial: la nota y su imagen elegida
SELECT id, kind, status, source_table FROM assets
  WHERE tenant_id = :tid ORDER BY created_at DESC LIMIT 10;
```

La imagen resolvió por la cadena `person → asset → web → IA →
placeholder` (`imageSourceResolver`). Qué etapa ganó depende de las
creds: `GOOGLE_SEARCH_API_KEY`/`CX` habilitan la etapa web; las keys
`GEMINI`/`XAI`/`OPENAI` la etapa IA (providers gemini/grok/gpt-image);
sin ninguna, cae a placeholder.

Assets manuales (UI: **Assets Inbox** `/assets`):

```bash
curl -s -X POST $BASE/api/assets/upload-image -H "Authorization: Bearer $TOKEN" -F "image=@img.jpg"
curl -s -X POST $BASE/api/assets/:assetId/regenerate-image -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/assets/:assetId/choose-image \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"publicationId": ":pubId"}'
```

## 4. Approve → publish

```bash
curl -s -X POST $BASE/api/review/:pubId/approve -H "Authorization: Bearer $TOKEN"
# batch: POST /api/review/batch {"ids":[...],"action":"approve"}
```

El approve corre los agentes `pre_publish` del tenant y después decide
el canal por `publishChannelService`:

| Modo | Qué pasa | Estado final |
|---|---|---|
| Sin Zernio / `forceLegacy` | `publishToChannels` directo: Drive → webhook → Twitter → Meta | `published` al responder |
| Zernio | Encola `publish_jobs`; `publishWorker` despacha | `approved` → `published` cuando cierran los jobs |
| Zernio sin canal resuelto | Queda aprobada, `skipped` informa plataformas sin canal | `approved` |

```bash
# cola de publicación (UI: /publish)
curl -s $BASE/api/publish-jobs -H "Authorization: Bearer $TOKEN"
```

```sql
SELECT status, publish_results FROM publications WHERE id = :pubId;
SELECT id, status, platform, attempts FROM publish_jobs
  WHERE publication_id = :pubId ORDER BY created_at;
```

Esperado en el camino feliz sin canales configurados: `publish:"legacy"`,
`status:'published'` y `publish_results.errors` vacío o con sólo errores
de canales opcionales no configurados (Drive/Twitter/Meta degradan sin
romper el approve).

## 5. Agentes custom (opcional — verificar hooks F4.3)

Si el tenant tiene agentes habilitados (Settings → **Agentes**, CRUD en
`/api/agents`), verificar que corrieron en su hook:

- `post_analysis` → extras concatenados al `AnalysisResult` antes de persistir.
- `post_note` → patch `{title, content}` sobre el borrador de la nota.
- `pre_publish` → patch final antes de encolar jobs (corre también en
  `/api/review/batch`).

## Creds mínimas por camino

| Camino | Obligatorias | Opcionales (degradan) |
|---|---|---|
| 1a article | `GEMINI_API_KEY` o `DEEPSEEK_API_KEY` | — |
| 1b vod | idem + `ASSEMBLYAI_API_KEY` u `OPENAI_API_KEY` | — |
| 1c live | idem 1b | `YOUTUBE_API_KEY`, `TWITCH_OAUTH_*` |
| Imagen web/IA | — | `GOOGLE_SEARCH_*`, `GEMINI`/`XAI`/`OPENAI` |
| Publish | — | `ZERNIO_*`, `TWITTER_*`, `META_*`, `GOOGLE_*` (Drive), `WEBHOOK_URL_PIPELINE` |

## Si algo falla

- `500` en approve sin `SYSTEM_TENANT_ID` → el lookup de
  `webhook_pipeline` lo exige (ver `deploy/env.vps.example`).
- Transmisión `error` → `docker logs periodistapp-web --tail 200 -f`
  filtrando `[Transmissions]` / `[chat]` / `[Pipeline]`.
- Chat ausente en un live de YouTube → la IP del VPS pudo quedar
  bloqueada por innertube; setear `YOUTUBE_API_KEY` (fallback Data API).
- Publicación en `approved` que no pasa a `published` → revisar
  `publish_jobs` y logs del `publishWorker` (necesita `ZERNIO_API_KEY` +
  cuenta conectada en `/connections`).
