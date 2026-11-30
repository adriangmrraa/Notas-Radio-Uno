/**
 * notes.ts — API de notas por rubro (PF-06). Montado en /api/transmissions
 * (mismo mount que transmissionsRouter: los paths son disjuntos).
 *
 *   POST /:id/notes → genera una nota del rubro pedido desde los
 *   segmentos + citas atribuidas de la transmisión y la persiste en
 *   `publications` (source='pipeline', status='pending_review').
 *   Body: { format: 'flash'|'corta'|'completa'|'cronica', programId?,
 *           tone?, structure?, variants? } — F2.2: presets
 *   legacy opcionales del canal (TONE_PROMPTS/STRUCTURE_PROMPTS), guías
 *   adicionales del rubro. F2.4: el multiplicador de variantes
 *   multiplataforma corre por defecto sobre la nota persistida
 *   (variants:false lo omite; editorial.activeFormats filtra las redes).
 *   201 { publication, segmentsUsed, quotesUsed, variants,
 *         variantsError, generatedAt }.
 *
 *   Es el endpoint ÚNICO de generación de nota: vale igual para una
 *   transmisión live, un VOD subido, una manual o un artículo (source
 *   'article' de F2.1) — el `transmissionId` del path decide; el service
 *   no distingue fuentes.
 *
 * Aislamiento: el tenant sale SIEMPRE de `req.auth!.tenantId` — una
 * transmisión o programa ajeno ⇒ 404 (no se distingue "no existe" de
 * "es de otro").
 *
 * Status map (los AppError del servicio pasan con su code):
 *   400 body mal formado (format no string/vacío, programId no UUID)
 *   404 transmission_not_found | invalid_program
 *   422 invalid_format | no_content
 *   502 invalid_model_response (el modelo devolvió basura)
 *
 * Deps inyectables (`notesRouteDeps`): el store, `generate`, la
 * resolución editorial y el listado de citas — los tests los pisan con
 * store en memoria y generate fake; el router se monta en una app
 * express efímera sin tocar Neon ni el provider real.
 */
import { Router, type Request, type Response } from 'express';

import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import {
    generateNote,
    RUBRO_TEMPLATES,
    type GenerateNoteDeps,
    type NoteRubro,
} from '../services/noteFactoryService.js';

export const notesRouter = Router();

/** Mismo contrato que liveRouteDeps/transmissionsRouteDeps. */
export const notesRouteDeps: GenerateNoteDeps = {};

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ------------------------------------------------------------------
// POST /api/transmissions/:id/notes — nota por rubro con citas atribuidas.
// ------------------------------------------------------------------
notesRouter.post(
    '/:id/notes',
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const tenantId = req.auth!.tenantId;
            const body = (req.body ?? {}) as Record<string, unknown>;

            const format = body.format;
            if (typeof format !== 'string' || format.trim() === '') {
                res.status(400).json({
                    error: 'format es obligatorio (string)',
                });
                return;
            }
            const rubro = format.trim();
            // Object.hasOwn, no `in`: 'constructor'/'toString' heredan del
            // prototipo — con `in` pasarían la validación y romperían el
            // lookup de RUBRO_TEMPLATES más abajo.
            if (!Object.hasOwn(RUBRO_TEMPLATES, rubro)) {
                res.status(422).json({
                    error: `Rubro inválido: '${rubro}'`,
                    code: 'invalid_format',
                });
                return;
            }

            let programId: string | null = null;
            if (
                body.programId !== undefined &&
                body.programId !== null &&
                body.programId !== ''
            ) {
                if (
                    typeof body.programId !== 'string' ||
                    !UUID_RE.test(body.programId)
                ) {
                    res.status(400).json({ error: 'programId inválido' });
                    return;
                }
                programId = body.programId;
            }

            // F2.2: presets legacy opcionales — deben ser strings; la
            // validación contra TONE_PROMPTS/STRUCTURE_PROMPTS queda en el
            // service (422 invalid_tone / invalid_structure).
            for (const key of ['tone', 'structure'] as const) {
                const v = body[key];
                if (v !== undefined && v !== null && typeof v !== 'string') {
                    res.status(400).json({ error: `${key} debe ser string` });
                    return;
                }
            }

            // F2.4: `variants` (default true) apaga/prende el multiplicador
            // post-insert — la nota se genera igual; el flag sólo decide
            // si se corren las variantes multiplataforma.
            if (
                body.variants !== undefined &&
                body.variants !== null &&
                typeof body.variants !== 'boolean'
            ) {
                res.status(400).json({ error: 'variants debe ser boolean' });
                return;
            }

            const result = await generateNote(
                {
                    tenantId,
                    transmissionId: req.params.id,
                    format: rubro as NoteRubro,
                    programId,
                    tone: (body.tone as string | undefined) ?? undefined,
                    structure:
                        (body.structure as string | undefined) ?? undefined,
                    withVariants:
                        body.variants === false ? false : undefined,
                },
                notesRouteDeps,
            );

            res.status(201).json(result);
        } catch (error) {
            if (error instanceof AppError) {
                res.status(error.statusCode).json({
                    error: error.message,
                    ...(error.code ? { code: error.code } : {}),
                });
                return;
            }
            console.error('[Notes] Error al generar la nota:', error);
            res.status(500).json({ error: 'Error al generar la nota' });
        }
    },
);
