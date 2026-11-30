// Runs the built tests. Node 20's --test doesn't expand a glob, so the files are listed here.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = readdirSync("dist/test").filter((f) => f.endsWith(".test.js")).sort().map((f) => `dist/test/${f}`);
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
