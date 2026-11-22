/**
 * youtubeChatIngester — `ChatIngester` de YouTube Live Chat (F1.2).
 *
 * Dada la `streamUrl` de una transmisión `youtube`, resuelve el video y
 * pollea el live chat persistiendo mensajes en `live_chat_messages`
 * (dedupe por `external_id` — el polling repite páginas).
 *
 * Caminos (ver INVESTIGACIÓN del brief F1.2 — xenova/chat-downloader):
 *   1. PRIMARIO — innertube, SIN credenciales del usuario: la watch page
 *      HTML embebe `ytcfg` con `INNERTUBE_API_KEY` (key pública de Google,
 *      no secreto) y el `continuation` inicial del live chat. Después,
 *      POST `youtubei/v1/live_chat/get_live_chat?key=<key>` con
 *      `{context:{client:{clientName,clientVersion}}, continuation}`
 *      devuelve mensajes nuevos + próximo `continuation` + `timeoutMs`
 *      (respetarlo = rate limit natural, evita 429).
 *   2. FALLBACK — YouTube Data API v3 si existe `YOUTUBE_API_KEY` (o
 *      `GOOGLE_API_KEY`): `videos.list?part=liveStreamingDetails` →
 *      `activeLiveChatId` → `liveChatMessages.list` con pageToken,
 *      respetando `pollingIntervalMillis`.
 *
 * Degradación limpia — NUNCA crashea el pipeline:
 *   - stream sin chat / chat deshabilitado → `unavailable`
 *     (reason `chat_disabled`)
 *   - IP bloqueada / consent / captcha / video privado o inexistente /
 *     no es live → `unavailable`
 *   - sin API key el fallback Data API simplemente no corre (el primario
 *     es innertube, no la API — `unconfigured` no aplica: la key no es
 *     configuración obligatoria).
 *
 * Diseño: `createYoutubeChatIngester(deps)` implementa el contrato
 * `ChatIngester`/`ChatIngesterFactory` de `chatIngestionService` (F1.1) —
 * los imports de tipos son `import type`: el único edge runtime es
 * service→ingester (registry), nunca al revés. Los mensajes llegan al
 * pipeline vía `ctx.emit` (el servicio persiste + deduplica + alimenta el
 * tracker de ventanas); el ingester mantiene además un Set local de ids
 * para no re-emitir mensajes de páginas solapadas. `fetch`/`sleep`/`env`
 * son inyectables: los tests corren sin red y sin reloj real.
 */
import { log, type Logger } from '../lib/logger.js';
import type {
  ChatFetch,
  ChatIngester,
  ChatIngesterDeps,
  ChatIngesterStartResult,
  ChatIngestContext,
} from './chatIngestionService.js';

// ─── Tipos ──────────────────────────────────────────────────────────────────

/** Mensaje de chat ya normalizado (interno; se entrega via ctx.emit). */
export interface RawChatMessage {
  externalId: string;
  author: string | null;
  authorId: string | null;
  text: string;
  sentAt: Date;
}

// ─── Parser de video id ─────────────────────────────────────────────────────

/** Charset de ids de YouTube: exactamente 11 chars [A-Za-z0-9_-]. */
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const YT_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be|youtube-nocookie\.com|youtube\.googleapis\.com)$/i;

/**
 * Extrae el video id de una URL de YouTube. Soporta:
 *   watch?v=ID · youtu.be/ID · /live/ID · /shorts/ID · /embed/ID · /v/ID
 *   · /attribution_link?...v=ID · cualquier query `v=ID` en un host youtube.
 * Devuelve null para URLs de canal/handle/playlist y hosts ajenos — el
 * ingester usa ese null para probar la URL tal cual (una URL de /live de
 * canal o @handle redirige al video del live activo en la watch page).
 */
export function extractYouTubeVideoId(input: string): string | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;

  // String pelado que YA es un id de 11 chars (defensivo — no una URL).
  if (VIDEO_ID_RE.test(raw)) return raw;

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (!YT_HOST_RE.test(host)) return null;

  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0] ?? '';
    return VIDEO_ID_RE.test(id) ? id : null;
  }

  const vParam = url.searchParams.get('v');
  if (vParam && VIDEO_ID_RE.test(vParam)) return vParam;

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length >= 2) {
    const [prefix, id] = segments;
    if (
      ['live', 'shorts', 'embed', 'v', 'watch', 'clip'].includes(prefix) &&
      VIDEO_ID_RE.test(id)
    ) {
      return id;
    }
  }

  return null;
}

// ─── Parse de la watch page (innertube init) ────────────────────────────────

export type WatchPageStatus =
  | 'ok'            // continuation encontrada — chat polleable
  | 'no_chat'       // la página es válida pero no hay live chat renderer
  | 'not_live'      // video normal o aún no salió el live
  | 'unplayable'    // privado, members-only, login required, borrado
  | 'blocked'       // consent/captcha/rate-limit — IP del datacenter frita
  | 'invalid';      // HTML irreconocible (no parece una watch page)

export interface WatchPageInit {
  status: WatchPageStatus;
  apiKey: string | null;
  clientName: string;
  clientVersion: string;
  /** Continuation inicial del live chat (solo cuando status='ok'). */
  continuation: string | null;
  /** true si la página indica que el chat es de un replay/VOD. */
  isReplay: boolean;
  /** videoId resuelto de la página (canonical/playerResponse). */
  videoId: string | null;
}

const CLIENT_NAME_DEFAULT = 'WEB';
const CLIENT_VERSION_DEFAULT = '2.20240726.00.00';

function pickString(re: RegExp, html: string): string | null {
  const m = re.exec(html);
  return m ? m[1] : null;
}

/**
 * Extrae un objeto JSON literal embebido en HTML: encuentra `marker`, salta
 * al primer `{` y balancea llaves respetando strings/escapes. Devuelve el
 * substring `{...}` completo o null.
 */
function extractJsonObject(html: string, marker: RegExp): string | null {
  const m = marker.exec(html);
  if (!m) return null;
  let i = html.indexOf('{', m.index + m[0].length - 1);
  if (i === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = i; j < html.length; j++) {
    const ch = html[j];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return html.slice(i, j + 1);
    }
  }
  return null;
}

/** Busca la primera clave `key` en un objeto JSON parseado (DFS). */
function findKey(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findKey(item, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const rec = node as Record<string, unknown>;
  if (key in rec) return rec[key];
  for (const value of Object.values(rec)) {
    const found = findKey(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function continuationOf(continuations: unknown): string | null {
  if (!Array.isArray(continuations)) return null;
  for (const c of continuations) {
    const data = (c ?? {}) as Record<string, Record<string, unknown>>;
    const token =
      (data.timedContinuationData?.continuation as string | undefined) ??
      (data.invalidationContinuationData?.continuation as string | undefined) ??
      (data.reloadContinuationData?.continuation as string | undefined) ??
      (data.liveChatReplayContinuationData?.continuation as string | undefined);
    if (typeof token === 'string' && token) return token;
  }
  return null;
}

/**
 * Parsea el HTML de una watch page: extrae api key + client version +
 * continuation del live chat y el estado del video. Nunca lanza — cualquier
 * malformación devuelve `invalid`/`blocked`/`unplayable` según corresponda.
 */
export function parseYoutubeWatchPage(html: string): WatchPageInit {
  const base: WatchPageInit = {
    status: 'invalid',
    apiKey: null,
    clientName: CLIENT_NAME_DEFAULT,
    clientVersion: CLIENT_VERSION_DEFAULT,
    continuation: null,
    isReplay: false,
    videoId: null,
  };
  if (!html || typeof html !== 'string') return base;

  // Consent wall / captcha → la IP está bloqueada o geo-restringida.
  if (
    /consent\.youtube\.com|consent\.google\.com|g-recaptcha|recaptcha/i.test(html) ||
    /"consentBump"|unusual traffic/i.test(html)
  ) {
    return { ...base, status: 'blocked' };
  }

  base.apiKey = pickString(/"INNERTUBE_API_KEY":"([^"]+)"/, html);
  base.clientName =
    pickString(/"INNERTUBE_CLIENT_NAME":"([^"]+)"/, html) ?? CLIENT_NAME_DEFAULT;
  base.clientVersion =
    pickString(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/, html) ??
    CLIENT_VERSION_DEFAULT;

  const playerRaw = extractJsonObject(html, /ytInitialPlayerResponse\s*=\s*/);
  const dataRaw = extractJsonObject(html, /ytInitialData\s*=\s*/);

  if (!playerRaw && !dataRaw) {
    return base.apiKey ? { ...base, status: 'not_live' } : base;
  }

  let player: Record<string, unknown> | null = null;
  let data: Record<string, unknown> | null = null;
  try {
    if (playerRaw) player = JSON.parse(playerRaw) as Record<string, unknown>;
  } catch {
    /* playerResponse truncado: seguimos con ytInitialData */
  }
  try {
    if (dataRaw) data = JSON.parse(dataRaw) as Record<string, unknown>;
  } catch {
    /* ytInitialData truncado */
  }

  const videoDetails = player?.videoDetails as
    | Record<string, unknown>
    | undefined;
  const vid = videoDetails?.videoId;
  base.videoId =
    (typeof vid === 'string' && VIDEO_ID_RE.test(vid) && vid) ||
    pickString(/"videoId":"([A-Za-z0-9_-]{11})"/, playerRaw ?? dataRaw ?? '') ||
    pickString(/watch\?v=([A-Za-z0-9_-]{11})/, html) ||
    null;

  const playability = (player?.playabilityStatus ?? {}) as Record<string, unknown>;
  const psStatus = String(playability.status ?? '');
  if (psStatus && psStatus !== 'OK' && psStatus !== 'LIVE_STREAM_OFFLINE') {
    return { ...base, status: 'unplayable' };
  }
  if (psStatus === 'LIVE_STREAM_OFFLINE') {
    return { ...base, status: 'not_live' };
  }

  const isLiveVideo =
    videoDetails?.isLive === true ||
    videoDetails?.isLiveContent === true ||
    videoDetails?.isLiveDvrEnabled === true;
  const isPostLive = videoDetails?.isPostLiveDvr === true;
  base.isReplay = !!isPostLive && !isLiveVideo;

  // Continuation del chat: primero el renderer directo en ytInitialData
  // (twoColumnWatchNextResults → conversationBar → liveChatRenderer), y si
  // no, una búsqueda recursiva por la key (layouts nuevos).
  let continuation: string | null = null;
  const liveChatRenderer = data
    ? (findKey(data, 'liveChatRenderer') as Record<string, unknown> | undefined)
    : undefined;
  if (liveChatRenderer) {
    continuation = continuationOf(liveChatRenderer.continuations);
    base.isReplay = base.isReplay || liveChatRenderer.isReplay === true;
  }
  if (!continuation && data) {
    const cont = findKey(data, 'liveChatContinuation') as
      | Record<string, unknown>
      | undefined;
    if (cont) {
      continuation =
        continuationOf(cont.continuations) ??
        (typeof (cont as Record<string, unknown>).continuation === 'string'
          ? ((cont as Record<string, unknown>).continuation as string)
          : null);
    }
  }

  if (continuation) {
    return { ...base, status: 'ok', continuation };
  }

  // Página válida sin chat renderer: chat deshabilitado (o live terminó y
  // YouTube ya no sirve el replay público). Honesto: `no_chat`.
  if (data || player) {
    return { ...base, status: 'no_chat' };
  }
  return base;
}

// ─── Mapeo de páginas de chat → mensajes ────────────────────────────────────

export interface InnertubeChatPage {
  messages: RawChatMessage[];
  /** Próximo continuation; null cuando el chat cerró. */
  continuation: string | null;
  /** Intervalo sugerido por el servidor (default 5000). */
  timeoutMs: number;
  /** El live/playback terminó o el chat quedó read-only. */
  ended: boolean;
}

function textFromRuns(runs: unknown): string {
  if (!Array.isArray(runs)) return '';
  let out = '';
  for (const run of runs) {
    const r = run as Record<string, unknown>;
    if (typeof r.text === 'string') out += r.text;
    else if (r.emoji && typeof r.emoji === 'object') {
      const emoji = r.emoji as Record<string, unknown>;
      const label =
        (emoji.image as Record<string, unknown> | undefined)?.accessibility
          ? ((emoji.image as Record<string, unknown>).accessibility as Record<
              string,
              unknown
            >).accessibilityData &&
            (((emoji.image as Record<string, unknown>).accessibility as Record<
              string,
              unknown
            >).accessibilityData as Record<string, unknown>).label
          : undefined;
      out += typeof label === 'string' ? label : '';
    }
  }
  return out;
}

function mapTextMessageRenderer(
  renderer: Record<string, unknown>,
): RawChatMessage | null {
  const id = renderer.id;
  if (typeof id !== 'string' || !id) return null;

  const authorName = renderer.authorName as
    | Record<string, unknown>
    | undefined;
  const message = renderer.message as Record<string, unknown> | undefined;
  const text = textFromRuns(message?.runs);
  if (!text) return null;

  const usec = Number(renderer.timestampUsec ?? 0);
  const sentAt =
    Number.isFinite(usec) && usec > 0
      ? new Date(Math.floor(usec / 1000))
      : new Date();

  const authorRuns = authorName?.runs;
  const authorText =
    (authorName?.simpleText as string | undefined) ??
    (authorRuns ? textFromRuns(authorRuns) : null);
  return {
    externalId: id,
    author: authorText || null,
    authorId:
      (renderer.authorExternalChannelId as string | undefined) ?? null,
    text,
    sentAt,
  };
}

function pollTimeoutOf(nextContinuation: Record<string, unknown>): number {
  const timed = nextContinuation.timedContinuationData as
    | Record<string, unknown>
    | undefined;
  const invalidation = nextContinuation.invalidationContinuationData as
    | Record<string, unknown>
    | undefined;
  const ms = Number(
    timed?.timeoutMs ?? invalidation?.timeoutMs ?? invalidation?.invalidationTimeoutMs,
  );
  return Number.isFinite(ms) && ms > 0 ? ms : 5_000;
}

/**
 * Mapea una respuesta de `get_live_chat[_replay]` a mensajes + siguiente
 * continuation + timeout. Tolera páginas sin `actions` (poll vacío) y páginas
 * sin `continuations` (fin del chat → `ended`).
 */
export function mapInnertubeChatPage(payload: unknown): InnertubeChatPage {
  const root = payload as Record<string, unknown>;
  const contents = root?.continuationContents as
    | Record<string, unknown>
    | undefined;
  const live = (contents?.liveChatContinuation ??
    contents?.liveChatReplayContinuationData ??
    {}) as Record<string, unknown>;

  const messages: RawChatMessage[] = [];
  const seen = new Set<string>();
  const actions = Array.isArray(live.actions) ? live.actions : [];
  for (const action of actions) {
    const a = action as Record<string, unknown>;
    // `get_live_chat_replay` envuelve los items en
    // `replayChatItemAction.actions[]` — normalizar a la forma plana del
    // endpoint live (sin este unwrap el camino replay emitía 0 mensajes).
    const replay = a.replayChatItemAction as
      | Record<string, unknown>
      | undefined;
    const innerActions = Array.isArray(replay?.actions)
      ? (replay.actions as unknown[])
      : [a];
    for (const rawAction of innerActions) {
      const ia = rawAction as Record<string, unknown>;
      const addItem = (ia.addChatItemAction ??
        ia.addLiveChatTickerItemAction) as
        | Record<string, unknown>
        | undefined;
      const item = (addItem?.item ?? {}) as Record<string, unknown>;
      const renderer = (item.liveChatTextMessageRenderer ??
        item.liveChatPaidMessageRenderer) as
        | Record<string, unknown>
        | undefined;
      if (!renderer) continue;
      const msg = mapTextMessageRenderer(renderer);
      if (msg && !seen.has(msg.externalId)) {
        seen.add(msg.externalId);
        messages.push(msg);
      }
    }
  }

  // Continuation siguiente — replay usa liveChatReplayContinuationData.
  let continuation: string | null = null;
  let timeoutMs = 5_000;
  const nextArr = live.continuations;
  if (Array.isArray(nextArr) && nextArr.length > 0) {
    const next = nextArr[0] as Record<string, unknown>;
    continuation = continuationOf(nextArr);
    timeoutMs = pollTimeoutOf(next);
  }

  const ended = !continuation;
  return { messages, continuation, timeoutMs, ended };
}

// ─── Data API v3 (fallback con YOUTUBE_API_KEY) ─────────────────────────────

export interface DataApiChatPage {
  messages: RawChatMessage[];
  nextPageToken: string | null;
  pollingIntervalMillis: number;
  /** El live terminó (no hay activeLiveChatId / error terminal). */
  ended: boolean;
}

/**
 * Mapea `liveChatMessages.list` a mensajes. `snippet.publishedAt` es el
 * `sent_at` real; `id` del item es el external_id de dedupe.
 */
export function mapYoutubeDataApiPage(payload: unknown): DataApiChatPage {
  const root = (payload ?? {}) as Record<string, unknown>;
  const items = Array.isArray(root.items) ? root.items : [];
  const messages: RawChatMessage[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const it = item as Record<string, unknown>;
    const id = it.id;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    const snippet = (it.snippet ?? {}) as Record<string, unknown>;
    const author = (it.authorDetails ?? {}) as Record<string, unknown>;
    const text = snippet.displayMessage;
    if (typeof text !== 'string' || !text) continue;
    seen.add(id);
    const published = Date.parse(String(snippet.publishedAt ?? ''));
    messages.push({
      externalId: id,
      author: (author.displayName as string | undefined) ?? null,
      authorId: (author.channelId as string | undefined) ?? null,
      text,
      sentAt: Number.isFinite(published) ? new Date(published) : new Date(),
    });
  }

  const polling = Number(root.pollingIntervalMillis);
  return {
    messages,
    nextPageToken:
      typeof root.nextPageToken === 'string' ? root.nextPageToken : null,
    pollingIntervalMillis:
      Number.isFinite(polling) && polling > 0 ? polling : 5_000,
    ended: false,
  };
}

/** `videos.list?part=liveStreamingDetails` → activeLiveChatId | null. */
export function activeLiveChatIdFrom(payload: unknown): string | null {
  const items = (payload as Record<string, unknown>)?.items;
  const details = Array.isArray(items)
    ? ((items[0] as Record<string, unknown>)?.liveStreamingDetails as
        | Record<string, unknown>
        | undefined)
    : undefined;
  const id = details?.activeLiveChatId;
  return typeof id === 'string' && id ? id : null;
}

// ─── Ingester ───────────────────────────────────────────────────────────────

const WATCH_URL = 'https://www.youtube.com/watch';
const INNERTUBE_PATH = '/youtubei/v1/live_chat/get_live_chat';
const INNERTUBE_REPLAY_PATH = '/youtubei/v1/live_chat/get_live_chat_replay';
const DATA_API = 'https://www.googleapis.com/youtube/v3';
const YT_ORIGIN = 'https://www.youtube.com';

const WATCH_PAGE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MAX_ATTEMPTS = 4;
const POLL_CLAMP_MIN_MS = 1_000;
const POLL_CLAMP_MAX_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Fábrica del `ChatIngester` de YouTube — la registra
 * `CHAT_INGESTERS.youtube` (F1.1). Una instancia sirve UNA sesión de chat:
 * `start(ctx)` resuelve la fuente (innertube primero, Data API v3 como
 * fallback si hay `YOUTUBE_API_KEY`) y deja el poll loop corriendo en
 * background; `stop()` lo frena y espera su salida. Nada de esto lanza:
 * cualquier degradación se reporta como status, nunca como excepción.
 */
export function createYoutubeChatIngester(
  deps: ChatIngesterDeps = {},
): ChatIngester {
  const fetchFn: ChatFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const env = deps.env ?? process.env;
  const apiKey =
    env.YOUTUBE_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || null;

  /**
   * Dedupe por externalId, acotado a SEEN_IDS_MAX ids (FIFO por orden de
   * inserción): en un live largo el Set no crece sin techo. El solape de
   * páginas del polling es inmediato — los ids más viejos no reaparecen,
   * así que podar el cuarto más antiguo es seguro. La dedupe a nivel DB
   * (unique transmission/platform/external_id) cubre cualquier borde.
   */
  const SEEN_IDS_MAX = 50_000;
  const seenIds = new Set<string>();
  let aborted = false;
  let abortCtl: AbortController | null = null;
  // Una única promesa/listener de abort por sesión del ingester — N sleeps
  // compiten contra ella sin acumular listeners en abortCtl.signal.
  let abortPromise: Promise<void> = new Promise(() => {});
  let loopDone: Promise<void> | null = null;
  let running = false;

  const clampPoll = (ms: number) =>
    Math.min(Math.max(ms, POLL_CLAMP_MIN_MS), POLL_CLAMP_MAX_MS);

  function noteSeen(id: string): void {
    if (seenIds.size >= SEEN_IDS_MAX) {
      const drop = Math.floor(SEEN_IDS_MAX / 4);
      const it = seenIds.values();
      for (let i = 0; i < drop; i++) {
        const next = it.next();
        if (next.done) break;
        seenIds.delete(next.value);
      }
    }
    seenIds.add(id);
  }

  /**
   * Fetch con timeout + cancelación de stop(): une el deadline de 15s con
   * el signal del abortCtl. Manual (no AbortSignal.any) para soportar
   * Node >= 20.0 — el listener se remueve en finally, sin acumulación.
   */
  async function fetchText(
    url: string,
    init?: Parameters<ChatFetch>[1],
  ): Promise<Awaited<ReturnType<ChatFetch>>> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
    const outer = abortCtl?.signal;
    const onOuterAbort = () => ctl.abort();
    if (outer?.aborted) ctl.abort();
    else outer?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      return await fetchFn(url, { ...init, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    }
  }

  /** Sleep que `stop()` interrumpe — nunca retiene el apagado. */
  function interruptibleSleep(ms: number): Promise<void> {
    if (aborted) return Promise.resolve();
    return Promise.race([sleep(ms), abortPromise]).then(() => undefined);
  }

  /**
   * Emite los mensajes frescos de una página (dedupe por externalId — el
   * polling repite páginas y el servicio también deduplica a nivel DB).
   */
  async function emitNew(
    messages: RawChatMessage[],
    ctx: ChatIngestContext,
    ctxLog: Logger,
  ): Promise<number> {
    let emitted = 0;
    for (const m of messages) {
      if (!m.externalId || seenIds.has(m.externalId)) continue;
      noteSeen(m.externalId);
      try {
        await ctx.emit({
          externalId: m.externalId,
          author: m.author,
          authorId: m.authorId,
          text: m.text,
          sentAt: m.sentAt,
        });
        emitted += 1;
      } catch (err) {
        // Contrato: emit nunca rechaza — defensa extra.
        ctxLog.warn('[chat:youtube] emit falló', { err: errMsg(err) });
      }
    }
    return emitted;
  }

  // ── Camino primario: innertube ────────────────────────────────────────────

  async function initInnertube(videoId: string | null, streamUrl: string) {
    const url = videoId
      ? `${WATCH_URL}?v=${encodeURIComponent(videoId)}`
      : streamUrl;
    const res = await fetchText(url, { headers: WATCH_PAGE_HEADERS });
    if (!res.ok) {
      // 403/429 = YouTube racionando la IP — unavailable, no crash.
      return { init: null as WatchPageInit | null, blocked: res.status };
    }
    const html = await res.text();
    const init = parseYoutubeWatchPage(html);
    if (!init.videoId && videoId) init.videoId = videoId;
    return { init, blocked: null as number | null };
  }

  async function innertubeLoop(
    init: WatchPageInit,
    ctx: ChatIngestContext,
    ctxLog: Logger,
  ): Promise<void> {
    let continuation = init.continuation as string;
    const path = init.isReplay ? INNERTUBE_REPLAY_PATH : INNERTUBE_PATH;
    const endpoint = `${YT_ORIGIN}${path}?key=${encodeURIComponent(init.apiKey ?? '')}`;
    const context = {
      context: {
        client: {
          clientName: init.clientName,
          clientVersion: init.clientVersion,
        },
      },
    };
    let failures = 0;

    while (!aborted && continuation) {
      let page: InnertubeChatPage;
      try {
        const res = await fetchText(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': WATCH_PAGE_HEADERS['User-Agent'],
            Origin: YT_ORIGIN,
          },
          body: JSON.stringify({ ...context, continuation }),
        });
        if (!res.ok) throw new Error(`get_live_chat ${res.status}`);
        page = mapInnertubeChatPage(await res.json());
      } catch (err) {
        if (aborted) return;
        failures += 1;
        ctxLog.warn('[chat:youtube] poll innertube falló', {
          attempt: failures,
          err: errMsg(err),
        });
        if (failures >= MAX_ATTEMPTS) {
          ctxLog.error('[chat:youtube] poll abandonado tras reintentos', {
            failures,
          });
          return;
        }
        await interruptibleSleep(clampPoll(1_000 * 2 ** failures));
        continue;
      }

      failures = 0;
      const emitted = await emitNew(page.messages, ctx, ctxLog);
      if (emitted > 0) {
        ctxLog.debug('[chat:youtube] mensajes emitidos', {
          emitted,
          buffered: page.messages.length,
        });
      }

      if (page.ended || aborted) return;
      continuation = page.continuation as string;
      await interruptibleSleep(clampPoll(page.timeoutMs));
    }
  }

  // ── Camino fallback: Data API v3 ──────────────────────────────────────────

  async function dataApiLoop(
    liveChatId: string,
    ctx: ChatIngestContext,
    ctxLog: Logger,
  ): Promise<void> {
    const key = apiKey as string;
    let pageToken: string | null = null;
    let failures = 0;

    while (!aborted) {
      const url = new URL(`${DATA_API}/liveChatMessages`);
      url.searchParams.set('liveChatId', liveChatId);
      url.searchParams.set('part', 'snippet,authorDetails');
      url.searchParams.set('key', key);
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      let page: DataApiChatPage;
      try {
        const res = await fetchText(url.toString());
        if (!res.ok) throw new Error(`liveChatMessages.list ${res.status}`);
        page = mapYoutubeDataApiPage(await res.json());
      } catch (err) {
        if (aborted) return;
        failures += 1;
        ctxLog.warn('[chat:youtube] poll data-api falló', {
          attempt: failures,
          err: errMsg(err),
        });
        if (failures >= MAX_ATTEMPTS) {
          ctxLog.error('[chat:youtube] data-api abandonado tras reintentos', {
            failures,
          });
          return;
        }
        await interruptibleSleep(clampPoll(1_000 * 2 ** failures));
        continue;
      }

      failures = 0;
      await emitNew(page.messages, ctx, ctxLog);
      if (!page.nextPageToken || aborted) return;
      pageToken = page.nextPageToken;
      await interruptibleSleep(clampPoll(page.pollingIntervalMillis));
    }
  }

  async function resolveLiveChatId(videoId: string): Promise<string | null> {
    const url = new URL(`${DATA_API}/videos`);
    url.searchParams.set('part', 'liveStreamingDetails');
    url.searchParams.set('id', videoId);
    url.searchParams.set('key', apiKey as string);
    const res = await fetchText(url.toString());
    if (!res.ok) throw new Error(`videos.list ${res.status}`);
    return activeLiveChatIdFrom(await res.json());
  }

  // ── Contrato ChatIngester ─────────────────────────────────────────────────

  return {
    kind: 'youtube',

    async start(ctx: ChatIngestContext): Promise<ChatIngesterStartResult> {
      if (running) return { status: 'active' };
      const ctxLog = log.child({
        tenantId: ctx.tenantId,
        transmissionId: ctx.transmissionId,
      });
      abortCtl = new AbortController();
      aborted = false;
      abortPromise = new Promise<void>((resolve) =>
        (abortCtl as AbortController).signal.addEventListener(
          'abort',
          () => resolve(),
          { once: true },
        ),
      );

      const videoId = extractYouTubeVideoId(ctx.streamUrl);

      // 1) Primario innertube — sin credenciales del usuario.
      try {
        const { init, blocked } = await initInnertube(videoId, ctx.streamUrl);
        if (init?.status === 'ok' && init.continuation && init.apiKey) {
          running = true;
          loopDone = innertubeLoop(init, ctx, ctxLog).finally(() => {
            running = false;
          });
          void loopDone;
          return { status: 'active' };
        }
        if (init?.status === 'no_chat') {
          ctxLog.info('[chat:youtube] stream sin chat habilitado', {
            streamUrl: ctx.streamUrl,
          });
          return { status: 'unavailable', reason: 'chat_disabled_or_absent' };
        }
        if (init?.status === 'unplayable' || init?.status === 'not_live') {
          ctxLog.info('[chat:youtube] video no disponible para chat', {
            status: init.status,
          });
          return { status: 'unavailable', reason: init.status };
        }
        ctxLog.warn('[chat:youtube] innertube no inicializó', {
          status: init?.status ?? 'invalid',
          httpStatus: blocked,
        });
      } catch (err) {
        if (aborted) return { status: 'unavailable', reason: 'aborted' };
        ctxLog.warn('[chat:youtube] watch page fetch falló', {
          err: errMsg(err),
        });
      }

      // 2) Fallback Data API v3 — sólo si hay key de usuario y videoId.
      if (apiKey && videoId) {
        try {
          const chatId = await resolveLiveChatId(videoId);
          if (chatId) {
            running = true;
            loopDone = dataApiLoop(chatId, ctx, ctxLog).finally(() => {
              running = false;
            });
            void loopDone;
            ctxLog.info('[chat:youtube] chat vía Data API v3', { videoId });
            return { status: 'active' };
          }
          ctxLog.info('[chat:youtube] video sin activeLiveChatId', { videoId });
          return { status: 'unavailable', reason: 'no_active_chat' };
        } catch (err) {
          ctxLog.warn('[chat:youtube] data-api init falló', {
            err: errMsg(err),
          });
        }
      } else if (!apiKey) {
        ctxLog.warn(
          '[chat:youtube] innertube no disponible y sin YOUTUBE_API_KEY de fallback',
          { streamUrl: ctx.streamUrl },
        );
      } else {
        ctxLog.warn('[chat:youtube] sin videoId para el fallback Data API', {
          streamUrl: ctx.streamUrl,
        });
      }

      return { status: 'unavailable', reason: 'init_failed' };
    },

    async stop() {
      aborted = true;
      abortCtl?.abort();
      try {
        await loopDone;
      } catch {
        /* el loop nunca tira — defensa extra */
      }
    },
  };
}
