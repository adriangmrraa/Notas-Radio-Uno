/**
 * assets.ts — API del ledger editorial unificado (PF-10). Montado en
 * /api/assets.
 *
 *   GET /?kind&status&transmissionId → lista los assets del tenant con
 *   filtros opcionales. 200 { assets }.
 *
 *   POST /sync { transmissionId? } → recorre clips/publications del
 *   tenant y refleja cada artefacto en el ledger (idempotente por la
 *   UNIQUE tenant_id+source_table+ref_id). 200 { upserted, byKind }.
 *
 *   POST /:id/transition { to } → aplica la transición editorial
 *   canónica + write-through del status legacy a la fila fuente.
 *   200 { asset } / 400 (id o to mal formados) / 404 asset_not_found /
 *   409 invalid_transition / 422 invalid_state.
 *
 *   POST /:id/edit-text { instruction } → propone un texto editado por IA
 *   (note/post). 200 { proposal, provider } / 503 sin proveedor. El
 *   proposal NO se persiste: lo muestra la UI y se aplica con apply-text.
 *
 *   POST /:id/apply-text { text } → persiste la edición: merge en
 *   `assets.payload` (content para note, copy para post) + write-through
 *   a `publications.content`. 200 { asset } / 404 / 422.
 *
 *   POST /:id/regenerate { instruction? } → flyer: regenera la imagen con
 *   el modelo configurado y guarda `payload.flyerPath`; clip: encola el
 *   REPROCESO del clip (kind 'reframe' — ver comentario inline).
 *   202 / 400 / 404 / 422.
 *
 *   POST /upload-image (multipart 'file') → persiste el binario en
 *   output/ y lo registra como asset `kind='image'` draft (F3.3). El
 *   ref_id es uuidv5 del contenido — mismo archivo, misma fila
 *   (idempotente). 201 { asset } / 400 sin archivo o no-imagen.
 *
 *   POST /:id/regenerate-image → note: corre `resolveImageSource` con el
 *   contexto de la publicación (pre-valida que exista ANTES de gastar
 *   provider/archivos) y escribe `image_path`/`image_url` en la fila
 *   fuente + entrada `image_edit` en su historial;
 *   image: re-resuelve SALTANDO la etapa 'asset' (`skipStages`) —
 *   regenerar produce imagen nueva, no re-elige aprobados (self=no-op,
 *   otro=swap de choose-image) — y mergea el nuevo
 *   `imagePath`/`publicPath`/`imageSource` en su payload (si cuelga de
 *   una publicación también hace write-through + historial).
 *   202 / 400 / 404 / 422.
 *
 *   POST /:id/choose-image { publicationId } → asigna un asset
 *   `kind='image'` como imagen de una publicación del tenant
 *   (write-through de `image_path`/`image_url`). 200 { publication } /
 *   400 / 404 / 422.
 *
 * Aislamiento: el tenant sale SIEMPRE de `req.auth!.tenantId` — un asset
 * ajeno ⇒ 404 (no se distingue "no existe" de "es de otro").
 *
 * Deps inyectables (`assetsRouteDeps`): el `AssetStore` — los tests lo
 * pisan con el store en memoria; el router se monta en una app express
 * efímera sin tocar Neon.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';

import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import {
    isAssetKind,
    isAssetState,
    listAssetsPage,
    syncAssets,
    transitionAsset,
    createDrizzleAssetStore,
    type AssetServiceDeps,
} from '../services/assetsService.js';
import { getAvailableProviders } from '../services/aiProviders.js';
import { generateTextWithFallback } from '../services/aiSdkService.js';
import { clipRenderQueueService, type ClipRenderJob } from '../services/clipRenderQueueService.js';
import { generateImage, type GenerateImageResult } from '../services/imageModelService.js';
import { getClipById } from '../services/clipService.js';
import {
    addEditHistoryEntry,
    getReviewPublicationById,
    updatePublicationContent,
} from '../services/databaseService.js';
import type { EditHistoryEntry } from '../../shared/types.js';
import {
    imageAssetRefId,
    resolveImageSource,
    type ResolveImageSourceInput,
    type ResolvedImageSource,
} from '../services/imageSourceResolver.js';
import {
    imagePathFromPayload,
    persistImage,
    sniffImageExt,
} from '../services/articleImageService.js';
import { signedMediaUrl } from '../services/mediaSigner.js';
import fs from 'node:fs';

export const assetsRouter = Router();

/** Mismo contrato que notesRouteDeps/publicationsRouteDeps. */
export const assetsRouteDeps: AssetServiceDeps = {};

/** Injectable AI/queue boundaries: route tests never call external providers. */
export const assetsAiRouteDeps: {
    proposeText?: (input: { tenantId: string; sourceText: string; instruction: string }) => Promise<{ text: string; provider: string }>;
    /**
     * REPROCESO del clip, no "regeneración por prompt": encola el job que el
     * worker despacha como re-encuadre (kind 'reframe', ver /:id/regenerate).
     */
    enqueueClipReprocess?: (input: { tenantId: string; clipId: string; assetId: string }) => Promise<ClipRenderJob>;
    regenerateImage?: (input: { tenantId: string; prompt: string }) => Promise<GenerateImageResult>;
    getClip?: (clipId: string, tenantId: string) => Promise<unknown | null>;
    /** Write-through de la edición aplicada a la fila fuente (`publications`). */
    updatePublicationContent?: (
        id: string,
        tenantId: string,
        updates: { content?: string; imagePath?: string; imageUrl?: string },
    ) => Promise<unknown | null>;
    /**
     * F3.3: cadena de resolución de imagen — default `resolveImageSource`
     * (person→asset→web→ai→placeholder). Los tests inyectan un fake sin
     * red ni DB.
     */
    resolveImage?: (
        input: ResolveImageSourceInput,
    ) => Promise<ResolvedImageSource>;
    /** F3.3: directorio donde el upload persiste la imagen (tests: tmpdir). */
    uploadOutputDir?: string;
    /** F3.3: generador de ids del nombre de archivo (tests deterministas). */
    uploadNewId?: () => string;
    /**
     * F3.3: get de publicación — pre-valida que la fila fuente exista
     * ANTES de correr la cadena de resolución (provider + archivos).
     */
    getPublication?: (id: string, tenantId: string) => Promise<unknown | null>;
    /** F3.3: append al historial de edición de la publicación (image swap). */
    addEditHistory?: (
        id: string,
        tenantId: string,
        entry: EditHistoryEntry,
    ) => Promise<unknown | null>;
} = {};

// ------------------------------------------------------------------
// F3.3 — multer del upload de imágenes al ledger.
//
// Mismo patrón que persons.ts: memoryStorage (una imagen editorial no es
// un video — entra en RAM sin problema) + límite propio + error mapeado
// a 400 legible. El tamaño tope es el mismo que acepta el pipeline desde
// la web (`MAX_IMAGE_BYTES` de articleImageService: 12MB). La extensión
// REAL la decide `sniffImageExt` (magic bytes) — el mimetype declarado
// sólo filtra obvios; un `.exe` renombrado `.png` cae en el sniff.
// ------------------------------------------------------------------
const UPLOAD_IMAGE_MAX_BYTES = 12 * 1024 * 1024;

const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: UPLOAD_IMAGE_MAX_BYTES },
    fileFilter: (_req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Solo se aceptan archivos de imagen'));
        }
    },
});

/** Multer single('file') con el error ya mapeado a 400 (patrón persons.ts). */
function imageUploadSingle(req: Request, res: Response, next: () => void): void {
    imageUpload.single('file')(req, res, (err: unknown) => {
        if (err) {
            const message =
                err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
                    ? 'La imagen supera el máximo de 12MB'
                    : err instanceof Error
                      ? err.message
                      : 'Archivo inválido';
            res.status(400).json({ error: message });
            return;
        }
        next();
    });
}

const DEFAULT_UPLOAD_OUTPUT_DIR = path.resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'output',
);

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const handleError = (res: Response, error: unknown, fallback: string): void => {
    if (error instanceof AppError) {
        res.status(error.statusCode).json({
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
        });
        return;
    }
    console.error(`[Assets] ${fallback}:`, error);
    res.status(500).json({ error: fallback });
};

// ------------------------------------------------------------------
// GET /api/assets — lista del ledger con filtros opcionales.
// ------------------------------------------------------------------
assetsRouter.get(
    '/',
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;
            const q = req.query as Record<string, unknown>;

            let kind: string | undefined;
            if (q.kind !== undefined) {
                if (typeof q.kind !== 'string' || !isAssetKind(q.kind)) {
                    res.status(400).json({
                        error: "kind inválido ('clip'|'note'|'flyer'|'post'|'image')",
                    });
                    return;
                }
                kind = q.kind;
            }

            let status: string | undefined;
            if (q.status !== undefined) {
                if (typeof q.status !== 'string' || !isAssetState(q.status)) {
                    res.status(400).json({
                        error: 'status inválido (draft|pending_review|approved|published|archived)',
                    });
                    return;
                }
                status = q.status;
            }

            let transmissionId: string | undefined;
            if (q.transmissionId !== undefined) {
                if (
                    typeof q.transmissionId !== 'string' ||
                    !UUID_RE.test(q.transmissionId)
                ) {
                    res.status(400).json({
                        error: 'transmissionId inválido (uuid)',
                    });
                    return;
                }
                transmissionId = q.transmissionId;
            }

            let programId: string | undefined;
            if (q.programId !== undefined) {
                if (typeof q.programId !== 'string' || !UUID_RE.test(q.programId)) {
                    res.status(400).json({ error: 'programId invalido (uuid)' });
                    return;
                }
                programId = q.programId;
            }

            const page = q.page === undefined ? 1 : Number(q.page);
            const pageSize = q.pageSize === undefined ? 50 : Number(q.pageSize);
            if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
                res.status(400).json({ error: 'page y pageSize invalidos' });
                return;
            }

            const result = await listAssetsPage(
                { tenantId, kind, status, transmissionId, programId, page, pageSize },
                assetsRouteDeps,
            );
            res.status(200).json(result);
        } catch (error) {
            handleError(res, error, 'Error al listar los assets');
        }
    },
);

// ------------------------------------------------------------------
// POST /api/assets/sync — puebla/actualiza el ledger desde las fuentes.
// ------------------------------------------------------------------
assetsRouter.post(
    '/sync',
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;
            const body = (req.body ?? {}) as Record<string, unknown>;

            let transmissionId: string | undefined;
            if (
                body.transmissionId !== undefined &&
                body.transmissionId !== null &&
                body.transmissionId !== ''
            ) {
                if (
                    typeof body.transmissionId !== 'string' ||
                    !UUID_RE.test(body.transmissionId)
                ) {
                    res.status(400).json({
                        error: 'transmissionId inválido (uuid)',
                    });
                    return;
                }
                transmissionId = body.transmissionId;
            }

            const result = await syncAssets(
                { tenantId, transmissionId },
                assetsRouteDeps,
            );
            res.status(200).json(result);
        } catch (error) {
            handleError(res, error, 'Error al sincronizar los assets');
        }
    },
);

// ------------------------------------------------------------------
// POST /api/assets/:id/transition — transición editorial + write-through.
// ------------------------------------------------------------------
assetsRouter.post(
    '/:id/transition',
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;

            if (!UUID_RE.test(req.params.id)) {
                res.status(400).json({ error: 'id inválido (uuid)' });
                return;
            }

            const body = (req.body ?? {}) as Record<string, unknown>;
            if (typeof body.to !== 'string' || body.to.trim() === '') {
                res.status(400).json({
                    error: 'to es obligatorio (string)',
                });
                return;
            }

            const asset = await transitionAsset(
                {
                    tenantId,
                    assetId: req.params.id,
                    to: body.to.trim(),
                },
                assetsRouteDeps,
            );
            res.status(200).json({ asset });
        } catch (error) {
            handleError(res, error, 'Error al transicionar el asset');
        }
    },
);

// ------------------------------------------------------------------
// PG-02: AI-assisted editorial actions. Both actions resolve the ledger
// row through the authenticated tenant before invoking any provider/queue.
// ------------------------------------------------------------------
assetsRouter.post('/:id/edit-text', requireAuth, async (req: Request, res: Response) => {
    try {
        const tenantId = req.auth!.tenantId;
        if (!UUID_RE.test(req.params.id)) {
            res.status(400).json({ error: 'id invalido (uuid)' });
            return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (typeof body.instruction !== 'string' || body.instruction.trim().length === 0) {
            res.status(400).json({ error: 'instruction es obligatoria' });
            return;
        }
        const asset = await (assetsRouteDeps.store ?? createDrizzleAssetStore()).getAsset(req.params.id, tenantId);
        if (!asset) {
            res.status(404).json({ error: 'Asset no encontrado', code: 'asset_not_found' });
            return;
        }
        if (asset.kind !== 'note' && asset.kind !== 'post') {
            res.status(422).json({ error: 'Este tipo de asset no admite edicion de texto', code: 'text_edit_unsupported' });
            return;
        }
        const sourceText = typeof asset.payload.content === 'string'
            ? asset.payload.content
            : typeof asset.payload.copy === 'string' ? asset.payload.copy : asset.title ?? '';
        if (!sourceText) {
            res.status(422).json({ error: 'El asset no tiene texto editable', code: 'missing_source_text' });
            return;
        }
        const propose = assetsAiRouteDeps.proposeText ?? (async (input: { tenantId: string; sourceText: string; instruction: string }) => {
            if (getAvailableProviders().length === 0) {
                throw new AppError('No hay proveedor de IA configurado para editar texto', 503, 'no_provider_configured');
            }
            return generateTextWithFallback({
                system: 'Eres un editor editorial. Devuelve solo el texto editado, sin inventar hechos.',
                prompt: `Texto original:\n${input.sourceText}\n\nInstruccion editorial:\n${input.instruction}`,
                usageContext: { tenantId: input.tenantId, feature: 'asset-edit' },
            });
        });
        const result = await propose({ tenantId, sourceText, instruction: body.instruction.trim() });
        res.status(200).json({ proposal: result.text, provider: result.provider });
    } catch (error) {
        handleError(res, error, 'Error al editar el texto del asset');
    }
});

// ------------------------------------------------------------------
// POST /:id/apply-text — aplica el texto (propuesto por IA y/o revisado
// por el usuario) al asset y a su fila fuente. La edición es real, no
// una propuesta descartable: merge en payload + write-through.
// ------------------------------------------------------------------
assetsRouter.post('/:id/apply-text', requireAuth, async (req: Request, res: Response) => {
    try {
        const tenantId = req.auth!.tenantId;
        if (!UUID_RE.test(req.params.id)) {
            res.status(400).json({ error: 'id invalido (uuid)' });
            return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
            res.status(400).json({ error: 'text es obligatorio' });
            return;
        }
        const store = assetsRouteDeps.store ?? createDrizzleAssetStore();
        const asset = await store.getAsset(req.params.id, tenantId);
        if (!asset) {
            res.status(404).json({ error: 'Asset no encontrado', code: 'asset_not_found' });
            return;
        }
        // Sólo note/post anclados a publications tienen write-through.
        if ((asset.kind !== 'note' && asset.kind !== 'post') || asset.sourceTable !== 'publications') {
            res.status(422).json({ error: 'Este tipo de asset no admite edicion de texto', code: 'text_edit_unsupported' });
            return;
        }
        const text = body.text.trim();
        // Write-through PRIMERO: `publications` es la fuente de verdad del
        // contenido. Si ref_id no casa con una publicación DEL MISMO tenant
        // no se toca el ledger — fail honesto, nada queda a medias (el
        // próximo sync igual refrescaría payload desde la fuente).
        const updatePub = assetsAiRouteDeps.updatePublicationContent ?? updatePublicationContent;
        const publication = await updatePub(asset.refId, tenantId, { content: text });
        if (!publication) {
            res.status(404).json({ error: 'Publicacion asociada no encontrada', code: 'publication_not_found' });
            return;
        }
        const payloadKey = asset.kind === 'post' ? 'copy' : 'content';
        const updated = await store.updateAssetPayload(asset.id, tenantId, { [payloadKey]: text });
        if (!updated) {
            // Carrera: existía en el getAsset y ya no — se reporta como 404.
            res.status(404).json({ error: 'Asset no encontrado', code: 'asset_not_found' });
            return;
        }
        res.status(200).json({ asset: updated });
    } catch (error) {
        handleError(res, error, 'Error al aplicar la edicion del asset');
    }
});

assetsRouter.post('/:id/regenerate', requireAuth, async (req: Request, res: Response) => {
    try {
        const tenantId = req.auth!.tenantId;
        if (!UUID_RE.test(req.params.id)) {
            res.status(400).json({ error: 'id invalido (uuid)' });
            return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        // `instruction` sólo la consume el path de flyer (es el prompt real
        // del modelo de imagen). El path de clip NO usa instrucciones: el
        // worker re-encuadra el clip existente, no regenera por prompt.
        const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
        const store = assetsRouteDeps.store ?? createDrizzleAssetStore();
        const asset = await store.getAsset(req.params.id, tenantId);
        if (!asset) {
            res.status(404).json({ error: 'Asset no encontrado', code: 'asset_not_found' });
            return;
        }
        if (asset.kind === 'clip' && asset.sourceTable === 'clips') {
            const clip = await (assetsAiRouteDeps.getClip ?? getClipById)(asset.refId, tenantId);
            if (!clip) {
                // Do not enqueue a ledger reference unless its source clip is
                // still accessible in the same tenant.
                res.status(404).json({ error: 'Clip asociado no encontrado', code: 'clip_not_found' });
                return;
            }
            // kind 'reframe': es la única operación REAL del worker sobre un
            // clip existente (`reframeClip` — detector de caras + layout
            // 9:16). NO existe regeneración dirigida por prompt: el payload
            // no lleva texto porque el worker no lo consumiría.
            const enqueue = assetsAiRouteDeps.enqueueClipReprocess ?? ((input: { tenantId: string; clipId: string; assetId: string }) =>
                clipRenderQueueService.enqueue({ tenantId: input.tenantId, clipId: input.clipId, kind: 'reframe', payload: { clipId: input.clipId, assetId: input.assetId } }));
            const job = await enqueue({ tenantId, clipId: asset.refId, assetId: asset.id });
            res.status(202).json({ jobId: job.id, status: job.status, kind: 'reframe' });
            return;
        }
        if (asset.kind === 'flyer') {
            if (!instruction) {
                res.status(400).json({ error: 'instruction es obligatoria para regenerar una imagen' });
                return;
            }
            const regenerate = assetsAiRouteDeps.regenerateImage ?? ((input: { tenantId: string; prompt: string }) => generateImage(input));
            const result = await regenerate({ tenantId, prompt: instruction });
            // El servicio escribe el archivo real; el ledger tiene que
            // referenciarlo o la imagen queda huérfana del asset.
            const updated = await store.updateAssetPayload(asset.id, tenantId, { flyerPath: result.path });
            if (!updated) {
                throw new AppError('Asset no encontrado', 404, 'asset_not_found');
            }
            // The image service writes the real result; do not fabricate a public URL.
            res.status(202).json({ status: 'generated', path: result.path, model: result.model });
            return;
        }
        res.status(422).json({ error: 'Este tipo de asset no admite regeneracion', code: 'regeneration_unsupported' });
    } catch (error) {
        handleError(res, error, 'Error al solicitar regeneracion del asset');
    }
});

// ------------------------------------------------------------------
// POST /api/assets/upload-image — F3.3: sube una imagen editorial al
// ledger. El binario se valida como raster real (magic bytes), se
// persiste en output/ y se registra como `kind='image'` en 'draft' —
// igual que las imágenes que produce el resolver, una imagen nueva sólo
// entra al pool de fuentes cuando un humano la aprueba (la cadena F3.1
// consume únicamente 'approved'). ref_id = uuidv5(sha256(bytes)) —
// subir el mismo archivo dos veces actualiza la MISMA fila (idempotente).
// ------------------------------------------------------------------
assetsRouter.post(
    '/upload-image',
    requireAuth,
    (req: Request, res: Response, next: () => void) =>
        imageUploadSingle(req, res, next),
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;
            const file = req.file;
            if (!file || file.buffer.length === 0) {
                res.status(400).json({ error: 'Se requiere el archivo (campo "file")' });
                return;
            }
            // Los bytes son la verdad — el mimetype declarado no basta.
            if (sniffImageExt(file.buffer) === null) {
                res.status(400).json({ error: 'El archivo no es una imagen reconocida' });
                return;
            }

            const outputDir =
                assetsAiRouteDeps.uploadOutputDir ?? DEFAULT_UPLOAD_OUTPUT_DIR;
            const newId = assetsAiRouteDeps.uploadNewId ?? uuidv4;
            const saved = persistImage(outputDir, newId, file.buffer);

            const body = (req.body ?? {}) as Record<string, unknown>;
            const title =
                typeof body.title === 'string' && body.title.trim()
                    ? body.title.trim()
                    : (file.originalname ?? null);

            const store = assetsRouteDeps.store ?? createDrizzleAssetStore();
            const asset = await store.upsertAsset({
                tenantId,
                kind: 'image',
                sourceTable: 'assets',
                refId: imageAssetRefId(file.buffer),
                title,
                status: 'draft',
                payload: {
                    imagePath: saved.path,
                    publicPath: saved.publicPath,
                    imageSource: 'upload',
                },
            });
            res.status(201).json({ asset });
        } catch (error) {
            handleError(res, error, 'Error al subir la imagen');
        }
    },
);

// ------------------------------------------------------------------
// POST /api/assets/:id/regenerate-image — F3.3: corre la cadena
// `resolveImageSource` (sin lógica nueva — se consume tal cual):
//
//   - note (source_table='publications'): PRE-VALIDA que la publicación
//     exista antes de gastar provider/archivos; resuelve con su contexto
//     (refId → publicationId, payload.content, title) y escribe
//     `image_path`/`image_url` en la fila fuente + entrada `image_edit`
//     en su historial — el picker de ReviewPage la ve al instante. El
//     resolver además registra/upsertea el asset kind='image' derivado.
//   - image: re-resuelve con su propio contexto (transmissionId,
//     publicationId del payload si lo tiene) SALTANDO la etapa 'asset'
//     (`skipStages`) — regenerar produce una imagen NUEVA: re-elegirse a
//     sí mismo sería un no-op silencioso y re-elegir otro aprobado es un
//     swap, que es trabajo de choose-image. Mergea
//     `imagePath`/`publicPath`/`imageSource` en payload; si cuelga de una
//     publicación también hace write-through + historial. La imagen
//     producida se registra como su propia fila del ledger (F3.1) —
//     puede aparecer una fila extra en la bandeja, es la traza.
// ------------------------------------------------------------------
assetsRouter.post(
    '/:id/regenerate-image',
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;
            if (!UUID_RE.test(req.params.id)) {
                res.status(400).json({ error: 'id invalido (uuid)' });
                return;
            }
            const store = assetsRouteDeps.store ?? createDrizzleAssetStore();
            const asset = await store.getAsset(req.params.id, tenantId);
            if (!asset) {
                res.status(404).json({ error: 'Asset no encontrado', code: 'asset_not_found' });
                return;
            }

            const isNote =
                asset.kind === 'note' && asset.sourceTable === 'publications';
            if (!isNote && asset.kind !== 'image') {
                res.status(422).json({
                    error: 'Este tipo de asset no admite regeneracion de imagen',
                    code: 'regeneration_unsupported',
                });
                return;
            }

            const payloadPublicationId =
                typeof asset.payload.publicationId === 'string' &&
                UUID_RE.test(asset.payload.publicationId)
                    ? asset.payload.publicationId
                    : null;

            // Pre-validación: la nota apunta a una publicación viva ANTES
            // de correr la cadena (web/IA gastan provider y escriben
            // archivos que quedarían huérfanos si la fila no existe).
            const getPub =
                assetsAiRouteDeps.getPublication ?? getReviewPublicationById;
            if (isNote) {
                const existing = await getPub(asset.refId, tenantId);
                if (!existing) {
                    res.status(404).json({
                        error: 'Publicacion asociada no encontrada',
                        code: 'publication_not_found',
                    });
                    return;
                }
            }

            const input: ResolveImageSourceInput = {
                tenantId,
                transmissionId: asset.transmissionId,
                title: asset.title ?? '',
                content:
                    typeof asset.payload.content === 'string'
                        ? asset.payload.content
                        : '',
                publicationId: isNote ? asset.refId : payloadPublicationId,
                // Self-regeneration: la etapa 'asset' sólo RE-ELIGE
                // aprobados existentes — elegirse a sí mismo es un no-op
                // silencioso y elegir otro es un swap (trabajo de
                // choose-image). Regenerar = producir imagen nueva.
                ...(asset.kind === 'image'
                    ? { skipStages: ['asset' as const] }
                    : {}),
            };
            const resolveImage =
                assetsAiRouteDeps.resolveImage ?? resolveImageSource;
            const result = await resolveImage(input);

            const updatePub =
                assetsAiRouteDeps.updatePublicationContent ??
                updatePublicationContent;
            const addHistory =
                assetsAiRouteDeps.addEditHistory ?? addEditHistoryEntry;
            if (isNote) {
                // El write-through NO filtra por status de la publicación:
                // el swap de imagen es intencional post-review — la imagen
                // no es contenido editorial nuevo, es presentación de la
                // nota ya revisada (approved/published/rejected igual).
                const publication = await updatePub(asset.refId, tenantId, {
                    imagePath: result.path,
                    imageUrl: result.publicPath,
                });
                if (!publication) {
                    res.status(404).json({
                        error: 'Publicacion asociada no encontrada',
                        code: 'publication_not_found',
                    });
                    return;
                }
                await addHistory(asset.refId, tenantId, {
                    action: 'image_edit',
                    prompt: `Imagen regenerada por cadena de fuentes (${result.source})`,
                    timestamp: new Date().toISOString(),
                    by: req.auth!.userId,
                });
                res.status(202).json({
                    status: 'resolved',
                    source: result.source,
                    path: result.path,
                    publicPath: result.publicPath,
                    assetLedgerId: result.assetLedgerId,
                });
                return;
            }

            // kind='image': merge del archivo nuevo en el payload del asset.
            const patch: Record<string, unknown> = {
                imagePath: result.path,
                publicPath: result.publicPath,
                imageSource: result.source,
            };
            if (result.sourceUrl) patch.sourceUrl = result.sourceUrl;
            if (result.model) patch.model = result.model;
            const updated = await store.updateAssetPayload(
                asset.id,
                tenantId,
                patch,
            );
            if (!updated) {
                throw new AppError('Asset no encontrado', 404, 'asset_not_found');
            }
            // Si el asset cuelga de una publicación, la imagen nueva se
            // escribe también en la fila fuente — la nota la muestra.
            // Mismo criterio que la nota: sin gate de status — el swap de
            // imagen es presentación post-review, no contenido nuevo.
            if (payloadPublicationId) {
                const publication = await updatePub(payloadPublicationId, tenantId, {
                    imagePath: result.path,
                    imageUrl: result.publicPath,
                });
                if (publication) {
                    await addHistory(payloadPublicationId, tenantId, {
                        action: 'image_edit',
                        prompt: `Imagen regenerada por cadena de fuentes (${result.source})`,
                        timestamp: new Date().toISOString(),
                        by: req.auth!.userId,
                    });
                }
            }
            res.status(202).json({
                status: 'resolved',
                source: result.source,
                path: result.path,
                publicPath: result.publicPath,
                asset: updated,
                assetLedgerId: result.assetLedgerId,
            });
        } catch (error) {
            handleError(res, error, 'Error al regenerar la imagen del asset');
        }
    },
);

// ------------------------------------------------------------------
// POST /api/assets/:id/choose-image — F3.3: asigna un asset `kind='image'`
// APROBADO como imagen de una publicación. La UI lista los aprobados
// (`GET /?kind=image&status=approved`) y elige uno; acá se revalida el
// estado (elegir un draft saltaría el review), que el asset exponga una
// imagen usable (`imagePathFromPayload` — existe el archivo y firma como
// raster) y se hace write-through a `publications.image_path`/`image_url`,
// que es lo que consume ReviewPage y los publishers.
// ------------------------------------------------------------------
assetsRouter.post(
    '/:id/choose-image',
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;
            if (!UUID_RE.test(req.params.id)) {
                res.status(400).json({ error: 'id invalido (uuid)' });
                return;
            }
            const body = (req.body ?? {}) as Record<string, unknown>;
            if (
                typeof body.publicationId !== 'string' ||
                !UUID_RE.test(body.publicationId)
            ) {
                res.status(400).json({ error: 'publicationId es obligatorio (uuid)' });
                return;
            }

            const store = assetsRouteDeps.store ?? createDrizzleAssetStore();
            const asset = await store.getAsset(req.params.id, tenantId);
            if (!asset) {
                res.status(404).json({ error: 'Asset no encontrado', code: 'asset_not_found' });
                return;
            }
            if (asset.kind !== 'image') {
                res.status(422).json({
                    error: 'El asset no es una imagen',
                    code: 'not_an_image',
                });
                return;
            }
            // El contrato F3.1 sólo habilita al pool lo que un humano
            // aprobó — elegir un draft saltaría el review.
            if (asset.status !== 'approved') {
                res.status(422).json({
                    error: 'La imagen debe estar aprobada para elegirse',
                    code: 'image_not_approved',
                });
                return;
            }
            const imagePath = imagePathFromPayload(asset.payload);
            if (!imagePath) {
                res.status(422).json({
                    error: 'El asset no expone una imagen usable',
                    code: 'image_not_usable',
                });
                return;
            }
            const publicPath =
                typeof asset.payload.publicPath === 'string' &&
                asset.payload.publicPath.trim()
                    ? asset.payload.publicPath
                    : `/output/${path.basename(imagePath)}`;

            const updatePub =
                assetsAiRouteDeps.updatePublicationContent ??
                updatePublicationContent;
            // El swap de imagen NO filtra por status de la publicación:
            // es intencional post-review — la imagen no es contenido
            // editorial nuevo (el texto ya pasó revisión), es
            // presentación; aplica aunque esté approved/published/rejected.
            const publication = await updatePub(body.publicationId, tenantId, {
                imagePath,
                imageUrl: publicPath,
            });
            if (!publication) {
                res.status(404).json({
                    error: 'Publicacion no encontrada',
                    code: 'publication_not_found',
                });
                return;
            }
            const addHistory =
                assetsAiRouteDeps.addEditHistory ?? addEditHistoryEntry;
            await addHistory(body.publicationId, tenantId, {
                action: 'image_edit',
                prompt: `Imagen elegida del ledger: ${asset.title ?? asset.id}`,
                timestamp: new Date().toISOString(),
                by: req.auth!.userId,
            });
            res.status(200).json({ publication });
        } catch (error) {
            handleError(res, error, 'Error al asignar la imagen');
        }
    },
);

// ---------------------------------------------------------------------------
// Gurnard reconcile — proxy de media privada (D13).
// GET /api/assets/:id/media?kind=video|image|thumbnail|audio|subtitles
//   → 302 a URL firmada del engine (MEDIA_ENGINE_URL set), o serve local
//   (dev/monolito: MEDIA_ROOT, luego PROJECT_ROOT como fallback legacy).
// Las rutas de media viven en `assets.payload` (kind-specific jsonb).
// ---------------------------------------------------------------------------

const GURNARD_PROJECT_ROOT = path.resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
);
const GURNARD_MEDIA_ROOT = path.resolve(process.env.MEDIA_ROOT || '/data/media');
const GURNARD_MEDIA_ENGINE_URL = process.env.MEDIA_ENGINE_URL || '';

const KIND_TO_PAYLOAD_KEY: Record<string, string> = {
    video: 'videoPath',
    image: 'imagePath',
    thumbnail: 'thumbnailPath',
    audio: 'audioPath',
    subtitles: 'subtitlesPath',
};

function toRelativeMediaPath(ref: string): string {
    if (path.isAbsolute(ref)) {
        const rel = path.relative(GURNARD_MEDIA_ROOT, ref);
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
        return ref.replace(/^[\\/]+/, '');
    }
    return ref.replace(/^[\\/]+/, '');
}

function resolveLocalMediaCandidates(ref: string): string[] {
    const candidates: string[] = [];
    if (path.isAbsolute(ref)) candidates.push(ref);
    candidates.push(path.resolve(GURNARD_MEDIA_ROOT, ref));
    candidates.push(path.resolve(GURNARD_PROJECT_ROOT, ref));
    return candidates;
}

assetsRouter.get('/:id/media', requireAuth, async (req: Request, res: Response) => {
    try {
        const tenantId = req.auth!.tenantId;
        const assetId = String(req.params.id);
        const kind = String(req.query.kind ?? 'video');
        const refKey = KIND_TO_PAYLOAD_KEY[kind];
        if (!refKey) {
            res.status(400).json({ error: `kind inválido — usar: ${Object.keys(KIND_TO_PAYLOAD_KEY).join('|')}` });
            return;
        }

        const store = assetsRouteDeps.store ?? createDrizzleAssetStore();
        const asset = await store.getAsset(assetId, tenantId);
        if (!asset) {
            res.status(404).json({ error: 'Asset no encontrado' });
            return;
        }

        const payload = (asset.payload ?? {}) as Record<string, unknown>;
        const ref = payload[refKey];
        if (typeof ref !== 'string' || !ref) {
            res.status(404).json({ error: `El asset no tiene media '${kind}'` });
            return;
        }

        // URL externa (p.ej. CDN) → redirect directo
        if (/^https?:\/\//i.test(ref)) {
            res.redirect(ref);
            return;
        }

        // Engine configurado → redirect a URL firmada de corta vida
        if (GURNARD_MEDIA_ENGINE_URL) {
            const relPath = toRelativeMediaPath(ref);
            res.redirect(signedMediaUrl(GURNARD_MEDIA_ENGINE_URL, relPath));
            return;
        }

        // Fallback local (dev/monolito)
        const filePath = resolveLocalMediaCandidates(ref).find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
        if (!filePath) {
            res.status(404).json({ error: 'Media no disponible en este servidor' });
            return;
        }
        res.sendFile(filePath);
    } catch (err) {
        console.error('[Assets] media proxy error:', err);
        res.status(500).json({ error: 'Error al servir media' });
    }
});
