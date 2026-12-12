ALTER TABLE provider_call_attempts
  ADD COLUMN response_capture_object jsonb,
  ADD COLUMN response_capture_hash text,
  ADD COLUMN response_captured_at text,
  ADD COLUMN decoded_candidate_object jsonb,
  ADD COLUMN candidate_hash text,
  ADD COLUMN validation_claim_id text,
  ADD COLUMN validation_owner_epoch text;
ALTER TABLE provider_call_attempts DROP CONSTRAINT provider_call_attempts_status_check;
ALTER TABLE provider_call_attempts ADD CONSTRAINT provider_call_attempts_status_check CHECK (status IN ('reserved','indeterminate','response_captured','pending_validation','terminal'));
ALTER TABLE provider_call_attempts DROP CONSTRAINT provider_call_attempts_terminal_shape_check;
ALTER TABLE provider_call_attempts ADD CONSTRAINT provider_call_attempts_terminal_shape_check CHECK (
  (status='reserved' AND terminal_hash IS NULL AND indeterminate_at IS NULL AND indeterminate_reason IS NULL AND completed_at IS NULL AND outcome_kind IS NULL AND disposition IS NULL)
  OR (status='indeterminate' AND terminal_hash IS NULL AND indeterminate_at IS NOT NULL AND indeterminate_reason='owner_lost_before_terminal' AND completed_at IS NULL AND outcome_kind IS NULL AND disposition IS NULL)
  OR (status IN ('response_captured','pending_validation') AND terminal_hash IS NULL AND completed_at IS NOT NULL AND outcome_kind IS NULL AND disposition IS NULL AND latency_ms >= 0)
  OR (status='terminal' AND terminal_hash IS NOT NULL AND completed_at IS NOT NULL AND outcome_kind IS NOT NULL AND disposition IS NOT NULL AND latency_ms >= 0)
);
ALTER TABLE provider_call_attempts ADD CONSTRAINT provider_call_attempts_capture_shape_check CHECK (
  ((response_capture_object IS NULL AND response_capture_hash IS NULL AND response_captured_at IS NULL)
    OR (response_capture_object IS NOT NULL AND response_capture_hash ~ '^sha256:[a-f0-9]{64}$' AND response_captured_at IS NOT NULL))
  AND ((decoded_candidate_object IS NULL AND candidate_hash IS NULL)
    OR (response_capture_object IS NOT NULL AND decoded_candidate_object IS NOT NULL AND candidate_hash ~ '^sha256:[a-f0-9]{64}$'))
  AND ((validation_claim_id IS NULL AND validation_owner_epoch IS NULL)
    OR (response_capture_object IS NOT NULL AND validation_claim_id IS NOT NULL AND validation_owner_epoch IS NOT NULL))
  AND (status NOT IN ('response_captured','pending_validation') OR response_capture_object IS NOT NULL)
  AND (status <> 'pending_validation' OR (decoded_candidate_object IS NOT NULL AND validation_claim_id IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE provider_call_attempts ADD CONSTRAINT payload_b9a9190182e8_check CHECK (response_capture_object IS NULL OR ((
  jsonb_typeof(response_capture_object)='object' AND response_capture_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
  AND (response_capture_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'])='{}'::jsonb
  AND response_capture_object->>'storage'='private-payload-v1' AND response_capture_object->>'codec'='json-gzip'
  AND response_capture_object->>'sha256' ~ '^[a-f0-9]{64}$' AND response_capture_object->>'storedSha256' ~ '^[a-f0-9]{64}$'
  AND response_capture_object->>'key'='payloads/v1/json-gzip/' || (response_capture_object->>'sha256')
  AND jsonb_typeof(response_capture_object->'byteLength')='number' AND (response_capture_object->>'byteLength')::bigint >= 0
  AND jsonb_typeof(response_capture_object->'storedByteLength')='number' AND (response_capture_object->>'storedByteLength')::bigint >= 0
) IS TRUE));
--> statement-breakpoint
ALTER TABLE provider_call_attempts ADD CONSTRAINT payload_e9e215699268_check CHECK (decoded_candidate_object IS NULL OR ((
  jsonb_typeof(decoded_candidate_object)='object' AND decoded_candidate_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
  AND (decoded_candidate_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength'])='{}'::jsonb
  AND decoded_candidate_object->>'storage'='private-payload-v1' AND decoded_candidate_object->>'codec'='json-gzip'
  AND decoded_candidate_object->>'sha256' ~ '^[a-f0-9]{64}$' AND decoded_candidate_object->>'storedSha256' ~ '^[a-f0-9]{64}$'
  AND decoded_candidate_object->>'key'='payloads/v1/json-gzip/' || (decoded_candidate_object->>'sha256')
  AND jsonb_typeof(decoded_candidate_object->'byteLength')='number' AND (decoded_candidate_object->>'byteLength')::bigint >= 0
  AND jsonb_typeof(decoded_candidate_object->'storedByteLength')='number' AND (decoded_candidate_object->>'storedByteLength')::bigint >= 0
) IS TRUE));
