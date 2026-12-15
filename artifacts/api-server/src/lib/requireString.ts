// Express 5 types `req.params[key]` and `req.query[key]` as `string | string[]`
// (the array case appears when a key is repeated, e.g. `?id=1&id=2`). Most of
// our handlers want a plain `string`, so this helper narrows the value or
// throws a 400-friendly error that callers can convert into a response.
//
// Usage:
//   const token = paramString(req.params.token);
// or with a custom field name in the error:
//   const token = paramString(req.params.token, "token");

export class InvalidParamError extends Error {
  constructor(public readonly field: string) {
    super(`Expected '${field}' to be a single string value`);
    this.name = "InvalidParamError";
  }
}

export function paramString(
  value: string | string[] | undefined,
  field = "param",
): string {
  if (typeof value === "string") return value;
  throw new InvalidParamError(field);
}
