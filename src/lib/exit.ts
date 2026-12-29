// What must happen before Quervio goes away, whether the window closes or
// an update restarts it: running operations and queries are confirmed, the tabs are
// saved (they come back on the next start) and open transactions settled.
import { ask } from "@tauri-apps/plugin-dialog";
import { management } from "@/lib/management-api";
import { recoveryRevision, saveNow } from "@/lib/session-restore";
import { useOperations } from "@/stores/operations";
import { useQueries } from "@/stores/queries";
import { flushSettings } from "@/stores/settings";

let inFlight: Promise<boolean> | null = null;

/** False when the user chose to keep working. Re-entrant calls share one flow. */
export function settleBeforeExit(action = "close Quervio"): Promise<boolean> {
  if (inFlight) return inFlight;
  const run = (async () => {
    const operations =
      Object.keys(useOperations.getState().running).length +
      useQueries.getState().tabs.filter((tab) => tab.status === "executing").length;
    if (
      operations > 0 &&
      !(await ask(`${operations} operation(s) are still running. Cancel them and ${action}?`, {
        title: "Operations in progress",
        kind: "warning",
        okLabel: `Cancel operations and ${action}`,
        cancelLabel: "Keep working",
      }))
    )
      return false;
    // Keep the editor usable during exit. A write only covers the revision
    // captured before it started, including when recovery was waived.
    let savedRevision: number | undefined;
    async function flushTabs() {
      while (savedRevision !== recoveryRevision()) {
        savedRevision = recoveryRevision();
        if (!(await saveNow()) && !(await ask(
          "Query tabs could not be saved for recovery. Save your SQL files before closing, or continue without saving the recovery snapshot.",
          { title: "Query tabs not saved", kind: "warning", okLabel: "Continue without recovery", cancelLabel: "Keep working" },
        ))) return false;
      }
      return true;
    }
    if (!(await flushTabs())) return false;
    if (!(await useQueries.getState().settleAllTransactions())) return false;
    await flushSettings();
    await management.shutdown();
    return flushTabs();
  })();
  const pending = run.finally(() => {
    if (inFlight === pending) inFlight = null;
  });
  inFlight = pending;
  return pending;
}
