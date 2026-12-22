import { execFileSync } from "node:child_process";
import fs from "node:fs";

const script = process.argv[2] || "tools/mail_manage.mjs";
const flags = process.argv.slice(3);
const outFile = process.argv.includes("--out")
  ? flags[flags.indexOf("--out") + 1] || "data/_run.txt"
  : "data/_run.txt";
try {
  const out = execFileSync(process.execPath, [script, ...flags.filter((f) => f !== "--out" && f !== outFile)], {
    encoding: "utf8",
  });
  fs.writeFileSync(outFile, out, "utf8");
  console.log("OK ->", outFile);
} catch (e) {
  const text = `exit=${e.status}\n--- stdout ---\n${e.stdout || ""}\n--- stderr ---\n${e.stderr || ""}`;
  fs.writeFileSync(outFile, text, "utf8");
  console.log("FAIL ->", outFile);
}
