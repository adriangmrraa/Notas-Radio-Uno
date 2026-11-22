/**
 * LiveChatPanel — panel de chat en vivo de la Live Room (F1.5).
 *
 * Feed con autores y texto en tiempo real (batches `live_chat` mergeados
 * sobre el historial REST), contador de msgs/min y badge de pico cuando el
 * detector marca una ventana spike (`live_chat_spike` — queda prendido ~1
 * min, la duración de la ventana de stats).
 *
 * Estados vacíos honestos: `supported=false` (fuentes sin ingester —
 * upload, hls, kick) muestra "esta fuente no tiene chat"; fuente con
 * ingester sin mensajes todavía muestra el feed vacío, nunca un error.
 * Auto-scroll pegado al fondo salvo que el usuario haya subido — mismo
 * patrón que LiveTimeline.
 */
import { useEffect, useRef } from 'react';
import { Flame, MessageSquare, Radio } from 'lucide-react';
import { chatMessageKey } from '../../lib/liveChat';
import type { LiveChatMessage, LiveChatSpikeEvent } from '../../../shared/types';

interface LiveChatPanelProps {
    messages: LiveChatMessage[];
    msgsPerMin: number;
    spikeActive: boolean;
    lastSpike: LiveChatSpikeEvent | null;
    platform: string | null;
    supported: boolean | null;
    loading: boolean;
    error: boolean;
    isLive: boolean;
    /** Reintenta el fetch del historial (estado de error). */
    onRetry: () => void;
}

function EmptyChat({ supported, loading, error, isLive, onRetry }: {
    supported: boolean | null;
    loading: boolean;
    error: boolean;
    isLive: boolean;
    onRetry: () => void;
}) {
    return (
        <div className="flex-1 flex flex-col items-center justify-center py-8 text-center">
            <div className="w-10 h-10 rounded-xl bg-white/[0.03] border border-white/[0.05] flex items-center justify-center mb-3">
                <Radio className="w-4 h-4 text-white/15" />
            </div>
            {error ? (
                <>
                    <p className="text-xs text-white/30">
                        No se pudo cargar el chat.
                    </p>
                    <button
                        type="button"
                        onClick={onRetry}
                        className="mt-3 rounded-lg border border-white/10 px-3 py-1 text-[10px] uppercase tracking-wider text-white/40 transition hover:border-white/20 hover:text-white/60"
                    >
                        Reintentar
                    </button>
                </>
            ) : supported === false ? (
                <>
                    <p className="text-xs text-white/40">Esta fuente no tiene chat.</p>
                    <p className="text-[10px] text-white/25 mt-1 max-w-[220px]">
                        Los comentarios del live sólo se capturan en YouTube y
                        Twitch por ahora.
                    </p>
                </>
            ) : loading ? (
                <p className="text-xs text-white/30">Cargando chat…</p>
            ) : (
                <p className="text-xs text-white/30">
                    {isLive
                        ? 'Sin mensajes todavía — los comentarios aparecen acá en tiempo real.'
                        : 'Sin mensajes — esta transmisión no tuvo chat activo.'}
                </p>
            )}
        </div>
    );
}

export function LiveChatPanel({
    messages,
    msgsPerMin,
    spikeActive,
    lastSpike,
    platform,
    supported,
    loading,
    error,
    isLive,
    onRetry,
}: LiveChatPanelProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const pinnedToBottom = useRef(true);

    // Depende de `messages` (la referencia cambia en cada merge): con el cap
    // de 300 el length deja de moverse y un auto-scroll por length moriría
    // justo durante un pico de chat.
    useEffect(() => {
        const el = containerRef.current;
        if (el && pinnedToBottom.current) {
            el.scrollTop = el.scrollHeight;
        }
    }, [messages]);

    const onScroll = () => {
        const el = containerRef.current;
        if (!el) return;
        pinnedToBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    };

    return (
        <section className="glass-card-static p-4 flex flex-col max-h-[380px] min-h-[180px]">
            <div className="flex items-center gap-2 mb-3">
                <h3 className="text-xs font-semibold text-white/50 uppercase tracking-wider flex items-center gap-2">
                    <MessageSquare className="w-3.5 h-3.5 text-cyan-400" />
                    Chat en vivo
                </h3>
                <div className="ml-auto flex items-center gap-2">
                    {spikeActive && (
                        <span
                            className="badge badge-danger inline-flex items-center gap-1 animate-pulse"
                            title={
                                lastSpike
                                    ? `Pico de actividad: ${lastSpike.msgCount} mensajes en la última ventana`
                                    : 'Pico de actividad del chat'
                            }
                        >
                            <Flame className="w-3 h-3" />
                            Pico de chat
                        </span>
                    )}
                    {supported === true && platform && (
                        <span className="text-[10px] uppercase tracking-wider text-white/25">
                            {platform}
                        </span>
                    )}
                    <span
                        className="text-[10px] font-mono text-white/35 tabular-nums"
                        title="Mensajes en el último minuto"
                    >
                        {msgsPerMin} msg/min
                    </span>
                </div>
            </div>

            {messages.length === 0 ? (
                <EmptyChat
                    supported={supported}
                    loading={loading}
                    error={error}
                    isLive={isLive}
                    onRetry={onRetry}
                />
            ) : (
                <div
                    ref={containerRef}
                    onScroll={onScroll}
                    className="flex-1 min-h-0 overflow-y-auto pr-1 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-white/10"
                >
                    <ul className="space-y-1.5">
                        {messages.map((m) => (
                            <li
                                key={chatMessageKey(m)}
                                className="flex items-baseline gap-2"
                            >
                                <span className="shrink-0 w-14 text-[10px] font-mono text-white/25 tabular-nums">
                                    {new Date(m.sentAt).toLocaleTimeString('es-AR', {
                                        hour: '2-digit',
                                        minute: '2-digit',
                                        second: '2-digit',
                                    })}
                                </span>
                                <span className="min-w-0 text-xs leading-relaxed">
                                    <span className="font-medium text-cyan-300/75">
                                        {m.author ?? 'Anónimo'}
                                    </span>
                                    <span className="text-white/70 break-words"> {m.text}</span>
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    );
}
