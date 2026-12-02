// The partner guides (src/content/partner-guides), loaded at build time for the
// partner Help page. Its own module, so the provider guides never load on
// partner pages and the partner guides never load in admin.
import { parseGuide, sortGuides } from "./guideParse.js";

const raw = import.meta.glob("../content/partner-guides/*.md", { query: "?raw", import: "default", eager: true });

export const PARTNER_GUIDES = sortGuides(
  Object.entries(raw)
    .filter(([path]) => !path.endsWith("/README.md"))
    .map(([path, text]) => parseGuide(text, path.split("/").pop()))
);
