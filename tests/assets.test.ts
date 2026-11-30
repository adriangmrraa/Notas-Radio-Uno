/**
 * Tests del slice PF-10: `assetsService` — ledger editorial unificado
 * (clip | note | flyer | post) sobre `clips`/`publications` con máquina de
 * estados canónica, sync idempotente y write-through al status legacy.
 *
 * Deterministas, mismo estilo que noteFactory/quoteFlyers/networkVariants:
 * store en memoria que replica la semántica del ON CONFLICT (keyed por
 * tenant_id+source_table+ref_id, status preservado en conflicto) y los
 * filtros por tenant de la impl drizzle; app express efímera para las
 * rutas — nunca Neon ni DB real.
 *
 * Cubre el brief:
 *   - mapLegacyStatus (ambas tablas + desconocido→draft), canTransition
 *     (todas las aristas válidas e inválidas), toLegacyStatus (inverso +
 *     archived→null).
 *   - flyerRefId: uuid v5 determinista.
 *   - syncAssets: clip/note/flyer con payloads correctos, parent_asset_id
 *     flyer→nota, idempotencia (2 corridas = mismos counts, sin duplicar),
 *     status manual preservado en re-sync, filtro por transmisión,
 *     aislamiento por tenant.
 *   - transitionAsset: write-through clips 'ready'/publications 'approved'/
 *     'published'; archived sólo toca el asset (sin legacy); errores
 *     invalid_state/asset_not_found/invalid_transition.
 *   - Rutas: GET lista + filtros kind/status/transmissionId (y 400),
 *     POST /sync 200 (+400), POST /:id/transition 200/400/404/409/422,
 *     401 sin auth, aislamiento por tenant.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, {
    type NextFunction,
    type Request,
    type Response,
} from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// ─── Mock parcial de auth (mismo contrato que networkVariants.test.ts) ───────
vi.mock('../src/server/middleware/auth.js', async (io) => {
    const actual =
        await io<typeof import('../src/server/middleware/auth.js')>();
    const fakeRequireAuth = (
        req: Request,
        res: Response,
        next: NextFunction,
    ): void => {
        const tenant = req.headers['x-test-tenant'];
        if (typeof tenant !== 'string' || tenant.length === 0) {
            res.status(401).json({
                error: 'Token de autenticacion requerido',
            });
            return;
        }
        req.auth = {
            userId: '00000000-0000-4000-8000-000000000011',
            activeTenantId: tenant,
            tenantId: tenant,
            email: 'test@example.com',
            role: 'owner',
        };
        next();
    };
    return { ...actual, requireAuth: fakeRequireAuth };
});

describe('PG-02 asset AI actions', () => {
    let server: Server; let baseUrl: string; let state: MemoryAssetState;
    const post = (path: string, body: unknown, tenant = T_A) => fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-tenant': tenant }, body: JSON.stringify(body) });
    beforeEach(async () => {
        const memory = createMemoryAssetsStore(); state = memory.state; assetsRouteDeps.store = memory.store;
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A }); seedAssetPublication(state, { id: PUB_1, tenantId: T_A, status: 'approved' });
        await syncAssets({ tenantId: T_A }, { store: memory.store });
        const app = express(); app.use(express.json()); app.use('/api/assets', assetsRouter);
        server = await new Promise<Server>(resolve => { const s = app.listen(0, () => resolve(s)); }); baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(async () => { assetsRouteDeps.store = undefined; Object.assign(assetsAiRouteDeps, { proposeText: undefined, enqueueClipReprocess: undefined, regenerateImage: undefined, getClip: undefined, updatePublicationContent: undefined }); vi.restoreAllMocks(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    it('enforces tenant/type/configuration guards for text edits', async () => {
        const note = state.assets.find(a => a.kind === 'note')!; const clip = state.assets.find(a => a.kind === 'clip')!;
        expect((await post(`/api/assets/${note.id}/edit-text`, {}, T_A)).status).toBe(400);
        expect((await post(`/api/assets/${note.id}/edit-text`, { instruction: 'x' }, T_B)).status).toBe(404);
        expect((await post(`/api/assets/${clip.id}/edit-text`, { instruction: 'x' }, T_A)).status).toBe(422);
        assetsAiRouteDeps.proposeText = async () => { throw new AppError('No provider configured', 503, 'no_provider_configured'); };
        expect((await post(`/api/assets/${note.id}/edit-text`, { instruction: 'x' }, T_A)).status).toBe(503);
    });
    it('apply-text persists the edit in the asset payload and writes through to the publication', async () => {
        const note = state.assets.find(a => a.kind === 'note')!;
        const updatePub = vi.fn(async (id: string, tenantId: string, updates: { content?: string }) => {
            const pub = state.publications.find((p) => p.id === id && p.tenantId === tenantId);
            if (!pub) return null;
            if (updates.content !== undefined) pub.content = updates.content;
            return pub;
        });
        assetsAiRouteDeps.updatePublicationContent = updatePub;

        const res = await post(`/api/assets/${note.id}/apply-text`, { text: 'Texto editado.' });
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.asset.payload.content).toBe('Texto editado.');
        expect(updatePub).toHaveBeenCalledWith(PUB_1, T_A, { content: 'Texto editado.' });
        expect(state.publications.find((p) => p.id === PUB_1)!.content).toBe('Texto editado.');
        expect(state.assets.find((a) => a.id === note.id)!.payload.content).toBe('Texto editado.');
    });
    it('apply-text writes payload.copy for post assets and preserves other payload keys', async () => {
        // El post cuelga de OTRA publicación: ref_id es la fila fuente y la
        // UNIQUE (tenant, source_table, ref_id) ya la ocupa la nota de PUB_1.
        const PUB_2 = '00000000-0000-4000-8000-0000000000d3';
        seedAssetPublication(state, { id: PUB_2, tenantId: T_A });
        const postAsset = await assetsRouteDeps.store!.upsertAsset({ tenantId: T_A, kind: 'post', sourceTable: 'publications', refId: PUB_2, status: 'approved', payload: { copy: 'copy viejo', network: 'instagram' } });
        const updatePub = vi.fn(async () => ({}));
        assetsAiRouteDeps.updatePublicationContent = updatePub;

        const res = await post(`/api/assets/${postAsset.id}/apply-text`, { text: 'Copy nuevo' });
        expect(res.status).toBe(200);
        expect(updatePub).toHaveBeenCalledWith(PUB_2, T_A, { content: 'Copy nuevo' });
        // Merge shallow: `network` sobrevive, `copy` se actualizó.
        expect(state.assets.find((a) => a.id === postAsset.id)!.payload).toEqual({ copy: 'Copy nuevo', network: 'instagram' });
    });
    it('apply-text is tenant-safe and validates kind/source before writing', async () => {
        const note = state.assets.find(a => a.kind === 'note')!;
        const clip = state.assets.find(a => a.kind === 'clip')!;
        // 400: body sin text.
        expect((await post(`/api/assets/${note.id}/apply-text`, {}, T_A)).status).toBe(400);
        // 404: asset ajeno (sin leak).
        expect((await post(`/api/assets/${note.id}/apply-text`, { text: 'x' }, T_B)).status).toBe(404);
        // 404: ref_id no casa con una publicación del tenant → no se toca el ledger.
        assetsAiRouteDeps.updatePublicationContent = async () => null;
        expect((await post(`/api/assets/${note.id}/apply-text`, { text: 'x' }, T_A)).status).toBe(404);
        // 422: clip no admite edición de texto.
        assetsAiRouteDeps.updatePublicationContent = async () => ({});
        expect((await post(`/api/assets/${clip.id}/apply-text`, { text: 'x' }, T_A)).status).toBe(422);
        expect(state.publications.find((p) => p.id === PUB_1)!.content).toBe('Contenido de la nota.');
    });
    it('delegates text, clip queue and flyer generation only after tenant-safe checks', async () => {
        const note = state.assets.find(a => a.kind === 'note')!; const clip = state.assets.find(a => a.kind === 'clip')!;
        const flyer = await assetsRouteDeps.store!.upsertAsset({ tenantId: T_A, kind: 'flyer', sourceTable: 'publications', refId: '00000000-0000-4000-8000-0000000000f1', status: 'approved' });
        const propose = vi.fn(async () => ({ text: 'edited', provider: 'test' })); assetsAiRouteDeps.proposeText = propose;
        expect((await post(`/api/assets/${note.id}/edit-text`, { instruction: 'x' })).status).toBe(200); expect(propose).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T_A }));
        const enqueue = vi.fn(async () => ({ id: 'job-1', status: 'pending' } as never)); assetsAiRouteDeps.enqueueClipReprocess = enqueue; assetsAiRouteDeps.getClip = async (_id, tenant) => tenant === T_A ? {} : null;
        expect((await post(`/api/assets/${clip.id}/regenerate`, {})).status).toBe(202); expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T_A, clipId: CLIP_1 }));
        assetsAiRouteDeps.getClip = async () => null; expect((await post(`/api/assets/${clip.id}/regenerate`, {})).status).toBe(404);
        const image = vi.fn(async () => ({ path: '/tmp/x.png', model: 'test', attempts: [], generatedAt: new Date() })); assetsAiRouteDeps.regenerateImage = image;
        expect((await post(`/api/assets/${flyer.id}/regenerate`, { instruction: 'x' })).status).toBe(202); expect(image).toHaveBeenCalledWith({ tenantId: T_A, prompt: 'x' });
    });
    it('clip reprocess enqueues kind reframe (no prompt) — the worker can dispatch it', async () => {
        const clip = state.assets.find(a => a.kind === 'clip')!;
        assetsAiRouteDeps.getClip = async (_id, tenant) => tenant === T_A ? {} : null;
        // Sin dep inyectada: espía el enqueue real del service para verificar
        // el kind/payload que efectivamente se encolaría.
        const enqueue = vi.spyOn(clipRenderQueueService, 'enqueue').mockImplementation(async (input) =>
            makeMemoryJob({ tenantId: input.tenantId, clipId: input.clipId ?? null, kind: input.kind, payload: input.payload }));
        const res = await post(`/api/assets/${clip.id}/regenerate`, {});
        expect(res.status).toBe(202);
        const json = await res.json();
        expect(json.kind).toBe('reframe');
        const jobInput = enqueue.mock.calls[0][0];
        expect(jobInput).toMatchObject({ tenantId: T_A, clipId: CLIP_1, kind: 'reframe' });
        expect(jobInput.payload).toEqual({ clipId: CLIP_1, assetId: clip.id });

        // El worker reconoce el kind encolado: claim → reframeClip → done.
        const jobs = createMemoryRenderJobsStore({ jobs: [{ tenantId: T_A, clipId: CLIP_1, kind: jobInput.kind, payload: jobInput.payload }] });
        const reframeClip = vi.fn(async () => ({ clipId: CLIP_1, videoPath: 'out.mp4', layout: 'single' as const, samples: 0, facesDetected: 0 }));
        const worker = createClipRenderWorker({ store: jobs.store, reframeClip });
        await worker.tick();
        expect(reframeClip).toHaveBeenCalledWith({ tenantId: T_A, clipId: CLIP_1 });
        expect(jobs.state.jobs[0].status).toBe('done');
    });
    it('flyer regenerate writes the generated path back to payload.flyerPath', async () => {
        const flyer = await assetsRouteDeps.store!.upsertAsset({ tenantId: T_A, kind: 'flyer', sourceTable: 'publications', refId: '00000000-0000-4000-8000-0000000000f1', status: 'approved', payload: { flyerPath: 'flyers/viejo.png', quoteIndex: 0 } });
        const image = vi.fn(async () => ({ path: '/tmp/nuevo.png', model: 'test', attempts: [], generatedAt: new Date() }));
        assetsAiRouteDeps.regenerateImage = image;
        const res = await post(`/api/assets/${flyer.id}/regenerate`, { instruction: 'nuevo estilo' });
        expect(res.status).toBe(202);
        expect(image).toHaveBeenCalledWith({ tenantId: T_A, prompt: 'nuevo estilo' });
        // El path real generado queda referenciado por el asset (merge).
        expect(state.assets.find((a) => a.id === flyer.id)!.payload).toEqual({ flyerPath: '/tmp/nuevo.png', quoteIndex: 0 });
        // Sin instruction → 400 (el modelo de imagen sí necesita prompt).
        expect((await post(`/api/assets/${flyer.id}/regenerate`, {})).status).toBe(400);
    });
    it('flyer regenerate propagates the real provider error (no fabricated result)', async () => {
        const flyer = await assetsRouteDeps.store!.upsertAsset({ tenantId: T_A, kind: 'flyer', sourceTable: 'publications', refId: '00000000-0000-4000-8000-0000000000f1', status: 'approved' });
        assetsAiRouteDeps.regenerateImage = async () => { throw new AppError('Todos los modelos de imagen fallaron', 502, 'all_providers_failed'); };
        const res = await post(`/api/assets/${flyer.id}/regenerate`, { instruction: 'x' });
        expect(res.status).toBe(502);
        expect(state.assets.find((a) => a.id === flyer.id)!.payload.flyerPath).toBeUndefined();
    });
});

import {
    ASSET_STATES,
    ASSET_TRANSITIONS,
    canTransition,
    flyerRefId,
    listAssets,
    listAssetsPage,
    mapLegacyStatus,
    syncAssets,
    toLegacyStatus,
    transitionAsset,
    type AssetState,
} from '../src/server/services/assetsService';
import { assetsRouter, assetsRouteDeps, assetsAiRouteDeps } from '../src/server/routes/assets';
import { AppError } from '../src/server/lib/errors';
import { clipRenderQueueService } from '../src/server/services/clipRenderQueueService';
import { createClipRenderWorker } from '../src/server/services/clipRenderWorker';
import {
    createMemoryRenderJobsStore,
    makeMemoryJob,
} from './helpers/memoryRenderJobsStore';
import {
    createMemoryAssetsStore,
    seedAssetClip,
    seedAssetPublication,
    seedAssetTransmission,
    type MemoryAssetState,
} from './helpers/memoryAssetsStore';
import type { AssetStore } from '../src/server/services/assetsService';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const T_A = 'tenant-a';
const T_B = 'tenant-b';
const TX_1 = '00000000-0000-4000-8000-0000000000a1';
const TX_2 = '00000000-0000-4000-8000-0000000000a2';
const TX_B = '00000000-0000-4000-8000-0000000000a3';
const PROGRAM_A = '00000000-0000-4000-8000-0000000000b1';
const PROGRAM_B = '00000000-0000-4000-8000-0000000000b2';
const CLIP_1 = '00000000-0000-4000-8000-0000000000c1';
const CLIP_2 = '00000000-0000-4000-8000-0000000000c2';
const CLIP_ERR = '00000000-0000-4000-8000-0000000000c3';
const PUB_1 = '00000000-0000-4000-8000-0000000000d1';
const PUB_B = '00000000-0000-4000-8000-0000000000d2';
const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── mapLegacyStatus ──────────────────────────────────────────────────────────

describe('mapLegacyStatus', () => {
    it('mapea todos los statuses de clips al canónico', () => {
        expect(mapLegacyStatus('clips', 'generating')).toBe('draft');
        expect(mapLegacyStatus('clips', 'pending_review')).toBe(
            'pending_review',
        );
        expect(mapLegacyStatus('clips', 'ready')).toBe('approved');
        expect(mapLegacyStatus('clips', 'published')).toBe('published');
        expect(mapLegacyStatus('clips', 'error')).toBe('draft');
    });

    it('mapea todos los statuses de publications al canónico', () => {
        expect(mapLegacyStatus('publications', 'pending_review')).toBe(
            'pending_review',
        );
        expect(mapLegacyStatus('publications', 'approved')).toBe('approved');
        expect(mapLegacyStatus('publications', 'published')).toBe(
            'published',
        );
        expect(mapLegacyStatus('publications', 'rejected')).toBe('archived');
    });

    it('status desconocido → draft (conservador, el sync nunca rompe)', () => {
        expect(mapLegacyStatus('clips', 'que_no_existe')).toBe('draft');
        expect(mapLegacyStatus('publications', 'drafted')).toBe('draft');
        expect(mapLegacyStatus('clips', '')).toBe('draft');
    });
});

// ─── canTransition / ASSET_TRANSITIONS ────────────────────────────────────────

describe('canTransition', () => {
    it('cubre exactamente las aristas del brief', () => {
        const valid: Array<[AssetState, AssetState]> = [
            ['draft', 'pending_review'],
            ['pending_review', 'approved'],
            ['pending_review', 'archived'],
            ['approved', 'published'],
            ['approved', 'archived'],
        ];
        for (const [from, to] of valid) {
            expect(canTransition(from, to)).toBe(true);
        }
        // Ningún otro par es válido — ni auto-transiciones ni saltos.
        for (const from of ASSET_STATES) {
            for (const to of ASSET_STATES) {
                const expected = valid.some(([f, t]) => f === from && t === to);
                expect(canTransition(from, to)).toBe(expected);
            }
        }
    });

    it('rechaza las inválidas del brief: draft→published y published→draft', () => {
        expect(canTransition('draft', 'published')).toBe(false);
        expect(canTransition('published', 'draft')).toBe(false);
        expect(canTransition('published', 'archived')).toBe(false);
        expect(canTransition('archived', 'draft')).toBe(false);
        expect(canTransition('draft', 'approved')).toBe(false);
        expect(canTransition('pending_review', 'published')).toBe(false);
    });

    it('estado origen inexistente → false (no explota)', () => {
        expect(canTransition('inventado', 'draft')).toBe(false);
    });
});

// ─── toLegacyStatus (write-through inverso) ───────────────────────────────────

describe('toLegacyStatus', () => {
    it('canónico → legacy por tabla fuente', () => {
        expect(toLegacyStatus('clips', 'approved')).toBe('ready');
        expect(toLegacyStatus('clips', 'published')).toBe('published');
        expect(toLegacyStatus('clips', 'pending_review')).toBe(
            'pending_review',
        );
        expect(toLegacyStatus('publications', 'approved')).toBe('approved');
        expect(toLegacyStatus('publications', 'published')).toBe('published');
        expect(toLegacyStatus('publications', 'pending_review')).toBe(
            'pending_review',
        );
    });

    it('archived → null en ambas: NO tiene legacy (no es rejected)', () => {
        expect(toLegacyStatus('clips', 'archived')).toBeNull();
        expect(toLegacyStatus('publications', 'archived')).toBeNull();
    });
});

// ─── flyerRefId (uuid v5 determinista) ────────────────────────────────────────

describe('flyerRefId', () => {
    it('es determinista, uuid válido y distinto por pub/índice', () => {
        const a = flyerRefId(PUB_1, 0);
        expect(a).toBe(flyerRefId(PUB_1, 0));
        expect(a).toMatch(UUID_RE);
        expect(flyerRefId(PUB_1, 1)).not.toBe(a);
        expect(flyerRefId(PUB_B, 0)).not.toBe(a);
    });
});

// ─── syncAssets ───────────────────────────────────────────────────────────────

describe('syncAssets', () => {
    let store: AssetStore;
    let state: MemoryAssetState;

    beforeEach(() => {
        ({ store, state } = createMemoryAssetsStore());
    });

    it('sincroniza clips → assets kind=clip con payload y estado mapeado', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'ready',
            videoPath: 'clips/a.mp4',
            duration: 42,
            transmissionId: TX_1,
        });
        seedAssetClip(state, {
            id: CLIP_ERR,
            tenantId: T_A,
            status: 'error',
            metadata: { error: 'ffmpeg explotó', other: 1 },
        });

        const result = await syncAssets({ tenantId: T_A }, { store });

        expect(result.upserted).toBe(2);
        expect(result.byKind).toEqual({
            clip: 2,
            note: 0,
            flyer: 0,
            post: 0,
            image: 0,
        });

        const assets = await listAssets({ tenantId: T_A }, { store });
        const ready = assets.find((a) => a.refId === CLIP_1)!;
        expect(ready.kind).toBe('clip');
        expect(ready.sourceTable).toBe('clips');
        expect(ready.status).toBe('approved'); // ready → approved
        expect(ready.transmissionId).toBe(TX_1);
        expect(ready.payload).toEqual({
            videoPath: 'clips/a.mp4',
            duration: 42,
        });

        const errored = assets.find((a) => a.refId === CLIP_ERR)!;
        expect(errored.status).toBe('draft'); // error → draft
        expect(errored.payload.error).toBe('ffmpeg explotó');
    });

    it('sincroniza publications → note + flyers con parent y ref determinista', async () => {
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            title: 'Nota de economía',
            status: 'published',
            content: 'La nota completa.',
            quoteFlyerPaths: [
                'flyers/pub1-0.png',
                'flyers/pub1-1.png',
                42 as unknown as string, // no-string se ignora
            ],
        });

        const result = await syncAssets({ tenantId: T_A }, { store });

        expect(result.byKind.note).toBe(1);
        expect(result.byKind.flyer).toBe(2);

        const assets = await listAssets({ tenantId: T_A }, { store });
        const note = assets.find((a) => a.kind === 'note')!;
        expect(note.refId).toBe(PUB_1);
        expect(note.status).toBe('published');
        expect(note.payload).toEqual({ content: 'La nota completa.' });
        expect(note.transmissionId).toBeNull();

        const flyers = assets
            .filter((a) => a.kind === 'flyer')
            .sort(
                (x, y) =>
                    (x.payload.quoteIndex as number) -
                    (y.payload.quoteIndex as number),
            );
        expect(flyers).toHaveLength(2);
        expect(flyers[0].refId).toBe(flyerRefId(PUB_1, 0));
        expect(flyers[1].refId).toBe(flyerRefId(PUB_1, 1));
        for (const flyer of flyers) {
            expect(flyer.parentAssetId).toBe(note.id);
            expect(flyer.sourceTable).toBe('publications');
            expect(flyer.status).toBe('published'); // hereda el de la nota
        }
        expect(flyers[0].payload).toEqual({
            flyerPath: 'flyers/pub1-0.png',
            quoteIndex: 0,
        });
        expect(flyers[1].title).toBe('Nota de economía — flyer #2');
    });

    it('es idempotente: 2 corridas → mismos counts, una fila por artefacto', async () => {
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A });
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            quoteFlyerPaths: ['f0.png', 'f1.png', 'f2.png'],
        });

        const first = await syncAssets({ tenantId: T_A }, { store });
        const second = await syncAssets({ tenantId: T_A }, { store });

        expect(second).toEqual(first);
        expect(second.upserted).toBe(5); // 1 clip + 1 nota + 3 flyers
        const assets = await listAssets({ tenantId: T_A }, { store });
        expect(assets).toHaveLength(5);
    });

    it('re-sync preserva el status transicionado manualmente', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'pending_review',
        });
        await syncAssets({ tenantId: T_A }, { store });

        const [asset] = await listAssets({ tenantId: T_A }, { store });
        // Transición editorial manual: pending_review → approved.
        await transitionAsset(
            { tenantId: T_A, assetId: asset.id, to: 'approved' },
            { store },
        );

        // El clip sigue en 'ready' por write-through; si el source volviera
        // a pending_review el re-sync igual NO retrocede el asset.
        seedAssetClip(state, {
            id: CLIP_2,
            tenantId: T_A,
            status: 'generating',
        });
        await syncAssets({ tenantId: T_A }, { store });

        const after = await listAssets({ tenantId: T_A }, { store });
        const original = after.find((a) => a.id === asset.id)!;
        expect(original.status).toBe('approved'); // preservado
        // ...pero los campos estructurales sí se refrescan (title/payload).
        const nuevo = after.find((a) => a.refId === CLIP_2)!;
        expect(nuevo.status).toBe('draft'); // generating → draft
    });

    it('re-sync actualiza title/payload aunque preserve status', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'generating',
            title: 'Título viejo',
            videoPath: 'v1.mp4',
        });
        await syncAssets({ tenantId: T_A }, { store });
        const [a1] = await listAssets({ tenantId: T_A }, { store });
        await transitionAsset(
            { tenantId: T_A, assetId: a1.id, to: 'pending_review' },
            { store },
        );

        // La fuente cambió (nuevo path/título) pero el status editorial
        // del asset queda donde el equipo lo dejó.
        state.clips[0].title = 'Título nuevo';
        state.clips[0].videoPath = 'v2.mp4';
        await syncAssets({ tenantId: T_A }, { store });

        const [a2] = await listAssets({ tenantId: T_A }, { store });
        expect(a2.id).toBe(a1.id);
        expect(a2.title).toBe('Título nuevo');
        expect(a2.payload.videoPath).toBe('v2.mp4');
        expect(a2.status).toBe('pending_review');
    });

    it('transmissionId filtra clips; las notas se sincronizan igual', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            transmissionId: TX_1,
        });
        seedAssetClip(state, {
            id: CLIP_2,
            tenantId: T_A,
            transmissionId: TX_2,
        });
        seedAssetPublication(state, { id: PUB_1, tenantId: T_A });

        const result = await syncAssets(
            { tenantId: T_A, transmissionId: TX_1 },
            { store },
        );

        expect(result.byKind.clip).toBe(1);
        expect(result.byKind.note).toBe(1);
        const assets = await listAssets({ tenantId: T_A }, { store });
        expect(assets.map((a) => a.refId).sort()).toEqual(
            [CLIP_1, PUB_1].sort(),
        );
    });

    it('aislamiento por tenant: sólo sincroniza lo propio', async () => {
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A });
        seedAssetClip(state, { id: CLIP_2, tenantId: T_B });
        seedAssetPublication(state, { id: PUB_1, tenantId: T_A });
        seedAssetPublication(state, { id: PUB_B, tenantId: T_B });

        const result = await syncAssets({ tenantId: T_A }, { store });

        expect(result.upserted).toBe(2);
        const assetsA = await listAssets({ tenantId: T_A }, { store });
        const assetsB = await listAssets({ tenantId: T_B }, { store });
        expect(assetsA.map((a) => a.refId).sort()).toEqual(
            [CLIP_1, PUB_1].sort(),
        );
        expect(assetsB).toHaveLength(0);
    });
});

// ─── transitionAsset ──────────────────────────────────────────────────────────

describe('listAssetsPage', () => {
    it('keeps tenant isolation while returning a bounded page', async () => {
        const { store, state } = createMemoryAssetsStore();
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A });
        seedAssetClip(state, { id: CLIP_2, tenantId: T_A });
        seedAssetClip(state, { id: 'clip-b-page', tenantId: T_B });
        await syncAssets({ tenantId: T_A }, { store });
        const page = await listAssetsPage({ tenantId: T_A, page: 1, pageSize: 1 }, { store });
        expect(page.total).toBe(2);
        expect(page.assets).toHaveLength(1);
        expect(page.assets[0].tenantId).toBe(T_A);
    });
});

describe('transitionAsset', () => {
    let store: AssetStore;
    let state: MemoryAssetState;

    beforeEach(() => {
        ({ store, state } = createMemoryAssetsStore());
    });

    const syncAndGet = async (refId: string) => {
        await syncAssets({ tenantId: T_A }, { store });
        const assets = await listAssets({ tenantId: T_A }, { store });
        return assets.find((a) => a.refId === refId)!;
    };

    it('approved sobre clip → write-through status=ready', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'pending_review',
        });
        const asset = await syncAndGet(CLIP_1);

        const updated = await transitionAsset(
            { tenantId: T_A, assetId: asset.id, to: 'approved' },
            { store },
        );

        expect(updated.status).toBe('approved');
        expect(state.clips[0].status).toBe('ready'); // la fuente lo ve
    });

    it('published sobre nota → write-through status=published', async () => {
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            status: 'approved',
        });
        const asset = await syncAndGet(PUB_1);

        await transitionAsset(
            { tenantId: T_A, assetId: asset.id, to: 'published' },
            { store },
        );

        expect(state.publications[0].status).toBe('published');
    });

    it('pending_review sobre clip generating → write-through pending_review', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'generating',
        });
        const asset = await syncAndGet(CLIP_1);

        await transitionAsset(
            { tenantId: T_A, assetId: asset.id, to: 'pending_review' },
            { store },
        );

        expect(state.clips[0].status).toBe('pending_review');
    });

    it('archived sólo toca el asset — la fuente NO cambia (sin legacy)', async () => {
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            status: 'approved',
        });
        const asset = await syncAndGet(PUB_1);

        const updated = await transitionAsset(
            { tenantId: T_A, assetId: asset.id, to: 'archived' },
            { store },
        );

        expect(updated.status).toBe('archived');
        // NO es 'rejected': archived es un concepto del ledger.
        expect(state.publications[0].status).toBe('approved');
    });

    it('flyer: transiciona sin write-through (su ref_id no es una fila)', async () => {
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            status: 'pending_review',
            quoteFlyerPaths: ['f0.png'],
        });
        await syncAssets({ tenantId: T_A }, { store });
        const assets = await listAssets({ tenantId: T_A }, { store });
        const flyer = assets.find((a) => a.kind === 'flyer')!;

        const updated = await transitionAsset(
            { tenantId: T_A, assetId: flyer.id, to: 'approved' },
            { store },
        );

        expect(updated.status).toBe('approved');
        // La publicación madre no se tocó (el ref del flyer no es su id).
        expect(state.publications[0].status).toBe('pending_review');
    });

    it('invalid_transition: draft → published directo NO', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'generating',
        });
        const asset = await syncAndGet(CLIP_1);

        await expect(
            transitionAsset(
                { tenantId: T_A, assetId: asset.id, to: 'published' },
                { store },
            ),
        ).rejects.toMatchObject({
            statusCode: 409,
            code: 'invalid_transition',
        });
    });

    it('published es terminal: published → draft tira invalid_transition', async () => {
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'published',
        });
        const asset = await syncAndGet(CLIP_1);

        await expect(
            transitionAsset(
                { tenantId: T_A, assetId: asset.id, to: 'draft' },
                { store },
            ),
        ).rejects.toMatchObject({
            statusCode: 409,
            code: 'invalid_transition',
        });
    });

    it('asset_not_found (404) y asset ajeno también 404', async () => {
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A });
        const asset = await syncAndGet(CLIP_1);

        await expect(
            transitionAsset(
                {
                    tenantId: T_A,
                    assetId: '00000000-0000-4000-8000-00000000ffff',
                    to: 'pending_review',
                },
                { store },
            ),
        ).rejects.toMatchObject({
            statusCode: 404,
            code: 'asset_not_found',
        });
        // El asset de T_A no se puede transicionar desde T_B.
        await expect(
            transitionAsset(
                { tenantId: T_B, assetId: asset.id, to: 'pending_review' },
                { store },
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('invalid_state: `to` fuera de los estados canónicos → 422', async () => {
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A });
        const asset = await syncAndGet(CLIP_1);

        await expect(
            transitionAsset(
                { tenantId: T_A, assetId: asset.id, to: 'ready' },
                { store },
            ),
        ).rejects.toMatchObject({
            statusCode: 422,
            code: 'invalid_state',
        });
    });
});

// ─── Rutas HTTP (app efímera) ─────────────────────────────────────────────────

describe('API /api/assets', () => {
    let server: Server;
    let baseUrl: string;
    let state: MemoryAssetState;

    const authHeaders = (tenant?: string) =>
        tenant ? { 'x-test-tenant': tenant } : {};
    const getJson = (path: string, tenant?: string) =>
        fetch(`${baseUrl}${path}`, { headers: authHeaders(tenant) });
    const postJson = (path: string, body: unknown, tenant?: string) =>
        fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...authHeaders(tenant),
            },
            body: JSON.stringify(body),
        });

    beforeEach(async () => {
        const mem = createMemoryAssetsStore();
        state = mem.state;
        seedAssetTransmission(state, { id: TX_1, tenantId: T_A, programId: PROGRAM_A });
        seedAssetTransmission(state, { id: TX_2, tenantId: T_A, programId: PROGRAM_B });
        seedAssetTransmission(state, { id: TX_B, tenantId: T_B, programId: PROGRAM_A });
        seedAssetClip(state, {
            id: CLIP_1,
            tenantId: T_A,
            status: 'pending_review',
            transmissionId: TX_1,
        });
        seedAssetClip(state, {
            id: CLIP_2,
            tenantId: T_A,
            status: 'ready',
            transmissionId: TX_2,
        });
        seedAssetClip(state, {
            id: 'clip-b1',
            tenantId: T_B,
        });
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            status: 'approved',
            quoteFlyerPaths: ['f0.png', 'f1.png'],
        });
        seedAssetPublication(state, { id: PUB_B, tenantId: T_B });

        assetsRouteDeps.store = mem.store;

        const app = express();
        app.use(express.json());
        app.use('/api/assets', assetsRouter);
        server = await new Promise<Server>((resolve) => {
            const s = app.listen(0, () => resolve(s));
        });
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        assetsRouteDeps.store = undefined;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('sin autenticación → 401 en los tres endpoints', async () => {
        expect((await getJson('/api/assets')).status).toBe(401);
        expect((await postJson('/api/assets/sync', {})).status).toBe(401);
        expect(
            (await postJson(`/api/assets/${CLIP_1}/transition`, {})).status,
        ).toBe(401);
    });

    it('POST /sync → 200 {upserted, byKind} e idempotente', async () => {
        const res = await postJson('/api/assets/sync', {}, T_A);
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.upserted).toBe(5); // 2 clips + 1 nota + 2 flyers
        expect(json.byKind).toEqual({
            clip: 2,
            note: 1,
            flyer: 2,
            post: 0,
            image: 0,
        });
        // Segunda corrida: mismos counts, sin duplicar.
        const res2 = await postJson('/api/assets/sync', {}, T_A);
        expect((await res2.json()).upserted).toBe(5);
        const list = await (await getJson('/api/assets', T_A)).json();
        expect(list.assets).toHaveLength(5);
    });

    it('POST /sync con transmissionId filtra los clips', async () => {
        const res = await postJson(
            '/api/assets/sync',
            { transmissionId: TX_1 },
            T_A,
        );
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.byKind.clip).toBe(1);
        expect(json.byKind.note).toBe(1);
    });

    it('POST /sync con transmissionId mal formado → 400', async () => {
        const res = await postJson(
            '/api/assets/sync',
            { transmissionId: 'no-es-uuid' },
            T_A,
        );
        expect(res.status).toBe(400);
    });

    it('GET / lista sólo los assets del tenant y filtra por kind/status', async () => {
        await postJson('/api/assets/sync', {}, T_A);

        const all = await (await getJson('/api/assets', T_A)).json();
        // Los clips/pubs de T_B existen pero NO se sincronizaron ni se ven.
        expect(all.assets).toHaveLength(5);
        expect(
            all.assets.every((a: { tenantId: string }) => a.tenantId === T_A),
        ).toBe(true);

        const flyers = await (
            await getJson('/api/assets?kind=flyer', T_A)
        ).json();
        expect(flyers.assets).toHaveLength(2);
        expect(
            flyers.assets.every((a: { kind: string }) => a.kind === 'flyer'),
        ).toBe(true);

        const approved = await (
            await getJson('/api/assets?status=approved', T_A)
        ).json();
        // clip ready→approved, nota approved→approved, flyers heredan.
        expect(approved.assets).toHaveLength(4);
        expect(
            approved.assets.every(
                (a: { status: string }) => a.status === 'approved',
            ),
        ).toBe(true);

        const byTx = await (
            await getJson(`/api/assets?transmissionId=${TX_1}`, T_A)
        ).json();
        expect(byTx.assets).toHaveLength(1);
        expect(byTx.assets[0].refId).toBe(CLIP_1);
    });

    it('GET / con filtros inválidos → 400', async () => {
        for (const q of [
            '?kind=video',
            '?status=listo',
            '?transmissionId=xx',
        ]) {
            expect((await getJson(`/api/assets${q}`, T_A)).status).toBe(400);
        }
    });

    it('GET / pagina, ordena y aplica filtros tenant-scoped de programa/transmision', async () => {
        await postJson('/api/assets/sync', {}, T_A);
        const paged = await (await getJson('/api/assets?page=1&pageSize=2', T_A)).json();
        expect(paged.assets).toHaveLength(2);
        expect(paged.total).toBe(5);
        expect(paged.page).toBe(1);
        expect(paged.pageSize).toBe(2);
        expect(new Date(paged.assets[0].createdAt).getTime()).toBeGreaterThanOrEqual(new Date(paged.assets[1].createdAt).getTime());

        const programAssets = await (await getJson(`/api/assets?programId=${PROGRAM_A}`, T_A)).json();
        expect(programAssets.assets).toHaveLength(1);
        expect(programAssets.assets[0].refId).toBe(CLIP_1);
        const foreignTransmission = await (await getJson(`/api/assets?transmissionId=${TX_B}`, T_A)).json();
        expect(foreignTransmission.assets).toEqual([]);

        for (const q of ['?programId=ajeno', '?page=0', '?pageSize=101']) {
            expect((await getJson(`/api/assets${q}`, T_A)).status).toBe(400);
        }
    });

    it('POST /:id/transition → 200 con asset actualizado + write-through', async () => {
        await postJson('/api/assets/sync', {}, T_A);
        const list = await (await getJson('/api/assets', T_A)).json();
        const clipAsset = list.assets.find(
            (a: { refId: string }) => a.refId === CLIP_1,
        );

        const res = await postJson(
            `/api/assets/${clipAsset.id}/transition`,
            { to: 'approved' },
            T_A,
        );
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.asset.status).toBe('approved');
        // Write-through: el clip legacy quedó 'ready'.
        expect(state.clips.find((c) => c.id === CLIP_1)!.status).toBe(
            'ready',
        );
    });

    it('POST /:id/transition → 409 invalid_transition / 404 / 422 / 400', async () => {
        await postJson('/api/assets/sync', {}, T_A);
        const list = await (await getJson('/api/assets', T_A)).json();
        const pending = list.assets.find(
            (a: { refId: string }) => a.refId === CLIP_1,
        );
        const published = list.assets.find(
            (a: { refId: string; status: string }) =>
                a.refId === PUB_1 && a.status === 'approved',
        );

        // 409: pending_review → published no es arista.
        const bad = await postJson(
            `/api/assets/${pending.id}/transition`,
            { to: 'published' },
            T_A,
        );
        expect(bad.status).toBe(409);
        expect((await bad.json()).code).toBe('invalid_transition');

        // 404: asset inexistente.
        const missing = await postJson(
            '/api/assets/00000000-0000-4000-8000-00000000ffff/transition',
            { to: 'approved' },
            T_A,
        );
        expect(missing.status).toBe(404);
        expect((await missing.json()).code).toBe('asset_not_found');

        // 404: asset ajeno (sin leak).
        const foreign = await postJson(
            `/api/assets/${published.id}/transition`,
            { to: 'published' },
            T_B,
        );
        expect(foreign.status).toBe(404);

        // 422: estado canónico inexistente.
        const badState = await postJson(
            `/api/assets/${pending.id}/transition`,
            { to: 'ready' },
            T_A,
        );
        expect(badState.status).toBe(422);
        expect((await badState.json()).code).toBe('invalid_state');

        // 400: id no-uuid y body sin `to`.
        expect(
            (
                await postJson(
                    '/api/assets/no-uuid/transition',
                    { to: 'approved' },
                    T_A,
                )
            ).status,
        ).toBe(400);
        expect(
            (
                await postJson(
                    `/api/assets/${pending.id}/transition`,
                    {},
                    T_A,
                )
            ).status,
        ).toBe(400);
    });
});

// ─── F3.3 — endpoints de imagen (upload / regenerate-image / choose-image) ────
//
// Upload real a un tmpdir inyectado (uploadOutputDir) — el binario es un
// PNG mínimo por magic bytes: sniffImageExt y imagePathFromPayload leen
// los bytes reales, el test no simula el filesystem para eso. resolveImage
// y updatePublicationContent se inyectan (sin resolver ni Neon).

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fakeResolved = (overrides: Record<string, unknown> = {}) => ({
    source: 'ai' as const,
    path: '/tmp/resolved-new.png',
    publicPath: '/output/resolved-new.png',
    model: 'test-model',
    assetLedgerId: '00000000-0000-4000-8000-0000000000e1',
    attempts: [],
    resolvedAt: new Date(),
    ...overrides,
});

describe('F3.3 image endpoints', () => {
    let server: Server;
    let baseUrl: string;
    let state: MemoryAssetState;
    let uploadDir: string;

    const postJson = (p: string, body: unknown, tenant = T_A) =>
        fetch(`${baseUrl}${p}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-test-tenant': tenant,
            },
            body: JSON.stringify(body),
        });
    const postForm = (p: string, form: FormData, tenant = T_A) =>
        fetch(`${baseUrl}${p}`, {
            method: 'POST',
            headers: { 'x-test-tenant': tenant },
            body: form,
        });
    const pngForm = (bytes: Buffer = PNG_BYTES, name = 'foto.png') => {
        const form = new FormData();
        form.append('file', new Blob([bytes], { type: 'image/png' }), name);
        return form;
    };

    beforeEach(async () => {
        const memory = createMemoryAssetsStore();
        state = memory.state;
        assetsRouteDeps.store = memory.store;
        uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-upload-'));
        assetsAiRouteDeps.uploadOutputDir = uploadDir;

        const app = express();
        app.use(express.json());
        app.use('/api/assets', assetsRouter);
        server = await new Promise<Server>((resolve) => {
            const s = app.listen(0, () => resolve(s));
        });
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        assetsRouteDeps.store = undefined;
        Object.assign(assetsAiRouteDeps, {
            proposeText: undefined,
            enqueueClipReprocess: undefined,
            regenerateImage: undefined,
            getClip: undefined,
            updatePublicationContent: undefined,
            resolveImage: undefined,
            uploadOutputDir: undefined,
            uploadNewId: undefined,
            getPublication: undefined,
            addEditHistory: undefined,
        });
        vi.restoreAllMocks();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(uploadDir, { recursive: true, force: true });
    });

    // ── POST /upload-image ────────────────────────────────────────────

    it('upload-image persiste el archivo y registra el asset kind=image draft del tenant', async () => {
        const res = await postForm('/api/assets/upload-image', pngForm());
        expect(res.status).toBe(201);
        const { asset } = await res.json();
        expect(asset.kind).toBe('image');
        expect(asset.status).toBe('draft');
        expect(asset.sourceTable).toBe('assets');
        expect(asset.tenantId).toBe(T_A);
        expect(asset.refId).toMatch(UUID_RE);
        expect(asset.payload.imageSource).toBe('upload');
        // El archivo quedó persistido en el dir inyectado y es servible.
        const savedPath = asset.payload.imagePath as string;
        expect(savedPath.startsWith(uploadDir)).toBe(true);
        expect(fs.existsSync(savedPath)).toBe(true);
        expect(asset.payload.publicPath).toBe(`/output/${path.basename(savedPath)}`);
    });

    it('upload-image es idempotente por contenido y aislado por tenant', async () => {
        expect((await postForm('/api/assets/upload-image', pngForm())).status).toBe(201);
        // Mismo archivo, mismo tenant → la UNIQUE cae en la misma fila.
        expect((await postForm('/api/assets/upload-image', pngForm())).status).toBe(201);
        expect(state.assets.filter((a) => a.kind === 'image')).toHaveLength(1);
        // Mismo archivo, OTRO tenant → fila propia (la UNIQUE incluye tenant).
        expect((await postForm('/api/assets/upload-image', pngForm(), T_B)).status).toBe(201);
        const all = state.assets.filter((a) => a.kind === 'image');
        expect(all).toHaveLength(2);
        expect(all.map((a) => a.tenantId).sort()).toEqual([T_A, T_B]);
    });

    it('upload-image valida: sin archivo 400, no-imagen 400, sin auth 401', async () => {
        const emptyForm = new FormData();
        expect((await postForm('/api/assets/upload-image', emptyForm)).status).toBe(400);
        // Mimetype image/* pero bytes de texto — el sniff lo rechaza.
        expect(
            (await postForm('/api/assets/upload-image', pngForm(Buffer.from('no soy una imagen')))).status,
        ).toBe(400);
        // Sin header de tenant el fake auth devuelve 401.
        const res = await fetch(`${baseUrl}/api/assets/upload-image`, {
            method: 'POST',
            body: pngForm(),
        });
        expect(res.status).toBe(401);
        expect(state.assets.filter((a) => a.kind === 'image')).toHaveLength(0);
    });

    // ── POST /:id/regenerate-image ────────────────────────────────────

    it('regenerate-image en note resuelve y escribe imagePath/imageUrl en la publicación', async () => {
        seedAssetPublication(state, {
            id: PUB_1,
            tenantId: T_A,
            title: 'Nota con foto',
            content: 'Cuerpo de la nota.',
        });
        await syncAssets({ tenantId: T_A }, { store: assetsRouteDeps.store });
        const note = state.assets.find((a) => a.kind === 'note')!;

        const resolveImage = vi.fn(async () => fakeResolved());
        const updatePub = vi.fn(async () => ({}));
        const addHistory = vi.fn(async () => ({}));
        assetsAiRouteDeps.resolveImage = resolveImage as never;
        assetsAiRouteDeps.updatePublicationContent = updatePub;
        assetsAiRouteDeps.getPublication = async () => ({ id: PUB_1 });
        assetsAiRouteDeps.addEditHistory = addHistory;

        const res = await postJson(`/api/assets/${note.id}/regenerate-image`, {});
        expect(res.status).toBe(202);
        const json = await res.json();
        expect(json.source).toBe('ai');
        expect(json.publicPath).toBe('/output/resolved-new.png');
        // El resolver corrió con el contexto de la publicación (refId).
        // Una nota NO salta etapas — el pool aprobado es fuente legítima.
        expect(resolveImage).toHaveBeenCalledWith(
            expect.objectContaining({
                tenantId: T_A,
                publicationId: PUB_1,
                title: 'Nota con foto',
                content: 'Cuerpo de la nota.',
            }),
        );
        expect((resolveImage.mock.calls[0][0] as { skipStages?: string[] }).skipStages).toBeUndefined();
        // Write-through a la fila fuente: lo que ReviewPage muestra.
        expect(updatePub).toHaveBeenCalledWith(PUB_1, T_A, {
            imagePath: '/tmp/resolved-new.png',
            imageUrl: '/output/resolved-new.png',
        });
        // El swap quedó registrado en el historial de edición.
        expect(addHistory).toHaveBeenCalledWith(
            PUB_1,
            T_A,
            expect.objectContaining({ action: 'image_edit' }),
        );
    });

    it('regenerate-image en image mergea el payload y propaga a la publicación si cuelga de una', async () => {
        const imageAsset = await assetsRouteDeps.store!.upsertAsset({
            tenantId: T_A,
            kind: 'image',
            sourceTable: 'assets',
            refId: '00000000-0000-4000-8000-0000000000f2',
            status: 'approved',
            payload: {
                imagePath: '/tmp/viejo.png',
                publicPath: '/output/viejo.png',
                imageSource: 'upload',
                publicationId: PUB_1,
            },
        });
        const resolveImage = vi.fn(async () => fakeResolved({ source: 'web', sourceUrl: 'https://img.example/x.png' }));
        const updatePub = vi.fn(async () => ({}));
        const addHistory = vi.fn(async () => ({}));
        assetsAiRouteDeps.resolveImage = resolveImage as never;
        assetsAiRouteDeps.updatePublicationContent = updatePub;
        assetsAiRouteDeps.addEditHistory = addHistory;

        const res = await postJson(`/api/assets/${imageAsset.id}/regenerate-image`, {});
        expect(res.status).toBe(202);
        // M1: self-regeneration salta la etapa 'asset' — producir imagen
        // nueva, no re-elegir aprobados (self = no-op, otro = swap).
        expect((resolveImage.mock.calls[0][0] as { skipStages?: string[] }).skipStages).toEqual(['asset']);
        // El payload mergea el archivo nuevo y preserva publicationId.
        const row = state.assets.find((a) => a.id === imageAsset.id)!;
        expect(row.payload.imagePath).toBe('/tmp/resolved-new.png');
        expect(row.payload.publicPath).toBe('/output/resolved-new.png');
        expect(row.payload.imageSource).toBe('web');
        expect(row.payload.sourceUrl).toBe('https://img.example/x.png');
        expect(row.payload.publicationId).toBe(PUB_1);
        // Cuelga de publicación → write-through + entrada de historial.
        expect(updatePub).toHaveBeenCalledWith(PUB_1, T_A, {
            imagePath: '/tmp/resolved-new.png',
            imageUrl: '/output/resolved-new.png',
        });
        expect(addHistory).toHaveBeenCalledWith(
            PUB_1,
            T_A,
            expect.objectContaining({ action: 'image_edit' }),
        );
    });

    it('regenerate-image rechaza kinds sin imagen y es tenant-safe', async () => {
        seedAssetClip(state, { id: CLIP_1, tenantId: T_A });
        await syncAssets({ tenantId: T_A }, { store: assetsRouteDeps.store });
        const clip = state.assets.find((a) => a.kind === 'clip')!;
        const imageAsset = await assetsRouteDeps.store!.upsertAsset({
            tenantId: T_A,
            kind: 'image',
            sourceTable: 'assets',
            refId: '00000000-0000-4000-8000-0000000000f3',
            status: 'draft',
        });
        assetsAiRouteDeps.resolveImage = vi.fn(async () => fakeResolved()) as never;

        // 422: clip no admite regeneración de imagen.
        expect((await postJson(`/api/assets/${clip.id}/regenerate-image`, {})).status).toBe(422);
        // 404: asset ajeno (sin leak).
        expect((await postJson(`/api/assets/${imageAsset.id}/regenerate-image`, {}, T_B)).status).toBe(404);
        // 400: id no-uuid.
        expect((await postJson('/api/assets/no-uuid/regenerate-image', {})).status).toBe(400);
    });

    it('regenerate-image en note falla 404 si la publicación no existe — ANTES de resolver', async () => {
        seedAssetPublication(state, { id: PUB_1, tenantId: T_A });
        await syncAssets({ tenantId: T_A }, { store: assetsRouteDeps.store });
        const note = state.assets.find((a) => a.kind === 'note')!;
        const resolveImage = vi.fn(async () => fakeResolved());
        assetsAiRouteDeps.resolveImage = resolveImage as never;
        assetsAiRouteDeps.getPublication = async () => null;

        const res = await postJson(`/api/assets/${note.id}/regenerate-image`, {});
        expect(res.status).toBe(404);
        expect((await res.json()).code).toBe('publication_not_found');
        // M3: la cadena NO corrió — sin gasto de provider ni archivos huérfanos.
        expect(resolveImage).not.toHaveBeenCalled();
    });

    // ── POST /:id/choose-image ────────────────────────────────────────

    it('choose-image asigna un asset image aprobado a la publicación', async () => {
        // El path debe ser un raster REAL: imagePathFromPayload lee el
        // archivo — se escribe el PNG mínimo en el tmpdir del test.
        const realPath = path.join(uploadDir, 'real.png');
        fs.writeFileSync(realPath, PNG_BYTES);
        const imageAsset = await assetsRouteDeps.store!.upsertAsset({
            tenantId: T_A,
            kind: 'image',
            sourceTable: 'assets',
            refId: '00000000-0000-4000-8000-0000000000f4',
            status: 'approved',
            payload: { imagePath: realPath, publicPath: '/output/real.png' },
        });
        const updatePub = vi.fn(async () => ({ id: PUB_1 }));
        const addHistory = vi.fn(async () => ({}));
        assetsAiRouteDeps.updatePublicationContent = updatePub;
        assetsAiRouteDeps.addEditHistory = addHistory;

        const res = await postJson(`/api/assets/${imageAsset.id}/choose-image`, {
            publicationId: PUB_1,
        });
        expect(res.status).toBe(200);
        expect((await res.json()).publication.id).toBe(PUB_1);
        expect(updatePub).toHaveBeenCalledWith(PUB_1, T_A, {
            imagePath: realPath,
            imageUrl: '/output/real.png',
        });
        // El swap quedó registrado en el historial de la publicación.
        expect(addHistory).toHaveBeenCalledWith(
            PUB_1,
            T_A,
            expect.objectContaining({ action: 'image_edit' }),
        );
    });

    it('choose-image valida kind, imagen usable, publicación y tenant', async () => {
        seedAssetPublication(state, { id: PUB_1, tenantId: T_A });
        await syncAssets({ tenantId: T_A }, { store: assetsRouteDeps.store });
        const note = state.assets.find((a) => a.kind === 'note')!;
        const brokenImage = await assetsRouteDeps.store!.upsertAsset({
            tenantId: T_A,
            kind: 'image',
            sourceTable: 'assets',
            refId: '00000000-0000-4000-8000-0000000000f5',
            status: 'approved',
            payload: { imagePath: path.join(uploadDir, 'no-existe.png') },
        });
        const realPath = path.join(uploadDir, 'real.png');
        fs.writeFileSync(realPath, PNG_BYTES);
        const goodImage = await assetsRouteDeps.store!.upsertAsset({
            tenantId: T_A,
            kind: 'image',
            sourceTable: 'assets',
            refId: '00000000-0000-4000-8000-0000000000f6',
            status: 'approved',
            payload: { imagePath: realPath },
        });

        // 400: body sin publicationId / malformado.
        expect((await postJson(`/api/assets/${goodImage.id}/choose-image`, {})).status).toBe(400);
        expect(
            (await postJson(`/api/assets/${goodImage.id}/choose-image`, { publicationId: 'no-uuid' })).status,
        ).toBe(400);
        // 422: el asset no es kind='image'.
        expect(
            (await postJson(`/api/assets/${note.id}/choose-image`, { publicationId: PUB_1 })).status,
        ).toBe(422);
        // 422: kind='image' pero todavía en draft (image_not_approved).
        const draftImage = await assetsRouteDeps.store!.upsertAsset({
            tenantId: T_A,
            kind: 'image',
            sourceTable: 'assets',
            refId: '00000000-0000-4000-8000-0000000000f7',
            status: 'draft',
            payload: { imagePath: realPath },
        });
        const draftRes = await postJson(`/api/assets/${draftImage.id}/choose-image`, {
            publicationId: PUB_1,
        });
        expect(draftRes.status).toBe(422);
        expect((await draftRes.json()).code).toBe('image_not_approved');
        // 422: kind='image' pero el archivo no es usable (image_not_usable).
        const unusable = await postJson(`/api/assets/${brokenImage.id}/choose-image`, {
            publicationId: PUB_1,
        });
        expect(unusable.status).toBe(422);
        expect((await unusable.json()).code).toBe('image_not_usable');
        // 404: publicación inexistente/ajena (update devuelve null).
        assetsAiRouteDeps.updatePublicationContent = async () => null;
        const missing = await postJson(`/api/assets/${goodImage.id}/choose-image`, {
            publicationId: PUB_1,
        });
        expect(missing.status).toBe(404);
        // 404: asset ajeno.
        const foreign = await postJson(`/api/assets/${goodImage.id}/choose-image`, {
            publicationId: PUB_1,
        }, T_B);
        expect(foreign.status).toBe(404);
    });
});
