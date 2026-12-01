-- Times the driver stamps with buttons: Start Trip (leaving the pickup) and
-- Arrive (reaching the drop-off). The time card takes in and out times from them.
ALTER TABLE "trips" ADD COLUMN IF NOT EXISTS "dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN IF NOT EXISTS "arrived_at" timestamp with time zone;
