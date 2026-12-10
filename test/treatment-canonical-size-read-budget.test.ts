import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { packSqlRow, PACKED_SQL_ROW_SHARED_BYTES } from "../src/realtime/raw-row-codec";
import type { EntryStore } from "../src/entry-store";

interface Row extends Record<string, SqlStorageValue> { id: string; body: string; sort_time: number }
interface Internal {
  pluginPropertyContext(now: number): { treatments: unknown[] };
  boundedTreatmentQueries: {
    clear(): void;
    read(key: string, lower: number, upper: number, load: () => Iterable<Row>, nextFuture: () => number): IterableIterator<Row>;
    entries: Map<string, { bytes: number; rows: Row[]; lower: number; upper: number }>;
    bytes: number;
  };
  realtimeEntryQueries: { clear(): void };
  realtimeDeviceStatusQueries: { clear(): void };
  recentTreatmentQueries: { clear(): void };
  realtimeAuxiliaryQueries: Record<string, { clear(): void }>;
}

describe("canonical treatment body cache size and repeated read budget", () => {
  it("fits compact, mixed and entirely server-stamped Notes in the treatment window cache", async () => {
    const reports = [];
    for (const canonicalCount of [0, 144, 1000]) {
      const stub = env.ENTRY_STORE.getByName(`treatment-canonical-size-${canonicalCount}-${crypto.randomUUID()}`);
      const report = await runInDurableObject(stub, async (instance: EntryStore, state) => {
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        const internal = instance as unknown as Internal;
        const cache = internal.boundedTreatmentQueries;
        try {
          expect(await instance.createLegacyTreatments(JSON.stringify([{
            _id: "f".repeat(24), eventType: "Note", created_at: new Date(now).toISOString(),
          }]))).toMatchObject({ ok: true });
          const source = state.storage.sql.exec<Row>(
            "SELECT id, body, sort_time FROM documents WHERE collection = 'treatments' LIMIT 1",
          ).one();
          const canonical = JSON.parse(source.body) as Record<string, unknown>;
          let storedBodyBytes = 0;
          let rawRowBudget = 0;
          let packedRowBudget = 0;
          let usesDictionary = false;
          state.storage.transactionSync(() => {
            state.storage.sql.exec("DELETE FROM documents WHERE collection = 'treatments'");
            for (let n = 0; n < 1000; n++) {
              const at = now - (1000 - n) * 60_000;
              const id = n.toString(16).padStart(24, "0");
              const document = n >= 1000 - canonicalCount
                ? { ...canonical, _id: id, created_at: new Date(at).toISOString() }
                : { _id: id, created_at: new Date(at).toISOString(), eventType: "Note" };
              const row = { id, body: JSON.stringify(document), sort_time: at };
              const packed = packSqlRow(row)!;
              packedRowBudget += packed.bytes;
              rawRowBudget += packSqlRow(row, false)!.bytes;
              usesDictionary ||= packed.compressedBody !== undefined;
              storedBodyBytes += row.body.length * 2;
              state.storage.sql.exec(`INSERT INTO documents
                (collection,id,body,sort_time,created_at,updated_at)
                VALUES('treatments',?,?,?,?,?)`, id, row.body, at, at, at);
            }
          });
          // The public response has its own byte/node cutoff. A dense window
          // may return fewer items even when every one of its 1000 raw SQL
          // rows is cached. Preserve exactly the uncached reader's output.
          const bypass = vi.spyOn(cache, "read").mockImplementation((_key, _lower, _upper, load) =>
            load()[Symbol.iterator]() as IterableIterator<Row>);
          let expectedTreatments: unknown[];
          try { expectedTreatments = internal.pluginPropertyContext(now).treatments; }
          finally { bypass.mockRestore(); }
          // SQL fixture changes intentionally bypass production write hooks.
          cache.clear();
          internal.realtimeEntryQueries.clear();
          internal.realtimeDeviceStatusQueries.clear();
          internal.recentTreatmentQueries.clear();
          for (const auxiliary of Object.values(internal.realtimeAuxiliaryQueries)) auxiliary.clear();
          const execute = state.storage.sql.exec.bind(state.storage.sql);
          const repeats = [];
          let previous: unknown;
          for (let repeat = 0; repeat < 3; repeat++) {
            const captured: { sql: string; bindings: SqlStorageValue[];
              cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
            const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation((sql, ...bindings) => {
              const cursor = execute(sql, ...bindings);
              captured.push({ sql, bindings, cursor });
              return cursor;
            });
            let result: { treatments: unknown[] };
            try { result = internal.pluginPropertyContext(now); }
            finally { spy.mockRestore(); }
            expect(result.treatments).toEqual(expectedTreatments);
            if (canonicalCount < 1000) expect(result.treatments).toHaveLength(1000);
            if (repeat > 0) expect(result).toEqual(previous);
            previous = result;
            const treatmentSql = captured.filter(({ sql }) => sql.includes("collection = 'treatments'"));
            const fullWindow = treatmentSql.filter(({ sql }) => sql.includes("LIMIT 1000"));
            repeats.push({ repeat,
              reads: captured.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
              treatmentReads: treatmentSql.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
              fullWindowReads: fullWindow.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
              dataSql: treatmentSql.map(({ sql, cursor }) => ({
                sql: sql.replace(/\s+/g, " ").trim(), reads: cursor.rowsRead,
              })),
              cache: { bytes: cache.bytes, ready: cache.entries.size > 0,
                entries: [...cache.entries].map(([key, entry]) => ({ key, bytes: entry.bytes,
                  rows: entry.rows.length, lower: entry.lower, upper: entry.upper })),
              },
            });
          }
          const fullKey = [...cache.entries.keys()].find(key => key.includes("LIMIT 1000"));
          if (fullKey === undefined) throw new Error("complete window was not retained");
          const expectedKeyBudget = 256 + 2 * fullKey.length;
          return { canonicalCount, compactCount: 1000 - canonicalCount,
            canonicalKeys: Object.keys(canonical).sort(), canonicalBody: source.body,
            sourceCanonicalBodyBytes: source.body.length * 2, storedBodyBytes,
            rawRowBudget, packedRowBudget, expectedKeyBudget,
            expectedFullWindowCacheBytes: expectedKeyBudget + (rawRowBudget + expectedKeyBudget <= 512 * 1024
              ? rawRowBudget : packedRowBudget + (usesDictionary ? PACKED_SQL_ROW_SHARED_BYTES : 0)),
            capBytes: 512 * 1024, repeats };
        } finally { clock.mockRestore(); }
      });
      reports.push(report);
    }
    console.info(`TREATMENT_CANONICAL_SIZE_READ_BUDGET=${JSON.stringify(reports)}`);
    for (const report of reports) {
      expect(report.repeats[0]!.fullWindowReads).toBeGreaterThan(0);
      const full = report.repeats[0]!.cache.entries.find(entry => entry.key.includes("LIMIT 1000"));
      expect(full?.rows).toBe(1000);
      expect(full?.bytes).toBe(report.expectedFullWindowCacheBytes);
      expect(report.rawRowBudget + report.expectedKeyBudget > report.capBytes).toBe(report.canonicalCount === 1000);
      expect(report.repeats[1]!.fullWindowReads, `canonical=${report.canonicalCount}`).toBe(0);
      expect(report.repeats[2]!.fullWindowReads, `canonical=${report.canonicalCount}`).toBe(0);
    }
  }, 30_000);
});
