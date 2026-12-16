import { useEffect, useState, useRef, type CSSProperties } from "react";
import { save, open } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "@/lib/api";
import {
  management,
  records,
  qualifiedName as q,
  quoteName as n,
  sqlLiteral as l,
  type Context,
} from "@/lib/management-api";
import {
  foreignKeyScript,
  tableScript,
  type ColumnDefinition,
  type TableDefinition,
} from "@/lib/sql-management";
import type { ToolTab } from "@/stores/workbench";
import {useQueries} from "@/stores/queries";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Check,
  Choice,
  codeClass,
  DataGrid,
  Dropdown,
  inputClass,
  Notice,
  Operation,
  plural,
  ReadTable,
  Text,
  textareaClass,
  useRead,
} from "./shared";

// One grid per row rather than a table, so content-visibility can skip the
// rows out of view (it cannot skip table rows); fixed tracks keep them aligned.
const COLUMN_GRID = {
  create:
    "grid grid-cols-[minmax(10rem,1fr)_9.5rem_3.5rem_4.5rem_calc(2*var(--seed)_+_0.75rem)_minmax(10rem,1fr)_minmax(10rem,1fr)_3rem_6rem] items-center",
  edit: "grid grid-cols-[minmax(10rem,1fr)_9.5rem_3.5rem_4.5rem_calc(2*var(--seed)_+_0.75rem)_minmax(10rem,1fr)_minmax(10rem,1fr)_6rem] items-center",
};

// Table names cut to the diagram's box by the font's own widths, so wide
// (CJK) characters do not run past it. Cached: a drag renders every box.
const fitted = new Map<string, string>();
let measure: CanvasRenderingContext2D | null | undefined;
function fit(text: string, width: number, font: string) {
  const family = getComputedStyle(document.body).fontFamily;
  const key = `${font} ${family}\u0000${width}\u0000${text}`;
  const cached = fitted.get(key);
  if (cached !== undefined) return cached;
  measure ??= document.createElement("canvas").getContext("2d");
  const chars = Array.from(text);
  let result = text;
  if (!measure) {
    if (chars.length > 28) result = `${chars.slice(0, 27).join("")}…`;
  } else {
    measure.font = `${font} ${family}`;
    if (measure.measureText(text).width > width) {
      let low = 0,
        high = chars.length;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (measure.measureText(`${chars.slice(0, mid).join("")}…`).width <= width) low = mid;
        else high = mid - 1;
      }
      result = `${chars.slice(0, low).join("")}…`;
    }
  }
  fitted.set(key, result);
  return result;
}

const emptyColumn = (): ColumnDefinition => ({
  name: "",
  type: "nvarchar(100)",
  nullable: true,
  identity: false,
  seed: "1",
  increment: "1",
  computed: "",
  defaultValue: "",
});
function buildType(row: Record<string, string | null>) {
  const type = row.type ?? "int",
    length = Number(row.max_length);
  if (
    ["nvarchar", "nchar", "varchar", "char", "binary", "varbinary"].includes(
      type,
    )
  )
    return `${type}(${length === -1 ? "max" : type.startsWith("n") ? length / 2 : length})`;
  if (["decimal", "numeric"].includes(type))
    return `${type}(${row.precision},${row.scale})`;
  if (["datetime2", "datetimeoffset", "time"].includes(type))
    return `${type}(${row.scale})`;
  return type;
}

export function TableDesigner({ tab }: { tab: ToolTab }) {
  const [model, setModel] = useState<TableDefinition>({
    schema: tab.schema ?? "dbo",
    name: tab.name ?? "",
    columns: [emptyColumn()],
    primaryKey: [],
  });
  const [original, setOriginal] = useState<TableDefinition | undefined>(),
    [error, setError] = useState<string | null>(null),
    [loaded, setLoaded] = useState(!tab.objectId);
  const [constraint, setConstraint] = useState("INDEX"),
    [constraintName, setConstraintName] = useState(""),
    [constraintColumns, setConstraintColumns] = useState(""),
    [expression, setExpression] = useState("");
  useEffect(() => {
    if (!tab.objectId) return;
    let disposed = false;
    void management.read(tab, { kind: "columns", objectId: tab.objectId }).then(
      (result) => {
        if (disposed) return;
        const value: TableDefinition = {
          schema: tab.schema ?? "dbo",
          name: tab.name ?? "",
          primaryKey: [],
          columns: records(result).map((row) => ({
            name: row.name ?? "",
            originalName: row.name ?? "",
            type: buildType(row),
            nullable: row.is_nullable === "1",
            identity: row.is_identity === "1",
            seed: row.identity_seed ?? "1",
            increment: row.identity_increment ?? "1",
            computed: row.computed_expression ?? "",
            defaultValue: row.default_expression ?? "",
            defaultName: row.default_name ?? undefined,
            collation: row.collation_name ?? undefined,
          })),
        };
        setModel(value);
        setOriginal(structuredClone(value));
        setLoaded(true);
      },
      (e) => !disposed && setError(errorMessage(e)),
    );
    return () => {
      disposed = true;
    };
  }, [tab.objectId, tab.connectionId, tab.database, tab.schema, tab.name]);
  const seedDigits = Math.min(
    40,
    Math.max(5, ...model.columns.map((c) => Math.max(c.seed.length, c.increment.length))),
  );
  function change(index: number, patch: Partial<ColumnDefinition>) {
    setModel((value) => {
      const previous = value.columns[index];
      const columns = value.columns.map((c, i) =>
        i === index ? { ...c, ...patch } : c,
      );
      let primaryKey = value.primaryKey;
      if (!original && previous && patch.name !== undefined && patch.name !== previous.name && previous.name && primaryKey.includes(previous.name)) {
        const stillExists = columns.some((c) => c.name === previous.name);
        if (!stillExists) {
          primaryKey = patch.name
            ? [...new Set(primaryKey.map((name) => (name === previous.name ? patch.name! : name)))]
            : primaryKey.filter((name) => name !== previous.name);
        }
      }
      return { ...value, columns, primaryKey };
    });
  }
  let script = "",
    validation = "";
  try {
    if (model.name && model.columns.every((c) => c.name))
      script = tableScript(model, original);
  } catch (e) {
    validation = errorMessage(e);
  }
  const parsedConstraintColumns = constraintColumns
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  let constraintScript = "";
  if (
    model.name &&
    constraintName &&
    (constraint === "DROP" ||
      (constraint === "CHECK"
        ? !!expression.trim()
        : parsedConstraintColumns.length > 0))
  ) {
    const columns = parsedConstraintColumns.map((c) => n(c)).join(", ");
    constraintScript =
      constraint === "INDEX"
        ? `CREATE INDEX ${n(constraintName)} ON ${q(model.schema, model.name)} (${columns});`
        : constraint === "DROP"
          ? `IF EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(${l(q(model.schema, model.name))}) AND name=${l(constraintName)} AND is_primary_key=0 AND is_unique_constraint=0)\n  DROP INDEX ${n(constraintName)} ON ${q(model.schema, model.name)};\nELSE\n  ALTER TABLE ${q(model.schema, model.name)} DROP CONSTRAINT ${n(constraintName)};`
          : `ALTER TABLE ${q(model.schema, model.name)} ADD CONSTRAINT ${n(constraintName)} ${constraint}${constraint === "CHECK" ? ` (${expression})` : ` (${columns})`};`;
  }
  return (
    <div className="flex flex-col gap-3 overflow-auto">
      <div className="flex flex-wrap gap-3">
        <Text
          label="Schema"
          value={model.schema}
          onChange={(schema) => setModel((m) => ({ ...m, schema }))}
        />
        <Text
          label="Table"
          value={model.name}
          onChange={(name) => setModel((m) => ({ ...m, name }))}
        />
      </div>
      {error && <Notice error>{error}</Notice>}
      {!loaded && !error && <Notice>Loading table metadata…</Notice>}
      {loaded && (
        <>
          <div
            role="table"
            aria-label="Columns"
            // Never squeezed by the form below; past half the window it scrolls by itself.
            className="max-h-[max(24rem,50vh)] shrink-0 overflow-auto rounded-md border text-sm"
            // Wide enough for the longest seed or increment, 9223372036854775807 included.
            style={{ "--seed": `calc(${seedDigits + 1}ch + 1.625rem)` } as CSSProperties}
          >
            {/* Never narrower than the tracks' minimums: the box scrolls sideways instead. */}
            <div className="min-w-min">
              <div role="rowgroup">
                <div role="row" className={cn(COLUMN_GRID[original ? "edit" : "create"], "bg-panel")}>
                  {[
                    "Column",
                    "SQL type",
                    "Null",
                    "Identity",
                    "Seed / increment",
                    "Computed expression",
                    "Default expression",
                    ...(!original ? ["PK"] : []),
                    "",
                  ].map((name) => (
                    <div
                      key={name}
                      role="columnheader"
                      className={cn("flex h-8 items-center px-2 text-xs font-medium whitespace-nowrap text-muted-foreground", ["Null", "Identity", "PK"].includes(name) && "justify-center")}
                    >
                      {name}
                    </div>
                  ))}
                </div>
              </div>
              <div role="rowgroup">
                {model.columns.map((c, i) => (
                  // Off-screen rows skip layout: a 1,024-column table is some 9,000 controls.
                  <div
                    key={i}
                    role="row"
                    className={cn(COLUMN_GRID[original ? "edit" : "create"], "border-t [contain-intrinsic-size:auto_44px] [content-visibility:auto]")}
                  >
                    <div role="cell" className="p-1">
                      <input
                        aria-label={`Column ${i + 1} name`}
                        className={inputClass}
                        value={c.name}
                        onChange={(e) => change(i, { name: e.target.value })}
                      />
                    </div>
                    <div role="cell" className="p-1">
                      <input
                        aria-label={`Column ${i + 1} type`}
                        className={inputClass}
                        value={c.type}
                        onChange={(e) => change(i, { type: e.target.value })}
                      />
                    </div>
                    <div role="cell" className="flex justify-center px-2">
                      <Check
                        aria-label={`Column ${i + 1} nullable`}
                        checked={c.nullable && !model.primaryKey.includes(c.name)}
                        disabled={model.primaryKey.includes(c.name)}
                        onChange={(nullable) => change(i, { nullable })}
                      />
                    </div>
                    <div role="cell" className="flex justify-center px-2">
                      <Check
                        aria-label={`Column ${i + 1} identity`}
                        checked={c.identity}
                        onChange={(identity) => change(i, { identity })}
                      />
                    </div>
                    <div role="cell" className="flex gap-1 p-1">
                      <input
                        aria-label="Identity seed"
                        className={cn(inputClass, "w-(--seed) tabular-nums")}
                        value={c.seed}
                        onChange={(e) => change(i, { seed: e.target.value })}
                      />
                      <input
                        aria-label="Identity increment"
                        className={cn(inputClass, "w-(--seed) tabular-nums")}
                        value={c.increment}
                        onChange={(e) =>
                          change(i, { increment: e.target.value })
                        }
                      />
                    </div>
                    <div role="cell" className="p-1">
                      <input
                        aria-label={`Column ${i + 1} computed expression`}
                        className={inputClass}
                        value={c.computed}
                        onChange={(e) =>
                          change(i, { computed: e.target.value })
                        }
                      />
                    </div>
                    <div role="cell" className="p-1">
                      <input
                        aria-label={`Column ${i + 1} default`}
                        className={inputClass}
                        value={c.defaultValue}
                        onChange={(e) =>
                          change(i, { defaultValue: e.target.value })
                        }
                      />
                    </div>
                    {!original && (
                      <div role="cell" className="flex justify-center px-2">
                        <Check
                          aria-label={`Column ${i + 1} primary key`}
                          checked={
                            model.primaryKey.includes(c.name) && !!c.name
                          }
                          disabled={!c.name}
                          onChange={(checked) =>
                            setModel((m) => ({
                              ...m,
                              primaryKey: checked
                                ? [...m.primaryKey, c.name]
                                : m.primaryKey.filter(
                                    (name) => name !== c.name,
                                  ),
                            }))
                          }
                        />
                      </div>
                    )}
                    <div role="cell" className="p-1">
                      <Button
                        variant="ghost"
                        onClick={() =>
                          setModel((m) => {
                            const removed = m.columns[i];
                            const columns = m.columns.filter((_, index) => index !== i);
                            const primaryKey =
                              !original && removed?.name && !columns.some((col) => col.name === removed.name)
                                ? m.primaryKey.filter((name) => name !== removed.name)
                                : m.primaryKey;
                            return { ...m, columns, primaryKey };
                          })
                        }
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <Button
            variant="outline"
            className="self-start"
            onClick={() =>
              setModel((m) => ({
                ...m,
                columns: [...m.columns, emptyColumn()],
              }))
            }
          >
            Add column
          </Button>
          {validation && <Notice error>{validation}</Notice>}
          <Operation
            context={tab}
            script={script}
            label={original ? "Preview table changes" : "Preview CREATE TABLE"}
          />
          {original && (
            <Notice>
              Only edited columns are changed. Existing keys, indexes,
              permissions and storage settings are preserved. Use the
              constraints controls for keys and indexes.
            </Notice>
          )}
          <h2 className="mt-2 border-b pb-2 text-sm font-medium">
            Constraints and indexes
          </h2>
          <div className="flex flex-wrap items-end gap-3">
            <Choice
              label="Operation"
              value={constraint}
              onChange={setConstraint}
              options={["INDEX", "PRIMARY KEY", "UNIQUE", "CHECK", "DROP"]}
            />
            <Text
              label="Constraint / index name"
              value={constraintName}
              onChange={setConstraintName}
            />
            {constraint !== "CHECK" && constraint !== "DROP" && (
              <Text
                label="Columns in key order, comma separated"
                value={constraintColumns}
                onChange={setConstraintColumns}
              />
            )}
            {constraint === "CHECK" && (
              <Text
                label="Check expression"
                value={expression}
                onChange={setExpression}
              />
            )}
            <Operation
              context={tab}
              script={constraintScript}
              label="Preview constraint"
            />
          </div>
          {tab.objectId && (
            <ReadTable
              context={tab}
              resource={{ kind: "columns", objectId: tab.objectId }}
            />
          )}
        </>
      )}
    </div>
  );
}

export function ViewDesigner({ tab }: { tab: ToolTab }) {
  const [protectedView,setProtectedView]=useState(false),[indexedView,setIndexedView]=useState(false),[settingsPrefix,setSettingsPrefix]=useState("");
  const [schema, setSchema] = useState(tab.schema ?? "dbo"),
    [name, setName] = useState(tab.name ?? ""),
    [source, setSource] = useState(""),
    [selected, setSelected] = useState<string[]>([]),
    [definition, setDefinition] = useState(""),
    [sqlMode, setSqlMode] = useState(!!tab.objectId),
    [error, setError] = useState<string | null>(null);
  const [whereColumn, setWhereColumn] = useState(""),
    [operator, setOperator] = useState("="),
    [value, setValue] = useState(""),
    [group, setGroup] = useState(false),
    [joinSource, setJoinSource] = useState(""),
    [joinLeft, setJoinLeft] = useState(""),
    [joinRight, setJoinRight] = useState(""),
    [joinKind, setJoinKind] = useState("INNER");
  const objects = useRead(tab, { kind: "objects" });
  const choices = objects.data
    ? records(objects.data).filter(
        (r) => r.type_desc === "USER_TABLE" || r.type_desc === "VIEW",
      )
    : [];
  const columns = useRead(
    tab,
    source ? { kind: "columns", objectId: Number(source) } : null,
  );
  const joined = useRead(
    tab,
    joinSource ? { kind: "columns", objectId: Number(joinSource) } : null,
  );
  useEffect(() => {
    if (!tab.objectId) return;
    let disposed = false;
    void Promise.all([api.script(tab.connectionId,tab.database??"master",tab.objectId,"alter"),management.read(tab,{kind:"objectProperties",objectId:tab.objectId})])
      .then(
        ([sql,metadata]) => {
          if (!disposed) {setDefinition(sql);setSqlMode(true);const object=records(metadata)[0];setIndexedView(Number(object?.index_count??"0")>0);setProtectedView(object?.is_schema_bound==="1" || /\bWITH\b/i.test(sql));setSettingsPrefix(sql.match(/^SET ANSI_NULLS [A-Z]+;\s*GO\s*SET QUOTED_IDENTIFIER [A-Z]+;\s*GO\s*/i)?.[0]??"");}
        },
        (e) => !disposed && setError(errorMessage(e)),
      );
    return () => {
      disposed = true;
    };
  }, [tab.objectId, tab.connectionId, tab.database]);
  const table = choices.find((r) => r.object_id === source),
    other = choices.find((r) => r.object_id === joinSource);
  let script = "";
  if (sqlMode && !indexedView) script = definition;
  else if (!protectedView && !indexedView && name && table && selected.length) {
    script = `${settingsPrefix}${tab.objectId ? "ALTER" : "CREATE"} VIEW ${q(schema, name)} AS\nSELECT ${selected.map((c) => "s." + n(c)).join(", ")}\nFROM ${q(table.schema ?? "dbo", table.name ?? "")} AS s`;
    if (other && joinLeft && joinRight)
      script += `\n${joinKind} JOIN ${q(other.schema ?? "dbo", other.name ?? "")} AS j ON s.${n(joinLeft)}=j.${n(joinRight)}`;
    if (whereColumn)
      script += `\nWHERE s.${n(whereColumn)} ${operator} ${operator.includes("NULL") ? "" : l(value)}`;
    if (group)
      script += `\nGROUP BY ${selected.map((c) => "s." + n(c)).join(", ")}`;
    script += ";";
  }
  function objectOptions(none: string): [string, string][] {
    return [
      ["", none],
      ...choices.map((r): [string, string] => [r.object_id ?? "", `${r.schema}.${r.name}`]),
    ];
  }
  function columnOptions(none: string, data: typeof columns.data): [string, string][] {
    return [
      ["", none],
      ...(data ? records(data).map((r): [string, string] => [r.name ?? "", r.name ?? ""]) : []),
    ];
  }
  return (
    <div className="flex flex-col gap-3 overflow-auto">
      <div className="flex flex-wrap gap-3">
        {tab.objectId ? <p className="text-sm">{schema}.{name}</p> : <><Text label="Schema" value={schema} onChange={setSchema} /><Text label="View name" value={name} onChange={setName} /></>}
        <Choice
          label="Editing mode"
          value={sqlMode ? "sql" : "visual"}
          onChange={(mode) => setSqlMode(mode === "sql")}
          options={protectedView || indexedView ? [["sql","SQL definition"]] : [
            ["sql", "SQL definition"],
            [
              "visual",
              tab.objectId
                ? "Graphical replacement (review before applying)"
                : "Graphical designer",
            ],
          ]}
        />
      </div>
      {error && <Notice error>{error}</Notice>}
      {indexedView && <Notice>Changing this indexed view requires an explicit migration that preserves its indexes. The designer will not apply an ALTER automatically.<Button variant="outline" onClick={()=>void useQueries.getState().open(tab.connectionId,tab.database,{text:definition,dirty:true})}>Open definition in query</Button></Notice>}
      {protectedView && !indexedView && <Notice>The original view options are retained in SQL. Graphical replacement is unavailable for this definition.</Notice>}
      {sqlMode ? (
        <textarea
          aria-label="View SQL definition"
          className={cn(textareaClass, "min-h-72")}
          value={definition}
          onChange={(e) => setDefinition(e.target.value)}
        />
      ) : (
        <>
          <Choice
            label="Source object"
            className="max-w-md"
            value={source}
            onChange={(value) => {
              setSource(value);
              setSelected([]);
              setJoinLeft("");
              setWhereColumn("");
            }}
            options={objectOptions("Select source")}
          />
          <div className="flex flex-wrap gap-3">
            {columns.data &&
              records(columns.data).map((r) => (
                <Check
                  key={r.name}
                  label={r.name}
                  checked={selected.includes(r.name ?? "")}
                  onChange={(checked) =>
                  setSelected((s) =>
                  checked
                  ? [...s, r.name ?? ""]
                  : s.filter((c) => c !== r.name),
                  )
                  }
                  />
                  ))}
                  </div>
                  <div className="grid grid-cols-4 gap-3">
                  <Choice
                  label="Join object"
                  value={joinSource}
                  onChange={(value) => {
                    setJoinSource(value);
                    setJoinRight("");
                  }}
                  options={objectOptions("No join")}
                  />
                  <Choice
                  label="Join type"
                  value={joinKind}
                  onChange={setJoinKind}
                  options={["INNER", "LEFT", "RIGHT", "FULL"]}
                  />
                  <Choice
                  label="Source key"
                  value={joinLeft}
                  onChange={setJoinLeft}
                  options={columnOptions("Select column", columns.data)}
                  />
                  <Choice
                  label="Joined key"
                  value={joinRight}
                  onChange={setJoinRight}
                  options={columnOptions("Select column", joined.data)}
                  />
                  </div>
                  <div className="flex flex-wrap gap-3">
                  <Choice
                  label="Filter column"
                  value={whereColumn}
                  onChange={setWhereColumn}
                  options={columnOptions("No filter", columns.data)}
                  />
                  <Choice
                  label="Comparison"
                  value={operator}
                  onChange={setOperator}
                  options={[
                  "=",
                  "<>",
                  ">",
                  "<",
                  ">=",
                  "<=",
                  "LIKE",
                  "IS NULL",
                  "IS NOT NULL",
                  ]}
                  />
                  <Text
                  label="Filter value (literal)"
                  value={value}
                  onChange={setValue}
                  />
                  <Check
                  label="Group selected columns"
                  checked={group}
                  onChange={setGroup}
                />
          </div>
        </>
      )}
      {script && !sqlMode && (
        <pre className={cn(codeClass, "max-h-60")}>
          {script}
        </pre>
      )}
      <Operation context={tab} script={script} label="Preview view changes" />
    </div>
  );
}

type Position = { x: number; y: number };
export function RelationshipDiagram({ context }: { context: Context }) {
  const objects = useRead(context, { kind: "objects" }),
    relations = useRead(context, { kind: "relations" });
  const [positions, setPositions] = useState<Record<string, Position>>(() => {
      try {
        return JSON.parse(
          localStorage.getItem(
            `quervio.diagram.${context.connectionId}.${context.database}`,
          ) ?? "{}",
        );
      } catch {
        return {};
      }
    }),
    [zoom, setZoom] = useState(1),
    [error, setError] = useState<string | null>(null);
  const drag = useRef<{ id: string; offsetX: number; offsetY: number } | null>(
    null,
  );
  const [parent, setParent] = useState(""),
    [referenced, setReferenced] = useState(""),
    [keyName, setKeyName] = useState(""),
    [left, setLeft] = useState(""),
    [right, setRight] = useState(""),
    [onDelete, setOnDelete] = useState("NO ACTION"),
    [onUpdate, setOnUpdate] = useState("NO ACTION"),
    [replace, setReplace] = useState(false);
  const tables = objects.data
    ? records(objects.data).filter((o) => o.type_desc === "USER_TABLE")
    : [];
  const links = relations.data ? records(relations.data) : [];
  function position(id: string, i: number) {
    return (
      positions[id] ?? {
        // 110px between boxes leaves room for the key name on its line.
        x: (i % 4) * 320 + 20,
        y: Math.floor(i / 4) * 120 + 20,
      }
    );
  }
  useEffect(() => {
    localStorage.setItem(
      `quervio.diagram.${context.connectionId}.${context.database}`,
      JSON.stringify(positions),
    );
  }, [positions, context.connectionId, context.database]);
  const p = tables.find((t) => t.object_id === parent),
    r = tables.find((t) => t.object_id === referenced);
  let script = "",
    validation = "";
  try {
    if (p && r && keyName && left && right)
      script = foreignKeyScript({
        schema: p.schema ?? "dbo",
        table: p.name ?? "",
        name: keyName,
        columns: left.split(",").map((s) => s.trim()),
        referencedSchema: r.schema ?? "dbo",
        referencedTable: r.name ?? "",
        referencedColumns: right.split(",").map((s) => s.trim()),
        onDelete,
        onUpdate,
        replace,
      });
  } catch (e) {
    validation = errorMessage(e);
  }
  function selectRelation(row: Record<string, string | null>) {
    setParent(
      tables.find(
        (t) => t.schema === row.parent_schema && t.name === row.parent_table,
      )?.object_id ?? "",
    );
    setReferenced(
      tables.find(
        (t) =>
          t.schema === row.referenced_schema && t.name === row.referenced_table,
      )?.object_id ?? "",
    );
    setKeyName(row.name ?? "");
    const group = links.filter(
      (l) =>
        l.name === row.name &&
        l.parent_schema === row.parent_schema &&
        l.parent_table === row.parent_table,
    );
    setLeft(group.map((l) => l.parent_column).join(","));
    setRight(group.map((l) => l.referenced_column).join(","));
    setOnDelete(
      (row.delete_referential_action_desc ?? "NO_ACTION").replace(/_/g, " "),
    );
    setOnUpdate(
      (row.update_referential_action_desc ?? "NO_ACTION").replace(/_/g, " "),
    );
    setReplace(true);
  }
  async function file(importing: boolean) {
    try {
      if (importing) {
        const path = await open({
          multiple: false,
          filters: [{ name: "Diagram layout", extensions: ["json"] }],
        });
        if (path) {
          const value = JSON.parse(await api.fileRead(path));
          if (
            typeof value !== "object" ||
            Object.values(value).some(
              (v) =>
                typeof v !== "object" ||
                v === null ||
                !Number.isFinite((v as Position).x) ||
                !Number.isFinite((v as Position).y),
            )
          )
            throw new Error("Invalid diagram positions.");
          setPositions(value);
        }
      } else {
        const path = await save({ defaultPath: "relationships.json" });
        if (path) await api.fileWrite(path, JSON.stringify(positions, null, 2));
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto">
      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          onClick={() => {
            objects.refresh();
            relations.refresh();
          }}
        >
          Refresh
        </Button>
        <Button variant="outline" onClick={() => void file(false)}>
          Export layout
        </Button>
        <Button variant="outline" onClick={() => void file(true)}>
          Import layout
        </Button>
        <Dropdown
          aria-label="Diagram zoom"
          className="ml-auto w-28"
          value={String(zoom)}
          onChange={(value) => setZoom(Number(value))}
          options={[0.5, 0.75, 1, 1.25, 1.5].map(
            (level): [string, string] => [String(level), `${level * 100}%`],
          )}
        />
      </div>
      {(objects.error || relations.error || error) && (
        <Notice error>{objects.error ?? relations.error ?? error}</Notice>
      )}
      <div className="h-96 shrink-0 overflow-auto rounded-md border">
        <svg
          width={
            Math.max(
              1050,
              ...tables.map((t, i) => position(t.object_id!, i).x + 240),
            ) * zoom
          }
          height={
            Math.max(
              370,
              ...tables.map((t, i) => position(t.object_id!, i).y + 100),
            ) * zoom
          }
          style={{ touchAction: "none" }}
          onPointerMove={(e) => {
            const current = drag.current;
            if (!current) return;
            const rect = e.currentTarget.getBoundingClientRect();
            setPositions((s) => ({
              ...s,
              [current.id]: {
                x: Math.max(
                  0,
                  (e.clientX - rect.left) / zoom - current.offsetX,
                ),
                y: Math.max(0, (e.clientY - rect.top) / zoom - current.offsetY),
              },
            }));
          }}
          onPointerUp={() => {
            drag.current = null;
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
        >
          <g transform={`scale(${zoom})`}>
            {links
              .filter(
                (link, i) =>
                  links.findIndex(
                    (l) =>
                      l.name === link.name &&
                      l.parent_table === link.parent_table &&
                      l.parent_schema === link.parent_schema,
                  ) === i,
              )
              .map((link, i) => {
                const a = tables.findIndex(
                    (t) =>
                      t.schema === link.parent_schema &&
                      t.name === link.parent_table,
                  ),
                  b = tables.findIndex(
                    (t) =>
                      t.schema === link.referenced_schema &&
                      t.name === link.referenced_table,
                  );
                if (a < 0 || b < 0) return null;
                const parentBox = position(tables[a].object_id!, a),
                  referencedBox = position(tables[b].object_id!, b);
                // From the facing edges, so the line never crosses a box.
                const rightward = parentBox.x <= referencedBox.x;
                const from = {
                    x: parentBox.x + (rightward ? 210 : 0),
                    y: parentBox.y + 35,
                  },
                  to = {
                    x: referencedBox.x + (rightward ? 0 : 210),
                    y: referencedBox.y + 35,
                  };
                return (
                  <g
                    key={i}
                    onClick={() => selectRelation(link)}
                    className="cursor-pointer"
                  >
                    <path
                      d={`M${from.x},${from.y} L${to.x},${to.y}`}
                      stroke="var(--primary)"
                      strokeWidth="2"
                      fill="none"
                    />
                    <text
                      x={(from.x + to.x) / 2}
                      y={(from.y + to.y) / 2 - 6}
                      textAnchor="middle"
                      fill="var(--muted-foreground)"
                      stroke="var(--card)"
                      strokeWidth="4"
                      paintOrder="stroke"
                      fontSize="11"
                    >
                      {link.name && link.name.length > 16 ? `${link.name.slice(0, 15)}…` : link.name}
                      <title>{link.name}</title>
                    </text>
                  </g>
                );
              })}
            {tables.map((t, i) => {
              const pos = position(t.object_id!, i);
              return (
                <g
                  key={t.object_id}
                  transform={`translate(${pos.x},${pos.y})`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${t.schema}.${t.name}, drag to move`}
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    const rect =
                      e.currentTarget.ownerSVGElement!.getBoundingClientRect();
                    drag.current = {
                      id: t.object_id!,
                      offsetX: (e.clientX - rect.left) / zoom - pos.x,
                      offsetY: (e.clientY - rect.top) / zoom - pos.y,
                    };
                  }}
                  onDoubleClick={() => setParent(t.object_id ?? "")}
                  onKeyDown={(e) => {
                    const move = {
                      ArrowLeft: [-10, 0],
                      ArrowRight: [10, 0],
                      ArrowUp: [0, -10],
                      ArrowDown: [0, 10],
                    }[e.key];
                    if (move) {
                      e.preventDefault();
                      setPositions((s) => ({
                        ...s,
                        [t.object_id!]: {
                          x: Math.max(0, pos.x + move[0]),
                          y: Math.max(0, pos.y + move[1]),
                        },
                      }));
                    }
                  }}
                  className="cursor-move"
                >
                  <rect
                    width="210"
                    height="70"
                    rx="6"
                    fill="var(--card)"
                    stroke="var(--border)"
                  />
                  <text x="12" y="28" fontSize="13" fontWeight="500" fill="var(--foreground)">
                    {/* The box is 210 wide and the name starts 12 in: 12 to spare on the right. */}
                    {fit(`${t.schema}.${t.name}`, 186, "500 13px")}
                    <title>{`${t.schema}.${t.name}`}</title>
                  </text>
                  <text
                    x="12"
                    y="50"
                    fontSize="12"
                    fill="var(--muted-foreground)"
                  >
                    {plural(
                      links.filter(
                        (l) =>
                          l.parent_table === t.name &&
                          l.parent_schema === t.schema,
                      ).length,
                      "FK column mapping",
                    )}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <h2 className="border-b pb-2 text-sm font-medium">Foreign key</h2>
      <div className="grid grid-cols-3 gap-3">
        <Choice
          label="Parent table"
          value={parent}
          onChange={setParent}
          options={[
            ["", "Select table"],
            ...tables.map((t): [string, string] => [t.object_id ?? "", `${t.schema}.${t.name}`]),
          ]}
        />
        <Text
          label="Parent columns, in order"
          value={left}
          onChange={setLeft}
        />
        <Text label="Constraint name" value={keyName} onChange={setKeyName} />
        <Choice
          label="Referenced table"
          value={referenced}
          onChange={setReferenced}
          options={[
            ["", "Select table"],
            ...tables.map((t): [string, string] => [t.object_id ?? "", `${t.schema}.${t.name}`]),
          ]}
        />
        <Text
          label="Referenced columns, in order"
          value={right}
          onChange={setRight}
        />
        <Choice
          label="On delete"
          value={onDelete}
          onChange={setOnDelete}
          options={["NO ACTION", "CASCADE", "SET NULL", "SET DEFAULT"]}
        />
        <Choice
          label="On update"
          value={onUpdate}
          onChange={setOnUpdate}
          options={["NO ACTION", "CASCADE", "SET NULL", "SET DEFAULT"]}
        />
        <Check
          label="Replace existing constraint with this name"
          checked={replace}
          onChange={setReplace}
        />
      </div>
      {validation && <Notice error>{validation}</Notice>}
      <Operation
        context={context}
        script={script}
        label="Preview foreign key"
        onApplied={relations.refresh}
      />
      {relations.data && (
        <DataGrid data={relations.data} onRow={selectRelation} />
      )}
    </div>
  );
}

export function ObjectProperties({ tab }: { tab: ToolTab }) {
  const [databaseAction,setDatabaseAction]=useState("inspect"),[newDatabase,setNewDatabase]=useState(""),[recovery,setRecovery]=useState("FULL"),[readOnly,setReadOnly]=useState("READ_ONLY"),[force,setForce]=useState(false);
  const databaseScript=databaseAction==="create" && newDatabase ? `CREATE DATABASE ${n(newDatabase)};` : databaseAction==="drop" && tab.database ? `${force ? `ALTER DATABASE ${n(tab.database)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` : ""}DROP DATABASE ${n(tab.database)};` : databaseAction==="recovery" && tab.database ? `ALTER DATABASE ${n(tab.database)} SET RECOVERY ${recovery};` : databaseAction==="access" && tab.database ? `ALTER DATABASE ${n(tab.database)} SET ${readOnly}${force?" WITH ROLLBACK IMMEDIATE":""};` : "";
  const [definition, setDefinition] = useState(""),
    [error, setError] = useState<string | null>(null),
    [kind, setKind] = useState("TABLE");
  useEffect(() => {
    if (!tab.objectId) return;
    let disposed = false;
    void (async () => {
      const result = await management.read(tab, {
        kind: "objectProperties",
        objectId: tab.objectId!,
      });
      const object = records(result)[0];
      if (!object)
        throw new Error("Object not found or its metadata is not visible.");
      const type = object.type_desc ?? "";
      if (!disposed)
        setKind(
          type.includes("FUNCTION")
            ? "FUNCTION"
            : type.includes("TABLE")
              ? "TABLE"
              : type.includes("VIEW")
                ? "VIEW"
                : type.includes("PROCEDURE")
                  ? "PROCEDURE"
                  : type.includes("TRIGGER")
                    ? "TRIGGER"
                    : type === "SEQUENCE_OBJECT"
                      ? "SEQUENCE"
                      : type === "SYNONYM"
                        ? "SYNONYM"
                        : "FUNCTION",
        );
      if (type === "USER_TABLE") {
        const sql = await api.script(
          tab.connectionId,
          tab.database ?? "master",
          tab.objectId!,
          "createTable",
        );
        if (!disposed) setDefinition(sql);
      } else if (object.definition) {
        const sql = await api.script(
          tab.connectionId,
          tab.database ?? "master",
          tab.objectId!,
          "alter",
        );
        if (!disposed) setDefinition(sql);
      } else
        throw new Error(
          "The module definition is encrypted or VIEW DEFINITION permission is missing.",
        );
    })().catch((error) => !disposed && setError(errorMessage(error)));
    return () => {
      disposed = true;
    };
  }, [tab.objectId, tab.connectionId, tab.database, tab.schema, tab.name]);
  return (
    <div className="flex flex-col gap-3 overflow-auto">
      {error && <Notice error>{error}</Notice>}
      <ReadTable
        context={tab}
        resource={
          tab.objectId
            ? { kind: "columns", objectId: tab.objectId }
            : { kind: "properties" }
        }
      />
      {!tab.objectId && <><Choice label="Database operation" value={databaseAction} onChange={setDatabaseAction} options={[["inspect","Inspect properties"],["create","Create database"],["recovery","Change recovery model"],["access","Change read-only state"],["drop","Drop selected database"]]}/>{databaseAction==="create" && <Text label="New database name" value={newDatabase} onChange={setNewDatabase}/>} {databaseAction==="recovery" && <Choice label="Recovery model" value={recovery} onChange={setRecovery} options={["FULL","SIMPLE","BULK_LOGGED"]}/>} {databaseAction==="access" && <Choice label="Access mode" value={readOnly} onChange={setReadOnly} options={["READ_ONLY","READ_WRITE"]}/>}{(databaseAction==="access" || databaseAction==="drop") && <Check label="Disconnect existing sessions and roll back their open transactions" checked={force} onChange={setForce}/>} {databaseScript && <Operation context={{...tab,database:"master"}} script={databaseScript} label="Preview database operation"/>}</>}
      {tab.objectId && <>
      <textarea
        aria-label="Object SQL definition"
        value={definition}
        onChange={(e) => setDefinition(e.target.value)}
        className={cn(textareaClass, "min-h-72")}
      />
      <Operation
        context={tab}
        script={definition}
        label="Preview SQL definition"
      />
      {tab.name && (
        <div className="flex items-end gap-3">
          <Choice
            label="Object type for DROP"
            value={kind}
            onChange={setKind}
            options={["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "SYNONYM"]}
          />
          <Operation
            context={tab}
            script={`DROP ${kind} ${q(tab.schema ?? "dbo", tab.name)};`}
            label="Preview DROP"
          />
        </div>
      )}
      </>}
    </div>
  );
}
