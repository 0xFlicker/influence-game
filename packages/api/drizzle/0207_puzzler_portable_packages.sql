CREATE TABLE puzzler_package_jobs (
  id text PRIMARY KEY,
  kind text NOT NULL CONSTRAINT puzzler_package_job_kind CHECK (kind IN ('install','qualify')),
  stage text NOT NULL CONSTRAINT puzzler_package_job_stage CHECK (stage IN ('queued','running','ready','failed')),
  actor_id text NOT NULL REFERENCES users(id),
  source_digest text NOT NULL,
  base_digest text NOT NULL,
  archive_object jsonb NOT NULL,
  version_digest text REFERENCES competition_versions(digest),
  game_id text REFERENCES puzzler_matches(game_id),
  evidence_object jsonb,
  error text,
  lease text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT puzzler_package_job_identity UNIQUE(kind, source_digest),
  CONSTRAINT payload_bb611c982127_check CHECK (archive_object IS NULL OR ((jsonb_typeof(archive_object) = 'object' AND archive_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (archive_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND archive_object->>'storage' = 'private-payload-v1' AND archive_object->>'codec' = 'binary' AND archive_object->>'sha256' ~ '^[a-f0-9]{64}$' AND archive_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND archive_object->>'key' = 'payloads/v1/binary/' || (archive_object->>'sha256') AND jsonb_typeof(archive_object->'byteLength') = 'number' AND (archive_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(archive_object->'storedByteLength') = 'number' AND (archive_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  CONSTRAINT payload_073758f5b412_check CHECK (evidence_object IS NULL OR ((jsonb_typeof(evidence_object) = 'object' AND evidence_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (evidence_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND evidence_object->>'storage' = 'private-payload-v1' AND evidence_object->>'codec' = 'json-gzip' AND evidence_object->>'sha256' ~ '^[a-f0-9]{64}$' AND evidence_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND evidence_object->>'key' = 'payloads/v1/json-gzip/' || (evidence_object->>'sha256') AND jsonb_typeof(evidence_object->'byteLength') = 'number' AND (evidence_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(evidence_object->'storedByteLength') = 'number' AND (evidence_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
--> statement-breakpoint
CREATE INDEX puzzler_package_job_claim ON puzzler_package_jobs (stage, lease_until, created_at);
--> statement-breakpoint
CREATE INDEX puzzler_package_job_version ON puzzler_package_jobs (version_digest, kind);
--> statement-breakpoint
CREATE INDEX puzzler_package_job_base ON puzzler_package_jobs (base_digest, kind);
