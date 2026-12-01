/**
 * topicAnalysisService — confirmación en 2 fases del análisis de temas +
 * extracción de insights (BRIEF-topic-confirmation).
 *
 * Problema que resuelve (docs/ARCHITECTURE.md, "Sistema de confirmacion en
 * 2 fases"): en radio en vivo los conductores hacen tangentes breves y
 * vuelven al tema principal. Publicar en la primera detección genera notas
 * prematuras ("Saludos a Clorinda" cuando el tema real era la obra en la
 * ruta 11). Por eso un tema completed+newsworthy NO se publica al toque:
 *
 *   Fase 1 — primera detección completed+newsworthy:
 *     - confidence 'high'                → CONFIRMADO, se publica.
 *     - confidence 'medium'/'low'        → pendiente de confirmación
 *       (`topic_pending_confirmations`, tenant-scoped, sobrevive restarts).
 *   Fase 2 — análisis siguiente:
 *     - el tema pendiente vuelve completed+newsworthy → CONFIRMADO.
 *     - el tema pendiente vuelve 'ongoing'         → `retakenTopics`
 *       (falso positivo evitado: era tangente, se descarta).
 *
 * El estado pendiente vive en DB vía `TopicAnalysisStore` — NUNCA en
 * memoria del proceso. TODA query filtra por `tenant_id` (fail-closed:
 * un scope/tenant ajeno devuelve vacío y no escribe nada).
 *
 * La lógica es port a mano del algoritmo de referencia
 * (`service/topicService.js` + `service/insightService.js` de la rama
 * `claude/automate-transcription-publishing-GiWew`, stack better-sqlite3 —
 * incompatible, no integrable). Acá corre sobre el provider de análisis
 * del registry PE-01 (`resolveAnalysisProvider('analysis')`) con prompts
 * en español rioplatense, mismo estilo que `analysisEngineService`.
 *
 * Contratos: `TopicAnalysisResult`, `TopicSegment` e `Insights` se reusan
 * de `src/shared/types.ts` — este servicio es el primer productor.
 */
import { and, eq, isNull } from 'drizzle-orm';

import type {
  AiUsageContext,
  AttributedQuote,
  Insights,
  TopicAnalysisResult,
  TopicSegment,
} from '../../shared/types.js';
import { db, type Database } from '../db/index.js';
import { topicPendingConfirmations } from '../db/schema/topicAnalysis.js';
import { resolveAnalysisProvider } from '../lib/analysisProviders.js';
import { callAnalysisProvider } from './analysisEngineService.js';

// ─── Prompts (español rioplatense, mismo estilo que alertService/engine) ────

const TOPIC_SYSTEM_PROMPT = `Sos el editor jefe de la mesa de noticias. Estás monitoreando una transmisión en vivo y tu trabajo es detectar cuándo un tema noticioso se completó para que el equipo pueda publicar una nota.

CONOCIMIENTO DE RADIO EN VIVO:
- Los conductores saltan entre temas constantemente: tangentes de 30 segundos, chistes, saludos a oyentes, lectura de mensajes del WhatsApp, pausas comerciales.
- Un tema NO está completado solo porque hubo una interrupción breve.
- Un tema SÍ está completado cuando llevan VARIOS MINUTOS hablando de algo completamente diferente y no muestran intención de volver.
- Los conductores suelen "cerrar" un tema con frases como "bueno, pasemos a otra cosa", "y eso es lo que hay", "veremos cómo sigue".
- A veces retoman temas después de una pausa: "como decíamos antes", "volviendo al tema de...".
- Las pausas comerciales, la música, los saludos y la charla social NO son temas noticiosos.

CRITERIOS PARA "completed":
- El tema tuvo desarrollo sustancial (mínimo 2-3 minutos de discusión).
- Pasaron a hablar de algo completamente diferente por varios minutos.
- No hubo indicios de que vayan a retomarlo.
- Tiene datos concretos publicables (no fue solo opinología).

CRITERIOS PARA "newsworthy":
- Contiene información verificable: cifras, declaraciones oficiales, decisiones, hechos concretos.
- Tiene relevancia pública: afecta a ciudadanos, es de interés general.
- NO es noticioso: opiniones sin sustento, rumores, charla casual, anécdotas personales, humor.

Nivel de "confidence":
- "high": tema con datos concretos, fuentes claras, desarrollo extenso.
- "medium": tema con algunos datos pero puede necesitar más contexto.
- "low": tema mencionado brevemente o sin datos verificables suficientes.

Respondé SOLO en JSON válido, sin markdown ni backticks.`;

const TOPIC_USER_PROMPT = (
  fullTranscription: string,
  latestChunk: string,
  publishedContext: string,
  pendingContext: string,
) => `TRANSCRIPCIÓN ACUMULADA (últimos fragmentos cronológicos):
"""
${fullTranscription.slice(-8000)}
"""

ÚLTIMO FRAGMENTO RECIBIDO (lo más reciente):
"""
${latestChunk}
"""
${publishedContext}${pendingContext}
Analizá los SEGMENTOS TEMÁTICOS. Para cada uno respondé:

{
  "segments": [
    {
      "topic": "título corto y descriptivo del tema",
      "summary": "resumen de 1-2 oraciones con los datos clave",
      "status": "completed | ongoing",
      "newsworthy": true | false,
      "suggestedNotes": 1,
      "confidence": "high | medium | low",
      "startText": "primeras 8-10 palabras del segmento en la transcripción",
      "endText": "últimas 8-10 palabras del segmento en la transcripción"
    }
  ],
  "ongoingTopic": "tema actualmente en discusión (o null)",
  "reason": "explicación breve de la decisión editorial"
}

REGLAS DE STATUS:
- "completed" + confidence "high": tema con desarrollo extenso (3+ minutos) que claramente terminó, con señales de cierre.
- "completed" + confidence "medium": probablemente terminó pero sin señales claras de cierre.
- "completed" + confidence "low": podría ser solo una pausa, no recomendado publicar aún.
- "ongoing": se sigue discutiendo, o se mencionó recientemente, o podría retomarse.

Si no hay temas relevantes, devolvé "segments": [] y "ongoingTopic": null.`;

const INSIGHTS_SYSTEM_PROMPT = `Sos un analista de inteligencia informativa. Tu trabajo es procesar transcripciones en bruto de transmisiones en vivo y extraer datos estructurados para el equipo editorial.

CRITERIOS DE ANÁLISIS:
- Priorizá la relevancia pública y los hechos verificables por sobre las opiniones.
- Distinguí hechos de opiniones; identificá personas con nombre completo y cargo cuando sea posible.
- Las búsquedas sugeridas deben ser específicas y en español argentino.
- Los datos clave deben ser citables: cifras, fechas, declaraciones textuales.
- Un saludo al oyente, la música o los cortes NO son temas noticiosos.

Respondé SOLO en JSON válido, sin markdown ni backticks.`;

const INSIGHTS_USER_PROMPT = (transcriptionText: string) => `TRANSCRIPCIÓN:
"""
${transcriptionText}
"""

Extraé la información clave en esta estructura JSON:
{
  "topics": ["tema noticioso 1", "tema noticioso 2"],
  "people": ["Nombre Completo - cargo/rol (si se menciona)"],
  "keyFacts": ["dato concreto y citable 1", "dato concreto 2"],
  "searchQueries": ["búsqueda específica 1", "búsqueda 2"],
  "summary": "Resumen ejecutivo de 2-3 oraciones con los hechos principales"
}

Reglas:
- "topics": solo temas con sustancia periodística (no saludos, no música, no cortes).
- "people": nombres propios mencionados con contexto.
- "keyFacts": datos duros: cifras, fechas, declaraciones textuales, decisiones.
- "searchQueries": búsquedas que ayuden a verificar o ampliar la información, en español argentino.
- Si no hay contenido noticioso, devolvé arrays vacíos y un summary indicándolo.`;

// ─── Store ──────────────────────────────────────────────────────────────────

/**
 * Estado de confirmación pendiente, scopeado por tenant (+ transmisión
 * opcional). `transmissionId` null = scope tenant-level.
 */
export interface TopicAnalysisStore {
  /** Temas pendientes de confirmación del scope (deduplicados). */
  listPendingTopics(
    tenantId: string,
    transmissionId: string | null,
  ): Promise<string[]>;
  /**
   * Reemplaza el set pendiente del scope (delete + insert atómico en la
   * impl drizzle). `topics` ya deduplicado por el caller.
   */
  replacePendingTopics(
    tenantId: string,
    transmissionId: string | null,
    topics: string[],
  ): Promise<void>;
}

function scopeCondition(transmissionId: string | null) {
  return transmissionId === null
    ? isNull(topicPendingConfirmations.transmissionId)
    : eq(topicPendingConfirmations.transmissionId, transmissionId);
}

/** Implementación drizzle — todas las queries filtran por tenant_id. */
export function createDrizzleTopicAnalysisStore(
  executor: Database = db,
): TopicAnalysisStore {
  return {
    async listPendingTopics(tenantId, transmissionId) {
      const rows = await executor
        .select({ topic: topicPendingConfirmations.topic })
        .from(topicPendingConfirmations)
        .where(
          and(
            eq(topicPendingConfirmations.tenantId, tenantId),
            scopeCondition(transmissionId),
          ),
        );
      return [...new Set(rows.map((r) => r.topic))];
    },

    async replacePendingTopics(tenantId, transmissionId, topics) {
      await executor.transaction(async (tx) => {
        await tx
          .delete(topicPendingConfirmations)
          .where(
            and(
              eq(topicPendingConfirmations.tenantId, tenantId),
              scopeCondition(transmissionId),
            ),
          );
        if (topics.length === 0) return;
        await tx.insert(topicPendingConfirmations).values(
          topics.map((topic) => ({
            tenantId,
            transmissionId,
            topic,
          })),
        );
      });
    },
  };
}

// ─── Deps inyectables ───────────────────────────────────────────────────────

/**
 * Llamada cruda al modelo de análisis: devuelve el texto de respuesta
 * (JSON en texto). El default resuelve el provider por
 * `resolveAnalysisProvider('analysis')` — nunca hardcodeado — y despacha
 * por `provider.id` vía `callAnalysisProvider` (gemini / openai-vision).
 */
export type TopicAnalysisModelFn = (args: {
  systemPrompt: string;
  userPrompt: string;
  usageCtx?: AiUsageContext;
}) => Promise<string>;

export interface TopicAnalysisDeps {
  /** Default: provider 'analysis' del registry PE-01 (JSON mode). */
  callModel?: TopicAnalysisModelFn;
}

async function defaultCallModel(args: {
  systemPrompt: string;
  userPrompt: string;
  usageCtx?: AiUsageContext;
}): Promise<string> {
  const provider = resolveAnalysisProvider('analysis');
  return callAnalysisProvider(
    provider,
    `${args.systemPrompt}\n\n${args.userPrompt}`,
    args.usageCtx,
  );
}

// ─── Helpers de parseo (puros, exportados para tests) ───────────────────────

function extractJson(raw: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  return (fenced ? fenced[1] : raw).trim();
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function strOr(v: unknown, fallback = ''): string {
  return strOrNull(v) ?? fallback;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

const CONFIDENCES = new Set(['high', 'medium', 'low'] as const);

/**
 * Parsea y sanea la respuesta del modelo de segmentación. Devuelve null si
 * el JSON es inválido o no tiene la forma esperada — el caller degrada a
 * `emptyResult` sin throw (nunca inventa datos).
 */
export function parseTopicAnalysis(raw: string): {
  segments: TopicSegment[];
  ongoingTopic: string | null;
  reason: string | null;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;

  const segments = (Array.isArray(root.segments) ? root.segments : []).flatMap(
    (entry): TopicSegment[] => {
      const s = asRecord(entry);
      const topic = s ? strOrNull(s.topic) : null;
      if (!s || !topic) return [];
      const status = s.status === 'completed' ? 'completed' : 'ongoing';
      const confidence = CONFIDENCES.has(s.confidence as never)
        ? (s.confidence as TopicSegment['confidence'])
        : 'low';
      return [
        {
          topic,
          summary: strOr(s.summary),
          status,
          newsworthy: s.newsworthy === true,
          suggestedNotes:
            typeof s.suggestedNotes === 'number' && Number.isFinite(s.suggestedNotes)
              ? Math.max(0, Math.round(s.suggestedNotes))
              : 1,
          confidence,
          startText: strOr(s.startText),
          endText: strOr(s.endText),
        },
      ];
    },
  );

  return {
    segments,
    ongoingTopic: strOrNull(root.ongoingTopic),
    reason: strOrNull(root.reason),
  };
}

/**
 * Parsea la respuesta del modelo de insights. Mismo criterio: null si el
 * JSON es inválido; los arrays se sanean a strings no vacíos.
 */
export function parseInsights(raw: string): Insights | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;

  const strArray = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.map(strOrNull).filter((s): s is string => s !== null)
      : [];

  const insights: Insights = {
    topics: strArray(root.topics),
    people: strArray(root.people),
    keyFacts: strArray(root.keyFacts),
    searchQueries: strArray(root.searchQueries),
    summary: strOr(root.summary),
  };

  if (Array.isArray(root.quotes)) {
    const quotes = root.quotes.flatMap((entry): AttributedQuote[] => {
      const q = asRecord(entry);
      const text = q ? strOrNull(q.text) : null;
      if (!q || !text) return [];
      const confidence = CONFIDENCES.has(q.confidence as never)
        ? (q.confidence as AttributedQuote['confidence'])
        : 'low';
      return [
        {
          speaker: strOr(q.speaker),
          role: strOr(q.role),
          text,
          confidence,
        },
      ];
    });
    if (quotes.length > 0) insights.quotes = quotes;
  }

  return insights;
}

// ─── Regla de 2 fases (port del algoritmo de referencia) ────────────────────

/**
 * Compara si dos nombres de temas se refieren a lo mismo: normaliza
 * (minúsculas, sin diacríticos, sin puntuación) y exige igualdad,
 * contención o ≥50% de solapamiento de palabras clave (>3 chars).
 */
export function topicsSimilar(a: string, b: string): boolean {
  const normalize = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9\s]/g, '')
      .trim();

  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;

  const wordsA = na.split(/\s+/).filter((w) => w.length > 3);
  const wordsB = nb.split(/\s+/).filter((w) => w.length > 3);
  if (wordsA.length === 0 || wordsB.length === 0) return false;

  const overlap = wordsA.filter((w) => wordsB.includes(w)).length;
  return overlap / Math.min(wordsA.length, wordsB.length) >= 0.5;
}

function emptyResult(reason: string): TopicAnalysisResult {
  return {
    segments: [],
    ongoingTopic: null,
    recommendation: 'wait',
    reason,
    hasCompletedTopics: false,
    completedSegments: [],
    newPendingConfirmation: [],
    retakenTopics: [],
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Dedup por `topicsSimilar` — no acumula el mismo tema dos veces. */
function pushUnique(topics: string[], topic: string): void {
  if (!topics.some((t) => topicsSimilar(t, topic))) topics.push(topic);
}

// ─── Servicio ───────────────────────────────────────────────────────────────

export interface AnalyzeTopicsInput {
  tenantId: string;
  /**
   * Scope del estado pendiente. null/undefined = scope tenant-level
   * (transmisiones sin id, VOD/manual); con valor, una por transmisión.
   */
  transmissionId?: string | null;
  /** Transcripción acumulada de la emisión (el prompt usa los últimos ~8k). */
  fullTranscription: string;
  /** Último chunk recibido — lo más reciente de la transmisión. */
  latestChunk?: string;
  /** Temas ya publicados — la IA no debe repetirlos (filtro defensivo acá). */
  alreadyPublishedTopics?: string[];
  /** PI-03: contexto de facturación para `ai_usage_events`. */
  usageCtx?: AiUsageContext;
}

export interface ExtractInsightsInput {
  text: string;
  usageCtx?: AiUsageContext;
}

export function createTopicAnalysisService(
  store: TopicAnalysisStore = createDrizzleTopicAnalysisStore(),
  deps: TopicAnalysisDeps = {},
) {
  const callModel = deps.callModel ?? defaultCallModel;

  /**
   * Analiza la transcripción acumulada y decide si hay tema(s) listos para
   * publicar aplicando la confirmación en 2 fases. Persiste el set
   * pendiente resultante en el store (tenant+scope) — la ronda siguiente
   * lo lee de DB, no de memoria.
   *
   * Degradación: IA caída o JSON inválido → `emptyResult` con el motivo en
   * `reason` (recommendation 'wait'), sin throw y SIN tocar el estado
   * pendiente (una ronda fallida no debe perder la confirmación en curso).
   */
  async function analyzeTopicSegments(
    input: AnalyzeTopicsInput,
  ): Promise<TopicAnalysisResult> {
    const { tenantId, fullTranscription } = input;
    const transmissionId = input.transmissionId ?? null;
    const latestChunk = input.latestChunk ?? '';
    const published = input.alreadyPublishedTopics ?? [];

    if (!fullTranscription.trim() && !latestChunk.trim()) {
      return emptyResult('Sin transcripción para analizar');
    }

    const pending = await store.listPendingTopics(tenantId, transmissionId);
    const publishedContext = published.length
      ? `\nTemas YA PUBLICADOS (NO repetir bajo ninguna circunstancia): ${published.join(', ')}`
      : '';
    const pendingContext = pending.length
      ? `\nTemas que parecían completados en el análisis ANTERIOR y necesitan verificación: ${pending.join(', ')}. ¿Efectivamente NO volvieron a hablar de ellos, o fue solo una pausa/tangente?`
      : '';

    let parsed: ReturnType<typeof parseTopicAnalysis>;
    try {
      const raw = await callModel({
        systemPrompt: TOPIC_SYSTEM_PROMPT,
        userPrompt: TOPIC_USER_PROMPT(
          fullTranscription,
          latestChunk,
          publishedContext,
          pendingContext,
        ),
        usageCtx: input.usageCtx,
      });
      parsed = parseTopicAnalysis(raw);
    } catch (err) {
      console.warn(`[TopicAnalysis] analyze falló: ${errMsg(err)}`);
      return emptyResult(`Error: ${errMsg(err)}`);
    }
    if (!parsed) {
      return emptyResult('La IA devolvió una respuesta inválida');
    }
    const analysis = parsed;

    // ─── Regla de 2 fases ───
    const isPublished = (topic: string) =>
      published.some((p) => topicsSimilar(p, topic));

    const completedNewsworthy = analysis.segments.filter(
      (s) => s.status === 'completed' && s.newsworthy && !isPublished(s.topic),
    );

    const confirmedNow: TopicSegment[] = [];
    const needsConfirmation: string[] = [];
    for (const seg of completedNewsworthy) {
      const wasAlreadyPending = pending.some((t) => topicsSimilar(t, seg.topic));
      if (seg.confidence === 'high' || wasAlreadyPending) {
        confirmedNow.push(seg);
      } else {
        pushUnique(needsConfirmation, seg.topic);
      }
    }

    // Pendientes que volvieron "ongoing" = tangente/falso positivo evitado.
    const retakenTopics = pending.filter((pendingTopic) => {
      const current = analysis.segments.find((s) =>
        topicsSimilar(s.topic, pendingTopic),
      );
      return current?.status === 'ongoing';
    });

    // Persistir el nuevo set pendiente: solo las primeras detecciones
    // media/baja de esta ronda. Los pendientes que se confirmaron o
    // retakaron salen del set; los que no reaparecen también (la entrada
    // es la transcripción ACUMULADA — un tema realmente completado vuelve
    // a figurar como 'completed' en la ronda siguiente).
    await store.replacePendingTopics(tenantId, transmissionId, needsConfirmation);

    const publishableCount = confirmedNow.length;
    return {
      segments: analysis.segments,
      ongoingTopic: analysis.ongoingTopic,
      recommendation: publishableCount > 0 ? 'publish' : 'wait',
      reason:
        publishableCount > 0
          ? `${publishableCount} tema(s) confirmado(s) como completado(s)`
          : needsConfirmation.length > 0
            ? `${needsConfirmation.length} tema(s) posiblemente completado(s), esperando confirmación`
            : analysis.reason ?? 'Esperando más contenido',
      hasCompletedTopics: publishableCount > 0,
      completedSegments: confirmedNow,
      newPendingConfirmation: needsConfirmation,
      retakenTopics,
    };
  }

  /**
   * Extrae insights estructurados de un bloque de transcripción:
   * topics/people/keyFacts/searchQueries/summary (+ quotes atribuidas si el
   * modelo las devuelve). Mismo provider 'analysis', JSON mode.
   * Degradación: respuesta inválida o error → Insights vacío con summary
   * honesto, sin throw.
   */
  async function extractInsights(input: ExtractInsightsInput): Promise<Insights> {
    const degraded: Insights = {
      topics: [],
      people: [],
      keyFacts: [],
      searchQueries: [],
      summary: 'No se pudo extraer insights de la transcripción.',
    };
    if (!input.text.trim()) return degraded;

    try {
      const raw = await callModel({
        systemPrompt: INSIGHTS_SYSTEM_PROMPT,
        userPrompt: INSIGHTS_USER_PROMPT(input.text),
        usageCtx: input.usageCtx,
      });
      return parseInsights(raw) ?? degraded;
    } catch (err) {
      console.warn(`[TopicAnalysis] extractInsights falló: ${errMsg(err)}`);
      return degraded;
    }
  }

  return { analyzeTopicSegments, extractInsights };
}

export const topicAnalysisService = createTopicAnalysisService();
