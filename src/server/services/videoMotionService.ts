/**
 * videoMotionService — videos motion-graphics Remotion por clip/tema.
 *
 * Cuando un clip termina su pipeline (o a pedido vía API), este servicio
 * genera un video "solo motion" (sin footage): hook cinético + quotes del
 * transcript + excerpt + branding del tenant, renderizado con la
 * composición `MomentVideoV|H` de remotion/.
 *
 * Material: el clip (título/hook/duración/metadata.window+transmissionId)
 * y los `transcript_segments` que caen dentro de la ventana del clip —
 * mismas fuentes que el recorte, versión motion.
 *
 * Render: `npx remotion render` en remotion/ (mismo mecanismo que
 * clipService.generateClipVideo — el Dockerfile de producción incluye
 * remotion/ + chrome-headless-shell).
 *
 * Persistencia: el path queda en `clips.metadata.motionVideo`
 * ({path, format, renderedAt}) — el video principal del clip
 * (`videoPath`) no se toca.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { eq, and, asc, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

import { db } from '../db/index.js';
import { clips } from '../db/schema/clips.js';
import { programs } from '../db/schema/programs.js';
import { transcriptSegments } from '../db/schema/live.js';
import { loadTenantBranding } from './brandingService.js';
import {
  clipRenderQueueService,
  type ClipRenderJob,
} from './clipRenderQueueService.js';
import {
  clipBroadcastService,
  type BroadcastStyle,
} from './clipBroadcastService.js';

const execAsync = promisify(exec);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const outputDir = path.join(PROJECT_ROOT, 'output');
const REMOTION_DIR = path.join(PROJECT_ROOT, 'remotion');

export type MotionFormat = 'vertical' | 'horizontal';
export const MOTION_FORMATS: Record<MotionFormat, string> = {
  vertical: 'MomentVideoV',
  horizontal: 'MomentVideoH',
};
export const BROADCAST_FORMATS: Record<MotionFormat, string> = {
  vertical: 'BroadcastClipV',
  horizontal: 'BroadcastClipH',
};

const RENDER_TIMEOUT_MS = 360_000;

// ─── Tipos ──────────────────────────────────────────────────────────────────

export interface MotionQuote {
  text: string;
  speaker?: string;
  role?: string;
}

export interface MotionVideoPropsPayload {
  title: string;
  hookText: string;
  quotes: MotionQuote[];
  excerpt: string;
  kicker: string;
  programName: string;
  platformName: string;
  accentColor: string;
  durationInSeconds: number;
}

export interface RenderMotionVideoInput {
  tenantId: string;
  clipId: string;
  format?: MotionFormat;
  /** Estilo broadcast ('dante'|'pulse'); default env BROADCAST_STYLE|'dante'. */
  style?: BroadcastStyle;
}

export interface RenderMotionVideoResult {
  clipId: string;
  videoPath: string;
  format: MotionFormat;
  compositionId: string;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const ACCENT_BY_TEMPLATE: Record<string, string> = {
  dark_gradient: '#00E5FF',
  solid_bar: '#F5C518',
  minimal: '#E8E8E8',
  split: '#8B5CF6',
  vignette: '#FB7185',
};

function firstSentence(text: string, max = 180): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const m = clean.match(/^(.{20,}?[.!?…])(?:\s|$)/);
  const out = m ? m[1] : clean;
  return out.length > max ? `${out.slice(0, max - 1).trimEnd()}…` : out;
}

/**
 * Elige hasta 3 quotes del transcript dentro de la ventana del clip:
 * prefiere segmentos con speaker distinto y largo razonable para card.
 */
function pickQuotes(
  segments: Array<{ text: string; speakerLabel: string | null }>,
): MotionQuote[] {
  const candidates = segments
    .map((s) => ({
      text: firstSentence(s.text, 160),
      speaker: s.speakerLabel ?? undefined,
    }))
    .filter((q) => q.text.length >= 25 && q.text.length <= 200);

  const picked: MotionQuote[] = [];
  const seenSpeakers = new Set<string>();
  for (const q of candidates) {
    if (picked.length >= 3) break;
    const key = (q.speaker ?? '').toLowerCase();
    if (key && seenSpeakers.has(key) && picked.length >= 2) continue;
    picked.push(q);
    if (key) seenSpeakers.add(key);
  }
  return picked;
}

// ─── Render ─────────────────────────────────────────────────────────────────

/**
 * Genera el video motion de un clip y persiste `metadata.motionVideo`.
 * Lanza Error con mensaje claro si el clip no existe o el render falla.
 */
export async function renderMotionVideo(
  input: RenderMotionVideoInput,
): Promise<RenderMotionVideoResult> {
  const format: MotionFormat = input.format ?? 'vertical';
  const compositionId = MOTION_FORMATS[format];

  const [clip] = await db
    .select()
    .from(clips)
    .where(and(eq(clips.id, input.clipId), eq(clips.tenantId, input.tenantId)))
    .limit(1);
  if (!clip) throw new Error(`clip ${input.clipId} no encontrado para el tenant`);

  const meta = (clip.metadata ?? {}) as Record<string, unknown>;

  // Broadcast premium (footage + karaoke + SFX, estilo "Dante Clip"):
  // si el clip tiene ventana + transcript + footage, ESTE es el video
  // editado final. Si falta algo o el render falla → fallback al
  // motion-only de texto (comportamiento anterior).
  try {
    const b = await clipBroadcastService.renderBroadcastClip({
      tenantId: input.tenantId,
      clipId: input.clipId,
      format,
      style: input.style,
    });
    if (b) {
      const nextMeta = {
        ...meta,
        motionVideo: {
          path: b.videoPath,
          format: b.format,
          compositionId: b.compositionId,
          style: b.style,
          kind: 'broadcast',
          renderedAt: new Date().toISOString(),
        },
      };
      await db
        .update(clips)
        .set({ metadata: nextMeta })
        .where(and(eq(clips.id, clip.id), eq(clips.tenantId, input.tenantId)));
      return {
        clipId: clip.id,
        videoPath: b.videoPath,
        format: b.format,
        compositionId: b.compositionId,
      };
    }
  } catch (err) {
    console.warn(
      `[videoMotion] broadcast falló para clip ${input.clipId}, fallback motion-only:`,
      err,
    );
  }

  const window = (meta.window ?? {}) as { startMs?: number; endMs?: number };
  const transmissionId =
    typeof meta.transmissionId === 'string' ? meta.transmissionId : null;

  // Transcript de la ventana del clip → quotes + excerpt.
  let quotes: MotionQuote[] = [];
  let excerpt = '';
  if (transmissionId && typeof window.startMs === 'number' && typeof window.endMs === 'number') {
    const segs = await db
      .select({
        text: transcriptSegments.text,
        speakerLabel: transcriptSegments.speakerLabel,
      })
      .from(transcriptSegments)
      .where(
        and(
          eq(transcriptSegments.tenantId, input.tenantId),
          eq(transcriptSegments.transmissionId, transmissionId),
          sql`${transcriptSegments.endMs} > ${window.startMs}`,
          sql`${transcriptSegments.startMs} < ${window.endMs}`,
        ),
      )
      .orderBy(asc(transcriptSegments.startMs))
      .limit(60);
    quotes = pickQuotes(segs);
    const joined = segs.map((s) => s.text.trim()).join(' ').replace(/\s+/g, ' ');
    excerpt = joined.length > 260 ? `${joined.slice(0, 257).trimEnd()}…` : joined;
  }
  // Fallback: el hook del clip ES la quote principal si no hay transcript.
  if (quotes.length === 0 && clip.hookText?.trim()) {
    quotes = [{ text: firstSentence(clip.hookText, 160), speaker: undefined }];
  }

  const branding = await loadTenantBranding(input.tenantId);
  let programName = 'Transmisión';
  if (clip.programId) {
    const [prog] = await db
      .select({ name: programs.name })
      .from(programs)
      .where(and(eq(programs.id, clip.programId), eq(programs.tenantId, input.tenantId)))
      .limit(1);
    if (prog?.name) programName = prog.name;
  }

  const durationInSeconds = Math.min(
    30,
    Math.max(10, 8 + quotes.length * 4 + (excerpt ? 3 : 0)),
  );

  const props: MotionVideoPropsPayload = {
    title: clip.title,
    hookText: clip.hookText || clip.title,
    quotes,
    excerpt,
    kicker: programName.toUpperCase(),
    programName,
    platformName: branding.platformName,
    accentColor: ACCENT_BY_TEMPLATE[branding.templateId] ?? '#00E5FF',
    durationInSeconds,
  };

  const uid = uuidv4().slice(0, 8);
  const outputPath = path.join(outputDir, `motion_${clip.id.slice(0, 8)}_${uid}.mp4`);
  const propsJson = JSON.stringify(props);

  // En Windows/Node 26 el chrome-headless-shell de Remotion 4.0.241 falla con
  // spawn EFTYPE; `REMOTION_BROWSER_EXECUTABLE` permite apuntar a un Chrome
  // del sistema. En el contenedor Linux no hace falta (browser ensure OK).
  const browserFlag = process.env.REMOTION_BROWSER_EXECUTABLE
    ? ` --browser-executable="${process.env.REMOTION_BROWSER_EXECUTABLE}"`
    : '';

  await execAsync(
    `cd "${REMOTION_DIR}" && npx remotion render ${compositionId} "${outputPath}"${browserFlag} --props='${propsJson.replace(/'/g, "'\\''")}'`,
    { timeout: RENDER_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
  );

  // Persistir en metadata (merge — el jsonb se reemplaza entero).
  const nextMeta = {
    ...meta,
    motionVideo: {
      path: outputPath,
      format,
      compositionId,
      style: 'text',
      kind: 'motion',
      renderedAt: new Date().toISOString(),
    },
  };
  await db
    .update(clips)
    .set({ metadata: nextMeta })
    .where(and(eq(clips.id, clip.id), eq(clips.tenantId, input.tenantId)));

  return { clipId: clip.id, videoPath: outputPath, format, compositionId };
}

// ─── Encolado ───────────────────────────────────────────────────────────────

/**
 * Encola un job `kind='motion'` en clip_render_jobs para el clip dado.
 * Devuelve el job creado (el worker lo despacha en su próximo tick).
 */
export async function enqueueMotionVideo(input: {
  tenantId: string;
  clipId: string;
  format?: MotionFormat;
  style?: BroadcastStyle;
}): Promise<ClipRenderJob> {
  return clipRenderQueueService.enqueue({
    tenantId: input.tenantId,
    clipId: input.clipId,
    kind: 'motion',
    payload: {
      clipId: input.clipId,
      format: input.format ?? 'vertical',
      ...(input.style ? { style: input.style } : {}),
    },
  });
}

export const videoMotionService = {
  renderMotionVideo,
  enqueueMotionVideo,
  REMOTION_DIR,
  outputDir,
};
