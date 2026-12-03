// Go's duration text ("15m", "1h30m", "1.5s", "300ms"), the form settings use in the file and
// in the environment, as a number of milliseconds; and the reverse in Go's form ("15m0s").

const NS_PER_MS = 1_000_000n;
const NS_PER_S = 1_000_000_000n;
const MAX_NS = (1n << 63n) - 1n;

const UNITS: Record<string, bigint> = {
	ns: 1n,
	us: 1_000n,
	"µs": 1_000n,
	"μs": 1_000n,
	ms: NS_PER_MS,
	s: NS_PER_S,
	m: 60n * NS_PER_S,
	h: 3600n * NS_PER_S,
};

/** Parses Go's duration text into milliseconds; it throws a RangeError on anything else. */
export function parseDuration(text: string): number {
	const bad = () => new RangeError(`invalid duration ${JSON.stringify(text)}`);
	let rest = text;
	let negative = false;
	if (rest.startsWith("-") || rest.startsWith("+")) {
		negative = rest.startsWith("-");
		rest = rest.slice(1);
	}
	if (rest === "0") return 0;
	if (rest === "") throw bad();
	let total = 0n;
	while (rest !== "") {
		const part = /^(\d*)(?:\.(\d*))?([^\d.]+)/.exec(rest);
		if (part === null) throw bad();
		const [whole, int = "", frac = "", unitText = ""] = part;
		if (int === "" && frac === "") throw bad();
		const unit = UNITS[unitText];
		if (unit === undefined) throw bad();
		total += BigInt(int === "" ? "0" : int) * unit;
		if (frac !== "") total += (BigInt(frac) * unit) / 10n ** BigInt(frac.length);
		if (total > MAX_NS) throw bad();
		rest = rest.slice(whole.length);
	}
	const ms = Number(total) / 1e6;
	return negative ? -ms : ms;
}

/** Writes milliseconds in Go's duration form: "15m0s", "1h0m0s", "1.5s", "300ms", "0s". */
export function formatDuration(ms: number): string {
	let ns = BigInt(Math.round(ms * 1e6));
	const sign = ns < 0n ? "-" : "";
	if (ns < 0n) ns = -ns;
	if (ns === 0n) return "0s";
	if (ns < 1_000n) return `${sign}${ns}ns`;
	if (ns < NS_PER_MS) return `${sign}${fraction(ns, 3)}µs`;
	if (ns < NS_PER_S) return `${sign}${fraction(ns, 6)}ms`;
	const [frac, seconds] = split(ns, 9);
	let out = `${seconds % 60n}${frac}s`;
	const minutes = seconds / 60n;
	if (minutes > 0n) {
		out = `${minutes % 60n}m${out}`;
		const hours = minutes / 60n;
		if (hours > 0n) out = `${hours}h${out}`;
	}
	return sign + out;
}

function fraction(v: bigint, digits: number): string {
	const [frac, whole] = split(v, digits);
	return `${whole}${frac}`;
}

// split cuts the last digits of v as a decimal fraction without trailing zeros (".5", or "").
function split(v: bigint, digits: number): [string, bigint] {
	let frac = "";
	let rest = v;
	let print = false;
	for (let i = 0; i < digits; i++) {
		const digit = rest % 10n;
		print ||= digit !== 0n;
		if (print) frac = `${digit}${frac}`;
		rest /= 10n;
	}
	return [print ? `.${frac}` : "", rest];
}
