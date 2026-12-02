/**
 * clipBroadcastService — clip premium con footage + karaoke + SFX (estilo
 * "Dante Clip" portado a pipeline server-side).
 *
 * El video motion-only (`MomentVideo`) es texto sobre fondo negro — sin
 * footage, sin audio, sin subtítulos dinámicos. Este servicio produce el
 * clip EDITADO de verdad, con la misma arquitectura del pipeline editorial
 * de referencia:
 *
 *   transcript_segments (ventana del clip)
 *     → palabras con timing (proporcional por longitud dentro de cada
 *       utterance — AssemblyAI da timestamps de palabra pero hoy se
 *       descartan; la distribución proporcional es visualmente equivalente
 *       para karaoke)
 *     → cues karaoke (≤4 palabras, corte por gap>0.85s / >2.4s / puntuación)
 *     → escenas cíclicas speaker/gfx/still (patrones fijos, overlay =
 *       palabras habladas en la ventana, keyword = palabra más larga)
 *     → mapa SFX (riser+impact en intro, whoosh en cortes, pop en keyword,
 *       chime al cierre)
 *     → assets: copia del footage a remotion/public/runtime/<clip>/,
 *       stills extraídos con ffmpeg en el punto medio de cada escena
 *       'still', logo del tenant si existe
 *     → `npx remotion render BroadcastClipV|H` → MP4 final.
 *
 * Precondiciones (si faltan → null y el caller usa el fallback
 * MomentVideo): metadata.window + transmissionId + footage existente +
 * ≥ MIN_WORDS palabras en la ventana.
 *
 * Footage: prefiere `metadata.sourceVideoPath` cuando el clip ya tiene
 * subs quemados (`metadata.subtitles`) — ese archivo es la versión limpia
 * pre-subtitles (reframe 9:16). Si no, usa `videoPath` vigente.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

import { db, type Database } from '../db/index.js';
import { clips } from '../db/schema/clips.js';
import { programs } from '../db/schema/programs.js';
import { transcriptSegments } from '../db/schema/live.js';
import { loadTenantBranding } from './brandingService.js';
import { findBinary } from '../lib/binaries.js';

const execAsync = promisify(exec);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const REMOTION_DIR = path.join(PROJECT_ROOT, 'remotion');
const REMOTION_PUBLIC = path.join(REMOTION_DIR, 'public');
const outputDir = path.join(PROJECT_ROOT, 'output');

// Clips de 1-2 min a 30fps en VPS de 2 cores tardan ~30-40min; default 60min.
const BROADCAST_TIMEOUT_MS =
  Number(process.env.BROADCAST_RENDER_TIMEOUT_MS) > 0
    ? Number(process.env.BROADCAST_RENDER_TIMEOUT_MS)
    : 3_600_000;
const REMOTION_CONCURRENCY = process.env.REMOTION_CONCURRENCY || '2';
const MIN_WORDS = 20;

export type BroadcastStyle = 'dante' | 'pulse';
export const BROADCAST_STYLES: BroadcastStyle[] = ['dante', 'pulse'];

export const BROADCAST_FORMATS = {
  vertical: 'BroadcastClipV',
  horizontal: 'BroadcastClipH',
} as const;

// ─── Tipos del spec (espejo de BroadcastClipProps en remotion/) ─────────────

export interface BroadcastWord {
  w: string;
  t0: number;
  t1: number;
}

export interface BroadcastCue {
  t0: number;
  t1: number;
  words: BroadcastWord[];
}

export type BroadcastSceneMode = 'speaker' | 'gfx' | 'still';

export interface BroadcastScene {
  t0: number;
  t1: number;
  mode: BroadcastSceneMode;
  cardStyle: number;
  overlay: string;
  keyword: string;
  still: string;
}

export interface BroadcastSfx {
  at: number;
  file: string;
  vol: number;
}

export interface BroadcastClipSpec {
  videoFile: string;
  logoFile?: string;
  speaker: string;
  programName: string;
  platformName: string;
  accentColor: string;
  hook: string;
  introSec: number;
  cues: BroadcastCue[];
  scenes: BroadcastScene[];
  sfx: BroadcastSfx[];
  style: BroadcastStyle;
  durationInSeconds: number;
}

// ─── Builders puros (port de build_clips_data.py) ───────────────────────────

const STOP_END = /[.,!?…:;—]$/;
const PUNCT_STRIP = /^[¿¡"“(\[]+|[.,!?…:;"””)\]]+$/g;

const cleanWord = (w: string) => w.trim().replace(PUNCT_STRIP, '');

interface SegmentLike {
  startMs: number;
  endMs: number;
  text: string;
}

const clampN = (v: number, lo: number, hi: number) =>
  Math.min(Math.max(v, lo), hi);

/**
 * transcript_segments → palabras con timing relativo al clip (segundos).
 * Dentro de cada utterance el tiempo se reparte proporcional al largo de
 * cada palabra (las pausas REALES entre utterances se conservan porque
 * cada segmento tiene su propio startMs/endMs).
 */
export function wordsFromSegments(
  segments: SegmentLike[],
  windowStartMs: number,
  durationMs: number,
): BroadcastWord[] {
  const out: BroadcastWord[] = [];
  for (const seg of segments) {
    const relStartMs = clampN(seg.startMs - windowStartMs, 0, durationMs);
    const relEndMs = clampN(seg.endMs - windowStartMs, 0, durationMs);
    if (relEndMs <= relStartMs) continue;
    const words = seg.text.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const weights = words.map(
      (w) => w.replace(/[^\p{L}\p{N}]/gu, '').length + 1,
    );
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    const spanSec = (relEndMs - relStartMs) / 1000;
    let acc = 0;
    words.forEach((w, i) => {
      const t0 = relStartMs / 1000 + (acc / totalW) * spanSec;
      acc += weights[i];
      const t1 = relStartMs / 1000 + (acc / totalW) * spanSec;
      out.push({ w: w.trim(), t0: +t0.toFixed(3), t1: +t1.toFixed(3) });
    });
  }
  return out.sort((a, b) => a.t0 - b.t0);
}

function mkCue(cur: BroadcastWord[]): BroadcastCue {
  return {
    t0: cur[0].t0,
    t1: cur[cur.length - 1].t1,
    words: cur.map((w) => ({ w: w.w, t0: w.t0, t1: w.t1 })),
  };
}

/**
 * Agrupa palabras en cues karaoke: máx 4 palabras por cue, corte por
 * pausa >0.85s, duración >2.4s, o puntuación de fin de frase (≥2 palabras).
 */
export function buildBroadcastCues(words: BroadcastWord[]): BroadcastCue[] {
  const cues: BroadcastCue[] = [];
  let cur: BroadcastWord[] = [];
  let prevEnd: number | null = null;
  for (const w of words) {
    if (cur.length) {
      const gap = w.t0 - (prevEnd ?? w.t0);
      const dur = w.t1 - cur[0].t0;
      if (cur.length >= 4 || gap > 0.85 || dur > 2.4) {
        cues.push(mkCue(cur));
        cur = [];
      }
    }
    cur.push(w);
    prevEnd = w.t1;
    if (STOP_END.test(w.w) && cur.length >= 2) {
      cues.push(mkCue(cur));
      cur = [];
    }
  }
  if (cur.length) cues.push(mkCue(cur));
  return cues;
}

/** Palabras habladas dentro de [a,b] → texto corrido. */
function wordsIn(words: BroadcastWord[], a: number, b: number): string {
  return words
    .filter((w) => w.t0 >= a && w.t1 <= b)
    .map((w) => w.w)
    .join(' ');
}

/** Overlay de escena gfx: primera frase del tramo, ≤8 palabras.
 *  Lookback de 1.5s: si la escena cae en una pausa del habla, el overlay
 *  toma las últimas palabras dichas en vez de quedar vacío. */
function pickOverlay(words: BroadcastWord[], t0: number, t1: number): string {
  const txt = wordsIn(words, Math.max(0, t0 - 1.5), t1);
  const parts = txt.split(/(?<=[.!?…])\s+/);
  const frag = parts[0] && parts[0].length > 12 ? parts[0] : txt;
  return frag.split(/\s+/).slice(0, 8).join(' ');
}

/** Keyword: palabra más larga ≥5 chars del overlay (fallback: última). */
function pickKeyword(text: string): string {
  const toks = text.split(/\s+/).map(cleanWord).filter(Boolean);
  const cands = toks.filter((t) => t.length >= 5);
  if (!cands.length) return toks.length ? toks[toks.length - 1] : '';
  return cands.reduce((a, b) => (b.length > a.length ? b : a));
}

/**
 * Patrones de escenas — port literal de PATTERNS de build_clips_data.py:
 * ciclos speaker/gfx/still con duraciones ~2-4.5s que alternan footage,
 * texto cinético y fotos, nunca más de ~4.5s sin corte.
 */
const SCENE_PATTERNS: BroadcastSceneMode[][] = [
  ['speaker', 'gfx', 'still', 'speaker', 'gfx', 'speaker', 'still', 'gfx', 'speaker'],
  ['speaker', 'still', 'gfx', 'speaker', 'gfx', 'speaker', 'gfx', 'still', 'speaker'],
  ['speaker', 'gfx', 'speaker', 'still', 'gfx', 'speaker', 'gfx', 'still', 'speaker'],
];

const SCENE_DURS = [2.6, 3.4, 2.4, 3.2, 4.2, 2.2, 3.0, 3.6, 2.8];

/**
 * Escenas del clip: recorre el patrón cíclico desde introSec hasta el
 * final; el overlay sale de las palabras habladas en cada ventana gfx;
 * cierra siempre en 'speaker' (nunca terminar en tarjeta de texto).
 */
export function buildBroadcastScenes(input: {
  words: BroadcastWord[];
  durationSec: number;
  introSec: number;
  clipKey: string;
  clipIdx: number;
}): BroadcastScene[] {
  const { words, durationSec: dur, introSec, clipKey, clipIdx } = input;
  const pattern = SCENE_PATTERNS[clipIdx % SCENE_PATTERNS.length];
  const scenes: BroadcastScene[] = [];
  let t = introSec;
  let i = 0;
  while (t < dur - 0.8) {
    const mode = pattern[i % pattern.length];
    let d = SCENE_DURS[i % SCENE_DURS.length];
    d = Math.min(d, dur - t);
    if (d < 0.8) break;
    const overlay = mode === 'gfx' ? pickOverlay(words, t, t + d) : '';
    const keyword =
      mode === 'gfx'
        ? pickKeyword(overlay)
        : pickKeyword(wordsIn(words, t, t + d));
    scenes.push({
      t0: +t.toFixed(3),
      t1: +(t + d).toFixed(3),
      mode,
      cardStyle: (i + clipIdx) % 3,
      overlay,
      keyword,
      still:
        mode === 'still'
          ? `runtime/${clipKey}/still-${String(scenes.length).padStart(2, '0')}.jpg`
          : '',
    });
    t += d;
    i += 1;
  }
  // Cierre en speaker: nunca terminar en tarjeta gfx/still.
  if (scenes.length && scenes[scenes.length - 1].mode !== 'speaker') {
    const last = scenes[scenes.length - 1];
    if (dur - last.t1 >= 1.2) {
      scenes.push({
        t0: last.t1,
        t1: +dur.toFixed(3),
        mode: 'speaker',
        cardStyle: 0,
        overlay: '',
        keyword: '',
        still: '',
      });
    } else {
      last.mode = 'speaker';
      last.overlay = '';
      last.still = '';
    }
  }
  // Si el clip es más corto que el intro, una sola escena speaker.
  if (!scenes.length) {
    scenes.push({
      t0: 0,
      t1: +dur.toFixed(3),
      mode: 'speaker',
      cardStyle: 0,
      overlay: '',
      keyword: '',
      still: '',
    });
  }
  return scenes;
}

/**
 * Mapa SFX — port de build_sfx (variante intro "A": riser + impact).
 * whoosh en cada corte de escena, pop extra en escenas keyword (style 2),
 * chime en el cierre.
 */
export function buildBroadcastSfx(input: {
  scenes: BroadcastScene[];
  durationSec: number;
  introSec: number;
}): BroadcastSfx[] {
  const { scenes, durationSec: dur, introSec } = input;
  const sfx: BroadcastSfx[] = [
    { at: 0.0, file: 'riser.mp3', vol: 0.22 },
    { at: 0.22, file: 'impact-bass-1.mp3', vol: 0.32 },
  ];
  for (const s of scenes) {
    if (s.t0 <= introSec + 0.05) continue;
    sfx.push({ at: s.t0, file: 'whoosh-short.mp3', vol: 0.15 });
    if (s.mode === 'gfx' && s.cardStyle === 2) {
      sfx.push({ at: +(s.t0 + 0.12).toFixed(3), file: 'pop.mp3', vol: 0.2 });
    }
  }
  sfx.push({ at: Math.max(0, +(dur - 1.4).toFixed(3)), file: 'chime.mp3', vol: 0.2 });
  return sfx;
}

/**
 * introSec: fin de la primera frase hablada dentro de los primeros ~8s
 * (equivalente al "hook phrase" de Dante), clamp [3, 5.5]; fallback 4.2.
 */
export function pickIntroSec(words: BroadcastWord[]): number {
  const first = words.find((w) => w.t0 <= 8 && STOP_END.test(w.w) && w.t1 >= 2.5);
  if (!first) return 4.2;
  return clampN(first.t1 + 0.1, 3, 5.5);
}

// ─── Render ─────────────────────────────────────────────────────────────────

export interface BroadcastRenderInput {
  tenantId: string;
  clipId: string;
  format?: 'vertical' | 'horizontal';
  style?: BroadcastStyle;
}

export interface BroadcastRenderResult {
  clipId: string;
  videoPath: string;
  format: 'vertical' | 'horizontal';
  compositionId: string;
  style: BroadcastStyle;
}

export interface BroadcastDeps {
  executor?: Database;
  execFn?: typeof execAsync;
  /** Extrae un frame del footage a stillPath en `atSec` segundos. */
  extractFrame?: (videoPath: string, atSec: number, stillPath: string) => Promise<void>;
  remotionDir?: string;
  remotionPublicDir?: string;
  outputDir?: string;
  timeoutMs?: number;
}

const ACCENT_BY_TEMPLATE: Record<string, string> = {
  dark_gradient: '#3DADE3',
  solid_bar: '#F5C518',
  minimal: '#E8E8E8',
  split: '#8B5CF6',
  vignette: '#FB7185',
};

async function defaultExtractFrame(
  videoPath: string,
  atSec: number,
  stillPath: string,
): Promise<void> {
  const ffmpeg = findBinary('ffmpeg');
  await execAsync(
    `"${ffmpeg}" -y -v error -ss ${atSec.toFixed(2)} -i "${videoPath}" -frames:v 1 -q:v 3 "${stillPath}"`,
    { timeout: 60_000 },
  );
}

/**
 * Genera el clip broadcast del clip y devuelve el path del MP4.
 * Devuelve null cuando faltan precondiciones (sin ventana/transcript/
 * footage) — el caller decide el fallback.
 */
export async function renderBroadcastClip(
  input: BroadcastRenderInput,
  deps: BroadcastDeps = {},
): Promise<BroadcastRenderResult | null> {
  const executor = deps.executor ?? db;
  const format = input.format ?? 'vertical';
  const compositionId = BROADCAST_FORMATS[format];
  const style: BroadcastStyle =
    input.style && BROADCAST_STYLES.includes(input.style)
      ? input.style
      : ((process.env.BROADCAST_STYLE as BroadcastStyle) ?? 'dante');
  const remotionDir = deps.remotionDir ?? REMOTION_DIR;
  const remotionPublic = deps.remotionPublicDir ?? REMOTION_PUBLIC;
  const outDir = deps.outputDir ?? outputDir;
  const execFn = deps.execFn ?? execAsync;
  const extractFrame = deps.extractFrame ?? defaultExtractFrame;
  const timeoutMs = deps.timeoutMs ?? BROADCAST_TIMEOUT_MS;

  const [clip] = await executor
    .select()
    .from(clips)
    .where(and(eq(clips.id, input.clipId), eq(clips.tenantId, input.tenantId)))
    .limit(1);
  if (!clip) return null;

  const meta = (clip.metadata ?? {}) as Record<string, unknown>;
  const window = (meta.window ?? {}) as { startMs?: number; endMs?: number };
  const transmissionId =
    typeof meta.transmissionId === 'string' ? meta.transmissionId : null;
  if (
    !transmissionId ||
    typeof window.startMs !== 'number' ||
    typeof window.endMs !== 'number' ||
    window.endMs <= window.startMs
  ) {
    return null;
  }

  // Footage: limpio pre-subtitles si existe; si no, el videoPath vigente.
  const sourceVideoPath =
    typeof meta.sourceVideoPath === 'string' ? meta.sourceVideoPath : null;
  const hasBurnedSubs = Boolean(meta.subtitles);
  const footage =
    hasBurnedSubs && sourceVideoPath ? sourceVideoPath : clip.videoPath;
  if (!footage) return null;

  const durationMs = window.endMs - window.startMs;
  const durationSec = Math.max(1, Math.round(durationMs / 1000));

  // Transcript de la ventana → palabras → cues/escenas/sfx.
  const segs = await executor
    .select({
      startMs: transcriptSegments.startMs,
      endMs: transcriptSegments.endMs,
      text: transcriptSegments.text,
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
    .limit(200);

  const words = wordsFromSegments(segs, window.startMs, durationMs);
  if (words.length < MIN_WORDS) return null;

  const cues = buildBroadcastCues(words);
  const clipKey = clip.id.slice(0, 8);
  // clipIdx pseudo-estable por id — varía los patrones entre clips.
  const clipIdx = parseInt(clip.id.replace(/-/g, '').slice(0, 2), 16) || 0;
  const introSec = pickIntroSec(words);
  const scenes = buildBroadcastScenes({
    words,
    durationSec,
    introSec,
    clipKey,
    clipIdx,
  });
  const sfx = buildBroadcastSfx({ scenes, durationSec, introSec });

  // Hook: hookText del clip o primera frase hablada del tramo.
  const spoken = words
    .slice(0, 14)
    .map((w) => w.w)
    .join(' ')
    .trim();
  const hook =
    (clip.hookText ?? '').trim() ||
    (clip.title ?? '').trim() ||
    spoken.slice(0, 90) ||
    'MOMENTO DESTACADO';

  // Branding + programa.
  const branding = await loadTenantBranding(input.tenantId);
  let programName = 'Programa';
  if (clip.programId) {
    const [prog] = await executor
      .select({ name: programs.name })
      .from(programs)
      .where(and(eq(programs.id, clip.programId), eq(programs.tenantId, input.tenantId)))
      .limit(1);
    if (prog?.name) programName = prog.name;
  }

  // ── Assets en remotion/public/runtime/<clipKey>/ ──
  const runtimeRel = `runtime/${clipKey}`;
  const runtimeAbs = path.join(remotionPublic, runtimeRel);
  await fs.mkdir(runtimeAbs, { recursive: true });

  const videoFile = `${runtimeRel}/source.mp4`;
  const videoAbs = path.join(runtimeAbs, 'source.mp4');
  if (path.resolve(footage) !== path.resolve(videoAbs)) {
    await fs.copyFile(footage, videoAbs);
  }

  // Stills de escenas 'still' (frame del punto medio, como extract_stills.sh).
  for (const s of scenes) {
    if (s.mode !== 'still' || !s.still) continue;
    const idx = parseInt(s.still.match(/still-(\d+)\.jpg/)?.[1] ?? '0', 10);
    const midSec = s.t0 + (s.t1 - s.t0) / 2;
    const stillAbs = path.join(runtimeAbs, `still-${String(idx).padStart(2, '0')}.jpg`);
    try {
      await extractFrame(videoAbs, midSec, stillAbs);
    } catch {
      // Frame falló → la escena degrada a speaker (still="" lo resuelve la comp).
      s.still = '';
    }
  }

  // Logo del tenant (PNG desde logoBuffer bytea).
  let logoFile: string | undefined;
  if (branding.logoBuffer?.length) {
    const logoAbs = path.join(runtimeAbs, 'logo.png');
    await fs.writeFile(logoAbs, branding.logoBuffer);
    logoFile = `${runtimeRel}/logo.png`;
  }

  const spec: BroadcastClipSpec = {
    videoFile,
    logoFile,
    speaker: programName,
    programName,
    platformName: branding.platformName,
    accentColor: ACCENT_BY_TEMPLATE[branding.templateId] ?? '#3DADE3',
    hook: hook.toUpperCase(),
    introSec,
    cues,
    scenes,
    sfx,
    style,
    durationInSeconds: durationSec,
  };

  const uid = uuidv4().slice(0, 8);
  const outputPath = path.join(outDir, `broadcast_${clip.id.slice(0, 8)}_${uid}.mp4`);
  const propsJson = JSON.stringify(spec);

  const browserFlag = process.env.REMOTION_BROWSER_EXECUTABLE
    ? ` --browser-executable="${process.env.REMOTION_BROWSER_EXECUTABLE}"`
    : '';

  await execFn(
    `cd "${remotionDir}" && npx remotion render ${compositionId} "${outputPath}" --concurrency=${REMOTION_CONCURRENCY}${browserFlag} --props='${propsJson.replace(/'/g, "'\\''")}'`,
    { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
  );

  return {
    clipId: clip.id,
    videoPath: outputPath,
    format,
    compositionId,
    style,
  };
}

export const clipBroadcastService = { renderBroadcastClip };
