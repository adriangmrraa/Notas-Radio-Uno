/**
 * Tests de `src/client/lib/liveChat` — helpers puros del panel F1.5:
 * clave de dedupe, merge historial+socket y contador msgs/min.
 */
import { describe, expect, it } from 'vitest';

import {
  chatMessageKey,
  countRecentMessages,
  mergeChatMessages,
} from '../src/client/lib/liveChat';
import type { LiveChatMessage } from '../src/shared/types';

const T0 = Date.UTC(2026, 10, 21, 12, 0, 0);
const iso = (ms: number) => new Date(T0 + ms).toISOString();

function msg(over: Partial<LiveChatMessage> = {}): LiveChatMessage {
  return {
    platform: 'twitch',
    externalId: 'ext-1',
    author: 'ana',
    authorId: 'uid-1',
    text: 'hola',
    sentAt: iso(0),
    offsetMs: 0,
    ...over,
  };
}

describe('chatMessageKey', () => {
  it('con externalId: platform+id es la clave (misma que el dedupe del server)', () => {
    expect(chatMessageKey(msg())).toBe('twitch|id|ext-1');
    expect(chatMessageKey(msg({ platform: 'youtube' }))).toBe('youtube|id|ext-1');
  });

  it('sin externalId: compuesta por sentAt+autor+texto, distinta entre mensajes', () => {
    const a = msg({ externalId: null });
    const b = msg({ externalId: null, text: 'otro' });
    const c = msg({ externalId: null, sentAt: iso(500) });
    expect(chatMessageKey(a)).not.toBe(chatMessageKey(b));
    expect(chatMessageKey(a)).not.toBe(chatMessageKey(c));
    // Idéntico mensaje (REST ↔ socket) → misma clave → dedupea.
    expect(chatMessageKey(a)).toBe(chatMessageKey({ ...a }));
  });
});

describe('mergeChatMessages', () => {
  it('dedupea mensajes que llegan por historial Y por socket', () => {
    const history = [msg({ externalId: 'e1', sentAt: iso(0) }), msg({ externalId: 'e2', sentAt: iso(1_000) })];
    const socketBatch = [msg({ externalId: 'e2', sentAt: iso(1_000) }), msg({ externalId: 'e3', sentAt: iso(2_000) })];
    const merged = mergeChatMessages(history, socketBatch);
    expect(merged.map((m) => m.externalId)).toEqual(['e1', 'e2', 'e3']);
  });

  it('ordena por sentAt aunque el batch llegue desordenado', () => {
    const merged = mergeChatMessages(
      [],
      [msg({ externalId: 'b', sentAt: iso(3_000) }), msg({ externalId: 'a', sentAt: iso(1_000) })],
    );
    expect(merged.map((m) => m.externalId)).toEqual(['a', 'b']);
  });

  it('recorta a cap conservando los más recientes', () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      msg({ externalId: `m-${i}`, sentAt: iso(i * 1_000) }),
    );
    const merged = mergeChatMessages(many.slice(0, 8), many.slice(8), 5);
    expect(merged).toHaveLength(5);
    expect(merged[0].externalId).toBe('m-5');
    expect(merged[4].externalId).toBe('m-9');
  });

  it('incoming vacío devuelve la lista existente intacta', () => {
    const existing = [msg()];
    expect(mergeChatMessages(existing, [])).toBe(existing);
  });
});

describe('countRecentMessages', () => {
  it('cuenta sólo los mensajes dentro de la ventana', () => {
    const messages = [
      msg({ externalId: 'old', sentAt: iso(-120_000) }), // 2 min atrás
      msg({ externalId: 'a', sentAt: iso(-30_000) }),
      msg({ externalId: 'b', sentAt: iso(-1_000) }),
    ];
    expect(countRecentMessages(messages, T0)).toBe(2);
    expect(countRecentMessages(messages, T0, 10_000)).toBe(1);
  });

  it('sentAt inválido no rompe ni cuenta', () => {
    const messages = [msg({ sentAt: 'no-fecha' }), msg({ sentAt: iso(-5_000) })];
    expect(countRecentMessages(messages, T0)).toBe(1);
  });
});
