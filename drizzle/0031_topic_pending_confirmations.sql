-- 0031 topic_pending_confirmations — estado de la confirmación en 2 fases
-- del análisis de temas (topicAnalysisService). Idempotente: IF NOT EXISTS /
-- guards DO $$ ... EXCEPTION para constraints.
CREATE TABLE IF NOT EXISTS "topic_pending_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"transmission_id" uuid,
	"topic" varchar(500) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "topic_pending_confirmations" ADD CONSTRAINT "topic_pending_confirmations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "topic_pending_confirmations" ADD CONSTRAINT "topic_pending_confirmations_transmission_id_transmissions_id_fk" FOREIGN KEY ("transmission_id") REFERENCES "public"."transmissions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "topic_pending_confirmations_tenant_idx" ON "topic_pending_confirmations" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "topic_pending_confirmations_scope_idx" ON "topic_pending_confirmations" USING btree ("tenant_id","transmission_id");
