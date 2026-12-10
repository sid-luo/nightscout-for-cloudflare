import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { SqliteDocumentRepository } from "../src/document-repository";

it("keeps legacy write and websocket retry reads bounded by matching treatment keys", async () => {
  const store = env.ENTRY_STORE.getByName(`15.0.9-sync-${crypto.randomUUID()}`);
  const costs = await runInDurableObject(store, (_instance, { storage }) => {
    const repo = new SqliteDocumentRepository(storage);
    const { sql } = storage;
    const execute = sql.exec.bind(sql);
    execute(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 5000)
      INSERT INTO documents(collection,id,body,sort_time,created_at,updated_at,fallback_key)
      SELECT 'treatments',printf('%024x',n),json_object('created_at','2020-01-01','eventType','Note'),
        n,n,n,'["2020-01-01","Note"]' FROM numbers`);
    const costs: Record<string, { reads: number; writes: number }> = {};
    let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...bindings) => {
      const cursor = execute(statement, ...bindings);
      cursors.push(cursor);
      return cursor;
    });
    function measure<T>(name: string, fn: () => T, maxReads = 50) {
      cursors = [];
      const result = fn();
      costs[name] = { reads: cursors.reduce((n, c) => n + c.rowsRead, 0), writes: cursors.reduce((n, c) => n + c.rowsWritten, 0) };
      expect(costs[name].reads, name).toBeLessThan(maxReads);
      return result;
    }
    const at = Date.parse("2025-01-01T10:00:00Z");
    const doc = { eventType: "Meal Bolus", created_at: new Date(at).toISOString(), carbs: 10 };
    try {
      const one = measure("v1Insert", () => repo.upsertTreatment(doc));
      const retry = measure("v1Retry", () => repo.upsertTreatment(doc));
      expect(retry.document._id).toBe(one.document._id);
      const other = measure("v1SecondDose", () => repo.upsertTreatment({ ...doc, carbs: 11 }));
      expect(other.document._id).not.toBe(one.document._id);
      const socket = { ...doc, syncIdentifier: "loop-a", _id: "legacy-loop-id" };
      const added = measure("wsInsert", () => repo.addWebsocketRootDocument("treatments", socket, at));
      expect(added.changed).toBe(true);
      const same = measure("wsRetry", () => repo.addWebsocketRootDocument("treatments", { ...socket, carbs: 20 }, at));
      expect(same.changed).toBe(false);
      expect(costs.wsRetry!.writes).toBe(0);
      const another = measure("wsDistinctIdentity", () => repo.addWebsocketRootDocument(
        "treatments", { ...doc, syncIdentifier: "loop-b" }, at,
      ));
      expect(another.changed).toBe(true);
      const otherType = measure("wsDifferentType", () => repo.addWebsocketRootDocument(
        "treatments", { ...doc, created_at: new Date(at + 1000).toISOString(), eventType: "Carb Correction" }, at,
      ));
      expect(otherType.documents[0]!.eventType).toBe("Carb Correction");
      expect(measure("v3PatchLegacyId", () => repo.patchTreatment("legacy-loop-id", { notes: "v3 edit" }))?.document.notes).toBe("v3 edit");
      const removed = measure("v3DeleteLegacyId", () => repo.deleteTreatment("legacy-loop-id"));
      expect(removed.deleted).toBe(true);
      expect(repo.treatmentHistory({ since: Number(removed.srvModified) - 1 })[0]).toMatchObject({
        identifier: "legacy-loop-id", isValid: false,
      });
      expect(repo.addWebsocketRootDocument("treatments", { ...doc, syncIdentifier: "loop-a" }, at).changed).toBe(true);
      const nsclient = { ...doc, NSCLIENT_ID: "nsclient-1" };
      const firstNs = measure("wsNsClientNewGlobalLookup", () => repo.addWebsocketRootDocument("treatments", nsclient, at), 5100);
      expect(firstNs.changed).toBe(true);
      // The 15.0.8 adapter searched the whole collection for this same
      // NSClient retry. Compare its actual cursor against the indexed path.
      const before = measure("pass4WsNsClientRetry", () => sql.exec<{ id: string }>(
        `SELECT * FROM documents WHERE collection = ? AND json_extract(body, '$.NSCLIENT_ID') IS ?
         ORDER BY created_at ASC, id ASC LIMIT 1`, "treatments", nsclient.NSCLIENT_ID,
      ).one(), 5100);
      expect(before.id).toBe(firstNs.documents[0]!._id);
      const retryNs = measure("wsNsClientRetry", () => repo.addWebsocketRootDocument("treatments", nsclient, at));
      expect(retryNs.changed).toBe(false);
      expect(retryNs.documents[0]!._id).toBe(firstNs.documents[0]!._id);
      const changedTime = repo.addWebsocketRootDocument("treatments", {
        ...nsclient, created_at: new Date(at + 86_400_000).toISOString(),
      }, at);
      expect(changedTime.changed).toBe(false);
      expect(changedTime.documents[0]!._id).toBe(firstNs.documents[0]!._id);
      return costs;
    } finally { spy.mockRestore(); }
  });
  expect(costs).toMatchInlineSnapshot(`
    {
      "pass4WsNsClientRetry": {
        "reads": 5008,
        "writes": 0,
      },
      "v1Insert": {
        "reads": 2,
        "writes": 18,
      },
      "v1Retry": {
        "reads": 6,
        "writes": 12,
      },
      "v1SecondDose": {
        "reads": 5,
        "writes": 17,
      },
      "v3DeleteLegacyId": {
        "reads": 5,
        "writes": 16,
      },
      "v3PatchLegacyId": {
        "reads": 6,
        "writes": 16,
      },
      "wsDifferentType": {
        "reads": 10,
        "writes": 17,
      },
      "wsDistinctIdentity": {
        "reads": 12,
        "writes": 17,
      },
      "wsInsert": {
        "reads": 10,
        "writes": 17,
      },
      "wsNsClientNewGlobalLookup": {
        "reads": 5017,
        "writes": 17,
      },
      "wsNsClientRetry": {
        "reads": 8,
        "writes": 0,
      },
      "wsRetry": {
        "reads": 4,
        "writes": 0,
      },
    }
  `);
});

it("deletes every persisted form of a legacy id while protecting a different identifier", async () => {
  const stub = env.ENTRY_STORE.getByName(`treatment-legacy-delete-${crypto.randomUUID()}`);
  await runInDurableObject(stub, (_instance, { storage }) => {
    const repo = new SqliteDocumentRepository(storage);
    let at = Date.parse("2024-07-10T08:00:00Z");
    function add(id: string, identifier?: string | null | boolean | number | string[]) {
      at += 60_000;
      return repo.addWebsocketRootDocument("treatments", {
        _id: id, eventType: "Note", created_at: new Date(at).toISOString(), ...(identifier === undefined ? {} : { identifier }),
      }, at).documents[0]!;
    }
    for (const [n, empty] of [undefined, null, "", false, 0].entries()) {
      const identity = `custom-${n}`;
      const legacy = add(identity, empty);
      const modern = add(`v3-${n}`, identity);
      expect(repo.findTreatmentByIdentifier(identity)?.identifier).toBe(identity);
      expect(repo.deleteTreatment(identity).deleted).toBe(true);
      const rows = storage.sql.exec<{ id: string; is_valid: number }>(
        "SELECT id,is_valid FROM documents WHERE collection = 'treatments' AND id IN (?,?) ORDER BY id",
        String(legacy._id), String(modern._id),
      ).toArray();
      expect(rows).toEqual([{ id: identity, is_valid: 0 }, { id: String(modern._id), is_valid: 0 }]);
      expect(repo.deleteTreatment(identity, true).deleted).toBe(true);
      expect(repo.findTreatmentByIdentifier(identity, true)).toBeNull();
      expect(repo.findTreatmentById(String(modern._id), true)).toBeNull();
    }
    for (const identifier of ["distinct", ["", "client"]]) {
      const row = add(`own-${at}`, identifier);
      expect(repo.deleteTreatment(String(row._id)).deleted).toBe(false);
      expect(repo.findTreatmentById(String(row._id))).toBeTruthy();
    }
  });
});


it("adopts one matching v1 dose and keeps ambiguous or crowded timestamp buckets separate", async () => {
  const stub = env.ENTRY_STORE.getByName(`treatment-adoption-${crypto.randomUUID()}`);
  await runInDurableObject(stub, (_instance, { storage }) => {
    const repo = new SqliteDocumentRepository(storage);
    const base = { eventType: "Meal Bolus", created_at: "2025-07-10T09:00:00.000Z" };
    const first = repo.upsertTreatment({ ...base, carbs: 10 });
    const second = repo.upsertTreatment({ ...base, carbs: 20 });
    expect(repo.createTreatment({ ...base, identifier: "unrelated", carbs: 15 }).created).toBe(true);
    const adopted = repo.createTreatment({ ...base, identifier: "correct-dose", carbs: 20 });
    expect(adopted.deduplicatedIdentifier).toBe(second.document._id);
    expect(repo.findTreatmentById(String(first.document._id))?.identifier).toBe(first.document._id);
    const crowded = { ...base, created_at: "2025-07-10T10:00:00.000Z" };
    for (let carbs = 1; carbs <= 9; carbs++) repo.upsertTreatment({ ...crowded, carbs });
    expect(repo.createTreatment({ ...crowded, identifier: "crowded", carbs: 5 }).created).toBe(true);
    expect(repo.createTreatment({ ...crowded, identifier: "crowded", carbs: 5 }).deduplicated).toBe(true);
  });
});
