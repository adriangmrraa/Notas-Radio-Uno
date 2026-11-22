/**
 * chatContextService — chat del segmento como input del analysisEngine (F1.4).
 *
 * El analyzer de `analysisEngineService` (PE-02) recibe, además del
 * transcript diarizado, un bloque `AUDIENCE CHAT` con la reacción de la
 * audiencia en el mismo rango de offsets: stats de las ventanas de
 * `live_chat_segment_stats` que solapan el segmento + una muestra acotada
 * de `live_chat_messages`. El bloque se formatea acá (cap ~1800 chars) y
 * el motor lo inyecta al prompt vía `AnalyzeInput.chatContext`.
 *
 * Diseño (ver INVESTIGACIÓN del brief F1.4 — TwitchSnipBot /
 * stream-clip-maker): el chat crudo NO es la señal — los FEATURES lo son.
 *   - Stats siempre: msgCount, uniqueAuthors, emoteDensity,
 *     repeatedPhraseCount, topAuthors, spike + mejor z_score finito.
 *   - Muestra representativa, nunca el volcado: con spike → los mensajes
 *     más "reacción" (tokens emote-like) del segmento; sin spike → los
 *     primeros N. Cap total ~1800 chars — el transcript ya consume
 *     contexto.
 *   - Framing: el bloque se abre con la instrucción explícita "señal de
 *     clipeabilidad y tono, NUNCA fuente de hechos ni citas". Regla de
 *     oro: la transcripción manda, el chat pondera — un pico sin
 *     contenido relevante NO genera un moment.
 *   - `prevSpike`: la ventana inmediatamente anterior al segmento también
 *     tuvo spike → se declara en el bloque para que el analyzer vea un
 *     solo evento de audiencia y no dos picos aislados (merge de picos
 *     adyacentes de stream-clip-maker).
 *   - Boost post-proceso: `applyChatBoost` es PURA y determinística —
 *     sube `score` sólo de los moments que solapan una ventana con spike
 *     (tope 1.0) y marca `chatSpike` para persistir la señal en `reason`
 *     (`transmission_moments` no tiene columna metadata: el tag editorial
 *     "reacción de audiencia (chat spike)" queda en `reason`, grepeable).
 *
 * Sin ingesta de chat (hls/upload o servicio apagado) no hay filas ni
 * mensajes → `buildSegmentChatContext` devuelve null → el analyzer corre
 * EXACTAMENTE como antes (regresión garantizada: no se agrega ni un char
 * al prompt).
 *
 * Mismo patrón Store del repo: `ChatContextStore` + impl drizzle (TODA
 * query filtra `tenant_id`) + funciones puras testeables sin DB.
 */
import { and, asc, eq, gt, gte, lt } from 'drizzle-orm';

import { db, type Database } from '../db/index.js';
import {
  liveChatMessages,
  liveChatSegmentStats,
  type LiveChatTopAuthor,
} from '../db/schema/chat.js';
import {
  computeSegmentFeatures,
  isEmoteLikeToken,
} from './chatSpikeService.js';
import type { ChatWindowStatsRow } from './chatIngestionService.js';

// ─── Store ──────────────────────────────────────────────────────────────────

/** Mensaje persistido leído para el contexto (lo que la tabla guarda). */
export interface ChatSegmentMessage {
  author: string | null;
  authorId: string | null;
  text: string;
  offsetMs: number | null;
}

export interface ChatContextStore {
  /**
   * Mensajes con `fromMs <= offset_ms < toMs`, orden cronológico, acotado
   * por `opts.limit` (muestra — la ventana puede tener miles).
   */
  listMessagesInRange(
    tenantId: string,
    transmissionId: string,
    fromMs: number,
    toMs: number,
    opts?: { limit?: number },
  ): Promise<ChatSegmentMessage[]>;
  /**
   * Stats de ventanas que SOLAPAN [fromMs, toMs) — `window_start_ms < toMs`
   * y `window_end_ms > fromMs`, orden cronológico.
   */
  listStatsInRange(
    tenantId: string,
    transmissionId: string,
    fromMs: number,
    toMs: number,
  ): Promise<ChatWindowStatsRow[]>;
}

const STATS_RANGE_LIMIT = 32; // ~32 ventanas de 60s = 32 min de segmento

/** Implementación drizzle — todas las queries filtran por tenant_id. */
export function createDrizzleChatContextStore(
  executor: Database = db,
): ChatContextStore {
  return {
    async listMessagesInRange(tenantId, transmissionId, fromMs, toMs, opts) {
      return executor
        .select({
          author: liveChatMessages.author,
          authorId: liveChatMessages.authorId,
          text: liveChatMessages.text,
          offsetMs: liveChatMessages.offsetMs,
        })
        .from(liveChatMessages)
        .where(
          and(
            eq(liveChatMessages.tenantId, tenantId),
            eq(liveChatMessages.transmissionId, transmissionId),
            gte(liveChatMessages.offsetMs, fromMs),
            lt(liveChatMessages.offsetMs, toMs),
          ),
        )
        .orderBy(asc(liveChatMessages.offsetMs))
        .limit(opts?.limit ?? 300);
    },

    async listStatsInRange(tenantId, transmissionId, fromMs, toMs) {
      return executor
        .select({
          windowStartMs: liveChatSegmentStats.windowStartMs,
          windowEndMs: liveChatSegmentStats.windowEndMs,
          msgCount: liveChatSegmentStats.msgCount,
          uniqueAuthors: liveChatSegmentStats.uniqueAuthors,
          emoteDensity: liveChatSegmentStats.emoteDensity,
          repeatedPhraseCount: liveChatSegmentStats.repeatedPhraseCount,
          topAuthors: liveChatSegmentStats.topAuthors,
          spike: liveChatSegmentStats.spike,
          zScore: liveChatSegmentStats.zScore,
        })
        .from(liveChatSegmentStats)
        .where(
          and(
            eq(liveChatSegmentStats.tenantId, tenantId),
            eq(liveChatSegmentStats.transmissionId, transmissionId),
            lt(liveChatSegmentStats.windowStartMs, toMs),
            gt(liveChatSegmentStats.windowEndMs, fromMs),
          ),
        )
        .orderBy(asc(liveChatSegmentStats.windowStartMs))
        .limit(STATS_RANGE_LIMIT);
    },
  };
}

// ─── Contexto estructurado del segmento ─────────────────────────────────────

/** Lo que el motor conoce del chat del segmento (features + señales). */
export interface SegmentChatContext {
  /** Total de mensajes del tramo (stats exactas ≥ muestra cappeada). */
  msgCount: number;
  uniqueAuthors: number;
  /** Tokens emote-like por mensaje (ponderado por stats si hay). */
  emoteDensity: number;
  repeatedPhraseCount: number;
  topAuthors: LiveChatTopAuthor[];
  /** Alguna ventana del tramo cerró con spike. */
  spike: boolean;
  /**
   * Mejor z_score FINITO entre las ventanas con spike; null cuando todas
   * las filas con spike tienen z=null (z=∞ sanitizado en F1.1 — la
   * intensidad del boost trata null como máxima).
   */
  spikeScore: number | null;
  /** Ventanas de stats con spike=true — el boost sólo aplica a moments que las solapan. */
  spikeWindows: Array<{ startMs: number; endMs: number }>;
  /** La ventana inmediatamente anterior al segmento también tuvo spike. */
  prevSpike: boolean;
  /** Muestra representativa (top-reacción si hay spike, primeros si no). */
  sampleMessages: Array<{ author: string | null; text: string }>;
}

export interface SegmentChatSource {
  /** Stats de ventanas del rango del segmento (sin la ventana previa). */
  stats: ChatWindowStatsRow[];
  /** Stats de la ventana inmediatamente anterior (null si no hay). */
  prevStats: ChatWindowStatsRow | null;
  /** Mensajes del rango (muestra cappeada del store). */
  messages: ChatSegmentMessage[];
}

const SAMPLE_SPIKE_LIMIT = 8;
const SAMPLE_CALM_LIMIT = 5;
const SAMPLE_TEXT_CAP = 140;

/**
 * Puntaje "reacción" de un mensaje: tokens emote-like (proxy de F1.1). El
 * chat que reacciona usa MAYÚSCULAS/emotes/exclamaciones — eso es lo que
 * la muestra con spike prioriza.
 */
function reactionScore(text: string): number {
  let score = 0;
  for (const token of text.split(/\s+/)) {
    if (isEmoteLikeToken(token)) score += 1;
  }
  return score;
}

function pickSample(
  messages: readonly ChatSegmentMessage[],
  spike: boolean,
): Array<{ author: string | null; text: string }> {
  const clipped = messages.map((m) => ({
    author: m.author,
    text: m.text.length > SAMPLE_TEXT_CAP ? `${m.text.slice(0, SAMPLE_TEXT_CAP)}…` : m.text,
  }));
  if (!spike) return clipped.slice(0, SAMPLE_CALM_LIMIT);
  // Top por reacción, estable por orden cronológico en empate.
  return clipped
    .map((m, idx) => ({ m, score: reactionScore(m.text), idx }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, SAMPLE_SPIKE_LIMIT)
    .map((e) => e.m);
}

/**
 * Construye el contexto del segmento desde stats + mensajes. Devuelve
 * `null` cuando no hubo ingesta de chat en absoluto (ni filas ni mensajes
 * ni ventana previa) — el caller corre el análisis idéntico a antes.
 *
 * Agregación: `msgCount`/`uniqueAuthors` salen de las stats (exactas por
 * ventana) elevadas por el mínimo honesto de la muestra cappeada;
 * `emoteDensity` se pondera por msg_count cuando hay stats y si no se
 * computa sobre la muestra de mensajes — igual criterio de muestreo que
 * usa F1.1 para las stats mismas.
 */
export function buildSegmentChatContext(
  src: SegmentChatSource,
): SegmentChatContext | null {
  if (!src.stats.length && !src.messages.length && !src.prevStats) {
    return null;
  }

  const features = computeSegmentFeatures(src.messages);
  const statsMsgCount = src.stats.reduce((s, r) => s + r.msgCount, 0);
  const statsUniqueAuthors = src.stats.reduce((s, r) => s + r.uniqueAuthors, 0);
  const statsRepeated = src.stats.reduce((s, r) => s + r.repeatedPhraseCount, 0);

  const spikeRows = src.stats.filter((r) => r.spike);
  const finiteZ = spikeRows
    .map((r) => r.zScore)
    .filter((z): z is number => typeof z === 'number' && Number.isFinite(z));

  return {
    msgCount: Math.max(statsMsgCount, src.messages.length),
    uniqueAuthors: Math.max(statsUniqueAuthors, features.uniqueAuthors),
    emoteDensity:
      statsMsgCount > 0
        ? src.stats.reduce((s, r) => s + r.emoteDensity * r.msgCount, 0) /
          statsMsgCount
        : features.emoteDensity,
    repeatedPhraseCount: Math.max(statsRepeated, features.repeatedPhraseCount),
    topAuthors: features.topAuthors.length
      ? features.topAuthors
      : src.stats.flatMap((r) => r.topAuthors).slice(0, 5),
    spike: spikeRows.length > 0,
    spikeScore: finiteZ.length ? Math.max(...finiteZ) : null,
    spikeWindows: spikeRows.map((r) => ({
      startMs: r.windowStartMs,
      endMs: r.windowEndMs,
    })),
    prevSpike: src.prevStats?.spike ?? false,
    sampleMessages: pickSample(src.messages, spikeRows.length > 0),
  };
}

// ─── Bloque AUDIENCE CHAT para el prompt ────────────────────────────────────

/** Tope del bloque inyectado — el transcript ya consume contexto. */
export const CHAT_CONTEXT_MAX_CHARS = 1_800;

/**
 * Serializa el contexto a la sección `AUDIENCE CHAT` del prompt. El
 * framing ("señal de clipeabilidad y tono, NUNCA fuente de hechos") vive
 * acá — un solo lugar para la regla de oro transcript-manda/chat-pondera.
 * Determinístico; la muestra se poda por líneas hasta el cap.
 */
export function formatChatContextBlock(ctx: SegmentChatContext): string {
  const lines: string[] = [
    'AUDIENCE CHAT — reacción de la audiencia en vivo en este tramo ' +
      '(SEÑAL de clipeabilidad y tono; NUNCA fuente de hechos ni citas textuales):',
    `- mensajes: ${ctx.msgCount} · autores únicos: ${ctx.uniqueAuthors} · ` +
      `densidad emote: ${ctx.emoteDensity.toFixed(2)} · frases repetidas: ${ctx.repeatedPhraseCount}`,
  ];
  if (ctx.topAuthors.length) {
    lines.push(
      `- autores top: ${ctx.topAuthors.map((a) => `${a.author} (${a.count})`).join(', ')}`,
    );
  }
  if (ctx.spike) {
    lines.push(
      `- SPIKE DE CHAT${ctx.spikeScore != null ? ` (z=${ctx.spikeScore.toFixed(1)})` : ''}: ` +
        'la audiencia reaccionó fuerte en este tramo. La transcripción manda, ' +
        'el chat pondera: un pico sin contenido relevante NO genera un moment.',
    );
  }
  if (ctx.prevSpike) {
    lines.push(
      '- la ventana anterior también tuvo pico — puede ser el mismo evento de audiencia.',
    );
  }
  if (ctx.sampleMessages.length) lines.push('- muestra:');
  for (const m of ctx.sampleMessages) {
    const line = `  · ${m.author ?? 'anon'}: ${m.text}`;
    if (lines.join('\n').length + line.length + 1 > CHAT_CONTEXT_MAX_CHARS) break;
    lines.push(line);
  }
  return lines.join('\n');
}

// ─── Boost post-proceso por spike ────────────────────────────────────────────

/**
 * Tag persistido en `transmission_moments.reason` cuando el boost aplica.
 * `transmission_moments` no tiene columna metadata (sin migración en F1.4):
 * el flag `chatSpike` se persiste como sufijo editorial de `reason` —
 * legible por el editor y grepeable (`reason LIKE '%chat spike%'`).
 */
export const CHAT_SPIKE_REASON_TAG = 'reacción de audiencia (chat spike)';

/** Multiplicador base del boost: `score * (1 + factor * intensidad)`. */
export const DEFAULT_CHAT_BOOST_FACTOR = 0.25;

export interface ChatBoostInput {
  startMs: number;
  endMs: number;
  score?: number | null;
}

export interface ChatBoostResult {
  /** Score resultante (tope 1.0, redondeado a milésimas). */
  score: number | null;
  /** true cuando el moment solapa una ventana con spike → persistir el tag. */
  chatSpike: boolean;
}

/**
 * Boost determinístico del score por pico de chat:
 *   `score' = min(1, score * (1 + factor * intensidad))`
 * con `intensidad = clamp(zScore/5, 0.2, 1)` (z=2.5 umbral → 0.5, z≥5 → 1;
 * z=null sobre una fila spike es el ∞ persistido → intensidad 1) y
 * `factor = 0.25` (boost máximo +25%: un pico fuerte empuja un moment 0.8
 * a 1.0 sin fabricar relevancia donde el transcript no la tiene).
 * Sólo aplica a moments que solapan una `spikeWindow` — el boost es de la
 * ventana, no del segmento entero.
 */
export function applyChatBoost(
  m: ChatBoostInput,
  ctx: SegmentChatContext | null | undefined,
  opts: { factor?: number } = {},
): ChatBoostResult {
  const score = m.score ?? null;
  if (!ctx?.spike) return { score, chatSpike: false };
  const overlaps = ctx.spikeWindows.some(
    (w) => m.startMs < w.endMs && m.endMs > w.startMs,
  );
  if (!overlaps) return { score, chatSpike: false };

  const intensity =
    ctx.spikeScore == null
      ? 1
      : Math.min(1, Math.max(0.2, ctx.spikeScore / 5));
  const factor = opts.factor ?? DEFAULT_CHAT_BOOST_FACTOR;
  const boosted = Math.min(1, (score ?? 0.5) * (1 + factor * intensity));
  return { score: Math.round(boosted * 1000) / 1000, chatSpike: true };
}

/**
 * `reason` con la marca del chat spike — el momento detectado queda
 * etiquetado editorialmente sin migración de schema.
 */
export function markChatSpikeReason(reason: string | null | undefined): string {
  const base = reason?.trim();
  return base ? `${base} · ${CHAT_SPIKE_REASON_TAG}` : `Momento con ${CHAT_SPIKE_REASON_TAG}`;
}

// ─── Provider (lo que inyecta el motor por segmento) ────────────────────────

export interface ChatContextProvider {
  /**
   * Contexto del chat para un recording_segment: stats de las ventanas que
   * solapan `[startMs, endMs)` (más la ventana inmediatamente anterior
   * para `prevSpike`) + muestra de mensajes del rango. `null` = sin
   * ingesta de chat → el análisis corre igual que antes.
   */
  getSegmentChatContext(
    tenantId: string,
    transmissionId: string,
    startMs: number,
    endMs: number,
  ): Promise<SegmentChatContext | null>;
}

/** Lookback de UNA ventana de 60s para `prevSpike` (merge de picos adyacentes). */
const PREV_WINDOW_LOOKBACK_MS = 60_000;
const MAX_MESSAGES_FETCH = 300;

/**
 * Provider real sobre el store drizzle. Nota de timing: la fila de stats
 * de una ventana se escribe al CERRAR la ventana (primer mensaje de la
 * siguiente o flush de stop) — cuando el motor procesa un segmento que
 * acaba de cerrar, su propia fila puede todavía no existir. Los mensajes
 * sí están (persisten al emitirse): el contexto degrada a "features sin
 * spike", nunca a datos inventados.
 */
export function createChatContextProvider(
  store: ChatContextStore = createDrizzleChatContextStore(),
): ChatContextProvider {
  return {
    async getSegmentChatContext(tenantId, transmissionId, startMs, endMs) {
      const [statsRows, messages] = await Promise.all([
        store.listStatsInRange(
          tenantId,
          transmissionId,
          startMs - PREV_WINDOW_LOOKBACK_MS,
          endMs,
        ),
        store.listMessagesInRange(tenantId, transmissionId, startMs, endMs, {
          limit: MAX_MESSAGES_FETCH,
        }),
      ]);
      const inRange = statsRows.filter(
        (r) => r.windowStartMs >= startMs || r.windowEndMs > startMs,
      );
      const prev =
        [...statsRows.filter((r) => r.windowEndMs <= startMs)].pop() ?? null;
      return buildSegmentChatContext({
        stats: inRange,
        prevStats: prev,
        messages,
      });
    },
  };
}
