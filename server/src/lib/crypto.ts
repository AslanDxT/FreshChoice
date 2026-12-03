import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

// OWASP Password Storage Cheat Sheet baseline for Argon2id: m=19 MiB, t=2, p=1.
// @node-rs/argon2 uses Argon2id by default.
const ARGON_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON_OPTS);
}

export async function verifyPassword(passwordHash: string | null, password: string): Promise<boolean> {
  if (!passwordHash) {
    await hash(password, ARGON_OPTS); // keep timing similar
    return false;
  }
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

let dummyHash: string | null = null;
/** Verifies against a throwaway hash so unknown accounts take as long as known ones. */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= await hash(randomToken(16), ARGON_OPTS);
  await verify(dummyHash, password).catch(() => false);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// No 0/O, 1/l/I to avoid reading mistakes when the manager hands it over.
const TEMP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

/** 16 random characters (~92 bits), grouped for readability: xxxx-xxxx-xxxx-xxxx. */
export function generateTemporaryPassword(): string {
  const chars: string[] = [];
  for (let i = 0; i < 16; i++) chars.push(TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

const COMMON = new Set([
  'password', 'password1', 'password123', 'wachtwoord', 'wachtwoord1', 'welkom01', 'welkom123', 'qwerty123',
  '1234567890', '12345678910', 'iloveyou12', 'freshchoice', 'freshchoice1', 'supermarkt', 'letmein123',
  'administrator', 'qwertyuiop', 'abcdefghij', 'abc1234567', '0987654321',
]);

/** Returns an error message or null. Length-based policy per NIST SP 800-63B. */
export function passwordProblem(password: string, context: { employeeNumber?: string; email?: string | null }): string | null {
  if (password.length < 10) return 'Use at least 10 characters.';
  if (password.length > 128) return 'Use at most 128 characters.';
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) return 'This password is too common. Choose something less predictable.';
  if (/^(.)\1+$/.test(password)) return 'Do not repeat a single character.';
  if (context.employeeNumber && lower.includes(context.employeeNumber.toLowerCase()))
    return 'Do not include your employee number.';
  const local = context.email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) return 'Do not include your email address.';
  return null;
}
