// The one check that a lane ran where it claims: make test under Bun, make test-node under Node.
import type { Suite } from "../../../test/suite.ts";

export function cases({ runtime, test, expect }: Suite): void {
	test(`the ${runtime} entry runs under ${runtime}`, () => {
		expect(process.versions.bun === undefined ? "node" : "bun").toBe(runtime);
	});
}
