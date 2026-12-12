// Loaded explicitly by deterministic browser harnesses; production never imports this module.
import { setPublicIdentityModeratorForTests } from "../services/public-identity-moderation.js";

if (!process.env.DATABASE_URL) {
  throw new Error("Missing isolated test database");
}
const databaseName = new URL(process.env.DATABASE_URL).pathname.slice(1);
if (!/^influence_e2e_[a-zA-Z0-9_]+$/.test(databaseName)) {
  throw new Error("Deterministic public-identity moderation stub requires an isolated E2E database");
}
setPublicIdentityModeratorForTests(async () => ({ status: "allowed" }));
