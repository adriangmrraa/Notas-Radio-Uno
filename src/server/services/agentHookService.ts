/**
 * agentHookService — hook points de agentes custom en el pipeline unificado
 * (F4.3).
 *
 * Modelo de integración (reemplaza al editor de nodos + `node_order`,
 * retirado en F4.2): un agente es una fila de `custom_agents` del tenant
 * con `after_step` = hook canónico:
 *
 *   - `post_analysis` — corre dentro de `analyzeAndPersistWindow`
 *     (analysisEngineService) DESPUÉS del analyzer y ANTES de persistir.
 *     Input: `{ transcript, segments, moments, quotes }`. Los arrays que el
 *     agente emite se AGREGAN al resultado del análisis (sanitizados con las
 *     mismas reglas que la salida del modelo) → caen a
 *     `transmission_segments`/`transmission_moments` y desde ahí alimentan
 *     notas, clips y la sala en vivo.
 *   - `post_note` — corre en `generateNote` (noteFactoryService) sobre el
 *     borrador ya generado y ANTES del insert + multiplicador de variantes.
 *     Input: `{ title, content, quotes, transmissionId, programId, format }`.
 *     Keys reconocidas del output: `title` y `content` (con alias
 *     `body`/`correctedText`/`optimizedText` → content).
 *   - `pre_publish` — corre en `POST /api/review/:id/approve` ANTES de
 *     encolar publish jobs / publishToChannels. Mismo input/output que
 *     `post_note` + `imageUrl`/`contentVariants`/`publicationId`. Los
 *     cambios se persisten (`updatePublicationContent`) y quedan asiento en
 *     `edit_history` — el revisor aprobó el texto corregido por el agente.
 *
 * Semántica del runner:
 *   - Agentes `is_enabled` del hook, ordenados por `position`, encadenados:
 *     el output mergeado de uno es el input del siguiente (como el viejo
 *     `runAgentsAfterStep` del pipeline legacy).
 *   - LIST_MERGE_KEYS (`segments`/`moments`/`quotes`): append acumulativo
 *     entre agentes — un agente que emite una lista la CONCATENA a la que
 *     venía, no la pisa. Escalares: último escritor gana.
 *   - Un agente que falla pasa el input sin tocar (el propio executeAgent
 *     ya degrada así; el runner además cubre throw externo) — los agentes
 *     nunca cortan el pipeline.
 *   - TODA query filtra por `tenant_id` (custom_agents.tenant_id NOT NULL).
 *     Filas legacy con `after_step` de nodo viejo se resuelven via
 *     `normalizeAgentHook` — reviven en el hook equivalente.
 *
 * En `pipelineService` (runtime de scheduled jobs) los substeps legacy
 * mapean al hook del ÚLTIMO subpaso de cada dominio — `search`→post_analysis,
 * `generate_title`→post_note, `generate_flyer`→pre_publish — así un agente
 * no corre dos veces dentro del mismo dominio de paso.
 *
 * Follow-up documentado: scoping por `program_id` (el contexto ya viaja en
 * el input; falta la columna + UI). El plan limit `maxCustomAgents` existe
 * en billing pero hoy no se enforcea en POST /api/agents.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';

import { db, type Database } from '../db/index.js';
import { customAgents } from '../db/schema/agents.js';
import { executeAgent } from './agentExecutionService.js';
import {
  AGENT_HOOKS,
  AGENT_HOOK_ALIASES,
  normalizeAgentHook,
  type AgentHook,
  type AgentInput,
  type AgentOutput,
  type AiUsageContext,
  type CustomAgent,
} from '../../shared/types.js';

// ---------------------------------------------------------------------------
// Store — query de agentes habilitados por hook (tenant-scoped)
// ---------------------------------------------------------------------------

export interface AgentHookStore {
  /**
   * Agentes habilitados del tenant cuyo `after_step` resuelve al hook —
   * acepta tanto el valor canónico como los alias legacy, ordenados por
   * `position`.
   */
  listEnabledForHook(tenantId: string, hook: AgentHook): Promise<CustomAgent[]>;
}

/** Implementación drizzle — filtra por tenant_id + is_enabled + hook. */
export function createDrizzleAgentHookStore(
  executor: Database = db,
): AgentHookStore {
  return {
    async listEnabledForHook(tenantId, hook) {
      const rows = await executor
        .select()
        .from(customAgents)
        .where(
          and(
            eq(customAgents.tenantId, tenantId),
            eq(customAgents.isEnabled, true),
            inArray(customAgents.afterStep, [...AGENT_HOOK_ALIASES[hook]]),
          ),
        )
        .orderBy(asc(customAgents.position), asc(customAgents.createdAt));
      return rows.map(mapRowToAgent);
    },
  };
}

function mapRowToAgent(row: typeof customAgents.$inferSelect): CustomAgent {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    system_prompt: row.systemPrompt,
    position: row.position,
    after_step: row.afterStep ?? '',
    is_enabled: row.isEnabled,
    ai_provider: (row.aiProvider as CustomAgent['ai_provider']) || 'auto',
    temperature: row.temperature,
    max_tokens: row.maxTokens,
    tools: Array.isArray(row.tools) ? (row.tools as string[]) : [],
    template_id: row.templateId ?? null,
    created_at: row.createdAt?.toISOString(),
    updated_at: row.updatedAt?.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Runner genérico — encadena agentes habilitados de un hook
// ---------------------------------------------------------------------------

/**
 * Keys cuyos arrays se concatenan entre agentes (append acumulativo). Son
 * los fragmentos del `AnalysisResult` que el hook `post_analysis`
 * enriquece — un agente que emite `segments` los SUMA a los que venían.
 */
const LIST_MERGE_KEYS = ['segments', 'moments', 'quotes'] as const;

export type ExecuteAgentFn = (
  agent: CustomAgent,
  input: AgentInput,
  usageCtx?: AiUsageContext,
) => Promise<AgentOutput>;

export interface AgentRunRecord {
  agentId: string;
  agentName: string;
  ok: boolean;
  provider: string;
  executionTimeMs: number;
  error?: string;
}

export interface AgentHookDeps {
  store?: AgentHookStore;
  /** Default `executeAgent` (agentExecutionService) — nunca se reescribe. */
  execute?: ExecuteAgentFn;
}

export interface AgentHookResult {
  /** Data bag encadenado: input + merge acumulado de los outputs. */
  data: Record<string, unknown>;
  /** Agentes que efectivamente corrieron (para observabilidad/tests). */
  runs: AgentRunRecord[];
}

/**
 * Corre los agentes habilitados del tenant para `hook` en cadena.
 * Si el store falla o no hay agentes devuelve `{ data: input, runs: [] }` —
 * nunca propaga errores hacia el pipeline.
 */
export async function runAgentsForHook(
  args: {
    hook: AgentHook;
    tenantId: string;
    input: Record<string, unknown>;
    usageCtx?: AiUsageContext;
  },
  deps: AgentHookDeps = {},
): Promise<AgentHookResult> {
  const store = deps.store ?? createDrizzleAgentHookStore();
  const execute = deps.execute ?? executeAgent;

  let agents: CustomAgent[] = [];
  try {
    agents = await store.listEnabledForHook(args.tenantId, args.hook);
  } catch (err) {
    console.warn(
      `[AgentHook] store falló en ${args.hook} (tenant ${args.tenantId}):`,
      err instanceof Error ? err.message : err,
    );
    return { data: { ...args.input }, runs: [] };
  }

  const runs: AgentRunRecord[] = [];
  let current: Record<string, unknown> = { ...args.input };

  for (const agent of agents) {
    const started = Date.now();
    try {
      const out = await execute(
        agent,
        {
          nodeId: `agent_${agent.id}`,
          previousNodeId: `hook:${args.hook}`,
          data: current,
        },
        args.usageCtx,
      );

      const merged: Record<string, unknown> = { ...current, ...out.data };
      // Append acumulativo en las listas: sólo cuando el agente emitió un
      // array NUEVO (reference inequality — el merge interno de
      // executeAgent conserva la referencia si la key no se tocó).
      for (const key of LIST_MERGE_KEYS) {
        const prev = current[key];
        const next = out.data[key];
        if (Array.isArray(next) && next !== prev) {
          merged[key] = [...(Array.isArray(prev) ? prev : []), ...next];
        }
      }
      current = merged;
      runs.push({
        agentId: agent.id,
        agentName: agent.name,
        ok: out.provider !== 'error',
        provider: out.provider,
        executionTimeMs: out.executionTimeMs ?? Date.now() - started,
      });
    } catch (err) {
      runs.push({
        agentId: agent.id,
        agentName: agent.name,
        ok: false,
        provider: 'error',
        executionTimeMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { data: current, runs };
}

// ---------------------------------------------------------------------------
// Helper de hooks de publicación (post_note + pre_publish comparten shape)
// ---------------------------------------------------------------------------

/** Keys del output del agente que pisan `content` (en orden de prioridad). */
const CONTENT_KEYS = ['content', 'body', 'correctedText', 'optimizedText'] as const;

export interface PublicationAgentPatch {
  /** Texto final tras la cadena (idéntico al input si nada aplicó). */
  title: string;
  content: string;
  /** true si algún agente modificó title/content. */
  changed: boolean;
  /** Nombres de los agentes que corrieron ok (proveniencia). */
  agentsApplied: string[];
  runs: AgentRunRecord[];
}

function pickString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Corre los agentes del hook sobre los campos editables de una publicación
 * y devuelve el patch efectivo. `fields` lleva además el contexto
 * (publicationId/transmissionId/programId/format/imageUrl...) que entra
 * plano en el data bag del agente.
 */
export async function runPublicationAgents(
  hook: Extract<AgentHook, 'post_note' | 'pre_publish'>,
  args: {
    tenantId: string;
    title?: string | null;
    content?: string | null;
    fields?: Record<string, unknown>;
    usageCtx?: AiUsageContext;
  },
  deps: AgentHookDeps = {},
): Promise<PublicationAgentPatch> {
  const baseTitle = args.title ?? '';
  const baseContent = args.content ?? '';
  const { data, runs } = await runAgentsForHook(
    {
      hook,
      tenantId: args.tenantId,
      input: {
        ...(args.fields ?? {}),
        title: baseTitle,
        content: baseContent,
      },
      usageCtx: args.usageCtx,
    },
    deps,
  );

  const title = pickString(data.title) ?? baseTitle;
  // `content` viaja en el bag (= base si ningún agente lo tocó): los alias
  // (body/correctedText/optimizedText) sólo se consultan cuando el agente
  // NO pisó `content` directamente — si no, nunca podrían ganar.
  let content = pickString(data.content) ?? baseContent;
  if (content === baseContent) {
    for (const key of CONTENT_KEYS.slice(1)) {
      const v = pickString(data[key]);
      if (v) {
        content = v;
        break;
      }
    }
  }

  return {
    title,
    content,
    changed: title !== baseTitle || content !== baseContent,
    agentsApplied: runs.filter((r) => r.ok).map((r) => r.agentName),
    runs,
  };
}

export { AGENT_HOOKS, AGENT_HOOK_ALIASES, normalizeAgentHook };
export type { AgentHook };
