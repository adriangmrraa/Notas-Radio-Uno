/**
 * clipMotion.test.ts — dispatch del worker para kind 'motion' (video
 * motion-only Remotion) + auto-encolado tras 'subtitles'.
 *
 * Sin DB ni Remotion: store en memoria + motionRender/enqueueMotion
 * inyectados — mismo patrón que clipSubtitles.test.ts.
 */
import { describe, expect, it } from 'vitest';

import { createClipRenderWorker } from '../src/server/services/clipRenderWorker';
import { createMemoryRenderJobsStore } from './helpers/memoryRenderJobsStore';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const CLIP_A = '00000000-0000-4000-8000-0000000000c1';
const T0 = new Date('2026-12-02T12:00:00.000Z');

function makeIo() {
  const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
  return {
    emitted,
    io: {
      to: (room: string) => ({
        emit: (event: string, payload: unknown) => {
          emitted.push({ room, event, payload });
          return true;
        },
      }),
    },
  };
}

describe('clipRenderWorker dispatch motion', () => {
  it("kind 'motion' → motionRender con clipId+format del payload → markDone + emit", async () => {
    const { store, state } = createMemoryRenderJobsStore({
      jobs: [
        {
          tenantId: TENANT_A,
          kind: 'motion',
          clipId: CLIP_A,
          payload: { clipId: CLIP_A, format: 'horizontal' },
          maxAttempts: 3,
        },
      ],
      now: () => T0,
    });
    const { io, emitted } = makeIo();
    const calls: unknown[] = [];
    const worker = createClipRenderWorker(
      {
        store,
        now: () => T0,
        autoMotionAfterSubtitles: false,
        motionRender: async (input) => {
          calls.push(input);
          return {
            clipId: input.clipId,
            videoPath: '/out/motion_x.mp4',
            format: input.format ?? 'vertical',
            compositionId: 'MomentVideoH',
          };
        },
      },
      io,
    );

    await worker.tick();

    expect(calls).toEqual([
      { tenantId: TENANT_A, clipId: CLIP_A, format: 'horizontal' },
    ]);
    expect(state.jobs[0].status).toBe('done');
    expect(emitted).toEqual([
      {
        room: `tenant:${TENANT_A}`,
        event: 'clip:render:done',
        payload: expect.objectContaining({
          clipId: CLIP_A,
          kind: 'motion',
          videoPath: '/out/motion_x.mp4',
          format: 'horizontal',
        }),
      },
    ]);
  });

  it("kind 'motion' sin format en payload → default 'vertical'", async () => {
    const { store } = createMemoryRenderJobsStore({
      jobs: [
        {
          tenantId: TENANT_A,
          kind: 'motion',
          payload: { clipId: CLIP_A },
        },
      ],
      now: () => T0,
    });
    const calls: Array<{ format?: string }> = [];
    const worker = createClipRenderWorker({
      store,
      now: () => T0,
      autoMotionAfterSubtitles: false,
      motionRender: async (input) => {
        calls.push(input);
        return {
          clipId: input.clipId,
          videoPath: '/out/m.mp4',
          format: 'vertical',
          compositionId: 'MomentVideoV',
        };
      },
    });

    await worker.tick();
    expect(calls[0].format).toBe('vertical');
  });

  it('motionRender que tira → markFailed con backoff lineal', async () => {
    const { store, state } = createMemoryRenderJobsStore({
      jobs: [
        {
          tenantId: TENANT_A,
          kind: 'motion',
          clipId: CLIP_A,
          payload: { clipId: CLIP_A },
          maxAttempts: 3,
        },
      ],
      now: () => T0,
    });
    const worker = createClipRenderWorker({
      store,
      now: () => T0,
      autoMotionAfterSubtitles: false,
      motionRender: async () => {
        throw new Error('remotion falló');
      },
    });

    await worker.tick();

    const job = state.jobs[0];
    expect(job.status).toBe('pending');
    expect(job.lastError).toContain('remotion falló');
    expect(job.runAt.getTime()).toBe(T0.getTime() + 60_000);
  });
});

describe('clipRenderWorker auto-encolado motion tras subtitles', () => {
  const subtitlesJob = {
    tenantId: TENANT_A,
    kind: 'subtitles',
    clipId: CLIP_A,
    payload: { clipId: CLIP_A },
    maxAttempts: 3,
  };

  const burnOk = async (input: { clipId: string }) => ({
    clipId: input.clipId,
    videoPath: '/out/x_sub.mp4',
    cues: 3,
    lowerThirds: 1,
    logo: true,
    progressBar: true,
  });

  it("subtitles OK → encola job 'motion' para el mismo clip", async () => {
    const { store, state } = createMemoryRenderJobsStore({
      jobs: [subtitlesJob],
      now: () => T0,
    });
    const enqueued: unknown[] = [];
    const worker = createClipRenderWorker({
      store,
      now: () => T0,
      autoMotionAfterSubtitles: true,
      enqueueMotion: async (v) => {
        enqueued.push(v);
      },
      burnSubtitles: burnOk,
    });

    await worker.tick();
    // El enqueue es fire-and-forget: un tick extra de espera determinista.
    await new Promise((r) => setTimeout(r, 0));

    expect(enqueued).toEqual([{ tenantId: TENANT_A, clipId: CLIP_A }]);
  });

  it("subtitles OK con autoMotionAfterSubtitles=false → NO encola", async () => {
    const { store } = createMemoryRenderJobsStore({
      jobs: [subtitlesJob],
      now: () => T0,
    });
    const enqueued: unknown[] = [];
    const worker = createClipRenderWorker({
      store,
      now: () => T0,
      autoMotionAfterSubtitles: false,
      enqueueMotion: async (v) => {
        enqueued.push(v);
      },
      burnSubtitles: burnOk,
    });

    await worker.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(enqueued).toHaveLength(0);
  });

  it("subtitles que falla → NO encola motion", async () => {
    const { store } = createMemoryRenderJobsStore({
      jobs: [subtitlesJob],
      now: () => T0,
    });
    const enqueued: unknown[] = [];
    const worker = createClipRenderWorker({
      store,
      now: () => T0,
      autoMotionAfterSubtitles: true,
      enqueueMotion: async (v) => {
        enqueued.push(v);
      },
      burnSubtitles: async () => {
        throw new Error('ffmpeg boom');
      },
    });

    await worker.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(enqueued).toHaveLength(0);
  });
});
