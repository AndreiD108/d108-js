import { execute } from "@andreid108/d108/cli";
import { run } from "@andreid108/d108/lifecycle";
import { buildTree, id, preload } from "./app.ts";

run(
	id,
	(app) => {
		preload();
		return execute(buildTree(app), process.argv.slice(2), { signal: app.signal });
	},
	{ heartbeat: false },
);
