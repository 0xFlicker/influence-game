ALTER TABLE render_jobs DROP CONSTRAINT IF EXISTS render_jobs_state_check;
--> statement-breakpoint
ALTER TABLE render_jobs ADD CONSTRAINT render_jobs_state_check CHECK (state IN ('preparing','uploading_inputs','queued','rendering','uploading','verifying','succeeded','failed','cancelled'));
--> statement-breakpoint
ALTER TABLE render_jobs ALTER COLUMN input_object DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE render_jobs DROP CONSTRAINT IF EXISTS render_jobs_input_reference;
--> statement-breakpoint
ALTER TABLE render_jobs ADD CONSTRAINT render_jobs_input_reference CHECK (input_object IS NULL OR ((
  jsonb_typeof(input_object) = 'object'
  AND input_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
  AND (input_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb
  AND input_object->>'storage' = 'private-payload-v1' AND input_object->>'codec' = 'json-gzip'
  AND input_object->>'sha256' ~ '^[a-f0-9]{64}$' AND input_object->>'storedSha256' ~ '^[a-f0-9]{64}$'
  AND input_object->>'key' = 'payloads/v1/json-gzip/' || (input_object->>'sha256')
  AND jsonb_typeof(input_object->'byteLength') = 'number' AND (input_object->>'byteLength')::bigint >= 0
  AND jsonb_typeof(input_object->'storedByteLength') = 'number' AND (input_object->>'storedByteLength')::bigint >= 0
) IS TRUE));
--> statement-breakpoint
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS prepare_input_object jsonb;
--> statement-breakpoint
ALTER TABLE render_jobs DROP CONSTRAINT IF EXISTS render_jobs_prepare_input_reference;
--> statement-breakpoint
ALTER TABLE render_jobs ADD CONSTRAINT render_jobs_prepare_input_reference CHECK (prepare_input_object IS NULL OR ((
  jsonb_typeof(prepare_input_object) = 'object'
  AND prepare_input_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
  AND (prepare_input_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb
  AND prepare_input_object->>'storage' = 'private-payload-v1' AND prepare_input_object->>'codec' = 'json-gzip'
  AND prepare_input_object->>'sha256' ~ '^[a-f0-9]{64}$' AND prepare_input_object->>'storedSha256' ~ '^[a-f0-9]{64}$'
  AND prepare_input_object->>'key' = 'payloads/v1/json-gzip/' || (prepare_input_object->>'sha256')
  AND jsonb_typeof(prepare_input_object->'byteLength') = 'number' AND (prepare_input_object->>'byteLength')::bigint >= 0
  AND jsonb_typeof(prepare_input_object->'storedByteLength') = 'number' AND (prepare_input_object->>'storedByteLength')::bigint >= 0
) IS TRUE));
--> statement-breakpoint
ALTER TABLE render_jobs DROP CONSTRAINT IF EXISTS render_jobs_input_state_check;
--> statement-breakpoint
ALTER TABLE render_jobs ADD CONSTRAINT render_jobs_input_state_check CHECK (
  (state IN ('preparing','failed','cancelled') OR input_object IS NOT NULL)
  AND (state <> 'preparing' OR prepare_input_object IS NOT NULL)
);
