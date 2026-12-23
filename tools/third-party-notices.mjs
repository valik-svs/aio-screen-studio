// Collects the licences of everything that ends up inside the installer into
// THIRD_PARTY_NOTICES.txt, which the installer ships. Run after `npm ci`
// whenever a dependency is added or updated:
//   node tools/third-party-notices.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense)/i;

const read = (path) =>
  readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();

function licenseTexts(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => read(join(directory, name)))
    .filter(Boolean);
}

/** Crates linked into a binary: normal dependencies only, for Windows. */
function crates(manifest) {
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", "--locked", "--format-version", "1", "--filter-platform", "x86_64-pc-windows-msvc",
        "--manifest-path", join(root, manifest)],
      { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] }
    )
  );
  const packages = new Map(metadata.packages.map((item) => [item.id, item]));
  const nodes = new Map(metadata.resolve.nodes.map((item) => [item.id, item]));
  const queue = [metadata.resolve.root];
  const seen = new Set();
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dependency of nodes.get(id).deps) {
      if (dependency.dep_kinds.some((kind) => kind.kind === null)) queue.push(dependency.pkg);
    }
  }
  return [...seen]
    .map((id) => packages.get(id))
    .filter((item) => item.source)
    .map((item) => {
      const directory = dirname(item.manifest_path);
      const texts = licenseTexts(directory);
      // The codec itself is vendored inside its -sys crate.
      const upstream = join(directory, "upstream", "LICENSE");
      if (existsSync(upstream)) texts.push(read(upstream));
      return {
        name: item.name,
        version: item.version,
        license: item.license ?? "see text",
        url: item.repository ?? "",
        authors: item.authors.map((author) => author.replace(/\s*<.*>/, "")).join(", "),
        texts,
      };
    });
}

/** npm packages bundled into the frontend: everything not marked as dev. */
function npmPackages() {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages)
    .filter(([path, item]) => path.startsWith("node_modules/") && !item.dev && !item.optional && !item.peer)
    .map(([path, item]) => ({
      name: path.slice(path.lastIndexOf("node_modules/") + 13),
      version: item.version,
      license: item.license ?? "see text",
      url: "",
      authors: "",
      texts: licenseTexts(join(root, path)),
    }));
}

const BSD_CONDITIONS = `Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.
`;
const BSD_THIRD = `
3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.
`;
const BSD_DISCLAIMER = `
THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Some packages name a licence but ship no text: use the standard one. */
function standardText(item) {
  const holder = `Copyright (c) ${item.authors || `the ${item.name} authors`}`;
  if (/\bMIT\b/.test(item.license)) return `${holder}\n\n${MIT}`;
  if (item.license === "BSD-3-Clause") return `${holder}\n\n${BSD_CONDITIONS}${BSD_THIRD}${BSD_DISCLAIMER}`;
  if (item.license === "BSD-2-Clause") return `${holder}\n\n${BSD_CONDITIONS}${BSD_DISCLAIMER}`;
  if (item.license === "MPL-2.0") {
    return `${holder}\n\nThis Source Code Form is subject to the terms of the Mozilla Public License,\nv. 2.0. The full text is in this file; it is also at https://mozilla.org/MPL/2.0/.`;
  }
  throw new Error(`${item.name} ${item.version} (${item.license}) ships no licence text`);
}

const items = new Map();
const add = (item) => items.set(`${item.name} ${item.version}`, item);
crates("daemon/Cargo.toml").forEach(add);
crates("src-tauri/Cargo.toml").forEach(add);
npmPackages().forEach(add);
add({
  name: "PawnIO.Modules AMDFamily17.bin", version: "0.2.12", license: "LGPL-2.1-or-later",
  url: "https://github.com/namazso/PawnIO.Modules", authors: "namazso",
  texts: ["Copyright (C) 2025 namazso <admin@namazso.eu>\n\n" + read(join(root, "daemon/assets/pawnio/COPYING"))],
});
add({
  name: "Microsoft WebView2 SDK loader", version: "", license: "BSD-3-Clause",
  url: "https://www.nuget.org/packages/Microsoft.Web.WebView2", authors: "Microsoft Corporation", texts: [],
});
add({
  name: "Rust standard library", version: "", license: "MIT OR Apache-2.0",
  url: "https://github.com/rust-lang/rust", authors: "The Rust Project contributors", texts: [],
});

// One copy of each text, with everything it covers listed above it.
const groups = new Map();
for (const item of [...items.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1))) {
  const title = `${item.name} ${item.version}`.trim();
  const line = `${title} - ${item.license}${item.url ? ` - ${item.url}` : ""}`;
  for (const text of new Set(item.texts.length ? item.texts : [standardText(item)])) {
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(line);
  }
}

const rule = "=".repeat(78);
const sections = [...groups].map(([text, lines]) => `${rule}\n${lines.join("\n")}\n${"-".repeat(78)}\n\n${text}\n`);
writeFileSync(
  join(root, "THIRD_PARTY_NOTICES.txt"),
  `AIO Screen Studio includes the third-party software listed below. Each licence
applies to the components named above its text. Generated by
tools/third-party-notices.mjs; do not edit by hand.

${sections.join("\n")}`
);
console.log(`${items.size} components, ${groups.size} licence texts`);
