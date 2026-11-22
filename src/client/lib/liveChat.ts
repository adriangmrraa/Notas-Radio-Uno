/**
 * liveChat — helpers puros del panel de chat de la Live Room (F1.5).
 *
 * Toda la lógica de merge/dedupe/rate es pura para poder testearla sin DOM
 * ni socket: `useLiveChat` la consume; el panel sólo renderiza.
 */
import type { LiveChatMessage } from '../../shared/types';

/**
 * Clave estable de un mensaje: `platform + externalId` cuando la plataforma
 * lo da (es la misma clave de dedupe del ingester server-side); sin id se
 * compone de sentAt+autor+prefijo de texto — suficiente para no duplicar un
 * mensaje que llega por historial REST y por socket a la vez.
 */
export function chatMessageKey(m: LiveChatMessage): string {
    if (m.externalId) return `${m.platform}|id|${m.externalId}`;
    return `${m.platform}|noid|${m.sentAt}|${m.author ?? ''}|${m.text.slice(0, 48)}`;
}

/**
 * Fusiona mensajes (historial REST + batches socket) dedupeando por clave
 * y ordenando cronológicamente por sentAt; recorta a `cap` los más
 * recientes para acotar memoria en lives largos.
 */
export function mergeChatMessages(
    existing: LiveChatMessage[],
    incoming: LiveChatMessage[],
    cap = 300,
): LiveChatMessage[] {
    if (incoming.length === 0) return existing;
    const seen = new Set(existing.map(chatMessageKey));
    const merged = [...existing];
    for (const m of incoming) {
        const key = chatMessageKey(m);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(m);
    }
    merged.sort((a, b) => {
        const byTime = a.sentAt.localeCompare(b.sentAt);
        return byTime !== 0
            ? byTime
            : chatMessageKey(a).localeCompare(chatMessageKey(b));
    });
    return merged.length > cap ? merged.slice(merged.length - cap) : merged;
}

/**
 * Mensajes con sentAt dentro de la ventana `[nowMs - windowMs, ∞)` — el
 * contador "msgs/min" del panel. Sin cota superior: un sentAt apenas en el
 * futuro por skew de reloj de la plataforma igual cuenta como actividad
 * reciente.
 */
export function countRecentMessages(
    messages: LiveChatMessage[],
    nowMs: number,
    windowMs = 60_000,
): number {
    const floor = nowMs - windowMs;
    let n = 0;
    for (const m of messages) {
        const t = Date.parse(m.sentAt);
        if (!Number.isNaN(t) && t >= floor) n += 1;
    }
    return n;
}
