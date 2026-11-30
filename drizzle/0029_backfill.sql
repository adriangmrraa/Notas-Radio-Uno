-- 0029 backfill — reconciliación gurnard→master (live-creator-platform T-12)
-- En la rama gurnard esta migración datamigraba user_tenants, persons,
-- person_photos, person_program, person_transmission, guest_dossiers.person_id,
-- assets y social_connections usando person_legacy_map. En el lineage de
-- master esas entidades ya tienen su propio backfill canónico: PC-02
-- (0007_rare_thena) crea persons con IDs determinísticos y cubre conductors/
-- guests; 0009_user_tenants_nm cubre user_tenants; PF-10 reconstruye el
-- ledger de assets por sync. Los INSERTs de gurnard apuntaban a columnas que
-- no existen en las tablas de master (persons.enrollment_status,
-- assets.type/source/content/media_refs/legacy_ref, social_connections
-- provider/platform/external_account_id) y se omiten. Quedan los backfills
-- que siguen siendo necesarios y son compatibles con el schema fusionado:
-- tenant_quotas ← usage_records, guest_dossiers.person_id y
-- person_transmission ← guests (vía guests.person_id, poblado por PC-02).
-- IDEMPOTENTE: guards NOT EXISTS / IS NULL / ON CONFLICT DO NOTHING.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. tenant_quotas ← usage_records (todos los períodos; transmissions arranca 0)
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO "tenant_quotas" ("tenant_id","period","transmissions_count","pipeline_hours","extra_transmissions","storage_mb","updated_at")
SELECT ur."tenant_id", to_char(ur."period_start", 'YYYY-MM'), 0, ur."pipeline_hours_used", 0, ur."storage_used_mb", ur."updated_at"
FROM "usage_records" ur
ON CONFLICT ("tenant_id","period") DO NOTHING;
--> statement-breakpoint

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. guest_dossiers.person_id ← guests.person_id (set por PC-02)
-- ─────────────────────────────────────────────────────────────────────────────
UPDATE "guest_dossiers" d
SET "person_id" = g."person_id"
FROM "guests" g
WHERE g."id" = d."guest_id"
	AND g."person_id" IS NOT NULL
	AND d."person_id" IS NULL;
--> statement-breakpoint

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. person_transmission ← guests con scheduled_date futura (invitado puntual)
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO "person_transmission" ("tenant_id","person_id","program_id","scheduled_date","role","created_at")
SELECT g."tenant_id", g."person_id", g."program_id", g."scheduled_date", 'guest', g."created_at"
FROM "guests" g
WHERE g."person_id" IS NOT NULL
	AND g."scheduled_date" >= CURRENT_DATE
	AND NOT EXISTS (
		SELECT 1 FROM "person_transmission" pt
		WHERE pt."person_id" = g."person_id"
			AND pt."program_id" IS NOT DISTINCT FROM g."program_id"
			AND pt."scheduled_date" = g."scheduled_date"
	);
