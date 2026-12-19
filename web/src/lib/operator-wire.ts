import type { OperatorConfirmation, OperatorValidation } from "./contracts";
import { validOperatorIdentity } from "./operator-identity";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseOperatorValidation(value: unknown): OperatorValidation {
  if (!record(value) || !exact(value, [
    "status", "validation_id", "kind", "summary", "expires_unix_ms",
    "confirmation_required",
  ]) ||
    value.status !== "VALIDATED" ||
    typeof value.validation_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value.validation_id,
    ) ||
    typeof value.kind !== "string" || !value.kind ||
    !record(value.summary) ||
    !integer(value.expires_unix_ms) ||
    value.confirmation_required !== true
  ) throw new Error("Invalid operator validation response.");
  return value as OperatorValidation;
}

export function parseOperatorConfirmation(value: unknown): OperatorConfirmation {
  if (!record(value) || !exact(value, [
    "status", "kind", "confirmation_token", "confirmed_by", "expires_unix_ms",
  ]) ||
    value.status !== "CONFIRMED" ||
    typeof value.kind !== "string" || !value.kind ||
    typeof value.confirmation_token !== "string" ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(value.confirmation_token) ||
    typeof value.confirmed_by !== "string" || !validOperatorIdentity(value.confirmed_by) ||
    !integer(value.expires_unix_ms)
  ) throw new Error("Invalid operator confirmation response.");
  return value as OperatorConfirmation;
}
