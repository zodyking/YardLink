-- Boxes that lost their side of the chassis link while the chassis still says
-- it carries them: point the box back at that chassis.
UPDATE "containers" AS c
SET "current_chassis_id" = ch."id"
FROM "chassis" AS ch
WHERE ch."current_container_id" = c."id"
  AND ch."company_id" = c."company_id"
  AND ch."deleted_at" IS NULL
  AND c."current_chassis_id" IS NULL
  AND c."deleted_at" IS NULL;
