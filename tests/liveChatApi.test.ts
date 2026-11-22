/**
 * Tests HTTP de `GET /api/live/transmissions/:id/chat` (F1.5).
 *
 * Mismo estilo que liveRoomApi.test.ts: router montado en una app express
 * efímera (listen(0) + fetch real), auth mockeado (header `x-test-tenant`
 * como stand-in del JWT), `liveRouteDeps.chatStore` = MemoryChatStore con
 * el mismo filtro por tenant que la impl drizzle.
 *
 * Cubre el brief:
 *   - sin auth → 401; transmisión ajena → 404 sin leak.
 *   - 200 con mensajes ASC, metadatos chat.platform/supported y hasMore.
 *   - limit (clamp/validación) + cursor `before` hacia atrás.
 *   - supported=false para fuentes sin ingester (upload/hls/kick).
 *   - mensajes de otra tx/tenant nunca se filtran.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// ─── Mock parcial de auth (mismo contrato que el resto del repo) ──────────────
vi.mock('../src/server/middleware/auth.js', async (io) => {
    const actual = await io<typeof import('../src/server/middleware/auth.js')>();
    const fakeRequireAuth = (req: Request, res: Response, next: NextFunction): void => {
        const tenant = req.headers['x-test-tenant'];
        if (typeof tenant !== 'string' || tenant.length === 0) {
            res.status(401).json({ error: 'Token de autenticacion requerido' });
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

import { liveRouter, liveRouteDeps } from '../src/server/routes/live';
import type { LiveRoomStore } from '../src/server/services/liveRoomService';
import type { TransmissionRow } from '../src/server/services/transmissionService';
import { createMemoryChatStore, type MemoryChatStore } from './helpers/memoryChatStore';

const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const TENANT_B = '00000000-0000-4000-8000-00000000000b';
const TX_LIVE = '00000000-0000-4000-8000-0000000000f1';
const TX_FOREIGN = '00000000-0000-4000-8000-0000000000f2';
const TX_UPLOAD = '00000000-0000-4000-8000-0000000000f3';
const T0 = Date.UTC(2026, 10, 21, 12, 0, 0);

function makeTx(over: Partial<TransmissionRow> = {}): TransmissionRow {
    return {
        id: TX_LIVE,
        tenantId: TENANT_A,
        programId: null,
        scheduledTransmissionId: null,
        source: 'live_capture',
        status: 'live',
        streamUrl: 'https://www.twitch.tv/canal',
        resolvedStreamUrl: null,
        crudoRef: null,
        durationMinutes: null,
        startedAt: new Date(T0),
        endedAt: null,
        waitingSince: null,
        lastHeartbeatAt: null,
        errorMessage: null,
        pipelineConfig: {},
        createdAt: new Date(T0),
        updatedAt: new Date(T0),
        ...over,
    };
}

/** Store de sala mínimo: el endpoint de chat sólo usa findTransmission. */
function makeRoomStore(txs: TransmissionRow[]): LiveRoomStore {
    return {
        findTransmission: async (tenantId, transmissionId) =>
            txs.find(
                (t) => t.id === transmissionId && t.tenantId === tenantId,
            ) ?? null,
        programName: async () => null,
        findRecording: async () => null,
        listRecordingSegments: async () => [],
        listTranscriptSegments: async () => [],
        listMoments: async () => [],
        listClips: async () => [],
        findPersons: async () => [],
        insertMoment: async () => {
            throw new Error('no usado por /chat');
        },
        insertClip: async () => {
            throw new Error('no usado por /chat');
        },
    };
}

/** Inserta un mensaje de chat en el memory store. */
async function seedChat(
    chatStore: MemoryChatStore,
    tenantId: string,
    transmissionId: string,
    n: number,
    opts: { platform?: string; fromMs?: number; stepMs?: number } = {},
): Promise<void> {
    const from = opts.fromMs ?? 0;
    const step = opts.stepMs ?? 1_000;
    for (let i = 0; i < n; i++) {
        await chatStore.insertMessage({
            tenantId,
            transmissionId,
            platform: opts.platform ?? 'twitch',
            externalId: `ext-${i}`,
            author: `user${i % 4}`,
            authorId: `uid-${i % 4}`,
            text: `mensaje ${i}`,
            sentAt: new Date(T0 + from + i * step),
            receivedAt: new Date(T0 + from + i * step),
            offsetMs: from + i * step,
        });
    }
}

let server: Server;
let baseUrl: string;
let chatStore: MemoryChatStore;
let transmissions: TransmissionRow[];

beforeEach(async () => {
    transmissions = [
        makeTx(),
        makeTx({ id: TX_FOREIGN, tenantId: TENANT_B }),
        makeTx({ id: TX_UPLOAD, streamUrl: null, source: 'vod_upload' }),
    ];
    chatStore = createMemoryChatStore();
    liveRouteDeps.store = makeRoomStore(transmissions);
    liveRouteDeps.chatStore = chatStore;

    const app = express();
    app.use(express.json());
    app.use('/api/live', liveRouter);
    server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    liveRouteDeps.store = undefined;
    liveRouteDeps.chatStore = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

const authHeaders = (tenant?: string) =>
    tenant ? { 'x-test-tenant': tenant } : {};

const chatUrl = (id: string, qs = '') =>
    `${baseUrl}/api/live/transmissions/${id}/chat${qs}`;

// ─── GET /api/live/transmissions/:id/chat ─────────────────────────────────────

describe('GET /api/live/transmissions/:id/chat', () => {
    it('sin autenticación → 401', async () => {
        const res = await fetch(chatUrl(TX_LIVE));
        expect(res.status).toBe(401);
    });

    it('transmisión de otro tenant → 404 sin filtrar datos', async () => {
        await seedChat(chatStore, TENANT_B, TX_FOREIGN, 3);
        const res = await fetch(chatUrl(TX_FOREIGN), {
            headers: authHeaders(TENANT_A),
        });
        expect(res.status).toBe(404);
        const body = JSON.stringify(await res.json());
        expect(body).not.toContain(TX_FOREIGN);
        expect(body).not.toContain('mensaje');
    });

    it('200 con mensajes ASC y metadatos de soporte (twitch → supported)', async () => {
        await seedChat(chatStore, TENANT_A, TX_LIVE, 5);
        // Ruido de otra tx/tenant: jamás debe aparecer.
        await seedChat(chatStore, TENANT_A, TX_UPLOAD, 2);
        await seedChat(chatStore, TENANT_B, TX_FOREIGN, 2);

        const res = await fetch(chatUrl(TX_LIVE), {
            headers: authHeaders(TENANT_A),
        });
        expect(res.status).toBe(200);
        const json = await res.json();

        expect(json.chat).toEqual({ platform: 'twitch', supported: true });
        expect(json.hasMore).toBe(false);
        expect(json.messages).toHaveLength(5);
        // ASC por sentAt: el primer mensaje es el más viejo.
        expect(json.messages[0]).toMatchObject({
            platform: 'twitch',
            externalId: 'ext-0',
            author: 'user0',
            text: 'mensaje 0',
            offsetMs: 0,
        });
        expect(json.messages[4].externalId).toBe('ext-4');
        // sentAt serializado ISO.
        expect(json.messages[0].sentAt).toBe(new Date(T0).toISOString());
    });

    it('limit recorta y hasMore avisa que queda historial', async () => {
        await seedChat(chatStore, TENANT_A, TX_LIVE, 5);
        const res = await fetch(chatUrl(TX_LIVE, '?limit=3'), {
            headers: authHeaders(TENANT_A),
        });
        expect(res.status).toBe(200);
        const json = await res.json();
        // Los últimos 3 (más recientes), ASC.
        expect(json.messages.map((m: { externalId: string }) => m.externalId))
            .toEqual(['ext-2', 'ext-3', 'ext-4']);
        expect(json.hasMore).toBe(true);
    });

    it('before=ISO devuelve sólo mensajes anteriores (cursor hacia atrás)', async () => {
        await seedChat(chatStore, TENANT_A, TX_LIVE, 5);
        const cursor = new Date(T0 + 2_000).toISOString();
        const res = await fetch(
            chatUrl(TX_LIVE, `?before=${encodeURIComponent(cursor)}`),
            { headers: authHeaders(TENANT_A) },
        );
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.messages.map((m: { externalId: string }) => m.externalId))
            .toEqual(['ext-0', 'ext-1']);
        expect(json.hasMore).toBe(false);
    });

    it('limit inválido → 400', async () => {
        for (const bad of ['0', '501', 'abc', '2.5']) {
            const res = await fetch(chatUrl(TX_LIVE, `?limit=${bad}`), {
                headers: authHeaders(TENANT_A),
            });
            expect(res.status).toBe(400);
        }
    });

    it('before inválido → 400', async () => {
        const res = await fetch(chatUrl(TX_LIVE, '?before=no-es-fecha'), {
            headers: authHeaders(TENANT_A),
        });
        expect(res.status).toBe(400);
    });

    it('beforeId sin before → 400', async () => {
        const res = await fetch(chatUrl(TX_LIVE, '?beforeId=mem-000000000001'), {
            headers: authHeaders(TENANT_A),
        });
        expect(res.status).toBe(400);
    });

    it('cursor compuesto: before+beforeId recupera filas que empatan en sent_at', async () => {
        // Dos filas con el MISMO sent_at — el desempate es por id.
        const sameTs = new Date(T0 + 5_000);
        for (const ext of ['tie-a', 'tie-b']) {
            await chatStore.insertMessage({
                tenantId: TENANT_A,
                transmissionId: TX_LIVE,
                platform: 'twitch',
                externalId: ext,
                author: 'u',
                authorId: 'uid-u',
                text: `empate ${ext}`,
                sentAt: sameTs,
                receivedAt: sameTs,
                offsetMs: 5_000,
            });
        }

        // Página 1 (limit=1): la fila de id mayor primero (DESC, id tiebreak).
        const res1 = await fetch(chatUrl(TX_LIVE, '?limit=1'), {
            headers: authHeaders(TENANT_A),
        });
        const j1 = await res1.json();
        expect(j1.messages).toHaveLength(1);
        expect(j1.hasMore).toBe(true);
        const last = j1.messages[0];
        expect(last.externalId).toBe('tie-b');
        expect(last.id).toBeTruthy();
        expect(last.sentAt).toBe(sameTs.toISOString());

        // Cursor legacy (before solo): el empate se pierde — comportamiento
        // documentado, motivo de existir beforeId.
        const resLegacy = await fetch(
            chatUrl(TX_LIVE, `?before=${encodeURIComponent(last.sentAt)}`),
            { headers: authHeaders(TENANT_A) },
        );
        expect((await resLegacy.json()).messages).toEqual([]);

        // Cursor compuesto: la fila que empataba llega en la página 2.
        const res2 = await fetch(
            chatUrl(
                TX_LIVE,
                `?before=${encodeURIComponent(last.sentAt)}&beforeId=${encodeURIComponent(last.id)}`,
            ),
            { headers: authHeaders(TENANT_A) },
        );
        const j2 = await res2.json();
        expect(j2.messages.map((m: { externalId: string }) => m.externalId))
            .toEqual(['tie-a']);
        expect(j2.hasMore).toBe(false);
    });

    it('fuente sin ingester (upload) → supported=false, estado vacío honesto', async () => {
        const res = await fetch(chatUrl(TX_UPLOAD), {
            headers: authHeaders(TENANT_A),
        });
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.chat).toEqual({ platform: 'upload', supported: false });
        expect(json.messages).toEqual([]);
        expect(json.hasMore).toBe(false);
    });

    it('fuente hls genérica → supported=false aunque haya rows legacy', async () => {
        transmissions.push(
            makeTx({
                id: '00000000-0000-4000-8000-0000000000f4',
                streamUrl: 'https://cdn.example.com/live.m3u8',
            }),
        );
        await seedChat(
            chatStore,
            TENANT_A,
            '00000000-0000-4000-8000-0000000000f4',
            2,
        );
        const res = await fetch(
            chatUrl('00000000-0000-4000-8000-0000000000f4'),
            { headers: authHeaders(TENANT_A) },
        );
        const json = await res.json();
        // supported refleja el registry, no la presencia de filas.
        expect(json.chat.supported).toBe(false);
        expect(json.messages).toHaveLength(2);
    });
});
