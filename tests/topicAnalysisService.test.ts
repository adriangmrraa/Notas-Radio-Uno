/**
 * Tests del servicio de confirmación en 2 fases (`topicAnalysisService`).
 *
 * Deterministas: store en memoria con los mismos filtros por tenant+scope
 * que la implementación drizzle, y `callModel` stubbed — no corre el
 * provider real, ni DB, ni APIs externas.
 *
 * Cubre la regla de 2 fases (docs/ARCHITECTURE.md): completed+newsworthy
 * con confidence high publica al toque; medium/low va a
 * `topic_pending_confirmations`; al volver completed se confirma; al
 * volver ongoing es `retakenTopics` (falso positivo evitado).
 */
import { describe, expect, it, vi } from 'vitest';

import {
    createTopicAnalysisService,
    topicsSimilar,
    type AnalyzeTopicsInput,
    type TopicAnalysisModelFn,
} from '../src/server/services/topicAnalysisService';
import { createMemoryTopicAnalysisStore } from './helpers/memoryTopicAnalysisStore';

const T_A = 'tenant-a';
const T_B = 'tenant-b';

function seg(over: Record<string, unknown> = {}) {
    return {
        topic: 'Obra en ruta 11',
        summary: 'Anuncio de obra en la ruta 11',
        status: 'completed',
        newsworthy: true,
        suggestedNotes: 1,
        confidence: 'high',
        startText: 'primera frase',
        endText: 'última frase',
        ...over,
    };
}

function modelReturning(payload: unknown): TopicAnalysisModelFn {
    return vi.fn(async () =>
        typeof payload === 'string' ? payload : JSON.stringify(payload),
    );
}

function makeService(opts: {
    pending?: { tenantId: string; transmissionId: string | null; topic: string }[];
    model?: TopicAnalysisModelFn;
} = {}) {
    const { store, state } = createMemoryTopicAnalysisStore({
        pending: opts.pending,
    });
    const service = createTopicAnalysisService(store, {
        callModel: opts.model ?? modelReturning({ segments: [], ongoingTopic: null, reason: 'nada' }),
    });
    return { service, state };
}

const BASE_INPUT: AnalyzeTopicsInput = {
    tenantId: T_A,
    transmissionId: 'tx-1',
    fullTranscription: 'habla de la obra en la ruta 11 durante varios minutos',
    latestChunk: 'pasemos a otra cosa',
};

describe('analyzeTopicSegments — regla de 2 fases', () => {
    it('a) completed+newsworthy+high en primera detección → publish', async () => {
        const { service, state } = makeService({
            model: modelReturning({
                segments: [seg({ confidence: 'high' })],
                ongoingTopic: null,
                reason: 'tema cerrado',
            }),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        expect(result.recommendation).toBe('publish');
        expect(result.hasCompletedTopics).toBe(true);
        expect(result.completedSegments.map((s) => s.topic)).toContain('Obra en ruta 11');
        expect(result.newPendingConfirmation).toEqual([]);
        // Estado pendiente persistido vacío (nada quedó esperando).
        expect(state.rows).toEqual([]);
    });

    it('b) completed+newsworthy+medium en primera detección → wait + pending', async () => {
        const { service, state } = makeService({
            model: modelReturning({
                segments: [seg({ confidence: 'medium' })],
                ongoingTopic: null,
                reason: 'posiblemente terminado',
            }),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        expect(result.recommendation).toBe('wait');
        expect(result.hasCompletedTopics).toBe(false);
        expect(result.completedSegments).toEqual([]);
        expect(result.newPendingConfirmation).toEqual(['Obra en ruta 11']);
        // Persistido en el store para la ronda siguiente (no en memoria).
        expect(state.rows).toEqual([
            { tenantId: T_A, transmissionId: 'tx-1', topic: 'Obra en ruta 11' },
        ]);
    });

    it('c) pendiente que vuelve completed → CONFIRMADO, sale del pending', async () => {
        const { service, state } = makeService({
            pending: [
                { tenantId: T_A, transmissionId: 'tx-1', topic: 'Obra en ruta 11' },
            ],
            model: modelReturning({
                segments: [seg({ confidence: 'low' })], // hasta low confirma si ya estaba pendiente
                ongoingTopic: null,
                reason: 'confirmado en segunda ronda',
            }),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        expect(result.recommendation).toBe('publish');
        expect(result.hasCompletedTopics).toBe(true);
        expect(result.completedSegments.map((s) => s.topic)).toContain('Obra en ruta 11');
        expect(result.newPendingConfirmation).toEqual([]);
        expect(state.rows).toEqual([]);
    });

    it('d) pendiente que vuelve ongoing → retakenTopics, no se publica', async () => {
        const { service, state } = makeService({
            pending: [
                { tenantId: T_A, transmissionId: 'tx-1', topic: 'Inflación de alimentos' },
            ],
            model: modelReturning({
                segments: [
                    seg({
                        topic: 'Inflación de alimentos',
                        status: 'ongoing',
                        confidence: 'medium',
                    }),
                ],
                ongoingTopic: 'Inflación de alimentos',
                reason: 'retomaron el tema',
            }),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        expect(result.recommendation).toBe('wait');
        expect(result.hasCompletedTopics).toBe(false);
        expect(result.retakenTopics).toEqual(['Inflación de alimentos']);
        expect(result.completedSegments).toEqual([]);
        expect(state.rows).toEqual([]);
    });

    it('e) alreadyPublishedTopics no se repite como tema a publicar', async () => {
        const { service, state } = makeService({
            model: modelReturning({
                segments: [seg({ topic: 'Obra en ruta 11', confidence: 'high' })],
                ongoingTopic: null,
                reason: 'la IA lo detectó pero ya se publicó',
            }),
        });

        const result = await service.analyzeTopicSegments({
            ...BASE_INPUT,
            alreadyPublishedTopics: ['Obra ruta 11'],
        });

        expect(result.recommendation).toBe('wait');
        expect(result.hasCompletedTopics).toBe(false);
        expect(result.completedSegments).toEqual([]);
        expect(result.newPendingConfirmation).toEqual([]);
        expect(state.rows).toEqual([]);
    });

    it('g) aislamiento multi-tenant: no lee ni escribe filas de otro tenant', async () => {
        const { service, state } = makeService({
            pending: [
                { tenantId: T_B, transmissionId: 'tx-1', topic: 'Tema del tenant B' },
                { tenantId: T_A, transmissionId: 'tx-9', topic: 'Tema de otra tx del tenant A' },
                { tenantId: T_A, transmissionId: 'tx-1', topic: 'Inflación de alimentos' },
            ],
            model: modelReturning({
                segments: [seg({ confidence: 'medium' })],
                ongoingTopic: null,
                reason: 'posiblemente terminado',
            }),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        // Solo ve el pending de SU scope (tenant A + tx-1).
        expect(result.newPendingConfirmation).toContain('Obra en ruta 11');
        expect(result.retakenTopics).toEqual([]);

        // Toda llamada al store fue con tenantId de A.
        expect(state.calls.length).toBeGreaterThan(0);
        for (const call of state.calls) {
            expect(call.tenantId).toBe(T_A);
        }

        // El replace borró solo el scope tx-1 de A; quedaron las filas ajenas
        // y la de A en otra transmisión.
        expect(state.rows).toEqual([
            { tenantId: T_B, transmissionId: 'tx-1', topic: 'Tema del tenant B' },
            { tenantId: T_A, transmissionId: 'tx-9', topic: 'Tema de otra tx del tenant A' },
            { tenantId: T_A, transmissionId: 'tx-1', topic: 'Obra en ruta 11' },
        ]);
    });

    it('h) JSON inválido de la IA → resultado degradado sin throw', async () => {
        const { service, state } = makeService({
            pending: [
                { tenantId: T_A, transmissionId: 'tx-1', topic: 'Inflación de alimentos' },
            ],
            model: modelReturning('esto no es json {{{'),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        expect(result.recommendation).toBe('wait');
        expect(result.hasCompletedTopics).toBe(false);
        expect(result.reason.length).toBeGreaterThan(0);
        // Una ronda fallida NO pisa el estado pendiente.
        expect(state.rows).toEqual([
            { tenantId: T_A, transmissionId: 'tx-1', topic: 'Inflación de alimentos' },
        ]);
    });

    it('h2) error del provider → resultado degradado sin throw', async () => {
        const { service } = makeService({
            model: vi.fn(async () => {
                throw new Error('provider caído');
            }),
        });

        const result = await service.analyzeTopicSegments(BASE_INPUT);

        expect(result.recommendation).toBe('wait');
        expect(result.reason).toContain('provider caído');
    });

    it('scope tenant-level (sin transmissionId) usa pending de transmission NULL', async () => {
        const { service, state } = makeService({
            pending: [
                { tenantId: T_A, transmissionId: null, topic: 'Tema tenant-level' },
            ],
            model: modelReturning({
                segments: [seg({ topic: 'Tema tenant-level', confidence: 'low' })],
                ongoingTopic: null,
                reason: 'confirmado',
            }),
        });

        const result = await service.analyzeTopicSegments({
            ...BASE_INPUT,
            transmissionId: null,
        });

        expect(result.hasCompletedTopics).toBe(true);
        expect(state.rows).toEqual([]);
    });
});

describe('topicsSimilar', () => {
    it('matchea por normalización, contención y solapamiento de keywords', () => {
        expect(topicsSimilar('Obra en ruta 11', 'obra en la ruta 11')).toBe(true);
        expect(topicsSimilar('Inflación de alimentos', 'inflacion alimentos')).toBe(true);
        expect(topicsSimilar('Obra ruta 11', 'Proyecto ruta 11')).toBe(true);
        expect(topicsSimilar('Obra ruta 11', 'Elecciones municipales')).toBe(false);
    });
});
