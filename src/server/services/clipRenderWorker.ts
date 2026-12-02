/**
 * clipRenderWorker — loop de dispatch de la cola `clip_render_jobs` (PF-04).
 *
 * Cada `POLL_MS` (default 10 s, env `RENDER_WORKER_POLL_MS`) un tick claimea
 * UN job vía `store.claimNext(now)` y lo despacha según `kind`:
 *
 *   - 'cut' → `clipCutterService.cutRawWindow({ tenantId, ...payload })`
 *     (`payload = { transmissionId, startMs, endMs }`). Éxito →
 *     `markDone(jobId, { clipId })` — el clip lo creó el cutter durante el
 *     render y acá se rellena la FK nullable del job.
 *   - 'reframe' → `clipReframeService.reframeClip({ tenantId, clipId })`
 *     (PF-02; `payload.clipId` es la fuente de verdad — `job.clipId` es
 *     fallback si el enqueue no lo rellenó en la fila). Éxito →
 *     `markDone(jobId, { clipId })` (rellena la FK si venía NULL).
 *   - 'subtitles' → `clipSubtitleService.burnSubtitles({ tenantId, clipId })`
 *     (PF-03; mismo contrato de clipId que 'reframe' — el clip ya existe).
 *   - kind desconocido → `markFailed(jobId, 'unknown kind', { retry: false })`
 *     directo a `error` terminal: reintentar lo que nadie sabe despachar es
 *     gastar attempts al pedo.
 *
 * Un error del render → `markFailed(jobId, msg, { retryAt })` con backoff
 * LINEAL de 1 min por intento (`retryAt = now + attempts * 60_000`; el claim
 * ya incrementó `attempts`, así que el primer fallo espera 1 min, el segundo
 * 2, etc.). `markFailed` decide si vuelve a `pending` o queda `error`
 * terminal (`attempts >= max_attempts`).
 *
 * Fire-and-forget: el intervalo NO espera el tick — un render largo no
 * bloquea el claim del próximo tick (varios jobs pueden estar `running` en
 * paralelo; el claim atómico garantiza que nunca dos workers agarren el mismo
 * job). En tests se llama `worker.tick()` con await → determinista.
 *
 * `io` es opcional: presente → emite por room `tenant:{tenantId}` (mismo
 * contrato que transmission:moments / liveAlerts):
 *   - `clip:render:done`  — siempre que un job termina OK.
 *   - `clip:render:error` — SOLO cuando el job queda `error` TERMINAL (un
 *     fallo que vuelve a `pending` para reintentar no es error de cara a la
 *     UI; el job sigue en vuelo).
 *
 * Un solo worker por proceso: `initClipRenderWorker` ignora la segunda
 * llamada (guard) y `stopClipRenderWorker` limpia para tests.
 *
 * Dependencias inyectables: `{ store, cutRawWindow, reframeClip,
 * burnSubtitles, now, backoffMs }` con defaults reales — los tests corren
 * sin DB, sin ffmpeg y sin timers.
 */
import type { Server } from 'socket.io';
import { and, eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { transmissionMoments } from '../db/schema/live.js';
import { envInt } from '../lib/envInt.js';
import {
  createDrizzleClipRenderQueueStore,
  type ClipRenderJob,
  type ClipRenderQueueStore,
} from './clipRenderQueueService.js';
import {
  clipCutterService,
  type CutRawWindowInput,
  type CutRawWindowResult,
} from './clipCutterService.js';
import {
  clipReframeService,
  type ReframeClipInput,
  type ReframeClipResult,
} from './clipReframeService.js';
import {
  clipSubtitleService,
  type BurnSubtitlesInput,
  type BurnSubtitlesResult,
} from './clipSubtitleService.js';
import {
  videoMotionService,
  type MotionFormat,
  type RenderMotionVideoInput,
  type RenderMotionVideoResult,
} from './videoMotionService.js';

/** Intervalo de claim por default: 10 s (env `RENDER_WORKER_POLL_MS`). */
export const POLL_MS = 10_000;
/** Backoff lineal: `attempts * 60_000` ms (1 min por intento). */
export const BACKOFF_STEP_MS = 60_000;

// ---------------------------------------------------------------------------
// Dependencias inyectables
// ---------------------------------------------------------------------------

/**
 * Subconjunto estructural de `socket.io.Server` que el worker necesita.
 * `Server` lo satisface; los tests pasan un fake sin levantar sockets.
 */
export interface RenderWorkerIo {
  to(room: string): { emit(event: string, payload: unknown): unknown };
}

export interface ClipRenderWorkerDeps {
  store?: ClipRenderQueueStore;
  /**
   * Cap de renders simultáneos del proceso. Default: env
   * `RENDER_MAX_IN_FLIGHT` (2 si falta/es inválida). Con `inFlight >= cap`
   * el tick NO claimea — la capacidad se libera al terminar cada dispatch.
   */
  maxInFlight?: number;
  /** Default: `clipCutterService.cutRawWindow` (PF-01, ffmpeg real). */
  cutRawWindow?: (input: CutRawWindowInput) => Promise<CutRawWindowResult>;
  /** Default: `clipReframeService.reframeClip` (PF-02, detector real lazy). */
  reframeClip?: (input: ReframeClipInput) => Promise<ReframeClipResult>;
  /** Default: `clipSubtitleService.burnSubtitles` (PF-03, ffmpeg real). */
  burnSubtitles?: (
    input: BurnSubtitlesInput,
  ) => Promise<BurnSubtitlesResult>;
  /**
   * Default: `videoMotionService.renderMotionVideo` — render Remotion del
   * video motion-only del clip (kind 'motion').
   */
  motionRender?: (
    input: RenderMotionVideoInput,
  ) => Promise<RenderMotionVideoResult>;
  /**
   * Auto-encolar 'motion' cuando un job 'subtitles' termina OK.
   * Default: env `MOTION_VIDEO_AUTO` distinto de '0'/'false' (ON por defecto).
   */
  autoMotionAfterSubtitles?: boolean;
  /**
   * Auto-encolar 'reframe' cuando un job 'cut' termina OK (clip → 9:16).
   * Default: env `CLIP_AUTO_REFRAME` distinto de '0'/'false'/'off' (ON).
   */
  autoReframeAfterCut?: boolean;
  /**
   * Auto-encolar 'subtitles' cuando un job 'reframe' termina OK.
   * Default: env `CLIP_AUTO_SUBTITLES` distinto de '0'/'false'/'off' (ON).
   */
  autoSubtitlesAfterReframe?: boolean;
  /** Enqueue 'reframe' del auto-chain. Default: store.enqueue kind='reframe'. */
  enqueueReframe?: (input: {
    tenantId: string;
    clipId: string;
  }) => Promise<unknown>;
  /** Enqueue 'subtitles' del auto-chain. Default: store.enqueue kind='subtitles'. */
  enqueueSubtitles?: (input: {
    tenantId: string;
    clipId: string;
  }) => Promise<unknown>;
  /**
   * Vincula `transmission_moments.clip_id` cuando el job 'cut' nació de un
   * momento detectado (payload.momentId — clipGenerationService). Sin
   * momentId es no-op. Default: update drizzle.
   */
  linkMomentClip?: (input: {
    tenantId: string;
    momentId: string;
    clipId: string;
  }) => Promise<void>;
  /**
   * Enqueue usado por el auto-encolado. Default: `store.enqueue` del store
   * resuelto (así los tests con store en memoria ven el job sin tocar la cola
   * real).
   */
  enqueueMotion?: (input: {
    tenantId: string;
    clipId: string;
    format?: MotionFormat;
  }) => Promise<unknown>;
  now?: () => Date;
  /** Backoff en ms según el nº de intento ya consumido. Default lineal 1min. */
  backoffMs?: (attempts: number) => number;
  /**
   * Edad máxima de un job 'running' antes de considerarlo huérfano.
   * Default env RENDER_STALE_MS o 75min (> BROADCAST_RENDER_TIMEOUT_MS 60min).
   */
  staleRunningMs?: number;
}

interface ResolvedWorkerDeps {
  store: ClipRenderQueueStore;
  cutRawWindow: (input: CutRawWindowInput) => Promise<CutRawWindowResult>;
  reframeClip: (input: ReframeClipInput) => Promise<ReframeClipResult>;
  burnSubtitles: (input: BurnSubtitlesInput) => Promise<BurnSubtitlesResult>;
  motionRender: (
    input: RenderMotionVideoInput,
  ) => Promise<RenderMotionVideoResult>;
  autoMotionAfterSubtitles: boolean;
  autoReframeAfterCut: boolean;
  autoSubtitlesAfterReframe: boolean;
  enqueueReframe: (input: {
    tenantId: string;
    clipId: string;
  }) => Promise<unknown>;
  enqueueSubtitles: (input: {
    tenantId: string;
    clipId: string;
  }) => Promise<unknown>;
  linkMomentClip: (input: {
    tenantId: string;
    momentId: string;
    clipId: string;
  }) => Promise<void>;
  enqueueMotion: (input: {
    tenantId: string;
    clipId: string;
    format?: MotionFormat;
  }) => Promise<unknown>;
  now: () => Date;
  backoffMs: (attempts: number) => number;
}

function resolveDeps(deps: ClipRenderWorkerDeps): ResolvedWorkerDeps {
  const store = deps.store ?? createDrizzleClipRenderQueueStore();
  return {
    store,
    cutRawWindow:
      deps.cutRawWindow ?? ((input) => clipCutterService.cutRawWindow(input)),
    reframeClip:
      deps.reframeClip ?? ((input) => clipReframeService.reframeClip(input)),
    burnSubtitles:
      deps.burnSubtitles ??
      ((input) => clipSubtitleService.burnSubtitles(input)),
    motionRender:
      deps.motionRender ??
      ((input) => videoMotionService.renderMotionVideo(input)),
    autoMotionAfterSubtitles:
      deps.autoMotionAfterSubtitles ??
      !['0', 'false', 'off'].includes(
        (process.env.MOTION_VIDEO_AUTO ?? '').trim().toLowerCase(),
      ),
    autoReframeAfterCut:
      deps.autoReframeAfterCut ??
      !['0', 'false', 'off'].includes(
        (process.env.CLIP_AUTO_REFRAME ?? '').trim().toLowerCase(),
      ),
    autoSubtitlesAfterReframe:
      deps.autoSubtitlesAfterReframe ??
      !['0', 'false', 'off'].includes(
        (process.env.CLIP_AUTO_SUBTITLES ?? '').trim().toLowerCase(),
      ),
    enqueueReframe:
      deps.enqueueReframe ??
      (async (v) => {
        await store.enqueue({
          tenantId: v.tenantId,
          clipId: v.clipId,
          kind: 'reframe',
          payload: { clipId: v.clipId },
        });
      }),
    enqueueSubtitles:
      deps.enqueueSubtitles ??
      (async (v) => {
        await store.enqueue({
          tenantId: v.tenantId,
          clipId: v.clipId,
          kind: 'subtitles',
          payload: { clipId: v.clipId },
        });
      }),
    linkMomentClip:
      deps.linkMomentClip ??
      (async (v) => {
        await db
          .update(transmissionMoments)
          .set({ clipId: v.clipId })
          .where(
            and(
              eq(transmissionMoments.id, v.momentId),
              eq(transmissionMoments.tenantId, v.tenantId),
            ),
          );
      }),
    enqueueMotion:
      deps.enqueueMotion ??
      (async (v) => {
        await store.enqueue({
          tenantId: v.tenantId,
          clipId: v.clipId,
          kind: 'motion',
          payload: { clipId: v.clipId, format: v.format ?? 'vertical' },
        });
      }),
    now: deps.now ?? (() => new Date()),
    backoffMs: deps.backoffMs ?? ((attempts) => attempts * BACKOFF_STEP_MS),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function emitToTenant(
  io: RenderWorkerIo | undefined,
  tenantId: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  if (!io) return;
  try {
    io.to(`tenant:${tenantId}`).emit(event, payload);
  } catch (err) {
    console.error(`[ClipRenderWorker] emit ${event} falló:`, errorMessage(err));
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

export interface ClipRenderWorker {
  /**
   * Un tick: si hay capacidad (`inFlight < maxInFlight`), claim de UN job +
   * dispatch. Resuelve cuando el job claimeado terminó
   * (done/error/pending-retry) — el `init` lo llama fire-and-forget así un
   * render no bloquea el claim del siguiente tick; los tests lo esperan.
   */
  tick(): Promise<void>;
  /** Renders actualmente en curso en este proceso (observabilidad/tests). */
  inFlight(): number;
}

export function createClipRenderWorker(
  deps: ClipRenderWorkerDeps = {},
  io?: RenderWorkerIo,
): ClipRenderWorker {
  const resolved = resolveDeps(deps);
  const { store, now } = resolved;
  const maxInFlight = deps.maxInFlight ?? envInt('RENDER_MAX_IN_FLIGHT', 2);
  // Margen > timeout máximo de render (broadcast = 60min). Un job 'running'
  // más viejo que esto está huérfano: el proceso que lo ejecutaba murió
  // (restart/deploy/OOM) y hay que devolverlo a la cola.
  const staleRunningMs =
    deps.staleRunningMs ?? envInt('RENDER_STALE_MS', 75 * 60_000);
  let inFlight = 0;

  async function dispatch(job: ClipRenderJob): Promise<void> {
    if (
      job.kind !== 'cut' &&
      job.kind !== 'reframe' &&
      job.kind !== 'subtitles' &&
      job.kind !== 'motion'
    ) {
      // Kind desconocido → terminal sin reintento (retry:false).
      const updated = await store.markFailed(
        job.id,
        `unknown render job kind: ${job.kind}`,
        { retry: false },
      );
      if (updated?.status === 'error') {
        emitToTenant(io, job.tenantId, 'clip:render:error', {
          jobId: job.id,
          clipId: job.clipId,
          kind: job.kind,
          error: updated.lastError,
          attempts: updated.attempts,
          maxAttempts: updated.maxAttempts,
        });
      }
      return;
    }

    try {
      if (job.kind === 'cut') {
        const result = await resolved.cutRawWindow({
          tenantId: job.tenantId,
          ...job.payload,
        } as CutRawWindowInput);
        await store.markDone(job.id, { clipId: result.clipId });
        emitToTenant(io, job.tenantId, 'clip:render:done', {
          jobId: job.id,
          clipId: result.clipId,
          kind: job.kind,
          videoPath: result.videoPath,
          durationSec: result.durationSec,
        });
        // El clip nació de un momento detectado (clipGenerationService) →
        // vincular moment.clip_id para que la sala muestre el badge.
        const momentId = (job.payload as { momentId?: unknown }).momentId;
        if (typeof momentId === 'string' && momentId) {
          resolved
            .linkMomentClip({
              tenantId: job.tenantId,
              momentId,
              clipId: result.clipId,
            })
            .catch((err) =>
              console.error(
                '[ClipRenderWorker] linkMomentClip falló:',
                errorMessage(err),
              ),
            );
        }
        // Cadena automática: cut → reframe (9:16) → subtitles → motion.
        if (resolved.autoReframeAfterCut) {
          resolved
            .enqueueReframe({ tenantId: job.tenantId, clipId: result.clipId })
            .catch((err) =>
              console.error(
                '[ClipRenderWorker] auto-enqueue reframe falló:',
                errorMessage(err),
              ),
            );
        }
      } else {
        // 'reframe' (PF-02) / 'subtitles' (PF-03): el clip YA existe —
        // `payload.clipId` es la fuente de verdad; `job.clipId` (FK de la
        // fila) es el fallback si el enqueue no lo rellenó. markDone lo
        // (re)escribe por las dudas.
        const payloadClipId = (job.payload as { clipId?: unknown }).clipId;
        const clipId =
          typeof payloadClipId === 'string' && payloadClipId
            ? payloadClipId
            : (job.clipId ?? '');
        if (job.kind === 'reframe') {
          const result = await resolved.reframeClip({
            tenantId: job.tenantId,
            clipId,
          });
          await store.markDone(job.id, { clipId: result.clipId });
          emitToTenant(io, job.tenantId, 'clip:render:done', {
            jobId: job.id,
            clipId: result.clipId,
            kind: job.kind,
            videoPath: result.videoPath,
            layout: result.layout,
          });
          // reframe → subtitles (después subtitles → motion, más abajo).
          if (resolved.autoSubtitlesAfterReframe) {
            resolved
              .enqueueSubtitles({ tenantId: job.tenantId, clipId: result.clipId })
              .catch((err) =>
                console.error(
                  '[ClipRenderWorker] auto-enqueue subtitles falló:',
                  errorMessage(err),
                ),
              );
          }
        } else if (job.kind === 'subtitles') {
          // 'subtitles': quema cues + logo + progreso sobre el videoPath
          // vigente del clip (post-reframe si existe, post-cut si no).
          const result = await resolved.burnSubtitles({
            tenantId: job.tenantId,
            clipId,
          });
          await store.markDone(job.id, { clipId: result.clipId });
          emitToTenant(io, job.tenantId, 'clip:render:done', {
            jobId: job.id,
            clipId: result.clipId,
            kind: job.kind,
            videoPath: result.videoPath,
            cues: result.cues,
          });
          // Última etapa del clip → video motion-only automático
          // (MOTION_VIDEO_AUTO=0 lo apaga). Fire-and-forget: un fallo del
          // enqueue no debe tirar el job ya terminado.
          if (resolved.autoMotionAfterSubtitles && clipId) {
            resolved
              .enqueueMotion({ tenantId: job.tenantId, clipId })
              .catch((err) =>
                console.error(
                  '[ClipRenderWorker] auto-enqueue motion falló:',
                  errorMessage(err),
                ),
              );
          }
        } else {
          // 'motion': video Remotion motion-only del clip. clipId viene de
          // payload.clipId (fuente de verdad) con job.clipId de fallback.
          const payloadClipId = (job.payload as { clipId?: unknown }).clipId;
          const motionClipId =
            typeof payloadClipId === 'string' && payloadClipId
              ? payloadClipId
              : (job.clipId ?? '');
          const payloadFormat = (job.payload as { format?: unknown }).format;
          const payloadStyle = (job.payload as { style?: unknown }).style;
          const result = await resolved.motionRender({
            tenantId: job.tenantId,
            clipId: motionClipId,
            format: payloadFormat === 'horizontal' ? 'horizontal' : 'vertical',
            style:
              payloadStyle === 'pulse' || payloadStyle === 'dante'
                ? payloadStyle
                : undefined,
          });
          await store.markDone(job.id, { clipId: result.clipId });
          emitToTenant(io, job.tenantId, 'clip:render:done', {
            jobId: job.id,
            clipId: result.clipId,
            kind: job.kind,
            videoPath: result.videoPath,
            format: result.format,
          });
        }
      }
    } catch (err) {
      const retryAt = new Date(now().getTime() + resolved.backoffMs(job.attempts));
      const updated = await store.markFailed(job.id, errorMessage(err), {
        retryAt,
      });
      if (updated?.status === 'error') {
        emitToTenant(io, job.tenantId, 'clip:render:error', {
          jobId: job.id,
          clipId: job.clipId,
          kind: job.kind,
          error: updated.lastError,
          attempts: updated.attempts,
          maxAttempts: updated.maxAttempts,
        });
      }
    }
  }

  return {
    async tick() {
      if (inFlight >= maxInFlight) return;
      // Reap de jobs 'running' huérfanos (proceso muerto por restart/deploy).
      // Fire-and-forget controlado: un fallo del reap no frena el claim.
      if (store.reapStaleRunning) {
        try {
          const cutoff = new Date(now().getTime() - staleRunningMs);
          const reaped = await store.reapStaleRunning(cutoff);
          if (reaped > 0) {
            console.warn(
              `[ClipRenderWorker] ${reaped} job(s) running huérfanos devueltos a pending`,
            );
          }
        } catch (err) {
          console.error(
            '[ClipRenderWorker] reapStaleRunning falló:',
            errorMessage(err),
          );
        }
      }
      const job = await store.claimNext(now());
      if (!job) return;
      inFlight++;
      try {
        await dispatch(job);
      } finally {
        inFlight--;
      }
    },
    inFlight() {
      return inFlight;
    },
  };
}

// ---------------------------------------------------------------------------
// Init / stop (un solo worker por proceso)
// ---------------------------------------------------------------------------

let workerInterval: ReturnType<typeof setInterval> | null = null;

function resolvePollMs(): number {
  const raw = Number(process.env.RENDER_WORKER_POLL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : POLL_MS;
}

/**
 * Inicializa el worker de render (patrón `initJobScheduler`). Guard de una
 * sola instancia: una segunda llamada se ignora con warning — para rearmar
 * con otras deps hay que pasar por `stopClipRenderWorker` primero.
 */
export function initClipRenderWorker(
  io?: Server,
  deps: ClipRenderWorkerDeps = {},
): void {
  if (workerInterval) {
    console.warn(
      '[ClipRenderWorker] Ya inicializado — se ignora la segunda llamada',
    );
    return;
  }
  const worker = createClipRenderWorker(deps, io);
  const pollMs = resolvePollMs();
  workerInterval = setInterval(() => {
    // Fire-and-forget por tick: NO se espera — el próximo tick claimea aunque
    // este job siga renderizando (concurrencia intencional).
    worker.tick().catch((err) => {
      console.error('[ClipRenderWorker] Error en el tick:', err);
    });
  }, pollMs);
  console.log(`[ClipRenderWorker] Inicializado — claim cada ${pollMs} ms`);
}

export function stopClipRenderWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
}
