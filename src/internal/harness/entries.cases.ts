// A cases file runs only through its two entries. One without x.test.ts never runs under Bun,
// one without x.vitest.ts never runs under Node, and neither runner would report it.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Suite } from "../../../test/suite.ts";

const repo = fileURLToPath(new URL("../../..", import.meta.url));

function missingEntries(root: string): string[] {
	const missing: string[] = [];
	for (const folder of ["src", "test"]) {
		for (const file of readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })) {
			if (!file.endsWith(".cases.ts")) continue;
			for (const entry of [".test.ts", ".vitest.ts"]) {
				const path = join(folder, file.replace(/\.cases\.ts$/, entry));
				if (!existsSync(join(root, path))) missing.push(path);
			}
		}
	}
	return missing.sort();
}

export function cases({ test, expect }: Suite): void {
	test("every cases file has its Bun entry and its Vitest entry", () => {
		expect(missingEntries(repo)).toEqual([]);
	});
}
