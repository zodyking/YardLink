-- The feed also reports how fast traffic is moving and its own one-word read
-- of the lane ("light traffic"); kept with each reading. Older rows have none.
ALTER TABLE "bridge_crossing_snapshots" ADD COLUMN "speed_mph" integer;--> statement-breakpoint
ALTER TABLE "bridge_crossing_snapshots" ADD COLUMN "typical_speed_mph" integer;--> statement-breakpoint
ALTER TABLE "bridge_crossing_snapshots" ADD COLUMN "status_text" text;
