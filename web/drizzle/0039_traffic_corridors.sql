CREATE TABLE "traffic_corridors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"origin" jsonb NOT NULL,
	"destination" jsonb NOT NULL,
	"via" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"geometry" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"length_meters" integer DEFAULT 0 NOT NULL,
	"truck_free_flow_seconds" integer DEFAULT 0 NOT NULL,
	"route_profile_key" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"source" text DEFAULT 'GOOGLE' NOT NULL,
	"engine_corridor_id" integer,
	"sensor_matches" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sensor_coverage" real,
	"created_by_user_id" uuid,
	"last_polled_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "traffic_corridors" ADD CONSTRAINT "traffic_corridors_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "traffic_corridors" ADD CONSTRAINT "traffic_corridors_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "traffic_corridors_company_idx" ON "traffic_corridors" USING btree ("company_id");
--> statement-breakpoint
CREATE TABLE "traffic_corridor_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"corridor_id" uuid NOT NULL,
	"travel_time_seconds" integer NOT NULL,
	"static_seconds" integer NOT NULL,
	"truck_eta_seconds" integer NOT NULL,
	"delay_seconds" integer DEFAULT 0 NOT NULL,
	"distance_meters" integer DEFAULT 0 NOT NULL,
	"level" integer DEFAULT 1 NOT NULL,
	"segments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text DEFAULT 'GOOGLE' NOT NULL,
	"coverage" real,
	"incidents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"incident_status" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "traffic_corridor_snapshots" ADD CONSTRAINT "traffic_corridor_snapshots_corridor_id_traffic_corridors_id_fk" FOREIGN KEY ("corridor_id") REFERENCES "public"."traffic_corridors"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "traffic_corridor_snapshots_corridor_idx" ON "traffic_corridor_snapshots" USING btree ("corridor_id","recorded_at");
--> statement-breakpoint
CREATE INDEX "traffic_corridor_snapshots_recorded_idx" ON "traffic_corridor_snapshots" USING btree ("recorded_at");
