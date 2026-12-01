/**
 * Tests de `extractInsights` (topicAnalysisService): shape exacto del tipo
 * `Insights`, degradación sin throw con JSON inválido o provider caído.
 * Deterministas: `callModel` stubbed, sin DB ni APIs.
 */
import { describe, expect, it, vi } from 'vitest';

import {
    createTopicAnalysisService,
    type TopicAnalysisModelFn,
} from '../src/server/services/topicAnalysisService';
import { createMemoryTopicAnalysisStore } from './helpers/memoryTopicAnalysisStore';

const INSIGHTS_PAYLOAD = {
    topics: ['Obra en ruta 11', 'Inflación de alimentos'],
    people: ['Gobernador - jefe de gobierno'],
    keyFacts: ['La obra costará $500 millones', 'Inicio estimado: marzo 2027'],
    searchQueries: ['obra ruta 11 formosa 2027', 'inflación alimentos NEA'],
    summary: 'Se anunció la obra en ruta 11 con inicio estimado para marzo.',
    quotes: [
        {
            speaker: 'Conductor',
            role: 'columnista',
            text: 'Es la obra más importante del año',
            confidence: 'high',
        },
    ],
};

function makeService(model: TopicAnalysisModelFn) {
    const { store } = createMemoryTopicAnalysisStore();
    return createTopicAnalysisService(store, { callModel: model });
}

describe('extractInsights', () => {
    it('devuelve topics/people/keyFacts/searchQueries/summary con la forma exacta', async () => {
        const service = makeService(
            vi.fn(async () => JSON.stringify(INSIGHTS_PAYLOAD)),
        );

        const insights = await service.extractInsights({
            text: 'transcripción de la emisión',
        });

        expect(insights).toEqual({
            topics: INSIGHTS_PAYLOAD.topics,
            people: INSIGHTS_PAYLOAD.people,
            keyFacts: INSIGHTS_PAYLOAD.keyFacts,
            searchQueries: INSIGHTS_PAYLOAD.searchQueries,
            summary: INSIGHTS_PAYLOAD.summary,
            quotes: [
                {
                    speaker: 'Conductor',
                    role: 'columnista',
                    text: 'Es la obra más importante del año',
                    confidence: 'high',
                },
            ],
        });
    });

    it('acepta respuesta con fences ```json', async () => {
        const service = makeService(
            vi.fn(async () => '```json\n' + JSON.stringify(INSIGHTS_PAYLOAD) + '\n```'),
        );

        const insights = await service.extractInsights({ text: 'texto' });
        expect(insights.topics).toHaveLength(2);
    });

    it('JSON inválido → Insights vacío degradado, sin throw ni datos inventados', async () => {
        const service = makeService(vi.fn(async () => 'no json {'));

        const insights = await service.extractInsights({ text: 'texto' });

        expect(insights.topics).toEqual([]);
        expect(insights.people).toEqual([]);
        expect(insights.keyFacts).toEqual([]);
        expect(insights.searchQueries).toEqual([]);
        expect(insights.summary.length).toBeGreaterThan(0);
        expect(insights.quotes).toBeUndefined();
    });

    it('provider caído → Insights vacío degradado, sin throw', async () => {
        const service = makeService(
            vi.fn(async () => {
                throw new Error('timeout del provider');
            }),
        );

        const insights = await service.extractInsights({ text: 'texto' });
        expect(insights.topics).toEqual([]);
        expect(insights.summary.length).toBeGreaterThan(0);
    });

    it('texto vacío → Insights vacío sin llamar al modelo', async () => {
        const callModel = vi.fn(async () => JSON.stringify(INSIGHTS_PAYLOAD));
        const service = makeService(callModel);

        const insights = await service.extractInsights({ text: '   ' });
        expect(callModel).not.toHaveBeenCalled();
        expect(insights.topics).toEqual([]);
    });
});
