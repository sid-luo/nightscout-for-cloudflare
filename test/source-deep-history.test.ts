import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import worker from "../src/index";

const first = Date.UTC(2026, 0, 1);
const id = (n: number) => n.toString(16).padStart(24, "0");

it.each(["profiles", "devicestatus"] as const)("checks the complete %s source page before returning a cursor", async kind => {
  const tenant = `deep-source-${kind}-${crypto.randomUUID()}`;
  const stats = await runInDurableObject(env.ENTRY_STORE.getByName(tenant), async (instance, state) => {
    const collection = kind === "profiles" ? "profile" : kind;
    const field = kind === "profiles" ? "startDate" : "created_at";
    const sql = state.storage.sql;
    const seed = (start: number, end: number) => sql.exec(`
      WITH RECURSIVE seq(n) AS (VALUES(?) UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
      INSERT INTO documents(collection,id,body,sort_time,created_at,updated_at)
      SELECT ?, printf('%024x',n), json_object('_id', printf('%024x',n), ?,
        CASE WHEN n=0 THEN '2026-01-01T01:00:00+01:00'
          ELSE strftime('%Y-%m-%dT%H:%M:%fZ', (? + max(n-1,0)*1000)/1000.0, 'unixepoch') END),
        ? + max(n-1,0)*1000, ?, ? FROM seq`, start, end, collection, field, first, first, first, first);
    const configured = { ...env, ENTRY_STORE: { getByName: () => instance }, AUTH_DEFAULT_ROLES: "readable" } as unknown as Parameters<typeof worker.fetch>[1];
    const url = new URL(`https://source.invalid/api/v1/${kind}.json`);
    url.searchParams.set("count", "1");
    url.searchParams.set("nscfSourcePage", "1");
    url.searchParams.set(`find[${field}][$gte]`, new Date(first).toISOString());
    url.searchParams.set(`sort[${field}]`, "1");
    url.searchParams.set("sort[_id]", "1");
    const fetchPage = (method = "GET") => worker.fetch(new Request(url, { method }), configured);
    seed(0, 4999);
    const firstPage = await fetchPage();
    expect(firstPage.status).toBe(200);
    expect(await firstPage.json()).toEqual([{ _id: id(0), [field]: "2026-01-01T01:00:00+01:00" }]);
    url.searchParams.delete(`find[${field}][$gte]`);
    url.searchParams.set(`find[${field}]`, new Date(first).toISOString());
    url.searchParams.set("find[_id][$gt]", id(0));
    expect(await (await fetchPage()).json()).toEqual([{ _id: id(1), [field]: new Date(first).toISOString() }]);

    seed(5000, 5000);
    const original = sql.exec.bind(sql);
    const probes: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    let plan: string[] = [];
    const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...bindings) => {
      const cursor = original(statement, ...bindings);
      if (statement.includes("ORDER BY id LIMIT 5001")) {
        probes.push(cursor);
        plan = original<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, ...bindings).toArray().map(row => row.detail);
      }
      return cursor;
    });
    try {
      const over = await fetchPage();
      expect(over.status).toBe(422);
      expect(await over.json()).toMatchObject({ error: { code: "source_history_window_exceeded" } });
      expect(probes).toHaveLength(1);
      expect(probes[0]!.rowsRead).toBeLessThanOrEqual(5001);
      expect(plan.join(" ")).toMatch(/USING COVERING INDEX/);
      const repeated = await fetchPage("HEAD");
      expect(repeated.status).toBe(422);
      expect(await repeated.text()).toBe("");
      expect(probes).toHaveLength(1);

      url.searchParams.delete("nscfSourcePage");
      expect((await fetchPage()).status).toBe(200);
      url.searchParams.set("nscfSourcePage", "1");
      url.searchParams.set("sort[_id]", "-1");
      expect((await fetchPage()).status).toBe(200);
      url.searchParams.set("sort[_id]", "1");
      sql.exec("DELETE FROM documents WHERE collection=? AND id=?", collection, id(5000));
      expect((await fetchPage()).status).toBe(200);
      expect(probes).toHaveLength(2);
      return { firstOverLimitProbe: probes[0]!.rowsRead, repeatedOverLimitProbes: 0, plan };
    } finally { spy.mockRestore(); }
  });
  console.info("Source history bounds", kind, JSON.stringify(stats));
});

it("reports a retryable status when an older source object cannot check its history window", async () => {
  const stub = env.ENTRY_STORE.getByName(`older-source-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async instance => {
    const old = new Proxy(instance, { get(target, property) {
      if (property === "getLegacySourcePageJson") return () => { throw new Error('RPC receiver does not implement the method "getLegacySourcePageJson".'); };
      if (property === "listDocuments") return () => { throw new Error("unchecked history fallback"); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const config = { ...env, ENTRY_STORE: { getByName: () => old }, AUTH_DEFAULT_ROLES: "readable" } as unknown as Parameters<typeof worker.fetch>[1];
    const url = new URL("https://source.invalid/api/v1/profiles.json");
    url.search = new URLSearchParams({ count: "1", nscfSourcePage: "1", "find[startDate][$gt]": new Date(first).toISOString(),
      "sort[startDate]": "1", "sort[_id]": "1" }).toString();
    const response = await worker.fetch(new Request(url), config);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.json()).toMatchObject({ error: { code: "source_history_check_unavailable" } });
  });
});

it("keeps a small profile window proven across device uploads and rolled-back writes", async () => {
  const stub = env.ENTRY_STORE.getByName(`source-size-growth-${crypto.randomUUID()}`);
  const measured = await runInDurableObject(stub, async (instance, state) => {
    const sql = state.storage.sql;
    const insertProfiles = (n: number) => sql.exec(`
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < ?)
      INSERT INTO documents(collection,id,body,sort_time,created_at,updated_at)
      SELECT 'profile', printf('%024x',i), json_object('_id',printf('%024x',i),'startDate','2026-01-01T00:00:00.000Z'),
        0,0,0 FROM seq`, n);
    insertProfiles(4);
    const original = sql.exec.bind(sql);
    const probes: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...bindings) => {
      const cursor = original(statement, ...bindings);
      if (statement.includes("ORDER BY id LIMIT 5001")) probes.push(cursor);
      return cursor;
    });
    const read = () => instance.getLegacySourcePageJson("profile", "?count=1");
    try {
      expect(await read()).not.toBeNull();
      for (let n = 0; n < 12; n++) {
        await instance.createDocuments("devicestatus", JSON.stringify([{ device: "fixture", created_at: new Date(first + n).toISOString() }]));
        expect(await read()).not.toBeNull();
      }
      const changes = () => original<{ n: number }>("SELECT total_changes() AS n").one().n;
      const before = changes();
      expect(() => state.storage.transactionSync(() => {
        sql.exec("DELETE FROM documents WHERE collection='profile'");
        throw new Error("roll back synthetic delete");
      })).toThrow("roll back synthetic delete");
      expect(changes() - before).toBe(4);
      expect(await read()).not.toBeNull();
      expect(probes).toHaveLength(1);
      const smallProbeReads = probes[0]!.rowsRead;
      sql.exec("DELETE FROM documents WHERE collection='profile'");
      insertProfiles(5001);
      expect(await read()).toBeNull();
      expect(probes).toHaveLength(2);
      return { deviceUploads: 12, smallProbeReads, additionalSizeProbes: 0, rejectedAt: 5001 };
    } finally { spy.mockRestore(); }
  });
  console.info("Source history growth bound", JSON.stringify(measured));
});
