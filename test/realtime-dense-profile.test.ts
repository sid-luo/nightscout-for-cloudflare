import { env } from "cloudflare:workers";
import { SELF, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { parseEntryPayload } from "../src/model";
import { REALTIME_SNAPSHOT_MAX_BYTES } from "../src/realtime/constants";
import { expect, it, vi } from "vitest";
import {
  decodeEngineIoV4Handshake, decodeEngineIoV4PollingPayload, encodeEngineIoV4PollingPayload,
  unwrapSocketIoV5Packet, wrapSocketIoV5Packet, type SocketIoV5Packet,
} from "../src/protocol";
// @ts-expect-error The pinned upstream browser module is plain CommonJS.
import createClientProfile from "../vendor/nightscout/lib/profilefunctions.js";
// @ts-expect-error The pinned upstream browser module is plain CommonJS.
import createClientData from "../vendor/nightscout/lib/data/ddata.js";
// @ts-expect-error The pinned upstream browser module is plain CommonJS.
import receiveData from "../vendor/nightscout/lib/client/receiveddata.js";

type Document = Record<string, unknown>;
interface Update {
  delta?: boolean;
  sgvs?: { mgdl: number; mills: number }[];
  treatments?: Document[];
  profiles?: Document[];
}

async function request(tenant: string, path: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(path, "https://example.test");
  url.searchParams.set("tenant", tenant);
  const response = await SELF.fetch(url.toString(), init);
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${url.pathname}: ${response.status} ${await response.text()}`);
  return response;
}

function post(value: unknown, headers: Record<string, string>): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(value) };
}

async function openViewer(tenant: string) {
  const path = "/socket.io/?EIO=4&transport=polling";
  const handshake = await request(tenant, path);
  const [open] = decodeEngineIoV4PollingPayload(await handshake.text());
  const { sid } = decodeEngineIoV4Handshake(open!);
  const session = path + "&sid=" + encodeURIComponent(sid);
  const send = async (packet: SocketIoV5Packet) => {
    const body = encodeEngineIoV4PollingPayload([wrapSocketIoV5Packet(packet)]);
    await (await request(tenant, session, { method: "POST", body })).text();
  };
  const poll = async () => decodeEngineIoV4PollingPayload(await (await request(tenant, session)).text())
    .filter(packet => packet.type === "message").map(packet => unwrapSocketIoV5Packet(packet));
  const pollUpdate = async (): Promise<Update> => {
    const packet = (await poll()).find(p => p.type === "event" && p.data[0] === "dataUpdate");
    if (packet?.type !== "event") throw new Error("Missing root dataUpdate");
    return packet.data[1] as Update;
  };
  await send({ type: "connect", namespace: "/" });
  await poll();
  await send({ type: "event", namespace: "/", id: 1, data: ["authorize", { client: "web" }] });
  return { initial: await pollUpdate(), pollUpdate };
}

function profileRevision(date: number, index: number) {
  const schedule = (value: number) => [{ time: "00:00", value }];
  const name = `Default-${index}`;
  const settings = {
    units: "mg/dl", timezone: "UTC", dia: 5,
    basal: schedule(0.5), sens: schedule(50), carbratio: schedule(index + 10),
    target_low: schedule(100), target_high: schedule(120),
  };
  const iso = new Date(date).toISOString();
  return {
    app: "AAPS", date, startDate: iso, created_at: iso, defaultProfile: name, units: "mg/dl",
    store: { [name]: settings, Travel: { ...settings, carbratio: schedule(index + 20) } },
  };
}

function reading(date: number, index: number) {
  return {
    app: "AAPS", device: "AndroidAPS-Juggluco", type: "sgv", date, utcOffset: 0,
    dateString: new Date(date).toISOString(), direction: "Flat", sgv: 110 + index % 10,
  };
}

// The graph's basal renderer calls activeProfileToTime() to decide whether to redirect.
function newClient() {
  const data = createClientData();
  const profile = createClientProfile([], {});
  return {
    receive(packet: Update) {
      const update = structuredClone(packet);
      receiveData(update, data, { extendedSettings: {} });
      profile.updateTreatments(data.profileTreatments, data.tempbasalTreatments, data.combobolusTreatments);
      if (update.profiles) profile.loadData(update.profiles);
    },
    active(time: number): string | null { return profile.activeProfileToTime(time); },
  };
}

function activeProfile(update: Update, time: number) {
  const client = newClient();
  client.receive(update);
  return client.active(time);
}

it("loads the public profile when archived switch copies exceed the root node budget", async () => {
  const tenant = `profile-copies-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const profile = profileRevision(now - 86_400_000, 1);
  const basal = Array.from({ length: 24 }, (_, hour) => ({
    time: `${String(hour).padStart(2, "0")}:00`, value: 0.5,
  }));
  const copies = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [
    `Travel@@@@@${now - (index + 1) * 86_400_000}`, { ...profile.store.Travel, basal },
  ]));
  const store = env.ENTRY_STORE.getByName(tenant);
  await store.createDocuments("profile", JSON.stringify([{ ...profile, store: { ...profile.store, ...copies } }]));

  const snapshot = (await openViewer(tenant)).initial;
  expect(snapshot.profiles?.map(p => p.store)).toEqual([profile.store]);
  expect(activeProfile(snapshot, now)).toBe(profile.defaultProfile);
  const [stored] = await (await request(tenant, "/api/v1/profile.json")).json<Document[]>();
  expect(Object.keys(stored!.store as Document)).toHaveLength(102);
});

it("preserves the chosen profile and newest glucose after AAPS changes from five-minute to one-minute readings", async () => {
  const tenant = `dense-profile-${crypto.randomUUID().slice(0, 8)}`;
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode("nscf-test-secret-20260717"));
  const admin = { "api-secret": Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") };
  const subjectPath = "/api/v2/authorization/subjects";
  await (await request(tenant, subjectPath, post({ name: "AAPS fixture", roles: ["admin"] }, admin))).text();
  const subjects = await (await request(tenant, subjectPath, { headers: admin })).json<{ accessToken: string }[]>();
  const token = await (await request(tenant, "/api/v2/authorization/request/" + encodeURIComponent(subjects[0]!.accessToken))).json<{ token: string }>();
  const createV3 = async (collection: string, value: unknown) => {
    const response = await request(tenant, "/api/v3/" + collection, post(value, { Authorization: "Bearer " + token.token }));
    expect(response.status).toBe(201);
    await response.text();
  };
  const minute = 60_000;
  const now = Math.floor(Date.now() / minute) * minute;
  for (let revision = 1; revision <= 9; revision++) {
    await createV3("profile", profileRevision(now - (20 - revision) * 24 * 60 * minute, revision));
  }
  const profilesViaRest = async () => (await request(tenant, "/api/v1/profile.json")).json<Document[]>();
  const stored = await profilesViaRest();
  const latestProfileId = stored.find(p => p.defaultProfile === "Default-9")?._id;
  expect(latestProfileId).toEqual(expect.any(String));
  expect(stored.map(p => p.defaultProfile).sort()).toEqual(Array.from({ length: 9 }, (_, i) => `Default-${i + 1}`));

  // Only historical backfill uses v1's batch upload. v3 accepts one SGV per POST.
  const uploadBatch = async (start: number, count: number, spacing: number) => {
    const batch = Array.from({ length: count }, (_, i) => reading(start + i * spacing * minute, i));
    await (await request(tenant, "/api/v1/entries", post(batch, admin))).text();
  };
  const boundary = now - 1_000 * minute;
  const fiveMinuteTotal = 360;
  for (let i = 0; i < fiveMinuteTotal; i += 60) {
    await uploadBatch(boundary - (fiveMinuteTotal - i) * 5 * minute, 60, 5);
  }
  const viewer = await openViewer(tenant);
  const control = viewer.initial;
  expect(control.sgvs).toHaveLength(fiveMinuteTotal);
  const liveClient = newClient();
  liveClient.receive(control);
  expect(liveClient.active(now)).toBe("Default-9");

  // Follow the same connection as the denser uploads push the history across the cap.
  let emptyProfileDeltas = 0;
  for (let i = 0; i < 1_000; i += 50) {
    await uploadBatch(boundary + i * minute, 50, 1);
    const delta = await viewer.pollUpdate();
    liveClient.receive(delta);
    if (delta.profiles?.length === 0) emptyProfileDeltas++;
    expect(liveClient.active(now)).toBe("Default-9");
    expect(delta.delta).toBe(true);
    expect(delta.sgvs?.at(-1)?.mills).toBe(boundary + (i + 49) * minute);
  }
  const beforeSwitch = (await openViewer(tenant)).initial;
  await createV3("entries", reading(now, 0));
  const latestDelta = await viewer.pollUpdate();
  liveClient.receive(latestDelta);
  expect(latestDelta.sgvs?.at(-1)).toMatchObject({ mgdl: 110, mills: now });
  const switchTime = now - 30 * minute;
  await createV3("treatments", {
    app: "AAPS", date: switchTime, created_at: new Date(switchTime).toISOString(),
    utcOffset: 0, eventType: "Profile Switch", duration: 0, profile: "Travel",
  });
  const liveSwitch = await viewer.pollUpdate();
  liveClient.receive(liveSwitch);
  const reconnected = (await openViewer(tenant)).initial;
  const ddata = await (await request(tenant, "/api/v2/ddata/at")).json<Update>();
  const restAfterSwitch = await profilesViaRest();
  const storedSwitches = await (await request(tenant, "/api/v1/treatments.json")).json<Document[]>();
  expect(storedSwitches).toEqual([expect.objectContaining({ eventType: "Profile Switch", profile: "Travel" })]);
  const describe = (snapshot: Update) => ({
    sgvs: snapshot.sgvs?.length ?? 0, profiles: snapshot.profiles?.length ?? 0,
    switches: snapshot.treatments?.filter(t => t.eventType === "Profile Switch").length ?? 0,
    activeProfile: activeProfile(snapshot, now),
  });
  console.log("AAPS profile density", JSON.stringify({
    uploaded: { fiveMinute: fiveMinuteTotal, oneMinute: 1001 }, control: describe(control),
    denseBeforeSwitch: describe(beforeSwitch), denseAfterReconnect: describe(reconnected),
    ddata: describe(ddata), emptyProfileDeltas,
    liveSwitches: liveSwitch.treatments?.filter(t => t.eventType === "Profile Switch").length ?? 0,
    liveActive: liveClient.active(now), restSwitches: storedSwitches.length,
    restProfiles: restAfterSwitch.length, newestGlucoseVisible: reconnected.sgvs?.at(-1)?.mills === now,
  }));
  expect(restAfterSwitch.map(p => p._id)).toEqual(stored.map(p => p._id));
  for (const snapshot of [reconnected, ddata]) {
    const history = snapshot.sgvs ?? [];
    expect(history.length).toBeGreaterThan(1);
    expect(history.every((point, i) => i === 0 || history[i - 1]!.mills < point.mills)).toBe(true);
    expect(history.at(-1)).toMatchObject({ mgdl: 110, mills: now });
    expect.soft(snapshot.profiles?.map(p => p._id)).toEqual([latestProfileId]);
    expect.soft(activeProfile(snapshot, now)).toBe("Travel");
  }
  expect.soft(emptyProfileDeltas).toBe(0);
  expect.soft(activeProfile(beforeSwitch, now)).toBe("Default-9");
  expect.soft(liveSwitch.treatments?.some(t => t.profile === "Travel")).toBe(true);
  expect.soft(liveClient.active(now)).toBe("Travel");

  const addSwitch = async (offset: number, duration: number, profile: string) => {
    const date = now + offset * minute;
    await createV3("treatments", {
      app: "AAPS", date, created_at: new Date(date).toISOString(),
      utcOffset: 0, eventType: "Profile Switch", duration, profile,
    });
  };
  const frameAt = async (offset: number) => {
    const time = now + offset * minute;
    const snapshot = await (await request(tenant, `/api/v2/ddata/at/${time}`)).json<Update>();
    return activeProfile(snapshot, time);
  };
  await addSwitch(-25, 1, "Default-9");
  const timedViewer = await openViewer(tenant);
  const timedClient = newClient();
  timedClient.receive(timedViewer.initial);
  expect(timedClient.active(now)).toBe("Travel");
  expect(timedViewer.initial.sgvs).toEqual(reconnected.sgvs);
  await addSwitch(-20, 60, "Default-9");
  timedClient.receive(await timedViewer.pollUpdate());
  expect.soft(timedClient.active(now)).toBe("Default-9");
  expect.soft(activeProfile((await openViewer(tenant)).initial, now)).toBe("Default-9");

  // The later short switch ends the earlier temporary switch. On its expiry
  // the client falls back to the previous permanent profile, even when a
  // newer permanent switch has been scheduled for the future.
  await addSwitch(-15, 5, "Travel");
  timedClient.receive(await timedViewer.pollUpdate());
  expect(timedClient.active(now)).toBe("Travel");
  await addSwitch(15, 0, "Default-9");
  const current = (await openViewer(tenant)).initial;
  expect.soft(activeProfile(current, now)).toBe("Travel");
  expect.soft(current.treatments?.filter(t => t.mills === switchTime)).toHaveLength(1);
  expect.soft(current.treatments?.filter(t => t.mills === now + 15 * minute)).toHaveLength(1);
  expect.soft(current.sgvs?.at(-1)?.mills).toBe(now);
  expect.soft(await frameAt(-17)).toBe("Default-9");
  expect.soft(await frameAt(-12)).toBe("Travel");
  expect.soft(await frameAt(-6)).toBe("Travel");
}, 90_000);

it("recovers a recently uploaded long switch past an oversized treatment only in the live loader", async () => {
  const tenant = `backdated-switch-${crypto.randomUUID().slice(0, 8)}`;
  const store = env.ENTRY_STORE.getByName(tenant);
  const day = 86_400_000;
  const now = Date.now();
  await store.saveDocuments("profile", JSON.stringify([profileRevision(now - 5 * day, 1)]));
  await runInDurableObject(store, (_instance, state) => {
    const insert = (id: string, date: number, updated: number, fields: Document) =>
      state.storage.sql.exec(
        "INSERT INTO documents (collection,id,body,sort_time,created_at,updated_at) VALUES ('treatments',?,?,?,?,?)",
        id, JSON.stringify({ created_at: new Date(date).toISOString(), ...fields }), date, date, updated,
      );
    insert("older-upload", now - day, now - 120_000, { eventType: "Note", values: Array(8100).fill(0) });
    insert("backdated-switch", now - 3 * day, now - 60_000, { eventType: "Profile Switch", duration: 4 * 1440, profile: "Travel" });
  });
  await evictDurableObject(store);
  const live = (await openViewer(tenant)).initial;
  expect(live.treatments?.map(t => t._id)).toEqual(["backdated-switch"]);
  expect(activeProfile(live, now)).toBe("Travel");
  await runInDurableObject(store, (instance, state) => {
    const spy = vi.spyOn(state.storage.sql, "exec");
    const root = instance as unknown as { realtimeSnapshot(at: number): Update };
    try {
      for (const offset of [1, 2, 3]) {
        const at = now + offset * 60_000;
        expect(activeProfile(root.realtimeSnapshot(at), at)).toBe("Travel");
      }
      expect(spy.mock.calls.filter(([query]) => query.includes("ORDER BY updated_at ASC, id ASC"))).toHaveLength(0);
      const expired = now + 16 * 60_000;
      expect(activeProfile(root.realtimeSnapshot(expired), expired)).toBe("Default-1");
    } finally {
      spy.mockRestore();
    }
  });
  const historicalAt = now - 10 * 60_000;
  const historical = await (await request(tenant, `/api/v2/ddata/at/${historicalAt}`)).json<Update>();
  expect(activeProfile(historical, historicalAt)).toBe("Default-1");
  expect(activeProfile((await openViewer(tenant)).initial, now)).toBe("Travel");
  expect(await store.deleteDocuments("treatments", ["backdated-switch"])).toBe(1);
  expect(activeProfile((await openViewer(tenant)).initial, now)).toBe("Default-1");
});

it.each(["oversized future", "tied temporary", "tied permanent"])("keeps the effective switch with %s data", async (scenario) => {
  const tenant = `switch-edge-${crypto.randomUUID().slice(0, 8)}`;
  const store = env.ENTRY_STORE.getByName(tenant);
  const minute = 60_000;
  const day = 1440 * minute;
  const now = Date.now();
  const profile = profileRevision(now - 10 * day, 1);
  await store.saveDocuments("profile", JSON.stringify([{ ...profile, store: {
    ...profile.store, Temporary: profile.store.Travel, Ignored: profile.store.Travel,
  } }]));
  await runInDurableObject(store, (_instance, state) => {
    const insert = (id: string, date: number, updated: number, fields: Document) =>
      state.storage.sql.exec(
        "INSERT INTO documents (collection,id,body,sort_time,created_at,updated_at) VALUES ('treatments',?,?,?,?,?)",
        id, JSON.stringify({ created_at: new Date(date).toISOString(), ...fields }), date, date, updated,
      );
    const prior = scenario === "oversized future" ? now - 4 * day : now - 60 * minute;
    insert("01", prior, prior, { eventType: "Profile Switch", duration: 0, profile: "Travel" });
    if (scenario === "oversized future") {
      insert("02", now - 30 * minute, now - 30 * minute, { eventType: "Profile Switch", duration: 1, profile: "Temporary" });
      insert("03", now + day, now, { eventType: "Profile Switch", duration: 0, profile: "Ignored", text: "x".repeat(901_000) });
    } else {
      // Truncate the ordinary prefix, then force both switch candidates to
      // compete at the exact same mills. The browser keeps the first ID.
      insert("00", now - day, now - day, { eventType: "Note", values: Array(8100).fill(0) });
      insert("10", now - 5 * minute, now - 25 * minute, { eventType: "Profile Switch", duration: 10, profile: "Temporary" });
      insert("11", now - 5 * minute, now - 20 * minute, {
        eventType: "Profile Switch", duration: scenario === "tied permanent" ? 0 : 20, profile: "Ignored",
      });
    }
  });
  await evictDurableObject(store);
  const snapshot = (await openViewer(tenant)).initial;
  expect(activeProfile(snapshot, now)).toBe(scenario === "oversized future" ? "Travel" : "Temporary");
  expect(activeProfile(snapshot, now + 6 * minute)).toBe("Travel");
  const later = now + 7 * minute;
  const fresh = await (await request(tenant, `/api/v2/ddata/at/${later}`)).json<Update>();
  expect(activeProfile(fresh, later)).toBe("Travel");
});

it("trims only the oldest SGVs needed for a byte-heavy profile and keeps every SGV if it cannot fit", async () => {
  const tenant = `byte-profile-${crypto.randomUUID().slice(0, 8)}`;
  const store = env.ENTRY_STORE.getByName(tenant);
  const now = Date.now();
  const device = "界".repeat(1_333); // 3,999 bytes of UTF-8 per glucose point.
  const dates = [4, 3, 2, 1].map(minutes => now - minutes * 60_000);
  const sgvs = dates.map((date, i) => ({ ...reading(date, i), device }));
  const installProfile = async (payloadBytes: number, hiddenCopy = false) => {
    const profile = profileRevision(now - 24 * 60 * 60_000, 1);
    const chunks = Array.from({ length: 4 }, () => "x".repeat(payloadBytes / 4));
    const document = {
      ...profile,
      _id: "byte-profile",
      // A stored profile may exceed the size allowed for a single HTTP upload.
      // All text fields individually fit the realtime parser's string limit.
      ...(hiddenCopy ? { store: { ...profile.store, "Travel@@@@@fixture": { chunks } } } : { chunks }),
    };
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO documents (collection, id, body, sort_time, created_at, updated_at) VALUES ('profile', ?, ?, ?, ?, ?)",
        document._id, JSON.stringify(document), now, now, now,
      );
    });
    await evictDurableObject(store);
  };
  const getSnapshot = async () => (await openViewer(tenant)).initial;
  const mills = (snapshot: Update) => snapshot.sgvs?.map(point => point.mills);
  await store.putEntries(parseEntryPayload(sgvs));
  const noProfile = await getSnapshot();
  expect(mills(noProfile)).toEqual(dates);

  await installProfile(888_000);
  const fits = await getSnapshot();
  expect(fits.profiles?.map(p => p._id)).toEqual(["byte-profile"]);
  expect(mills(fits)).toEqual(dates.slice(-2));
  const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  expect(byteLength(fits)).toBeLessThanOrEqual(REALTIME_SNAPSHOT_MAX_BYTES);
  expect(byteLength({ ...fits, sgvs: noProfile.sgvs!.slice(-3) })).toBeGreaterThan(REALTIME_SNAPSHOT_MAX_BYTES);

  // Browser snapshots filter internal profile copies; ddata deliberately retains them.
  await installProfile(888_000, true);
  const publicProfile = await getSnapshot();
  expect(mills(publicProfile)).toEqual(dates);
  expect(publicProfile.profiles?.[0]?.store).toHaveProperty("Travel");
  expect(publicProfile.profiles?.[0]?.store).not.toHaveProperty("Travel@@@@@fixture");
  const rawProfile = await (await request(tenant, "/api/v2/ddata/at")).json<Update>();
  expect(mills(rawProfile)).toEqual(dates.slice(-2));
  expect(rawProfile.profiles?.[0]?.store).toHaveProperty("Travel@@@@@fixture");

  await installProfile(898_000);
  const cannotFit = await getSnapshot();
  expect(cannotFit.profiles).toEqual([]);
  expect(cannotFit.sgvs).toEqual(noProfile.sgvs);
  // Prove this last document was parseable and would fit on its own.
  await runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec("DELETE FROM documents WHERE collection = 'entries'");
  });
  await evictDurableObject(store);
  expect((await getSnapshot()).profiles?.map(p => p._id)).toEqual(["byte-profile"]);
});
