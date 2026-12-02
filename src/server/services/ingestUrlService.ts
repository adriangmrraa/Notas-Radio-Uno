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

import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { transmissions } from '../db/schema/transmissions.js';
import { detectStreamSource, isHttpUrl } from '../lib/streamSources.js';
import { findBinary } from '../lib/binaries.js';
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

  const produced = (await fs.readdir(VOD_URL_TMP_DIR))
    .filter((f) => f.startsWith(prefix))
    .map((f) => path.join(VOD_URL_TMP_DIR, f));
  if (produced.length === 0) {
    throw new AppError('yt-dlp terminó pero no produjo archivo', 502);
  }
  const filePath = produced.sort((a, b) => b.length - a.length)[0];
  const bytes = (await fs.stat(filePath)).size;
  return { filePath, bytes, fileName: path.basename(filePath) };
}

// ─── Análisis post-ingesta (VOD) ─────────────────────────────────────────────

let ioRef: Server | null = null;

/** Registra el io para emitir progreso del análisis VOD (init en index.ts). */
export function initIngestUrlRuntime(io: Server): void {
  ioRef = io;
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
      { transmissionId, summary },
      tenantId,
      transmissionId,
    );
  } catch (err) {
    console.error(
      `[IngestUrl] análisis VOD ${transmissionId} falló:`,
      err instanceof Error ? err.message : err,
    );
    emitToTenantRooms(
      'transmission:analysis:error',
      {
        transmissionId,
        error: err instanceof Error ? err.message : String(err),
      },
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
    const dl = await downloadDirect(url, { maxBytes: VOD_URL_MAX_BYTES });
    try {
      return await vodIngest(dl.filePath, dl.bytes, dl.fileName);
    } finally {
      await fs.rm(dl.filePath, { force: true }).catch(() => {});
    }
  }

  // Stream genérico (hls/u otro) → live capture.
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
