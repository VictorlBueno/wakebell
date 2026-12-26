export type ErrorCode =
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "too_large"
  | "in_use"
  | "unreachable";

/** Every error Wake Bell raises on purpose. `field` names the part of the input that is wrong. */
export class WakeBellError extends Error {
  readonly code: ErrorCode;
  readonly field: string | undefined;

  constructor(code: ErrorCode, message: string, field?: string) {
    super(message);
    this.name = "WakeBellError";
    this.code = code;
    this.field = field;
  }
}

export function invalid(field: string, message: string): never {
  throw new WakeBellError("invalid", `${field}: ${message}`, field);
}
