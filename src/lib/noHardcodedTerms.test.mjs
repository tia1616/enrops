// NO TERM IS EVER TYPED INTO THE CODE.
//
// Class rosters and the program wizard each carried a typed list of three terms
// ending at Spring 2027. Nothing failed and nothing warned: the day a provider
// published a summer camp, its families would have had no roster, no Move and no
// Refund, because the one screen for all three could not name the season.
//
// So a term code in code (quoted, or as an object key) fails this test. Read the
// provider's terms with fetchOrgTerms, offer new ones with termChoices, name one
// with formatTermLabel. Comments and sample text ("e.g. SU26") are fine.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

let pass = 0;
let fail = 0;
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}${detail ? `\n${detail}` : ""}`); }
};

// Comments blanked, line numbers kept. "//" inside a URL is not a comment.
function withoutComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""))
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

const QUOTED = /(["'`])(?:FA|WI|SP|SU)\d{2}\1/;
const KEY = /(?:^|[{,\s])(?:FA|WI|SP|SU)\d{2}\s*:/;
const hasTypedTerm = (line) => QUOTED.test(line) || KEY.test(line);

function codeFiles(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "node_modules" && name !== "tests") found.push(...codeFiles(full));
    } else if (/\.(jsx?|tsx?|mjs)$/.test(name) && !/[.-]test\./.test(name)) found.push(full);
  }
  return found;
}

// The check itself, against the exact lines that shipped.
ok(hasTypedTerm('useState("FA26")'), "catches a typed starting term");
ok(hasTypedTerm('<option value="SP27">Spring 2027</option>'), "catches a typed menu choice");
ok(hasTypedTerm("  SU26: 'Summer 2026',"), "catches a typed list of names");
ok(!hasTypedTerm('placeholder="e.g. SU26, FA26"'), "sample text is fine");
ok(!hasTypedTerm(withoutComments('const a = 1; // was "FA26"')), "a comment is fine");
ok(hasTypedTerm(withoutComments('const u = "https://x.y"; const t = "FA26";')), "a URL does not hide one");

const files = [...codeFiles(join(root, "src")), ...codeFiles(join(root, "supabase", "functions"))];
ok(files.length > 300, "the scan is really reading the code", `      only ${files.length} files`);

const hits = [];
for (const f of files) {
  withoutComments(readFileSync(f, "utf8")).split("\n").forEach((line, i) => {
    if (hasTypedTerm(line)) hits.push(`      ${relative(root, f)}:${i + 1}  ${line.trim().slice(0, 100)}`);
  });
}
ok(hits.length === 0, "no term is typed into the code", hits.join("\n"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
