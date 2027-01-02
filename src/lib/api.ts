// Typed wrappers around the Tauri commands in src-tauri/src/explorer.rs.
// Shapes mirror quervio-core's serde output.
import type { Channel } from "@tauri-apps/api/core";
import type { ExecutionEvent, Outcome } from "@/lib/execution";
import type { FormatStyle, LaidOut } from "@/lib/format-sql";
import { invoke } from "@/lib/invoke";

export type SortDirection = "ascending" | "descending";

export type SqlcmdPreview =
  | { kind: "fileAccessRequired" }
  | {
      kind: "ready";
      token: string;
      script: string;
      hasLocalCommands: boolean;
      /** Destructive Statements of the expanded script, at editor lines. */
      destructive: ScriptCheck;
      /** True on Production, or when the script uses :connect. */
      needsConfirmation: boolean;
    };

/** Mirrors ExecuteOptions in src-tauri/src/query.rs. */
export interface ExecuteOptions {
  planMode?: "none" | "estimated" | "actual";
  /** 0 waits forever. */
  timeoutSeconds: number;
  maxRows: number;
  maxCellBytes: number;
}

export type Environment = "production" | "test" | "development";
export type Encrypt = "mandatory" | "optional" | "strict";

export type Authentication =
  | { kind: "sql"; userName: string }
  | { kind: "windows" }
  | { kind: "entra" };

export interface SavedConnection {
  id: string;
  name: string;
  /** The Object Explorer folder it sits in; null at the top level. */
  group: string | null;
  server: string;
  authentication: Authentication;
  defaultDatabase: string | null;
  environment: Environment;
  encrypt: Encrypt;
  trustServerCertificate: boolean;
}

/** A connection SSMS knows (crates/quervio-core/src/ssms.rs), to import. */
export interface SsmsConnection {
  id: string;
  /** The registered server's name; empty for a history entry. */
  name: string;
  /** The registered server's groups, outermost first. */
  groups: string[];
  server: string;
  authentication: Authentication;
  defaultDatabase: string | null;
  encrypt: Encrypt;
  trustServerCertificate: boolean;
  /** Milliseconds since the Unix epoch. */
  lastUsed: number | null;
  source: "registered" | "history";
  ssmsVersion: string | null;
  hasPassword: boolean;
}

export interface ServerInfo {
  serverName: string;
  version: string;
  database: string;
  /** Authenticated login reported by the Server, rather than a mutable saved profile. */
  login?: string;
}

export interface QuerySessionInfo extends ServerInfo {
  connectionName?: string;
}

export interface CatalogItem {
  name: string;
  schema: string | null;
  objectId: number | null;
  detail: string | null;
  system: boolean;
}

export type CopyFormat = "text" | "textWithHeaders" | "markdown";

/** Mirrors explorer::ScriptKind. */
export type ScriptKind = "selectTop" | "createTable" | "create" | "alter";

export type ObjectFolder = "tables" | "views" | "storedProcedures" | "functions" | "databaseTriggers";
export type TableFolder = "columns" | "keys" | "indexes" | "triggers";

export const api = {
  listConnections: () => invoke<SavedConnection[]>("list_connections"),
  /** Why connections.json could not be read; null when it was, or there is none. */
  connectionsUnreadable: () => invoke<string | null>("connections_unreadable"),
  listConnectionGroups: () => invoke<string[]>("list_connection_groups"),
  updateConnectionGroup: (name: string, newName: string | null) =>
    invoke<void>("update_connection_group", { name, newName }),
  saveConnection: (connection: SavedConnection, password: string | null) =>
    invoke<SavedConnection>("save_connection", { connection, password }),
  deleteConnection: (id: string) => invoke<void>("delete_connection", { id }),
  /** What SSMS knows on this PC, or the registered servers of an exported .regsrvr file. */
  ssmsConnections: (file: string | null) => invoke<SsmsConnection[]>("ssms_connections", { file }),
  /**
   * Creates the picked connections. One with `existing` updates that Saved
   * Connection instead: its SSMS group and name, and its Environment unless null.
   */
  ssmsImport: (file: string | null, picks: { id: string; environment: Environment | null; existing: string | null }[]) =>
    invoke<SavedConnection[]>("ssms_import", { file, picks }),
  /** Moves connections into a group, or out of any with null, leaving their Sessions open. */
  groupConnections: (ids: string[], group: string | null) =>
    invoke<SavedConnection[]>("group_connections", { ids, group }),
  testConnection: (connection: SavedConnection, password: string | null) =>
    invoke<ServerInfo>("test_connection", { connection, password }),
  connectionDatabases: (connection: SavedConnection, password: string | null) =>
    invoke<CatalogItem[]>("connection_databases", { connection, password }),
  connect: (id: string) => invoke<ServerInfo>("explorer_connect", { id }),
  disconnect: (id: string) => invoke<void>("explorer_disconnect", { id }),
  databases: (id: string) => invoke<CatalogItem[]>("explorer_databases", { id }),
  objects: (id: string, database: string, folder: ObjectFolder) =>
    invoke<CatalogItem[]>("explorer_objects", { id, database, folder }),
  tableChildren: (id: string, database: string, objectId: number, folder: TableFolder) =>
    invoke<CatalogItem[]>("explorer_table_children", { id, database, objectId, folder }),

  openQuery: (tabId: string, connectionId: string, database: string | null) =>
    invoke<QuerySessionInfo>("query_open", { tabId, connectionId, database }),
  queryDatabases: (tabId: string) => invoke<CatalogItem[]>("query_databases", { tabId }),
  closeQuery: (tabId: string) => invoke<void>("query_close", { tabId }).then(()=>{void invoke("language_close",{tabId}).catch(()=>{});}),
  executeQuery: (
    tabId: string,
    script: string,
    baseLine: number,
    options: ExecuteOptions,
    allowDestructive: boolean,
    onEvent: Channel<ExecutionEvent>,
  ) => invoke<Outcome>("query_execute", { tabId, script, baseLine, options, allowDestructive, onEvent }),
  sqlcmdPrepare: (tabId: string, script: string, filePath: string | null, baseLine: number, allowFileReads = false) => invoke<SqlcmdPreview>("query_sqlcmd_prepare", {tabId, script, filePath, baseLine, allowFileReads}),
  sqlcmdExecute: (tabId: string, token: string, allowDestructive: boolean, options: ExecuteOptions, onEvent: Channel<ExecutionEvent>) => invoke<Outcome>("query_sqlcmd_execute", {tabId, token, confirmed: true, allowDestructive, options, onEvent}),
  sqlcmdDiscard: (tabId: string, token: string) => invoke<void>("query_sqlcmd_discard", {tabId, token}),
  cancelQuery: (tabId: string) => invoke<void>("query_cancel", { tabId }),

  resultRows: (tabId: string, set: number, start: number, count: number) =>
    invoke<ArrayBuffer>("result_rows", { tabId, set, start, count }),
  resultFind: (tabId: string, set: number, query: string, after: readonly [number, number] | null, backwards: boolean) =>
    invoke<[number, number] | null>("result_find", { tabId, set, query, after, backwards }),
  resultSort: (tabId: string, set: number, column: number | null, direction: SortDirection) =>
    invoke<void>("result_sort", { tabId, set, column, direction }),
  resultCell: (tabId: string, set: number, row: number, column: number) =>
    invoke<{ text: string | null; clipped: boolean } | null>("result_cell", { tabId, set, row, column }),
  resultCopy: (
    tabId: string,
    set: number,
    rows: readonly (readonly [number, number])[],
    columns: readonly (readonly [number, number])[],
    format: CopyFormat,
  ) => invoke<{ rows: number; columns: number }>("result_copy", { tabId, set, rows, columns, format }),
  resultExportMarkdown: (tabId: string, set: number, path: string) =>
    invoke<void>("result_export_markdown", { tabId, set, path }),
  resultExportFile: (tabId: string, set: number, path: string, format: "csv" | "xlsx") => invoke<void>("result_export_file", {tabId,set,path,format}),

  script: (id: string, database: string, objectId: number, kind: ScriptKind) =>
    invoke<string>("explorer_script", { id, database, objectId, kind }),
  fileRead: (path: string) => invoke<string>("file_read", { path }),
  fileWrite: (path: string, text: string) => invoke<void>("file_write", { path, text }),
  /** Null where the system's own choice of folder is right. */
  saveFolder: () => invoke<string | null>("save_folder"),
  tabsLoad: () => invoke<{ snapshot: string | null; recovered: boolean }>("tabs_load"),
  settingsLoad: () => invoke<string | null>("settings_load"),
  settingsSave: (settings: string) => invoke<void>("settings_save", { settings }),
  dataDir: () => invoke<string>("settings_data_dir"),
  tabsSave: (snapshot: string) => invoke<void>("tabs_save", { snapshot }),

  /** Each Batch laid out by sqruff (src-tauri/src/formatting.rs). */
  formatSql: (batches: string[], style: FormatStyle) => invoke<LaidOut[]>("format_sql", { batches, style }),
  checkScript: (script: string, baseLine: number) => invoke<ScriptCheck>("query_check", { script, baseLine }),
  useDatabase: (tabId: string, database: string) => invoke<string>("query_use_database", { tabId, database }),
  /** `sessionClosed`: the connection was lost, so the Server had rolled back already. */
  endTransactions: (tabId: string, commit: boolean) =>
    invoke<{ remaining: number; sessionClosed: string | null }>("query_end_transactions", { tabId, commit }),
};

/** Mirrors quervio_core::guard::Check. */
export interface ScriptCheck {
  findings: {
    kind: "updateWithoutWhere" | "deleteWithoutWhere" | "truncate" | "drop" | "alterTable";
    target: string;
    line: number;
  }[];
  uncertain: boolean;
}

export function displayName(connection: SavedConnection) {
  return connection.name.trim() || connection.server;
}

/** Tauri rejects with the Rust error's message as a plain string. */
export function errorMessage(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
}
