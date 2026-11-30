type Row = Record<string, any>;

export const ACCOUNT_ID = "a00000000000000000000001";
export const ORDER_ID = "e00000000000000000000001";

export function account(extra: Row = {}): Row {
  return {
    id: ACCOUNT_ID,
    type: "business",
    name: "Dana Reyes",
    first_name: "Dana",
    last_name: "Reyes",
    email: "dana@harbormedical.test",
    phone: "555-0100",
    group: null,
    billing: { company: "Harbor Medical Supply", name: "Dana Reyes", address1: "1 Pier Rd", city: "Portland", state: "OR", zip: "97201", country: "US" },
    ...extra,
  };
}

export function products(): Row[] {
  return [
    { id: "p00000000000000000000001", name: "Nitrile gloves", sku: "GLV-100", price: 12, prices: [], stock_level: 40, stock_tracking: true },
    {
      id: "p00000000000000000000002",
      name: "Gauze pads",
      sku: null,
      price: 8,
      prices: [],
      stock_tracking: true,
      variants: [
        { id: "v00000000000000000000001", name: "4x4", sku: "GZ-44", price: 8, prices: [], stock_level: 10 },
        { id: "v00000000000000000000002", name: "2x2", sku: "GZ-22", price: 6, prices: [], stock_level: 0 },
      ],
    },
  ];
}

export function order(extra: Row = {}): Row {
  return {
    id: ORDER_ID,
    number: "1042",
    account_id: ACCOUNT_ID,
    currency: "USD",
    date_created: "2026-12-01T15:30:00.000Z",
    grand_total: 125,
    shipment_total: 15,
    payment_balance: -125,
    billing: { name: "Dana Reyes", company: "Harbor Medical Supply", address1: "1 Pier Rd", city: "Portland", state: "OR", zip: "97201", country: "US", method: "net_terms" },
    shipping: { name: "Dana Reyes", address1: "9 Dock St", city: "Portland", state: "OR", zip: "97202", country: "US", service: "ground" },
    items: [
      { id: "i00000000000000000000001", product_id: "p00000000000000000000001", quantity: 5, price: 12, price_total: 60, discount_total: 0 },
      { id: "i00000000000000000000002", product_id: "p00000000000000000000002", variant_id: "v00000000000000000000001", quantity: 10, price: 6, price_total: 60, discount_total: 10 },
    ],
    $app: { wholesale_desk: { po_number: "PO-4471", date_due: "2026-12-31T00:00:00.000Z" } },
    ...extra,
  };
}

export function items(): Row[] {
  return [
    { id: "501", itemid: "GLV-100", upccode: "0001", isinactive: "F" },
    { id: "502", itemid: "GZ-44", upccode: "0002", isinactive: "F" },
    { id: "503", itemid: "GZ-22", upccode: "0003", isinactive: "F" },
  ];
}

export function settings(connection: Row, extra: Row = {}): Row {
  return {
    id: "appsettings0000000000000",
    connection,
    orders: { send_on: "submitted", status: "B", ship_methods: [{ service: "ground", ship_item: "77" }] },
    customers: { groups: [{ price_level: "Wholesale", group: "wholesale" }, { price_level: "1", group: "" }] },
    catalog: { prices: true, stock: true, currency: "USD", stock_locations: ["1"] },
    invoices: { shipments: true, payments: false },
    ...extra,
  };
}
