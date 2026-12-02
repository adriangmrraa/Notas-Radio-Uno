/**
 * ingestUrl.test.ts — enrutado de "pegar link" (PD-08): live vs VOD.
 *
 * Sin red ni DB: todos los efectos (startLive, detectLive, downloads,
 * ingestVod, analyze) van inyectados — mismo patrón deps del servicio.
 */
import { describe, expect, it, vi } from 'vitest';

import { ingestFromUrl } from '../src/server/services/ingestUrlService';
import type { TransmissionRow } from '../src/server/services/transmissionService';

const TENANT = 'tenant-test';

const fakeTx = { id: 'tx-1', tenantId: TENANT } as unknown as TransmissionRow;

function makeDeps(overrides: Record<string, unknown> = {}) {
  const calls = {
    startLive: [] as unknown[],
    ingestVod: [] as unknown[],
    analyze: [] as unknown[],
    downloadPlatform: [] as unknown[],
    downloadDirect: [] as unknown[],
  };
  const deps = {
    startLive: vi.fn(async (input: unknown) => {
      calls.startLive.push(input);
      return { transmission: fakeTx, sourceKind: 'youtube' };
    }),
    detectLive: vi.fn(async () => ({
      found: false,
      liveUrl: null,
      title: null,
      platform: 'youtube',
      error: 'Canal encontrado pero no hay live activo',
    })),
    downloadPlatform: vi.fn(async (url: string) => {
      calls.downloadPlatform.push(url);
      return { filePath: '/tmp/fake.mp4', bytes: 123, fileName: 'fake.mp4' };
    }),
    downloadDirect: vi.fn(async (url: string) => {
      calls.downloadDirect.push(url);
      return { filePath: '/tmp/direct.mp4', bytes: 55, fileName: 'direct.mp4' };
    }),
    ingestVod: vi.fn(async (input: unknown) => {
      calls.ingestVod.push(input);
      return { transmission: fakeTx };
    }),
    analyze: vi.fn(async (t: string, id: string) => {
      calls.analyze.push([t, id]);
    }),
    findExistingLive: vi.fn(async () => null),
    ...overrides,
  };
  return { deps, calls };
}

describe('ingestFromUrl — enrutado', () => {
  it('URL genérica (no plataforma ni archivo) → intenta live', async () => {
    const { deps, calls } = makeDeps();
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://example.com/live/page' },
      deps as never,
    );
    expect(res.mode).toBe('live');
    expect(calls.startLive).toHaveLength(1);
    expect(calls.downloadPlatform).toHaveLength(0);
  });

  it('URL no-http → 400', async () => {
    const { deps } = makeDeps();
    await expect(
      ingestFromUrl({ tenantId: TENANT, url: 'ftp://x.com/v.mp4' }, deps as never),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('YouTube con live al aire → startLive con la URL resuelta, mode=live', async () => {
    const { deps, calls } = makeDeps({
      detectLive: vi.fn(async () => ({
        found: true,
        liveUrl: 'https://youtube.com/watch?v=LIVE123',
        title: 'Programa en vivo',
        platform: 'youtube',
        error: null,
      })),
    });
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://youtube.com/@canal/live', programId: 'p1' },
      deps as never,
    );
    expect(res.mode).toBe('live');
    expect(res.title).toBe('Programa en vivo');
    expect(calls.startLive).toEqual([
      expect.objectContaining({ streamUrl: 'https://youtube.com/watch?v=LIVE123', programId: 'p1' }),
    ]);
    expect(calls.ingestVod).toHaveLength(0);
  });

  it('live ya abierto para la misma URL → dedupe, no crea otra corrida', async () => {
    const { deps, calls } = makeDeps({
      detectLive: vi.fn(async () => ({
        found: true,
        liveUrl: 'https://youtube.com/watch?v=LIVE123',
        title: 'Programa en vivo',
        platform: 'youtube',
        error: null,
      })),
      findExistingLive: vi.fn(async () => fakeTx),
    });
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://youtube.com/@canal/live' },
      deps as never,
    );
    expect(res.mode).toBe('live');
    expect(res.transmission).toBe(fakeTx);
    expect(calls.startLive).toHaveLength(0);
  });

  it('YouTube VOD (watch?v=) sin live → yt-dlp + vod ingest + análisis', async () => {
    const { deps, calls } = makeDeps();
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://youtube.com/watch?v=ABC123' },
      deps as never,
    );
    expect(res.mode).toBe('vod');
    expect(calls.downloadPlatform).toEqual(['https://youtube.com/watch?v=ABC123']);
    expect(calls.ingestVod).toEqual([
      expect.objectContaining({ filePath: '/tmp/fake.mp4', originalName: 'fake.mp4' }),
    ]);
    // análisis disparado en background (el push es síncrono en el fake)
    expect(calls.analyze).toEqual([[TENANT, 'tx-1']]);
  });

  it('YouTube canal SIN live → 400 (no baja "el mejor video del canal")', async () => {
    const { deps, calls } = makeDeps();
    await expect(
      ingestFromUrl({ tenantId: TENANT, url: 'https://youtube.com/@miCanal' }, deps as never),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(calls.downloadPlatform).toHaveLength(0);
  });

  it('Twitch VOD (/videos/) sin live → yt-dlp + vod', async () => {
    const { deps, calls } = makeDeps();
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://twitch.tv/somechannel/videos/12345' },
      deps as never,
    );
    expect(res.mode).toBe('vod');
    expect(calls.downloadPlatform).toHaveLength(1);
  });

  it('URL directa a .mp4 → fetch capado + vod (sin yt-dlp)', async () => {
    const { deps, calls } = makeDeps();
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://cdn.example.com/programa.mp4?sig=1' },
      deps as never,
    );
    expect(res.mode).toBe('vod');
    expect(calls.downloadDirect).toEqual(['https://cdn.example.com/programa.mp4?sig=1']);
    expect(calls.downloadPlatform).toHaveLength(0);
  });

  it('URL de stream genérico (m3u8) → start-live directo', async () => {
    const { deps, calls } = makeDeps();
    const res = await ingestFromUrl(
      { tenantId: TENANT, url: 'https://example.com/live/stream.m3u8' },
      deps as never,
    );
    expect(res.mode).toBe('live');
    expect(calls.startLive).toEqual([
      expect.objectContaining({ streamUrl: 'https://example.com/live/stream.m3u8' }),
    ]);
  });
});
