// Folders Under Oath leaves alone: no recording, no live checks, nothing sent. For work you can't send anywhere,
// such as a client's or an employer's code. Set OATH_SKIP in the .env next to this package, comma separated:
//   OATH_SKIP=~/work,~/Downloads/client-project
// Added 21 Dec 2026, after the recorder sent a day-job session to a personal Sentry account (cleaned, but its
// commands, file paths and project names still went). Kept tiny and free of the Sentry library so the hooks
// stay fast.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const envFile = () => process.env.RECEIPTS_ENV_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");

/** The skipped folders, from OATH_SKIP in the environment or the .env file, made absolute. */
export function skipList(raw) {
  if (raw == null) {
    raw = process.env.OATH_SKIP;
    if (raw == null) {
      try {
        const m = fs.readFileSync(envFile(), "utf8").match(/^\s*OATH_SKIP\s*=\s*(.*)$/m);
        raw = m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
      } catch { raw = ""; }
    }
  }
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s.replace(/^~(?=$|\/)/, os.homedir())));
}

/** True when `dir` is one of the skipped folders or inside one. */
export function isSkipped(dir, list = skipList()) {
  if (!dir || !list.length) return false;
  const d = path.resolve(String(dir));
  return list.some((s) => d === s || d.startsWith(s + path.sep));
}
