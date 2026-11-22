/**
 * MemoryChatStore — `ChatIngestionStore` en memoria para tests.
 *
 * Replica las semánticas del store drizzle que importan:
 *   - dedupe de mensajes por (transmissionId, platform, externalId) — los
 *     externalId null NUNCA dedupean (Postgres trata NULLs como distintos);
 *   - dedupe de stats por (transmissionId, windowStartMs);
 *   - listSegmentStats devuelve las filas del tenant/transmission pedidas,
 *     más reciente primero (DESC por window_start_ms) con `limit`.
 *
 * Las filas quedan accesibles en `messages`/`stats` para asserts, incluida
 * la marca de tenant para verificar aislamiento.
 */
import type {
  ChatIngestionStore,
  ChatMessageRow,
  ChatWindowStatsRow,
  InsertChatResult,
  NewChatMessage,
  NewChatWindowStats,
} from '../../src/server/services/chatIngestionService';

export interface MemoryChatStore extends ChatIngestionStore {
  /** Filas insertadas; `id` sintético monotónico (como el uuid de PG). */
  readonly messages: Array<NewChatMessage & { id: string }>;
  readonly stats: NewChatWindowStats[];
  /** Fuerza un throw en insertMessage (tests de degradación). */
  failNextInsertMessage: boolean;
  reset(): void;
}

export function createMemoryChatStore(): MemoryChatStore {
  const messages: Array<NewChatMessage & { id: string }> = [];
  const stats: NewChatWindowStats[] = [];
  const messageKeys = new Set<string>();
  const statKeys = new Set<string>();
  let failNextInsertMessage = false;
  // Ids sintéticos monotónicos: el orden lexicográfico coincide con el de
  // inserción — mismo rol que el uuid PK de PG para el cursor compuesto.
  let idSeq = 0;
  const nextId = () => `mem-${(++idSeq).toString().padStart(12, '0')}`;

  return {
    messages,
    stats,
    get failNextInsertMessage() {
      return failNextInsertMessage;
    },
    set failNextInsertMessage(v: boolean) {
      failNextInsertMessage = v;
    },
    reset() {
      messages.length = 0;
      stats.length = 0;
      messageKeys.clear();
      statKeys.clear();
      failNextInsertMessage = false;
      idSeq = 0;
    },

    async insertMessage(v: NewChatMessage): Promise<InsertChatResult> {
      if (failNextInsertMessage) {
        failNextInsertMessage = false;
        throw new Error('boom: insertMessage forzado');
      }
      // Mismo criterio que el índice único (transmission_id, platform,
      // external_id): NULL no dedupea.
      if (v.externalId !== null) {
        const key = `${v.transmissionId}|${v.platform}|${v.externalId}`;
        if (messageKeys.has(key)) return 'duplicate';
        messageKeys.add(key);
      }
      messages.push({ ...v, id: nextId() });
      return 'inserted';
    },

    async insertSegmentStats(v: NewChatWindowStats): Promise<void> {
      const key = `${v.transmissionId}|${v.windowStartMs}`;
      if (statKeys.has(key)) return; // ON CONFLICT DO NOTHING
      statKeys.add(key);
      stats.push(v);
    },

    async listSegmentStats(
      tenantId: string,
      transmissionId: string,
      opts?: { limit?: number },
    ): Promise<ChatWindowStatsRow[]> {
      return stats
        .filter((s) => s.tenantId === tenantId && s.transmissionId === transmissionId)
        .map((s) => ({
          windowStartMs: s.windowStartMs,
          windowEndMs: s.windowEndMs,
          msgCount: s.msgCount,
          uniqueAuthors: s.uniqueAuthors,
          emoteDensity: s.emoteDensity,
          repeatedPhraseCount: s.repeatedPhraseCount,
          topAuthors: s.topAuthors,
          spike: s.spike,
          zScore: s.zScore,
        }))
        .sort((a, b) => b.windowStartMs - a.windowStartMs)
        .slice(0, opts?.limit ?? 60);
    },

    async listMessages(
      tenantId: string,
      transmissionId: string,
      opts?: { limit?: number; before?: Date; beforeId?: string },
    ): Promise<ChatMessageRow[]> {
      // Misma forma que la query drizzle: filtro tenant+tx, cursor compuesto
      // (sent_at, id) < (before, beforeId) — sin beforeId sólo sent_at <
      // before. DESC por sent_at con id de tiebreaker (el router invierte
      // para ASC).
      return messages
        .filter(
          (m) =>
            m.tenantId === tenantId &&
            m.transmissionId === transmissionId &&
            (opts?.before === undefined ||
              m.sentAt < opts.before ||
              (opts.beforeId !== undefined &&
                m.sentAt.getTime() === opts.before.getTime() &&
                m.id < opts.beforeId)),
        )
        .map((m) => ({
          id: m.id,
          platform: m.platform,
          externalId: m.externalId,
          author: m.author,
          authorId: m.authorId,
          text: m.text,
          sentAt: m.sentAt,
          offsetMs: m.offsetMs,
        }))
        .sort(
          (a, b) =>
            b.sentAt.getTime() - a.sentAt.getTime() ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        )
        .slice(0, opts?.limit ?? 100);
    },
  };
}
