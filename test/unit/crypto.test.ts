import { createKeyAndCertificate, fromPem, signJwt } from "../../functions/lib/crypto";

/** A minimal DER reader: enough to take a certificate apart */
function read(der: Uint8Array, offset = 0): { tag: number; offset: number; start: number; end: number; next: number } {
  const tag = der[offset];
  let length = der[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | der[start + i];
    start += count;
  }
  return { tag, offset, start, end: start + length, next: start + length };
}

function children(der: Uint8Array, node: { start: number; end: number }) {
  const out = [];
  for (let at = node.start; at < node.end; ) {
    const child = read(der, at);
    out.push(child);
    at = child.next;
  }
  return out;
}

/** DER SEQUENCE { INTEGER r, INTEGER s } back to the r‖s Web Crypto verifies */
function rawSignature(der: Uint8Array): Uint8Array {
  const [r, s] = children(der, read(der));
  const fix = (part: Uint8Array) => {
    const trimmed = part[0] === 0 ? part.slice(1) : part;
    const out = new Uint8Array(32);
    out.set(trimmed, 32 - trimmed.length);
    return out;
  };
  const out = new Uint8Array(64);
  out.set(fix(der.slice(r.start, r.end)), 0);
  out.set(fix(der.slice(s.start, s.end)), 32);
  return out;
}

describe("createKeyAndCertificate", () => {
  it("makes a self-signed X.509 certificate whose signature verifies with its own key", async () => {
    const made = await createKeyAndCertificate("Swell test-store NetSuite app", new Date("2026-12-01T00:00:00Z"));
    expect(made.certificatePem).toMatch(/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/);
    expect(made.privateKeyPem).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(made.validUntil.slice(0, 10)).toBe("2028-11-29");

    const der = fromPem(made.certificatePem);
    const cert = read(der);
    expect(cert.tag).toBe(0x30);
    expect(cert.end).toBe(der.length);
    const [tbs, algorithm, signature] = children(der, cert);
    expect(der.slice(algorithm.start, algorithm.end)).toEqual(Uint8Array.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
    const tbsFields = children(der, tbs);
    expect(tbsFields).toHaveLength(7);
    const spki = tbsFields[6];
    const publicKey = await crypto.subtle.importKey("spki", der.slice(spki.offset, spki.end) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const bits = der.slice(signature.start + 1, signature.end);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, rawSignature(bits) as BufferSource, der.slice(tbs.offset, tbs.end) as BufferSource);
    expect(valid).toBe(true);
    expect(new TextDecoder().decode(der)).toContain("Swell test-store NetSuite app");
  });
});

describe("signJwt", () => {
  it("signs ES256 with the private key", async () => {
    const made = await createKeyAndCertificate("test");
    const jwt = await signJwt({ kid: "cert-1" }, { iss: "client" }, made.privateKeyPem);
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(atob(header.replace(/-/g, "+").replace(/_/g, "/")))).toEqual({ alg: "ES256", typ: "JWT", kid: "cert-1" });
    expect(payload).not.toContain("=");
    expect(signature.length).toBeGreaterThan(80);
  });

  it("refuses a key that is not one", async () => {
    await expect(signJwt({}, {}, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n")).rejects.toThrow();
  });
});
