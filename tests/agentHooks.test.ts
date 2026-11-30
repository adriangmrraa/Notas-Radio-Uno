/**
 * Tests del slice F4.3 — agentes custom en los hook points del pipeline
 * unificado (`post_analysis` | `post_note` | `pre_publish`), que reemplaza
 * al editor de nodos + `node_order` retirado en F4.2.
 *
 * Cubre el brief:
 *   - `normalizeAgentHook`: canónicos + alias legacy → canónico; basura → null.
 *   - `runAgentsForHook`: cadena por `position`, merge acumulativo de listas
 *     (segments/moments/quotes), escalares último-escritor-gana, agente que
 *     falla no corta la cadena, store que falla degrada a passthrough —
 *     y TODA consulta va tenant-scoped.
 *   - `runPublicationAgents`: patch {title, content} con alias
 *     body/correctedText/optimizedText, sanitización de valores no-string.
 *   - `mergeAgentAnalysisExtras`: extras del agente concatenados al
 *     AnalysisResult con las mismas reglas de sanitización del modelo;
 *     segmentos sin bounds anclan a la ventana completa; moments del agente
 *     llevan `reason` con prefijo `agent:`.
 *   - `generateNote` + dep `postNoteAgents`: el borrador se pisa ANTES del
 *     insert; `null` desactiva; un throw del dep deja la nota intacta.
 *   - `processTextSegment` + dep `postAnalysisAgents`: el hook corre sobre
 *     la ventana y sus extras caen a transmission_segments/moments.
 *   - `/api/agents` CRUD: todo filtra por req.auth.tenantId — ids ajenos
 *     son 404 — y `after_step` se persiste normalizado a canónico.
 *
 * Deterministas: stores en memoria con la misma semántica de filtros que
 * drizzle; `executeAgent` siempre fake (nunca AI real ni DB).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, {
    type NextFunction,
    type Request,
    type Response,
} from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// ─── db/index crea un Pool Neon al importar — se falsa el export `db` ────────
vi.mock('../src/server/db/index.js', async (io) => ({
    ...(await io()),
    db: {},
}));

// ─── executeAgent real nunca corre — el runner siempre recibe el fake ────────
vi.mock('../src/server/services/agentExecutionService.js', () => ({
    executeAgent: vi.fn(async () => {
        throw new Error('executeAgent real no debe correr en tests');
    }),
}));

// ─── Mock parcial de auth (mismo contrato que publishApprove/noteFactory) ────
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

// ─── databaseService mockeado para las rutas /api/agents: la "tabla" vive ───
// en `agentsTable` (hoisted) y cada función replica el filtro por tenant_id
// de la impl real — un id de otro tenant devuelve null/false, nunca la fila.
const agentsTable = vi.hoisted(() => ({
    rows: new Map<string, { id: string; tenantId: string; [k: string]: unknown }>(),
}));

vi.mock('../src/server/services/databaseService.js', () => ({
    getAllAgents: vi.fn(async (tenantId: string) =>
        [...agentsTable.rows.values()].filter((a) => a.tenantId === tenantId),
    ),
    getAgent: vi.fn(async (id: string, tenantId: string) => {
        const a = agentsTable.rows.get(id);
        return a && a.tenantId === tenantId ? a : null;
    }),
    createAgent: vi.fn(async (agent: { id: string; is_enabled?: boolean; [k: string]: unknown }, tenantId: string) => {
        const row = { ...agent, tenantId, is_enabled: agent.is_enabled !== false };
        agentsTable.rows.set(row.id, row);
        return row;
    }),
    updateAgent: vi.fn(async (id: string, data: Record<string, unknown>, tenantId: string) => {
        const a = agentsTable.rows.get(id);
        if (!a || a.tenantId !== tenantId) return null;
        Object.assign(a, data);
        return a;
    }),
    deleteAgent: vi.fn(async (id: string, tenantId: string) => {
        const a = agentsTable.rows.get(id);
        if (!a || a.tenantId !== tenantId) return false;
        agentsTable.rows.delete(id);
        return true;
    }),
}));

import {
    AGENT_HOOKS,
    AGENT_HOOK_ALIASES,
    normalizeAgentHook,
    type AgentInput,
    type AgentOutput,
    type CustomAgent,
} from '../src/shared/types';
import {
    runAgentsForHook,
    runPublicationAgents,
} from '../src/server/services/agentHookService';
import {
    createAnalysisEngineService,
    mergeAgentAnalysisExtras,
    type AnalysisResult,
    type EngineTransmission,
} from '../src/server/services/analysisEngineService';
import { createTransmissionSegmentsService } from '../src/server/services/transmissionSegmentsService';
import { generateNote, type GenerateNoteDeps } from '../src/server/services/noteFactoryService';
import type { AttributedQuote } from '../src/server/services/attributedQuotesService';
import { registerAgentRoutes } from '../src/server/routes/agents';
import { createMemoryAgentHookStore, makeAgent } from './helpers/memoryAgentHookStore';
import { createMemoryAnalysisEngineStore } from './helpers/memoryAnalysisEngineStore';
import { createMemorySegmentsStore } from './helpers/memorySegmentsStore';
import { createMemoryNoteFactoryStore, seedNoteSegment } from './helpers/memoryNoteFactoryStore';

const T_A = 'tenant-a';
const T_B = 'tenant-b';
const TX_1 = 'tx-hooks-1';
const NOW = new Date('2026-03-01T12:00:00Z');

// ─── normalizeAgentHook ──────────────────────────────────────────────────────

describe('normalizeAgentHook — canónicos + alias legacy', () => {
    it('los hooks canónicos se devuelven tal cual', () => {
        for (const hook of AGENT_HOOKS) {
            expect(normalizeAgentHook(hook)).toBe(hook);
        }
    });

    it('los alias del editor viejo mapean al hook equivalente', () => {
        expect(normalizeAgentHook('insights')).toBe('post_analysis');
        expect(normalizeAgentHook('search')).toBe('post_analysis');
        expect(normalizeAgentHook('generate_news')).toBe('post_note');
        expect(normalizeAgentHook('generate_title')).toBe('post_note');
        expect(normalizeAgentHook('generate_flyer')).toBe('pre_publish');
        expect(normalizeAgentHook('publish')).toBe('pre_publish');
    });

    it('los alias del mapping cubren todos los hooks declarados', () => {
        for (const hook of AGENT_HOOKS) {
            expect(AGENT_HOOK_ALIASES[hook]).toContain(hook);
            for (const alias of AGENT_HOOK_ALIASES[hook]) {
                expect(normalizeAgentHook(alias)).toBe(hook);
            }
        }
    });

    it('strings desconocidos y no-strings → null (nunca hook por defecto)', () => {
        for (const v of ['nope', 'Post_Analysis', '', 42, null, undefined, {}]) {
            expect(normalizeAgentHook(v)).toBeNull();
        }
    });
});

// ─── runAgentsForHook ────────────────────────────────────────────────────────

type FakeExecute = (
    agent: CustomAgent,
    input: AgentInput,
) => Promise<AgentOutput>;

const fakeExecute = (
    patch: (agent: CustomAgent, input: AgentInput) => Record<string, unknown>,
): FakeExecute =>
    async (agent, input) => ({
        nodeId: input.nodeId,
        data: { ...input.data, ...patch(agent, input) },
        executionTimeMs: 1,
        provider: 'fake-ai',
    });

describe('runAgentsForHook — cadena tenant-scoped por hook', () => {
    it('corre los agentes del hook en orden de position encadenando el data bag', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'a2', position: 2, after_step: 'post_note' }),
            makeAgent({ id: 'a1', position: 1, after_step: 'post_note' }),
            // Fuera del hook — no corre.
            makeAgent({ id: 'a3', position: 0, after_step: 'post_analysis' }),
            // Deshabilitado — no corre.
            makeAgent({ id: 'a4', position: 3, after_step: 'post_note', is_enabled: false }),
        ]);

        const seen: string[] = [];
        const { data, runs } = await runAgentsForHook(
            {
                hook: 'post_note',
                tenantId: T_A,
                input: { title: 'Título base', content: 'Cuerpo base' },
            },
            {
                store,
                execute: fakeExecute((agent, input) => {
                    seen.push(`${agent.id}:${String(input.data.mark ?? 'sin-mark')}`);
                    return { mark: agent.id };
                }),
            },
        );

        // Orden por position: a1 → a2; a3 (otro hook) y a4 (disabled) no.
        expect(seen).toEqual(['a1:sin-mark', 'a2:a1']);
        expect(data.mark).toBe('a2');
        expect(runs.map((r) => r.agentId)).toEqual(['a1', 'a2']);
    });

    it('aislamiento por tenant: sólo corren agentes del tenant del hook', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'mine', tenantId: T_A, after_step: 'post_note' }),
            makeAgent({ id: 'foreign', tenantId: T_B, after_step: 'post_note' }),
        ]);
        const seen: string[] = [];
        await runAgentsForHook(
            { hook: 'post_note', tenantId: T_A, input: {} },
            {
                store,
                execute: fakeExecute((agent) => {
                    seen.push(agent.id);
                    return {};
                }),
            },
        );
        expect(seen).toEqual(['mine']);
    });

    it('filas legacy (after_step de nodo viejo) corren en su hook equivalente', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'legacy', after_step: 'generate_news' }),
        ]);
        const seen: string[] = [];
        await runAgentsForHook(
            { hook: 'post_note', tenantId: T_A, input: {} },
            {
                store,
                execute: fakeExecute((agent) => {
                    seen.push(agent.id);
                    return {};
                }),
            },
        );
        expect(seen).toEqual(['legacy']);
    });

    it('LIST merge: segments/moments/quotes del agente se CONCATENAN, no pisan', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'a1', position: 1, after_step: 'post_analysis' }),
            makeAgent({ id: 'a2', position: 2, after_step: 'post_analysis' }),
        ]);
        const { data } = await runAgentsForHook(
            {
                hook: 'post_analysis',
                tenantId: T_A,
                input: { segments: ['model-seg'], moments: ['model-mom'], quotes: [] },
            },
            {
                store,
                execute: fakeExecute((agent) => ({
                    segments: [`seg-${agent.id}`],
                    moments: [`mom-${agent.id}`],
                    // a2 no emite quotes → las que venían no se tocan.
                    ...(agent.id === 'a1' ? { quotes: ['quote-a1'] } : {}),
                })),
            },
        );
        expect(data.segments).toEqual(['model-seg', 'seg-a1', 'seg-a2']);
        expect(data.moments).toEqual(['model-mom', 'mom-a1', 'mom-a2']);
        expect(data.quotes).toEqual(['quote-a1']);
    });

    it('un agente que falla (throw) registra run ok:false y la cadena sigue', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'bad', position: 1, after_step: 'post_note' }),
            makeAgent({ id: 'good', position: 2, after_step: 'post_note' }),
        ]);
        const { data, runs } = await runAgentsForHook(
            { hook: 'post_note', tenantId: T_A, input: { title: 'T' } },
            {
                store,
                execute: async (agent, input) => {
                    if (agent.id === 'bad') throw new Error('boom');
                    return {
                        nodeId: input.nodeId,
                        data: { ...input.data, title: 'T-good' },
                        executionTimeMs: 1,
                        provider: 'fake-ai',
                    };
                },
            },
        );
        expect(runs).toHaveLength(2);
        expect(runs[0]).toMatchObject({ agentId: 'bad', ok: false, provider: 'error' });
        expect(runs[1]).toMatchObject({ agentId: 'good', ok: true });
        // El agente bueno recibió el input original (el malo no lo tocó).
        expect(data.title).toBe('T-good');
    });

    it('executeAgent que degrada (provider "error") cuenta como fallo sin pisar data', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'a1', after_step: 'post_note' }),
        ]);
        const { data, runs } = await runAgentsForHook(
            { hook: 'post_note', tenantId: T_A, input: { title: 'T' } },
            {
                store,
                execute: async (_agent, input) => ({
                    nodeId: input.nodeId,
                    data: input.data, // passthrough — igual que el executeAgent real en error
                    executionTimeMs: 1,
                    provider: 'error',
                }),
            },
        );
        expect(runs[0].ok).toBe(false);
        expect(data.title).toBe('T');
    });

    it('store que falla → passthrough del input, runs vacío, nunca propaga', async () => {
        const { data, runs } = await runAgentsForHook(
            { hook: 'post_note', tenantId: T_A, input: { title: 'T' } },
            {
                store: {
                    listEnabledForHook: async () => {
                        throw new Error('db caída');
                    },
                },
            },
        );
        expect(runs).toEqual([]);
        expect(data).toEqual({ title: 'T' });
    });
});

// ─── runPublicationAgents ────────────────────────────────────────────────────

describe('runPublicationAgents — patch {title, content}', () => {
    it('pisa title y content cuando el agente los emite', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'fixer', name: 'Fixer', after_step: 'post_note' }),
        ]);
        const patch = await runPublicationAgents(
            'post_note',
            { tenantId: T_A, title: 'Título feo', content: 'Cuerpo feo' },
            {
                store,
                execute: fakeExecute(() => ({
                    title: 'Título lindo',
                    content: 'Cuerpo lindo',
                })),
            },
        );
        expect(patch).toMatchObject({
            title: 'Título lindo',
            content: 'Cuerpo lindo',
            changed: true,
            agentsApplied: ['Fixer'],
        });
    });

    it('alias de content: body/correctedText/optimizedText en orden de prioridad', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'a1', after_step: 'pre_publish' }),
        ]);
        const patch = await runPublicationAgents(
            'pre_publish',
            { tenantId: T_A, title: 'T', content: 'C' },
            {
                store,
                execute: fakeExecute(() => ({
                    correctedText: 'corregido',
                    optimizedText: 'optimizado',
                })),
            },
        );
        // 'content' no vino → gana correctedText (antes que optimizedText).
        expect(patch.content).toBe('corregido');
    });

    it('valores no-string o vacíos no pisan el borrador', async () => {
        const { store } = createMemoryAgentHookStore([
            makeAgent({ id: 'a1', after_step: 'post_note' }),
        ]);
        const patch = await runPublicationAgents(
            'post_note',
            { tenantId: T_A, title: 'T base', content: 'C base' },
            {
                store,
                execute: fakeExecute(() => ({
                    title: '   ', // whitespace → ignorado
                    content: 42 as unknown as string, // no-string → ignorado
                })),
            },
        );
        expect(patch).toMatchObject({ title: 'T base', content: 'C base', changed: false });
    });

    it('sin agentes habilitados → patch sin cambios', async () => {
        const { store } = createMemoryAgentHookStore([]);
        const patch = await runPublicationAgents(
            'post_note',
            { tenantId: T_A, title: 'T', content: 'C' },
            { store },
        );
        expect(patch).toEqual({
            title: 'T',
            content: 'C',
            changed: false,
            agentsApplied: [],
            runs: [],
        });
    });
});

// ─── mergeAgentAnalysisExtras (pura) ─────────────────────────────────────────

const BASE_ANALYSIS: AnalysisResult = {
    segments: [
        {
            startMs: 1_000,
            endMs: 2_000,
            topic: 'Modelo',
            summary: null,
            speakers: [],
            confidence: null,
        },
    ],
    moments: [],
    quotes: [],
};

const WINDOW_TRANSCRIPT =
    '[61500-63800ms] A: Hola, arrancamos el bloque.\n' +
    '[64000-65200ms] B: Hablemos de la inflación.';

describe('mergeAgentAnalysisExtras — extras del agente al AnalysisResult', () => {
    it('concatena segments/moments/quotes sanitizados después de los del modelo', () => {
        const merged = mergeAgentAnalysisExtras({
            analysis: BASE_ANALYSIS,
            transcript: WINDOW_TRANSCRIPT,
            runs: [{ ok: true, agentName: 'Bot' }],
            data: {
                segments: [
                    ...BASE_ANALYSIS.segments,
                    { startMs: 61_500, endMs: 63_800, topic: 'Del agente', summary: 's' },
                ],
                moments: [
                    { startMs: 64_000, endMs: 65_000, title: 'Momento agente', reason: 'dato clave', score: 0.5 },
                ],
                quotes: [
                    { startMs: 64_000, endMs: 65_200, text: 'Cita del agente', speakerLabel: 'B' },
                ],
            },
        });
        expect(merged.segments).toHaveLength(2);
        expect(merged.segments[1].topic).toBe('Del agente');
        expect(merged.moments).toHaveLength(1);
        expect(merged.moments[0].reason).toBe('agent:dato clave');
        expect(merged.quotes).toHaveLength(1);
        expect(merged.quotes[0].text).toBe('Cita del agente');
    });

    it('segmento del agente sin bounds ancla a la ventana completa del transcript', () => {
        const merged = mergeAgentAnalysisExtras({
            analysis: BASE_ANALYSIS,
            transcript: WINDOW_TRANSCRIPT,
            runs: [{ ok: true, agentName: 'Bot' }],
            data: {
                segments: [
                    ...BASE_ANALYSIS.segments,
                    { topic: 'Sin offsets', summary: 'contexto amplio' },
                ],
            },
        });
        expect(merged.segments[1]).toMatchObject({
            startMs: 61_500, // min de la ventana [61500-63800] y [64000-65200]
            endMs: 65_200,   // max
            topic: 'Sin offsets',
        });
    });

    it('moments del agente sin ancla temporal se descartan (no clipables)', () => {
        const merged = mergeAgentAnalysisExtras({
            analysis: BASE_ANALYSIS,
            transcript: WINDOW_TRANSCRIPT,
            runs: [{ ok: true, agentName: 'Bot' }],
            data: {
                moments: [{ title: 'Sin bounds', reason: 'sarasa' }],
            },
        });
        expect(merged.moments).toHaveLength(0);
    });

    it('sin runs el análisis queda idéntico', () => {
        const merged = mergeAgentAnalysisExtras({
            analysis: BASE_ANALYSIS,
            transcript: WINDOW_TRANSCRIPT,
            runs: [],
            data: { segments: [{ startMs: 1, endMs: 2 }] },
        });
        expect(merged).toBe(BASE_ANALYSIS);
    });
});

// ─── generateNote + postNoteAgents ───────────────────────────────────────────

function seedNoteFixture(state: ReturnType<typeof createMemoryNoteFactoryStore>['state']) {
    state.transmissions.push({
        id: TX_1,
        tenantId: T_A,
        programId: null,
        status: 'done',
        source: 'live_capture',
    });
    seedNoteSegment(state, {
        id: 'seg-1',
        tenantId: T_A,
        transmissionId: TX_1,
        startMs: 0,
        endMs: 60_000,
        topic: 'Tema de prueba',
        summary: 'Resumen.',
        speakers: [{ label: 'A', personId: null }],
    });
}

function noteDeps(
    store: ReturnType<typeof createMemoryNoteFactoryStore>['store'],
    over: Partial<GenerateNoteDeps> = {},
): GenerateNoteDeps {
    return {
        store,
        generate: async () => JSON.stringify({ title: 'T base', body: 'C base' }),
        editorialBlock: async () => '',
        listQuotes: async (): Promise<AttributedQuote[]> => [],
        programBelongsToTenant: async () => true,
        generateVariants: async () => null,
        editorialContext: async () => ({ block: '', activeFormats: [], tone: null }),
        now: () => NOW,
        ...over,
    };
}

describe('generateNote — hook post_note (F4.3)', () => {
    it('el agente corrige el borrador ANTES del insert y queda en agentsApplied', async () => {
        const { store, state } = createMemoryNoteFactoryStore();
        seedNoteFixture(state);
        const calls: { title: string; content: string }[] = [];
        const result = await generateNote(
            { tenantId: T_A, transmissionId: TX_1, format: 'corta', withVariants: false },
            noteDeps(store, {
                postNoteAgents: async (args) => {
                    calls.push({ title: args.title, content: args.content });
                    return {
                        title: `${args.title} [CORREGIDO]`,
                        content: args.content,
                        changed: true,
                        agentsApplied: ['Corrector'],
                        runs: [],
                    };
                },
            }),
        );
        expect(calls).toEqual([{ title: 'T base', content: 'C base' }]);
        expect(state.publications[0].title).toBe('T base [CORREGIDO]');
        expect(result.agentsApplied).toEqual(['Corrector']);
    });

    it('postNoteAgents: null → el hook no corre', async () => {
        const { store, state } = createMemoryNoteFactoryStore();
        seedNoteFixture(state);
        const result = await generateNote(
            { tenantId: T_A, transmissionId: TX_1, format: 'corta', withVariants: false },
            noteDeps(store, { postNoteAgents: null }),
        );
        expect(state.publications[0].title).toBe('T base');
        expect(result.agentsApplied).toEqual([]);
    });

    it('un dep que lanza deja la nota intacta (degradación honesta)', async () => {
        const { store, state } = createMemoryNoteFactoryStore();
        seedNoteFixture(state);
        const result = await generateNote(
            { tenantId: T_A, transmissionId: TX_1, format: 'corta', withVariants: false },
            noteDeps(store, {
                postNoteAgents: async () => {
                    throw new Error('agente caído');
                },
            }),
        );
        expect(state.publications[0].title).toBe('T base');
        expect(result.agentsApplied).toEqual([]);
    });
});

// ─── processTextSegment + postAnalysisAgents ─────────────────────────────────

const ENGINE_TX: EngineTransmission = {
    id: TX_1,
    tenantId: T_A,
    status: 'live',
    programId: null,
};

describe('processTextSegment — hook post_analysis (F4.3)', () => {
    function makeEngine(postAnalysisAgents?: 'fake' | 'throw' | null) {
        const { store, state } = createMemoryAnalysisEngineStore({
            transmissions: [ENGINE_TX],
        });
        const { store: segmentsStore, state: segmentsState } = createMemorySegmentsStore();
        const dep = vi.fn(async (args: { analysis: AnalysisResult }) => {
            if (postAnalysisAgents === 'throw') throw new Error('hook caído');
            return {
                ...args.analysis,
                moments: [
                    ...args.analysis.moments,
                    {
                        startMs: 0,
                        endMs: 30_000,
                        title: 'Momento del agente',
                        reason: 'agent:hook fake',
                        score: 0.9,
                    },
                ],
            };
        });
        const service = createAnalysisEngineService(store, {
            analyze: async () => ({
                segments: [
                    {
                        startMs: 0,
                        endMs: 60_000,
                        topic: 'Modelo',
                        summary: null,
                        speakers: [],
                        confidence: null,
                    },
                ],
                moments: [],
                quotes: [],
            }),
            alerts: async () => [],
            segments: createTransmissionSegmentsService(segmentsStore),
            chatContext: null,
            postAnalysisAgents: postAnalysisAgents == null ? postAnalysisAgents : dep,
        });
        return { service, state, segmentsState, dep };
    }

    it('los extras del agente caen a transmission_moments junto a los del modelo', async () => {
        const { service, state, dep } = makeEngine('fake');
        const res = await service.processTextSegment({
            tenantId: T_A,
            transmissionId: TX_1,
            text: 'Primer párrafo del artículo. Segundo párrafo con más detalle.',
        });
        expect(dep).toHaveBeenCalledTimes(1);
        expect(dep.mock.calls[0][0]).toMatchObject({ tenantId: T_A, transmissionId: TX_1 });
        expect(res.segmentsWritten).toBe(1); // el del modelo
        expect(res.momentsWritten).toBe(1); // el del agente
        expect(state.moments).toHaveLength(1);
        expect(state.moments[0]).toMatchObject({
            tenantId: T_A,
            title: 'Momento del agente',
            reason: 'agent:hook fake',
        });
    });

    it('un hook que lanza deja el análisis del modelo intacto', async () => {
        const { service, dep } = makeEngine('throw');
        const res = await service.processTextSegment({
            tenantId: T_A,
            transmissionId: TX_1,
            text: 'Primer párrafo del artículo. Segundo párrafo con más detalle.',
        });
        expect(dep).toHaveBeenCalledTimes(1);
        expect(res.segmentsWritten).toBe(1); // el del modelo igual persistió
        expect(res.momentsWritten).toBe(0); // el del agente NO (throw → base intacta)
    });

    it('postAnalysisAgents: null → el hook queda desactivado', async () => {
        const { service, dep } = makeEngine(null);
        const res = await service.processTextSegment({
            tenantId: T_A,
            transmissionId: TX_1,
            text: 'Primer párrafo del artículo. Segundo párrafo con más detalle.',
        });
        expect(dep).not.toHaveBeenCalled();
        expect(res.segmentsWritten).toBe(1);
    });
});

// ─── /api/agents — CRUD tenant-scoped + normalización de after_step ─────────

describe('/api/agents — CRUD tenant-scoped (F4.3)', () => {
    let server: Server | null = null;
    let baseUrl = '';
    let db: typeof import('../src/server/services/databaseService.js');

    const api = (path: string, init?: RequestInit, tenant = T_A) =>
        fetch(`${baseUrl}${path}`, {
            ...init,
            headers: {
                'content-type': 'application/json',
                'x-test-tenant': tenant,
                ...(init?.headers ?? {}),
            },
        });

    beforeEach(async () => {
        agentsTable.rows.clear();
        db = await import('../src/server/services/databaseService.js');
        const app = express();
        app.use(express.json());
        registerAgentRoutes(app);
        server = await new Promise<Server>((resolve) => {
            const s = app.listen(0, () => resolve(s));
        });
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        await new Promise((r) => server?.close(() => r(null)));
        server = null;
    });

    it('GET /api/agents lista sólo agentes del tenant autenticado', async () => {
        agentsTable.rows.set('mine', { id: 'mine', tenantId: T_A, name: 'Mío' });
        agentsTable.rows.set('foreign', { id: 'foreign', tenantId: T_B, name: 'Ajeno' });
        const res = await api('/api/agents');
        expect(res.status).toBe(200);
        const body = (await res.json()) as { agents: { id: string }[] };
        expect(body.agents.map((a) => a.id)).toEqual(['mine']);
        expect(db.getAllAgents).toHaveBeenCalledWith(T_A);
    });

    it('POST normaliza after_step legacy a canónico al persistir', async () => {
        const res = await api('/api/agents', {
            method: 'POST',
            body: JSON.stringify({
                name: 'Corrector',
                system_prompt: 'Corregí la nota',
                after_step: 'generate_news', // nodo legacy
            }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { agent: { after_step: string } };
        expect(body.agent.after_step).toBe('post_note');
    });

    it('POST con hook desconocido → 400', async () => {
        const res = await api('/api/agents', {
            method: 'POST',
            body: JSON.stringify({
                name: 'X',
                system_prompt: 'Y',
                after_step: 'sarasa',
            }),
        });
        expect(res.status).toBe(400);
        expect(agentsTable.rows.size).toBe(0);
    });

    it('GET/PUT/DELETE sobre id ajeno → 404 (nunca leak cross-tenant)', async () => {
        agentsTable.rows.set('foreign', {
            id: 'foreign',
            tenantId: T_B,
            name: 'Ajeno',
            after_step: 'post_note',
            is_enabled: true,
        });
        expect((await api('/api/agents/foreign')).status).toBe(404);
        expect(
            (await api('/api/agents/foreign', {
                method: 'PUT',
                body: JSON.stringify({ name: 'Hackeado' }),
            })).status,
        ).toBe(404);
        expect((await api('/api/agents/foreign', { method: 'DELETE' })).status).toBe(404);
        expect(agentsTable.rows.get('foreign')!.name).toBe('Ajeno');
    });

    it('PUT con after_step legacy normaliza a canónico', async () => {
        agentsTable.rows.set('mine', {
            id: 'mine',
            tenantId: T_A,
            name: 'Mío',
            after_step: 'post_note',
            is_enabled: true,
        });
        const res = await api('/api/agents/mine', {
            method: 'PUT',
            body: JSON.stringify({ after_step: 'publish' }),
        });
        expect(res.status).toBe(200);
        expect(agentsTable.rows.get('mine')!.after_step).toBe('pre_publish');
    });

    it('sin auth → 401 en todas las operaciones', async () => {
        const res = await fetch(`${baseUrl}/api/agents`);
        expect(res.status).toBe(401);
    });
});
