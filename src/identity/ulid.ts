import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Returns a ULID: 48 bits of Unix milliseconds, then 80 random bits, as 26 Crockford base32
 * characters. Two ids of the same millisecond are not ordered.
 */
export function newUlid(now: number = Date.now(), random: Uint8Array = randomBytes(10)): string {
	if (!Number.isInteger(now) || now < 0 || now >= 2 ** 48) {
		throw new RangeError(`newUlid(${now}): the time must be a whole number of milliseconds from 0 to 2^48 - 1`);
	}
	if (random.length !== 10) {
		throw new RangeError(`newUlid: ${random.length} random bytes given; a ULID takes 10`);
	}
	let time = "";
	let rest = now;
	for (let i = 0; i < 10; i++) {
		time = ALPHABET.charAt(rest % 32) + time;
		rest = Math.floor(rest / 32);
	}
	let tail = "";
	let held = 0;
	let bits = 0;
	for (const byte of random) {
		held = (held << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			tail += ALPHABET.charAt((held >>> bits) & 31);
		}
		held &= (1 << bits) - 1;
	}
	return time + tail;
}
