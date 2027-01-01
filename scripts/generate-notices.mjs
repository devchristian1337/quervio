// The third-party list and license texts that ship with Quervio, from what the
// builds really contain: the crates of the executable, the npm packages in the
// frontend bundle and the NuGet packages of the Microsoft bridge.
//   node scripts/generate-notices.mjs          writes licenses/
//   node scripts/generate-notices.mjs --check  fails if licenses/ is out of date
// Needs pnpm install, cargo and the .NET 10 SDK (DOTNET names another one).
// What the licenses ask for, and why some packages stay out, is written by hand
// in THIRD_PARTY_NOTICES.md: read a new license before running this.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const check = process.argv.includes("--check");
const LICENSE_FILE = /^(licen[cs]e|copying|unlicense|notice|copyright|third.?party)/i;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clean = (text) =>
  text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n").trim();
const run = (command, args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** The license files at the top of a package, and in its license folders. */
function texts(directory) {
  const found = [];
  const visit = (folder, all) => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
      if (entry.isDirectory()) {
        if (!all && /^(licen[cs]es?|notices?)$/i.test(entry.name)) visit(path.join(folder, entry.name), true);
      } else if ((all || LICENSE_FILE.test(entry.name)) && !/\.(rs|js|ts|json|toml|html|png)$/i.test(entry.name)) {
        found.push(clean(readFileSync(path.join(folder, entry.name), "utf8")));
      }
    }
  };
  visit(directory, false);
  return found.filter(Boolean);
}

function crates() {
  const all = new Map();
  for (const target of ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
    const data = JSON.parse(run("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", target]));
    const nodes = new Map(data.resolve.nodes.map((node) => [node.id, node]));
    const packages = new Map(data.packages.map((item) => [item.id, item]));
    const queue = [data.packages.find((item) => item.name === "quervio").id];
    const seen = new Set(queue);
    while (queue.length) {
      for (const { pkg, dep_kinds } of nodes.get(queue.pop()).deps) {
        // Build and test dependencies are not in the executable.
        if (!seen.has(pkg) && dep_kinds.some(({ kind }) => kind === null)) { seen.add(pkg); queue.push(pkg); }
      }
    }
    for (const id of seen) {
      const item = packages.get(id);
      if (item.source) all.set(`${item.name} ${item.version}`, item);
    }
  }
  return [...all.values()].map((item) => ({
    name: item.name, version: item.version, license: item.license ?? `see ${item.license_file}`,
    authors: item.authors.map((author) => author.replace(/\s*<[^>]*>/, "")).join(", "),
    url: `https://crates.io/crates/${item.name}/${item.version}`,
    texts: texts(path.dirname(item.manifest_path)),
  }));
}

async function npm() {
  const folders = new Map();
  const add = (id) => {
    const match = id.replaceAll("\\", "/").match(/^\0?(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//);
    if (match) folders.set(match[2], match[1]);
  };
  await build({
    logLevel: "error",
    build: { write: false },
    plugins: [{
      name: "quervio-collect-packages",
      generateBundle(_, bundle) {
        for (const chunk of Object.values(bundle)) Object.keys(chunk.modules ?? {}).forEach(add);
      },
    }],
  });
  // Imported by src/index.css, which leaves no trace in the chunks.
  for (const name of ["tailwindcss", "tw-animate-css", "shadcn"]) folders.set(name, path.join(root, "node_modules", name));
  return [...folders].map(([name, folder]) => {
    const item = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
    return {
      name, version: item.version, license: typeof item.license === "string" ? item.license : (item.license?.type ?? "not stated"),
      authors: typeof item.author === "string" ? item.author.replace(/\s*<[^>]*>/, "") : (item.author?.name ?? ""),
      url: `https://www.npmjs.com/package/${name}/v/${item.version}`,
      texts: texts(folder),
    };
  });
}

function nuget() {
  const local = path.join(process.env.LOCALAPPDATA ?? "", "Quervio/dotnet/dotnet.exe");
  const dotnet = process.env.DOTNET ?? (process.platform === "win32" && existsSync(local) ? local : "dotnet");
  const project = "tools/Quervio.MicrosoftBridge";
  const all = new Map();
  for (const runtime of ["win-x64", "linux-x64", "linux-arm64"]) {
    run(dotnet, ["restore", project, `-p:RuntimeIdentifier=${runtime}`, "--verbosity", "quiet"]);
    const assets = JSON.parse(readFileSync(`${project}/obj/project.assets.json`, "utf8"));
    const folder = Object.keys(assets.packageFolders)[0] ?? path.join(homedir(), ".nuget/packages");
    const add = (name, version) => {
      const directory = path.join(folder, name.toLowerCase(), version);
      const spec = readFileSync(path.join(directory, `${name.toLowerCase()}.nuspec`), "utf8");
      const license = spec.match(/<license type="expression">([^<]+)/)?.[1] ?? "Microsoft terms, or see the text";
      all.set(name, {
        name, version, license, authors: spec.match(/<copyright>([^<]+)/)?.[1] ?? spec.match(/<authors>([^<]+)/)?.[1] ?? "",
        url: `https://www.nuget.org/packages/${name}/${version}`, texts: texts(directory),
      });
    };
    for (const [key, item] of Object.entries(assets.targets[`net10.0/${runtime}`])) {
      // Packages kept only to satisfy others have no files, or the "_._" marker.
      const files = [...Object.keys(item.runtime ?? {}), ...Object.keys(item.native ?? {}), ...Object.keys(item.runtimeTargets ?? {})];
      if (item.type === "package" && files.some((file) => !file.endsWith("_._"))) add(...key.split("/"));
    }
  }
  return [...all.values()];
}

// Not in the list: the .NET runtime, whose patch version follows the SDK. Its
// texts are licenses/dotnet-runtime-* and licenses/microsoft/dotnet-library.txt.

/** One file: the list first, then each text once with the packages it covers. */
function document(title, items) {
  items.sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
  const covered = new Map();
  for (const item of items) {
    for (const text of item.texts) covered.set(text, [...(covered.get(text) ?? []), `${item.name} ${item.version}`]);
  }
  const rule = "=".repeat(78);
  const lines = items.map((item) => {
    const without = item.texts.length ? "" : `\n  No license file in the package. Copyright: ${item.authors || "its authors"}`;
    return `${item.name} ${item.version} - ${item.license}\n  ${item.url}${without}`;
  });
  const body = [...covered].map(([text, names]) => `${rule}\n${names.join(", ")}\n${rule}\n\n${text}`);
  return `${title}\n\n${lines.join("\n")}\n\n${STANDARD}\n\n${body.join("\n\n")}\n`;
}

// For the packages that name their license but leave its text out.
const STANDARD = `Packages without a license file are under the license named beside them, with
the copyright of the authors shown. The MIT License reads as in
dotnet-runtime-LICENSE.txt, from "Permission is hereby granted"; the Apache
License 2.0 is at https://www.apache.org/licenses/LICENSE-2.0 and among the texts
below. The source of the packages under the Mozilla Public License 2.0, used
unchanged, is at the address shown for each.`;

const [cratesList, npmList, nugetList] = [crates(), await npm(), nuget()];
const files = {
  "licenses/rust-crates.txt": document("Rust crates in the Quervio executable", cratesList),
  "licenses/npm-packages.txt": document("npm packages in the Quervio interface", npmList),
  "licenses/nuget-packages.txt": document("NuGet packages in the Microsoft bridge", nugetList),
  // What scripts/check-packages.mjs lets into a package.
  "licenses/nuget-packages.json": `${JSON.stringify(Object.fromEntries(nugetList.map(({ name, version }) => [name, version])), null, 2)}\n`,
  "licenses/Inter-LICENSE.txt": `${clean(readFileSync("src/assets/fonts/Inter-LICENSE.txt", "utf8"))}\n`,
  "licenses/JetBrainsMono-OFL.txt": `${clean(readFileSync("src/assets/fonts/JetBrainsMono-OFL.txt", "utf8"))}\n`,
};
mkdirSync("licenses", { recursive: true });
const stale = [];
for (const [file, text] of Object.entries(files)) {
  const saved = existsSync(file) ? readFileSync(file, "utf8").replaceAll("\r\n", "\n") : null;
  if (saved === text) continue;
  stale.push(file);
  if (!check) writeFileSync(file, text);
}
console.log(`${cratesList.length} crates, ${npmList.length} npm packages, ${nugetList.length} NuGet packages.`);
if (check && stale.length) {
  console.error(`Out of date: ${stale.join(", ")}.\nRead the licenses of what changed, then run node scripts/generate-notices.mjs.`);
  process.exit(1);
}
console.log(stale.length ? `Written: ${stale.join(", ")}` : "licenses/ is up to date.");
