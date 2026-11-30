/**
 * Tests de `chatIngestionService` — F1.1.
 *
 * Sin red, sin DB, sin ingester real:
 *   - Registry `CHAT_INGESTERS` y resolución de plataforma desde streamUrl.
 *   - Ciclo de vida start/stop con un `ChatIngester` fake que captura el ctx.
 *   - Persistencia + dedupe por external_id vía `MemoryChatStore`.
 *   - Ventanas de 60s → `live_chat_segment_stats` con features + spike.
 *   - Degradación: fuentes sin chat → 'unsupported'; fallos → status, nunca throw.
 */
import { describe, expect, it } from 'vitest';

import {
  CHAT_INGESTERS,
  chatIngestionEnabled,
  createChatIngestionService,
  type ChatIngestContext,
  type ChatIngester,
  type ChatIngesterFactory,
  type ChatIngesterStartResult,
} from '../src/server/services/chatIngestionService';
import type {
  LiveChatBatchEvent,
  LiveChatSpikeEvent,
} from '../src/shared/types';
import type { StreamSourceKind } from '../src/server/lib/streamSources';
import { createMemoryChatStore } from './helpers/memoryChatStore';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';
const TX_A = '00000000-0000-4000-8000-0000000000e1';
const TX_B = '00000000-0000-4000-8000-0000000000e2';
const T0 = Date.UTC(2026, 10, 9, 12, 0, 0);
const WINDOW = 60_000;

// ─── Fakes ──────────────────────────────────────────────────────────────────

function nullFactories(): Record<StreamSourceKind, ChatIngesterFactory | null> {
  return { youtube: null, twitch: null, kick: null, hls: null, upload: null, article: null };
}

interface FakeIngester extends ChatIngester {
  ctx: ChatIngestContext | null;
  stops: number;
}

/**
 * Factory que crea un ingester fake NUEVO por llamada (como haría el
 * registry real) y los acumula en `instances` para asserts.
 */
function makeFakeIngesterFactory(
  result: ChatIngesterStartResult = { status: 'active' },
): { factory: ChatIngesterFactory; instances: FakeIngester[] } {
  const instances: FakeIngester[] = [];
  const factory: ChatIngesterFactory = () => {
    const ingester: FakeIngester = {
      kind: 'youtube',
      ctx: null,
      stops: 0,
      async start(ctx) {
        ingester.ctx = ctx;
        return result;
      },
      async stop() {
        ingester.stops += 1;
      },
    };
    instances.push(ingester);
    return ingester;
  };
  return { factory, instances };
}

function makeService(overrides: {
  store?: ReturnType<typeof createMemoryChatStore>;
  factories?: Record<StreamSourceKind, ChatIngesterFactory | null>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  windowMs?: number;
}) {
  const store = overrides.store ?? createMemoryChatStore();
  const service = createChatIngestionService({
    store,
    ingesterFactories: overrides.factories ?? nullFactories(),
    now: overrides.now ?? (() => T0),
    env: overrides.env ?? {},
    windowMs: overrides.windowMs,
  });
  return { service, store };
}

/** Emite n mensajes en la ventana `w` (offset = w*windowMs + ~1s). */
async function emitWindow(
  ctx: ChatIngestContext,
  w: number,
  count: number,
  opts: { authorPrefix?: string; text?: string; externalPrefix?: string } = {},
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await ctx.emit({
      externalId: `${opts.externalPrefix ?? 'm'}-w${w}-${i}`,
      author: `${opts.authorPrefix ?? 'user'}${i % 3}`,
      authorId: `UC-${i % 3}`,
      text: opts.text ?? `mensaje ${w}-${i}`,
      sentAt: new Date(T0 + w * WINDOW + 1_000 + i),
    });
  }
}

// ─── Registry / config ─────────────────────────────────────────────────────

describe('CHAT_INGESTERS registry + config', () => {
  it('las fuentes sin ingester quedan en null (hls/upload siempre)', () => {
    expect(CHAT_INGESTERS.hls).toBeNull();
    expect(CHAT_INGESTERS.upload).toBeNull();
  });

  it('chatIngestionEnabled: default on; false/0 apagan', () => {
    expect(chatIngestionEnabled({})).toBe(true);
    expect(chatIngestionEnabled({ CHAT_INGESTION_ENABLED: 'false' })).toBe(false);
    expect(chatIngestionEnabled({ CHAT_INGESTION_ENABLED: '0' })).toBe(false);
    expect(chatIngestionEnabled({ CHAT_INGESTION_ENABLED: 'true' })).toBe(true);
  });
});

// ─── Ciclo de vida ──────────────────────────────────────────────────────────

describe('startForTransmission', () => {
  it('fuente sin chat (hls directo) → unsupported, sin ingester ni filas', async () => {
    const { service, store } = makeService({});
    const res = await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://cdn.example.com/live.m3u8',
      startedAt: new Date(T0),
    });
    expect(res.status).toBe('unsupported');
    expect(res.platform).toBe('hls');
    expect(service._activeCount()).toBe(0);
    expect(store.messages).toHaveLength(0);
  });

  it('upload (VOD) → unsupported', async () => {
    const { service } = makeService({});
    const res = await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: '/media/vod.mp4', // no-http → upload
      startedAt: new Date(T0),
    });
    expect(res.status).toBe('unsupported');
    expect(res.platform).toBe('upload');
  });

  it('CHAT_INGESTION_ENABLED=0 → unsupported aunque haya factory', async () => {
    const { factory } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service } = makeService({
      factories,
      env: { CHAT_INGESTION_ENABLED: 'false' },
    });
    const res = await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    expect(res.status).toBe('unsupported');
    expect(service._activeCount()).toBe(0);
  });

  it('plataforma con factory → active y el ctx queda ligado a tenant/transmission', async () => {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service } = makeService({ factories });

    const res = await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://youtu.be/abc123XYZ09',
      startedAt: new Date(T0),
    });
    expect(res.status).toBe('active');
    expect(res.platform).toBe('youtube');
    expect(instances).toHaveLength(1);
    expect(instances[0].ctx).not.toBeNull();
    expect(instances[0].ctx!.tenantId).toBe(TENANT_A);
    expect(instances[0].ctx!.transmissionId).toBe(TX_A);
    expect(service._activeCount()).toBe(1);
  });

  it('ingester.start que devuelve unavailable → status propagado, no queda activo', async () => {
    const { factory } = makeFakeIngesterFactory({
      status: 'unavailable',
      reason: 'sin chat disponible',
    });
    const factories = { ...nullFactories(), youtube: factory };
    const { service } = makeService({ factories });
    const res = await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
    });
    expect(res.status).toBe('unavailable');
    expect(res.reason).toBe('sin chat disponible');
    expect(service._activeCount()).toBe(0);
  });

  it('ingester.start que lanza → status error, nunca propaga', async () => {
    const factory: ChatIngesterFactory = () => ({
      kind: 'youtube',
      start: async () => {
        throw new Error('falló la sesión');
      },
      stop: async () => {},
    });
    const factories = { ...nullFactories(), youtube: factory };
    const { service } = makeService({ factories });
    const res = await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
    });
    expect(res.status).toBe('error');
    expect(res.reason).toMatch(/falló la sesión/);
    expect(service._activeCount()).toBe(0);
  });
});

// ─── Persistencia + dedupe ─────────────────────────────────────────────────

describe('emit → live_chat_messages', () => {
  async function startedService() {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service, store } = makeService({ factories });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    return { service, store, ctx: instances[0].ctx! };
  }

  it('persiste con tenant/transmission/platform y offset_ms desde started_at', async () => {
    const { store, ctx } = await startedService();
    await ctx.emit({
      externalId: 'yt-1',
      author: 'Ana',
      authorId: 'UC-ana',
      text: '  hola mundo  ',
      sentAt: new Date(T0 + 12_345),
    });
    expect(store.messages).toHaveLength(1);
    const m = store.messages[0];
    expect(m.tenantId).toBe(TENANT_A);
    expect(m.transmissionId).toBe(TX_A);
    expect(m.platform).toBe('youtube');
    expect(m.externalId).toBe('yt-1');
    expect(m.author).toBe('Ana');
    expect(m.authorId).toBe('UC-ana');
    expect(m.text).toBe('hola mundo'); // trim
    expect(m.sentAt).toEqual(new Date(T0 + 12_345));
    expect(m.offsetMs).toBe(12_345);
  });

  it('dedupe por external_id: el segundo insert del mismo id no duplica', async () => {
    const { store, ctx } = await startedService();
    const msg = {
      externalId: 'yt-dup',
      author: 'Ana',
      text: 'hola',
      sentAt: new Date(T0 + 1_000),
    };
    await ctx.emit(msg);
    await ctx.emit(msg);
    await ctx.emit({ ...msg, externalId: 'yt-otro' });
    expect(store.messages).toHaveLength(2);
  });

  it('external_id null NO dedupea (como NULLs distintos en Postgres)', async () => {
    const { store, ctx } = await startedService();
    const msg = { author: 'Ana', text: 'hola', sentAt: new Date(T0 + 1_000) };
    await ctx.emit(msg);
    await ctx.emit(msg);
    expect(store.messages).toHaveLength(2);
  });

  it('texto vacío/whitespace se descarta sin tocar el store', async () => {
    const { store, ctx } = await startedService();
    await ctx.emit({ externalId: 'x', author: 'A', text: '   ', sentAt: new Date(T0) });
    expect(store.messages).toHaveLength(0);
  });

  it('sin started_at → offset_ms null y no hay stats de ventanas', async () => {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service, store } = makeService({ factories });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      // sin startedAt
    });
    await instances[0].ctx!.emit({
      externalId: 'm1',
      author: 'A',
      text: 'hola',
      sentAt: new Date(T0 + 5_000),
    });
    expect(store.messages[0].offsetMs).toBeNull();
    await service.stopForTransmission(TENANT_A, TX_A);
    expect(store.stats).toHaveLength(0);
  });

  it('un fallo del store NO rompe emit ni al ingester', async () => {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service, store } = makeService({ factories });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    store.failNextInsertMessage = true;
    await expect(
      instances[0].ctx!.emit({
        externalId: 'boom',
        author: 'A',
        text: 'hola',
        sentAt: new Date(T0 + 1_000),
      }),
    ).resolves.toBeUndefined();
    expect(store.messages).toHaveLength(0);
    // El siguiente emit funciona.
    await instances[0].ctx!.emit({
      externalId: 'ok',
      author: 'A',
      text: 'hola',
      sentAt: new Date(T0 + 2_000),
    });
    expect(store.messages).toHaveLength(1);
  });
});

// ─── Ventanas de stats ─────────────────────────────────────────────────────

describe('ventanas de 60s → live_chat_segment_stats', () => {
  async function startedWithChat() {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service, store } = makeService({ factories });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    return { service, store, ingester: instances[0], ctx: instances[0].ctx! };
  }

  it('cierra ventanas al llegar mensajes de ventanas posteriores y flushea la abierta en stop', async () => {
    const { service, store, ingester, ctx } = await startedWithChat();

    await emitWindow(ctx, 0, 3); // offsets ~1-3s → ventana 0
    await emitWindow(ctx, 1, 2); // ventana 1 → dispara flush de la 0
    await service.stopForTransmission(TENANT_A, TX_A); // flushea la 1

    expect(store.stats).toHaveLength(2);
    const w0 = store.stats.find((s) => s.windowStartMs === 0)!;
    const w1 = store.stats.find((s) => s.windowStartMs === WINDOW)!;
    expect(w0.msgCount).toBe(3);
    expect(w0.windowEndMs).toBe(WINDOW);
    expect(w0.uniqueAuthors).toBe(3); // user0,user1,user2
    expect(w0.topAuthors[0].count).toBe(1);
    expect(w1.msgCount).toBe(2);
    expect(w1.windowStartMs).toBe(WINDOW);
    expect(w1.windowEndMs).toBe(2 * WINDOW);
    expect(ingester.stops).toBe(1);
  });

  it('las ventanas vacías intermedias escriben fila con msg_count=0 (baseline honesto)', async () => {
    const { service, store, ctx } = await startedWithChat();

    await emitWindow(ctx, 0, 2);
    await emitWindow(ctx, 3, 1); // salta a ventana 3 → flushea 0,1,2
    await service.stopForTransmission(TENANT_A, TX_A);

    const starts = store.stats.map((s) => s.windowStartMs).sort((a, b) => a - b);
    expect(starts).toEqual([0, WINDOW, 2 * WINDOW, 3 * WINDOW]);
    expect(store.stats.find((s) => s.windowStartMs === WINDOW)!.msgCount).toBe(0);
    expect(store.stats.find((s) => s.windowStartMs === 2 * WINDOW)!.msgCount).toBe(0);
  });

  it('spike: ventana con volumen muy superior al baseline → spike=true + z_score', async () => {
    const { service, store, ctx } = await startedWithChat();

    // 4 ventanas baseline de 5 msgs, ventana 4 con 50.
    for (let w = 0; w < 4; w++) await emitWindow(ctx, w, 5);
    await emitWindow(ctx, 4, 50, { authorPrefix: 'fan' });
    await service.stopForTransmission(TENANT_A, TX_A);

    const spikeRow = store.stats.find((s) => s.windowStartMs === 4 * WINDOW)!;
    expect(spikeRow.msgCount).toBe(50);
    expect(spikeRow.spike).toBe(true);
    // std=0 en baseline estable → z infinito → se persiste null (PG real).
    expect(spikeRow.zScore).toBeNull();
    // Las ventanas baseline no son spike (cold start + z=0).
    for (const s of store.stats.filter((x) => x.windowStartMs < 4 * WINDOW)) {
      expect(s.spike).toBe(false);
    }
  });

  it('el baseline es POR transmisión: stats de otra tx no contaminan', async () => {
    const { service, store, ctx } = await startedWithChat();

    // Stats "ajenas" de OTRO tenant/transmission con msgCount altísimo.
    await store.insertSegmentStats({
      tenantId: TENANT_B,
      transmissionId: TX_B,
      windowStartMs: 0,
      windowEndMs: WINDOW,
      msgCount: 999,
      uniqueAuthors: 1,
      emoteDensity: 0,
      repeatedPhraseCount: 0,
      topAuthors: [],
      spike: false,
      zScore: null,
    });
    await emitWindow(ctx, 0, 4);
    await emitWindow(ctx, 1, 4);
    await service.stopForTransmission(TENANT_A, TX_A);

    // La ventana 1 evalúa contra baseline vacío (la fila ajena no cuenta) →
    // cold start → spike false, zScore null.
    const w1 = store.stats.find(
      (s) => s.transmissionId === TX_A && s.windowStartMs === WINDOW,
    )!;
    expect(w1.msgCount).toBe(4);
    expect(w1.spike).toBe(false);
    expect(w1.zScore).toBeNull();
  });

  it('stop es idempotente y no lanza aunque no haya nada activo', async () => {
    const { service } = makeService({});
    await expect(
      service.stopForTransmission(TENANT_A, TX_A),
    ).resolves.toBeUndefined();
    await expect(service.stopForTransmission(TENANT_A, TX_A)).resolves.toBeUndefined();
  });

  it('un mensaje duplicado NO cuenta en las stats de ventana (review: dedupe-counting)', async () => {
    const { service, store, ctx } = await startedWithChat();

    // Mismo externalId emitido dos veces (restart del ingester / backlog
    // re-entregado): el segundo insert es 'duplicate' y NO debe sumar al
    // tracker — antes del fix inflaba msg_count y podía fabricar spikes.
    await ctx.emit({
      externalId: 'dup-1',
      author: 'Ana',
      text: 'gol',
      sentAt: new Date(T0 + 1_000),
    });
    await ctx.emit({
      externalId: 'dup-1',
      author: 'Ana',
      text: 'gol',
      sentAt: new Date(T0 + 1_000),
    });
    await ctx.emit({
      externalId: 'nuevo-1',
      author: 'Bob',
      text: 'groso',
      sentAt: new Date(T0 + 2_000),
    });
    await emitWindow(ctx, 1, 1); // fuerza flush de la ventana 0
    await service.stopForTransmission(TENANT_A, TX_A);

    // Persisten 3 mensajes únicos (dup-1 una sola vez + nuevo-1 + el de w1).
    expect(store.messages).toHaveLength(3);
    const w0 = store.stats.find((s) => s.windowStartMs === 0)!;
    expect(w0.msgCount).toBe(2); // dup-1 + nuevo-1, no 3
    expect(w0.uniqueAuthors).toBe(2);
  });

  it('mensajes fuera de cobertura (sentAt previo al arranque o ventana cerrada) no se cuentan', async () => {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    // La tx empezó hace 5 min: el tracker cubre desde la ventana 5.
    const { service, store } = makeService({
      factories,
      now: () => T0 + 5 * WINDOW,
    });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    const ctx = instances[0].ctx!;

    // Backlog re-entregado con sentAt anterior a la cobertura → descartado
    // de stats (la ventana 5 NO debe inflarse con mensajes de la 0).
    await ctx.emit({
      externalId: 'old-1',
      author: 'Ana',
      text: 'viejo',
      sentAt: new Date(T0 + 1_000), // ventana 0 < cobertura (5)
    });
    await ctx.emit({
      externalId: 'now-1',
      author: 'Ana',
      text: 'actual',
      sentAt: new Date(T0 + 5 * WINDOW + 1_000),
    });
    await ctx.emit({
      externalId: 'now-2',
      author: 'Bob',
      text: 'siguiente',
      sentAt: new Date(T0 + 6 * WINDOW),
    });
    await service.stopForTransmission(TENANT_A, TX_A);

    // Todos los mensajes persisten en live_chat_messages (dato honesto)…
    expect(store.messages).toHaveLength(3);
    // …pero la ventana 5 sólo cuenta lo suyo; la 0 jamás se flusheó.
    expect(store.stats.find((s) => s.windowStartMs === 0)).toBeUndefined();
    const w5 = store.stats.find((s) => s.windowStartMs === 5 * WINDOW)!;
    expect(w5.msgCount).toBe(1);
  });

  it('recordChatWindowStats (API manual) computa y persiste una ventana', async () => {
    const { service, store } = makeService({});
    const messages = Array.from({ length: 8 }, (_, i) => ({
      author: `u${i}`,
      text: `hola ${i}`,
    }));
    const r1 = await service.recordChatWindowStats({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      windowStartMs: 0,
      windowEndMs: WINDOW,
      messages,
    });
    expect(r1.msgCount).toBe(8);
    expect(store.stats).toHaveLength(1);
    // Regrabar la misma ventana → ON CONFLICT DO NOTHING (idempotente).
    await service.recordChatWindowStats({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      windowStartMs: 0,
      windowEndMs: WINDOW,
      messages,
    });
    expect(store.stats).toHaveLength(1);
  });
});

// ─── Stop / shutdown ────────────────────────────────────────────────────────

describe('stop / stopAll', () => {
  it('stopForTransmission detiene el ingester y flushea la ventana abierta', async () => {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service, store } = makeService({ factories });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    await instances[0].ctx!.emit({
      externalId: 'm1',
      author: 'A',
      text: 'hola',
      sentAt: new Date(T0 + 500),
    });
    await service.stopForTransmission(TENANT_A, TX_A);
    expect(instances[0].stops).toBe(1);
    expect(service._activeCount()).toBe(0);
    expect(store.stats).toHaveLength(1);
    expect(store.stats[0].msgCount).toBe(1);
  });

  it('stopAll detiene todas las transmisiones activas', async () => {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const { service } = makeService({ factories });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=aaa111AAA11',
      startedAt: new Date(T0),
    });
    await service.startForTransmission({
      tenantId: TENANT_B,
      transmissionId: TX_B,
      streamUrl: 'https://www.youtube.com/watch?v=bbb222BBB22',
      startedAt: new Date(T0),
    });
    expect(service._activeCount()).toBe(2);
    expect(instances).toHaveLength(2);
    await service.stopAll();
    expect(service._activeCount()).toBe(0);
    expect(instances[0].stops).toBe(1);
    expect(instances[1].stops).toBe(1);
  });
});

// ─── Emisión socket F1.5: live_chat (batch) + live_chat_spike ────────────────

describe('emisión socket (F1.5)', () => {
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /**
   * Servicio con ingester fake + emisores stub: `batches`/`spikes`
   * acumulan lo que en prod sale por socket a los rooms
   * `transmission:{id}` + `tenant:{id}`.
   */
  async function startedWithEmitters(overrides: {
    chatBatchMs?: number;
    chatBatchMax?: number;
    emitChatBatch?: (e: LiveChatBatchEvent) => void;
    emitChatSpike?: (e: LiveChatSpikeEvent) => void;
  } = {}) {
    const { factory, instances } = makeFakeIngesterFactory();
    const factories = { ...nullFactories(), youtube: factory };
    const store = createMemoryChatStore();
    const batches: LiveChatBatchEvent[] = [];
    const spikes: LiveChatSpikeEvent[] = [];
    const service = createChatIngestionService({
      store,
      ingesterFactories: factories,
      now: () => T0,
      env: {},
      emitChatBatch: overrides.emitChatBatch ?? ((e) => batches.push(e)),
      emitChatSpike: overrides.emitChatSpike ?? ((e) => spikes.push(e)),
      chatBatchMs: overrides.chatBatchMs,
      chatBatchMax: overrides.chatBatchMax,
    });
    await service.startForTransmission({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      streamUrl: 'https://www.youtube.com/watch?v=abc123XYZ09',
      startedAt: new Date(T0),
    });
    return { service, store, ctx: instances[0].ctx!, batches, spikes };
  }

  it('la ráfaga de un poll sale como UN emit live_chat al vencer la ventana corta', async () => {
    const { ctx, batches } = await startedWithEmitters({ chatBatchMs: 10 });
    for (let i = 0; i < 3; i++) {
      await ctx.emit({
        externalId: `m-${i}`,
        author: `user${i}`,
        text: `hola ${i}`,
        sentAt: new Date(T0 + 1_000 + i),
      });
    }
    expect(batches).toHaveLength(0); // todavía agrupando
    await wait(40);
    expect(batches).toHaveLength(1); // un solo emit para los 3
    const b = batches[0];
    expect(b.transmissionId).toBe(TX_A);
    expect(b.tenantId).toBe(TENANT_A);
    expect(b.platform).toBe('youtube');
    expect(b.messages).toHaveLength(3);
    expect(b.messages[0]).toMatchObject({
      externalId: 'm-0',
      author: 'user0',
      text: 'hola 0',
      sentAt: new Date(T0 + 1_000).toISOString(),
      offsetMs: 1_000,
    });
  });

  it('al llegar al cap emite inmediato y el resto queda para el próximo batch', async () => {
    const { service, ctx, batches } = await startedWithEmitters({
      chatBatchMs: 60_000,
      chatBatchMax: 2,
    });
    for (let i = 0; i < 3; i++) {
      await ctx.emit({
        externalId: `m-${i}`,
        author: 'u',
        text: `m${i}`,
        sentAt: new Date(T0 + 1_000 + i),
      });
    }
    expect(batches).toHaveLength(1); // cap=2 → emit inmediato con m-0,m-1
    expect(batches[0].messages.map((m) => m.externalId)).toEqual(['m-0', 'm-1']);
    await service.stopForTransmission(TENANT_A, TX_A);
    expect(batches).toHaveLength(2);
    expect(batches[1].messages.map((m) => m.externalId)).toEqual(['m-2']);
  });

  it('stopForTransmission flushea el batch pendiente — nada se pierde', async () => {
    const { service, ctx, batches } = await startedWithEmitters({
      chatBatchMs: 60_000,
    });
    await ctx.emit({
      externalId: 'm-1',
      author: 'Ana',
      text: 'hola',
      sentAt: new Date(T0 + 500),
    });
    expect(batches).toHaveLength(0);
    await service.stopForTransmission(TENANT_A, TX_A);
    expect(batches).toHaveLength(1);
    expect(batches[0].messages).toHaveLength(1);
  });

  it('un duplicado NO se reemite (ya viajó cuando se insertó)', async () => {
    const { service, ctx, batches } = await startedWithEmitters({
      chatBatchMs: 60_000,
    });
    const msg = {
      externalId: 'dup-1',
      author: 'Ana',
      text: 'gol',
      sentAt: new Date(T0 + 1_000),
    };
    await ctx.emit(msg);
    await ctx.emit(msg);
    await service.stopForTransmission(TENANT_A, TX_A);
    expect(batches).toHaveLength(1);
    expect(batches[0].messages).toHaveLength(1);
  });

  it('ventana spike → UN emit live_chat_spike con msgCount y zScore persistido', async () => {
    const { service, ctx, spikes } = await startedWithEmitters({
      chatBatchMs: 60_000,
    });

    for (let w = 0; w < 4; w++) await emitWindow(ctx, w, 5);
    await emitWindow(ctx, 4, 50, { authorPrefix: 'fan' });
    expect(spikes).toHaveLength(0); // la 4 aún no cerró
    await service.stopForTransmission(TENANT_A, TX_A);

    expect(spikes).toHaveLength(1);
    expect(spikes[0]).toMatchObject({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      windowStartMs: 4 * WINDOW,
      windowEndMs: 5 * WINDOW,
      msgCount: 50,
      zScore: null, // baseline estable → z infinito → se persiste/emite null
    });
  });

  it('ventanas normales no emiten spike (baseline/cold-start)', async () => {
    const { service, ctx, spikes } = await startedWithEmitters({
      chatBatchMs: 60_000,
    });
    await emitWindow(ctx, 0, 4);
    await emitWindow(ctx, 1, 4);
    await service.stopForTransmission(TENANT_A, TX_A);
    expect(spikes).toHaveLength(0);
  });

  it('recordChatWindowStats (backfill/manual) persiste el spike pero NO emite live_chat_spike', async () => {
    const { service, store, spikes } = await startedWithEmitters({
      chatBatchMs: 60_000,
    });
    // Baseline sembrado: 4 ventanas de 5 msgs → la ventana con 50 marca spike.
    for (let w = 0; w < 4; w++) {
      await store.insertSegmentStats({
        tenantId: TENANT_A,
        transmissionId: TX_A,
        windowStartMs: w * WINDOW,
        windowEndMs: (w + 1) * WINDOW,
        msgCount: 5,
        uniqueAuthors: 5,
        emoteDensity: 0,
        repeatedPhraseCount: 0,
        topAuthors: [],
        spike: false,
        zScore: null,
      });
    }
    const res = await service.recordChatWindowStats({
      tenantId: TENANT_A,
      transmissionId: TX_A,
      windowStartMs: 4 * WINDOW,
      windowEndMs: 5 * WINDOW,
      messages: Array.from({ length: 50 }, (_, i) => ({
        author: `fan${i}`,
        text: `vamos ${i}`,
      })),
    });
    expect(res.spike).toBe(true);
    // El spike queda persistido pero NO viaja por socket: una ventana
    // histórica/manual no debe prender el badge en vivo de la sala.
    expect(store.stats.at(-1)?.spike).toBe(true);
    expect(spikes).toHaveLength(0);
  });

  it('un emit que lanza no rompe la ingesta ni el próximo batch', async () => {
    let calls = 0;
    const { ctx } = await startedWithEmitters({
      chatBatchMs: 10,
      emitChatBatch: () => {
        calls += 1;
        throw new Error('socket caído');
      },
    });
    await ctx.emit({
      externalId: 'm-1',
      author: 'A',
      text: 'hola',
      sentAt: new Date(T0 + 1_000),
    });
    await wait(40);
    expect(calls).toBe(1); // el emit se intentó, el throw quedó contenido
    await ctx.emit({
      externalId: 'm-2',
      author: 'B',
      text: 'sigue',
      sentAt: new Date(T0 + 2_000),
    });
    await wait(40);
    expect(calls).toBe(2); // el servicio siguió emitiendo
  });
});
