/**
 * memoryArticleIngestStore — implementación en memoria de
 * `ArticleIngestStore` para tests de la ingesta de artículos (F2.1). Sin
 * DB: los mismos filtros por tenant que la implementación drizzle (un
 * programId ajeno al tenant no existe → `programBelongsToTenant` false).
 *
 * `state.calls` loggea `{method, tenantId}` de cada llamada — el test de
 * aislamiento verifica que TODA operación va tenant-scoped.
 */
import type { ArticleIngestStore } from '../../src/server/services/articleIngestService';
import type { TransmissionRow } from '../../src/server/services/transmissionService';

/** Fila de `transmissions` fabricada por el store en memoria. */
export type MemoryArticleTransmission = TransmissionRow & { tenantId: string };

export interface MemoryArticleIngestState {
    transmissions: MemoryArticleTransmission[];
    programs: Map<string, { id: string; tenantId: string }>;
    calls: Array<{ method: string; tenantId: string }>;
}

let seq = 0;

export function createMemoryArticleIngestStore(seed: {
    /** Programas del tenant válidos para programId (id + tenantId). */
    programs?: Array<{ id: string; tenantId: string }>;
} = {}): { store: ArticleIngestStore; state: MemoryArticleIngestState } {
    const state: MemoryArticleIngestState = {
        transmissions: [],
        programs: new Map(
            (seed.programs ?? []).map((p) => [`${p.tenantId}/${p.id}`, { ...p }]),
        ),
        calls: [],
    };

    const store: ArticleIngestStore = {
        async programBelongsToTenant(tenantId, programId) {
            state.calls.push({ method: 'programBelongsToTenant', tenantId });
            return state.programs.has(`${tenantId}/${programId}`);
        },

        async createArticleTransmission(v) {
            state.calls.push({ method: 'createArticleTransmission', tenantId: v.tenantId });
            const now = new Date();
            const row = {
                id: `tx-article-${++seq}`,
                tenantId: v.tenantId,
                programId: v.programId,
                scheduledTransmissionId: null,
                source: 'article',
                status: 'processing',
                streamUrl: v.url,
                resolvedStreamUrl: null,
                crudoRef: null,
                durationMinutes: null,
                startedAt: v.startedAt,
                endedAt: null,
                waitingSince: null,
                lastHeartbeatAt: null,
                errorMessage: null,
                pipelineConfig: v.pipelineConfig,
                createdAt: now,
                updatedAt: now,
            } as unknown as MemoryArticleTransmission;
            state.transmissions.push(row);
            return row;
        },
    };

    return { store, state };
}
