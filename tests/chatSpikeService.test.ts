/**
 * Tests de `chatSpikeService` — funciones puras de features y spike.
 * Sin red, sin DB, sin clocks.
 */
import { describe, expect, it } from 'vitest';

import {
  aggregateChatMessages,
  authorKeyOf,
  computeSegmentFeatures,
  computeWindowFeatures,
  countRepeatedPhrases,
  detectChatSpike,
  evaluateChatWindow,
  isEmoteLikeToken,
  topAuthorsOf,
  zScore,
} from '../src/server/services/chatSpikeService';

describe('isEmoteLikeToken — proxy de emotes', () => {
  it('reconoce shortcodes :name:', () => {
    expect(isEmoteLikeToken(':kappa:')).toBe(true);
    expect(isEmoteLikeToken(':pepehappy:')).toBe(true);
    expect(isEmoteLikeToken(':fire:')).toBe(true);
  });

  it('reconoce tokens sin letras ni números (símbolos/emojis/emoticonos)', () => {
    expect(isEmoteLikeToken('🔥🔥')).toBe(true);
    expect(isEmoteLikeToken('!!!')).toBe(true);
    expect(isEmoteLikeToken('?!')).toBe(true);
    expect(isEmoteLikeToken('^^^')).toBe(true);
  });

  it('reconoce MAYÚSCULAS de ≥3 letras y palabras con !/?', () => {
    expect(isEmoteLikeToken('GOOOL')).toBe(true);
    expect(isEmoteLikeToken('VAMOS')).toBe(true);
    expect(isEmoteLikeToken('gol!')).toBe(true);
    // El regex de énfasis matchea el SUFIJO: 'serio?!' califica aunque la
    // frase completa tenga espacios — es un proxy, no un parser.
    expect(isEmoteLikeToken('en serio?!')).toBe(true);
    expect(isEmoteLikeToken('hola como estas')).toBe(false);
  });

  it('rechaza palabras normales y números', () => {
    expect(isEmoteLikeToken('hola')).toBe(false);
    expect(isEmoteLikeToken('que-tal')).toBe(false);
    expect(isEmoteLikeToken('12345')).toBe(false);
    expect(isEmoteLikeToken('xD')).toBe(false); // 2 chars, mixed case
    expect(isEmoteLikeToken('')).toBe(false);
  });
});

describe('authorKeyOf', () => {
  it('prefiere display name, cae a authorId y luego a (unknown)', () => {
    expect(authorKeyOf({ author: ' Ana ', authorId: 'UC123' })).toBe('Ana');
    expect(authorKeyOf({ author: null, authorId: 'UC123' })).toBe('UC123');
    expect(authorKeyOf({ author: '  ', authorId: null })).toBe('(unknown)');
  });
});

describe('countRepeatedPhrases', () => {
  it('cuenta n-gramas repetidos ≥ minRepeat (bigramas y trigramas)', () => {
    // "vamos vamos" ×3 → bigrama 'vamos vamos' aparece 3 veces (≥3).
    const texts = ['vamos vamos', 'vamos vamos', 'vamos vamos'];
    // Cada texto: bigrama 'vamos vamos' ×1 → total 3.
    // Trigramas: cada texto solo tiene 2 palabras → no hay.
    expect(countRepeatedPhrases(texts, { minRepeat: 3 })).toBe(3);
  });

  it('ignora n-gramas por debajo del umbral', () => {
    const texts = ['gol gol', 'gol gol']; // bigrama ×2 < 3
    expect(countRepeatedPhrases(texts, { minRepeat: 3 })).toBe(0);
  });

  it('normaliza case y puntuación', () => {
    const texts = ['GOOOL!!! ahora', 'goool ahora', 'goool, ahora!'];
    // bigrama 'goool ahora' ×3 → cuenta.
    expect(countRepeatedPhrases(texts, { minRepeat: 3 })).toBe(3);
  });

  it('respeta ngramSizes custom', () => {
    const texts = ['a b c', 'a b c', 'a b c'];
    expect(countRepeatedPhrases(texts, { minRepeat: 3, ngramSizes: [3] })).toBe(3);
    expect(countRepeatedPhrases(texts, { minRepeat: 3, ngramSizes: [4] })).toBe(0);
  });
});

describe('computeWindowFeatures / computeSegmentFeatures', () => {
  it('msgCount exacto, uniqueAuthors y topAuthors ordenados', () => {
    const msgs = [
      { author: 'Ana', text: 'hola' },
      { author: 'Ana', text: 'chau' },
      { author: 'Beto', text: 'hey' },
      { author: 'Caro', text: 'hi' },
    ];
    const f = computeSegmentFeatures(msgs);
    expect(f.msgCount).toBe(4);
    expect(f.uniqueAuthors).toBe(3);
    expect(f.topAuthors[0]).toEqual({ author: 'Ana', count: 2 });
    expect(f.topAuthors).toHaveLength(3);
  });

  it('emoteDensity = tokens emote-like por mensaje muestreado', () => {
    const msgs = [
      { author: 'A', text: 'GOOOL :fire:' }, // 2 emote-tokens / 1 msg
      { author: 'B', text: 'hola que tal' }, // 0
    ];
    const f = computeSegmentFeatures(msgs);
    expect(f.emoteDensity).toBeCloseTo(1); // 2 tokens / 2 msgs
  });

  it('autor sin nombre colapsa a (unknown) — no infla uniqueAuthors', () => {
    const f = computeSegmentFeatures([
      { author: null, text: 'a' },
      { author: null, text: 'b' },
    ]);
    expect(f.uniqueAuthors).toBe(1);
  });

  it('respeta maxTexts: msgCount exacto pero features de texto sobre muestra', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => ({
      author: `u${i}`,
      text: 'hola',
    }));
    const agg = aggregateChatMessages(msgs, { maxTexts: 3 });
    expect(agg.msgCount).toBe(10);
    expect(agg.texts).toHaveLength(3);
    const f = computeWindowFeatures(agg);
    expect(f.msgCount).toBe(10);
    expect(f.uniqueAuthors).toBe(10); // authorCounts exacto
    expect(f.emoteDensity).toBe(0);
  });
});

describe('topAuthorsOf', () => {
  it('ordena por count desc y desempata por nombre', () => {
    const out = topAuthorsOf(
      new Map([
        ['Zoe', 2],
        ['Ana', 2],
        ['Beto', 5],
      ]),
      2,
    );
    expect(out).toEqual([
      { author: 'Beto', count: 5 },
      { author: 'Ana', count: 2 }, // 'Ana' < 'Zoe' alfabéticamente
    ]);
  });
});

describe('zScore', () => {
  it('baseline vacío → null', () => {
    expect(zScore(10, [])).toBeNull();
  });

  it('varianza 0: igual a la media → 0; mayor → +Infinity; menor → -Infinity', () => {
    expect(zScore(10, [10, 10, 10])).toBe(0);
    expect(zScore(50, [10, 10, 10])).toBe(Number.POSITIVE_INFINITY);
    expect(zScore(0, [10, 10, 10])).toBe(Number.NEGATIVE_INFINITY);
  });

  it('caso normal', () => {
    // mean=10, var=((−2)²+0²+2²)/3=8/3, std≈1.633 → z≈12.25
    expect(zScore(30, [8, 10, 12])).toBeCloseTo(12.247, 2);
  });
});

describe('detectChatSpike', () => {
  it('cold start: baseline insuficiente → nunca spike', () => {
    const r = detectChatSpike(100, [10, 10], { minBaselineSize: 3 });
    expect(r.spike).toBe(false);
    expect(r.zScore).toBeNull();
    expect(r.baselineSize).toBe(2);
  });

  it('volumen alto vs baseline estable → spike', () => {
    // mean=10, std=0 → z=+Inf, msgCount≥minMessages → spike.
    const r = detectChatSpike(50, [10, 10, 10, 10, 10]);
    expect(r.spike).toBe(true);
    expect(r.zScore).toBe(Number.POSITIVE_INFINITY);
  });

  it('volumen alto con varianza → z finito ≥ threshold → spike', () => {
    const r = detectChatSpike(30, [8, 10, 12], { zThreshold: 2.5 });
    expect(r.zScore).toBeCloseTo(12.247, 2);
    expect(r.spike).toBe(true);
  });

  it('volumen dentro del baseline → no spike', () => {
    const r = detectChatSpike(11, [8, 10, 12], { zThreshold: 2.5 });
    expect(r.spike).toBe(false);
  });

  it('piso minMessages: 2 mensajes contra baseline de ceros NO es spike', () => {
    const r = detectChatSpike(2, [0, 0, 0]);
    expect(r.zScore).toBe(Number.POSITIVE_INFINITY);
    expect(r.spike).toBe(false);
  });

  it('usa sólo las últimas baselineWindowSize ventanas', () => {
    // baseline [1,1,1,1,100]: con window=3 usa [1,1,100] → msgCount 50:
    // mean≈34, std≈46.9 → z≈0.34 → NO spike (la ventana vieja de 100 infla la media).
    const r = detectChatSpike(50, [1, 1, 1, 1, 100], { baselineWindowSize: 3 });
    expect(r.baselineSize).toBe(3);
    expect(r.spike).toBe(false);
  });
});

describe('evaluateChatWindow', () => {
  it('features + spike en una llamada (atajo para el tracker)', () => {
    const messages = Array.from({ length: 40 }, (_, i) => ({
      author: `user${i % 10}`,
      text: `mensaje ${i}`,
    }));
    const { features, spike } = evaluateChatWindow({
      messages,
      baselineCounts: [5, 6, 5],
      spikeOpts: { minBaselineSize: 3 },
    });
    expect(features.msgCount).toBe(40);
    expect(features.uniqueAuthors).toBe(10);
    expect(spike.spike).toBe(true);
  });
});
