// The real desktop app against a dedicated SQL Server on Windows, signed in as
// the Windows user who runs the tests: connection, Object Explorer, queries,
// cancelling, transactions, the Microsoft bridge and SQL Server Agent.
// Only on a disposable machine (scripts/setup-ci-sql-server.ps1): it creates a
// database and a job, and leaves the database there.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { browser, $ } from "@wdio/globals";
import {
  TEST_DATA_DIR,
  clickInDialog,
  dismissTourIfOpen,
  invokeTauri,
  invokeTauriWithChannel,
  saveDesktopScreenshot,
  setReactInputValue,
  typeInMonaco,
  waitForAppReady,
  waitForGone,
} from "./helpers/tauri.ts";

const server = process.env.QUERVIO_E2E_WINDOWS_SQL_SERVER;
const describeWindows = server && process.platform === "win32" ? describe : describe.skip;
const OPTIONS = { timeoutSeconds: 30, maxRows: 1000, maxCellBytes: 65536, planMode: "none" };
const CONNECTION = "Windows login";
const database = `QuervioWindows_${Date.now().toString(36)}`;
const job = `Quervio test ${Date.now().toString(36)}`;

type Table = { columns: string[]; rows: (string | null)[][] };

describeWindows("Quervio desktop app with Windows authentication", () => {
  let id = "";

  const execute = async (tabId: string, script: string) => {
    const { result, events } = await invokeTauriWithChannel<string>("query_execute", {
      tabId, script, baseLine: 0, options: OPTIONS, allowDestructive: false,
    });
    return { outcome: result, events: JSON.stringify(events) };
  };
  const cell = async (tabId: string, column = 0) =>
    (await invokeTauri<{ text: string | null }>("result_cell", { tabId, set: 0, row: 0, column })).text;
  const open = async (name: string, target = database) => {
    const tabId = `windows-${name}-${Date.now()}`;
    await invokeTauri("query_open", { tabId, connectionId: id, database: target });
    return tabId;
  };
  const read = async (resource: Record<string, unknown>) => {
    const table = await invokeTauri<Table>("management_read", { id, database: "master", resource });
    return table.rows.map((row) => Object.fromEntries(table.columns.map((column, index) => [column, row[index]])));
  };
  const button = (label: string) => $(`//button[normalize-space()="${label}"]`);
  const inputOf = async (label: string) => {
    const input = await $(`//label[normalize-space()="${label}"]/following-sibling::*[1]/descendant-or-self::input`);
    await input.waitForExist({ timeout: 10000 });
    return `[id="${await input.getAttribute("id")}"]`;
  };
  const choose = async (label: string, option: string) => {
    await $(`//label[normalize-space()="${label}"]/following-sibling::button[@role="combobox"]`).click();
    const item = await $(`//*[@role="option"][normalize-space()="${option}"]`);
    await item.waitForDisplayed({ timeout: 5000 });
    await item.click();
    await waitForGone('[data-slot="select-content"]', `The ${label} list did not close`);
  };
  /** Previews an administrative operation, confirms it and closes its dialog. */
  const apply = async (label: string) => {
    await button(label).click();
    await clickInDialog("Confirm server operation", "Confirm and execute");
    await $("h2=Operation completed").waitForDisplayed({ timeout: 20000 });
    await clickInDialog("Operation completed", "Close");
    await waitForGone('[role="dialog"]', `The dialog of "${label}" did not close`);
  };

  before(async () => {
    await waitForAppReady(30000);
    await browser.execute(() => {
      localStorage.setItem("quervio.tour.seen", "1");
      localStorage.setItem("quervio.sqltools-offer.v1", "declined");
      window.location.reload();
    });
    await waitForAppReady(30000);
    await dismissTourIfOpen();
  });

  it("connects from the dialog without asking for a login or saving a password", async () => {
    await $('button[aria-label="New connection"]').click();
    await setReactInputValue("#server", server!);
    await choose("Authentication", "Windows Authentication");
    await waitForGone("#login", "The login field must go with Windows authentication");
    await setReactInputValue("#name", CONNECTION);
    await $('label*=Trust server certificate').$('button[role="checkbox"]').click();
    await choose("Environment", "Test");
    await $("button=Test connection").click();
    await browser.waitUntil(
      async () => (await browser.execute(() => document.body.innerText)).includes("Connected to "),
      { timeout: 25000, timeoutMsg: "Test connection did not succeed with Windows authentication" },
    );
    await saveDesktopScreenshot("windows-01-connection-tested");
    await $("button=Save and connect").click();
    await waitForGone('[role="dialog"]', "ConnectDialog did not close after Save and connect");

    const saved = (await invokeTauri<{ id: string; name: string; authentication: unknown }[]>("list_connections")).find(({ name }) => name === CONNECTION);
    assert.ok(saved, "The connection must be saved");
    assert.deepEqual(saved.authentication, { kind: "windows" });
    id = saved.id;
    const secrets = await fs.readFile(path.join(TEST_DATA_DIR, "secrets.json"), "utf8").catch(() => "");
    assert.ok(!secrets.includes(id), "Nothing may be stored for a Windows login");

    const info = await invokeTauri<{ login: string }>("explorer_connect", { id });
    const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    assert.equal(info.login.toLowerCase(), user.toLowerCase(), "The server must see the Windows user");
  });

  it("runs a script in the editor and shows its result", async () => {
    await $(`button[aria-label="New query on ${CONNECTION}"]`).click();
    await $(".monaco-editor").waitForDisplayed({ timeout: 20000 });
    await browser.waitUntil(
      async () => (await browser.execute(() => document.body.innerText)).includes("Connected."),
      { timeout: 20000, timeoutMsg: "The query tab did not connect with Windows authentication" },
    );
    await typeInMonaco([
      `CREATE DATABASE [${database}];`, "GO", `USE [${database}];`, "GO",
      "CREATE TABLE dbo.Items (Id int NOT NULL PRIMARY KEY, Name nvarchar(40) NOT NULL);",
      "INSERT INTO dbo.Items VALUES (1, N'città'), (2, N'漢字');",
      "SELECT Id, Name, CONVERT(nvarchar(20), CONNECTIONPROPERTY('auth_scheme')) AS Scheme FROM dbo.Items ORDER BY Id;",
    ].join("\n"));
    await $("button=Execute").click();
    await browser.waitUntil(
      async () => (await browser.execute(() => document.body.innerText)).includes("Query executed successfully."),
      { timeout: 60000, timeoutMsg: "The script did not complete" },
    );
    await $('[data-testid="data-grid-canvas"]').waitForDisplayed({ timeout: 10000 });
    await saveDesktopScreenshot("windows-02-results");

    const tab = await open("read");
    await execute(tab, "SELECT Name, CONVERT(nvarchar(20), CONNECTIONPROPERTY('auth_scheme')) FROM dbo.Items WHERE Id = 2;");
    assert.equal(await cell(tab, 0), "漢字");
    assert.match((await cell(tab, 1)) ?? "", /^(NTLM|KERBEROS)$/);
    await invokeTauri("query_close", { tabId: tab });
  });

  it("browses and scripts the database in Object Explorer", async () => {
    await $(`[role="treeitem"]*=${CONNECTION}`).waitForDisplayed({ timeout: 10000 });
    const databases = await invokeTauri<{ name: string }[]>("explorer_databases", { id });
    assert.ok(databases.some(({ name }) => name === database), "The new database must be listed");
    const tables = await invokeTauri<{ name: string; objectId: number }[]>("explorer_objects", { id, database, folder: "tables" });
    const items = tables.find(({ name }) => name === "Items");
    assert.ok(items, "The table must be listed");
    const columns = await invokeTauri<{ name: string }[]>("explorer_table_children", { id, database, objectId: items.objectId, folder: "columns" });
    assert.deepEqual(columns.map(({ name }) => name), ["Id", "Name"]);
  });

  it("cancels a running query and keeps its Session", async () => {
    const tab = await open("cancel");
    await execute(tab, "SELECT @@SPID;");
    const before = await cell(tab);
    const outcome = (await browser.executeAsync(
      (tabId: string, options: typeof OPTIONS, done: (answer: string) => void) => {
        const internals = (window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (command: string, args: Record<string, unknown>) => Promise<string>;
            transformCallback: (callback: () => void) => number;
          };
        }).__TAURI_INTERNALS__;
        setTimeout(() => void internals.invoke("query_cancel", { tabId }), 800);
        internals.invoke("query_execute", {
          tabId, script: "WAITFOR DELAY '00:00:20'; SELECT 1;", baseLine: 0, options, allowDestructive: false,
          onEvent: `__CHANNEL__:${internals.transformCallback(() => {})}`,
        }).then(done, (error) => done(`failed: ${String(error)}`));
      },
      tab,
      OPTIONS,
    )) as string;
    assert.equal(outcome, "cancelled");
    await execute(tab, "SELECT @@SPID;");
    assert.equal(await cell(tab), before, "Cancelling must keep the Session");
    await invokeTauri("query_close", { tabId: tab });
  });

  it("rolls back and commits transactions, seen from another Session", async () => {
    const [tab, other] = [await open("transaction"), await open("other")];
    const count = async () => {
      await execute(other, "SELECT COUNT(*) FROM dbo.Items WITH (READPAST);");
      return cell(other);
    };
    for (const [commit, expected] of [[false, "2"], [true, "3"]] as const) {
      const { events } = await execute(tab, "BEGIN TRANSACTION; INSERT INTO dbo.Items VALUES (3, N'three');");
      assert.match(events, /"openTransactions":1/);
      assert.deepEqual(await invokeTauri("query_end_transactions", { tabId: tab, commit }), { remaining: 0, sessionClosed: null });
      assert.equal(await count(), expected);
    }
    for (const tabId of [tab, other]) await invokeTauri("query_close", { tabId });
  });

  it("scripts the database through the Microsoft bridge, once its terms are accepted", async () => {
    const request = { action: "script", arguments: { path: "", mode: "schema", objects: [], targetVersion: 16, dependencies: true }, confirmed: false };
    const call = () => invokeTauriWithChannel<{ script: string }>("management_bridge", { id, database, request, previewToken: null });
    await assert.rejects(call, /MICROSOFT_TERMS_REQUIRED/);
    const terms = await invokeTauri<{ id: string }>("microsoft_terms");
    await invokeTauri("microsoft_terms_accept", { id: terms.id });
    assert.match((await call()).result.script, /CREATE TABLE \[dbo\]\.\[Items\]/);
  });

  it("creates, runs, reads and removes a SQL Server Agent job", async () => {
    const jobs = () => read({ kind: "jobs" }).then((rows) => rows.filter(({ name }) => name === job));
    await $("button=Tools").click();
    const item = await $('//*[@role="menuitem"][normalize-space()="SQL Server Agent"]');
    await item.waitForDisplayed({ timeout: 5000 });
    await item.click();

    await setReactInputValue(await inputOf("Name"), job);
    await apply("Preview Agent operation");
    const [created] = await jobs();
    assert.ok(created?.job_id, "The job must exist");

    const row = await $(`//tr[td[normalize-space()="${job}"]]`);
    await row.waitForDisplayed({ timeout: 10000 });
    await row.click();
    await choose("Operation", "create");
    await setReactInputValue(await inputOf("Step name"), "Write a row");
    await setReactInputValue('textarea[aria-label="T-SQL job step"]', `INSERT INTO [${database}].dbo.Items VALUES (10, N'from Agent');`);
    await apply("Preview job step");
    await saveDesktopScreenshot("windows-03-agent-step");

    await choose("Operation", "start");
    await apply("Preview Agent operation");
    let history: Record<string, string | null>[] = [];
    await browser.waitUntil(
      async () => (history = await read({ kind: "jobHistory", jobId: created.job_id })).some(({ step_id }) => step_id === "0"),
      { timeout: 60000, interval: 2000, timeoutMsg: "The job did not finish" },
    );
    assert.ok(history.every(({ run_status }) => run_status === "1"), JSON.stringify(history));
    const tab = await open("agent");
    await execute(tab, "SELECT Name FROM dbo.Items WHERE Id = 10;");
    assert.equal(await cell(tab), "from Agent");
    await invokeTauri("query_close", { tabId: tab });

    await choose("Operation", "delete");
    await apply("Preview Agent operation");
    assert.deepEqual(await jobs(), [], "The job must be gone");
  });
});
