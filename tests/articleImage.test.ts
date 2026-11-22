/**
 * Tests del slice F2.3: `articleImageService` — etapa de imagen unificada
 * del pipeline nuevo (asset preferido → búsqueda web → IA → placeholder
 * honesto).
 *
 * Deterministas, mismo estilo que imageModels/noteFactory: deps fake
 * (`searchWebImage`, `downloadImage`, `generateImage`, `renderPlaceholder`)
 * que capturan args y devuelven valores sintéticos — NUNCA red, DNS, canvas
 * ni providers reales. `outputDir` es un tmpdir por test.
 *
 * Cubre el brief:
 *   - cadena de fallback completa con deps fake (web falla → IA →
 *     placeholder) y `source` explícito SIEMPRE ('placeholder' se declara,
 *     nunca silencioso).
 *   - asset preferido gana cuando tiene imagen usable; sin imagen usable
 *     o ajeno cae a la siguiente etapa.
 *   - `candidateImageUrls` del caller se intentan antes que la búsqueda.
 *   - SSRF: URL privada rechazada por `assertPublicHttpUrl` (el downloader
 *     real corre con axiosGet/dnsLookup fake — axiosGet nunca se llama) y
 *     redirect a host privado también.
 *   - el archivo resuelto queda persistido en outputDir con los bytes.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    buildNoteImagePrompt,
    downloadPublicImage,
    resolveNoteImage,
    type ImageAxiosGetFn,
    type ResolveNoteImageDeps,
} from '../src/server/services/articleImageService';
import type { GenerateImageResult } from '../src/server/services/imageModelService';
import type { ImageStageAttempt } from '../src/server/services/articleImageService';

const T_A = 'tenant-a';
const NOW = new Date('2026-03-05T12:00:00Z');
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);
const GIF_BYTES = Buffer.from('GIF89a' + '\x00'.repeat(6), 'binary');
const WEBP_BYTES = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x10, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.from([1, 2, 3]),
]);
const HTML_BYTES = Buffer.from('<html><body>no soy imagen</body></html>');

const INPUT = {
    tenantId: T_A,
    title: 'El INDEC informó la inflación de febrero',
    content:
        'El índice de precios al consumidor subió en febrero según el organismo estadístico nacional.',
};

let outputDir: string;
let seq: number;

beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'f23-img-'));
    seq = 0;
});

afterEach(() => {
    fs.rmSync(outputDir, { recursive: true, force: true });
});

// ─── Fixtures de deps ────────────────────────────────────────────────────────

function makeDeps(over: Partial<ResolveNoteImageDeps> = {}) {
    const calls = {
        search: [] as Array<{ title: string }>,
        download: [] as string[],
        generate: [] as Array<{ tenantId: string; prompt: string }>,
    };
    const deps: ResolveNoteImageDeps = {
        store: { getAssetImage: async () => null },
        searchWebImage: async (q) => {
            calls.search.push({ title: q.title });
            return null;
        },
        downloadImage: async (url) => {
            calls.download.push(url);
            return JPEG_BYTES;
        },
        generateImage: async (input) => {
            calls.generate.push(input);
            const p = path.join(outputDir, `ai_${++seq}.png`);
            fs.writeFileSync(p, PNG_BYTES);
            const result: GenerateImageResult = {
                path: p,
                model: 'gemini',
                attempts: [{ model: 'gemini', ok: true }],
                generatedAt: NOW,
            };
            return result;
        },
        renderPlaceholder: async () => JPEG_BYTES,
        outputDir,
        newId: () => `id-${++seq}`,
        now: () => NOW,
        ...over,
    };
    return { deps, calls };
}

const stage = (a: ImageStageAttempt) => `${a.stage}:${a.ok ? 'ok' : 'fail'}`;

// ─── buildNoteImagePrompt (pura) ─────────────────────────────────────────────

describe('buildNoteImagePrompt', () => {
    it('lleva el tema de la nota, contexto recortado y las restricciones del fondo', () => {
        const prompt = buildNoteImagePrompt(INPUT);
        expect(prompt).toContain('Fotografía periodística');
        expect(prompt).toContain(`Tema de la noticia: "${INPUT.title}"`);
        expect(prompt).toContain(INPUT.content);
        expect(prompt).toContain('NO debe contener texto');
        expect(prompt).toContain('Formato cuadrado 1:1');
    });

    it('sin contenido usable el prompt igual lleva título + restricciones', () => {
        const prompt = buildNoteImagePrompt({ title: 'Título', content: '   ' });
        expect(prompt).toContain('"Título"');
        expect(prompt).not.toContain('Contexto de la noticia');
    });
});

// ─── resolveNoteImage — cadena de fallback ───────────────────────────────────

describe('resolveNoteImage', () => {
    it('asset preferido con imagen usable gana: source=asset y no busca ni genera', async () => {
        const assetFile = path.join(outputDir, 'foto-real.jpg');
        fs.writeFileSync(assetFile, JPEG_BYTES);
        const assetId = '00000000-0000-4000-8000-0000000000a1';
        const { deps, calls } = makeDeps({
            store: {
                getAssetImage: async (tenantId, id) =>
                    tenantId === T_A && id === assetId
                        ? { id, kind: 'image', payload: { imagePath: assetFile } }
                        : null,
            },
        });

        const r = await resolveNoteImage(
            { ...INPUT, preferredAssetId: assetId },
            deps,
        );

        expect(r.source).toBe('asset');
        expect(r.path).toBe(assetFile);
        expect(r.assetId).toBe(assetId);
        expect(r.attempts.map(stage)).toEqual(['asset:ok']);
        // Ganó la cadena: ni búsqueda ni IA corrieron.
        expect(calls.search).toHaveLength(0);
        expect(calls.download).toHaveLength(0);
        expect(calls.generate).toHaveLength(0);
    });

    it('asset sin path de imagen usable cae a la siguiente etapa (web)', async () => {
        const assetId = '00000000-0000-4000-8000-0000000000a2';
        const { deps } = makeDeps({
            store: {
                getAssetImage: async () => ({
                    id: assetId,
                    kind: 'clip',
                    payload: { videoPath: 'clips/x.mp4' },
                }),
            },
            searchWebImage: async () => 'https://media.example/foto.jpg',
        });

        const r = await resolveNoteImage(
            { ...INPUT, preferredAssetId: assetId },
            deps,
        );

        expect(r.source).toBe('web');
        expect(r.attempts.map(stage)).toEqual(['asset:fail', 'web:ok']);
    });

    it('asset con key genérica `path` no resuelve como imagen (aunque exista)', async () => {
        // Un kind futuro podría usar `path` para un video: ya no se lee.
        const notAnImage = path.join(outputDir, 'media.mp4');
        fs.writeFileSync(notAnImage, HTML_BYTES);
        const assetId = '00000000-0000-4000-8000-0000000000a3';
        const { deps } = makeDeps({
            store: {
                getAssetImage: async () => ({
                    id: assetId,
                    kind: 'clip',
                    payload: { path: notAnImage },
                }),
            },
            searchWebImage: async () => 'https://media.example/foto.jpg',
        });

        const r = await resolveNoteImage(
            { ...INPUT, preferredAssetId: assetId },
            deps,
        );

        expect(r.source).toBe('web');
        expect(r.path).not.toBe(notAnImage);
        expect(r.attempts.map(stage)).toEqual(['asset:fail', 'web:ok']);
    });

    it('asset cuyo imagePath apunta a bytes no-imagen o a un dir → cae a web', async () => {
        const txtFile = path.join(outputDir, 'nota.jpg'); // ext .jpg, bytes HTML
        fs.writeFileSync(txtFile, HTML_BYTES);
        const dirPath = path.join(outputDir, 'un-dir.jpg');
        fs.mkdirSync(dirPath);
        const assetId = '00000000-0000-4000-8000-0000000000a4';
        const { deps } = makeDeps({
            store: {
                getAssetImage: async () => ({
                    id: assetId,
                    kind: 'image',
                    payload: { imagePath: txtFile, flyerPath: dirPath },
                }),
            },
            searchWebImage: async () => 'https://media.example/foto.jpg',
        });

        const r = await resolveNoteImage(
            { ...INPUT, preferredAssetId: assetId },
            deps,
        );

        expect(r.source).toBe('web');
        expect(r.attempts.map(stage)).toEqual(['asset:fail', 'web:ok']);
    });

    it('candidateImageUrls del caller se intentan antes que la búsqueda fresca', async () => {
        const { deps, calls } = makeDeps({
            downloadImage: async (url) => {
                calls.download.push(url);
                if (url.includes('rota')) throw new Error('404');
                return JPEG_BYTES;
            },
        });

        const r = await resolveNoteImage(
            {
                ...INPUT,
                candidateImageUrls: [
                    'https://media.example/rota.jpg',
                    'https://media.example/buena.jpg',
                ],
            },
            deps,
        );

        expect(r.source).toBe('web');
        expect(r.sourceUrl).toBe('https://media.example/buena.jpg');
        expect(calls.download).toEqual([
            'https://media.example/rota.jpg',
            'https://media.example/buena.jpg',
        ]);
        // La búsqueda fresca no corrió: una candidata del caller resolvió.
        expect(calls.search).toHaveLength(0);
        expect(r.attempts.map(stage)).toEqual(['web:fail', 'web:ok']);
    });

    it('candidatas del caller todas rotas → búsqueda fresca aporta otra', async () => {
        const { deps, calls } = makeDeps({
            downloadImage: async (url) => {
                calls.download.push(url);
                if (url.includes('caller')) throw new Error('timeout');
                return JPEG_BYTES;
            },
            searchWebImage: async (q) => {
                calls.search.push({ title: q.title });
                return 'https://media.example/buscada.jpg';
            },
        });

        const r = await resolveNoteImage(
            { ...INPUT, candidateImageUrls: ['https://x.example/caller.jpg'] },
            deps,
        );

        expect(r.source).toBe('web');
        expect(r.sourceUrl).toBe('https://media.example/buscada.jpg');
        expect(calls.search).toHaveLength(1);
    });

    it('candidateImageUrls se acotan a 5: las sobrantes no se intentan', async () => {
        const { deps, calls } = makeDeps({
            downloadImage: async (url) => {
                calls.download.push(url);
                if (url.includes('buscada')) return JPEG_BYTES;
                throw new Error('timeout');
            },
            searchWebImage: async () => 'https://media.example/buscada.jpg',
        });

        const r = await resolveNoteImage(
            {
                ...INPUT,
                candidateImageUrls: [
                    'https://x.example/c1.jpg',
                    'https://x.example/c2.jpg',
                    'https://x.example/c3.jpg',
                    'https://x.example/c4.jpg',
                    'https://x.example/c5.jpg',
                    // Éstas NUNCA se intentan — el techo es 5.
                    'https://x.example/c6.jpg',
                    'https://x.example/c7.jpg',
                ],
            },
            deps,
        );

        // 5 candidatas del caller + la de la búsqueda fresca = 6 intentos.
        expect(calls.download).toEqual([
            'https://x.example/c1.jpg',
            'https://x.example/c2.jpg',
            'https://x.example/c3.jpg',
            'https://x.example/c4.jpg',
            'https://x.example/c5.jpg',
            'https://media.example/buscada.jpg',
        ]);
        expect(r.source).toBe('web');
        expect(r.sourceUrl).toBe('https://media.example/buscada.jpg');
    });

    it('un 200 con bytes que no son imagen rechaza la candidata y sigue a IA', async () => {
        const { deps, calls } = makeDeps({
            searchWebImage: async () => 'https://media.example/foto.jpg',
            downloadImage: async () => HTML_BYTES,
        });

        const r = await resolveNoteImage(INPUT, deps);

        expect(r.source).toBe('ai');
        expect(calls.generate).toHaveLength(1);
        // El guard de magic bytes corrió antes del write: ningún noteimg_
        // quedó en disco (ai_1.png la escribe el fake de generateImage).
        expect(
            fs.readdirSync(outputDir).filter((f) => f.startsWith('noteimg_')),
        ).toHaveLength(0);
        expect(r.attempts[0].detail).toContain('no son una imagen');
    });

    it('web falla → IA genera: source=ai con el modelo registrado', async () => {
        const { deps, calls } = makeDeps({
            searchWebImage: async () => 'https://media.example/foto.jpg',
            downloadImage: async () => {
                throw new Error('fetch exploded');
            },
        });

        const r = await resolveNoteImage(INPUT, deps);

        expect(r.source).toBe('ai');
        expect(r.model).toBe('gemini');
        expect(r.publicPath).toBe(`/output/${path.basename(r.path)}`);
        expect(calls.generate).toHaveLength(1);
        expect(calls.generate[0].tenantId).toBe(T_A);
        expect(calls.generate[0].prompt).toContain(INPUT.title);
        expect(r.attempts.map(stage)).toEqual(['web:fail', 'ai:ok']);
    });

    it('todo falla → placeholder honesto: source=placeholder explícito', async () => {
        const { deps } = makeDeps({
            searchWebImage: async () => null, // búsqueda vacía
            generateImage: async () => {
                throw new Error('no_provider_configured');
            },
        });

        const r = await resolveNoteImage(INPUT, deps);

        expect(r.source).toBe('placeholder');
        // El archivo placeholder existe y son los bytes del render fake.
        expect(fs.readFileSync(r.path)).toEqual(JPEG_BYTES);
        expect(r.attempts.map(stage)).toEqual([
            'web:fail',
            'ai:fail',
            'placeholder:ok',
        ]);
    });

    it('los bytes descargados de la web se persisten en outputDir', async () => {
        const { deps } = makeDeps({
            searchWebImage: async () => 'https://media.example/foto.png',
            downloadImage: async () => PNG_BYTES,
        });

        const r = await resolveNoteImage(INPUT, deps);

        expect(r.source).toBe('web');
        expect(r.path).toBe(path.join(outputDir, 'noteimg_id-1.png')); // ext por magic bytes
        expect(fs.readFileSync(r.path)).toEqual(PNG_BYTES);
        expect(r.resolvedAt).toBe(NOW);
    });

    it('webp y gif se persisten con su extensión real (magic bytes)', async () => {
        const { deps, calls } = makeDeps({
            downloadImage: async (url) => {
                calls.download.push(url);
                return url.includes('.webp') ? WEBP_BYTES : GIF_BYTES;
            },
        });

        const gif = await resolveNoteImage(
            { ...INPUT, candidateImageUrls: ['https://x.example/anim.gif'] },
            deps,
        );
        expect(gif.source).toBe('web');
        expect(gif.path).toBe(path.join(outputDir, 'noteimg_id-1.gif'));
        expect(fs.readFileSync(gif.path)).toEqual(GIF_BYTES);

        const webp = await resolveNoteImage(
            { ...INPUT, candidateImageUrls: ['https://x.example/foto.webp'] },
            deps,
        );
        expect(webp.source).toBe('web');
        expect(webp.path).toBe(path.join(outputDir, 'noteimg_id-2.webp'));
        expect(fs.readFileSync(webp.path)).toEqual(WEBP_BYTES);
    });
});

// ─── SSRF — el downloader real con axiosGet/dnsLookup fake ──────────────────

describe('resolveNoteImage — anti-SSRF', () => {
    it('URL con IP literal no pública se rechaza sin llamar axiosGet', async () => {
        const axiosCalls: string[] = [];
        const axiosGet: ImageAxiosGetFn = async (url) => {
            axiosCalls.push(url);
            return { status: 200, headers: {}, data: JPEG_BYTES };
        };
        const { deps, calls } = makeDeps({
            searchWebImage: async () => 'http://169.254.169.254/latest/meta.jpg',
            axiosGet,
        });
        // downloadImage no se pisa: corre `downloadPublicImage` real.
        delete deps.downloadImage;

        const r = await resolveNoteImage(INPUT, deps);

        // La URL privada fue rechazada por assertPublicHttpUrl — nunca se
        // fetcheó — y la cadena siguió a IA.
        expect(axiosCalls).toHaveLength(0);
        expect(r.source).toBe('ai');
        expect(calls.generate).toHaveLength(1);
        const webFails = r.attempts.filter((a) => a.stage === 'web' && !a.ok);
        expect(webFails.length).toBeGreaterThan(0);
    });

    it('hostname que resuelve a RFC1918 se rechaza (dnsLookup fake)', async () => {
        const axiosCalls: string[] = [];
        const axiosGet: ImageAxiosGetFn = async (url) => {
            axiosCalls.push(url);
            return { status: 200, headers: {}, data: JPEG_BYTES };
        };
        const { deps, calls } = makeDeps({
            searchWebImage: async () => 'https://foto.intranet.local/img.jpg',
            axiosGet,
            dnsLookup: async () => [{ address: '10.0.0.5', family: 4 }],
        });
        delete deps.downloadImage;

        const r = await resolveNoteImage(INPUT, deps);

        expect(axiosCalls).toHaveLength(0);
        expect(r.source).toBe('ai');
        expect(calls.generate).toHaveLength(1);
    });

    it('redirect a host privado se re-valida y se rechaza', async () => {
        const axiosGet: ImageAxiosGetFn = async (url) => {
            if (url.includes('media.example')) {
                return {
                    status: 302,
                    headers: { location: 'http://127.0.0.1/internal/x.jpg' },
                    data: new ArrayBuffer(0),
                };
            }
            return { status: 200, headers: {}, data: JPEG_BYTES };
        };
        const { deps, calls } = makeDeps({
            searchWebImage: async () => 'https://media.example/foto.jpg',
            axiosGet,
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        });
        delete deps.downloadImage;

        const r = await resolveNoteImage(INPUT, deps);

        // El 302 público→privado no se siguió: la etapa web falló y ganó IA.
        expect(r.source).toBe('ai');
        expect(calls.generate).toHaveLength(1);
    });
});

// ─── downloadPublicImage — camino feliz con fake ─────────────────────────────

describe('downloadPublicImage', () => {
    it('descarga 200 y devuelve los bytes (redirect público seguido)', async () => {
        const seen: string[] = [];
        const axiosGet: ImageAxiosGetFn = async (url) => {
            seen.push(url);
            if (seen.length === 1) {
                return {
                    status: 301,
                    headers: { location: 'https://cdn.example/final.jpg' },
                    data: new ArrayBuffer(0),
                };
            }
            return { status: 200, headers: {}, data: JPEG_BYTES };
        };

        const buf = await downloadPublicImage('https://a.example/foto.jpg', {
            axiosGet,
            lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        });

        expect(buf).toEqual(JPEG_BYTES);
        expect(seen).toEqual([
            'https://a.example/foto.jpg',
            'https://cdn.example/final.jpg',
        ]);
    });

    it('más de 5 redirects ⇒ error', async () => {
        const axiosGet: ImageAxiosGetFn = async (url) => ({
            status: 302,
            headers: { location: `${url}/next` },
            data: new ArrayBuffer(0),
        });
        const dns = async () => [{ address: '93.184.216.34', family: 4 }];
        await expect(
            downloadPublicImage('https://a.example/x.jpg', {
                axiosGet,
                lookup: dns,
            }),
        ).rejects.toThrow('máximo de redirecciones');
    });

    it('200 con body vacío ⇒ error (no es imagen usable)', async () => {
        const axiosGet: ImageAxiosGetFn = async () => ({
            status: 200,
            headers: {},
            data: new ArrayBuffer(0),
        });
        await expect(
            downloadPublicImage('https://a.example/x.jpg', {
                axiosGet,
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
            }),
        ).rejects.toThrow('vacía');
    });

    it('200 con Content-Type no-imagen ⇒ error antes de persistir', async () => {
        const axiosGet: ImageAxiosGetFn = async () => ({
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            data: HTML_BYTES,
        });
        await expect(
            downloadPublicImage('https://a.example/x.jpg', {
                axiosGet,
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
            }),
        ).rejects.toThrow('content-type: text/html');
    });

    it('200 con image/* pero bytes HTML ⇒ magic bytes lo rechaza igual', async () => {
        const axiosGet: ImageAxiosGetFn = async () => ({
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
            data: HTML_BYTES,
        });
        await expect(
            downloadPublicImage('https://a.example/x.jpg', {
                axiosGet,
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
            }),
        ).rejects.toThrow('no son una imagen reconocida');
    });

    it('200 image/png con firma PNG ⇒ ok; octet-stream con firma válida también', async () => {
        const dns = async () => [{ address: '93.184.216.34', family: 4 }];
        const png = await downloadPublicImage('https://a.example/foto.png', {
            axiosGet: async () => ({
                status: 200,
                headers: { 'content-type': 'image/png' },
                data: PNG_BYTES,
            }),
            lookup: dns,
        });
        expect(png).toEqual(PNG_BYTES);

        const octet = await downloadPublicImage('https://a.example/foto2', {
            axiosGet: async () => ({
                status: 200,
                headers: { 'content-type': 'application/octet-stream' },
                data: JPEG_BYTES,
            }),
            lookup: dns,
        });
        expect(octet).toEqual(JPEG_BYTES);
    });
});
