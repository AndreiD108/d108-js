import { defineConfig } from "vitest/config";

export default defineConfig({
	test: { include: ["test/integration/**/*.vitest.ts"], setupFiles: ["test/preload.ts"] },
});
