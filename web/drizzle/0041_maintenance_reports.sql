-- Maintenance reports: a driver's vehicle inspection, its defects, the
-- repair ticket's history and the photos of damage and repairs.
CREATE TABLE IF NOT EXISTS "maintenance_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"driver_id" uuid NOT NULL,
	"reported_by_user_id" uuid,
	"driver_name" text NOT NULL,
	"inspection_type" text NOT NULL,
	"inspected_at" timestamp with time zone NOT NULL,
	"tractor_number" text,
	"chassis_number" text,
	"container_number" text,
	"odometer" integer,
	"location_text" text,
	"latitude" numeric(10, 7),
	"longitude" numeric(10, 7),
	"zones_checked" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"safe_to_operate" boolean NOT NULL,
	"signature_name" text NOT NULL,
	"certified_at" timestamp with time zone NOT NULL,
	"notes" text,
	"status" text NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "maintenance_defects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"report_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"unit" text NOT NULL,
	"zone_id" text NOT NULL,
	"item_id" text NOT NULL,
	"zone_label" text NOT NULL,
	"item_label" text NOT NULL,
	"position" text,
	"defect" text NOT NULL,
	"severity" text NOT NULL,
	"notes" text,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"reopen_count" integer DEFAULT 0 NOT NULL,
	"repaired_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "maintenance_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"report_id" uuid NOT NULL,
	"defect_id" uuid,
	"action" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"note" text,
	"actor_user_id" uuid,
	"actor_name" text NOT NULL,
	"actor_role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "maintenance_photos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"uploaded_by_user_id" uuid,
	"report_id" uuid,
	"defect_id" uuid,
	"update_id" uuid,
	"storage_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "maintenance_reports" ADD CONSTRAINT "maintenance_reports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_reports" ADD CONSTRAINT "maintenance_reports_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_reports" ADD CONSTRAINT "maintenance_reports_reported_by_user_id_users_id_fk" FOREIGN KEY ("reported_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
 ALTER TABLE "maintenance_defects" ADD CONSTRAINT "maintenance_defects_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_defects" ADD CONSTRAINT "maintenance_defects_report_id_maintenance_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."maintenance_reports"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_updates" ADD CONSTRAINT "maintenance_updates_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_updates" ADD CONSTRAINT "maintenance_updates_report_id_maintenance_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."maintenance_reports"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_updates" ADD CONSTRAINT "maintenance_updates_defect_id_maintenance_defects_id_fk" FOREIGN KEY ("defect_id") REFERENCES "public"."maintenance_defects"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_updates" ADD CONSTRAINT "maintenance_updates_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
 ALTER TABLE "maintenance_photos" ADD CONSTRAINT "maintenance_photos_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_photos" ADD CONSTRAINT "maintenance_photos_uploaded_by_user_id_users_id_fk" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
 ALTER TABLE "maintenance_photos" ADD CONSTRAINT "maintenance_photos_report_id_maintenance_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."maintenance_reports"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_photos" ADD CONSTRAINT "maintenance_photos_defect_id_maintenance_defects_id_fk" FOREIGN KEY ("defect_id") REFERENCES "public"."maintenance_defects"("id") ON DELETE cascade ON UPDATE no action;
 ALTER TABLE "maintenance_photos" ADD CONSTRAINT "maintenance_photos_update_id_maintenance_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."maintenance_updates"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "maintenance_reports_company_seq_key" ON "maintenance_reports" USING btree ("company_id","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "maintenance_reports_company_idx" ON "maintenance_reports" USING btree ("company_id","status","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "maintenance_reports_driver_idx" ON "maintenance_reports" USING btree ("driver_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "maintenance_defects_report_number_key" ON "maintenance_defects" USING btree ("report_id","number");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "maintenance_defects_company_idx" ON "maintenance_defects" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "maintenance_updates_report_idx" ON "maintenance_updates" USING btree ("report_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "maintenance_photos_report_idx" ON "maintenance_photos" USING btree ("report_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "maintenance_photos_uploader_idx" ON "maintenance_photos" USING btree ("uploaded_by_user_id","created_at");
