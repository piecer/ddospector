import { expect, it } from "vitest";
import { idnaASCII2008 } from "./idna-uts46";
import { validBaseURL } from "./url-metadata";

it("uses non-transitional UTS46 for sharp-s hostnames", () => {
  expect(idnaASCII2008("faß.de")).toBe("xn--fa-hia.de");
  expect(idnaASCII2008("straße.example")).toBe("xn--strae-oqa.example");
  expect(idnaASCII2008("xn--a.example")).toBeNull();
  expect(idnaASCII2008("☃.example")).toBeNull();
  expect(validBaseURL("https://faß.de/v1")).toBe(true);
});

it("continues to reject historical IPv4 shorthand", () => {
  expect(validBaseURL("https://127.1/v1")).toBe(false);
});
