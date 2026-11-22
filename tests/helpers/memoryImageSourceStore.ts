/**
 * memoryImageSourceStore — implementación en memoria de `ImageSourceStore`
 * para los tests de `imageSourceResolver` (F3.1). Sin DB: replica la
 * semántica de la impl drizzle — TODA lectura/escritura filtra por
 * tenant_id (una foto, persona, asset o transmisión ajena no se lee).
 */
import type {
    ImageAssetCandidate,
    ImageAssetUpsert,
    ImageSourceStore,
    PersonPhotoCandidate,
    RolePhotoCandidate,
} from '../../src/server/services/imageSourceResolver';
import type { TransmissionSegmentSpeaker } from '../../src/server/db/schema/live';

export interface MemoryTransmissionRow {
    id: string;
    tenantId: string;
    programId: string | null;
}

export interface MemoryTranscriptRow {
    tenantId: string;
    transmissionId: string;
    personId: string | null;
    startMs: number;
}

export interface MemorySegmentRow {
    tenantId: string;
    transmissionId: string;
    speakers: TransmissionSegmentSpeaker[];
    startMs: number;
}

export interface MemoryPersonRow {
    id: string;
    tenantId: string;
    name: string;
    faceStatus: string;
    embeddingRef: string | null;
    isActive: boolean;
}

export interface MemoryPersonPhotoRow {
    id: string;
    tenantId: string;
    personId: string;
    photoData: Buffer;
    mimeType: string;
    isPrimary: boolean;
    faceDetected: boolean;
    createdAt: Date;
}

export interface MemoryEmbeddingRow {
    id: string;
    tenantId: string;
    personId: string;
    personPhotoId: string;
}

export interface MemoryPersonProgramRow {
    tenantId: string;
    personId: string;
    programId: string;
    isPrimary: boolean;
    createdAt: Date;
}

export interface MemoryRoleRow {
    id: string;
    tenantId: string;
    programId: string;
    personId: string | null;
    isActive: boolean;
    name: string;
    createdAt: Date;
}

export interface MemoryRolePhotoRow {
    id: string;
    /** conductorId o guestId según la tabla. */
    roleId: string;
    photoData: Buffer;
    mimeType: string;
    isPrimary: boolean;
    createdAt: Date;
}

export interface MemoryAssetRow {
    id: string;
    tenantId: string;
    kind: string;
    status: string;
    sourceTable: string;
    refId: string;
    title: string | null;
    payload: Record<string, unknown>;
    transmissionId: string | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface MemoryImageSourceState {
    transmissions: MemoryTransmissionRow[];
    transcriptSegments: MemoryTranscriptRow[];
    transmissionSegments: MemorySegmentRow[];
    persons: MemoryPersonRow[];
    personPhotos: MemoryPersonPhotoRow[];
    faceEmbeddings: MemoryEmbeddingRow[];
    personProgram: MemoryPersonProgramRow[];
    conductors: MemoryRoleRow[];
    conductorPhotos: MemoryRolePhotoRow[];
    guests: MemoryRoleRow[];
    guestPhotos: MemoryRolePhotoRow[];
    assets: MemoryAssetRow[];
}

let seq = 0;
const nextId = () =>
    `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function createMemoryImageSourceStore(): {
    store: ImageSourceStore;
    state: MemoryImageSourceState;
} {
    const state: MemoryImageSourceState = {
        transmissions: [],
        transcriptSegments: [],
        transmissionSegments: [],
        persons: [],
        personPhotos: [],
        faceEmbeddings: [],
        personProgram: [],
        conductors: [],
        conductorPhotos: [],
        guests: [],
        guestPhotos: [],
        assets: [],
    };

    const store: ImageSourceStore = {
        async getTransmissionProgramId(tenantId, transmissionId) {
            const row = state.transmissions.find(
                (t) => t.id === transmissionId && t.tenantId === tenantId,
            );
            return row?.programId ?? null;
        },

        async listDetectedPersonIds(tenantId, transmissionId) {
            // transcript_segments: person_id por primera aparición (min startMs).
            const firstMs = new Map<string, number>();
            for (const seg of state.transcriptSegments) {
                if (
                    seg.tenantId !== tenantId ||
                    seg.transmissionId !== transmissionId ||
                    !seg.personId
                ) {
                    continue;
                }
                const prev = firstMs.get(seg.personId);
                if (prev === undefined || seg.startMs < prev) {
                    firstMs.set(seg.personId, seg.startMs);
                }
            }
            const ids = [...firstMs.entries()]
                .sort((a, b) => a[1] - b[1])
                .map(([personId]) => personId);

            // speakers del jsonb de transmission_segments (en orden temporal).
            const seen = new Set(ids);
            const segments = state.transmissionSegments
                .filter(
                    (s) =>
                        s.tenantId === tenantId &&
                        s.transmissionId === transmissionId,
                )
                .sort((a, b) => a.startMs - b.startMs);
            for (const seg of segments) {
                for (const sp of seg.speakers ?? []) {
                    if (sp.personId && !seen.has(sp.personId)) {
                        seen.add(sp.personId);
                        ids.push(sp.personId);
                    }
                }
            }
            return ids;
        },

        async listProgramPersons(tenantId, programId) {
            const out: Array<{ personId: string; faceStatus: string }> = [];
            const seen = new Set<string>();
            const activePerson = (id: string) =>
                state.persons.find(
                    (p) => p.id === id && p.tenantId === tenantId && p.isActive,
                );
            const push = (personId: string | null) => {
                const person = personId ? activePerson(personId) : undefined;
                if (person && !seen.has(person.id)) {
                    seen.add(person.id);
                    out.push({ personId: person.id, faceStatus: person.faceStatus });
                }
            };

            state.personProgram
                .filter(
                    (pp) => pp.tenantId === tenantId && pp.programId === programId,
                )
                .sort(
                    (a, b) =>
                        Number(b.isPrimary) - Number(a.isPrimary) ||
                        a.createdAt.getTime() - b.createdAt.getTime(),
                )
                .forEach((pp) => push(pp.personId));

            for (const roles of [state.conductors, state.guests]) {
                roles
                    .filter(
                        (r) =>
                            r.tenantId === tenantId &&
                            r.programId === programId &&
                            r.isActive &&
                            r.personId,
                    )
                    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
                    .forEach((r) => push(r.personId));
            }
            return out;
        },

        async listPersonPhotoCandidates(tenantId, personIds) {
            const rows: PersonPhotoCandidate[] = [];
            for (const person of state.persons) {
                if (
                    person.tenantId !== tenantId ||
                    !person.isActive ||
                    !personIds.includes(person.id)
                ) {
                    continue;
                }
                // La foto que originó el embedding canónico (embedding_ref).
                const canonical = person.embeddingRef
                    ? state.faceEmbeddings.find(
                          (e) => e.id === person.embeddingRef,
                      )?.personPhotoId ?? null
                    : null;
                for (const photo of state.personPhotos) {
                    if (
                        photo.tenantId !== tenantId ||
                        photo.personId !== person.id
                    ) {
                        continue;
                    }
                    rows.push({
                        personId: person.id,
                        personName: person.name,
                        faceStatus: person.faceStatus,
                        photoId: photo.id,
                        photoData: photo.photoData,
                        mimeType: photo.mimeType,
                        isPrimary: photo.isPrimary,
                        faceDetected: photo.faceDetected,
                        canonicalPhotoId: canonical,
                        createdAt: photo.createdAt,
                    });
                }
            }
            return rows;
        },

        async listProgramRolePhotos(tenantId, programId) {
            const rows: RolePhotoCandidate[] = [];
            const collect = (
                roles: MemoryRoleRow[],
                photos: MemoryRolePhotoRow[],
                origin: 'guest' | 'conductor',
            ) => {
                const active = roles
                    .filter(
                        (r) =>
                            r.tenantId === tenantId &&
                            r.programId === programId &&
                            r.isActive &&
                            r.personId === null,
                    )
                    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
                for (const role of active) {
                    const rolePhotos = photos
                        .filter((p) => p.roleId === role.id)
                        .sort(
                            (a, b) =>
                                Number(b.isPrimary) - Number(a.isPrimary) ||
                                a.createdAt.getTime() - b.createdAt.getTime(),
                        );
                    for (const p of rolePhotos) {
                        rows.push({
                            origin,
                            roleId: role.id,
                            name: role.name,
                            photoId: p.id,
                            photoData: p.photoData,
                            mimeType: p.mimeType,
                            isPrimary: p.isPrimary,
                            createdAt: p.createdAt,
                        });
                    }
                }
            };
            // conductors primero, guests después — igual que la impl drizzle.
            collect(state.conductors, state.conductorPhotos, 'conductor');
            collect(state.guests, state.guestPhotos, 'guest');
            return rows;
        },

        async getAssetImage(tenantId, assetId) {
            const row = state.assets.find(
                (a) => a.id === assetId && a.tenantId === tenantId,
            );
            return row
                ? { id: row.id, kind: row.kind, payload: clone(row.payload) }
                : null;
        },

        async listApprovedImageAssets(tenantId) {
            return state.assets
                .filter(
                    (a) =>
                        a.tenantId === tenantId &&
                        a.kind === 'image' &&
                        a.status === 'approved',
                )
                .sort(
                    (a, b) =>
                        b.createdAt.getTime() - a.createdAt.getTime() ||
                        b.id.localeCompare(a.id),
                )
                .map((a): ImageAssetCandidate => {
                    const tx = a.transmissionId
                        ? state.transmissions.find(
                              (t) =>
                                  t.id === a.transmissionId &&
                                  t.tenantId === tenantId,
                          )
                        : undefined;
                    return {
                        id: a.id,
                        payload: clone(a.payload),
                        programId: tx?.programId ?? null,
                        createdAt: a.createdAt,
                    };
                });
        },

        async upsertImageAsset(row: ImageAssetUpsert) {
            const existing = state.assets.find(
                (a) =>
                    a.tenantId === row.tenantId &&
                    a.sourceTable === row.sourceTable &&
                    a.refId === row.refId,
            );
            const now = new Date();
            if (existing) {
                // ON CONFLICT: campos sí, status NO (igual que el ledger).
                // transmissionId se preserva si el re-registro no lo trae.
                existing.title = row.title ?? null;
                existing.payload = clone(row.payload ?? {});
                existing.transmissionId =
                    row.transmissionId ?? existing.transmissionId;
                existing.updatedAt = now;
                return { id: existing.id };
            }
            const asset: MemoryAssetRow = {
                id: nextId(),
                tenantId: row.tenantId,
                kind: 'image',
                status: 'draft',
                sourceTable: row.sourceTable,
                refId: row.refId,
                title: row.title ?? null,
                payload: clone(row.payload ?? {}),
                transmissionId: row.transmissionId ?? null,
                createdAt: now,
                updatedAt: now,
            };
            state.assets.push(asset);
            return { id: asset.id };
        },
    };

    return { store, state };
}
