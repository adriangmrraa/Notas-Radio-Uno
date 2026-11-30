-- 0028 publish_t3 — reconciliación gurnard→master (publish T-3)
-- En la rama gurnard esta migración creaba assets, publish_jobs,
-- social_connections, asset_persons e image_models, más la columna
-- guest_dossiers.person_id. assets, publish_jobs y social_connections ya
-- existen en master con su propia forma (PF-07/PG-04/PG-05: assets ledger,
-- publish_jobs de Zernio, social_connections de Zernio) y el schema fusionado
-- conserva la de master: esos CREATE/ALTER/índices se omiten. Quedan las
-- tablas exclusivas de gurnard y la columna person_id.
CREATE TABLE "asset_persons" (
	"asset_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"role" varchar(10) NOT NULL,
	CONSTRAINT "asset_persons_asset_id_person_id_role_pk" PRIMARY KEY("asset_id","person_id","role")
);
--> statement-breakpoint
CREATE TABLE "image_models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" varchar(50) NOT NULL,
	"provider" varchar(30),
	"display_name" varchar(100),
	"capabilities" jsonb,
	"cost_per_image" numeric(10, 5),
	"is_enabled" boolean DEFAULT true NOT NULL,
	"plan_gating" jsonb,
	"sort_order" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "image_models_key_unique" UNIQUE("key")
);
--> statement-breakpoint
ALTER TABLE "guest_dossiers" ADD COLUMN IF NOT EXISTS "person_id" uuid;--> statement-breakpoint
ALTER TABLE "asset_persons" ADD CONSTRAINT "asset_persons_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_persons" ADD CONSTRAINT "asset_persons_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_persons_person_id_idx" ON "asset_persons" USING btree ("person_id");--> statement-breakpoint
ALTER TABLE "guest_dossiers" ADD CONSTRAINT "guest_dossiers_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE set null ON UPDATE no action;
