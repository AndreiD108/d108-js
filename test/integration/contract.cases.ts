// The files under contract/ are copies. This fails while one differs from its source in the
// contract repo, which is checked out beside this one.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Suite } from "../suite.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const contract = join(repo, "..", "d108");

const COPIES: [copy: string, source: string][] = [
	["contract/cases.json", "golden/cases.json"],
	["contract/secrets.json", "golden/secrets.json"],
	["contract/log-line.schema.json", "schema/log-line.schema.json"],
];

export function cases({ describe, test, expect }: Suite): void {
	describe("contract copies [missing: the d108 checkout at ../d108]", () => {
		for (const [copy, source] of COPIES) {
			test.skipIf(!existsSync(join(contract, "contract.md")))(`${copy} equals ../d108/${source}`, () => {
				const ours = readFileSync(join(repo, copy), "utf8");
				const theirs = readFileSync(join(contract, source), "utf8");
				// Not expect(ours).toBe(theirs): a failure would print both files whole.
				expect(ours === theirs ? "equal" : `${copy} differs from ../d108/${source}; run make sync-contract`).toBe("equal");
			});
		}
	});
}
