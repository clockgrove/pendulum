#!/usr/bin/env node
// Writes the package README for npm from the main README.md: npm renders relative paths against nothing useful, so
// links become blob/<ref>/… and images raw.githubusercontent.com/…/<ref>/… on the repository. Run by release.yml
// before `npm publish`: node tools/npm-readme.mjs <ref> > plugin/README.md
import { readFileSync } from "node:fs";

const REPO = "clockgrove/pendulum";
export function npmReadme(text, ref) {
  const abs = (path, raw) => (raw ? `https://raw.githubusercontent.com/${REPO}/${ref}/${path}` : `https://github.com/${REPO}/blob/${ref}/${path}`);
  const local = (p) => !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(p);
  const image = (p) => /\.(?:png|jpe?g|gif|svg|webp)$/i.test(p.split("#")[0]);
  return text
    .replace(/(<img\b[^>]*\bsrc=")([^"]+)"/g, (m, pre, p) => (local(p) ? `${pre}${abs(p, true)}"` : m))
    .replace(/(<a\b[^>]*\bhref=")([^"]+)"/g, (m, pre, p) => (local(p) ? `${pre}${abs(p, image(p))}"` : m))
    .replace(/(!?\[[^\]]*\]\()([^)\s]+)\)/g, (m, pre, p) => (local(p) ? `${pre}${abs(p, image(p))})` : m));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ref = process.argv[2];
  if (!ref) { console.error("usage: node tools/npm-readme.mjs <tag>"); process.exit(2); }
  process.stdout.write(npmReadme(readFileSync(new URL("../README.md", import.meta.url), "utf8"), ref));
}
