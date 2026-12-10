import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { EntryStore } from "../src/entry-store";
import { decodeEngineIoV4PollingPayload, encodeEngineIoV4PollingPayload, wrapSocketIoV5Packet } from "../src/protocol";
import { REALTIME_CLEANUP_BATCH, REALTIME_POLL_STALE_SESSION_MS } from "../src/realtime/constants";
import { RealtimeSessionError, RealtimeSessionService } from "../src/realtime/session-service";
import { migrateRealtimeOutboundIndexV29, SqliteRealtimeSessionRepository } from "../src/realtime/session-repository";

type Measurement = { label: string; reads: number; writes: number; queries: { sql: string; calls: number; reads: number; writes: number }[] };

/** Count runtime cursor work, including index writes, not SQLite total_changes(). */
function recorder(storage: DurableObjectStorage) {
  const exec = storage.sql.exec.bind(storage.sql);
  const cursors: { sql: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  const spy = vi.spyOn(storage.sql, "exec").mockImplementation((statement, ...bindings) => {
    const cursor = exec(statement, ...bindings);
    cursors.push({ sql: statement.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  });
  return {
    restore: () => spy.mockRestore(),
    take(label: string): Measurement {
      const groups = new Map<string, { calls: number; reads: number; writes: number }>();
      for (const { sql, cursor } of cursors) {
        const group = groups.get(sql) ?? { calls: 0, reads: 0, writes: 0 };
        group.calls++;
        group.reads += cursor.rowsRead;
        group.writes += cursor.rowsWritten;
        groups.set(sql, group);
      }
      cursors.length = 0;
      const queries = [...groups].map(([sql, metrics]) => ({ sql, ...metrics }));
      return { label, reads: queries.reduce((sum, q) => sum + q.reads, 0), writes: queries.reduce((sum, q) => sum + q.writes, 0), queries };
    },
  };
}

describe("polling cursor budget and durable lease boundaries", () => {
  it("avoids rescanning all live sessions while an authorized client polls", async () => {
    const stub = env.ENTRY_STORE.getByName("poll-cleanup-budget-" + crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      const service = new RealtimeSessionService(state.storage, { now: () => now, pollWaitMs: 0 });
      (instance as unknown as { realtime: RealtimeSessionService }).realtime = service;
      const { sid } = service.createHandshake();
      const authorize = encodeEngineIoV4PollingPayload([
        wrapSocketIoV5Packet({ type: "connect", namespace: "/" }),
        wrapSocketIoV5Packet({ type: "event", namespace: "/", data: ["authorize", { client: "web" }] }),
      ]);
      await service.submitPost(sid, service.beginPost(sid), authorize);
      expect(new SqliteRealtimeSessionRepository(state.storage).requireSession(sid).readAllowed).toBe(true);
      await service.poll(sid);
      for (let i = 1; i < 64; i++) service.createHandshake();
      const capture = recorder(state.storage);
      const cleanupReads = (report: Measurement) => report.queries.filter(q => q.sql.includes("FROM realtime_sessions")
        && q.sql.includes("last_seen_at") && q.sql.includes("transport = 'polling'")).reduce((n, q) => n + q.reads, 0);
      try {
        for (let i = 0; i < 8; i++) {
          expect(await instance.realtimePollEnvelope(sid)).toMatchObject({ ok: true, value: { payload: "6" } });
        }
        const report = capture.take("eight polls, 64 live sessions");
        console.info("POLLING_LIVE_CLEANUP=" + JSON.stringify({ cleanupReads: cleanupReads(report), reads: report.reads, writes: report.writes }));
        expect(report.writes).toBe(0);
        expect(cleanupReads(report)).toBe(0);

        (instance as unknown as { realtime: RealtimeSessionService }).realtime =
          new RealtimeSessionService(state.storage, { now: () => now, pollWaitMs: 0 });
        expect(await instance.realtimePollEnvelope(sid)).toMatchObject({ ok: true, value: { payload: "6" } });
        const cold = capture.take("after session service reconstruction");
        expect(await instance.realtimePollEnvelope(sid)).toMatchObject({ ok: true, value: { payload: "6" } });
        const repeat = capture.take("second poll after reconstruction");
        console.info("POLLING_COLD_CLEANUP=" + JSON.stringify({ coldCleanupReads: cleanupReads(cold),
          repeatCleanupReads: cleanupReads(repeat), coldTotalReads: cold.reads, repeatTotalReads: repeat.reads }));
        expect(cleanupReads(cold)).toBeGreaterThanOrEqual(64);
        expect(cleanupReads(repeat)).toBe(0);
        expect(cold.writes + repeat.writes).toBe(0);
      } finally {
        capture.restore();
      }
    });
  });

  it.each(["GET", "POST"] as const)("durably closes a polling session when its pong expires during an outstanding %s", async method => {
    const stub = env.ENTRY_STORE.getByName("poll-timeout-" + crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      let now = Date.now();
      const service = new RealtimeSessionService(state.storage, { now: () => now, pollWaitMs: 10 });
      (instance as unknown as { realtime: RealtimeSessionService }).realtime = service;
      const { sid } = service.createHandshake();
      now += 25_000;
      expect(await instance.realtimePollEnvelope(sid)).toMatchObject({ ok: true, value: { payload: "2" } });
      now += 19_999;
      if (method === "GET") {
        const pending = instance.realtimePollEnvelope(sid);
        now++;
        expect(await pending).toMatchObject({ ok: false, error: { code: "unknown_sid" } });
      } else {
        const lease = service.beginPost(sid);
        now++;
        const pong = encodeEngineIoV4PollingPayload([{ type: "pong" }]);
        expect(await instance.realtimeSubmitPost(sid, lease, pong)).toMatchObject({ ok: false, error: { code: "unknown_sid" } });
      }
      const repository = new SqliteRealtimeSessionRepository(state.storage);
      expect(repository.getSession(sid)).toBeNull();
      expect(await instance.realtimeValidateSession(sid)).toMatchObject({ ok: false, error: { code: "unknown_sid" } });
    });
  });

  it("rechecks persisted polling timestamps at their stale boundary, after rollback and after restart", async () => {
    await runInDurableObject(env.ENTRY_STORE.getByName("poll-cleanup-boundaries-" + crypto.randomUUID()), (_, state) => {
      const now = Date.now();
      const stale = now - REALTIME_POLL_STALE_SESSION_MS;
      const repository = new SqliteRealtimeSessionRepository(state.storage);
      const socket = repository.createSession(stale, "websocket");
      const fresh = repository.createSession(now);
      expect(repository.cleanupOpportunity(now)).toEqual([]);
      for (let i = 0; i <= REALTIME_CLEANUP_BATCH; i++) repository.createSession(stale - 5);
      expect(() => state.storage.transactionSync(() => {
        expect(repository.cleanupOpportunityInTransaction(now)).toHaveLength(REALTIME_CLEANUP_BATCH);
        throw new Error("test rollback");
      })).toThrow("test rollback");
      expect(repository.cleanupOpportunity(now)).toHaveLength(REALTIME_CLEANUP_BATCH);
      expect(repository.cleanupOpportunity(now - 1)).toHaveLength(1);
      expect(repository.cleanupOpportunity(now)).toEqual([]);

      fresh.lastSeenAt = stale + 2;
      repository.updateSession(fresh);
      expect(repository.cleanupOpportunity(now + 1)).toEqual([]);
      const afterRestart = new SqliteRealtimeSessionRepository(state.storage);
      expect(afterRestart.cleanupOpportunity(now + 1)).toEqual([]);
      expect(afterRestart.cleanupOpportunity(now + 2)).toEqual([{ sid: fresh.sid, socketConnected: false }]);
      expect(afterRestart.getSession(socket.sid)).not.toBeNull();
    });
  });

  it("keeps another polling client's backlog out of the WebSocket alarm lookup", async () => {
    const stub = env.ENTRY_STORE.getByName("polling-backlog-" + crypto.randomUUID());
    const reports = await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      const service = new RealtimeSessionService(state.storage, { now: () => now, pollWaitMs: 0 });
      (instance as unknown as { realtime: RealtimeSessionService }).realtime = service;
      const live = service.createHandshake().sid;
      const slow = service.createHandshake().sid;
      const repository = new SqliteRealtimeSessionRepository(state.storage);
      const meter = recorder(state.storage);
      try {
        const empty = await instance.realtimePollEnvelope(live);
        expect(empty).toMatchObject({ ok: true, value: { payload: "6" } });
        const emptyPoll = meter.take("empty-poll");
        repository.enqueueFrames(slow, Array.from({ length: 120 }, () => "4data"), now);
        meter.take("prepare polling backlog");
        expect(await instance.realtimePollEnvelope(live)).toEqual(empty);
        const backloggedPoll = meter.take("another client owns 120 polling frames");
        expect(service.nextDeadline()).toBeNull();
        const socket = repository.createSession(now, "websocket");
        repository.enqueueFrames(socket.sid, ["4first"], now + 20);
        repository.enqueueFrames(socket.sid, ["4second"], now + 10);
        meter.take("prepare mixed backlog");
        expect(service.nextDeadline()).toBe(now + 10);
        const mixed = meter.take("120 polling and 2 websocket frames");
        expect(repository.listQueuedWebSocketSessionIds(16)).toEqual([socket.sid]);
        const other = repository.createSession(now, "websocket");
        repository.enqueueFrames(other.sid, ["4earlier"], now + 5);
        expect(service.nextDeadline()).toBe(now + 5);
        expect(repository.listQueuedWebSocketSessionIds(16)).toEqual([other.sid, socket.sid]);
        expect(repository.dequeueFrames(other.sid)).toEqual(["4earlier"]);
        expect(service.nextDeadline()).toBe(now + 10);
        expect(repository.dequeueFrames(socket.sid)).toEqual(["4first", "4second"]);
        expect(service.nextDeadline()).toBeNull();
        repository.scheduleWebSocketClosure(socket.sid, 1000, "cleanup", now, now);
        expect(service.nextDeadline()).toBe(now);
        expect(repository.dequeueFrames(slow)).toHaveLength(120);
        return [emptyPoll, backloggedPoll, mixed].map(({ label, reads, writes }) => ({ label, reads, writes }));
      } finally {
        meter.restore();
      }
    });
    console.log("POLLING_BACKLOG=" + JSON.stringify(reports));
    expect(reports[1]!.reads - reports[0]!.reads).toBeLessThan(20);
    expect(reports[2]!.reads).toBeLessThan(20);
    expect(reports.every(report => report.writes === 0)).toBe(true);
  });

  for (const connections of [1, 4]) {
    it(`measures ${connections} live SIDs through empty polls and five minutes of complete RPC heartbeats`, async () => {
      const stub = env.ENTRY_STORE.getByName(`polling-cursors-${crypto.randomUUID()}`);
      const reports = await runInDurableObject(stub, async (instance: EntryStore, state) => {
        let now = Date.now();
        const service = new RealtimeSessionService(state.storage, { now: () => now, pollWaitMs: 0 });
        // Invoke EntryStore's real envelope/lease RPC wrappers, including their
        // WebSocket flush and shared alarm/deadline work, against a fake clock.
        (instance as unknown as { realtime: RealtimeSessionService }).realtime = service;
        const sids = Array.from({ length: connections }, () => service.createHandshake().sid);
        const capture = recorder(state.storage);
        const measured: Measurement[] = [];
        try {
          for (const sid of sids) {
            expect(await instance.realtimePollEnvelope(sid)).toMatchObject({ ok: true, value: { payload: "6", jsonpIndex: null } });
          }
          measured.push(capture.take(`empty-poll-${connections}`));
          for (let cycle = 0; cycle < 12; cycle++) {
            now += 25_000;
            for (const sid of sids) {
              expect(await instance.realtimePollEnvelope(sid)).toMatchObject({ ok: true, value: { payload: "2" } });
              const lease = await instance.realtimeBeginPostEnvelope(sid);
              expect(lease.ok).toBe(true);
              if (!lease.ok) throw new Error(lease.error.message);
              expect(await instance.realtimeSubmitPost(sid, lease.value.token,
                encodeEngineIoV4PollingPayload([{ type: "pong" }]))).toEqual({ ok: true, value: null });
            }
          }
          measured.push(capture.take(`five-minute-heartbeats-${connections}`));
          expect(service.nextDeadline()).toBeNull();
          const sessionCount = state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM realtime_sessions").one().count;
          expect(sessionCount).toBe(connections);
          expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM realtime_outbound_packets").one().count).toBe(0);
        } finally {
          capture.restore();
        }
        return measured;
      });
      for (const report of reports) console.log(JSON.stringify(report));
      expect(reports[0]!.writes).toBe(0);
      expect(reports[1]!.writes).toBeGreaterThanOrEqual(24 * connections);
      // Measured pre-repair complete RPC reads: 17/92 for an empty poll,
      // 457/2548 for five minutes. Preserve every heartbeat and durable write,
      // while avoiding 4 reads per empty poll and 3 per heartbeat cycle.
      expect(reports[0]!.reads).toBeLessThanOrEqual((connections === 1 ? 17 : 92) - 4 * connections);
      expect(reports[1]!.reads).toBeLessThanOrEqual((connections === 1 ? 457 : 2548) - 36 * connections);
      expect(reports[1]!.writes).toBe(27 * connections);
    });
  }

  it("rechecks durable queue counters after a pending empty poll is awakened by a new frame", async () => {
    const stub = env.ENTRY_STORE.getByName(`polling-queue-wake-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      const service = new RealtimeSessionService(state.storage, { now: () => now, pollWaitMs: 1_000 });
      const { sid } = service.createHandshake();
      const pending = service.poll(sid);
      const lease = service.beginPost(sid);
      await service.submitPost(sid, lease, encodeEngineIoV4PollingPayload([
        wrapSocketIoV5Packet({ type: "connect", namespace: "/" }),
      ]));
      const packets = decodeEngineIoV4PollingPayload(await pending);
      expect(packets.some((packet) => packet.type === "message")).toBe(true);
      expect(packets.some((packet) => packet.type === "noop")).toBe(false);
      expect(new SqliteRealtimeSessionRepository(state.storage).getSession(sid)?.outboundPackets).toBe(0);
    });
  });

  it("keeps POST leases authoritative when the service is reconstructed between begin and pong", async () => {
    const stub = env.ENTRY_STORE.getByName(`polling-durable-lease-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (_instance, state) => {
      let now = Date.now();
      const original = new RealtimeSessionService(state.storage, { now: () => now });
      const { sid } = original.createHandshake();
      const lease = original.beginPost(sid);
      const repository = new SqliteRealtimeSessionRepository(state.storage);
      expect(repository.getSession(sid)?.postToken).toBe(lease);
      now += 1_000;
      const resumed = new RealtimeSessionService(state.storage, { now: () => now });
      await resumed.submitPost(sid, lease, encodeEngineIoV4PollingPayload([{ type: "pong" }]));
      expect(repository.getSession(sid)?.postToken).toBeNull();

      const expired = resumed.beginPost(sid);
      now += 15_001;
      const afterPause = new RealtimeSessionService(state.storage, { now: () => now });
      await expect(afterPause.submitPost(sid, expired, encodeEngineIoV4PollingPayload([{ type: "pong" }]))).rejects.toBeInstanceOf(RealtimeSessionError);
      expect(repository.getSession(sid)).toBeNull();
    });
  });

  it("still closes an overlapping POST after reconstruction instead of trusting memory", async () => {
    const stub = env.ENTRY_STORE.getByName(`polling-overlap-lease-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      const original = new RealtimeSessionService(state.storage, { now: () => now });
      const { sid } = original.createHandshake();
      original.beginPost(sid);
      const resumed = new RealtimeSessionService(state.storage, { now: () => now });
      expect(() => resumed.beginPost(sid)).toThrowError(RealtimeSessionError);
      expect(new SqliteRealtimeSessionRepository(state.storage).getSession(sid)).toBeNull();
    });
  });

  it("retires only the duplicate FIFO index, preserving queued frames and reducing each frame's writes", async () => {
    const stub = env.ENTRY_STORE.getByName(`polling-fifo-index-${crypto.randomUUID()}`);
    const reports = await runInDurableObject(stub, async (_instance, state) => {
      const repository = new SqliteRealtimeSessionRepository(state.storage);
      const now = Date.now();
      const session = repository.createSession(now);
      const frames = ["4first", "4second", "4third", "4fourth"];
      // Reproduce the supported deployed schema explicitly, even after new
      // objects stop creating the redundant index.
      state.storage.sql.exec("CREATE INDEX realtime_outbound_by_session ON realtime_outbound_packets(sid, sequence)");
      const capture = recorder(state.storage);
      try {
        repository.enqueueFrames(session.sid, frames, now);
        expect(repository.dequeueFrames(session.sid)).toEqual(frames);
        const before = capture.take("four-frame-cycle-duplicate-index");

        repository.enqueueFrames(session.sid, frames, now);
        const snapshot = repository.peekFrames(session.sid);
        const queued = repository.requireSession(session.sid);
        capture.take("fixture");
        migrateRealtimeOutboundIndexV29(state.storage);
        const migration = capture.take("drop-duplicate-index");
        expect(repository.peekFrames(session.sid)).toEqual(snapshot);
        expect(repository.requireSession(session.sid)).toEqual(queued);
        migrateRealtimeOutboundIndexV29(state.storage);
        const indexes = state.storage.sql.exec<{ name: string; origin: string }>("PRAGMA index_list(realtime_outbound_packets)").toArray();
        expect(indexes.some((index) => index.name === "realtime_outbound_by_session")).toBe(false);
        expect(indexes.some((index) => index.origin === "pk")).toBe(true);
        const plan = state.storage.sql.exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT sequence, packet, byte_length FROM realtime_outbound_packets WHERE sid = ? ORDER BY sequence LIMIT 128",
          session.sid,
        ).toArray().map((row) => row.detail).join(" ");
        expect(plan).toMatch(/USING INDEX sqlite_autoindex_realtime_outbound_packets/);
        expect(plan).not.toMatch(/TEMP B-TREE/);
        expect(repository.dequeueFrames(session.sid)).toEqual(frames);
        capture.take("fixture");
        repository.enqueueFrames(session.sid, frames, now);
        expect(repository.dequeueFrames(session.sid)).toEqual(frames);
        const after = capture.take("four-frame-cycle-primary-key-only");
        // The actual runtime cursor charges one fewer index write per INSERT;
        // its DELETE accounting does not add a second saving per frame.
        expect(after.writes).toBe(before.writes - frames.length);
        expect(after.reads).toBeLessThanOrEqual(before.reads);
        return [before, migration, after];
      } finally {
        capture.restore();
      }
    });
    for (const report of reports) console.log(JSON.stringify(report));
  });
});
