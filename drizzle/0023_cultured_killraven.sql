CREATE TABLE "live_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"transmission_id" uuid NOT NULL,
	"platform" varchar(20) NOT NULL,
	"external_id" varchar(160),
	"author" varchar(255),
	"author_id" varchar(160),
	"text" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"offset_ms" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_chat_segment_stats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"transmission_id" uuid NOT NULL,
	"window_start_ms" bigint NOT NULL,
	"window_end_ms" bigint NOT NULL,
	"msg_count" integer NOT NULL,
	"unique_authors" integer DEFAULT 0 NOT NULL,
	"emote_density" real DEFAULT 0 NOT NULL,
	"repeated_phrase_count" integer DEFAULT 0 NOT NULL,
	"top_authors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"spike" boolean DEFAULT false NOT NULL,
	"z_score" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "live_chat_messages" ADD CONSTRAINT "live_chat_messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_chat_messages" ADD CONSTRAINT "live_chat_messages_transmission_id_transmissions_id_fk" FOREIGN KEY ("transmission_id") REFERENCES "public"."transmissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_chat_segment_stats" ADD CONSTRAINT "live_chat_segment_stats_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_chat_segment_stats" ADD CONSTRAINT "live_chat_segment_stats_transmission_id_transmissions_id_fk" FOREIGN KEY ("transmission_id") REFERENCES "public"."transmissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "live_chat_messages_dedupe_idx" ON "live_chat_messages" USING btree ("transmission_id","platform","external_id");--> statement-breakpoint
CREATE INDEX "live_chat_messages_tenant_tx_sent_idx" ON "live_chat_messages" USING btree ("tenant_id","transmission_id","sent_at");--> statement-breakpoint
CREATE INDEX "live_chat_messages_tx_offset_idx" ON "live_chat_messages" USING btree ("transmission_id","offset_ms");--> statement-breakpoint
CREATE UNIQUE INDEX "live_chat_segment_stats_tx_window_idx" ON "live_chat_segment_stats" USING btree ("transmission_id","window_start_ms");--> statement-breakpoint
CREATE INDEX "live_chat_segment_stats_tenant_tx_window_idx" ON "live_chat_segment_stats" USING btree ("tenant_id","transmission_id","window_start_ms");