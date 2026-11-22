/**
 * Tests del slice F3.1: `imageSourceResolver` — decide de dónde sale la
 * imagen de una nota/clip:
 *
 *   person (fotos reales) → asset (kind='image' aprobados) → web → IA →
 *   placeholder honesto — componiendo `resolveNoteImage` (F2.3) para la
 *   cola, y registrando las imágenes producidas como assets kind='image'
 *   draft en el ledger.
 *
 * Deterministas, mismo estilo que articleImage/imageModels: store en
 * memoria (memoryImageSourceStore) con el mismo filtro por tenant que la
 * impl drizzle y deps fake (`searchWebImage`, `downloadImage`,
 * `generateImage`, `renderPlaceholder`) — NUNCA red, DNS, canvas ni DB.
 *
 * Cubre el brief:
 *   - prioridad de fuentes: person > asset > web > ai > placeholder.
 *   - fallback completo a placeholder (source explícito siempre).
 *   - personsDetected [] → la etapa person se salta; ids explícitos →
 *     la foto se persiste y gana la cadena.
 *   - derivación de personas: transmisión (transcript + speakers jsonb)
 *     y programa (person_program/conductors/guests + roles sin personId).
 *   - "preferir face-match": la foto del embedding canónico gana a la
 *     primaria; personas enrolled primero en el bucket del programa.
 *   - assets kind='image' aprobados: programa primero, tenant después;
 *     preferido del caller antes que el pool aprobado.
 *   - ledger: fuentes producidas → kind='image' draft (ref=publicationId
 *     o v5 del contenido); source='asset' no registra; upsert idempotente.
 *   - aislamiento por tenant: foto/persona/asset/transmisión de OTRO
 *     tenant NUNCA se elige.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    imageAssetRefId,
    imageRefForPublication,
    pickBestPersonPhoto,
    resolveImageSource,
    type ImageSourceAttempt,
    type ResolveImageSourceDeps,
} from '../src/server/services/imageSourceResolver';
import {
    createMemoryImageSourceStore,
    type MemoryImageSourceState,
} from './helpers/memoryImageSourceStore';
import type { GenerateImageResult } from '../src/server/services/imageModelService';

const T_A = 'tenant-a';
const T_B = 'tenant-b';
const NOW = new Date('2026-03-10T12:00:00Z');
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);
const HTML_BYTES = Buffer.from('<html><body>no soy imagen</body></html>');

const P1 = '00000000-0000-4000-8000-000000000001';
const P2 = '00000000-0000-4000-8000-000000000002';
const P3 = '00000000-0000-4000-8000-000000000003';
const TRANS_1 = '00000000-0000-4000-8000-000000000011';
const PROG_1 = '00000000-0000-4000-8000-000000000021';
const PROG_2 = '00000000-0000-4000-8000-000000000022';
const PUB_1 = '00000000-0000-4000-8000-000000000031';

const INPUT = {
    tenantId: T_A,
    title: 'El INDEC informó la inflación',
    content: 'El índice de precios subió en febrero.',
};

let outputDir: string;
let seq: number;
let store: ReturnType<typeof createMemoryImageSourceStore>['store'];
let state: MemoryImageSourceState;

beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'f31-img-'));
    seq = 0;
    ({ store, state } = createMemoryImageSourceStore());
});

afterEach(() => {
    fs.rmSync(outputDir, { recursive: true, force: true });
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

function seedPerson(
    tenantId: string,
    id: string,
    opts: { name?: string; faceStatus?: string; embeddingRef?: string | null; isActive?: boolean } = {},
) {
    state.persons.push({
        id,
        tenantId,
        name: opts.name ?? `Persona ${id.slice(-2)}`,
        faceStatus: opts.faceStatus ?? 'pending',
        embeddingRef: opts.embeddingRef ?? null,
        isActive: opts.isActive ?? true,
    });
}

function seedPersonPhoto(
    tenantId: string,
    personId: string,
    id: string,
    opts: { data?: Buffer; isPrimary?: boolean; faceDetected?: boolean; createdAt?: Date } = {},
) {
    state.personPhotos.push({
        id,
        tenantId,
        personId,
        photoData: opts.data ?? JPEG_BYTES,
        mimeType: 'image/jpeg',
        isPrimary: opts.isPrimary ?? false,
        faceDetected: opts.faceDetected ?? true,
        createdAt: opts.createdAt ?? new Date('2026-01-01T00:00:00Z'),
    });
}

function seedImageAsset(
    tenantId: string,
    id: string,
    opts: { status?: string; imagePath?: string; transmissionId?: string | null; createdAt?: Date } = {},
) {
    const now = opts.createdAt ?? new Date('2026-02-01T00:00:00Z');
    state.assets.push({
        id,
        tenantId,
        kind: 'image',
        status: opts.status ?? 'approved',
        sourceTable: 'assets',
        refId: '00000000-0000-4000-8000-00000000f' + id.slice(-3),
        title: 'imagen',
        payload: opts.imagePath ? { imagePath: opts.imagePath } : {},
        transmissionId: opts.transmissionId ?? null,
        createdAt: now,
        updatedAt: now,
    });
}

function makeDeps(over: Partial<ResolveImageSourceDeps> = {}) {
    const calls = {
        search: 0,
        download: [] as string[],
        generate: 0,
    };
    const deps: ResolveImageSourceDeps = {
        store,
        searchWebImage: async () => {
            calls.search++;
            return 'https://media.example/foto.jpg';
        },
        downloadImage: async (url) => {
            calls.download.push(url);
            return JPEG_BYTES;
        },
        generateImage: async () => {
            calls.generate++;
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

const stage = (a: ImageSourceAttempt) => `${a.stage}:${a.ok ? 'ok' : 'fail'}`;

// ─── Prioridad de fuentes ────────────────────────────────────────────────────

describe('resolveImageSource — prioridad de fuentes', () => {
    it('person gana la cadena: foto persistida en outputDir, sin web ni IA', async () => {
        seedPerson(T_A, P1, { name: 'María Sol' });
        seedPersonPhoto(T_A, P1, 'photo-p1');
        const { deps, calls } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [P1] },
            deps,
        );

        expect(r.source).toBe('person');
        expect(r.personId).toBe(P1);
        expect(r.personName).toBe('María Sol');
        expect(r.photoOrigin).toBe('person');
        expect(r.photoId).toBe('photo-p1');
        // El bytea se persistió como raster en outputDir.
        expect(fs.readFileSync(r.path)).toEqual(JPEG_BYTES);
        expect(r.publicPath).toBe(`/output/${path.basename(r.path)}`);
        expect(r.attempts.map(stage)).toEqual(['person:ok']);
        expect(calls.search).toBe(0);
        expect(calls.download).toHaveLength(0);
        expect(calls.generate).toBe(0);
    });

    it('sin personas → asset image aprobado gana; sin asset → web; sin web → IA', async () => {
        // asset: seedeo un aprobado con imagen real en disco.
        const assetFile = path.join(outputDir, 'aprobada.jpg');
        fs.writeFileSync(assetFile, JPEG_BYTES);
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000aa', {
            imagePath: assetFile,
        });
        const { deps, calls } = makeDeps();

        const r1 = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );
        expect(r1.source).toBe('asset');
        expect(r1.assetId).toBe('00000000-0000-4000-8000-0000000000aa');
        expect(r1.path).toBe(assetFile);
        expect(calls.search).toBe(0);

        // sin asset aprobado → web.
        const r2 = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );
        // el asset sigue existiendo — lo saco del state para forzar web.
        state.assets.length = 0;
        const r3 = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );
        expect(r3.source).toBe('web');
        expect(r3.sourceUrl).toBe('https://media.example/foto.jpg');

        // sin web → IA.
        const { deps: depsAi } = makeDeps({
            searchWebImage: async () => null,
        });
        const r4 = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            depsAi,
        );
        expect(r4.source).toBe('ai');
        expect(r4.model).toBe('gemini');
    });

    it('fallback completo → placeholder honesto con attempts de toda la cadena', async () => {
        const { deps } = makeDeps({
            searchWebImage: async () => null,
            generateImage: async () => {
                throw new Error('no_provider_configured');
            },
        });

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );

        expect(r.source).toBe('placeholder');
        expect(fs.readFileSync(r.path)).toEqual(JPEG_BYTES);
        expect(r.attempts.map(stage)).toEqual([
            'person:fail',
            'asset:fail',
            'web:fail',
            'ai:fail',
            'placeholder:ok',
        ]);
    });
});

// ─── personsDetected: [] salta la etapa, ids explícitos ganan ───────────────

describe('resolveImageSource — personsDetected', () => {
    it('personsDetected vacío → etapa person salteada (aunque haya personas derivables)', async () => {
        // Transmisión con persona detectada — si NO se saltara, ganaría su foto.
        state.transmissions.push({
            id: TRANS_1,
            tenantId: T_A,
            programId: null,
        });
        state.transcriptSegments.push({
            tenantId: T_A,
            transmissionId: TRANS_1,
            personId: P1,
            startMs: 0,
        });
        seedPerson(T_A, P1);
        seedPersonPhoto(T_A, P1, 'photo-p1');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, transmissionId: TRANS_1, personsDetected: [] },
            deps,
        );

        // La etapa no derivó de la transmisión: va directo a asset/web.
        expect(r.source).not.toBe('person');
        expect(r.attempts[0].stage).toBe('person');
        expect(r.attempts[0].ok).toBe(false);
        expect(r.attempts[0].detail).toContain('personsDetected vacío');
    });

    it('personsDetected con id ajeno a cualquier foto → cae a web', async () => {
        seedPerson(T_A, P1);
        // P1 sin fotos.
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [P1] },
            deps,
        );

        expect(r.source).toBe('web');
        expect(r.attempts.map(stage)).toEqual([
            'person:fail',
            'asset:fail',
            'web:ok',
        ]);
    });

    it('ids malformados se descartan — no envenenan el inArray(uuid)', async () => {
        seedPerson(T_A, P1);
        seedPersonPhoto(T_A, P1, 'photo-p1');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: ['garbage-no-uuid', '???', P1] },
            deps,
        );

        // Sin el filtro, un uuid inválido tiraría la query de fotos y la
        // etapa person entera — con él, la persona sana gana igual.
        expect(r.source).toBe('person');
        expect(r.photoId).toBe('photo-p1');
    });

    it('personsDetected TODO malformado → degrada limpio a web', async () => {
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: ['garbage', 'not-a-uuid'] },
            deps,
        );

        expect(r.source).toBe('web');
    });

    it('personId malformado dentro de speakers jsonb se descarta sin tumbar la etapa', async () => {
        state.transmissions.push({
            id: TRANS_1,
            tenantId: T_A,
            programId: null,
        });
        state.transmissionSegments.push({
            tenantId: T_A,
            transmissionId: TRANS_1,
            startMs: 0,
            speakers: [
                { label: 'Speaker Roto', personId: 'no-soy-uuid' },
                { label: 'Speaker OK', personId: P2 },
            ],
        });
        seedPerson(T_A, P2);
        seedPersonPhoto(T_A, P2, 'photo-p2');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, transmissionId: TRANS_1 },
            deps,
        );

        expect(r.source).toBe('person');
        expect(r.personId).toBe(P2);
    });
});

// ─── Derivación: transmisión y programa ─────────────────────────────────────

describe('resolveImageSource — personas derivadas del contexto', () => {
    it('transmisión: persons de transcript_segments + speakers jsonb, en orden', async () => {
        state.transmissions.push({
            id: TRANS_1,
            tenantId: T_A,
            programId: null,
        });
        state.transcriptSegments.push(
            { tenantId: T_A, transmissionId: TRANS_1, personId: P2, startMs: 5000 },
            { tenantId: T_A, transmissionId: TRANS_1, personId: P1, startMs: 1000 },
            { tenantId: T_A, transmissionId: TRANS_1, personId: P1, startMs: 2000 },
            // speaker sin atribuir — no aporta candidato.
            { tenantId: T_A, transmissionId: TRANS_1, personId: null, startMs: 3000 },
        );
        state.transmissionSegments.push({
            tenantId: T_A,
            transmissionId: TRANS_1,
            startMs: 0,
            speakers: [
                { label: 'Speaker A', personId: P2 },
                { label: 'Speaker B', personId: P3 },
            ],
        });
        // P1 aparece primero (startMs 1000) pero no tiene foto; P2 sí.
        seedPerson(T_A, P1);
        seedPerson(T_A, P2, { name: 'Juan Panelista' });
        seedPersonPhoto(T_A, P2, 'photo-p2');
        seedPerson(T_A, P3);
        seedPersonPhoto(T_A, P3, 'photo-p3');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, transmissionId: TRANS_1 },
            deps,
        );

        expect(r.source).toBe('person');
        expect(r.personId).toBe(P2);
        expect(r.attempts.map(stage)).toEqual(['person:ok']);
    });

    it('programa (explícito o derivado de la transmisión): enrolled primero', async () => {
        state.transmissions.push({
            id: TRANS_1,
            tenantId: T_A,
            programId: PROG_1,
        });
        // Dos personas del programa: P2 enrolada, P1 no.
        state.personProgram.push(
            { tenantId: T_A, personId: P1, programId: PROG_1, isPrimary: false, createdAt: new Date('2026-01-01') },
            { tenantId: T_A, personId: P2, programId: PROG_1, isPrimary: false, createdAt: new Date('2026-01-02') },
        );
        seedPerson(T_A, P1, { faceStatus: 'pending' });
        seedPersonPhoto(T_A, P1, 'photo-p1');
        seedPerson(T_A, P2, { name: 'Conductora', faceStatus: 'enrolled' });
        seedPersonPhoto(T_A, P2, 'photo-p2');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, transmissionId: TRANS_1 },
            deps,
        );

        // Enrolled (P2) gana aunque P1 fue vinculada antes.
        expect(r.source).toBe('person');
        expect(r.personId).toBe(P2);
    });

    it('guest/conductor del programa SIN personId aporta su propia foto', async () => {
        state.guests.push({
            id: '00000000-0000-4000-8000-000000000051',
            tenantId: T_A,
            programId: PROG_1,
            personId: null,
            isActive: true,
            name: 'Invitado Sin Puente',
            createdAt: new Date('2026-01-01'),
        });
        state.guestPhotos.push({
            id: 'guest-photo-1',
            roleId: '00000000-0000-4000-8000-000000000051',
            photoData: PNG_BYTES,
            mimeType: 'image/png',
            isPrimary: true,
            createdAt: new Date('2026-01-01'),
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, programId: PROG_1 },
            deps,
        );

        expect(r.source).toBe('person');
        expect(r.photoOrigin).toBe('guest');
        expect(r.personName).toBe('Invitado Sin Puente');
        expect(fs.readFileSync(r.path)).toEqual(PNG_BYTES);
    });
});

// ─── Face-match: ranking de fotos ───────────────────────────────────────────

describe('pickBestPersonPhoto — preferir face-match', () => {
    it('la foto del embedding canónico gana a is_primary', () => {
        const photos = [
            {
                personId: P1, personName: 'Ana', faceStatus: 'enrolled',
                photoId: 'primaria', photoData: JPEG_BYTES, mimeType: 'image/jpeg',
                isPrimary: true, faceDetected: true,
                canonicalPhotoId: 'canonica', createdAt: new Date('2026-01-01'),
            },
            {
                personId: P1, personName: 'Ana', faceStatus: 'enrolled',
                photoId: 'canonica', photoData: PNG_BYTES, mimeType: 'image/png',
                isPrimary: false, faceDetected: true,
                canonicalPhotoId: 'canonica', createdAt: new Date('2026-01-02'),
            },
        ];
        const best = pickBestPersonPhoto(photos);
        expect(best?.photoId).toBe('canonica');
    });

    it('sin embedding: is_primary gana; luego face_detected; luego la más antigua', () => {
        const photos = [
            {
                personId: P1, personName: 'Ana', faceStatus: 'pending',
                photoId: 'nueva-con-cara', photoData: JPEG_BYTES, mimeType: 'image/jpeg',
                isPrimary: false, faceDetected: true,
                canonicalPhotoId: null, createdAt: new Date('2026-02-01'),
            },
            {
                personId: P1, personName: 'Ana', faceStatus: 'pending',
                photoId: 'vieja-sin-cara', photoData: JPEG_BYTES, mimeType: 'image/jpeg',
                isPrimary: false, faceDetected: false,
                canonicalPhotoId: null, createdAt: new Date('2026-01-01'),
            },
        ];
        // Una foto con cara detectada es mejor headshot que una más vieja sin cara.
        expect(pickBestPersonPhoto(photos)?.photoId).toBe('nueva-con-cara');
        // A igual face_detected, gana la más antigua (findPrimaryPhoto).
        photos[1].faceDetected = true;
        expect(pickBestPersonPhoto(photos)?.photoId).toBe('vieja-sin-cara');
        // is_primary pisa todo lo demás.
        photos[0].isPrimary = true;
        expect(pickBestPersonPhoto(photos)?.photoId).toBe('nueva-con-cara');
    });
});

// ─── Etapa asset: preferido + aprobados del programa/tenant ─────────────────

describe('resolveImageSource — assets kind=image aprobados', () => {
    it('asset del PROGRAMA gana al del tenant aunque sea más nuevo el genérico', async () => {
        const progFile = path.join(outputDir, 'programa.jpg');
        const tenantFile = path.join(outputDir, 'tenant.jpg');
        fs.writeFileSync(progFile, JPEG_BYTES);
        fs.writeFileSync(tenantFile, JPEG_BYTES);
        state.transmissions.push({ id: TRANS_1, tenantId: T_A, programId: PROG_1 });
        // El genérico es más nuevo — si no hubiera preferencia de programa ganaría él.
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000a1', {
            imagePath: tenantFile,
            createdAt: new Date('2026-03-01'),
        });
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000a2', {
            imagePath: progFile,
            transmissionId: TRANS_1,
            createdAt: new Date('2026-02-01'),
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, programId: PROG_1, personsDetected: [] },
            deps,
        );

        expect(r.source).toBe('asset');
        expect(r.path).toBe(progFile);
        expect(r.attempts[1].detail).toContain('del programa');
    });

    it('asset draft/approved de otro estado NO se elige — sólo approved', async () => {
        const f = path.join(outputDir, 'draft.jpg');
        fs.writeFileSync(f, JPEG_BYTES);
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000a3', {
            status: 'draft',
            imagePath: f,
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );
        expect(r.source).toBe('web');
    });

    it('preferredAssetId gana antes que el pool aprobado', async () => {
        const prefFile = path.join(outputDir, 'preferida.jpg');
        const poolFile = path.join(outputDir, 'pool.jpg');
        fs.writeFileSync(prefFile, JPEG_BYTES);
        fs.writeFileSync(poolFile, JPEG_BYTES);
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000b1', { imagePath: poolFile });
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000b2', {
            imagePath: prefFile,
            status: 'pending_review', // el preferido no necesita estar aprobado: es la elección editorial
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [], preferredAssetId: '00000000-0000-4000-8000-0000000000b2' },
            deps,
        );

        expect(r.source).toBe('asset');
        expect(r.assetId).toBe('00000000-0000-4000-8000-0000000000b2');
        expect(r.path).toBe(prefFile);
    });
});

// ─── Trazabilidad: registro en el ledger ─────────────────────────────────────

describe('resolveImageSource — registro kind=image en el ledger', () => {
    it('imagen producida (person) → asset kind=image draft con payload completo', async () => {
        seedPerson(T_A, P1, { name: 'Ana' });
        seedPersonPhoto(T_A, P1, 'photo-p1');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, transmissionId: TRANS_1, personsDetected: [P1] },
            deps,
        );

        expect(r.source).toBe('person');
        expect(r.assetLedgerId).toBeTruthy();
        const row = state.assets.find((a) => a.id === r.assetLedgerId)!;
        expect(row.kind).toBe('image');
        expect(row.status).toBe('draft');
        expect(row.sourceTable).toBe('assets');
        expect(row.refId).toBe(imageAssetRefId(JPEG_BYTES));
        expect(row.tenantId).toBe(T_A);
        expect(row.transmissionId).toBe(TRANS_1);
        expect(row.payload).toMatchObject({
            imagePath: r.path,
            imageSource: 'person',
            personId: P1,
            photoId: 'photo-p1',
        });
    });

    it('publicationId → source_table publications + ref DERIVADO (nunca el crudo)', async () => {
        const { deps } = makeDeps();
        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [], publicationId: PUB_1 },
            deps,
        );

        expect(r.source).toBe('web');
        const row = state.assets.find((a) => a.id === r.assetLedgerId)!;
        expect(row.sourceTable).toBe('publications');
        // La UNIQUE (tenant, source_table, ref_id) NO incluye kind — el
        // crudo colisionaría con el asset kind='note' de la nota. El ref
        // se deriva con namespace propio y el id real va en payload.
        expect(row.refId).toBe(imageRefForPublication(PUB_1));
        expect(row.refId).not.toBe(PUB_1);
        expect(row.payload.publicationId).toBe(PUB_1);
        expect(row.payload.imageSource).toBe('web');
    });

    it('NO-colisión: convive con el asset kind=note de la misma publicación', async () => {
        // syncAssets ya registró la NOTA con la clave que el bug usaba:
        // (tenant, 'publications', PUB_1). La imagen debe insertar su
        // propia fila sin pisarla.
        state.assets.push({
            id: '00000000-0000-4000-8000-000000000099',
            tenantId: T_A,
            kind: 'note',
            status: 'approved',
            sourceTable: 'publications',
            refId: PUB_1,
            title: 'nota original',
            payload: { content: 'cuerpo de la nota' },
            transmissionId: null,
            createdAt: new Date('2026-03-01'),
            updatedAt: new Date('2026-03-01'),
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [], publicationId: PUB_1 },
            deps,
        );

        expect(r.source).toBe('web');
        const rows = state.assets.filter(
            (a) => a.sourceTable === 'publications' && a.refId === PUB_1,
        );
        // La nota sigue intacta con SU clave; la imagen vive en la ref derivada.
        expect(rows).toHaveLength(1);
        expect(rows[0].kind).toBe('note');
        expect(rows[0].payload).toEqual({ content: 'cuerpo de la nota' });
        const img = state.assets.find((a) => a.id === r.assetLedgerId)!;
        expect(img.kind).toBe('image');
        expect(img.refId).toBe(imageRefForPublication(PUB_1));
        expect(img.id).not.toBe(rows[0].id);
    });

    it('re-registro sin transmissionId preserva el que ya tenía la fila', async () => {
        // Primer registro CON transmisión → fila vinculada.
        const { deps } = makeDeps();
        const r1 = await resolveImageSource(
            { ...INPUT, personsDetected: [], transmissionId: TRANS_1 },
            deps,
        );
        const refId = imageAssetRefId(JPEG_BYTES);
        expect(
            state.assets.find((a) => a.id === r1.assetLedgerId)!
                .transmissionId,
        ).toBe(TRANS_1);

        // Upsert del mismo ref SIN transmissionId → no se desvincula.
        await store.upsertImageAsset({
            tenantId: T_A,
            sourceTable: 'assets',
            refId,
            title: INPUT.title,
            payload: { imagePath: '/otro.jpg' },
            transmissionId: null,
        });
        expect(state.assets.find((a) => a.id === r1.assetLedgerId)!.transmissionId).toBe(
            TRANS_1,
        );
    });

    it('source=asset NO registra una fila nueva (el asset elegido ya es del ledger)', async () => {
        const f = path.join(outputDir, 'a.jpg');
        fs.writeFileSync(f, JPEG_BYTES);
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000c1', { imagePath: f });
        const { deps } = makeDeps();
        const before = state.assets.length;

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );

        expect(r.source).toBe('asset');
        expect(r.assetLedgerId).toBeUndefined();
        expect(state.assets.length).toBe(before);
    });

    it('re-resolver el mismo contenido es idempotente (misma fila por ref v5)', async () => {
        const { deps } = makeDeps();
        const r1 = await resolveImageSource({ ...INPUT, personsDetected: [] }, deps);
        const r2 = await resolveImageSource({ ...INPUT, personsDetected: [] }, deps);

        expect(r1.source).toBe('web');
        expect(r2.assetLedgerId).toBe(r1.assetLedgerId);
        const rows = state.assets.filter((a) => a.kind === 'image');
        expect(rows).toHaveLength(1);
        // El re-registro refresca el path (nuevo archivo), status se preserva.
        expect(rows[0].payload.imagePath).toBe(r2.path);
    });

    it('upsert no retrocede un status curado (approved) a draft', async () => {
        // El ON CONFLICT del ledger actualiza campos pero preserva status —
        // igual que dedupeAssetByRef: la curación humana manda.
        const refId = imageAssetRefId(JPEG_BYTES);
        const first = await store.upsertImageAsset({
            tenantId: T_A,
            sourceTable: 'assets',
            refId,
            title: 't1',
            payload: { imagePath: '/a.jpg' },
            transmissionId: null,
        });
        state.assets.find((a) => a.id === first.id)!.status = 'approved';

        const second = await store.upsertImageAsset({
            tenantId: T_A,
            sourceTable: 'assets',
            refId,
            title: 't2',
            payload: { imagePath: '/b.jpg' },
            transmissionId: null,
        });

        expect(second.id).toBe(first.id);
        const row = state.assets.find((a) => a.id === second.id)!;
        expect(row.status).toBe('approved');
        expect(row.title).toBe('t2');
        expect(state.assets).toHaveLength(1);
    });
});

// ─── Tenant isolation ────────────────────────────────────────────────────────

describe('resolveImageSource — aislamiento por tenant', () => {
    it('foto de OTRO tenant nunca se elige', async () => {
        // La persona P1 existe sólo en tenant-b con foto.
        seedPerson(T_B, P1, { name: 'Ajena' });
        seedPersonPhoto(T_B, P1, 'photo-ajena');
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [P1] },
            deps,
        );

        expect(r.source).not.toBe('person');
        expect(r.source).toBe('web');
    });

    it('persona vinculada al programa de OTRO tenant no se elige', async () => {
        state.personProgram.push({
            tenantId: T_B, personId: P1, programId: PROG_1,
            isPrimary: true, createdAt: new Date('2026-01-01'),
        });
        seedPerson(T_B, P1);
        seedPersonPhoto(T_B, P1, 'photo-ajena');
        // La misma persona también existe en tenant-a SIN foto.
        seedPerson(T_A, P1);
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, programId: PROG_1 },
            deps,
        );

        expect(r.source).toBe('web');
    });

    it('asset aprobado de OTRO tenant no se elige', async () => {
        const f = path.join(outputDir, 'ajena.jpg');
        fs.writeFileSync(f, JPEG_BYTES);
        seedImageAsset(T_B, '00000000-0000-4000-8000-0000000000d1', { imagePath: f });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );

        expect(r.source).toBe('web');
    });

    it('el programId no se deriva de una transmisión ajena', async () => {
        // Transmisión de tenant-b ligada a PROG_1; en tenant-a no existe.
        state.transmissions.push({ id: TRANS_1, tenantId: T_B, programId: PROG_1 });
        // En tenant-a el programa tiene un guest con foto — si programId
        // se derivara por error ganaría su foto.
        state.guests.push({
            id: '00000000-0000-4000-8000-000000000052',
            tenantId: T_A, programId: PROG_1, personId: null,
            isActive: true, name: 'Guest A', createdAt: new Date('2026-01-01'),
        });
        state.guestPhotos.push({
            id: 'g1', roleId: '00000000-0000-4000-8000-000000000052',
            photoData: JPEG_BYTES, mimeType: 'image/jpeg',
            isPrimary: true, createdAt: new Date('2026-01-01'),
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, transmissionId: TRANS_1 },
            deps,
        );

        // La transmisión ajena no existe para tenant-a → programId null →
        // el guest del programa no entra como candidato.
        expect(r.source).toBe('web');
    });

    it('foto no-raster se rechaza y la cadena sigue', async () => {
        seedPerson(T_A, P1);
        seedPersonPhoto(T_A, P1, 'photo-rota', { data: HTML_BYTES });
        seedPerson(T_A, P2);
        seedPersonPhoto(T_A, P2, 'photo-buena', { data: PNG_BYTES });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [P1, P2] },
            deps,
        );

        expect(r.source).toBe('person');
        expect(r.photoId).toBe('photo-buena');
        expect(fs.readFileSync(r.path)).toEqual(PNG_BYTES);
    });
});

// ─── skipStages — self-regeneration de un image (M1) ─────────────────────────
//
// Regenerar un asset kind='image' debe PRODUCIR una imagen nueva: la etapa
// 'asset' sólo re-elige aprobados existentes — elegirse a sí mismo es un
// no-op silencioso y elegir otro es un swap (trabajo de choose-image).

describe('resolveImageSource — skipStages', () => {
    it("skipStages:['asset'] no re-elige aprobados — produce imagen nueva", async () => {
        const assetFile = path.join(outputDir, 'aprobada.jpg');
        fs.writeFileSync(assetFile, JPEG_BYTES);
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000aa', {
            imagePath: assetFile,
        });
        const { deps, calls } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [], skipStages: ['asset'] },
            deps,
        );

        // La etapa asset no corrió: no hay attempt 'asset' ni assetId.
        expect(r.source).not.toBe('asset');
        expect(r.assetId).toBeUndefined();
        expect(r.attempts.map(stage)).not.toContain('asset:ok');
        // Cayó a la cola: web (la primera de la cadena F2.3).
        expect(r.source).toBe('web');
        expect(calls.search).toBe(1);
    });

    it("sin skipStages el mismo pool aprobado sí gana (control)", async () => {
        const assetFile = path.join(outputDir, 'aprobada.jpg');
        fs.writeFileSync(assetFile, JPEG_BYTES);
        seedImageAsset(T_A, '00000000-0000-4000-8000-0000000000aa', {
            imagePath: assetFile,
        });
        const { deps } = makeDeps();

        const r = await resolveImageSource(
            { ...INPUT, personsDetected: [] },
            deps,
        );

        expect(r.source).toBe('asset');
        expect(r.path).toBe(assetFile);
    });
});
