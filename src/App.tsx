import { useEffect } from "react";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { ObjectExplorer } from "@/components/ObjectExplorer";
import { Workspace } from "@/components/management/Workspace";
import { ComponentDialogs } from "@/components/management/ComponentDialogs";
import { SqlcmdConfirmation } from "@/components/management/SqlcmdConfirmation";
import { toast, Toaster } from "@/components/ui/basic-toast";
import { SafetyDialogs } from "@/components/SafetyDialogs";
import { preloadQueryTab } from "@/components/QueryWorkspace";
import { SettingsDialog } from "@/components/SettingsDialog";
import { SsmsImportDialog } from "@/components/SsmsImportDialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useConnections } from "@/stores/connections";
import { api } from "@/lib/api";
import { restoreTabs } from "@/lib/session-restore";
import { settleBeforeExit } from "@/lib/exit";
import { useUpdateCheck } from "@/stores/updates";
import { applyTheme } from "@/lib/themes";
import { useTheme } from "@/lib/use-theme";
import { applyWindowTheme } from "@/lib/window-theme";
import { settingsLoadFailed, useSettings } from "@/stores/settings";
import { FirstLaunchTour } from "@/components/FirstLaunchTour";

// The chosen theme, or Light/Dark following Windows.
function useAppTheme() {
  const theme = useTheme();
  const choice = useSettings((s) => s.settings.appearance.theme);
  useEffect(() => applyWindowTheme(choice), [choice]);
  useEffect(() => applyTheme(theme), [theme]);
}

// WebView2's own menu (Back, Refresh, Save as, Print…) makes no sense in
// the app. Text fields, the editor, the grid and the Object Explorer open
// their own menus. Shift+right-click keeps it in
// dev builds, for Inspect.
function useNoBrowserMenu() {
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (import.meta.env.DEV && event.shiftKey) return;
      event.preventDefault();
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);
}

// Closing the window ends every Session: settle open transactions first.
function useCloseGuard() {
  useEffect(() => {
    // Absent in a plain browser and in the dev mock.
    if (!(window as { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__?.metadata) return;
    const appWindow = getCurrentWindow();
    let closing = false;
    let settling = false;
    const unlisten = appWindow.onCloseRequested(async (event) => {
      if (closing) return;
      // Held open until the tabs are saved (they come back on the next
      // start) and open transactions are settled.
      event.preventDefault();
      if (settling) return;
      settling = true;
      try {
        if (await settleBeforeExit()) {
          closing = true;
          await appWindow.destroy();
        }
      } finally {
        settling = false;
      }
    });
    return () => void unlisten.then((stop) => stop());
  }, []);
}

// The window starts hidden (tauri.conf.json), so WebView2's white page and
// the unthemed first frame never show: it appears once the app has drawn.
function useShowWindow() {
  useEffect(() => {
    // Absent in a plain browser and in the dev mock.
    if (!(window as { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__?.metadata) return;
    const appWindow = getCurrentWindow();
    void appWindow
      .show()
      .then(() => appWindow.setFocus())
      .catch(() => {});
  }, []);
}

// Settings load before the first render, when no notification can show yet.
function useSettingsWarning() {
  useEffect(() => {
    if (!settingsLoadFailed()) return;
    const timer = setTimeout(() => toast.warning("Your settings could not be read", {
      description: "The defaults are in use. Your next change keeps the old file as settings.json.bak.",
    }), 0);
    return () => clearTimeout(timer);
  }, []);
}

// The app starts without the Saved Connections it cannot read, and says so.
function useConnectionsWarning() {
  useEffect(() => {
    let shown = true;
    void api.connectionsUnreadable().then((reason) => {
      if (!reason || !shown) return;
      toast.warning("Your saved connections could not be read", {
        description: `${reason}. Your next change to them keeps the old file as connections.json.bak.`,
        sticky: true,
      });
    }).catch(() => {});
    return () => { shown = false; };
  }, []);
}

// Reopens last run's Query Tabs once the Saved Connections are known.
function useRestoreTabs() {
  const loaded = useConnections((s) => s.loaded);
  useEffect(() => {
    if (loaded) void restoreTabs();
  }, [loaded]);
}

export default function App() {
  useAppTheme();
  useNoBrowserMenu();
  useCloseGuard();
  useShowWindow();
  useSettingsWarning();
  useConnectionsWarning();
  useRestoreTabs();
  useUpdateCheck();
  useEffect(preloadQueryTab, []);

  return (
    <>
    <ResizablePanelGroup orientation="horizontal" className="text-sm">
      <ResizablePanel defaultSize="22%" minSize={200}>
        <ObjectExplorer />
      </ResizablePanel>
      <ResizableHandle />
      {/* Room for the start screen's rows and the query toolbar. */}
      <ResizablePanel minSize={420}>
        <Workspace />
      </ResizablePanel>
    </ResizablePanelGroup>
    <SafetyDialogs />
    <SqlcmdConfirmation />
    <ComponentDialogs />
    <SettingsDialog />
    <SsmsImportDialog />
    <FirstLaunchTour />
    <Toaster />
    </>
  );
}
