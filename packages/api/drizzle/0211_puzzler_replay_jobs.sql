ALTER TABLE puzzler_version_presenters ADD COLUMN discarded_at timestamptz;
--> statement-breakpoint
CREATE TABLE puzzler_replay_jobs (
  id text PRIMARY KEY,
  game_id text NOT NULL,
  version_digest text NOT NULL REFERENCES competition_versions(digest),
  revision integer,
  source_head integer NOT NULL,
  source_head_hash text NOT NULL,
  audience text NOT NULL,
  player_id text,
  stage text NOT NULL,
  failures integer NOT NULL DEFAULT 0,
  owner_epoch text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT puzzler_replay_event_fk FOREIGN KEY (game_id, source_head)
    REFERENCES puzzler_events(game_id, sequence),
  CONSTRAINT puzzler_replay_revision_fk FOREIGN KEY (version_digest, revision)
    REFERENCES puzzler_version_presenters(version_digest, revision),
  CONSTRAINT puzzler_replay_stage CHECK (stage IN ('queued','running','ready','failed')),
  CONSTRAINT puzzler_replay_lease CHECK ((stage = 'running') = (owner_epoch IS NOT NULL)
    AND (owner_epoch IS NULL) = (lease_until IS NULL)),
  CONSTRAINT puzzler_replay_audience CHECK (audience IN ('combined','public','operator','seat')
    AND (audience = 'seat') = (player_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX puzzler_replay_claim ON puzzler_replay_jobs (stage, lease_until, created_at);
--> statement-breakpoint
CREATE INDEX puzzler_replay_recording ON puzzler_replay_jobs (game_id, source_head);
