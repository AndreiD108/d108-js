// The child process of secrets.cases.ts: waits for the start time in SECRETS_CHILD_START, then
// saves SECRETS_CHILD_VALUE under "k" in the store of the app secrets-child-test.
import { openSecrets } from "../../src/secrets/secrets.ts";

const start = Number(process.env.SECRETS_CHILD_START);
while (Date.now() < start) {
	// Both children leave this loop in the same millisecond, so their first saves race.
}
await openSecrets({ name: "secrets-child-test", prefix: "" }, "pp-k7q2m4x9wb").save("k", process.env.SECRETS_CHILD_VALUE ?? "");
