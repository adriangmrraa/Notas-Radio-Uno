/**
 * memoryChatContextStore — `ChatContextStore` en memoria para tests de
 * F1.4 (chat como input del analysisEngine). Mismas reglas de rango que
 * la implementación drizzle:
 *   - mensajes: `fromMs <= offset_ms < toMs`, orden cronológico, limit;
 *   - stats: ventanas que SOLAPAN [fromMs, toMs) — `window_start_ms < toMs`
 *     y `window_end_ms > fromMs`, orden cronológico.
 *
 * Las filas quedan en `messages`/`stats` para seedear y para asserts,
 * incluida la marca de tenant (aislamiento verificable).
 */
import type {
  ChatContextStore,
  ChatSegmentMessage,
} from '../../src/server/services/chatContextService';
import type {
  ChatWindowStatsRow,
  NewChatWindowStats,
} from '../../src/server/services/chatIngestionService';

export interface MemoryChatContextStore extends ChatContextStore {
  readonly messages: Array<ChatSegmentMessage & { tenantId: string; transmissionId: string }>;
  readonly stats: Array<NewChatWindowStats>;
  readonly calls: Array<{ method: string; tenantId: string }>;
}

export function createMemoryChatContextStore(seed: {
  messages?: Array<ChatSegmentMessage & { tenantId: string; transmissionId: string }>;
  stats?: NewChatWindowStats[];
} = {}): MemoryChatContextStore {
  const messages = (seed.messages ?? []).map((m) => ({ ...m }));
  const stats = (seed.stats ?? []).map((s) => ({ ...s }));
  const calls: Array<{ method: string; tenantId: string }> = [];

  return {
    messages,
    stats,
    calls,

    async listMessagesInRange(tenantId, transmissionId, fromMs, toMs, opts) {
      calls.push({ method: 'listMessagesInRange', tenantId });
      return messages
        .filter(
          (m) =>
            m.tenantId === tenantId &&
            m.transmissionId === transmissionId &&
            m.offsetMs !== null &&
            m.offsetMs >= fromMs &&
            m.offsetMs < toMs,
        )
        .sort((a, b) => (a.offsetMs ?? 0) - (b.offsetMs ?? 0))
        .slice(0, opts?.limit ?? 300)
        .map((m) => ({
          author: m.author,
          authorId: m.authorId,
          text: m.text,
          offsetMs: m.offsetMs,
        }));
    },

    async listStatsInRange(tenantId, transmissionId, fromMs, toMs) {
      calls.push({ method: 'listStatsInRange', tenantId });
      return stats
        .filter(
          (s) =>
            s.tenantId === tenantId &&
            s.transmissionId === transmissionId &&
            s.windowStartMs < toMs &&
            s.windowEndMs > fromMs,
        )
        .sort((a, b) => a.windowStartMs - b.windowStartMs)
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
        }) satisfies ChatWindowStatsRow);
    },
  };
}
