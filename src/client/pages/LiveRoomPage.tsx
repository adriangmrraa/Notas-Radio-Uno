/**
 * LiveRoomPage — Sala "En vivo" (PD-05).
 *
 *   /en-vivo               → selector: últimas transmisiones del tenant.
 *   /en-vivo/:transmissionId → la sala.
 *
 * La sala pide el payload completo a `GET /api/live/transmissions/:id` y se
 * mantiene fresco por dos vías:
 *
 *   1. Socket.IO — `useTransmissionEvents` escucha `transmission:status` y
 *      `transmission:updated` (y emite subscribe/unsubscribe al room de la
 *      transmisión); cada evento dispara un refetch.
 *   2. Polling de respaldo cada 10s mientras el estado sea `live` — cubre
 *      eventos perdidos (los utterances y clips no viajan por socket,
 *      siempre se leen de la API).
 *
 * El mark manual (clip/nota) sólo se habilita con `status === 'live'` — el
 * server además lo valida (409 si no hay señal).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
    AlertTriangle, Bookmark, Circle, Clapperboard, Loader2, Radio,
    Scissors, Square, WifiOff,
} from 'lucide-react';
import { useApi } from '../hooks/useApi';
import { useAsyncData } from '../hooks/useAsyncData';
import { EmptyState, ErrorState, LoadingState } from '../components/feedback';
import { classifyError, type AsyncError } from '../lib/errors';
import { useTransmissionEvents } from '../hooks/useTransmissionEvents';
import { useToast } from '../components/ui/use-toast';
import { useLiveChat } from '../hooks/useLiveChat';
import { LiveTimeline, formatMs } from '../components/live/LiveTimeline';
import { LiveChatPanel } from '../components/live/LiveChatPanel';
import { LiveClipsPanel } from '../components/live/LiveClipsPanel';
import type { LiveRoomMarkResult, LiveRoomState } from '../../shared/types';

const POLL_INTERVAL_MS = 10_000;

const STATUS_BADGE: Record<string, string> = {
    scheduled: 'badge-info',
    waiting: 'badge-warning',
    live: 'badge-success',
    processing: 'badge-info',
    done: '',
    error: 'badge-danger',
    canceled: '',
};

const STATUS_LABEL: Record<string, string> = {
    scheduled: 'Programada',
    waiting: 'Esperando señal',
    live: 'En vivo',
    processing: 'Procesando',
    done: 'Finalizada',
    error: 'Error',
    canceled: 'Cancelada',
};

interface RunListItem {
    id: string;
    status: string;
    source: string;
    programName: string | null;
    scheduledName: string | null;
    startedAt: string | null;
    createdAt: string;
}

// ─── Panel de ingesta: pegar link (live o video) / subir archivo ─────────────

interface IngestPanelProps {
    onLiveStarted: (transmissionId: string) => void;
    onVodQueued: () => void;
}

function IngestPanel({ onLiveStarted, onVodQueued }: IngestPanelProps) {
    const { fetchApi } = useApi();
    const [url, setUrl] = useState('');
    const [file, setFile] = useState<File | null>(null);
    const [programId, setProgramId] = useState('');
    const [name, setName] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const fileRef = useRef<HTMLInputElement>(null);

    const { data: programsData } = useAsyncData(
        () => fetchApi<{ programs?: Array<{ id: string; name: string }> }>('/programs'),
        [],
    );
    const programs = programsData?.programs ?? [];

    const canSubmit = !busy && (url.trim() !== '' || file !== null);

    const submit = async () => {
        setError('');
        setNotice('');
        setBusy(true);
        try {
            if (file) {
                const fd = new FormData();
                fd.append('file', file);
                if (programId) fd.append('programId', programId);
                if (name.trim()) fd.append('name', name.trim());
                const res = await fetchApi<{ transmission: { id: string } }>(
                    '/transmissions/vod-upload',
                    { method: 'POST', body: fd },
                );
                setNotice('Video recibido — el pipeline lo está procesando.');
                setFile(null);
                if (fileRef.current) fileRef.current.value = '';
                onVodQueued();
                void res;
            } else {
                const res = await fetchApi<{
                    mode: 'live' | 'vod';
                    transmission: { id: string };
                }>('/transmissions/ingest-url', {
                    method: 'POST',
                    body: {
                        url: url.trim(),
                        ...(programId ? { programId } : {}),
                        ...(name.trim() ? { name: name.trim() } : {}),
                    },
                });
                if (res.mode === 'live') {
                    onLiveStarted(res.transmission.id);
                } else {
                    setNotice('Video recibido — el pipeline lo está procesando.');
                    onVodQueued();
                }
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'No se pudo iniciar el procesamiento');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="glass-card-static p-4 mb-6">
            <p className="text-sm font-medium text-white/85 flex items-center gap-2 mb-1">
                <Radio className="w-4 h-4 text-cyan-400" />
                Iniciar procesamiento
            </p>
            <p className="text-[11px] text-white/40 mb-3">
                Pegá el link de un live o de un video ya subido (YouTube, Twitch), o subí un archivo.
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
                <input
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://youtube.com/watch?v=… o link del live"
                    className="input-premium sm:col-span-2"
                    disabled={busy}
                />
                <input
                    ref={fileRef}
                    type="file"
                    accept="video/*"
                    onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    className="text-xs text-white/50 file:mr-3 file:rounded-lg file:border-0 file:bg-cyan-500/15 file:px-3 file:py-1.5 file:text-xs file:text-cyan-300"
                    disabled={busy}
                />
                <select
                    value={programId}
                    onChange={(e) => setProgramId(e.target.value)}
                    className="input-premium"
                    disabled={busy}
                >
                    <option value="">Sin programa</option>
                    {programs.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                </select>
                <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Nombre (opcional)"
                    className="input-premium"
                    disabled={busy}
                />
            </div>
            {error && (
                <p className="mt-2 text-xs text-red-400 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5" /> {error}
                </p>
            )}
            {notice && (
                <p className="mt-2 text-xs text-emerald-400">{notice}</p>
            )}
            <button
                onClick={() => void submit()}
                disabled={!canSubmit}
                className="btn-primary mt-3 px-5 py-2 text-sm flex items-center gap-2 disabled:opacity-50"
            >
                {busy ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                    <Scissors className="w-4 h-4" />
                )}
                {busy ? 'Procesando…' : file ? 'Subir y procesar' : 'Procesar link'}
            </button>
        </div>
    );
}

// ─── Selector de transmisión (/en-vivo sin id) ────────────────────────────────

function TransmissionPicker() {
    const { fetchApi } = useApi();
    const navigate = useNavigate();
    const { data, loading, error, reload } = useAsyncData(
        () => fetchApi<{ items: RunListItem[] }>('/transmissions?limit=15'),
        [],
    );
    const items = data?.items ?? [];

    // Mientras haya corridas abiertas (esperando/en vivo/procesando) se
    // repregunta cada 10s — cubre refresh de página, uploads VOD en análisis
    // y lives que cambian de estado sin recargar.
    const hasOpenRuns = items.some((t) =>
        ['scheduled', 'waiting', 'live', 'processing'].includes(t.status),
    );
    // reload cambia de identidad en cada render (fetcher inline) — ref para
    // no resuscribir el intervalo en cada poll.
    const reloadRef = useRef(reload);
    reloadRef.current = reload;
    useEffect(() => {
        if (!hasOpenRuns) return;
        const id = setInterval(() => void reloadRef.current(), POLL_INTERVAL_MS);
        return () => clearInterval(id);
    }, [hasOpenRuns]);

    if (loading) {
        return <LoadingState text="Cargando transmisiones…" />;
    }

    return (
        <div className="max-w-3xl mx-auto p-4 md:p-8">
            <div className="mb-6">
                <h2 className="text-lg font-semibold text-white/85 flex items-center gap-2">
                    <Radio className="w-5 h-5 text-cyan-400" />
                    Sala en vivo
                </h2>
                <p className="text-sm text-white/40 mt-1">
                    Elegí una transmisión para monitorearla: transcripción,
                    momentos detectados y clips en tiempo real.
                </p>
            </div>
            <IngestPanel
                onLiveStarted={(id) => navigate(`/en-vivo/${id}`)}
                onVodQueued={() => void reload()}
            />
            {error ? (
                <ErrorState error={error} onRetry={() => void reload()} />
            ) : items.length === 0 ? (
                <EmptyState
                    icon={<Radio />}
                    title="No hay transmisiones recientes"
                    description="Programá una desde Agenda o iniciá una captura en vivo."
                    action={{ label: 'Ir a Agenda', to: '/agenda' }}
                />
            ) : (
                <ul className="space-y-2">
                    {items.map((t) => (
                        <li key={t.id}>
                            <button
                                onClick={() => navigate(`/en-vivo/${t.id}`)}
                                className="w-full glass-card-static p-4 flex items-center gap-4 text-left hover:bg-white/[0.045] transition-colors"
                            >
                                <span
                                    className={`badge ${STATUS_BADGE[t.status] ?? ''} inline-flex items-center gap-1.5`}
                                >
                                    {t.status === 'live' && (
                                        <Circle className="w-2 h-2 fill-current animate-pulse" />
                                    )}
                                    {STATUS_LABEL[t.status] ?? t.status}
                                </span>
                                <span className="flex-1 min-w-0">
                                    <span className="block text-sm font-medium text-white/80 truncate">
                                        {t.programName ?? t.scheduledName ?? 'Transmisión sin nombre'}
                                    </span>
                                    <span className="block text-[11px] text-white/30">
                                        {t.startedAt
                                            ? `Iniciada ${new Date(t.startedAt).toLocaleString('es-AR')}`
                                            : `Creada ${new Date(t.createdAt).toLocaleString('es-AR')}`}
                                    </span>
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

// ─── Sala (/en-vivo/:transmissionId) ──────────────────────────────────────────

function LiveRoom({ transmissionId }: { transmissionId: string }) {
    const { fetchApi } = useApi();
    const { toast } = useToast();
    const navigate = useNavigate();
    const [room, setRoom] = useState<LiveRoomState | null>(null);
    const [notFound, setNotFound] = useState(false);
    const [error, setError] = useState<AsyncError | null>(null);
    const [marking, setMarking] = useState<'clip' | 'note' | null>(null);
    const [stopping, setStopping] = useState(false);
    const [noteOpen, setNoteOpen] = useState(false);
    const [noteTitle, setNoteTitle] = useState('');
    const [nowMs, setNowMs] = useState(0);
    // F1.5: chat en vivo — historial REST + batches `live_chat` por socket.
    const chat = useLiveChat(transmissionId);

    const load = useCallback(async () => {
        try {
            const data = await fetchApi<LiveRoomState>(
                `/live/transmissions/${transmissionId}`,
            );
            setRoom(data);
            setError(null);
        } catch (err: unknown) {
            // Un 404 estable no se "reintenta" con error parpadeante: la
            // transmisión no es de este tenant o no existe.
            if ((err as { status?: number })?.status === 404) {
                setNotFound(true);
            }
            setError(classifyError(err));
        }
    }, [fetchApi, transmissionId]);

    useEffect(() => {
        setRoom(null);
        setNotFound(false);
        load();
    }, [load]);

    const status = room?.transmission.status ?? 'scheduled';
    const isLive = status === 'live';
    // VODs / transmisiones terminadas: el mark manual no aplica (no hay
    // "ahora"), pero sí generar clips en lote desde los momentos detectados.
    const canGenClips =
        !isLive &&
        (status === 'done' || status === 'processing' || status === 'error');

    // Refresco del reloj: posición actual del eje temporal (para el badge
    // "al aire hace mm:ss" y el ancla del mark).
    useEffect(() => {
        if (!isLive || !room?.transmission.startedAt) return;
        const started = new Date(room.transmission.startedAt).getTime();
        const tick = () => setNowMs(Math.max(0, Date.now() - started));
        tick();
        const id = setInterval(tick, 1000);
        return () => clearInterval(id);
    }, [isLive, room?.transmission.startedAt]);

    // Socket: status/updated → refetch (los bloques de la sala siempre se
    // leen de la API; el socket sólo dispara). El hook emite
    // transmission:subscribe/unsubscribe al room de esta transmisión.
    const loadRef = useRef(load);
    loadRef.current = load;
    const { socket } = useTransmissionEvents(
        useMemo(
            () => ({
                onStatus: (p) => {
                    if (p.transmissionId === transmissionId) loadRef.current();
                },
                onUpdated: (t) => {
                    if (t.id === transmissionId) loadRef.current();
                },
            }),
            [transmissionId],
        ),
        transmissionId,
    );

    // El worker de clips emite clip:render:* al room del tenant — la sala
    // refetchea para reflejar cut → reframe → subtitles → motion sin polling.
    useEffect(() => {
        if (!socket) return;
        const onClipEvent = () => loadRef.current();
        socket.on('clip:render:done', onClipEvent);
        socket.on('clip:render:error', onClipEvent);
        return () => {
            socket.off('clip:render:done', onClipEvent);
            socket.off('clip:render:error', onClipEvent);
        };
    }, [socket]);

    // Polling de respaldo mientras hay señal: si un evento se pierde (caída
    // de socket, race del emit), la sala igual se actualiza cada 10s.
    useEffect(() => {
        if (!isLive) return;
        const id = setInterval(() => loadRef.current(), POLL_INTERVAL_MS);
        return () => clearInterval(id);
    }, [isLive]);

    const doMark = async (type: 'clip' | 'note') => {
        setMarking(type);
        try {
            const body: Record<string, unknown> = { type };
            if (type === 'note' && noteTitle.trim()) {
                body.title = noteTitle.trim();
            }
            const result = await fetchApi<LiveRoomMarkResult>(
                `/live/transmissions/${transmissionId}/mark`,
                { method: 'POST', body },
            );
            toast({
                title:
                    type === 'clip'
                        ? 'Mark registrado: clip en generación'
                        : 'Nota registrada',
                description:
                    type === 'clip'
                        ? `Ventana ${formatMs(result.moment.startMs)}–${formatMs(result.moment.endMs)}`
                        : result.moment.title ?? '',
            });
            setNoteOpen(false);
            setNoteTitle('');
            await load();
        } catch (err: any) {
            toast({
                title: 'No se pudo registrar el mark',
                description: err.message || 'Error inesperado',
                variant: 'destructive',
            });
        } finally {
            setMarking(null);
        }
    };

    const [genBusy, setGenBusy] = useState(false);

    const doGenerateClips = async (momentIds?: string[]) => {
        setGenBusy(true);
        try {
            const res = await fetchApi<{ enqueued: number; skipped: number }>(
                `/transmissions/${transmissionId}/generate-clips`,
                { method: 'POST', body: momentIds ? { momentIds } : {} },
            );
            toast({
                title:
                    res.enqueued > 0
                        ? 'Clips encolados'
                        : 'Sin momentos elegibles',
                description:
                    res.enqueued > 0
                        ? `${res.enqueued} clip(s) en generación — la sala se actualiza sola.`
                        : 'No hay momentos detectados con score suficiente.',
            });
            await load();
        } catch (err: any) {
            toast({
                title: 'No se pudieron generar los clips',
                description: err.message || 'Error inesperado',
                variant: 'destructive',
            });
        } finally {
            setGenBusy(false);
        }
    };

    const doStop = async () => {
        setStopping(true);
        try {
            await fetchApi(`/live/transmissions/${transmissionId}/stop`, {
                method: 'POST',
                body: {},
            });
            toast({ title: 'Transmisión finalizada' });
            await load();
        } catch (err: any) {
            toast({
                title: 'No se pudo finalizar',
                description: err.message || 'Error inesperado',
                variant: 'destructive',
            });
        } finally {
            setStopping(false);
        }
    };

    if (notFound) {
        return (
            <div className="max-w-lg mx-auto text-center py-24">
                <p className="text-white/50 text-sm mb-4">
                    Transmisión no encontrada — no existe o pertenece a otra
                    organización.
                </p>
                <button className="btn-secondary" onClick={() => navigate('/en-vivo')}>
                    Volver al listado
                </button>
            </div>
        );
    }

    if (!room) {
        if (error) {
            return <ErrorState error={error} onRetry={() => void load()} />;
        }
        return <LoadingState text="Cargando sala…" />;
    }

    const tx = room.transmission;
    const title = tx.programName ?? 'Transmisión en vivo';

    return (
        <div className="p-4 md:p-8 space-y-4">
            {/* Encabezado */}
            <div className="flex flex-wrap items-center gap-3">
                <h2 className="text-lg font-semibold text-white/85 flex items-center gap-2 min-w-0">
                    <Radio className="w-5 h-5 text-cyan-400 shrink-0" />
                    <span className="truncate">{title}</span>
                </h2>
                <span className={`badge ${STATUS_BADGE[status] ?? ''} inline-flex items-center gap-1.5`}>
                    {isLive && <Circle className="w-2 h-2 fill-current animate-pulse" />}
                    {STATUS_LABEL[status] ?? status}
                </span>
                {isLive && (
                    <span className="text-[11px] font-mono text-white/35">
                        {formatMs(nowMs)}
                    </span>
                )}

                <div className="ml-auto flex items-center gap-2">
                    {isLive ? (
                        <>
                            <button
                                className="btn-primary min-h-11 inline-flex items-center gap-2"
                                disabled={marking !== null}
                                onClick={() => doMark('clip')}
                            >
                                {marking === 'clip' ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                    <Scissors className="w-4 h-4" />
                                )}
                                Generar clip ahora
                            </button>
                            <button
                                className="btn-secondary min-h-11 inline-flex items-center gap-2"
                                disabled={marking !== null}
                                onClick={() => setNoteOpen((v) => !v)}
                            >
                                <Bookmark className="w-4 h-4" />
                                Generar nota
                            </button>
                        </>
                    ) : canGenClips ? (
                        <button
                            className="btn-primary min-h-11 inline-flex items-center gap-2"
                            disabled={genBusy}
                            title="Genera clips verticales desde los momentos detectados por el análisis"
                            onClick={() => void doGenerateClips()}
                        >
                            {genBusy ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                                <Clapperboard className="w-4 h-4" />
                            )}
                            Generar clips
                        </button>
                    ) : null}
                    {isLive && (
                        <button
                            className="btn-danger min-h-11 inline-flex items-center gap-2"
                            disabled={stopping}
                            onClick={doStop}
                        >
                            {stopping ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                                <Square className="w-4 h-4" />
                            )}
                            Finalizar
                        </button>
                    )}
                </div>
            </div>

            {/* Formulario inline de la nota */}
            {noteOpen && isLive && (
                <div className="glass-card-static p-3 flex items-center gap-2">
                    <input
                        className="input-premium flex-1 min-h-11"
                        placeholder="Título de la nota (ej: chequear cifra mencionada)…"
                        value={noteTitle}
                        onChange={(e) => setNoteTitle(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && doMark('note')}
                        autoFocus
                    />
                    <button
                        className="btn-primary min-h-11"
                        disabled={marking !== null}
                        onClick={() => doMark('note')}
                    >
                        {marking === 'note' ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                            'Guardar'
                        )}
                    </button>
                </div>
            )}

            {/* Banners por estado */}
            {status === 'waiting' && (
                <div className="glass-card-static p-4 flex items-center gap-3 text-amber-300/90">
                    <WifiOff className="w-5 h-5 shrink-0" />
                    <div>
                        <p className="text-sm font-medium">Esperando señal…</p>
                        <p className="text-xs text-white/40">
                            La transmisión está creada pero la captura todavía
                            no enganchó. La sala se actualiza sola cuando
                            arranca — sin recargar.
                        </p>
                    </div>
                </div>
            )}
            {status === 'error' && (
                <div className="glass-card-static p-4 flex items-center gap-3 text-red-300/90">
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                    <div>
                        <p className="text-sm font-medium">
                            La transmisión cayó{tx.errorMessage ? ':' : '.'}
                        </p>
                        {tx.errorMessage && (
                            <p className="text-xs text-white/40">{tx.errorMessage}</p>
                        )}
                    </div>
                </div>
            )}
            {status === 'processing' && (
                <div className="glass-card-static p-4 flex items-center gap-3 text-cyan-300/90">
                    <Loader2 className="w-5 h-5 animate-spin shrink-0" />
                    <p className="text-sm">
                        Señal finalizada — el postproceso (empaquetado del
                        crudo, análisis) está en curso.
                    </p>
                </div>
            )}
            {status === 'done' && (
                <div className="glass-card-static p-4">
                    <p className="text-sm font-medium text-white/80 mb-1">
                        Resumen de la transmisión
                    </p>
                    <p className="text-xs text-white/40">
                        {tx.durationMinutes != null && `${tx.durationMinutes} min · `}
                        {room.segments.length > 0 && `${room.segments.length} segmentos grabados · `}
                        {room.timeline.length} segmentos transcritos ·{' '}
                        {room.moments.length} momentos · {room.clips.length} clips
                        {room.recording?.totalBytes
                            ? ` · ${(room.recording.totalBytes / 1e6).toFixed(1)} MB`
                            : ''}
                    </p>
                </div>
            )}

            {error && room && (
                <p className="text-xs text-amber-300/70">
                    La última actualización falló — se reintenta automáticamente.
                </p>
            )}

            {/* Cuerpo: timeline + rail */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
                <section className="lg:col-span-2 glass-card-static p-4 flex flex-col min-h-[420px] max-h-[70vh]">
                    <h3 className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-3">
                        Transcripción en vivo
                    </h3>
                    <LiveTimeline items={room.timeline} />
                </section>
                <div className="space-y-5">
                    <LiveChatPanel
                        messages={chat.messages}
                        msgsPerMin={chat.msgsPerMin}
                        spikeActive={chat.spikeActive}
                        lastSpike={chat.lastSpike}
                        platform={chat.platform}
                        supported={chat.supported}
                        loading={chat.loading}
                        error={chat.error}
                        isLive={isLive}
                        onRetry={chat.retry}
                    />
                    <LiveClipsPanel
                        moments={room.moments}
                        clips={room.clips}
                        people={room.people}
                        canGenerate={canGenClips}
                        generating={genBusy}
                        onGenerate={(ids) => void doGenerateClips(ids)}
                    />
                </div>
            </div>
        </div>
    );
}

export function LiveRoomPage() {
    const { transmissionId } = useParams<{ transmissionId: string }>();
    if (!transmissionId) return <TransmissionPicker />;
    return <LiveRoom transmissionId={transmissionId} />;
}
