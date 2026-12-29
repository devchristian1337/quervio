import type { QueryTab } from "@/stores/queries";

/**
 * The database to use with a tab's Saved Connection. After an SQLCMD :connect
 * to a server that is not saved, the tab's database is that server's: with
 * the Saved Connection it would name another database, or none.
 */
export function savedDatabase(tab: Pick<QueryTab, "database" | "metadataAvailable">): string | null {
  return tab.metadataAvailable === false ? null : tab.database;
}
