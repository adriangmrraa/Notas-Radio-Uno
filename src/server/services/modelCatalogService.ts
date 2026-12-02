/**
 * modelCatalogService — catálogo VIVO de modelos + defaults por tarea (K-01).
 *
 * Problema que resuelve: los defaults de modelo estaban hardcodeados en 7
 * archivos y envejecían en silencio (gpt-4o, gemini-2.0-flash, whisper-1
 * deprecado, `speech_model` singular deprecado en AssemblyAI). Este servicio
 * es la fuente única de "qué modelo usa cada tarea":
 *
 *   1) `MODEL_TASK_DEFAULTS` — defaults canónicos por tarea, versionados en
 *      código y revisados contra las APIs vivas (OpenAI /models,
 *      OpenRouter /models, docs oficiales de Gemini/AssemblyAI).
 *   2) `getModelCatalog()` — fetch en vivo de OpenRouter + OpenAI (+ Gemini
 *      si la key es válida), cacheado `CATALOG_TTL_MS` (6h) con stale-on-error:
 *      si el provider no responde se sirve el último catálogo bueno.
 *   3) `resolveTaskModel(task)` — sync, sin red: env override del caller →
 *      default canónico. Los overrides por proceso/proveedor existentes
 *      (`ANALYSIS_MODEL_*`, `OPENROUTER_MODEL`, `*_MODEL`) siguen ganando —
 *      este servicio sólo cambia los DEFAULTS, nunca la cadena de override.
 *   4) `catalogPricing(model)` — pricing vivo para `aiUsageService`: el
 *      ledger estima costo con precios reales del catálogo en vez de una
 *      tabla estática que también envejece.
 *
 * Reglas:
 *   - NUNCA lanza por catálogo caído: defaults + tabla estática de pricing
 *     son el fallback. Un modelo "desconocido" se loguea warn, no bloquea.
 *   - Los ids de OpenRouter llevan prefijo `vendor/`; los nativos no.
 *     `providerOf(model)` los distingue por el `/`.
 */
import axios from 'axios';

import { log } from '../lib/logger.js';

// ---------------------------------------------------------------------------
// Tareas canónicas del pipeline
// ---------------------------------------------------------------------------

export type ModelTask =
  /** Análisis editorial del vivo: transcript + chat → momentos/temas/citas (JSON). */
  | 'analysis'
  /** Generación de contenido: notas, agentes del pipeline, variantes. */
  | 'content'
  /** Análisis visual de frames/segmentos (proceso 'image' del registry). */
  | 'vision'
  /** Generación de imagen (assets kind='image', articleImageService). */
  | 'image-gen'
  /** Transcripción de audio (pre-recorded, con/sin diarización). */
  | 'transcription'
  /** Búsqueda web + enriquecimiento (searchService). */
  | 'search'
  /** Highlights de clips (clipService). */
  | 'clip-highlights';

export interface TaskModelDefault {
  task: ModelTask;
  /** Id de modelo calificado por provider: 'google/gemini-3.5-flash-lite' (OR), 'gemini-3.8-flash' (Google), 'deepseek/deepseek-v4.1-flash', 'gpt-6.1-terra', 'universal-3-5-pro', 'gpt-transcribe'. */
  model: string;
  /** Provider que lo sirve por default — referencia, no dispatch. */
  provider: 'openrouter' | 'google' | 'openai' | 'deepseek' | 'assemblyai' | 'whisper';
  /** Env que lo pisa entero (ej. OPENROUTER_MODEL para 'content'). */
  envKey?: string;
  /** Por qué este default — una línea, para auditoría. */
  rationale: string;
}

/**
 * Defaults verificados el 2026-12-01 contra:
 *   - OpenAI GET /v1/models (key real): gpt-6.1-terra, gpt-6-luna,
 *     gpt-5.4-nano, gpt-transcribe, gpt-image-2.5-flare existen.
 *   - OpenRouter GET /models (key real): google/gemini-3.5-flash-lite,
 *     google/gemini-3.8-flash, deepseek/deepseek-v4.1-flash,
 *     google/gemini-3.1-flash-image existen con pricing real.
 *   - Gemini docs (context7): gemini-3.8-flash = flash actual;
 *     gemini-3.1-flash-image = GA de Nano Banana 2.
 *   - AssemblyAI docs (context7): universal-3-5-pro = recomendado;
 *     parámetro `speech_models` (plural) — el singular `speech_model`
 *     está deprecado y devuelve 400 para modelos vigentes.
 *   - OpenAI changelog: whisper-1 / gpt-4o-transcribe* deprecados,
 *     shutdown 2027-02-26 → migrar a gpt-transcribe.
 */
export const MODEL_TASK_DEFAULTS: readonly TaskModelDefault[] = [
  {
    task: 'analysis',
    model: 'google/gemini-3.5-flash-lite',
    provider: 'openrouter',
    envKey: 'OPENROUTER_ANALYSIS_MODEL',
    rationale:
      'JSON editorial de alto volumen (ventanas de transcript en vivo). Lite = $0.30/$2.50 por 1M — barato y de la generación actual; Gemini rinde bien en español y JSON mode.',
  },
  {
    task: 'content',
    model: 'deepseek/deepseek-v4.1-flash',
    provider: 'openrouter',
    envKey: 'OPENROUTER_MODEL',
    rationale:
      'Notas/agentes: generación larga y frecuente. DeepSeek v4.1-flash = $0.05/$0.57 — el más barato del catálogo con calidad top-tier; OPENROUTER_MODEL lo pisa entero.',
  },
  {
    task: 'vision',
    model: 'google/gemini-3.5-flash-lite',
    provider: 'openrouter',
    envKey: 'OPENROUTER_VISION_MODEL',
    rationale:
      'Frames/segmentos: mismo lite multimodal — acepta imagen+texto vía OpenRouter.',
  },
  {
    task: 'image-gen',
    model: 'gemini-3.1-flash-image',
    provider: 'google',
    envKey: 'GEMINI_IMAGE_MODEL',
    rationale:
      'Nano Banana 2 GA — el default estable de generación de imagen; nano-banana-2.1 queda como upgrade por env.',
  },
  {
    task: 'transcription',
    model: 'universal-3-5-pro',
    provider: 'assemblyai',
    envKey: 'ASSEMBLYAI_SPEECH_MODEL',
    rationale:
      'Modelo recomendado actual de AssemblyAI (diarización + 18 idiomas). OJO: va en `speech_models` (plural), no `speech_model`.',
  },
  {
    task: 'search',
    model: 'gemini-3.8-flash',
    provider: 'google',
    envKey: 'GEMINI_SEARCH_MODEL',
    rationale:
      'Búsqueda web con grounding: flash actual, no el 2.5 deprecado-en-la-práctica.',
  },
  {
    task: 'clip-highlights',
    model: 'gemini-3.8-flash',
    provider: 'google',
    envKey: 'GEMINI_HIGHLIGHTS_MODEL',
    rationale:
      'Selección de highlights: mismo flash actual que search.',
  },
];

const TASK_INDEX = new Map<ModelTask, TaskModelDefault>(
  MODEL_TASK_DEFAULTS.map((d) => [d.task, d]),
);

/** Modelo default canónico de una tarea (sync, sin red). */
export function defaultModelForTask(task: ModelTask): TaskModelDefault {
  const def = TASK_INDEX.get(task);
  if (!def) throw new Error(`[model-catalog] tarea desconocida: ${task}`);
  return def;
}

/**
 * Resuelve el modelo a usar para una tarea:
 * env override del task → default canónico.
 * Los overrides de más bajo nivel (`ANALYSIS_MODEL_*`, `OPENROUTER_MODEL`,
 * `*_MODEL` de cada provider) los aplica cada call-site como siempre —
 * acá sólo vive el default.
 */
export function resolveTaskModel(task: ModelTask): string {
  const def = defaultModelForTask(task);
  if (def.envKey && process.env[def.envKey]) return process.env[def.envKey]!;
  return def.model;
}

// ---------------------------------------------------------------------------
// Catálogo vivo — OpenRouter + OpenAI (+ Gemini si la key sirve)
// ---------------------------------------------------------------------------

export interface CatalogModel {
  /** Id calificado: 'google/gemini-3.5-flash-lite' (OR), 'gpt-6.1-terra' (OpenAI). */
  id: string;
  provider: 'openrouter' | 'openai' | 'google';
  /** USD por 1M tokens cuando el provider los publica. */
  pricing?: { input: number; output: number } | null;
}

export interface ModelCatalog {
  fetchedAt: Date;
  models: CatalogModel[];
  /** Providers que respondieron en este fetch. */
  sources: string[];
}

const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

let cache: ModelCatalog | null = null;
let inflight: Promise<ModelCatalog | null> | null = null;

/** 'vendor/model' → openrouter; id pelado → openai/google según catálogo. */
export function providerOfModelId(id: string): CatalogModel['provider'] {
  if (id.includes('/')) return 'openrouter';
  return 'openai';
}

async function fetchOpenRouter(): Promise<CatalogModel[]> {
  const key = process.env.OPEN_ROUTER_API_KEY;
  if (!key) return [];
  const res = await axios.get('https://openrouter.ai/api/v1/models', {
    headers: { Authorization: `Bearer ${key}` },
    timeout: FETCH_TIMEOUT_MS,
  });
  const rows = (res.data?.data ?? []) as Array<Record<string, unknown>>;
  return rows
    .map((m): CatalogModel | null => {
      const id = String(m.id ?? '');
      if (!id) return null;
      const pricing = (m.pricing ?? {}) as Record<string, unknown>;
      const prompt = Number(pricing.prompt);
      const completion = Number(pricing.completion);
      return {
        id,
        provider: 'openrouter',
        pricing:
          Number.isFinite(prompt) && Number.isFinite(completion)
            ? { input: prompt * 1_000_000, output: completion * 1_000_000 }
            : null,
      };
    })
    .filter((m): m is CatalogModel => m !== null);
}

async function fetchOpenAI(): Promise<CatalogModel[]> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return [];
  const res = await axios.get('https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${key}` },
    timeout: FETCH_TIMEOUT_MS,
  });
  const rows = (res.data?.data ?? []) as Array<{ id?: string }>;
  // OpenAI /models no publica precios — quedan con pricing null (la tabla
  // estática de aiUsageService cubre los que usamos).
  return rows
    .filter((m) => typeof m.id === 'string' && /^(gpt|o\d|chatgpt)/.test(m.id))
    .map((m) => ({ id: m.id as string, provider: 'openai' as const, pricing: null }));
}

async function fetchGoogle(): Promise<CatalogModel[]> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return [];
  try {
    const res = await axios.get('https://generativelanguage.googleapis.com/v1beta/models', {
      params: { key },
      timeout: FETCH_TIMEOUT_MS,
    });
    const rows = (res.data?.models ?? []) as Array<Record<string, unknown>>;
    return rows
      .filter((m) =>
        ((m.supportedGenerationMethods as string[]) ?? []).includes('generateContent'),
      )
      .map((m) => ({
        id: String(m.name ?? '').replace(/^models\//, ''),
        provider: 'google' as const,
        pricing: null,
      }))
      .filter((m) => m.id.length > 0);
  } catch {
    // Key inválida (caso real 2026-12): no rompe el catálogo, sólo falta la fuente.
    return [];
  }
}

/**
 * Catálogo vivo con cache TTL. Nunca lanza: si todos los providers fallan
 * devuelve el último catálogo bueno o null (los callers caen a defaults).
 */
export async function getModelCatalog(): Promise<ModelCatalog | null> {
  if (cache && Date.now() - cache.fetchedAt.getTime() < CATALOG_TTL_MS) {
    return cache;
  }
  inflight ??= (async () => {
    const [or, oai, gem] = await Promise.all([
      fetchOpenRouter().catch(() => [] as CatalogModel[]),
      fetchOpenAI().catch(() => [] as CatalogModel[]),
      fetchGoogle().catch(() => [] as CatalogModel[]),
    ]);
    const models = [...or, ...oai, ...gem];
    if (models.length === 0) {
      log.warn('[model-catalog] ningún provider respondió — sirviendo cache viejo');
      return cache;
    }
    const sources = [
      or.length ? 'openrouter' : null,
      oai.length ? 'openai' : null,
      gem.length ? 'google' : null,
    ].filter(Boolean) as string[];
    cache = { fetchedAt: new Date(), models, sources };
    return cache;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** true si el modelo existe en el catálogo vivo (o el catálogo no responde → no bloquea). */
export async function modelExistsInCatalog(id: string): Promise<boolean | null> {
  const cat = await getModelCatalog();
  if (!cat) return null; // sin catálogo → desconocido, no bloquea
  return cat.models.some((m) => m.id === id);
}

/**
 * Pricing vivo USD/1M para un id calificado ('vendor/model' de OpenRouter).
 * null si no está en catálogo o no tiene precio publicado.
 */
export async function catalogPricing(
  id: string,
): Promise<{ input: number; output: number } | null> {
  const cat = await getModelCatalog();
  const found = cat?.models.find((m) => m.id === id);
  return found?.pricing ?? null;
}

/** Para tests: resetea el cache. */
export function resetModelCatalogCache(): void {
  cache = null;
  inflight = null;
}
