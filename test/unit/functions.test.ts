import accountUpdated from "../../functions/account-updated";
import createCertificate from "../../functions/create-certificate";
import resolve from "../../functions/resolve";
import schedule from "../../functions/schedule";
import testConnection from "../../functions/test-connection";
import * as data from "../fixtures/data";
import { createMockRequest } from "../helpers/mock-request";
import { createNetSuite } from "../helpers/netsuite";
import { createStore } from "../helpers/store";

type Row = Record<string, any>;

async function setup(settingsExtra: Row = {}, connectionExtra: Row = {}) {
  const ns = await createNetSuite();
  const store = createStore({ settings: data.settings(ns.connection(connectionExtra), settingsExtra), accounts: [data.account()] });
  const request = (extra: Row = {}) => createMockRequest({ swell: store.swell as any, store: { id: "test-store" }, ...extra });
  return { ns, store, request };
}

describe("Test connection", () => {
  it("lists what the settings use, and names what NetSuite does not have", async () => {
    const { store, request } = await setup({ customers: { subsidiary: "9", groups: [{ price_level: "Wholesale", group: "wholesale" }, { price_level: "Gold", group: "gold" }] } });
    const { message } = (await testConnection(request())) as { message: string };
    expect(message).toContain("Connected to NetSuite account 1234567_SB1 (sandbox).");
    expect(message).toContain("Price levels: 1 Base Price, 2 Wholesale, 3 Distributor.");
    expect(message).toContain("Locations: 1 Main Warehouse, 2 East.");
    expect(message).toContain("NetSuite has no subsidiary 9 (Customers).");
    expect(message).toContain('NetSuite has no price level "Gold" (Customers).');
    expect(store.settings.connection.company).toBe("NetSuite account 1234567_SB1 (sandbox)");
  });

  it("says what is missing before it calls NetSuite", async () => {
    const { ns, request } = await setup({}, { client_id: "", private_key: "" });
    await expect(testConnection(request())).rejects.toThrow("Enter the client ID, a certificate (choose Create certificate), save the settings, then test again.");
    expect(ns.calls).toHaveLength(0);
  });

  it("works on accounts without subsidiaries", async () => {
    const ns = await createNetSuite({ oneWorld: false });
    const store = createStore({ settings: data.settings(ns.connection()) });
    const { message } = (await testConnection(createMockRequest({ swell: store.swell as any }))) as { message: string };
    expect(message).toContain("can't read subsidiaries");
  });

  it("passes on NetSuite's refusal", async () => {
    const { request } = await setup({}, { client_id: "wrong" });
    await expect(testConnection(request())).rejects.toThrow(/NetSuite refused the token request/);
  });
});

describe("Create certificate", () => {
  it("keeps the key, shows the certificate, and clears the old certificate ID", async () => {
    const { store, request } = await setup();
    const { message } = (await createCertificate(request())) as { message: string };
    expect(store.settings.connection.certificate).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(store.settings.connection.private_key).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(store.settings.connection.certificate_id).toBeNull();
    expect(message).toMatch(/OAuth 2.0 Client Credentials \(M2M\) Setup/);
    expect(message).toMatch(/previous certificate no longer works/);
  });
});

describe("the schedule", () => {
  it("starts a check, and a run for orders that wait", async () => {
    const { store, request } = await setup();
    store.salesorders.push({ id: "f00000000000000000000009", status: "pending", date_attempted: "2026-01-01T00:00:00.000Z" });
    const result = await schedule(request());
    expect(result).toEqual({ pull: "wf_inst_1", send: "wf_inst_2" });
    expect(store.runs.map((r) => r.name)).toEqual(["pull-changes", "send-orders"]);
  });

  it("does nothing until the connection is set up", async () => {
    const { store, request } = await setup({}, { certificate_id: "" });
    expect(await schedule(request())).toEqual({ skipped: "Not connected yet" });
    expect(store.runs).toHaveLength(0);
  });
});

describe("account changes", () => {
  it("copies a new phone number of a linked customer to NetSuite", async () => {
    const { ns, store, request } = await setup();
    ns.state.customers.push({ id: "42", companyname: "Harbor Medical Supply", phone: "555-0100" });
    const account = store.accounts.get(data.ACCOUNT_ID)!;
    account.phone = "555-0177";
    account.$app = { netsuite: { customer_id: "42", fingerprint: "Harbor Medical Supply|555-0100" } };
    const result = await accountUpdated(request({ data: { ...account, $event: { type: "account.updated", data: { phone: "555-0177" } } } }));
    expect(result).toEqual({ updated: "42" });
    expect(ns.state.customers[0].phone).toBe("555-0177");
  });

  it("ignores accounts the app has not linked", async () => {
    const { request } = await setup();
    expect(await accountUpdated(request({ data: { ...data.account(), $event: { type: "account.updated", data: { phone: "1" } } } }))).toEqual({ skipped: "Not linked to a NetSuite customer" });
  });
});

describe("Mark as resolved", () => {
  it("stops listing an order the merchant entered by hand", async () => {
    const { store, request } = await setup();
    store.salesorders.push({ id: "f00000000000000000000001", status: "failed", problem: "x" });
    store.alerts.push({ id: "f00000000000000000000002", key: "orders" });
    const result = await resolve(request({ data: { number: "SO77", $action: { record_id: "f00000000000000000000001" } } }));
    expect(result).toEqual({ message: "Marked as resolved. The app will not send this order." });
    expect(store.salesorders[0]).toMatchObject({ status: "resolved", number: "SO77" });
    expect(store.alerts).toHaveLength(0);
  });
});
