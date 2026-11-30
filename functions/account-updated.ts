import { pushContact } from "./lib/customers";
import { NetSuiteError } from "./lib/netsuite";
import { APP_ID, enabled } from "./lib/settings";
import { contextFor, readSettings } from "./lib/start";

export const config: SwellConfig = {
  description: "Copy a linked customer's company name and phone to NetSuite when they are changed in Swell",
  model: {
    events: ["account.updated"],
    conditions: { $settings: { connection: { enabled: true } } },
  },
};

export default async function (req: SwellRequest) {
  const changed = req.data.$event?.data || {};
  if (!("phone" in changed) && !("billing" in changed) && !("shipping" in changed) && !("name" in changed)) {
    return { skipped: "No company name or phone changed" };
  }
  if (!req.data.$app?.[APP_ID]?.customer_id) {
    return { skipped: "Not linked to a NetSuite customer" };
  }
  const settings = await readSettings(req.swell);
  if (!enabled(settings)) {
    return { skipped: "The app is switched off" };
  }
  const started = Date.now();
  const ctx = contextFor(req.swell, settings, started + 8000);
  const account = (await req.swell.get(`/accounts/${req.data.id}`)) as Record<string, any>;
  try {
    const pushed = await pushContact(req.swell, ctx.conn, account);
    return pushed ? { updated: account.$app?.[APP_ID]?.customer_id } : { skipped: "Nothing changed since the last sync" };
  } catch (err) {
    if (err instanceof NetSuiteError && err.temporary) {
      // Swell delivers the event again later
      throw new SwellError(err.message, { status: 503 });
    }
    console.error("Unable to update the NetSuite customer", (err as Error).message);
    throw new SwellError((err as Error).message, { status: 400, retry: false });
  }
}
