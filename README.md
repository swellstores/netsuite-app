# NetSuite for Swell

Keeps [NetSuite](https://www.netsuite.com/) as the system of record for a B2B business, and Swell as the place its buyers order. Orders go to NetSuite as sales orders the moment they're placed. Customers, price levels, prices and stock come back from NetSuite every 15 minutes, and so do the invoices and shipments of the app's sales orders.

The app runs inside Swell and needs nothing installed in NetSuite: no SuiteScript, RESTlets or SuiteApp. It connects with NetSuite's OAuth 2.0 client credentials (machine to machine) and uses the REST record API and SuiteQL.

> **Status: v1, tested against a fake NetSuite only.** Every flow below passes the test suite (`npm test`), which plays NetSuite's API, its errors and its limits. It has not yet run against a real NetSuite account. The NetSuite fields that most need checking on a sandbox are listed under [Before the first live store](#before-the-first-live-store).

## What moves where

| Data | Direction | When | Who wins |
| --- | --- | --- | --- |
| Orders | Swell → NetSuite | When placed (or when paid, a setting) | Swell: the order as the buyer placed it |
| New customers | Swell → NetSuite | With their first order | Swell creates; NetSuite owns them after |
| Payment terms, credit limit, price level → customer group | NetSuite → Swell | Every 15 minutes | NetSuite |
| Company name and phone | Both ways | On change in Swell; every 15 minutes from NetSuite | The change the app sees last |
| Prices per customer group, with quantity breaks | NetSuite → Swell | Every 15 minutes, or a full sync | NetSuite, for products matched by SKU |
| Stock | NetSuite → Swell | Every 15 minutes, or a full sync | NetSuite, for products with stock tracking on |
| Invoices (number, total, amount due, due date, status) | NetSuite → Swell | Every 15 minutes | NetSuite |
| Item fulfillments → Swell shipments with tracking | NetSuite → Swell | Every 15 minutes | NetSuite |
| Payment, once the order's invoices are paid by customer payments or deposits | NetSuite → Swell | Every 15 minutes, if turned on | NetSuite |
| Cancellation | Swell → NetSuite | When the order is canceled | Closed in NetSuite only while nothing is fulfilled or billed |

## Setup

You need a NetSuite administrator for steps 1 to 4. Do it in a sandbox first: a sandbox account ID ends in `_SB1` or similar, and the app works with it as it is.

### 1. Turn on the features (NetSuite)

Setup > Company > Enable Features > SuiteCloud:

- **REST Web Services**
- **OAuth 2.0**

### 2. Create a role and an integration user (NetSuite)

Create a role for the integration (Setup > Users/Roles > Manage Roles > New), with these permissions:

| Tab | Permission | Level |
| --- | --- | --- |
| Transactions | Sales Order | Edit |
| Transactions | Invoice | View |
| Transactions | Item Fulfillment | View |
| Transactions | Find Transaction | View |
| Lists | Customers | Edit |
| Lists | Items | View |
| Lists | Locations, Subsidiaries (OneWorld), Price Levels, Terms | View |
| Setup | REST Web Services | Full |
| Setup | Log in using OAuth 2.0 Access Tokens | Full |
| Reports | SuiteAnalytics Workbook | Edit (SuiteQL) |

Give the role to the employee the app acts as. A dedicated integration user keeps NetSuite's audit trail readable.

### 3. Create the integration record (NetSuite)

Setup > Integration > Manage Integrations > New:

- Name: `Swell`
- State: Enabled
- Under OAuth 2.0: tick **Client Credentials (Machine to Machine) Grant** and the scope **REST Web Services**. Leave the other grants and Token-Based Authentication off.

Save. NetSuite shows the **Client ID** (consumer key) once: copy it.

### 4. Connect the certificate (Swell, then NetSuite)

1. In Swell, install the app, open Apps > NetSuite > Settings, and choose **Create certificate**. The app makes a key pair for your store, keeps the private key, and fills in **Certificate to upload in NetSuite**.
2. Copy all of the certificate, including the `BEGIN` and `END` lines, into a text file named `swell.pem`.
3. In NetSuite: Setup > Integration > Manage Authentication > **OAuth 2.0 Client Credentials (M2M) Setup** > Create New. Choose the integration user, the role from step 2 and the `Swell` integration, upload `swell.pem`, and save. Copy the **Certificate ID** NetSuite shows.

The certificate is valid for two years. To renew it, choose Create certificate again and repeat this step straight away: the old certificate stops working as soon as the new one is made.

### 5. Settings (Swell)

**Connection.** Enter the **Account ID** (Setup > Company > Company Information), the **Client ID** and the **Certificate ID**, save, and choose **Test connection**. It lists your subsidiaries, locations, price levels and terms with their IDs, and names anything in the settings that NetSuite doesn't have.

**Orders.**

- **Send orders to NetSuite** when they're placed (default) or when they're paid.
- **Send orders from** all customers, or business accounts only.
- **Sales order status**: pending fulfillment (default) or pending approval.
- **NetSuite field that holds the SKU**: `itemid` (Item Name/Number, the default), `upccode`, or a custom item field such as `custitem_sku`. Every item on a Swell order needs a SKU that's in NetSuite. Use non-inventory or service items in NetSuite for things you don't stock.
- **Location, Department, Class**: optional IDs for every sales order.
- **Shipping methods**: optional rows that map a Swell shipping service ID to a NetSuite shipping item ID.
- **Extra fields**: optional rows that copy a Swell order field to a custom body field, such as `$app.wholesale_desk.date_due` → `custbody_due_date`.
- **Close the sales order when the Swell order is canceled**: on by default.

**Customers.**

- **Subsidiary for new customers**: OneWorld accounts only.
- **Price levels and customer groups**: a row per NetSuite price level, by name or ID, with the Swell customer group it becomes. Create the groups first under Settings > Customers. A row with no group makes that price level the regular price.

**Prices and stock.**

- **Sync prices from NetSuite** (on) and **Currency** (`USD` unless your store sells in another).
- **Sync stock from NetSuite** (on), **Stock locations** (the location IDs whose stock you sell online; empty means all), and **Stock quantity** (available or on hand).

**Invoices and shipments.**

- **Create Swell shipments from NetSuite fulfillments** (on).
- **Record the payment in Swell when a NetSuite invoice is paid** (off), and **Record payments as**: the ID of a manual payment method, such as your method for payment terms. Enter a manual method, never a card or store credit, which would charge the customer. A payment is recorded once nothing is due on the order's invoices and they were settled by customer payments or deposits. Invoices settled another way, such as with a credit memo, are noted on the record under **Payment check**, and no payment is recorded.

### 6. Start

Turn on **Sync with NetSuite**. Then, from the Actions menu on the app's page:

- **Sync all prices and stock**: a full sync of every item with a SKU and every linked customer. Run it once after setup.
- **Send to NetSuite**: on an order, or on selected orders in the order list. Use it for orders placed before the app was on.

Settings are separate for the store's test and live environments, and both start empty. Connect the test environment to a NetSuite sandbox.

## What the app sends

**The customer.** The order's Swell account is matched to a NetSuite customer, first by the external ID the app gives the customers it creates (`swell-acc-<account id>`). An account **in a customer group** is then matched by e-mail address to an existing NetSuite customer. Other accounts are never matched by e-mail: anyone can register with someone else's address, and the match would give them that customer's prices, terms and credit. Only the merchant can put an account in a customer group, so to connect a buyer to their existing NetSuite customer, put their account in a group before their first order. With no match, a customer is created: a company when the account has a company name, a person otherwise, with e-mail, phone, the billing address and the subsidiary from the settings. The NetSuite ID is saved on the Swell account, so the lookup happens once per customer.

A customer matched by e-mail existed in NetSuite before Swell, so its company name and phone stay as NetSuite has them: changes in Swell are not sent to it. Customers the app created sync both ways.

**The sales order.**

| NetSuite field | From Swell |
| --- | --- |
| External ID | `swell-<order id>`, so NetSuite never takes the order twice |
| Customer | As above |
| Date | The day the order was placed |
| Status | From the settings |
| PO # (`otherRefNum`) | `$app.wholesale_desk.po_number`, as Wholesale Desk writes it, or the order's `po_number` |
| Memo | `Swell order 1042` |
| Lines | One per item, matched by SKU. Quantity, and the price the buyer saw after the item's discounts, as a custom price |
| Shipping cost and shipping item | The order's shipping total, and the item mapped to its shipping service |
| Shipping and billing address | From the order |
| Location, department, class, custom body fields | From the settings |

NetSuite applies the customer's payment terms and calculates the tax, with legacy tax, SuiteTax or Avalara, whichever the account uses. On a store whose prices include tax, the app sends each line and the shipping charge without the tax, for NetSuite to add its own. If NetSuite's total differs from the Swell order's, the record notes it under **Total check**, but the order isn't stopped.

## In the dashboard

- **Orders > NetSuite sales orders**: every order the app sent or tried to send, with tabs for **Needs attention**, **In NetSuite**, **Awaiting invoice or shipment** and **Skipped**. A record shows the sales order number, its status in NetSuite, invoices, fulfillments, and **View in NetSuite**. Records that need attention have **Retry** and **Mark as resolved**.
- **The order's NetSuite tab**, the NetSuite number and status columns in the order list, and **Send to NetSuite** in the order's Actions menu.
- **The customer's NetSuite tab**: NetSuite customer ID, terms, credit limit and price level.
- **Orders > NetSuite pulls**: each check that changed something or met a problem, with counts and the SKUs that don't match a Swell product.
- **The Swell Agent** can run the same actions: send an order, retry failed orders, get changes now, sync all prices and stock.
- **E-mail**: the store's administrators get one e-mail when NetSuite refuses the connection, and one when orders need attention. They don't get one per order.

## When something goes wrong

| What happens | What the app does |
| --- | --- |
| NetSuite is busy (its limit on concurrent requests, shared by all integrations) or down | Waits and retries for about ten minutes, then every 15 minutes for a day, then lists the order under Needs attention |
| The answer to a create is lost | Looks up the sales order by its external ID before sending again. NetSuite also refuses a second record with the same external ID, and the app then adopts the first |
| An item's SKU isn't in NetSuite, or is on two items | The order is listed under Needs attention with the SKUs. Correct them and choose Retry |
| NetSuite refuses the certificate or the client ID | Orders wait under Needs attention, checks stop, and the administrators get one e-mail. After fixing it, choose Retry failed orders |
| A fulfillment ships items already shipped in Swell | No second shipment; the fulfillment is noted on the record |
| A canceled order was partly fulfilled or billed | The sales order stays open, and the record says why |
| A draft order | Not sent until it's placed |
| A NetSuite fulfillment is picked or packed but not shipped | No Swell shipment until it ships |
| A check for changes can't read one source (for example, a SuiteQL column the account doesn't have) | The other sources still sync, the problem is shown under NetSuite pulls, and the next check reads the same period again |

## Known limits of v1

- **Stock between an order and its sales order.** Swell's stock drops when an order is placed. NetSuite's available quantity drops once the sales order commits it. Until then, a stock sync can set Swell back to NetSuite's level: briefly with orders sent when placed, or until payment with orders sent when paid, or longer for sales orders pending approval. Keep a small buffer on fast sellers, or sync stock as on hand.
- **Several NetSuite customers with one e-mail address.** An account in a customer group is matched to the one with the lowest internal ID.
- **Customer-specific prices, multiple currencies, returns and quotes** are not synced yet.

## Development

```bash
npm ci
npm test
npm run typecheck
```

Node 22 or later. The tests run in the Workers runtime against a fake NetSuite (`test/helpers/netsuite.ts`) and a fake store API (`test/helpers/store.ts`). The fake checks the app's signed JWT against the key the app made, and answers SuiteQL and the record API.

Every SuiteQL query is in [functions/lib/queries.ts](functions/lib/queries.ts). NetSuite's tables vary between accounts (OneWorld, Multiple Currencies, Multi-Location Inventory), so the queries are kept there to be corrected in one place.

### Before the first live store

These are written from NetSuite's documentation and need checking on a sandbox. Each one is marked `VERIFY` in the code.

1. **Certificate type.** The app makes an EC P-256 certificate and signs ES256. Confirm NetSuite's M2M setup accepts it.
2. **Price breaks.** `pricing.priceqty` as the quantity where a break starts, and `currency.symbol` as the ISO code (`queries.ts`, `prices`).
3. **Stock.** `inventoryitemlocations` with `quantityavailable` and `quantityonhand`, on accounts with and without Multi-Location Inventory.
4. **Changed items.** `transactionline.isinventoryaffecting`, which finds items whose stock moved without the item record changing.
5. **Invoices and fulfillments.** `transactionline.createdfrom` on an invoice's main line and on fulfillment lines.
6. **Closing.** `quantityFulfilled`, `quantityBilled` and `isClosed` on the REST sales order's lines, and that a PATCH with `line` numbers changes only those lines.
7. **Tracking.** The `package` sublist and `packageTrackingNumber` on the REST item fulfillment.
8. **Addresses.** `country` as `{ "id": "US" }` in address subrecords.
9. **Payments in Swell.** The `POST /payments` the app sends for invoices paid in NetSuite, on a Swell test store.
10. **Shipping cost without a shipping item.** Whether NetSuite takes `shippingCost` on a sales order with no `shipMethod`.
11. **Shipment e-mails.** Shipments the app creates are written with `$events: true`. Check that the customer gets the usual shipment e-mail, once.
12. **The role.** The permissions in Setup step 2 are the expected minimum for these records and SuiteQL. Confirm none is missing and none is extra.
13. **What settled an invoice.** `nexttransactionlinelink` with `linktype = 'Payment'`, and `CustPymt` and `DepAppl` as the kinds that count as money received (`queries.ts`, `invoiceApplications`).

## License

MIT. See [LICENSE](LICENSE). Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
