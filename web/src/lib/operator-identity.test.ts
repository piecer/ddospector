import { expect, it } from "vitest";

import {
  decodeOperatorIdentityForTest,
  encodeOperatorIdentity,
  validOperatorIdentity,
} from "./operator-identity";

it("validates operator identities by Unicode scalar count", () => {
  expect(validOperatorIdentity("🌍".repeat(64))).toBe(true);
  expect(validOperatorIdentity("🌍".repeat(65))).toBe(false);
  expect(validOperatorIdentity("\ud800")).toBe(false);
});

it("round-trips UTF-8 operator identities through an ASCII base64url header", () => {
  const actor = "운영자🌍";
  const encoded = encodeOperatorIdentity(actor);
  expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(decodeOperatorIdentityForTest(encoded)).toBe(actor);
});
