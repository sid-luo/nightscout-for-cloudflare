import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { parseEntryPayload, parseLegacyEntryPayload } from "../src/model";

const TEST_API_SECRET = "nscf-test-secret-20260717";

type JsonObject = Record<string, unknown>;

function tenant(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function withTenant(path: string, tenantName: string): string {
  return `https://example.test${path}${path.includes("?") ? "&" : "?"}tenant=${tenantName}`;
}

async function secretDigest(): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(TEST_API_SECRET),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function entry(
  identifier: string,
  date: number,
  extra: JsonObject = {},
): JsonObject {
  return {
    identifier,
    date,
    dateString: new Date(date).toISOString(),
    app: "api-v1-contract-test",
    device: "contract-device",
    type: "sgv",
    sgv: 120,
    direction: "Flat",
    ...extra,
  };
}

async function post(tenantName: string, payload: unknown, path = "/api/v1/entries"): Promise<Response> {
  return SELF.fetch(withTenant(path, tenantName), {
    method: "POST",
    headers: {
      "api-secret": await secretDigest(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

async function postWithMaxBatchSize(
  tenantName: string,
  payload: unknown,
  maximum: string,
  path = "/api/v1/entries",
): Promise<Response> {
  const request = new Request(withTenant(path, tenantName), {
    method: "POST",
    headers: { "api-secret": await secretDigest(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return worker.fetch(request, { ...env, ENTRIES_MAX_BATCH_SIZE: maximum });
}

describe("API v1/v2 Entries uploader and read contract", () => {
  it("matches locked JSON/text/CSV/TSV negotiation, validators, extensions, and HEAD", async () => {
    const name = tenant("v1-format");
    const latest = Math.floor((Date.now() - 60_000) / 1_000) * 1_000;
    const oldest = latest - 60_000;
    expect((await post(name, [
      entry("format-old", oldest, { sgv: 111 }),
      entry("format-new", latest, { sgv: 122 }),
    ])).status).toBe(200);

    const jsonResponse = await SELF.fetch(withTenant("/api/v1/entries.json?count=2", name));
    expect(jsonResponse.status).toBe(200);
    expect(jsonResponse.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(jsonResponse.headers.get("Vary")).toBe("Accept");
    expect(jsonResponse.headers.get("Last-Modified")).toBe(new Date(latest).toUTCString());
    const jsonEtag = jsonResponse.headers.get("ETag");
    expect(jsonEtag).toMatch(/^W\/"[0-9a-f]+-[A-Za-z0-9+/]{27}"$/);
    expect((await jsonResponse.json<JsonObject[]>()).map((row) => row.sgv)).toEqual([122, 111]);

    const expectedPlain = [
      `${JSON.stringify(new Date(latest).toISOString())}\t${latest}\t122\t"Flat"\t"contract-device"`,
      `${JSON.stringify(new Date(oldest).toISOString())}\t${oldest}\t111\t"Flat"\t"contract-device"`,
    ].join("\r\n");
    const plain = await SELF.fetch(withTenant("/api/v1/entries?count=2", name));
    expect(plain.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await plain.text()).toBe(expectedPlain);

    const csv = await SELF.fetch(withTenant("/api/v1/entries.csv?count=2", name), {
      headers: { Accept: "application/json" },
    });
    expect(csv.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    const csvLength = csv.headers.get("Content-Length");
    const csvEtag = csv.headers.get("ETag");
    expect(await csv.text()).toBe(expectedPlain.replaceAll("\t", ","));

    for (const [suffix, contentType] of [
      ["tsv", "text/tab-separated-values; charset=utf-8"],
      ["txt", "text/plain; charset=utf-8"],
    ] as const) {
      const response = await SELF.fetch(withTenant(`/api/v2/entries.${suffix}?count=2`, name));
      expect(response.headers.get("Content-Type")).toBe(contentType);
      expect(await response.text()).toBe(expectedPlain);
    }

    const unsupportedAccept = await SELF.fetch(withTenant("/api/v1/entries?count=2", name), {
      headers: { Accept: "application/xml" },
    });
    expect(unsupportedAccept.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await unsupportedAccept.json()).toHaveLength(2);
    const htmlExtension = await SELF.fetch(withTenant("/api/v1/entries.html?count=2", name));
    expect(htmlExtension.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await htmlExtension.json()).toHaveLength(2);
    expect((await SELF.fetch(withTenant("/api/v1/entries.JSON?count=2", name))).status).toBe(404);

    const ims = await SELF.fetch(withTenant("/api/v1/entries.json?count=2", name), {
      headers: {
        "Cache-Control": "no-cache",
        "If-Modified-Since": new Date(latest).toUTCString(),
        "If-None-Match": 'W/"not-the-representation"',
      },
    });
    expect(ims.status).toBe(304);
    expect(await ims.text()).toBe("");
    expect(ims.headers.get("Last-Modified")).toBe(new Date(latest).toUTCString());
    expect(ims.headers.get("ETag")).toBe('W/"39-+ccdCZ3QQbj4krSu1+mUQq9r3as"');
    expect(ims.headers.get("Vary")).toBeNull();

    const inm = await SELF.fetch(withTenant("/api/v1/entries.json?count=2", name), {
      headers: { "If-None-Match": String(jsonEtag) },
    });
    expect(inm.status).toBe(304);
    expect(await inm.text()).toBe("");
    expect(inm.headers.get("ETag")).toBe(jsonEtag);
    expect(inm.headers.get("Vary")).toBe("Accept");

    const head = await SELF.fetch(withTenant("/api/v1/entries.csv?count=2", name), {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(head.headers.get("Last-Modified")).toBe(new Date(latest).toUTCString());
    expect(head.headers.get("Content-Length")).toBe(csvLength);
    expect(head.headers.get("ETag")).toBe(csvEtag);
    expect(head.headers.get("Vary")).toBe("Accept");
    expect(await head.text()).toBe("");

    const emptyName = tenant("v1-format-empty");
    const emptyText = await SELF.fetch(withTenant("/api/v1/entries.txt", emptyName));
    expect(emptyText.status).toBe(200);
    expect(emptyText.headers.get("Last-Modified")).toBeNull();
    expect(await emptyText.text()).toBe("");
  });

  it("applies numeric query coercion and sort-before-limit before final time ordering", async () => {
    const name = tenant("v1-query");
    const base = Math.floor((Date.now() - 30 * 60_000) / 1_000) * 1_000;
    const rows = [
      entry("query-0", base, { sgv: 110, filtered: 1_000, unfiltered: 2_000, rssi: 10, noise: 1 }),
      entry("query-1", base + 60_000, { sgv: 121, filtered: 1_100, unfiltered: 2_100, rssi: 11, noise: 2 }),
      entry("query-2", base + 120_000, { sgv: 132, filtered: 1_200, unfiltered: 2_200, rssi: 12, noise: 3 }),
      entry("query-3", base + 180_000, { sgv: 143, filtered: 1_300, unfiltered: 2_300, rssi: 13, noise: 4 }),
    ];
    expect((await post(name, rows)).status).toBe(200);

    const oldestTwo = await SELF.fetch(withTenant(
      `/api/v1/entries.json?count=2&sort[date]=1&find[date][$gte]=${base}`,
      name,
    ));
    expect((await oldestTwo.json<JsonObject[]>()).map((row) => row.identifier)).toEqual([
      "query-1",
      "query-0",
    ]);

    for (const [field, minimum, expected] of [
      ["sgv", "121junk", [143, 132, 121]],
      ["filtered", "1200", [143, 132]],
      ["unfiltered", "2200", [143, 132]],
      ["rssi", "12", [143, 132]],
      ["noise", "3", [143, 132]],
    ] as const) {
      const response = await SELF.fetch(withTenant(
        `/api/v1/entries.json?count=10&find[${field}][$gte]=${minimum}`,
        name,
      ));
      expect(response.status, field).toBe(200);
      expect((await response.json<JsonObject[]>()).map((row) => row.sgv), field).toEqual(expected);
    }

    const hexCoercion = await SELF.fetch(withTenant(
      "/api/v2/entries.json?count=10&find[sgv][$gte]=0x79",
      name,
    ));
    expect((await hexCoercion.json<JsonObject[]>()).map((row) => row.sgv)).toEqual([143, 132, 121]);
    expect((await SELF.fetch(withTenant(
      "/api/v1/entries.json?find[unsupported]=x",
      name,
    ))).status).toBe(400);
    expect((await SELF.fetch(withTenant(
      "/api/v1/entries.json?sort[unsupported]=1",
      name,
    ))).status).toBe(400);
  });

  it("keeps current/model/ID identity semantics across v1 and inherited v2", async () => {
    const name = tenant("v1-identity");
    const now = Math.floor((Date.now() - 60_000) / 1_000) * 1_000;
    const staleDate = now - 5 * 24 * 60 * 60_000;
    const stale = await post(name, entry("identity-stale", staleDate, { sgv: 101 }));
    const staleId = String((await stale.json<JsonObject[]>())[0]?._id);
    expect(await (await SELF.fetch(withTenant("/api/v1/entries.json", name))).json()).toEqual([]);
    const byQueryId = await SELF.fetch(withTenant(
      `/api/v1/entries.json?find[_id]=${staleId}`,
      name,
    ));
    expect(await byQueryId.json()).toMatchObject([{ _id: staleId, identifier: "identity-stale" }]);

    expect((await post(name, [
      entry("identity-sgv", now, { sgv: 120 }),
      entry("identity-mbg", now + 30_000, {
        type: "mbg",
        sgv: undefined,
        mbg: 133,
        device: "contract-meter",
      }),
    ])).status).toBe(200);
    const current = await SELF.fetch(withTenant("/api/v2/entries/current.json", name));
    expect(await current.json()).toMatchObject([{ identifier: "identity-mbg", type: "mbg", mbg: 133 }]);
    const modelWins = await SELF.fetch(withTenant(
      "/api/v1/entries/mbg.json?find[type]=sgv&count=10",
      name,
    ));
    expect(await modelWins.json()).toMatchObject([{ identifier: "identity-mbg", type: "mbg" }]);

    const upperId = await SELF.fetch(withTenant(
      `/api/v1/entries/${staleId.toUpperCase()}.json`,
      name,
    ));
    expect(upperId.status).toBe(200);
    expect(await upperId.json()).toMatchObject([{ _id: staleId }]);
    const lowerId = await SELF.fetch(withTenant(`/api/v2/entries/${staleId}.json`, name));
    expect(await lowerId.json()).toMatchObject([{ _id: staleId }]);
  });

  it("commits an ordered batch prefix, stops at the first conflict, and returns Mongo's error envelope", async () => {
    const name = tenant("v1-partial");
    const existingId = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const prefixId = "bbbbbbbbbbbbbbbbbbbbbbbb";
    const repairedId = "cccccccccccccccccccccccc";
    const suffixId = "dddddddddddddddddddddddd";
    const base = Math.floor((Date.now() - 20 * 60_000) / 1_000) * 1_000;
    expect((await post(name, { _id: existingId, ...entry("partial-existing", base) })).status).toBe(200);

    const batch = [
      { _id: prefixId, ...entry("partial-prefix", base + 180_000, { sgv: 121 }) },
      { _id: existingId, ...entry("partial-conflict", base + 120_000, { sgv: 122 }) },
      { _id: suffixId, ...entry("partial-suffix", base + 60_000, { sgv: 123 }) },
    ];
    const failed = await post(name, batch);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({
      status: 500,
      message: "Mongo Error",
      description: {},
    });

    const saved = await SELF.fetch(withTenant(
      `/api/v1/entries.json?count=10&find[date][$gte]=${base}`,
      name,
    ));
    const identifiers = (await saved.json<JsonObject[]>()).map((row) => row.identifier);
    expect(identifiers).toEqual(["partial-prefix", "partial-existing"]);

    expect((await post(name, batch)).status).toBe(500);
    const corrected = await post(name, [batch[0], { ...batch[1], _id: repairedId }, batch[2]]);
    expect(corrected.status).toBe(200);
    expect((await corrected.json<JsonObject[]>()).map(row => row._id)).toEqual([prefixId, repairedId, suffixId]);
    const final = await SELF.fetch(withTenant(`/api/v1/entries.json?count=10&find[date][$gte]=${base}`, name));
    expect((await final.json<JsonObject[]>()).map(row => row._id)).toEqual([prefixId, repairedId, suffixId, existingId]);
  });

  it("publishes only committed batches and accepts authorized empty uploads when writes are blocked", async () => {
    const name = tenant("empty-entry-upload");
    await runInDurableObject(env.ENTRY_STORE.getByName(name), async instance => {
      const internal = instance as unknown as {
        publishRootDataUpdate(): Promise<void>;
        enterStorageWriteQuotaMode(error: Error): boolean;
      };
      const id = "aaaaaaaaaaaaaaaaaaaaaaaa";
      const date = Date.now();
      const existing = { _id: id, date, sgv: 110 };
      const conflict = { ...existing, date: date - 1_000 };
      const prefix = { date: date + 1_000, sgv: 120 };
      await instance.putEntries(parseLegacyEntryPayload([existing]));
      const publish = vi.spyOn(internal, "publishRootDataUpdate");
      const upload = vi.spyOn(instance, "putEntriesJson");
      try {
        const counts = [];
        for (const rows of [[], [conflict], [prefix, conflict]]) {
          const result = JSON.parse(await instance.putEntriesJson(parseLegacyEntryPayload(rows)));
          expect(result.ok).toBe(rows.length === 0);
          counts.push(publish.mock.calls.length);
          publish.mockClear();
        }
        expect(internal.enterStorageWriteQuotaMode(new Error("Exceeded allowed rows written in Durable Objects free tier."))).toBe(true);
        const configured = { ...env, AUTH_DEFAULT_ROLES: "readable", ENTRY_STORE: { getByName: () => instance } } as unknown as Parameters<typeof worker.fetch>[1];
        const digest = await secretDigest();
        const send = (path: string, body: unknown, signed: boolean) => worker.fetch(new Request(withTenant(path, name), {
          method: "POST", headers: { "Content-Type": "application/json", ...(signed ? { "api-secret": digest } : {}) },
          body: JSON.stringify(body),
        }), configured);
        upload.mockClear();
        const denied = await send("/api/v1/entries", [], false);
        const list = await send("/api/v1/entries", [], true);
        const single = await send("/api/v2/entries", { device: "sensor" }, true);
        const writesForEmpty = upload.mock.calls.length;
        console.log("EMPTY_ENTRIES=" + JSON.stringify({ counts, denied: denied.status, list: list.status, single: single.status, writesForEmpty }));
        expect(counts).toEqual([0, 0, 1]);
        expect(denied.status).toBe(401);
        expect([list.status, single.status]).toEqual([200, 200]);
        expect(await list.text()).toBe("[]");
        expect(await single.text()).toBe("[]");
        expect(writesForEmpty).toBe(0);
        const direct = { inserted: 0, duplicates: 0, entriesJson: "[]" };
        expect(await instance.putEntries([])).toEqual(direct);
        expect(JSON.parse(await instance.putEntriesJson([]))).toEqual({ ok: true, result: direct });
        expect((await send("/api/v2/entries", [prefix], true)).status).toBe(503);
        expect(publish).not.toHaveBeenCalled();
      } finally {
        upload.mockRestore();
        publish.mockRestore();
      }
    });
  });

  it("supports preview, recursive upload sanitization, missing array dates, and urlencoded string dates", async () => {
    const previewName = tenant("v1-preview");
    const date = Math.floor((Date.now() - 60_000) / 1_000) * 1_000;
    const dangerous = {
      ...entry("preview-dangerous", date),
      notes: '<img src=x onerror="alert(1)">',
      nested: { label: "Tom & Jerry <script>alert(1)</script>" },
    };
    const unauthorized = await SELF.fetch(withTenant("/api/v1/entries/preview", previewName), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dangerous),
    });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({
      status: 401,
      message: "Unauthorized",
      description: "Invalid/Missing",
    });

    const bodyCredentialPreview = await SELF.fetch(
      withTenant("/api/v1/entries/preview", previewName),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...entry("preview-body-credentials", date),
          secret: await secretDigest(),
          token: "selected-invalid-token",
        }),
      },
    );
    expect(bodyCredentialPreview.status).toBe(200);
    const bodyCredentialRows = await bodyCredentialPreview.json<JsonObject[]>();
    expect(bodyCredentialRows).toMatchObject([{ identifier: "preview-body-credentials" }]);
    expect(bodyCredentialRows[0]).not.toHaveProperty("secret");
    expect(bodyCredentialRows[0]).not.toHaveProperty("token");

    const firstArrayCredential = {
      ...entry("preview-array-first", date),
      secret: await secretDigest(),
      token: "selected-invalid-token",
    };
    const laterArrayCredential = {
      ...entry("preview-array-second", date + 1),
      secret: "unselected-second-secret",
      token: "unselected-second-token",
    };
    const arrayCredentialPreview = await SELF.fetch(
      withTenant("/api/v1/entries/preview", previewName),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([firstArrayCredential, laterArrayCredential]),
      },
    );
    const arrayCredentialRows = await arrayCredentialPreview.json<JsonObject[]>();
    expect(arrayCredentialPreview.status).toBe(200);
    expect(arrayCredentialRows[0]).not.toHaveProperty("secret");
    expect(arrayCredentialRows[0]).not.toHaveProperty("token");
    expect(arrayCredentialRows[1]).toMatchObject({
      secret: "unselected-second-secret",
      token: "unselected-second-token",
    });

    const shadowedBodyCredentialPreview = await SELF.fetch(
      withTenant("/api/v1/entries/preview", previewName),
      {
        method: "POST",
        headers: {
          Authorization: "Bearer higher-priority-invalid-token",
          "api-secret": await secretDigest(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...entry("preview-shadowed-credentials", date),
          secret: "unselected-body-secret",
          token: "unselected-body-token",
        }),
      },
    );
    expect(shadowedBodyCredentialPreview.status).toBe(200);
    expect(await shadowedBodyCredentialPreview.json()).toMatchObject([{
      secret: "unselected-body-secret",
      token: "unselected-body-token",
    }]);

    const preview = await post(previewName, dangerous, "/api/v2/entries/preview.csv");
    expect(preview.status).toBe(200);
    expect(preview.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(preview.headers.get("Content-Length")).not.toBeNull();
    expect(preview.headers.get("ETag")).toMatch(/^W\//);
    const previewRows = await preview.json<JsonObject[]>();
    expect(previewRows).toMatchObject([{
      identifier: "preview-dangerous",
      notes: '<img src="x" />',
      nested: {
        label: "Tom &amp; Jerry ",
      },
    }]);
    const replayPreview = await post(
      previewName,
      {
        ...previewRows[0],
        date: date + 1,
        dateString: new Date(date + 1).toISOString(),
      },
      "/api/v1/entries/preview",
    );
    expect(await replayPreview.json()).toMatchObject([{
      notes: '<img src="x" />',
      nested: {
        label: "Tom &amp; Jerry ",
      },
    }]);
    expect(await (
      await SELF.fetch(withTenant("/api/v1/entries.json", previewName))
    ).json()).toEqual([]);

    const writeName = tenant("v1-upload-shapes");
    const written = await post(writeName, [
      dangerous,
      { type: "sgv", sgv: 101, direction: "SIDEWAYS", device: "missing-date" },
      entry("low-sgv", date + 60_000, { sgv: 10, direction: "SIDEWAYS" }),
    ]);
    expect(written.status).toBe(200);
    const writtenRows = await written.json<JsonObject[]>();
    expect(writtenRows[0]).toMatchObject({
      notes: '<img src="x" />',
    });
    expect(writtenRows[1]?.date).toEqual(expect.any(Number));
    expect(writtenRows[1]).toMatchObject({ sgv: 101, direction: "SIDEWAYS" });
    expect(writtenRows[2]).toMatchObject({ sgv: 10, direction: "SIDEWAYS" });

    const formDate = date + 120_000;
    const form = await SELF.fetch(withTenant("/api/v2/entries", writeName), {
      method: "POST",
      headers: {
        "api-secret": await secretDigest(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        date: String(formDate),
        sgv: "119",
        direction: "Flat",
        device: "form-uploader",
      }).toString(),
    });
    expect(form.status).toBe(200);
    expect(await form.json()).toMatchObject([{
      date: formDate,
      sgv: "119",
      device: "form-uploader",
      type: "sgv",
    }]);

    const nestedFormDate = date + 180_000;
    const nestedForm = await SELF.fetch(withTenant("/api/v1/entries", writeName), {
      method: "POST",
      headers: {
        "api-secret": await secretDigest(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: [
        `date=${nestedFormDate}`,
        "sgv=118",
        "direction=Flat",
        "device=form-uploader",
        "meta[source]=nested-form",
        "tags[]=one",
        "tags[]=two",
      ].join("&"),
    });
    expect(nestedForm.status).toBe(200);
    expect(await nestedForm.json()).toMatchObject([{
      date: nestedFormDate,
      meta: { source: "nested-form" },
      tags: ["one", "two"],
    }]);
  });

  it("keeps authentication fields out of every stored entry and upload acknowledgement", async () => {
    const name = tenant("v1-batch-credentials");
    const date = Date.now() - 120_000;
    const uploads = [
      { path: "/api/v1/entries", headers: {}, secret: await secretDigest() },
      { path: "/api/v2/entries.json", headers: { "api-secret": await secretDigest() }, secret: "unused" },
    ] as const;
    for (const [index, { path, headers, secret }] of uploads.entries()) {
      const rows = [0, 1].map((offset) => ({
        date: date + index * 60_000 + offset, sgv: 120, secret, token: "unused",
        meta: { token: "sensor-metadata" },
      }));
      const response = await SELF.fetch(withTenant(path, name), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(rows),
      });
      expect(response.status).toBe(200);
      const saved = await response.json<JsonObject[]>();
      expect(saved).toHaveLength(2);
      for (const [position, row] of saved.entries()) {
        const read = await SELF.fetch(withTenant(`/api/v1/entries/${row._id}.json`, name));
        expect(read.status).toBe(200);
        const [stored] = await read.json<JsonObject[]>();
        for (const value of [row, stored]) {
          expect(value).toMatchObject({ date: rows[position]!.date, sgv: 120, meta: { token: "sensor-metadata" } });
          expect(value).not.toHaveProperty("secret");
          expect(value).not.toHaveProperty("token");
        }
      }
    }
  });

  it("rejects invalid upload shapes, timestamps and oversized markup before writing the batch", async () => {
    const name = tenant("v2-invalid-upload");
    const valid = entry("valid-prefix", Date.now() - 60_000);
    for (const payload of [
      null, "invalid", 123, false, [valid, null],
      [valid, { date: Number.MAX_SAFE_INTEGER, sgv: 120 }],
      { date: -Number.MAX_SAFE_INTEGER, dateString: valid.dateString, sgv: 120 },
      [valid, { ...valid, notes: "<p>" + "a".repeat(64 * 1024) + "</p>" }],
    ]) {
      const response = await post(name, payload, "/api/v2/entries");
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_entry" } });
    }
    const saved = await SELF.fetch(withTenant("/api/v2/entries.json", name));
    expect(await saved.json()).toEqual([]);
    for (const path of ["/api/v1/entries", "/api/v1/entries/preview"]) {
      const noDate = await post(name, { sgv: 120 }, path);
      expect(noDate.status).toBe(200);
      expect(await noDate.json()).toEqual([]);
      const malformed = await post(name, [valid, 123], path);
      expect(malformed.status).toBe(400);
    }
  });

  it("accepts xDrip's 300-item recovery batch while preserving order and per-position IDs", async () => {
    const name = tenant("v1-xdrip-recovery");
    const base = Math.floor((Date.now() - 25 * 60 * 60_000) / 1_000) * 1_000;
    const payload = Array.from({ length: 300 }, (_, index) => entry(
      `batch-${index}`,
      base + index * 5 * 60_000,
      { sgv: 100 + index },
    ));
    const saved = await post(name, payload);
    expect(saved.status).toBe(200);
    const savedRows = await saved.json<JsonObject[]>();
    expect(savedRows).toHaveLength(300);
    expect(savedRows.map((row) => row.identifier)).toEqual(payload.map((row) => row.identifier));
    expect(savedRows.every((row) => /^[0-9a-f]{24}$/.test(String(row._id)))).toBe(true);

    const replayName = tenant("v1-batch-replay");
    const replayDate = Math.floor((Date.now() - 60_000) / 1_000) * 1_000;
    const replay = await post(replayName, [
      entry("replay-first", replayDate, { sgv: 141 }),
      entry("replay-second", replayDate, { sgv: 142 }),
    ]);
    const replayRows = await replay.json<JsonObject[]>();
    expect(replayRows[0]?._id).toMatch(/^[0-9a-f]{24}$/);
    expect(Object.prototype.hasOwnProperty.call(replayRows[1], "_id")).toBe(false);
    const final = await SELF.fetch(withTenant("/api/v1/entries.json", replayName));
    expect(await final.json()).toMatchObject([{ identifier: "replay-second", sgv: 142 }]);

    const invalidIdName = tenant("v1-invalid-id");
    const invalidIdPayload = entry("discarded-helper-identifier", replayDate + 60_000);
    delete invalidIdPayload.identifier;
    const invalidId = await post(invalidIdName, {
      _id: "uploader-owned-id",
      ...invalidIdPayload,
    });
    expect(invalidId.status).toBe(200);
    expect(await invalidId.json()).toMatchObject([{
      _id: expect.stringMatching(/^[0-9a-f]{24}$/),
      identifier: "uploader-owned-id",
    }]);

    const emptyIdentifier = await post(invalidIdName, {
      _id: "550e8400-e29b-41d4-a716-446655440000",
      ...entry("discarded-empty-identifier", replayDate + 120_000, { identifier: "" }),
    });
    expect(emptyIdentifier.status).toBe(200);
    expect(await emptyIdentifier.json()).toMatchObject([{
      _id: expect.stringMatching(/^[0-9a-f]{24}$/),
      identifier: "550e8400-e29b-41d4-a716-446655440000",
    }]);
  });

  it("writes and reads back a 2,900-item Juggluco-shaped recovery batch", async () => {
    const name = tenant("v1-juggluco-recovery");
    const first = Math.floor((Date.now() - 31 * 24 * 3_600_000) / 1000) * 1000;
    const payload = Array.from({ length: 2_900 }, (_, index) => {
      const date = first + index * 5 * 60_000;
      return {
        type: "sgv",
        device: "Libre3Synthetic",
        dateString: new Date(date).toISOString().replace("Z", "+00:00"),
        date,
        sgv: 120,
        delta: -1.251,
        direction: "Flat",
        noise: 1,
        filtered: 120_000,
        unfiltered: 120_000,
        rssi: 100,
      };
    });
    expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBeGreaterThan(512 * 1024);
    const saved = await post(name, payload);
    expect(saved.status).toBe(200);
    const savedRows = await saved.json<JsonObject[]>();
    expect(savedRows.map((row) => row.date)).toEqual(payload.map((row) => row.date));
    expect(new Set(savedRows.map((row) => row._id)).size).toBe(2_900);
    const response = await SELF.fetch(withTenant(`/api/v1/entries.json?from=${first}&count=2900`, name));
    expect(response.status).toBe(200);
    const storedRows = await response.json<JsonObject[]>();
    expect(storedRows.map((row) => row._id)).toEqual(savedRows.map((row) => row._id).reverse());
  }, 90_000);

  it("writes exactly 10,000 entries by default and saves nothing on count overflow", async () => {
    const name = tenant("v1-default-batch-limit");
    const latest = Math.floor((Date.now() - 60_000) / 1000) * 1000;
    const payload = Array.from({ length: 10_001 }, (_, index) => ({
      date: latest - index * 60_000,
      sgv: 120,
    }));
    const tooLarge = await post(name, payload);
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({
      error: { code: "batch_too_large", message: "batch must contain at most 10000 entries" },
    });
    const empty = await SELF.fetch(withTenant("/api/v1/entries.json", name));
    expect(await empty.json()).toEqual([]);

    const saved = await post(name, payload.slice(0, 10_000));
    expect(saved.status).toBe(200);
    const savedRows = await saved.json<JsonObject[]>();
    expect(savedRows.map((row) => row.date)).toEqual(payload.slice(0, 10_000).map((row) => row.date));
    const earliest = payload[9_999]!.date;
    const response = await SELF.fetch(withTenant(`/api/v1/entries.json?from=${earliest}&count=10000`, name));
    expect(response.status).toBe(200);
    expect((await response.json<JsonObject[]>()).map((row) => row._id))
      .toEqual(savedRows.map((row) => row._id));

    const overridden = await postWithMaxBatchSize(name, payload, "10001");
    expect(overridden.status).toBe(200);
    const overriddenRows = await overridden.json<JsonObject[]>();
    expect(overriddenRows.map((row) => row.date)).toEqual(payload.map((row) => row.date));
    expect(overriddenRows[10_000]?._id).toMatch(/^[0-9a-f]{24}$/);
  }, 90_000);

  it("applies a custom Cloudflare batch size to v1 and v2 without affecting reads", async () => {
    const name = tenant("v2-custom-batch-limit");
    const payload = [entry("batch-a", Date.now() - 60_000), entry("batch-b", Date.now() - 30_000)];
    for (const path of ["/api/v1/entries", "/api/v2/entries.json"]) {
      const response = await postWithMaxBatchSize(name, payload, "1", path);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        error: { code: "batch_too_large", message: "batch must contain at most 1 entries" },
      });
    }
    const accepted = await postWithMaxBatchSize(name, payload, "2", "/api/v2/entries.json");
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toHaveLength(2);
    const readPath = withTenant("/api/v1/entries.json?count=50000", name);
    const result = await worker.fetch(new Request(readPath), { ...env, ENTRIES_MAX_BATCH_SIZE: "1" });
    expect(result.status).toBe(200);
    expect(await result.json()).toHaveLength(2);
  });

  it("accepts a higher configured maximum and falls back safely for invalid values", () => {
    const item = { date: 1_700_000_000_000, sgv: 120 };
    const payload = Array(10_001).fill(item);
    for (const invalid of ["", " ", "0", "-1", "1.5", "Infinity", "NaN", "10x", "9007199254740992"]) {
      expect(() => parseLegacyEntryPayload(payload, invalid)).toThrow("batch must contain at most 10000 entries");
    }
    expect(parseLegacyEntryPayload(payload, "10001")).toHaveLength(10_001);
    expect(parseLegacyEntryPayload(payload, "9007199254740991")).toHaveLength(10_001);
    expect(() => parseEntryPayload(Array(1_001).fill(item)))
      .toThrow("batch must contain at most 1000 entries");
  });

  it("writes and reads back JSON above 4 MiB only when authorized", async () => {
    const name = tenant("v1-large-json-batch");
    const first = Math.floor((Date.now() - 2 * 86_400_000) / 1_000) * 1_000;
    const notes = "synthetic note ".repeat(145);
    const payload = Array.from({ length: 2_000 }, (_, index) =>
      entry(`large-entry-${index}`, first + index * 60_000, { notes }));
    const body = JSON.stringify(payload);
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(4 * 1024 * 1024);

    const denied = await SELF.fetch(withTenant("/api/v1/entries", name), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ status: 401, message: "Unauthorized" });
    const path = withTenant(`/api/v1/entries.json?from=${first}&count=2000`, name);
    expect(await (await SELF.fetch(path)).json()).toEqual([]);

    const saved = await post(name, payload);
    expect(saved.status).toBe(200);
    const savedRows = await saved.json<JsonObject[]>();
    expect(savedRows).toHaveLength(payload.length);
    const stored = await SELF.fetch(path);
    expect(stored.status).toBe(200);
    const storedRows = (await stored.json<JsonObject[]>()).reverse();
    expect(storedRows.map(({ _id, identifier, date, sgv, notes }) => ({ _id, identifier, date, sgv, notes })))
      .toEqual(payload.map(({ identifier, date, sgv, notes }, index) =>
        ({ _id: savedRows[index]?._id, identifier, date, sgv, notes })));
  }, 90_000);

  it("keeps the existing byte ceiling for Entries preview and unrelated APIs", async () => {
    const name = tenant("v1-batch-byte-limits");
    for (const path of ["/api/v1/entries/preview", "/api/v1/activity"]) {
      const response = await post(name, [{ value: "x".repeat(512 * 1024) }], path);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        error: { code: "body_too_large", message: "request body exceeds 512 KiB" },
      });
    }
  });

  it("preserves legacy body credentials for large JSON and form uploads", async () => {
    const name = tenant("v2-large-legacy-body-auth");
    const path = withTenant("/api/v2/entries.json", name);
    const date = Date.now() - 120_000;
    const secret = await secretDigest();
    const jsonNotes = "synthetic ".repeat(53_000);
    const formNotes = "ü".repeat(90_000);
    const cases = [
      {
        contentType: "application/json",
        body: JSON.stringify([{ date, sgv: 120, notes: jsonNotes, secret }]),
        expected: { date, notes: jsonNotes },
      },
      {
        contentType: "application/x-www-form-urlencoded",
        body: new URLSearchParams({
          date: String(date + 60_000), sgv: "120", notes: formNotes, secret,
        }).toString(),
        expected: { date: date + 60_000, notes: formNotes },
      },
    ];
    for (const { contentType, body, expected } of cases) {
      expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(512 * 1024);
      const response = await SELF.fetch(path, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body,
      });
      expect(response.status).toBe(200);
      const [saved] = await response.json<JsonObject[]>();
      expect(saved).toMatchObject(expected);
      expect(saved).not.toHaveProperty("secret");
      const read = await SELF.fetch(withTenant(`/api/v2/entries/${saved?._id}.json`, name));
      expect(read.status).toBe(200);
      const [stored] = await read.json<JsonObject[]>();
      expect(stored).toMatchObject(expected);
      expect(stored).not.toHaveProperty("secret");
    }
  });

  it("returns a controlled client error when a legal filter shape exceeds SQLite bindings", async () => {
    const name = tenant("v1-query-binding-limit");
    const url = new URL(withTenant("/api/v1/entries.json?count=1", name));
    const fields = [
      "sgv",
      "filtered",
      "unfiltered",
      "rssi",
      "noise",
      "mbg",
      "device",
      "direction",
      "identifier",
      "sysTime",
    ];
    const operators = ["eq", "ne", "gt", "gte", "lt", "lte"];
    for (const field of fields) {
      for (const operator of operators) {
        url.searchParams.set(`find[${field}][$${operator}]`, "1");
      }
    }
    const response = await SELF.fetch(url);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: "invalid_query",
        message: expect.stringContaining("bound-parameter limit"),
      },
    });
  });

  it("echoes the bounded Mongo query shape inherited by v1 and v2", async () => {
    const name = tenant("v1-echo");
    const response = await SELF.fetch(withTenant(
      "/api/v1/echo/entries/sgv.json?find[dateString][$gte]=2014-07-19&find[dateString][$lte]=2014-07-20",
      name,
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      query: {
        dateString: { $gte: "2014-07-19", $lte: "2014-07-20" },
        type: "sgv",
      },
      input: {
        find: {
          dateString: { $gte: "2014-07-19", $lte: "2014-07-20" },
          type: "sgv",
        },
      },
      params: { echo: "entries", model: "sgv" },
      storage: "entries",
    });

    const objectId = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const byId = await SELF.fetch(withTenant(
      `/api/v2/echo/entries/sgv/${objectId}.json?find[sgv][$gte]=100&count=5`,
      name,
    ));
    expect(await byId.json()).toEqual({
      query: { _id: objectId },
      input: { find: { _id: objectId } },
      params: { echo: "entries", model: "sgv", spec: objectId },
      storage: "entries",
    });

    const beforeDefaultWindow = Date.now() - 4 * 24 * 60 * 60_000 - 2_000;
    const treatmentEcho = await SELF.fetch(withTenant(
      "/api/v1/echo/treatments/Bolus.json?find[insulin]=4.9&find[notes]=%2Floop%2F",
      name,
    ));
    expect(treatmentEcho.status).toBe(200);
    const treatmentBody = await treatmentEcho.json<JsonObject>();
    expect(treatmentBody).toMatchObject({
      query: {
        insulin: 4,
        notes: {},
        type: "Bolus",
        created_at: { $gte: expect.any(String) },
      },
      input: {
        find: { insulin: "4.9", notes: "/loop/", type: "Bolus" },
      },
      params: { echo: "treatments", model: "Bolus" },
      storage: "treatments",
    });
    expect(Date.parse(String((treatmentBody.query as JsonObject).created_at
      && ((treatmentBody.query as JsonObject).created_at as JsonObject).$gte)))
      .toBeGreaterThanOrEqual(beforeDefaultWindow);

    const statusEcho = await SELF.fetch(withTenant(
      "/api/v2/echo/devicestatus/status.json?find[created_at][$gte]=2026-07-01T00:00:00Z",
      name,
    ));
    expect(statusEcho.status).toBe(200);
    expect(await statusEcho.json()).toEqual({
      query: { created_at: { $gte: "2026-07-01T00:00:00.000Z" }, type: "status" },
      input: { find: { created_at: { $gte: "2026-07-01T00:00:00Z" }, type: "status" } },
      params: { echo: "devicestatus", model: "status" },
      storage: "devicestatus",
    });

    const unsupported = await SELF.fetch(withTenant(
      "/api/v1/echo/activity/sgv.json",
      name,
    ));
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({
      error: { code: "unsupported_echo_storage" },
    });
  });

  it("counts long indexed ranges in SQLite without applying the Entries result limit", async () => {
    const name = tenant("v1-count");
    const base = Math.floor((Date.now() - 24 * 60 * 60_000) / 1_000) * 1_000;
    const rows = Array.from({ length: 12 }, (_, index) => entry(
      `count-${index}`,
      base + index * 5 * 60_000,
      { sgv: 100 + index },
    ));
    expect((await post(name, rows)).status).toBe(200);

    const counted = await SELF.fetch(withTenant(
      `/api/v1/count/entries/where.json?count=1&sort[unsupported]=sideways&find[date][$gte]=${base}`,
      name,
    ));
    expect(counted.status).toBe(200);
    expect(counted.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(counted.headers.get("ETag")).toMatch(/^W\//);
    expect(await counted.json()).toEqual([{ _id: null, count: 12 }]);

    const inherited = await SELF.fetch(withTenant(
      `/api/v2/count/entries/where?find[date][$gte]=${base}`,
      name,
    ));
    expect(await inherited.json()).toEqual([{ _id: null, count: 12 }]);

    // Locked prep_storage falls back to entries for an unknown collection.
    const fallback = await SELF.fetch(withTenant(
      `/api/v1/count/profile/where?find[date][$gte]=${base}`,
      name,
    ));
    expect(await fallback.json()).toEqual([{ _id: null, count: 12 }]);

    const treatmentCreate = await SELF.fetch(withTenant("/api/v1/treatments", name), {
      method: "POST",
      headers: {
        "api-secret": await secretDigest(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        eventType: "Note",
        created_at: new Date(base).toISOString(),
        notes: "count storage selection",
      }),
    });
    const treatmentId = String(
      (await treatmentCreate.json<JsonObject[]>())[0]?._id,
    );
    const treatmentCount = await SELF.fetch(withTenant(
      `/api/v2/count/treatments/where?find[_id]=${treatmentId}`,
      name,
    ));
    expect(await treatmentCount.json()).toEqual([{ _id: null, count: 1 }]);

    const empty = await SELF.fetch(withTenant(
      `/api/v1/count/entries/where?find[date][$gt]=${base + 24 * 60 * 60_000}`,
      name,
    ));
    expect(await empty.json()).toEqual([]);

    const head = await SELF.fetch(withTenant(
      `/api/v1/count/entries/where?find[date][$gte]=${base}`,
      name,
    ), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe(String(JSON.stringify([{ _id: null, count: 12 }]).length));
    expect(await head.text()).toBe("");

    const pipeline = await SELF.fetch(withTenant(
      "/api/v1/count/entries/where?pipeline[0][$limit]=1",
      name,
    ));
    expect(pipeline.status).toBe(400);
    expect(await pipeline.json()).toMatchObject({
      error: {
        code: "unsupported_query_pipeline",
        message: expect.stringContaining("pipelines are not supported"),
      },
    });
  });

  it("uses the latest runtime SGV for exact /entries If-Modified-Since and empty results", async () => {
    const name = tenant("v1-context-ims");
    const latest = Math.floor((Date.now() - 60_000) / 1_000) * 1_000;
    expect((await post(name, entry("context-latest", latest, { sgv: 123 }))).status).toBe(200);

    const futureFilter = latest + 60_000;
    const ordinary = await SELF.fetch(withTenant(
      `/api/v1/entries.json?find[date][$gt]=${futureFilter}`,
      name,
    ));
    expect(ordinary.status).toBe(200);
    expect(ordinary.headers.get("Last-Modified")).toBe(new Date(latest).toUTCString());
    expect(await ordinary.json()).toEqual([]);

    const conditional = await SELF.fetch(withTenant(
      `/api/v2/entries.json?find[date][$gt]=${futureFilter}`,
      name,
    ), {
      headers: { "If-Modified-Since": new Date(latest).toUTCString() },
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("Last-Modified")).toBe(new Date(latest).toUTCString());
    expect(await conditional.text()).toBe("");
  });
});
