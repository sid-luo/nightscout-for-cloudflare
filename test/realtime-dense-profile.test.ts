import { env } from "cloudflare:workers";
import { SELF, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { parseEntryPayload } from "../src/model";
import { REALTIME_SNAPSHOT_MAX_BYTES } from "../src/realtime/constants";
import { expect, it } from "vitest";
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
}, 90_000);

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
