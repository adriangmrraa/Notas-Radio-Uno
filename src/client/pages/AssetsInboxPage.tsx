import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FilterX, ImagePlus, Inbox, Sparkles } from 'lucide-react';
import { useApi } from '../hooks/useApi';
import { useAsyncData } from '../hooks/useAsyncData';
import { EmptyState, ErrorState, LoadingState } from '../components/feedback';

type Asset = {
  id: string;
  kind: string;
  title: string | null;
  status: string;
  payload?: { publicPath?: string; imageSource?: string };
};
type Page = { assets: Asset[]; total: number; page: number; pageSize: number };
type Program = { id: string; name: string };
type Transmission = { id: string; programId?: string | null; name?: string; status?: string };

const KIND_LABELS: Record<string, string> = {
  clip: 'Clip',
  note: 'Nota',
  flyer: 'Flyer',
  post: 'Post',
  image: 'Imagen',
};

const STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  pending_review: 'Revisión pendiente',
  approved: 'Aprobado',
  published: 'Publicado',
  archived: 'Archivado',
};

const DEFAULT_TEXT_INSTRUCTION = 'Mejorá claridad y concisión sin inventar hechos.';
const DEFAULT_IMAGE_INSTRUCTION = 'Regenerá la imagen manteniendo el contexto editorial.';

interface TextEditState {
  assetId: string;
  instruction: string;
  proposal: string | null;
  provider: string | null;
  proposing: boolean;
  applying: boolean;
}

interface FlyerRegenState {
  assetId: string;
  instruction: string;
  running: boolean;
}

export function AssetsInboxPage() {
  const { fetchApi } = useApi();
  const navigate = useNavigate();
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [programId, setProgramId] = useState('');
  const [transmissionId, setTransmissionId] = useState('');
  const [programs, setPrograms] = useState<Program[]>([]);
  const [transmissions, setTransmissions] = useState<Transmission[]>([]);
  const [page, setPage] = useState(1);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [action, setAction] = useState<string | null>(null);
  const [textEdit, setTextEdit] = useState<TextEditState | null>(null);
  const [flyerRegen, setFlyerRegen] = useState<FlyerRegenState | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [uploadingImage, setUploadingImage] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetchApi<{ programs?: Program[] }>('/programs')
      .then((r) => setPrograms(r.programs ?? []))
      .catch(() => {});
    fetchApi<{ transmissions?: Transmission[] }>('/transmissions')
      .then((r) => setTransmissions(r.transmissions ?? []))
      .catch(() => {});
  }, [fetchApi]);

  const visibleTransmissions = transmissions.filter((t) => !programId || t.programId === programId);

  const query = useMemo(() => {
    const q = new URLSearchParams({ page: String(page), pageSize: '25' });
    if (kind) q.set('kind', kind);
    if (status) q.set('status', status);
    if (programId) q.set('programId', programId);
    if (transmissionId) q.set('transmissionId', transmissionId);
    return q;
  }, [kind, status, programId, transmissionId, page]);

  const { data, loading, error, reload } = useAsyncData<Page>(
    () => fetchApi<Page>(`/assets?${query}`),
    [query, refreshTick],
  );

  const assets = data?.assets ?? [];
  const hasFilters = Boolean(kind || status || programId || transmissionId);

  const clearFilters = () => {
    setKind('');
    setStatus('');
    setProgramId('');
    setTransmissionId('');
    setPage(1);
  };

  const errorMessage = (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback;

  const startTextEdit = (asset: Asset) => {
    setFeedback(null);
    setFlyerRegen(null);
    setTextEdit({
      assetId: asset.id,
      instruction: DEFAULT_TEXT_INSTRUCTION,
      proposal: null,
      provider: null,
      proposing: false,
      applying: false,
    });
  };

  const requestProposal = async () => {
    if (!textEdit) return;
    setFeedback(null);
    setTextEdit({ ...textEdit, proposing: true, proposal: null, provider: null });
    try {
      const result = await fetchApi<{ proposal: string; provider: string }>(
        `/assets/${textEdit.assetId}/edit-text`,
        { method: 'POST', body: { instruction: textEdit.instruction } },
      );
      setTextEdit((current) =>
        current ? { ...current, proposal: result.proposal, provider: result.provider, proposing: false } : current,
      );
    } catch (error) {
      setTextEdit((current) => (current ? { ...current, proposing: false } : current));
      setFeedback(errorMessage(error, 'Falló la edición con IA.'));
    }
  };

  const applyProposal = async () => {
    if (!textEdit || !textEdit.proposal) return;
    setTextEdit({ ...textEdit, applying: true });
    try {
      await fetchApi(`/assets/${textEdit.assetId}/apply-text`, {
        method: 'POST',
        body: { text: textEdit.proposal },
      });
      setTextEdit(null);
      setFeedback('Edición aplicada: se actualizó el asset y la publicación.');
      setRefreshTick((tick) => tick + 1);
    } catch (error) {
      setTextEdit((current) => (current ? { ...current, applying: false } : current));
      setFeedback(errorMessage(error, 'No se pudo aplicar la edición.'));
    }
  };

  const reprocessClip = async (asset: Asset) => {
    setAction(`${asset.id}:reprocess`);
    setFeedback(null);
    try {
      const result = await fetchApi<{ jobId: string }>(`/assets/${asset.id}/regenerate`, {
        method: 'POST',
        body: {},
      });
      setFeedback(`Re-encuadre del clip encolado (job ${result.jobId}).`);
    } catch (error) {
      setFeedback(errorMessage(error, 'No se pudo encolar el reprocesamiento.'));
    } finally {
      setAction(null);
    }
  };

  const startFlyerRegen = (asset: Asset) => {
    setFeedback(null);
    setTextEdit(null);
    setFlyerRegen({ assetId: asset.id, instruction: DEFAULT_IMAGE_INSTRUCTION, running: false });
  };

  const regenerateFlyer = async () => {
    if (!flyerRegen) return;
    setFeedback(null);
    setFlyerRegen({ ...flyerRegen, running: true });
    try {
      await fetchApi(`/assets/${flyerRegen.assetId}/regenerate`, {
        method: 'POST',
        body: { instruction: flyerRegen.instruction },
      });
      setFlyerRegen(null);
      setFeedback('Imagen regenerada y vinculada al asset.');
      setRefreshTick((tick) => tick + 1);
    } catch (error) {
      setFlyerRegen((current) => (current ? { ...current, running: false } : current));
      setFeedback(errorMessage(error, 'No se pudo regenerar la imagen.'));
    }
  };

  // ── F3.3: imágenes del ledger (upload, aprobación, regeneración) ──────

  const uploadImage = async (file: File) => {
    setUploadingImage(true);
    setFeedback(null);
    try {
      const form = new FormData();
      form.append('file', file);
      await fetchApi('/assets/upload-image', { method: 'POST', body: form });
      setFeedback('Imagen subida — quedó en borrador, aprobala para usarla como fuente.');
      setRefreshTick((tick) => tick + 1);
    } catch (error) {
      setFeedback(errorMessage(error, 'No se pudo subir la imagen.'));
    } finally {
      setUploadingImage(false);
      if (imageInputRef.current) imageInputRef.current.value = '';
    }
  };

  // La máquina de estados no salta: draft → pending_review → approved.
  const transitionAsset = async (asset: Asset, to: string) => {
    await fetchApi(`/assets/${asset.id}/transition`, {
      method: 'POST',
      body: { to },
    });
  };

  const approveAsset = async (asset: Asset) => {
    setAction(`${asset.id}:approve`);
    setFeedback(null);
    try {
      if (asset.status === 'draft') await transitionAsset(asset, 'pending_review');
      await transitionAsset(asset, 'approved');
      setFeedback('Imagen aprobada — ya puede ser fuente de las notas.');
      setRefreshTick((tick) => tick + 1);
    } catch (error) {
      setFeedback(errorMessage(error, 'No se pudo aprobar el asset.'));
    } finally {
      setAction(null);
    }
  };

  const archiveAsset = async (asset: Asset) => {
    setAction(`${asset.id}:archive`);
    setFeedback(null);
    try {
      await transitionAsset(asset, 'archived');
      setFeedback('Asset archivado.');
      setRefreshTick((tick) => tick + 1);
    } catch (error) {
      setFeedback(errorMessage(error, 'No se pudo archivar el asset.'));
    } finally {
      setAction(null);
    }
  };

  // Regenera por la cadena de fuentes (personas → assets → web → IA).
  // En notas además escribe image_url/image_path de la publicación.
  const regenerateAssetImage = async (asset: Asset) => {
    setAction(`${asset.id}:regen-image`);
    setFeedback(null);
    try {
      const result = await fetchApi<{ source?: string }>(
        `/assets/${asset.id}/regenerate-image`,
        { method: 'POST', body: {} },
      );
      setFeedback(
        asset.kind === 'note'
          ? 'Imagen de la nota regenerada.'
          : `Imagen regenerada (fuente: ${result.source ?? 'desconocida'}).`,
      );
      setRefreshTick((tick) => tick + 1);
    } catch (error) {
      setFeedback(errorMessage(error, 'No se pudo regenerar la imagen.'));
    } finally {
      setAction(null);
    }
  };

  return (
    <section className="p-4 md:p-8 space-y-6">
      <div className="flex justify-between">
        <div>
          <h2 className="text-xl font-semibold text-white">Bandeja de assets</h2>
          <p className="text-sm text-white/50">Contenido editorial unificado.</p>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            aria-label="Archivo de imagen"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void uploadImage(file);
            }}
          />
          <button
            type="button"
            className="btn-secondary"
            disabled={uploadingImage}
            onClick={() => imageInputRef.current?.click()}
          >
            <ImagePlus className="w-4 h-4" />
            {uploadingImage ? 'Subiendo…' : 'Subir imagen'}
          </button>
          <button
            type="button"
            onClick={clearFilters}
            className="btn-secondary"
          >
            <FilterX className="w-4 h-4" />
            Limpiar filtros
          </button>
        </div>
      </div>

      {feedback && <p role="status">{feedback}</p>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <label>
          Tipo
          <select aria-label="Tipo" value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }}>
            <option value="">Todos</option>
            {['clip', 'note', 'flyer', 'post', 'image'].map((value) => (
              <option key={value} value={value}>{KIND_LABELS[value] ?? value}</option>
            ))}
          </select>
        </label>
        <label>
          Estado
          <select aria-label="Estado" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">Todos</option>
            {['draft', 'pending_review', 'approved', 'published', 'archived'].map((value) => (
              <option key={value} value={value}>{STATUS_LABELS[value] ?? value}</option>
            ))}
          </select>
        </label>
        <label>
          Programa
          <select
            aria-label="Programa"
            value={programId}
            onChange={(e) => { setProgramId(e.target.value); setTransmissionId(''); setPage(1); }}
          >
            <option value="">Todos</option>
            {programs.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
        <label>
          Transmisión
          <select aria-label="Transmisión" value={transmissionId} onChange={(e) => { setTransmissionId(e.target.value); setPage(1); }}>
            <option value="">Todas</option>
            {visibleTransmissions.map((t) => (
              <option key={t.id} value={t.id}>{t.name || t.status || t.id}</option>
            ))}
          </select>
        </label>
      </div>

      {loading ? (
        <LoadingState text="Cargando assets…" />
      ) : error ? (
        <ErrorState error={error} onRetry={() => void reload()} />
      ) : assets.length === 0 ? (
        hasFilters ? (
          <EmptyState
            icon={<Inbox />}
            title="No hay assets para estos filtros"
            description="Probá con otros filtros o limpialos para ver todo el material."
            action={{ label: 'Limpiar filtros', onClick: clearFilters }}
          />
        ) : (
          <EmptyState
            icon={<Inbox />}
            title="Todavía no hay materiales"
            description="Los assets se generan a partir de tus transmisiones, clips y notas."
            action={{ label: 'Ir a En vivo', to: '/en-vivo' }}
          />
        )
      ) : (
        <ul className="space-y-3">
          {assets.map((asset) => (
            <li key={asset.id} className="glass-card-static p-4">
              {asset.kind === 'image' && asset.payload?.publicPath && (
                <img
                  src={asset.payload.publicPath}
                  alt={asset.title ?? 'Imagen del asset'}
                  className="mb-3 h-32 w-32 rounded-xl object-cover border border-white/[0.08]"
                />
              )}
              <strong className="text-white/85">{asset.title || 'Asset sin título'}</strong>
              <p className="text-xs text-white/40 mt-0.5">
                {KIND_LABELS[asset.kind] ?? asset.kind} · {STATUS_LABELS[asset.status] ?? asset.status}
                {asset.kind === 'image' && asset.payload?.imageSource
                  ? ` · fuente: ${asset.payload.imageSource}`
                  : ''}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                onClick={() => navigate(asset.kind === 'clip' ? '/clips' : '/review')}
              >
                Abrir asset
              </button>
              {(asset.kind === 'note' || asset.kind === 'post') && (
                <button
                  type="button"
                  className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                  onClick={() => startTextEdit(asset)}
                >
                  <Sparkles className="w-4 h-4" />
                  Editar con IA
                </button>
              )}
              {asset.kind === 'clip' && (
                <button
                  type="button"
                  className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                  disabled={action === `${asset.id}:reprocess`}
                  onClick={() => void reprocessClip(asset)}
                >
                  {action === `${asset.id}:reprocess` ? 'Encolando…' : 'Reprocesar clip'}
                </button>
              )}
              {asset.kind === 'flyer' && (
                <button
                  type="button"
                  className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                  onClick={() => startFlyerRegen(asset)}
                >
                  Regenerar imagen
                </button>
              )}
              {asset.kind === 'image' && (
                <>
                  {(asset.status === 'draft' || asset.status === 'pending_review') && (
                    <button
                      type="button"
                      className="btn-primary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                      disabled={action === `${asset.id}:approve`}
                      onClick={() => void approveAsset(asset)}
                    >
                      {action === `${asset.id}:approve` ? 'Aprobando…' : 'Aprobar'}
                    </button>
                  )}
                  {(asset.status === 'pending_review' || asset.status === 'approved') && (
                    <button
                      type="button"
                      className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                      disabled={action === `${asset.id}:archive`}
                      onClick={() => void archiveAsset(asset)}
                    >
                      {action === `${asset.id}:archive` ? 'Archivando…' : 'Archivar'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                    disabled={action === `${asset.id}:regen-image`}
                    onClick={() => void regenerateAssetImage(asset)}
                  >
                    {action === `${asset.id}:regen-image` ? 'Generando…' : 'Regenerar imagen'}
                  </button>
                </>
              )}
              {asset.kind === 'note' && (
                <button
                  type="button"
                  className="btn-secondary tap-target inline-flex items-center gap-1.5 !py-1.5 !px-3 !text-xs"
                  disabled={action === `${asset.id}:regen-image`}
                  onClick={() => void regenerateAssetImage(asset)}
                >
                  {action === `${asset.id}:regen-image` ? 'Generando…' : 'Regenerar imagen de la nota'}
                </button>
              )}
              </div>

              {textEdit?.assetId === asset.id && (
                <div className="mt-3 space-y-2">
                  <label className="block text-xs text-white/60">
                    Instrucción editorial
                    <input
                      value={textEdit.instruction}
                      onChange={(e) => setTextEdit({ ...textEdit, instruction: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn-primary tap-target !py-2 !px-4 !text-xs"
                    disabled={textEdit.proposing || textEdit.applying || !textEdit.instruction.trim()}
                    onClick={() => void requestProposal()}
                  >
                    {textEdit.proposing ? 'Generando propuesta…' : 'Generar propuesta'}
                  </button>
                  {textEdit.proposal !== null && (
                    <>
                      <textarea
                        aria-label="Propuesta de texto editada"
                        className="input-premium"
                        rows={5}
                        value={textEdit.proposal}
                        onChange={(e) => setTextEdit({ ...textEdit, proposal: e.target.value })}
                      />
                      <p className="text-xs text-white/40">
                        Propuesta generada por {textEdit.provider}. Podés revisarla y editarla antes de aplicar.
                      </p>
                      <button
                        type="button"
                        className="btn-primary tap-target !py-2 !px-4 !text-xs"
                        disabled={textEdit.applying}
                        onClick={() => void applyProposal()}
                      >
                        {textEdit.applying ? 'Aplicando…' : 'Aplicar edición'}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn-secondary tap-target !py-2 !px-4 !text-xs"
                    onClick={() => setTextEdit(null)}
                  >
                    Descartar
                  </button>
                </div>
              )}

              {flyerRegen?.assetId === asset.id && (
                <div className="mt-3 space-y-2">
                  <label className="block text-xs text-white/60">
                    Instrucción para la imagen
                    <input
                      value={flyerRegen.instruction}
                      onChange={(e) => setFlyerRegen({ ...flyerRegen, instruction: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn-primary tap-target !py-2 !px-4 !text-xs"
                    disabled={flyerRegen.running || !flyerRegen.instruction.trim()}
                    onClick={() => void regenerateFlyer()}
                  >
                    {flyerRegen.running ? 'Generando…' : 'Generar imagen'}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary tap-target !py-2 !px-4 !text-xs"
                    onClick={() => setFlyerRegen(null)}
                  >
                    Cancelar
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <nav aria-label="Paginación" className="flex items-center gap-3 text-xs text-white/40">
        <button
          type="button"
          className="btn-secondary tap-target !py-1.5 !px-3 !text-xs"
          disabled={page === 1}
          onClick={() => setPage(page - 1)}
        >
          Anterior
        </button>
        <span>
          {data?.total ?? 0} assets · página {page}
        </span>
        <button
          type="button"
          className="btn-secondary tap-target !py-1.5 !px-3 !text-xs"
          disabled={page * 25 >= (data?.total ?? 0)}
          onClick={() => setPage(page + 1)}
        >
          Siguiente
        </button>
      </nav>
    </section>
  );
}
