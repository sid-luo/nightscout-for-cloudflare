import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { parseLegacyEntryPayload } from "../src/model";

type Counts = { calls: number; reads: number; writes: number };
const secret = "synthetic-backfill-quotas";

// Read fully consumed cursors after each ordered-entry transaction. Holding
// every cursor for an entire 10,000-entry batch would distort the workload.
async function measure(storage: DurableObjectStorage, action: () => Promise<void>) {
  const sql = storage.sql;
  const execute = sql.exec.bind(sql);
  const transaction = storage.transactionSync.bind(storage);
  const byStatement = new Map<string, Counts>();
  const pending: { key: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  const flush = () => {
    for (const { key, cursor } of pending) {
      const group = byStatement.get(key) ?? { calls: 0, reads: 0, writes: 0 };
      group.calls++;
      group.reads += cursor.rowsRead;
      group.writes += cursor.rowsWritten;
      byStatement.set(key, group);
    }
    pending.length = 0;
  };
  sql.exec = <T extends Record<string, SqlStorageValue>>(statement: string, ...bindings: SqlStorageValue[]) => {
    const cursor = execute<T>(statement, ...bindings);
    const match = /^(INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/i.exec(statement.trim());
    const key = match ? match[1] + " " + match[2] : "queries";
    pending.push({ key, cursor });
    return cursor;
  };
  storage.transactionSync = (callback) => {
    try { return transaction(callback); } finally { flush(); }
  };
  try {
    await action();
    flush();
    const totals = { calls: 0, reads: 0, writes: 0 };
    for (const group of byStatement.values()) {
      totals.calls += group.calls;
      totals.reads += group.reads;
      totals.writes += group.writes;
    }
    return { ...totals, byStatement: Object.fromEntries(byStatement) };
  } finally {
    sql.exec = execute;
    storage.transactionSync = transaction;
  }
}

it.each([2900, 10_000])("measures first and repeated JugGluco uploads of %i entries", async (count) => {
  const tenant = `backfill-budget-${crypto.randomUUID()}`;
  const metrics = await runInDurableObject(env.ENTRY_STORE.getByName(tenant), async (instance, state) => {
    const first = Math.floor(Date.now() / 1000) * 1000 - count * 300_000;
    const payload = Array.from({ length: count }, (_, i) => {
      const date = first + i * 300_000;
      return { type: "sgv", device: "Libre3Synthetic", dateString: new Date(date).toISOString(), date,
        sgv: 120, delta: -1.251, direction: "Flat", noise: 1, filtered: 120_000, unfiltered: 120_000, rssi: 100 };
    });
    const body = JSON.stringify(payload);
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(secret));
    const headers = { "api-secret": Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""),
      "Content-Type": "application/json" };
    let rpc: string[] = [];
    const configured = { ...env, API_SECRET: secret, ENTRY_STORE: { getByName: () => new Proxy(instance, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          rpc.push(String(key));
          return Reflect.apply(value, target, args);
        };
      },
    }) } } as unknown as Parameters<typeof worker.fetch>[1];
    const upload = async (replay: boolean) => {
      rpc = [];
      const measured = await measure(state.storage, async () => {
        const result = await worker.fetch(new Request(`https://synthetic.invalid/api/v1/entries?tenant=${tenant}`, {
          method: "POST", headers, body,
        }), configured);
        expect(result.status).toBe(200);
        const rows = await result.json<{ date: number; _id?: string }[]>();
        expect(rows).toHaveLength(count);
        expect(rows.every((row, i) => row.date === payload[i]!.date && (Boolean(row._id) === !replay))).toBe(true);
      });
      return { httpRequests: 1, rpc, ...measured };
    };
    const initial = await upload(false);
    const replay = await upload(true);
    const stored = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE collection='entries' AND revision=2").one().n;
    expect(stored).toBe(count);
    for (const operation of ["create", "replace"]) {
      expect(state.storage.sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM document_changes WHERE collection='entries' AND operation=?", operation,
      ).one().n).toBe(count);
    }
    return { count, inputBytes: body.length, stored, initial, replay };
  });
  expect(metrics.initial.rpc).toEqual(["resolveHttpAuthorizationJson", "putEntriesJson"]);
  expect(metrics.replay.rpc).toEqual(metrics.initial.rpc);
  // Per reading, the canonical update costs two rows including its index,
  // the change record costs three, and rescheduling debounce costs up to two.
  // Allow one leading/trailing task at the request boundary.
  expect(metrics.replay.writes).toBeLessThanOrEqual(7 * count + 10);
  expect(metrics.replay.byStatement["UPDATE documents"]?.writes).toBeLessThanOrEqual(2 * count);
  expect(metrics.replay.byStatement["INSERT INTO entries"]).toBeUndefined();
  console.log("LEGACY_BACKFILL_QUOTA=" + JSON.stringify(metrics));
}, 90_000);

it("repairs stale metadata and absent or incorrect shadow rows on otherwise identical uploads", async () => {
  const stub = env.ENTRY_STORE.getByName(`legacy-replay-repair-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance, state) => {
    const date = Date.now() - 300_000;
    const entries = parseLegacyEntryPayload([0, 1].map(i => ({ date: date + i, sgv: 110 + i })));
    const first = await instance.putEntries(entries);
    const [missing, stale] = JSON.parse(first.entriesJson) as { _id: string }[];
    const { sql } = state.storage;
    sql.exec("DELETE FROM entries WHERE id=?", missing!._id);
    sql.exec("UPDATE entries SET sgv=222 WHERE id=?", stale!._id);
    sql.exec("UPDATE documents SET effective_modified=NULL, identifier_present=1, srv_metadata_version=0 WHERE collection='entries' AND id=?", stale!._id);
    const retry = await instance.putEntries(entries);
    expect(retry).toMatchObject({ inserted: 0, duplicates: 2 });
    expect(sql.exec("SELECT id, sgv FROM entries ORDER BY date").toArray()).toEqual([
      { id: missing!._id, sgv: 110 }, { id: stale!._id, sgv: 111 },
    ]);
    expect(sql.exec(
      "SELECT revision, effective_modified, identifier_present, srv_metadata_version FROM documents WHERE collection='entries' AND id=?",
      stale!._id,
    ).one()).toEqual({ revision: 2, effective_modified: date + 1, identifier_present: 0, srv_metadata_version: 1 });
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM document_changes WHERE collection='entries'").one().n).toBe(4);
  });
});

it("updates a corrected legacy reading without rewriting unchanged scalar indexes", async () => {
  const tenant = `legacy-correction-${crypto.randomUUID()}`;
  const count = 96;
  const metrics = await runInDurableObject(env.ENTRY_STORE.getByName(tenant), async (instance, state) => {
    const now = Date.now(), first = now - count * 300_000;
    const payload = Array.from({ length: count }, (_, index) => {
      const date = first + index * 300_000;
      return { type: "sgv", date, dateString: new Date(date).toISOString(), sgv: 110, direction: "Flat" };
    });
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(secret));
    const headers = { "api-secret": Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""), "Content-Type": "application/json" };
    const configured = { ...env, API_SECRET: secret, ENTRY_STORE: { getByName: () => instance } } as unknown as Parameters<typeof worker.fetch>[1];
    const upload = (body: unknown, expected: number) => measure(state.storage, async () => {
      const response = await worker.fetch(new Request(`https://synthetic.invalid/api/v1/entries?tenant=${tenant}`, {
        method: "POST", headers, body: JSON.stringify(body),
      }), configured);
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveLength(expected);
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const initial = await upload(payload, count);
      clock.mockReturnValue(now + 100);
      const exact = await upload(payload, count);
      clock.mockReturnValue(now + 200);
      const updated = payload.map(entry => ({ ...entry, sgv: 120, direction: "SingleUp" }));
      const correction = await upload(updated, count);
      const sameTick = await upload(updated, count);
      const sql = state.storage.sql;
      expect(sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM documents WHERE collection='entries' AND revision=4 AND json_extract(body,'$.sgv')=120",
      ).one().n).toBe(count);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE sgv=120 AND direction='SingleUp'").one().n).toBe(count);
      expect(sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM document_changes WHERE collection='entries' AND json_extract(body,'$.sgv')=110",
      ).one().n).toBe(count * 2);

      // Same sysTime with corrected numeric date and identifier changes indexed
      // metadata as well as the body. Read the retained ID through both tables.
      const changedDate = first + 30_000;
      await upload([{ ...updated[0], date: changedDate, identifier: "synthetic-correction" }], 1);
      const row = sql.exec<{ id: string }>(`SELECT id FROM documents WHERE collection='entries'
        AND sort_time=? AND effective_modified=? AND identifier_present=1 AND identifier=? AND revision=5`,
        changedDate, changedDate, "synthetic-correction").one();
      expect(sql.exec("SELECT date, identifier FROM entries WHERE id=?", row.id).one()).toEqual({
        date: changedDate, identifier: "synthetic-correction",
      });
      return { initial, exact, correction, sameTick };
    } finally { clock.mockRestore(); }
  });
  console.log("LEGACY_CORRECTION_QUOTA=" + JSON.stringify({ count, ...metrics }));
  expect(metrics.correction.writes).toBeLessThanOrEqual(9 * count + 2);
  expect(metrics.correction.byStatement["UPDATE documents"]?.writes).toBeLessThanOrEqual(5 * count);
  expect(metrics.correction.byStatement["UPDATE entries"]?.writes).toBe(count);
  expect(metrics.sameTick.byStatement["UPDATE documents"]?.writes).toBe(count);
});
