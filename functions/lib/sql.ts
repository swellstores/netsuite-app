/**
 * Values in SuiteQL. Queries are text, and some values come from customers (an e-mail
 * address, a SKU), so every value goes through here: strings are quoted with their quotes
 * doubled, ids and numbers must be what they claim to be.
 */

export function str(value: string): string {
  // SuiteQL strings take no backslash escapes; a quote is written twice
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function id(value: string | number): string {
  const text = String(value);
  if (!/^-?\d{1,12}$/.test(text)) {
    throw new Error(`Not a NetSuite internal ID: ${text}`);
  }
  return text;
}

export function num(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Not a number: ${value}`);
  }
  return String(value);
}

/** A list for IN ( … ). Never empty: NetSuite refuses `IN ()` */
export function strings(values: string[]): string {
  const unique = [...new Set(values)];
  return unique.length > 0 ? unique.map(str).join(", ") : "NULL";
}

export function ids(values: (string | number)[]): string {
  const unique = [...new Set(values.map(String))];
  return unique.length > 0 ? unique.map(id).join(", ") : "NULL";
}
