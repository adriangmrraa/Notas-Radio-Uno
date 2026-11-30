/**
 * chatSpikeService — detección de picos de chat (F1.1).
 *
 * Funciones PURAS y testeables: dado un conjunto de mensajes de una ventana
 * de 60s (alineada con los segmentos del recorder) computa el vector de
 * features y decide si la ventana es un "spike" — el chat explotó = momento
 * clipeable candidato.
 *
 * Diseño (ver brief F1.1 + estado del arte TwitchSnipBot/stream-clip-maker):
 *   - Ventana = segmento de 60s del recorder (NO ventana deslizante de 10s:
 *     el análisis corre por segmento cerrado).
 *   - Features por ventana: `msgCount`, `uniqueAuthors`, `emoteDensity`
 *     (proxy: shortcodes `:x:`, tokens sin letras, MAYÚSCULAS ≥3, palabras
 *     terminadas en `!`/`?!`), `repeatedPhraseCount` (bigramas/trigramas de
 *     palabras repetidos ≥ `minRepeat` veces — la gente repitiendo =
 *     reacción), `topAuthors`.
 *   - Spike = z-score de `msgCount` vs baseline rodante de las últimas N
 *     ventanas de la MISMA transmisión (media + desvío muestral).
 *   - `uniqueAuthors` pesa en la decisión vía features persistidas — un bot
 *     spam no debería gatillar clip aunque el volumen suba (F1.4 decide cómo
 *     combinarlas; acá quedan medidas).
 *
 * Todo es determinista: sin red, sin DB, sin clocks — los tests fijan
 * entradas y outputs exactos.
 */

// ─── Tipos ──────────────────────────────────────────────────────────────────

/** Mensaje mínimo para computar features (author puede faltar). */
export interface ChatMessageLike {
  author?: string | null;
  authorId?: string | null;
  text: string;
}

/**
 * Agregado de una ventana ya procesada — la forma en que el tracker de
 * `chatIngestionService` acumula mensajes sin guardar todos los textos.
 * `texts` puede ser una MUESTRA acotada (volúmenes extremos): `msgCount` y
 * `authorCounts` siguen siendo exactos, las features derivadas de texto
 * (emoteDensity, repeatedPhraseCount) se calculan sobre la muestra.
 */
export interface ChatWindowAggregate {
  /** Total real de mensajes en la ventana (aunque `texts` esté muestreado). */
  msgCount: number;
  /** Mensajes por autor (clave normalizada — ver `authorKeyOf`). */
  authorCounts: ReadonlyMap<string, number> | Record<string, number>;
  /** Textos de los mensajes (muestra acotada si la ventana es enorme). */
  texts: readonly string[];
}

/** Vector de features de una ventana — lo que se persiste en stats. */
export interface SegmentChatFeatures {
  msgCount: number;
  uniqueAuthors: number;
  /** Tokens "emote-like" por mensaje muestreado (0 si no hay textos). */
  emoteDensity: number;
  /** Ocurrencias totales de bigramas/trigramas repetidos ≥ minRepeat. */
  repeatedPhraseCount: number;
  /** Top autores por cantidad de mensajes (máx `topAuthorsLimit`). */
  topAuthors: Array<{ author: string; count: number }>;
}

export interface FeatureOptions {
  /** Máximo de autores en `topAuthors`. Default 5. */
  topAuthorsLimit?: number;
  /** Repeticiones mínimas para que un n-grama cuente como "frase repetida". Default 3. */
  minRepeat?: number;
  /** Tamaños de n-grama considerados. Default [2, 3] (bigramas + trigramas). */
  ngramSizes?: readonly number[];
}

export interface SpikeOptions {
  /** z-score mínimo para declarar spike. Default 2.5. */
  zThreshold?: number;
  /** Ventanas de baseline a considerar (las más recientes). Default 5. */
  baselineWindowSize?: number;
  /** Mínimo de ventanas de baseline para evaluar (cold start → no spike). Default 3. */
  minBaselineSize?: number;
  /** Piso absoluto de msgCount — evita spikes de 1-2 mensajes. Default 5. */
  minMessages?: number;
}

export interface SpikeResult {
  spike: boolean;
  /**
   * z-score de msgCount vs baseline. `null` cuando el baseline es
   * insuficiente. `Infinity`/`-Infinity` cuando la varianza es 0 y el valor
   * difiere de la media (actividad tras silencio total) — el caller debe
   * sanitizar antes de persistir (PG `real` no acepta Infinity).
   */
  zScore: number | null;
  msgCount: number;
  /** Tamaño del baseline efectivamente usado. */
  baselineSize: number;
}

// ─── Features ───────────────────────────────────────────────────────────────

/**
 * Clave de autor para features: display name si existe, si no el id
 * externo, si no un bucket compartido '(unknown)'. El display name puede
 * repetirse entre canales distintos — limitación aceptada del proxy (el id
 * externo no siempre está disponible).
 */
export function authorKeyOf(msg: { author?: string | null; authorId?: string | null }): string {
  const name = (msg.author ?? '').trim();
  if (name) return name;
  const id = (msg.authorId ?? '').trim();
  return id || '(unknown)';
}

/**
 * Token "emote-like" — proxy deliberadamente barato (sin lista de emotes
 * por plataforma):
 *   1. `:shortcode:`        → :kappa:, :fire:, :pepehappy:
 *   2. solo signos/emoji    → "!!!", ":)", "xD" no (tiene letras), "🔥🔥"
 *   3. PALABRA EN MAYÚSCULAS → "GOOOL", "VAMOS", "NOOO"
 *   4. palabra + `!`/`?!`   → "gol!", "en serio?!"
 */
export function isEmoteLikeToken(token: string): boolean {
  const t = token.trim();
  if (!t) return false;
  if (/^:[\w+\-]+:$/.test(t)) return true;
  // Sin letras NI números: símbolos, emoticonos y emoji puros.
  if (/^[^\p{L}\p{N}\s]+$/u.test(t)) return true;
  // ≥3 letras mayúsculas seguidas (unicode-aware: Ñ, acentos).
  if (/^[\p{Lu}]{3,}$/u.test(t)) return true;
  // Termina en '!' o en '?!'/'!!' — signo de énfasis/reacción.
  if (/\p{L}+[!?]{1,3}$/u.test(t) && /[!?]/.test(t)) return true;
  return false;
}

/** Normaliza un texto a tokens de palabras para n-gramas. */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

/**
 * Cuenta ocurrencias de bigramas/trigramas de palabras repetidos ≥
 * `minRepeat` veces a lo largo de los textos de la ventana. Cada n-grama
 * calificado aporta SU frecuencia total (solape bigrama/trigrama cuenta
 * doble — es señal de repetición, no una métrica exacta).
 */
export function countRepeatedPhrases(
  texts: readonly string[],
  opts: { minRepeat?: number; ngramSizes?: readonly number[] } = {},
): number {
  const minRepeat = opts.minRepeat ?? 3;
  const sizes = opts.ngramSizes ?? [2, 3];
  const freq = new Map<string, number>();

  for (const text of texts) {
    const words = wordsOf(text);
    for (const size of sizes) {
      if (words.length < size) continue;
      for (let i = 0; i + size <= words.length; i++) {
        const gram = words.slice(i, i + size).join(' ');
        freq.set(gram, (freq.get(gram) ?? 0) + 1);
      }
    }
  }

  let total = 0;
  for (const count of freq.values()) {
    if (count >= minRepeat) total += count;
  }
  return total;
}

/** Top N autores por cantidad de mensajes (desempate: nombre ascendente). */
export function topAuthorsOf(
  authorCounts: ReadonlyMap<string, number> | Record<string, number>,
  limit = 5,
): Array<{ author: string; count: number }> {
  const entries =
    authorCounts instanceof Map
      ? [...authorCounts.entries()]
      : Object.entries(authorCounts);
  return entries
    .map(([author, count]) => ({ author, count }))
    .sort((a, b) => b.count - a.count || a.author.localeCompare(b.author))
    .slice(0, Math.max(0, limit));
}

function authorCountsEntries(
  authorCounts: ReadonlyMap<string, number> | Record<string, number>,
): Array<[string, number]> {
  return authorCounts instanceof Map
    ? [...authorCounts.entries()]
    : Object.entries(authorCounts);
}

/**
 * Features de una ventana desde su agregado. `emoteDensity` = tokens
 * emote-like por mensaje muestreado; `repeatedPhraseCount` sobre los textos
 * muestreados; `uniqueAuthors`/`topAuthors` sobre el conteo exacto.
 */
export function computeWindowFeatures(
  agg: ChatWindowAggregate,
  opts: FeatureOptions = {},
): SegmentChatFeatures {
  const topAuthorsLimit = opts.topAuthorsLimit ?? 5;
  const authorEntries = authorCountsEntries(agg.authorCounts);

  let emoteTokens = 0;
  for (const text of agg.texts) {
    for (const token of text.split(/\s+/)) {
      if (isEmoteLikeToken(token)) emoteTokens += 1;
    }
  }

  return {
    msgCount: agg.msgCount,
    uniqueAuthors: authorEntries.length,
    emoteDensity: agg.texts.length > 0 ? emoteTokens / agg.texts.length : 0,
    repeatedPhraseCount: countRepeatedPhrases(agg.texts, {
      minRepeat: opts.minRepeat,
      ngramSizes: opts.ngramSizes,
    }),
    topAuthors: topAuthorsOf(agg.authorCounts, topAuthorsLimit),
  };
}

/**
 * Agrega mensajes crudos al formato `ChatWindowAggregate` — `msgCount` es
 * el total real; `texts` se acota a `maxTexts` (muestra para features de
 * texto en ventanas extremas).
 */
export function aggregateChatMessages(
  messages: readonly ChatMessageLike[],
  opts: { maxTexts?: number } = {},
): ChatWindowAggregate {
  const maxTexts = opts.maxTexts ?? Number.POSITIVE_INFINITY;
  const authorCounts = new Map<string, number>();
  const texts: string[] = [];

  for (const msg of messages) {
    const key = authorKeyOf(msg);
    authorCounts.set(key, (authorCounts.get(key) ?? 0) + 1);
    if (texts.length < maxTexts) texts.push(msg.text ?? '');
  }

  return { msgCount: messages.length, authorCounts, texts };
}

/** Features directo desde mensajes crudos (atajo de las dos anteriores). */
export function computeSegmentFeatures(
  messages: readonly ChatMessageLike[],
  opts: FeatureOptions & { maxTexts?: number } = {},
): SegmentChatFeatures {
  return computeWindowFeatures(
    aggregateChatMessages(messages, { maxTexts: opts.maxTexts }),
    opts,
  );
}

// ─── Spike detection ────────────────────────────────────────────────────────

/** z-score de `value` contra el baseline. `null` si no hay baseline. */
export function zScore(value: number, baseline: readonly number[]): number | null {
  if (baseline.length === 0) return null;
  const mean = baseline.reduce((s, v) => s + v, 0) / baseline.length;
  const variance =
    baseline.reduce((s, v) => s + (v - mean) * (v - mean), 0) / baseline.length;
  const std = Math.sqrt(variance);
  if (std === 0) {
    if (value === mean) return 0;
    return value > mean ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  }
  return (value - mean) / std;
}

/**
 * Decide si `msgCount` es un spike vs el baseline rodante (los últimos
 * `baselineWindowSize` valores, los más recientes al final del array).
 *
 * Reglas:
 *   - baseline insuficiente (< `minBaselineSize`) → NO spike (cold start:
 *     no se puede saber qué es "normal" para esta transmisión).
 *   - spike = zScore ≥ `zThreshold` Y msgCount ≥ `minMessages` (piso
 *     absoluto anti-ruido: 1-2 mensajes nunca son pico).
 */
export function detectChatSpike(
  msgCount: number,
  baselineCounts: readonly number[],
  opts: SpikeOptions = {},
): SpikeResult {
  const zThreshold = opts.zThreshold ?? 2.5;
  const baselineWindowSize = opts.baselineWindowSize ?? 5;
  const minBaselineSize = opts.minBaselineSize ?? 3;
  const minMessages = opts.minMessages ?? 5;

  const usable = baselineCounts.slice(-Math.max(1, baselineWindowSize));
  const baselineSize = usable.length;

  if (baselineSize < minBaselineSize) {
    return { spike: false, zScore: null, msgCount, baselineSize };
  }

  const z = zScore(msgCount, usable);
  // Infinity >= zThreshold cubre el caso std=0 (actividad tras silencio);
  // el piso minMessages evita que 1-2 mensajes gatillen un "pico".
  const spike = z !== null && msgCount >= minMessages && z >= zThreshold;

  return { spike, zScore: z, msgCount, baselineSize };
}

/**
 * Atajo: features + spike en una llamada. Acepta mensajes crudos O un
 * agregado ya computado (el tracker de `chatIngestionService` usa el
 * agregado para no retener textos de ventanas enormes).
 */
export function evaluateChatWindow(input: {
  messages?: readonly ChatMessageLike[];
  aggregate?: ChatWindowAggregate;
  baselineCounts: readonly number[];
  featureOpts?: FeatureOptions;
  aggregateOpts?: { maxTexts?: number };
  spikeOpts?: SpikeOptions;
}): { features: SegmentChatFeatures; spike: SpikeResult } {
  const agg =
    input.aggregate ??
    aggregateChatMessages(input.messages ?? [], {
      maxTexts: input.aggregateOpts?.maxTexts,
    });
  const features = computeWindowFeatures(agg, input.featureOpts);
  const spike = detectChatSpike(features.msgCount, input.baselineCounts, input.spikeOpts);
  return { features, spike };
}
