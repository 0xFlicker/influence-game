CREATE TABLE puzzler_presentation_revisions (
  game_id text NOT NULL REFERENCES puzzler_matches(game_id),
  revision integer NOT NULL,
  label text NOT NULL,
  actor_id text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  head_hash text NOT NULL,
  original_source_digest text NOT NULL,
  source_digest text NOT NULL,
  renderer_digest text NOT NULL REFERENCES competition_runtime_artifacts(digest),
  presenter_digest text NOT NULL,
  source_object jsonb NOT NULL,
  authoring_object jsonb NOT NULL,
  presenter_object jsonb NOT NULL,
  PRIMARY KEY (game_id, revision),
  CONSTRAINT puzzler_revision_number_check CHECK (revision > 0),
  CONSTRAINT payload_708de7bf47ae_check CHECK (source_object IS NULL OR ((jsonb_typeof(source_object) = 'object' AND source_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (source_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND source_object->>'storage' = 'private-payload-v1' AND source_object->>'codec' = 'json-gzip' AND source_object->>'sha256' ~ '^[a-f0-9]{64}$' AND source_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND source_object->>'key' = 'payloads/v1/json-gzip/' || (source_object->>'sha256') AND jsonb_typeof(source_object->'byteLength') = 'number' AND (source_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(source_object->'storedByteLength') = 'number' AND (source_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  CONSTRAINT payload_ff0aac85d84e_check CHECK (authoring_object IS NULL OR ((jsonb_typeof(authoring_object) = 'object' AND authoring_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (authoring_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND authoring_object->>'storage' = 'private-payload-v1' AND authoring_object->>'codec' = 'json-gzip' AND authoring_object->>'sha256' ~ '^[a-f0-9]{64}$' AND authoring_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND authoring_object->>'key' = 'payloads/v1/json-gzip/' || (authoring_object->>'sha256') AND jsonb_typeof(authoring_object->'byteLength') = 'number' AND (authoring_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(authoring_object->'storedByteLength') = 'number' AND (authoring_object->>'storedByteLength')::bigint >= 0) IS TRUE)),
  CONSTRAINT payload_234fb5752d88_check CHECK (presenter_object IS NULL OR ((jsonb_typeof(presenter_object) = 'object' AND presenter_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'] AND (presenter_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb AND presenter_object->>'storage' = 'private-payload-v1' AND presenter_object->>'codec' = 'binary' AND presenter_object->>'sha256' ~ '^[a-f0-9]{64}$' AND presenter_object->>'storedSha256' ~ '^[a-f0-9]{64}$' AND presenter_object->>'key' = 'payloads/v1/binary/' || (presenter_object->>'sha256') AND jsonb_typeof(presenter_object->'byteLength') = 'number' AND (presenter_object->>'byteLength')::bigint >= 0 AND jsonb_typeof(presenter_object->'storedByteLength') = 'number' AND (presenter_object->>'storedByteLength')::bigint >= 0) IS TRUE))
);
--> statement-breakpoint
CREATE INDEX puzzler_revision_source_idx ON puzzler_presentation_revisions (game_id, source_digest);
--> statement-breakpoint
CREATE TABLE puzzler_presentation_publications (
  game_id text NOT NULL REFERENCES puzzler_matches(game_id),
  generation integer NOT NULL,
  revision integer,
  actor_id text NOT NULL REFERENCES users(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, generation),
  CONSTRAINT puzzler_publication_revision_fk FOREIGN KEY (game_id, revision) REFERENCES puzzler_presentation_revisions(game_id, revision),
  CONSTRAINT puzzler_publication_generation_check CHECK (generation > 0)
);
