// Wrong on purpose. `make lint` passes only when Biome reports both promise rules here.

async function load(): Promise<number> {
	return 1;
}

function each(run: () => void): void {
	run();
}

load();

each(async () => {
	await load();
});
