import { execute } from "@andreid108/d108/cli";
import { run } from "@andreid108/d108/lifecycle";
import { buildTree, id } from "./app.ts";

run(
	id,
	(app) => {
		return execute(buildTree(app), process.argv.slice(2), { signal: app.signal });
	},
	{ heartbeat: false },
);
