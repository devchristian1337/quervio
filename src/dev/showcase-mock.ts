// Dev only: what the fake Rust commands return for the README media
// (?mock&data=showcase, captured by tests/media/readme-media.spec.ts): a small
// English demo database, "RetailDemo", on servers that do not exist. Values are
// computed, never random, so the same run draws the same pictures. Commands
// not handled here fall through to the demo mock.
import type { CatalogItem, SavedConnection } from "@/lib/api";
import type { ExecutionEvent } from "@/lib/execution";
import { encodeCells, findMockCell, UNHANDLED } from "@/dev/worst-mock";

type Args = Record<string, unknown>;
type Cell = string | null;

const DATABASE = "RetailDemo";
const SERVER_INFO = { serverName: "RETAIL-SQL01", version: "16.0.4205.1" };

const connection = (id: string, group: string, name: string, server: string, environment: SavedConnection["environment"], defaultDatabase: string): SavedConnection => ({
  id,
  name,
  group,
  server,
  authentication: { kind: "sql", userName: "demo" },
  defaultDatabase,
  environment,
  encrypt: "mandatory",
  trustServerCertificate: false,
});

export const SHOWCASE_CONNECTIONS: SavedConnection[] = [
  connection("store-dev", "Online Store", "Store Dev", "store-dev.example.com", "development", DATABASE),
  connection("store-staging", "Online Store", "Store Staging", "store-staging.example.com", "test", DATABASE),
  connection("store-prod", "Online Store", "Store Prod", "store.example.com", "production", DATABASE),
  connection("warehouse-prod", "Warehouse", "Warehouse Prod", "warehouse.example.com", "production", "WarehouseDemo"),
];

// ---- Catalog --------------------------------------------------------------

interface Column {
  name: string;
  type: string;
  nullable?: boolean;
  identity?: boolean;
  /** The table it references. */
  references?: string;
  default?: string;
}
interface Relation {
  id: number;
  schema: string;
  name: string;
  /** The first column is the primary key, except in a view. */
  columns: Column[];
  view?: boolean;
  checks?: [name: string, expression: string][];
  indexes?: [name: string, detail: string][];
}

const TABLES: Relation[] = [
  {
    id: 101, schema: "catalog", name: "Categories",
    columns: [{ name: "CategoryID", type: "int", identity: true }, { name: "CategoryName", type: "nvarchar(60)" }],
  },
  {
    id: 102, schema: "catalog", name: "Products",
    columns: [
      { name: "ProductID", type: "int", identity: true },
      { name: "CategoryID", type: "int", references: "catalog.Categories" },
      { name: "ProductName", type: "nvarchar(120)" },
      { name: "UnitPrice", type: "decimal(18, 2)" },
      { name: "Discontinued", type: "bit", default: "((0))" },
    ],
  },
  {
    id: 103, schema: "catalog", name: "Suppliers",
    columns: [{ name: "SupplierID", type: "int", identity: true }, { name: "SupplierName", type: "nvarchar(100)" }, { name: "Country", type: "nvarchar(60)" }],
  },
  {
    id: 104, schema: "sales", name: "Customers",
    columns: [
      { name: "CustomerID", type: "int", identity: true },
      { name: "CustomerName", type: "nvarchar(100)" },
      { name: "City", type: "nvarchar(60)" },
      { name: "Country", type: "nvarchar(60)" },
      { name: "Email", type: "nvarchar(256)", nullable: true },
      { name: "CreatedAt", type: "datetime2(0)", default: "(sysutcdatetime())" },
    ],
    indexes: [["IX_Customers_Country", "Nonclustered"]],
  },
  {
    id: 105, schema: "sales", name: "OrderLines",
    columns: [
      { name: "OrderLineID", type: "bigint", identity: true },
      { name: "OrderID", type: "int", references: "sales.Orders" },
      { name: "ProductID", type: "int", references: "catalog.Products" },
      { name: "Quantity", type: "int" },
      { name: "UnitPrice", type: "decimal(18, 2)" },
    ],
  },
  {
    id: 106, schema: "sales", name: "Orders",
    columns: [
      { name: "OrderID", type: "int", identity: true },
      { name: "CustomerID", type: "int", references: "sales.Customers" },
      { name: "OrderDate", type: "date", default: "(getdate())" },
      { name: "ShippedDate", type: "date", nullable: true },
      { name: "Status", type: "varchar(20)", default: "('Pending')" },
      { name: "ShippingCity", type: "nvarchar(60)", nullable: true },
      { name: "Freight", type: "money", default: "((0))" },
      { name: "TotalDue", type: "money" },
    ],
    checks: [
      ["CK_Orders_ShippedDate", "([ShippedDate] IS NULL OR [ShippedDate]>=[OrderDate])"],
      ["CK_Orders_TotalDue", "([TotalDue]>=(0))"],
    ],
    indexes: [["IX_Orders_CustomerID", "Nonclustered"], ["IX_Orders_OrderDate", "Nonclustered"]],
  },
  {
    id: 107, schema: "sales", name: "Shipments",
    columns: [{ name: "ShipmentID", type: "int", identity: true }, { name: "OrderID", type: "int", references: "sales.Orders" }, { name: "Carrier", type: "nvarchar(60)" }],
  },
];

const VIEWS: Relation[] = [
  {
    id: 201, schema: "sales", name: "CustomerRevenue", view: true,
    columns: [
      { name: "CustomerID", type: "int" },
      { name: "CustomerName", type: "nvarchar(100)" },
      { name: "City", type: "nvarchar(60)" },
      { name: "Country", type: "nvarchar(60)" },
      { name: "Orders", type: "int", nullable: true },
      { name: "Revenue", type: "decimal(38, 2)", nullable: true },
      { name: "LastOrder", type: "date", nullable: true },
    ],
  },
  {
    id: 202, schema: "sales", name: "MonthlySales", view: true,
    columns: [{ name: "SalesMonth", type: "date", nullable: true }, { name: "Orders", type: "int", nullable: true }, { name: "Revenue", type: "decimal(38, 2)", nullable: true }],
  },
];

const PROCEDURES: [number, string, string][] = [[301, "sales", "CreateOrder"], [304, "sales", "OrderDetails"], [302, "sales", "ShipOrder"], [303, "reporting", "RefreshMonthlySales"]];
const RELATIONS = [...TABLES, ...VIEWS];

const item = (name: string, extra: Partial<CatalogItem> = {}): CatalogItem => ({ name, schema: null, objectId: null, detail: null, system: false, ...extra });

function objects(folder: string): CatalogItem[] {
  switch (folder) {
    case "tables":
      return TABLES.map((t) => item(t.name, { schema: t.schema, objectId: t.id }));
    case "views":
      return VIEWS.map((v) => item(v.name, { schema: v.schema, objectId: v.id }));
    case "storedProcedures":
      return PROCEDURES.map(([objectId, schema, name]) => item(name, { schema, objectId }));
    case "functions":
      return [item("OrderTotal", { schema: "sales", objectId: 401, detail: "Scalar" })];
    default:
      return [];
  }
}

const foreignKey = (table: Relation, column: Column) => `FK_${table.name}_${column.references!.split(".")[1]}`;

function tableChildren(id: unknown, folder: string): CatalogItem[] {
  const table = RELATIONS.find((t) => t.id === id);
  if (!table) return [];
  const primary = `PK_${table.name}`;
  switch (folder) {
    case "columns":
      return table.columns.map((c, i) =>
        item(c.name, { detail: [i === 0 && !table.view && "PK", c.references && "FK", c.type, c.nullable ? "null" : "not null"].filter(Boolean).join(", ") }),
      );
    case "keys":
      return [
        ...table.columns.filter((c) => c.references).map((c) => item(foreignKey(table, c), { detail: "Foreign key" })),
        item(primary, { detail: "Primary key" }),
      ];
    case "indexes":
      return [...(table.indexes ?? []).map(([name, detail]) => item(name, { detail })), item(primary, { detail: "Clustered, unique" })];
    default:
      return [];
  }
}

/** As scripting.rs writes it. */
function script(id: unknown, kind: unknown): string | typeof UNHANDLED {
  const table = RELATIONS.find((t) => t.id === id);
  if (!table) return UNHANDLED;
  const name = `[${table.schema}].[${table.name}]`;
  if (kind === "selectTop") return `SELECT TOP (1000)\n      ${table.columns.map((c) => `[${c.name}]`).join("\n     ,")}\n  FROM ${name};\n`;
  if (table.view) return UNHANDLED;
  const lines = [
    ...table.columns.map((c) =>
      [`[${c.name}] ${c.type}`, c.identity && "IDENTITY(1, 1)", c.nullable ? "NULL" : "NOT NULL", c.default && `CONSTRAINT [DF_${table.name}_${c.name}] DEFAULT ${c.default}`].filter(Boolean).join(" "),
    ),
    `CONSTRAINT [PK_${table.name}] PRIMARY KEY CLUSTERED ([${table.columns[0].name}])`,
    ...(table.checks ?? []).map(([check, expression]) => `CONSTRAINT [${check}] CHECK ${expression}`),
    ...table.columns
      .filter((c) => c.references)
      .map((c) => `CONSTRAINT [${foreignKey(table, c)}] FOREIGN KEY ([${c.name}]) REFERENCES ${c.references!.split(".").map((part) => `[${part}]`).join(".")} ([${c.name}])`),
  ];
  return `CREATE TABLE ${name} (\n${lines.map((line) => `    ${line}`).join(",\n")}\n);\n`;
}

// ---- Results --------------------------------------------------------------

const CITIES: [country: string, cities: string[]][] = [
  ["United States", ["Seattle", "Denver", "Austin", "Portland", "Boston"]],
  ["Canada", ["Vancouver", "Toronto", "Calgary", "Montreal", "Halifax"]],
  ["United Kingdom", ["London", "Leeds", "Bristol", "Edinburgh"]],
  ["Australia", ["Sydney", "Melbourne", "Perth"]],
  ["Ireland", ["Dublin", "Cork", "Galway"]],
];
const FIRST = ["Alpine", "Harbor", "Summit", "Cedar", "Maple", "Granite", "Northwind", "Riverside", "Evergreen", "Lakeview", "Redwood", "Coastal", "Prairie", "Silver Creek", "Bluebird", "Stonebridge"];
const LAST = ["Outfitters", "Trading Co.", "Sports", "Supply", "Cycle Works", "Mountain Gear", "Home & Garden", "Books", "Kitchenware", "Hardware"];

const RESULT_COLUMNS = [
  { name: "CustomerID", kind: "number" },
  { name: "CustomerName", kind: "text" },
  { name: "City", kind: "text" },
  { name: "Country", kind: "text" },
  { name: "Orders", kind: "number" },
  { name: "Revenue", kind: "number" },
  { name: "LastOrder", kind: "date" },
] as const;

/** 160 customers, the best first, as the query's ORDER BY Revenue DESC. */
const CUSTOMERS: string[][] = Array.from({ length: 160 }, (_, i) => {
  // A fixed scramble of the row number: varied figures, the same every time.
  const mix = (salt: number, below: number) => (((i + 1) * 7919 + salt * 104_729) % 9973) % below;
  const [country, cities] = CITIES[mix(1, CITIES.length)];
  const orders = 14 + mix(2, 83);
  const cents = orders * (21_000 + mix(3, 9000) * 11) + mix(4, 100);
  const day = new Date(Date.UTC(2026, 11, 18 - mix(5, 40)));
  return [
    String(1001 + i),
    `${FIRST[i % FIRST.length]} ${LAST[(i + Math.floor(i / FIRST.length)) % LAST.length]}`,
    cities[mix(6, cities.length)],
    country,
    String(orders),
    (cents / 100).toFixed(2),
    day.toISOString().slice(0, 10),
  ];
}).sort((a, b) => Number(b[5]) - Number(a[5]));

const sumOrders = (rows: string[][]) => rows.reduce((sum, row) => sum + Number(row[4]), 0);

/** The rows of the last Execution, in the order shown. Every query returns customer revenue. */
let result: string[][] = [];
let shown: string[][] = [];

/** What the script asks for: its Country and its TOP, the only clauses the mock reads. */
function run(text: string) {
  const country = /Country\s*=\s*N?'([^']+)'/i.exec(text)?.[1];
  const matching = CUSTOMERS.filter((row) => !country || row[3] === country);
  const top = Number(/TOP\s*\(?(\d+)/i.exec(text)?.[1] ?? matching.length);
  return { country, matching, rows: matching.slice(0, top) };
}

/** The plan SQL Server picks for "revenue by customer, best first": join, aggregate, top N sort. */
function plan(text: string, actual: boolean) {
  const { country, matching, rows } = run(text);
  const seek = /OrderDate\s*>=/i.test(text);
  const orders = sumOrders(CUSTOMERS);
  const joined = sumOrders(matching);
  let id = 0;
  const op = (physical: string, logical: string, estimate: number, rowsOut: number, cost: [io: number, cpu: number, subtree: number], size: number, body: string, children: (() => string)[] = []) =>
    `<RelOp NodeId="${id++}" PhysicalOp="${physical}" LogicalOp="${logical}" EstimateRows="${estimate}" EstimateIO="${cost[0]}" EstimateCPU="${cost[1]}" AvgRowSize="${size}" EstimatedTotalSubtreeCost="${cost[2]}" Parallel="0" EstimateRebinds="0" EstimateRewinds="0" EstimatedExecutionMode="Row">` +
    (actual ? `<RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="${rowsOut}" ActualExecutions="1" /></RunTimeInformation>` : "") +
    `${body.replace("%", children.map((child) => child()).join(""))}</RelOp>`;
  const object = (table: string, index: string) => `<Object Database="[${DATABASE}]" Schema="[sales]" Table="[${table}]" Index="[${index}]" />`;
  const customers = () =>
    op("Clustered Index Scan", "Clustered Index Scan", country ? 32 : CUSTOMERS.length, matching.length, [0.0046, 0.0003, 0.0049], 171, `<IndexScan>${object("Customers", "PK_Customers")}</IndexScan>`);
  const ordersScan = () =>
    op(seek ? "Index Seek" : "Index Scan", seek ? "Index Seek" : "Index Scan", Math.round(orders * 0.98), orders, [0.0209, 0.0104, 0.0313], 23, `<IndexScan>${object("Orders", seek ? "IX_Orders_OrderDate" : "IX_Orders_CustomerID")}</IndexScan>`);
  const join = () => op("Hash Match", "Inner Join", Math.round(joined * 1.04), joined, [0, 0.0627, 0.0989], 187, "<Hash>%</Hash>", [customers, ordersScan]);
  const aggregate = () => op("Hash Match", "Aggregate", Math.round(matching.length * 0.95), matching.length, [0, 0.0415, 0.1404], 196, "<Hash>%</Hash>", [join]);
  const root = op("Sort", "Top N Sort", rows.length, rows.length, [0.0113, 0.0022, 0.1539], 196, "<TopSort>%</TopSort>", [aggregate]);
  return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.564" Build="${SERVER_INFO.version}"><BatchSequence><Batch><Statements><StmtSimple StatementSubTreeCost="0.1539"><QueryPlan>${root}</QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;
}

async function execute(a: Args) {
  const channel = a.onEvent as { onmessage: (event: ExecutionEvent) => void };
  const send = (event: ExecutionEvent) => channel.onmessage(event);
  const text = String(a.script);
  const mode = (a.options as { planMode?: string } | undefined)?.planMode ?? "none";
  const started = performance.now();
  // A short round trip, under the 300 ms after which the tab shows itself running.
  await new Promise((resolve) => setTimeout(resolve, 80));
  // An estimated plan runs nothing.
  if (mode !== "estimated") {
    result = run(text).rows;
    shown = result;
    send({ type: "resultSetStarted", index: 0, columns: [...RESULT_COLUMNS] });
    send({ type: "resultSetFinished", index: 0, rows: result.length });
    send({ type: "rowsAffected", count: result.length });
  }
  if (mode !== "none") send({ type: "plan", xml: plan(text, mode === "actual") });
  send({ type: "finished", outcome: "succeeded", elapsedMs: Math.round(performance.now() - started), database: DATABASE, openTransactions: 0 });
  return "succeeded";
}

function sort(column: number | null, direction: string) {
  const sign = direction === "descending" ? -1 : 1;
  shown =
    column === null
      ? result
      : [...result].sort((a, b) => sign * (RESULT_COLUMNS[column].kind === "number" ? Number(a[column]) - Number(b[column]) : a[column].localeCompare(b[column])));
}

// ---- Management tools -------------------------------------------------------

const table = (columns: string[], rows: Cell[][]) => ({ columns, rows, truncated: false });

const RUNNING = [
  ["58", "retail_app", DATABASE, "running", "SELECT", "0", null, "0", "46", "61", "EXEC sales.OrderDetails"],
  ["63", "retail_app", DATABASE, "suspended", "INSERT", "0", "WRITELOG", "3", "12", "18", "EXEC sales.CreateOrder"],
  ["71", "reporting", DATABASE, "suspended", "SELECT", "0", "CXPACKET", "214", "3870", "1264", "SELECT * FROM sales.Orders"],
];
const IDLE = [
  ["52", "demo", DATABASE, "sleeping", null, null, null, null, "31", null, "SELECT DB_NAME()"],
  ["55", "retail_app", DATABASE, "sleeping", null, null, null, null, "128", null, "EXEC sales.ShipOrder"],
  ["60", "retail_app", DATABASE, "sleeping", null, null, null, null, "94", null, "EXEC sales.CreateOrder"],
  ["66", "stock_sync", "WarehouseDemo", "sleeping", null, null, null, null, "407", null, "EXEC stock.ReserveItems"],
];

/** A server under a steady daytime load; every figure follows the clock alone. */
function health(database: unknown) {
  const now = new Date();
  const t = now.getTime() / 1000;
  const wave = (period: number) => Math.sin((2 * Math.PI * t) / period);
  const cpu = 36 + 9 * wave(170) + 6 * wave(47) + 3 * wave(19);
  const freeMemory = 0.36 + 0.02 * wave(260);
  // Batch requests are counted since the start: 420 a second, give or take 90.
  const area = (period: number, height: number) => ((-height * period) / (2 * Math.PI)) * Math.cos((2 * Math.PI * t) / period);
  const batches = 420 * (t % 1e7) + area(133, 48) + area(61, 27) + area(23, 15);
  const memoryKb = 64 * 1024 ** 2;
  const gb = 1024 ** 3;
  const stamp = (date: Date) => date.toISOString().slice(0, 23);
  const row: Record<string, Cell> = {
    server_name: SERVER_INFO.serverName,
    product_version: SERVER_INFO.version,
    edition: "Developer Edition (64-bit)",
    sampled_at: stamp(now),
    cpu_count: "16",
    max_workers_count: "704",
    active_workers: String(Math.round(96 + 14 * wave(80))),
    started_at: stamp(new Date(now.getTime() - 12 * 24 * 3600e3)),
    total_physical_memory_kb: String(memoryKb),
    available_physical_memory_kb: String(Math.round(memoryKb * freeMemory)),
    physical_memory_in_use_kb: String(34 * 1024 ** 2),
    volume_bytes: String(1024 * gb),
    volume_used_percent: "47.2",
    cpu_percent: cpu.toFixed(1),
    batch_requests: String(Math.round(batches)),
    memory_grants_pending: "0",
    user_sessions: String(RUNNING.length + IDLE.length),
    active_requests: String(RUNNING.length),
    blocked_requests: "0",
    database_name: String(database ?? "master"),
    state_desc: "ONLINE",
    recovery_model_desc: "FULL",
    compatibility_level: "160",
    data_bytes: String(48 * gb),
    data_used_bytes: String(31.5 * gb),
    log_bytes: String(8 * gb),
    log_used_percent: "18.4",
  };
  return table(Object.keys(row), [Object.values(row)]);
}

function managementRead(a: Args) {
  const resource = a.resource as { kind: string; objectId?: number };
  switch (resource.kind) {
    case "objects":
      return table(["schema", "name", "object_id", "type_desc", "modify_date"], [
        ...RELATIONS.map((r) => [r.schema, r.name, String(r.id), r.view ? "VIEW" : "USER_TABLE", "2026-11-04"]),
        ...PROCEDURES.map(([id, schema, name]) => [schema, name, String(id), "SQL_STORED_PROCEDURE", "2026-11-04"]),
      ]);
    case "columns": {
      const columns = RELATIONS.find((r) => r.id === resource.objectId)?.columns ?? [];
      return table(
        ["column_id", "name", "type", "is_nullable", "is_identity", "default_expression"],
        columns.map((c, i) => [String(i + 1), c.name, c.type.replace(/\(.*/, ""), c.nullable ? "1" : "0", c.identity ? "1" : "0", c.default ?? null]),
      );
    }
    case "health":
      return health(a.database);
    case "activity":
      return table(["session_id", "login_name", "database_name", "status", "command", "blocking_session_id", "wait_type", "wait_ms", "cpu_ms", "elapsed_ms", "text"], [...RUNNING, ...IDLE]);
    default:
      return UNHANDLED;
  }
}

/** Nothing outlives the page: the demo mock's saved tabs and settings stay as they are. */
let settings = JSON.stringify({ version: 2, appearance: { theme: "dark" } });

export function showcase(cmd: string, a: Args): unknown {
  switch (cmd) {
    case "save_connection": {
      const saved = { ...(a.connection as SavedConnection) };
      saved.id ||= crypto.randomUUID();
      const index = SHOWCASE_CONNECTIONS.findIndex((c) => c.id === saved.id);
      if (index === -1) SHOWCASE_CONNECTIONS.push(saved);
      else SHOWCASE_CONNECTIONS[index] = saved;
      return structuredClone(saved);
    }
    case "explorer_connect":
    case "test_connection":
      return { ...SERVER_INFO, database: "master", login: "demo" };
    case "query_open":
      return { ...SERVER_INFO, database: (a.database as string | null) ?? "master", login: "demo" };
    case "explorer_databases":
    case "query_databases":
    case "connection_databases":
      return [...["master", "model", "msdb", "tempdb"].map((name) => item(name, { system: true })), item(DATABASE), item("WarehouseDemo")];
    case "explorer_objects":
      return objects(String(a.folder));
    case "explorer_table_children":
      return tableChildren(a.objectId, String(a.folder));
    case "explorer_script":
      return script(a.objectId, a.kind);
    case "management_read":
      return managementRead(a);
    case "query_execute":
      return execute(a);
    case "result_rows":
      return encodeCells(shown.length, RESULT_COLUMNS.length, a.start as number, a.count as number, (row, column) => shown[row][column]);
    case "result_cell":
      return { text: shown[a.row as number][a.column as number], clipped: false };
    case "result_find":
      return findMockCell(shown.length, RESULT_COLUMNS.length, (row, column) => shown[row][column], a as Parameters<typeof findMockCell>[3]);
    case "result_sort":
      sort(a.column as number | null, String(a.direction));
      return null;
    case "tabs_load":
      return { snapshot: null, recovered: false };
    case "tabs_save":
      return null;
    case "settings_load":
      return settings;
    case "settings_save":
      settings = a.settings as string;
      return null;
    // No update notice over the pictures.
    case "update_check":
      return { installed: true, current: "0.1.0-mock", available: null, ready: false, empty: false };
    default:
      return UNHANDLED;
  }
}
