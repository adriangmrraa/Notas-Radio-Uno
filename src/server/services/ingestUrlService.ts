/**
 * ingestUrlService — "pegar link y procesar" (PD-08).
 *
 * Un solo endpoint conceptual para la UI: el usuario pega una URL y el
 * servicio decide el camino:
 *
 *   - Live de plataforma (youtube/twitch/kick) AL AIRE → `startLiveTransmission`
 *     (la corrida queda `waiting`, el scheduler la detecta y graba).
 *   - Video ya subido (YouTube VOD, Twitch VOD, archivo directo .mp4/.mkv…)
 *     → descarga con yt-dlp (plataformas) o fetch capado (URL directa) →
 *     `ingestVodUpload` → `processTransmission` en background (transcribe +
 *     analiza + momentos/citas → alimenta clips e imágenes).
 *
 * Reglas:
 *   - `article` nunca entra acá (tiene su propio endpoint de scraping).
 *   - Plataforma SIN live y SIN video específico (ej. URL de canal) ⇒ 400:
 *     `--no-playlist` no debe bajar "el mejor video del canal" por accidente.
 *   - La descarga yt-dlp es SINCRÓNICA en la request (decisión pilot: el
 *     usuario ve el progreso del botón; si cierra la pestaña el trabajo
 *     igual termina — Express no aborta el handler al desconectar).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'socket.io';

import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { transmissions } from '../db/schema/transmissions.js';
import { transcriptSegments } from '../db/schema/live.js';
import { detectStreamSource, isHttpUrl } from '../lib/streamSources.js';
import { findBinary } from '../lib/binaries.js';
import { ytdlpAuthArgs } from '../lib/ytdlpAuth.js';
import { AppError } from '../lib/errors.js';
import {
  startLiveTransmission,
  type StartLiveResult,
} from './startLiveService.js';
import {
  downloadVodToTemp,
  ingestVodUpload,
  type VodIngestResult,
} from './vodUploadService.js';
import { detectLiveStream, type LiveDetectionResult } from './liveDetectorService.js';
import { analysisEngineService } from './analysisEngineService.js';
import { clipGenerationService } from './clipGenerationService.js';
import { serializeTransmission, type TransmissionRow } from './transmissionService.js';

const execFileAsync = promisify(execFile);

const VOD_URL_TMP_DIR = path.join(os.tmpdir(), 'periodistapp-vod-url');
const VOD_URL_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB — mismo tope que vod-upload
const YTDLP_TIMEOUT_MS = 30 * 60_000; // 30 min — videos largos en VPS
const VIDEO_FILE_RE = /\.(mp4|mkv|webm|mov|avi|m4v|ts)(\?|#|$)/i;
const PLATFORM_KINDS = new Set(['youtube', 'twitch', 'kick']);

// ─── Tipos ──────────────────────────────────────────────────────────────────

export interface IngestUrlInput {
  tenantId: string;
  url: string;
  programId?: string | null;
  name?: string | null;
  durationMinutes?: number | null;
}

export interface IngestUrlResult {
  mode: 'live' | 'vod';
  transmission: TransmissionRow;
  /** URL final que quedó registrada (live: la resuelta por yt-dlp). */
  streamUrl?: string;
  /** Título que reportó yt-dlp al detectar (live o VOD). */
  title?: string | null;
}

export interface IngestUrlDeps {
  startLive?: (input: {
    tenantId: string;
    streamUrl: string;
    programId?: string | null;
    durationMinutes?: number | null;
  }) => Promise<StartLiveResult>;
  detectLive?: (url: string) => Promise<LiveDetectionResult>;
  downloadPlatform?: (url: string) => Promise<{
    filePath: string;
    bytes: number;
    fileName: string;
  }>;
  downloadDirect?: typeof downloadVodToTemp;
  ingestVod?: typeof ingestVodUpload;
  analyze?: (tenantId: string, transmissionId: string) => Promise<unknown>;
  findExistingLive?: (
    tenantId: string,
    url: string,
  ) => Promise<TransmissionRow | null>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** ¿La URL apunta a UN video específico (no a un canal/playlist)? */
function isSpecificVideoUrl(url: string): boolean {
  if (VIDEO_FILE_RE.test(url)) return true;
  return (
    /youtube\.com\/watch\?[^#]*\bv=/i.test(url) ||
    /youtu\.be\//i.test(url) ||
    /youtube\.com\/(shorts|live|embed)\//i.test(url) ||
    /twitch\.tv\/[^/]+\/videos?\//i.test(url) ||
    /kick\.com\/[^/]+\/video\//i.test(url)
  );
}

/**
 * Descarga un video de plataforma con yt-dlp a un temporal.
 * `--no-playlist` + `--max-filesize 4G` (mismo tope que vod-upload).
 * Devuelve la ruta del archivo final producido.
 */
async function downloadPlatformToTemp(
  url: string,
): Promise<{ filePath: string; bytes: number; fileName: string }> {
  const ytDlp = findBinary('yt-dlp');
  await fs.mkdir(VOD_URL_TMP_DIR, { recursive: true });
  const prefix = `vod-url-${randomUUID()}`;
  const outTemplate = path.join(VOD_URL_TMP_DIR, `${prefix}.%(ext)s`);

  try {
    await execFileAsync(
      ytDlp,
      [
        '-f', 'bv*+ba/b',
        '--merge-output-format', 'mp4',
        '--max-filesize', '4G',
        '--no-playlist',
        '--no-part',
        ...ytdlpAuthArgs(),
        '-o', outTemplate,
        url,
      ],
      { timeout: YTDLP_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(
      `yt-dlp no pudo descargar el video: ${msg.slice(-300)}`,
      502,
    );
  }

  // Puede quedar más de un archivo (video + thumbnail/serie) — el video es
  // el más pesado; stat real, no el largo del nombre.
  const candidates = await Promise.all(
    (await fs.readdir(VOD_URL_TMP_DIR))
      .filter((f) => f.startsWith(prefix))
      .map(async (f) => {
        const p = path.join(VOD_URL_TMP_DIR, f);
        try {
          return { p, size: (await fs.stat(p)).size };
        } catch {
          return null;
        }
      }),
  );
  const best = candidates
    .filter((c): c is { p: string; size: number } => c !== null)
    .sort((a, b) => b.size - a.size)[0];
  if (!best || best.size === 0) {
    throw new AppError('yt-dlp terminó pero no produjo archivo', 502);
  }
  return { filePath: best.p, bytes: best.size, fileName: path.basename(best.p) };
}

// ─── Análisis post-ingesta (VOD) ─────────────────────────────────────────────

let ioRef: Server | null = null;
let runtimeInitialized = false;

/** Registra el io para emitir progreso del análisis VOD (init en index.ts). */
export function initIngestUrlRuntime(io: Server): void {
  ioRef = io;
  if (runtimeInitialized) return;
  runtimeInitialized = true;
  // Housekeeping: temporales de descargas viejas (>24h) — cubre crashes.
  void sweepVodUrlTmp().catch(() => {});
  // Recovery: VODs que quedaron 'processing' por un restart a mitad de
  // análisis — se re-encolan sólo si nunca escribieron transcript (si no,
  // re-correr duplicaría segmentos; se marcan 'done' directamente).
  void resumeStuckVodAnalyses().catch((err) =>
    console.error('[IngestUrl] resume de VODs falló:', err),
  );
}

const VOD_URL_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

async function sweepVodUrlTmp(): Promise<void> {
  const entries = await fs.readdir(VOD_URL_TMP_DIR).catch(() => [] as string[]);
  const now = Date.now();
  await Promise.all(
    entries.map(async (f) => {
      const p = path.join(VOD_URL_TMP_DIR, f);
      try {
        const st = await fs.stat(p);
        if (now - st.mtimeMs > VOD_URL_TMP_MAX_AGE_MS) {
          await fs.rm(p, { force: true, recursive: true });
        }
      } catch { /* archivo ya inexistente */ }
    }),
  );
}

const OPEN_LIVE_STATUSES = ['waiting', 'live', 'processing'] as const;

/**
 * Dedupe: si ya hay una corrida abierta para la misma URL, devolverla en
 * vez de crear otra (doble click / re-pegar el mismo link).
 */
async function findOpenLiveByUrl(
  tenantId: string,
  url: string,
): Promise<TransmissionRow | null> {
  const rows = await db
    .select()
    .from(transmissions)
    .where(
      and(
        eq(transmissions.tenantId, tenantId),
        inArray(transmissions.status, [...OPEN_LIVE_STATUSES]),
        inArray(transmissions.streamUrl, [url]),
      ),
    )
    .limit(1);
  return (rows[0] as TransmissionRow | undefined) ?? null;
}

async function setVodStatus(
  tenantId: string,
  transmissionId: string,
  status: 'done' | 'error',
  errorMessage?: string,
): Promise<void> {
  await db
    .update(transmissions)
    .set({
      status,
      ...(errorMessage ? { errorMessage: errorMessage.slice(0, 500) } : {}),
      ...(status === 'done' ? { endedAt: new Date() } : {}),
    })
    .where(
      and(
        eq(transmissions.id, transmissionId),
        eq(transmissions.tenantId, tenantId),
        // No pisar estados que ya no sean 'processing' (cancelación manual,
        // reconcile del scheduler, etc.).
        eq(transmissions.status, 'processing'),
      ),
    );
}

/** Re-encola el análisis de VODs huérfanos tras un restart. Devuelve cuántos. */
export async function resumeStuckVodAnalyses(): Promise<number> {
  // Sólo el proceso que corre workers ('all' | 'worker') — en un split
  // api/worker el resume lo hace el worker, no la API.
  const role = process.env.PROCESS_ROLE ?? 'all';
  if (role === 'api') return 0;

  const stuck = await db
    .select({ id: transmissions.id, tenantId: transmissions.tenantId })
    .from(transmissions)
    .where(
      and(
        eq(transmissions.source, 'vod_upload'),
        eq(transmissions.status, 'processing'),
      ),
    )
    .limit(50);

  let resumed = 0;
  for (const tx of stuck) {
    try {
      // ¿Ya escribió algo? transcript_segments es lo primero que persiste
      // processRecordingSegment — si hay filas, un re-run duplicaría datos.
      const existing = await db
        .select({ id: transcriptSegments.id })
        .from(transcriptSegments)
        .where(eq(transcriptSegments.transmissionId, tx.id))
        .limit(1);
      if (existing.length > 0) {
        // Análisis parcialmente avanzado antes del crash — marcar done para
        // no dejar la corrida colgada en 'processing' para siempre.
        await setVodStatus(tx.tenantId, tx.id, 'done');
        continue;
      }
      resumed++;
      void analyzeVodTransmission(tx.tenantId, tx.id).catch(() => {});
    } catch (err) {
      console.error(`[IngestUrl] resume ${tx.id} falló:`, err);
    }
  }
  if (resumed > 0) {
    console.log(`[IngestUrl] ${resumed} análisis VOD re-encolados tras restart`);
  }
  return resumed;
}

function emitToTenantRooms(event: string, payload: unknown, tenantId: string, transmissionId: string): void {
  if (!ioRef) return;
  ioRef.to([`tenant:${tenantId}`, `transmission:${transmissionId}`]).emit(event, payload);
}

/**
 * Corre el pipeline de análisis sobre una transmisión VOD ya ingested
 * (transcribe segmentos → momentos/citas/temas → alimenta clips/imágenes).
 * Fire-and-forget por diseño: el upload ya respondió; los errores se loguean
 * y se emiten como `transmission:analysis:error` para la UI.
 */
export async function analyzeVodTransmission(
  tenantId: string,
  transmissionId: string,
): Promise<void> {
  try {
    const summary = (await analysisEngineService.processTransmission({
      tenantId,
      transmissionId,
    })) as { segmentsProcessed?: number; segmentsFailed?: number };
    // Cierra la corrida: sin esto quedaba 'processing' para siempre (y el
    // scheduler la contaba como slot activo hasta el próximo restart).
    await setVodStatus(tenantId, transmissionId, 'done').catch((err) =>
      console.error('[IngestUrl] no se pudo marcar done:', err),
    );
    // Momentos detectados → jobs 'cut' (la cadena cut→reframe→subtitles→
    // motion corre sola en el worker). Fire-and-forget: un fallo acá no
    // invalida el análisis ya hecho.
    const clipGen = await clipGenerationService
      .generateClipsFromMoments({ tenantId, transmissionId })
      .catch((err) => {
        console.error('[IngestUrl] generación de clips falló:', err);
        return null;
      });
    const [row] = await db
      .select()
      .from(transmissions)
      .where(eq(transmissions.id, transmissionId))
      .limit(1);
    if (row) {
      emitToTenantRooms(
        'transmission:updated',
        serializeTransmission(row as TransmissionRow),
        tenantId,
        transmissionId,
      );
    }
    emitToTenantRooms(
      'transmission:analysis:done',
      { transmissionId, summary, clipsEnqueued: clipGen?.enqueued ?? 0 },
      tenantId,
      transmissionId,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[IngestUrl] análisis VOD ${transmissionId} falló:`,
      message,
    );
    await setVodStatus(tenantId, transmissionId, 'error', message).catch(
      () => {},
    );
    emitToTenantRooms(
      'transmission:analysis:error',
      { transmissionId, error: message },
      tenantId,
      transmissionId,
    );
  }
}

// ─── Servicio ───────────────────────────────────────────────────────────────

/**
 * Decide y ejecuta la ingesta de una URL:
 *   live al aire → start-live | video → descarga + VOD ingest + análisis bg.
 */
export async function ingestFromUrl(
  input: IngestUrlInput,
  deps: IngestUrlDeps = {},
): Promise<IngestUrlResult> {
  const url = (input.url ?? '').trim();
  const source = detectStreamSource(url);

  if (!isHttpUrl(url)) {
    throw new AppError('url tiene que ser una URL http/https', 400);
  }

  const startLive =
    deps.startLive ??
    ((v: {
      tenantId: string;
      streamUrl: string;
      programId?: string | null;
      durationMinutes?: number | null;
    }) => startLiveTransmission(v));
  const detectLive = deps.detectLive ?? detectLiveStream;
  const downloadPlatform = deps.downloadPlatform ?? downloadPlatformToTemp;
  const downloadDirect = deps.downloadDirect ?? downloadVodToTemp;
  const ingestVod = deps.ingestVod ?? ingestVodUpload;
  const analyze =
    deps.analyze ??
    ((t: string, id: string) => analyzeVodTransmission(t, id));
  const findExistingLive = deps.findExistingLive ?? findOpenLiveByUrl;

  const vodIngest = async (
    filePath: string,
    bytes: number,
    originalName: string,
  ): Promise<IngestUrlResult> => {
    const result: VodIngestResult = await ingestVod(
      {
        tenantId: input.tenantId,
        filePath,
        originalName,
        bytes,
        programId: input.programId ?? null,
        name: input.name ?? null,
        durationMinutes: input.durationMinutes ?? null,
      },
      {},
    );
    // Análisis en background — el temporal lo borra el caller (finally).
    void analyze(input.tenantId, result.transmission.id).catch(() => {});
    return { mode: 'vod', transmission: result.transmission, streamUrl: url };
  };

  // ── Plataformas (youtube/twitch/kick): live si está al aire, si no VOD ──
  if (PLATFORM_KINDS.has(source.kind)) {
    const probe = await detectLive(url);
    if (probe.found && probe.liveUrl) {
      // Dedupe: misma URL ya tiene una corrida abierta → devolverla.
      const existing = await findExistingLive(input.tenantId, probe.liveUrl);
      if (existing) {
        return {
          mode: 'live',
          transmission: existing,
          streamUrl: probe.liveUrl,
          title: probe.title,
        };
      }
      const live = await startLive({
        tenantId: input.tenantId,
        streamUrl: probe.liveUrl,
        programId: input.programId ?? null,
        durationMinutes: input.durationMinutes ?? null,
      });
      return {
        mode: 'live',
        transmission: live.transmission,
        streamUrl: probe.liveUrl,
        title: probe.title,
      };
    }
    // No hay live ⇒ tiene que ser un video específico; un canal/playlist
    // no se baja "por las dudas".
    if (!isSpecificVideoUrl(url)) {
      throw new AppError(
        probe.error ??
          'La URL no tiene un live activo y no apunta a un video específico',
        400,
      );
    }
    const dl = await downloadPlatform(url);
    try {
      return await vodIngest(dl.filePath, dl.bytes, dl.fileName);
    } finally {
      await fs.rm(dl.filePath, { force: true }).catch(() => {});
    }
  }

  // ── URL directa: archivo de video ⇒ VOD; stream ⇒ live ──
  if (VIDEO_FILE_RE.test(url)) {
    const dl = await downloadDirect(url, {
      maxBytes: VOD_URL_MAX_BYTES,
      timeoutMs: YTDLP_TIMEOUT_MS, // 30 min — archivos grandes por HTTP
    });
    try {
      return await vodIngest(dl.filePath, dl.bytes, dl.fileName);
    } finally {
      await fs.rm(dl.filePath, { force: true }).catch(() => {});
    }
  }

  // Stream genérico (hls/u otro) → live capture.
  const existingGeneric = await findExistingLive(input.tenantId, url);
  if (existingGeneric) {
    return { mode: 'live', transmission: existingGeneric, streamUrl: url };
  }
  const live = await startLive({
    tenantId: input.tenantId,
    streamUrl: url,
    programId: input.programId ?? null,
    durationMinutes: input.durationMinutes ?? null,
  });
  return {
    mode: 'live',
    transmission: live.transmission,
    streamUrl: url,
  };
}

export const ingestUrlService = {
  ingestFromUrl,
  analyzeVodTransmission,
  initIngestUrlRuntime,
};
