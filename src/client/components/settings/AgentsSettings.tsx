/**
 * AgentsSettings — CRUD mínimo de agentes custom del pipeline (F4.3).
 *
 * Un agente es una fila de `custom_agents` del tenant asignada a un hook
 * del pipeline unificado:
 *   - post_analysis: enriquece el análisis de cada segmento (sus
 *     segments/moments/quotes se suman a los del modelo).
 *   - post_note: edita el borrador de la nota antes de persistirla
 *     (title/content).
 *   - pre_publish: corre al aprobar en revisión, antes de encolar la
 *     publicación.
 *
 * El CRUD vive en `/api/agents` (tenant-scoped); los templates del
 * servidor precargan prompt + hook sugerido.
 */
import { useState } from 'react';
import {
  Bot, CheckCircle, AlertTriangle, Plus, Pencil, Trash2, Save, X,
  ChevronDown, ChevronUp, Sparkles, Globe,
} from 'lucide-react';
import { useApi } from '../../hooks/useApi';
import { useAsyncData } from '../../hooks/useAsyncData';
import { EmptyState, ErrorState, LoadingState } from '../feedback';

// ─── Tipos (espejo de /api/agents) ──────────────────────────────────────────

type HookId = 'post_analysis' | 'post_note' | 'pre_publish';

interface Agent {
  id: string;
  name: string;
  description: string;
  system_prompt: string;
  position: number;
  after_step: string;
  is_enabled: boolean;
  ai_provider: 'auto' | 'deepseek' | 'gemini';
  temperature: number;
  max_tokens: number;
  tools: string[];
  template_id: string | null;
}

interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  defaultAfterStep: string;
  systemPrompt: string;
  tools: string[];
  temperature: number;
  icon: string;
}

const HOOK_META: Record<HookId, { label: string; hint: string }> = {
  post_analysis: {
    label: 'Post-análisis',
    hint: 'Corre después del análisis de cada segmento — puede sumar segmentos, momentos y citas.',
  },
  post_note: {
    label: 'Post-nota',
    hint: 'Edita el borrador de la nota (título/cuerpo) antes de guardarla en revisión.',
  },
  pre_publish: {
    label: 'Pre-publicación',
    hint: 'Corre al aprobar en revisión, antes de enviar la nota a las redes.',
  },
};

const HOOK_IDS = Object.keys(HOOK_META) as HookId[];
const KNOWN_HOOKS = new Set<string>(HOOK_IDS);

const PROVIDERS = [
  { id: 'auto', label: 'Auto (default del tenant)' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'gemini', label: 'Gemini' },
] as const;

interface FormState {
  name: string;
  description: string;
  system_prompt: string;
  after_step: HookId;
  ai_provider: Agent['ai_provider'];
  temperature: number;
  max_tokens: number;
  is_enabled: boolean;
  web_search: boolean;
}

const EMPTY_FORM: FormState = {
  name: '',
  description: '',
  system_prompt: '',
  after_step: 'post_note',
  ai_provider: 'auto',
  temperature: 0.5,
  max_tokens: 2000,
  is_enabled: true,
  web_search: false,
};

function hookLabel(after_step: string): string {
  return KNOWN_HOOKS.has(after_step)
    ? HOOK_META[after_step as HookId].label
    : `Legacy (${after_step})`;
}

export function AgentsSettings() {
  const { fetchApi } = useApi();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const showToast = (type: 'success' | 'error', msg: string) => {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 3500);
  };

  const { loading, error, reload } = useAsyncData(
    async () => {
      const [agentsRes, templatesRes] = await Promise.all([
        fetchApi<{ agents: Agent[] }>('/agents'),
        fetchApi<{ templates: AgentTemplate[] }>('/agents/templates'),
      ]);
      setAgents(agentsRes.agents || []);
      setTemplates(templatesRes.templates || []);
      return agentsRes;
    },
    [],
  );

  const resetForm = () => {
    setForm(EMPTY_FORM);
    setEditingId(null);
    setShowForm(false);
  };

  const startCreate = () => {
    setForm(EMPTY_FORM);
    setEditingId(null);
    setShowForm(true);
  };

  const startEdit = (agent: Agent) => {
    setForm({
      name: agent.name,
      description: agent.description ?? '',
      system_prompt: agent.system_prompt,
      after_step: KNOWN_HOOKS.has(agent.after_step)
        ? (agent.after_step as HookId)
        : 'post_note',
      ai_provider: agent.ai_provider,
      temperature: agent.temperature,
      max_tokens: agent.max_tokens,
      is_enabled: agent.is_enabled,
      web_search: agent.tools?.includes('web_search') ?? false,
    });
    setEditingId(agent.id);
    setShowForm(true);
  };

  const applyTemplate = (tpl: AgentTemplate) => {
    setForm((f) => ({
      ...f,
      name: tpl.name,
      description: tpl.description,
      system_prompt: tpl.systemPrompt,
      after_step: KNOWN_HOOKS.has(tpl.defaultAfterStep)
        ? (tpl.defaultAfterStep as HookId)
        : 'post_note',
      temperature: tpl.temperature,
      web_search: tpl.tools?.includes('web_search') ?? false,
    }));
    setEditingId(null);
    setShowForm(true);
    setShowTemplates(false);
  };

  const saveAgent = async () => {
    if (!form.name.trim() || !form.system_prompt.trim()) {
      showToast('error', 'Nombre y system prompt son obligatorios');
      return;
    }
    setSaving(true);
    const body = {
      name: form.name.trim(),
      description: form.description.trim(),
      system_prompt: form.system_prompt,
      after_step: form.after_step,
      ai_provider: form.ai_provider,
      temperature: form.temperature,
      max_tokens: form.max_tokens,
      is_enabled: form.is_enabled,
      tools: form.web_search ? ['web_search'] : [],
    };
    try {
      if (editingId) {
        await fetchApi(`/agents/${editingId}`, { method: 'PUT', body });
        showToast('success', 'Agente actualizado');
      } else {
        await fetchApi('/agents', { method: 'POST', body });
        showToast('success', 'Agente creado');
      }
      resetForm();
      await reload();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Error al guardar');
    }
    setSaving(false);
  };

  const toggleEnabled = async (agent: Agent) => {
    try {
      await fetchApi(`/agents/${agent.id}`, {
        method: 'PUT',
        body: { is_enabled: !agent.is_enabled },
      });
      setAgents((prev) =>
        prev.map((a) => (a.id === agent.id ? { ...a, is_enabled: !a.is_enabled } : a)),
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Error al actualizar');
    }
  };

  const removeAgent = async (agent: Agent) => {
    try {
      await fetchApi(`/agents/${agent.id}`, { method: 'DELETE' });
      setAgents((prev) => prev.filter((a) => a.id !== agent.id));
      showToast('success', `Agente "${agent.name}" eliminado`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Error al eliminar');
    }
  };

  if (loading) return <LoadingState rows={3} text="Cargando agentes…" />;
  if (error) return <ErrorState error={error} compact onRetry={() => void reload()} />;

  return (
    <div className="space-y-5">
      {toast && (
        <div
          className={`flex items-center gap-3 px-4 py-3 rounded-xl border text-sm font-medium ${
            toast.type === 'success'
              ? 'bg-emerald-950/50 border-emerald-500/30 text-emerald-300'
              : 'bg-red-950/50 border-red-500/30 text-red-300'
          }`}
        >
          {toast.type === 'success'
            ? <CheckCircle className="w-4 h-4 shrink-0" />
            : <AlertTriangle className="w-4 h-4 shrink-0" />}
          {toast.msg}
        </div>
      )}

      {/* Acciones */}
      {!showForm && (
        <div className="flex items-center gap-2">
          <button onClick={startCreate} className="btn-primary inline-flex items-center gap-2 !py-2.5 !px-4">
            <Plus className="w-4 h-4" />
            Nuevo agente
          </button>
          {templates.length > 0 && (
            <button
              onClick={() => setShowTemplates((v) => !v)}
              className="btn-secondary inline-flex items-center gap-2 !py-2.5 !px-4"
            >
              <Sparkles className="w-4 h-4" />
              Templates
              {showTemplates ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
      )}

      {/* Templates */}
      {showTemplates && !showForm && (
        <div className="grid gap-2 sm:grid-cols-2">
          {templates.map((tpl) => (
            <button
              key={tpl.id}
              onClick={() => applyTemplate(tpl)}
              className="text-left p-4 rounded-xl bg-white/[0.03] border border-white/[0.06] hover:border-cyan-400/30 hover:bg-cyan-500/[0.04] transition-all duration-200 group"
            >
              <p className="text-sm font-semibold text-white/80 flex items-center gap-2">
                <span>{tpl.icon}</span> {tpl.name}
              </p>
              <p className="text-xs text-white/35 mt-1 leading-relaxed">{tpl.description}</p>
              <p className="text-[10px] text-cyan-400/60 mt-2 uppercase tracking-wider">
                {hookLabel(tpl.defaultAfterStep)}
              </p>
            </button>
          ))}
        </div>
      )}

      {/* Formulario alta/edición */}
      {showForm && (
        <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold text-white/70">
              {editingId ? 'Editar agente' : 'Nuevo agente'}
            </h4>
            <button onClick={resetForm} className="text-white/30 hover:text-white/70 transition-colors" aria-label="Cerrar formulario">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">Nombre</label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="input-premium"
                placeholder="Fact Checker"
                maxLength={120}
              />
            </div>
            <div>
              <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">Descripción</label>
              <input
                type="text"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                className="input-premium"
                placeholder="Qué hace este agente"
                maxLength={240}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">Hook point</label>
              <select
                value={form.after_step}
                onChange={(e) => setForm({ ...form, after_step: e.target.value as HookId })}
                className="input-premium"
              >
                {HOOK_IDS.map((h) => (
                  <option key={h} value={h}>{HOOK_META[h].label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">Proveedor IA</label>
              <select
                value={form.ai_provider}
                onChange={(e) => setForm({ ...form, ai_provider: e.target.value as Agent['ai_provider'] })}
                className="input-premium"
              >
                {PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">Temperatura</label>
                <input
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={form.temperature}
                  onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
                  className="input-premium"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">Max tokens</label>
                <input
                  type="number"
                  min={100}
                  max={32000}
                  step={100}
                  value={form.max_tokens}
                  onChange={(e) => setForm({ ...form, max_tokens: Number(e.target.value) })}
                  className="input-premium"
                />
              </div>
            </div>
          </div>

          <p className="text-xs text-white/30 -mt-1">{HOOK_META[form.after_step].hint}</p>

          <div>
            <label className="text-xs font-medium text-white/40 mb-1.5 block uppercase tracking-wider">System prompt</label>
            <textarea
              value={form.system_prompt}
              onChange={(e) => setForm({ ...form, system_prompt: e.target.value })}
              className="input-premium min-h-[140px] font-mono text-xs leading-relaxed"
              placeholder={'Sos un asistente editorial. Recibís el JSON del paso anterior y respondés SOLO JSON válido...'}
            />
            <p className="text-xs text-white/20 mt-1.5">
              El agente recibe el output del paso anterior como JSON y debe responder JSON válido.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-sm text-white/60 cursor-pointer">
              <input
                type="checkbox"
                checked={form.is_enabled}
                onChange={(e) => setForm({ ...form, is_enabled: e.target.checked })}
                className="accent-cyan-400 w-4 h-4"
              />
              Habilitado
            </label>
            <label className="flex items-center gap-2 text-sm text-white/60 cursor-pointer">
              <input
                type="checkbox"
                checked={form.web_search}
                onChange={(e) => setForm({ ...form, web_search: e.target.checked })}
                className="accent-cyan-400 w-4 h-4"
              />
              <Globe className="w-3.5 h-3.5 text-white/40" />
              Búsqueda web
            </label>
          </div>

          <div className="flex justify-end gap-2">
            <button onClick={resetForm} className="btn-secondary !py-2.5 !px-4">Cancelar</button>
            <button
              onClick={saveAgent}
              disabled={saving || !form.name.trim() || !form.system_prompt.trim()}
              className="btn-primary inline-flex items-center gap-2 !py-2.5 !px-4 disabled:opacity-40"
            >
              <Save className="w-4 h-4" />
              {saving ? 'Guardando…' : editingId ? 'Guardar cambios' : 'Crear agente'}
            </button>
          </div>
        </div>
      )}

      {/* Lista de agentes */}
      {agents.length === 0 && !showForm ? (
        <EmptyState
          compact
          icon={<Bot />}
          title="Sin agentes configurados"
          description="Creá un agente o arrancá desde un template para automatizar pasos del pipeline editorial."
          className="border border-dashed border-white/[0.07] rounded-2xl"
        />
      ) : (
        <div className="space-y-2">
          {agents.map((agent) => (
            <div
              key={agent.id}
              className={`flex items-start gap-3 p-4 rounded-xl border transition-all duration-200 ${
                agent.is_enabled
                  ? 'bg-white/[0.03] border-white/[0.06]'
                  : 'bg-transparent border-white/[0.04] opacity-60'
              }`}
            >
              <div className="w-8 h-8 rounded-lg bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center shrink-0 mt-0.5">
                <Bot className="w-4 h-4 text-cyan-300" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold text-white/80">{agent.name}</p>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-500/10 border border-cyan-500/25 text-cyan-300 uppercase tracking-wider">
                    {hookLabel(agent.after_step)}
                  </span>
                  {agent.tools?.includes('web_search') && (
                    <Globe className="w-3.5 h-3.5 text-white/30" />
                  )}
                </div>
                {agent.description && (
                  <p className="text-xs text-white/35 mt-1 truncate">{agent.description}</p>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  onClick={() => void toggleEnabled(agent)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    agent.is_enabled
                      ? 'text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20'
                      : 'text-white/40 bg-white/[0.04] hover:bg-white/[0.08]'
                  }`}
                >
                  {agent.is_enabled ? 'Activo' : 'Pausado'}
                </button>
                <button
                  onClick={() => startEdit(agent)}
                  className="p-2 rounded-lg text-white/40 hover:text-white/80 hover:bg-white/[0.06] transition-colors"
                  aria-label={`Editar ${agent.name}`}
                >
                  <Pencil className="w-4 h-4" />
                </button>
                <button
                  onClick={() => void removeAgent(agent)}
                  className="p-2 rounded-lg text-white/30 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                  aria-label={`Eliminar ${agent.name}`}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
