/**
 * Tests del camino de fetch del scraper (`scrapeElComercialArticle`):
 *
 *   - SSRF: la URL inicial y CADA redirect pasan por `assertPublicHttpUrl`
 *     — `lookup` + `axiosGet` stubbed, sin red ni DNS real.
 *   - Redirects manuales (`maxRedirects: 0`, `validateStatus < 400`): un
 *     301 a IP interna rechaza aunque la URL original sea pública.
 *   - Body acotado (`maxContentLength`/`maxBodyLength` ~4MB) y
 *     `responseType: 'text'` — se verifican sobre el config capturado.
 *   - Happy path: HTML con meta tags extrae title/description/image.
 *
 * GEMINI_API_KEY no está seteado en el entorno de tests → el flujo va por
 * el fallback de metadatos (og:*, h1) sin llamar al modelo.
 */
import { describe, expect, it } from 'vitest';

import { AppError } from '../src/server/lib/errors';
import type { DnsLookupFn } from '../src/server/lib/publicUrl';
import { scrapeElComercialArticle } from '../src/server/services/scraperService';

type AxiosCfg = Record<string, unknown>;
interface FakeHttpResult {
    status: number;
    headers: Record<string, unknown>;
    data: string;
}

const PUBLIC_IP = '93.184.216.34';
const publicLookup: DnsLookupFn = async () => [
    { address: PUBLIC_IP, family: 4 },
];

const html = (body: string) =>
    `<!doctype html><html><head></head><body>${body}</body></html>`;

const ARTICLE_HTML = html(`
  <head>
    <meta property="og:title" content="La nota de prueba">
    <meta property="og:description" content="Bajada de la nota de prueba con contenido suficiente para el fallback.">
    <meta property="og:image" content="https://img.example.com/x.jpg">
  </head>
  <body><article><p>Cuerpo de la nota con texto de prueba suficientemente largo.</p></article></body>
`);

function makeAxios(steps: Array<{ url: string } & FakeHttpResult>) {
    const calls: Array<{ url: string; cfg: AxiosCfg }> = [];
    const queue = [...steps];
    const axiosGet = async (url: string, cfg?: AxiosCfg): Promise<FakeHttpResult> => {
        calls.push({ url, cfg: cfg ?? {} });
        const step = queue.shift();
        if (!step) throw new Error(`axiosGet extra call: ${url}`);
        return { status: step.status, headers: step.headers, data: step.data };
    };
    return { axiosGet, calls };
}

describe('scraperService — fetchArticleHtml (anti-SSRF)', () => {
    it('rechaza literal privado sin llamar a axios', async () => {
        const { axiosGet, calls } = makeAxios([]);
        await expect(
            scrapeElComercialArticle('http://169.254.169.254/latest/', undefined, {
                lookup: publicLookup,
                axiosGet,
            }),
        ).rejects.toBeInstanceOf(AppError);
        expect(calls).toHaveLength(0);
    });

    it('rechaza host que resuelve a IP privada', async () => {
        const { axiosGet, calls } = makeAxios([]);
        const privateLookup: DnsLookupFn = async () => [
            { address: '10.0.0.9', family: 4 },
        ];
        await expect(
            scrapeElComercialArticle('http://portal.example.com/nota', undefined, {
                lookup: privateLookup,
                axiosGet,
            }),
        ).rejects.toBeInstanceOf(AppError);
        expect(calls).toHaveLength(0);
    });

    it('redirect 301 a IP interna rechaza el hop (la URL original era pública)', async () => {
        const { axiosGet, calls } = makeAxios([
            {
                url: 'https://portal.example.com/nota',
                status: 301,
                headers: { location: 'http://169.254.169.254/latest/meta-data' },
                data: '',
            },
        ]);
        await expect(
            scrapeElComercialArticle('https://portal.example.com/nota', undefined, {
                lookup: publicLookup,
                axiosGet,
            }),
        ).rejects.toBeInstanceOf(AppError);
        // Hizo el primer fetch pero no el segundo (rechazado por assert).
        expect(calls).toHaveLength(1);
    });

    it('config de axios endurecido: maxRedirects 0, body acotado, responseType text', async () => {
        const { axiosGet, calls } = makeAxios([
            {
                url: 'https://portal.example.com/nota',
                status: 200,
                headers: {},
                data: ARTICLE_HTML,
            },
        ]);
        const article = await scrapeElComercialArticle(
            'https://portal.example.com/nota',
            undefined,
            { lookup: publicLookup, axiosGet },
        );
        const cfg = calls[0].cfg;
        expect(cfg.maxRedirects).toBe(0);
        expect(cfg.responseType).toBe('text');
        expect(cfg.maxContentLength).toBe(4 * 1024 * 1024);
        expect(cfg.maxBodyLength).toBe(4 * 1024 * 1024);
        expect(article.title).toBe('La nota de prueba');
        expect(article.imageUrl).toBe('https://img.example.com/x.jpg');
        expect(article.content.length).toBeGreaterThan(0);
    });

    it('redirect público → público sigue la cadena y devuelve el HTML final', async () => {
        const { axiosGet, calls } = makeAxios([
            {
                url: 'https://portal.example.com/old',
                status: 302,
                headers: { location: '/nota/nueva' },
                data: '',
            },
            {
                url: 'https://portal.example.com/nota/nueva',
                status: 200,
                headers: {},
                data: ARTICLE_HTML,
            },
        ]);
        const article = await scrapeElComercialArticle(
            'https://portal.example.com/old',
            undefined,
            { lookup: publicLookup, axiosGet },
        );
        expect(calls.map((c) => c.url)).toEqual([
            'https://portal.example.com/old',
            'https://portal.example.com/nota/nueva',
        ]);
        expect(article.title).toBe('La nota de prueba');
    });
});
