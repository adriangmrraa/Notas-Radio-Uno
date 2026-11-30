-- 0026 core_t1 — reconciliación gurnard→master (live-creator-platform T-1)
-- En la rama gurnard esta migración creaba persons/person_photos/face_embeddings/
-- person_program/recording_segments/stream_recordings/transmission_segments/
-- transmissions/editorial_profiles. Esas tablas ya existen en master con su
-- propio lineage (0006_epic_c_pc01_context, 0008, 0011, 0013) y el schema
-- fusionado conserva la forma de master: los CREATE de tablas colisionadas se
-- omiten. Quedan: el valor de enum skipped_quota, las columnas nuevas sobre
-- tablas compartidas y las tablas exclusivas de gurnard.
ALTER TYPE "public"."JobExecutionStatus" ADD VALUE 'skipped_quota';--> statement-breakpoint
ALTER TABLE "job_executions" ADD COLUMN IF NOT EXISTS "transmission_id" uuid;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN IF NOT EXISTS "editorial_overrides" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE TABLE "person_appearances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transmission_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"person_id" uuid,
	"speaker_label" varchar(10),
	"source" varchar(10) NOT NULL,
	"start_ms" bigint NOT NULL,
	"end_ms" bigint NOT NULL,
	"confidence" numeric(4, 3),
	"bbox" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "person_transmission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"transmission_id" uuid,
	"program_id" uuid,
	"scheduled_date" date,
	"role" varchar(20) DEFAULT 'guest' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "editorial_profile_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "editorial_profile_versions_profile_id_version_unique" UNIQUE("profile_id","version")
);
--> statement-breakpoint
ALTER TABLE "job_executions" ADD CONSTRAINT "job_executions_transmission_id_transmissions_id_fk" FOREIGN KEY ("transmission_id") REFERENCES "public"."transmissions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_appearances" ADD CONSTRAINT "person_appearances_transmission_id_transmissions_id_fk" FOREIGN KEY ("transmission_id") REFERENCES "public"."transmissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_appearances" ADD CONSTRAINT "person_appearances_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_appearances" ADD CONSTRAINT "person_appearances_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_transmission" ADD CONSTRAINT "person_transmission_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_transmission" ADD CONSTRAINT "person_transmission_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_transmission" ADD CONSTRAINT "person_transmission_transmission_id_transmissions_id_fk" FOREIGN KEY ("transmission_id") REFERENCES "public"."transmissions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_transmission" ADD CONSTRAINT "person_transmission_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "editorial_profile_versions" ADD CONSTRAINT "editorial_profile_versions_profile_id_editorial_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."editorial_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "editorial_profile_versions" ADD CONSTRAINT "editorial_profile_versions_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "person_appearances_transmission_id_idx" ON "person_appearances" USING btree ("transmission_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "person_appearances_tenant_id_person_id_idx" ON "person_appearances" USING btree ("tenant_id","person_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "person_transmission_tenant_id_scheduled_date_idx" ON "person_transmission" USING btree ("tenant_id","scheduled_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "person_transmission_tenant_id_transmission_id_idx" ON "person_transmission" USING btree ("tenant_id","transmission_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "person_transmission_person_id_transmission_id_unique" ON "person_transmission" USING btree ("person_id","transmission_id") WHERE "person_transmission"."transmission_id" is not null;--> statement-breakpoint
