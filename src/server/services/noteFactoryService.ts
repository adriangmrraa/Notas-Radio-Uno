/**
 * noteFactoryService — notas periodísticas por rubro con citas atribuidas
 * (PF-06).
 *
 * Del material ya analizado de una transmisión (`transmission_segments` del
 * motor PE-02 + citas con `persons.name` resueltas computed-on-read por
 * PE-05) genera una NOTA del rubro editorial pedido y la persiste en
 * `publications` (`source='pipeline'`, `status='pending_review'` — el
 * circuito de revisión existente la toma desde ahí).
 *
 * Rubros (NO son los formatos de red de EDITORIAL_FORMATS — esos los
 * multiplica PF-09): `flash` | `corta` | `completa` | `cronica`, cada uno
 * con su plantilla (`RUBRO_TEMPLATES`). `buildNotePrompt` y
 * `parseNoteResponse` son PURAS — el corazón testeable del slice.
 *
 * Contratos heredados — nada se reimplementa:
 *   - `attributedQuotesService.listAttributedQuotes` (PE-05): citas con
 *     personName/foto ya resueltos. Las citas se embedden en el prompt como
 *     `“texto” — Nombre` y se guardan tal cual en `publications.quotes`
 *     (jsonb) — así la nota muestra quién dijo qué.
 *   - `resolveEditorialPromptBlock` (PC-06): bloque de línea editorial del
 *     tenant (tono, reglas, formatos) que encabeza el prompt; degrada a ""
 *     sin perfil.
 *   - `programBelongsToTenant` (PC-06): valida el programId opcional — un
 *     programa ajeno ⇒ `invalid_program`, nunca un perfil incorrecto.
 *   - `resolveAnalysisProvider('analysis')` + `callAnalysisProvider`
 *     (PE-01/PE-02): el `generate` default — mismo provider del motor,
 *     nunca hardcodeado. El import es lazy (como `defaultStore` de
 *     editorialPromptService): el módulo queda liviano y los tests no
 *     cargan el engine completo.
 *   - `publications.quotes` ya es jsonb: cero migraciones, insert directo
 *     del store propio (createPublication de databaseService exige tenant
 *     por parámetro pero su shape mapeado no devuelve quotes/status —
 *     el store propio devuelve la fila completa).
 *
 * Patrón del repo: `NoteFactoryStore` + impl drizzle + memory store en
 * tests — TODA query filtra por `tenant_id`. `generate` es dep inyectable:
 * los tests usan un fake determinista, NUNCA el provider real.
 *
 * F2.2 — camino único de generación de nota: `generateNote` lee
 * `transmission_segments` + citas de CUALQUIER fuente (live_capture,
 * vod_upload, manual, article — el segmento virtual de texto de F2.1 ya
 * pobló las mismas tablas). Además absorbe los presets legacy de
 * `newsService` (`TONE_PROMPTS`/`STRUCTURE_PROMPTS`, ahora en
 * `lib/notePromptPresets`): el caller puede pedir `tone`/`structure` y la
 * directiva entra al prompt como guía adicional — el rubro sigue siendo
 * el contrato. Valores desconocidos se rechazan (no hay fallback
 * silencioso como hacía el legacy).
 *
 * F2.4 — multiplicador de contenido integrado: cuando la nota quedó
 * persistida corre `generateContentVariants` (contentMultiplierService —
 * el service que el pipeline legacy invocaba; PF-09/networkVariantService
 * es una línea distinta para /api/publications/:id/variants y no se toca)
 * sobre la publication recién insertada — la misma etapa que el legacy
 * hacía inline y que hoy también dispara POST /api/review/:id/generate-variants.
 * `withVariants:false` la omite. El filtrado por `editorial.activeFormats`
 * lo hace el propio multiplier (variantes no activas ⇒ vacías).
 * Degradación honesta: si la IA falla la nota NO se rompe — queda íntegra
 * con `contentVariants` null (regenerable por el endpoint de review) y
 * `variantsError` expone el motivo.
 *
 * La `publications` insertada trae lo que el asset-ledger (PF-10) y los
 * publish_jobs (PG-06) leen: `source='pipeline'`, `quotes` jsonb con las
 * citas atribuidas usadas y el slot `contentVariants` (PF-09 lo llena
 * después por UPDATE).
 *
 * Errores de dominio como `AppError` con `code` — la ruta los mapea tal
 * cual: transmission_not_found (404), invalid_program (404),
 * invalid_format (422), invalid_tone (422), invalid_structure (422),
 * no_content (422), invalid_model_response (502).
 */
import { and, asc, eq } from 'drizzle-orm';

import { db, type Database } from '../db/index.js';
import { publications } from '../db/schema/publications.js';
import {
    transmissionSegments,
    type TransmissionSegmentSpeaker,
} from '../db/schema/live.js';
import { transmissions } from '../db/schema/transmissions.js';
import type { PublicationSource } from '../db/schema/enums.js';
import { AppError } from '../lib/errors.js';
import { resolveAnalysisProvider } from '../lib/analysisProviders.js';
import {
    NOTE_STRUCTURE_KEYS,
    NOTE_TONE_KEYS,
    STRUCTURE_PROMPTS,
    TONE_PROMPTS,
} from '../lib/notePromptPresets.js';
import {
    attributedQuotesService,
    type AttributedQuote,
} from './attributedQuotesService.js';
import {
    programBelongsToTenant,
    resolveEditorialPromptBlock,
    type EditorialGenerationContext,
} from './editorialPromptService.js';
import type {
    AiUsageContext,
    ContentVariants,
    ContentVariantsWithExtras,
} from '../../shared/types.js';
import type { PublicationAgentPatch } from './agentHookService.js';

// ---------------------------------------------------------------------------
// Rubros editoriales — una plantilla por rubro (puro, sin DB)
// ---------------------------------------------------------------------------

export const NOTE_RUBROS = ['flash', 'corta', 'completa', 'cronica'] as const;
export type NoteRubro = (typeof NOTE_RUBROS)[number];

export interface RubroTemplate {
    key: NoteRubro;
    /** Rótulo humano del rubro (va en el prompt). */
    label: string;
    /** Instrucciones de forma/extensión que el modelo debe seguir. */
    instructions: string;
    /** Techo del cuerpo generado, si el rubro lo declara. */
    maxChars?: number;
    /** false ⇒ el prompt omite la sección de citas y la nota no las "usa". */
    includeQuotes: boolean;
}

/**
 * Plantillas por rubro. Las instrucciones se inyectan verbatim en el
 * prompt — el test verifica que cada rubro produce un prompt distinto.
 *
 * `flash` es el único sin citas: un breaking de 3-4 líneas + bullets va al
 * hecho, no hay espacio ni tiempo para atribuir — las citas igual quedan
 * disponibles en los demás rubros.
 */
export const RUBRO_TEMPLATES: Record<NoteRubro, RubroTemplate> = {
    flash: {
        key: 'flash',
        label: 'Flash informativo (breaking)',
        instructions:
            'Redactá un FLASH INFORMATIVO breaking: 3-4 líneas con el hecho central (qué pasó, quién, dónde) seguidas de 2-3 bullets con los datos clave. Directo, sin introducción ni cierre. NO incluyas citas textuales: el flash es sólo hechos.',
        maxChars: 400,
        includeQuotes: false,
    },
    corta: {
        key: 'corta',
        label: 'Nota corta',
        instructions:
            'Redactá una NOTA CORTA: UN solo párrafo de 4-6 líneas con lo esencial del tema principal, seguido de UNA cita textual relevante entrecomillada con su autor (formato: “cita” — Nombre).',
        maxChars: 900,
        includeQuotes: true,
    },
    completa: {
        key: 'completa',
        label: 'Nota completa',
        instructions:
            'Redactá una NOTA COMPLETA: lead con las 5W (qué, quién, cuándo, dónde, por qué), 3 párrafos de cuerpo desarrollando los segmentos en orden de relevancia, y un cierre con proyección o contexto. Integrá al menos 2 citas textuales entrecomilladas con su autor (“cita” — Nombre).',
        maxChars: 3200,
        includeQuotes: true,
    },
    cronica: {
        key: 'cronica',
        label: 'Crónica',
        instructions:
            'Redactá una CRÓNICA: narrativa en ORDEN TEMPORAL siguiendo la franja mm:ss de los segmentos — el relato cuenta cómo se fue desarrollando la emisión, con tono descriptivo. Entretejé las citas textuales con su autor (“cita” — Nombre) en el momento de la narración donde ocurrieron.',
        maxChars: 4500,
        includeQuotes: true,
    },
};

// ---------------------------------------------------------------------------
// Tipos del dominio
// ---------------------------------------------------------------------------

/** Lo que el servicio necesita de la transmisión (tenant-scoped). */
export interface NoteTransmission {
    id: string;
    programId: string | null;
    status: string;
}

/** Segmento temático (transmission_segments) con su franja en ms. */
export interface NoteSegment {
    id: string;
    startMs: number;
    endMs: number;
    topic: string | null;
    summary: string | null;
    speakers: TransmissionSegmentSpeaker[];
}

/** Fila completa de `publications` ya insertada. */
export type NotePublication = typeof publications.$inferSelect;

export interface InsertNotePublicationInput {
    tenantId: string;
    title: string;
    content: string;
    /** Citas atribuidas USADAS (jsonb tal cual — incluye personName). */
    quotes: AttributedQuote[];
    source: PublicationSource;
    status: string;
    /**
     * Slot de variantes multiplataforma (PF-09 las escribe después por
     * UPDATE). La nota nace con `null` — el publish-job PG-06 lee la
     * columna junto a `quotes`, el asset-ledger la indexa tal cual.
     */
    contentVariants?: ContentVariantsWithExtras | null;
}

/** Metadatos de la transmisión que el prompt expone como contexto. */
export interface NoteTransmissionMeta {
    status?: string | null;
    programName?: string | null;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface NoteFactoryStore {
    /** Transmisión del tenant; null si no existe o es ajena. */
    getTransmission(
        tenantId: string,
        transmissionId: string,
    ): Promise<NoteTransmission | null>;
    /** Segmentos temáticos de la transmisión, ordenados por start_ms. */
    listSegments(
        tenantId: string,
        transmissionId: string,
    ): Promise<NoteSegment[]>;
    /** Inserta la nota generada; devuelve la fila completa. */
    insertPublication(v: InsertNotePublicationInput): Promise<NotePublication>;
    /**
     * F2.4 — UPDATE de `contentVariants` sobre la nota insertada (el
     * multiplicador escribe acá; mismo slot que PF-09/PG-06 leen).
     */
    updateContentVariants(
        publicationId: string,
        tenantId: string,
        variants: ContentVariants,
    ): Promise<void>;
}

/** Implementación drizzle — todas las queries filtran por tenant_id. */
export function createDrizzleNoteFactoryStore(
    executor: Database = db,
): NoteFactoryStore {
    return {
        async getTransmission(tenantId, transmissionId) {
            const [row] = await executor
                .select({
                    id: transmissions.id,
                    programId: transmissions.programId,
                    status: transmissions.status,
                })
                .from(transmissions)
                .where(
                    and(
                        eq(transmissions.tenantId, tenantId),
                        eq(transmissions.id, transmissionId),
                    ),
                )
                .limit(1);
            return row ?? null;
        },

        async listSegments(tenantId, transmissionId) {
            return executor
                .select({
                    id: transmissionSegments.id,
                    startMs: transmissionSegments.startMs,
                    endMs: transmissionSegments.endMs,
                    topic: transmissionSegments.topic,
                    summary: transmissionSegments.summary,
                    speakers: transmissionSegments.speakers,
                })
                .from(transmissionSegments)
                .where(
                    and(
                        eq(transmissionSegments.tenantId, tenantId),
                        eq(transmissionSegments.transmissionId, transmissionId),
                    ),
                )
                .orderBy(asc(transmissionSegments.startMs));
        },

        async insertPublication(v) {
            const [row] = await executor
                .insert(publications)
                .values({
                    tenantId: v.tenantId,
                    title: v.title,
                    content: v.content,
                    quotes: v.quotes,
                    source: v.source,
                    status: v.status,
                    contentVariants: v.contentVariants ?? null,
                })
                .returning();
            return row;
        },

        async updateContentVariants(publicationId, tenantId, variants) {
            await executor
                .update(publications)
                .set({ contentVariants: variants })
                .where(
                    and(
                        eq(publications.id, publicationId),
                        eq(publications.tenantId, tenantId),
                    ),
                );
        },
    };
}

// ---------------------------------------------------------------------------
// buildNotePrompt — constructor del prompt (puro)
// ---------------------------------------------------------------------------

/** ms → "mm:ss" (los minutos pueden superar 59 en transmisiones largas). */
export function formatMsTimestamp(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Nombre visible de la cita: persona real → label genérico → fallback. */
function quoteAuthor(q: AttributedQuote): string {
    return q.personName ?? q.speakerLabel ?? 'Vocero sin identificar';
}

export interface BuildNotePromptInput {
    /** Rubro pedido — ya validado contra RUBRO_TEMPLATES. */
    format: NoteRubro;
    segments: NoteSegment[];
    quotes: AttributedQuote[];
    /** Bloque de línea editorial serializado (PC-06); "" ⇒ sin perfil. */
    editorialBlock?: string;
    transmissionMeta?: NoteTransmissionMeta;
    /**
     * F2.2 — presets legacy (`notePromptPresets`) que el caller puede
     * pedir: `tone` inyecta la directiva de TONE_PROMPTS y `structure`
     * la de STRUCTURE_PROMPTS, ambas como guía ADICIONAL tras las
     * instrucciones del rubro (el template sigue mandando: label,
     * includeQuotes, maxChars). Ya validadas contra sus keys.
     */
    tone?: string;
    structure?: string;
}

/**
 * Prompt de generación de la nota, determinista: editorialBlock primero
 * (directriz principal del canal), luego las instrucciones del rubro, las
 * directivas legacy de tono/estructura cuando el caller las pide, los
 * segmentos con su franja `mm:ss–mm:ss`, las citas atribuidas
 * `“texto” — Nombre` (sólo si el template las incluye) y el contrato de
 * salida JSON `{"title": "...", "body": "..."}`.
 */
export function buildNotePrompt(input: BuildNotePromptInput): string {
    const template = RUBRO_TEMPLATES[input.format];
    const parts: string[] = [];

    const editorial = input.editorialBlock?.trim();
    if (editorial) parts.push(editorial);

    const meta = input.transmissionMeta;
    const metaLines = [
        meta?.status ? `- Estado de la transmisión: ${meta.status}` : null,
        meta?.programName ? `- Programa: ${meta.programName}` : null,
    ].filter((l): l is string => l !== null);

    const presetLines = [
        input.tone ? `TONO: ${TONE_PROMPTS[input.tone]}` : null,
        input.structure
            ? `ESTRUCTURA (guía adicional): ${STRUCTURE_PROMPTS[input.structure]}`
            : null,
    ].filter((l): l is string => l !== null);

    const segmentLines = input.segments.map((s) => {
        const title = s.topic?.trim() || s.summary?.trim() || 'Segmento sin título';
        const detail =
            s.topic?.trim() && s.summary?.trim() ? ` — ${s.summary.trim()}` : '';
        const voices = s.speakers?.length
            ? ` (voces: ${s.speakers.map((sp) => sp.label).join(', ')})`
            : '';
        return `- [${formatMsTimestamp(s.startMs)}–${formatMsTimestamp(s.endMs)}] ${title}${detail}${voices}`;
    });

    const quoteLines = template.includeQuotes
        ? input.quotes
              .filter((q) => q.text?.trim())
              .map((q) => `- “${q.text!.trim()}” — ${quoteAuthor(q)}`)
        : [];

    parts.push(
        [
            `Sos un redactor del canal. Generá una nota periodística del rubro "${template.label}" a partir de los segmentos ya analizados de una transmisión.`,
            '',
            'INSTRUCCIONES DEL RUBRO:',
            template.instructions,
            ...(template.maxChars
                ? [`Extensión máxima del cuerpo: ${template.maxChars} caracteres.`]
                : []),
            ...(presetLines.length
                ? ['', 'DIRECTRICES ADICIONALES DEL PEDIDO:', ...presetLines]
                : []),
            ...(metaLines.length
                ? ['', 'CONTEXTO DE LA TRANSMISIÓN:', ...metaLines]
                : []),
            '',
            'SEGMENTOS DE LA TRANSMISIÓN (orden cronológico, franja mm:ss relativa al inicio):',
            ...segmentLines,
            ...(quoteLines.length
                ? [
                      '',
                      'CITAS ATRIBUIDAS (entrecomillalas siempre con su autor tal cual aparece):',
                      ...quoteLines,
                  ]
                : []),
            '',
            'FORMATO DE RESPUESTA — OBLIGATORIO:',
            'Respondé SOLO un objeto JSON válido, sin markdown ni texto alrededor, con esta forma exacta:',
            '{"title": "título de la nota", "body": "cuerpo completo de la nota"}',
        ].join('\n'),
    );

    return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// parseNoteResponse — parseo defensivo del resultado (puro)
// ---------------------------------------------------------------------------

export interface ParsedNoteResponse {
    title: string;
    body: string;
}

/** Mismo patrón que `extractJson` del motor: tolera ```json fences. */
function extractJson(raw: string): string {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
    return (fenced ? fenced[1] : raw).trim();
}

/**
 * `{"title": "...", "body": "..."}` → {title, body}. JSON inválido, sin
 * title o sin body ⇒ `AppError` 502 `invalid_model_response` (el modelo
 * falló — la ruta lo reporta como upstream, no como input del usuario).
 */
export function parseNoteResponse(raw: string): ParsedNoteResponse {
    let parsed: unknown;
    try {
        parsed = JSON.parse(extractJson(raw));
    } catch {
        throw new AppError(
            'La respuesta del modelo no es un JSON válido',
            502,
            'invalid_model_response',
        );
    }

    const obj =
        parsed && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>)
            : null;
    const title = typeof obj?.title === 'string' ? obj.title.trim() : '';
    const body = typeof obj?.body === 'string' ? obj.body.trim() : '';
    if (!title || !body) {
        throw new AppError(
            'La respuesta del modelo no trae "title" y "body" válidos',
            502,
            'invalid_model_response',
        );
    }
    return { title, body };
}

// ---------------------------------------------------------------------------
// generateNote — flujo completo
// ---------------------------------------------------------------------------

export interface GenerateNoteInput {
    tenantId: string;
    transmissionId: string;
    /** Rubro pedido — validado contra RUBRO_TEMPLATES. */
    format: string;
    programId?: string | null;
    /**
     * F2.2 — presets legacy opcionales (`TONE_PROMPTS`/`STRUCTURE_PROMPTS`
     * de `lib/notePromptPresets`). `structure` es una guía adicional: el
     * rubro ya elige forma y contrato; si difiere de `format` el prompt
     * lleva ambas directivas y la del rubro sigue primero. Valores
     * desconocidos ⇒ `invalid_tone` / `invalid_structure` (422) — se
     * rechaza el drift de config en vez del fallback silencioso del
     * legacy (`formal`/`completa`).
     */
    tone?: string;
    structure?: string;
    /**
     * F2.4 — correr el multiplicador de variantes multiplataforma sobre la
     * publication recién insertada (default true, como el pipeline legacy
     * que siempre multiplicaba antes de `pending_review`). `false` ⇒ la
     * nota nace con `contentVariants` null y nada más corre.
     */
    withVariants?: boolean;
}

/**
 * El modelo por prompt — inyectable; los tests usan fake determinista.
 * `usageCtx` (PI-03): contexto de facturación opcional — el default real lo
 * reenvía a `callAnalysisProvider` y queda evento en `ai_usage_events`.
 */
export type NoteGenerateFn = (
    prompt: string,
    usageCtx?: AiUsageContext,
) => Promise<string>;

/**
 * F2.4 — la etapa multiplicadora: misma firma que `generateContentVariants`
 * de contentMultiplierService. Recibe título+cuerpo de la nota ya
 * persistida, el tono efectivo y el contexto editorial (`activeFormats`
 * filtra qué variantes salen); devuelve el shape canonical
 * `ContentVariants` que el service persiste en `publications.contentVariants`.
 */
export type NoteVariantsFn = (
    title: string,
    content: string,
    tone: string,
    editorial?: EditorialGenerationContext,
    usageCtx?: AiUsageContext,
) => Promise<ContentVariants>;

export interface GenerateNoteDeps {
    store?: NoteFactoryStore;
    generate?: NoteGenerateFn;
    editorialBlock?: (
        tenantId: string,
        programId?: string | null,
    ) => Promise<string>;
    listQuotes?: (
        tenantId: string,
        transmissionId: string,
    ) => Promise<AttributedQuote[]>;
    programBelongsToTenant?: (
        tenantId: string,
        programId: string,
    ) => Promise<boolean>;
    /**
     * F2.4 — el multiplicador (default: `generateContentVariants` de
     * contentMultiplierService, lazy como `defaultGenerate`). Los tests
     * SIEMPRE inyectan un fake: nunca el provider real.
     */
    generateVariants?: NoteVariantsFn;
    /**
     * F2.4 — contexto editorial efectivo para el multiplicador
     * (block + activeFormats + tone del perfil). Default:
     * `resolveEditorialPromptContext` de editorialPromptService (lazy).
     */
    editorialContext?: (
        tenantId: string,
        programId: string | null,
    ) => Promise<EditorialGenerationContext>;
    /**
     * F4.3 — hook `post_note`: los agentes custom del tenant editan el
     * borrador `{title, content}` DESPUÉS del generate y ANTES del insert
     * en `publications` (la nota nace ya corregida y el multiplicador de
     * variantes deriva del texto final). Default: `runPublicationAgents`
     * de `agentHookService` (lazy); `null` lo desactiva; los tests
     * inyectan un fake determinista.
     */
    postNoteAgents?: PostNoteAgentsFn | null;
    now?: () => Date;
}

/**
 * F4.3 — firma del hook post-nota. Devuelve el patch efectivo
 * (`PublicationAgentPatch` de agentHookService): title/content finales +
 * los agentes que aplicaron. `null` en el dep = hook apagado.
 */
export type PostNoteAgentsFn = (args: {
    tenantId: string;
    title: string;
    content: string;
    fields?: Record<string, unknown>;
    usageCtx?: AiUsageContext;
}) => Promise<PublicationAgentPatch>;

export interface GenerateNoteResult {
    publication: NotePublication;
    segmentsUsed: number;
    quotesUsed: number;
    /**
     * F2.4 — las variantes persistidas en `publications.contentVariants`
     * por el multiplicador (shape canonical). null ⇒ no corrió
     * (`withVariants:false`) o falló — en ese caso `variantsError` trae
     * el motivo.
     */
    variants: ContentVariants | null;
    /** F2.4 — mensaje del fallo del multiplicador; null si corrió bien. */
    variantsError: string | null;
    /**
     * F4.3 — nombres de los agentes `post_note` que corrieron ok sobre el
     * borrador (vacío si el hook está apagado o sin agentes habilitados).
     */
    agentsApplied: string[];
    generatedAt: Date;
}

/**
 * `generate` default: el provider resuelto de 'analysis' (PE-01) llamado
 * por `callAnalysisProvider` (PE-02). Import lazy — el módulo no carga el
 * engine completo para quien sólo usa las funciones puras, y los tests
 * nunca llegan acá (siempre inyectan `generate`).
 */
const defaultGenerate: NoteGenerateFn = async (prompt, usageCtx) => {
    const { callAnalysisProvider } = await import('./analysisEngineService.js');
    const provider = resolveAnalysisProvider('analysis');
    return callAnalysisProvider(provider, prompt, usageCtx);
};

/**
 * `generateVariants` default (F2.4): `generateContentVariants` de
 * contentMultiplierService — el multiplicador que el pipeline legacy
 * invocaba (y que hoy también usa POST /api/review/:id/generate-variants).
 * Import lazy — mismo criterio que `defaultGenerate`: los tests nunca
 * llegan acá (siempre inyectan el fake).
 */
const defaultGenerateVariants: NoteVariantsFn = async (
    title,
    content,
    tone,
    editorial,
    usageCtx,
) => {
    const { generateContentVariants } = await import(
        './contentMultiplierService.js'
    );
    return generateContentVariants(title, content, tone, editorial, usageCtx);
};

/**
 * `editorialContext` default (F2.4): `resolveEditorialPromptContext` — el
 * resolvedor efectivo (tenant + override del programa) con degradación a
 * contexto vacío. Lazy como `defaultGenerateVariants`.
 */
const defaultEditorialContext: NonNullable<
    GenerateNoteDeps['editorialContext']
> = async (tenantId, programId) => {
    const { resolveEditorialPromptContext } = await import(
        './editorialPromptService.js'
    );
    return resolveEditorialPromptContext(tenantId, programId);
};

/**
 * `postNoteAgents` default (F4.3): `runPublicationAgents` de
 * `agentHookService` — la cadena tenant-scoped de agentes `post_note`.
 * Import lazy — mismo criterio que `defaultGenerate`/`defaultGenerateVariants`.
 */
const defaultPostNoteAgents: PostNoteAgentsFn = async (args) => {
    const { runPublicationAgents } = await import('./agentHookService.js');
    return runPublicationAgents('post_note', args);
};

/**
 * Genera la nota del rubro para una transmisión:
 *   formato → transmisión del tenant → programa válido → segmentos+citas
 *   en paralelo (sin segmentos ⇒ `no_content`, nunca nota vacía) → prompt
 *   con línea editorial → generate → parse → insert en `publications` con
 *   las citas atribuidas usadas embebidas en jsonb.
 */
export async function generateNote(
    input: GenerateNoteInput,
    deps: GenerateNoteDeps = {},
): Promise<GenerateNoteResult> {
    // Object.hasOwn (no `in`): 'constructor'/'toString' heredan de
    // Object.prototype — con `in` pasarían la validación y romperían el
    // template lookup o inyectarían basura al prompt.
    const template = Object.hasOwn(RUBRO_TEMPLATES, input.format)
        ? RUBRO_TEMPLATES[input.format as NoteRubro]
        : undefined;
    if (!template) {
        throw new AppError(
            `Rubro inválido: '${input.format}'. Válidos: ${NOTE_RUBROS.join(', ')}`,
            422,
            'invalid_format',
        );
    }
    if (input.tone != null && !Object.hasOwn(TONE_PROMPTS, input.tone)) {
        throw new AppError(
            `Tono inválido: '${input.tone}'. Válidos: ${NOTE_TONE_KEYS.join(', ')}`,
            422,
            'invalid_tone',
        );
    }
    if (input.structure != null && !Object.hasOwn(STRUCTURE_PROMPTS, input.structure)) {
        throw new AppError(
            `Estructura inválida: '${input.structure}'. Válidas: ${NOTE_STRUCTURE_KEYS.join(', ')}`,
            422,
            'invalid_structure',
        );
    }

    const store = deps.store ?? createDrizzleNoteFactoryStore();
    const belongsToTenant = deps.programBelongsToTenant ?? programBelongsToTenant;
    const listQuotes =
        deps.listQuotes ??
        ((tenantId: string, transmissionId: string) =>
            attributedQuotesService.listAttributedQuotes(tenantId, transmissionId));
    const editorialBlock = deps.editorialBlock ?? resolveEditorialPromptBlock;
    const generate = deps.generate ?? defaultGenerate;
    const generateVariants = deps.generateVariants ?? defaultGenerateVariants;
    const editorialContext = deps.editorialContext ?? defaultEditorialContext;
    const postNoteAgents =
        deps.postNoteAgents === undefined
            ? defaultPostNoteAgents
            : deps.postNoteAgents;
    const now = deps.now ?? (() => new Date());

    const transmission = await store.getTransmission(
        input.tenantId,
        input.transmissionId,
    );
    if (!transmission) {
        throw new AppError('Transmisión no encontrada', 404, 'transmission_not_found');
    }

    const programId = input.programId ?? null;
    if (programId && !(await belongsToTenant(input.tenantId, programId))) {
        throw new AppError('Programa no encontrado', 404, 'invalid_program');
    }

    const [segments, quotes, block] = await Promise.all([
        store.listSegments(input.tenantId, input.transmissionId),
        listQuotes(input.tenantId, input.transmissionId),
        editorialBlock(input.tenantId, programId),
    ]);

    if (segments.length === 0) {
        throw new AppError(
            'La transmisión no tiene segmentos analizados: no hay contenido para la nota',
            422,
            'no_content',
        );
    }

    const prompt = buildNotePrompt({
        format: template.key,
        segments,
        quotes,
        editorialBlock: block,
        transmissionMeta: { status: transmission.status },
        tone: input.tone,
        structure: input.structure,
    });

    const raw = await generate(prompt, {
        tenantId: input.tenantId,
        transmissionId: input.transmissionId,
        feature: 'note-factory',
    });
    const parsed = parseNoteResponse(raw);

    // "Citas usadas" = las que el modelo efectivamente vio en el prompt:
    // un template sin includeQuotes no las usó — publication.quotes y
    // quotesUsed cuentan la misma verdad.
    const usedQuotes = template.includeQuotes ? quotes : [];

    // F4.3 — hook `post_note`: los agentes custom del tenant editan el
    // borrador ya parseado ANTES del insert. Un fallo del hook deja la
    // nota intacta (misma degradación honesta que el multiplicador).
    let title = parsed.title;
    let body = parsed.body;
    let agentsApplied: string[] = [];
    if (postNoteAgents) {
        try {
            const patch = await postNoteAgents({
                tenantId: input.tenantId,
                title,
                content: body,
                fields: {
                    transmissionId: input.transmissionId,
                    programId,
                    format: template.key,
                    quotes: usedQuotes,
                },
                usageCtx: {
                    tenantId: input.tenantId,
                    transmissionId: input.transmissionId,
                    feature: 'pipeline-agent',
                },
            });
            title = patch.title;
            body = patch.content;
            agentsApplied = patch.agentsApplied;
        } catch (err) {
            console.warn(
                `[NoteFactory] hook post_note falló (la nota quedó intacta):`,
                err instanceof Error ? err.message : err,
            );
        }
    }

    const publication = await store.insertPublication({
        tenantId: input.tenantId,
        title,
        content: body,
        quotes: usedQuotes,
        source: 'pipeline',
        status: 'pending_review',
        // Slot explícito para PF-09 (network variants) y PG-06 (publish
        // jobs): la nota nace sin variantes; el UPDATE posterior las
        // escribe en esta misma columna.
        contentVariants: null,
    });

    // F2.4 — multiplicador de contenido (contentMultiplierService): corre
    // sobre la publication recién insertada — la misma etapa que el
    // pipeline legacy hacía inline. El contexto editorial efectivo
    // (programId de la nota o de la transmisión) decide block + tono +
    // activeFormats; el service filtra las variantes no activas.
    // Degradación honesta del repo: si la IA falla la nota NO se rompe —
    // queda con contentVariants=null, `variantsError` expone el motivo y
    // la regeneración queda por POST /api/review/:id/generate-variants.
    let variants: ContentVariants | null = null;
    let variantsError: string | null = null;
    if (input.withVariants !== false) {
        try {
            const editorial = await editorialContext(
                input.tenantId,
                programId ?? transmission.programId ?? null,
            );
            const generated = await generateVariants(
                publication.title ?? '',
                publication.content ?? '',
                input.tone ?? editorial.tone ?? 'formal',
                editorial,
                {
                    tenantId: input.tenantId,
                    transmissionId: input.transmissionId,
                    feature: 'variant-generate',
                },
            );
            await store.updateContentVariants(
                publication.id,
                input.tenantId,
                generated,
            );
            // La fila devuelta es el snapshot del .returning() del insert:
            // sincronizar el slot para que result.publication no quede con
            // contentVariants=null mientras `variants` viene fresco.
            publication.contentVariants = generated;
            variants = generated;
        } catch (err) {
            variantsError = err instanceof Error ? err.message : String(err);
            console.warn(
                `[NoteFactory] Multiplicador de variantes falló para ${publication.id} (la nota quedó íntegra):`,
                variantsError,
            );
        }
    }

    return {
        publication,
        segmentsUsed: segments.length,
        quotesUsed: usedQuotes.length,
        variants,
        variantsError,
        agentsApplied,
        generatedAt: now(),
    };
}
