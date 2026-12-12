ALTER TABLE competition_versions ADD COLUMN portable_archive_object jsonb, ADD COLUMN portable_source_digest text,
  ADD CONSTRAINT payload_6588d7c5e783_check CHECK (portable_archive_object IS NULL OR ((jsonb_typeof(portable_archive_object) = 'object' AND portable_archive_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (portable_archive_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND portable_archive_object->>'storage' = 'private-payload-v1' AND portable_archive_object->>'codec' = 'binary' AND portable_archive_object->>'sha256' ~ '^[a-f0-9]{64}$' AND portable_archive_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND portable_archive_object->>'key' = 'payloads/v1/binary/' || (portable_archive_object->>'sha256') AND jsonb_typeof(portable_archive_object->'byteLength') = 'number' AND (portable_archive_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(portable_archive_object->'storedByteLength') = 'number' AND (portable_archive_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  ADD CONSTRAINT competition_portable_source_pair CHECK ((portable_archive_object IS NULL) = (portable_source_digest IS NULL));
--> statement-breakpoint
CREATE INDEX competition_portable_source_lookup ON competition_versions (portable_source_digest);
--> statement-breakpoint
ALTER TABLE puzzler_package_jobs DROP CONSTRAINT puzzler_package_job_identity;
--> statement-breakpoint
CREATE UNIQUE INDEX puzzler_package_install_identity ON puzzler_package_jobs (source_digest) WHERE kind = 'install';
--> statement-breakpoint
CREATE UNIQUE INDEX puzzler_package_qualify_identity ON puzzler_package_jobs (source_digest, version_digest) WHERE kind = 'qualify';
