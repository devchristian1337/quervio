// node --test scripts/check-packages.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildId, inspect, readZip } from "./check-packages.mjs";

const file = (name, text = "") => ({ name, read: () => Buffer.from(text) });
const dependencies = (packages) =>
  file("current/microsoft/Quervio.MicrosoftBridge.deps.json", JSON.stringify({
    targets: { "net10.0/win-x64": { "Quervio.MicrosoftBridge/1.0.0": { runtime: {} }, ...packages } },
  }));
const policy = { allowed: { Good: "1.0.0" }, texts: [["LICENSE", "MIT\n"]] };
const sound = [file("current/LICENSE", "MIT\r\n"), dependencies({ "Good/1.0.0": { runtime: {} }, "OnlyOnPaper/9.0.0": {} })];
const problems = (entries, options) => inspect(entries, { ...policy, ...options }).join("\n");

test("a package with reviewed components and its texts passes", () => {
  assert.equal(problems(sound), "");
});

test("a forbidden component fails in any folder, language or delta", () => {
  for (const name of [
    "current/microsoft/Microsoft.SqlServer.Types.dll", "lib/app/microsoft/de/Microsoft.SqlServer.Types.resources.dll",
    "usr/lib/Quervio/microsoft/SqlServerSpatial170.dll", "usr/lib/Quervio/sqltools/MicrosoftSqlToolsServiceLayer",
    "app/lib/Quervio/sqltools/Microsoft.SqlTools.Hosting.dll", "current/microsoft/Microsoft.Build.Utilities.Core.dll",
  ]) {
    assert.ok(problems([...sound, file(name)]).includes(name), name);
    assert.notEqual(problems([file(`${name}.zsdiff`)], { delta: true }), "", name);
  }
});

test("a version that was not reviewed fails", () => {
  assert.match(problems([sound[0], dependencies({ "Good/1.0.1": { runtime: {} } })]), /Good 1\.0\.1, while 1\.0\.0 was reviewed/);
  assert.match(problems([sound[0], dependencies({ "New/1.0.0": { native: {} } })]), /New 1\.0\.0, never reviewed/);
  assert.match(problems([...sound, file("current/microsoft/msalruntime.dll", "0.20.6")]), /not the file of NativeInterop/);
});

test("the build ID of a Linux library is read, whatever packaging changed around it", () => {
  const library = Buffer.alloc(64 + 56 + 36);
  library.write("\x7fELF", 0, "latin1");
  library.writeBigUInt64LE(64n, 32);
  library.writeUInt16LE(56, 54);
  library.writeUInt16LE(1, 56);
  library.writeUInt32LE(4, 64);
  library.writeBigUInt64LE(120n, 72);
  library.writeBigUInt64LE(36n, 96);
  library.writeUInt32LE(4, 120);
  library.writeUInt32LE(20, 124);
  library.writeUInt32LE(3, 128);
  library.write("GNU\0", 132, "latin1");
  library.fill(0xab, 136);
  assert.equal(buildId(library), "ab".repeat(20));
  assert.match(problems([...sound, { name: "usr/lib/Quervio/microsoft/libmsalruntime.so", read: () => library }]), /not the file of NativeInterop.*abab/);
});

test("a missing bridge, a missing text and a changed text fail", () => {
  assert.match(problems([sound[0]]), /bridge is missing/);
  assert.match(problems([sound[1]]), /LICENSE: missing/);
  assert.match(problems([file("current/LICENSE", "Other"), sound[1]]), /LICENSE: differs/);
});

test("a zip is read also after the program it was appended to", () => {
  const name = Buffer.from("a/b.txt");
  const data = Buffer.from("hello");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(name.length, 26);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(entry.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  const zip = Buffer.concat([local, name, data, entry, name, end]);
  for (const bytes of [zip, Buffer.concat([Buffer.from("MZ program"), zip])]) {
    const [found] = readZip(bytes);
    assert.equal(found.name, "a/b.txt");
    assert.equal(found.read().toString(), "hello");
  }
});
