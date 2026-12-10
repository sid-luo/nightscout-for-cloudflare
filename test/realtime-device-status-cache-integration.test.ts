import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { EntryStore } from "../src/entry-store";

describe("incremental device status loader", () => {
  it("filters older null-validity metadata from default reads, snapshots and alert inputs", async () => {
    const stub = env.ENTRY_STORE.getByName(`ds-old-validity-${crypto.randomUUID()}`);
    const now = Date.now();
    await runInDurableObject(stub, async (instance: EntryStore, state) => {
      for (const deleted of [true, false]) {
        const at = now - (deleted ? 100 : 200);
        const id = deleted ? "000000000000000000000010" : "000000000000000000000020";
        for (const collection of ["entries", "devicestatus"]) {
          const body = { _id: id, date: at, created_at: new Date(at).toISOString(), type: "sgv", sgv: deleted ? 50 : 110,
            device: id, uploaderBattery: deleted ? 5 : 80, ...(deleted ? { isValid: false } : {}) };
          state.storage.sql.exec(`INSERT INTO documents(collection,id,sort_time,created_at,updated_at,body)
            VALUES (?,?,?,?,?,?)`, collection, id, at, at, at, JSON.stringify(body));
        }
      }
      const legacy = (query: string) => instance.getLegacyDeviceStatusQueryJson(query).then(JSON.parse);
      expect(await legacy("?count=1")).toMatchObject([{ uploaderBattery: 80 }]);
      expect(await legacy("?find[isValid]=false&count=1")).toMatchObject([{ uploaderBattery: 5 }]);
      expect(await instance.getSgvEntries(1)).toMatchObject([{ sgv: 110 }]);
      const internal = instance as unknown as {
        realtimeSnapshot(at: number): { sgvs: unknown[]; devicestatus: unknown[] };
        automaticNotificationData(at: number, runtime: object): { devicestatus: unknown[] };
      };
      const snapshot = internal.realtimeSnapshot(now);
      expect(snapshot.sgvs).toHaveLength(1);
      expect(snapshot.devicestatus).toHaveLength(1);
      expect(internal.automaticNotificationData(now, { upbat: true }).devicestatus).toHaveLength(1);
    });
  });

  it("matches fresh raw and root snapshots across mutations and a failed transaction", async () => {
    const stub = env.ENTRY_STORE.getByName(`ds-cache-${crypto.randomUUID()}`);
    const now = Date.now();
    await runInDurableObject(stub, async (instance: EntryStore) => {
      const internal = instance as unknown as {
        realtimeSnapshot: (at: number, frame?: boolean, mode?: string) => { devicestatus: unknown[] };
        realtimeDeviceStatusQueries: { clear: () => void };
        realtime: { recordApi3StorageMutationInTransaction: (event: unknown) => void };
      };
      const options = { canCreate: true, canUpdate: true, actor: null, ifUnmodifiedSince: null, emitRealtime: true };
      const document = (identifier: string, date: number, battery = 80) => ({
        identifier, date, utcOffset: 0, app: "synthetic", device: "synthetic-phone", uploaderBattery: battery,
      });
      const create = (id: string, date: number, battery = 80) => instance.api3CreateDocument(
        "devicestatus", JSON.stringify(document(id, date, battery)), JSON.stringify(options));
      const verify = (at = now) => {
        for (const mode of ["root", "ddata"]) {
          const cached = internal.realtimeSnapshot(at, false, mode);
          internal.realtimeDeviceStatusQueries.clear();
          expect(internal.realtimeSnapshot(at, false, mode)).toEqual(cached);
        }
      };
      verify();
      expect(JSON.parse(await create("recent", now - 300_000))).toMatchObject({ ok: true });
      verify();
      expect(JSON.parse(await create("history", now - 30 * 86400_000))).toMatchObject({ ok: true });
      verify();
      expect(JSON.parse(await create("future", now + 300_000))).toMatchObject({ ok: true });
      verify();
      expect(JSON.parse(await create("recent", now - 300_000, 70))).toMatchObject({ ok: true });
      verify();
      const old = internal.realtime.recordApi3StorageMutationInTransaction;
      internal.realtime.recordApi3StorageMutationInTransaction = () => {
        internal.realtimeSnapshot(now);
        throw new Error("synthetic rollback");
      };
      try {
        expect(JSON.parse(await create("failed", now - 100))).toMatchObject({ ok: false });
      } finally {
        internal.realtime.recordApi3StorageMutationInTransaction = old;
      }
      verify();
      expect(internal.realtimeSnapshot(now, false, "ddata").devicestatus).toHaveLength(2);
      expect(JSON.parse(await instance.getLegacyDeviceStatusQueryJson("?find[device]=synthetic-phone&count=10"))).toHaveLength(3);
      expect((await instance.api3DeleteDocument("devicestatus", "recent", false, null)).deleted).toBe(true);
      verify();
      for (const search of ["?count=10", "?find[device]=synthetic-phone&count=10", "?sort[date]=-1&count=10"]) {
        const rows = JSON.parse(await instance.getLegacyDeviceStatusQueryJson(search)) as { identifier: string }[];
        expect(rows.map(row => row.identifier).sort()).toEqual(["future", "history"]);
      }
      expect(JSON.parse(await instance.getLegacyDeviceStatusQueryJson("?find[isValid]=false"))).toMatchObject([
        { identifier: "recent", isValid: false },
      ]);
      const replacement = JSON.parse(await instance.api3ReplaceDocument("devicestatus", "future",
        JSON.stringify(document("future", now + 300_000, 50)), JSON.stringify(options)));
      expect(replacement).toMatchObject({ ok: true });
      verify();
      verify(now + 25 * 3600_000);
      verify(now - 3600_000);
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, (instance: EntryStore) => {
      const internal = instance as unknown as {
        realtimeSnapshot: (at: number, frame: boolean, mode: string) => { devicestatus: unknown[] };
      };
      expect(internal.realtimeSnapshot(now, false, "ddata").devicestatus).toHaveLength(1);
    });
  });
});
