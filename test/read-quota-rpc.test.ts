import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type { EntryStore } from "../src/entry-store";
import worker from "../src/index";

const READ_QUOTA = "Exceeded allowed rows read in Durable Objects free tier.";
const WRITE_QUOTA = "Exceeded allowed rows written in Durable Objects free tier.";

function httpEnvironment(store: object): Parameters<typeof worker.fetch>[1] {
  return { ASSETS: env.ASSETS, ENTRY_STORE: { getByName: () => store } } as unknown as
    Parameters<typeof worker.fetch>[1];
}

it.each([
  ["GET", "entries", "api3QueryCollection", READ_QUOTA, "storage_read_quota_exceeded"],
  ["HEAD", "devicestatus", "api3QueryCollection", READ_QUOTA, "storage_read_quota_exceeded"],
  ["POST", "entries", "api3CreateDocument", WRITE_QUOTA, "storage_write_quota_exceeded"],
  ["GET", "treatments", "resolveHttpAuthorizationJson", READ_QUOTA, "storage_read_quota_exceeded"],
])("returns a retryable HTTP %s /api/v3/%s when %s reaches quota", async (method, collection, rpc, message, code) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-07-25T23:59:30Z"));
  const fail = vi.fn(async () => { throw new Error(message); });
  try {
    const response = await worker.fetch(new Request(`https://example.test/api/v3/${collection}`, {
      method,
      headers: { Authorization: "Bearer synthetic", "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ date: Date.now(), sgv: 100, type: "sgv" }) } : {}),
    }), httpEnvironment({
      resolveHttpAuthorizationJson: async () => JSON.stringify({
        admin: false, defaults: false, authorized: { sub: "reader", permissionGroups: [["*"]] },
      }),
      [rpc]: fail,
    }));
    expect(fail).toHaveBeenCalledOnce();
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    if (method === "HEAD") expect(await response.text()).toBe("");
    else expect(await response.json()).toMatchObject({ error: { code } });
  } finally {
    clock.mockRestore();
  }
});

it.each([
  ["POST", "createDocuments", WRITE_QUOTA, "storage_write_quota_exceeded"],
  ["PUT", "saveDocuments", READ_QUOTA, "storage_read_quota_exceeded"],
  ["POST", "createDocuments", "synthetic database failure", null],
] as const)("preserves HTTP subject %s error classification for %s: %s", async (method, rpc, message, code) => {
  const stub = env.ENTRY_STORE.getByName(`quota-subject-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: EntryStore) => {
    const fail = vi.spyOn(instance, rpc).mockRejectedValue(new Error(message));
    try {
      const response = await worker.fetch(new Request("https://example.test/api/v2/authorization/subjects", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ _id: "a".repeat(24), name: "quota", roles: ["readable"] }),
      }), httpEnvironment({
        resolveHttpAuthorizationJson: async () => JSON.stringify({ admin: true, authorized: null, defaults: false }),
        createAuthorizationSubjects: instance.createAuthorizationSubjects.bind(instance),
        saveAuthorizationSubjects: instance.saveAuthorizationSubjects.bind(instance),
      }));
      expect(fail).toHaveBeenCalledOnce();
      if (code === null) {
        expect(response.status).toBe(500);
        expect(response.headers.has("Retry-After")).toBe(false);
        expect(await response.json()).toMatchObject({ message: "Mongo Error", description: "Authorization storage failure" });
      } else {
        expect(response.status).toBe(503);
        expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect(await response.json()).toMatchObject({ error: { code } });
      }
    } finally {
      fail.mockRestore();
    }
  });
});

it("preserves platform read-quota errors through API3 reads and writes for HTTP classification", async () => {
  const stub = env.ENTRY_STORE.getByName(`read-quota-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: EntryStore, state) => {
    const error = new Error("Exceeded allowed rows read in Durable Objects free tier.");
    const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(() => { throw error; });
    try {
      await expect(instance.api3QueryCollection("devicestatus")).rejects.toThrow(error.message);
      await expect(instance.api3CreateDocument("devicestatus", JSON.stringify({
        identifier: "quota-test", date: Date.now(), utcOffset: 0, app: "synthetic",
      }), JSON.stringify({ canCreate: true, canUpdate: true, actor: null, ifUnmodifiedSince: null, emitRealtime: true }))).rejects.toThrow(error.message);
    } finally { spy.mockRestore(); }
  });
});
