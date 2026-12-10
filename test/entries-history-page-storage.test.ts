import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { SqliteDocumentRepository, type EntriesHistoryPage, type EntriesHistoryPageQuery } from "../src/document-repository";
import { isDiagnosticReadOperation } from "../src/read-diagnostics";

it("seeks within a dense Entries timestamp and continues into the next one with the existing index", async () => {
  const stub = env.ENTRY_STORE.getByName(`entries-cursor-${crypto.randomUUID()}`);
  const measured = await runInDurableObject(stub, async (instance, state) => {
    const sql = state.storage.sql;
    const at = Date.UTC(2026, 8, 10, 1, 0, 0, 123);
    const id = (n: number) => n.toString(16).padStart(24, "0");
    sql.exec(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n < 5000)
      INSERT INTO documents(collection,id,body,sort_time,created_at,updated_at,effective_modified)
      SELECT 'entries', printf('%024x',n), json_object('n',n,'date',?), ?, ?, ?, ? FROM seq`, at, at, at, at, at);
    const nextId = "stored/设备 +?%";
    new SqliteDocumentRepository(state.storage).addWebsocketRootDocument("entries", {
      _id: nextId, identifier: "client-visible-id", n: 5001, date: at + 1,
    }, at + 1);

    const exec = sql.exec.bind(sql);
    const reads: { sql: string; bindings: SqlStorageValue[]; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
    const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...bindings) => {
      const cursor = exec(statement, ...bindings);
      reads.push({ sql: statement, bindings, cursor });
      return cursor;
    });
    const page = async (query: EntriesHistoryPageQuery) => {
      reads.length = 0;
      const result = JSON.parse(await instance.api3EntriesHistoryPage(JSON.stringify(query))) as EntriesHistoryPage;
      expect(reads).toHaveLength(1);
      const [read] = reads;
      const plan = exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${read!.sql}`, ...read!.bindings).toArray().map(row => row.detail);
      expect(plan.join("\n")).toContain("documents_collection_effective_modified");
      expect(plan.join("\n")).not.toMatch(/SCAN documents|TEMP B-TREE/);
      expect(read!.cursor.rowsWritten).toBe(0);
      expect(read!.cursor.rowsRead).toBeLessThanOrEqual(10);
      return { result, rowsRead: read!.cursor.rowsRead, plan };
    };
    try {
      const query = { since: at, limit: 2, fields: ["n"] };
      const inclusive = await page({ ...query, inclusive: true });
      expect(inclusive.result).toEqual({ documents: [{ n: 5000 }, { n: 4999 }], last: { modified: at, id: id(4999) } });
      const exclusive = await page(query);
      expect(exclusive.result).toEqual({ documents: [{ n: 5001 }], last: { modified: at + 1, id: nextId } });
      const crossing = await page({ ...query, after: { modified: at, id: id(1) } });
      expect(crossing.result).toEqual({ documents: [{ n: 0 }, { n: 5001 }], last: exclusive.result.last });
      expect(crossing.plan.join("\n")).toMatch(/effective_modified=\? AND id<\?/);
      expect(crossing.plan.join("\n")).toMatch(/effective_modified>\?/);
      const done = await page({ ...query, after: crossing.result.last! });
      expect(done.result).toEqual({ documents: [], last: null });
      return { inclusive: inclusive.rowsRead, exclusive: exclusive.rowsRead, crossing: crossing.rowsRead,
        done: done.rowsRead, initialPlan: inclusive.plan, continuationPlan: crossing.plan };
    } finally { spy.mockRestore(); }
  });
  expect(isDiagnosticReadOperation("api3EntriesHistoryPage")).toBe(true);
  console.info("Entries history page storage", JSON.stringify(measured));
});
