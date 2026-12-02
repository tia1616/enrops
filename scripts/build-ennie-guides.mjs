// Writes Ennie's copies of the guides, which the server function reads (it
// can't read src/):
//   src/content/guides         -> supabase/functions/ennie-help/guides.generated.ts
//   src/content/partner-guides -> supabase/functions/ennie-help/partnerGuides.generated.ts
// Run after editing any guide; guides.test.mjs fails until you do.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEnnieGuides, renderGeneratedModule, titleLabel } from "../src/lib/ennieGuides.js";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
export const GUIDES_DIR = join(root, "src", "content", "guides");
export const OUT_FILE = join(root, "supabase", "functions", "ennie-help", "guides.generated.ts");
export const PARTNER_GUIDES_DIR = join(root, "src", "content", "partner-guides");
export const PARTNER_OUT_FILE = join(root, "supabase", "functions", "ennie-help", "partnerGuides.generated.ts");

export function readGuideFiles(dir = GUIDES_DIR) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

export function generate() {
  return renderGeneratedModule(buildEnnieGuides(readGuideFiles()));
}

export function generatePartner() {
  return renderGeneratedModule(buildEnnieGuides(readGuideFiles(PARTNER_GUIDES_DIR), titleLabel), "src/content/partner-guides");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(OUT_FILE, generate());
  console.log(`wrote ${OUT_FILE}`);
  writeFileSync(PARTNER_OUT_FILE, generatePartner());
  console.log(`wrote ${PARTNER_OUT_FILE}`);
}
