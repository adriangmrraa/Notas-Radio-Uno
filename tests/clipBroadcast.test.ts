/**
 * clipBroadcast.test.ts — builders puros del spec broadcast (port de
 * build_clips_data.py): wordsFromSegments, buildBroadcastCues,
 * buildBroadcastScenes, buildBroadcastSfx, pickIntroSec.
 *
 * Sin DB ni Remotion — las funciones son puras y exportadas para test.
 */
import { describe, expect, it } from 'vitest';

import {
  buildBroadcastCues,
  buildBroadcastScenes,
  buildBroadcastSfx,
  pickIntroSec,
  wordsFromSegments,
  type BroadcastWord,
} from '../src/server/services/clipBroadcastService';

const seg = (startMs: number, endMs: number, text: string) => ({
  startMs,
  endMs,
  text,
});

function words(text: string, t0: number, step = 0.4): BroadcastWord[] {
  return text
    .split(' ')
    .map((w, i) => ({ w, t0: t0 + i * step, t1: t0 + i * step + step * 0.8 }));
}

describe('wordsFromSegments', () => {
  it('reparte el tiempo del segmento proporcional al largo de cada palabra', () => {
    const out = wordsFromSegments(
      [seg(1000, 3000, 'hola mundo cruel')],
      1000,
      2000,
    );
    expect(out).toHaveLength(3);
    expect(out[0].t0).toBeCloseTo(0, 2);
    expect(out[2].t1).toBeCloseTo(2, 2);
    // 'hola'(4)+'mundo'(5)+'cruel'(5) → mundo empieza después de hola
    expect(out[1].t0).toBeGreaterThan(out[0].t0);
  });

  it('descarta segmentos fuera de la ventana y ordena por t0', () => {
    const out = wordsFromSegments(
      [
        seg(5000, 6000, 'fuera de rango'),
        seg(1500, 2500, 'dentro uno'),
        seg(1000, 1400, 'dentro cero'),
      ],
      1000,
      2000,
    );
    const first = out[0].w;
    expect(first).toBe('dentro');
    // 'fuera de rango' está fuera → ninguna palabra con t0 >= 4
    expect(out.every((w) => w.t0 < 4)).toBe(true);
  });

  it('clampa segmentos que cruzan los bordes de la ventana', () => {
    const out = wordsFromSegments(
      [seg(0, 5000, 'a b c d e')],
      1000,
      2000,
    );
    expect(out.length).toBe(5);
    expect(out[0].t0).toBeGreaterThanOrEqual(0);
    expect(out[out.length - 1].t1).toBeLessThanOrEqual(2);
  });
});

describe('buildBroadcastCues', () => {
  it('agrupa en cues de máx 4 palabras', () => {
    const cues = buildBroadcastCues(words('uno dos tres cuatro cinco seis', 0));
    expect(cues.length).toBe(2);
    expect(cues[0].words).toHaveLength(4);
    expect(cues[1].words).toHaveLength(2);
  });

  it('corta por pausa > 0.85s', () => {
    const ws = [
      { w: 'hola', t0: 0, t1: 0.4 },
      { w: 'mundo', t0: 0.5, t1: 0.9 },
      { w: 'después', t0: 2.0, t1: 2.4 }, // gap 1.1s
    ];
    const cues = buildBroadcastCues(ws);
    expect(cues).toHaveLength(2);
    expect(cues[1].words[0].w).toBe('después');
  });

  it('corta en puntuación de fin de frase con ≥2 palabras', () => {
    const ws = words('Esto es importante. Y sigue la idea', 0);
    const cues = buildBroadcastCues(ws);
    const joined = cues.map((c) => c.words.map((w) => w.w).join(' '));
    expect(joined.some((s) => s.includes('importante.'))).toBe(true);
  });

  it('no corta en puntuación si el cue tiene 1 sola palabra', () => {
    const ws = [
      { w: 'Inicio.', t0: 0, t1: 0.5 },
      { w: 'sigue', t0: 0.6, t1: 1.0 },
    ];
    const cues = buildBroadcastCues(ws);
    expect(cues).toHaveLength(1);
  });
});

describe('buildBroadcastScenes', () => {
  // 80 palabras × ~0.37s ≈ 30s — cubre toda la duración del clip de test.
  const ws = words(
    Array.from({ length: 80 }, (_, i) => `palabra${i}`).join(' '),
    0,
    0.37,
  );

  it('cubre el clip desde introSec hasta el final sin huecos', () => {
    const scenes = buildBroadcastScenes({
      words: ws,
      durationSec: 30,
      introSec: 4,
      clipKey: 'abcdef12',
      clipIdx: 0,
    });
    expect(scenes.length).toBeGreaterThan(3);
    expect(scenes[0].t0).toBe(4);
    for (let i = 1; i < scenes.length; i++) {
      expect(scenes[i].t0).toBeCloseTo(scenes[i - 1].t1, 3);
    }
    expect(scenes[scenes.length - 1].t1).toBeCloseTo(30, 3);
  });

  it('nunca termina en escena gfx o still', () => {
    const scenes = buildBroadcastScenes({
      words: ws,
      durationSec: 29,
      introSec: 4,
      clipKey: 'abcdef12',
      clipIdx: 1,
    });
    expect(scenes[scenes.length - 1].mode).toBe('speaker');
  });

  it('escenas gfx tienen overlay y keyword; speaker no', () => {
    const scenes = buildBroadcastScenes({
      words: ws,
      durationSec: 30,
      introSec: 4,
      clipKey: 'abcdef12',
      clipIdx: 0,
    });
    const gfx = scenes.find((s) => s.mode === 'gfx');
    expect(gfx).toBeDefined();
    expect(gfx!.overlay.length).toBeGreaterThan(0);
    const spk = scenes.find((s) => s.mode === 'speaker');
    expect(spk!.overlay).toBe('');
  });

  it('escenas still referencian stills bajo runtime/<clipKey>/', () => {
    const scenes = buildBroadcastScenes({
      words: ws,
      durationSec: 30,
      introSec: 4,
      clipKey: 'deadbeef',
      clipIdx: 0,
    });
    const still = scenes.find((s) => s.mode === 'still');
    expect(still).toBeDefined();
    expect(still!.still).toMatch(/^runtime\/deadbeef\/still-\d+\.jpg$/);
  });

  it('clip más corto que el intro → una sola escena speaker', () => {
    const scenes = buildBroadcastScenes({
      words: ws,
      durationSec: 3,
      introSec: 4,
      clipKey: 'abcdef12',
      clipIdx: 0,
    });
    expect(scenes).toHaveLength(1);
    expect(scenes[0].mode).toBe('speaker');
  });
});

describe('buildBroadcastSfx', () => {
  it('arranca con riser+impact y cierra con chime', () => {
    const scenes = buildBroadcastScenes({
      words: words('a b c d e f g h i j k l m n o p', 0),
      durationSec: 20,
      introSec: 4,
      clipKey: 'abcdef12',
      clipIdx: 0,
    });
    const sfx = buildBroadcastSfx({ scenes, durationSec: 20, introSec: 4 });
    expect(sfx[0].file).toBe('riser.mp3');
    expect(sfx[1].file).toBe('impact-bass-1.mp3');
    expect(sfx[sfx.length - 1].file).toBe('chime.mp3');
    // whoosh en cada corte de escena post-intro
    const whooshes = sfx.filter((s) => s.file === 'whoosh-short.mp3');
    expect(whooshes.length).toBeGreaterThan(0);
  });
});

describe('pickIntroSec', () => {
  it('corta al final de la primera frase dentro de los primeros 8s', () => {
    const ws = [
      { w: 'Mirá', t0: 0.2, t1: 0.6 },
      { w: 'esto.', t0: 0.7, t1: 1.2 },
      { w: 'sigue', t0: 1.3, t1: 1.7 },
      { w: 'hablando', t0: 1.8, t1: 2.3 },
    ];
    // 'esto.' termina en 1.2 < 2.5 → no califica; busca otra con t1>=2.5
    const ws2 = [
      ...ws,
      { w: 'importante.', t0: 2.4, t1: 3.0 },
    ];
    expect(pickIntroSec(ws2)).toBeCloseTo(3.1, 1);
  });

  it('fallback 4.2 cuando no hay frase suitable', () => {
    const ws = words('palabras sueltas sin pausa', 0, 0.3);
    expect(pickIntroSec(ws)).toBe(4.2);
  });
});
