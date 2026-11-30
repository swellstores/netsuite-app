/**
 * The key and certificate of the OAuth 2.0 client credentials (M2M) flow, made with Web
 * Crypto so the merchant needs no OpenSSL.
 *
 * - Create certificate makes an EC P-256 key pair and a self-signed X.509 certificate for its
 *   public key. The merchant uploads the certificate in NetSuite; the private key stays in the
 *   app's settings.
 * - Each token request carries a JWT signed with that key (ES256). NetSuite checks it against
 *   the uploaded certificate, found by its certificate ID in the JWT's `kid`.
 */

const encoder = new TextEncoder();

export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  return base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toPem(label: string, der: Uint8Array): string {
  const body = base64(der).match(/.{1,64}/g)?.join("\n") || "";
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

export function fromPem(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  return fromBase64(body);
}

// --- DER, as much of it as a certificate needs ---

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function length(n: number): Uint8Array {
  if (n < 0x80) {
    return Uint8Array.of(n);
  }
  const bytes: number[] = [];
  for (let rest = n; rest > 0; rest >>= 8) {
    bytes.unshift(rest & 0xff);
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function tlv(tag: number, value: Uint8Array): Uint8Array {
  return concat(Uint8Array.of(tag), length(value.length), value);
}

const seq = (...parts: Uint8Array[]) => tlv(0x30, concat(...parts));
const set = (...parts: Uint8Array[]) => tlv(0x31, concat(...parts));

/** A non-negative INTEGER from big-endian bytes: no superfluous zeros, a zero before a high bit */
function integer(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start++;
  }
  const trimmed = bytes.slice(start);
  return tlv(0x02, trimmed[0] & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed);
}

function oid(dotted: string): Uint8Array {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * first + second];
  for (const value of rest) {
    const chunk: number[] = [value & 0x7f];
    for (let v = value >> 7; v > 0; v >>= 7) {
      chunk.unshift((v & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(bytes));
}

function utcTime(date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return tlv(0x17, encoder.encode(text));
}

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

function commonName(name: string): Uint8Array {
  return seq(set(seq(oid("2.5.4.3"), tlv(0x0c, encoder.encode(name)))));
}

/** Web Crypto signs ECDSA as r‖s; X.509 wants SEQUENCE { INTEGER r, INTEGER s } */
function derSignature(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2;
  return seq(integer(raw.slice(0, half)), integer(raw.slice(half)));
}

const EC_KEY = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

// NetSuite takes certificates valid for up to two years
const VALID_DAYS = 729;

export interface KeyAndCertificate {
  privateKeyPem: string;
  certificatePem: string;
  validUntil: string;
}

/** A new key pair and a self-signed certificate for it, named after the store */
export async function createKeyAndCertificate(subject: string, now = new Date()): Promise<KeyAndCertificate> {
  const pair = (await crypto.subtle.generateKey(EC_KEY, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);

  const serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const notBefore = new Date(now.getTime() - 60 * 1000);
  const notAfter = new Date(now.getTime() + VALID_DAYS * 24 * 60 * 60 * 1000);
  const name = commonName(subject.slice(0, 64));

  const tbs = seq(
    tlv(0xa0, integer(Uint8Array.of(2))),
    integer(serial),
    ECDSA_SHA256,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
  );
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, pair.privateKey, tbs as BufferSource));
  const certificate = seq(tbs, ECDSA_SHA256, tlv(0x03, concat(Uint8Array.of(0), derSignature(signature))));

  return {
    privateKeyPem: toPem("PRIVATE KEY", pkcs8),
    certificatePem: toPem("CERTIFICATE", certificate),
    validUntil: notAfter.toISOString(),
  };
}

const keys = new Map<string, Promise<CryptoKey>>();

function signingKey(privateKeyPem: string): Promise<CryptoKey> {
  let key = keys.get(privateKeyPem);
  if (!key) {
    key = crypto.subtle.importKey("pkcs8", fromPem(privateKeyPem) as BufferSource, EC_KEY, false, ["sign"]);
    // A key that fails to import is not kept: the merchant may correct it
    key.catch(() => keys.delete(privateKeyPem));
    keys.set(privateKeyPem, key);
  }
  return key;
}

/** A compact JWS, signed ES256 */
export async function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>, privateKeyPem: string): Promise<string> {
  const input = `${base64url(JSON.stringify({ alg: "ES256", typ: "JWT", ...header }))}.${base64url(JSON.stringify(payload))}`;
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, await signingKey(privateKeyPem), encoder.encode(input)));
  return `${input}.${base64url(signature)}`;
}
