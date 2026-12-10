import { DurableObject } from "cloudflare:workers";
import {
  dexcomShareConfigFingerprint,
  dexcomSharePublicStatus,
  initialDexcomShareState,
  parseDexcomShareState,
  resolveDexcomShareConfig,
  runDexcomShareCycle,
  type DexcomShareCycleResult,
  type DexcomShareEnvironment,
  type DexcomSharePersistedState,
} from "./dexcom-share";
import type { EntryStore } from "./entry-store";
import type { ValidatedEntry } from "./model";
import { durableObjectDailyQuotaCode, durableObjectWriteQuotaResetAt } from "./platform-errors";

const CONNECTOR_RECORD_KEY = "dexcom-share-connector";
const CONNECTOR_RECORD_VERSION = 1;
const CONNECTOR_INTERNAL_RETRY_MS = 2.5 * 60_000;
const TENANT = /^[a-z0-9][a-z0-9_-]{0,63}$/;

interface DexcomShareConnectorEnv extends DexcomShareEnvironment {
  ENTRY_STORE: DurableObjectNamespace<EntryStore>;
}

interface DexcomShareConnectorRecord {
  version: 1;
  tenant: string;
  generation: string;
  configFingerprint: string;
  state: DexcomSharePersistedState;
  nextDueAt: number;
}

interface EntryStoreWriteEnvelope {
  ok: boolean;
}

function timestamp(value: unknown): number | null {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function connectorTenant(value: unknown): string | null {
  return typeof value === "object" && value !== null && "tenant" in value
      && typeof value.tenant === "string" && TENANT.test(value.tenant) ? value.tenant : null;
}

function connectorRecord(value: unknown): DexcomShareConnectorRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const tenant = connectorTenant(record);
  const generation = typeof record.generation === "string"
      && record.generation.length > 0
      && record.generation.length <= 128
    ? record.generation
    : null;
  const configFingerprint = typeof record.configFingerprint === "string"
      && /^[0-9a-f]{64}$/.test(record.configFingerprint)
    ? record.configFingerprint
    : null;
  const nextDueAt = timestamp(record.nextDueAt);
  if (
    record.version !== CONNECTOR_RECORD_VERSION
    || tenant === null
    || generation === null
    || configFingerprint === null
    || nextDueAt === null
  ) {
    return null;
  }
  return {
    version: CONNECTOR_RECORD_VERSION,
    tenant,
    generation,
    configFingerprint,
    state: parseDexcomShareState(record.state, configFingerprint),
    nextDueAt,
  };
}

function internalFailureState(
  state: DexcomSharePersistedState,
  now: number,
): DexcomSharePersistedState {
  return {
    ...state,
    lastAttemptAt: now,
    consecutiveFailures: Math.min(1_000_000, state.consecutiveFailures + 1),
    lastErrorCode: "internal_error",
  };
}

export class DexcomShareConnector extends DurableObject<DexcomShareConnectorEnv> {
  private validateTenant(tenant: string): string {
    if (!TENANT.test(tenant)) throw new Error("invalid connector tenant");
    return tenant;
  }

  private async storedRecord(): Promise<DexcomShareConnectorRecord | null> {
    return connectorRecord(await this.ctx.storage.get(CONNECTOR_RECORD_KEY));
  }

  private async clear(tx: DurableObjectTransaction, raw: unknown): Promise<void> {
    if (raw !== undefined) await tx.delete(CONNECTOR_RECORD_KEY);
    if (await tx.getAlarm() !== null) await tx.deleteAlarm();
  }

  private async initialize(tx: DurableObjectTransaction, tenant: string, configFingerprint: string): Promise<void> {
    const record: DexcomShareConnectorRecord = {
      version: CONNECTOR_RECORD_VERSION,
      tenant,
      generation: crypto.randomUUID(),
      configFingerprint,
      state: initialDexcomShareState(configFingerprint),
      nextDueAt: Date.now() + 1,
    };
    await tx.put(CONNECTOR_RECORD_KEY, record);
    await tx.setAlarm(record.nextDueAt);
  }

  async reconcile(tenantValue: string): Promise<void> {
    const tenant = this.validateTenant(tenantValue);
    const config = resolveDexcomShareConfig(this.env);
    const configFingerprint = config.enabled ? await dexcomShareConfigFingerprint(config) : null;
    await this.ctx.storage.transaction(async tx => {
      const raw = await tx.get(CONNECTOR_RECORD_KEY);
      const owner = connectorTenant(raw);
      if (owner !== null && owner !== tenant) {
        throw new Error("connector tenant mismatch");
      }
      const existing = connectorRecord(raw);
      if (configFingerprint === null) {
        await this.clear(tx, raw);
      } else if (existing === null || existing.configFingerprint !== configFingerprint) {
        await this.initialize(tx, tenant, configFingerprint);
      } else if (await tx.getAlarm() === null) {
        await tx.setAlarm(Math.max(Date.now() + 1, existing.nextDueAt));
      }
    });
  }

  async statusJson(tenantValue: string): Promise<string> {
    const tenant = this.validateTenant(tenantValue);
    await this.reconcile(tenant);
    const config = resolveDexcomShareConfig(this.env);
    if (!config.enabled) {
      return JSON.stringify(dexcomSharePublicStatus(config, null, null));
    }
    const configFingerprint = await dexcomShareConfigFingerprint(config);
    const record = await this.storedRecord();
    if (record !== null && record.tenant !== tenant) {
      throw new Error("connector tenant mismatch");
    }
    const state = record !== null
        && record.configFingerprint === configFingerprint
      ? record.state
      : null;
    return JSON.stringify(
      dexcomSharePublicStatus(
        config,
        state,
        state === null ? null : record!.nextDueAt,
      ),
    );
  }

  private async commitCycle(
    expected: DexcomShareConnectorRecord,
    state: DexcomSharePersistedState,
    nextDueAt: number,
    entries: ValidatedEntry[],
  ): Promise<void> {
    const config = resolveDexcomShareConfig(this.env);
    const currentFingerprint = config.enabled ? await dexcomShareConfigFingerprint(config) : null;
    const snapshot = await this.ctx.storage.transaction(async tx => {
      const raw = await tx.get(CONNECTOR_RECORD_KEY);
      const current = connectorRecord(raw);
      const owner = connectorTenant(raw);
      if ((owner !== null && owner !== expected.tenant) || (current !== null && current.generation !== expected.generation)) {
        return null;
      }
      if (currentFingerprint === null) {
        await this.clear(tx, raw);
        return null;
      }
      if (current === null) return null;
      if (current.configFingerprint !== currentFingerprint) {
        await this.initialize(tx, current.tenant, currentFingerprint);
        return null;
      }
      return current;
    });
    if (snapshot === null) return;

    let committedState = state;
    let committedDueAt = nextDueAt;
    if (entries.length > 0) {
      try {
        const envelope = JSON.parse(
          await this.env.ENTRY_STORE
            .getByName(snapshot.tenant)
            .putEntriesJson(entries),
        ) as EntryStoreWriteEnvelope;
        if (envelope.ok !== true) throw new Error("entry store rejected connector batch");
      } catch (error) {
        const now = Date.now();
        committedState = internalFailureState(snapshot.state, now);
        const quota = durableObjectDailyQuotaCode(error);
        if (quota !== null) committedState.lastErrorCode = quota;
        committedDueAt = quota === null ? now + CONNECTOR_INTERNAL_RETRY_MS : durableObjectWriteQuotaResetAt(now);
      }
    }

    await this.ctx.storage.transaction(async tx => {
      const current = connectorRecord(await tx.get(CONNECTOR_RECORD_KEY));
      if (
        current === null
        || current.tenant !== snapshot.tenant
        || current.generation !== snapshot.generation
        || current.configFingerprint !== snapshot.configFingerprint
      ) {
        return;
      }
      const updated: DexcomShareConnectorRecord = {
        ...current,
        state: committedState,
        nextDueAt: committedDueAt,
      };
      await tx.put(CONNECTOR_RECORD_KEY, updated);
      await tx.setAlarm(committedDueAt);
    });
  }

  override async alarm(): Promise<void> {
    const config = resolveDexcomShareConfig(this.env);
    const expected = await this.ctx.storage.transaction(async tx => {
      const raw = await tx.get(CONNECTOR_RECORD_KEY);
      const current = connectorRecord(raw);
      if (config.enabled && current !== null) return current;
      await this.clear(tx, raw);
      return null;
    });
    if (!config.enabled || expected === null) return;
    const configFingerprint = await dexcomShareConfigFingerprint(config);
    if (expected.configFingerprint !== configFingerprint) {
      await this.reconcile(expected.tenant);
      return;
    }
    if (Date.now() < expected.nextDueAt) {
      await this.ctx.storage.setAlarm(expected.nextDueAt);
      return;
    }

    let result: DexcomShareCycleResult;
    try {
      result = await runDexcomShareCycle({
        config,
        configFingerprint,
        state: expected.state,
        now: Date.now(),
        latestLocalEntryAt: null,
      });
    } catch {
      const now = Date.now();
      await this.commitCycle(
        expected,
        internalFailureState(expected.state, now),
        now + CONNECTOR_INTERNAL_RETRY_MS,
        [],
      );
      return;
    }
    await this.commitCycle(expected, result.state, result.nextDueAt, result.validatedEntries);
  }
}
