// The secrets file format of contract.md section 9.5, byte for byte what d108-go writes: a JSON
// envelope around AES-256-GCM over a JSON object of names to values, the key from HKDF-SHA256.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { MachineId } from "./machine.ts";

const VERSION = 1;
const KDF = "hkdf-sha256";
const CIPHER = "aes-256-gcm";
const SALT = "d108/secrets/v1";
const INFO = "credentials";
const AAD_PREFIX = "d108\0secrets\0";
const KEY_SIZE = 32;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The size of secrets.key in bytes. */
export const KEY_FILE_SIZE = 32;

/** The file is not an envelope of this format. */
export class FormatError extends Error {
	override name = "FormatError";
}

/** The key does not open the file: another machine, platform, pepper or key file. */
export class OpenError extends Error {
	override name = "OpenError";
}

/**
 * HKDF-SHA256 over keyFile ‖ NUL ‖ source ‖ NUL ‖ machine id ‖ NUL ‖ pepper, the pepper last so
 * any string keeps the parts apart.
 */
function deriveKey(keyFile: Uint8Array, machine: MachineId, pepper: string): Buffer {
	if (keyFile.length !== KEY_FILE_SIZE) throw new OpenError(`the key file holds ${keyFile.length} bytes, not ${KEY_FILE_SIZE}`);
	const secret = Buffer.concat([keyFile, Buffer.from(`\0${machine.source}\0${machine.value}\0${pepper}`, "utf8")]);
	return Buffer.from(hkdfSync("sha256", secret, SALT, INFO, KEY_SIZE));
}

function aad(source: string): Buffer {
	return Buffer.from(AAD_PREFIX + source, "utf8");
}

/** Encrypts values into an envelope with a fresh nonce, newline-terminated. */
export function seal(values: Map<string, string>, keyFile: Uint8Array, machine: MachineId, pepper: string): string {
	const nonce = randomBytes(NONCE_SIZE);
	const cipher = createCipheriv("aes-256-gcm", deriveKey(keyFile, machine, pepper), nonce);
	cipher.setAAD(aad(machine.source));
	const sealed = Buffer.concat([cipher.update(JSON.stringify(Object.fromEntries(values)), "utf8"), cipher.final(), cipher.getAuthTag()]);
	return `${JSON.stringify({
		version: VERSION,
		kdf: KDF,
		cipher: CIPHER,
		machine_id_source: machine.source,
		nonce: nonce.toString("base64"),
		ciphertext: sealed.toString("base64"),
	})}\n`;
}

/** Decrypts an envelope; it throws a FormatError or an OpenError. */
export function open(data: string, keyFile: Uint8Array, machine: MachineId, pepper: string): Map<string, string> {
	let env: Record<string, unknown>;
	try {
		env = JSON.parse(data);
	} catch (thrown) {
		throw new FormatError(`not a secrets file of this format: ${(thrown as Error).message}`);
	}
	if (typeof env !== "object" || env === null || Array.isArray(env)) throw new FormatError("not a secrets file of this format: not a JSON object");
	if (env.version !== VERSION || env.kdf !== KDF || env.cipher !== CIPHER) {
		throw new FormatError(`not a secrets file of this format: version ${String(env.version)}, ${String(env.kdf)}, ${String(env.cipher)}`);
	}
	if (env.machine_id_source !== machine.source) {
		throw new OpenError(`the key does not open the file: made on ${String(env.machine_id_source)}, this is ${machine.source}`);
	}
	const nonce = decode64(env.nonce);
	if (nonce === undefined || nonce.length !== NONCE_SIZE) throw new FormatError("not a secrets file of this format: bad nonce");
	const sealed = decode64(env.ciphertext);
	if (sealed === undefined) throw new FormatError("not a secrets file of this format: bad ciphertext");
	const key = deriveKey(keyFile, machine, pepper);
	let plain: string;
	try {
		if (sealed.length < TAG_SIZE) throw new Error("short");
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAAD(aad(machine.source));
		decipher.setAuthTag(sealed.subarray(sealed.length - TAG_SIZE));
		plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_SIZE)), decipher.final()]).toString("utf8");
	} catch {
		throw new OpenError("the key does not open the file");
	}
	let values: unknown;
	try {
		values = JSON.parse(plain);
	} catch (thrown) {
		throw new FormatError(`not a secrets file of this format: ${(thrown as Error).message}`);
	}
	if (typeof values !== "object" || values === null || Array.isArray(values) || Object.values(values).some((v) => typeof v !== "string")) {
		throw new FormatError("not a secrets file of this format: the plaintext is not an object of strings");
	}
	return new Map(Object.entries(values as Record<string, string>));
}

function decode64(value: unknown): Buffer | undefined {
	return typeof value === "string" && BASE64.test(value) ? Buffer.from(value, "base64") : undefined;
}
