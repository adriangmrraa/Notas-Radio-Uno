/**
 * Tests de `twitchChatIngester` (F1.3) — sin red real.
 *
 *   - `parseTwitchStreamUrl` / `extractTwitchChannel`: matriz de URLs de
 *     Twitch (canal, subdominios, VOD `/videos/`, paths reservados, hosts
 *     ajenos).
 *   - `parseIrcLine` / `unescapeIrcTag` / `mapTwitchPrivmsg`: framing IRC
 *     (@tags, :prefix, COMMAND, params, :trailing) y mapeo a mensaje.
 *   - `createTwitchChatIngester`: socket fake vía `connectImpl` — handshake
 *     (CAP REQ/NICK/JOIN, PASS sólo con OAuth), welcome 001, PING→PONG,
 *     PRIVMSG → ctx.emit con dedupe por `id`, NOTICE de auth fatal,
 *     reconexión con backoff, degradación (`unavailable`/`unconfigured`,
 *     nunca crash).
 */
import { describe, expect, it, vi } from 'vitest';

import type {
    ChatIngestContext,
    IncomingChatMessage,
} from '../src/server/services/chatIngestionService';
import { createChatIngestionService } from '../src/server/services/chatIngestionService';
import {
    createTwitchChatIngester,
    extractTwitchChannel,
    mapTwitchPrivmsg,
    parseIrcLine,
    parseTwitchStreamUrl,
    unescapeIrcTag,
    type TwitchIrcSocket,
} from '../src/server/services/twitchChatIngester';
import type { StreamSourceKind } from '../src/server/lib/streamSources';
import type { ChatIngesterFactory } from '../src/server/services/chatIngestionService';
import { createMemoryChatStore } from './helpers/memoryChatStore';

// ─── parseTwitchStreamUrl / extractTwitchChannel ────────────────────────────

describe('parseTwitchStreamUrl', () => {
    it.each([
        ['https://www.twitch.tv/ibai', 'channel', 'ibai'],
        ['https://twitch.tv/Ibai', 'channel', 'ibai'], // lowercase
        ['https://m.twitch.tv/auronplay', 'channel', 'auronplay'],
        ['https://www.twitch.tv/xqc', 'channel', 'xqc'], // 3 chars (legacy)
        ['twitch.tv/canal', 'channel', 'canal'], // sin scheme
        ['www.twitch.tv/canal', 'channel', 'canal'],
        ['https://www.twitch.tv/canal/', 'channel', 'canal'],
        ['https://www.twitch.tv/canal/clip/ClipName-123', 'channel', 'canal'],
        ['https://www.twitch.tv/canal/schedule', 'channel', 'canal'],
        ['https://www.twitch.tv/canal?filter=all', 'channel', 'canal'],
    ])('%s → %s %s', (input, kind, channel) => {
        const target = parseTwitchStreamUrl(input);
        expect(target.kind).toBe(kind);
        if (target.kind === 'channel') expect(target.channel).toBe(channel);
    });

    it.each([
        'https://www.twitch.tv/videos/123456789', // VOD → sin chat por IRC
        'https://twitch.tv/videos/123456789?t=1h',
    ])('%s → vod', (input) => {
        expect(parseTwitchStreamUrl(input).kind).toBe('vod');
        expect(extractTwitchChannel(input)).toBeNull();
    });

    it.each([
        'https://www.twitch.tv/',
        'https://www.twitch.tv/directory',
        'https://www.twitch.tv/directory/game/League%20of%20Legends',
        'https://www.twitch.tv/settings/profile',
        'https://www.twitch.tv/canal con espacios',
        'https://www.youtube.com/watch?v=abc123XYZ09',
        'https://kick.com/canal',
        'not a url',
        '',
        '   ',
    ])('%s → unsupported', (input) => {
        expect(parseTwitchStreamUrl(input).kind).toBe('unsupported');
        expect(extractTwitchChannel(input)).toBeNull();
    });
});

// ─── parseIrcLine / unescapeIrcTag ──────────────────────────────────────────

describe('unescapeIrcTag', () => {
    it('desescapa \\s \\: \\\\ \\r \\n y deja lo demás igual', () => {
        expect(unescapeIrcTag('hola\\smundo')).toBe('hola mundo');
        expect(unescapeIrcTag('a\\:b')).toBe('a;b');
        expect(unescapeIrcTag('c\\\\d')).toBe('c\\d');
        expect(unescapeIrcTag('x\\r\\ny')).toBe('x\r\ny');
        expect(unescapeIrcTag('sin escapes')).toBe('sin escapes');
        expect(unescapeIrcTag('trail\\')).toBe('trail\\');
    });
});

describe('parseIrcLine', () => {
    it('PING simple sin prefix ni tags', () => {
        const msg = parseIrcLine('PING :tmi.twitch.tv');
        expect(msg).toMatchObject({
            tags: {},
            prefix: null,
            command: 'PING',
            params: [],
            trailing: 'tmi.twitch.tv',
        });
    });

    it('PRIVMSG con tags IRCv3, prefix y trailing', () => {
        const line =
            '@badge-info=;badges=mod/1;color=#FF0000;display-name=Ana_Gamer;' +
            'emotes=25:0-4;id=abc-123-def;mod=1;room-id=987;' +
            'tmi-sent-ts=1700000000123;user-id=42 ' +
            ':ana_gamer!ana_gamer@ana_gamer.tmi.twitch.tv PRIVMSG #ibai :hola Kappa chat';
        const msg = parseIrcLine(line)!;
        expect(msg.command).toBe('PRIVMSG');
        expect(msg.prefix).toBe('ana_gamer!ana_gamer@ana_gamer.tmi.twitch.tv');
        expect(msg.params).toEqual(['#ibai']);
        expect(msg.trailing).toBe('hola Kappa chat');
        expect(msg.tags['display-name']).toBe('Ana_Gamer');
        expect(msg.tags['id']).toBe('abc-123-def');
        expect(msg.tags['user-id']).toBe('42');
        expect(msg.tags['tmi-sent-ts']).toBe('1700000000123');
    });

    it('numeric reply con params (001 welcome)', () => {
        const msg = parseIrcLine(
            ':tmi.twitch.tv 001 justinfan12345 :Welcome, GLHF!',
        )!;
        expect(msg.command).toBe('001');
        expect(msg.params).toEqual(['justinfan12345']);
        expect(msg.trailing).toBe('Welcome, GLHF!');
    });

    it('tags con escapes y keys sin valor', () => {
        const msg = parseIrcLine('@a=1\\s2;flag;b= :nick CMD p1 :trail')!;
        expect(msg.tags).toEqual({ a: '1 2', flag: '', b: '' });
        expect(msg.params).toEqual(['p1']);
        expect(msg.trailing).toBe('trail');
    });

    it('líneas vacías/malformadas devuelven null, nunca lanzan', () => {
        expect(parseIrcLine('')).toBeNull();
        expect(parseIrcLine('\r\n')).toBeNull();
        expect(parseIrcLine('@tags-sin-espacio')).toBeNull();
        expect(parseIrcLine('  ')).toBeNull();
    });
});

// ─── mapTwitchPrivmsg ───────────────────────────────────────────────────────

describe('mapTwitchPrivmsg', () => {
    const PRIVMSG =
        '@display-name=Ana_Gamer;id=uuid-1;user-id=42;tmi-sent-ts=1700000000123 ' +
        ':ana_gamer!x@x PRIVMSG #ibai :hola chat';

    it('mapea tags a campos normalizados', () => {
        const msg = mapTwitchPrivmsg(parseIrcLine(PRIVMSG)!, 'ibai')!;
        expect(msg).toEqual({
            externalId: 'uuid-1',
            author: 'Ana_Gamer',
            authorId: '42',
            text: 'hola chat',
            sentAt: new Date(1_700_000_000_123),
        });
    });

    it('sin tag id → externalId determinístico tmi-<hash>', () => {
        const line =
            '@display-name=Bob;user-id=7;tmi-sent-ts=1700000000123 ' +
            ':bob!x@x PRIVMSG #ibai :hola';
        const a = mapTwitchPrivmsg(parseIrcLine(line)!, 'ibai')!;
        const b = mapTwitchPrivmsg(parseIrcLine(line)!, 'ibai')!;
        expect(a.externalId).toMatch(/^tmi-[0-9a-f]{24}$/);
        expect(a.externalId).toBe(b.externalId); // determinístico → dedupe
    });

    it('fallback de autor: nick del prefix cuando falta display-name', () => {
        const line = ':solo_nick!x@x PRIVMSG #ibai :hola';
        const msg = mapTwitchPrivmsg(parseIrcLine(line)!, 'ibai')!;
        expect(msg.author).toBe('solo_nick');
        expect(msg.authorId).toBeNull();
        expect(msg.sentAt).toBeNull();
    });

    it('ignora PRIVMSG de otro canal, sin texto o comandos ajenos', () => {
        expect(
            mapTwitchPrivmsg(
                parseIrcLine('@id=1 :u!x@x PRIVMSG #otro :hola')!,
                'ibai',
            ),
        ).toBeNull();
        expect(
            mapTwitchPrivmsg(
                parseIrcLine('@id=1 :u!x@x PRIVMSG #ibai :   ')!,
                'ibai',
            ),
        ).toBeNull();
        expect(
            mapTwitchPrivmsg(parseIrcLine('PING :tmi.twitch.tv')!, 'ibai'),
        ).toBeNull();
    });
});

// ─── Socket fake + ingester ─────────────────────────────────────────────────

type Handler = (...args: never[]) => void;

class FakeSocket implements TwitchIrcSocket {
    readonly written: string[] = [];
    destroyed = false;
    private handlers = new Map<string, Set<Handler>>();
    private closeEmitted = false;

    on(event: string, cb: Handler) {
        let set = this.handlers.get(event);
        if (!set) this.handlers.set(event, (set = new Set()));
        set.add(cb);
        return this;
    }
    once(event: string, cb: Handler) {
        return this.on(event, cb);
    }
    removeListener(event: string, cb: Handler) {
        this.handlers.get(event)?.delete(cb);
        return this;
    }
    write(chunk: string) {
        this.written.push(chunk);
        return true;
    }
    end() {
        this.emitClose();
    }
    destroy() {
        this.destroyed = true;
        this.emitClose();
    }

    private emitLocal(event: string, ...args: never[]) {
        for (const cb of this.handlers.get(event) ?? []) cb(...args);
    }
    private emitClose() {
        if (this.closeEmitted) return;
        this.closeEmitted = true;
        this.emitLocal('close' as never);
    }

    /** Simula bytes entrantes del server (string o fragmento crudo). */
    pushData(data: string | Buffer) {
        this.emitLocal('data' as never, Buffer.from(data) as never);
    }
    pushLine(line: string) {
        this.pushData(`${line}\r\n`);
    }
    /** 001 welcome — resuelve el handshake del ingester. */
    welcome(nick = 'justinfan12345') {
        this.pushLine(`:tmi.twitch.tv 001 ${nick} :Welcome, GLHF!`);
    }
}

function privmsgLine(opts: {
    id?: string;
    author?: string;
    userId?: string;
    ts?: number;
    channel?: string;
    text: string;
    nick?: string;
}): string {
    const tags = [
        opts.id ? `id=${opts.id}` : null,
        `display-name=${opts.author ?? 'user'}`,
        `user-id=${opts.userId ?? '7'}`,
        `tmi-sent-ts=${opts.ts ?? 1_700_000_000_000}`,
    ]
        .filter(Boolean)
        .join(';');
    const nick = opts.nick ?? (opts.author ?? 'user').toLowerCase();
    return `@${tags} :${nick}!${nick}@${nick}.tmi.twitch.tv PRIVMSG #${opts.channel ?? 'canal'} :${opts.text}`;
}

interface Rig {
    ingester: ReturnType<typeof createTwitchChatIngester>;
    sockets: FakeSocket[];
    emitted: IncomingChatMessage[];
    sleeps: number[];
    ctx: ChatIngestContext;
    connectImpl: ReturnType<typeof vi.fn>;
    nextSocket(): FakeSocket;
}

function makeIngester(opts: {
    env?: NodeJS.ProcessEnv;
    neverSleep?: boolean;
} = {}): Rig {
    const sockets: FakeSocket[] = [];
    const emitted: IncomingChatMessage[] = [];
    const sleeps: number[] = [];
    const emit = vi.fn(async (msg: IncomingChatMessage) => {
        emitted.push(msg);
    });
    const connectImpl = vi.fn(async () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
    });
    const ingester = createTwitchChatIngester({
        connectImpl: connectImpl as never,
        env: opts.env ?? {},
        // neverSleep: el welcome de los tests resuelve la race — con sleep
        // instantáneo el timeout de cortesía ganaría siempre.
        sleep: opts.neverSleep
            ? () => new Promise<void>(() => {})
            : async (ms: number) => {
                  sleeps.push(ms);
              },
        now: () => 1_700_000_000_000,
    });
    const ctx: ChatIngestContext = {
        tenantId: 't1',
        transmissionId: 'tx1',
        streamUrl: 'https://www.twitch.tv/canal',
        emit,
    };
    return {
        ingester,
        sockets,
        emitted,
        sleeps,
        ctx,
        connectImpl,
        nextSocket() {
            const s = sockets[sockets.length - 1];
            expect(s).toBeDefined();
            return s;
        },
    };
}

const WELCOME = (r: Rig) => r.nextSocket().welcome();
const handshakeText = (s: FakeSocket) => s.written.join('');

describe('twitchChatIngester (socket fake)', () => {
    it('anónimo: handshake CAP REQ + NICK justinfan + JOIN, sin PASS → active', async () => {
        const rig = makeIngester({ neverSleep: true });
        const startP = rig.ingester.start(rig.ctx);
        // Handshake escrito ni bien conecta.
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        const hs = handshakeText(rig.nextSocket());
        expect(hs).toContain('CAP REQ :twitch.tv/tags\r\n');
        expect(hs).toMatch(/NICK justinfan\d{5}\r\n/);
        expect(hs).toContain('JOIN #canal\r\n');
        expect(hs).not.toContain('PASS');

        WELCOME(rig);
        const result = await startP;
        expect(result).toEqual({ status: 'active' });
        await rig.ingester.stop();
    });

    it('OAuth (TWITCH_OAUTH_TOKEN+TWITCH_NICK): PASS oauth: + NICK fijo', async () => {
        const rig = makeIngester({
            neverSleep: true,
            env: { TWITCH_OAUTH_TOKEN: 'abc123', TWITCH_NICK: 'periodist_bot' },
        });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        const hs = handshakeText(rig.nextSocket());
        expect(hs).toContain('PASS oauth:abc123\r\n');
        expect(hs).toContain('NICK periodist_bot\r\n');

        rig.nextSocket().welcome('periodist_bot');
        expect(await startP).toEqual({ status: 'active' });
        await rig.ingester.stop();
    });

    it('token oauth: prefijado se normaliza (no duplica el prefijo)', async () => {
        const rig = makeIngester({
            neverSleep: true,
            env: { TWITCH_OAUTH_TOKEN: 'oauth:xyz', TWITCH_NICK: 'bot' },
        });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        expect(handshakeText(rig.nextSocket())).toContain('PASS oauth:xyz\r\n');
        rig.nextSocket().welcome('bot');
        await startP;
        await rig.ingester.stop();
    });

    it('TWITCH_CHAT_ANONYMOUS=0 sin OAuth → unconfigured (nunca crashea)', async () => {
        const rig = makeIngester({ env: { TWITCH_CHAT_ANONYMOUS: '0' } });
        const result = await rig.ingester.start(rig.ctx);
        expect(result.status).toBe('unconfigured');
        expect(result.reason).toMatch(/TWITCH_OAUTH_TOKEN|anonymous/);
        expect(rig.sockets).toHaveLength(0);
        await rig.ingester.stop();
    });

    it('VOD (/videos/<id>) → unavailable, sin dial', async () => {
        const rig = makeIngester({ env: {} });
        rig.ctx = { ...rig.ctx, streamUrl: 'https://www.twitch.tv/videos/999' };
        const result = await rig.ingester.start(rig.ctx);
        expect(result).toEqual({
            status: 'unavailable',
            reason: 'vod_chat_not_on_irc',
        });
        expect(rig.sockets).toHaveLength(0);
        await rig.ingester.stop();
    });

    it('/directory → unavailable unsupported_url', async () => {
        const rig = makeIngester({ env: {} });
        rig.ctx = { ...rig.ctx, streamUrl: 'https://www.twitch.tv/directory' };
        expect((await rig.ingester.start(rig.ctx)).status).toBe('unavailable');
        await rig.ingester.stop();
    });

    it('fallo de conexión → unavailable con reason', async () => {
        const rig = makeIngester({ env: {} });
        rig.connectImpl.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const result = await rig.ingester.start(rig.ctx);
        expect(result.status).toBe('unavailable');
        expect(result.reason).toContain('ECONNREFUSED');
        await rig.ingester.stop();
    });

    it('NOTICE login failed durante el handshake → unavailable auth_failed', async () => {
        const rig = makeIngester({
            neverSleep: true,
            env: { TWITCH_OAUTH_TOKEN: 'malo', TWITCH_NICK: 'bot' },
        });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        rig.nextSocket().pushLine(
            ':tmi.twitch.tv NOTICE * :Login authentication failed',
        );
        const result = await startP;
        expect(result.status).toBe('unavailable');
        expect(result.reason).toContain('auth_failed');
        await rig.ingester.stop();
    });

    it('PING del server → PONG con el mismo token', async () => {
        const rig = makeIngester({ neverSleep: true });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        rig.nextSocket().pushLine('PING :tmi.twitch.tv');
        rig.nextSocket().welcome();
        await startP;
        expect(rig.nextSocket().written).toContain('PONG :tmi.twitch.tv\r\n');
        await rig.ingester.stop();
    });

    it('PRIVMSG → ctx.emit con campos mapeados; dedupe por id; framing por CRLF partido', async () => {
        const rig = makeIngester({ neverSleep: true });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        const s = rig.nextSocket();
        s.welcome();
        await startP;

        // Dos líneas en un chunk + una partida al medio del CRLF.
        s.pushData(
            privmsgLine({ id: 'm1', author: 'Ana', text: 'hola' }) +
                '\r\n' +
                privmsgLine({ id: 'm2', author: 'Bob', text: 'KEKW' }).slice(0, 40),
        );
        s.pushData(privmsgLine({ id: 'm2', author: 'Bob', text: 'KEKW' }).slice(40) + '\r\n');
        // Reentrega del mismo id → dedupe.
        s.pushLine(privmsgLine({ id: 'm2', author: 'Bob', text: 'KEKW' }));

        await vi.waitFor(() => expect(rig.emitted).toHaveLength(2));
        expect(rig.emitted[0]).toMatchObject({
            externalId: 'm1',
            author: 'Ana',
            authorId: '7',
            text: 'hola',
        });
        expect(rig.emitted[1].externalId).toBe('m2');
        await rig.ingester.stop();
    });

    it('char UTF-8 multibyte partido entre chunks → emoji intacto, sin U+FFFD', async () => {
        const rig = makeIngester({ neverSleep: true });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        const s = rig.nextSocket();
        s.welcome();
        await startP;

        const bytes = Buffer.from(
            `${privmsgLine({ id: 'm-emoji', text: 'vamos 🚀🚀 argentina' })}\r\n`,
            'utf8',
        );
        // 🚀 = F0 9F 9A 80 — corte a mitad del primer emoji.
        const cut = bytes.indexOf(0xf0) + 2;
        s.pushData(bytes.subarray(0, cut));
        s.pushData(bytes.subarray(cut));

        await vi.waitFor(() => expect(rig.emitted).toHaveLength(1));
        expect(rig.emitted[0].text).toBe('vamos 🚀🚀 argentina');
        expect(rig.emitted[0].text).not.toContain('�');
        await rig.ingester.stop();
    });

    it('stop() durante la espera del welcome → destruye el socket fresco', async () => {
        const rig = makeIngester({ neverSleep: true });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        // Sin welcome todavía: openSession está en el race cuando cae stop().
        // `session` aún es null — sin el check el socket queda colgado.
        const stopP = rig.ingester.stop();
        const result = await startP;
        await stopP;

        expect(result.status).toBe('unavailable');
        expect(rig.nextSocket().destroyed).toBe(true);
    });

    it('close del socket → reconecta con backoff y re-handshake', async () => {
        const rig = makeIngester({ env: {} });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        const s1 = rig.nextSocket();
        s1.welcome();
        await startP;

        s1.destroy(); // cae la sesión
        await vi.waitFor(() => expect(rig.sleeps).toContain(1_000));
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(2));
        const s2 = rig.nextSocket();
        expect(handshakeText(s2)).toContain('JOIN #canal\r\n');
        s2.welcome();

        // La nueva sesión sigue emitiendo.
        s2.pushLine(privmsgLine({ id: 'post-reconnect', text: 'volvió' }));
        await vi.waitFor(() => expect(rig.emitted).toHaveLength(1));
        await rig.ingester.stop();
    });

    it('stop: destruye el socket, no reintenta, idempotente', async () => {
        const rig = makeIngester({ env: {} });
        const startP = rig.ingester.start(rig.ctx);
        await vi.waitFor(() => expect(rig.sockets).toHaveLength(1));
        rig.nextSocket().welcome();
        await startP;

        await rig.ingester.stop();
        await rig.ingester.stop(); // no lanza
        expect(rig.nextSocket().destroyed).toBe(true);

        // Un close posterior no genera reconexión.
        rig.nextSocket().pushLine(privmsgLine({ id: 'x', text: 'tarde' }));
        await new Promise((r) => setTimeout(r, 20));
        expect(rig.sockets).toHaveLength(1);
        expect(rig.emitted).toHaveLength(0);
    });
});

// ─── Integración con el servicio de ingesta ─────────────────────────────────

describe('twitchChatIngester × chatIngestionService', () => {
    it('startForTransmission resuelve twitch por la URL y persiste mensajes', async () => {
        const store = createMemoryChatStore();
        const sockets: FakeSocket[] = [];
        const factories: Record<StreamSourceKind, ChatIngesterFactory | null> = {
            youtube: null,
            twitch: (deps) =>
                createTwitchChatIngester({
                    ...deps,
                    connectImpl: (async () => {
                        const s = new FakeSocket();
                        sockets.push(s);
                        return s;
                    }) as never,
                }),
            kick: null,
            hls: null,
            upload: null,
            article: null,
        };
        const service = createChatIngestionService({
            store,
            ingesterFactories: factories,
            env: {},
            sleep: async () => {},
            now: () => 1_700_000_000_000,
        });

        const startP = service.startForTransmission({
            tenantId: 'tenant-1',
            transmissionId: 'tx-1',
            streamUrl: 'https://www.twitch.tv/canal',
            startedAt: new Date(1_700_000_000_000),
        });
        await vi.waitFor(() => expect(sockets).toHaveLength(1));
        sockets[0].welcome();
        const res = await startP;
        expect(res).toEqual({ status: 'active', platform: 'twitch' });

        sockets[0].pushLine(
            privmsgLine({ id: 'svc-1', author: 'Ana', userId: 'u1', text: 'gol!' }),
        );
        await vi.waitFor(() => expect(store.messages).toHaveLength(1));
        expect(store.messages[0]).toMatchObject({
            tenantId: 'tenant-1',
            transmissionId: 'tx-1',
            platform: 'twitch',
            externalId: 'svc-1',
            author: 'Ana',
        });
        await service.stopForTransmission('tenant-1', 'tx-1');
    });
});
