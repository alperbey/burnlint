// What changed between two versions of src/pricing/prices.json, as Markdown for a
// pull request. Prints nothing when no price changed (a new date alone is no change).
// Usage: node scripts/price-changes.mjs <old.json> <new.json>
import { readFileSync } from "node:fs";

const [, , oldFile, newFile] = process.argv;
const read = (f) => JSON.parse(readFileSync(f, "utf8")).models;
const before = read(oldFile);
const after = read(newFile);

// Ids and providers come from the source table: keep them inert in Markdown.
const code = (s) => `\`${String(s).replace(/[^\w.:@/ -]/g, "?")}\``;
const FIELDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"];
const usd = (n) => (n == null ? "none" : `$${n}`);

function changes(a, b) {
  const out = [];
  if (a.provider !== b.provider) out.push(`provider ${code(a.provider)} → ${code(b.provider)}`);
  for (const f of FIELDS) if (a[f] !== b[f]) out.push(`${f} ${usd(a[f])} → ${usd(b[f])}`);
  const [l, m] = [a.long, b.long];
  if (!l !== !m) out.push(m ? `long-prompt rates over ${m.above} added` : "long-prompt rates removed");
  else if (l) for (const f of ["above", ...FIELDS]) if (l[f] !== m[f]) out.push(`long ${f} ${l[f] ?? "none"} → ${m[f] ?? "none"}`);
  return out;
}

const added = Object.keys(after).filter((id) => !Object.hasOwn(before, id));
const removed = Object.keys(before).filter((id) => !Object.hasOwn(after, id));
const changed = Object.keys(after)
  .filter((id) => Object.hasOwn(before, id))
  .map((id) => [id, changes(before[id], after[id])])
  .filter(([, c]) => c.length);

const out = [];
if (changed.length) out.push(`### Changed (${changed.length})`, "", ...changed.map(([id, c]) => `- ${code(id)}: ${c.join(", ")}`), "");
if (removed.length)
  out.push(`### Removed (${removed.length})`, "", "Runs on these become unpriced.", "", ...removed.map((id) => `- ${code(id)}`), "");
if (added.length)
  out.push(`### Added (${added.length})`, "", ...added.map((id) => `- ${code(id)}: ${usd(after[id].input)} in, ${usd(after[id].output)} out`), "");
if (out.length) console.log(["USD per 1M tokens.", "", ...out].join("\n").trimEnd());
