/**
 * twitchChatIngester — `ChatIngester` de Twitch chat vía IRC (F1.3).
 *
 * Dada la `streamUrl` de una transmisión `twitch` (twitch.tv/<canal>),
 * conecta a `irc.chat.twitch.tv:6697` (TLS), joinea `#<canal>` y emite los
 * PRIVMSG al pipeline (`live_chat_messages` + tracker de ventanas) vía
 * `ctx.emit` — el servicio persiste, deduplica y computa spike (F1.1).
 *
 * Decisión de transporte (ver INVESTIGACIÓN del brief F1.3): `node:tls`
 * crudo, SIN `tmi.js`. El uso es read-only sobre chat público — basta
 * CAP REQ tags + NICK + JOIN + responder PING→PONG; tmi.js suma una
 * dependencia para reconnect/tags/badges que acá se resuelven en ~200
 * líneas testeables con socket fake (y `npm install` está vetado en el
 * worktree). Si mañana hace falta ESCRIBIR al chat o whispers, tmi.js
 * pasa a tener sentido — hoy no.
 *
 * Auth (decisión del brief): el chat PÚBLICO de Twitch se lee SIN
 * credenciales con IRC anónimo — `NICK justinfan<rand>` sin PASS (es lo
 * que hace TwitchSnipBot). Solo lectura, sin whispers ni comandos: para
 * una señal editorial alcanza. OAuth queda como upgrade opcional por env:
 *   - `TWITCH_OAUTH_TOKEN` + `TWITCH_NICK` → PASS oauth:<token> + NICK fijo.
 *   - `TWITCH_CHAT_ANONYMOUS=false|0` → desactiva el modo anónimo: sin
 *     OAuth configurado el ingester degrada a `unconfigured` (la
 *     transmisión sigue igual, nunca crashea).
 *
 * Parser de URL: `twitch.tv/<canal>` (cualquier subdominio, con o sin
 * scheme, path extra como /clip o /schedule sigue resolviendo el canal).
 * `twitch.tv/videos/<id>` es un VOD — el chat replay de VODs NO viene por
 * IRC (va por GQL/Helix con OAuth de app): `unavailable` con reason
 * `vod_chat_not_on_irc`, documentado como fuera de scope de F1.3.
 * Paths reservados (`/directory`, `/videos`, `/settings`, …) →
 * `unsupported` → `unavailable`.
 *
 * Mensajes: con `CAP REQ :twitch.tv/tags` cada PRIVMSG trae tags IRCv3
 * (`id`, `display-name`, `user-id`, `tmi-sent-ts`, `emotes`, `badges`).
 * Dedupe por `external_id`: el `id` del tag; si falta, hash determinístico
 * sha1(canal|autor|tmi-sent-ts|texto). Reconexión con backoff exponencial
 * (1s→30s, máx 8 intentos seguidos) al caerse el socket o al recibir
 * `RECONNECT` del server; `PING` siempre se responde `PONG`. NOTICE de
 * auth fallida es fatal → no reintenta (config rota, no red caída).
 */
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import tls from 'node:tls';

import { log, type Logger } from '../lib/logger.js';
import type {
  ChatIngester,
  ChatIngesterDeps,
  ChatIngesterStartResult,
  ChatIngestContext,
} from './chatIngestionService.js';

// ─── Parser de URL → canal ──────────────────────────────────────────────────

const TWITCH_HOST_RE = /^(?:[a-z0-9-]+\.)*twitch\.tv$/i;

/** Login names de Twitch: 4–25 hoy, 3+ legacy (xQc tiene 3). */
const CHANNEL_RE = /^[a-zA-Z0-9_]{3,25}$/;

/**
 * Paths de twitch.tv que NO son un canal live (primer segmento). 'videos'
 * se trata aparte → `vod`.
 */
const NON_CHANNEL_PATHS = new Set([
  'directory',
  'clips',
  'popout',
  'embed',
  'downloads',
  'turbo',
  'prime',
  'store',
  'settings',
  'wallet',
  'inventory',
  'drops',
  'jobs',
  'p',
  'u',
  'products',
  'friends',
  'subscriptions',
  'broadcast',
  'communities',
  'moderator',
  'dashboard',
  'following',
  'payments',
  'redeem',
  'signup',
  'login',
  'password_reset',
  'activate',
  'help',
  'legal',
  'blog',
  'press',
  'advertising',
  'partners',
  'mobile',
  'apps',
]);

export type TwitchUrlTarget =
  | { kind: 'channel'; channel: string }
  /** twitch.tv/videos/<id> — VOD: el chat replay no viene por IRC. */
  | { kind: 'vod' }
  /** Cualquier otra URL: no hay canal que joinear. */
  | { kind: 'unsupported' };

/**
 * Resuelve el canal de una stream_url de Twitch. Soporta
 * `twitch.tv/<canal>` con/sin scheme, cualquier subdominio y paths extra
 * del canal (`/<canal>/clip/…`, `/<canal>/schedule`). Canal en minúsculas
 * (los nombres son case-insensitive y el JOIN usa `#<lower>`).
 */
export function parseTwitchStreamUrl(input: string): TwitchUrlTarget {
  const raw = (input ?? '').trim();
  if (!raw) return { kind: 'unsupported' };

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { kind: 'unsupported' };
  }
  if (!TWITCH_HOST_RE.test(url.hostname)) return { kind: 'unsupported' };

  const segments = url.pathname.split('/').filter(Boolean);
  const first = (segments[0] ?? '').toLowerCase();
  if (!first) return { kind: 'unsupported' };
  if (first === 'videos') return { kind: 'vod' };
  if (NON_CHANNEL_PATHS.has(first)) return { kind: 'unsupported' };
  if (!CHANNEL_RE.test(first)) return { kind: 'unsupported' };
  return { kind: 'channel', channel: first };
}

/** Atajo: canal o null (vod/unsupported/host ajeno). */
export function extractTwitchChannel(input: string): string | null {
  const target = parseTwitchStreamUrl(input);
  return target.kind === 'channel' ? target.channel : null;
}

// ─── IRC: parse de líneas + map a mensaje ───────────────────────────────────

/** Línea IRC parseada: `[@tags] [:prefix] COMMAND [params…] [:trailing]`. */
export interface IrcLine {
  tags: Record<string, string>;
  prefix: string | null;
  command: string;
  params: string[];
  trailing: string | null;
}

/** Escapes IRCv3 de valores de tag: `\s`→' ', `\:`→';', `\\`→'\', `\r`,`\n`. */
export function unescapeIrcTag(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[++i];
      out +=
        next === 's' ? ' '
        : next === ':' ? ';'
        : next === 'r' ? '\r'
        : next === 'n' ? '\n'
        : next;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Parsea UNA línea del stream IRC (sin el CRLF final). Devuelve null para
 * líneas vacías o malformadas — el framing nunca lanza.
 */
export function parseIrcLine(raw: string): IrcLine | null {
  const line = raw.replace(/[\r\n]+$/, '');
  if (!line) return null;

  let i = 0;
  const tags: Record<string, string> = {};
  let prefix: string | null = null;

  if (line.startsWith('@')) {
    const sp = line.indexOf(' ');
    if (sp < 0) return null;
    for (const pair of line.slice(1, sp).split(';')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq < 0) tags[pair] = '';
      else tags[pair.slice(0, eq)] = unescapeIrcTag(pair.slice(eq + 1));
    }
    i = sp + 1;
  }

  if (line[i] === ':') {
    const sp = line.indexOf(' ', i);
    if (sp < 0) return null;
    prefix = line.slice(i + 1, sp);
    i = sp + 1;
  }

  const cmdEnd = line.indexOf(' ', i);
  const command = (cmdEnd < 0 ? line.slice(i) : line.slice(i, cmdEnd)).toUpperCase();
  if (!command) return null;
  i = cmdEnd < 0 ? line.length : cmdEnd + 1;

  const params: string[] = [];
  let trailing: string | null = null;
  while (i < line.length) {
    if (line[i] === ':') {
      trailing = line.slice(i + 1);
      break;
    }
    const sp = line.indexOf(' ', i);
    if (sp < 0) {
      params.push(line.slice(i));
      break;
    }
    params.push(line.slice(i, sp));
    i = sp + 1;
  }

  return { tags, prefix, command, params, trailing };
}

/** `nick!user@host` → `nick`; prefix pelado → tal cual. */
function nickFromPrefix(prefix: string | null): string | null {
  if (!prefix) return null;
  const bang = prefix.indexOf('!');
  const nick = bang > 0 ? prefix.slice(0, bang) : prefix;
  return nick || null;
}

/** Mensaje de chat normalizado (se entrega vía ctx.emit). */
export interface TwitchChatMessage {
  externalId: string;
  author: string | null;
  authorId: string | null;
  text: string;
  /** `tmi-sent-ts` (ms epoch); null → el servicio usa received_at. */
  sentAt: Date | null;
}

/**
 * PRIVMSG de `#<channel>` → mensaje normalizado. externalId = tag `id`
 * (uuid del mensaje — Twitch lo manda con la capability `tags`); si
 * falta, hash determinístico sha1(canal|user|tmi-sent-ts|texto) para que
 * una reentrega dedupee igual. Devuelve null para PRIVMSG de otro canal,
 * sin texto, o comandos ajenos.
 */
export function mapTwitchPrivmsg(msg: IrcLine, channel: string): TwitchChatMessage | null {
  if (msg.command !== 'PRIVMSG') return null;
  if ((msg.params[0] ?? '').toLowerCase() !== `#${channel}`) return null;
  const text = (msg.trailing ?? '').trim();
  if (!text) return null;

  const tags = msg.tags;
  const displayName = tags['display-name']?.trim();
  const author = displayName || nickFromPrefix(msg.prefix);
  const authorId = tags['user-id']?.trim() || null;
  const ts = Number(tags['tmi-sent-ts']);
  const sentAt = Number.isFinite(ts) && ts > 0 ? new Date(ts) : null;

  const tagId = tags['id']?.trim();
  const externalId =
    tagId ||
    `tmi-${createHash('sha1')
      .update(`twitch|${channel}|${authorId ?? author ?? ''}|${tags['tmi-sent-ts'] ?? ''}|${text}`)
      .digest('hex')
      .slice(0, 24)}`;

  return { externalId, author, authorId, text, sentAt };
}

// ─── Socket (node:tls real o fake inyectado) ────────────────────────────────

/** Interfaz mínima de socket — un TLSSocket real o un fake de test. */
export interface TwitchIrcSocket {
  write(chunk: string): unknown;
  end(): void;
  destroy(): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
  once(event: string, listener: (...args: never[]) => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
}

export type TwitchConnectFn = (opts: {
  host: string;
  port: number;
  timeoutMs: number;
}) => Promise<TwitchIrcSocket>;

export interface TwitchIngesterDeps extends ChatIngesterDeps {
  /** Override del dial TLS — los tests inyectan sockets fake. */
  connectImpl?: TwitchConnectFn;
}

const IRC_HOST = 'irc.chat.twitch.tv';
const IRC_PORT = 6697;
const CONNECT_TIMEOUT_MS = 15_000;
/** Si el server no manda 001 en este lapso, se asume activo igual. */
const WELCOME_TIMEOUT_MS = 8_000;
const MAX_RECONNECTS = 8;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const SEEN_IDS_MAX = 50_000;

const IRC_EOL = '\r\n';

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Dial real: TLS a `host:port`, resuelve en `secureConnect` o rechaza. */
const defaultConnect: TwitchConnectFn = ({ host, port, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host });
    const onReady = () => {
      cleanup();
      resolve(socket as unknown as TwitchIrcSocket);
    };
    const onErr = (err: Error) => {
      cleanup();
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(
      () => onErr(new Error(`timeout (${timeoutMs}ms) conectando a IRC`)),
      timeoutMs,
    );
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('secureConnect', onReady);
      socket.removeListener('error', onErr);
    };
    socket.once('secureConnect', onReady);
    socket.once('error', onErr);
  });

interface Session {
  socket: TwitchIrcSocket;
  /** Resuelve cuando el socket cierra: 'closed' = reconectar, 'fatal' = no. */
  closed: Promise<'closed' | 'fatal'>;
}

type OpenSessionResult =
  | { outcome: 'ready'; session: Session }
  | { outcome: 'connect_failed' | 'closed' | 'auth_failed'; reason: string };

type AuthMode =
  | { mode: 'anonymous'; nick: string }
  | { mode: 'oauth'; nick: string; token: string };

/**
 * Fábrica del `ChatIngester` de Twitch — la registra `CHAT_INGESTERS.twitch`
 * (F1.3). Una instancia = UNA sesión de chat: `start(ctx)` parsea el canal,
 * resuelve auth (OAuth si hay credenciales, justinfan anónimo si no), abre
 * la conexión TLS y deja el loop de lectura + reconexión en background;
 * `stop()` lo frena y espera su salida. Nada de esto lanza: cualquier
 * degradación se reporta como status, nunca como excepción.
 */
export function createTwitchChatIngester(
  deps: TwitchIngesterDeps = {},
): ChatIngester {
  const connectImpl = deps.connectImpl ?? defaultConnect;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;

  let stopped = false;
  let running = false;
  let abortCtl: AbortController | null = null;
  let abortPromise: Promise<void> = new Promise(() => {});
  let loopDone: Promise<void> | null = null;
  let session: Session | null = null;

  /** Dedupe local acotado (la dedupe fuerte es el índice único de la DB). */
  const seenIds = new Set<string>();
  /** Cola serial de emits: conserva el orden del chat sin await por línea. */
  let emitChain: Promise<void> = Promise.resolve();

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

  /** Sleep que `stop()` interrumpe — nunca retiene el apagado. */
  function interruptibleSleep(ms: number): Promise<void> {
    if (stopped) return Promise.resolve();
    return Promise.race([sleep(ms), abortPromise]).then(() => undefined);
  }

  const backoffMs = (failures: number) =>
    Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);

  /** Nick anónimo: `justinfan<5 dígitos>` derivado del reloj inyectado. */
  function anonymousNick(): string {
    return `justinfan${10_000 + (Math.floor(now() / 1000) % 90_000)}`;
  }

  /**
   * Credenciales: OAuth si hay token+nick; anónimo si no está apagado por
   * env; si no, `null` → `unconfigured`.
   */
  function resolveAuth(): AuthMode | null {
    const token = env.TWITCH_OAUTH_TOKEN?.trim();
    const nick = env.TWITCH_NICK?.trim();
    if (token && nick) {
      const bare = token.replace(/^oauth:/i, '');
      return { mode: 'oauth', nick, token: `oauth:${bare}` };
    }
    const anonRaw = env.TWITCH_CHAT_ANONYMOUS?.trim().toLowerCase();
    const anonymousAllowed = anonRaw !== 'false' && anonRaw !== '0';
    return anonymousAllowed ? { mode: 'anonymous', nick: anonymousNick() } : null;
  }

  /**
   * Abre UNA sesión: dial TLS → handlers → handshake (CAP tags, [PASS],
   * NICK, JOIN) → espera welcome (001), NOTICE fatal o timeout de
   * cortesía. `ready` deja la sesión leyendo; el caller la envuelve en el
   * loop de reconexión.
   */
  async function openSession(
    ctx: ChatIngestContext,
    ctxLog: Logger,
    auth: AuthMode,
    channel: string,
  ): Promise<OpenSessionResult> {
    let socket: TwitchIrcSocket;
    try {
      socket = await connectImpl({
        host: IRC_HOST,
        port: IRC_PORT,
        timeoutMs: CONNECT_TIMEOUT_MS,
      });
    } catch (err) {
      return { outcome: 'connect_failed', reason: errMsg(err) };
    }
    if (stopped) {
      try {
        socket.destroy();
      } catch {
        /* noop */
      }
      return { outcome: 'connect_failed', reason: 'stopped' };
    }

    // StringDecoder retiene chars UTF-8 multibyte partidos entre chunks —
    // el chat de Twitch es denso en emojis (4 bytes) y un corte a mitad
    // de char persistiría U+FFFD en live_chat_messages.
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let fatal = false;
    let welcomed = false;
    let resolveClosed!: (o: 'closed' | 'fatal') => void;
    let resolveWelcome!: (o: 'welcome' | 'closed' | 'fatal') => void;
    const closed = new Promise<'closed' | 'fatal'>((r) => (resolveClosed = r));
    const welcome = new Promise<'welcome' | 'closed' | 'fatal'>(
      (r) => (resolveWelcome = r),
    );

    function handleLine(line: string): void {
      if (stopped) return;
      const msg = parseIrcLine(line);
      if (!msg) return;

      if (msg.command === 'PING') {
        const token = msg.trailing ?? msg.params[0] ?? '';
        try {
          socket.write(`PONG :${token}${IRC_EOL}`);
        } catch {
          /* socket muriendo — el close maneja */
        }
        return;
      }
      if (msg.command === '001') {
        if (!welcomed) {
          welcomed = true;
          resolveWelcome('welcome');
        }
        return;
      }
      if (msg.command === 'NOTICE') {
        const text = msg.trailing ?? '';
        if (/login authentication failed|improperly formatted auth|invalid nick/i.test(text)) {
          fatal = true;
          resolveWelcome('fatal');
          try {
            socket.destroy();
          } catch {
            /* noop */
          }
        }
        return;
      }
      // Twitch puede pedir reconnect explícito (migración de server).
      if (msg.command === 'RECONNECT') {
        try {
          socket.destroy();
        } catch {
          /* noop */
        }
        return;
      }
      if (msg.command !== 'PRIVMSG') return;

      const chatMsg = mapTwitchPrivmsg(msg, channel);
      if (!chatMsg || seenIds.has(chatMsg.externalId)) return;
      noteSeen(chatMsg.externalId);
      emitChain = emitChain
        .then(() =>
          ctx.emit({
            externalId: chatMsg.externalId,
            author: chatMsg.author,
            authorId: chatMsg.authorId,
            text: chatMsg.text,
            sentAt: chatMsg.sentAt,
          }),
        )
        .catch((err) =>
          // Contrato: emit nunca rechaza — defensa extra.
          ctxLog.warn('[chat:twitch] emit falló', { err: errMsg(err) }),
        );
    }

    socket.on('data', (chunk: unknown) => {
      buffer +=
        typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer);
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
        idx = buffer.indexOf('\n');
      }
    });
    socket.on('error', (err: unknown) => {
      ctxLog.warn('[chat:twitch] error de socket', { err: errMsg(err) });
    });
    socket.on('close', () => {
      if (!welcomed) resolveWelcome(fatal ? 'fatal' : 'closed');
      resolveClosed(fatal ? 'fatal' : 'closed');
    });

    // Handshake IRC — CAP REQ tags primero (habilita id/display-name/tmi-sent-ts).
    const lines = ['CAP REQ :twitch.tv/tags'];
    if (auth.mode === 'oauth') lines.push(`PASS ${auth.token}`);
    lines.push(`NICK ${auth.nick}`, `JOIN #${channel}`);
    try {
      for (const l of lines) socket.write(`${l}${IRC_EOL}`);
    } catch (err) {
      try {
        socket.destroy();
      } catch {
        /* noop */
      }
      return { outcome: 'connect_failed', reason: `handshake: ${errMsg(err)}` };
    }

    // Welcome: 001, NOTICE fatal, cierre prematuro, o timeout de cortesía
    // (si la conexión quedó viva igual arrancamos — en el peor caso el chat
    // simplemente no llega, igual que un canal en silencio).
    const outcome = await Promise.race([
      welcome,
      interruptibleSleep(WELCOME_TIMEOUT_MS).then(() => 'timeout' as const),
    ]);
    // `stop()` durante la espera del welcome: `session` todavía no existe
    // para que stop() la destruya — sin este check el socket fresco queda
    // colgado hasta el ping timeout de Twitch.
    if (stopped) {
      try {
        socket.destroy();
      } catch {
        /* noop */
      }
      return { outcome: 'connect_failed', reason: 'stopped' };
    }
    if (outcome === 'fatal') {
      try {
        socket.destroy();
      } catch {
        /* noop */
      }
      return { outcome: 'auth_failed', reason: 'login authentication failed' };
    }
    if (outcome === 'closed') {
      return { outcome: 'closed', reason: 'socket cerrado antes del welcome' };
    }
    return { outcome: 'ready', session: { socket, closed } };
  }

  /**
   * Loop de reconexión en background: espera el close de cada sesión y
   * reabre con backoff (1s→30s, máx 8 fallos seguidos). `fatal` (auth
   * NOTICE) no reintenta: es configuración rota, no red caída.
   */
  async function reconnectLoop(
    ctx: ChatIngestContext,
    ctxLog: Logger,
    auth: AuthMode,
    channel: string,
  ): Promise<void> {
    let failures = 0;
    while (!stopped && session) {
      const outcome = await session.closed;
      if (stopped || outcome === 'fatal') return;

      // Sesión caída: reintentar hasta conectar o agotar el backoff.
      for (;;) {
        failures += 1;
        if (failures > MAX_RECONNECTS) {
          ctxLog.error('[chat:twitch] reconexión abandonada tras fallos', {
            failures,
          });
          return;
        }
        ctxLog.info('[chat:twitch] socket cerrado, reconectando', {
          attempt: failures,
          backoffMs: backoffMs(failures),
        });
        await interruptibleSleep(backoffMs(failures));
        if (stopped) return;
        const open = await openSession(ctx, ctxLog, auth, channel);
        if (open.outcome === 'ready') {
          session = open.session;
          failures = 0;
          break;
        }
        if (open.outcome === 'auth_failed') {
          ctxLog.warn('[chat:twitch] auth fallida en reconexión, no se reintenta');
          return;
        }
        ctxLog.warn('[chat:twitch] reconexión fallida', {
          outcome: open.outcome,
          reason: open.reason,
        });
      }
    }
  }

  return {
    kind: 'twitch',

    async start(ctx: ChatIngestContext): Promise<ChatIngesterStartResult> {
      if (running) return { status: 'active' };
      const ctxLog = log.child({
        tenantId: ctx.tenantId,
        transmissionId: ctx.transmissionId,
      });
      stopped = false;
      abortCtl = new AbortController();
      abortPromise = new Promise<void>((resolve) =>
        (abortCtl as AbortController).signal.addEventListener(
          'abort',
          () => resolve(),
          { once: true },
        ),
      );
      emitChain = Promise.resolve();

      const target = parseTwitchStreamUrl(ctx.streamUrl);
      if (target.kind === 'vod') {
        ctxLog.info('[chat:twitch] VOD sin chat por IRC', {
          streamUrl: ctx.streamUrl,
        });
        return { status: 'unavailable', reason: 'vod_chat_not_on_irc' };
      }
      if (target.kind !== 'channel') {
        ctxLog.info('[chat:twitch] URL sin canal joineable', {
          streamUrl: ctx.streamUrl,
        });
        return { status: 'unavailable', reason: 'unsupported_url' };
      }
      const channel = target.channel;

      const auth = resolveAuth();
      if (!auth) {
        ctxLog.warn('[chat:twitch] sin OAuth ni modo anónimo habilitado');
        return {
          status: 'unconfigured',
          reason: 'missing TWITCH_OAUTH_TOKEN/TWITCH_NICK (anonymous disabled)',
        };
      }

      const open = await openSession(ctx, ctxLog, auth, channel);
      if (open.outcome === 'auth_failed') {
        return { status: 'unavailable', reason: `auth_failed: ${open.reason}` };
      }
      if (open.outcome !== 'ready') {
        return { status: 'unavailable', reason: `${open.outcome}: ${open.reason}` };
      }

      session = open.session;
      running = true;
      loopDone = reconnectLoop(ctx, ctxLog, auth, channel).finally(() => {
        running = false;
      });
      void loopDone;
      ctxLog.info('[chat:twitch] chat conectado', {
        channel,
        auth: auth.mode,
      });
      return { status: 'active' };
    },

    async stop() {
      stopped = true;
      abortCtl?.abort();
      const cur = session;
      session = null;
      try {
        cur?.socket.destroy();
      } catch {
        /* noop */
      }
      try {
        await loopDone;
      } catch {
        /* el loop nunca tira — defensa extra */
      }
      // Drenar los emits encolados: persisten, aunque el tracker ya cerró.
      try {
        await emitChain;
      } catch {
        /* noop */
      }
    },
  };
}
