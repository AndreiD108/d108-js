import { describe, expect, test } from "bun:test";
import type { Suite } from "./suite.ts";

export const bun: Suite = { runtime: "bun", describe, test, expect };
