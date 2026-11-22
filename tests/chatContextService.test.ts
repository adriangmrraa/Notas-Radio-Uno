/**
 * Tests de `chatContextService` + integración en `analysisEngineService`
 * (F1.4 — chat como input del analysisEngine con boost por picos).
 *
 *   - `buildSegmentChatContext`: agregación stats+mensajes, spike windows,
 *     muestra top-reacción vs primeros N, null cuando no hubo ingesta.
 *   - `formatChatContextBlock`: sección AUDIENCE CHAT, framing, cap de chars.
 *   - `applyChatBoost` / `markChatSpikeReason`: boost determinístico sólo
 *     en moments que solapan la ventana con spike, tope 1.0, tag en reason.
 *   - `createChatContextProvider` sobre memory store: rango + ventana previa.
 *   - `processRecordingSegment`: analyze recibe `chatContext` con chat,
 *     moments boosteados, regresión idéntica sin chat.
 *   - `ANALYSIS_WINDOW_PROMPT`: sección y regla de oro sólo con chatContext.
 */
import { describe, expect, it, vi } from 'vitest';

import type { DiarizedTranscription } from '../src/shared/types.js';
import {
    ANALYSIS_WINDOW_PROMPT,
    createAnalysisEngineService,
    type AnalysisResult,
    type EngineRecording,
    type EngineRecordingSegment,
    type EngineTransmission,
} from '../src/server/services/analysisEngineService';
import {
    applyChatBoost,
    buildSegmentChatContext,
    CHAT_CONTEXT_MAX_CHARS,
    CHAT_SPIKE_REASON_TAG,
    createChatContextProvider,
    formatChatContextBlock,
    markChatSpikeReason,
    type ChatSegmentMessage,
    type SegmentChatContext,
} from '../src/server/services/chatContextService';
import type { ChatWindowStatsRow } from '../src/server/services/chatIngestionService';
import { createTransmissionSegmentsService } from '../src/server/services/transmissionSegmentsService';
import { createMemoryAnalysisEngineStore } from './helpers/memoryAnalysisEngineStore';
import { createMemoryChatContextStore } from './helpers/memoryChatContextStore';
import { createMemorySegmentsStore } from './helpers/memorySegmentsStore';

const T_A = 'tenant-a';
const TX_1 = 'tx-1';
const W = 60_000;

function statsRow(over: Partial<ChatWindowStatsRow> = {}): ChatWindowStatsRow {
    return {
        windowStartMs: W,
        windowEndMs: 2 * W,
        msgCount: 10,
        uniqueAuthors: 6,
        emoteDensity: 0.3,
        repeatedPhraseCount: 2,
        topAuthors: [{ author: 'ana', count: 5 }],
        spike: false,
        zScore: null,
        ...over,
    };
}

function chatMsg(over: Partial<ChatSegmentMessage> = {}): ChatSegmentMessage {
    return {
        author: 'user1',
        authorId: 'u1',
        text: 'hola',
        offsetMs: 70_000,
        ...over,
    };
}

// ─── buildSegmentChatContext ────────────────────────────────────────────────

describe('buildSegmentChatContext', () => {
    it('sin stats, mensajes ni ventana previa → null (sin ingesta)', () => {
        expect(
            buildSegmentChatContext({ stats: [], prevStats: null, messages: [] }),
        ).toBeNull();
    });

    it('agrega stats del rango: msgCount, uniqueAuthors, emoteDensity ponderada, topAuthors', () => {
        const ctx = buildSegmentChatContext({
            stats: [
                statsRow({ msgCount: 40, uniqueAuthors: 20, emoteDensity: 0.5, repeatedPhraseCount: 7 }),
                statsRow({ windowStartMs: 2 * W, windowEndMs: 3 * W, msgCount: 10, uniqueAuthors: 5, emoteDensity: 0.1, repeatedPhraseCount: 1 }),
            ],
            prevStats: null,
            messages: [],
        })!;
        expect(ctx.msgCount).toBe(50);
        expect(ctx.uniqueAuthors).toBe(25);
        // ponderada por msg_count: (0.5*40 + 0.1*10)/50
        expect(ctx.emoteDensity).toBeCloseTo(0.42, 2);
        expect(ctx.repeatedPhraseCount).toBe(8);
        expect(ctx.spike).toBe(false);
        expect(ctx.sampleMessages).toEqual([]);
    });

    it('la muestra de mensajes puede elevar msgCount si las stats aún no cerraron', () => {
        // Race real: el segmento cierra y la fila de stats de su ventana
        // todavía no existe — los mensajes persistidos sí están.
        const ctx = buildSegmentChatContext({
            stats: [],
            prevStats: statsRow({ windowStartMs: 0, windowEndMs: W }),
            messages: [chatMsg(), chatMsg({ offsetMs: 71_000 }), chatMsg({ offsetMs: 72_000 })],
        })!;
        expect(ctx.msgCount).toBe(3);
        expect(ctx.uniqueAuthors).toBe(1);
        expect(ctx.prevSpike).toBe(false);
    });

    it('ventanas con spike → spike=true, spikeScore=máx z finito, spikeWindows', () => {
        const ctx = buildSegmentChatContext({
            stats: [
                statsRow({ spike: true, zScore: 4.2 }),
                statsRow({ windowStartMs: 2 * W, windowEndMs: 3 * W, spike: false, zScore: 1.1 }),
            ],
            prevStats: statsRow({ windowStartMs: 0, windowEndMs: W, spike: true, zScore: 3.0 }),
            messages: [chatMsg()],
        })!;
        expect(ctx.spike).toBe(true);
        expect(ctx.spikeScore).toBeCloseTo(4.2);
        expect(ctx.spikeWindows).toEqual([{ startMs: W, endMs: 2 * W }]);
        expect(ctx.prevSpike).toBe(true);
    });

    it('spike con z=null (∞ persistido) → spikeScore null (intensidad máxima en boost)', () => {
        const ctx = buildSegmentChatContext({
            stats: [statsRow({ spike: true, zScore: null })],
            prevStats: null,
            messages: [chatMsg()],
        })!;
        expect(ctx.spike).toBe(true);
        expect(ctx.spikeScore).toBeNull();
    });

    it('muestra: con spike prioriza top-reacción; sin spike los primeros N', () => {
        const messages = [
            chatMsg({ text: 'buen dato', offsetMs: 61_000 }),
            chatMsg({ text: 'GOOOL NO PUEDO SER!!!', offsetMs: 62_000 }),
            chatMsg({ text: 'interesante', offsetMs: 63_000 }),
            chatMsg({ text: 'LETS GO :fire: :fire:', offsetMs: 64_000 }),
            chatMsg({ text: 'ok', offsetMs: 65_000 }),
            chatMsg({ text: 'mas', offsetMs: 66_000 }),
        ];
        const withSpike = buildSegmentChatContext({
            stats: [statsRow({ spike: true, zScore: 3 })],
            prevStats: null,
            messages,
        })!;
        expect(withSpike.sampleMessages[0].text).toContain('GOOOL');
        expect(withSpike.sampleMessages.map((m) => m.text)).toContain('LETS GO :fire: :fire:');

        const calm = buildSegmentChatContext({
            stats: [statsRow({ spike: false })],
            prevStats: null,
            messages,
        })!;
        expect(calm.sampleMessages).toHaveLength(5);
        expect(calm.sampleMessages[0].text).toBe('buen dato');
    });
});

// ─── formatChatContextBlock ─────────────────────────────────────────────────

describe('formatChatContextBlock', () => {
    const BASE: SegmentChatContext = {
        msgCount: 42,
        uniqueAuthors: 17,
        emoteDensity: 0.31,
        repeatedPhraseCount: 6,
        topAuthors: [
            { author: 'ana', count: 12 },
            { author: 'bob', count: 9 },
        ],
        spike: false,
        spikeScore: null,
        spikeWindows: [],
        prevSpike: false,
        sampleMessages: [
            { author: 'ana', text: 'vamos' },
            { author: 'bob', text: 'dale' },
        ],
    };

    it('incluye el header con el framing señal/no-hechos y la línea de stats', () => {
        const block = formatChatContextBlock(BASE);
        expect(block).toContain('AUDIENCE CHAT');
        expect(block).toContain('NUNCA fuente de hechos');
        expect(block).toContain('mensajes: 42');
        expect(block).toContain('autores únicos: 17');
        expect(block).toContain('ana (12)');
        expect(block).toContain('· ana: vamos');
        expect(block).not.toContain('SPIKE');
    });

    it('con spike declara la reacción fuerte y la regla transcript-manda', () => {
        const block = formatChatContextBlock({
            ...BASE,
            spike: true,
            spikeScore: 4.2,
            spikeWindows: [{ startMs: W, endMs: 2 * W }],
            prevSpike: true,
        });
        expect(block).toContain('SPIKE DE CHAT (z=4.2)');
        expect(block).toContain('transcripción manda');
        expect(block).toContain('ventana anterior también tuvo pico');
    });

    it('respeta el cap de chars con muestras largas', () => {
        const big: SegmentChatContext = {
            ...BASE,
            sampleMessages: Array.from({ length: 50 }, (_, i) => ({
                author: `u${i}`,
                text: 'x'.repeat(300),
            })),
        };
        const block = formatChatContextBlock(big);
        expect(block.length).toBeLessThanOrEqual(CHAT_CONTEXT_MAX_CHARS);
    });
});

// ─── applyChatBoost / markChatSpikeReason ───────────────────────────────────

describe('applyChatBoost', () => {
    const SPIKED: SegmentChatContext = {
        msgCount: 100,
        uniqueAuthors: 30,
        emoteDensity: 0.8,
        repeatedPhraseCount: 9,
        topAuthors: [],
        spike: true,
        spikeScore: 5,
        spikeWindows: [{ startMs: W, endMs: 2 * W }],
        prevSpike: false,
        sampleMessages: [],
    };

    it('sin contexto o sin spike → score intacto y chatSpike=false', () => {
        expect(applyChatBoost({ startMs: 61_000, endMs: 62_000, score: 0.7 }, null)).toEqual({
            score: 0.7,
            chatSpike: false,
        });
        expect(
            applyChatBoost(
                { startMs: 61_000, endMs: 62_000, score: 0.7 },
                { ...SPIKED, spike: false },
            ),
        ).toEqual({ score: 0.7, chatSpike: false });
    });

    it('moment dentro de la ventana con spike → boost y chatSpike=true', () => {
        // intensidad = 5/5 = 1 → 0.6 * 1.25 = 0.75
        const r = applyChatBoost({ startMs: 61_000, endMs: 62_000, score: 0.6 }, SPIKED);
        expect(r.chatSpike).toBe(true);
        expect(r.score).toBe(0.75);
    });

    it('moment FUERA de la ventana con spike → no boost (la señal es de la ventana)', () => {
        const r = applyChatBoost({ startMs: 125_000, endMs: 126_000, score: 0.6 }, SPIKED);
        expect(r).toEqual({ score: 0.6, chatSpike: false });
    });

    it('tope 1.0 y base 0.5 cuando el modelo no da score', () => {
        expect(
            applyChatBoost({ startMs: 61_000, endMs: 62_000, score: 0.95 }, SPIKED).score,
        ).toBe(1);
        expect(
            applyChatBoost({ startMs: 61_000, endMs: 62_000, score: null }, SPIKED).score,
        ).toBe(0.625); // 0.5 * 1.25
    });

    it('spikeScore null → intensidad 1; z chico → piso 0.2', () => {
        expect(
            applyChatBoost(
                { startMs: 61_000, endMs: 62_000, score: 0.8 },
                { ...SPIKED, spikeScore: null },
            ).score,
        ).toBe(1);
        expect(
            applyChatBoost(
                { startMs: 61_000, endMs: 62_000, score: 0.8 },
                { ...SPIKED, spikeScore: 0.5 },
            ).score,
        ).toBeCloseTo(0.84, 3); // 0.8 * (1 + 0.25*0.2)
    });
});

describe('markChatSpikeReason', () => {
    it('sufija el tag editorial grepeable', () => {
        expect(markChatSpikeReason('declaración fuerte')).toBe(
            `declaración fuerte · ${CHAT_SPIKE_REASON_TAG}`,
        );
        expect(markChatSpikeReason(null)).toContain(CHAT_SPIKE_REASON_TAG);
    });
});

// ─── createChatContextProvider ──────────────────────────────────────────────

describe('createChatContextProvider', () => {
    it('consulta stats del rango + la ventana previa y mensajes del rango, tenant-scoped', async () => {
        const store = createMemoryChatContextStore({
            stats: [
                // previa (windowEnd <= startMs)
                {
                    tenantId: T_A,
                    transmissionId: TX_1,
                    windowStartMs: 0,
                    windowEndMs: W,
                    msgCount: 30,
                    uniqueAuthors: 9,
                    emoteDensity: 0.4,
                    repeatedPhraseCount: 2,
                    topAuthors: [],
                    spike: true,
                    zScore: 3.3,
                },
                // del segmento
                {
                    tenantId: T_A,
                    transmissionId: TX_1,
                    windowStartMs: W,
                    windowEndMs: 2 * W,
                    msgCount: 12,
                    uniqueAuthors: 8,
                    emoteDensity: 0.2,
                    repeatedPhraseCount: 1,
                    topAuthors: [],
                    spike: false,
                    zScore: null,
                },
                // de OTRO tenant — no puede entrar al contexto
                {
                    tenantId: 'tenant-b',
                    transmissionId: TX_1,
                    windowStartMs: W,
                    windowEndMs: 2 * W,
                    msgCount: 999,
                    uniqueAuthors: 99,
                    emoteDensity: 9,
                    repeatedPhraseCount: 99,
                    topAuthors: [],
                    spike: true,
                    zScore: 99,
                },
            ],
            messages: [
                { tenantId: T_A, transmissionId: TX_1, author: 'a', authorId: 'a1', text: 'en rango', offsetMs: W + 5_000 },
                { tenantId: T_A, transmissionId: TX_1, author: 'b', authorId: 'b1', text: 'fuera de rango', offsetMs: 5_000 },
                { tenantId: 'tenant-b', transmissionId: TX_1, author: 'x', authorId: 'x1', text: 'ajeno', offsetMs: W + 6_000 },
            ],
        });
        const provider = createChatContextProvider(store);

        const ctx = await provider.getSegmentChatContext(T_A, TX_1, W, 2 * W)!;
        expect(ctx).not.toBeNull();
        expect(ctx!.msgCount).toBe(12); // sólo la ventana del segmento
        expect(ctx!.uniqueAuthors).toBe(8);
        expect(ctx!.prevSpike).toBe(true); // la ventana previa tuvo spike
        expect(ctx!.spike).toBe(false);
        expect(ctx!.sampleMessages).toEqual([{ author: 'a', text: 'en rango' }]);
        // Toda llamada al store va tenant-scoped.
        expect(store.calls.every((c) => c.tenantId === T_A)).toBe(true);
    });

    it('sin filas ni mensajes → null (regresión a comportamiento sin chat)', async () => {
        const provider = createChatContextProvider(createMemoryChatContextStore());
        expect(await provider.getSegmentChatContext(T_A, TX_1, 0, W)).toBeNull();
    });
});

// ─── Integración: processRecordingSegment con chat ──────────────────────────

const REC_1 = 'rec-1';
const BASE_TX: EngineTransmission = { id: TX_1, tenantId: T_A, status: 'live', programId: null };
const BASE_REC: EngineRecording = {
    id: REC_1,
    tenantId: T_A,
    transmissionId: TX_1,
    storagePrefix: `${T_A}/${TX_1}`,
    status: 'completed',
};

function recSeg(): EngineRecordingSegment {
    return {
        id: 'rs-0',
        tenantId: T_A,
        recordingId: REC_1,
        sequence: 0,
        startMs: W,
        endMs: 2 * W,
        fileRef: 'seg-00000.mp4',
        status: 'active',
    };
}

const DIARIZED: DiarizedTranscription = {
    text: 'Y ahí anunció el dato.',
    diarizedText: '[A]: Y ahí anunció el dato.',
    speakerCount: 1,
    utterances: [{ speaker: 'A', text: 'Y ahí anunció el dato.', start: 5_000, end: 7_000 }],
    provider: 'assemblyai',
};

const ANALYSIS: AnalysisResult = {
    segments: [],
    moments: [
        { startMs: 65_000, endMs: 67_000, title: 'Anuncia el dato', reason: 'anticipo fuerte', score: 0.6 },
        { startMs: 119_000, endMs: 119_500, title: 'Cierre', reason: null, score: 0.4 },
    ],
    quotes: [],
};

function makeEngineWithChat(chatContext: SegmentChatContext | null) {
    const { store, state } = createMemoryAnalysisEngineStore({
        transmissions: [BASE_TX],
        recordings: [BASE_REC],
        recordingSegments: [recSeg()],
    });
    const { store: segmentsStore } = createMemorySegmentsStore();
    const getSegmentChatContext = vi.fn(async () => chatContext);
    const analyze = vi.fn(async () => ANALYSIS);
    const service = createAnalysisEngineService(store, {
        extractAudio: async () => '/tmp/audio.mp3',
        transcribe: async () => DIARIZED,
        analyze,
        alerts: async () => [],
        segments: createTransmissionSegmentsService(segmentsStore),
        chatContext: { getSegmentChatContext },
    });
    return { service, state, analyze, getSegmentChatContext };
}

const PROCESS = { tenantId: T_A, transmissionId: TX_1, recordingId: REC_1, sequence: 0 };

describe('processRecordingSegment — chat como input del analyzer (F1.4)', () => {
    const SPIKED_CTX: SegmentChatContext = {
        msgCount: 88,
        uniqueAuthors: 25,
        emoteDensity: 0.9,
        repeatedPhraseCount: 12,
        topAuthors: [{ author: 'ana', count: 20 }],
        spike: true,
        spikeScore: 5,
        spikeWindows: [{ startMs: W, endMs: 2 * W }],
        prevSpike: false,
        sampleMessages: [{ author: 'ana', text: 'GOOOL' }],
    };

    it('consulta el provider en el rango del segmento y pasa el bloque al analyze', async () => {
        const { service, analyze, getSegmentChatContext } = makeEngineWithChat(SPIKED_CTX);

        await service.processRecordingSegment(PROCESS);

        expect(getSegmentChatContext).toHaveBeenCalledWith(T_A, TX_1, W, 2 * W);
        const input = analyze.mock.calls[0][0];
        expect(input.chatContext).toContain('AUDIENCE CHAT');
        expect(input.chatContext).toContain('mensajes: 88');
        expect(input.chatContext).toContain('SPIKE DE CHAT');
    });

    it('moments que solapan la ventana con spike: score boosteado + tag en reason', async () => {
        const { service, state } = makeEngineWithChat(SPIKED_CTX);

        const res = await service.processRecordingSegment(PROCESS);

        expect(res.chatSpike).toBe(true);
        // moment 1 (65-67s) solapa la ventana 60-120s → 0.6*1.25 = 0.75 + tag
        expect(state.moments[0]).toMatchObject({
            score: 0.75,
            reason: `anticipo fuerte · ${CHAT_SPIKE_REASON_TAG}`,
        });
        // moment 2 (119-119.5s) también solapa → 0.4*1.25 = 0.5 + tag
        expect(state.moments[1].score).toBe(0.5);
        expect(state.moments[1].reason).toContain(CHAT_SPIKE_REASON_TAG);
    });

    it('REGRESIÓN sin chat: chatContext undefined y moments idénticos al analyzer', async () => {
        const { service, state, analyze, getSegmentChatContext } = makeEngineWithChat(null);

        const res = await service.processRecordingSegment(PROCESS);

        expect(res.chatSpike).toBe(false);
        expect(getSegmentChatContext).toHaveBeenCalled(); // consultó, vino null
        expect(analyze.mock.calls[0][0].chatContext).toBeUndefined();
        expect(state.moments[0]).toMatchObject({ score: 0.6, reason: 'anticipo fuerte' });
        expect(state.moments[1]).toMatchObject({ score: 0.4, reason: null });
    });

    it('provider que falla → degrada a sin-chat sin romper el segmento', async () => {
        const { store, state } = createMemoryAnalysisEngineStore({
            transmissions: [BASE_TX],
            recordings: [BASE_REC],
            recordingSegments: [recSeg()],
        });
        const { store: segmentsStore } = createMemorySegmentsStore();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const analyze = vi.fn(async () => ANALYSIS);
        const service = createAnalysisEngineService(store, {
            extractAudio: async () => '/tmp/audio.mp3',
            transcribe: async () => DIARIZED,
            analyze,
            alerts: async () => [],
            segments: createTransmissionSegmentsService(segmentsStore),
            chatContext: {
                getSegmentChatContext: async () => {
                    throw new Error('db caída');
                },
            },
        });

        const res = await service.processRecordingSegment(PROCESS);

        expect(res.chatSpike).toBe(false);
        expect(analyze.mock.calls[0][0].chatContext).toBeUndefined();
        expect(state.moments[0].score).toBe(0.6);
        warnSpy.mockRestore();
    });
});

// ─── ANALYSIS_WINDOW_PROMPT ─────────────────────────────────────────────────

describe('ANALYSIS_WINDOW_PROMPT', () => {
    it('con chatContext incluye la sección AUDIENCE CHAT y la regla de oro', () => {
        const prompt = ANALYSIS_WINDOW_PROMPT(
            '[0-1000ms] A: hola',
            undefined,
            'AUDIENCE CHAT — reacción de la audiencia\n- mensajes: 10',
        );
        expect(prompt).toContain('AUDIENCE CHAT — reacción de la audiencia');
        expect(prompt).toContain('señal de');
        expect(prompt).toContain('transcripción manda, el chat pondera');
    });

    it('sin chatContext NO menciona el chat (regresión del prompt)', () => {
        const prompt = ANALYSIS_WINDOW_PROMPT('[0-1000ms] A: hola');
        expect(prompt).not.toContain('AUDIENCE CHAT');
        expect(prompt).not.toContain('audiencia');
    });
});
