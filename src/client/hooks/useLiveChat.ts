/**
 * useLiveChat — chat en vivo de una transmisión (F1.5).
 *
 *   1. Historial inicial: `GET /api/live/transmissions/:id/chat?limit=100`
 *      — incluye `chat.supported` para el estado vacío honesto (fuentes
 *      sin ingester: upload/hls/kick).
 *   2. Tiempo real: eventos `live_chat` (batch por ráfaga, nunca por
 *      mensaje) y `live_chat_spike` del server, filtrados por
 *      `transmissionId`. Este hook tiene su PROPIO socket (useSocket crea
 *      una conexión por consumidor) y suscribe al room
 *      `transmission:{id}` — re-suscribe al reconectar.
 *
 * Dedupe/merge vive en `lib/liveChat` (puro): los mensajes que llegan por
 * REST y por socket se cruzan sin duplicarse. `msgsPerMin` se recalcula
 * con un ticker de 5s aunque no entren mensajes nuevos.
 */
import { useEffect, useRef, useState } from 'react';
import { useApi } from './useApi';
import { useSocket } from './useSocket';
import { countRecentMessages, mergeChatMessages } from '../lib/liveChat';
import type {
    LiveChatBatchEvent,
    LiveChatHistory,
    LiveChatMessage,
    LiveChatSpikeEvent,
} from '../../shared/types';

const HISTORY_LIMIT = 100;
const MESSAGE_CAP = 300;
const RATE_TICK_MS = 5_000;
/** Cuánto queda encendido el badge de spike tras el último evento (una ventana). */
const SPIKE_BADGE_MS = 60_000;

export interface LiveChatState {
    messages: LiveChatMessage[];
    msgsPerMin: number;
    /** Último spike recibido (null si ninguno en la sesión). */
    lastSpike: LiveChatSpikeEvent | null;
    /** Hay un spike reciente — el panel lo muestra como badge/pulso. */
    spikeActive: boolean;
    platform: string | null;
    /** null mientras no responde el historial (estado "desconocido"). */
    supported: boolean | null;
    loading: boolean;
    error: boolean;
}

export function useLiveChat(transmissionId: string | null): LiveChatState {
    const { fetchApi } = useApi();
    const { socket, connected } = useSocket();
    const [messages, setMessages] = useState<LiveChatMessage[]>([]);
    const [meta, setMeta] = useState<{ platform: string; supported: boolean } | null>(null);
    const [lastSpike, setLastSpike] = useState<LiveChatSpikeEvent | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(false);
    const spikeReceivedAt = useRef(0);
    // Ticker: re-render periódico para msgs/min y expiración del badge de
    // spike aunque no llegue nada nuevo por socket.
    const [, setTick] = useState(0);

    // Historial + reset al cambiar de transmisión.
    useEffect(() => {
        if (!transmissionId) return;
        let cancelled = false;
        setLoading(true);
        setError(false);
        setMessages([]);
        setMeta(null);
        setLastSpike(null);
        spikeReceivedAt.current = 0;
        fetchApi<LiveChatHistory>(
            `/live/transmissions/${transmissionId}/chat?limit=${HISTORY_LIMIT}`,
        )
            .then((data) => {
                if (cancelled) return;
                setMessages(data.messages);
                setMeta(data.chat);
            })
            .catch(() => {
                if (!cancelled) setError(true);
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [fetchApi, transmissionId]);

    // Room de la transmisión (este socket es propio del hook — el subscribe
    // de useTransmissionEvents corre por otra conexión).
    useEffect(() => {
        if (!socket || !connected || !transmissionId) return;
        socket.emit('transmission:subscribe', { transmissionId });
        return () => {
            socket.emit('transmission:unsubscribe', { transmissionId });
        };
    }, [socket, connected, transmissionId]);

    // Batches de chat + spikes, siempre filtrados por transmisión: el
    // evento viaja también al room del tenant (mismo fanout que
    // transmission:status) y un socket del tenant puede ver varias salas.
    useEffect(() => {
        if (!socket || !transmissionId) return;
        const onBatch = (evt: LiveChatBatchEvent) => {
            if (evt.transmissionId !== transmissionId) return;
            setMessages((prev) =>
                mergeChatMessages(prev, evt.messages, MESSAGE_CAP),
            );
        };
        const onSpike = (evt: LiveChatSpikeEvent) => {
            if (evt.transmissionId !== transmissionId) return;
            setLastSpike(evt);
            spikeReceivedAt.current = Date.now();
        };
        socket.on('live_chat', onBatch);
        socket.on('live_chat_spike', onSpike);
        return () => {
            socket.off('live_chat', onBatch);
            socket.off('live_chat_spike', onSpike);
        };
    }, [socket, transmissionId]);

    useEffect(() => {
        const id = setInterval(() => setTick((t) => t + 1), RATE_TICK_MS);
        return () => clearInterval(id);
    }, []);

    const now = Date.now();
    return {
        messages,
        msgsPerMin: countRecentMessages(messages, now),
        lastSpike,
        spikeActive:
            lastSpike !== null &&
            now - spikeReceivedAt.current < SPIKE_BADGE_MS,
        platform: meta?.platform ?? null,
        supported: meta?.supported ?? null,
        loading,
        error,
    };
}
