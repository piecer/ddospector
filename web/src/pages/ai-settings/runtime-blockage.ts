import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { TestContext } from "vitest";

// The Unicode gates are bound to the exact CPython that produced the recorded data: a
// patch release can change the IDNA path. When that recorded runtime is absent this is a
// missing prerequisite, so the gate reports BLOCKED instead of a defect.
export const RECORD = "3.12.13/15.0.0/idna-3.20/idna-unicode-18.0.0";

export function blockage(python?: string) {
  const interpreter = python ?? resolve(process.cwd(), "../.venv/bin/python");
  const info = JSON.parse(
    execFileSync(
      interpreter,
      [
        "-c",
        "import sys,unicodedata,json,idna;from idna import idnadata;" +
          "print(json.dumps({'v':sys.version_info[:3],'u':unicodedata.unidata_version," +
          "'i':idna.__version__,'iu':idnadata.__version__}))",
      ],
      { encoding: "utf8" },
    ),
  );
  const seen = `${info.v.join(".")}/${info.u}/idna-${info.i}/idna-unicode-${info.iu}`;
  if (seen === RECORD) return null;
  return (
    `BLOCKED: UNICODE_TABLE_RUNTIME_${RECORD.replaceAll("/", "_")} (recorded ${RECORD}, ` +
    `this environment is ${seen}; prerequisite absent, not executed)`
  );
}

export function reportBlockage(ctx: TestContext, python?: string) {
  const blocked = blockage(python);
  if (!blocked) return false;
  console.info(blocked);
  ctx.skip();
  return true;
}
