import {
  pgTable,
  uuid,
  varchar,
  text,
  integer,
  bigint,
  real,
  boolean,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenants } from './tenants.js';
import { transmissions } from './transmissions.js';

/**
 * live_chat_messages — comentarios del chat de una transmisión en vivo (F1).
 *
 * Una fila por mensaje de chat ingerido por el `ChatIngester` de la
 * plataforma (`chatIngestionService`). `platform` guarda el `StreamSourceKind`
 * de la fuente ('youtube', 'twitch', …) — la tabla es por `transmission_id`,
 * así que el diseño ya soporta N ingesters por transmisión si algún día hay
 * multi-chat.
 *
 * `external_id` es el id del mensaje EN LA PLATAFORMA: el polling repite
 * páginas y el índice único (transmission_id, platform, external_id) es la
 * dedupe — Postgres trata los NULL como distintos, así que los mensajes sin
 * id externo siempre se insertan. `author_id` es el id externo del autor
 * (channel id de YouTube, user id de Twitch) cuando la plataforma lo expone;
 * `author` es el display name.
 *
 * Tiempos (ambos se guardan — la latencia sent_at→received_at es calidad de
 * señal en lives con chat lento):
 *   - `sent_at`     → timestamp del mensaje según la plataforma.
 *   - `received_at` → cuándo lo persistió el ingester.
 *   - `offset_ms`   → `sent_at - transmissions.started_at` en ms, la MISMA
 *     convención wall-clock que `recording_segments`/`transcript_segments`:
 *     la ventana de 60s de un segmento se resuelve con un BETWEEN sin tocar
 *     timestamps. NULL cuando la transmisión no tiene `started_at`.
 */
export const liveChatMessages = pgTable(
  'live_chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    transmissionId: uuid('transmission_id')
      .notNull()
      .references(() => transmissions.id, { onDelete: 'cascade' }),
    platform: varchar('platform', { length: 20 }).notNull(),
    externalId: varchar('external_id', { length: 160 }),
    author: varchar('author', { length: 255 }),
    authorId: varchar('author_id', { length: 160 }),
    text: text('text').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    offsetMs: bigint('offset_ms', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // Dedupe del polling: el mismo external_id de la misma plataforma en la
    // misma transmisión nunca se persiste dos veces (NULL ≠ NULL en PG).
    uniqueIndex('live_chat_messages_dedupe_idx').on(
      t.transmissionId,
      t.platform,
      t.externalId,
    ),
    // Lectura principal: mensajes de UNA transmisión ordenados por tiempo.
    index('live_chat_messages_tenant_tx_sent_idx').on(
      t.tenantId,
      t.transmissionId,
      t.sentAt,
    ),
    // Ventana por offset (alineación con segmentos de 60s del recorder).
    index('live_chat_messages_tx_offset_idx').on(t.transmissionId, t.offsetMs),
  ],
);

/** Autores top de una ventana de chat (feature del spike detector). */
export interface LiveChatTopAuthor {
  author: string;
  count: number;
}

/**
 * live_chat_segment_stats — vector de features de chat por ventana de 60s
 * (F1.1).
 *
 * Una fila por ventana de la transmisión (alineada con los segmentos del
 * recorder — `window_start_ms`/`window_end_ms` son offsets wall-clock
 * relativos a `transmissions.started_at`, misma convención). Se escribe al
 * cerrarse la ventana: el `chatIngestionService` acumula los mensajes en
 * memoria y flushea con el baseline de las ventanas previas de la MISMA
 * transmisión (z-score de `msg_count` — `chatSpikeService`).
 *
 * `features` queda dentro de las columnas tipadas (msg_count,
 * unique_authors, emote_density, repeated_phrase_count, top_authors) +
 * `spike`/`z_score` — F1.4 decide cómo usarla para el analyzer. Los mensajes
 * de la ventana viven en `live_chat_messages` (lookup por offset_ms).
 *
 * Ventanas sin mensajes también generan fila (msg_count=0): son el baseline
 * honesto — un chat silencioso que explota SÍ es señal.
 */
export const liveChatSegmentStats = pgTable(
  'live_chat_segment_stats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    transmissionId: uuid('transmission_id')
      .notNull()
      .references(() => transmissions.id, { onDelete: 'cascade' }),
    windowStartMs: bigint('window_start_ms', { mode: 'number' }).notNull(),
    windowEndMs: bigint('window_end_ms', { mode: 'number' }).notNull(),
    msgCount: integer('msg_count').notNull(),
    uniqueAuthors: integer('unique_authors').notNull().default(0),
    emoteDensity: real('emote_density').notNull().default(0),
    repeatedPhraseCount: integer('repeated_phrase_count').notNull().default(0),
    topAuthors: jsonb('top_authors')
      .$type<LiveChatTopAuthor[]>()
      .notNull()
      .default([]),
    spike: boolean('spike').notNull().default(false),
    zScore: real('z_score'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // Idempotencia: una ventana = una fila (recompute/backfill no duplica).
    uniqueIndex('live_chat_segment_stats_tx_window_idx').on(
      t.transmissionId,
      t.windowStartMs,
    ),
    // Lectura por transmisión ordenada por ventana (baseline + F1.4).
    index('live_chat_segment_stats_tenant_tx_window_idx').on(
      t.tenantId,
      t.transmissionId,
      t.windowStartMs,
    ),
  ],
);
