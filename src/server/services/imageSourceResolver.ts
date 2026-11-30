/**
 * imageSourceResolver — decide DE DÓNDE sale la imagen de una nota/clip
 * (F3.1, batch F3-ASSETS).
 *
 * Compone sobre `articleImageService.resolveNoteImage` (F2.3) SIN
 * reescribirlo: las etapas nuevas corren ANTES y la cadena existente
 * queda como cola — degradación honesta igual que F2.3, `attempts`
 * unificados y `source` explícito siempre:
 *
 *   1) person — fotos reales de persona/guest/conductor:
 *      a) `personsDetected` del caller (ids de `persons` ya detectadas —
 *         face-match o speakers atribuidos por PE-03). `[]` explícito =
 *         "verificado: no hay personas" → la etapa se SALTA sin derivar;
 *         `undefined` = derivar del contexto.
 *      b) derivadas de la transmisión: `transcript_segments.person_id`
 *         (por primera aparición) + `personId` del jsonb `speakers` de
 *         `transmission_segments`.
 *      c) personas del programa (`programId` explícito o el de la
 *         transmisión): `person_program` → `conductors` → `guests` (con
 *         personId); los roles SIN personId aportan sus propias fotos
 *         (`conductor_photos`/`guest_photos`) como candidatos finales.
 *      "Preferir face-match si hay embeddings": dentro del bucket
 *      derivado del programa las personas `face_status='enrolled'` van
 *      primero, y POR PERSONA la foto que originó el embedding canónico
 *      (`persons.embedding_ref` → `face_embeddings.person_photo_id`) gana
 *      a `is_primary`/`face_detected`/más antigua (misma regla de
 *      fallback que `faceEnrollmentService.findPrimaryPhoto`).
 *      Los bytes (bytea en DB) se validan como raster real
 *      (`sniffImageExt`) y se persisten en `outputDir` igual que las web.
 *   2) asset — `preferredAssetId` del caller primero; después assets
 *      `kind='image'` con `status='approved'` del ledger, primero los de
 *      transmisiones DEL programa y luego el resto del tenant (un asset
 *      aprobado ya pasó revisión editorial — es reusable). El path sale
 *      de `payload` con la misma validación que F2.3
 *      (`imagePathFromPayload`): archivo existente + magic bytes raster.
 *   3) web · 4) IA · 5) placeholder — delegadas TAL CUAL a
 *      `resolveNoteImage` (SSRF guard incluido); sus `attempts` se
 *      anexan a los de este resolver.
 *
 * Trazabilidad (ledger `assets`, kind='image' — F3.1): toda imagen
 * PRODUCIDA (person/web/ai/placeholder) se registra como asset en
 * `status='draft'` — las imágenes autogeneradas NO se reusan hasta que
 * un humano las apruebe (la etapa 2 sólo consume 'approved').
 *   - `publicationId` presente → `source_table='publications'`,
 *     `ref_id=uuidv5(<publicationId>:image)` — el crudo colisionaría con
 *     el asset kind='note' de la misma publicación (la UNIQUE no incluye
 *     kind); el id real queda en `payload.publicationId`.
 *   - sin `publicationId` → `source_table='assets'` (auto-producido, sin
 *     fila legacy) y `ref_id = uuidv5(namespace, sha256(bytes))`: mismo
 *     contenido → misma fila (idempotente). El registro es best-effort:
 *     un fallo del ledger nunca rompe la resolución.
 *   - `source='asset'` NO registra: el archivo elegido YA ES un asset del
 *     ledger — duplicarlo ensuciaría el trace.
 *
 * Patrón del repo: `ImageSourceStore` + impl drizzle + memory store en
 * tests — TODA query filtra por `tenant_id`. NUNCA se elige una foto,
 * asset o transmisión de otro tenant.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';

import { db, type Database } from '../db/index.js';
import { assets } from '../db/schema/assets.js';
import { transmissions } from '../db/schema/transmissions.js';
import {
    transcriptSegments,
    transmissionSegments,
} from '../db/schema/live.js';
import {
    faceEmbeddings,
    personPhotos,
    personProgram,
    persons,
} from '../db/schema/persons.js';
import { conductorPhotos, conductors } from '../db/schema/conductors.js';
import { guestPhotos, guests } from '../db/schema/guests.js';
import {
    imagePathFromPayload,
    persistImage,
    resolveNoteImage,
    sniffImageExt,
    type ImageAxiosGetFn,
    type ResolveNoteImageDeps,
    type SearchWebImageFn,
    type DownloadImageFn,
    type GenerateNoteImageFn,
    type RenderPlaceholderFn,
} from './articleImageService.js';
import type { DnsLookupFn } from '../lib/publicUrl.js';

// ---------------------------------------------------------------------------
// Tipos del dominio
// ---------------------------------------------------------------------------

/** Etapas de la cadena — 'person' es la única que F2.3 no tenía. */
export type ImageSourceStage = 'person' | 'asset' | 'web' | 'ai' | 'placeholder';

/** Registro de una etapa (éxito o motivo del fallo) — mismo shape que F2.3. */
export interface ImageSourceAttempt {
    stage: ImageSourceStage;
    ok: boolean;
    detail?: string;
}

export interface ResolveImageSourceInput {
    tenantId: string;
    /** Transmisión origen — aporta personas detectadas y el programId. */
    transmissionId?: string | null;
    /** Programa explícito — gana sobre el de la transmisión. */
    programId?: string | null;
    /**
     * Ids de `persons` ya detectadas por el caller (face-match / speakers
     * atribuidos). `[]` = "verificado: no hay personas" → la etapa 1 se
     * salta sin derivar; `undefined` = derivar de transmisión/programa.
     */
    personsDetected?: string[];
    title: string;
    content: string;
    /** Candidatas web ya relevadas por el caller — pasan a resolveNoteImage. */
    candidateImageUrls?: string[];
    /** Asset preferido (curado) — corre primero dentro de la etapa asset. */
    preferredAssetId?: string | null;
    /** Publicación ya persistida — ref del asset kind='image' en el ledger. */
    publicationId?: string | null;
    /**
     * Etapas a saltar (sólo las propias de este resolver: 'person',
     * 'asset'). Self-regeneration de un asset kind='image' las usa para
     * PRODUCIR una imagen nueva: la etapa 'asset' sólo re-elige aprobados
     * existentes — elegirse a sí misma sería un no-op silencioso y elegir
     * otra es un swap, que es trabajo de choose-image, no de regenerar.
     */
    skipStages?: ImageSourceStage[];
}

export interface ResolvedImageSource {
    /** Etapa que resolvió — explícita siempre ('placeholder' se declara). */
    source: ImageSourceStage;
    /** Path absoluto del archivo de imagen. */
    path: string;
    /** `/output/<basename>` — lo que `publications.image_url` consume. */
    publicPath: string;
    /** personId de la foto elegida cuando source='person'. */
    personId?: string;
    personName?: string;
    /** Tabla que aportó la foto cuando source='person'. */
    photoOrigin?: 'person' | 'guest' | 'conductor';
    photoId?: string;
    /** Id del asset elegido cuando source='asset'. */
    assetId?: string;
    /** URL descargada cuando source='web'. */
    sourceUrl?: string;
    /** `def.id` del modelo cuando source='ai'. */
    model?: string;
    /**
     * Id del asset kind='image' registrado en el ledger (trazabilidad);
     * ausente cuando source='asset' (no se duplica el asset elegido) o si
     * el registro best-effort falló.
     */
    assetLedgerId?: string;
    attempts: ImageSourceAttempt[];
    resolvedAt: Date;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** Foto de una `persons` con los campos que el ranking necesita. */
export interface PersonPhotoCandidate {
    personId: string;
    personName: string;
    faceStatus: string;
    photoId: string;
    photoData: Buffer | Uint8Array;
    mimeType: string;
    isPrimary: boolean;
    faceDetected: boolean;
    /**
     * photoId que originó `persons.embedding_ref` — la foto del face-match
     * canónico. null si la persona no está enrolada.
     */
    canonicalPhotoId: string | null;
    createdAt: Date;
}

/** Foto de un conductor/guest del programa SIN puente a `persons`. */
export interface RolePhotoCandidate {
    origin: 'guest' | 'conductor';
    roleId: string;
    name: string;
    photoId: string;
    photoData: Buffer | Uint8Array;
    mimeType: string;
    isPrimary: boolean;
    createdAt: Date;
}

/** Asset kind='image' aprobado + el programId de su transmisión (si cuelga de una). */
export interface ImageAssetCandidate {
    id: string;
    payload: unknown;
    /** `transmissions.program_id` del asset (null si no tiene transmisión). */
    programId: string | null;
    createdAt: Date;
}

/** Upsert del asset kind='image' producido — contrato de assetsService.upsertAsset. */
export interface ImageAssetUpsert {
    tenantId: string;
    /** 'publications' (ref=publicationId) | 'assets' (ref=v5 contenido). */
    sourceTable: string;
    refId: string;
    title?: string | null;
    payload?: Record<string, unknown>;
    transmissionId?: string | null;
}

export interface ImageSourceStore {
    /** programId de la transmisión del tenant; null si no existe/es ajena. */
    getTransmissionProgramId(
        tenantId: string,
        transmissionId: string,
    ): Promise<string | null>;
    /**
     * persons atribuidas en la transmisión: `transcript_segments.person_id`
     * ordenadas por primera aparición + `personId` del jsonb `speakers` de
     * `transmission_segments` (las que no estén ya). Sin duplicados.
     */
    listDetectedPersonIds(
        tenantId: string,
        transmissionId: string,
    ): Promise<string[]>;
    /**
     * persons vinculadas al programa con su face_status:
     * `person_program` (is_primary primero, más antigua después) →
     * `conductors` con personId → `guests` con personId. Sin duplicados.
     */
    listProgramPersons(
        tenantId: string,
        programId: string,
    ): Promise<Array<{ personId: string; faceStatus: string }>>;
    /** TODAS las fotos de las persons pedidas — el ranking lo hace el servicio. */
    listPersonPhotoCandidates(
        tenantId: string,
        personIds: string[],
    ): Promise<PersonPhotoCandidate[]>;
    /**
     * Fotos de conductors/guests del programa con `personId` NULL (los
     * vinculados ya entran por `listProgramPersons`): primero conductors,
     * después guests, cada uno ordenado por created_at.
     */
    listProgramRolePhotos(
        tenantId: string,
        programId: string,
    ): Promise<RolePhotoCandidate[]>;
    /** Asset del tenant por id — mismo contrato que ArticleImageStore. */
    getAssetImage(
        tenantId: string,
        assetId: string,
    ): Promise<{ id: string; kind: string; payload: unknown } | null>;
    /**
     * Assets `kind='image'` + `status='approved'` del tenant con el
     * programId de la transmisión vinculada (null si no cuelga de una) —
     * el servicio ordena programa-primero.
     */
    listApprovedImageAssets(tenantId: string): Promise<ImageAssetCandidate[]>;
    /**
     * INSERT … ON CONFLICT (tenant_id, source_table, ref_id) DO UPDATE —
     * mismo patrón que `AssetStore.upsertAsset`: `status` se aplica sólo
     * en el insert ('draft'), nunca retrocede.
     */
    upsertImageAsset(row: ImageAssetUpsert): Promise<{ id: string }>;
}

// ---------------------------------------------------------------------------
// Implementación drizzle — TODA query filtra por tenant_id
// ---------------------------------------------------------------------------

export function createDrizzleImageSourceStore(
    executor: Database = db,
): ImageSourceStore {
    return {
        async getTransmissionProgramId(tenantId, transmissionId) {
            const [row] = await executor
                .select({ programId: transmissions.programId })
                .from(transmissions)
                .where(
                    and(
                        eq(transmissions.id, transmissionId),
                        eq(transmissions.tenantId, tenantId),
                    ),
                )
                .limit(1);
            return row?.programId ?? null;
        },

        async listDetectedPersonIds(tenantId, transmissionId) {
            // Utterances atribuidas, por primera aparición en el tiempo.
            const utterances = await executor
                .select({
                    personId: transcriptSegments.personId,
                    firstMs: sql<number>`min(${transcriptSegments.startMs})::bigint`,
                })
                .from(transcriptSegments)
                .where(
                    and(
                        eq(transcriptSegments.tenantId, tenantId),
                        eq(transcriptSegments.transmissionId, transmissionId),
                        isNotNull(transcriptSegments.personId),
                    ),
                )
                .groupBy(transcriptSegments.personId)
                .orderBy(asc(sql`min(${transcriptSegments.startMs})`));

            const ids: string[] = [];
            const seen = new Set<string>();
            for (const u of utterances) {
                if (u.personId && !seen.has(u.personId)) {
                    seen.add(u.personId);
                    ids.push(u.personId);
                }
            }

            // personId del jsonb speakers de transmission_segments (PE-03
            // los propaga); sólo los que la transcripción no aportó ya.
            const segRows = await executor.execute(sql`
                select distinct sp ->> 'personId' as person_id
                from transmission_segments ts,
                     lateral jsonb_array_elements(ts.speakers) as sp
                where ts.tenant_id = ${tenantId}
                  and ts.transmission_id = ${transmissionId}
                  and sp ->> 'personId' is not null
            `);
            for (const row of segRows.rows as Array<{ person_id: string }>) {
                if (row.person_id && !seen.has(row.person_id)) {
                    seen.add(row.person_id);
                    ids.push(row.person_id);
                }
            }
            return ids;
        },

        async listProgramPersons(tenantId, programId) {
            const seen = new Set<string>();
            const out: Array<{ personId: string; faceStatus: string }> = [];
            const push = (personId: string | null, faceStatus: string) => {
                if (personId && !seen.has(personId)) {
                    seen.add(personId);
                    out.push({ personId, faceStatus });
                }
            };

            // person_program: is_primary primero, vínculo más antiguo después.
            const ppRows = await executor
                .select({
                    personId: personProgram.personId,
                    faceStatus: persons.faceStatus,
                })
                .from(personProgram)
                .innerJoin(
                    persons,
                    and(
                        eq(persons.id, personProgram.personId),
                        eq(persons.tenantId, tenantId),
                        eq(persons.isActive, true),
                    ),
                )
                .where(
                    and(
                        eq(personProgram.tenantId, tenantId),
                        eq(personProgram.programId, programId),
                    ),
                )
                .orderBy(
                    desc(personProgram.isPrimary),
                    asc(personProgram.createdAt),
                );
            for (const r of ppRows) push(r.personId, r.faceStatus);

            // conductors y guests del programa CON puente a persons.
            for (const table of [conductors, guests] as const) {
                const rows = await executor
                    .select({
                        personId: table.personId,
                        faceStatus: persons.faceStatus,
                    })
                    .from(table)
                    .innerJoin(
                        persons,
                        and(
                            eq(persons.id, table.personId),
                            eq(persons.tenantId, tenantId),
                            eq(persons.isActive, true),
                        ),
                    )
                    .where(
                        and(
                            eq(table.tenantId, tenantId),
                            eq(table.programId, programId),
                            eq(table.isActive, true),
                            isNotNull(table.personId),
                        ),
                    )
                    .orderBy(asc(table.createdAt));
                for (const r of rows) push(r.personId, r.faceStatus);
            }
            return out;
        },

        async listPersonPhotoCandidates(tenantId, personIds) {
            if (personIds.length === 0) return [];
            return executor
                .select({
                    personId: persons.id,
                    personName: persons.name,
                    faceStatus: persons.faceStatus,
                    photoId: personPhotos.id,
                    photoData: personPhotos.photoData,
                    mimeType: personPhotos.mimeType,
                    isPrimary: personPhotos.isPrimary,
                    faceDetected: personPhotos.faceDetected,
                    canonicalPhotoId: faceEmbeddings.personPhotoId,
                    createdAt: personPhotos.createdAt,
                })
                .from(persons)
                .innerJoin(
                    personPhotos,
                    and(
                        eq(personPhotos.personId, persons.id),
                        eq(personPhotos.tenantId, tenantId),
                    ),
                )
                .leftJoin(
                    faceEmbeddings,
                    eq(faceEmbeddings.id, persons.embeddingRef),
                )
                .where(
                    and(
                        eq(persons.tenantId, tenantId),
                        eq(persons.isActive, true),
                        inArray(persons.id, personIds),
                    ),
                );
        },

        async listProgramRolePhotos(tenantId, programId) {
            // Sólo roles SIN personId: los vinculados ya son candidatos
            // vía listProgramPersons. Fotos ordenadas is_primary primero.
            const condRows = await executor
                .select({
                    roleId: conductors.id,
                    name: conductors.name,
                    photoId: conductorPhotos.id,
                    photoData: conductorPhotos.photoData,
                    mimeType: conductorPhotos.mimeType,
                    isPrimary: conductorPhotos.isPrimary,
                    createdAt: conductorPhotos.createdAt,
                })
                .from(conductors)
                .innerJoin(
                    conductorPhotos,
                    eq(conductorPhotos.conductorId, conductors.id),
                )
                .where(
                    and(
                        eq(conductors.tenantId, tenantId),
                        eq(conductors.programId, programId),
                        eq(conductors.isActive, true),
                        isNull(conductors.personId),
                    ),
                )
                .orderBy(
                    asc(conductors.createdAt),
                    desc(conductorPhotos.isPrimary),
                    asc(conductorPhotos.createdAt),
                );
            const guestRows = await executor
                .select({
                    roleId: guests.id,
                    name: guests.name,
                    photoId: guestPhotos.id,
                    photoData: guestPhotos.photoData,
                    mimeType: guestPhotos.mimeType,
                    isPrimary: guestPhotos.isPrimary,
                    createdAt: guestPhotos.createdAt,
                })
                .from(guests)
                .innerJoin(
                    guestPhotos,
                    eq(guestPhotos.guestId, guests.id),
                )
                .where(
                    and(
                        eq(guests.tenantId, tenantId),
                        eq(guests.programId, programId),
                        eq(guests.isActive, true),
                        isNull(guests.personId),
                    ),
                )
                .orderBy(
                    asc(guests.createdAt),
                    desc(guestPhotos.isPrimary),
                    asc(guestPhotos.createdAt),
                );
            return [
                ...condRows.map(
                    (r): RolePhotoCandidate => ({ ...r, origin: 'conductor' }),
                ),
                ...guestRows.map(
                    (r): RolePhotoCandidate => ({ ...r, origin: 'guest' }),
                ),
            ];
        },

        async getAssetImage(tenantId, assetId) {
            const [row] = await executor
                .select({
                    id: assets.id,
                    kind: assets.kind,
                    payload: assets.payload,
                })
                .from(assets)
                .where(
                    and(
                        eq(assets.id, assetId),
                        eq(assets.tenantId, tenantId),
                    ),
                )
                .limit(1);
            return row ?? null;
        },

        async listApprovedImageAssets(tenantId) {
            return executor
                .select({
                    id: assets.id,
                    payload: assets.payload,
                    programId: transmissions.programId,
                    createdAt: assets.createdAt,
                })
                .from(assets)
                .leftJoin(
                    transmissions,
                    and(
                        eq(transmissions.id, assets.transmissionId),
                        eq(transmissions.tenantId, tenantId),
                    ),
                )
                .where(
                    and(
                        eq(assets.tenantId, tenantId),
                        eq(assets.kind, 'image'),
                        eq(assets.status, 'approved'),
                    ),
                )
                .orderBy(desc(assets.createdAt), desc(assets.id));
        },

        async upsertImageAsset(row) {
            const [asset] = await executor
                .insert(assets)
                .values({
                    tenantId: row.tenantId,
                    kind: 'image',
                    sourceTable: row.sourceTable,
                    refId: row.refId,
                    title: row.title ?? null,
                    status: 'draft',
                    payload: row.payload ?? {},
                    transmissionId: row.transmissionId ?? null,
                })
                .onConflictDoUpdate({
                    target: [
                        assets.tenantId,
                        assets.sourceTable,
                        assets.refId,
                    ],
                    set: {
                        title: row.title ?? null,
                        payload: row.payload ?? {},
                        // transmissionId sólo se pisa cuando el caller lo
                        // provee — un re-registro sin contexto no debe
                        // desvincular la imagen de su transmisión.
                        transmissionId:
                            row.transmissionId ?? sql`${assets.transmissionId}`,
                        updatedAt: new Date(),
                        // status preservado — una imagen ya aprobada no
                        // retrocede a draft por un re-registro.
                    },
                })
                .returning({ id: assets.id });
            return asset;
        },
    };
}

// ---------------------------------------------------------------------------
// Deps inyectables + defaults
// ---------------------------------------------------------------------------

/** Namespace uuid propio — ref_id determinista por contenido (patrón flyerRefId). */
export const IMAGE_ASSET_REF_NAMESPACE = 'b6f21a20-c28f-4f21-a662-1b66f86f21f1';

/**
 * Namespace uuid DISTINTO para refs derivadas de `publicationId`: la
 * UNIQUE (tenant_id, source_table, ref_id) NO incluye `kind` — el asset
 * kind='note' de la misma publicación ya ocupa `ref_id=publicationId`.
 * Sin la derivación, el upsert de la imagen pisaría la nota (o la nota
 * la imagen). La derivación deja convivir ambas filas; `publicationId`
 * queda dentro de `payload` para la trazabilidad.
 */
export const IMAGE_PUB_REF_NAMESPACE = '9c4a1b2e-7f3d-4a5c-b8e9-1d2f3a4b5c6d';

/** `ref_id` del asset auto-producido: mismo contenido → misma fila del ledger. */
export function imageAssetRefId(imageBytes: Buffer): string {
    return uuidv5(
        createHash('sha256').update(imageBytes).digest('hex'),
        IMAGE_ASSET_REF_NAMESPACE,
    );
}

/** `ref_id` derivado de una publicación — nunca colisiona con la nota. */
export function imageRefForPublication(publicationId: string): string {
    return uuidv5(`${publicationId}:image`, IMAGE_PUB_REF_NAMESPACE);
}

export interface ResolveImageSourceDeps {
    store?: ImageSourceStore;
    // Passthrough a `resolveNoteImage` (etapas web/IA/placeholder + SSRF).
    searchWebImage?: SearchWebImageFn;
    downloadImage?: DownloadImageFn;
    generateImage?: GenerateNoteImageFn;
    renderPlaceholder?: RenderPlaceholderFn;
    axiosGet?: ImageAxiosGetFn;
    dnsLookup?: DnsLookupFn;
    outputDir?: string;
    newId?: () => string;
    now?: () => Date;
}

const DEFAULT_OUTPUT_DIR = path.resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'output',
);

const errorMessage = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);

/** uuid v1-5 cualquiera — forma, no versión (los ids del repo son v4). */
const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Ranking de fotos (puro)
// ---------------------------------------------------------------------------

interface RankedPhoto {
    photoId: string;
    data: Buffer;
    mimeType: string;
}

/**
 * La mejor foto de UNA persona: la que originó el embedding canónico
 * (face-match) primero, después is_primary, face_detected y la más
 * antigua — extiende la regla de `findPrimaryPhoto` con el hook de F3.1.
 */
export function pickBestPersonPhoto(
    photos: PersonPhotoCandidate[],
): RankedPhoto | null {
    const ranked = [...photos].sort((a, b) => {
        const aCanon = a.canonicalPhotoId === a.photoId ? 0 : 1;
        const bCanon = b.canonicalPhotoId === b.photoId ? 0 : 1;
        if (aCanon !== bCanon) return aCanon - bCanon;
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        if (a.faceDetected !== b.faceDetected) return a.faceDetected ? -1 : 1;
        return a.createdAt.getTime() - b.createdAt.getTime();
    });
    const best = ranked[0];
    return best
        ? {
              photoId: best.photoId,
              data: Buffer.from(best.photoData),
              mimeType: best.mimeType,
          }
        : null;
}

/** La mejor foto de UN rol (guest/conductor): is_primary, más antigua. */
export function pickBestRolePhoto(
    photos: RolePhotoCandidate[],
): RankedPhoto | null {
    const ranked = [...photos].sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return a.createdAt.getTime() - b.createdAt.getTime();
    });
    const best = ranked[0];
    return best
        ? {
              photoId: best.photoId,
              data: Buffer.from(best.photoData),
              mimeType: best.mimeType,
          }
        : null;
}

// ---------------------------------------------------------------------------
// resolveImageSource — person → asset → web → IA → placeholder
// ---------------------------------------------------------------------------

interface PhotoPick {
    origin: 'person' | 'guest' | 'conductor';
    personId: string | null;
    name: string;
    photo: RankedPhoto;
}

/**
 * Resuelve la imagen de una nota/clip con el contexto editorial completo.
 * Las etapas nuevas (person, asset) registran sus intentos en `attempts`;
 * la cola (web/ai/placeholder) la resuelve `resolveNoteImage` y sus
 * intentos se anexan — el resultado SIEMPRE declara `source`.
 */
export async function resolveImageSource(
    input: ResolveImageSourceInput,
    deps: ResolveImageSourceDeps = {},
): Promise<ResolvedImageSource> {
    const store = deps.store ?? createDrizzleImageSourceStore();
    const outputDir = deps.outputDir ?? DEFAULT_OUTPUT_DIR;
    const newId = deps.newId ?? uuidv4;
    const now = deps.now ?? (() => new Date());

    const attempts: ImageSourceAttempt[] = [];
    const fail = (stage: ImageSourceStage, detail: string): void => {
        attempts.push({ stage, ok: false, detail });
        console.warn(`[ImageSource] etapa '${stage}' falló: ${detail}`);
    };

    // programId efectivo: explícito → el de la transmisión → null.
    let programId = input.programId ?? null;
    if (!programId && input.transmissionId) {
        try {
            programId = await store.getTransmissionProgramId(
                input.tenantId,
                input.transmissionId,
            );
        } catch (err) {
            console.warn(
                `[ImageSource] no se pudo derivar programId: ${errorMessage(err)}`,
            );
        }
    }

    // skipStages del caller (p.ej. self-regeneration de un image: 'asset').
    const skip = (stage: ImageSourceStage): boolean =>
        input.skipStages?.includes(stage) ?? false;

    // ── 1) person — fotos reales de personas/roles ─────────────────────
    if (skip('person')) {
        // etapa saltada por el caller — ni siquiera registra attempt.
    } else if (input.personsDetected !== undefined && input.personsDetected.length === 0) {
        // El caller verificó que no hay personas — la etapa se salta.
        fail('person', 'personsDetected vacío — sin personas que buscar');
    } else {
        try {
            const resolved = await tryPersonStage(input, {
                store,
                programId,
                outputDir,
                newId,
                now,
                attempts,
                fail,
            });
            if (resolved) return resolved;
        } catch (err) {
            fail('person', errorMessage(err));
        }
    }

    // ── 2) asset — preferido del caller, después kind='image' aprobados ─
    if (!skip('asset')) {
        try {
            const resolved = await tryAssetStage(input, {
                store,
                programId,
                now,
                attempts,
                fail,
            });
            if (resolved) return resolved;
        } catch (err) {
            fail('asset', errorMessage(err));
        }
    }

    // ── 3..5) web → IA → placeholder — la cadena F2.3 tal cual ─────────
    const noteDeps: ResolveNoteImageDeps = {
        // Reusa el getAssetImage del MISMO store (mismo contrato).
        store: { getAssetImage: (t, a) => store.getAssetImage(t, a) },
        searchWebImage: deps.searchWebImage,
        downloadImage: deps.downloadImage,
        generateImage: deps.generateImage,
        renderPlaceholder: deps.renderPlaceholder,
        axiosGet: deps.axiosGet,
        dnsLookup: deps.dnsLookup,
        outputDir,
        newId,
        now,
    };
    const tail = await resolveNoteImage(
        {
            tenantId: input.tenantId,
            title: input.title,
            content: input.content,
            candidateImageUrls: input.candidateImageUrls,
        },
        noteDeps,
    );
    attempts.push(...tail.attempts);

    const result: ResolvedImageSource = {
        source: tail.source,
        path: tail.path,
        publicPath: tail.publicPath,
        sourceUrl: tail.sourceUrl,
        model: tail.model,
        attempts,
        resolvedAt: tail.resolvedAt,
    };

    // Trazabilidad: las fuentes que PRODUJERON un archivo se registran en
    // el ledger como kind='image' draft (ver doc del módulo).
    result.assetLedgerId = await registerProducedImage(input, result, {
        store,
        outputDir,
    });
    return result;
}

// ---------------------------------------------------------------------------
// Etapa 1 — person
// ---------------------------------------------------------------------------

interface StageCtx {
    store: ImageSourceStore;
    programId: string | null;
    outputDir: string;
    newId: () => string;
    now: () => Date;
    attempts: ImageSourceAttempt[];
    fail: (stage: ImageSourceStage, detail: string) => void;
}

async function tryPersonStage(
    input: ResolveImageSourceInput,
    ctx: StageCtx,
): Promise<ResolvedImageSource | null> {
    const { store } = ctx;

    // Candidatos en orden: detectadas (caller o derivadas) → programa.
    let personIds: string[];
    let programPersons: Array<{ personId: string; faceStatus: string }> = [];
    if (input.personsDetected !== undefined) {
        personIds = [...new Set(input.personsDetected)];
    } else {
        const detected = input.transmissionId
            ? await store.listDetectedPersonIds(
                  input.tenantId,
                  input.transmissionId,
              )
            : [];
        programPersons = ctx.programId
            ? await store.listProgramPersons(input.tenantId, ctx.programId)
            : [];
        // Enroladas primero dentro del bucket del programa — la foto del
        // face-match canónico es la más confiable ("preferir face-match").
        const enrolled = programPersons.filter((p) => p.faceStatus === 'enrolled');
        const rest = programPersons.filter((p) => p.faceStatus !== 'enrolled');
        personIds = [
            ...detected,
            ...[...enrolled, ...rest]
                .map((p) => p.personId)
                .filter((id) => !detected.includes(id)),
        ];
    }

    // Ids malformados (speakers jsonb corrupto o un caller que mande
    // basura) envenenarían `inArray(uuid)` y tirarían la etapa entera —
    // se descartan ANTES de tocar la DB.
    const validIds = personIds.filter((id) => UUID_RE.test(id));
    if (validIds.length < personIds.length) {
        console.warn(
            `[ImageSource] ${personIds.length - validIds.length} personId(s) malformados descartados`,
        );
    }
    personIds = validIds;

    const photoRows = personIds.length
        ? await store.listPersonPhotoCandidates(input.tenantId, personIds)
        : [];
    const byPerson = new Map<string, PersonPhotoCandidate[]>();
    for (const row of photoRows) {
        const list = byPerson.get(row.personId) ?? [];
        list.push(row);
        byPerson.set(row.personId, list);
    }

    const picks: PhotoPick[] = [];
    for (const personId of personIds) {
        const photos = byPerson.get(personId);
        if (!photos?.length) continue;
        const best = pickBestPersonPhoto(photos);
        if (best) {
            picks.push({
                origin: 'person',
                personId,
                name: photos[0].personName,
                photo: best,
            });
        }
    }

    // Roles del programa sin personId — su última línea de fotos reales.
    if (ctx.programId) {
        const roleRows = await store.listProgramRolePhotos(
            input.tenantId,
            ctx.programId,
        );
        const byRole = new Map<string, RolePhotoCandidate[]>();
        for (const row of roleRows) {
            const key = `${row.origin}:${row.roleId}`;
            const list = byRole.get(key) ?? [];
            list.push(row);
            byRole.set(key, list);
        }
        for (const rolePhotos of byRole.values()) {
            const best = pickBestRolePhoto(rolePhotos);
            if (best) {
                picks.push({
                    origin: rolePhotos[0].origin,
                    personId: null,
                    name: rolePhotos[0].name,
                    photo: best,
                });
            }
        }
    }

    if (picks.length === 0) {
        ctx.fail(
            'person',
            personIds.length === 0
                ? 'sin personas detectadas ni vinculadas al programa'
                : `${personIds.length} persona(s) candidata(s) sin foto usable`,
        );
        return null;
    }

    for (const pick of picks) {
        // Los bytes son la verdad — un bytea corrupto o no-raster se
        // rechaza igual que un 200 sin imagen en la etapa web.
        if (sniffImageExt(pick.photo.data) === null) {
            ctx.fail(
                'person',
                `${pick.name}: la foto ${pick.photo.photoId} no es un raster reconocido`,
            );
            continue;
        }
        const saved = persistImage(ctx.outputDir, ctx.newId, pick.photo.data);
        ctx.attempts.push({
            stage: 'person',
            ok: true,
            detail: `${pick.name} (${pick.origin} photo ${pick.photo.photoId})`,
        });
        console.info(
            `[ImageSource] foto de persona (${pick.origin}): ${pick.name} → ${saved.path}`,
        );
        const result: ResolvedImageSource = {
            source: 'person',
            path: saved.path,
            publicPath: saved.publicPath,
            personId: pick.personId ?? undefined,
            personName: pick.name,
            photoOrigin: pick.origin,
            photoId: pick.photo.photoId,
            attempts: ctx.attempts,
            resolvedAt: ctx.now(),
        };
        result.assetLedgerId = await registerProducedImage(input, result, {
            store: ctx.store,
            outputDir: ctx.outputDir,
        });
        return result;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Etapa 2 — asset (preferido → kind='image' aprobados, programa primero)
// ---------------------------------------------------------------------------

async function tryAssetStage(
    input: ResolveImageSourceInput,
    ctx: Omit<StageCtx, 'outputDir' | 'newId'>,
): Promise<ResolvedImageSource | null> {
    const { store } = ctx;

    if (input.preferredAssetId) {
        const asset = await store.getAssetImage(
            input.tenantId,
            input.preferredAssetId,
        );
        const assetPath = asset ? imagePathFromPayload(asset.payload) : null;
        if (asset && assetPath) {
            ctx.attempts.push({
                stage: 'asset',
                ok: true,
                detail: `asset preferido ${asset.id} (${asset.kind})`,
            });
            return {
                source: 'asset',
                path: assetPath,
                publicPath: `/output/${path.basename(assetPath)}`,
                assetId: asset.id,
                attempts: ctx.attempts,
                resolvedAt: ctx.now(),
            };
        }
        ctx.fail(
            'asset',
            asset
                ? `el asset preferido ${asset.id} (${asset.kind}) no expone una imagen usable`
                : 'el asset preferido no existe o es ajeno',
        );
    }

    const approved = await store.listApprovedImageAssets(input.tenantId);
    // Los del programa primero (más contextuales); el resto del tenant
    // después. Sin programId, todo el pool aprobado compite igual.
    const programScoped = ctx.programId
        ? approved.filter((a) => a.programId === ctx.programId)
        : [];
    const rest = ctx.programId
        ? approved.filter((a) => a.programId !== ctx.programId)
        : approved;
    for (const candidate of [...programScoped, ...rest]) {
        const assetPath = imagePathFromPayload(candidate.payload);
        if (!assetPath) {
            ctx.fail(
                'asset',
                `el asset ${candidate.id} no expone una imagen usable`,
            );
            continue;
        }
        ctx.attempts.push({
            stage: 'asset',
            ok: true,
            detail: `asset image aprobado ${candidate.id}${candidate.programId === ctx.programId ? ' (del programa)' : ''}`,
        });
        return {
            source: 'asset',
            path: assetPath,
            publicPath: `/output/${path.basename(assetPath)}`,
            assetId: candidate.id,
            attempts: ctx.attempts,
            resolvedAt: ctx.now(),
        };
    }
    if (approved.length === 0 && !input.preferredAssetId) {
        ctx.fail('asset', 'sin assets kind=image aprobados');
    }
    return null;
}

// ---------------------------------------------------------------------------
// Trazabilidad — asset kind='image' en el ledger (best-effort)
// ---------------------------------------------------------------------------

/**
 * Registra la imagen producida como asset kind='image' draft. Nunca tira:
 * la trazabilidad no puede tumbar la resolución (mismo criterio que la
 * propagación de PE-03 a transmission_segments).
 */
async function registerProducedImage(
    input: ResolveImageSourceInput,
    result: ResolvedImageSource,
    ctx: { store: ImageSourceStore; outputDir: string },
): Promise<string | undefined> {
    try {
        // source='asset' no se registra: el archivo elegido YA es un asset.
        if (result.source === 'asset') return undefined;
        // refId derivado del publicationId (NUNCA el crudo: colisionaría
        // con el asset kind='note' de la misma publicación — la UNIQUE es
        // (tenant, source_table, ref_id), sin kind). Sin publicationId,
        // v5 del contenido. El publicationId real viaja en payload.
        const bytes = input.publicationId
            ? null
            : await fs.promises.readFile(result.path);
        const row = await ctx.store.upsertImageAsset({
            tenantId: input.tenantId,
            sourceTable: input.publicationId ? 'publications' : 'assets',
            refId: input.publicationId
                ? imageRefForPublication(input.publicationId)
                : imageAssetRefId(bytes as Buffer),
            title: input.title,
            payload: {
                imagePath: result.path,
                imageSource: result.source,
                ...(input.publicationId
                    ? { publicationId: input.publicationId }
                    : {}),
                ...(result.sourceUrl ? { sourceUrl: result.sourceUrl } : {}),
                ...(result.model ? { model: result.model } : {}),
                ...(result.personId ? { personId: result.personId } : {}),
                ...(result.photoId ? { photoId: result.photoId } : {}),
                ...(result.photoOrigin
                    ? { photoOrigin: result.photoOrigin }
                    : {}),
            },
            transmissionId: input.transmissionId ?? null,
        });
        return row.id;
    } catch (err) {
        console.warn(
            `[ImageSource] registro del asset image falló (best-effort): ${errorMessage(err)}`,
        );
        return undefined;
    }
}
