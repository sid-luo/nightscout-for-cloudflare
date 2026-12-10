import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { SourceConnector } from '../src/source-connector';
import { WebhookDelivery, type WebhookEnvironment, type WebhookPayload } from '../src/webhook-delivery';
import type { SourceEnvironment } from '../src/connectors/config';
import { requestJson } from '../src/connectors/http';
import { durableObjectWriteQuotaResetAt } from '../src/platform-errors';

afterEach(()=>vi.unstubAllGlobals());
const sourceKey='source-connector-v1', webhookKey='webhook-outbox-v1';
const name=()=>`failure-${crypto.randomUUID()}`;
const payload=(mills:number):WebhookPayload=>({source:'nightscout',mgdl:110,mills,iso:new Date(mills).toISOString()});
function restore(target:Record<string,unknown>,before:Record<string,unknown>){for(const k of Object.keys(target))if(!(k in before))delete target[k];Object.assign(target,before);}

it('source auth failure clears only its session, retains cursor and schedules backoff without health detail',async()=>{
 const tenant=name(),stub=env.SOURCE_CONNECTOR.getByName(tenant);
 vi.stubGlobal('fetch',vi.fn(async()=>new Response('private credential diagnostic',{status:401})));
 await runInDurableObject(stub,async(instance,state)=>{
  const target=(instance as unknown as {env:SourceEnvironment}).env;const before={...target};
  try{
   Object.assign(target,{ENABLE:'connect',CONNECT_SOURCE:'nightscout',CONNECT_SOURCE_ENDPOINT:'https://source.example.test?token=synthetic',CONNECT_SOURCE_COLLECTIONS:'entries'});
   await (instance as SourceConnector).reconcile(tenant);await state.storage.setAlarm(Date.now()+600000);
   const original=await state.storage.get<Record<string,unknown>>(sourceKey);
   const since=Date.now()-600000;
   await state.storage.put(sourceKey,{...original,nextDue:0,progress:{cursors:{entries:{since,afterId:'111111111111111111111111'}},session:{expires:Date.now()+3600000,data:{bearer:'synthetic-session'}}}});
   const started=Date.now();await (instance as SourceConnector).alarm();
   const saved=await state.storage.get<{progress:{session?:unknown;cursors:{entries:{since:number}}};nextDue:number}>(sourceKey);
   expect(saved?.progress.session).toBeUndefined();expect(saved?.progress.cursors.entries.since).toBe(since);expect(saved?.nextDue).toBeGreaterThanOrEqual(started+1800000);
   const status=await (instance as SourceConnector).statusJson(tenant);expect(JSON.parse(status)).toMatchObject({state:'backoff',consecutiveFailures:1,lastErrorCode:'authentication_failed'});expect(status).not.toMatch(/private|synthetic|bearer/);
  }finally{restore(target as Record<string,unknown>,before);await state.storage.deleteAlarm();}
 });
});

it('disabling a source while its request is in flight prevents the stale result from being ingested',async()=>{
 const tenant=name(),stub=env.SOURCE_CONNECTOR.getByName(tenant);
 await runInDurableObject(stub,async(instance,state)=>{
  const target=(instance as unknown as {env:SourceEnvironment}).env,before={...target};
  try{
   Object.assign(target,{ENABLE:'connect',CONNECT_SOURCE:'nightscout',CONNECT_SOURCE_ENDPOINT:'https://source.example.test',CONNECT_SOURCE_COLLECTIONS:'entries'});
   await (instance as SourceConnector).reconcile(tenant);await state.storage.setAlarm(Date.now()+600000);await state.storage.put(sourceKey,{...await state.storage.get<Record<string,unknown>>(sourceKey),nextDue:0});
   vi.stubGlobal('fetch',async()=>{target.ENABLE='';await (instance as SourceConnector).reconcile(tenant);return Response.json([{_id:'111111111111111111111111',type:'sgv',sgv:110,date:Date.now()-1000}]);});
   await (instance as SourceConnector).alarm();expect(await state.storage.get(sourceKey)).toBeUndefined();expect(await state.storage.getAlarm()).toBeNull();
  }finally{restore(target as Record<string,unknown>,before);await state.storage.deleteAlarm();}
 });
 expect(await env.ENTRY_STORE.getByName(tenant).getEntries({count:10,filters:[],sort:[{field:'date',direction:'desc'}]})).toHaveLength(0);
});

it.each([
  ['read', 'storage_read_quota_exceeded'],
  ['written', 'storage_write_quota_exceeded'],
])('retains the source cursor until the daily rows-%s quota resets', async (kind, code) => {
  const tenant = name();
  const stub = env.SOURCE_CONNECTOR.getByName(tenant);
  await runInDurableObject(stub, async (instance, state) => {
    const connector = instance as SourceConnector;
    const target = (instance as unknown as { env: SourceEnvironment & Record<string, unknown> }).env;
    const before = { ...target };
    try {
      Object.assign(target, { ENABLE: 'connect', CONNECT_SOURCE: 'nightscout',
        CONNECT_SOURCE_ENDPOINT: 'https://source.example.test', CONNECT_SOURCE_COLLECTIONS: 'entries' });
      await connector.reconcile(tenant);
      await state.storage.setAlarm(Date.now() + 600_000);
      const date = Date.now() - 1000;
      const cursor = { since: date - 600_000 };
      const saved = await state.storage.get<Record<string, unknown>>(sourceKey);
      await state.storage.put(sourceKey, { ...saved, nextDue: 0, progress: { cursors: { entries: cursor } } });
      const fetcher = vi.fn(async () => Response.json([{ _id: '111111111111111111111111', type: 'sgv', sgv: 110, date }]));
      vi.stubGlobal('fetch', fetcher);
      if (kind === 'written') {
        await runInDurableObject(env.ENTRY_STORE.getByName(tenant), async entryStore => {
          (entryStore as unknown as { storageWriteQuotaBlockedUntil: number }).storageWriteQuotaBlockedUntil =
            durableObjectWriteQuotaResetAt();
        });
      } else {
        target.ENTRY_STORE = { getByName: () => ({ putEntriesJson: async () => {
          throw new Error(`remote: Exceeded allowed rows ${kind} in Durable Objects free tier.`);
        } }) };
      }
      await connector.alarm();
      const status = JSON.parse(await connector.statusJson(tenant));
      expect(status).toMatchObject({ state: 'backoff', lastErrorCode: code, lastSuccessAt: null });
      const next = durableObjectWriteQuotaResetAt(status.lastAttemptAt);
      expect(status.nextAttemptAt).toBe(next);
      expect(await state.storage.getAlarm()).toBe(next);
      const record = await state.storage.get<{ progress: unknown }>(sourceKey);
      expect(record?.progress).toEqual({ cursors: { entries: cursor } });
      await connector.alarm();
      expect(fetcher).toHaveBeenCalledTimes(1);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(next);
      try {
        target.ENTRY_STORE = before.ENTRY_STORE;
        const checkpointError = new Error('local connector checkpoint failed');
        const transaction = vi.spyOn(state.storage, 'transaction').mockRejectedValueOnce(checkpointError);
        try {
          await expect(connector.alarm()).rejects.toThrow(checkpointError.message);
          expect((await state.storage.get<{ progress: unknown }>(sourceKey))?.progress).toEqual(record?.progress);
        } finally {
          transaction.mockRestore();
        }
        await connector.alarm();
        const recovered = JSON.parse(await connector.statusJson(tenant));
        expect(recovered).toMatchObject({ state: 'ok', lastSuccessAt: next, lastErrorCode: null, consecutiveFailures: 0 });
        expect(recovered.nextAttemptAt).toBeGreaterThan(next);
        const resumed = await state.storage.get<{ progress: unknown }>(sourceKey);
        expect(resumed?.progress).toEqual({ cursors: { entries: { since: date, afterId: '111111111111111111111111' } } });
        expect(fetcher).toHaveBeenCalledTimes(3);
      } finally {
        clock.mockRestore();
      }
    } finally {
      restore(target, before);
      await state.storage.deleteAlarm();
    }
  });
});

it.each([
  { status: 429, hint: 'delta', delay: 8 * 3600_000 },
  { status: 503, hint: 'date', delay: 8 * 3600_000 },
  { status: 503, hint: 'enormous', delay: 7 * 86400_000 },
  { status: 429, hint: 'short', delay: 150_000 },
  { status: 503, hint: 'invalid', delay: 150_000 },
  { status: 503, hint: 'stale', delay: 150_000 },
  { status: 500, hint: 'delta', delay: 150_000 },
])('defers the source until its $status / $hint retry window ends', async ({ status, hint, delay }) => {
  const tenant = name();
  await runInDurableObject(env.SOURCE_CONNECTOR.getByName(tenant), async (instance, state) => {
    const connector = instance as SourceConnector;
    const settings = (instance as unknown as { env: SourceEnvironment }).env;
    const previous = { ...settings };
    const started = Math.floor(Date.now() / 1000) * 1000;
    let now = started;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      Object.assign(settings, { ENABLE: 'connect', CONNECT_SOURCE: 'nightscout',
        CONNECT_SOURCE_ENDPOINT: 'https://source.example.test?token=synthetic', CONNECT_SOURCE_COLLECTIONS: 'entries' });
      await connector.reconcile(tenant);
      await state.storage.setAlarm(started + 600_000);
      const cursor = { since: started - 600_000 };
      const progress = { cursors: { entries: cursor }, session: { expires: started + 9 * 86400_000, data: { bearer: 'test' } } };
      await state.storage.put(sourceKey, { ...await state.storage.get<Record<string, unknown>>(sourceKey), nextDue: 0, progress });
      const values: Record<string, string> = { delta: '28800', date: new Date(started + delay).toUTCString(),
        enormous: '99999999999999', short: '2', invalid: '01/01/2099', stale: new Date(started - 1000).toUTCString() };
      const hintValue = values[hint]!;
      const limited = new Response('upstream unavailable', { status, headers: { 'Retry-After': hintValue } });
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(limited).mockResolvedValueOnce(Response.json([]));
      vi.stubGlobal('fetch', fetcher);
      await connector.alarm();
      const due = started + delay;
      expect(JSON.parse(await connector.statusJson(tenant))).toMatchObject({ nextAttemptAt: due, lastErrorCode: 'http_error' });
      expect(await state.storage.getAlarm()).toBe(due);
      expect((await state.storage.get<{ progress: unknown }>(sourceKey))?.progress).toEqual(progress);
      now = due - 1;
      await connector.alarm();
      expect(fetcher).toHaveBeenCalledTimes(1);
      now = due;
      await connector.alarm();
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await connector.statusJson(tenant))).toMatchObject({ lastSuccessAt: due, consecutiveFailures: 0 });
    } finally {
      clock.mockRestore();
      restore(settings as Record<string, unknown>, previous);
      await state.storage.deleteAlarm();
    }
  });
});

it('accepts legacy HTTP retry dates and calculates delays from response receipt', async () => {
  const received = Date.UTC(2026, 11, 10, 8);
  const clock = vi.spyOn(Date, 'now');
  const until = Date.UTC(2026, 11, 10, 9);
  try {
    for (const header of ['Thursday, 10-Dec-26 09:00:00 GMT', 'Thu Dec 10 09:00:00 2026', '3600']) {
      clock.mockReturnValue(received - 3000);
      const origin: typeof fetch = async () => {
        clock.mockReturnValue(received);
        return new Response('busy', { status: 429, headers: {
          'Retry-After': header, 'Content-Length': '999999999',
        } });
      };
      await expect(requestJson('https://source.example.test', {}, origin)).rejects.toMatchObject({
        status: 429, code: 'http_error', retryAt: until,
      });
    }
  } finally {
    clock.mockRestore();
  }
});

it('recognizes only the published source history error in a remote 422', async () => {
  for (const [status, body, code] of [
    [422, '{"error":{"code":"source_history_window_exceeded","message":"remote detail"}}', 'source_history_window_exceeded'],
    [422, '{"error":{"code":"other_remote_detail"}}', 'http_error'],
    [422, 'remote detail', 'http_error'],
    [400, '{"error":{"code":"source_history_window_exceeded"}}', 'http_error'],
  ] as const) {
    const origin: typeof fetch = async () => new Response(body, { status });
    await expect(requestJson('https://source.example.test', {}, origin)).rejects.toMatchObject({ status, code, message: code });
  }
});

it('webhook keeps one in-flight request, ignores duplicate/older observations, and queues only the newest',async()=>{
 const stub=env.WEBHOOK_DELIVERY.getByName(name()),now=Date.now();
 await runInDurableObject(stub,async(instance,state)=>{
  const target=(instance as unknown as {env:WebhookEnvironment}).env,before={...target};
  try{
   Object.assign(target,{ENABLE:'webhook',WEBHOOK_HOST:'receiver.example.test'});
   const job=instance as WebhookDelivery;await job.observe(payload(now-600000));await job.observe(payload(now-300000));await state.storage.setAlarm(Date.now()+600000);
   const queued=await state.storage.get<{pending:{nextDue:number}}>(webhookKey);queued!.pending.nextDue=Date.now()-1;await state.storage.put(webhookKey,queued);
   let arrived!:()=>void, release!:(r:Response)=>void;const seen=new Promise<void>(resolve=>arrived=resolve);
   const sender=vi.fn(async()=>{arrived();return new Promise<Response>(resolve=>release=resolve);});vi.stubGlobal('fetch',sender);
   const running=job.alarm();await seen;
   const watchdog=await state.storage.getAlarm();
   await job.observe(payload(now-300000));await job.observe(payload(now-900000));await job.observe(payload(now-200000));await job.observe(payload(now-100000));
   expect.soft(await state.storage.getAlarm()).toBe(watchdog);
   expect(sender).toHaveBeenCalledTimes(1);release(new Response(null,{status:204}));await running;
   const saved=await state.storage.get<{pending:{payload:WebhookPayload};lastSuccess:number;queued?:unknown}>(webhookKey);
   expect(saved?.lastSuccess).toBe(now-300000);expect(saved?.pending.payload.mills).toBe(now-100000);expect(saved?.queued).toBeUndefined();
  }finally{restore(target as Record<string,unknown>,before);await state.storage.deleteAlarm();}
 });
});

it('webhook redirect stays pending and endpoint rotation drops the old queue and resets the baseline',async()=>{
 const stub=env.WEBHOOK_DELIVERY.getByName(name()),now=Date.now();
 await runInDurableObject(stub,async(instance,state)=>{
  const target=(instance as unknown as {env:WebhookEnvironment}).env,before={...target};
  try{
   Object.assign(target,{ENABLE:'webhook',WEBHOOK_HOST:'receiver.example.test'});const job=instance as WebhookDelivery;
   await job.observe(payload(now-600000));await job.observe(payload(now-300000));await state.storage.setAlarm(Date.now()+600000);
   const queued=await state.storage.get<{pending:{nextDue:number}}>(webhookKey);queued!.pending.nextDue=Date.now()-1;await state.storage.put(webhookKey,queued);
   const sender=vi.fn(async()=>new Response(null,{status:302,headers:{location:'https://untrusted.example.test'}}));vi.stubGlobal('fetch',sender);
   await job.alarm();expect(sender).toHaveBeenCalledTimes(1);expect(JSON.parse(await job.statusJson())).toMatchObject({pending:true,lastErrorCode:'http_error',attempts:1});
   target.WEBHOOK_HOST='replacement.example.test';await job.statusJson();expect(await state.storage.get(webhookKey)).toBeUndefined();expect(await state.storage.getAlarm()).toBeNull();
   await job.observe(payload(now-300000));expect(JSON.parse(await job.statusJson())).toMatchObject({pending:false,lastSuccessAt:null});expect(sender).toHaveBeenCalledTimes(1);
  }finally{restore(target as Record<string,unknown>,before);await state.storage.deleteAlarm();}
 });
});

it('webhook rejects malformed observations before creating state or making requests',async()=>{
 const stub=env.WEBHOOK_DELIVERY.getByName(name());const sender=vi.fn();vi.stubGlobal('fetch',sender);
 await runInDurableObject(stub,async(instance,state)=>{
  for(const value of [null,{}, {...payload(Date.now()-1000),mgdl:NaN},{...payload(Date.now()-1000),iso:'wrong'},payload(Date.now()+3600000)])await expect((instance as WebhookDelivery).observe(value as WebhookPayload)).rejects.toThrow();
  expect(await state.storage.get(webhookKey)).toBeUndefined();expect(await state.storage.getAlarm()).toBeNull();expect(sender).not.toHaveBeenCalled();
 });
});

it.each(['status', 'alarm'])('preserves the outbox when endpoint cleanup fails during %s', async operation => {
  const stub = env.WEBHOOK_DELIVERY.getByName(name());
  await runInDurableObject(stub, async (instance, state) => {
    const job = instance as WebhookDelivery;
    const settings = (instance as unknown as { env: WebhookEnvironment }).env;
    const before = { ...settings };
    const now = Date.now();
    const failure = new Error('alarm update temporarily unavailable');
    try {
      Object.assign(settings, { ENABLE: 'webhook', WEBHOOK_HOST: 'receiver.example.test' });
      await job.observe(payload(now - 600_000));
      await job.observe(payload(now - 300_000));
      const original = await state.storage.get(webhookKey);
      const due = now + 600_000;
      await state.storage.setAlarm(due);
      settings.WEBHOOK_HOST = 'new.example.test';
      const transact = state.storage.transaction.bind(state.storage);
      const direct = vi.spyOn(state.storage, 'deleteAlarm').mockRejectedValueOnce(failure);
      const atomic = vi.spyOn(state.storage, 'transaction').mockImplementation(
        <T>(callback: (tx: DurableObjectTransaction) => Promise<T>) => transact(async tx => {
          const injected = vi.spyOn(tx, 'deleteAlarm').mockRejectedValueOnce(failure);
          try { return await callback(tx); } finally { injected.mockRestore(); }
        }),
      );
      try {
        await expect(operation === 'alarm' ? job.alarm() : job.statusJson()).rejects.toThrow(failure.message);
        expect(await state.storage.get(webhookKey)).toEqual(original);
        expect(await state.storage.getAlarm()).toBe(due);
      } finally {
        atomic.mockRestore();
        direct.mockRestore();
      }
      expect(JSON.parse(await job.statusJson())).toMatchObject({ enabled: true, pending: false });
      expect(await state.storage.getAlarm()).toBeNull();
    } finally {
      restore(settings as Record<string, unknown>, before);
      await state.storage.deleteAlarm();
    }
  });
});
