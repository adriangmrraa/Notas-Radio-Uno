/**
 * Tests de `imageModelService` — PF-08 (generación multi-modelo con
 * provider por tenant + fallback) y F3.2 (registry final + gpt-image
 * real contra OpenAI Images API).
 *
 * Deterministas, mismo estilo que quoteFlyers/noteFactory: store en
 * memoria con el mismo filtro por tenant que la impl drizzle, `callModel`
 * FAKE que captura args y devuelve Buffers sintéticos (¡NUNCA HTTP real!),
 * `isEnabled`/`env`/`outputDir`/`newId`/`now` inyectados. `callGptImage`
 * se prueba con `HttpPost` fake — captura url/body/config, devuelve
 * payloads sintéticos o errores axios-like.
 *
 * Cubre el brief:
 *   - `isModelConfigured` por envKeys (todas presentes / falta una).
 *   - `resolveModelChain`: requested primero, tenant default segundo,
 *     configured-only, needsReferenceImages filtra text-only, sin
 *     duplicados, vacío si nada configured.
 *   - F3.2: registry activo = gemini/grok/gpt-image; ideogram/flux/recraft
 *     quedaron PLANNED (no resuelven ni con sus env keys seteadas).
 *   - F3.2: TODO def activo tiene implementación (`isImageModelImplemented`)
 *     — generateImage nunca tira model_not_implemented con un provider
 *     configurado.
 *   - F3.2: `callGptImage` con HttpPost fake — POST a /v1/images/generations
 *     con Bearer + timeout, b64_json → Buffer, error de API mapeado,
 *     timeout mapeado, API key NUNCA en el mensaje de error.
 *   - `generateImage`: gating off → feature_disabled; chain vacía →
 *     no_provider_configured; primer callModel OK → path + model correcto;
 *     primero falla → fallback al segundo (attempts registra ambos);
 *     todos fallan → all_providers_failed con attempts.
 *   - aislamiento por tenant en la query del store.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// El rate limiter real (3 tokens, refill 1/20s) congelaría los tests de
// callGptImage — se reemplaza por un acquire inmediato.
vi.mock('../src/server/services/rateLimiter', () => ({
    limiters: { imageGen: { acquire: async () => {} } },
}));

import {
    callGptImage,
    callImageModel,
    generateImage,
    getImageModelDef,
    isImageModelImplemented,
    isModelConfigured,
    resolveModelChain,
    IMAGE_MODEL_REGISTRY,
    PLANNED_IMAGE_PROVIDERS,
    AllImageProvidersFailedError,
    type CallImageModelArgs,
    type CallImageModelFn,
    type GenerateImageDeps,
    type HttpPost,
    type ImageModelDef,
} from '../src/server/services/imageModelService';
import {
    createMemoryImageModelStore,
    seedImageModelTenant,
} from './helpers/memoryImageModelStore';

const T_A = 'tenant-a';
const T_B = 'tenant-b';
const NOW = new Date('2026-03-02T12:00:00Z');
const PNG_BYTES = Buffer.from('png-generado-fake');

const def = (id: string): ImageModelDef => {
    const found = getImageModelDef(id);
    if (!found) throw new Error(`fixture: def inexistente ${id}`);
    return found;
};

// ─── isModelConfigured ──────────────────────────────────────────────────────

describe('isModelConfigured', () => {
    it('true si TODAS las envKeys están presentes en env', () => {
        expect(isModelConfigured(def('gemini'), { GEMINI_API_KEY: 'k' })).toBe(true);
        expect(isModelConfigured(def('grok'), { XAI_API_KEY: 'x' })).toBe(true);
    });

    it('false si falta la key o está vacía', () => {
        expect(isModelConfigured(def('gemini'), {})).toBe(false);
        expect(isModelConfigured(def('gemini'), { GEMINI_API_KEY: '' })).toBe(false);
        expect(
            isModelConfigured(def('gemini'), { XAI_API_KEY: 'x' }),
        ).toBe(false);
    });
});

// ─── resolveModelChain (pura) ────────────────────────────────────────────────

describe('resolveModelChain', () => {
    // env con las keys de los 3 providers ACTIVOS del registry.
    const envAll = {
        GEMINI_API_KEY: 'g',
        XAI_API_KEY: 'x',
        OPENAI_API_KEY: 'o',
    };

    it('requested primero, tenant default segundo, resto del registry después', () => {
        const chain = resolveModelChain({
            requestedModel: 'gpt-image',
            tenantModel: 'grok',
            env: envAll,
        });
        expect(chain.map((d) => d.id)).toEqual([
            'gpt-image', // requested
            'grok',      // tenant default
            'gemini',    // resto del registry en orden
        ]);
    });

    it('sin requested ni tenant: registry en orden, sólo configurados', () => {
        const chain = resolveModelChain({
            env: { XAI_API_KEY: 'x', OPENAI_API_KEY: 'o' },
        });
        expect(chain.map((d) => d.id)).toEqual(['grok', 'gpt-image']);
    });

    it('requested o tenant NO configurado no entra a la chain', () => {
        const chain = resolveModelChain({
            requestedModel: 'gpt-image', // sin OPENAI_API_KEY
            tenantModel: 'gemini',
            env: { GEMINI_API_KEY: 'g' },
        });
        expect(chain.map((d) => d.id)).toEqual(['gemini']);
    });

    it('requested desconocido (no está en el registry) se ignora', () => {
        const chain = resolveModelChain({
            requestedModel: 'dall-e-99',
            env: { GEMINI_API_KEY: 'g' },
        });
        expect(chain.map((d) => d.id)).toEqual(['gemini']);
    });

    it('needsReferenceImages filtra text-only en TODOS los pasos', () => {
        const chain = resolveModelChain({
            requestedModel: 'grok',      // text-only: salteado aunque pedido
            tenantModel: 'gpt-image',    // text-only: salteado aunque default
            env: envAll,
            needsReferenceImages: true,
        });
        // Sólo gemini soporta reference images.
        expect(chain.map((d) => d.id)).toEqual(['gemini']);
    });

    it('needsReferenceImages con sólo text-only configurados → chain vacía', () => {
        const chain = resolveModelChain({
            env: { XAI_API_KEY: 'x', OPENAI_API_KEY: 'o' },
            needsReferenceImages: true,
        });
        expect(chain).toEqual([]);
    });

    it('sin duplicados cuando requested == tenant', () => {
        const chain = resolveModelChain({
            requestedModel: 'grok',
            tenantModel: 'grok',
            env: { XAI_API_KEY: 'x', GEMINI_API_KEY: 'g' },
        });
        expect(chain.map((d) => d.id)).toEqual(['grok', 'gemini']);
    });

    it('nada configurado → chain vacía', () => {
        expect(
            resolveModelChain({ requestedModel: 'gemini', env: {} }),
        ).toEqual([]);
    });
});

// ─── F3.2: registry final — activos vs planned ───────────────────────────────

describe('registry final (F3.2)', () => {
    it('los activos son exactamente gemini, grok y gpt-image', () => {
        expect(IMAGE_MODEL_REGISTRY.map((d) => d.id)).toEqual([
            'gemini',
            'grok',
            'gpt-image',
        ]);
        expect(def('gpt-image').envKeys).toEqual(['OPENAI_API_KEY']);
        expect(def('gpt-image').defaultModel).toBe('gpt-image-2.5-flare');
    });

    it('ideogram/flux/recraft quedaron PLANNED y no resuelven', () => {
        expect(PLANNED_IMAGE_PROVIDERS.map((p) => p.id).sort()).toEqual([
            'flux',
            'ideogram',
            'recraft',
        ]);
        for (const p of PLANNED_IMAGE_PROVIDERS) {
            expect(p.status).toBe('planned');
            expect(getImageModelDef(p.id)).toBeUndefined();
        }
        // Ni con sus env keys seteadas entran a la chain: no están en el
        // registry → resolveModelChain las ignora como un id desconocido.
        const chain = resolveModelChain({
            requestedModel: 'flux',
            tenantModel: 'ideogram',
            env: {
                IDEOGRAM_API_KEY: 'i',
                BFL_API_KEY: 'b',
                RECRAFT_API_KEY: 'r',
                GEMINI_API_KEY: 'g',
            },
        });
        expect(chain.map((d) => d.id)).toEqual(['gemini']);
    });

    it('TODO def activo tiene implementación — nunca model_not_implemented', () => {
        // Invariante del brief F3.2: generateImage no puede tirar
        // model_not_implemented con un provider configurado. Como el
        // dispatcher usa la misma tabla que este predicado, chequear la
        // cobertura por id alcanza (sin HTTP real).
        for (const d of IMAGE_MODEL_REGISTRY) {
            expect(isImageModelImplemented(d)).toBe(true);
        }
    });

    it('un def fabricado por fuera del registry sí tira model_not_implemented', async () => {
        const fakeDef: ImageModelDef = {
            id: 'fabricado',
            label: 'fake',
            envKeys: [],
            defaultModel: 'x',
            supportsReferenceImages: false,
        };
        await expect(
            callImageModel(fakeDef, {
                prompt: 'p',
                apiKey: 'k',
                model: 'x',
            }),
        ).rejects.toMatchObject({ statusCode: 501, code: 'model_not_implemented' });
    });
});

// ─── F3.2: callGptImage contra OpenAI Images API (HttpPost fake) ─────────────

describe('callGptImage (F3.2)', () => {
    const ARGS: CallImageModelArgs = {
        prompt: 'un fondo editorial violeta',
        apiKey: 'sk-test-SECRETA',
        model: 'gpt-image-1',
    };
    const B64 = Buffer.from('png-openai-fake').toString('base64');

    function fakePost(over?: {
        data?: unknown;
        throws?: unknown;
    }) {
        const calls: Array<{
            url: string;
            body: Record<string, unknown>;
            config: { headers: Record<string, string>; timeout: number };
        }> = [];
        const post: HttpPost = async (url, body, config) => {
            calls.push({ url, body: body as Record<string, unknown>, config });
            if (over?.throws) throw over.throws;
            return {
                data: over?.data ?? { data: [{ b64_json: B64 }] },
            };
        };
        return { post, calls };
    }

    /** Error estilo axios que `axios.isAxiosError` reconoce. */
    function axiosLike(over: {
        code?: string;
        status?: number;
        apiMessage?: string;
        message?: string;
    }) {
        const err = new Error(over.message ?? 'Request failed');
        (err as { isAxiosError?: boolean }).isAxiosError = true;
        if (over.code) (err as { code?: string }).code = over.code;
        if (over.status !== undefined) {
            (err as { response?: unknown }).response = {
                status: over.status,
                data: over.apiMessage
                    ? { error: { message: over.apiMessage } }
                    : {},
            };
        }
        return err;
    }

    it('éxito: POST a /v1/images/generations con Bearer, timeout y b64_json → Buffer', async () => {
        const { post, calls } = fakePost();

        const buf = await callGptImage(ARGS, post);

        expect(buf).toEqual(Buffer.from('png-openai-fake'));
        expect(calls).toHaveLength(1);
        const [call] = calls;
        expect(call.url).toBe(
            'https://api.openai.com/v1/images/generations',
        );
        expect(call.body).toEqual({
            model: 'gpt-image-1',
            prompt: 'un fondo editorial violeta',
            n: 1,
            size: '1024x1024',
        });
        // La key viaja SOLO en el header — nunca en url ni body.
        expect(call.config.headers.Authorization).toBe(
            'Bearer sk-test-SECRETA',
        );
        expect(call.config.timeout).toBe(120_000);
        expect(call.url).not.toContain('sk-test');
    });

    it('override de modelo via args.model viaja en el body', async () => {
        const { post, calls } = fakePost();
        await callGptImage({ ...ARGS, model: 'gpt-image-1-mini' }, post);
        expect(calls[0].body.model).toBe('gpt-image-1-mini');
    });

    it('respuesta sin b64_json → error honesto', async () => {
        const { post } = fakePost({ data: { data: [{}] } });
        await expect(callGptImage(ARGS, post)).rejects.toThrow(
            'gpt-image: respuesta sin imagen',
        );
    });

    it('error de API (400) → HTTP status + mensaje de la API', async () => {
        const { post } = fakePost({
            throws: axiosLike({ status: 400, apiMessage: 'prompt rejected' }),
        });
        await expect(callGptImage(ARGS, post)).rejects.toThrow(
            'gpt-image: HTTP 400: prompt rejected',
        );
    });

    it('401 → credenciales rechazadas, SIN la API key en el mensaje', async () => {
        const { post } = fakePost({ throws: axiosLike({ status: 401 }) });
        const err = await callGptImage(ARGS, post).then(
            () => {
                throw new Error('debió fallar');
            },
            (e: unknown) => e as Error,
        );
        expect(err.message).toContain('credenciales rechazadas');
        expect(err.message).not.toContain('sk-test-SECRETA');
        expect(err.message).not.toContain('Bearer');
    });

    it('429 → rate limit mapeado', async () => {
        const { post } = fakePost({ throws: axiosLike({ status: 429 }) });
        await expect(callGptImage(ARGS, post)).rejects.toThrow(
            'gpt-image: rate limit (HTTP 429)',
        );
    });

    it('timeout (ECONNABORTED) → mensaje de timeout', async () => {
        const { post } = fakePost({
            throws: axiosLike({ code: 'ECONNABORTED' }),
        });
        await expect(callGptImage(ARGS, post)).rejects.toThrow(
            'gpt-image: timeout tras 120s',
        );
    });
});

// ─── generateImage (flujo completo con deps fake) ────────────────────────────

describe('generateImage', () => {
    let outputDir: string;
    let seq: number;

    interface ModelCall {
        def: ImageModelDef;
        args: CallImageModelArgs;
    }

    function makeDeps(
        store: ReturnType<typeof createMemoryImageModelStore>['store'],
        opts: {
            enabled?: boolean;
            env?: Record<string, string>;
            callModel?: CallImageModelFn;
        } = {},
    ) {
        const calls: ModelCall[] = [];
        const callModel: CallImageModelFn =
            opts.callModel ??
            (async (d, args) => {
                calls.push({ def: d, args });
                return PNG_BYTES;
            });
        const deps: GenerateImageDeps = {
            store,
            callModel,
            isEnabled: async () => opts.enabled ?? true,
            env: opts.env ?? {},
            outputDir,
            newId: () => `img-${++seq}`,
            now: () => NOW,
        };
        return { deps, calls };
    }

    beforeEach(() => {
        outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf08-'));
        seq = 0;
    });

    afterEach(() => {
        fs.rmSync(outputDir, { recursive: true, force: true });
    });

    it('feature off → feature_disabled 403, sin llamar callModel ni el store', async () => {
        const { store } = createMemoryImageModelStore();
        const { deps, calls } = makeDeps(store, {
            enabled: false,
            env: { GEMINI_API_KEY: 'g' },
        });

        await expect(
            generateImage({ tenantId: T_A, prompt: 'fondo' }, deps),
        ).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
        expect(calls).toHaveLength(0);
    });

    it('chain vacía (ninguna API key) → no_provider_configured 503', async () => {
        const { store } = createMemoryImageModelStore();
        const { deps, calls } = makeDeps(store, { env: {} });

        await expect(
            generateImage({ tenantId: T_A, prompt: 'fondo' }, deps),
        ).rejects.toMatchObject({
            statusCode: 503,
            code: 'no_provider_configured',
        });
        expect(calls).toHaveLength(0);
    });

    it('reference images + sólo text-only configurados → no_provider_configured', async () => {
        const { store } = createMemoryImageModelStore();
        const { deps, calls } = makeDeps(store, {
            env: { XAI_API_KEY: 'x' },
        });

        await expect(
            generateImage(
                {
                    tenantId: T_A,
                    prompt: 'fondo',
                    referenceImages: [Buffer.from('ref')],
                },
                deps,
            ),
        ).rejects.toMatchObject({ code: 'no_provider_configured' });
        expect(calls).toHaveLength(0);
    });

    it('éxito en el primer modelo: escribe output/<id>.png y devuelve path+model', async () => {
        const { store } = createMemoryImageModelStore();
        const { deps, calls } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
        });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'un fondo editorial' },
            deps,
        );

        const expectedPath = path.join(outputDir, 'img-1.png');
        expect(result.path).toBe(expectedPath);
        expect(result.model).toBe('gemini'); // primero del registry
        expect(result.generatedAt).toBe(NOW);
        expect(result.attempts).toEqual([{ model: 'gemini', ok: true }]);
        // El archivo existe con los bytes que devolvió el provider.
        expect(fs.readFileSync(expectedPath)).toEqual(PNG_BYTES);
        // Fallback no se intentó.
        expect(calls).toHaveLength(1);
        // apiKey y model resueltos del def + env.
        expect(calls[0].args.apiKey).toBe('g');
        expect(calls[0].args.model).toBe('gemini-3.1-flash-image');
    });

    it('requested model gana sobre tenant default y registry', async () => {
        const { store, state } = createMemoryImageModelStore();
        seedImageModelTenant(state, { tenantId: T_A, imageModel: 'gemini' });
        const { deps, calls } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
        });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'fondo', model: 'grok' },
            deps,
        );

        expect(result.model).toBe('grok');
        expect(calls[0].def.id).toBe('grok');
        expect(calls[0].args.apiKey).toBe('x');
    });

    it('tenant default se usa cuando no hay requested', async () => {
        const { store, state } = createMemoryImageModelStore();
        seedImageModelTenant(state, { tenantId: T_A, imageModel: 'grok' });
        const { deps, calls } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
        });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'fondo' },
            deps,
        );

        expect(result.model).toBe('grok');
        expect(calls[0].def.id).toBe('grok');
    });

    it('tenant default sin API key se saltea → cae al registry configurado', async () => {
        const { store, state } = createMemoryImageModelStore();
        // El tenant prefiere grok pero no hay XAI_API_KEY.
        seedImageModelTenant(state, { tenantId: T_A, imageModel: 'grok' });
        const { deps } = makeDeps(store, { env: { GEMINI_API_KEY: 'g' } });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'fondo' },
            deps,
        );

        expect(result.model).toBe('gemini');
    });

    it('modelEnvKey overridea el defaultModel que recibe callModel', async () => {
        const { store } = createMemoryImageModelStore();
        const { deps, calls } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', GEMINI_IMAGE_MODEL: 'gemini-x' },
        });

        await generateImage({ tenantId: T_A, prompt: 'fondo' }, deps);

        expect(calls[0].args.model).toBe('gemini-x');
    });

    it('reference images se pasan a callModel en modelos que las soportan', async () => {
        const { store } = createMemoryImageModelStore();
        const refs = [Buffer.from('foto-ref-1'), Buffer.from('foto-ref-2')];
        const { deps, calls } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
        });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'fondo', referenceImages: refs },
            deps,
        );

        // Con refs la chain sólo contiene gemini (único que las soporta).
        expect(result.model).toBe('gemini');
        expect(calls).toHaveLength(1);
        expect(calls[0].args.referenceImages).toBe(refs);
    });

    it('primer modelo falla → fallback al segundo, attempts registra ambos', async () => {
        const { store } = createMemoryImageModelStore();
        const calls: ModelCall[] = [];
        const callModel: CallImageModelFn = async (d, args) => {
            calls.push({ def: d, args });
            if (d.id === 'gemini') throw new Error('gemini 500 exploded');
            return PNG_BYTES;
        };
        const { deps } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
            callModel,
        });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'fondo' },
            deps,
        );

        expect(result.model).toBe('grok');
        expect(result.attempts).toEqual([
            { model: 'gemini', ok: false, error: 'gemini 500 exploded' },
            { model: 'grok', ok: true },
        ]);
        expect(calls.map((c) => c.def.id)).toEqual(['gemini', 'grok']);
        expect(fs.readFileSync(result.path)).toEqual(PNG_BYTES);
    });

    it('todos fallan → all_providers_failed 502 con attempts completos', async () => {
        const { store } = createMemoryImageModelStore();
        const callModel: CallImageModelFn = async (d) => {
            throw new Error(`${d.id} cayo`);
        };
        const { deps } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
            callModel,
        });

        const err = await generateImage(
            { tenantId: T_A, prompt: 'fondo' },
            deps,
        ).then(
            () => {
                throw new Error('debió fallar');
            },
            (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(AllImageProvidersFailedError);
        expect(err).toMatchObject({ statusCode: 502, code: 'all_providers_failed' });
        expect((err as AllImageProvidersFailedError).attempts).toEqual([
            { model: 'gemini', ok: false, error: 'gemini cayo' },
            { model: 'grok', ok: false, error: 'grok cayo' },
        ]);
        // Nada se escribió.
        expect(fs.readdirSync(outputDir)).toEqual([]);
    });

    it('aislamiento por tenant: el default de tenant-b no se lee desde tenant-a', async () => {
        const { store, state } = createMemoryImageModelStore();
        seedImageModelTenant(state, { tenantId: T_B, imageModel: 'grok' });
        const { deps, calls } = makeDeps(store, {
            env: { GEMINI_API_KEY: 'g', XAI_API_KEY: 'x' },
        });

        const result = await generateImage(
            { tenantId: T_A, prompt: 'fondo' },
            deps,
        );

        // T_A no tiene default propio → cae al orden del registry (gemini),
        // nunca al 'grok' que tenant-b configuró.
        expect(result.model).toBe('gemini');
        expect(calls[0].def.id).toBe('gemini');
    });

    it('isEnabled recibe tenantId + key ai_image_models', async () => {
        const { store } = createMemoryImageModelStore();
        const seen: Array<{ tenantId: string; key: string }> = [];
        const { deps } = makeDeps(store, { env: { GEMINI_API_KEY: 'g' } });
        deps.isEnabled = async (tenantId, key) => {
            seen.push({ tenantId, key });
            return true;
        };

        await generateImage({ tenantId: T_A, prompt: 'fondo' }, deps);

        expect(seen).toEqual([{ tenantId: T_A, key: 'ai_image_models' }]);
    });
});
