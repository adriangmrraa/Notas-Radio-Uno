/**
 * Tests de `youtubeChatIngester` (F1.2) — sin red real.
 *
 *   - `extractYouTubeVideoId`: matriz de URLs de YouTube reales.
 *   - `parseYoutubeWatchPage`: fixtures de HTML con ytcfg/ytInitialData,
 *     consent wall, video privado, página sin chat.
 *   - `mapInnertubeChatPage` / `mapYoutubeDataApiPage`: mapeo a mensajes
 *     normalizados + extracción de continuation/timeout.
 *   - `createYoutubeChatIngester`: fetch mockeado por rutas, `emit` spy en
 *     el ctx — dedupe por external_id entre páginas solapadas, degradación
 *     limpia (`unavailable`, nunca crash) y respeto de `timeoutMs`.
 */
import { describe, expect, it, vi } from 'vitest';

import type {
    ChatIngestContext,
    IncomingChatMessage,
} from '../src/server/services/chatIngestionService';
import {
    activeLiveChatIdFrom,
    createYoutubeChatIngester,
    extractYouTubeVideoId,
    mapInnertubeChatPage,
    mapYoutubeDataApiPage,
    parseYoutubeWatchPage,
} from '../src/server/services/youtubeChatIngester';

// ─── extractYouTubeVideoId ──────────────────────────────────────────────────

describe('extractYouTubeVideoId', () => {
    const ID = 'aBc_12-3xYz';

    it.each([
        [`https://www.youtube.com/watch?v=${ID}`, ID],
        [`https://www.youtube.com/watch?v=${ID}&t=120s`, ID],
        [`https://www.youtube.com/watch?list=PLx&v=${ID}`, ID],
        [`https://youtu.be/${ID}`, ID],
        [`https://youtu.be/${ID}?si=abc`, ID],
        [`https://www.youtube.com/live/${ID}`, ID],
        [`https://www.youtube.com/live/${ID}?feature=share`, ID],
        [`https://www.youtube.com/shorts/${ID}`, ID],
        [`https://www.youtube.com/embed/${ID}`, ID],
        [`https://www.youtube-nocookie.com/embed/${ID}`, ID],
        [`https://www.youtube.com/v/${ID}`, ID],
        [`https://m.youtube.com/watch?v=${ID}`, ID],
        [`https://music.youtube.com/watch?v=${ID}`, ID],
        [`youtube.com/watch?v=${ID}`, ID], // sin scheme
        [`www.youtube.com/watch?v=${ID}`, ID],
        [ID, ID], // id pelado (defensivo)
    ])('%s → %s', (input, expected) => {
        expect(extractYouTubeVideoId(input)).toBe(expected);
    });

    it.each([
        ['https://www.youtube.com/@canaluno', null],
        ['https://www.youtube.com/channel/UCaBc_12-3xYz9', null],
        ['https://www.youtube.com/c/canaluno', null],
        ['https://www.youtube.com/playlist?list=PLxxxxxxxx', null],
        ['https://www.twitch.tv/canal', null],
        ['https://example.com/watch?v=aBc_12-3xYz', null],
        ['https://youtu.be/', null],
        ['https://youtu.be/corto', null],
        ['not a url at all', null],
        ['', null],
        ['https://www.youtube.com/watch?v=menosde11x', null],
    ])('%s → %s', (input, expected) => {
        expect(extractYouTubeVideoId(input)).toBe(expected);
    });
});

// ─── parseYoutubeWatchPage ──────────────────────────────────────────────────

const INIT = { continuation: 'CONT_TOKEN_1', apiKey: 'AIza_TEST_INNERTUBE_KEY' };

function watchPageHtml(opts: {
    withChat?: boolean;
    isLive?: boolean;
    apiKey?: string | null;
    playability?: string;
    videoId?: string | null;
}): string {
    const apiKey = opts.apiKey === undefined ? INIT.apiKey : opts.apiKey;
    const videoId = opts.videoId === undefined ? 'aBc_12-3xYz' : opts.videoId;
    const ytcfg = apiKey
        ? `"INNERTUBE_API_KEY":"${apiKey}","INNERTUBE_CLIENT_NAME":"WEB","INNERTUBE_CLIENT_VERSION":"2.20250101.00.00"`
        : '';
    const player = `var ytInitialPlayerResponse = ${JSON.stringify({
        videoDetails: {
            videoId,
            isLive: opts.isLive ?? true,
            isLiveContent: true,
        },
        playabilityStatus: { status: opts.playability ?? 'OK' },
    })};`;
    const liveChat = opts.withChat
        ? {
              conversationBar: {
                  liveChatRenderer: {
                      continuations: [
                          {
                              timedContinuationData: {
                                  continuation: INIT.continuation,
                                  timeoutMs: 5000,
                              },
                          },
                      ],
                  },
              },
          }
        : {};
    const data = `var ytInitialData = ${JSON.stringify({
        contents: {
            twoColumnWatchNextResults: {
                results: { results: { contents: [] } },
                ...liveChat,
            },
        },
    })};`;
    return `<html><head></head><body><script>${player}</script><script>${data}</script><script>${ytcfg}</script></body></html>`;
}

describe('parseYoutubeWatchPage', () => {
    it('extrae apiKey, clientVersion y continuation inicial', () => {
        const init = parseYoutubeWatchPage(watchPageHtml({ withChat: true }));
        expect(init.status).toBe('ok');
        expect(init.apiKey).toBe(INIT.apiKey);
        expect(init.clientName).toBe('WEB');
        expect(init.clientVersion).toBe('2.20250101.00.00');
        expect(init.continuation).toBe(INIT.continuation);
        expect(init.videoId).toBe('aBc_12-3xYz');
        expect(init.isReplay).toBe(false);
    });

    it('página válida sin liveChatRenderer → no_chat (chat deshabilitado)', () => {
        const init = parseYoutubeWatchPage(watchPageHtml({ withChat: false }));
        expect(init.status).toBe('no_chat');
        expect(init.continuation).toBeNull();
    });

    it('playabilityStatus UNPLAYABLE → unplayable (video privado)', () => {
        const init = parseYoutubeWatchPage(
            watchPageHtml({ playability: 'UNPLAYABLE' }),
        );
        expect(init.status).toBe('unplayable');
    });

    it('LIVE_STREAM_OFFLINE → not_live', () => {
        const init = parseYoutubeWatchPage(
            watchPageHtml({ playability: 'LIVE_STREAM_OFFLINE', isLive: false }),
        );
        expect(init.status).toBe('not_live');
    });

    it('consent/captcha → blocked', () => {
        const html = '<html><body>consent.youtube.com — before you continue</body></html>';
        expect(parseYoutubeWatchPage(html).status).toBe('blocked');
    });

    it('HTML irreconocible → invalid (nunca lanza)', () => {
        expect(parseYoutubeWatchPage('<html></html>').status).toBe('invalid');
        expect(parseYoutubeWatchPage('').status).toBe('invalid');
    });

    it('string JSON con llaves dentro del texto no rompe el extractor', () => {
        const html = `<script>var ytInitialData = {"a":{"s":"brace } en string","liveChatRenderer":{"continuations":[{"timedContinuationData":{"continuation":"TOK","timeoutMs":1000}}]}}};</script>`;
        const init = parseYoutubeWatchPage(html);
        expect(init.continuation).toBe('TOK');
    });
});

// ─── mapInnertubeChatPage ───────────────────────────────────────────────────

function innertubePayload(messages: Array<Record<string, unknown>>, next?: {
    continuation: string;
    timeoutMs: number;
}) {
    return {
        continuationContents: {
            liveChatContinuation: {
                actions: messages.map((m) => ({
                    addChatItemAction: {
                        item: { liveChatTextMessageRenderer: m },
                    },
                })),
                continuations: next
                    ? [
                          {
                              timedContinuationData: {
                                  continuation: next.continuation,
                                  timeoutMs: next.timeoutMs,
                              },
                          },
                      ]
                    : [],
            },
        },
    };
}

function ytMessage(id: string, text: string, author = 'user1', usec = 1_700_000_000_000_000) {
    return {
        id,
        timestampUsec: String(usec),
        authorName: { simpleText: author },
        authorExternalChannelId: `UC_${author}`,
        message: { runs: [{ text }] },
    };
}

describe('mapInnertubeChatPage', () => {
    it('mapea mensajes con author, text y sentAt desde timestampUsec', () => {
        const page = mapInnertubeChatPage(
            innertubePayload(
                [ytMessage('msg1', 'hola chat', 'ana', 1_700_000_000_000_000)],
                { continuation: 'NEXT', timeoutMs: 3200 },
            ),
        );
        expect(page.messages).toEqual([
            {
                externalId: 'msg1',
                author: 'ana',
                authorId: 'UC_ana',
                text: 'hola chat',
                sentAt: new Date(1_700_000_000_000),
            },
        ]);
        expect(page.continuation).toBe('NEXT');
        expect(page.timeoutMs).toBe(3200);
        expect(page.ended).toBe(false);
    });

    it('junta runs de texto + emoji en un solo mensaje', () => {
        const page = mapInnertubeChatPage(
            innertubePayload([
                ytMessage('m1', 'genial ', 'bob'),
                {
                    id: 'm2',
                    timestampUsec: '1700000000100000',
                    authorName: { simpleText: 'bob' },
                    message: {
                        runs: [
                            { text: 'vamos ' },
                            {
                                emoji: {
                                    image: {
                                        accessibility: {
                                            accessibilityData: { label: ':fire:' },
                                        },
                                    },
                                },
                            },
                        ],
                    },
                },
            ]),
        );
        expect(page.messages[1].text).toBe('vamos :fire:');
    });

    it('dedupe dentro de la página + saltea items no-texto', () => {
        const page = mapInnertubeChatPage(
            innertubePayload(
                [
                    ytMessage('dup', 'uno'),
                    ytMessage('dup', 'uno'),
                    { id: 'ban', timestampUsec: '1', message: { runs: [] } },
                ],
                { continuation: 'C', timeoutMs: 100 },
            ),
        );
        expect(page.messages.map((m) => m.externalId)).toEqual(['dup']);
    });

    it('sin continuations → ended', () => {
        const page = mapInnertubeChatPage(innertubePayload([ytMessage('x', 'fin')]));
        expect(page.ended).toBe(true);
        expect(page.continuation).toBeNull();
    });

    it('página vacía sin actions → 0 mensajes, no rompe', () => {
        const page = mapInnertubeChatPage({
            continuationContents: { liveChatContinuation: { continuations: [] } },
        });
        expect(page.messages).toEqual([]);
        expect(page.ended).toBe(true);
    });

    it('replay: desenvuelve replayChatItemAction.actions[] (get_live_chat_replay)', () => {
        const page = mapInnertubeChatPage({
            continuationContents: {
                liveChatReplayContinuationData: {
                    actions: [
                        {
                            replayChatItemAction: {
                                actions: [
                                    {
                                        addChatItemAction: {
                                            item: {
                                                liveChatTextMessageRenderer:
                                                    ytMessage('r1', 'replay msg', 'ana'),
                                            },
                                        },
                                    },
                                    {
                                        addChatItemAction: {
                                            item: {
                                                liveChatTextMessageRenderer:
                                                    ytMessage('r2', 'otro replay', 'bob'),
                                            },
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                    continuations: [
                        {
                            liveChatReplayContinuationData: {
                                continuation: 'RC2',
                                timeUntilLastMessageMsec: 2000,
                            },
                        },
                    ],
                },
            },
        });
        expect(page.messages.map((m) => m.externalId)).toEqual(['r1', 'r2']);
        expect(page.ended).toBe(false);
    });
});

// ─── mapYoutubeDataApiPage / activeLiveChatIdFrom ───────────────────────────

describe('Data API v3 mappers', () => {
    it('activeLiveChatIdFrom extrae el id del live chat', () => {
        expect(
            activeLiveChatIdFrom({
                items: [
                    {
                        liveStreamingDetails: { activeLiveChatId: 'CHAT_ID_1' },
                    },
                ],
            }),
        ).toBe('CHAT_ID_1');
        expect(activeLiveChatIdFrom({ items: [] })).toBeNull();
        expect(activeLiveChatIdFrom({ items: [{ liveStreamingDetails: {} }] })).toBeNull();
    });

    it('mapYoutubeDataApiPage mapea items y respeta pollingIntervalMillis', () => {
        const page = mapYoutubeDataApiPage({
            pollingIntervalMillis: 8000,
            nextPageToken: 'TOKEN2',
            items: [
                {
                    id: 'LCC.abc',
                    snippet: {
                        displayMessage: 'primer mensaje',
                        publishedAt: '2026-11-21T20:00:00.000Z',
                    },
                    authorDetails: {
                        displayName: 'María',
                        channelId: 'UC_maria',
                    },
                },
                {
                    id: 'LCC.abc', // duplicado defensivo
                    snippet: { displayMessage: 'dup' },
                },
            ],
        });
        expect(page.messages).toEqual([
            {
                externalId: 'LCC.abc',
                author: 'María',
                authorId: 'UC_maria',
                text: 'primer mensaje',
                sentAt: new Date('2026-11-21T20:00:00.000Z'),
            },
        ]);
        expect(page.nextPageToken).toBe('TOKEN2');
        expect(page.pollingIntervalMillis).toBe(8000);
    });
});

// ─── Ingester end-to-end (fetch mockeado) ───────────────────────────────────

const VIDEO_URL = 'https://www.youtube.com/watch?v=aBc_12-3xYz';

interface FakeRoutes {
    watch?: { status: number; body: string };
    livechat?: Array<{ status: number; body: unknown }>;
}

interface FakeCall {
    url: string;
    init?: { method?: string; headers?: Record<string, string>; body?: string };
}

function fakeFetch(routes: FakeRoutes, calls: FakeCall[]) {
    let livechatCalls = 0;
    return async (url: string, init?: FakeCall['init']) => {
        calls.push({ url, init });
        if (url.includes('/youtubei/')) {
            const page = routes.livechat?.[livechatCalls] ?? { status: 200, body: {} };
            livechatCalls += 1;
            return {
                ok: page.status >= 200 && page.status < 300,
                status: page.status,
                json: async () => page.body,
                text: async () => JSON.stringify(page.body),
            };
        }
        const watch = routes.watch ?? { status: 200, body: '' };
        return {
            ok: watch.status >= 200 && watch.status < 300,
            status: watch.status,
            text: async () => watch.body,
            json: async () => JSON.parse(watch.body),
        };
    };
}

function makeIngester(routes: FakeRoutes, opts: { env?: NodeJS.ProcessEnv } = {}) {
    const calls: FakeCall[] = [];
    const emitted: IncomingChatMessage[] = [];
    const sleeps: number[] = [];
    const emit = vi.fn(async (msg: IncomingChatMessage) => {
        emitted.push(msg);
    });
    const ingester = createYoutubeChatIngester({
        fetchImpl: fakeFetch(routes, calls),
        env: opts.env ?? {},
        sleep: async (ms) => {
            sleeps.push(ms);
        },
    });
    const ctx: ChatIngestContext = {
        tenantId: 't1',
        transmissionId: 'tx1',
        streamUrl: VIDEO_URL,
        emit,
    };
    return { ingester, calls, emitted, sleeps, ctx };
}

async function waitFor(cond: () => boolean, tries = 400): Promise<void> {
    // 400 × 5ms = 2s de presupuesto: el poll loop es async y bajo la carga
    // del suite completo (60 archivos en paralelo) 250ms llegó a expirar.
    for (let i = 0; i < tries && !cond(); i++) {
        await new Promise((r) => setTimeout(r, 5));
    }
    expect(cond()).toBe(true);
}

describe('youtubeChatIngester (fetch mockeado)', () => {
    it('innertube: watch page → poll loop → emite mensajes con dedupe entre páginas', async () => {
        const routes: FakeRoutes = {
            watch: { status: 200, body: watchPageHtml({ withChat: true }) },
            livechat: [
                {
                    status: 200,
                    body: innertubePayload(
                        [ytMessage('A', 'hola', 'ana'), ytMessage('B', 'gol!', 'bob')],
                        { continuation: 'C2', timeoutMs: 2500 },
                    ),
                },
                {
                    status: 200,
                    body: innertubePayload(
                        // 'B' se repite (overlap de páginas) → no se re-emite.
                        [ytMessage('B', 'gol!', 'bob'), ytMessage('C', 'nuevo', 'caro')],
                        { continuation: 'C3', timeoutMs: 2500 },
                    ),
                },
                {
                    status: 200,
                    body: innertubePayload([ytMessage('D', 'fin')]), // sin continuation → ended
                },
            ],
        };
        const { ingester, emitted, sleeps, ctx } = makeIngester(routes);

        const result = await ingester.start(ctx);
        expect(result).toEqual({ status: 'active' });

        await waitFor(() => emitted.length === 4);
        await ingester.stop();

        // Página 1: A+B. Página 2: sólo C (B dedupeado). Página 3: D.
        expect(emitted.map((m) => m.externalId)).toEqual(['A', 'B', 'C', 'D']);
        // timeoutMs del servidor (2500) se respetó en el sleep del loop.
        expect(sleeps).toContain(2500);
    });

    it('watch page sin chat → unavailable, pipeline intacto (sin poll, sin crash)', async () => {
        const routes: FakeRoutes = {
            watch: { status: 200, body: watchPageHtml({ withChat: false }) },
        };
        const { ingester, calls, emitted, ctx } = makeIngester(routes);

        const result = await ingester.start(ctx);
        expect(result.status).toBe('unavailable');
        expect(emitted).toEqual([]);
        // Sólo la watch page — nunca llegó a pollear.
        expect(calls.filter((c) => c.url.includes('/youtubei/'))).toEqual([]);
        await ingester.stop();
    });

    it('watch page 403 (IP bloqueada) sin apiKey → unavailable, sin crash', async () => {
        const routes: FakeRoutes = {
            watch: { status: 403, body: '<html>Forbidden</html>' },
        };
        const { ingester, emitted, ctx } = makeIngester(routes);

        const result = await ingester.start(ctx);
        expect(result.status).toBe('unavailable');
        expect(emitted).toEqual([]);
        await ingester.stop();
    });

    it('video privado (UNPLAYABLE) → unavailable', async () => {
        const routes: FakeRoutes = {
            watch: {
                status: 200,
                body: watchPageHtml({ playability: 'UNPLAYABLE' }),
            },
        };
        const { ingester, ctx } = makeIngester(routes);
        expect((await ingester.start(ctx)).status).toBe('unavailable');
        await ingester.stop();
    });

    it('fallback Data API: innertube bloqueado + YOUTUBE_API_KEY → poll por liveChatMessages', async () => {
        const googleCalls: string[] = [];
        const fetchImpl = async (url: string) => {
            if (url.includes('googleapis.com/youtube/v3/videos')) {
                googleCalls.push('videos');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        items: [
                            {
                                liveStreamingDetails: {
                                    activeLiveChatId: 'CHAT123',
                                },
                            },
                        ],
                    }),
                    text: async () => '{}',
                };
            }
            if (url.includes('googleapis.com/youtube/v3/liveChatMessages')) {
                googleCalls.push('liveChatMessages');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        pollingIntervalMillis: 4000,
                        nextPageToken: null,
                        items: [
                            {
                                id: 'LCC.1',
                                snippet: {
                                    displayMessage: 'api msg',
                                    publishedAt: '2026-11-21T20:00:00Z',
                                },
                                authorDetails: {
                                    displayName: 'Api User',
                                    channelId: 'UC_api',
                                },
                            },
                        ],
                    }),
                    text: async () => '{}',
                };
            }
            // watch page → bloqueada
            return {
                ok: false,
                status: 429,
                text: async () => 'rate limited',
                json: async () => ({}),
            };
        };

        const emitted: IncomingChatMessage[] = [];
        const ingester = createYoutubeChatIngester({
            fetchImpl,
            env: { YOUTUBE_API_KEY: 'TEST_API_KEY' },
            sleep: async () => {},
        });
        const ctx: ChatIngestContext = {
            tenantId: 't1',
            transmissionId: 'tx1',
            streamUrl: VIDEO_URL,
            emit: async (m) => {
                emitted.push(m);
            },
        };

        const result = await ingester.start(ctx);
        expect(result.status).toBe('active');
        await waitFor(() => emitted.length === 1);
        await ingester.stop();

        expect(googleCalls).toEqual(['videos', 'liveChatMessages']);
        expect(emitted[0].externalId).toBe('LCC.1');
        expect(emitted[0].author).toBe('Api User');
    });

    it('stop() durante el sleep interrumpe el poll sin colgar el apagado', async () => {
        const routes: FakeRoutes = {
            watch: { status: 200, body: watchPageHtml({ withChat: true }) },
            livechat: [
                {
                    status: 200,
                    body: innertubePayload([ytMessage('A', 'hola')], {
                        continuation: 'C2',
                        timeoutMs: 30_000,
                    }),
                },
            ],
        };
        const { ingester, emitted, ctx } = makeIngester(routes);
        expect((await ingester.start(ctx)).status).toBe('active');
        await waitFor(() => emitted.length === 1);

        // El loop está durmiendo 30s — stop debe resolver rápido.
        const started = Date.now();
        await ingester.stop();
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('start() con URL de canal (sin video id) igual intenta la watch page', async () => {
        const routes: FakeRoutes = {
            watch: { status: 200, body: watchPageHtml({ withChat: true }) },
            livechat: [
                {
                    status: 200,
                    body: innertubePayload([ytMessage('Z', 'ok')]),
                },
            ],
        };
        const { ingester, calls, ctx } = makeIngester(routes);
        const result = await ingester.start({
            ...ctx,
            streamUrl: 'https://www.youtube.com/@canaluno',
        });
        expect(result.status).toBe('active');
        expect(calls[0].url).toBe('https://www.youtube.com/@canaluno');
        await ingester.stop();
    });
});
