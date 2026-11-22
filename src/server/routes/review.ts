/**
 * review.ts — Rutas del Copiloto Editorial
 *
 * Gestiona la cola de revisión humana: listar publicaciones pendientes, aprobar,
 * rechazar, editar texto con IA y regenerar imágenes.
 *
 * Todas las rutas requieren autenticación JWT. El tenantId se extrae del token.
 */

import type { Express, Request, Response } from "express";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";

import { requireAuth } from "../middleware/auth.js";
import { auditFromRequest, AUDIT_ACTIONS } from "../services/auditService.js";
import {
  getPublicationsByStatus,
  getReviewPublicationById,
  updatePublicationStatus,
  updatePublicationContent,
  addEditHistoryEntry,
} from "../services/databaseService.js";
import { publishToChannels } from "../services/publishService.js";
import { AppError } from "../lib/errors.js";
import {
  enqueueForApproval,
  previewPublishEnqueue,
  validatePublishOptions,
  type EnqueueForApprovalResult,
  type PublishJobDeps,
  type PublishPreviewResult,
} from "../services/publishJobService.js";
import { chatCompletion } from "../services/aiSdkService.js";
import { processImage } from "../services/imageService.js";
import { loadTenantBranding } from "../services/brandingService.js";
import { generateContentVariants, regenerateVariant } from "../services/contentMultiplierService.js";
import {
  programBelongsToTenant,
  resolveEditorialPromptContext,
} from "../services/editorialPromptService.js";
import { runPublicationAgents } from "../services/agentHookService.js";
import type { PublicationAgentPatch } from "../services/agentHookService.js";
import type { AiUsageContext, EditHistoryEntry, TemplateId, FontFamilyId, ContentVariants, ReviewPublication } from "../../shared/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..", "..", "..");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Timestamp ISO para entradas de historial */
function now(): string {
  return new Date().toISOString();
}

/**
 * PG-05 — deps inyectables del circuito approve → publish jobs.
 *
 * `enqueueForApproval` decide dentro: con conexiones Zernio encola un job
 * por cuenta destino (`usedZernio:true`); sin conexiones devuelve
 * `usedZernio:false` y el flujo legacy (`publishToChannels`) corre intacto.
 * Los tests pisan la fn y/o los stores vía `publishJobDeps`.
 */
export const reviewPublishDeps: {
  enqueueForApproval?: (
    input: {
      tenantId: string;
      assetId?: string | null;
      publicationId?: string | null;
      content: string;
      mediaUrls?: string[];
      scheduledFor?: Date | null;
      /** PG-06: personas explícitas / excluidas / etiquetas del request. */
      personIds?: string[];
      excludePersonIds?: string[];
      hashtags?: string[];
      /** PG-07: publicar por canal legacy bajo demanda (modo 'zernio'). */
      forceLegacy?: boolean;
    },
    deps?: PublishJobDeps,
  ) => Promise<EnqueueForApprovalResult>;
  /** PG-06: previsualización de texto final por red (sin encolar). */
  previewPublishEnqueue?: (
    input: {
      tenantId: string;
      assetId?: string | null;
      publicationId?: string | null;
      content: string;
      personIds?: string[];
      excludePersonIds?: string[];
      hashtags?: string[];
      forceLegacy?: boolean;
    },
    deps?: PublishJobDeps,
  ) => Promise<PublishPreviewResult>;
  publishJobDeps?: PublishJobDeps;
} = {};

/**
 * F4.3 — dep inyectable del hook `pre_publish` (agentes custom del
 * tenant). Corre sobre la publicación ANTES de encolar publish jobs /
 * publishToChannels: el patch `{title, content}` se aplica al flujo y se
 * persiste con asiento en `edit_history`. Default: `runPublicationAgents`
 * real de agentHookService; los tests lo pisan con un fake.
 */
export const reviewAgentDeps: {
  runPrePublishAgents?: (args: {
    tenantId: string;
    title: string;
    content: string;
    fields?: Record<string, unknown>;
    usageCtx?: AiUsageContext;
  }) => Promise<PublicationAgentPatch>;
} = {};

/**
 * F4.3 — hook `pre_publish` compartido entre POST /:id/approve y
 * POST /api/review/batch. Corre los agentes custom del tenant sobre la
 * publicación ANTES de encolar publish jobs / publishToChannels: si el
 * patch cambia título o contenido se persiste (`updatePublicationContent`)
 * y queda asiento en `edit_history` — lo que sale a redes es el texto
 * final. `pub` se muta in-place para que el flujo de publicación vea el
 * texto corregido. Un fallo del hook nunca corta la aprobación
 * (degradación honesta — se loguea y se sigue con el texto original).
 */
async function applyPrePublishAgents(
  tenantId: string,
  pub: ReviewPublication,
  publicationId: string,
  userId: string,
): Promise<void> {
  try {
    const runPrePublish =
      reviewAgentDeps.runPrePublishAgents ??
      ((args: {
        tenantId: string;
        title: string;
        content: string;
        fields?: Record<string, unknown>;
        usageCtx?: AiUsageContext;
      }) => runPublicationAgents('pre_publish', args));
    const patch = await runPrePublish({
      tenantId,
      title: pub.title ?? '',
      content: pub.content ?? '',
      fields: {
        publicationId,
        imageUrl: pub.imageUrl,
        contentVariants: pub.contentVariants,
        quotes: pub.quotes,
        status: pub.status,
      },
      usageCtx: { tenantId, feature: 'review-agent' },
    });
    if (patch.changed) {
      pub.title = patch.title;
      pub.content = patch.content;
      await updatePublicationContent(publicationId, tenantId, {
        title: patch.title,
        content: patch.content,
      });
      await addEditHistoryEntry(publicationId, tenantId, {
        action: 'text_edit',
        prompt: `agent_hook:pre_publish (${patch.agentsApplied.join(', ')})`,
        timestamp: now(),
        by: userId,
      });
    }
  } catch (err) {
    console.warn(
      `[Review] hook pre_publish falló para ${publicationId} (la aprobación sigue):`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** AppError → su status; cualquier otra cosa → 500. */
function routePublishError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
    });
    return;
  }
  const e = err as Error;
  res.status(500).json({ error: `${fallback}: ${e.message}` });
}

/** Media publicable por Zernio: sólo URLs absolutas http(s) — los paths locales no los puede leer. */
function publicMediaUrls(imageUrl: string | null | undefined): string[] {
  return imageUrl && /^https?:\/\//.test(imageUrl) ? [imageUrl] : [];
}

// ---------------------------------------------------------------------------
// Registro de rutas
// ---------------------------------------------------------------------------

export function registerReviewRoutes(app: Express): void {

  // ────────────────────────────────────────────────────────────────────────────
  // GET /api/review — Listar publicaciones por estado
  // ────────────────────────────────────────────────────────────────────────────
  app.get("/api/review", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const status = (req.query.status as string) || "pending_review";
    const limit = parseInt(req.query.limit as string) || 50;
    const offset = parseInt(req.query.offset as string) || 0;

    const result = await getPublicationsByStatus(tenantId, status, limit, offset);
    res.json(result);
  });

  // ────────────────────────────────────────────────────────────────────────────
  // GET /api/review/:id — Detalle de una publicación para revisión
  // ────────────────────────────────────────────────────────────────────────────
  app.get("/api/review/:id", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }
    res.json(pub);
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/publish-preview — PG-06: texto final por red
  // (menciones reales + etiquetas) ANTES de aprobar. No encola nada.
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/publish-preview", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    try {
      const opts = validatePublishOptions((req.body ?? {}) as Record<string, unknown>);
      const previewFn = reviewPublishDeps.previewPublishEnqueue ?? previewPublishEnqueue;
      const preview = await previewFn(
        {
          tenantId,
          publicationId: id,
          content: pub.content ?? "",
          ...opts,
        },
        reviewPublishDeps.publishJobDeps,
      );
      res.json(preview);
    } catch (err) {
      routePublishError(res, err, "Error al generar la previsualización");
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/approve — Aprobar y publicar en todos los canales
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/approve", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    // F4.3 — hook `pre_publish` (helper compartido con batch): los
    // agentes custom del tenant corrigen la nota ANTES de encolar jobs /
    // publishToChannels.
    await applyPrePublishAgents(tenantId, pub, id, req.auth!.userId);

    // PG-07: el plan de canales del tenant decide — Zernio para lo
    // conectado/migrado (encola jobs y queda 'approved'), canal directo
    // para Meta/Twitter con camino legacy (`legacyPlatforms` →
    // publishToChannels filtrado), o ambos (mixto). `forceLegacy` en el
    // body fuerza el canal legacy en esta publicación (la única vía
    // legacy del modo 'zernio'). Sin ningún camino resuelto el publish
    // completo de siempre corre igual (tenant sin config = cero
    // regresión); en modo 'zernio' sin forceLegacy no se publica nada y
    // `skipped` informa el motivo.
    // PG-06: el body puede traer personIds/excludePersonIds/hashtags — se
    // validan y componen el texto final por red dentro del enqueue.
    let enq: EnqueueForApprovalResult;
    try {
      const opts = validatePublishOptions((req.body ?? {}) as Record<string, unknown>);
      const enqueueFn = reviewPublishDeps.enqueueForApproval ?? enqueueForApproval;
      enq = await enqueueFn(
        {
          tenantId,
          publicationId: id,
          content: pub.content ?? "",
          mediaUrls: publicMediaUrls(pub.imageUrl),
          ...opts,
        },
        reviewPublishDeps.publishJobDeps,
      );
    } catch (err) {
      const e = err as Error;
      void auditFromRequest(req, AUDIT_ACTIONS.PUBLISH_FAILED, {
        outcome: 'error',
        entityType: 'publication',
        entityId: id,
        metadata: { error: e.message },
      });
      routePublishError(res, err, 'Error al encolar la publicación');
      return;
    }

    const legacyFilter =
      enq.legacyPlatforms.length > 0 ? { legacyPlatforms: enq.legacyPlatforms } : {};
    // Tramo legacy: filtrado a las plataformas resueltas; o el publish
    // completo de siempre cuando NO hay Zernio en juego y no estamos en
    // modo 'zernio' (o el usuario lo pidió explícito con forceLegacy).
    const canPublishLegacy =
      enq.legacyPlatforms.length > 0 ||
      (!enq.usedZernio && (enq.channelMode !== 'zernio' || enq.forceLegacy));

    try {
      if (enq.usedZernio || canPublishLegacy) {
        // Tramo legacy: filtrado a las plataformas resueltas, o completo
        // cuando ninguna resolvió (comportamiento previo) — nunca en modo
        // 'zernio' sin forceLegacy.
        let publishResults = null;
        if (canPublishLegacy) {
          publishResults = await publishToChannels({
            id,
            tenantId,
            title: pub.title ?? "",
            content: pub.content ?? "",
            imagePath: pub.imagePath ?? null,
            imageUrl: pub.imageUrl ?? null,
            ...legacyFilter,
          });
        }

        // Con Zernio engaged la publicación queda 'approved' (el worker la
        // pasa a 'published' al cerrar los jobs; publishToChannels la dejó
        // 'published' y se corrige después del tramo legacy).
        if (enq.usedZernio) {
          await updatePublicationStatus(id, tenantId, 'approved');
        }

        const entry: EditHistoryEntry = {
          action: 'approved',
          timestamp: now(),
          by: req.auth!.userId,
        };
        await addEditHistoryEntry(id, tenantId, entry);

        if (enq.usedZernio) {
          void auditFromRequest(req, AUDIT_ACTIONS.PUBLICATION_APPROVED, {
            entityType: 'publication',
            entityId: id,
            metadata: {
              publishJobs: enq.jobs.length,
              targets: enq.targets.length,
              channelMode: enq.channelMode,
              legacyPlatforms: enq.legacyPlatforms,
              forceLegacy: enq.forceLegacy,
            },
          });

          res.json({
            success: true,
            publish: enq.legacyPlatforms.length > 0 ? 'mixed' : 'zernio',
            enqueued: enq.createdCount,
            deduplicated: enq.deduplicatedCount,
            targetCount: enq.targets.length,
            jobs: enq.jobs,
            channelMode: enq.channelMode,
            legacyPlatforms: enq.legacyPlatforms,
            skipped: enq.skipped,
            publishResults,
          });
          return;
        }

        void auditFromRequest(req, AUDIT_ACTIONS.PUBLISH, {
          entityType: 'publication',
          entityId: id,
          metadata: { results: publishResults },
        });
        void auditFromRequest(req, AUDIT_ACTIONS.PUBLICATION_APPROVED, {
          entityType: 'publication',
          entityId: id,
        });

        res.json({
          success: true,
          publish: 'legacy',
          publishResults,
          channelMode: enq.channelMode,
          legacyPlatforms: enq.legacyPlatforms,
          skipped: enq.skipped,
        });
        return;
      }

      // Modo 'zernio' sin camino y sin forceLegacy: la publicación queda
      // aprobada y `skipped` informa qué plataformas no tienen canal.
      await updatePublicationStatus(id, tenantId, 'approved');
      await addEditHistoryEntry(id, tenantId, {
        action: 'approved',
        timestamp: now(),
        by: req.auth!.userId,
      });
      void auditFromRequest(req, AUDIT_ACTIONS.PUBLICATION_APPROVED, {
        entityType: 'publication',
        entityId: id,
        metadata: { channelMode: enq.channelMode, skipped: enq.skipped },
      });
      res.json({
        success: true,
        publish: 'none',
        enqueued: 0,
        deduplicated: 0,
        targetCount: 0,
        jobs: [],
        channelMode: enq.channelMode,
        legacyPlatforms: enq.legacyPlatforms,
        skipped: enq.skipped,
      });
    } catch (err) {
      const e = err as Error;
      void auditFromRequest(req, AUDIT_ACTIONS.PUBLISH_FAILED, {
        outcome: 'error',
        entityType: 'publication',
        entityId: id,
        metadata: { error: e.message },
      });
      routePublishError(res, err, 'Error al publicar la publicación');
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/reject — Rechazar / descartar publicación
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/reject", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    await updatePublicationStatus(id, tenantId, 'rejected');

    const entry: EditHistoryEntry = {
      action: 'rejected',
      timestamp: now(),
      by: req.auth!.userId,
    };
    await addEditHistoryEntry(id, tenantId, entry);

    void auditFromRequest(req, AUDIT_ACTIONS.PUBLICATION_REJECTED, {
      entityType: 'publication',
      entityId: id,
    });

    res.json({ success: true });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/edit-text — Edición de texto asistida por IA
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/edit-text", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;
    const { prompt } = req.body as { prompt?: string };

    if (!prompt?.trim()) {
      res.status(400).json({ error: "Se requiere el campo 'prompt'" });
      return;
    }

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    // Llamar a la IA para regenerar texto
    let newTitle = pub.title ?? "";
    let newContent = pub.content ?? "";

    try {
      const aiPrompt = `Sos un editor periodístico. Tenés esta nota:

Título: ${pub.title ?? ""}
Contenido: ${pub.content ?? ""}

El usuario pidió: "${prompt}"

Devolvé el título y contenido modificados en formato JSON: { "title": "...", "content": "..." }`;

      const { text } = await chatCompletion({
        userPrompt: aiPrompt,
        temperature: 0.5,
        maxTokens: 1500,
        jsonMode: true,
        usageContext: { tenantId, feature: 'review-edit' },
      });

      const parsed = JSON.parse(text) as { title?: string; content?: string };
      if (parsed.title) newTitle = parsed.title;
      if (parsed.content) newContent = parsed.content;
    } catch (err) {
      const e = err as Error;
      res.status(500).json({ error: `Error al generar texto con IA: ${e.message}` });
      return;
    }

    // Actualizar en DB
    const updated = await updatePublicationContent(id, tenantId, {
      title: newTitle,
      content: newContent,
    });

    const entry: EditHistoryEntry = {
      action: 'text_edit',
      prompt,
      timestamp: now(),
      by: req.auth!.userId,
    };
    await addEditHistoryEntry(id, tenantId, entry);

    res.json({ success: true, publication: updated });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/edit-image — Regenerar imagen con nuevos parámetros de branding
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/edit-image", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;
    const { prompt, templateId, fontFamily } = req.body as {
      prompt?: string;
      templateId?: TemplateId;
      fontFamily?: FontFamilyId;
    };

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    if (!pub.imagePath) {
      res.status(400).json({ error: "La publicación no tiene imagen para regenerar" });
      return;
    }

    try {
      // Cargar branding del tenant y sobreescribir con los parámetros recibidos
      const branding = await loadTenantBranding(tenantId);
      if (templateId) branding.templateId = templateId;
      if (fontFamily) branding.fontFamily = fontFamily;

      const newImagePath = await processImage(pub.imagePath, pub.title ?? "", branding);
      const newImageUrl = `/output/${path.basename(newImagePath)}`;

      const updated = await updatePublicationContent(id, tenantId, {
        imagePath: newImagePath,
        imageUrl: newImageUrl,
      });

      const entry: EditHistoryEntry = {
        action: 'image_edit',
        prompt: prompt ?? `template: ${templateId ?? 'default'}, font: ${fontFamily ?? 'default'}`,
        timestamp: now(),
        by: req.auth!.userId,
      };
      await addEditHistoryEntry(id, tenantId, entry);

      res.json({ success: true, imageUrl: newImageUrl, publication: updated });
    } catch (err) {
      const e = err as Error;
      res.status(500).json({ error: `Error al regenerar imagen: ${e.message}` });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // GET /api/review/:id/variants — Retorna las variantes de contenido guardadas
  // ────────────────────────────────────────────────────────────────────────────
  app.get("/api/review/:id/variants", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    if (!pub.contentVariants) {
      res.status(404).json({ error: "Esta publicación no tiene variantes de contenido generadas" });
      return;
    }

    res.json({ variants: pub.contentVariants });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/regenerate-variant — Regenera una variante específica
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/regenerate-variant", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;
    const { variant, prompt: customPrompt, programId } = req.body as {
      variant?: keyof ContentVariants;
      prompt?: string;
      programId?: string;
    };

    const validVariants: Array<keyof ContentVariants> = [
      'twitterThread', 'instagramCarousel', 'linkedinPost', 'youtubeDescription', 'newsletterBlurb',
    ];

    if (!variant || !validVariants.includes(variant)) {
      res.status(400).json({
        error: `El campo 'variant' es requerido. Valores válidos: ${validVariants.join(', ')}`,
      });
      return;
    }

    if (programId !== undefined && typeof programId !== "string") {
      res.status(400).json({ error: "programId debe ser un string." });
      return;
    }

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    if (!pub.title || !pub.content) {
      res.status(400).json({ error: "La publicación no tiene título o contenido" });
      return;
    }

    try {
      // programId opcional (PC-06): si viene, debe ser del tenant.
      if (programId && !(await programBelongsToTenant(tenantId, programId.trim()))) {
        res.status(404).json({ error: "Programa no encontrado" });
        return;
      }
      const editorial = await resolveEditorialPromptContext(tenantId, programId?.trim() || null);
      const regenerated = await regenerateVariant(pub.title, pub.content, variant, customPrompt, editorial.block, {
        tenantId,
        feature: 'variant-regenerate',
      });

      // Actualizar la variante en DB manteniendo las demás intactas
      const currentVariants: ContentVariants = pub.contentVariants ?? {
        twitterThread: [],
        instagramCarousel: [],
        linkedinPost: "",
        youtubeDescription: "",
        newsletterBlurb: "",
      };
      const updatedVariants: ContentVariants = { ...currentVariants, [variant]: regenerated };

      await updatePublicationContent(id, tenantId, { contentVariants: updatedVariants });

      await addEditHistoryEntry(id, tenantId, {
        action: 'text_edit',
        prompt: `Regenerar variante "${variant}"${customPrompt ? `: ${customPrompt}` : ""}`,
        timestamp: now(),
        by: req.auth!.userId,
      });

      res.json({ success: true, variant, content: regenerated });
    } catch (err) {
      const e = err as Error;
      res.status(500).json({ error: `Error al regenerar la variante: ${e.message}` });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/:id/generate-variants — Genera variantes si no existen
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/:id/generate-variants", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const id = req.params.id;

    const pub = await getReviewPublicationById(id, tenantId);
    if (!pub) {
      res.status(404).json({ error: "Publicación no encontrada" });
      return;
    }

    if (!pub.title || !pub.content) {
      res.status(400).json({ error: "La publicación no tiene título o contenido" });
      return;
    }

    const { programId } = (req.body ?? {}) as { programId?: string };
    if (programId !== undefined && typeof programId !== "string") {
      res.status(400).json({ error: "programId debe ser un string." });
      return;
    }

    try {
      // programId opcional (PC-06): si viene, debe ser del tenant. El tono
      // pasa a ser el de la línea editorial cuando existe (antes "formal"
      // hardcodeado); sin perfil se mantiene "formal".
      if (programId && !(await programBelongsToTenant(tenantId, programId.trim()))) {
        res.status(404).json({ error: "Programa no encontrado" });
        return;
      }
      const editorial = await resolveEditorialPromptContext(tenantId, programId?.trim() || null);
      const variants = await generateContentVariants(pub.title, pub.content, editorial.tone ?? "formal", editorial, {
        tenantId,
        feature: 'variant-generate',
      });
      await updatePublicationContent(id, tenantId, { contentVariants: variants });
      res.json({ success: true, variants });
    } catch (err) {
      const e = err as Error;
      res.status(500).json({ error: `Error al generar variantes: ${e.message}` });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // POST /api/review/batch — Operaciones en lote (aprobar o rechazar múltiples)
  // ────────────────────────────────────────────────────────────────────────────
  app.post("/api/review/batch", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.auth!.tenantId;
    const { ids, action } = req.body as { ids?: string[]; action?: 'approve' | 'reject' };

    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ error: "Se requiere 'ids' como array no vacío" });
      return;
    }
    if (action !== 'approve' && action !== 'reject') {
      res.status(400).json({ error: "El campo 'action' debe ser 'approve' o 'reject'" });
      return;
    }

    let processed = 0;
    let errors = 0;

    for (const id of ids) {
      try {
        const pub = await getReviewPublicationById(id, tenantId);
        if (!pub) { errors++; continue; }

        if (action === 'approve') {
          // F4.3 — hook `pre_publish` por publicación, igual que el
          // approve individual: el patch corregido por el agente es lo que
          // se encola/publica.
          await applyPrePublishAgents(tenantId, pub, id, req.auth!.userId);

          // PG-07: mismo branch que /:id/approve — el plan de canales
          // decide Zernio (jobs, 'approved') y/o el tramo legacy
          // (publishToChannels filtrado a legacyPlatforms; completo cuando
          // ninguna resolvió — comportamiento previo). En modo 'zernio'
          // sin camino queda 'approved' sin publicar (skipped informado).
          const enqueueFn = reviewPublishDeps.enqueueForApproval ?? enqueueForApproval;
          const enq = await enqueueFn(
            {
              tenantId,
              publicationId: id,
              content: pub.content ?? "",
              mediaUrls: publicMediaUrls(pub.imageUrl),
            },
            reviewPublishDeps.publishJobDeps,
          );
          // Misma regla que el approve: el publish completo sólo corre sin
          // Zernio engaged y fuera del modo 'zernio' (o bajo demanda).
          const canPublishLegacy =
            enq.legacyPlatforms.length > 0 ||
            (!enq.usedZernio && (enq.channelMode !== 'zernio' || enq.forceLegacy));
          if (canPublishLegacy) {
            await publishToChannels({
              id,
              tenantId,
              title: pub.title ?? "",
              content: pub.content ?? "",
              imagePath: pub.imagePath ?? null,
              imageUrl: pub.imageUrl ?? null,
              ...(enq.legacyPlatforms.length > 0
                ? { legacyPlatforms: enq.legacyPlatforms }
                : {}),
            });
          }
          // 'approved' sólo cuando hay Zernio en juego (jobs en curso) o
          // no hubo canal — el publishToChannels puro ya deja 'published'.
          if (enq.usedZernio || !canPublishLegacy) {
            await updatePublicationStatus(id, tenantId, 'approved');
          }
          await addEditHistoryEntry(id, tenantId, {
            action: 'approved',
            timestamp: now(),
            by: req.auth!.userId,
          });
        } else {
          await updatePublicationStatus(id, tenantId, 'rejected');
          await addEditHistoryEntry(id, tenantId, {
            action: 'rejected',
            timestamp: now(),
            by: req.auth!.userId,
          });
        }
        processed++;
      } catch (err) {
        console.error(`[Review] Error procesando publicación ${id}:`, (err as Error).message);
        errors++;
      }
    }

    res.json({ success: true, processed, errors });
  });
}
