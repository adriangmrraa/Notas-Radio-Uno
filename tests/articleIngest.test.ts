/**
 * Tests de `articleIngestService` (F2.1): la ingesta de un artículo web al
 * pipeline unificado — URL → scrape → `transmissions` (source='article',
 * status processing→done) → segmento virtual por el analysisEngine REAL
 * con analyzer fake → transcript_segments / transmission_segments /
 * moments / quotes poblados.
 *
 * Herméticos: store en memoria con los mismos filtros por tenant que la
 * implementación drizzle, scraper fake (sin fetch ni red), engine real
 * sobre memoryAnalysisEngineStore + analyzer/alertas stubbed, y
 * transitionRun de memoryTransitionRunner (FSM real — el 'processing →
 * done' pasa por la misma máquina de estados que producción).
 */
import { describe, expect, it, vi } from 'vitest';

import { AppError } from '../src/server/lib/errors';
import {
    ingestArticle,
    type ArticleIngestDeps,
} from '../src/server/services/articleIngestService';
import type { ScrapedArticle } from '../src/server/services/scraperService';
import {
    createAnalysisEngineService,
    type AnalysisEngineStore,
    type AnalysisResult,
} from '../src/server/services/analysisEngineService';
import { createTransmissionSegmentsService } from '../src/server/services/transmissionSegmentsService';
import { createMemoryAnalysisEngineStore } from './helpers/memoryAnalysisEngineStore';
import { createMemoryArticleIngestStore } from './helpers/memoryArticleIngestStore';
import { createMemorySegmentsStore } from './helpers/memorySegmentsStore';
import { createMemoryTransitionRunner } from './helpers/memoryTransitionRunner';
import { createMemoryNoteFactoryStore } from './helpers/memoryNoteFactoryStore';
import {
    generateNote,
    type NoteFactoryStore,
} from '../src/server/services/noteFactoryService';
import type { AttributedQuote } from '../src/server/services/attributedQuotesService';

const T_A = 'tenant-a';
const PROG_1 = 'prog-1';
const ARTICLE_URL = 'https://elcomercial.com/nota/123-inflacion';
const NOW = new Date('2026-03-01T12:00:00Z');

const SCRAPED: ScrapedArticle = {
    title: 'El dólar cerró en alza',
    content:
        'Primer párrafo de la nota con contexto del mercado.\n\n' +
        'Segundo párrafo: "la inflación baja", dijo el ministro.',
    imageUrl: 'https://elcomercial.com/img/1.jpg',
    datePublished: '2026-03-01T10:00:00Z',
};

const ANALYSIS: AnalysisResult = {
    segments: [
        {
            startMs: 0,
            endMs: 600,
            topic: 'Economía',
            summary: 'Dólar e inflación',
            speakers: [{ label: 'elcomercial.com' }],
            confidence: 0.8,
        },
    ],
    moments: [
        {
            startMs: 300,
            endMs: 600,
            title: 'Cita del ministro',
            reason: 'declaración sobre inflación',
            score: 0.7,
        },
    ],
    quotes: [
        { startMs: 350, endMs: 500, text: 'la inflación baja', speakerLabel: 'ministro' },
    ],
};

/**
 * Cableado: el `getTransmission` del engine delega al estado del store de
 * ingesta — el transmissionId lo genera `createArticleTransmission` dentro
 * de ingestArticle (en prod ambas son la misma DB).
 */
/** DNS público stub — la guardia anti-SSRF resuelve sin red real. */
const PUBLIC_DNS: ArticleIngestDeps['dnsLookup'] = async () => [
    { address: '93.184.216.34', family: 4 },
];

function makeDeps(opts: {
    scrapeArticle?: ArticleIngestDeps['scrapeArticle'];
    analyze?: (input: { transcript: string }) => Promise<AnalysisResult>;
    engine?: ArticleIngestDeps['engine'];
    dnsLookup?: ArticleIngestDeps['dnsLookup'];
} = {}) {
    const { store, state } = createMemoryArticleIngestStore({
        programs: [{ id: PROG_1, tenantId: T_A }],
    });
    const { store: engineStoreBase, state: engineState } = createMemoryAnalysisEngineStore();
    const { store: segmentsStore, state: segmentsState } = createMemorySegmentsStore();

    const engineStore: AnalysisEngineStore = {
        ...engineStoreBase,
        getTransmission: async (tenantId, transmissionId) => {
            const row = state.transmissions.find(
                (t) => t.tenantId === tenantId && t.id === transmissionId,
            );
            return row
                ? {
                      id: row.id,
                      tenantId: row.tenantId,
                      status: row.status,
                      programId: row.programId,
                  }
                : null;
        },
    };

    const analyze = vi.fn(opts.analyze ?? (async () => ANALYSIS));
    const alerts = vi.fn(async () => []);
    const engine =
        opts.engine ??
        createAnalysisEngineService(engineStore, {
            analyze,
            alerts,
            segments: createTransmissionSegmentsService(segmentsStore),
            chatContext: null,
        });

    const scrapeArticle = vi.fn(opts.scrapeArticle ?? (async () => SCRAPED));
    const transitionRun = createMemoryTransitionRunner({
        find: (tenantId, transmissionId) =>
            state.transmissions.find(
                (t) => t.tenantId === tenantId && t.id === transmissionId,
            ),
    });

    const deps: ArticleIngestDeps = {
        store,
        scrapeArticle,
        engine,
        transitionRun,
        dnsLookup: opts.dnsLookup ?? PUBLIC_DNS,
        now: () => NOW,
    };
    return { deps, state, engineState, segmentsState, analyze, alerts, scrapeArticle };
}

describe('ingestArticle — transmisión article → outputs del motor', () => {
    it('crea la corrida source=article, corre el análisis y queda done', async () => {
        const { deps, state, engineState, segmentsState, analyze, alerts } = makeDeps();

        const result = await ingestArticle(
            { tenantId: T_A, url: ARTICLE_URL, programId: PROG_1, name: 'Nota de prueba' },
            deps,
        );

        // Corrida creada: source + status final (la FSM real pasó
        // processing → done sobre la misma fila en memoria).
        expect(result.transmission.source).toBe('article');
        expect(result.transmission.status).toBe('done');
        expect(result.transmission.tenantId).toBe(T_A);
        expect(result.transmission.streamUrl).toBe(ARTICLE_URL);
        expect(result.transmission.startedAt).toEqual(NOW);
        expect(result.transmission.pipelineConfig).toEqual({
            name: 'Nota de prueba',
            article: {
                url: ARTICLE_URL,
                title: SCRAPED.title,
                imageUrl: SCRAPED.imageUrl,
                datePublished: SCRAPED.datePublished,
            },
        });

        // Scrape con la URL y el contexto de facturación del tenant.
        expect(deps.scrapeArticle).toHaveBeenCalledWith(ARTICLE_URL, {
            tenantId: T_A,
            feature: 'article-ingest',
        });

        // Segmento virtual: título + 2 párrafos → 3 transcript_segments con
        // el host como speaker.
        expect(result.analysis.utterancesInserted).toBe(3);
        expect(engineState.transcriptSegments).toHaveLength(3);
        expect(engineState.transcriptSegments.every((r) => r.tenantId === T_A)).toBe(true);
        expect(engineState.transcriptSegments[0].speakerLabel).toBe('elcomercial.com');

        // El analyzer recibió la ventana sintética en la convención de ms.
        const arg = analyze.mock.calls[0][0];
        expect(arg.transcript).toContain('] elcomercial.com: El dólar cerró en alza');

        // Outputs poblados: 1 segment temático + 1 moment + 1 quote.
        expect(result.analysis.segmentsWritten).toBe(1);
        expect(result.analysis.momentsWritten).toBe(1);
        expect(result.analysis.quotesWritten).toBe(1);
        expect([...segmentsState.segments.values()]).toHaveLength(1);
        expect(engineState.moments).toHaveLength(2);
        expect(engineState.moments[1]).toMatchObject({ reason: 'quote', title: 'la inflación baja' });

        // Alertas PE-07 sobre el texto nuevo (fire-and-forget).
        expect(alerts).toHaveBeenCalledTimes(1);

        // Toda operación del store fue tenant-scoped.
        expect(state.calls.length).toBeGreaterThan(0);
        expect(state.calls.every((c) => c.tenantId === T_A)).toBe(true);
    });
});

describe('ingestArticle — validación de la URL (article no captura otros buckets)', () => {
    it('URL de plataforma de live → 400 con pista de start-live', async () => {
        const { deps, state, scrapeArticle } = makeDeps();
        await expect(
            ingestArticle({ tenantId: T_A, url: 'https://www.youtube.com/watch?v=abc' }, deps),
        ).rejects.toThrow(/start-live/);
        await expect(
            ingestArticle({ tenantId: T_A, url: 'https://twitch.tv/canal' }, deps),
        ).rejects.toThrow(AppError);
        expect(scrapeArticle).not.toHaveBeenCalled();
        expect(state.transmissions).toHaveLength(0);
    });

    it('URL de stream directo → 400 con pista de start-live', async () => {
        const { deps, scrapeArticle } = makeDeps();
        await expect(
            ingestArticle({ tenantId: T_A, url: 'https://cdn.example.com/live/index.m3u8' }, deps),
        ).rejects.toThrow(/start-live/);
        expect(scrapeArticle).not.toHaveBeenCalled();
    });

    it('input que no es URL → 400 con pista de vod-upload', async () => {
        const { deps } = makeDeps();
        const err = await ingestArticle({ tenantId: T_A, url: 'nota.txt' }, deps).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).message).toMatch(/vod-upload/);
    });

    it('programId de otro tenant → 404', async () => {
        const { deps, scrapeArticle } = makeDeps();
        const err = await ingestArticle(
            { tenantId: T_A, url: ARTICLE_URL, programId: 'prog-de-otro-tenant' },
            deps,
        ).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(404);
        expect(scrapeArticle).not.toHaveBeenCalled();
    });

    it('anti-SSRF: host que resuelve a IP privada → 400 sin scrape ni corrida', async () => {
        const { deps, state, scrapeArticle } = makeDeps({
            dnsLookup: async () => [{ address: '10.0.0.9', family: 4 }],
        });
        const err = await ingestArticle(
            { tenantId: T_A, url: 'https://portal.intranet.example/nota' },
            deps,
        ).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).code).toBe('unsafe_url');
        expect(scrapeArticle).not.toHaveBeenCalled();
        expect(state.transmissions).toHaveLength(0);
    });

    it('anti-SSRF: IP literal interna → 400 sin scrape (no llega al DNS)', async () => {
        const { deps, state, scrapeArticle } = makeDeps();
        const err = await ingestArticle(
            { tenantId: T_A, url: 'https://169.254.169.254/latest/meta-data' },
            deps,
        ).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect(scrapeArticle).not.toHaveBeenCalled();
        expect(state.transmissions).toHaveLength(0);
    });
});

describe('artículo → nota: el camino único de F2.2 end-to-end', () => {
    it('ingesta article → segmentos del motor → generateNote → publication pending_review', async () => {
        const { deps, state, segmentsState } = makeDeps();

        const ingest = await ingestArticle({ tenantId: T_A, url: ARTICLE_URL }, deps);
        const txId = ingest.transmission.id;

        // NoteFactoryStore adaptando los MISMOS estados que la ingesta
        // llenó — en prod las dos queries pegan en la misma DB.
        const noteMem = createMemoryNoteFactoryStore();
        const noteStore: NoteFactoryStore = {
            getTransmission: async (tenantId, transmissionId) => {
                const row = state.transmissions.find(
                    (t) => t.tenantId === tenantId && t.id === transmissionId,
                );
                return row
                    ? { id: row.id, programId: row.programId, status: row.status }
                    : null;
            },
            listSegments: async (tenantId, transmissionId) =>
                [...segmentsState.segments.values()]
                    .filter(
                        (s) =>
                            s.tenantId === tenantId &&
                            s.transmissionId === transmissionId,
                    )
                    .sort((a, b) => a.startMs - b.startMs)
                    .map((s) => ({
                        id: s.id,
                        startMs: s.startMs,
                        endMs: s.endMs,
                        topic: s.topic,
                        summary: s.summary,
                        speakers: s.speakers,
                    })),
            insertPublication: noteMem.store.insertPublication,
            updateContentVariants: noteMem.store.updateContentVariants,
        };

        const attributed: AttributedQuote = {
            momentId: 'm-quote',
            text: 'la inflación baja',
            startMs: 350,
            endMs: 500,
            score: null,
            reason: 'quote',
            speakerLabel: 'ministro',
            personId: 'p-1',
            personName: 'Ministro de Economía',
            personPhotoUrl: '/api/persons/p-1/photos/ph-1',
            attribution: 'person',
        };

        const result = await generateNote(
            {
                tenantId: T_A,
                transmissionId: txId,
                format: 'completa',
                tone: 'analitico',
                // F2.4: el multiplicador es ortogonal a esta prueba — el
                // test verifica el camino ingesta→nota, no la etapa de
                // variantes (cubierta en noteFactory.test.ts).
                withVariants: false,
            },
            {
                store: noteStore,
                generate: async (prompt) => {
                    expect(prompt).toContain('Economía');
                    expect(prompt).toContain('— Ministro de Economía');
                    expect(prompt).toContain('Tono ANALITICO');
                    return '{"title": "Nota del artículo", "body": "Cuerpo."}';
                },
                editorialBlock: async () => '',
                listQuotes: async () => [attributed],
                programBelongsToTenant: async () => true,
            },
        );

        const pub = noteMem.state.publications[0];
        expect(result.publication).toBe(pub);
        expect(pub).toMatchObject({
            tenantId: T_A,
            source: 'pipeline',
            status: 'pending_review',
            contentVariants: null,
        });
        expect(pub.quotes).toEqual([attributed]);
    });
});

describe('ingestArticle — degradación honesta', () => {
    it('scrape falla → AppError 400 y no crea la corrida', async () => {
        const { deps, state } = makeDeps({
            scrapeArticle: async () => {
                throw new Error('socket timeout');
            },
        });
        const err = await ingestArticle({ tenantId: T_A, url: ARTICLE_URL }, deps).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).message).toMatch(/No se pudo obtener el artículo/);
        expect(state.transmissions).toHaveLength(0);
    });

    it('scrape vacío (sin título ni cuerpo) → 422 no_content SIN crear la corrida', async () => {
        const { deps, state } = makeDeps({
            scrapeArticle: async () => ({
                title: '',
                content: '',
                imageUrl: undefined,
                datePublished: undefined,
            }),
        });
        const err = await ingestArticle({ tenantId: T_A, url: ARTICLE_URL }, deps).catch((e) => e);
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(422);
        expect((err as AppError).code).toBe('no_content');
        // No se creó la entidad ni se tocó el motor — 422 honesto, no
        // una tx 'done' sin análisis.
        expect(state.transmissions).toHaveLength(0);
    });

    it('el motor lanza → la corrida queda en error con el motivo y se re-lanza', async () => {
        const { deps, state } = makeDeps({
            engine: {
                processTextSegment: vi.fn(async () => {
                    throw new Error('store caído');
                }),
            },
        });

        const err = await ingestArticle({ tenantId: T_A, url: ARTICLE_URL }, deps).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('store caído');

        // La entidad existe con el estado honesto.
        expect(state.transmissions).toHaveLength(1);
        expect(state.transmissions[0].status).toBe('error');
        expect(state.transmissions[0].errorMessage).toMatch(/store caído/);
    });
});
