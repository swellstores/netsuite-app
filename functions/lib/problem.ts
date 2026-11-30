export type SwellRecord = Record<string, any>;

/** A reason not to send an order. `failed` needs the merchant; `skipped` is outside what the app does */
export class Problem extends Error {
  status: "failed" | "skipped";
  code: string;

  constructor(status: "failed" | "skipped", code: string, message: string) {
    super(message);
    this.name = "Problem";
    this.status = status;
    this.code = code;
  }
}

export function isRecordId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);
}

/** Reads a dotted path such as `$app.wholesale_desk.po_number` from a record */
export function pick(record: SwellRecord | undefined, path: string): unknown {
  let value: any = record;
  for (const part of path.split(".")) {
    if (value === null || value === undefined) {
      return undefined;
    }
    value = value[part];
  }
  return value;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
