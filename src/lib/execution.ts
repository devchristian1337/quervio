// Mirrors quervio_core::execution::ExecutionEvent, without batchStarted: it is not sent to the page.

/** Mirrors quervio_core::results::ColumnKind: how a column sorts and aligns. */
export type ColumnKind = "number" | "date" | "binary" | "text";
export type Outcome = "succeeded" | "failed" | "cancelled";

export type ExecutionEvent =
  | {type:"sessionClosed";reason:string}
  | {type: "sessionChanged"; server: import("@/lib/api").ServerInfo; connectionId: string | null; connectionName?: string}
  | { type: "plan"; xml: string }
  | { type: "message"; text: string; isError: boolean; header: string | null; line: number | null }
  | { type: "rowsAffected"; count: number }
  /** Message and rowsAffected events gathered by forward_events (src-tauri/src/query.rs). */
  | { type: "messages"; items: ({ type: "message"; text: string; isError: boolean; header: string | null; line: number | null } | { type: "rowsAffected"; count: number })[] }
  | { type: "resultSetStarted"; index: number; columns: { name: string; kind: ColumnKind }[] }
  | { type: "resultSetRows"; index: number; rows: number }
  | { type: "resultSetFinished"; index: number; rows: number }
  | {
      type: "finished";
      outcome: Outcome;
      elapsedMs: number;
      database: string;
      openTransactions: number;
    };
