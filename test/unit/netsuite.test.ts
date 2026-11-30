import { NetSuiteError, accountHost, call, connectionFrom, createRecord, suiteql } from "../../functions/lib/netsuite";
import { HOST, createNetSuite, error } from "../helpers/netsuite";

describe("the NetSuite client", () => {
  it("finds the host of a sandbox account", () => {
    expect(accountHost("1234567_SB1")).toBe("1234567-sb1");
    expect(accountHost(" 1234567 ")).toBe("1234567");
    expect(() => accountHost("evil.com/x")).toThrow(NetSuiteError);
  });

  it("buys a token with a JWT that NetSuite accepts, and keeps it", async () => {
    const ns = await createNetSuite();
    const conn = connectionFrom({ connection: ns.connection() });
    await suiteql(conn, "SELECT id, name, isinactive FROM pricelevel ORDER BY id");
    await suiteql(conn, "SELECT id, name, isinactive FROM location ORDER BY id");
    expect(ns.tokens.size).toBe(1);
    const { header, payload } = ns.jwts[0];
    expect(header).toMatchObject({ alg: "ES256", kid: "cert-id" });
    expect(payload).toMatchObject({ iss: "client-id", aud: `${HOST}/auth/oauth2/v1/token`, scope: ["rest_webservices"] });
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(3600);
    const query = ns.calls.find((c) => c.q);
    expect(query?.query.get("limit")).toBe("1000");
  });

  it("explains a refused certificate", async () => {
    const ns = await createNetSuite();
    const conn = connectionFrom({ connection: ns.connection({ certificate_id: "other" }) });
    const failure = await suiteql(conn, "SELECT id, name, isinactive FROM pricelevel ORDER BY id").catch((err) => err);
    expect(failure).toBeInstanceOf(NetSuiteError);
    expect(failure.kind).toBe("credentials");
    expect(failure.message).toMatch(/certificate ID/);
  });

  it("waits out the account's concurrency limit", async () => {
    const ns = await createNetSuite();
    let refusals = 2;
    ns.intercept = (c) => (c.q && refusals-- > 0 ? error(429, "Concurrent request limit exceeded. Request blocked.", "CONCURRENCY_LIMIT_EXCEEDED") : undefined);
    const conn = connectionFrom({ connection: ns.connection() });
    const page = await suiteql(conn, "SELECT id, name, isinactive FROM pricelevel ORDER BY id");
    expect(page.items).toHaveLength(3);
    expect(page.items[0]).not.toHaveProperty("links");
  });

  it("gives up on a busy account as a temporary failure", async () => {
    const ns = await createNetSuite();
    ns.intercept = (c) => (c.q ? error(429, "Concurrent request limit exceeded.", "CONCURRENCY_LIMIT_EXCEEDED") : undefined);
    const conn = connectionFrom({ connection: ns.connection() });
    const failure = await suiteql(conn, "SELECT id, name, isinactive FROM pricelevel ORDER BY id").catch((err) => err);
    expect(failure.temporary).toBe(true);
  });

  it("takes a new token once when NetSuite stops accepting the old one", async () => {
    const ns = await createNetSuite();
    const conn = connectionFrom({ connection: ns.connection() });
    await suiteql(conn, "SELECT id, name, isinactive FROM pricelevel ORDER BY id");
    ns.tokens.clear();
    await suiteql(conn, "SELECT id, name, isinactive FROM pricelevel ORDER BY id");
    expect(ns.jwts).toHaveLength(2);
  });

  it("marks a create without an answer as uncertain", async () => {
    const ns = await createNetSuite();
    ns.intercept = (c) => (c.method === "POST" && c.path.startsWith("/record/") ? "network" : undefined);
    const conn = connectionFrom({ connection: ns.connection() });
    const failure = await createRecord(conn, "customer", { externalId: "x" }).catch((err) => err);
    expect(failure).toMatchObject({ kind: "unavailable", uncertain: true });
  });

  it("reads NetSuite's error details", async () => {
    const ns = await createNetSuite();
    const conn = connectionFrom({ connection: ns.connection() });
    ns.intercept = (c) => (c.path.startsWith("/record/") ? error(403, "Permission Violation: You need the 'Sales Order' permission.", "INSUFFICIENT_PERMISSION") : undefined);
    const failure = await call(conn, "GET", "/record/v1/salesOrder/1", { what: "read sales orders" }).catch((err) => err);
    expect(failure.kind).toBe("permission");
    expect(failure.message).toMatch(/may not read sales orders: Permission Violation/);
  });
});
