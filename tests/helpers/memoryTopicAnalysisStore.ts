/**
 * memoryTopicAnalysisStore — implementación en memoria de
 * `TopicAnalysisStore` para tests de `topicAnalysisService`. Sin DB: los
 * mismos filtros por tenant+scope que la implementación drizzle (un
 * tenant ajeno no lee ni escribe filas de otro).
 *
 * `state.calls` loggea `{method, tenantId, transmissionId}` de cada
 * llamada — el test de aislamiento lo usa para verificar que TODA query
 * va tenant-scoped.
 */
import type { TopicAnalysisStore } from '../../src/server/services/topicAnalysisService';

export interface MemoryPendingRow {
    tenantId: string;
    transmissionId: string | null;
    topic: string;
}

export interface MemoryTopicAnalysisState {
    rows: MemoryPendingRow[];
    calls: Array<{ method: string; tenantId: string; transmissionId: string | null }>;
}

function sameScope(
    row: MemoryPendingRow,
    tenantId: string,
    transmissionId: string | null,
): boolean {
    return row.tenantId === tenantId && row.transmissionId === transmissionId;
}

export function createMemoryTopicAnalysisStore(seed: {
    pending?: MemoryPendingRow[];
} = {}): { store: TopicAnalysisStore; state: MemoryTopicAnalysisState } {
    const state: MemoryTopicAnalysisState = {
        rows: (seed.pending ?? []).map((r) => ({ ...r })),
        calls: [],
    };

    const store: TopicAnalysisStore = {
        async listPendingTopics(tenantId, transmissionId) {
            state.calls.push({ method: 'listPendingTopics', tenantId, transmissionId });
            return [
                ...new Set(
                    state.rows
                        .filter((r) => sameScope(r, tenantId, transmissionId))
                        .map((r) => r.topic),
                ),
            ];
        },

        async replacePendingTopics(tenantId, transmissionId, topics) {
            state.calls.push({
                method: 'replacePendingTopics',
                tenantId,
                transmissionId,
            });
            state.rows = state.rows.filter(
                (r) => !sameScope(r, tenantId, transmissionId),
            );
            for (const topic of topics) {
                state.rows.push({ tenantId, transmissionId, topic });
            }
        },
    };

    return { store, state };
}
