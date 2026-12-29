import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  Columns3,
  Database,
  Eye,
  Filter,
  FilterX,
  Folder,
  FunctionSquare,
  Import,
  KeyRound,
  ListTree,
  Loader2,
  Plus,
  ScrollText,
  Server,
  Settings2,
  SquarePen,
  Table2,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/flexnative-tooltip";
import { useScrollFade } from "@/components/ui/scroll-fade";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { ConnectDialog } from "@/components/ConnectDialog";
import { SearchInput } from "@/components/ui/search-input";
import { api, displayName, errorMessage, type SavedConnection, type ScriptKind } from "@/lib/api";
import { toast } from "@/components/ui/basic-toast";
import { ENVIRONMENTS } from "@/lib/environment";
import { cn } from "@/lib/utils";
import { byGroup, groupNames, useConnections } from "@/stores/connections";
import { contextOf, groupKey, isFilterable, serverKey, useExplorer, type TreeNode } from "@/stores/explorer";
import { useQueries } from "@/stores/queries";
import { openQueryFromContext } from "@/lib/shortcuts";
import { useShortcutLabel } from "@/lib/commands";
import { useConnectDialog, useDialogs, useNamePrompt, useSettingsDialog, useSsmsImportDialog } from "@/stores/dialogs";
import { useWorkbench } from "@/stores/workbench";
import { BUILTIN_TEMPLATES } from "@/stores/templates";

type Row =
  | { type: "node"; node: TreeNode; depth: number; parent: string | null }
  | { type: "status"; key: string; depth: number; text: string; tone: "muted" | "error" | "loading" }
  | { type: "filter"; key: string; depth: number; owner: string };

const INDENT = 14;
const numberFormat = new Intl.NumberFormat();

// Only the rows in view (and OVERSCAN either side) are in the page: a
// database's Tables folder can hold tens of thousands.
/** A node row's height (h-7). */
const ROW_HEIGHT = 28;
/** A status or filter row until it is measured: an error can wrap. */
const OTHER_ROW_HEIGHT = 22;
const OVERSCAN = 20;
/** The tree's own padding above the first row and below the last. */
const TREE_PADDING = 4;
/** A row the keyboard reaches stays this far from the edges, clear of the fade. */
const REVEAL_MARGIN = 32;

/** The index of the row at `y` (from the top of the first row). */
function rowAt(offsets: Float64Array, y: number) {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (offsets[middle] <= y) low = middle;
    else high = middle - 1;
  }
  return Math.max(0, low);
}

export function ObjectExplorer() {
  const { connections, groups, loaded, load } = useConnections();
  const explorer = useExplorer();
  const settingsKey = useShortcutLabel("settings");
  const newQueryKey = useShortcutLabel("newQuery");
  const dialog = useConnectDialog();
  const showImport = useSsmsImportDialog((s) => s.show);
  const treeRef = useRef<HTMLDivElement>(null);
  useScrollFade(treeRef);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  // Groups first, then the connections in none, each by name, as in SSMS.
  const { roots, members } = useMemo(() => {
    const members = new Map<string, TreeNode[]>();
    const roots: TreeNode[] = [];
    for (const { group, connections: inGroup } of byGroup(connections, groups)) {
      const nodes = inGroup.map((c): TreeNode => ({ key: serverKey(c.id), label: displayName(c), kind: { type: "server", connectionId: c.id }, expandable: true }));
      if (group === null) roots.push(...nodes);
      else {
        roots.push({ ...groupNode(group), detail: numberFormat.format(nodes.length) });
        members.set(groupKey(group), nodes);
      }
    }
    return { roots, members };
  }, [connections, groups]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const visit = (node: TreeNode, depth: number, parent: string | null) => {
      out.push({ type: "node", node, depth, parent });
      if (!explorer.expanded[node.key]) return;
      if (node.kind.type === "group") {
        for (const child of members.get(node.key) ?? []) visit(child, depth + 1, node.key);
        return;
      }
      const state = explorer.children[node.key];
      if (!state || state.status === "loading") {
        out.push({ type: "status", key: `${node.key}#loading`, depth: depth + 1, text: "Loading…", tone: "loading" });
        return;
      }
      if (state.status === "error") {
        out.push({ type: "status", key: `${node.key}#error`, depth: depth + 1, text: state.error, tone: "error" });
        return;
      }
      const filter = explorer.filters[node.key];
      if (filter !== undefined) out.push({ type: "filter", key: `${node.key}#filter`, depth: depth + 1, owner: node.key });
      const needle = filter?.trim().toLowerCase();
      const children = needle ? state.nodes.filter((n) => n.label.toLowerCase().includes(needle)) : state.nodes;
      if (children.length === 0) {
        out.push({
          type: "status",
          key: `${node.key}#empty`,
          depth: depth + 1,
          text: needle ? "No matches" : "Empty",
          tone: "muted",
        });
      }
      for (const child of children) visit(child, depth + 1, node.key);
    };
    for (const root of roots) visit(root, 0, null);
    return out;
  }, [roots, members, explorer.expanded, explorer.children, explorer.filters]);

  // Heights of the status and filter rows drawn so far; node rows are all ROW_HEIGHT.
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const measurer = useMemo(
    () =>
      new ResizeObserver((entries) =>
        setMeasured((current) => {
          let next = current;
          for (const entry of entries) {
            const element = entry.target as HTMLElement;
            const key = element.dataset.measure!;
            if (next[key] === element.offsetHeight) continue;
            if (next === current) next = { ...current };
            next[key] = element.offsetHeight;
          }
          return next;
        }),
      ),
    [],
  );
  useEffect(() => () => measurer.disconnect(), [measurer]);
  const measureRow = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      measurer.observe(element);
      return () => measurer.unobserve(element);
    },
    [measurer],
  );

  // offsets[i]: the top of row i; offsets[rows.length]: the height of them all.
  const offsets = useMemo(() => {
    const out = new Float64Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      out[i + 1] = out[i] + (row.type === "node" ? ROW_HEIGHT : (measured[row.key] ?? OTHER_ROW_HEIGHT));
    }
    return out;
  }, [rows, measured]);

  const [view, setView] = useState({ top: 0, height: 0 });
  useLayoutEffect(() => {
    const element = treeRef.current;
    if (!element) return;
    const update = () =>
      setView((current) =>
        current.top === element.scrollTop && current.height === element.clientHeight
          ? current
          : { top: element.scrollTop, height: element.clientHeight },
      );
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, []);
  const first = rows.length === 0 ? 0 : Math.max(0, rowAt(offsets, view.top - TREE_PADDING) - OVERSCAN);
  const last =
    rows.length === 0 ? 0 : Math.min(rows.length, rowAt(offsets, view.top - TREE_PADDING + view.height) + 1 + OVERSCAN);

  // The filter box takes the focus when it is opened, not each time it scrolls back into view.
  const focusFilter = useRef<string | null>(null);

  const nodeRows = rows.filter((r): r is Extract<Row, { type: "node" }> => r.type === "node");
  const selectedIndex = nodeRows.findIndex((r) => r.node.key === explorer.selected);
  const selectedNode = nodeRows[selectedIndex]?.node;

  // New Query (Ctrl+N, toolbar) opens on the selected server and database.
  const setContext = explorer.setContext;
  useEffect(() => {
    setContext(selectedNode ? contextOf(selectedNode.kind) : null);
  }, [selectedNode, setContext]);

  function connectionOf(node: TreeNode) {
    const { kind } = node;
    return kind.type === "server" ? connections.find((c) => c.id === kind.connectionId) : undefined;
  }

  // The row right-clicked last: one menu serves the whole tree, so a folder of
  // thousands of rows mounts no menu per row.
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const menuNode = nodeRows.find((r) => r.node.key === menuKey)?.node;
  const menuConnection = menuNode ? connectionOf(menuNode) : undefined;

  // Set when the keyboard moves the selection, so the row it lands on scrolls into view.
  const reveal = useRef(false);
  useEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    // From the offsets: the row may not be in the page yet.
    const element = treeRef.current;
    const index = rows.findIndex((r) => r.type === "node" && r.node.key === explorer.selected);
    if (!element || index === -1) return;
    const top = TREE_PADDING + offsets[index];
    const bottom = TREE_PADDING + offsets[index + 1];
    if (top - REVEAL_MARGIN < element.scrollTop) element.scrollTop = Math.max(0, top - REVEAL_MARGIN);
    else if (bottom + REVEAL_MARGIN > element.scrollTop + element.clientHeight) {
      element.scrollTop = bottom + REVEAL_MARGIN - element.clientHeight;
    }
    // Only when the selection moves; rows and offsets are this render's.
  }, [explorer.selected]);

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.target !== treeRef.current) return;
    const current = nodeRows[selectedIndex];
    const selectByKeyboard = (key: string) => {
      if (key === explorer.selected) return;
      reveal.current = true;
      explorer.select(key);
    };
    const go = (index: number) => {
      const row = nodeRows[Math.max(0, Math.min(nodeRows.length - 1, index))];
      if (row) selectByKeyboard(row.node.key);
    };
    switch (event.key) {
      case "ArrowDown":
        go(selectedIndex + 1);
        break;
      case "ArrowUp":
        go(selectedIndex <= 0 ? 0 : selectedIndex - 1);
        break;
      case "ArrowRight":
        if (!current) break;
        if (current.node.expandable && !explorer.expanded[current.node.key]) void explorer.expand(current.node);
        else go(selectedIndex + 1);
        break;
      case "ArrowLeft":
        if (!current) break;
        if (explorer.expanded[current.node.key]) explorer.collapse(current.node.key);
        else if (current.parent) selectByKeyboard(current.parent);
        break;
      case "Enter":
        if (current) void explorer.toggle(current.node);
        break;
      case "F5":
        if (current) void explorer.refresh(current.node);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  /** Moves connections into a group (null: out of any) and shows where they went. */
  async function moveToGroup(ids: string[], group: string | null) {
    await useConnections.getState().setGroup(ids, group);
    if (group) void explorer.expand(groupNode(group));
  }

  async function askGroupName(title: string, value: string, confirm: string) {
    return useNamePrompt.getState().ask({
      title,
      description: "Connections in a group sit together in a folder of the Object Explorer.",
      value,
      confirm,
    });
  }

  async function removeConnection(connection: SavedConnection) {
    if (!(await useDialogs.getState().confirmDeleteConnection(displayName(connection)))) return;
    await explorer.disconnect(connection.id);
    try {
      await useConnections.getState().remove(connection.id);
    } catch (error) {
      toast.error(`Could not delete ${displayName(connection)} completely`, { description: errorMessage(error) });
    }
  }

  return (
    <section className="flex h-full flex-col bg-panel">
      <header className="flex h-9 shrink-0 items-center justify-between border-b px-3">
        <h2 className="text-xs font-medium text-muted-foreground">Object Explorer</h2>
        <div className="flex items-center">
        <Tip label={`New query (${newQueryKey})`} wrap>
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="New query"
            disabled={!explorer.context}
            onClick={() => openQueryFromContext()}
          >
            <SquarePen />
          </Button>
        </Tip>
        <Tip label="Import from SSMS">
          <Button variant="ghost" size="icon" className="size-7" aria-label="Import from SSMS" onClick={() => showImport()}>
            <Import />
          </Button>
        </Tip>
        <Tip label="New connection">
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="New connection"
            data-tour="new-connection"
            onClick={() => dialog.show()}
          >
            <Plus />
          </Button>
        </Tip>
        </div>
      </header>

      <ContextMenu>
      <ContextMenuTrigger asChild>
      <div
        ref={treeRef}
        role="tree"
        tabIndex={0}
        onContextMenu={(event) => {
          const key = (event.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key;
          // Outside a row there is nothing to act on: the menu stays shut.
          if (key) setMenuKey(key);
          else event.preventDefault();
        }}
        // F5 here refreshes instead of executing (src/lib/shortcuts.ts).
        data-explorer
        onKeyDown={onKeyDown}
        // The rows out of view are padding, not spacer elements: the scroll
        // fade would blur a spacer as tall as thousands of rows.
        style={{
          paddingTop: TREE_PADDING + offsets[first],
          paddingBottom: TREE_PADDING + offsets[rows.length] - offsets[last],
        }}
        // Keyboard focus outlines the selected row, or the whole tree while nothing is selected.
        className={cn(
          "group/tree min-h-0 flex-1 overflow-auto outline-none select-none",
          !selectedNode && "focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        )}
      >
        {loaded && roots.length === 0 && (
          // The start screen and this header's + and import buttons offer the
          // first connection, so the tree only says why it is empty.
          <p className="p-3 text-muted-foreground">No saved connections yet.</p>
        )}

        {rows.slice(first, last).map((row) => {
          if (row.type === "status") {
            return (
              <div
                key={row.key}
                ref={measureRow}
                data-measure={row.key}
                style={{ paddingLeft: row.depth * INDENT + 26 }}
                className={cn(
                  "flex items-start gap-1.5 py-0.5 pr-2 text-xs",
                  row.tone === "error" ? "text-destructive select-text" : "text-muted-foreground",
                )}
              >
                {row.tone === "loading" && <Loader2 className="mt-0.5 size-3 animate-spin" />}
                <span className="min-w-0 wrap-anywhere">{row.text}</span>
              </div>
            );
          }
          if (row.type === "filter") {
            return (
              <div
                key={row.key}
                ref={measureRow}
                data-measure={row.key}
                style={{ paddingLeft: row.depth * INDENT + 20 }}
                className="flex items-center gap-1 py-0.5 pr-2"
              >
                <Filter className="size-3 shrink-0 text-muted-foreground" />
                <SearchInput
                  autoFocus={focusFilter.current === row.owner}
                  onFocus={() => {
                    if (focusFilter.current === row.owner) focusFilter.current = null;
                  }}
                  value={explorer.filters[row.owner] ?? ""}
                  onValueChange={(value) => explorer.setFilter(row.owner, value)}
                  clearLabel="Clear name filter"
                  aria-label="Filter by name"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      explorer.setFilter(row.owner, null);
                      treeRef.current?.focus();
                    }
                  }}
                  placeholder="Filter by name"
                  wrapperClassName="flex-1"
                  className="h-5 rounded border bg-background/60 px-1.5 text-xs shadow-none focus:border-ring md:text-xs"
                />
                <Tip label="Close filter">
                  <button
                    type="button"
                    aria-label="Close filter"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      explorer.setFilter(row.owner, null);
                      treeRef.current?.focus();
                    }}
                  >
                    <FilterX className="size-3" />
                  </button>
                </Tip>
              </div>
            );
          }

          const { node, depth } = row;
          const connection = node.kind.type === "server" ? connectionOf(node) : undefined;
          const expanded = !!explorer.expanded[node.key];
          const selected = explorer.selected === node.key;
          const info = connection ? explorer.servers[connection.id] : undefined;
          // Only what the row may not show in full: the server's version, or a long detail.
          const tip = info
            ? `${info.serverName} — SQL Server ${info.version}`
            : node.detail
              ? `${node.label} (${node.detail})`
              : undefined;

          const item = (
                <div
                  key={node.key}
                  data-key={node.key}
                  role="treeitem"
                  aria-expanded={node.expandable ? expanded : undefined}
                  aria-selected={selected}
                  style={{ paddingLeft: depth * INDENT + 4 }}
                  // ROW_HEIGHT: the tree places its rows by it.
                  className={cn(
                    "group flex h-7 cursor-pointer items-center gap-1 pr-2 whitespace-nowrap",
                    selected
                      ? "bg-accent text-accent-foreground group-focus-visible/tree:outline-1 group-focus-visible/tree:-outline-offset-1 group-focus-visible/tree:outline-ring"
                      : "hover:bg-accent/50",
                  )}
                  onMouseDown={() => {
                    explorer.select(node.key);
                    // Keep keyboard navigation on the tree after a click.
                    requestAnimationFrame(() => treeRef.current?.focus());
                  }}
                  onDoubleClick={() => {
                    if (node.kind.type === "tool") useWorkbench.getState().open(node.kind.tool, {connectionId: node.kind.connectionId, database: node.kind.database});
                    else if (node.kind.type === "securityObject") {
                      if (node.kind.definition) void useQueries.getState().open(node.kind.connectionId, node.kind.database, {text: node.kind.definition, dirty: true});
                      else useWorkbench.getState().open("security", {connectionId: node.kind.connectionId, database: node.kind.database});
                    } else void explorer.toggle(node);
                  }}
                >
                  <span
                    aria-hidden="true"
                    className={cn("grid size-4 shrink-0 place-items-center", !node.expandable && "invisible")}
                    onClick={() => void explorer.toggle(node)}
                  >
                    <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
                  </span>
                  {connection ? (
                    <span className="grid size-3.5 shrink-0 place-items-center">
                      <span className={cn("size-2 rounded-full", ENVIRONMENTS[connection.environment].dot)} />
                    </span>
                  ) : (
                    <NodeIcon node={node} />
                  )}
                  {/* The tip shows the whole label when there is one; a native title otherwise. */}
                  <span className="min-w-0 truncate" title={tip ? undefined : node.label}>
                    {node.label}
                  </span>
                  {node.detail && (
                    <span className="max-w-1/2 shrink-0 truncate text-muted-foreground">({node.detail})</span>
                  )}
                  {connection && (
                    <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
                      {ENVIRONMENTS[connection.environment].label}
                    </span>
                  )}
                  {isFilterable(node.kind) && expanded && explorer.filters[node.key] === undefined && (
                    <Tip label="Filter">
                      <button
                        tabIndex={-1}
                        aria-label="Filter"
                        className="ml-auto shrink-0 opacity-0 group-hover:opacity-100"
                        onClick={(e) => {
                          e.stopPropagation();
                          focusFilter.current = node.key;
                          explorer.setFilter(node.key, "");
                        }}
                      >
                        <Filter className="size-3 text-muted-foreground" />
                      </button>
                    </Tip>
                  )}
                </div>
          );
          // A server name can be one unbreakable word. Rows with nothing more to say mount no tooltip.
          return tip ? (
            <Tip key={node.key} label={<span className="wrap-anywhere">{tip}</span>}>
              {item}
            </Tip>
          ) : (
            item
          );
        })}
      </div>
      </ContextMenuTrigger>
      {menuNode && (
              /* A long group name truncates instead of widening the menu past the window. */
              <ContextMenuContent className="max-w-80 min-w-48">
                <ManagementItems node={menuNode} />
                <ScriptItems node={menuNode} />
                {contextOf(menuNode.kind) && (
                  <>
                    <ContextMenuItem
                      onSelect={() => {
                        const context = contextOf(menuNode.kind);
                        if (context) void useQueries.getState().open(context.connectionId, context.database);
                      }}
                    >
                      New Query <ContextMenuShortcut>{newQueryKey}</ContextMenuShortcut>
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                  </>
                )}
                {menuNode.kind.type === "group" && (
                  <GroupItems
                    name={menuNode.kind.name}
                    onNewConnection={(group) => dialog.show(null, { group })}
                    onRename={async (name) => {
                      const renamed = await askGroupName(`Rename ${name}`, name, "Rename");
                      if (renamed && renamed !== name) {
                        await useConnections.getState().updateGroup(name, renamed);
                        void explorer.expand(groupNode(renamed));
                      }
                    }}
                    onUngroup={(name) => void useConnections.getState().updateGroup(name, null)}
                  />
                )}
                {menuNode.expandable && menuNode.kind.type !== "group" && (
                  <ContextMenuItem onSelect={() => void explorer.refresh(menuNode)}>
                    Refresh <ContextMenuShortcut>F5</ContextMenuShortcut>
                  </ContextMenuItem>
                )}
                {isFilterable(menuNode.kind) && (
                  <ContextMenuItem
                    onSelect={() => {
                      void explorer.expand(menuNode);
                      focusFilter.current = menuNode.key;
                      explorer.setFilter(menuNode.key, explorer.filters[menuNode.key] ?? "");
                    }}
                  >
                    Filter…
                  </ContextMenuItem>
                )}
                {menuConnection && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => dialog.show(menuConnection)}>
                      Edit connection…
                    </ContextMenuItem>
                    <ContextMenuSub>
                      <ContextMenuSubTrigger>Move to group</ContextMenuSubTrigger>
                      <ContextMenuSubContent className="max-h-80 max-w-80 min-w-48 overflow-y-auto">
                        {groupNames(connections, groups)
                          .filter((name) => name !== menuConnection.group)
                          .map((name) => (
                            <ContextMenuItem key={name} onSelect={() => void moveToGroup([menuConnection.id], name)}>
                              <MenuLabel>{name}</MenuLabel>
                            </ContextMenuItem>
                          ))}
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          onSelect={async () => {
                            const name = await askGroupName("New group", "", "Create and move");
                            if (name) await moveToGroup([menuConnection.id], name);
                          }}
                        >
                          New group…
                        </ContextMenuItem>
                        {menuConnection.group && (
                          <ContextMenuItem onSelect={() => void moveToGroup([menuConnection.id], null)}>
                            <MenuLabel>{`Remove from ${menuConnection.group}`}</MenuLabel>
                          </ContextMenuItem>
                        )}
                      </ContextMenuSubContent>
                    </ContextMenuSub>
                    <ContextMenuItem disabled={!explorer.servers[menuConnection.id]} onSelect={() => void explorer.disconnect(menuConnection.id)}>
                      Disconnect
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem variant="destructive" onSelect={() => void removeConnection(menuConnection)}>
                      Delete connection
                    </ContextMenuItem>
                  </>
                )}
              </ContextMenuContent>
      )}
      </ContextMenu>

      <ConnectDialog
        open={dialog.open}
        editing={dialog.editing}
        preset={dialog.preset}
        onOpenChange={dialog.setOpen}
        onSaved={(saved) => {
          const node: TreeNode = {
            key: serverKey(saved.id),
            label: displayName(saved),
            kind: { type: "server", connectionId: saved.id },
            expandable: true,
          };
          // Settings may have changed: start over from a fresh connection.
          if (saved.group) void explorer.expand(groupNode(saved.group));
          void explorer.disconnect(saved.id).then(() => {
            explorer.select(node.key);
            if (!dialog.editing) void explorer.expand(node);
          });
        }}
      />
      <footer className="flex h-9 shrink-0 items-center border-t px-1.5">
        <Tip label={`Settings (${settingsKey})`}>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
            data-tour="settings"
            onClick={() => useSettingsDialog.getState().show()}
          >
            <Settings2 /> Settings
          </Button>
        </Tip>
      </footer>
    </section>
  );
}

function groupNode(name: string): TreeNode {
  return { key: groupKey(name), label: name, kind: { type: "group", name }, expandable: true };
}

/** A menu item's text that may hold a long name: it ends in an ellipsis, whole in its title. */
function MenuLabel({ children }: { children: string }) {
  return (
    <span className="min-w-0 truncate" title={children}>
      {children}
    </span>
  );
}

/** A connection group's menu: a connection in it, a new name, or none. */
function GroupItems({
  name,
  onNewConnection,
  onRename,
  onUngroup,
}: {
  name: string;
  onNewConnection: (group: string) => void;
  onRename: (name: string) => Promise<void>;
  onUngroup: (name: string) => void;
}) {
  return (
    <>
      <ContextMenuItem onSelect={() => onNewConnection(name)}>
        <MenuLabel>{`New connection in ${name}…`}</MenuLabel>
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => void onRename(name)}>Rename group…</ContextMenuItem>
      <ContextMenuItem onSelect={() => onUngroup(name)}>Ungroup</ContextMenuItem>
    </>
  );
}

/** Opens a script for an Object in a new Query Tab on its database. */
function ManagementItems({node}: {node: TreeNode}) {
  const kind = node.kind, context = contextOf(kind);
  if (!context) return null;
  const open = (tool: Parameters<ReturnType<typeof useWorkbench.getState>["open"]>[0]) => () => useWorkbench.getState().open(tool, context, {objectId: "objectId" in kind ? kind.objectId ?? undefined : undefined, schema: node.objectSchema, name: node.objectName});
  if (kind.type === "tool") return <><ContextMenuItem onSelect={open(kind.tool)}>Open</ContextMenuItem><ContextMenuSeparator /></>;
  if (kind.type === "server") return <><ContextMenuItem onSelect={open("properties")}>Database administration…</ContextMenuItem><ContextMenuItem onSelect={open("security")}>Server security…</ContextMenuItem><ContextMenuSeparator /></>;
  if (kind.type === "securityFolder" || kind.type === "securityList" || kind.type === "securityObject") return <><ContextMenuItem onSelect={open("security")}>Manage security…</ContextMenuItem>{kind.type === "securityObject" && kind.definition && <ContextMenuItem onSelect={() => void useQueries.getState().open(context.connectionId, context.database, {text: kind.definition, dirty: true})}>Open trigger definition</ContextMenuItem>}<ContextMenuSeparator /></>;
  if (kind.type === "database") return <><ContextMenuItem onSelect={open("properties")}>Properties…</ContextMenuItem><ContextMenuItem onSelect={open("table")}>New table…</ContextMenuItem><ContextMenuItem onSelect={open("view")}>New view…</ContextMenuItem><ContextMenuItem onSelect={open("security")}>Security…</ContextMenuItem><ContextMenuSeparator /></>;
  if (kind.type === "object") return <><ContextMenuItem onSelect={open(kind.folder === "tables" ? "table" : kind.folder === "views" ? "view" : "properties")}>{kind.folder === "tables" || kind.folder === "views" ? "Design…" : "Properties…"}</ContextMenuItem>{kind.folder === "tables" && <ContextMenuItem onSelect={open("diagram")}>Relationships…</ContextMenuItem>}<ContextMenuSeparator /></>;
  if (kind.type === "objectFolder") {
    const template = BUILTIN_TEMPLATES.find(t => t.id === ({storedProcedures: "procedure", functions: "function", databaseTriggers: "database-trigger"} as Record<string, string>)[kind.folder]);
    const item = kind.folder === "tables" || kind.folder === "views" ? <ContextMenuItem onSelect={open(kind.folder === "tables" ? "table" : "view")}>New {kind.folder === "tables" ? "table" : "view"}…</ContextMenuItem> : template ? <ContextMenuItem onSelect={() => void useQueries.getState().open(context.connectionId, context.database, {text: template.body.replace(/\$\{\d+:([^}]*)\}/g, "$1"), dirty: true})}>New object script…</ContextMenuItem> : null;
    return item && <>{item}<ContextMenuSeparator /></>;
  }
  return null;
}

async function openScript(kind: ScriptKind, connectionId: string, database: string, objectId: number) {
  try {
    const text = await api.script(connectionId, database, objectId, kind);
    await useQueries.getState().open(connectionId, database, { text, execute: kind === "selectTop" });
  } catch (error) {
    toast.error("Could not script the object", { description: errorMessage(error) });
  }
}

/** Scripting actions for tables, views and Modules, as in SSMS. */
function ScriptItems({ node }: { node: TreeNode }) {
  const { kind } = node;
  if (!(kind.type === "object" || (kind.type === "leaf" && kind.folder === "triggers")) || kind.objectId === null) {
    return null;
  }
  const { connectionId, database, objectId } = kind;
  const folder = kind.type === "object" ? kind.folder : "triggers";
  const run = (script: ScriptKind) => () => void openScript(script, connectionId, database, objectId);
  const hasRows = folder === "tables" || folder === "views";
  const isModule = folder !== "tables";
  return (
    <>
      {hasRows && <ContextMenuItem onSelect={run("selectTop")}>Select Top 1000 Rows</ContextMenuItem>}
      {isModule && <ContextMenuItem onSelect={run("alter")}>Modify</ContextMenuItem>}
      <ContextMenuItem onSelect={run(isModule ? "create" : "createTable")}>Script as CREATE</ContextMenuItem>
      {isModule && <ContextMenuItem onSelect={run("alter")}>Script as ALTER</ContextMenuItem>}
      <ContextMenuSeparator />
    </>
  );
}

function NodeIcon({ node }: { node: TreeNode }) {
  const className = "size-3.5 shrink-0 text-muted-foreground";
  switch (node.kind.type) {
    case "server":
      return <Server className={className} />;
    case "database":
      return <Database className={className} />;
    case "object":
      switch (node.kind.folder) {
        case "tables":
          return <Table2 className={className} />;
        case "views":
          return <Eye className={className} />;
        case "storedProcedures":
          return <ScrollText className={className} />;
        case "functions":
          return <FunctionSquare className={className} />;
      }
      break;
    case "leaf":
      switch (node.kind.folder) {
        case "columns":
          return <Columns3 className={className} />;
        case "keys":
          return <KeyRound className={className} />;
        case "indexes":
          return <ListTree className={className} />;
        case "triggers":
          return <Zap className={className} />;
      }
      break;
  }
  return <Folder className={className} />;
}
