-- Before the version-scoped index, each source had at most one install.
-- If its identity cannot be established, the CHECK aborts this migration.
UPDATE puzzler_package_jobs AS checks
SET version_digest = install.version_digest
FROM puzzler_package_jobs AS install
WHERE checks.kind = 'qualify' AND checks.version_digest IS NULL
  AND install.kind = 'install' AND install.stage = 'ready'
  AND install.source_digest = checks.source_digest AND install.base_digest = checks.base_digest;
--> statement-breakpoint
ALTER TABLE puzzler_package_jobs ADD CONSTRAINT puzzler_package_qualify_version
  CHECK (kind <> 'qualify' OR version_digest IS NOT NULL);
