import type { Suite } from "../../test/suite.ts";
import { createIdentity, envPrefix, envPrefixFor } from "./identity.ts";

export function cases({ describe, test, expect }: Suite): void {
	describe("identity", () => {
		test("createIdentity fills every field", () => {
			const id = createIdentity("myapp");
			expect(id.name).toBe("myapp");
			expect(id.instanceId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
			expect(id.pid).toBe(process.pid);
			expect(id.version).not.toBe("");
			expect(id.prefix).toBe("");
			expect(createIdentity("myapp").instanceId).not.toBe(id.instanceId);
		});

		test("the environment prefix is derived from the name unless one is set", () => {
			expect(envPrefix(createIdentity("my-app"))).toBe("MY_APP_");
			expect(envPrefix(createIdentity("myapp", { prefix: "MY" }))).toBe("MY_");
			expect(envPrefixFor("a-b-c")).toBe("A_B_C_");
		});

		test("a bad service name throws", () => {
			for (const name of ["", "MyApp", "my_app", "-x", "a.b", "a".repeat(64)]) {
				expect(() => createIdentity(name)).toThrow(/service\.name must match/);
			}
			expect(createIdentity("a".repeat(63)).name).toHaveLength(63);
		});
	});
}
