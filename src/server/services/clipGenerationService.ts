/**
 * clipGenerationService — momentos detectados → clips renderizados (Épica E).
 *
 * Cierra el hueco del pipeline: `analysisEngineService` escribe
 * `transmission_moments` (kind='detected') pero NADIE los convertía en
 * clips — la única vía era el mark manual en vivo. Este servicio toma los
 * momentos clipables de una transmisión y encola un job `kind='cut'` por
 * cada uno; el `clipRenderWorker` corta la ventana del crudo y la cadena
 * automática (cut → reframe → subtitles → motion) produce el clip vertical
 * editado.
 *
 * Idempotencia: los momentIds ya encolados quedan en
 * `transmissions.pipeline_config.autoClips.momentIds` — un re-run (resume
 * de análisis VOD, doble trigger) no duplica jobs.
 *
 * Config por env:
 *   CLIP_GEN_MAX          — tope de clips por transmisión (default 5)
 *   CLIP_GEN_MIN_SCORE    — score mínimo del momento (default 0.55)
 *   CLIP_GEN_DISABLED=1   — apaga la generación automática
 */

import { and, desc, eq, gte, inArray, isNull } from 'drizzle-orm';

import { db, type Database } from '../db/index.js';
import { transmissions } from '../db/schema/transmissions.js';
import { transmissionMoments } from '../db/schema/live.js';
import {
  clipRenderQueueService,
  type ClipRenderJob,
} from './clipRenderQueueService.js';

const DEFAULT_MAX_CLIPS = 5;
const DEFAULT_MIN_SCORE = 0.55;

export interface ClipGenMoment {
  id: string;
  startMs: number;
  endMs: number;
  title: string | null;
  score: number | null;
}

export interface ClipGenResult {
  enqueued: number;
  skipped: number;
  momentIds: string[];
}

export interface ClipGenDeps {
  executor?: Database;
  listMoments?: (input: {
    tenantId: string;
    transmissionId: string;
    minScore: number;
    limit: number;
    momentIds?: string[];
  }) => Promise<ClipGenMoment[]>;
  getConfig?: (tenantId: string, transmissionId: string) => Promise<Record<string, unknown>>;
  setAutoClips?: (
    tenantId: string,
    transmissionId: string,
    momentIds: string[],
  ) => Promise<void>;
  enqueue?: (input: {
    tenantId: string;
    kind: 'cut';
    payload: Record<string, unknown>;
  }) => Promise<ClipRenderJob>;
  maxClips?: number;
  minScore?: number;
  disabled?: boolean;
}

function envFlag(name: string): boolean {
  return ['1', 'true', 'on', 'yes'].includes(
    (process.env[name] ?? '').trim().toLowerCase(),
  );
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function envFloat(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

async function drizzleListMoments(
  executor: Database,
  input: {
    tenantId: string;
    transmissionId: string;
    minScore: number;
    limit: number;
    momentIds?: string[];
  },
): Promise<ClipGenMoment[]> {
  const rows = await executor
    .select({
      id: transmissionMoments.id,
      startMs: transmissionMoments.startMs,
      endMs: transmissionMoments.endMs,
      title: transmissionMoments.title,
      score: transmissionMoments.score,
    })
    .from(transmissionMoments)
    .where(
      and(
        eq(transmissionMoments.tenantId, input.tenantId),
        eq(transmissionMoments.transmissionId, input.transmissionId),
        eq(transmissionMoments.kind, 'detected'),
        isNull(transmissionMoments.clipId),
        // Selección manual: el usuario eligió momentos puntuales — el
        // minScore no aplica (pidió "este aunque tenga score bajo").
        input.momentIds?.length
          ? inArray(transmissionMoments.id, input.momentIds)
          : gte(transmissionMoments.score, input.minScore),
      ),
    )
    .orderBy(desc(transmissionMoments.score))
    // De más: los ya encolados (autoClips.momentIds) se filtran después —
    // si el top-N estuviera todo procesado, igual hay candidatos detrás.
    .limit(input.momentIds?.length ?? input.limit * 4);
  return rows;
}

async function drizzleGetConfig(
  executor: Database,
  tenantId: string,
  transmissionId: string,
): Promise<Record<string, unknown>> {
  const [row] = await executor
    .select({ pipelineConfig: transmissions.pipelineConfig })
    .from(transmissions)
    .where(
      and(
        eq(transmissions.id, transmissionId),
        eq(transmissions.tenantId, tenantId),
      ),
    )
    .limit(1);
  return (row?.pipelineConfig ?? {}) as Record<string, unknown>;
}

async function drizzleSetAutoClips(
  executor: Database,
  tenantId: string,
  transmissionId: string,
  momentIds: string[],
): Promise<void> {
  const cfg = await drizzleGetConfig(executor, tenantId, transmissionId);
  const prev = (cfg.autoClips ?? {}) as Record<string, unknown>;
  await executor
    .update(transmissions)
    .set({
      pipelineConfig: {
        ...cfg,
        autoClips: { ...prev, momentIds },
      },
    })
    .where(
      and(
        eq(transmissions.id, transmissionId),
        eq(transmissions.tenantId, tenantId),
      ),
    );
}

/**
 * Encola un job 'cut' por cada momento detectado no procesado aún.
 * Devuelve cuántos se encolaron y cuántos se saltearon (ya estaban).
 */
export async function generateClipsFromMoments(
  input: {
    tenantId: string;
    transmissionId: string;
    /** Selección manual de momentos (vacío/undefined = top-N automático). */
    momentIds?: string[];
    /** Tope alternativo (default CLIP_GEN_MAX / 5). */
    maxClips?: number;
  },
  deps: ClipGenDeps = {},
): Promise<ClipGenResult> {
  if (deps.disabled ?? envFlag('CLIP_GEN_DISABLED')) {
    return { enqueued: 0, skipped: 0, momentIds: [] };
  }

  const executor = deps.executor ?? db;
  const minScore = deps.minScore ?? envFloat('CLIP_GEN_MIN_SCORE', DEFAULT_MIN_SCORE);
  const maxClips =
    input.maxClips ?? deps.maxClips ?? envInt('CLIP_GEN_MAX', DEFAULT_MAX_CLIPS);
  const listMoments =
    deps.listMoments ??
    ((v: Parameters<NonNullable<ClipGenDeps['listMoments']>>[0]) =>
      drizzleListMoments(executor, v));
  const getConfig =
    deps.getConfig ??
    ((t: string, id: string) => drizzleGetConfig(executor, t, id));
  const setAutoClips =
    deps.setAutoClips ??
    ((t: string, id: string, ids: string[]) =>
      drizzleSetAutoClips(executor, t, id, ids));
  const enqueue =
    deps.enqueue ??
    (async (v: { tenantId: string; kind: 'cut'; payload: Record<string, unknown> }) =>
      clipRenderQueueService.enqueue({
        tenantId: v.tenantId,
        kind: v.kind,
        payload: v.payload,
      }));

  const cfg = await getConfig(input.tenantId, input.transmissionId);
  const prevAuto = (cfg.autoClips ?? {}) as { momentIds?: unknown };
  const doneIds = new Set(
    Array.isArray(prevAuto.momentIds)
      ? prevAuto.momentIds.filter((x): x is string => typeof x === 'string')
      : [],
  );

  const candidates = await listMoments({
    tenantId: input.tenantId,
    transmissionId: input.transmissionId,
    minScore,
    limit: maxClips,
    momentIds: input.momentIds,
  });

  const fresh = candidates.filter((m) => !doneIds.has(m.id));
  const toEnqueue = fresh.slice(0, maxClips);
  const enqueuedIds: string[] = [];

  for (const m of toEnqueue) {
    // Duración de la ventana en segundos (clips.duration es entero en s).
    const durationSec = Math.max(
      1,
      Math.round(((m.endMs ?? 0) - (m.startMs ?? 0)) / 1000),
    );
    await enqueue({
      tenantId: input.tenantId,
      kind: 'cut',
      payload: {
        transmissionId: input.transmissionId,
        startMs: m.startMs,
        endMs: m.endMs,
        durationSec,
        title: m.title ?? undefined,
        momentId: m.id,
      },
    });
    enqueuedIds.push(m.id);
  }

  // Persiste el set COMPLETO (anteriores + nuevos) — si falló a mitad de
  // camino, los ya encolados quedan marcados y el retry no los duplica.
  if (enqueuedIds.length > 0) {
    await setAutoClips(input.tenantId, input.transmissionId, [
      ...doneIds,
      ...enqueuedIds,
    ]);
  }

  return {
    enqueued: enqueuedIds.length,
    skipped: candidates.length - fresh.length,
    momentIds: enqueuedIds,
  };
}

export const clipGenerationService = { generateClipsFromMoments };
