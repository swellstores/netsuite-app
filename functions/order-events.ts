import { isComplete, claimOrder, requestCancel } from "./lib/send";
import { enabled, sendOn } from "./lib/settings";
import { SEND_WORKFLOW, contextFor, readSettings } from "./lib/start";

export const config: SwellConfig = {
  description: "Record each order that goes to NetSuite and start its run; close the sales order when the order is canceled",
  model: {
    events: ["order.submitted", "order.paid", "order.canceled"],
    conditions: { $settings: { connection: { enabled: true } } },
  },
};

export default async function (req: SwellRequest) {
  // Swell calls the function only while the app is on, but the merchant may have turned it
  // off since the event was recorded
  const settings = await readSettings(req.swell);
  if (!enabled(settings)) {
    return { skipped: "The app is switched off" };
  }
  const type = String(req.data.$event?.type || "");
  const orderId = req.data.id as string;
  const ctx = contextFor(req.swell, settings);

  if (type.endsWith("order.canceled")) {
    const rec = await requestCancel(ctx, orderId);
    if (!rec) {
      return { skipped: "Nothing to close in NetSuite" };
    }
    const run = (await req.swell.workflows.create(SEND_WORKFLOW, { salesorder_id: rec.id })) as { id?: string };
    return { started: run?.id, record: rec.id };
  }

  // Sent when placed: a paid order is placed too, which also covers a draft that was placed
  // and paid in one step. Sent when paid: only order.paid
  const wanted = sendOn(settings) === "paid" ? ["order.paid"] : ["order.submitted", "order.paid"];
  if (!wanted.some((name) => type.endsWith(name)) || req.data.canceled) {
    return { skipped: `Orders are sent when ${sendOn(settings) === "paid" ? "paid" : "placed"}` };
  }
  if (req.data.draft) {
    // order.submitted is also recorded for drafts
    return { skipped: "The order is a draft" };
  }
  const { rec } = await claimOrder(ctx, orderId, type.replace(/^orders\//, ""));
  if (isComplete(rec)) {
    return { skipped: "The order is in NetSuite already", record: rec.id };
  }
  const run = (await req.swell.workflows.create(SEND_WORKFLOW, { salesorder_id: rec.id })) as { id?: string };
  return { started: run?.id, record: rec.id };
}
