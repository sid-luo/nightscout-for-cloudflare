import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { SqliteDocumentRepository } from "../src/document-repository";
import { parseHistoryQuery } from "../src/model";

const reader = "550e8400-e29b-41d4-a716-446655440000";
const lookupId = "000000000000000000000001";

function seed(storage: DurableObjectStorage, start: number) {
  storage.transactionSync(() => {
    for (let i = 0; i < 5_000; i++) {
      const date = start + i * 60_000;
      const id = i.toString(16).padStart(24, "0");
      const identifier = i < 2 ? reader : i < 34 ? "shared" : String(i);
      const body = { _id: id, identifier, type: "sgv", sgv: 120, date, dateString: new Date(date).toISOString() };
      storage.sql.exec(`INSERT INTO documents
        (collection, id, identifier, identifier_present, body, sort_time, created_at, updated_at, is_valid)
        VALUES ('entries', ?, ?, 1, ?, ?, ?, ?, 1)`, id, identifier, JSON.stringify(body), date, date, date);
    }
  });
}

it.each([true, false])("preserves Entries identity searches with identifier index present=%s", async (indexed) => {
  const stub = env.ENTRY_STORE.getByName("entry-id-reads-" + crypto.randomUUID());
  await runInDurableObject(stub, async (instance, state) => {
    const start = Date.now() - 5_001 * 60_000;
    if (!indexed) state.storage.sql.exec("DROP INDEX documents_collection_identifier");
    seed(state.storage, start);
    const testEnv = { ...env, ENTRY_STORE: { getByName: () => new Proxy(instance, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) } } as unknown as Parameters<typeof worker.fetch>[1];
    const request = (path: string, init?: RequestInit) => worker.fetch(new Request("https://example.test" + path, init), testEnv);
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode("nscf-test-secret-20260717"));
    const admin = { "api-secret": Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, "0")).join("") };
    const subjects = "/api/v2/authorization/subjects";
    expect((await request(subjects, { method: "POST", headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "synthetic-reader", roles: ["admin"] }) })).status).toBe(200);
    const [subject] = await (await request(subjects, { headers: admin })).json<{ accessToken: string }[]>();
    const { token } = await (await request("/api/v2/authorization/request/" + subject!.accessToken)).json<{ token: string }>();

    const measure = async (path: string) => {
      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...bindings) => {
        const cursor = original(statement, ...bindings);
        cursors.push(cursor);
        return cursor;
      });
      try {
        const response = await request(path, { headers: { Authorization: "Bearer " + token } });
        expect(response.status).toBe(200);
        const data = await response.json();
        const reads = cursors.reduce((n, cursor) => n + cursor.rowsRead, 0);
        const writes = cursors.reduce((n, cursor) => n + cursor.rowsWritten, 0);
        return { data, reads, writes };
      } finally {
        spy.mockRestore();
      }
    };

    const date = encodeURIComponent(new Date(start).toISOString());
    const expected = [start + 60_000, start];
    const paths = [
      ["/api/v1/entries.json?find[identifier]=" + reader, "v1"],
      ["/api/v3/entries?identifier%24eq=" + reader + "&sort%24desc=date", "v3"],
      ["/api/v1/count/entries/where?find[identifier]=" + reader, "count"],
      [`/api/v1/entries.json?find[_id]=${lookupId}&find[dateString][$gte]=${date}`, "id"],
      [`/api/v1/count/entries/where?find[_id]=${lookupId}&find[dateString][$gte]=${date}`, "id-count"],
    ] as const;
    for (const [path, kind] of paths) {
      const { data, reads, writes } = await measure(path);
      console.log("ENTRY_IDENTITY_HTTP=" + JSON.stringify({ indexed, kind, reads, writes }));
      const rows = (kind === "v3" ? (data as { result: unknown }).result : data) as { date?: number; count?: number }[];
      if (kind === "id-count" || kind === "count") expect(rows.map(r => r.count)).toEqual([kind === "count" ? 2 : 1]);
      else expect(rows.map(r => r.date)).toEqual(kind === "id" ? [expected[0]] : expected);
      if (indexed) expect(reads).toBeLessThan(100);
      expect(writes).toBe(0);
    }
    const large = await measure("/api/v3/entries?identifier%24eq=shared&sort%24desc=date&limit=2&skip=1");
    expect((large.data as { result: { date: number }[] }).result.map(r => r.date)).toEqual([start + 32 * 60_000, start + 31 * 60_000]);

    // On older schemas, matching a UUID through _id must still consider the
    // uploader's identifier. Check both the ordinary and missing-index paths.
    const uuidPath = "/api/v1/entries.json?find[_id]=" + reader;
    const ordinary = await measure(uuidPath);
    expect((ordinary.data as { date: number }[]).map(r => r.date)).toEqual(expected);
  });
}, 30_000);

it("counts legacy UUID aliases once per row at the Entries candidate boundary", async () => {
  await runInDurableObject(env.ENTRY_STORE.getByName("entry-alias-budget-" + crypto.randomUUID()), (_instance, state) => {
    const sql = state.storage.sql;
    const repository = new SqliteDocumentRepository(state.storage);
    const insert = (start: number, last: number) => sql.exec(
      `WITH RECURSIVE sequence(n) AS (VALUES(?) UNION ALL SELECT n+1 FROM sequence WHERE n<?)
       INSERT INTO documents(collection,id,identifier,identifier_present,body,sort_time,created_at,updated_at,is_valid)
       SELECT 'entries', CASE n WHEN 1 THEN ? ELSE printf('%024x', n) END, ?, 1,
              json_object('identifier', ?, 'date', n, 'device', 'synthetic'), n, n, n, 1 FROM sequence`,
      start, last, reader, reader, reader,
    );
    const query = (id: string) => parseHistoryQuery(new URL(
      `https://example.test/api/v1/entries?count=1&find[_id]=${id}&find[device]=synthetic`,
    ));
    const alias = query(reader);
    insert(1, 10_000);
    expect(repository.countLegacyDocuments(alias)).toBe(10_000);
    expect(repository.queryLegacyEntries(alias).map(row => row.date)).toEqual([10_000]);
    insert(10_001, 10_001);
    expect(() => repository.queryLegacyEntries(alias)).toThrow("10000-row scan budget");
    expect(() => repository.countLegacyDocuments(alias)).toThrow("10000-row scan budget");
    const physicalId = query("000000000000000000000002");
    expect(repository.countLegacyDocuments(physicalId)).toBe(1);
    expect(repository.queryLegacyEntries(physicalId).map(row => row.date)).toEqual([2]);
    expect(() => repository.queryDocumentsForApi3("entries", { filters: alias.filters, limit: 1 })).not.toThrow();
  });
});
