ALTER TABLE "account_deletion_tasks" DROP CONSTRAINT IF EXISTS "account_deletion_tasks_provider_check";
--> statement-breakpoint
ALTER TABLE "account_deletion_tasks"
  ADD CONSTRAINT "account_deletion_tasks_provider_check"
  CHECK ("provider" IN ('clerk', 'privy', 'posthog', 'watch_state', 'stripe_subscription'))
  NOT VALID;
--> statement-breakpoint
ALTER TABLE "account_deletion_tasks"
  VALIDATE CONSTRAINT "account_deletion_tasks_provider_check";
