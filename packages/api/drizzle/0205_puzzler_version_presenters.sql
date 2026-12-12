CREATE TABLE puzzler_version_presenters (
  version_digest text NOT NULL REFERENCES competition_versions(digest),
  revision integer NOT NULL,
  label text NOT NULL,
  actor_id text NOT NULL REFERENCES users(id),
  feedback_job_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  renderer_digest text NOT NULL REFERENCES competition_runtime_artifacts(digest),
  presenter_digest text NOT NULL,
  authoring_object jsonb NOT NULL,
  presenter_object jsonb NOT NULL,
  PRIMARY KEY (version_digest, revision),
  CONSTRAINT puzzler_version_presenter_feedback_unique UNIQUE (version_digest, feedback_job_id),
  CONSTRAINT puzzler_version_presenter_revision_check CHECK (revision > 0),
  CONSTRAINT payload_d25558412017_check CHECK (authoring_object IS NULL OR ((jsonb_typeof(authoring_object) = 'object' AND authoring_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (authoring_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND authoring_object->>'storage' = 'private-payload-v1' AND authoring_object->>'codec' = 'json-gzip' AND authoring_object->>'sha256' ~ '^[a-f0-9]{64}$' AND authoring_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND authoring_object->>'key' = 'payloads/v1/json-gzip/' || (authoring_object->>'sha256') AND jsonb_typeof(authoring_object->'byteLength') = 'number' AND (authoring_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(authoring_object->'storedByteLength') = 'number' AND (authoring_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  CONSTRAINT payload_2868bc79607c_check CHECK (presenter_object IS NULL OR ((jsonb_typeof(presenter_object) = 'object' AND presenter_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (presenter_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND presenter_object->>'storage' = 'private-payload-v1' AND presenter_object->>'codec' = 'binary' AND presenter_object->>'sha256' ~ '^[a-f0-9]{64}$' AND presenter_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND presenter_object->>'key' = 'payloads/v1/binary/' || (presenter_object->>'sha256') AND jsonb_typeof(presenter_object->'byteLength') = 'number' AND (presenter_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(presenter_object->'storedByteLength') = 'number' AND (presenter_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
--> statement-breakpoint
CREATE TABLE puzzler_version_publications (
  version_digest text NOT NULL REFERENCES competition_versions(digest),
  generation integer NOT NULL,
  revision integer,
  actor_id text NOT NULL REFERENCES users(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version_digest, generation),
  CONSTRAINT puzzler_version_publication_fk FOREIGN KEY (version_digest, revision) REFERENCES puzzler_version_presenters(version_digest, revision),
  CONSTRAINT puzzler_version_publication_generation_check CHECK (generation > 0)
);
--> statement-breakpoint
CREATE TABLE puzzler_presenter_sources (
  game_id text NOT NULL REFERENCES puzzler_matches(game_id),
  version_digest text NOT NULL,
  revision integer NOT NULL,
  audience_key text NOT NULL,
  source_head integer NOT NULL,
  source_head_hash text NOT NULL,
  source_digest text NOT NULL,
  body_object jsonb NOT NULL,
  PRIMARY KEY (game_id, version_digest, revision, audience_key, source_head),
  CONSTRAINT puzzler_presenter_source_fk FOREIGN KEY (version_digest, revision) REFERENCES puzzler_version_presenters(version_digest, revision),
  CONSTRAINT payload_e32110f6771f_check CHECK (body_object IS NULL OR ((jsonb_typeof(body_object) = 'object' AND body_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (body_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND body_object->>'storage' = 'private-payload-v1' AND body_object->>'codec' = 'json-gzip' AND body_object->>'sha256' ~ '^[a-f0-9]{64}$' AND body_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND body_object->>'key' = 'payloads/v1/json-gzip/' || (body_object->>'sha256') AND jsonb_typeof(body_object->'byteLength') = 'number' AND (body_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(body_object->'storedByteLength') = 'number' AND (body_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
--> statement-breakpoint
CREATE INDEX puzzler_presenter_source_pin_idx ON puzzler_presenter_sources(game_id, audience_key, source_digest);
