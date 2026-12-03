// Keeps an app's secrets (contract.md section 9.5) in one file, <Config>/secrets.enc, encrypted
// with AES-256-GCM under a key derived from a random key file beside it (<Config>/secrets.key,
// made on the first save), this machine's id and the app's pepper, a string in the app's source.
// Both files are 0600; the two copied to another machine do not open there. It reads and writes
// the file d108-go does.
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomicfile/atomicfile.ts";
import { addSection, type Item } from "../doctor/doctor.ts";
import { Failure, toFailure } from "../failure/failure.ts";
import type { Identity } from "../identity/identity.ts";
import { pathsFor } from "../paths/paths.ts";
import { KEY_FILE_SIZE, open, seal } from "./crypto.ts";
import { type MachineId, readMachineId } from "./machine.ts";

/** The secrets file inside the Config directory. */
export const FILE_NAME = "secrets.enc";
/** The key file inside the Config directory. */
export const KEY_FILE_NAME = "secrets.key";

/**
 * The app's secrets. Calls on one store run one at a time; two processes saving the same file
 * each write a whole file, and the last one wins. A file the key does not open (another machine,
 * platform or pepper, the key file lost, a damaged file) is an auth Failure for every call, save
 * too, so a moved file is never replaced unseen.
 */
export type Store = {
	/** Stores value under name, replacing an older value; the first save makes the key file. An empty name is a usage Failure. */
	save(name: string, value: string): Promise<void>;
	/** The value stored under name; an unknown name is a not_found Failure. */
	load(name: string): Promise<string>;
	/** Removes name; a name that is not stored is not an error. */
	delete(name: string): Promise<void>;
	/** The stored names, sorted. */
	names(): Promise<string[]>;
};

/**
 * Gives the store in id's Config directory and registers the doctor section "secrets" (names
 * only, or one "error" item when the file does not open). It reads nothing until the first call.
 * pepper is mixed into the key; any string is accepted, and a store saved with one pepper does
 * not open with another.
 */
export function openSecrets(id: Pick<Identity, "name" | "prefix">, pepper: string): Store {
	const dir = pathsFor(id.name, { prefix: id.prefix }).config;
	const store = new FileStore(join(dir, FILE_NAME), join(dir, KEY_FILE_NAME), pepper);
	addSection("secrets", () => store.doctorItems());
	return store;
}

type Contents = { values: Map<string, string>; keyFile: Uint8Array | undefined; machine: MachineId };

class FileStore implements Store {
	readonly #file: string;
	readonly #key: string;
	readonly #pepper: string;
	#tail: Promise<unknown> = Promise.resolve();

	constructor(file: string, key: string, pepper: string) {
		this.#file = file;
		this.#key = key;
		this.#pepper = pepper;
	}

	save(name: string, value: string): Promise<void> {
		return this.#serial(async () => {
			if (name === "") throw new Failure("usage", "a secret needs a name", "give the secret a name");
			const { values, keyFile, machine } = this.#read();
			values.set(name, value);
			await this.#write(values, keyFile ?? this.#createKey(), machine);
		});
	}

	load(name: string): Promise<string> {
		return this.#serial(async () => {
			const value = this.#read().values.get(name);
			if (value === undefined) throw new Failure("not_found", `no secret named ${name}`, "store it first", { details: { name } });
			return value;
		});
	}

	delete(name: string): Promise<void> {
		return this.#serial(async () => {
			const { values, keyFile, machine } = this.#read();
			if (!values.delete(name) || keyFile === undefined) return;
			await this.#write(values, keyFile, machine);
		});
	}

	names(): Promise<string[]> {
		return this.#serial(async () => this.#names());
	}

	doctorItems(): Item[] {
		try {
			const names = this.#names();
			if (names.length === 0) return [{ key: "stored", value: "none" }];
			return names.map((n) => ({ key: n, value: "stored" }));
		} catch (thrown) {
			const f = toFailure(thrown);
			return [{ key: "error", value: f.message, note: f.nextStep }];
		}
	}

	#names(): string[] {
		return [...this.#read().values.keys()].sort();
	}

	#serial<T>(body: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(body);
		this.#tail = result.catch(() => {});
		return result;
	}

	// #read loads both files: no secrets file gives no values; keyFile is undefined while there is
	// no key file. The secrets file is read first: a writer publishes the key before it, so a
	// secrets file seen here has its key on disk when the key is read.
	#read(): Contents {
		let machine: MachineId;
		try {
			machine = readMachineId();
		} catch (thrown) {
			throw new Failure("internal", `cannot read the machine id: ${(thrown as Error).message}`, "report this to the tool's author", { cause: thrown });
		}
		const data = readIfThere(this.#file);
		const keyFile = readIfThere(this.#key);
		if (data === undefined) return { values: new Map(), keyFile, machine };
		if (keyFile === undefined) throw unreadable(new Error("the key file is missing"), this.#file);
		try {
			return { values: open(data.toString("utf8"), keyFile, machine, this.#pepper), keyFile, machine };
		} catch (thrown) {
			throw unreadable(thrown as Error, this.#file);
		}
	}

	async #write(values: Map<string, string>, keyFile: Uint8Array, machine: MachineId): Promise<void> {
		const data = seal(values, keyFile, machine, this.#pepper);
		try {
			await writeFileAtomic(this.#file, data, 0o600);
		} catch (thrown) {
			throw fsFailure(thrown, this.#file);
		}
	}

	// #createKey makes the key file so that two processes on their first save end with one key:
	// the bytes go to a temp file, linked to the final name; the link fails when the name exists,
	// and the loser reads the winner's whole file. A key written over another would leave the
	// other's secrets unreadable.
	#createKey(): Uint8Array {
		const keyFile = randomBytes(KEY_FILE_SIZE);
		const dir = dirname(this.#key);
		const temp = join(dir, `.${KEY_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const fd = openSync(temp, "wx", 0o600);
			try {
				writeSync(fd, keyFile);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			try {
				linkSync(temp, this.#key);
			} catch (thrown) {
				if ((thrown as NodeJS.ErrnoException).code !== "EEXIST") throw thrown;
				return readFileSync(this.#key);
			}
			return keyFile;
		} catch (thrown) {
			throw fsFailure(thrown, this.#key);
		} finally {
			// After the link the temp name is a second name for the key file, or a leftover.
			try {
				rmSync(temp, { force: true });
			} catch {}
		}
	}
}

function readIfThere(path: string): Buffer | undefined {
	try {
		return readFileSync(path);
	} catch (thrown) {
		if ((thrown as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw fsFailure(thrown, path);
	}
}

function unreadable(cause: Error, file: string): Failure {
	return new Failure("auth", `stored secrets cannot be read on this machine (${file}): ${cause.message}`, "enter the secrets again", {
		details: { file },
		cause,
	});
}

function fsFailure(thrown: unknown, file: string): Failure {
	const code = (thrown as NodeJS.ErrnoException).code;
	return new Failure(code === "EACCES" || code === "EPERM" ? "permission" : "internal", `cannot access ${file}: ${(thrown as Error).message}`, "check the file and its directory", {
		details: { file },
		cause: thrown,
	});
}
