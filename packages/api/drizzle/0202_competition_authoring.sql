ALTER TABLE competition_runtime_artifacts DROP CONSTRAINT competition_runtime_artifacts_kind_check;
ALTER TABLE competition_runtime_artifacts ADD CONSTRAINT competition_artifact_kind_check CHECK (kind IN ('build','runtime','renderer','author'));
--> statement-breakpoint
CREATE TABLE competition_builds (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users(id), request_id text NOT NULL, request_hash text NOT NULL,
 stage text NOT NULL, head integer NOT NULL DEFAULT 0, owner_epoch text, lease_expires_at timestamptz,
 input_object jsonb NOT NULL, checkpoint_object jsonb NOT NULL,
 version_digest text REFERENCES competition_versions(digest), trial_game_id text REFERENCES games(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT competition_build_request_unique UNIQUE(owner_id, request_id),
 CONSTRAINT competition_build_stage_check CHECK (stage IN ('designing','specifying_tests','authoring','compiling','checking','trialing','review_ready','needs_revision','interrupted','failed','cancelled')),
 CONSTRAINT competition_build_head_check CHECK (head >= 0),
 CONSTRAINT payload_10fd2b58797a_check CHECK (input_object IS NULL OR ((jsonb_typeof(input_object) = 'object' AND input_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (input_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND input_object->>'storage' = 'private-payload-v1' AND input_object->>'codec' = 'json-gzip' AND input_object->>'sha256' ~ '^[a-f0-9]{64}$' AND input_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND input_object->>'key' = 'payloads/v1/json-gzip/' || (input_object->>'sha256') AND jsonb_typeof(input_object->'byteLength') = 'number' AND (input_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(input_object->'storedByteLength') = 'number' AND (input_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
 CONSTRAINT payload_7eeea0419528_check CHECK (checkpoint_object IS NULL OR ((jsonb_typeof(checkpoint_object) = 'object' AND checkpoint_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (checkpoint_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND checkpoint_object->>'storage' = 'private-payload-v1' AND checkpoint_object->>'codec' = 'json-gzip' AND checkpoint_object->>'sha256' ~ '^[a-f0-9]{64}$' AND checkpoint_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND checkpoint_object->>'key' = 'payloads/v1/json-gzip/' || (checkpoint_object->>'sha256') AND jsonb_typeof(checkpoint_object->'byteLength') = 'number' AND (checkpoint_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(checkpoint_object->'storedByteLength') = 'number' AND (checkpoint_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
--> statement-breakpoint
CREATE TABLE competition_build_events (
 build_id text NOT NULL REFERENCES competition_builds(id), sequence integer NOT NULL, owner_epoch text NOT NULL, stage text NOT NULL,
 body_object jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(build_id,sequence),
 CONSTRAINT payload_8d3b3ce228e2_check CHECK (body_object IS NULL OR ((jsonb_typeof(body_object) = 'object' AND body_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (body_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND body_object->>'storage' = 'private-payload-v1' AND body_object->>'codec' = 'json-gzip' AND body_object->>'sha256' ~ '^[a-f0-9]{64}$' AND body_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND body_object->>'key' = 'payloads/v1/json-gzip/' || (body_object->>'sha256') AND jsonb_typeof(body_object->'byteLength') = 'number' AND (body_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(body_object->'storedByteLength') = 'number' AND (body_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
