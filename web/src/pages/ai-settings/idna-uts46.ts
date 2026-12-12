// Current admission: UTS #46 mapping plus Python idna 3.20 / IDNA2008
// PVALID, CONTEXTO and Python-3.12 Bidi rules. Legacy readback remains in idna.ts.
import { toASCII, toUnicode } from "tr46";
import {
  IDNA2008_BIDI_AL,
  IDNA2008_BIDI_AN,
  IDNA2008_BIDI_BN,
  IDNA2008_BIDI_CS,
  IDNA2008_BIDI_EN,
  IDNA2008_BIDI_ES,
  IDNA2008_BIDI_ET,
  IDNA2008_BIDI_L,
  IDNA2008_BIDI_NSM,
  IDNA2008_BIDI_ON,
  IDNA2008_BIDI_R,
  IDNA2008_GREEK,
  IDNA2008_HAN,
  IDNA2008_HEBREW,
  IDNA2008_HIRAGANA,
  IDNA2008_KATAKANA,
  IDNA2008_PVALID,
} from "./idna2008-data";
import { inRanges } from "./unicode-text";

const options = {
  checkBidi: false,
  checkHyphens: true,
  checkJoiners: true,
  ignoreInvalidPunycode: false,
  transitionalProcessing: false,
  useSTD3ASCIIRules: false,
  verifyDNSLength: false,
} as const;

const bidiRanges = {
  R: IDNA2008_BIDI_R,
  AL: IDNA2008_BIDI_AL,
  AN: IDNA2008_BIDI_AN,
  L: IDNA2008_BIDI_L,
  EN: IDNA2008_BIDI_EN,
  ES: IDNA2008_BIDI_ES,
  CS: IDNA2008_BIDI_CS,
  ET: IDNA2008_BIDI_ET,
  ON: IDNA2008_BIDI_ON,
  BN: IDNA2008_BIDI_BN,
  NSM: IDNA2008_BIDI_NSM,
} as const;
type Bidi = keyof typeof bidiRanges;

const bidi = (character: string): Bidi | null => {
  const cp = character.codePointAt(0)!;
  return (Object.keys(bidiRanges) as Bidi[]).find((name) =>
    inRanges(cp, bidiRanges[name])) ?? null;
};

function validBidi(label: string): boolean {
  const directions = Array.from(label, bidi);
  if (directions.some((direction) => direction === null)) return false;
  if (!directions.some((direction) => ["R", "AL", "AN"].includes(direction!)))
    return true;
  const rtl = directions[0] === "R" || directions[0] === "AL";
  if (!rtl && directions[0] !== "L") return false;
  const allowed = new Set<Bidi>(rtl
    ? ["R", "AL", "AN", "EN", "ES", "CS", "ET", "ON", "BN", "NSM"]
    : ["L", "EN", "ES", "CS", "ET", "ON", "BN", "NSM"]);
  if (!directions.every((direction) => allowed.has(direction!))) return false;
  const ending = [...directions].reverse().find((direction) => direction !== "NSM");
  if (!(rtl ? ["R", "AL", "EN", "AN"] : ["L", "EN"]).includes(ending!))
    return false;
  return !rtl || !(directions.includes("AN") && directions.includes("EN"));
}

const script = (character: string, ranges: ReadonlyArray<readonly [number, number]>) =>
  inRanges(character.codePointAt(0)!, ranges);

function validContextO(label: string[], index: number): boolean {
  const cp = label[index].codePointAt(0)!;
  if (cp === 0x00b7)
    return index > 0 && index < label.length - 1 &&
      label[index - 1] === "l" && label[index + 1] === "l";
  if (cp === 0x0375)
    return index < label.length - 1 && script(label[index + 1], IDNA2008_GREEK);
  if (cp === 0x05f3 || cp === 0x05f4)
    return index > 0 && script(label[index - 1], IDNA2008_HEBREW);
  if (cp === 0x30fb)
    return label.some((character, position) => position !== index && (
      script(character, IDNA2008_HIRAGANA) ||
      script(character, IDNA2008_KATAKANA) ||
      script(character, IDNA2008_HAN)
    ));
  if (cp >= 0x0660 && cp <= 0x0669)
    return !label.some((character) => {
      const value = character.codePointAt(0)!;
      return value >= 0x06f0 && value <= 0x06f9;
    });
  if (cp >= 0x06f0 && cp <= 0x06f9)
    return !label.some((character) => {
      const value = character.codePointAt(0)!;
      return value >= 0x0660 && value <= 0x0669;
    });
  return false;
}

function validIDNA2008Label(label: string): boolean {
  const characters = Array.from(label);
  return validBidi(label) && characters.every((character, index) => {
    const cp = character.codePointAt(0)!;
    if (inRanges(cp, IDNA2008_PVALID)) return true;
    // UTS #46's checkJoiners has already validated the two CONTEXTJ values.
    if (cp === 0x200c || cp === 0x200d) return true;
    return validContextO(characters, index);
  });
}

export function idnaASCII2008(host: string): string | null {
  const ascii = toASCII(host, options);
  if (ascii === null) return null;
  const trailing = ascii.endsWith(".");
  const bare = trailing ? ascii.slice(0, -1) : ascii;
  const labels = bare.split(".");
  if (
    !bare ||
    bare.length > 253 ||
    labels.some((label) => !label || label.length > 63)
  ) return null;
  const decoded = toUnicode(ascii, options);
  if (decoded.error) return null;
  const unicodeBare = decoded.domain.endsWith(".")
    ? decoded.domain.slice(0, -1)
    : decoded.domain;
  if (!unicodeBare.split(".").every(validIDNA2008Label)) return null;
  return bare + (trailing ? "." : "");
}
