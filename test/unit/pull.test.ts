import { customerChanges, pushContact } from "../../functions/lib/customers";
import { connectionFrom } from "../../functions/lib/netsuite";
import { priceChanges } from "../../functions/lib/catalog";
import { claimOrder, run } from "../../functions/lib/send";
import { contextFor } from "../../functions/lib/start";
import { windowMinutes } from "../../functions/lib/pull";
import PullChanges from "../../functions/pull-changes";
import * as data from "../fixtures/data";
import { createNetSuite } from "../helpers/netsuite";
import { createStep, createStore } from "../helpers/store";

type Row = Record<string, any>;

async function setup(options: { settings?: Row; account?: Row } = {}) {
  const ns = await createNetSuite();
  ns.state.items.push(...data.items());
  const store = createStore({
    settings: data.settings(ns.connection(), options.settings),
    orders: [data.order()],
    accounts: [data.account(options.account)],
    products: data.products(),
  });
  const ctx = () => contextFor(store.swell as any, store.settings as any);
  const pull = async (full = false) => {
    const { step, names } = createStep();
    const result = await new PullChanges().run(
      { data: full ? { full: true } : { source: "schedule" }, workflow: { trigger: "function" }, swell: store.swell } as any,
      step,
    );
    return { result, names };
  };
  return { ns, store, ctx, pull };
}

function linked(customerId: string, extra: Row = {}): Row {
  return { $app: { netsuite: { customer_id: customerId, fingerprint: "Harbor Medical Supply|555-0100", ...extra } } };
}

describe("customers from NetSuite", () => {
  const settings = data.settings({}) as any;
  const now = new Date("2026-12-02T00:00:00Z");

  it("sets the group of the customer's price level, and terms and credit limit", () => {
    const changes = customerChanges(
      data.account(linked("42")),
      { id: "42", companyname: "Harbor Medical Supply", phone: "555-0100", terms: "Net 30", creditlimit: "25000", pricelevel: "2", pricelevelname: "Wholesale" },
      settings,
      now,
    );
    expect(changes).toEqual({ group: "wholesale", $app: { netsuite: { terms: "Net 30", credit_limit: 25000, price_level: "Wholesale", date_synced: now.toISOString() } } });
  });

  it("takes a customer off the app's group when NetSuite moves them off its price level", () => {
    const changes = customerChanges(data.account({ group: "wholesale", ...linked("42") }), { id: "42", companyname: "Harbor Medical Supply", phone: "555-0100", pricelevel: null }, settings, now);
    expect(changes?.group).toBeNull();
  });

  it("copies company name and phone changed in NetSuite", () => {
    const changes = customerChanges(data.account(linked("42")), { id: "42", companyname: "Harbor Medical Supply Co", phone: "555-0199" }, settings, now);
    expect(changes).toMatchObject({ billing: { company: "Harbor Medical Supply Co" }, phone: "555-0199", $app: { netsuite: { fingerprint: "Harbor Medical Supply Co|555-0199" } } });
  });

  it("keeps a change made in Swell since the last sync, for Swell to send", () => {
    const changes = customerChanges(data.account({ phone: "555-0123", ...linked("42") }), { id: "42", companyname: "Harbor Medical Supply", phone: "555-0100" }, settings, now);
    expect(changes).toBeUndefined();
  });

  it("keeps NetSuite's contact details for a customer matched by e-mail", async () => {
    const ns = await createNetSuite();
    ns.state.customers.push({ id: "42", companyname: "Harbor Medical Supply", phone: "555-0100" });
    const store = createStore({ accounts: [data.account({ phone: "555-0123", ...linked("42", { linked_by: "email" }) })] });
    expect(await pushContact(store.swell, connectionFrom({ connection: ns.connection() }), store.accounts.get(data.ACCOUNT_ID)!)).toBe(false);
    expect(ns.state.customers[0].phone).toBe("555-0100");
  });

  it("sends a Swell change to NetSuite once, and not the app's own write back", async () => {
    const ns = await createNetSuite();
    ns.state.customers.push({ id: "42", companyname: "Harbor Medical Supply", phone: "555-0100" });
    const store = createStore({ accounts: [data.account({ phone: "555-0123", ...linked("42") })] });
    const conn = connectionFrom({ connection: ns.connection() });
    expect(await pushContact(store.swell, conn, store.accounts.get(data.ACCOUNT_ID)!)).toBe(true);
    expect(ns.state.customers[0].phone).toBe("555-0123");
    expect(await pushContact(store.swell, conn, store.accounts.get(data.ACCOUNT_ID)!)).toBe(false);
    // NetSuite's answer to that write, read on the next pull, changes nothing
    expect(customerChanges(store.accounts.get(data.ACCOUNT_ID)!, { id: "42", companyname: "Harbor Medical Supply", phone: "555-0123" }, settings, now)).toBeUndefined();
  });
});

describe("prices from NetSuite", () => {
  const rules = [
    { priceLevel: "Wholesale", group: "wholesale", levelId: "2" },
    { priceLevel: "1", group: "", levelId: "1" },
  ];
  const target = { sku: "GLV-100", product_id: "p1", variant_id: null, price: 12, stock_level: 0, stock_tracking: true };

  it("turns quantity breaks into ranges, and keeps rules of other groups", () => {
    const changes = priceChanges(
      { ...target, prices: [{ id: "x", account_group: "vip", price: 9 }, { account_group: "wholesale", price: 11 }] },
      [
        { item: "501", pricelevel: "1", priceqty: "0", unitprice: "12.5" },
        { item: "501", pricelevel: "2", priceqty: "0", unitprice: "10" },
        { item: "501", pricelevel: "2", priceqty: "50", unitprice: "9" },
        { item: "501", pricelevel: "2", priceqty: "200", unitprice: "8.25" },
      ],
      rules,
    );
    expect(changes).toEqual({
      price: 12.5,
      prices: [
        { account_group: "vip", price: 9 },
        { account_group: "wholesale", price: 10, quantity_max: 49 },
        { account_group: "wholesale", price: 9, quantity_min: 50, quantity_max: 199 },
        { account_group: "wholesale", price: 8.25, quantity_min: 200 },
      ],
    });
  });

  it("changes nothing when Swell agrees", () => {
    expect(priceChanges({ ...target, price: 12.5, prices: [{ account_group: "wholesale", price: 10 }] }, [
      { item: "501", pricelevel: "1", priceqty: "0", unitprice: "12.5" },
      { item: "501", pricelevel: "2", priceqty: "0", unitprice: "10" },
    ], rules)).toBeUndefined();
  });
});

describe("the pull-changes workflow", () => {
  it("reads the first day of changes, then since the last check", () => {
    const at = new Date("2026-12-02T12:00:00Z");
    expect(windowMinutes({}, at)).toBe(1440);
    expect(windowMinutes({ connection: { last_checked: "2026-12-02T11:45:00Z" } }, at)).toBe(30);
    expect(windowMinutes({ connection: { last_checked: "2026-12-02T10:00:00Z" } }, at)).toBe(130);
  });

  it("brings customers, prices and stock to Swell, and lists SKUs it cannot match", async () => {
    const { ns, store, pull } = await setup({ account: linked("42") });
    ns.state.customers.push({ id: "42", companyname: "Harbor Medical Supply", phone: "555-0100", terms: "Net 30", creditlimit: "25000", pricelevel: "2", pricelevelname: "Wholesale", changed: true });
    ns.state.customers.push({ id: "43", companyname: "Not in Swell", changed: true });
    for (const item of ns.state.items) item.changed = true;
    ns.state.items.push({ id: "504", itemid: "MASK-1", changed: true });
    ns.state.pricing.push(
      { item: "501", pricelevel: "1", priceqty: "0", unitprice: "12" },
      { item: "501", pricelevel: "2", priceqty: "0", unitprice: "10" },
      { item: "502", pricelevel: "2", priceqty: "0", unitprice: "6.5" },
      { item: "502", pricelevel: "2", priceqty: "0", unitprice: "5", currency: "EUR" },
    );
    ns.state.inventory.push(
      { item: "501", location: "1", quantityavailable: "35", quantityonhand: "40" },
      { item: "501", location: "2", quantityavailable: "900", quantityonhand: "900" },
      { item: "502", location: "1", quantityavailable: "10", quantityonhand: "12" },
      { item: "503", location: "1", quantityavailable: "7", quantityonhand: "7" },
    );

    const { result } = await pull();

    expect(result).toMatchObject({ customers: 1, prices: 2, stock: 2, unmatched: 1, halted: false });
    expect(store.accounts.get(data.ACCOUNT_ID)).toMatchObject({ group: "wholesale", $app: { netsuite: { terms: "Net 30", credit_limit: 25000 } } });
    const gloves = store.products.get("p00000000000000000000001")!;
    expect(gloves.prices).toEqual([{ account_group: "wholesale", price: 10 }]);
    expect(gloves.stock_level).toBe(35);
    expect(gloves.$app.netsuite.item_id).toBe("501");
    const gauze = store.products.get("p00000000000000000000002")!;
    expect(gauze.variants[0].prices).toEqual([{ account_group: "wholesale", price: 6.5 }]);
    expect(gauze.variants[0].stock_level).toBe(10);
    expect(gauze.variants[1].stock_level).toBe(7);
    expect(store.stock.map((row) => row.reason_message)).toEqual(["NetSuite stock sync: 40 → 35", "NetSuite stock sync: 0 → 7"]);
    expect(store.pulls[0]).toMatchObject({ status: "done", customers: 1, unmatched: ["MASK-1"] });
    expect(store.settings.connection.last_checked).toBe(store.pulls[0].date_started);
    expect(ns.queries().some((q) => q.includes("location IN (1)"))).toBe(true);
  });

  it("keeps no record of a check that changed nothing", async () => {
    const { store, pull } = await setup();
    await pull();
    expect(store.pulls).toHaveLength(0);
    expect(store.settings.connection.last_checked).toBeTruthy();
  });

  it("does not start while another check runs", async () => {
    const { store, pull } = await setup();
    store.pulls.push({ id: "f00000000000000000000001", status: "running", slot: "running", locked_until: new Date(Date.now() + 60000).toISOString() });
    const { result } = await pull();
    expect(result).toMatchObject({ result: "skipped" });
  });

  it("takes over from a check that died holding the slot", async () => {
    const { store, pull } = await setup();
    store.pulls.push({ id: "f00000000000000000000001", status: "running", slot: "running", locked_until: "2026-01-01T00:00:00.000Z" });
    const { result } = await pull();
    expect(result).not.toMatchObject({ result: "skipped" });
    expect(store.pulls[0]).toMatchObject({ status: "failed", slot: "stale:f00000000000000000000001" });
  });

  it("shows invoices, ships fulfillments with tracking once, and stops following settled orders", async () => {
    const { ns, store, ctx, pull } = await setup({ settings: { invoices: { shipments: true, payments: true, payment_method: "net_terms" } } });
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    const so = ns.state.salesOrders[0].id;
    ns.addFulfillment(so, [{ item: "501", quantity: 5 }, { item: "502", quantity: 10 }], { tracking: "1Z999", shipMethod: "UPS Ground" });
    ns.addInvoice(so, 125, 125);

    await pull();
    let record = store.salesorders[0];
    expect(record.invoices).toEqual([{ id: expect.any(String), number: "INV1", date: "2026-12-02", date_due: "2027-01-01", total: 125, unpaid: 125, status: "Invoice : Open" }]);
    expect(record.unpaid_amount).toBe(125);
    expect(store.shipments).toHaveLength(1);
    expect(store.shipments[0]).toMatchObject({
      order_id: data.ORDER_ID,
      tracking_code: "1Z999",
      carrier_name: "UPS Ground",
      notes: "NetSuite fulfillment IF1",
      items: [
        { order_item_id: "i00000000000000000000001", quantity: 5 },
        { order_item_id: "i00000000000000000000002", quantity: 10 },
      ],
    });
    expect(store.payments).toHaveLength(0);
    expect(record.open).toBe(true);

    // Paid in NetSuite: the payment is recorded in Swell, and the order is no longer followed
    ns.state.invoices[0].foreignamountunpaid = "0";
    ns.state.invoices[0].status = "Invoice : Paid In Full";
    await pull();
    record = store.salesorders[0];
    expect(store.shipments).toHaveLength(1);
    expect(store.payments).toEqual([expect.objectContaining({ order_id: data.ORDER_ID, amount: 125, method: "net_terms" })]);
    expect(record).toMatchObject({ payment_recorded: 125, open: false });

    await pull();
    expect(store.payments).toHaveLength(1);
  });

  it("records a fulfillment of items already shipped in Swell without a second shipment", async () => {
    const { ns, store, ctx, pull } = await setup();
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    store.shipments.push({ id: "s1", order_id: data.ORDER_ID, items: [{ order_item_id: "i00000000000000000000001", quantity: 5 }] });
    ns.addFulfillment(ns.state.salesOrders[0].id, [{ item: "501", quantity: 5 }]);
    await pull();
    expect(store.shipments).toHaveLength(1);
    expect(store.salesorders[0].fulfillments[0]).toMatchObject({ number: "IF1", shipment_id: null, note: expect.stringMatching(/already shipped/) });
  });

  it("stops and alerts once when NetSuite refuses the connection", async () => {
    const { store, pull } = await setup();
    store.setSettings({ ...store.settings, connection: { ...store.settings.connection, certificate_id: "revoked" } });
    const { result } = await pull();
    expect(result).toMatchObject({ halted: true });
    expect(store.alerts).toEqual([expect.objectContaining({ key: "connection" })]);
    expect(store.pulls[0]).toMatchObject({ status: "failed" });
    expect(store.settings.connection.last_checked).toBeUndefined();
  });

  it("names price levels NetSuite does not have", async () => {
    const { store, pull } = await setup({ settings: { customers: { groups: [{ price_level: "Platinum", group: "vip" }] } } });
    await pull();
    expect(store.pulls[0].errors).toEqual(["NetSuite has no price level Platinum, named under Customers in the app's settings."]);
  });
});

describe("review fixes", () => {
  it("leaves group prices alone when NetSuite has none for the level", () => {
    const rules = [{ priceLevel: "Wholesale", group: "wholesale", levelId: "2" }];
    const target = { sku: "GLV-100", product_id: "p1", variant_id: null, price: 12, prices: [{ account_group: "wholesale", price: 10 }], stock_level: 0, stock_tracking: true };
    expect(priceChanges(target, [], rules)).toBeUndefined();
  });

  it("never sets stock to zero for an item without stock rows, nor on a product whose variants hold it", async () => {
    const { ns, store, pull } = await setup();
    ns.state.items.push({ id: "505", itemid: "GZ-PARENT", changed: true });
    store.products.get("p00000000000000000000002")!.sku = "GZ-PARENT";
    store.products.get("p00000000000000000000002")!.stock_level = 99;
    for (const item of ns.state.items) item.changed = true;
    ns.state.inventory.push({ item: "505", location: "1", quantityavailable: "3", quantityonhand: "3" });
    await pull();
    expect(store.products.get("p00000000000000000000001")!.stock_level).toBe(40);
    expect(store.products.get("p00000000000000000000002")!.stock_level).toBe(99);
    expect(store.stock).toHaveLength(0);
  });

  it("does not move the window on when a source could not be read", async () => {
    const { ns, store, pull } = await setup();
    for (const item of ns.state.items) item.changed = true;
    ns.intercept = (c) => (c.q?.includes("FROM pricing") ? new Response(JSON.stringify({ "o:errorDetails": [{ detail: "Unknown identifier PRICEQTY", "o:errorCode": "INVALID_PARAMETER" }] }), { status: 400 }) : undefined);
    ns.state.inventory.push({ item: "501", location: "1", quantityavailable: "30", quantityonhand: "30" });
    const { result } = await pull();
    expect(result).toMatchObject({ stock: 1 });
    expect(store.pulls[0].errors).toEqual(["Prices: Unknown identifier PRICEQTY"]);
    expect(store.settings.connection.last_checked).toBeUndefined();
  });

  it("finds the shipment an interrupted pull created instead of shipping again", async () => {
    const { ns, store, ctx, pull } = await setup();
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    ns.addFulfillment(ns.state.salesOrders[0].id, [{ item: "501", quantity: 5 }]);
    store.shipments.push({ id: "s-earlier", order_id: data.ORDER_ID, notes: "NetSuite fulfillment IF1", items: [{ order_item_id: "i00000000000000000000001", quantity: 5 }] });
    await pull();
    expect(store.shipments).toHaveLength(1);
    expect(store.salesorders[0].fulfillments[0]).toMatchObject({ number: "IF1", shipment_id: "s-earlier" });
  });

  it("waits for a fulfillment that is only picked", async () => {
    const { ns, store, ctx, pull } = await setup();
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    ns.addFulfillment(ns.state.salesOrders[0].id, [{ item: "501", quantity: 5 }]);
    ns.intercept = (c) => {
      if (!c.q?.includes("itemfulfillment")) return undefined;
      return new Response(JSON.stringify({ hasMore: false, items: [{ id: ns.state.fulfillments[0].id, tranid: "IF1", status: "Item Fulfillment : Picked", createdfrom: ns.state.salesOrders[0].id, item: "501", quantity: "-5" }] }), { status: 200 });
    };
    await pull();
    expect(store.shipments).toHaveLength(0);
    expect(store.salesorders[0].fulfillments || []).toHaveLength(0);
  });

  it("records no payment for an invoice settled by a credit memo, and says so once", async () => {
    const { ns, store, ctx, pull } = await setup({ settings: { invoices: { payments: true, payment_method: "net_terms" } } });
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    Object.assign(ns.addInvoice(ns.state.salesOrders[0].id, 125, 0), { applied: ["CustPymt", "CustCred"] });
    await pull();
    expect(store.payments).toHaveLength(0);
    expect(store.salesorders[0].payment_note).toContain("credit memo");
    expect(store.salesorders[0].payment_recorded || 0).toBe(0);
    await pull();
    expect(store.payments).toHaveLength(0);
  });

  it("records no payment without a manual method", async () => {
    const { ns, store, ctx, pull } = await setup({ settings: { invoices: { payments: true } } });
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    ns.addInvoice(ns.state.salesOrders[0].id, 125, 0);
    await pull();
    expect(store.payments).toHaveLength(0);
  });
});

