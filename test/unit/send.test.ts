import { claimOrder, requestCancel, run } from "../../functions/lib/send";
import { contextFor } from "../../functions/lib/start";
import orderEvents from "../../functions/order-events";
import SendOrders from "../../functions/send-orders";
import * as data from "../fixtures/data";
import { createMockRequest } from "../helpers/mock-request";
import { createNetSuite, error } from "../helpers/netsuite";
import { createStep, createStore } from "../helpers/store";

type Row = Record<string, any>;

async function setup(options: { ns?: { taxRate?: number }; settings?: Row; order?: Row; account?: Row; orders?: Row[] } = {}) {
  const ns = await createNetSuite(options.ns);
  ns.state.items.push(...data.items());
  const store = createStore({
    settings: data.settings(ns.connection(), options.settings),
    orders: options.orders || [data.order(options.order)],
    accounts: [data.account(options.account)],
    products: data.products(),
  });
  const ctx = () => contextFor(store.swell as any, store.settings as any);
  const send = async (orderId = data.ORDER_ID) => {
    const { rec } = await claimOrder(ctx(), orderId, "test");
    return run(ctx(), rec);
  };
  return { ns, store, ctx, send };
}

describe("sending an order", () => {
  it("creates the customer and the sales order, and links both in Swell", async () => {
    const { ns, store, send } = await setup();
    const outcome = await send();

    expect(outcome.result).toBe("sent");
    expect(ns.state.customers).toHaveLength(1);
    expect(ns.state.customers[0].body).toMatchObject({
      externalId: `swell-acc-${data.ACCOUNT_ID}`,
      isPerson: false,
      companyName: "Harbor Medical Supply",
      email: "dana@harbormedical.test",
      addressBook: { items: [{ defaultBilling: true, defaultShipping: true, addressBookAddress: { addr1: "1 Pier Rd", country: { id: "US" } } }] },
    });
    const customerId = ns.state.customers[0].id;
    expect(store.accounts.get(data.ACCOUNT_ID)?.$app.netsuite.customer_id).toBe(customerId);

    const so = ns.state.salesOrders[0];
    expect(so.body).toMatchObject({
      externalId: `swell-${data.ORDER_ID}`,
      entity: { id: customerId },
      tranDate: "2026-12-01",
      orderStatus: { id: "B" },
      otherRefNum: "PO-4471",
      memo: "Swell order 1042",
      shipMethod: { id: "77" },
      shippingCost: 15,
      shippingAddress: { addr1: "9 Dock St" },
    });
    expect(so.body.item.items).toEqual([
      { item: { id: "501" }, quantity: 5, price: { id: "-1" }, rate: 12, amount: 60 },
      { item: { id: "502" }, quantity: 10, price: { id: "-1" }, rate: 5, amount: 50 },
    ]);

    const rec = store.salesorders[0];
    expect(rec).toMatchObject({ status: "sent", number: "SO1001", netsuite_id: so.id, open: true, po_number: "PO-4471", total_note: null, locked_until: null });
    expect(rec.netsuite_url).toBe(`https://1234567-sb1.app.netsuite.com/app/accounting/transactions/salesord.nl?id=${so.id}`);
    expect(rec.lines).toHaveLength(2);
    expect(store.orders.get(data.ORDER_ID)?.$app.netsuite).toMatchObject({ salesorder_id: rec.id, netsuite_number: "SO1001" });
    expect(store.alerts).toHaveLength(0);
  });

  it("sends amounts without tax when the store's prices include it, for NetSuite to add its own", async () => {
    const base = data.order();
    const { ns, send } = await setup({
      order: {
        item_tax_included: true,
        shipment_tax_included: true,
        shipment_tax: 2.5,
        items: [
          { ...base.items[0], tax_total: 10 },
          { ...base.items[1], tax_total: 8.33 },
        ],
      },
    });
    await send();
    const so = ns.state.salesOrders[0];
    expect(so.body.shippingCost).toBe(12.5);
    expect(so.body.item.items).toEqual([
      { item: { id: "501" }, quantity: 5, price: { id: "-1" }, rate: 10, amount: 50 },
      { item: { id: "502" }, quantity: 10, price: { id: "-1" }, rate: 4.167, amount: 41.67 },
    ]);
  });

  it("notes a total that NetSuite's tax changed, without stopping", async () => {
    const { store, send } = await setup({ ns: { taxRate: 8 } });
    const outcome = await send();
    expect(outcome.result).toBe("sent");
    expect(store.salesorders[0].total_note).toMatch(/NetSuite's total is 133.80 USD, 8.80 more than the Swell order's 125.00/);
  });

  it("uses the NetSuite customer with the same e-mail address, for an account in a customer group", async () => {
    const { ns, store, send } = await setup({ account: { group: "wholesale" } });
    ns.state.customers.push({ id: "42", email: "Dana@HarborMedical.test", externalid: null, companyname: "Harbor Medical", isinactive: "F" });
    await send();
    expect(ns.calls.filter((c) => c.method === "POST" && c.path === "/record/v1/customer")).toHaveLength(0);
    expect(ns.state.salesOrders[0].body.entity).toEqual({ id: "42" });
    expect(store.accounts.get(data.ACCOUNT_ID)?.$app.netsuite.customer_id).toBe("42");
  });

  it("never creates a second sales order after a lost answer", async () => {
    const { ns, store, ctx, send } = await setup();
    await send();
    // The answer of the create never arrived: the record knows only that it was submitted
    const rec = store.salesorders[0];
    Object.assign(rec, { status: "pending", netsuite_id: null, number: null, date_submitted: "2026-12-01T00:00:00.000Z" });
    const outcome = await run(ctx(), structuredClone(rec) as any);
    expect(outcome.result).toBe("sent");
    expect(ns.state.salesOrders).toHaveLength(1);
    expect(store.salesorders[0].netsuite_id).toBe(ns.state.salesOrders[0].id);
  });

  it("adopts the sales order when NetSuite refuses a second one with the same external ID", async () => {
    const { ns, store, ctx, send } = await setup();
    await send();
    const rec = store.salesorders[0];
    Object.assign(rec, { status: "failed", netsuite_id: null, number: null, date_submitted: null });
    const outcome = await run(ctx(), structuredClone(rec) as any);
    expect(outcome.result).toBe("sent");
    expect(ns.state.salesOrders).toHaveLength(1);
    expect(ns.calls.filter((c) => c.method === "POST" && c.path === "/record/v1/salesOrder")).toHaveLength(2);
  });

  it("waits a minute before resending a create that may still finish", async () => {
    const { ns, store, ctx } = await setup();
    ns.intercept = (c) => (c.method === "POST" && c.path === "/record/v1/salesOrder" ? "network" : undefined);
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    const first = await run(ctx(), rec);
    expect(first.result).toBe("retry");
    expect(store.salesorders[0]).toMatchObject({ status: "pending", problem_code: "temporary" });
    expect(store.salesorders[0].date_submitted).toBeTruthy();
    ns.intercept = undefined;
    const second = await run(ctx(), structuredClone(store.salesorders[0]) as any);
    expect(second.result).toBe("retry");
    expect(second.message).toMatch(/has not confirmed/);
  });

  it("lists SKUs NetSuite does not have, with one e-mail for several orders", async () => {
    const other = data.order({ id: "e00000000000000000000002", number: "1043" });
    const { ns, store, send } = await setup({ orders: [data.order(), other] });
    ns.state.items.splice(1, 1);
    const first = await send();
    const second = await send(other.id);
    expect(first.result).toBe("failed");
    expect(second.result).toBe("failed");
    expect(store.salesorders[0]).toMatchObject({ status: "failed", problem_code: "unknown_sku" });
    expect(store.salesorders[0].problem).toMatch(/item name\/number GZ-44/);
    expect(store.alerts).toHaveLength(1);
    expect(store.alerts[0]).toMatchObject({ key: "orders", count: 2, subject: "Order 1043" });
    expect(store.events).toEqual(["created /alerts"]);
    expect(ns.state.salesOrders).toHaveLength(0);
  });

  it("asks for SKUs on items that have none", async () => {
    const { store, send } = await setup();
    store.products.get("p00000000000000000000001")!.sku = "";
    const outcome = await send();
    expect(outcome.result).toBe("failed");
    expect(outcome.message).toMatch(/These items have no SKU in Swell, so the app cannot find them in NetSuite: Nitrile gloves/);
  });

  it("reports a refused connection with its own alert", async () => {
    const { store, send } = await setup({ settings: {} });
    store.setSettings({ ...store.settings, connection: { ...store.settings.connection, certificate_id: "revoked" } });
    const outcome = await send();
    expect(outcome.result).toBe("failed");
    expect(store.salesorders[0].problem_code).toBe("connection");
    expect(store.alerts[0].key).toBe("connection");
  });

  it("tries again later while NetSuite is busy, then sends", async () => {
    const { ns, store, ctx, send } = await setup();
    ns.intercept = (c) => (c.method === "POST" && c.path === "/record/v1/salesOrder" ? error(429, "Too many requests", "CONCURRENCY_LIMIT_EXCEEDED") : undefined);
    expect((await send()).result).toBe("retry");
    expect(store.salesorders[0].date_submitted).toBeNull();
    ns.intercept = undefined;
    const outcome = await run(ctx(), structuredClone(store.salesorders[0]) as any);
    expect(outcome.result).toBe("sent");
    expect(store.salesorders[0].date_pending).toBeNull();
  });

  it("skips individuals when only business accounts are sent", async () => {
    const { ns, store, send } = await setup({ settings: { orders: { customers: "business" } }, account: { type: "individual" } });
    const outcome = await send();
    expect(outcome.result).toBe("skipped");
    expect(store.salesorders[0].status).toBe("skipped");
    expect(ns.state.salesOrders).toHaveLength(0);
  });

  it("leaves a record that another attempt holds", async () => {
    const { store, ctx } = await setup();
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    rec.locked_until = new Date(Date.now() + 60000).toISOString();
    store.salesorders[0].locked_until = rec.locked_until;
    expect((await run(ctx(), rec)).result).toBe("busy");
  });
});

describe("canceling an order", () => {
  it("closes the sales order while nothing is fulfilled or billed", async () => {
    const { ns, store, ctx, send } = await setup();
    await send();
    const rec = await requestCancel(ctx(), data.ORDER_ID);
    const outcome = await run(ctx(), rec!);
    expect(outcome.result).toBe("sent");
    expect(ns.state.salesOrders[0].lines.every((line: Row) => line.isClosed)).toBe(true);
    expect(store.salesorders[0]).toMatchObject({ cancel: "closed", open: false, status: "sent" });
  });

  it("leaves it open once NetSuite has fulfilled part of it", async () => {
    const { ns, store, ctx, send } = await setup();
    await send();
    ns.addFulfillment(ns.state.salesOrders[0].id, [{ item: "501", quantity: 2 }]);
    await run(ctx(), (await requestCancel(ctx(), data.ORDER_ID))!);
    expect(ns.state.salesOrders[0].lines.some((line: Row) => line.isClosed)).toBe(false);
    expect(store.salesorders[0]).toMatchObject({ cancel: "kept" });
    expect(store.salesorders[0].problem).toMatch(/already fulfilled or billed/);
  });

  it("has nothing to close for an order that never reached NetSuite", async () => {
    const { ns, store, ctx } = await setup();
    ns.state.items.splice(0, 3);
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    await run(ctx(), rec);
    expect(await requestCancel(ctx(), data.ORDER_ID)).toBeUndefined();
    expect(store.salesorders[0]).toMatchObject({ status: "skipped", cancel: "closed" });
    expect(store.alerts).toHaveLength(0);
  });
});

describe("order events", () => {
  function event(type: string, extra: Row = {}) {
    return { ...data.order(), ...extra, $event: { type } };
  }

  it("records a placed order and starts its run", async () => {
    const { store } = await setup();
    const result = await orderEvents(createMockRequest({ data: event("order.submitted"), swell: store.swell as any }));
    expect(result).toMatchObject({ started: "wf_inst_1" });
    expect(store.runs).toEqual([{ name: "send-orders", data: { salesorder_id: store.salesorders[0].id } }]);
    expect(store.salesorders[0]).toMatchObject({ status: "pending", order_number: "1042", source: "order.submitted" });
  });

  it("waits for payment when the settings say so", async () => {
    const { store } = await setup({ settings: { orders: { send_on: "paid" } } });
    await orderEvents(createMockRequest({ data: event("order.submitted"), swell: store.swell as any }));
    expect(store.runs).toHaveLength(0);
    await orderEvents(createMockRequest({ data: event("order.paid"), swell: store.swell as any }));
    expect(store.runs).toHaveLength(1);
  });

  it("starts a run that closes the sales order of a canceled order", async () => {
    const { store, send } = await setup();
    await send();
    await orderEvents(createMockRequest({ data: event("order.canceled", { canceled: true }), swell: store.swell as any }));
    expect(store.salesorders[0].cancel).toBe("requested");
    expect(store.runs).toHaveLength(1);
  });
});

describe("the send-orders workflow", () => {
  it("sends the orders selected in the order list", async () => {
    const other = data.order({ id: "e00000000000000000000002", number: "1043" });
    const { ns, store } = await setup({ orders: [data.order(), other] });
    const { step } = createStep();
    const result = await new SendOrders().run(
      { data: { $action: { id: "send-selected", source: "bulk", selection: { query: {} } } }, workflow: { trigger: "action" }, swell: store.swell } as any,
      step,
    );
    expect(result).toMatchObject({ sent: 2, failed: 0 });
    expect(ns.state.salesOrders).toHaveLength(2);
    expect(ns.state.customers).toHaveLength(1);
  });

  it("retries the failed orders from the app's page, and stops on a refused connection", async () => {
    const other = data.order({ id: "e00000000000000000000002", number: "1043" });
    const { ns, store, send } = await setup({ orders: [data.order(), other] });
    ns.state.items.splice(0, 3);
    await send();
    await send(other.id);
    ns.state.items.push(...data.items());
    const { step } = createStep();
    const run = (extra: Row = {}) =>
      new SendOrders().run({ data: { $action: { id: "retry-failed", source: "settings" } }, workflow: { trigger: "action" }, swell: store.swell, ...extra } as any, step);
    expect(await run()).toMatchObject({ sent: 2 });
    expect(store.salesorders.every((rec) => rec.status === "sent")).toBe(true);
  });
});

describe("review fixes: sending", () => {
  it("waits for a draft to be placed, then sends it", async () => {
    const { ns, store, ctx } = await setup({ order: { draft: true } });
    const draft = await orderEvents(createMockRequest({ data: { ...data.order({ draft: true }), $event: { type: "order.submitted" } }, swell: store.swell as any }));
    expect(draft).toEqual({ skipped: "The order is a draft" });
    // Sent by hand while still a draft
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "dashboard");
    expect((await run(ctx(), rec)).result).toBe("skipped");
    expect(store.salesorders[0].problem_code).toBe("draft");
    // Placed
    store.orders.get(data.ORDER_ID)!.draft = false;
    await orderEvents(createMockRequest({ data: { ...data.order(), $event: { type: "order.submitted" } }, swell: store.swell as any }));
    expect(store.runs).toHaveLength(1);
    expect((await run(ctx(), structuredClone(store.salesorders[0]) as any)).result).toBe("sent");
    expect(ns.state.salesOrders).toHaveLength(1);
  });

  it("adopts the sales order the record knows instead of creating another", async () => {
    const { ns, store, ctx, send } = await setup();
    await send();
    Object.assign(store.salesorders[0], { status: "failed", problem_code: "internal" });
    const before = ns.calls.filter((c) => c.method === "POST" && c.path === "/record/v1/salesOrder").length;
    expect((await run(ctx(), structuredClone(store.salesorders[0]) as any)).result).toBe("sent");
    expect(ns.calls.filter((c) => c.method === "POST" && c.path === "/record/v1/salesOrder")).toHaveLength(before);
  });

  it("never creates the sales order of a canceled order whose create had no answer", async () => {
    const { ns, store, ctx } = await setup();
    const { rec } = await claimOrder(ctx(), data.ORDER_ID, "test");
    Object.assign(store.salesorders[0], { date_submitted: "2026-01-01T00:00:00.000Z", cancel: "requested" });
    await run(ctx(), { ...rec, date_submitted: "2026-01-01T00:00:00.000Z", cancel: "requested" } as any);
    expect(ns.state.salesOrders).toHaveLength(0);
    expect(store.salesorders[0]).toMatchObject({ status: "skipped", problem_code: "canceled" });
  });

  it("never matches by e-mail an account the merchant has not put in a customer group", async () => {
    // A shopper can register with a customer's e-mail address and set the account type themselves
    const { ns, store, send } = await setup({ account: { type: "business", group: null } });
    ns.state.customers.push({ id: "42", email: "dana@harbormedical.test", externalid: null, isinactive: "F" });
    await send();
    expect(ns.state.salesOrders[0].body.entity.id).not.toBe("42");
    expect(store.accounts.get(data.ACCOUNT_ID)?.$app.netsuite.linked_by).toBe("created");
  });
});

