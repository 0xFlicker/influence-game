CREATE TABLE puzzler_presentation_feedback (
  id text PRIMARY KEY,
  actor_id text NOT NULL REFERENCES users(id),
  request_id text NOT NULL,
  request_hash text NOT NULL,
  version_digest text NOT NULL REFERENCES competition_versions(digest),
  game_id text NOT NULL REFERENCES puzzler_matches(game_id),
  input_object jsonb NOT NULL,
  candidate_object jsonb,
  evidence_object jsonb,
  status text NOT NULL,
  owner_epoch text,
  lease_expires_at timestamptz,
  revision_id text,
  failure text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT puzzler_feedback_status_check CHECK (status IN ('queued','running','ready','failed')),
  CONSTRAINT puzzler_feedback_request_unique UNIQUE (actor_id, request_id),
  CONSTRAINT payload_11cd0a268456_check CHECK (input_object IS NULL OR ((jsonb_typeof(input_object) = 'object' AND input_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (input_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND input_object->>'storage' = 'private-payload-v1' AND input_object->>'codec' = 'json-gzip' AND input_object->>'sha256' ~ '^[a-f0-9]{64}$' AND input_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND input_object->>'key' = 'payloads/v1/json-gzip/' || (input_object->>'sha256') AND jsonb_typeof(input_object->'byteLength') = 'number' AND (input_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(input_object->'storedByteLength') = 'number' AND (input_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  CONSTRAINT payload_e599add4c9a2_check CHECK (candidate_object IS NULL OR ((jsonb_typeof(candidate_object) = 'object' AND candidate_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (candidate_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND candidate_object->>'storage' = 'private-payload-v1' AND candidate_object->>'codec' = 'json-gzip' AND candidate_object->>'sha256' ~ '^[a-f0-9]{64}$' AND candidate_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND candidate_object->>'key' = 'payloads/v1/json-gzip/' || (candidate_object->>'sha256') AND jsonb_typeof(candidate_object->'byteLength') = 'number' AND (candidate_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(candidate_object->'storedByteLength') = 'number' AND (candidate_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  CONSTRAINT payload_4231a6b080a1_check CHECK (evidence_object IS NULL OR ((jsonb_typeof(evidence_object) = 'object' AND evidence_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (evidence_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND evidence_object->>'storage' = 'private-payload-v1' AND evidence_object->>'codec' = 'json-gzip' AND evidence_object->>'sha256' ~ '^[a-f0-9]{64}$' AND evidence_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND evidence_object->>'key' = 'payloads/v1/json-gzip/' || (evidence_object->>'sha256') AND jsonb_typeof(evidence_object->'byteLength') = 'number' AND (evidence_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(evidence_object->'storedByteLength') = 'number' AND (evidence_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
--> statement-breakpoint
CREATE INDEX puzzler_feedback_version_idx ON puzzler_presentation_feedback(version_digest, created_at);
--> statement-breakpoint
CREATE INDEX puzzler_feedback_claim_idx ON puzzler_presentation_feedback(status, lease_expires_at, created_at);
