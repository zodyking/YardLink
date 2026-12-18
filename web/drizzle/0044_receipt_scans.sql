ALTER TABLE "fuel_receipts" ADD COLUMN "original_storage_key" text;--> statement-breakpoint
ALTER TABLE "fuel_receipts" ADD COLUMN "scan_version" text;--> statement-breakpoint
ALTER TABLE "fuel_receipts" ADD COLUMN "scan_issues" jsonb DEFAULT '[]'::jsonb NOT NULL;
