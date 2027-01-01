// Inspects finished Windows and Linux packages, and fails if one holds a
// component Quervio may not distribute, a version whose license was not read,
// or lacks a license text. The reasons are in THIRD_PARTY_NOTICES.md.
//   node scripts/check-packages.mjs <package or folder>...
//   node scripts/check-packages.mjs --report <package>...   lists, never fails
// Linux packages need dpkg-deb, bsdtar, unsquashfs, flatpak and ostree.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));

/** Never in a package, in any version. */
const FORBIDDEN = [
  [/^(Microsoft\.SqlServer\.Types(\.resources)?\.dll|SqlServerSpatial\d*\.dll)$/i, "SqlServer.Types: no clear right to redistribute it"],
  [/^(MicrosoftSqlToolsServiceLayer|Microsoft\.SqlTools\.)/i, "SQL Tools Service: users download it from Microsoft"],
  [/^Microsoft\.Build(\.[\w.]+)?\.dll$/i, "MSBuild: under terms its package does not include"],
];

/**
 * The only accepted files of the one package whose license changed between
 * versions: their SHA-256 or, on Linux, where packaging strips the library and
 * changes its search path, the build ID its compiler wrote.
 */
const PINNED = {
  "microsoft.identity.client.nativeinterop.dll": "cb928682d8c0769eaba4020585fe839dd338c286bf1bc9112493a7ff7f6db69a",
  "msalruntime.dll": "b0f89f4e6477e18c75dede37cf341b432e3d85645c7502a0f77e52f96b88586d",
  "libmsalruntime.so": "6dc91c33df7b129fa2abe8f1c6ac8d36a32e52fe",
};

/** The GNU build ID of a 64-bit ELF file, or null. */
export function buildId(bytes) {
  const table = Number(bytes.readBigUInt64LE(32));
  for (let index = 0; index < bytes.readUInt16LE(56); index++) {
    const header = table + index * bytes.readUInt16LE(54);
    if (bytes.readUInt32LE(header) !== 4) continue; // PT_NOTE
    let at = Number(bytes.readBigUInt64LE(header + 8));
    const end = at + Number(bytes.readBigUInt64LE(header + 32));
    while (at + 12 <= end) {
      const text = at + 12 + ((bytes.readUInt32LE(at) + 3) & ~3);
      const size = bytes.readUInt32LE(at + 4);
      if (bytes.readUInt32LE(at + 8) === 3 && bytes.toString("latin1", at + 12, at + 15) === "GNU") {
        return bytes.subarray(text, text + size).toString("hex");
      }
      at = text + ((size + 3) & ~3);
    }
  }
  return null;
}

const identity = (file, bytes) =>
  file.endsWith(".so") && bytes.toString("latin1", 1, 4) === "ELF" ? buildId(bytes) : createHash("sha256").update(bytes).digest("hex");

const PACKAGE = /\.(nupkg|zip|deb|rpm|AppImage|flatpak)$|Setup\.exe$/i;
const plain = (bytes) => bytes.toString("utf8").replaceAll("\r\n", "\n");

/** What must come with every package: the license, the notices and licenses/. */
function requiredTexts() {
  const files = ["LICENSE", "THIRD_PARTY_NOTICES.md"];
  const visit = (folder) => {
    for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const name = `${folder}/${entry.name}`;
      if (entry.isDirectory()) visit(name);
      else if (!name.endsWith(".json")) files.push(name);
    }
  };
  visit("licenses");
  return files.map((name) => [name, plain(readFileSync(path.join(root, name)))]);
}

/**
 * The problems of one package. `entries` are its files: { name, read }, with
 * "/" in the name. A delta package only holds what changed.
 */
export function inspect(entries, { delta = false, allowed, texts }) {
  const problems = [];
  let lists = 0;
  for (const { name, read } of entries) {
    // Velopack names a patch after the file it changes.
    const file = name.split("/").at(-1).replace(/\.(zsdiff|bsdiff|diff|shasum)$/i, "");
    for (const [pattern, reason] of FORBIDDEN) if (pattern.test(file)) problems.push(`${name}: ${reason}`);
    const patch = !name.endsWith(file);
    const pinned = PINNED[file.toLowerCase()];
    if (pinned && !patch) {
      const found = identity(file, read());
      if (found !== pinned) problems.push(`${name}: not the file of NativeInterop ${allowed["Microsoft.Identity.Client.NativeInterop"]}, the version under the MIT License (found ${found})`);
    }
    if (file.endsWith(".deps.json") && !patch) {
      lists++;
      for (const target of Object.values(JSON.parse(plain(read())).targets)) {
        for (const [key, item] of Object.entries(target)) {
          if (!item.runtime && !item.native && !item.resources && !item.runtimeTargets) continue;
          const [id, version] = key.split("/");
          if (id === file.slice(0, -".deps.json".length)) continue;
          if (/^runtimepack\.Microsoft\.NETCore\.App\.Runtime\./.test(id)) {
            if (!version.startsWith("10.")) problems.push(`${name}: .NET runtime ${version}, whose license was not read`);
          } else if (allowed[id] !== version) {
            problems.push(`${name}: ${id} ${version}, ${allowed[id] ? `while ${allowed[id]} was reviewed` : "never reviewed"}`);
          }
        }
      }
    }
  }
  if (!delta) {
    // Without it nothing above looked at the bridge, and the check would prove nothing.
    if (!lists) problems.push("The Microsoft bridge is missing: no .deps.json to check");
    for (const [name, text] of texts) {
      const found = entries.find((entry) => entry.name === name || entry.name.endsWith(`/Quervio/${name}`) || entry.name === `lib/app/${name}` || entry.name === `current/${name}`);
      if (!found) problems.push(`${name}: missing`);
      else if (plain(found.read()) !== text) problems.push(`${name}: differs from the repository`);
    }
  }
  return problems;
}

/** The files of a zip, also of one appended to a program, as in Setup.exe. */
export function readZip(bytes) {
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("No zip directory found.");
  const size = bytes.readUInt32LE(end + 12);
  const shift = end - size - bytes.readUInt32LE(end + 16);
  const entries = [];
  for (let at = end - size; at < end; ) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error("Damaged zip directory.");
    const method = bytes.readUInt16LE(at + 10);
    const packed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42) + shift;
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLength).replaceAll("\\", "/");
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    if (name.endsWith("/")) continue;
    entries.push({ name, read: () => {
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + packed);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      throw new Error(`${name}: zip method ${method} is not supported.`);
    } });
  }
  return entries;
}

function folderEntries(folder) {
  const entries = [];
  const visit = (relative) => {
    for (const entry of readdirSync(path.join(folder, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(name);
      // A link adds no file of its own, and may point outside the package.
      else if (entry.isFile()) entries.push({ name, read: () => readFileSync(path.join(folder, name)) });
    }
  };
  visit("");
  return entries;
}

const run = (command, args, options = {}) =>
  execFileSync(command, args, { stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1024 * 1024 * 1024, ...options });

function extract(file, folder) {
  if (/\.deb$/i.test(file)) run("dpkg-deb", ["--extract", file, folder]);
  else if (/\.rpm$/i.test(file)) {
    run("bsdtar", ["-xf", file, "-C", folder]);
  } else if (/\.AppImage$/i.test(file)) {
    // The file system follows the ELF program: also for another architecture.
    const header = readFileSync(file).subarray(0, 64);
    const offset = Number(header.readBigUInt64LE(40)) + header.readUInt16LE(58) * header.readUInt16LE(60);
    run("unsquashfs", ["-no-progress", "-no-xattrs", "-force", "-dest", folder, "-offset", String(offset), file]);
  } else {
    const repository = path.join(folder, "repository");
    run("ostree", ["init", `--repo=${repository}`, "--mode=bare-user-only"]);
    run("flatpak", ["build-import-bundle", repository, file]);
    const [ref] = run("ostree", ["refs", `--repo=${repository}`]).toString().split("\n").filter((line) => line.startsWith("app/"));
    run("ostree", ["checkout", `--repo=${repository}`, "--user-mode", ref, path.join(folder, "app")]);
    return path.join(folder, "app");
  }
  return folder;
}

function check(file, policy) {
  const delta = /-delta\.nupkg$/i.test(file);
  if (/\.(nupkg|zip|exe)$/i.test(file)) {
    const entries = readZip(readFileSync(file));
    const inner = entries.filter(({ name }) => /\.nupkg$/i.test(name));
    const all = [...entries, ...inner.flatMap(({ read }) => readZip(read()))];
    return { files: all.length, problems: inspect(all, { ...policy, delta }) };
  }
  const folder = mkdtempSync(path.join(tmpdir(), "quervio-package-"));
  try {
    const entries = folderEntries(extract(path.resolve(file), folder));
    return { files: entries.length, problems: inspect(entries, policy) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = process.argv.includes("--report");
  const given = process.argv.slice(2).filter((argument) => argument !== "--report");
  const packages = given.flatMap((item) =>
    statSync(item).isDirectory() ? readdirSync(item).filter((name) => PACKAGE.test(name)).sort().map((name) => path.join(item, name)) : [item]);
  if (!packages.length) throw new Error("No package to inspect.");
  const policy = { allowed: JSON.parse(readFileSync(path.join(root, "licenses/nuget-packages.json"), "utf8")), texts: requiredTexts() };
  let failed = 0;
  for (const file of packages) {
    const { files, problems } = check(file, policy);
    console.log(`${problems.length ? "FAILED" : "OK"}  ${path.basename(file)}: ${files} files${problems.length ? "" : ", no forbidden component"}`);
    for (const problem of problems) console.log(`  - ${problem}`);
    if (problems.length) failed++;
  }
  console.log(`${packages.length} packages inspected, ${failed} with problems.`);
  if (failed && !report) process.exitCode = 1;
}
