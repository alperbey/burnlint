// Turns sessions of an OpenCode database into fixtures that can be committed:
// everything burnlint reads is kept, everything else is dropped.
//
//   node scripts/redact-opencode.mjs <opencode.db> <out dir> <session id>...
//
// Writes one file per session in the shape of `opencode export`: {info,
// messages: [{info, parts}]}. An allowlist. Kept: session ids and version;
// message ids, roles, agents, provider and model ids, tokens, cost, times,
// finish, summary, an error's name and status code; tool parts with their name,
// call id, status and times; compaction parts. Dropped: titles, text,
// reasoning, snapshots, diffs, tool metadata.
// - Folders become /home/user/<last segment>. Paths in tool inputs keep only
//   their file name; every other string becomes keyed filler of the same length.
// - Tool output becomes filler of the same length, equal where it was equal.
//   A file read keeps its line numbers and gets filler per line.
// The filler is keyed with a random secret per invocation.
//
// Used for fixtures/opencode/. Needs Node 22.13+.

import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [dbFile, outDir, ...ids] = process.argv.slice(2);
if (!ids.length) {
  console.error("usage: node scripts/redact-opencode.mjs <opencode.db> <out dir> <session id>...");
  process.exit(2);
}
const SECRET = randomBytes(32);
function filler(text, length = text.length) {
  const seed = createHmac("sha256", SECRET).update(text).digest("hex");
  return seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
}
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
const folder = (p) => `/home/user/${basename(p)}`;
let dir = "";
const path = (p) => (p === dir ? folder(p) : `${folder(dir)}/${basename(p)}`);

function input(v, key) {
  if (typeof v === "string") return key === "filePath" || key === "path" ? path(v) : filler(v);
  if (Array.isArray(v)) return v.map((x) => input(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, input(x, k)]));
  return v;
}
function output(tool, out) {
  if (typeof out !== "string") return undefined;
  const at = out.indexOf("<content>\n");
  if (tool !== "read" || at < 0) return filler(out);
  const lines = out.slice(at + 10).split("\n");
  const end = lines.findIndex((l) => !/^\d+: /.test(l));
  return "<content>\n" + lines.slice(0, end).map((l) => l.replace(/^(\d+: )(.*)$/, (_, n, text) => n + filler(text))).join("\n") + "\n\n" + filler(lines.slice(end).join("\n"));
}

const db = new DatabaseSync(dbFile, { readOnly: true });
mkdirSync(outDir, { recursive: true });
for (const id of ids) {
  const s = db.prepare("select id, parent_id, directory, version from session where id = ?").get(id);
  if (!s) throw new Error(`no session ${id}`);
  dir = s.directory;
  const messages = db.prepare("select id, data from message where session_id = ? order by time_created, id").all(id).map((m) => {
    const d = JSON.parse(m.data);
    const info = { ...pick(d, ["parentID", "role", "mode", "agent", "cost", "tokens", "modelID", "providerID", "time", "finish"]), id: m.id, sessionID: id };
    if (d.summary === true) info.summary = true;
    if (d.error) info.error = { name: d.error.name, data: pick(d.error.data, ["statusCode", "isRetryable"]) };
    const parts = db.prepare("select data from part where message_id = ? order by id").all(m.id).map((p) => JSON.parse(p.data)).flatMap((p) => {
      if (p.type === "compaction") return [pick(p, ["type", "auto"])];
      if (p.type !== "tool") return [];
      const state = { ...pick(p.state, ["status", "time"]), input: input(p.state.input), output: output(p.tool, p.state.output) };
      return [{ ...pick(p, ["type", "tool", "callID"]), state }];
    });
    return { info, parts };
  });
  const info = { id, ...(s.parent_id ? { parentID: s.parent_id } : {}), directory: folder(s.directory), version: s.version };
  writeFileSync(join(outDir, `${id}.json`), JSON.stringify({ info, messages }, null, 1) + "\n");
}
