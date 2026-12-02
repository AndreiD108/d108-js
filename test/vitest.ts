import { describe, expect, test } from "vitest";
import type { Suite } from "./suite.ts";

export const node: Suite = { runtime: "node", describe, test, expect };
