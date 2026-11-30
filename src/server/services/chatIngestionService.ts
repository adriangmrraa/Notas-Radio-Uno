/**
 * chatIngestionService — ingesta de comentarios de chat en vivo (F1.1).
 *
 * Infraestructura base para la señal de chat del analyzer (F1.4) y la Live
 * Room: tabla `live_chat_messages` + `live_chat_segment_stats`, contrato
 * `ChatIngester` por plataforma y registry `CHAT_INGESTERS` keyed por
 * `StreamSourceKind`.
 *
 * Piezas:
 *   - `ChatIngester`       — start/stop por plataforma. Las fábricas viven en
 *     `CHAT_INGESTERS`: youtube/twitch/kick → `null` hasta que su slice las
 *     implemente (F1.2 youtube, F1.3 twitch); hls/upload → `null` = la
 *     fuente no tiene chat que ingerir → status `unsupported`.
 *   - Store drizzle + memory para tests — TODA query filtra por tenant_id.
 *   - Ventanas de 60s: cada mensaje persistido alimenta un tracker en
 *     memoria por transmisión; al cerrarse la ventana se computan los
 *     features (`chatSpikeService`, puro) y se persiste una fila en
 *     `live_chat_segment_stats` con `spike`/`z_score` vs el baseline de las
 *     ventanas previas de la MISMA transmisión. Las ventanas sin mensajes
 *     también escriben fila (msg_count=0) — el baseline honesto.
 *   - Ciclo de vida: `startForTransmission` lo llama `streamRecorderService`
 *     cuando la corrida pasa a `live`; `stopForTransmission` al finalizar
 *     la captura. Todo fire-and-forget: un fallo de chat NUNCA bloquea ni
 *     rompe la grabación/análisis.
 *
 * Dedupe: `external_id` de plataforma + índice único
 * (transmission_id, platform, external_id) — el polling repite páginas y el
 * segundo insert devuelve 'duplicate' sin error.
 *
 * Emisión socket (F1.5): cada mensaje NUEVO persistido también encola un
 * batch `live_chat` hacia los rooms `transmission:{id}` + `tenant:{id}` —
 * nunca un emit por mensaje: el servicio agrupa la ráfaga del poll en una
 * ventana corta (`chatBatchMs`, default 1.5s) con cap por emit
 * (`chatBatchMax`). Cuando el detector marca spike en una ventana cerrada
 * del tracker EN VIVO se emite `live_chat_spike` por los mismos rooms —
 * `recordChatWindowStats` (manual/backfill) no emite: una ventana
 * histórica no debe prender el badge de la sala. Los duplicados NO se
 * reemiten (ya viajaron cuando se insertaron). `initChatIngestionService`
 * recibe el `io` del proceso — mismo patrón `ioRef` que liveAlertsService.
 */
import { and, desc, eq, lt, or } from 'drizzle-orm';
import type { Server } from 'socket.io';

import type {
  LiveChatBatchEvent,
  LiveChatMessage,
  LiveChatSpikeEvent,
} from '../../shared/types.js';
import { db, type Database } from '../db/index.js';
import {
  liveChatMessages,
  liveChatSegmentStats,
  type LiveChatTopAuthor,
} from '../db/schema/chat.js';
import { detectStreamSource, type StreamSourceKind } from '../lib/streamSources.js';
import { log } from '../lib/logger.js';
import {
  aggregateChatMessages,
  authorKeyOf,
  computeWindowFeatures,
  detectChatSpike,
  type ChatWindowAggregate,
  type FeatureOptions,
  type SpikeOptions,
} from './chatSpikeService.js';
import { createYoutubeChatIngester } from './youtubeChatIngester.js';
import { createTwitchChatIngester } from './twitchChatIngester.js';

// ─── Tipos públicos ─────────────────────────────────────────────────────────

/** Status posibles del arranque de ingesta para UNA transmisión. */
export type ChatIngestStatus =
  /** El ingester está corriendo y polleando. */
  | 'active'
  /** La fuente no tiene ingester (hls/upload) o está deshabilitada por env. */
  | 'unsupported'
  /** El ingester existe pero falta configuración (p.ej. API key futura). */
  | 'unconfigured'
  /** No hay chat accesible ahora (sin chat, privado, IP bloqueada, no es live). */
  | 'unavailable'
  /** Fallo interno del ingester — la transmisión sigue sin chat. */
  | 'error';

/** Mensaje normalizado que un ingester entrega al servicio. */
export interface IncomingChatMessage {
  /** Id del mensaje en la plataforma (dedupe). null/undefined = sin dedupe. */
  externalId?: string | null;
  /** Display name del autor. */
  author?: string | null;
  /** Id externo del autor (channel id, user id) cuando existe. */
  authorId?: string | null;
  text: string;
  /** Timestamp del mensaje según la plataforma. Default: ahora (received_at). */
  sentAt?: Date | null;
}

/** Fetch mínimo inyectable — los ingesters no usan axios ni nada pesado. */
export interface ChatFetchResponse {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface ChatFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type ChatFetch = (
  url: string,
  init?: ChatFetchInit,
) => Promise<ChatFetchResponse>;

/** Dependencias que recibe la fábrica de cada ingester (fetch/sleep/now/env). */
export interface ChatIngesterDeps {
  fetchImpl?: ChatFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface ChatIngestContext {
  tenantId: string;
  transmissionId: string;
  /** URL ORIGINAL de la fuente (watch/channel/twitch — NO la resuelta HLS). */
  streamUrl: string;
  /** URL directa resuelta por yt-dlp (contexto; puede ser inútil para chat). */
  resolvedStreamUrl?: string | null;
  /** Ancla wall-clock del inicio de la transmisión (offset_ms de mensajes). */
  startedAt?: Date | null;
  /**
   * Persiste un mensaje normalizado: el servicio liga tenant/transmission/
   * platform, calcula offset_ms y deduplica. Nunca rechaza — los errores se
   * loguean adentro.
   */
  emit(msg: IncomingChatMessage): Promise<void>;
}

export interface ChatIngesterStartResult {
  status: Exclude<ChatIngestStatus, 'unsupported'>;
  reason?: string;
}

/**
 * Contrato por plataforma. `start` resuelve la sesión de chat y devuelve
 * `active` con el polling corriendo en background (o el status de
 * degradación). `stop` es idempotente y nunca debe lanzar.
 */
export interface ChatIngester {
  readonly kind: StreamSourceKind;
  start(ctx: ChatIngestContext): Promise<ChatIngesterStartResult>;
  stop(): Promise<void>;
}

export type ChatIngesterFactory = (deps?: ChatIngesterDeps) => ChatIngester;

export interface StartChatInput {
  tenantId: string;
  transmissionId: string;
  /** URL original de la fuente — de acá sale el StreamSourceKind. */
  streamUrl: string;
  resolvedStreamUrl?: string | null;
  startedAt?: Date | null;
}

export interface ChatStartResult {
  status: ChatIngestStatus;
  platform: StreamSourceKind;
  reason?: string;
}

// ─── Store ──────────────────────────────────────────────────────────────────

export interface NewChatMessage {
  tenantId: string;
  transmissionId: string;
  platform: string;
  externalId: string | null;
  author: string | null;
  authorId: string | null;
  text: string;
  sentAt: Date;
  receivedAt: Date;
  offsetMs: number | null;
}

export type InsertChatResult = 'inserted' | 'duplicate';

/** Fila de stats devuelta por el store (más reciente primero). */
export interface ChatWindowStatsRow {
  windowStartMs: number;
  windowEndMs: number;
  msgCount: number;
  uniqueAuthors: number;
  emoteDensity: number;
  repeatedPhraseCount: number;
  topAuthors: LiveChatTopAuthor[];
  spike: boolean;
  zScore: number | null;
}

export interface NewChatWindowStats {
  tenantId: string;
  transmissionId: string;
  windowStartMs: number;
  windowEndMs: number;
  msgCount: number;
  uniqueAuthors: number;
  emoteDensity: number;
  repeatedPhraseCount: number;
  topAuthors: LiveChatTopAuthor[];
  spike: boolean;
  zScore: number | null;
}

/** Fila de `live_chat_messages` para el historial de la Live Room (F1.5). */
export interface ChatMessageRow {
  /** Id interno — cursor de paginación (`beforeId`), no va a eventos socket. */
  id: string;
  platform: string;
  externalId: string | null;
  author: string | null;
  authorId: string | null;
  text: string;
  sentAt: Date;
  offsetMs: number | null;
}

export interface ChatIngestionStore {
  /**
   * Inserta un mensaje; 'duplicate' cuando el índice único
   * (transmission_id, platform, external_id) ya lo tenía — nunca lanza por
   * dedupe.
   */
  insertMessage(v: NewChatMessage): Promise<InsertChatResult>;
  /** Idempotente por (transmission_id, window_start_ms) — ON CONFLICT DO NOTHING. */
  insertSegmentStats(v: NewChatWindowStats): Promise<void>;
  /** Stats de una transmisión, más reciente primero. TODAS filtran tenant. */
  listSegmentStats(
    tenantId: string,
    transmissionId: string,
    opts?: { limit?: number },
  ): Promise<ChatWindowStatsRow[]>;
  /**
   * Historial del chat de una transmisión — más reciente primero (DESC por
   * sent_at, id como tiebreaker). `before` es el cursor de paginación hacia
   * atrás: con `beforeId` se compara la tupla (sent_at, id) < (before,
   * beforeId) — sin él, las filas que empatan en sent_at con `before` se
   * descartan (compat: comportamiento anterior al cursor compuesto).
   * TODAS las queries filtran tenant.
   */
  listMessages(
    tenantId: string,
    transmissionId: string,
    opts?: { limit?: number; before?: Date; beforeId?: string },
  ): Promise<ChatMessageRow[]>;
}

/** Implementación drizzle — todas las queries filtran por tenant_id. */
export function createDrizzleChatStore(executor: Database = db): ChatIngestionStore {
  return {
    async insertMessage(v) {
      const rows = await executor
        .insert(liveChatMessages)
        .values({
          tenantId: v.tenantId,
          transmissionId: v.transmissionId,
          platform: v.platform,
          externalId: v.externalId,
          author: v.author,
          authorId: v.authorId,
          text: v.text,
          sentAt: v.sentAt,
          receivedAt: v.receivedAt,
          offsetMs: v.offsetMs,
        })
        .onConflictDoNothing()
        .returning({ id: liveChatMessages.id });
      return rows.length > 0 ? 'inserted' : 'duplicate';
    },

    async insertSegmentStats(v) {
      await executor
        .insert(liveChatSegmentStats)
        .values({
          tenantId: v.tenantId,
          transmissionId: v.transmissionId,
          windowStartMs: v.windowStartMs,
          windowEndMs: v.windowEndMs,
          msgCount: v.msgCount,
          uniqueAuthors: v.uniqueAuthors,
          emoteDensity: v.emoteDensity,
          repeatedPhraseCount: v.repeatedPhraseCount,
          topAuthors: v.topAuthors,
          spike: v.spike,
          zScore: v.zScore,
        })
        .onConflictDoNothing();
    },

    async listSegmentStats(tenantId, transmissionId, opts) {
      const rows = await executor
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
          ),
        )
        .orderBy(desc(liveChatSegmentStats.windowStartMs))
        .limit(opts?.limit ?? 60);
      return rows;
    },

    async listMessages(tenantId, transmissionId, opts) {
      // Cursor compuesto (sent_at, id) < (before, beforeId): sin beforeId se
      // pierden las filas que empatan en sent_at con el cursor.
      const cursorFilter = opts?.before
        ? opts.beforeId
          ? or(
              lt(liveChatMessages.sentAt, opts.before),
              and(
                eq(liveChatMessages.sentAt, opts.before),
                lt(liveChatMessages.id, opts.beforeId),
              ),
            )
          : lt(liveChatMessages.sentAt, opts.before)
        : undefined;
      return executor
        .select({
          id: liveChatMessages.id,
          platform: liveChatMessages.platform,
          externalId: liveChatMessages.externalId,
          author: liveChatMessages.author,
          authorId: liveChatMessages.authorId,
          text: liveChatMessages.text,
          sentAt: liveChatMessages.sentAt,
          offsetMs: liveChatMessages.offsetMs,
        })
        .from(liveChatMessages)
        .where(
          and(
            eq(liveChatMessages.tenantId, tenantId),
            eq(liveChatMessages.transmissionId, transmissionId),
            ...(cursorFilter ? [cursorFilter] : []),
          ),
        )
        // sent_at + id como tiebreaker estable para páginas consecutivas.
        .orderBy(desc(liveChatMessages.sentAt), desc(liveChatMessages.id))
        .limit(opts?.limit ?? 100);
    },
  };
}

// ─── Registry de ingesters por fuente ───────────────────────────────────────

/**
 * Registry ÚNICO de ingesters de chat por `StreamSourceKind`. Las fuentes de
 * plataforma cuyo slice aún no implementó chat quedan en `null` → el servicio
 * reporta `unsupported` y la transmisión sigue igual (degradación limpia).
 * F1.2 registra YouTube; F1.3 Twitch; Kick queda sin chat planeado por ahora.
 */
export const CHAT_INGESTERS: Record<StreamSourceKind, ChatIngesterFactory | null> = {
  youtube: createYoutubeChatIngester, // F1.2 — innertube + fallback Data API
  twitch: createTwitchChatIngester, // F1.3 — IRC anónimo justinfan (+OAuth opcional)
  kick: null,
  hls: null, // stream directo: no hay chat que ingerir
  upload: null, // VOD subido: no hay live chat (replay = futuro, yt-dlp)
  article: null, // F2.1 — un artículo no tiene live ni chat
};

/** `CHAT_INGESTION_ENABLED=false|0` apaga toda la ingesta de chat. */
export function chatIngestionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CHAT_INGESTION_ENABLED?.trim().toLowerCase();
  return raw !== 'false' && raw !== '0';
}

// ─── Tracker de ventanas de 60s ─────────────────────────────────────────────

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_WINDOW_TEXTS = 5_000;

interface WindowAccum {
  msgCount: number;
  authorCounts: Map<string, number>;
  texts: string[];
}

interface TrackerOpts {
  windowMs: number;
  /** Offset (ms desde started_at) en que EMPIEZA la cobertura del tracker. */
  coverageStartOffsetMs: number;
  /** Textos máximos retenidos por ventana (features de texto = muestra). */
  maxTexts: number;
  /** Flushea una ventana cerrada — el servicio computa features+spike+insert. */
  onFlush(
    windowStartMs: number,
    windowEndMs: number,
    agg: ChatWindowAggregate,
  ): Promise<void>;
}

interface ChatWindowTracker {
  note(offsetMs: number, msg: { author: string | null; authorId: string | null; text: string }): void;
  /** Flushea la ventana abierta actual (stop) — await-able, nunca lanza. */
  flushOpen(): Promise<void>;
  /**
   * Mensajes descartados por llegar fuera de cobertura: offset anterior al
   * arranque del tracker o a una ventana ya flusheada (reentrega tardía).
   * Contador observability — se loguea en `stopForTransmission`.
   */
  readonly droppedLate: number;
}

/**
 * Acumulador por ventanas de `windowMs` alineadas al started_at de la
 * transmisión (misma convención offset_ms que los segmentos del recorder).
 *
 * - Los mensajes se agregan en memoria (msgCount exacto + authorCounts +
 *   muestra de textos acotada).
 * - Una ventana se considera CERRADA cuando llega un mensaje de una ventana
 *   posterior; el flush es async y serializado por cadena de promesas (el
 *   baseline de la ventana N+1 incluye la fila de la N).
 * - `coverageStartOffsetMs` marca dónde empieza la cobertura real (≈ offset
 *   del arranque del ingester): las ventanas anteriores NO se flushean como
 *   ceros — son "desconocidas", no "silenciosas" (p.ej. tras una reanudación
 *   de grabación el hueco queda honesto, sin filas).
 */
function createWindowTracker(opts: TrackerOpts): ChatWindowTracker {
  const { windowMs, coverageStartOffsetMs, maxTexts, onFlush } = opts;
  const coverageStartIdx = Math.max(
    0,
    Math.floor(Math.max(0, coverageStartOffsetMs) / windowMs),
  );
  // Última ventana ya flusheada (o "reclamada"). Antes de coverageStartIdx.
  let flushedThrough = coverageStartIdx - 1;
  let maxIdx: number | null = null;
  const accums = new Map<number, WindowAccum>();
  let chain: Promise<void> = Promise.resolve();
  let droppedLateCount = 0;

  function getAccum(idx: number): WindowAccum {
    let a = accums.get(idx);
    if (!a) {
      a = { msgCount: 0, authorCounts: new Map(), texts: [] };
      accums.set(idx, a);
    }
    return a;
  }

  function enqueueFlush(idx: number): Promise<void> {
    chain = chain.then(async () => {
      const a = accums.get(idx);
      accums.delete(idx);
      const agg: ChatWindowAggregate = a
        ? {
            msgCount: a.msgCount,
            authorCounts: a.authorCounts,
            texts: a.texts,
          }
        : { msgCount: 0, authorCounts: new Map<string, number>(), texts: [] };
      try {
        await onFlush(idx * windowMs, (idx + 1) * windowMs, agg);
      } catch (err) {
        log.error('[chat] flush de ventana falló', {
          windowStartMs: idx * windowMs,
          err,
        });
      }
    });
    return chain;
  }

  return {
    get droppedLate() {
      return droppedLateCount;
    },

    note(offsetMs, msg) {
      const idx = Math.floor(Math.max(0, offsetMs) / windowMs);
      // Fuera de cobertura real (previo al arranque del tracker) o de una
      // ventana ya flusheada (reentrega tardía): contarlo sería mentira en
      // el baseline — se descarta y se contabiliza.
      if (idx < coverageStartIdx || idx <= flushedThrough) {
        droppedLateCount += 1;
        return;
      }
      const a = getAccum(idx);
      a.msgCount += 1;
      const key = authorKeyOf({ author: msg.author, authorId: msg.authorId });
      a.authorCounts.set(key, (a.authorCounts.get(key) ?? 0) + 1);
      if (a.texts.length < maxTexts) a.texts.push(msg.text);
      if (maxIdx === null || idx > maxIdx) maxIdx = idx;
      // Todas las ventanas anteriores a la actual ya cerraron: flush en
      // orden (las vacías escriben fila con msg_count=0 — baseline honesto).
      while (flushedThrough + 1 <= maxIdx - 1) {
        const w = flushedThrough + 1;
        flushedThrough = w;
        void enqueueFlush(w);
      }
    },

    async flushOpen() {
      if (maxIdx !== null && maxIdx > flushedThrough) {
        const w = maxIdx;
        flushedThrough = w;
        await enqueueFlush(w);
      }
      await chain;
    },
  };
}

// ─── Dependencias del servicio ──────────────────────────────────────────────

export interface ChatIngestionServiceDeps {
  store?: ChatIngestionStore;
  /** Override del registry (tests). Default `CHAT_INGESTERS`. */
  ingesterFactories?: Record<StreamSourceKind, ChatIngesterFactory | null>;
  /** Se reenvían a las fábricas de ingesters (fetch/sleep/now/env). */
  fetchImpl?: ChatFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Tamaño de ventana de stats en ms. Default 60_000 (segmentSeconds default). */
  windowMs?: number;
  /** Textos máximos por ventana para features (muestra). Default 5000. */
  maxWindowTexts?: number;
  /** Opciones del spike detector (baseline, umbral, pisos). */
  spikeOpts?: SpikeOptions;
  /** Opciones de features (topAuthors, minRepeat, ngramas). */
  featureOpts?: FeatureOptions;
  /** `false` desactiva toda la ingesta (equivale a CHAT_INGESTION_ENABLED=0). */
  enabled?: boolean;
  /**
   * Emisor del evento `live_chat` (F1.5) — en prod el `io` real vía
   * `initChatIngestionService`; en tests, un stub. Rooms:
   * `transmission:{id}` + `tenant:{id}`.
   */
  emitChatBatch?: (event: LiveChatBatchEvent) => void;
  /** Emisor del evento `live_chat_spike` (F1.5) — mismos rooms. */
  emitChatSpike?: (event: LiveChatSpikeEvent) => void;
  /**
   * Ventana de batching del emit `live_chat` en ms: la ráfaga de mensajes
   * de un poll se agrupa en UN emit. Default 1_500.
   */
  chatBatchMs?: number;
  /** Cap de mensajes por emit — una ráfaga gigante se parte. Default 200. */
  chatBatchMax?: number;
}

interface ActiveChat {
  tenantId: string;
  transmissionId: string;
  kind: StreamSourceKind;
  ingester: ChatIngester;
}

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

// ─── Emisión socket (F1.5) ──────────────────────────────────────────────────

/**
 * `io` del proceso — mismo patrón `ioRef` que `initLiveAlertsService`. Se
 * lee en el momento del emit, no al crear el servicio: el singleton del
 * módulo queda listo antes de que index.ts lo inicialice.
 */
let ioRef: Server | null = null;

export function initChatIngestionService(io: Server): void {
  ioRef = io;
}

/** Rooms destino de los eventos de chat — mismo fanout que `transmission:status`. */
function emitToChatRooms(event: LiveChatBatchEvent | LiveChatSpikeEvent, name: string): void {
  ioRef
    ?.to(`transmission:${event.transmissionId}`)
    .to(`tenant:${event.tenantId}`)
    .emit(name, event);
}

// Batching del evento `live_chat`: los mensajes nuevos de un poll del
// ingester llegan en ráfaga (ctx.emit por mensaje); una ventana corta los
// agrupa en UN emit — el panel se siente en vivo sin un emit por mensaje.
const DEFAULT_CHAT_BATCH_MS = 1_500;
const DEFAULT_CHAT_BATCH_MAX = 200;

/** Batch pendiente de emitir para una transmisión activa. */
interface PendingChatBatch {
  tenantId: string;
  transmissionId: string;
  platform: string;
  messages: LiveChatMessage[];
  timer: ReturnType<typeof setTimeout> | null;
}

// ─── Servicio ───────────────────────────────────────────────────────────────

export function createChatIngestionService(deps: ChatIngestionServiceDeps = {}) {
  const store = deps.store ?? createDrizzleChatStore();
  const factories = deps.ingesterFactories ?? CHAT_INGESTERS;
  const env = deps.env ?? process.env;
  const enabled = deps.enabled ?? chatIngestionEnabled(env);
  const now = deps.now ?? (() => Date.now());
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  const maxWindowTexts = deps.maxWindowTexts ?? DEFAULT_MAX_WINDOW_TEXTS;
  const spikeOpts = deps.spikeOpts ?? {};
  const featureOpts = deps.featureOpts ?? {};
  const baselineWindowSize = spikeOpts.baselineWindowSize ?? 5;

  const emitChatBatch =
    deps.emitChatBatch ??
    ((evt: LiveChatBatchEvent) => emitToChatRooms(evt, 'live_chat'));
  const emitChatSpike =
    deps.emitChatSpike ??
    ((evt: LiveChatSpikeEvent) => emitToChatRooms(evt, 'live_chat_spike'));
  const chatBatchMs = Math.max(0, deps.chatBatchMs ?? DEFAULT_CHAT_BATCH_MS);
  const chatBatchMax = Math.max(1, deps.chatBatchMax ?? DEFAULT_CHAT_BATCH_MAX);

  const ingesterDeps: ChatIngesterDeps = {
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    now: deps.now,
    env,
  };

  /** key `${tenantId}:${transmissionId}` → ingester corriendo. */
  const active = new Map<string, ActiveChat>();
  /** key → tracker de ventanas (stats). */
  const trackers = new Map<
    string,
    { tracker: ChatWindowTracker; tenantId: string; transmissionId: string }
  >();
  /** key → batch `live_chat` pendiente de emitir. */
  const pendingBatches = new Map<string, PendingChatBatch>();

  const txKey = (tenantId: string, transmissionId: string) =>
    `${tenantId}:${transmissionId}`;

  /**
   * Emite el batch `live_chat` pendiente de una transmisión (si hay) y
   * limpia su estado. Se llama al vencer la ventana corta, al llegar al
   * cap y en stop. Fire-and-forget: un fallo del emit se loguea, nunca
   * rompe la ingesta.
   */
  function flushPendingChat(key: string): void {
    const pending = pendingBatches.get(key);
    if (!pending) return;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pendingBatches.delete(key);
    if (pending.messages.length === 0) return;
    try {
      emitChatBatch({
        transmissionId: pending.transmissionId,
        tenantId: pending.tenantId,
        platform: pending.platform,
        messages: pending.messages,
      });
    } catch (err) {
      log.warn('[chat] emisión live_chat falló', {
        tenantId: pending.tenantId,
        transmissionId: pending.transmissionId,
        err,
      });
    }
  }

  function queueChatMessage(
    key: string,
    meta: { tenantId: string; transmissionId: string; platform: string },
    msg: LiveChatMessage,
  ): void {
    let pending = pendingBatches.get(key);
    if (!pending) {
      pending = { ...meta, messages: [], timer: null };
      pendingBatches.set(key, pending);
    }
    pending.messages.push(msg);
    if (pending.messages.length >= chatBatchMax) {
      // Ráfaga enorme (raid/backlog): emit inmediato al cap.
      flushPendingChat(key);
      return;
    }
    if (pending.timer === null) {
      pending.timer = setTimeout(() => {
        pending!.timer = null;
        flushPendingChat(key);
      }, chatBatchMs);
      // El timer del batch nunca retiene el proceso (shutdown/tests limpios).
      (pending.timer as unknown as { unref?: () => void }).unref?.();
    }
  }

  /**
   * Flush de UNA ventana: features (agregado en memoria) → baseline de las
   * ventanas previas de la transmisión → spike → insert idempotente. Todo
   * tenant-scoped; los errores suben al tracker (log) — nunca cortan el chat.
   */
  async function flushWindow(
    tenantId: string,
    transmissionId: string,
    windowStartMs: number,
    windowEndMs: number,
    agg: ChatWindowAggregate,
  ): Promise<void> {
    const features = computeWindowFeatures(agg, featureOpts);

    // listSegmentStats devuelve DESC (más reciente primero) → invertir para
    // que detectChatSpike tome las `baselineWindowSize` MÁS RECIENTES.
    const prior = await store.listSegmentStats(tenantId, transmissionId, {
      limit: baselineWindowSize,
    });
    const baselineCounts = [...prior].reverse().map((r) => r.msgCount);
    const spike = detectChatSpike(features.msgCount, baselineCounts, spikeOpts);
    const zScore =
      spike.zScore !== null && Number.isFinite(spike.zScore)
        ? spike.zScore
        : null;

    await store.insertSegmentStats({
      tenantId,
      transmissionId,
      windowStartMs,
      windowEndMs,
      msgCount: features.msgCount,
      uniqueAuthors: features.uniqueAuthors,
      emoteDensity: features.emoteDensity,
      repeatedPhraseCount: features.repeatedPhraseCount,
      topAuthors: features.topAuthors,
      spike: spike.spike,
      // PG `real` no acepta Infinity (std=0 con actividad): se persiste null.
      zScore,
    });

    // F1.5: el spike es señal en vivo — la sala lo muestra como badge/pulso.
    if (spike.spike) {
      try {
        emitChatSpike({
          tenantId,
          transmissionId,
          windowStartMs,
          windowEndMs,
          msgCount: features.msgCount,
          zScore,
        });
      } catch (err) {
        log.warn('[chat] emisión live_chat_spike falló', {
          tenantId,
          transmissionId,
          err,
        });
      }
    }
  }

  function makeEmit(
    input: StartChatInput,
    kind: StreamSourceKind,
    tracker: ChatWindowTracker | null,
  ): (msg: IncomingChatMessage) => Promise<void> {
    const { tenantId, transmissionId, startedAt } = input;
    return async (msg) => {
      try {
        const text = (msg.text ?? '').trim();
        if (!text) return;
        const sentAt = msg.sentAt ?? new Date(now());
        const offsetMs = startedAt
          ? Math.max(0, Math.round(sentAt.getTime() - startedAt.getTime()))
          : null;
        const insertResult = await store.insertMessage({
          tenantId,
          transmissionId,
          platform: kind,
          externalId: msg.externalId ?? null,
          author: msg.author ?? null,
          authorId: msg.authorId ?? null,
          text,
          sentAt,
          receivedAt: new Date(now()),
          offsetMs,
        });
        // Sólo cuentan/emiten los mensajes NUEVOS: un 'duplicate' (reentrega
        // de la plataforma o restart del ingester) ya fue emitido y contado
        // por quien lo insertó — reemitirlo duplicaría el panel y contarlo
        // de nuevo inflaría msg_count fabricando spikes.
        if (insertResult === 'inserted') {
          queueChatMessage(
            txKey(tenantId, transmissionId),
            { tenantId, transmissionId, platform: kind },
            {
              platform: kind,
              externalId: msg.externalId ?? null,
              author: msg.author ?? null,
              authorId: msg.authorId ?? null,
              text,
              sentAt: sentAt.toISOString(),
              offsetMs,
            },
          );
          if (tracker && offsetMs !== null) {
            tracker.note(offsetMs, {
              author: msg.author ?? null,
              authorId: msg.authorId ?? null,
              text,
            });
          }
        }
      } catch (err) {
        // La ingesta de chat jamás rompe el pipeline: el mensaje se pierde,
        // la transmisión sigue.
        log.error('[chat] insertMessage falló', {
          tenantId,
          transmissionId,
          platform: kind,
          err,
        });
      }
    };
  }

  /**
   * Arranca la ingesta de chat de una transmisión live. Lo llama el recorder
   * al pasar a `live` — fire-and-forget desde el caller, pero este método
   * TAMPOCO lanza: cualquier fallo se traduce a un status de degradación.
   *
   * Idempotente por transmisión: si ya hay un ingester corriendo para la
   * misma (tenant, transmission) se detiene y se reemplaza (caso resume).
   */
  async function startForTransmission(
    input: StartChatInput,
  ): Promise<ChatStartResult> {
    const kind = detectStreamSource(input.streamUrl ?? '').kind;
    const key = txKey(input.tenantId, input.transmissionId);

    if (!enabled) {
      return {
        status: 'unsupported',
        platform: kind,
        reason: 'CHAT_INGESTION_ENABLED=0',
      };
    }

    const factory = factories[kind] ?? null;
    if (!factory) {
      return { status: 'unsupported', platform: kind };
    }

    // Reemplazo idempotente: un ingester previo de la misma transmisión
    // (p.ej. resume post-restart) se detiene antes de arrancar el nuevo.
    const prev = active.get(key);
    if (prev) {
      await stopForTransmission(input.tenantId, input.transmissionId).catch(
        (err) =>
          log.warn('[chat] stop del ingester previo falló', {
            tenantId: input.tenantId,
            transmissionId: input.transmissionId,
            err,
          }),
      );
    }

    // Tracker de ventanas sólo si hay ancla temporal (sin started_at los
    // mensajes no tienen offset_ms y no pueden alinearse a segmentos).
    let tracker: ChatWindowTracker | null = null;
    if (input.startedAt) {
      const coverageStartOffsetMs = Math.max(
        0,
        now() - input.startedAt.getTime(),
      );
      const t = createWindowTracker({
        windowMs,
        coverageStartOffsetMs,
        maxTexts: maxWindowTexts,
        onFlush: (ws, we, agg) =>
          flushWindow(input.tenantId, input.transmissionId, ws, we, agg),
      });
      tracker = t;
      trackers.set(key, {
        tracker: t,
        tenantId: input.tenantId,
        transmissionId: input.transmissionId,
      });
    }

    const ingester = factory(ingesterDeps);
    const ctx: ChatIngestContext = {
      tenantId: input.tenantId,
      transmissionId: input.transmissionId,
      streamUrl: input.streamUrl,
      resolvedStreamUrl: input.resolvedStreamUrl ?? null,
      startedAt: input.startedAt ?? null,
      emit: makeEmit(input, kind, tracker),
    };

    // Se registra ANTES de await start(): un stop concurrente (finalize del
    // recorder) encuentra al ingester y puede abortar su primer poll.
    active.set(key, {
      tenantId: input.tenantId,
      transmissionId: input.transmissionId,
      kind,
      ingester,
    });

    let result: ChatIngesterStartResult;
    try {
      result = await ingester.start(ctx);
    } catch (err) {
      log.error('[chat] ingester.start falló', {
        tenantId: input.tenantId,
        transmissionId: input.transmissionId,
        platform: kind,
        err,
      });
      active.delete(key);
      trackers.delete(key);
      flushPendingChat(key);
      return {
        status: 'error',
        platform: kind,
        reason: errMsg(err),
      };
    }

    if (result.status !== 'active') {
      active.delete(key);
      trackers.delete(key);
      flushPendingChat(key);
      return { status: result.status, platform: kind, reason: result.reason };
    }

    log.info('[chat] ingesta iniciada', {
      tenantId: input.tenantId,
      transmissionId: input.transmissionId,
      platform: kind,
    });
    return { status: 'active', platform: kind };
  }

  /**
   * Detiene la ingesta de una transmisión: para el ingester y flushea la
   * ventana abierta (último tramo parcial — es dato real, no baseline
   * futuro). Idempotente; nunca lanza.
   */
  async function stopForTransmission(
    tenantId: string,
    transmissionId: string,
  ): Promise<void> {
    const key = txKey(tenantId, transmissionId);
    const cur = active.get(key);
    active.delete(key);
    const tracked = trackers.get(key);
    trackers.delete(key);

    if (cur) {
      try {
        await cur.ingester.stop();
      } catch (err) {
        log.warn('[chat] ingester.stop falló', {
          tenantId,
          transmissionId,
          platform: cur.kind,
          err,
        });
      }
    }
    if (tracked) {
      try {
        await tracked.tracker.flushOpen();
      } catch (err) {
        log.warn('[chat] flush final de ventana falló', {
          tenantId,
          transmissionId,
          err,
        });
      }
      if (tracked.tracker.droppedLate > 0) {
        log.debug('[chat] mensajes fuera de cobertura descartados', {
          tenantId,
          transmissionId,
          droppedLate: tracked.tracker.droppedLate,
        });
      }
    }
    // Último tramo del batch de chat: los mensajes encolados no se pierden
    // por el stop — salen en un emit final.
    flushPendingChat(key);
  }

  /** Stop de todo lo activo — graceful shutdown del server. */
  async function stopAll(): Promise<void> {
    const keys = [...active.keys()];
    await Promise.all(
      keys.map((k) => {
        const cur = active.get(k);
        if (!cur) return Promise.resolve();
        return stopForTransmission(cur.tenantId, cur.transmissionId);
      }),
    );
  }

  /**
   * API manual/para-tests: computa features+spike de una ventana con
   * mensajes dados y persiste la fila (idempotente por ventana). La usa
   * F1.4/backfill; el camino normal es el tracker automático del emit.
   * NO emite `live_chat_spike`: una ventana histórica no es señal en vivo
   * y no debe prender el badge de la sala — el evento sólo sale del
   * tracker de la transmisión activa.
   */
  async function recordChatWindowStats(input: {
    tenantId: string;
    transmissionId: string;
    windowStartMs: number;
    windowEndMs: number;
    messages: Array<{ author?: string | null; authorId?: string | null; text: string }>;
  }): Promise<{ spike: boolean; msgCount: number }> {
    const agg = aggregateChatMessages(input.messages, {
      maxTexts: maxWindowTexts,
    });
    const features = computeWindowFeatures(agg, featureOpts);
    const prior = await store.listSegmentStats(
      input.tenantId,
      input.transmissionId,
      { limit: baselineWindowSize },
    );
    const baselineCounts = [...prior].reverse().map((r) => r.msgCount);
    const spike = detectChatSpike(features.msgCount, baselineCounts, spikeOpts);
    const zScore =
      spike.zScore !== null && Number.isFinite(spike.zScore)
        ? spike.zScore
        : null;
    await store.insertSegmentStats({
      tenantId: input.tenantId,
      transmissionId: input.transmissionId,
      windowStartMs: input.windowStartMs,
      windowEndMs: input.windowEndMs,
      msgCount: features.msgCount,
      uniqueAuthors: features.uniqueAuthors,
      emoteDensity: features.emoteDensity,
      repeatedPhraseCount: features.repeatedPhraseCount,
      topAuthors: features.topAuthors,
      spike: spike.spike,
      zScore,
    });
    return { spike: spike.spike, msgCount: features.msgCount };
  }

  return {
    startForTransmission,
    stopForTransmission,
    stopAll,
    recordChatWindowStats,
    /** Estado interno — tests/debug. */
    _activeCount: () => active.size,
  };
}

export type ChatIngestionService = ReturnType<typeof createChatIngestionService>;

export const chatIngestionService = createChatIngestionService();
