/**
 * articleImageService — etapa de imagen unificada del pipeline nuevo (F2.3).
 *
 * Extrae del `pipelineService` legacy su etapa de imagen de fondo y la
 * expone como servicio reutilizable para las notas del pipeline unificado
 * (live, VOD, manual, article — el caller no distingue fuentes). La cadena
 * de fallback es la misma que hacía `generateFlyer`:
 *
 *   1) asset preferido (`preferredAssetId` — fotos reales de
 *      guests/conductores/personas: el picker editorial es F3.1; acá va el
 *      esqueleto: si el asset del tenant expone un path de imagen usable
 *      en `payload`, gana sobre todo).
 *   2) búsqueda web — primero las candidatas ya relevadas por el caller
 *      (`candidateImageUrls`, p. ej. `pipeline_config.article.imageUrl`
 *      que F2.1 guardó del og:image scrapeado; acotadas a
 *      `MAX_CANDIDATE_IMAGE_URLS` para que una lista hostil no ate la
 *      etapa) y después una búsqueda fresca con `searchReferenceImage`
 *      (searchService, la misma del legacy). TODA URL que se descarga
 *      pasa por `assertPublicHttpUrl` y CADA redirect se re-valida — sin
 *      esa guardia una imagen "de la web" puede apuntar a la red interna
 *      (SSRF → exfiltración vía el archivo persistido). Además el 200 se
 *      verifica como imagen raster real (content-type + magic bytes):
 *      un HTML/JSON/SVG con status OK se rechaza y la cadena sigue a IA.
 *   3) generación IA — `imageModelService.generateImage` (PF-08: el
 *      registry multi-modelo con fallback interno y gating por feature
 *      flag). El prompt lo construye `buildNoteImagePrompt` (puro), en la
 *      línea del `buildImagePrompt` del legacy.
 *   4) placeholder honesto — gradiente 1080x1080 JPEG (el mismo que
 *      `createPlaceholderImage` del viejo, extraído limpio sin acoples).
 *      NUNCA silencioso: el resultado declara `source: 'placeholder'`.
 *
 * El resultado siempre lleva `source` explícito + `attempts` con el
 * registro por etapa (qué se probó, por qué falló) — degradación honesta:
 * una etapa opcional que falla loguea y sigue, nunca tumba la cadena.
 *
 * Persistencia: las imágenes web/placeholder se escriben en `outputDir`
 * (default `output/`); la IA persiste dentro de `generateImage`. El campo
 * `publicPath` (`/output/<basename>`) es lo que `publications.image_url`
 * consume cuando el caller decide guardarla.
 *
 * HOOK F3.1 IMPLEMENTADO: el ledger `assets` ya soporta `kind='image'` y
 * `imageSourceResolver` registra allí las imágenes producidas —
 * `upsert({sourceTable:'publications', refId:v5(<publicationId>:image),
 * payload:{imagePath, imageSource, publicationId}})` cuando la nota ya
 * existe (el ref se DERIVA: la UNIQUE no incluye kind y el crudo
 * colisionaría con el asset kind='note' de la misma publicación), o
 * `{sourceTable:'assets', refId:v5(sha256(bytes))}` cuando todavía no hay
 * publicación. Este servicio sigue siendo la etapa web/IA/placeholder que
 * el resolver compone detrás de las fuentes reales (personas/assets).
 *
 * Patrón del repo: `ArticleImageStore` + impl drizzle + deps inyectables
 * (`searchWebImage`, `downloadImage`, `generateImage`, `renderPlaceholder`,
 * `axiosGet`, `dnsLookup`, `outputDir`, `newId`, `now`) — los tests corren
 * sin red, sin DNS, sin canvas y sin APIs externas. TODA query filtra por
 * tenant_id.
 */
import axios from 'axios';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

import { db, type Database } from '../db/index.js';
import { assets } from '../db/schema/assets.js';
import {
    assertPublicHttpUrl,
    type DnsLookupFn,
} from '../lib/publicUrl.js';
import { searchReferenceImage } from './searchService.js';
import type {
    GenerateImageInput,
    GenerateImageResult,
} from './imageModelService.js';

// ---------------------------------------------------------------------------
// Tipos del dominio
// ---------------------------------------------------------------------------

/** De dónde salió la imagen resuelta — siempre explícito, nunca silencioso. */
export type NoteImageSource = 'asset' | 'web' | 'ai' | 'placeholder';

/** Registro de una etapa de la cadena (éxito o motivo del fallo). */
export interface ImageStageAttempt {
    stage: NoteImageSource;
    ok: boolean;
    /** URL descargada, modelo usado o motivo del fallo. */
    detail?: string;
}

export interface ResolveNoteImageInput {
    tenantId: string;
    /** Título de la nota — alimenta la búsqueda web y el prompt de IA. */
    title: string;
    /** Cuerpo de la nota — contexto del prompt de IA (recortado). */
    content: string;
    /**
     * Reservado para el picker de fuentes reales (F3.1: fotos de
     * guests/conductores del programa). Hoy no cambia la resolución.
     */
    programId?: string | null;
    /**
     * Asset preferido (foto real ya curada). Si existe, es del tenant y
     * expone un path de imagen usable en `payload`, gana la cadena.
     */
    preferredAssetId?: string | null;
    /**
     * Candidatas web ya relevadas por el caller (p. ej. el
     * `article.imageUrl` que F2.1 guardó en `pipeline_config.article` del
     * og:image scrapeado). Se intentan ANTES de la búsqueda fresca; cada
     * una pasa la guardia anti-SSRF. Se acotan a
     * `MAX_CANDIDATE_IMAGE_URLS` (5): cada candidata puede costar el
     * timeout del fetch y una lista arbitraria del caller no debe atar la
     * etapa web — las sobrantes se ignoran y se cae a la búsqueda.
     */
    candidateImageUrls?: string[];
}

export interface ResolvedNoteImage {
    /** Path absoluto del archivo persistido en `outputDir`. */
    path: string;
    /** `/output/<basename>` — lo que `publications.image_url` consume. */
    publicPath: string;
    /** Etapa que resolvió — nunca ambiguo ('placeholder' se declara). */
    source: NoteImageSource;
    /** Id del asset preferido cuando source='asset'. */
    assetId?: string;
    /** URL descargada cuando source='web'. */
    sourceUrl?: string;
    /** `def.id` del modelo que generó cuando source='ai'. */
    model?: string;
    /** Registro completo de la cadena de fallback. */
    attempts: ImageStageAttempt[];
    resolvedAt: Date;
}

// ---------------------------------------------------------------------------
// Store — única query del slice: lookup tenant-scoped del asset preferido.
// ---------------------------------------------------------------------------

export interface ArticleImageStore {
    /** Asset del tenant por id; null si no existe o es ajeno. */
    getAssetImage(
        tenantId: string,
        assetId: string,
    ): Promise<{ id: string; kind: string; payload: unknown } | null>;
}

/** Implementación drizzle — filtra por tenant_id como todo el repo. */
export function createDrizzleArticleImageStore(
    executor: Database = db,
): ArticleImageStore {
    return {
        async getAssetImage(tenantId, assetId) {
            const [row] = await executor
                .select({
                    id: assets.id,
                    kind: assets.kind,
                    payload: assets.payload,
                })
                .from(assets)
                .where(
                    and(
                        eq(assets.id, assetId),
                        eq(assets.tenantId, tenantId),
                    ),
                )
                .limit(1);
            return row ?? null;
        },
    };
}

// ---------------------------------------------------------------------------
// Descarga anti-SSRF — mismo patrón que scraperService.fetchArticleHtml:
// maxRedirects:0 + lectura manual de `location` + re-validación de CADA hop.
// ---------------------------------------------------------------------------

/** Techo del binario descargado (una foto editorial no pasa de ~12MB). */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
/**
 * Cuántas `candidateImageUrls` del caller se intentan como máximo — cada
 * una puede pagar el timeout completo del fetch antes de caer a la
 * siguiente; sin techo, una lista larga ate la etapa web por minutos.
 */
const MAX_CANDIDATE_IMAGE_URLS = 5;

/** Mínima forma de axios.get — inyectable para tests sin red. */
export type ImageAxiosGetFn = (
    url: string,
    config?: Record<string, unknown>,
) => Promise<{
    status: number;
    headers: Record<string, unknown>;
    data: ArrayBuffer | Buffer | Uint8Array;
}>;

const defaultAxiosGet: ImageAxiosGetFn = async (u, cfg) => {
    const r = await axios.get(u, { ...cfg, responseType: 'arraybuffer' });
    return {
        status: r.status,
        headers: r.headers as unknown as Record<string, unknown>,
        data: r.data as ArrayBuffer,
    };
};

export interface DownloadImageDeps {
    lookup?: DnsLookupFn;
    axiosGet?: ImageAxiosGetFn;
}

/**
 * Descarga una imagen de una URL pública con guardias anti-SSRF:
 *   - `assertPublicHttpUrl` corre ANTES del fetch y en CADA redirect —
 *     un 301 a 169.254.169.254 o a un host que re-resuelve a RFC1918 se
 *     rechaza igual que la URL original.
 *   - `maxRedirects: 0` + `validateStatus < 400`: los 3xx se leen a mano
 *     y se re-validan; los 4xx+ vuelven a ser error.
 *   - `maxContentLength`/`maxBodyLength` acotan el binario en memoria.
 *   - el 200 se verifica como imagen real: un `Content-Type` explícito
 *     no-imagen rechaza de entrada, y los bytes deben firmar como raster
 *     conocido (jpeg/png/gif/webp — `sniffImageExt`). Sin esta guardia un
 *     200 con HTML/JSON/SVG se persistía como `.jpg` y rompía downstream.
 * Buffer vacío ⇒ error (un 200 sin bytes no es una imagen usable).
 */
export async function downloadPublicImage(
    url: string,
    deps: DownloadImageDeps = {},
): Promise<Buffer> {
    const axiosGet = deps.axiosGet ?? defaultAxiosGet;

    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        await assertPublicHttpUrl(current, { lookup: deps.lookup });
        const res = await axiosGet(current, {
            timeout: 15000,
            maxRedirects: 0,
            validateStatus: (s: number) => s < 400,
            maxContentLength: MAX_IMAGE_BYTES,
            maxBodyLength: MAX_IMAGE_BYTES,
            responseType: 'arraybuffer',
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                // Sin avif: los magic bytes reconocidos son jpeg/png/gif/webp;
                // un avif válido se rechazaría igual — mejor no pedirlo.
                Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8',
            },
        });

        const location = res.headers['location'];
        if (
            res.status >= 300 &&
            res.status < 400 &&
            typeof location === 'string' &&
            location
        ) {
            current = new URL(location, current).toString();
            continue;
        }
        // validateStatus (<400) resolvió: acá sólo llegan 2xx.
        const raw = res.data;
        const buf = Buffer.isBuffer(raw)
            ? raw
            : Buffer.from(
                  raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw,
              );
        if (buf.length === 0) {
            throw new Error('La imagen descargada está vacía');
        }
        // Content-Type honesto: si el server DECLARA no-imagen (text/html,
        // application/json, ...) no hay nada que persistir — se rechaza y
        // la cadena sigue. Header ausente u octet-stream genérico no
        // decide: manda la firma de los bytes.
        const contentType = String(res.headers['content-type'] ?? '')
            .split(';')[0]
            .trim()
            .toLowerCase();
        if (
            contentType &&
            contentType !== 'application/octet-stream' &&
            !contentType.startsWith('image/')
        ) {
            throw new Error(
                `La URL no devolvió una imagen (content-type: ${contentType})`,
            );
        }
        // Magic bytes: un 200 con HTML/JSON/SVG bajo image/* mal seteado o
        // sin header igual se detecta — lo que se persiste es raster real.
        if (sniffImageExt(buf) === null) {
            throw new Error(
                'Los bytes descargados no son una imagen reconocida',
            );
        }
        return buf;
    }
    throw new Error('La imagen excedió el máximo de redirecciones');
}

// ---------------------------------------------------------------------------
// Placeholder honesto — extraído limpio de pipelineService.createPlaceholderImage
// (mismo gradiente 1080x1080, devuelve Buffer para que el servicio persista
// igual que con las imágenes web). @napi-rs/canvas se importa lazy: los tests
// inyectan `renderPlaceholder` y nunca cargan el binario nativo.
// ---------------------------------------------------------------------------

async function renderPlaceholderImage(): Promise<Buffer> {
    const { createCanvas } = await import('@napi-rs/canvas');
    const canvas = createCanvas(1080, 1080);
    const ctx = canvas.getContext('2d');

    // Gradiente azul oscuro (mismos colores del placeholder legacy).
    const gradient = ctx.createLinearGradient(0, 0, 1080, 1080);
    gradient.addColorStop(0, '#1a1a2e');
    gradient.addColorStop(0.5, '#16213e');
    gradient.addColorStop(1, '#0f3460');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 1080, 1080);

    return canvas.toBuffer('image/jpeg');
}

// ---------------------------------------------------------------------------
// buildNoteImagePrompt — prompt del fondo IA (puro)
// ---------------------------------------------------------------------------

/**
 * Prompt para la imagen de fondo en la línea del `buildImagePrompt`
 * legacy: fotografía periodística editorial, el tema de la nota, contexto
 * del cuerpo (recortado) y las restricciones técnicas que el fondo de una
 * placa necesita (sin texto/logos/watermarks, 1:1, legible con overlay).
 */
export function buildNoteImagePrompt(input: {
    title: string;
    content: string;
}): string {
    const parts: string[] = [
        'Fotografía periodística profesional de alta calidad, estilo editorial de agencia de noticias.',
    ];

    const excerpt = input.content.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (excerpt) {
        parts.push(`Contexto de la noticia: ${excerpt}.`);
    }
    parts.push(`Tema de la noticia: "${input.title}".`);
    parts.push(
        'IMPORTANTE: La imagen NO debe contener texto, letras, palabras, logos, ni marcas de agua. ' +
            'Debe ser una imagen limpia que funcione como fondo para una placa informativa de noticias. ' +
            'Formato cuadrado 1:1. Colores que permitan superponer texto blanco con buena legibilidad.',
    );
    return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Deps inyectables + defaults
// ---------------------------------------------------------------------------

/** Búsqueda web de imagen — default: `searchReferenceImage` (searchService). */
export type SearchWebImageFn = (query: {
    tenantId: string;
    title: string;
    content: string;
}) => Promise<string | null>;

const defaultSearchWebImage: SearchWebImageFn = async (q) =>
    searchReferenceImage(q.title);

/** Descarga de imagen web — default: `downloadPublicImage` con SSRF guard. */
export type DownloadImageFn = (url: string) => Promise<Buffer>;

/** Generación IA — default: `generateImage` de imageModelService (lazy). */
export type GenerateNoteImageFn = (
    input: GenerateImageInput,
) => Promise<GenerateImageResult>;

const defaultGenerateImage: GenerateNoteImageFn = async (input) => {
    const { generateImage } = await import('./imageModelService.js');
    return generateImage(input);
};

/** Render del placeholder — default: canvas real (tests inyectan Buffer). */
export type RenderPlaceholderFn = () => Promise<Buffer>;

export interface ResolveNoteImageDeps {
    store?: ArticleImageStore;
    searchWebImage?: SearchWebImageFn;
    downloadImage?: DownloadImageFn;
    generateImage?: GenerateNoteImageFn;
    renderPlaceholder?: RenderPlaceholderFn;
    /** Inyectables del downloader default (tests sin red ni DNS real). */
    axiosGet?: ImageAxiosGetFn;
    dnsLookup?: DnsLookupFn;
    outputDir?: string;
    newId?: () => string;
    now?: () => Date;
}

const DEFAULT_OUTPUT_DIR = path.resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'output',
);

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

/**
 * Keys de `payload` que declaran una IMAGEN — `imagePath` (contrato futuro
 * del kind='image' de F3.1) y `flyerPath` (PF-07). Se excluyeron las
 * genéricas (`path`, `filePath`): un kind futuro podría usarlas para un
 * video/audio y pasarían el `existsSync` como "imagen usable".
 */
const IMAGE_PAYLOAD_KEYS = ['imagePath', 'flyerPath'] as const;

/**
 * `payload` del asset → path de imagen usable: el archivo existe, es un
 * archivo (no un directorio) y sus primeros bytes firman como raster
 * (`sniffImageExt`) — un `.mp4` renombrado `.jpg` no engaña el chequeo.
 * Exportado para `imageSourceResolver` (F3.1), que aplica la misma regla
 * a los assets kind='image' aprobados del ledger.
 */
export function imagePathFromPayload(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object') return null;
    const record = payload as Record<string, unknown>;
    for (const key of IMAGE_PAYLOAD_KEYS) {
        const v = record[key];
        if (typeof v === 'string' && v.trim() && isUsableImageFile(v)) {
            return v;
        }
    }
    return null;
}

/** El path existe, es un archivo regular y sus bytes cabeza son raster. */
function isUsableImageFile(filePath: string): boolean {
    try {
        if (!fs.statSync(filePath).isFile()) return false;
        const fd = fs.openSync(filePath, 'r');
        try {
            const head = Buffer.alloc(12);
            const read = fs.readSync(fd, head, 0, 12, 0);
            return read >= 4 && sniffImageExt(head.subarray(0, read)) !== null;
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

/**
 * Extensión por magic bytes — firma real del raster, no el nombre que
 * vino en la URL:
 *   jpeg  FF D8 FF | png 89 50 4E 47 | gif 'GIF8' | webp 'RIFF'????'WEBP'
 * null ⇒ no es una imagen reconocida — el caller decide el fallback.
 */
export function sniffImageExt(
    buf: Buffer,
): '.jpg' | '.png' | '.gif' | '.webp' | null {
    if (
        buf.length >= 3 &&
        buf[0] === 0xff &&
        buf[1] === 0xd8 &&
        buf[2] === 0xff
    ) {
        return '.jpg';
    }
    if (
        buf.length >= 4 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47
    ) {
        return '.png';
    }
    if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8') {
        return '.gif';
    }
    if (
        buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return '.webp';
    }
    return null;
}

/**
 * Persiste el binario en `outputDir` y devuelve {path, publicPath}.
 * La extensión sale de la firma real (`.jpg` si los bytes no firman —
 * el placeholder canvas siempre es JPEG). Exportado para
 * `imageSourceResolver` (F3.1): las fotos de persona se persisten igual.
 */
export function persistImage(
    outputDir: string,
    newId: () => string,
    buf: Buffer,
): { path: string; publicPath: string } {
    fs.mkdirSync(outputDir, { recursive: true });
    const filename = `noteimg_${newId()}${sniffImageExt(buf) ?? '.jpg'}`;
    const imagePath = path.join(outputDir, filename);
    fs.writeFileSync(imagePath, buf);
    return { path: imagePath, publicPath: `/output/${filename}` };
}

const errorMessage = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);

// ---------------------------------------------------------------------------
// resolveNoteImage — la cadena: asset → web → IA → placeholder
// ---------------------------------------------------------------------------

/**
 * Resuelve la imagen de fondo de una nota del pipeline unificado.
 *
 * Cada etapa loguea y registra su intento (`attempts`): un fallo nunca
 * tumba la cadena — cae a la siguiente y el resultado declara `source`
 * explícito. La única forma de que esto tire es que el placeholder mismo
 * falle (canvas roto / disco lleno): ahí sí no hay imagen honesta que
 * devolver y el error sube al caller.
 */
export async function resolveNoteImage(
    input: ResolveNoteImageInput,
    deps: ResolveNoteImageDeps = {},
): Promise<ResolvedNoteImage> {
    const store = deps.store ?? createDrizzleArticleImageStore();
    const searchWebImage = deps.searchWebImage ?? defaultSearchWebImage;
    const downloadImage =
        deps.downloadImage ??
        ((url: string) =>
            downloadPublicImage(url, {
                lookup: deps.dnsLookup,
                axiosGet: deps.axiosGet,
            }));
    const generateImage = deps.generateImage ?? defaultGenerateImage;
    const renderPlaceholder = deps.renderPlaceholder ?? renderPlaceholderImage;
    const outputDir = deps.outputDir ?? DEFAULT_OUTPUT_DIR;
    const newId = deps.newId ?? uuidv4;
    const now = deps.now ?? (() => new Date());

    const attempts: ImageStageAttempt[] = [];
    const fail = (stage: NoteImageSource, err: unknown): void => {
        const detail = errorMessage(err);
        attempts.push({ stage, ok: false, detail });
        console.warn(`[ArticleImage] etapa '${stage}' falló: ${detail}`);
    };

    // ── 1) Asset preferido (fotos reales ya curadas — picker F3.1) ──
    if (input.preferredAssetId) {
        try {
            const asset = await store.getAssetImage(
                input.tenantId,
                input.preferredAssetId,
            );
            const assetPath = asset
                ? imagePathFromPayload(asset.payload)
                : null;
            if (!asset || !assetPath) {
                throw new Error(
                    asset
                        ? `el asset ${asset.id} (${asset.kind}) no expone una imagen usable`
                        : 'asset no encontrado o ajeno',
                );
            }
            attempts.push({
                stage: 'asset',
                ok: true,
                detail: `asset ${asset.id} (${asset.kind})`,
            });
            return {
                path: assetPath,
                publicPath: `/output/${path.basename(assetPath)}`,
                source: 'asset',
                assetId: asset.id,
                attempts,
                resolvedAt: now(),
            };
        } catch (err) {
            fail('asset', err);
        }
    }

    // ── 2) Web: candidatas del caller primero; si ninguna resuelve, la
    // búsqueda fresca aporta una candidata más (misma prioridad que el
    // legacy: las imágenes ya scrapeadas se intentan antes que buscar). ──
    const tryDownload = async (url: string): Promise<ResolvedNoteImage | null> => {
        try {
            const buf = await downloadImage(url);
            // El downloader default ya valida content-type + magic; esta
            // doble verificación cubre un `downloadImage` inyectado — lo
            // que se persiste tiene que ser raster reconocido.
            if (sniffImageExt(buf) === null) {
                throw new Error(
                    'los bytes descargados no son una imagen reconocida',
                );
            }
            const saved = persistImage(outputDir, newId, buf);
            attempts.push({ stage: 'web', ok: true, detail: url });
            console.info(`[ArticleImage] imagen web: ${url}`);
            return {
                path: saved.path,
                publicPath: saved.publicPath,
                source: 'web',
                sourceUrl: url,
                attempts,
                resolvedAt: now(),
            };
        } catch (err) {
            fail('web', err instanceof Error ? `${url}: ${err.message}` : err);
            return null;
        }
    };

    for (const url of (input.candidateImageUrls ?? []).slice(
        0,
        MAX_CANDIDATE_IMAGE_URLS,
    )) {
        const resolved = await tryDownload(url);
        if (resolved) return resolved;
    }

    try {
        const found = await searchWebImage({
            tenantId: input.tenantId,
            title: input.title,
            content: input.content,
        });
        if (!found) {
            attempts.push({
                stage: 'web',
                ok: false,
                detail: 'sin candidatas (búsqueda vacía)',
            });
        } else {
            const resolved = await tryDownload(found);
            if (resolved) return resolved;
        }
    } catch (err) {
        fail(
            'web',
            `búsqueda de imagen: ${errorMessage(err)}`,
        );
    }

    // ── 3) IA — imageModelService (registry multi-modelo + fallback) ──
    try {
        const prompt = buildNoteImagePrompt({
            title: input.title,
            content: input.content,
        });
        const gen = await generateImage({
            tenantId: input.tenantId,
            prompt,
        });
        attempts.push({ stage: 'ai', ok: true, detail: gen.model });
        console.info(`[ArticleImage] imagen IA (${gen.model}): ${gen.path}`);
        return {
            path: gen.path,
            publicPath: `/output/${path.basename(gen.path)}`,
            source: 'ai',
            model: gen.model,
            attempts,
            resolvedAt: now(),
        };
    } catch (err) {
        fail('ai', err);
    }

    // ── 4) Placeholder honesto — explícito, nunca silencioso ──
    const placeholderBuf = await renderPlaceholder();
    const saved = persistImage(outputDir, newId, placeholderBuf);
    attempts.push({ stage: 'placeholder', ok: true });
    console.warn(
        `[ArticleImage] sin imagen web ni IA — placeholder honesto: ${saved.path}`,
    );
    return {
        path: saved.path,
        publicPath: saved.publicPath,
        source: 'placeholder',
        attempts,
        resolvedAt: now(),
    };
}
