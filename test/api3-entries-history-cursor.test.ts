import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import type { EntryStore } from "../src/entry-store";
import worker from "../src/index";

const cursorHeader = "X-NSCF-Next-Cursor";
const requestCursorHeader = "X-NSCF-History-Cursor";

async function jwt(instance: EntryStore, name: string, permissions: string[]) {
  const role = `${name}-role`;
  await instance.createDocuments("roles", JSON.stringify([{ name: role, permissions }]));
  await instance.createDocuments("subjects", JSON.stringify([{ name, roles: [role] }]));
  const subjects = JSON.parse(await instance.listDocuments("subjects")) as { name: string; accessToken: string }[];
  const subject = subjects.find(row => row.name === name)!;
  return JSON.parse(await instance.issueAccessJwt(subject.accessToken)).token as string;
}

function http(instance: EntryStore) {
  const calls: string[] = [];
  const store = new Proxy(instance, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return Reflect.apply(value, target, args);
      };
    },
  });
  const configured = { ...env, AUTH_DEFAULT_ROLES: "", ENTRY_STORE: { getByName: () => store } } as unknown as Parameters<typeof worker.fetch>[1];
  return async (path: string, headers: HeadersInit, body?: unknown) => {
    calls.length = 0;
    const response = await worker.fetch(new Request("https://example.test" + path, {
      headers, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    }), configured);
    return { response, calls: [...calls] };
  };
}

function history(since: number, cursor?: string, limit = 1) {
  const params = new URLSearchParams({ fields: "type,sgv,mbg", limit: String(limit) });
  if (cursor !== undefined) params.set("cursor", cursor);
  return `/api/v3/entries/history/${since}?${params}`;
}

it("pages past equal modification times and later API3 uploads with an older sample date", async () => {
  await runInDurableObject(env.ENTRY_STORE.getByName("entry-cursor-" + crypto.randomUUID()), async instance => {
    const send = http(instance);
    const token = await jwt(instance, "history-reader", ["api:entries:read", "api:entries:create"]);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode("nscf-test-secret-20260717"));
    const admin = { "api-secret": Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""),
      "Content-Type": "application/json" };
    const sample = Date.UTC(2026, 1, 7, 12, 0, 0, 123);
    const sgv = { type: "sgv", sgv: 107 };
    const mbg = { type: "mbg", mbg: 118 };
    expect((await send("/api/v1/entries", admin, [
      { ...sgv, _id: "bbbbbbbbbbbbbbbbbbbbbbbb", date: sample },
      { ...mbg, _id: "aaaaaaaaaaaaaaaaaaaaaaaa", date: sample },
    ])).response.status).toBe(200);

    async function page(since: number, cursor: string | undefined, expected: object[], modified: number | null,
      limit = 1, source: "query" | "header" = "query") {
      const requestHeaders = new Headers(headers);
      if (source === "header" && cursor !== undefined) requestHeaders.set(requestCursorHeader, cursor);
      const { response, calls } = await send(history(since, source === "query" ? cursor : undefined, limit), requestHeaders);
      expect(response.status).toBe(200);
      expect((await response.json<{ result: object[] }>()).result).toEqual(expected);
      expect(response.headers.get("ETag")).toBe(modified === null ? null : `W/"${modified}"`);
      expect(response.headers.get("Last-Modified")).toBe(modified === null ? null : new Date(modified).toUTCString());
      expect(calls).toEqual(["resolveHttpAuthorizationJson", cursor === undefined ? "api3CollectionHistory" : "api3EntriesHistoryPage"]);
      if (cursor !== undefined) {
        const exposed = response.headers.get("Access-Control-Expose-Headers")?.toLowerCase().split(/,\s*/);
        expect(exposed).toEqual(expect.arrayContaining(["etag", cursorHeader.toLowerCase()]));
      }
      const next = response.headers.get(cursorHeader);
      if (cursor !== undefined && expected.length === limit) expect(next).toBeTruthy();
      else expect(next).toBeNull();
      return next;
    }

    // A legacy page keeps its ascending id tie and its timestamp-only header.
    await page(sample - 1, undefined, [mbg], sample);
    await page(sample, undefined, [], null);
    const first = await page(sample - 1, "start", [sgv], sample);
    const late = { type: "sgv", sgv: 130 };
    const upload = await send("/api/v3/entries", headers, {
      ...late, date: sample - 3_600_000, identifier: "late-history-entry", app: "history-sync-test",
      device: "synthetic-cgm",
    });
    expect(upload.response.status).toBe(201);
    const serverModified = (await upload.response.json<{ lastModified: number }>()).lastModified;
    expect(serverModified).toBeGreaterThan(sample);

    // A continuation works with both the original URL and the returned ETag time.
    const second = await page(sample - 1, first!, [mbg], sample);
    await page(sample, first!, [mbg], sample, 1, "header");
    const third = await page(sample, second!, [late], serverModified);
    await page(serverModified, third!, [], null);
    await page(sample - 1, "start", [sgv, mbg, late], serverModified, 4, "header");
  });
});

it("checks Entries permissions and rejects invalid continuation markers", async () => {
  const preflight = await SELF.fetch("https://example.test/api/v3/entries/history/1", {
    method: "OPTIONS",
    headers: { Origin: "https://reader.test", "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization," + requestCursorHeader },
  });
  expect(preflight.status).toBe(200);
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
  const allowedHeaders = preflight.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/,\s*/);
  expect(allowedHeaders).toEqual(expect.arrayContaining(["authorization", requestCursorHeader.toLowerCase()]));
  await runInDurableObject(env.ENTRY_STORE.getByName("entry-cursor-errors-" + crypto.randomUUID()), async instance => {
    const send = http(instance);
    const since = Date.UTC(2026, 1, 7);
    const restricted = await jwt(instance, "treatment-reader", ["api:treatments:read"]);
    const reader = await jwt(instance, "entries-reader", ["api:entries:read"]);
    const invalid = history(since, "not-a-continuation");
    const forbidden = await send(invalid, { Authorization: "Bearer " + restricted });
    expect(forbidden.response.status).toBe(403);
    expect(forbidden.calls).toEqual(["resolveHttpAuthorizationJson"]);
    const missing = await send(history(since, "start"), {});
    expect(missing.response.status).toBe(401);
    expect(missing.calls).toEqual([]);
    const headers = { Authorization: "Bearer " + reader };
    const noCursor = history(since);
    for (const [path, extra] of [
      [invalid, {}],
      [history(since, "start") + "&cursor=start", {}],
      [noCursor, { [requestCursorHeader]: "not-a-continuation" }],
      [noCursor, { [requestCursorHeader]: "start, start" }],
      [history(since, "start"), { [requestCursorHeader]: "start" }],
    ] as const) {
      const malformed = await send(path, { ...headers, ...extra });
      expect(malformed.response.status).toBe(400);
      expect(malformed.calls).toEqual(["resolveHttpAuthorizationJson"]);
      expect(malformed.response.headers.get(cursorHeader)).toBeNull();
    }
  });
});

it("uses _all as a complete field selection only when it is the entire history projection", async () => {
  await runInDurableObject(env.ENTRY_STORE.getByName("entry-history-fields-" + crypto.randomUUID()), async instance => {
    const send = http(instance);
    const token = await jwt(instance, "uploader", ["api:entries:read", "api:entries:create"]);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const date = Date.UTC(2026, 7, 1);
    expect((await send("/api/v1/entries", headers, [
      { date, type: "sgv", sgv: 113, _all: "fixture-field", notes: "other uploaded metadata" },
    ])).response.status).toBe(200);
    const selected = [{ sgv: 113, _all: "fixture-field" }];
    const storageInput = JSON.stringify({ since: date - 1, limit: 1, fields: ["sgv", "_all"] });
    expect(JSON.parse(await instance.api3EntriesHistoryPage(storageInput)).documents).toEqual(selected);
    expect(JSON.parse(await instance.api3CollectionHistory("entries", storageInput))).toEqual(selected);
    const allFields = JSON.stringify({ since: date - 1, limit: 1, fields: ["_all"] });
    const fullDocument = { _all: "fixture-field", notes: "other uploaded metadata" };
    expect(JSON.parse(await instance.api3EntriesHistoryPage(allFields)).documents).toMatchObject([fullDocument]);
    expect(JSON.parse(await instance.api3CollectionHistory("entries", allFields))).toMatchObject([fullDocument]);
    for (const optIn of ["", "&cursor=start"]) {
      const endpoint = `/api/v3/entries/history/${date - 1}?limit=1${optIn}&fields=`;
      const full = await send(endpoint + "_all", headers);
      expect(await full.response.json()).toMatchObject({ result: [fullDocument] });
      const mixed = await send(endpoint + "sgv,_all", headers);
      expect(await mixed.response.json()).toEqual({ status: 200, result: selected });
    }
  });
});

it("advances by the indexed history timestamp when a legacy import retains text srvModified", async () => {
  await runInDurableObject(env.ENTRY_STORE.getByName("entry-imported-dates-" + crypto.randomUUID()), async instance => {
    const send = http(instance);
    const token = await jwt(instance, "uploader", ["api:entries:read", "api:entries:create"]);
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const first = Date.UTC(2026, 7, 1);
    const second = first + 300_000;
    const copied = new Date(first + 7 * 86_400_000).toISOString();
    expect((await send("/api/v1/entries", headers, [
      { date: first, type: "sgv", sgv: 113, srvModified: copied },
      { date: second, type: "sgv", sgv: 115 },
    ])).response.status).toBe(200);
    for (const optIn of ["", "&cursor=start"]) {
      const page = await send(`/api/v3/entries/history/${first - 1}?limit=1&fields=sgv,srvModified${optIn}`, headers);
      expect(await page.response.json()).toEqual({ status: 200, result: [{ sgv: 113, srvModified: copied }] });
      const etag = page.response.headers.get("ETag");
      expect(etag).toBe(`W/"${first}"`);
      expect(page.response.headers.get("Last-Modified")).toBe(new Date(first).toUTCString());
      const next = await send(`/api/v3/entries/history/${etag!.slice(3, -1)}?limit=1&fields=sgv${optIn}`, headers);
      expect(await next.response.json()).toEqual({ status: 200, result: [{ sgv: 115 }] });
    }
  });
});
