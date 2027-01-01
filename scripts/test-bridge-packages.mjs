// The .dacpac and .bacpac tools of the Microsoft bridge against a real server:
// extract, preview, publish, export and import, with the data compared. The
// tables include spatial and hierarchyid columns, since the packages leave out
// Microsoft.SqlServer.Types (THIRD_PARTY_NOTICES.md).
// Only for the disposable container of scripts/test-sql-compatibility.mjs
// --bridge <published bridge>, or for the disposable machine of the Windows
// authentication tests: the databases it creates go away with them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const bridge = process.argv[2];
const { QUERVIO_TEST_SERVER: server, QUERVIO_TEST_USER: userName, QUERVIO_TEST_PASSWORD: password } = process.env;
const windows = process.env.QUERVIO_TEST_AUTHENTICATION === "windows";
assert.ok(bridge && existsSync(bridge), "Pass the path of the published bridge.");
assert.ok(server && (windows || (userName && password)), "Set the QUERVIO_TEST_* variables.");
assert.ok(!existsSync(path.join(path.dirname(bridge), "Microsoft.SqlServer.Types.dll")), "Test the bridge as it is shipped.");

function call(database, action, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bridge, [], { stdio: ["pipe", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.on("error", reject);
    child.on("close", () => {
      const last = output.trim().split("\n").map((line) => JSON.parse(line)).findLast(({ type }) => type !== "progress");
      if (last?.type === "result") resolve(last.value);
      else {
        const text = `${action}: ${last?.message ?? "no result"}`;
        reject(new Error(password ? text.replaceAll(password, "[redacted]") : text));
      }
    });
    child.stdin.end(`${JSON.stringify({
      connection: { server, defaultDatabase: database, encrypt: "mandatory", trustServerCertificate: true, authentication: windows ? { kind: "windows" } : { kind: "sql", userName } },
      password: windows ? null : password, action, arguments: args, confirmed: true,
    })}\n`);
  });
}
const query = async (database, text) => (await call(database, "encryptedQuery", { query: text, timeout: 60 })).sets.at(-1)?.rows;

const SCHEMA = [
  "CREATE SCHEMA app;",
  "CREATE TABLE app.Plain (Id int NOT NULL CONSTRAINT PK_Plain PRIMARY KEY, Name nvarchar(40) NULL, Amount decimal(38, 9) NULL, Stamp datetime2 NULL, Bytes varbinary(max) NULL);",
  "CREATE TABLE app.Shapes (Id int NOT NULL CONSTRAINT PK_Shapes PRIMARY KEY, Place geography NULL, Flat geometry NULL, Node hierarchyid NULL, Depth AS Node.GetLevel());",
  "CREATE SPATIAL INDEX SX_Shapes ON app.Shapes (Place);",
  "CREATE VIEW app.Places AS SELECT Id, Place.STAsText() AS Text, Node.ToString() AS Node FROM app.Shapes;",
  "CREATE PROCEDURE app.Near @lat float AS SELECT geography::Point(@lat, 9, 4326).ToString() AS Point;",
];
const DATA = [
  "INSERT app.Plain VALUES (1, N'città 漢字', 12345678901234567890.123456789, '20270101 12:30:45.1234567', 0x00FF10), (2, NULL, NULL, NULL, NULL);",
  "INSERT app.Shapes (Id, Place, Flat, Node) VALUES (1, geography::Point(45.46, 9.19, 4326), geometry::STGeomFromText('POLYGON((0 0, 4 0, 4 3, 0 0))', 0), '/1/2/'), (2, NULL, NULL, hierarchyid::GetRoot()), (3, NULL, NULL, NULL);",
];
const READ = `SELECT (SELECT Id, Name, CONVERT(varchar(60), Amount) AS Amount, CONVERT(varchar(40), Stamp, 126) AS Stamp, CONVERT(varchar(20), Bytes, 1) AS Bytes FROM app.Plain ORDER BY Id FOR JSON PATH, INCLUDE_NULL_VALUES),
  (SELECT Id, Place.ToString() AS Place, Place.STSrid AS Srid, Flat.ToString() AS Flat, Node.ToString() AS Node, Depth FROM app.Shapes ORDER BY Id FOR JSON PATH, INCLUDE_NULL_VALUES);`;
const OBJECTS = "SELECT STRING_AGG(CONVERT(nvarchar(max), CONCAT(o.type COLLATE DATABASE_DEFAULT, ':', o.name)), ',') WITHIN GROUP (ORDER BY o.name) FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = N'app';";

const id = randomUUID().replaceAll("-", "").slice(0, 12);
const [source, published, imported] = ["source", "published", "imported"].map((name) => `quervio_bridge_${id}_${name}`);
const folder = mkdtempSync(path.join(tmpdir(), "quervio-bridge-"));
try {
  await query("master", `CREATE DATABASE [${source}];`);
  for (const statement of [...SCHEMA, ...DATA]) await query(source, statement);
  const [data, objects] = [await query(source, READ), await query(source, OBJECTS)];
  assert.match(data[0][1], /POINT \(9\.19 45\.46\).*\\?\/1\\?\/2\\?\//);

  const dacpac = path.join(folder, "schema.dacpac");
  await call(source, "extract", { path: dacpac });
  await query("master", `CREATE DATABASE [${published}];`);
  const preview = await call(published, "dacPreview", { path: dacpac, dropMissing: false });
  assert.match(preview.script, /CREATE SPATIAL INDEX/);
  assert.match(preview.report, /app/);
  await call(published, "dacPublish", { path: dacpac, dropMissing: false, packageHash: preview.packageHash });
  assert.deepEqual(await query(published, OBJECTS), objects);
  console.log("dacpac: extracted, previewed and published, spatial and hierarchyid columns included.");

  const bacpac = path.join(folder, "data.bacpac");
  await call(source, "bacpacExport", { path: bacpac });
  await call("master", "bacpacImport", { path: bacpac, targetDatabase: imported });
  assert.deepEqual(await query(imported, OBJECTS), objects);
  assert.deepEqual(await query(imported, READ), data);
  console.log("bacpac: exported and imported, every value identical.");
} finally {
  rmSync(folder, { recursive: true, force: true });
}
