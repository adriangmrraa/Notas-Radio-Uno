/**
 * clipGeneration.test.ts — momentos detectados → jobs 'cut' (Épica E).
 *
 * Sin DB ni cola real: listMoments/getConfig/setAutoClips/enqueue van
 * inyectados — el servicio es puro orquestación + idempotencia.
 */
import { describe, expect, it, vi } from 'vitest';

import { generateClipsFromMoments } from '../src/server/services/clipGenerationService';

const TENANT = 'tenant-a';
const TX = 'tx-1';

function moment(id: string, score = 0.9, startMs = 0, endMs = 30_000) {
  return { id, startMs, endMs, title: `momento ${id}`, score };
}

function makeDeps(overrides: Record<string, unknown> = {}) {
  const enqueued: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  let storedIds: string[] = [];
  const deps = {
    // listMoments ya devuelve filtrado por score (el filtro vive en la query).
    listMoments: vi.fn(async () => [moment('m1'), moment('m2', 0.8)]),
    getConfig: vi.fn(async () => ({ autoClips: { momentIds: storedIds } })),
    setAutoClips: vi.fn(async (_t: string, _id: string, ids: string[]) => {
      storedIds = ids;
    }),
    enqueue: vi.fn(async (v: { kind: string; payload: Record<string, unknown> }) => {
      enqueued.push(v);
      return { id: `job-${enqueued.length}` };
    }),
    maxClips: 5,
    minScore: 0.5,
    ...overrides,
  };
  return { deps, enqueued, getStored: () => storedIds };
}

describe('generateClipsFromMoments', () => {
  it('encola un job cut por momento elegible con su ventana', async () => {
    const { deps, enqueued } = makeDeps();
    const res = await generateClipsFromMoments(
      { tenantId: TENANT, transmissionId: TX },
      deps as never,
    );
    expect(res.enqueued).toBe(2);
    expect(enqueued[0]).toMatchObject({
      kind: 'cut',
      payload: expect.objectContaining({
        transmissionId: TX,
        startMs: 0,
        endMs: 30_000,
        momentId: 'm1',
      }),
    });
  });

  it('es idempotente: segunda corrida no re-encola los mismos momentos', async () => {
    const { deps, enqueued } = makeDeps();
    await generateClipsFromMoments({ tenantId: TENANT, transmissionId: TX }, deps as never);
    const res2 = await generateClipsFromMoments(
      { tenantId: TENANT, transmissionId: TX },
      deps as never,
    );
    expect(res2.enqueued).toBe(0);
    expect(enqueued).toHaveLength(2); // sin duplicados
  });

  it('respeta maxClips aunque haya más candidatos', async () => {
    const { deps, enqueued } = makeDeps({
      maxClips: 2,
      listMoments: vi.fn(async () => [
        moment('a'), moment('b'), moment('c'), moment('d'),
      ]),
    });
    const res = await generateClipsFromMoments(
      { tenantId: TENANT, transmissionId: TX },
      deps as never,
    );
    expect(res.enqueued).toBe(2);
    expect(enqueued).toHaveLength(2);
  });

  it('disabled → no encola nada', async () => {
    const { deps, enqueued } = makeDeps({ disabled: true });
    const res = await generateClipsFromMoments(
      { tenantId: TENANT, transmissionId: TX },
      deps as never,
    );
    expect(res.enqueued).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  it('sin momentos → enqueued 0, no toca setAutoClips', async () => {
    const { deps } = makeDeps({ listMoments: vi.fn(async () => []) });
    const res = await generateClipsFromMoments(
      { tenantId: TENANT, transmissionId: TX },
      deps as never,
    );
    expect(res).toEqual({ enqueued: 0, skipped: 0, momentIds: [] });
    expect(deps.setAutoClips).not.toHaveBeenCalled();
  });
});
