import { settleAlerts } from "./lib/alerts";
import type { SalesOrderRecord } from "./lib/ledger";
import { isRecordId } from "./lib/problem";

export const config: SwellConfig = {
  description: "Mark an order that needs attention as handled outside the app",
  action: true,
};

export default async function (req: SwellRequest) {
  const id = req.data.$action?.record_id;
  if (!isRecordId(id)) {
    throw new SwellError("Unknown record", { status: 400 });
  }
  const rec = (await req.swell.get(`/salesorders/${id}`)) as SalesOrderRecord;
  if (!rec?.id) {
    throw new SwellError("The record no longer exists", { status: 404 });
  }
  if (rec.status === "sent" && rec.cancel !== "requested") {
    throw new SwellError("This order is in NetSuite. There is nothing to resolve.", { status: 409 });
  }
  const number = typeof req.data.number === "string" ? req.data.number.trim().slice(0, 50) : "";
  await req.swell.put(`/salesorders/${rec.id}`, {
    status: rec.netsuite_id ? "sent" : "resolved",
    cancel: rec.cancel === "requested" ? "kept" : rec.cancel ?? null,
    locked_until: null,
    date_submitted: null,
    date_pending: null,
    ...(number && !rec.netsuite_id ? { number, name: `Sales order ${number}` } : {}),
  });
  await settleAlerts(req.swell);
  return { message: rec.netsuite_id ? "Marked as resolved. The sales order stays in NetSuite as it is." : "Marked as resolved. The app will not send this order." };
}
