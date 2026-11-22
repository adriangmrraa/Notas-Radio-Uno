/**
 * articleIngestService — ingesta de un artículo web al pipeline unificado
 * (F2.1).
 *
 * Una URL de noticia entra al MISMO pipeline que una transmisión: se
 * scrapea (scraperService — fetch + extracción), se crea la entidad
 * `transmissions` equivalente (`source='article'`, `status='processing'`,
 * ancla `started_at` en el instante de la ingesta) y el texto corre por el
 * analysisEngine como "segmento virtual" (`processTextSegment`) → mismos
 * outputs que el audio: transcript_segments / transmission_segments /
 * moments / quotes. Al terminar, la corrida queda `done` (la FSM admite
 * `processing → done`); si el procesamiento del texto lanza, queda `error`
 * con el mensaje — degradación honesta.
 *
 * Decisiones de modelado (brief F2.1):
 *   - El "segmento virtual" es el TEXTO (título + cuerpo), no una fila de
 *     `stream_recordings`/`recording_segments`: no hay archivo media que
 *     persistir — el camino del engine es `processTextSegment`, no el de
 *     `recording_segments`. La proveniencia del scrape (url, título,
 *     imagen, fecha) viaja en `pipeline_config.article`.
 *   - La URL se valida con `isArticleUrl` (opt-in): una URL de plataforma
 *     de live o de stream directo sale con 400 + el endpoint correcto —
 *     `article` nunca captura fuentes que pertenecen a otro bucket.
 *   - Sin archivo de crudo no hay `crudo_ref` ni retención que purgar.
 *   - Anti-SSRF: `assertPublicHttpUrl` rechaza hosts internos/reservados
 *     antes del fetch (la forma de la URL no basta — 127.0.0.1 o un DNS
 *     que resuelve a RFC1918 también son http(s) "válidas").
 *   - Scrape vacío ⇒ `no_content` 422 SIN crear la transmisión: una tx
 *     'done' sin análisis mentiría ("procesada" sin outputs).
 *
 * Patrón Store como el resto del repo: `ArticleIngestStore` + impl drizzle
 * + deps inyectables (scrape, engine, transitionRun) — los tests corren
 * sin DB, sin red y sin APIs externas. TODA operación filtra `tenant_id`
 * y el tenantId SIEMPRE sale del token, nunca del body.
 */
import { and, eq } from 'drizzle-orm';

import type { AiUsageContext } from '../../shared/types.js';
import { db, type Database } from '../db/index.js';
import { programs } from '../db/schema/programs.js';
import { transmissions } from '../db/schema/transmissions.js';
import { AppError } from '../lib/errors.js';
import { isArticleUrl, isHttpUrl, isExplicitStreamUrl } from '../lib/streamSources.js';
import {
  assertPublicHttpUrl,
  type DnsLookupFn,
} from '../lib/publicUrl.js';
import { scrapeElComercialArticle, type ScrapedArticle } from './scraperService.js';
import {
  analysisEngineService,
  type ProcessSegmentSummary,
  type ProcessTextSegmentInput,
} from './analysisEngineService.js';
import {
  transitionTransmission,
  type TransmissionRow,
  type TransitionRunner,
} from './transmissionService.js';

// ─── Tipos ──────────────────────────────────────────────────────────────────

export interface ArticleIngestInput {
  tenantId: string;
  /** URL http(s) del artículo — validada con `isArticleUrl`. */
  url: string;
  programId?: string | null;
  /** Rótulo opcional del usuario — se conserva en pipeline_config.name. */
  name?: string | null;
  /** Ancla wall-clock de la corrida (default: instante de la ingesta). */
  startedAt?: Date;
}

export interface ArticleIngestResult {
  /** Fila final de `transmissions` (status 'done', o 'error' si el texto falló). */
  transmission: TransmissionRow;
  /** Lo extraído por el scraper (título, contenido, imagen, fecha). */
  article: ScrapedArticle;
  /** Resumen del segmento virtual procesado por el motor. */
  analysis: ProcessSegmentSummary;
}

/** Store de la ingesta — TODA operación filtra por tenant_id. */
export interface ArticleIngestStore {
  /** El programa existe Y pertenece al tenant (id ajeno ⇒ false ⇒ 404). */
  programBelongsToTenant(tenantId: string, programId: string): Promise<boolean>;
  /** Inserta la corrida `source='article'`, `status='processing'`. */
  createArticleTransmission(v: {
    tenantId: string;
    programId: string | null;
    url: string;
    startedAt: Date;
    /** Proveniencia del scrape → pipeline_config.article (+ name del user). */
    pipelineConfig: Record<string, unknown>;
  }): Promise<TransmissionRow>;
}

/** Scraper inyectable — en prod `scrapeElComercialArticle` (fetch + AI). */
export type ScrapeArticleFn = (
  url: string,
  usageCtx?: AiUsageContext,
) => Promise<ScrapedArticle>;

/** Lo mínimo del engine que la ingesta consume (testeable con fakes). */
export interface TextSegmentProcessor {
  processTextSegment(input: ProcessTextSegmentInput): Promise<ProcessSegmentSummary>;
}

export interface ArticleIngestDeps {
  store?: ArticleIngestStore;
  scrapeArticle?: ScrapeArticleFn;
  engine?: TextSegmentProcessor;
  transitionRun?: TransitionRunner;
  /** Anti-SSRF: resolución DNS inyectable — tests sin red. */
  dnsLookup?: DnsLookupFn;
  now?: () => Date;
}

// ─── Store drizzle ──────────────────────────────────────────────────────────

/** Implementación drizzle — todas las queries filtran por tenant_id. */
export function createDrizzleArticleIngestStore(
  executor: Database = db,
): ArticleIngestStore {
  return {
    async programBelongsToTenant(tenantId, programId) {
      const [row] = await executor
        .select({ id: programs.id })
        .from(programs)
        .where(and(eq(programs.id, programId), eq(programs.tenantId, tenantId)))
        .limit(1);
      return !!row;
    },

    async createArticleTransmission(v) {
      const [t] = await executor
        .insert(transmissions)
        .values({
          tenantId: v.tenantId,
          programId: v.programId,
          source: 'article',
          status: 'processing',
          streamUrl: v.url,
          startedAt: v.startedAt,
          pipelineConfig: v.pipelineConfig,
        })
        .returning();
      return t;
    },
  };
}

// ─── Caso de uso ────────────────────────────────────────────────────────────

/**
 * Valida la URL, scrapea el artículo, crea la transmisión `article` y corre
 * el segmento virtual por el motor. Errores de validación salen como
 * AppError con su status (400/404/502) — la ruta los mapea tal cual.
 */
export async function ingestArticle(
  input: ArticleIngestInput,
  deps: ArticleIngestDeps = {},
): Promise<ArticleIngestResult> {
  const store = deps.store ?? createDrizzleArticleIngestStore();
  const scrapeArticle = deps.scrapeArticle ?? scrapeElComercialArticle;
  const engine = deps.engine ?? analysisEngineService;
  const transitionRun = deps.transitionRun ?? transitionTransmission;
  const now = deps.now?.() ?? new Date();

  const url = (input.url ?? '').trim();
  if (!isHttpUrl(url)) {
    throw new AppError(
      'url tiene que ser una URL http/https — un archivo se ingiere por /api/transmissions/vod-upload',
      400,
    );
  }
  if (!isArticleUrl(url)) {
    // isArticleUrl ya filtró plataformas y streams: el mensaje guía al
    // endpoint que corresponde en lugar de dejar que `article` capture una
    // fuente que es video/stream.
    const why = isExplicitStreamUrl(url)
      ? 'es una URL de stream directo'
      : 'es una URL de plataforma de live';
    throw new AppError(
      `La URL ${why} — va por /api/transmissions/start-live, no por article`,
      400,
    );
  }

  // Anti-SSRF: la URL es pública y TODAS las IPs del host son globales —
  // sin esto la ingesta podría fetchear la red interna y el texto de
  // vuelta quedaría legible en transcript_segments (exfiltración).
  await assertPublicHttpUrl(url, { lookup: deps.dnsLookup });

  const programId = input.programId ?? null;
  if (programId && !(await store.programBelongsToTenant(input.tenantId, programId))) {
    throw new AppError('Programa no encontrado', 404);
  }

  let article: ScrapedArticle;
  try {
    article = await scrapeArticle(url, {
      tenantId: input.tenantId,
      feature: 'article-ingest',
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Fallo upstream (fetch/parse): mismo criterio que downloadVodToTemp —
    // la URL no se pudo procesar, el request sale con 400 descriptivo.
    throw new AppError(
      `No se pudo obtener el artículo: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  // El documento del segmento virtual: título + cuerpo (metadata de fecha e
  // imagen ya quedó en pipeline_config). Se valida ANTES de crear la
  // transmisión: un scrape vacío dejaría una tx 'done' sin análisis —
  // mejor un 422 honesto sin entidad huérfana.
  const text = [article.title, article.content]
    .map((s) => s?.trim() ?? '')
    .filter(Boolean)
    .join('\n\n');
  if (!text) {
    throw new AppError(
      'El artículo no tiene contenido extraíble: no hay texto para analizar',
      422,
      'no_content',
    );
  }

  const transmission = await store.createArticleTransmission({
    tenantId: input.tenantId,
    programId,
    url,
    startedAt: input.startedAt ?? now,
    pipelineConfig: {
      ...(input.name != null ? { name: input.name } : {}),
      article: {
        url,
        title: article.title,
        imageUrl: article.imageUrl ?? null,
        datePublished: article.datePublished ?? null,
      },
    },
  });

  // El speaker de las utterances es el host de la fuente — más
  // informativo que un 'Artículo' genérico para el analyzer (las citas
  // las atribuye el modelo dentro del texto).
  const speakerLabel = (() => {
    try {
      return new URL(url).hostname.replace(/^www\./, '') || 'Artículo';
    } catch {
      return 'Artículo';
    }
  })();

  let analysis: ProcessSegmentSummary;
  try {
    analysis = await engine.processTextSegment({
      tenantId: input.tenantId,
      transmissionId: transmission.id,
      text,
      speakerLabel,
    });
  } catch (err) {
    // La corrida ya existe: queda en `error` con el motivo — degradación
    // honesta (el scrape sí se guardó en pipeline_config; el análisis se
    // puede reintentar sin re-ingestar).
    const message = err instanceof Error ? err.message : String(err);
    await transitionRun({
      tenantId: input.tenantId,
      transmissionId: transmission.id,
      to: 'error',
      errorMessage: `Falló el análisis del artículo: ${message}`,
    }).catch(() => {});
    throw err;
  }

  const done = await transitionRun({
    tenantId: input.tenantId,
    transmissionId: transmission.id,
    to: 'done',
  });
  if (!done.ok) {
    console.warn(
      `[ArticleIngest] transición a 'done' rechazada para ${transmission.id}: ${done.reason}`,
    );
  }

  return {
    transmission: done.transmission ?? transmission,
    article,
    analysis,
  };
}
