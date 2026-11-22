import type { Express, Request, Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { requireAuth } from "../middleware/auth.js";
import { createAgent, getAgent, getAllAgents, updateAgent, deleteAgent } from "../services/databaseService.js";
import { AGENT_TEMPLATES } from "../services/agentTemplates.js";
import {
  AGENT_HOOKS,
  normalizeAgentHook,
  type AgentHook,
  type CustomAgent,
} from "../../shared/types.js";

// ---------------------------------------------------------------------------
// F4.3 — CRUD de agentes custom, tenant-scoped y sobre hooks del pipeline
// unificado (post_analysis | post_note | pre_publish). Antes todas las
// queries caían al system tenant y getAgent/deleteAgent ignoraban tenant —
// ahora TODO filtra por req.auth.tenantId y los ids ajenos son 404/403.
//
// `after_step` acepta el hook canónico o un nombre de nodo legacy (se
// normaliza a canónico via normalizeAgentHook y se persiste canónico — el
// runner del hook service sólo entiende valores normalizados).
// ---------------------------------------------------------------------------

const HOOK_LABELS: Record<AgentHook, string> = {
  post_analysis: 'Post-análisis del segmento',
  post_note: 'Post-generación de la nota',
  pre_publish: 'Pre-publicación (aprobación)',
};

export function registerAgentRoutes(app: Express): void {
  // List agents del tenant
  app.get("/api/agents", requireAuth, async (req: Request, res: Response) => {
    try {
      const agents = await getAllAgents(req.auth!.tenantId);
      res.json({ agents });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  // Get agent templates + hooks canónicos para el formulario
  app.get("/api/agents/templates", requireAuth, (_req: Request, res: Response) => {
    res.json({
      templates: AGENT_TEMPLATES,
      hooks: AGENT_HOOKS.map((id) => ({ id, label: HOOK_LABELS[id] })),
    });
  });

  // Get single agent (404 si no es del tenant)
  app.get("/api/agents/:id", requireAuth, async (req: Request, res: Response) => {
    const agent = await getAgent(String(req.params.id), req.auth!.tenantId) as CustomAgent | null;
    if (!agent) {
      res.status(404).json({ error: "Agente no encontrado" });
      return;
    }
    res.json(agent);
  });

  // Create agent
  app.post("/api/agents", requireAuth, async (req: Request, res: Response) => {
    const tenantId = req.auth!.tenantId;
    const { name, description, system_prompt, after_step, position, ai_provider, temperature, max_tokens, tools, template_id } = req.body;

    if (!name || !system_prompt || !after_step) {
      res.status(400).json({ error: "Se requiere name, system_prompt y after_step" });
      return;
    }

    const hook = normalizeAgentHook(after_step);
    if (!hook) {
      res.status(400).json({
        error: `after_step inválido: '${after_step}'. Válidos: ${AGENT_HOOKS.join(', ')}`,
      });
      return;
    }

    try {
      const agent = await createAgent({
        id: uuidv4(),
        name, description, system_prompt,
        after_step: hook, // siempre canónico
        position: position || 0,
        ai_provider: ai_provider || 'auto',
        temperature: temperature || 0.5,
        max_tokens: max_tokens || 2000,
        tools: tools || [],
        template_id: template_id || null,
      }, tenantId);
      res.json({ success: true, agent });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  // Update agent (normaliza after_step si viene)
  app.put("/api/agents/:id", requireAuth, async (req: Request, res: Response) => {
    const tenantId = req.auth!.tenantId;
    const id = String(req.params.id);
    const existing = await getAgent(id, tenantId);
    if (!existing) {
      res.status(404).json({ error: "Agente no encontrado" });
      return;
    }

    const body = { ...(req.body as Record<string, unknown>) };
    if (body.after_step !== undefined) {
      const hook = normalizeAgentHook(body.after_step);
      if (!hook) {
        res.status(400).json({
          error: `after_step inválido: '${body.after_step}'. Válidos: ${AGENT_HOOKS.join(', ')}`,
        });
        return;
      }
      body.after_step = hook;
    }

    try {
      const updated = await updateAgent(id, body, tenantId);
      res.json({ success: true, agent: updated });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  // Delete agent (sólo si es del tenant)
  app.delete("/api/agents/:id", requireAuth, async (req: Request, res: Response) => {
    const deleted = await deleteAgent(String(req.params.id), req.auth!.tenantId);
    if (!deleted) {
      res.status(404).json({ error: "Agente no encontrado" });
      return;
    }
    res.json({ success: true });
  });
}
