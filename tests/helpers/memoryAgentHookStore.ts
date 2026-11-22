/**
 * memoryAgentHookStore — implementación en memoria de `AgentHookStore`
 * para tests de `agentHookService` (F4.3). Sin DB: los mismos filtros que
 * la implementación drizzle — `tenant_id` + `is_enabled` + `after_step`
 * ∈ `AGENT_HOOK_ALIASES[hook]` (canónico o alias legacy), ordenados por
 * `position` — así los tests de aislamiento/orden ejercitan la MISMA
 * semántica que la query real.
 */
import {
    AGENT_HOOK_ALIASES,
    type AgentHook,
    type CustomAgent,
} from '../../src/shared/types';
import type { AgentHookStore } from '../../src/server/services/agentHookService';

export interface MemoryAgentRow extends CustomAgent {
    tenantId: string;
}

export function makeAgent(over: Partial<MemoryAgentRow> & { id: string }): MemoryAgentRow {
    return {
        name: over.id,
        description: '',
        system_prompt: 'sys',
        position: 0,
        after_step: 'post_note',
        is_enabled: true,
        ai_provider: 'auto',
        temperature: 0.5,
        max_tokens: 2000,
        tools: [],
        template_id: null,
        tenantId: 'tenant-a',
        ...over,
    };
}

export function createMemoryAgentHookStore(seed: MemoryAgentRow[] = []): {
    store: AgentHookStore;
    state: { agents: MemoryAgentRow[] };
} {
    const state = { agents: seed.map((a) => ({ ...a })) };

    const store: AgentHookStore = {
        async listEnabledForHook(tenantId: string, hook: AgentHook) {
            const accepted = AGENT_HOOK_ALIASES[hook];
            return state.agents
                .filter(
                    (a) =>
                        a.tenantId === tenantId &&
                        a.is_enabled &&
                        accepted.includes(a.after_step),
                )
                .sort((a, b) => a.position - b.position)
                .map((a) => ({ ...a }));
        },
    };

    return { store, state };
}
