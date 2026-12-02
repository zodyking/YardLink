-- The company runs only 20' and 40' high cubes. Every stored size folds into
-- one of the two: 20-foot boxes (20' dry, tank) to HC_20, the rest to HC_40.
ALTER TABLE "containers" ALTER COLUMN "equipment_type" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "public"."equipment_type" RENAME TO "equipment_type_old";--> statement-breakpoint
CREATE TYPE "public"."equipment_type" AS ENUM('HC_20', 'HC_40');--> statement-breakpoint
ALTER TABLE "containers" ALTER COLUMN "equipment_type" TYPE "public"."equipment_type" USING (
  CASE WHEN "equipment_type"::text IN ('DRY_20', 'TANK') THEN 'HC_20' ELSE 'HC_40' END
)::"public"."equipment_type";--> statement-breakpoint
ALTER TABLE "containers" ALTER COLUMN "equipment_type" SET DEFAULT 'HC_40';--> statement-breakpoint
DROP TYPE "public"."equipment_type_old";
