import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";
import { measureDiagnosticRead } from "../src/read-diagnostics";

const origin = "https://synthetic.invalid";
const allowed = { ...env, AUTH_DEFAULT_ROLES: "readable" };
type Runtime = Parameters<typeof worker.fetch>[1];

function send(path: string, name: string, settings: Runtime = allowed, init?: RequestInit) {
  const url = new URL(path, origin);
  url.searchParams.set("tenant", name);
  return worker.fetch(new Request(url, init), settings);
}

function seed(sql: SqlStorage, collection: string, count: number, first: number) {
  sql.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < ?),
    docs AS (SELECT n, ? + n * 60000 AS dt FROM seq)
    INSERT INTO documents(collection,id,body,sort_time,created_at,updated_at,is_valid)
    SELECT ?, printf('%024x',n), json_object('_id',printf('%024x',n),'type','sgv','sgv',100,
      'date',dt,'dateString',strftime('%Y-%m-%dT%H:%M:%fZ',dt/1000.0,'unixepoch'),
      'created_at',strftime('%Y-%m-%dT%H:%M:%fZ',dt/1000.0,'unixepoch'),
      'startDate',strftime('%Y-%m-%dT%H:%M:%fZ',dt/1000.0,'unixepoch')),
      dt,dt,dt,1 FROM docs`, count, first, collection);
}

it("handles zero, disabled flags, leading counts, header formats and DELETE at the v1/v2 read boundary", async () => {
  const name = "count-159-" + crypto.randomUUID();
  const first = Date.now() - 32 * 60_000;
  await runInDurableObject(env.ENTRY_STORE.getByName(name), (_, state) => {
    for (const collection of ["entries", "treatments", "profile", "activity", "devicestatus"]) {
      seed(state.storage.sql, collection, 25, first);
    }
  });
  const at = (n: number) => new Date(first + n * 60_000).toISOString();
  for (const [collection, field] of [
    ["entries", "dateString"], ["treatments", "created_at"], ["activity", "created_at"],
    ["devicestatus", "created_at"], ["profile", "created_at"], ["profiles", "startDate"],
  ]) {
    const path = `/api/v1/${collection}.json?find[${field}][$gte]=${at(5)}&find[${field}][$lt]=${at(20)}`;
    const window = await send(path + "&count=00", name);
    expect(window.status, collection).toBe(200);
    expect(window.headers.get("Deprecation")).toBe("true");
    expect(window.headers.get("Warning")).toMatch(/^299 - "count=0 is deprecated/);
    const rows = await window.json<{dateString: string}[]>();
    expect(rows, collection).toHaveLength(15);
    expect(rows.every(row => row.dateString >= at(5) && row.dateString < at(20))).toBe(true);
    const empty = await send(path + "&count=0", name, { ...allowed, API_V1_COUNT_ZERO_WINDOW: "OFF" });
    expect(await empty.json()).toEqual([]);
    expect(empty.headers.has("Deprecation")).toBe(false);
    const defaultPath = `/api/v1/${collection}.json`;
    const ordinary = await send(defaultPath, name);
    expect(await (await send(defaultPath + "?count=0", name)).json()).toEqual(await ordinary.json());
    const leading = await send(defaultPath + "?count=2?token=private-synthetic", name);
    expect(await leading.json()).toHaveLength(2);
    expect(leading.headers.get("Warning")).toMatch(/^299 - "a count followed/);
    leading.headers.forEach(value => expect(value).not.toContain("private-synthetic"));
  }
  const base = "/api/v2/entries.json?";
  for (const partial of ["find[date][$gte]=1", "find[date][$gte]=1&find[sysTime][$lte]=z"]) {
    const withZero = await send(base + partial + "&count=0", name);
    const omitted = await send(base + partial, name);
    expect(await withZero.json()).toEqual(await omitted.json());
  }
  const window = `find[date][$gt]=${first}&find[date][$lte]=${first + 25 * 60_000}`;
  const narrow = await send(base + window + "&count=0", name, { ...allowed, ENTRIES_MAX_COUNT: "3" });
  expect(narrow.status).toBe(413);
  expect(await narrow.json()).toMatchObject({ error: { code: "count_window_exceeded" } });
  const rejectedHead = await send(base + window + "&count=0", name, { ...allowed, ENTRIES_MAX_COUNT: "3" }, {
    method: "HEAD", headers: { "If-Modified-Since": new Date(Date.now() + 60_000).toUTCString() },
  });
  expect(rejectedHead.status).toBe(413);
  expect(await rejectedHead.text()).toBe("");
  const head = await send(base + "count=1?opaque", name, allowed, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(head.headers.get("Deprecation")).toBe("true");
  const rejectLeading = await send(base + "count=1?opaque", name, { ...allowed, API_V1_COUNT_LEADING_NUMBER: "false" });
  expect(rejectLeading.status).toBe(400);
  expect(rejectLeading.headers.has("Warning")).toBe(false);
  for (const count of ["0x10", "1e3", "-0", "1.1", "%2B1", "1&count=2", "odd"]) {
    const bad = await send(base + "count=" + count, name);
    expect(bad.status, count).toBe(400);
    expect(await bad.json()).toMatchObject({ status: 400, message: "Bad count" });
  }
  for (const count of ["0", "1?opaque", "-3"]) {
    const denied = await send(base + window + "&count=" + count, name, allowed, { method: "DELETE" });
    expect(denied.status).toBe(400);
  }
  expect(await (await send(base + window + "&count=25", name)).json()).toHaveLength(25);
  // POST ignores count and proceeds through storage authentication.
  const save = await send("/api/v1/treatments?count=bad", name, allowed, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "[]",
  });
  expect(save.status).toBe(401);
});

it("finds canonical and case-preserved hex IDs, hides tombstones, and formats an unknown id", async () => {
  const name = "entry-id-159-" + crypto.randomUUID();
  const upper = "ABCDEF0123456789ABCDEF12";
  const canonical = "1234567890abcdef12345678";
  const deleted = "111111111111111111111111";
  await runInDurableObject(env.ENTRY_STORE.getByName(name), (_, state) => {
    for (const id of [upper, canonical, deleted]) {
      const doc = { _id: id, type: "sgv", date: Date.now(), sgv: 112, isValid: id !== deleted };
      state.storage.sql.exec(`INSERT INTO documents (collection,id,body,sort_time,created_at,updated_at,is_valid)
        VALUES ('entries',?,?,?,?,?,?)`, id, JSON.stringify(doc), doc.date, doc.date, doc.date, Number(doc.isValid));
    }
  });
  for (const id of [upper, canonical.toUpperCase()]) {
    const response = await send(`/api/v1/entries/${id}.json`, name);
    expect(response.status).toBe(200);
    expect(await response.json(), id).toHaveLength(1);
    const result = await send(`/api/v1/entries.json?find[_id]=${id}`, name);
    expect(await result.json(), id).toHaveLength(1);
  }
  for (const id of [deleted, "EEEEEEEEEEEEEEEEEEEEEEEE"]) {
    const response = await send(`/api/v2/entries/${id}.json`, name);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    const csv = await send(`/api/v1/entries/${id}.csv`, name);
    expect(csv.status).toBe(200);
    expect(await csv.text()).toBe("");
  }
});

it("filters tombstones before LIMIT and counts across all three mounted storage collections", async () => {
  const name = "entry-visible-" + crypto.randomUUID();
  const first = Date.now() - 8 * 60_000;
  await runInDurableObject(env.ENTRY_STORE.getByName(name), (_, state) => {
    for (const collection of ["entries", "treatments", "devicestatus"]) {
      const sql = state.storage.sql;
      seed(sql, collection, 4, first);
      // id 4 predates metadata backfill. An omitted isValid on other old rows remains visible.
      sql.exec(`UPDATE documents SET body=json_set(body,'$.isValid',json('false')),
        is_valid=CASE WHEN id=printf('%024x',4) THEN NULL ELSE 0 END
        WHERE collection=? AND id >= printf('%024x',3)`, collection);
    }
  });
  const visible = await send("/api/v1/entries/sgv.json?count=2", name);
  expect((await visible.json<{date: number}[]>()).map(r => r.date)).toEqual([first + 2 * 60_000, first + 60_000]);
  const deleted = await send("/api/v2/entries.json?find[isValid]=FALSE", name);
  expect((await deleted.json<{date: number}[]>()).map(r => r.date)).toEqual([first + 4 * 60_000, first + 3 * 60_000]);
  for (const collection of ["entries", "devicestatus", "treatments"]) {
    for (const filter of ["", "&find[isValid]=false", "&find[isValid][$ne]=false"]) {
      const route = `/api/v1/count/${collection}/where?find[date][$gte]=${first}${filter}`;
      expect(await (await send(route, name)).json(), route).toEqual([{ _id: null, count: 2 }]);
    }
  }
});

it("measures complete HTTP reads against 12000 stored entries and 12000 device records", async () => {
  const name = "count-quota-" + crypto.randomUUID();
  const reports = await runInDurableObject(env.ENTRY_STORE.getByName(name), async (instance, state) => {
    const first = Date.now() - 12010 * 60_000;
    seed(state.storage.sql, "entries", 12_000, first);
    seed(state.storage.sql, "devicestatus", 12_000, first);
    let rpc: string[] = [];
    const forward = new Proxy(instance, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        rpc.push(String(key));
        return Reflect.apply(value, target, args);
      };
    } });
    const configured = { ...allowed, ENTRY_STORE: { getByName: () => forward } } as unknown as Runtime;
    const page = (n: number) => `find[date][$gt]=${first}&find[date][$lte]=${first + n * 60_000}`;
    const samples = [
      ["explicit1000", "entries.json?" + page(1000) + "&count=1000"],
      ["zero1000", "entries.json?" + page(1000) + "&count=0"],
      ["zero1001", "entries.json?" + page(1001) + "&count=0"],
      ["zero12000", "entries.json?" + page(12000) + "&count=0"],
      ["zeroDefault", "entries.json?count=0"],
      ["explicitOne", "entries.json?count=1"],
      ["leadingOne", "entries.json?count=1?opaque"],
      ["invalid", "entries.json?count=abc"],
      ["narrowDevice", "devicestatus?find[created_at][$gt]=2020&find[created_at][$lt]=2040&count=0"],
      ["repeatDevice", "devicestatus?find[created_at][$gt]=2020&find[created_at][$lt]=2040&count=0"],
      ["oldDateString", `entries.json?find[dateString][$gte]=${new Date(first + 10 * 60_000).toISOString()}&find[dateString][$lt]=${new Date(first + 13 * 60_000).toISOString()}&count=0`],
      ["allTombstones", "entries.json?" + page(12000) + "&count=0"],
      ["repeatTombstones", "entries.json?" + page(12000) + "&count=0"],
      ["shrunkWindow", "entries.json?" + page(12000) + "&count=0"],
    ] as const;
    const results = [];
    for (const [label, path] of samples) {
      if (label === "allTombstones") {
        state.storage.sql.exec(`UPDATE documents SET body=json_set(body,'$.isValid',json('false')), is_valid=0
          WHERE collection='entries'`);
      }
      if (label === "shrunkWindow") {
        state.storage.sql.exec("DELETE FROM documents WHERE collection='entries' AND sort_time > ?", first + 2 * 60_000);
      }
      rpc = [];
      const { measurement, value } = await measureDiagnosticRead(state.storage.sql, "getEntriesJson", async () => {
        const result = await send("/api/v1/" + path, name, configured);
        const body = await result.json();
        return { status: result.status, returned: Array.isArray(body) ? body.length : null };
      }, crypto.randomUUID());
      expect(measurement.complete).toBe(true);
      results.push({ label, ...value, http: 1, rpc: [...rpc], reads: measurement.rowsRead, writes: measurement.rowsWritten });
    }
    return results;
  });
  console.log("V1_COUNT_QUOTA=" + JSON.stringify(reports));
  expect(reports.map(row => row.status)).toEqual([200, 200, 413, 413, 200, 200, 200, 400, 413, 413, 200, 413, 413, 200]);
  expect(reports.map(row => row.returned)).toEqual([1000, 1000, null, null, 10, 1, 1, null, null, null, 3, null, null, 0]);
  expect(reports.every(row => row.rpc.length <= 2 && row.writes === 0)).toBe(true);
  expect(reports[7]!.rpc).toEqual([]);
  expect(reports[3]!.reads).toBeLessThan(5100);
  expect(reports[10]!.reads).toBeLessThan(40);
  expect(reports[11]!.reads).toBeLessThan(5100);
  expect(reports[12]!.reads).toBeLessThan(20);
  expect(reports[13]!.reads).toBeLessThan(20);
  expect(reports[8]!.reads).toBeLessThan(5100);
  expect(reports[9]!.reads).toBeLessThan(20);
}, 60_000);
