DROP TRIGGER IF EXISTS "address_roles_archive_read_only" ON "address_roles";
--> statement-breakpoint
DROP TABLE IF EXISTS "address_roles";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "reject_legacy_role_mutation"();
