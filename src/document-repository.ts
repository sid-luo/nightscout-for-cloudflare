import { sanitizeStoredDocument, validateLegacyProfileStartDate } from "./storage-purifier";
import type { JsonDocument, JsonValue } from "./entry-store";
import { LEGACY_ENTRY_DEFAULT_WINDOW_MS, removeLegacyEntryCredentials } from "./model";
import type { HistoryQuery, ValidatedEntry } from "./model";
import { compileMongoRegexToSqlGlob } from "./safe-regex";
import { initialize as initializeTreatmentReadSideIndex, readState as treatmentReadSideState } from "./treatment-read-side-index";
import { hasTreatmentsApi3OrderReadIndex, TREATMENTS_API3_ORDER_READ_INDEX } from "./cold-read-indexes";
import type { LegacyReadCache } from "./legacy-read-cache";
import { TreatmentOrderReadView, type TreatmentOrderReadSource } from "./treatment-order-read-view";
import { TreatmentMembershipReadView } from "./treatment-membership-read-view";
import type { Api3DeviceStatusCacheReader, Api3DeviceStatusPlan } from "./api3/device-status-query-cache";

export type Api3CollectionName =
  | "devicestatus"
  | "entries"
  | "food"
  | "profile"
  | "settings"
  | "treatments";

export type WebsocketRootCollectionName =
  | "activity"
  | "devicestatus"
  | "entries"
  | "food"
  | "profile"
  | "treatments";

type StoredDocumentCollectionName = Api3CollectionName | "activity";

export interface WebsocketRootAddResult {
  documents: JsonDocument[];
  changed: boolean;
}

const TREATMENTS: Api3CollectionName = "treatments";
const DEVICESTATUS: Api3CollectionName = "devicestatus";
const ENTRIES: Api3CollectionName = "entries";
const FOOD: Api3CollectionName = "food";
const PROFILE: Api3CollectionName = "profile";
const SETTINGS: Api3CollectionName = "settings";
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELD_NAME = /^[A-Za-z0-9_,.-]+$/;
const MAX_FIELD_NAME_LENGTH = 512;
const MAX_LIMIT = 10_000;
const MAX_SQL_BINDINGS = 100;
const MAX_SQL_STATEMENT_BYTES = 100_000;
const MAX_UNINDEXED_ENTRY_CANDIDATES = 10_000;
const MAX_SYNCHRONOUS_ENTRY_DELETES = 128;
export const TREATMENT_READ_INDEX_MIGRATION_LIMIT = 20_000;
export const TREATMENT_READ_INDEX_TOTAL_DOCUMENT_LIMIT = 100_000;
// An array's individual members are evaluated by the unchanged Mongo
// predicate. One shared array bucket lets that branch walk dates in order.
export const TREATMENT_EVENT_TYPE_INDEX_VALUE_SQL =
  "CASE WHEN json_type(body, '$.eventType') = 'array' THEN NULL ELSE json_extract(body, '$.eventType') END";
const API3_MIN_TIMESTAMP = Date.UTC(2000, 0, 1);
const API3_MIN_UTC_OFFSET = -1_440;
const API3_MAX_UTC_OFFSET = 1_440;
const CANONICAL_ISO_QUERY_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function realtimeJsonTruthySql(path: "$.mbg" | "$.sgv"): string {
  const type = `json_type(body, '${path}')`;
  const value = `json_extract(body, '${path}')`;
  return `COALESCE(((${type} IN ('integer', 'real') AND ${value} != 0)
    OR (${type} = 'text' AND length(${value}) > 0)
    OR ${type} IN ('true', 'array', 'object')), 0)`;
}

function realtimeNumericMeasurementSql(path: "$.mbg" | "$.sgv"): string {
  const type = `json_type(body, '${path}')`;
  const value = `json_extract(body, '${path}')`;
  const trimmed = `trim(CAST(${value} AS TEXT))`;
  const safeJson = `(CASE WHEN json_valid(${trimmed}) THEN ${trimmed} ELSE 'null' END)`;
  return `((${type} IN ('integer', 'real') AND ${value} != 0)
    OR (${type} = 'text'
      AND length(${value}) > 0
      AND json_type(${safeJson}) IN ('integer', 'real')
      AND abs(CAST(${value} AS REAL)) <= 1.7976931348623157e308)
    OR ${type} = 'true')`;
}

type FilterOperator =
  | "eq"
  | "ne"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "nin"
  | "re"
  | "exists";

type MaterializationPolicy = "api3" | "legacy";
type MutationPolicy = "api3" | "legacy";

const API3_IMMUTABLE_FIELDS = [
  "identifier",
  "date",
  "utcOffset",
  "eventType",
  "device",
  "app",
  "srvCreated",
  "subject",
  "srvModified",
  "modifiedBy",
  "isValid",
] as const;

export class DocumentQueryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DocumentQueryError";
  }
}

export interface DocumentFilter {
  field: string;
  operator: FilterOperator;
  value: JsonValue;
  /** An explicit v1 _id[$eq] matches only the stored ID, including for UUIDs. */
  literalId?: true;
}

export interface DocumentSort {
  field: string;
  direction: "asc" | "desc";
}

export interface DocumentQuery {
  filters?: DocumentFilter[];
  /** Arrays are the internal ordered representation; a scalar keeps v1 callers compatible. */
  sort?: DocumentSort | DocumentSort[];
  limit?: number;
  skip?: number;
  fields?: string[];
  includeDeleted?: boolean;
  /** Legacy v1/v2 only; API3 identity behavior is unaffected. */
  legacyUuidHandling?: boolean;
}

export interface DocumentHistoryQuery {
  since: number;
  inclusive?: boolean;
  limit?: number;
  fields?: string[];
}

export interface EntriesHistoryCursor {
  modified: number;
  id: string;
}

export interface EntriesHistoryPageQuery extends DocumentHistoryQuery {
  after?: EntriesHistoryCursor;
}

export interface EntriesHistoryPage {
  documents: JsonDocument[];
  last: EntriesHistoryCursor | null;
}

export interface DocumentMutationResult {
  document: JsonDocument;
  created: boolean;
  deduplicated: boolean;
  revision: number;
  srvModified: number | null;
  deduplicatedIdentifier?: string;
}

export type Api3RealtimeMutationEvent =
  | {
      type: "create" | "update";
      collection: Api3CollectionName;
      document: JsonDocument;
      /**
       * Legacy v1/v2 writes already publish one coalesced root update after
       * their ordered batch. Their API3 `/storage` event must not enqueue a
       * second root update for every item in that batch.
       */
      recordRootUpdate?: boolean;
    }
  | {
      type: "delete";
      collection: Api3CollectionName;
      identifier: string;
      recordRootUpdate?: boolean;
    };

export interface DocumentDeleteResult {
  deleted: boolean;
  permanent: boolean;
  error?: string;
  tooLarge?: boolean;
  revision?: number;
  srvModified?: number;
}

export type Api3MutationFailure =
  | "missing-create-permission"
  | "missing-update-permission"
  | "not-found"
  | "gone"
  | "precondition-failed";

export type Api3MutationDecision =
  | { ok: true; mutation: DocumentMutationResult }
  | { ok: false; reason: Api3MutationFailure }
  | { ok: false; reason: "operation-error"; message: string };

export interface Api3MutationOptions {
  canCreate: boolean;
  canUpdate: boolean;
  actor: string | null;
  ifUnmodifiedSince: number | null;
  /** HTTP API3 enables branch-sensitive validation; compatibility wrappers opt out. */
  validate?: boolean;
  /** The HTTP API3 boundary opts into its upstream `/storage` change event. */
  emitRealtime?: boolean;
}

export interface DbDocumentV4 {
  [key: string]: SqlStorageValue;
  id: string;
  body: string;
  sort_time: number;
  created_at: number;
  updated_at: number;
  identifier: string | null;
  identifier_present: number | null;
  srv_created: number | null;
  srv_modified: number | null;
  effective_modified: number | null;
  is_valid: number | null;
  fallback_key: string | null;
  revision: number | null;
  srv_metadata_version: number | null;
}

interface ClockRow {
  [key: string]: SqlStorageValue;
  last_srv_modified: number;
}

interface CountRow {
  [key: string]: SqlStorageValue;
  count: number;
}

interface DbLegacyEntryShadow {
  [key: string]: SqlStorageValue;
  id: string;
  identifier: string | null;
  dedupe_key: string;
  sgv: number | null;
  mbg: number | null;
  date: number;
  date_string: string;
  direction: string;
  device: string;
  type: string;
  created_at: number;
}

// Only caller-defined column names enter SQL. Keeping unchanged columns out
// of SET avoids SQLite rewriting every index that mentions those columns.
function changedAssignments(row: Record<string, SqlStorageValue>, columns: Record<string, SqlStorageValue>) {
  const changed = Object.entries(columns).filter(([name, value]) => row[name] !== value);
  return { sql: changed.map(([name]) => `${name} = ?`).join(", "), values: changed.map(([, value]) => value) };
}

interface SqlIndexRow {
  [key: string]: SqlStorageValue;
  name: string;
  unique: number;
  partial: number;
}

interface SqlColumnRow {
  [key: string]: SqlStorageValue;
  name: string;
  notnull: number;
  pk: number;
}

function randomObjectId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseBody(body: string): JsonDocument {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("stored document body is not an object");
  }
  return parsed as JsonDocument;
}

function finiteInteger(value: JsonValue | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function timestamp(value: JsonValue | undefined): number | null {
  const numeric = finiteInteger(value);
  if (numeric !== null) return numeric;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

/**
 * API3 resolves a modification cursor for documents written through older
 * APIs: entries use `date`, the other generic collections use `created_at`,
 * and settings has no fallback. Persisting that cursor avoids re-parsing every
 * JSON document on each NSClientV3 incremental poll.
 */
function effectiveApi3Modified(
  document: JsonDocument,
  srvModified: number | null,
  collection: StoredDocumentCollectionName,
): number | null {
  if (srvModified !== null) return srvModified;
  if (collection === SETTINGS || collection === "activity") return null;
  return timestamp(document[collection === ENTRIES ? "date" : "created_at"]);
}

function sortTime(document: JsonDocument, fallback: number): number {
  for (const field of ["date", "mills", "created_at", "timestamp", "startDate"]) {
    const parsed = timestamp(document[field]);
    if (parsed !== null) return parsed;
  }
  return fallback;
}

function canonicalCreatedAt(value: JsonValue | undefined): JsonValue | undefined {
  if (typeof value !== "string") return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

function fallbackKey(
  document: JsonDocument,
  collection: StoredDocumentCollectionName = TREATMENTS,
): string | null {
  // Locked v15.0.7 lib/api3/generic/setup.js configures the API3 legacy
  // fallback as date+type for entries, created_at+device for devicestatus,
  // created_at alone for food/profile, and created_at+eventType for
  // treatments. Settings deliberately has no fallback identity.
  // This is deliberately separate from v1's sysTime+type upsert selector in
  // lib/server/entries.js. Settings must not inherit the created_at fallback.
  if (collection === SETTINGS || collection === "activity") return null;
  const dateValue = collection === ENTRIES
    ? document.date
    : canonicalCreatedAt(document.created_at);
  if (collection === FOOD || collection === PROFILE) {
    return typeof dateValue === "string" || typeof dateValue === "number"
      ? JSON.stringify([dateValue])
      : null;
  }
  const distinguishingValue = collection === ENTRIES
    ? document.type
    : collection === DEVICESTATUS
      ? document.device
      : document.eventType;
  if (
    (typeof dateValue !== "string" && typeof dateValue !== "number") ||
    (typeof distinguishingValue !== "string" && typeof distinguishingValue !== "number")
  ) {
    return null;
  }
  return JSON.stringify([dateValue, distinguishingValue]);
}

// Some old snapshots predate the materialized is_valid column. Preserve
// their visibility without reading JSON on ordinary canonical rows.
export const LEGACY_VISIBLE_DOCUMENT_SQL = "COALESCE(is_valid, CASE WHEN json_valid(body) THEN json_type(body, '$.isValid') IS NOT 'false' ELSE 0 END) != 0";

const TREATMENT_CLIENT_IDENTITIES = ["syncIdentifier", "id", "uuid", "NSCLIENT_ID"] as const;

function treatmentFallbackFields(document: JsonDocument, withAmounts: boolean): SqlPredicate {
  const present = (value: JsonValue | undefined) => value !== undefined && value !== null && value !== "";
  const identities = TREATMENT_CLIENT_IDENTITIES.filter(field => present(document[field]));
  const clauses: string[] = [];
  const bindings: SqlStorageValue[] = [];
  if (identities.length === 0) {
    // Missing, JSON null and the empty string are the only empty forms. An
    // array containing an empty element still belongs to an identified client.
    for (const field of [...TREATMENT_CLIENT_IDENTITIES, "identifier"]) {
      clauses.push(`COALESCE(json_extract(body, '$.${field}'), '') = ''`);
    }
  }
  const fields = identities.length > 0 ? identities : withAmounts ? ["carbs", "insulin"] : [];
  for (const field of fields) {
    const eq = equalityPredicate(fieldExpression(field, "legacy", TREATMENTS), document[field] ?? null, true);
    clauses.push(eq.sql);
    bindings.push(...eq.bindings);
  }
  return { sql: clauses.join(" AND "), bindings };
}

function hasOwn(document: JsonDocument, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(document, field);
}

function identifierMetadata(document: JsonDocument): {
  identifier: string | null;
  present: 0 | 1;
} {
  if (!hasOwn(document, "identifier")) return { identifier: null, present: 0 };
  return {
    identifier: typeof document.identifier === "string" ? document.identifier : null,
    present: 1,
  };
}

function requestedIdentifier(document: JsonDocument): string | null {
  return typeof document.identifier === "string" && document.identifier.length > 0
    ? document.identifier
    : null;
}

function requestedId(document: JsonDocument): string | null {
  return typeof document._id === "string" && OBJECT_ID.test(document._id)
    ? document._id.toLowerCase()
    : null;
}

function assertApi3Common(document: JsonDocument, patching = false): void {
  if (
    (!patching || document.date !== undefined)
    && (typeof document.date !== "number" || document.date <= API3_MIN_TIMESTAMP)
  ) {
    throw new Error("Bad or missing date field");
  }
  if (
    (!patching || document.utcOffset !== undefined)
    && (
      typeof document.utcOffset !== "number"
      || document.utcOffset < API3_MIN_UTC_OFFSET
      || document.utcOffset > API3_MAX_UTC_OFFSET
    )
  ) {
    throw new Error("Bad or missing utcOffset field");
  }
  if (
    (!patching || document.app !== undefined)
    && (typeof document.app !== "string" || document.app.trim().length === 0)
  ) {
    throw new Error("Bad or missing app field");
  }
}

function assertApi3Identifier(document: JsonDocument): void {
  if (typeof document.identifier !== "string" || document.identifier.trim().length === 0) {
    throw new Error("Bad or missing identifier field");
  }
}

function normalizeTreatmentIdentity(
  document: JsonDocument,
  uuidHandling = true,
): JsonDocument {
  const normalized = sanitizeStoredDocument(document);
  if (typeof normalized._id === "string" && !OBJECT_ID.test(normalized._id)) {
    if (uuidHandling && requestedIdentifier(normalized) === null) {
      normalized.identifier = normalized._id;
    }
    delete normalized._id;
  } else if (typeof normalized._id === "string") {
    normalized._id = normalized._id.toLowerCase();
  }
  return normalized;
}

function websocketStorageId(value: JsonValue | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  return OBJECT_ID.test(value) ? value.toLowerCase() : value;
}

function websocketSqlScalar(value: JsonValue | undefined): SqlStorageValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return undefined;
}

function websocketFieldPath(field: string): string[] | null {
  if (field.length === 0 || field.length > MAX_FIELD_NAME_LENGTH || field.includes("\0")) {
    return null;
  }
  const path = field.split(".");
  return path.some((segment) => segment.length === 0) ? null : path;
}

function websocketOwnValue(document: JsonDocument, field: string): JsonValue | undefined {
  return Object.prototype.hasOwnProperty.call(document, field)
    ? document[field]
    : undefined;
}

function websocketDefineOwn(
  document: JsonDocument,
  field: string,
  value: JsonValue,
): void {
  // Assignment to the magic `__proto__` setter would mutate an isolate-wide
  // prototype instead of representing Mongo's ordinary BSON field. Defining
  // an enumerable own property preserves the document shape safely.
  Object.defineProperty(document, field, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function websocketSetFields(document: JsonDocument, fields: JsonDocument): JsonDocument {
  const updated = structuredClone(document);
  for (const [field, value] of Object.entries(fields)) {
    const path = websocketFieldPath(field);
    if (path === null || path[0] === "_id") throw new Error("invalid websocket update field");
    let target: JsonDocument = updated;
    for (const segment of path.slice(0, -1)) {
      const current = websocketOwnValue(target, segment);
      if (typeof current !== "object" || current === null || Array.isArray(current)) {
        websocketDefineOwn(target, segment, {});
      }
      target = websocketOwnValue(target, segment) as JsonDocument;
    }
    websocketDefineOwn(target, path.at(-1)!, structuredClone(value));
  }
  return updated;
}

function websocketUnsetFields(document: JsonDocument, fields: JsonDocument): JsonDocument {
  const updated = structuredClone(document);
  for (const field of Object.keys(fields)) {
    const path = websocketFieldPath(field);
    if (path === null || path[0] === "_id") throw new Error("invalid websocket unset field");
    let target: JsonDocument | null = updated;
    for (const segment of path.slice(0, -1)) {
      const current = websocketOwnValue(target, segment);
      if (typeof current !== "object" || current === null || Array.isArray(current)) {
        target = null;
        break;
      }
      target = current as JsonDocument;
    }
    if (target !== null) delete target[path.at(-1)!];
  }
  return updated;
}

function utcOffsetMinutes(value: JsonValue | undefined): number {
  if (typeof value !== "string") return 0;
  if (/[zZ]$/.test(value)) return 0;
  const match = /([+-])(\d{2}):?(\d{2})$/.exec(value);
  if (match === null) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

interface PreparedLegacyTreatment {
  document: JsonDocument;
  preBolusCarbs: number | "" | null;
}

/**
 * Locked v15.0.7 treatments.prepareData(). It intentionally runs before the
 * v1 upsert selector: created_at is UTC, eventTime overrides it, numeric fields
 * are normalized, and utcOffset still comes from the original created_at
 * value. A truthy preBolus plus carbs moves those carbs into the returned
 * fan-out value; the caller decides whether it is the POST/create path (which
 * creates the shifted record) or the PUT/save path (which does not).
 */
function prepareLegacyTreatment(document: JsonDocument): PreparedLegacyTreatment {
  const normalized = { ...document };
  const originalCreatedAt = normalized.created_at;
  const parsed = typeof originalCreatedAt === "number"
    ? originalCreatedAt
    : typeof originalCreatedAt === "string"
      ? Date.parse(originalCreatedAt)
      : Number.NaN;
  const createdAt = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  normalized.created_at = createdAt.toISOString();
  normalized.utcOffset = utcOffsetMinutes(originalCreatedAt);

  if (normalized.eventTime) {
    const eventTime = new Date(normalized.eventTime as string | number);
    normalized.created_at = eventTime.toISOString();
  }

  // Keep the query-relevant body representation aligned with the locked
  // treatments.prepareData implementation. It eagerly coerces all numeric
  // fields before applying its historical empty/NaN cleanup rules.
  const numericFields = [
    "glucose",
    "targetTop",
    "targetBottom",
    "carbs",
    "insulin",
    "duration",
    "percent",
    "absolute",
    "relative",
    "preBolus",
  ] as const;
  for (const field of numericFields) normalized[field] = Number(normalized[field]);

  // Locked finishUpsert() creates the shifted record for every truthy
  // normalized preBolus, even when carbs are missing/zero. prepareData()
  // initializes that child value to an empty string and only replaces it when
  // the normalized carbs value is truthy.
  const hasPreBolus = Boolean(normalized.preBolus && normalized.preBolus !== 0);
  let preBolusCarbs: number | "" | null = hasPreBolus ? "" : null;
  if (preBolusCarbs !== null && normalized.carbs) {
    preBolusCarbs = Number(normalized.carbs);
    delete normalized.carbs;
  }

  if (normalized.eventType === "Announcement") normalized.isAnnouncement = true;
  delete normalized.eventTime;

  for (const field of [
    "targetTop",
    "targetBottom",
    "carbs",
    "insulin",
    "percent",
    "relative",
    "notes",
    "preBolus",
  ] as const) {
    if (!normalized[field] || normalized[field] === 0) delete normalized[field];
  }
  for (const field of ["absolute", "duration"] as const) {
    if (Number.isNaN(normalized[field])) delete normalized[field];
  }
  if (normalized.glucose === 0 || Number.isNaN(normalized.glucose)) {
    delete normalized.glucose;
    delete normalized.glucoseType;
    delete normalized.units;
  }
  return { document: normalized, preBolusCarbs };
}

function durationMills(value: JsonValue | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const numeric = Number(value);
    if (value.trim() !== "" && Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeTreatmentDuration(
  document: JsonDocument,
  fallbackDocument?: JsonDocument,
): void {
  const base = durationMills(document.mills)
    ?? durationMills(fallbackDocument?.mills)
    ?? durationMills(document.created_at)
    ?? durationMills(document.date)
    ?? durationMills(fallbackDocument?.created_at)
    ?? durationMills(fallbackDocument?.date);
  if (
    (document.endmills === undefined || document.endmills === null)
    && base !== null
  ) {
    if (Object.prototype.hasOwnProperty.call(document, "durationInMilliseconds")) {
      const duration = Number(document.durationInMilliseconds) || 0;
      if (duration > 0) document.endmills = base + duration;
    } else if (Object.prototype.hasOwnProperty.call(document, "duration")) {
      document.endmills = base + (Number(document.duration) || 0) * 60_000;
    } else if (
      fallbackDocument !== undefined
      && Object.prototype.hasOwnProperty.call(fallbackDocument, "durationInMilliseconds")
    ) {
      const duration = Number(fallbackDocument.durationInMilliseconds) || 0;
      if (duration > 0) document.endmills = base + duration;
    } else if (
      fallbackDocument !== undefined
      && Object.prototype.hasOwnProperty.call(fallbackDocument, "duration")
    ) {
      document.endmills = base + (Number(fallbackDocument.duration) || 0) * 60_000;
    }
  }

  const end = Number(document.endmills);
  if (base !== null && Number.isFinite(end) && end >= base) {
    document.durationInMilliseconds = end - base;
    document.duration = Math.round((end - base) / 60_000);
  }
}

function materializeApi3WithStorageProjection(
  row: Pick<DbDocumentV4, "id" | "body">,
  fields: string[] | undefined,
  collection: Api3CollectionName = TREATMENTS,
): JsonDocument {
  let document = parseBody(row.body);
  if (collection === ENTRIES) removeLegacyEntryCredentials(document);
  if (!document.identifier) document.identifier = row.id;
  delete document._id;

  if (fields !== undefined) {
    document = project(document, Array.from(new Set([
      ...fields,
      ...(collection === TREATMENTS ? ["srvModified"] : []),
      "identifier",
      "srvCreated",
      "created_at",
      "date",
    ])));
  }

  // Locked API3 resolves fallback dates only after the storage query. Entries
  // use date; device status, food, profile and treatments use created_at;
  // settings has no fallback date. This remains virtual for ordinary raw
  // srv* filters; lastModified and history deliberately use the same effective
  // cursor so mixed v1/v2/v3 clients can resume without a synchronization gap.
  if (!document.srvModified) {
    const fallback = collection === SETTINGS
      ? null
      : timestamp(collection === ENTRIES ? document.date : document.created_at);
    if (fallback !== null) document.srvModified = fallback;
  }
  if (document.srvModified && !document.srvCreated) {
    const modified = timestamp(document.srvModified);
    if (modified !== null) document.srvCreated = modified;
  }
  return document;
}

function materializeApi3(
  row: Pick<DbDocumentV4, "id" | "body">,
  collection: Api3CollectionName = TREATMENTS,
): JsonDocument {
  return materializeApi3WithStorageProjection(row, undefined, collection);
}

function materializeLegacy(row: Pick<DbDocumentV4, "id" | "body">, collection?: StoredDocumentCollectionName): JsonDocument {
  const document = parseBody(row.body);
  if (collection === ENTRIES) removeLegacyEntryCredentials(document);
  document._id = row.id;
  return document;
}

function project(
  document: JsonDocument,
  fields: string[] | undefined,
  wildcard: "anywhere" | "standalone" = "anywhere",
): JsonDocument {
  if (fields === undefined || (fields.includes("_all") && (wildcard === "anywhere" || fields.length === 1))) return document;
  const projected: JsonDocument = {};
  for (const field of fields) {
    if (!FIELD_NAME.test(field)) throw new Error(`invalid projection field ${field}`);
    const value = document[field];
    if (value !== undefined) projected[field] = value;
  }
  return projected;
}

function validateFieldName(field: string): void {
  if (
    field.length === 0
    || field.length > MAX_FIELD_NAME_LENGTH
    || !FIELD_NAME.test(field)
    || field.startsWith(".")
    || field.endsWith(".")
    || field.includes("..")
  ) {
    throw new DocumentQueryError("QUERY_FIELD_INVALID", `invalid query field ${field}`);
  }
}

function jsonPath(field: string): string {
  return `$.${field.split(".").map((segment) => `"${segment}"`).join(".")}`;
}

function boundedLimit(limit: number | undefined, maxLimit = MAX_LIMIT): number {
  if (limit === undefined) return 1_000;
  // Locked Mongo treats cursor.limit(0) as unlimited. Keep the request bounded
  // to API3's configured maximum on the Free-plan adapter instead of 500ing.
  if (limit === 0) return 1_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new Error(`limit must be an integer from 1 to ${maxLimit}`);
  }
  return limit;
}

function boundedSkip(skip: number | undefined): number {
  if (skip === undefined) return 0;
  if (!Number.isSafeInteger(skip) || skip < 0) {
    throw new DocumentQueryError(
      "QUERY_SKIP_INVALID",
      "document query skip must be a non-negative safe integer",
    );
  }
  return skip;
}

function sqlValue(value: JsonValue): SqlStorageValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return JSON.stringify(value);
}

interface FieldExpression {
  sql: string;
  bindings: SqlStorageValue[];
  existsSql: string;
  existsBindings: SqlStorageValue[];
  textSql: string;
  textBindings: SqlStorageValue[];
  typeSql: string;
  typeBindings: SqlStorageValue[];
  arrayEachSql?: string;
  arrayBindings?: SqlStorageValue[];
}

function fieldExpression(
  field: string,
  policy: MaterializationPolicy,
  collection?: Api3CollectionName,
): FieldExpression {
  validateFieldName(field);
  // Older uploads could store request credentials as ordinary entry fields.
  // Query those paths as missing, including filters and counts on nested keys.
  if (collection === ENTRIES && /^(?:secret|token)(?:\.|$)/u.test(field)) {
    return {
      sql: "NULL", bindings: [], existsSql: "0", existsBindings: [],
      textSql: "0", textBindings: [], typeSql: "NULL", typeBindings: [],
    };
  }
  if (collection === TREATMENTS && (field === "created_at" || field === "eventType")) {
    // Keep the existing scalar/array Mongo predicates, but use literal paths
    // so SQLite can match the treatment date/category expression indexes.
    const path = field === "created_at" ? "$.created_at" : "$.eventType";
    return {
      sql: `json_extract(body, '${path}')`,
      bindings: [],
      existsSql: `json_type(body, '${path}') IS NOT NULL`,
      existsBindings: [],
      textSql: `json_type(body, '${path}') = 'text'`,
      textBindings: [],
      typeSql: `json_type(body, '${path}')`,
      typeBindings: [],
      arrayEachSql: `json_each(body, '${path}')`,
      arrayBindings: [],
    };
  }
  if (collection === ENTRIES && field === "date") {
    // Both API3 and legacy entry validators make canonical sort_time the
    // integer `date`. Keeping the query expression on this physical column is
    // what lets SQLite use the collection/date index rather than JSON-scan a
    // tenant's complete glucose history.
    return {
      sql: "sort_time",
      bindings: [],
      existsSql: "1",
      existsBindings: [],
      textSql: "0",
      textBindings: [],
      typeSql: "'integer'",
      typeBindings: [],
    };
  }
  if (collection === ENTRIES && field === "type") {
    // Literal JSON paths are required for SQLite to match the partial
    // documents_entries_type_sort expression index. A bound path is
    // semantically equivalent but cannot participate in that index.
    return {
      sql: "json_extract(body, '$.type')",
      bindings: [],
      existsSql: "json_type(body, '$.type') IS NOT NULL",
      existsBindings: [],
      textSql: "json_type(body, '$.type') = 'text'",
      textBindings: [],
      typeSql: "json_type(body, '$.type')",
      typeBindings: [],
      arrayEachSql: "json_each(body, '$.type')",
      arrayBindings: [],
    };
  }
  if (collection === ENTRIES && field === "dateString") {
    return {
      sql: "json_extract(body, '$.dateString')",
      bindings: [],
      existsSql: "json_type(body, '$.dateString') IS NOT NULL",
      existsBindings: [],
      textSql: "json_type(body, '$.dateString') = 'text'",
      textBindings: [],
      typeSql: "json_type(body, '$.dateString')",
      typeBindings: [],
      // V1 normalization stores dateString only as text. Keeping the generic
      // API3 array branch on this legacy path would wrap the scalar predicate
      // in an OR/json_each expression and make SQLite abandon the partial
      // documents_entries_date_string_sort index. API3 retains its wider
      // mixed-type behavior; the bounded legacy adapter stays index-safe.
      ...(policy === "api3"
        ? {
            arrayEachSql: "json_each(body, '$.dateString')",
            arrayBindings: [],
          }
        : {}),
    };
  }
  switch (field) {
    case "_id":
      return {
        sql: "id",
        bindings: [],
        existsSql: "1",
        existsBindings: [],
        // Mongo stores API3 `_id` as ObjectId, so `$regex` does not apply even
        // though the adapter's physical primary key is encoded as SQLite TEXT.
        textSql: "0",
        textBindings: [],
        typeSql: policy === "api3" ? "'objectId'" : "'text'",
        typeBindings: [],
      };
    case "identifier":
      return {
        sql: "identifier",
        bindings: [],
        existsSql: "identifier_present != 0",
        existsBindings: [],
        textSql: "typeof(identifier) = 'text'",
        textBindings: [],
        typeSql: "CASE WHEN identifier_present = 0 THEN NULL WHEN identifier IS NULL THEN 'null' ELSE 'text' END",
        typeBindings: [],
      };
    case "srvCreated":
    case "srvModified":
      // API3 filters the raw Mongo document before resolveDates() adds any
      // created_at fallback. Query the preserved body to keep that ordering.
      break;
    case "isValid":
      if (policy === "api3") {
        return {
          sql: "is_valid",
          bindings: [],
          existsSql: "1",
          existsBindings: [],
          textSql: "0",
          textBindings: [],
          typeSql: "'true'",
          typeBindings: [],
        };
      }
      break;
  }
  return {
    sql: "json_extract(body, ?)",
    bindings: [jsonPath(field)],
    existsSql: "json_type(body, ?) IS NOT NULL",
    existsBindings: [jsonPath(field)],
    textSql: "json_type(body, ?) = 'text'",
    textBindings: [jsonPath(field)],
    typeSql: "json_type(body, ?)",
    typeBindings: [jsonPath(field)],
    arrayEachSql: "json_each(body, ?)",
    arrayBindings: [jsonPath(field)],
  };
}

interface SqlPredicate {
  sql: string;
  bindings: SqlStorageValue[];
}

function mongoTypeGuard(typeSql: string, value: JsonValue): string {
  if (typeof value === "number") return `${typeSql} IN ('integer', 'real')`;
  if (typeof value === "string") return `${typeSql} = 'text'`;
  if (typeof value === "boolean") return `${typeSql} IN ('true', 'false')`;
  if (value === null) return `${typeSql} = 'null'`;
  return `${typeSql} = '${Array.isArray(value) ? "array" : "object"}'`;
}

function combinePredicates(operator: "AND" | "OR", predicates: SqlPredicate[]): SqlPredicate {
  if (predicates.length === 0) return { sql: operator === "OR" ? "0" : "1", bindings: [] };
  if (predicates.length === 1) return predicates[0]!;
  const midpoint = Math.floor(predicates.length / 2);
  const left = combinePredicates(operator, predicates.slice(0, midpoint));
  const right = combinePredicates(operator, predicates.slice(midpoint));
  return {
    sql: `(${left.sql} ${operator} ${right.sql})`,
    bindings: [...left.bindings, ...right.bindings],
  };
}

function scalarEqualityPredicate(
  expression: FieldExpression,
  value: JsonValue,
  includeMissingForNull: boolean,
): SqlPredicate {
  if (value === null) {
    return includeMissingForNull
      ? {
          sql: `(NOT (${expression.existsSql}) OR ${expression.typeSql} = 'null')`,
          bindings: [...expression.existsBindings, ...expression.typeBindings],
        }
      : {
          sql: `(${expression.existsSql} AND ${expression.typeSql} = 'null')`,
          bindings: [...expression.existsBindings, ...expression.typeBindings],
        };
  }
  return {
    sql: `(${mongoTypeGuard(expression.typeSql, value)} AND ${expression.sql} = ?)`,
    bindings: [
      ...expression.typeBindings,
      ...expression.bindings,
      sqlValue(value),
    ],
  };
}

function arrayValuePredicate(
  expression: FieldExpression,
  operator: "=" | ">" | ">=" | "<" | "<=" | "GLOB",
  value: JsonValue,
): SqlPredicate | null {
  if (expression.arrayEachSql === undefined || expression.arrayBindings === undefined) return null;
  const valueClause = value === null
    ? "item.type = 'null'"
    : `${mongoTypeGuard("item.type", value)} AND item.value ${operator} ?`;
  return {
    sql: `(${expression.typeSql} = 'array' AND EXISTS (
      SELECT 1 FROM ${expression.arrayEachSql} AS item
      WHERE ${valueClause}
    ))`,
    bindings: [
      ...expression.typeBindings,
      ...expression.arrayBindings,
      ...(value === null ? [] : [sqlValue(value)]),
    ],
  };
}

function equalityPredicate(
  expression: FieldExpression,
  value: JsonValue,
  includeMissingForNull: boolean,
): SqlPredicate {
  const predicates = [scalarEqualityPredicate(expression, value, includeMissingForNull)];
  const array = arrayValuePredicate(expression, "=", value);
  if (array !== null) predicates.push(array);
  return combinePredicates("OR", predicates);
}

/** Optional equivalent predicate; short arrays avoid json_each row charges. */
function shortTreatmentStringEquality(expression: FieldExpression, value: string): SqlPredicate {
  // WHEN conditions short-circuit both non-text values and an early match.
  // An OR used as a CASE result evaluates the remaining slots even on a hit.
  const slots = Array.from({ length: 8 }, (_, index) =>
    `WHEN json_type(body, '$.eventType[${index}]') = 'text'
      AND json_extract(body, '$.eventType[${index}]') = ? THEN 1`).join(" ");
  const arraySql = `EXISTS (
    SELECT 1 FROM ${expression.arrayEachSql} AS item
    WHERE item.type = 'text' AND item.value = ?
  )`;
  return combinePredicates("OR", [scalarEqualityPredicate(expression, value, true), {
    sql: `(${expression.typeSql} = 'array' AND CASE
      WHEN typeof(body) = 'text' AND json_type(body, '$.eventType[8]') IS NULL
        THEN CASE ${slots} ELSE 0 END
      ELSE ${arraySql} END)`,
    // The outer array type is already known. Keep binary JSON on the original
    // lazy iterator: inspecting its tail can fail before an early match.
    bindings: [...expression.typeBindings, ...Array<string>(8).fill(value),
      ...expression.arrayBindings!, value],
  }]);
}

function comparisonPredicate(
  expression: FieldExpression,
  operator: ">" | ">=" | "<" | "<=",
  value: JsonValue,
): SqlPredicate {
  const predicates: SqlPredicate[] = [{
    sql: `(${mongoTypeGuard(expression.typeSql, value)} AND ${expression.sql} ${operator} ?)`,
    bindings: [
      ...expression.typeBindings,
      ...expression.bindings,
      sqlValue(value),
    ],
  }];
  const array = arrayValuePredicate(expression, operator, value);
  if (array !== null) predicates.push(array);
  return combinePredicates("OR", predicates);
}

function regexPredicate(expression: FieldExpression, pattern: string): SqlPredicate {
  const predicates: SqlPredicate[] = [{
    sql: `(${expression.textSql} AND ${expression.sql} GLOB ?)`,
    bindings: [...expression.textBindings, ...expression.bindings, pattern],
  }];
  if (expression.arrayEachSql !== undefined && expression.arrayBindings !== undefined) {
    predicates.push({
      sql: `(${expression.typeSql} = 'array' AND EXISTS (
        SELECT 1 FROM ${expression.arrayEachSql} AS item
        WHERE item.type = 'text' AND item.value GLOB ?
      ))`,
      bindings: [
        ...expression.typeBindings,
        ...expression.arrayBindings,
        pattern,
      ],
    });
  }
  return combinePredicates("OR", predicates);
}

function orderedSorts(sort: DocumentQuery["sort"]): DocumentSort[] {
  if (sort === undefined) return [];
  const values: unknown[] = Array.isArray(sort) ? sort : [sort];
  if (values.length === 0) {
    throw new DocumentQueryError("QUERY_SORT_EMPTY", "document sort must contain at least one field");
  }
  return values.map((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new DocumentQueryError("QUERY_SORT_INVALID", "invalid document sort");
    }
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.field !== "string") {
      throw new DocumentQueryError("QUERY_SORT_INVALID", "invalid document sort field");
    }
    validateFieldName(candidate.field);
    if (candidate.direction !== "asc" && candidate.direction !== "desc") {
      throw new DocumentQueryError(
        "QUERY_SORT_DIRECTION_INVALID",
        `invalid document sort direction ${String(candidate.direction)}`,
      );
    }
    return { field: candidate.field, direction: candidate.direction };
  });
}

function entryQueryNeedsScanGuard(query: DocumentQuery): boolean {
  const indexedFields = new Set([
    "_id",
    "identifier",
    "date",
    "type",
    "isValid",
    "srvModified",
  ]);
  const indexableOperators = new Set(["eq", "gt", "gte", "lt", "lte", "in"]);
  if ((query.filters ?? []).some(
    (filter) => !indexedFields.has(filter.field) || !indexableOperators.has(filter.operator),
  )) return true;
  return orderedSorts(query.sort).some((sort) => !indexedFields.has(sort.field));
}

function appendLegacyIdAlias(
  clauses: string[], bindings: SqlStorageValue[], filter: DocumentFilter,
  policy: MaterializationPolicy, legacyUuidHandling: boolean,
): boolean {
  if (policy === "legacy" && !filter.literalId && filter.field === "_id" && filter.operator === "eq"
    && typeof filter.value === "string" && OBJECT_ID.test(filter.value) && filter.value !== filter.value.toLowerCase()) {
    clauses.push("id IN (?, ?)");
    bindings.push(filter.value.toLowerCase(), filter.value);
    return true;
  }
  if (policy !== "legacy" || !legacyUuidHandling || filter.literalId || filter.field !== "_id" || filter.operator !== "eq"
    || typeof filter.value !== "string" || !UUID.test(filter.value)) return false;
  clauses.push("(identifier = ? OR id = ?)");
  bindings.push(filter.value, filter.value);
  return true;
}

function entryScanProbe(query: DocumentQuery, policy: MaterializationPolicy): SqlPredicate {
  const clauses = ["collection = 'entries'"];
  const bindings: SqlStorageValue[] = [];
  for (const filter of query.filters ?? []) {
    if (appendLegacyIdAlias(clauses, bindings, filter, policy, query.legacyUuidHandling !== false)) continue;
    if (filter.field === "date" && typeof filter.value === "number") {
      const operators: Partial<Record<FilterOperator, string>> = {
        eq: "=",
        gt: ">",
        gte: ">=",
        lt: "<",
        lte: "<=",
      };
      const operator = operators[filter.operator];
      if (operator !== undefined) {
        clauses.push(`sort_time ${operator} ?`);
        bindings.push(filter.value);
      }
    } else if (
      (filter.field === "_id" || filter.field === "identifier")
      && filter.operator === "eq"
      && typeof filter.value === "string"
    ) {
      clauses.push(`${filter.field === "_id" ? "id" : "identifier"} = ?`);
      bindings.push(filter.value);
    } else if (filter.field === "dateString" && typeof filter.value === "string") {
      const operators: Partial<Record<FilterOperator, string>> = {
        eq: "=",
        gt: ">",
        gte: ">=",
        lt: "<",
        lte: "<=",
      };
      const operator = operators[filter.operator];
      if (operator !== undefined) {
        clauses.push("json_type(body, '$.dateString') = 'text'");
        clauses.push(`json_extract(body, '$.dateString') ${operator} ?`);
        bindings.push(filter.value);
      }
    } else if (
      filter.field === "type"
      && filter.operator === "eq"
      && typeof filter.value === "string"
    ) {
      clauses.push("json_extract(body, '$.type') = ?");
      bindings.push(filter.value);
    }
  }
  return { sql: clauses.join(" AND "), bindings };
}

function appendFilter(
  clauses: string[],
  bindings: SqlStorageValue[],
  filter: DocumentFilter,
  policy: MaterializationPolicy,
  collection: Api3CollectionName,
  legacyUuidHandling = true,
  shortTreatmentArrays = false,
): void {
  if (appendLegacyIdAlias(clauses, bindings, filter, policy, legacyUuidHandling)) return;
  const expression = fieldExpression(filter.field, policy, collection);
  switch (filter.operator) {
    case "eq": {
      const predicate = shortTreatmentArrays && collection === TREATMENTS
        && filter.field === "eventType" && typeof filter.value === "string" && filter.value.length <= 512
        ? shortTreatmentStringEquality(expression, filter.value)
        : equalityPredicate(expression, filter.value, true);
      clauses.push(predicate.sql);
      bindings.push(...predicate.bindings);
      return;
    }
    case "ne": {
      const equal = equalityPredicate(expression, filter.value, false);
      if (filter.value === null) {
        clauses.push(`(${expression.existsSql} AND NOT (${equal.sql}))`);
        bindings.push(...expression.existsBindings, ...equal.bindings);
      } else {
        clauses.push(`NOT COALESCE((${equal.sql}), 0)`);
        bindings.push(...equal.bindings);
      }
      return;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const operators = { gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
      // Legacy v1 converts a hex range operand to BSON ObjectId. WebSocket
      // uploads can also have string primary keys, which Mongo type-brackets out.
      if (policy === "legacy" && filter.field === "_id" && typeof filter.value === "string") {
        const objectId = "(length(id) = 24 AND id NOT GLOB '*[^0-9a-fA-F]*')";
        clauses.push(OBJECT_ID.test(filter.value) ? objectId : `NOT ${objectId}`);
      }
      const predicate = comparisonPredicate(
        expression,
        operators[filter.operator],
        filter.value,
      );
      clauses.push(predicate.sql);
      bindings.push(...predicate.bindings);
      return;
    }
    case "in":
    case "nin": {
      const values = Array.isArray(filter.value) ? filter.value : String(filter.value).split("|");
      if (values.length === 0) {
        clauses.push(filter.operator === "in" ? "0" : "1");
        return;
      }
      if (values.length > MAX_SQL_BINDINGS) {
        throw new DocumentQueryError(
          "QUERY_BINDING_LIMIT",
          `document query exceeds SQLite's ${MAX_SQL_BINDINGS} bound-parameter limit`,
        );
      }
      const membership = combinePredicates(
        "OR",
        values.map((value) => equalityPredicate(
          expression,
          value,
          filter.operator === "in" && value === null,
        )),
      );
      clauses.push(
        filter.operator === "in"
          ? membership.sql
          : `NOT COALESCE((${membership.sql}), 0)`,
      );
      bindings.push(...membership.bindings);
      return;
    }
    case "re": {
      const pattern = compileMongoRegexToSqlGlob(String(filter.value));
      // Mongo's $regex only matches string values. GLOB is case-sensitive and
      // has no backtracking engine; the compiler accepts only a bounded linear
      // subset before this statement is built.
      const predicate = regexPredicate(expression, pattern);
      clauses.push(predicate.sql);
      bindings.push(...predicate.bindings);
      return;
    }
    case "exists": {
      const exists = filter.value !== false
        && filter.value !== 0
        && filter.value !== "false"
        && filter.value !== "0";
      clauses.push(exists ? expression.existsSql : `NOT (${expression.existsSql})`);
      bindings.push(...expression.existsBindings);
      return;
    }
    default:
      throw new DocumentQueryError(
        "QUERY_OPERATOR_UNSUPPORTED",
        `unsupported document query operator ${String(filter.operator)}`,
      );
  }
}

function assertSqlQueryWithinLimits(statement: string, bindings: SqlStorageValue[]): void {
  if (bindings.length > MAX_SQL_BINDINGS) {
    throw new DocumentQueryError(
      "QUERY_BINDING_LIMIT",
      `document query exceeds SQLite's ${MAX_SQL_BINDINGS} bound-parameter limit`,
    );
  }
  if (new TextEncoder().encode(statement).byteLength > MAX_SQL_STATEMENT_BYTES) {
    throw new DocumentQueryError(
      "QUERY_STATEMENT_LIMIT",
      `document query exceeds SQLite's ${MAX_SQL_STATEMENT_BYTES}-byte statement limit`,
    );
  }
}

function sqlQueryFitsLimits(statement: string, bindings: SqlStorageValue[]): boolean {
  return bindings.length <= MAX_SQL_BINDINGS
    && new TextEncoder().encode(statement).byteLength <= MAX_SQL_STATEMENT_BYTES;
}

function tableColumnNames(
  sql: SqlStorage,
  table: "documents" | "document_changes" | "entries",
): Set<string> {
  return new Set(
    sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((column) => column.name),
  );
}

function changeTableNeedsNullableSrvColumns(sql: SqlStorage): boolean {
  const columns = sql.exec<{ name: string; notnull: number }>(
    "PRAGMA table_info(document_changes)",
  ).toArray();
  return columns.some(
    (column) => (column.name === "srv_created" || column.name === "srv_modified")
      && column.notnull !== 0,
  );
}

function rebuildChangeTableWithNullableSrvColumns(sql: SqlStorage): void {
  if (!changeTableNeedsNullableSrvColumns(sql)) return;
  sql.exec(`
    ALTER TABLE document_changes RENAME TO document_changes_v4_not_null;
    CREATE TABLE document_changes (
      change_id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      identifier TEXT,
      identifier_present INTEGER,
      body TEXT NOT NULL,
      srv_created INTEGER,
      srv_modified INTEGER,
      is_valid INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      srv_metadata_version INTEGER
    );
    INSERT INTO document_changes
      (change_id, collection, id, identifier, identifier_present, body,
       srv_created, srv_modified, is_valid, revision, operation, srv_metadata_version)
    SELECT change_id, collection, id, identifier, identifier_present, body,
           srv_created, srv_modified, is_valid, revision, operation, srv_metadata_version
    FROM document_changes_v4_not_null;
    DROP TABLE document_changes_v4_not_null;
  `);
}

function addColumn(sql: SqlStorage, columns: Set<string>, name: string, definition: string): void {
  if (columns.has(name)) return;
  sql.exec(`ALTER TABLE documents ADD COLUMN ${name} ${definition}`);
  columns.add(name);
}

export function migrateDocumentsV4(sql: SqlStorage): void {
  const columns = tableColumnNames(sql, "documents");
  addColumn(sql, columns, "identifier", "TEXT");
  addColumn(sql, columns, "identifier_present", "INTEGER");
  addColumn(sql, columns, "srv_created", "INTEGER");
  addColumn(sql, columns, "srv_modified", "INTEGER");
  addColumn(sql, columns, "effective_modified", "INTEGER");
  addColumn(sql, columns, "is_valid", "INTEGER");
  addColumn(sql, columns, "fallback_key", "TEXT");
  addColumn(sql, columns, "revision", "INTEGER");
  addColumn(sql, columns, "srv_metadata_version", "INTEGER");

  sql.exec(`
    CREATE TABLE IF NOT EXISTS collection_clocks (
      collection TEXT PRIMARY KEY,
      last_srv_modified INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_changes (
      change_id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      identifier TEXT,
      identifier_present INTEGER,
      body TEXT NOT NULL,
      srv_created INTEGER,
      srv_modified INTEGER,
      is_valid INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      srv_metadata_version INTEGER
    );
  `);

  const changeColumns = tableColumnNames(sql, "document_changes");
  const changePresenceWasMissing = !changeColumns.has("identifier_present");
  if (changePresenceWasMissing) {
    sql.exec("ALTER TABLE document_changes ADD COLUMN identifier_present INTEGER");
    changeColumns.add("identifier_present");
  }
  if (!changeColumns.has("srv_metadata_version")) {
    sql.exec("ALTER TABLE document_changes ADD COLUMN srv_metadata_version INTEGER");
    changeColumns.add("srv_metadata_version");
  }
  rebuildChangeTableWithNullableSrvColumns(sql);

  sql.exec(`
    CREATE INDEX IF NOT EXISTS documents_collection_sort
      ON documents(collection, sort_time DESC);
    CREATE INDEX IF NOT EXISTS documents_collection_created_at
      ON documents(collection, json_extract(body, '$.created_at') DESC, id DESC)
      WHERE collection IN ('treatments', 'devicestatus') AND json_valid(body);
    CREATE INDEX IF NOT EXISTS documents_collection_profile_start
      ON documents(collection, json_extract(body, '$.startDate') DESC, id DESC)
      WHERE collection = 'profile' AND json_valid(body);
    CREATE INDEX IF NOT EXISTS documents_collection_identifier
      ON documents(collection, identifier);
    CREATE INDEX IF NOT EXISTS documents_collection_identifier_presence
      ON documents(collection, identifier_present, identifier);
    CREATE INDEX IF NOT EXISTS documents_collection_fallback
      ON documents(collection, fallback_key);
    CREATE INDEX IF NOT EXISTS documents_collection_valid_sort
      ON documents(collection, is_valid, sort_time DESC, srv_modified DESC);
    CREATE INDEX IF NOT EXISTS documents_collection_modified
      ON documents(collection, srv_modified DESC);
    CREATE INDEX IF NOT EXISTS documents_collection_effective_modified
      ON documents(collection, effective_modified DESC, id ASC);
    CREATE INDEX IF NOT EXISTS document_changes_document
      ON document_changes(collection, id, revision);
  `);

  const rows = sql.exec<DbDocumentV4>(`
    SELECT collection, id, body, sort_time, created_at, updated_at,
           identifier, identifier_present, srv_created, srv_modified, effective_modified,
           is_valid, fallback_key, revision, srv_metadata_version
    FROM documents
    WHERE identifier_present IS NULL OR srv_metadata_version IS NULL
       OR is_valid IS NULL OR revision IS NULL
       OR (collection = 'devicestatus' AND fallback_key IS NULL
           AND json_type(body, '$.created_at') IS NOT NULL
           AND json_type(body, '$.device') IS NOT NULL)
       OR (collection = 'entries' AND fallback_key IS NULL
           AND json_type(body, '$.date') IS NOT NULL
           AND json_type(body, '$.type') IS NOT NULL)
       OR (collection = 'profile' AND fallback_key IS NULL
           AND json_type(body, '$.created_at') IS NOT NULL)
       OR (collection = 'food' AND fallback_key IS NULL
           AND json_type(body, '$.created_at') IS NOT NULL)
       OR NOT EXISTS (
         SELECT 1 FROM document_changes
         WHERE document_changes.collection = documents.collection
           AND document_changes.id = documents.id
           AND document_changes.revision = documents.revision
       )
    ORDER BY collection ASC, updated_at ASC, id ASC
  `).toArray();

  for (const row of rows) {
    const collection = String(row.collection);
    const document = parseBody(row.body);
    // v4 rows written before this repair may contain an allocator/upload time
    // even though their preserved body never had srv*. Rebuild the nullable
    // metadata from the body, which is the locked Mongo-observable source.
    const srvModified = finiteInteger(document.srvModified);
    const srvCreated = finiteInteger(document.srvCreated);
    const isValid = row.is_valid ?? (document.isValid === false ? 0 : 1);
    const identity = identifierMetadata(document);
    const identifierPresent = identity.present;
    const identifier = identity.identifier;
    // Recompute the locked collection-specific API3 fallback key from the
    // preserved body. This also backfills devicestatus rows written before
    // that collection joined the generic SQLite API3 adapter.
    const documentFallback = collection === TREATMENTS
      || collection === DEVICESTATUS
      || collection === ENTRIES
      || collection === FOOD
      || collection === PROFILE
      ? fallbackKey(document, collection as Api3CollectionName)
      : row.fallback_key;
    const revision = row.revision ?? 1;
    const effectiveModified = effectiveApi3Modified(
      document,
      srvModified,
      collection as StoredDocumentCollectionName,
    );

    sql.exec(
      `UPDATE documents
       SET identifier = ?, srv_created = ?, srv_modified = ?, is_valid = ?,
           identifier_present = ?, fallback_key = ?, revision = ?, srv_metadata_version = 1,
           effective_modified = ?
       WHERE collection = ? AND id = ?`,
      identifier,
      srvCreated,
      srvModified,
      isValid,
      identifierPresent,
      documentFallback,
      revision,
      effectiveModified,
      collection,
      row.id,
    );

    const changeCount = sql.exec<CountRow>(
      `SELECT COUNT(*) AS count FROM document_changes
       WHERE collection = ? AND id = ? AND revision = ?`,
      collection,
      row.id,
      revision,
    ).one().count;
    if (changeCount === 0) {
      sql.exec(
        `INSERT INTO document_changes
          (collection, id, identifier, identifier_present, body, srv_created, srv_modified,
           is_valid, revision, operation, srv_metadata_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'migrate', 1)`,
        collection,
        row.id,
        identifier,
        identifierPresent,
        row.body,
        srvCreated,
        srvModified,
        isValid,
        revision,
      );
    }
  }

  const changes = sql.exec<{ change_id: number; body: string }>(
    `SELECT change_id, body FROM document_changes
     WHERE identifier_present IS NULL OR srv_metadata_version IS NULL`,
  ).toArray();
  for (const change of changes) {
    const document = parseBody(change.body);
    const identity = identifierMetadata(document);
    sql.exec(
      `UPDATE document_changes
       SET identifier_present = ?, srv_created = ?, srv_modified = ?, srv_metadata_version = 1
       WHERE change_id = ?`,
      identity.present,
      finiteInteger(document.srvCreated),
      finiteInteger(document.srvModified),
      change.change_id,
    );
  }

  sql.exec(`
    INSERT INTO collection_clocks (collection, last_srv_modified)
    SELECT collection, MAX(srv_modified)
    FROM documents
    WHERE srv_modified IS NOT NULL
    GROUP BY collection
    ON CONFLICT(collection) DO UPDATE SET
      last_srv_modified = excluded.last_srv_modified
    WHERE excluded.last_srv_modified > collection_clocks.last_srv_modified
  `);
}

/**
 * One-time bounded API3 cursor backfill. New writes always maintain the
 * indexed value. Upgrades only repair the most recent documents so an old
 * long-running instance cannot consume the entire Workers Free write budget
 * during one Durable Object activation.
 */
export function migrateEffectiveModifiedV26(sql: SqlStorage): void {
  sql.exec(`
    UPDATE documents
    SET effective_modified = CASE
      WHEN srv_modified IS NOT NULL THEN srv_modified
      WHEN collection = 'entries'
        AND json_type(body, '$.date') IN ('integer', 'real')
        THEN CAST(json_extract(body, '$.date') AS INTEGER)
      WHEN collection = 'entries'
        AND json_type(body, '$.date') = 'text'
        AND julianday(json_extract(body, '$.date')) IS NOT NULL
        THEN CAST(ROUND(
          (julianday(json_extract(body, '$.date')) - 2440587.5) * 86400000
        ) AS INTEGER)
      WHEN collection NOT IN ('settings', 'activity')
        AND json_type(body, '$.created_at') IN ('integer', 'real')
        THEN CAST(json_extract(body, '$.created_at') AS INTEGER)
      WHEN collection NOT IN ('settings', 'activity')
        AND json_type(body, '$.created_at') = 'text'
        AND julianday(json_extract(body, '$.created_at')) IS NOT NULL
        THEN CAST(ROUND(
          (julianday(json_extract(body, '$.created_at')) - 2440587.5) * 86400000
        ) AS INTEGER)
      ELSE NULL
    END
    WHERE rowid IN (
      SELECT rowid
      FROM documents
      WHERE effective_modified IS NULL
        AND (
          srv_modified IS NOT NULL
          OR collection NOT IN ('settings', 'activity')
        )
      ORDER BY sort_time DESC, id ASC
      LIMIT 10000
    )
  `);
}

function createEntriesShadowTable(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      identifier TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      sgv INTEGER CHECK (sgv IS NULL OR (sgv >= 20 AND sgv <= 600)),
      mbg INTEGER CHECK (mbg IS NULL OR (mbg >= 20 AND mbg <= 600)),
      date INTEGER NOT NULL,
      date_string TEXT NOT NULL,
      direction TEXT NOT NULL,
      device TEXT NOT NULL,
      type TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
}

function sqliteObjectExists(
  sql: SqlStorage,
  type: "index" | "table" | "trigger",
  name: string,
): boolean {
  return sql.exec<{ present: number }>(
    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?) AS present",
    type,
    name,
  ).one().present !== 0;
}

function entriesUniqueIndexesAreCompatible(sql: SqlStorage): boolean {
  const indexes = sql.exec<SqlIndexRow>("PRAGMA index_list(entries)").toArray();
  const allowedNames = new Set([
    "entries_date_desc",
    "sqlite_autoindex_entries_1",
    "sqlite_autoindex_entries_2",
  ]);
  if (indexes.some((index) => !allowedNames.has(index.name))) return false;
  let idIsUnique = false;
  let dedupeKeyIsUnique = false;
  for (const index of indexes) {
    if (index.unique === 0) {
      // The fresh shadow contract has exactly one caller-created non-unique
      // index. Unknown expression indexes can throw during otherwise-valid
      // writes (for example json_extract over a plain device string), so they
      // are incompatible rather than harmless schema decoration.
      if (index.name !== "entries_date_desc") return false;
      continue;
    }
    if (index.partial !== 0) return false;
    if (!/^[A-Za-z0-9_]+$/.test(index.name)) return false;
    const columns = sql.exec<{ name: string }>(
      `PRAGMA index_info("${index.name}")`,
    ).toArray().map((column) => column.name);
    if (
      index.name === "sqlite_autoindex_entries_1"
      && columns.length === 1
      && columns[0] === "id"
    ) {
      idIsUnique = true;
    } else if (
      index.name === "sqlite_autoindex_entries_2"
      && columns.length === 1
      && columns[0] === "dedupe_key"
    ) {
      dedupeKeyIsUnique = true;
    } else {
      // Any additional UNIQUE contract can reject writes Mongo would accept.
      return false;
    }
  }
  return idIsUnique && dedupeKeyIsUnique;
}

function entriesHasDateIndex(sql: SqlStorage): boolean {
  const row = sql.exec<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entries_date_desc'",
  ).toArray()[0];
  return typeof row?.sql === "string"
    && normalizeSchemaDefinition(row.sql)
      === normalizeSchemaDefinition("CREATE INDEX entries_date_desc ON entries(date DESC)");
}

function entriesHasTriggers(sql: SqlStorage): boolean {
  return sql.exec<{ present: number }>(
    `SELECT EXISTS(
       SELECT 1 FROM sqlite_master
       WHERE type = 'trigger' AND tbl_name = 'entries'
     ) AS present`,
  ).one().present !== 0;
}

function hasObsoleteEntriesArtifacts(sql: SqlStorage): boolean {
  return sql.exec<{ present: number }>(`
    SELECT EXISTS(
      SELECT 1
      FROM sqlite_master
      WHERE name IN (
        'entries_migration_capture_insert',
        'entries_migration_capture_update',
        'entries_migration_capture_delete',
        'entry_shadow_migration_queue',
        'entry_shadow_migration_state',
        'entries_v6_legacy'
      )
    ) AS present
  `).one().present !== 0;
}

function normalizeSchemaDefinition(definition: string): string {
  return definition
    .toLowerCase()
    .replace(/["`\[\]]/g, "")
    .replace(/\s+/g, "")
    .replace("createtableifnotexists", "createtable")
    .replace(/;$/, "");
}

function entriesTableDefinitionIsCompatible(sql: SqlStorage): boolean {
  const row = sql.exec<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'entries'",
  ).toArray()[0];
  if (typeof row?.sql !== "string") return false;
  const expected = `
    CREATE TABLE entries (
      id TEXT PRIMARY KEY,
      identifier TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      sgv INTEGER CHECK (sgv IS NULL OR (sgv >= 20 AND sgv <= 600)),
      mbg INTEGER CHECK (mbg IS NULL OR (mbg >= 20 AND mbg <= 600)),
      date INTEGER NOT NULL,
      date_string TEXT NOT NULL,
      direction TEXT NOT NULL,
      device TEXT NOT NULL,
      type TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `;
  return normalizeSchemaDefinition(row.sql) === normalizeSchemaDefinition(expected);
}

function entriesShadowNeedsRebuild(sql: SqlStorage): boolean {
  const columns = sql.exec<SqlColumnRow>("PRAGMA table_info(entries)").toArray();
  const byName = new Map(columns.map((column) => [column.name, column]));
  const columnNames = new Set(columns.map((column) => column.name));
  const requiredColumns = [
    "id",
    "identifier",
    "dedupe_key",
    "sgv",
    "mbg",
    "date",
    "date_string",
    "direction",
    "device",
    "type",
    "created_at",
  ];
  const requiredNotNull = [
    "dedupe_key",
    "date",
    "date_string",
    "direction",
    "device",
    "type",
    "created_at",
  ];
  const requiredNullable = ["identifier", "sgv", "mbg"];
  return !entriesTableDefinitionIsCompatible(sql)
    || !entriesUniqueIndexesAreCompatible(sql)
    || entriesHasTriggers(sql)
    || columnNames.size !== requiredColumns.length
    || requiredColumns.some((column) => !columnNames.has(column))
    || byName.get("id")?.pk !== 1
    || requiredNotNull.some((column) => byName.get(column)?.notnull !== 1)
    || requiredNullable.some((column) => byName.get(column)?.notnull !== 0);
}

/**
 * Pure read-only compatibility check used when Cloudflare has temporarily
 * disabled SQLite writes after the Free-plan daily quota is exhausted.
 */
export function entriesShadowSchemaIsCurrent(sql: SqlStorage): boolean {
  try {
    return !hasObsoleteEntriesArtifacts(sql)
      && sqliteObjectExists(sql, "table", "entries")
      && !entriesShadowNeedsRebuild(sql)
      && entriesHasDateIndex(sql)
      && canonicalEntriesIndexIsCompatible(sql)
      && canonicalEntriesTypeSortIndexIsCompatible(sql)
      && canonicalEntriesDateStringIndexIsCompatible(sql);
  } catch {
    return false;
  }
}

/**
 * The columns required by every canonical document read path. This does not
 * replace migration: it only proves that an already-migrated tenant can keep
 * serving reads while writes are temporarily unavailable.
 */
export function documentReadSchemaIsCurrent(sql: SqlStorage): boolean {
  try {
    const documentColumns = tableColumnNames(sql, "documents");
    const changeColumns = tableColumnNames(sql, "document_changes");
    const clockColumns = new Set(
      sql.exec<{ name: string }>("PRAGMA table_info(collection_clocks)")
        .toArray()
        .map((column) => column.name),
    );
    return [
      "collection",
      "id",
      "body",
      "sort_time",
      "created_at",
      "updated_at",
      "identifier",
      "identifier_present",
      "srv_created",
      "srv_modified",
      "effective_modified",
      "is_valid",
      "fallback_key",
      "revision",
      "srv_metadata_version",
    ].every((column) => documentColumns.has(column))
      && [
        "change_id",
        "collection",
        "id",
        "identifier",
        "identifier_present",
        "body",
        "srv_created",
        "srv_modified",
        "is_valid",
        "revision",
        "operation",
        "srv_metadata_version",
      ].every((column) => changeColumns.has(column))
      && ["collection", "last_srv_modified"].every((column) =>
        clockColumns.has(column)
      );
  } catch {
    return false;
  }
}

function canonicalEntriesIndexIsCompatible(sql: SqlStorage): boolean {
  const row = sql.exec<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'documents_entries_sys_time_type'",
  ).toArray()[0];
  if (typeof row?.sql !== "string") return false;
  const expected = `
    CREATE INDEX documents_entries_sys_time_type
      ON documents(
        json_extract(body, '$.sysTime'),
        json_extract(body, '$.type'),
        updated_at ASC,
        id ASC
      )
      WHERE collection = 'entries'
  `;
  return normalizeSchemaDefinition(row.sql) === normalizeSchemaDefinition(expected);
}

function canonicalEntriesTypeSortIndexIsCompatible(sql: SqlStorage): boolean {
  const row = sql.exec<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'documents_entries_type_sort'",
  ).toArray()[0];
  if (typeof row?.sql !== "string") return false;
  const expected = `
    CREATE INDEX documents_entries_type_sort
      ON documents(
        json_extract(body, '$.type'),
        sort_time DESC,
        id ASC
      )
      WHERE collection = 'entries'
  `;
  return normalizeSchemaDefinition(row.sql) === normalizeSchemaDefinition(expected);
}

function canonicalEntriesDateStringIndexIsCompatible(sql: SqlStorage): boolean {
  const row = sql.exec<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'documents_entries_date_string_sort'",
  ).toArray()[0];
  if (typeof row?.sql !== "string") return false;
  const expected = `
    CREATE INDEX documents_entries_date_string_sort
      ON documents(
        json_extract(body, '$.dateString'),
        sort_time DESC,
        id ASC
      )
      WHERE collection = 'entries'
        AND json_type(body, '$.dateString') = 'text'
  `;
  return normalizeSchemaDefinition(row.sql) === normalizeSchemaDefinition(expected);
}

/**
 * Install the fresh Entries shadow used by v1 writes and realtime reads.
 *
 * This project is still pre-1.0 and its only incompatible `entries` schemas
 * held test data. The public deployment was verified empty before this
 * contract was selected. Reset only that internal shadow when it is
 * incompatible; canonical documents and every other tenant collection stay
 * untouched. From this schema onward v1/API3 writes maintain canonical state
 * synchronously, so no source-copy queue or background alarm is required.
 */
export function migrateEntriesV6(sql: SqlStorage): void {
  const hasObsoleteArtifacts = hasObsoleteEntriesArtifacts(sql);
  const hasEntriesTable = sqliteObjectExists(sql, "table", "entries");
  const needsRebuild = hasEntriesTable && entriesShadowNeedsRebuild(sql);
  const hasDateIndex = hasEntriesTable && !needsRebuild && entriesHasDateIndex(sql);
  const hasNamedCanonicalIndex = sqliteObjectExists(
    sql,
    "index",
    "documents_entries_sys_time_type",
  );
  const hasCanonicalIndex = hasNamedCanonicalIndex && canonicalEntriesIndexIsCompatible(sql);
  const hasNamedTypeSortIndex = sqliteObjectExists(
    sql,
    "index",
    "documents_entries_type_sort",
  );
  const hasTypeSortIndex = hasNamedTypeSortIndex
    && canonicalEntriesTypeSortIndexIsCompatible(sql);
  const hasNamedDateStringIndex = sqliteObjectExists(
    sql,
    "index",
    "documents_entries_date_string_sort",
  );
  const hasDateStringIndex = hasNamedDateStringIndex
    && canonicalEntriesDateStringIndexIsCompatible(sql);
  // The common activation path is read-only. Avoid issuing even no-op DDL on
  // every Durable Object wake once the complete fresh-schema contract exists.
  if (
    !hasObsoleteArtifacts
    && hasEntriesTable
    && !needsRebuild
    && hasDateIndex
    && hasCanonicalIndex
    && hasTypeSortIndex
    && hasDateStringIndex
  ) {
    return;
  }

  if (hasObsoleteArtifacts) {
    sql.exec(`
      DROP TRIGGER IF EXISTS entries_migration_capture_insert;
      DROP TRIGGER IF EXISTS entries_migration_capture_update;
      DROP TRIGGER IF EXISTS entries_migration_capture_delete;
      DROP TABLE IF EXISTS entry_shadow_migration_queue;
      DROP TABLE IF EXISTS entry_shadow_migration_state;
      DROP TABLE IF EXISTS entries_v6_legacy;
    `);
  }
  if (!hasEntriesTable) {
    createEntriesShadowTable(sql);
  } else if (needsRebuild) {
    sql.exec("DROP TABLE entries");
    createEntriesShadowTable(sql);
  }
  if (!hasDateIndex || needsRebuild || !hasEntriesTable) {
    if (sqliteObjectExists(sql, "index", "entries_date_desc")) {
      sql.exec("DROP INDEX entries_date_desc");
    }
    sql.exec("CREATE INDEX entries_date_desc ON entries(date DESC)");
  }
  // v1's authoritative upsert selector lives inside the canonical JSON body.
  // Without this expression index, every new/replayed SGV would scan years of
  // Entries documents on the Free plan. SQLite JSON functions are
  // deterministic and therefore valid expression-index keys.
  if (hasNamedCanonicalIndex && !hasCanonicalIndex) {
    sql.exec("DROP INDEX documents_entries_sys_time_type");
  }
  if (!hasCanonicalIndex) {
    sql.exec(`
      CREATE INDEX documents_entries_sys_time_type
      ON documents(
        json_extract(body, '$.sysTime'),
        json_extract(body, '$.type'),
        updated_at ASC,
        id ASC
      )
      WHERE collection = 'entries'
    `);
  }
  if (hasNamedTypeSortIndex && !hasTypeSortIndex) {
    sql.exec("DROP INDEX documents_entries_type_sort");
  }
  if (!hasTypeSortIndex) {
    sql.exec(`
      CREATE INDEX documents_entries_type_sort
      ON documents(
        json_extract(body, '$.type'),
        sort_time DESC,
        id ASC
      )
      WHERE collection = 'entries'
    `);
  }
  if (hasNamedDateStringIndex && !hasDateStringIndex) {
    sql.exec("DROP INDEX documents_entries_date_string_sort");
  }
  if (!hasDateStringIndex) {
    sql.exec(`
      CREATE INDEX documents_entries_date_string_sort
      ON documents(
        json_extract(body, '$.dateString'),
        sort_time DESC,
        id ASC
      )
      WHERE collection = 'entries'
        AND json_type(body, '$.dateString') = 'text'
    `);
  }
}
/**
 * API3 history reads current documents through effective_modified. The
 * revision ledger is read only by collection/id/revision, which retains its
 * own index. Remove the unused timestamp index without touching a revision,
 * its AUTOINCREMENT sequence, or any canonical document.
 */
export function migrateDocumentWriteIndexesV29(sql: SqlStorage): void {
  sql.exec("DROP INDEX IF EXISTS document_changes_collection_history");
}

/**
 * Legacy treatment reads order equal timestamps by ascending id. The shared
 * date index has the opposite tie direction, and cannot seek event categories
 * that are absent from a long history. These indexes preserve the raw JSON
 * keys, including mixed types; no body, clock or revision is rewritten.
 */
export function migrateDocumentReadIndexesV31(sql: SqlStorage): boolean {
  const indexesPresent = [
    "documents_treatments_created_at",
    "documents_treatments_event_type_created_at",
  ].every(name => sql.exec(`PRAGMA index_info(${name})`).toArray().length > 0);
  if (indexesPresent) return true;
  // CREATE INDEX is atomic and cannot be resumed in batches. Avoid a migration
  // larger than the Free-plan daily write budget blocking every activation.
  // Marker 31 means this optional optimization was assessed. Large histories
  // retain their canonical table and receive only empty progressive helpers;
  // their existing read/write paths stay usable until backfill completes.
  const exceedsBudget = sql.exec<{ present: number }>(`SELECT EXISTS(
    SELECT 1 FROM documents WHERE collection = 'treatments'
    LIMIT 1 OFFSET ${TREATMENT_READ_INDEX_MIGRATION_LIMIT}
  ) AS present`).one().present !== 0;
  if (exceedsBudget) { initializeTreatmentReadSideIndex(sql); return false; }
  // A partial native index still scans the full canonical table to build its
  // matching keys. Bound that cold read cost too, including other collections.
  const exceedsTotalBudget = sql.exec<{ present: number }>(`SELECT EXISTS(
    SELECT 1 FROM documents
    LIMIT 1 OFFSET ${TREATMENT_READ_INDEX_TOTAL_DOCUMENT_LIMIT}
  ) AS present`).one().present !== 0;
  if (exceedsTotalBudget) { initializeTreatmentReadSideIndex(sql); return false; }
  sql.exec(`
    CREATE INDEX IF NOT EXISTS documents_treatments_created_at
      ON documents(collection, json_extract(body, '$.created_at') DESC, id ASC)
      WHERE collection = 'treatments' AND json_valid(body);
  `);
  sql.exec(`
    CREATE INDEX IF NOT EXISTS documents_treatments_event_type_created_at
      ON documents(
        collection,
        json_type(body, '$.eventType'),
        ${TREATMENT_EVENT_TYPE_INDEX_VALUE_SQL},
        json_extract(body, '$.created_at') DESC,
        id ASC
      )
      WHERE collection = 'treatments' AND json_valid(body);
  `);
  return true;
}

const TREATMENT_SIDE_DATE = "treatment_read_side_date";
const TREATMENT_SIDE_CATEGORY = "treatment_read_side_category";
const TREATMENT_SIDE_API3 = "treatment_read_side_api3";
function treatmentSideSource(index: string): string {
  return `treatment_read_side_keys INDEXED BY ${index} CROSS JOIN documents
    ON documents.collection = 'treatments' AND documents.id = read_document_id`;
}
function treatmentSideDateSql(statement: string): string {
  return statement.replaceAll("json_extract(body, '$.created_at')", "read_date_key");
}

// One proof per live database. Any SQLite write invalidates it, including writes
// through older adapters. Neither the query nor the proof enters persistent storage.
const lastEntryWindowProof = new WeakMap<SqlStorage, { key: string; changes: number; over: boolean }>();

export class SqliteDocumentRepository {
  private treatmentCategoryIndexPresent = false;
  private documentIdentifierIndexPresent = false;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly onApi3RealtimeMutation?: (event: Api3RealtimeMutationEvent) => void,
    private readonly onDataMutation?: (
      collection: StoredDocumentCollectionName,
      document?: JsonDocument,
    ) => void,
    private readonly treatmentReadCache?: LegacyReadCache,
    private readonly onBeforeDataMutation?: (
      collection: StoredDocumentCollectionName,
      id: string,
      previousBody: string | undefined,
      nextBody: string | undefined,
    ) => (() => void) | undefined,
    private readonly api3DeviceStatusReadCache?: Api3DeviceStatusCacheReader<DbDocumentV4>,
  ) {}

  private get sql(): SqlStorage {
    return this.storage.sql;
  }

  /** Native query validation/compilation without reading canonical data. Used
   * to restore optional result prefixes without trusting persisted SQL text.
   */
  static compileApi3DeviceStatusPlan(query: DocumentQuery): Api3DeviceStatusPlan {
    let compiled: Api3DeviceStatusPlan | undefined;
    const noStorage = new Proxy({} as DurableObjectStorage, { get() {
      throw new Error("API3 device-status plan compilation must not access storage");
    } });
    const planner = new SqliteDocumentRepository(noStorage, undefined, undefined, undefined, undefined, {
      read(_query, plan) { compiled = structuredClone(plan); return []; },
    });
    planner.queryTreatmentRows(query, "api3", DEVICESTATUS);
    if (compiled === undefined) throw new Error("Unsupported API3 device-status query plan");
    return compiled;
  }

  private hasTreatmentCategoryReadIndex(): boolean {
    if (!this.treatmentCategoryIndexPresent) {
      // A tenant may still be on the preceding read schema when its write
      // quota prevented migration. Keep that tenant's original single-query
      // path; the scalar/array split only saves reads once its index exists.
      this.treatmentCategoryIndexPresent = this.sql.exec(
        "PRAGMA index_info(documents_treatments_event_type_created_at)",
      ).toArray().length === 5;
    }
    return this.treatmentCategoryIndexPresent;
  }

  private hasDocumentIdentifierIndex(): boolean {
    if (!this.documentIdentifierIndexPresent) {
      this.documentIdentifierIndexPresent = this.sql.exec(
        "PRAGMA index_info(documents_collection_identifier)",
      ).toArray().length === 2;
    }
    return this.documentIdentifierIndexPresent;
  }

  private emitApi3RealtimeMutation(
    collection: Api3CollectionName,
    mutation: DocumentMutationResult,
    enabled: boolean | undefined,
  ): DocumentMutationResult {
    if (enabled === true && this.onApi3RealtimeMutation !== undefined) {
      this.onApi3RealtimeMutation({
        type: mutation.created ? "create" : "update",
        collection,
        document: mutation.document,
      });
    }
    return mutation;
  }

  private findByIdRow(
    id: string,
    collection: StoredDocumentCollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents WHERE collection = ? AND id = ? LIMIT 1`,
      collection,
      id,
    ).toArray()[0];
  }

  private findByIdentifierRow(
    identifier: string,
    collection: Api3CollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = ? AND identifier = ?
       ORDER BY srv_modified DESC, updated_at DESC, id ASC
       LIMIT 1`,
      collection,
      identifier,
    ).toArray()[0];
  }

  private findLegacyByIdRow(
    id: string,
    collection: Api3CollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = ? AND id = ? AND identifier_present = 0
       LIMIT 1`,
      collection,
      id,
    ).toArray()[0];
  }

  private findByFallbackRow(
    key: string,
    collection: Api3CollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = ? AND fallback_key = ? AND identifier_present = 0
       ORDER BY srv_modified DESC, updated_at DESC, id ASC
       LIMIT 1`,
      collection,
      key,
    ).toArray()[0];
  }

  private findByIdentity(
    identity: string,
    collection: Api3CollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    return this.findByIdentifierRow(identity, collection)
      ?? this.findByIdRow(websocketStorageId(identity) ?? identity, collection);
  }

  private findApi3MutationCandidate(
    identity: string,
    collection: Api3CollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    const identified = this.findByIdentifierRow(identity, collection);
    if (identified !== undefined) return identified;
    // identifyingFilter accepts a raw legacy _id of either string form,
    // provided the record does not already carry an identifier.
    return this.findLegacyByIdRow(websocketStorageId(identity) ?? identity, collection);
  }

  private findApi3CreateCandidate(
    document: JsonDocument,
    collection: Api3CollectionName = TREATMENTS,
  ): DbDocumentV4 | undefined {
    const identifier = requestedIdentifier(document);
    if (identifier !== null) {
      const identified = this.findByIdentifierRow(identifier, collection)
        ?? this.findLegacyByIdRow(websocketStorageId(identifier) ?? identifier, collection);
      if (identified !== undefined) return identified;
    }
    const key = fallbackKey(document, collection);
    if (key === null) return undefined;
    if (collection !== TREATMENTS) return this.findByFallbackRow(key, collection);

    // A lone v1 treatment retains the upstream time/type adoption contract.
    // When multiple doses share the instant, adopt only a unique client/amount
    // match. Cap the entire indexed bucket (including already identified
    // rows), so a crowded timestamp cannot make one upload scan old history.
    const fields = treatmentFallbackFields(document, true);
    const cap = 8;
    const bucket = this.sql.exec<DbDocumentV4 & { matches_fields: number }>(
      `SELECT *, CASE WHEN identifier_present = 0 AND ${fields.sql} THEN 1 ELSE 0 END AS matches_fields
       FROM documents INDEXED BY documents_collection_fallback
       WHERE collection = ? AND fallback_key = ? LIMIT ?`,
      ...fields.bindings, TREATMENTS, key, cap + 1,
    ).toArray();
    if (bucket.length > cap) return undefined;
    const legacy = bucket.filter(row => row.identifier_present === 0);
    if (legacy.length < 2) return legacy[0];
    const matches = legacy.filter(row => row.matches_fields === 1);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private requestedStorageIdIsOccupied(
    document: JsonDocument,
    collection: Api3CollectionName,
  ): boolean {
    const id = requestedId(document);
    if (id === null) return false;
    return this.findByIdRow(id, collection) !== undefined;
  }

  private duplicateStorageIdDecision(
    collection: Api3CollectionName,
  ): Api3MutationDecision {
    return {
      ok: false,
      reason: "operation-error",
      message: `E11000 duplicate key error collection: ${collection} index: _id_`,
    };
  }

  private findTreatmentUpsertCandidate(
    document: JsonDocument,
    uuidHandling = true,
  ): DbDocumentV4 | undefined {
    const identifier = requestedIdentifier(document);
    if (identifier !== null) {
      return this.findByIdentifierRow(identifier)
        ?? (uuidHandling ? this.findByIdRow(identifier) : undefined);
    }
    const id = requestedId(document);
    if (id !== null) return this.findByIdRow(id);
    const key = fallbackKey(document);
    if (key === null) return undefined;
    const fields = treatmentFallbackFields(document, true);
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents WHERE collection = ? AND fallback_key = ? AND ${fields.sql}
       ORDER BY srv_modified DESC, updated_at DESC, id ASC LIMIT 1`,
      TREATMENTS, key, ...fields.bindings,
    ).toArray()[0];
  }

  private findLegacyEntryBySysTimeType(
    sysTime: string,
    type: string,
  ): DbDocumentV4 | undefined {
    // Locked v15.0.7 lib/server/entries.js does not use identifier for v1
    // upserts. The exact normalized sysTime + type pair is authoritative.
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = 'entries'
         AND json_extract(body, '$.sysTime') = ?
         AND json_extract(body, '$.type') = ?
       ORDER BY updated_at ASC, id ASC
       LIMIT 1`,
      sysTime,
      type,
    ).toArray()[0];
  }

  private findEntryShadowByDedupeKey(key: string): DbLegacyEntryShadow | undefined {
    return this.sql.exec<DbLegacyEntryShadow>(
      `SELECT id, identifier, dedupe_key, sgv, mbg, date, date_string,
              direction, device, type, created_at
       FROM entries WHERE dedupe_key = ? LIMIT 1`,
      key,
    ).toArray()[0];
  }

  private writeLegacyEntryShadow(
    id: string,
    dedupeKey: string,
    document: JsonDocument,
    existing: DbLegacyEntryShadow | undefined,
  ): void {
    const identifier = typeof document.identifier === "string" ? document.identifier : null;
    const sgv = typeof document.sgv === "number"
      && Number.isFinite(document.sgv)
      && document.sgv >= 20
      && document.sgv <= 600
      ? Math.trunc(document.sgv)
      : null;
    const mbg = typeof document.mbg === "number"
      && Number.isFinite(document.mbg)
      && document.mbg >= 20
      && document.mbg <= 600
      ? Math.trunc(document.mbg)
      : null;
    const date = timestamp(document.date);
    // The fixed shadow column is the v1 upsert time, not necessarily a public
    // dateString: locked upstream leaves dateString absent for date-only input.
    const dateString = typeof document.sysTime === "string"
      ? document.sysTime
      : date === null
        ? null
        : new Date(date).toISOString();
    if (date === null || dateString === null || typeof document.type !== "string") {
      throw new Error("legacy entry shadow requires date, dateString, and type");
    }
    const direction = typeof document.direction === "string" ? document.direction : "NONE";
    const device = typeof document.device === "string" ? document.device : "unknown";
    if (existing !== undefined) {
      if (existing.id !== id) throw new Error("legacy entry shadow identity mismatch");
      const changed = changedAssignments(existing, {
        identifier, sgv, mbg, date, date_string: dateString, direction, device, type: document.type,
      });
      if (changed.sql !== "") {
        this.sql.exec(`UPDATE entries SET ${changed.sql} WHERE id = ?`, ...changed.values, id);
      }
      return;
    }
    this.sql.exec(
      `INSERT INTO entries
        (id, identifier, dedupe_key, sgv, mbg, date, date_string,
         direction, device, type, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      identifier,
      dedupeKey,
      sgv,
      mbg,
      date,
      dateString,
      direction,
      device,
      document.type,
      Date.now(),
    );
  }

  private nextSrvModified(
    now: number,
    collection: Api3CollectionName = TREATMENTS,
  ): number {
    const last = this.sql.exec<ClockRow>(
      "SELECT last_srv_modified FROM collection_clocks WHERE collection = ? LIMIT 1",
      collection,
    ).toArray()[0]?.last_srv_modified ?? 0;
    const next = Math.max(Math.trunc(now), last + 1);
    this.sql.exec(
      `INSERT INTO collection_clocks (collection, last_srv_modified)
       VALUES (?, ?)
       ON CONFLICT(collection) DO UPDATE SET last_srv_modified = excluded.last_srv_modified`,
      collection,
      next,
    );
    return next;
  }

  private preconditionFailed(
    row: DbDocumentV4,
    ifUnmodifiedSince: number | null,
    collection: Api3CollectionName = TREATMENTS,
  ): boolean {
    if (ifUnmodifiedSince === null) return false;
    const modified = timestamp(materializeApi3(row, collection).srvModified);
    return modified !== null
      && Math.floor(modified / 1_000) * 1_000 > ifUnmodifiedSince;
  }

  private assertWritable(row: DbDocumentV4): void {
    const document = materializeLegacy(row);
    if (document.isReadOnly === true || document.readOnly === true || document.readonly === true) {
      throw new Error("Trying to modify read-only document");
    }
  }

  private assertApi3ImmutableFields(
    row: DbDocumentV4,
    document: JsonDocument,
    isDeduplication = false,
    resolveStoredDates = false,
    collection: Api3CollectionName = TREATMENTS,
  ): void {
    this.assertWritable(row);
    if (row.is_valid === 0) return;
    const stored = resolveStoredDates
      ? materializeApi3(row, collection)
      : materializeLegacy(row);
    if (!resolveStoredDates) stored.identifier = row.identifier || row.id;
    for (const field of API3_IMMUTABLE_FIELDS) {
      if (field === "identifier" && isDeduplication) continue;
      const value = document[field];
      if (value === undefined || value === stored[field]) continue;
      if (stored[field] === undefined) {
        if (field === "app" || field === "device" || (field === "isValid" && value === true)) continue;
        if (field === "date" && collection !== ENTRIES && collection !== SETTINGS
          && typeof value === "number" && timestamp(stored.created_at) === value) continue;
      }
      throw new Error(`Field ${field} cannot be modified by the client`);
    }
  }

  private assertClientStorageIdCompatible(row: DbDocumentV4, document: JsonDocument): void {
    if (document._id !== undefined && document._id !== row.id) {
      throw new Error("MongoServerError: immutable field _id was altered");
    }
  }

  private writeSnapshot(
    id: string,
    document: JsonDocument,
    existing: DbDocumentV4 | undefined,
    operation: "create" | "replace" | "patch" | "delete",
    policy: MutationPolicy,
    serverSrvCreated?: number,
    collection: StoredDocumentCollectionName = TREATMENTS,
  ): DocumentMutationResult {
    if (policy === "api3" && collection === "activity") {
      throw new Error("activity is not an API3 collection");
    }
    // Final boundary also protects internal/importer writes and old values
    // retained by PATCH before publishing the canonical snapshot.
    document = sanitizeStoredDocument(document);
    if (collection === ENTRIES) removeLegacyEntryCredentials(document);
    if (policy === "legacy" && collection === "profile") validateLegacyProfileStartDate(document);
    const api3Collection = collection as Api3CollectionName;
    const revision = (existing?.revision ?? 0) + 1;
    const isValid = document.isValid === false ? 0 : 1;
    const stored = { ...document };
    stored._id = id;
    const generatedSrvModified = policy === "api3" || collection === TREATMENTS
      ? this.nextSrvModified(Date.now(), api3Collection)
      : null;
    if (policy === "api3") {
      if (generatedSrvModified === null) throw new Error("API3 srvModified allocation failed");
      if (operation === "patch" || operation === "delete") {
        // Locked PATCH and soft DELETE only persist srvModified. If a legacy
        // document has no srvCreated, READ will resolve it virtually later.
        stored.srvModified = generatedSrvModified;
      } else {
        const rawExisting = existing === undefined ? undefined : parseBody(existing.body);
        stored.srvCreated = existing === undefined
          ? generatedSrvModified
          : serverSrvCreated
            ?? finiteInteger(rawExisting?.srvCreated)
            ?? generatedSrvModified;
        stored.srvModified = generatedSrvModified;
      }
    }
    if (policy === "legacy" && collection === TREATMENTS && generatedSrvModified !== null) {
      stored.srvModified = generatedSrvModified;
      if (existing === undefined) {
        stored.srvCreated = generatedSrvModified;
      } else {
        const previous = parseBody(existing.body);
        if (previous.srvCreated === undefined) delete stored.srvCreated;
        else stored.srvCreated = previous.srvCreated;
        if (operation === "replace" && previous.identifier != null && stored.identifier == null) {
          stored.identifier = previous.identifier;
        }
      }
    }
    const identity = identifierMetadata(stored);
    const identifier = identity.identifier;
    if (isValid === 0) stored.isValid = false;
    const srvCreated = finiteInteger(stored.srvCreated);
    const srvModified = finiteInteger(stored.srvModified);
    const effectiveModified = effectiveApi3Modified(stored, srvModified, collection);
    const body = JSON.stringify(stored);
    const now = Date.now();

    const finishReadMutation = this.onBeforeDataMutation?.(collection, id, existing?.body, body);
    try {
      const sortTimestamp = sortTime(stored, existing?.sort_time ?? now);
      const key = fallbackKey(stored, collection);
      if (policy === "legacy" && (collection === ENTRIES || collection === TREATMENTS) && existing !== undefined) {
        // Always persist the new revision, including for exact retries. Check
        // derived metadata individually so replays can also repair older rows.
        const changed = changedAssignments(existing, {
          body, sort_time: sortTimestamp, updated_at: now, identifier, identifier_present: identity.present,
          srv_created: srvCreated, srv_modified: srvModified, effective_modified: effectiveModified,
          is_valid: isValid, fallback_key: key, srv_metadata_version: 1,
        });
        const assignments = changed.sql === "" ? "revision = ?" : `${changed.sql}, revision = ?`;
        this.sql.exec(
          `UPDATE documents SET ${assignments} WHERE collection = ? AND id = ?`,
          ...changed.values, revision, collection, id,
        );
      } else {
        this.sql.exec(
          `INSERT INTO documents
            (collection, id, body, sort_time, created_at, updated_at, identifier,
             identifier_present, srv_created, srv_modified, is_valid, fallback_key, revision,
             srv_metadata_version, effective_modified)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ${existing === undefined
        ? ""
        : `ON CONFLICT(collection, id) DO UPDATE SET
             body = excluded.body,
             sort_time = excluded.sort_time,
             updated_at = excluded.updated_at,
             identifier = excluded.identifier,
             identifier_present = excluded.identifier_present,
             srv_created = excluded.srv_created,
             srv_modified = excluded.srv_modified,
             effective_modified = excluded.effective_modified,
             is_valid = excluded.is_valid,
             fallback_key = excluded.fallback_key,
             revision = excluded.revision,
             srv_metadata_version = excluded.srv_metadata_version`}`,
          collection,
          id,
          body,
          sortTimestamp,
          existing?.created_at ?? now,
          now,
          identifier,
          identity.present,
          srvCreated,
          srvModified,
          isValid,
          key,
          revision,
          effectiveModified,
        );
      }
      this.sql.exec(
        `INSERT INTO document_changes
          (collection, id, identifier, identifier_present, body, srv_created, srv_modified,
           is_valid, revision, operation, srv_metadata_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        collection,
        id,
        identifier,
        identity.present,
        body,
        srvCreated,
        srvModified,
        isValid,
        revision,
        operation,
      );

      if (policy === "api3" && collection === ENTRIES) {
        // API3 can change fields the narrow v1/realtime shadow cannot represent
        // (including type and soft-delete metadata). Canonical JSON is always
        // written first in this transaction; invalidating the shadow keeps v1
        // reads exact until a later v1 write recreates it synchronously.
        this.sql.exec("DELETE FROM entries WHERE id = ?", id);
      }

      const result: DocumentMutationResult = {
        document: policy === "api3"
          ? materializeApi3({
            id,
            body,
          }, api3Collection)
          : stored,
        created: existing === undefined,
        deduplicated: existing !== undefined,
        revision,
        srvModified,
      };
      const oldIdentifier = existing === undefined ? null : existing.identifier || existing.id;
      if (existing !== undefined && oldIdentifier !== identifier && oldIdentifier !== null) {
        result.deduplicatedIdentifier = oldIdentifier;
      }
      if (
        policy === "legacy"
        && collection !== "activity"
        && this.onApi3RealtimeMutation !== undefined
      ) {
        this.onApi3RealtimeMutation({
          type: result.created ? "create" : "update",
          collection: api3Collection,
          document: materializeApi3({ id, body }, api3Collection),
          recordRootUpdate: false,
        });
      }
      this.onDataMutation?.(collection, result.document);
      return result;
    } finally {
      finishReadMutation?.();
    }
  }

  findTreatmentById(id: string, includeDeleted = false): JsonDocument | null {
    const row = this.findByIdRow(id);
    if (row === undefined || (!includeDeleted && row.is_valid === 0)) return null;
    return materializeApi3(row, TREATMENTS);
  }

  findTreatmentByIdentifier(identifier: string, includeDeleted = false): JsonDocument | null {
    const row = this.findByIdentity(identifier);
    if (row === undefined || (!includeDeleted && row.is_valid === 0)) return null;
    return materializeApi3(row, TREATMENTS);
  }

  findTreatmentForApi3Read(
    identifier: string,
    fields: string[] | undefined,
    collection: Api3CollectionName = TREATMENTS,
  ): JsonDocument | null {
    const row = this.findByIdentity(identifier, collection);
    return row === undefined
      ? null
      : materializeApi3WithStorageProjection(row, fields, collection);
  }

  findDocumentForApi3Read(
    collection: Api3CollectionName,
    identifier: string,
    fields: string[] | undefined,
  ): JsonDocument | null {
    return this.findTreatmentForApi3Read(identifier, fields, collection);
  }

  findTreatmentByFallback(createdAt: JsonValue, eventType: JsonValue, includeDeleted = false): JsonDocument | null {
    const key = fallbackKey({ created_at: createdAt, eventType });
    const row = key === null ? undefined : this.findByFallbackRow(key);
    if (row === undefined || (!includeDeleted && row.is_valid === 0)) return null;
    return materializeApi3(row, TREATMENTS);
  }

  private assertEntryQueryWithinScanBudget(query: DocumentQuery, policy: MaterializationPolicy): void {
    if (!entryQueryNeedsScanGuard(query)) return;
    const probe = entryScanProbe(query, policy);
    const statement = `SELECT EXISTS(
         SELECT 1 FROM documents
         WHERE ${probe.sql}
         ORDER BY sort_time DESC, id ASC
         LIMIT 1 OFFSET ${MAX_UNINDEXED_ENTRY_CANDIDATES}
       ) AS present`;
    assertSqlQueryWithinLimits(statement, probe.bindings);
    const beyondBudget = this.sql.exec<{ present: number }>(statement, ...probe.bindings).one().present !== 0;
    if (beyondBudget) {
      throw new DocumentQueryError(
        "QUERY_SCAN_LIMIT",
        `Entries query exceeds the ${MAX_UNINDEXED_ENTRY_CANDIDATES}-row scan budget; add a narrower date filter`,
      );
    }
  }

  private entryQuerySource(filters: DocumentFilter[], policy: MaterializationPolicy): string {
    // An exact primary key already bounds the entire query. Legacy UUIDs
    // can match either id or identifier, so keep their ordinary predicate.
    if (filters.some(filter => filter.field === "_id" && filter.operator === "eq"
      && typeof filter.value === "string" && (policy === "api3" || filter.literalId || !UUID.test(filter.value)))) {
      return "documents";
    }
    const identity = filters.find(filter => filter.field === "identifier" && filter.operator === "eq"
      && typeof filter.value === "string");
    if (identity !== undefined && this.hasDocumentIdentifierIndex()) {
      // SQLite can prefer time order and scan thousands of entries for one
      // identifier. Bound this alternative for clients that reuse an identifier.
      const crowded = this.sql.exec(
        `SELECT 1 FROM documents INDEXED BY documents_collection_identifier
         WHERE collection = 'entries' AND identifier = ? LIMIT 1 OFFSET 16`,
        sqlValue(identity.value),
      ).toArray().length !== 0;
      if (!crowded) return "documents INDEXED BY documents_collection_identifier";
    }
    const byDateString = policy === "legacy" && filters.some(filter =>
      filter.field === "dateString" && typeof filter.value === "string"
      && (filter.operator === "eq" || filter.operator === "gt" || filter.operator === "gte"
        || filter.operator === "lt" || filter.operator === "lte"));
    return byDateString ? "documents INDEXED BY documents_entries_date_string_sort" : "documents";
  }

  private completeEntryWindowSource(query: HistoryQuery): SqlPredicate & { table: string } {
    // Prove the size of an indexed candidate range, before JSON predicates,
    // tombstones, sparse types or a custom sort can turn LIMIT into a full scan.
    const ranges = query.filters.filter(filter => ["eq", "gt", "gte", "lt", "lte"].includes(filter.operator));
    const field = ranges.some(filter => filter.field === "date") ? "date" : "dateString";
    const filters = ranges.filter(filter => filter.field === field);
    const index = field === "dateString" && filters.length > 0
      ? "documents_entries_date_string_sort" : "documents_collection_sort";
    const table = `documents INDEXED BY ${index}`;
    const predicate = entryScanProbe({ filters }, "legacy");
    const key = JSON.stringify([table, predicate.sql, predicate.bindings]);
    const changes = this.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    const previous = lastEntryWindowProof.get(this.sql);
    const cached = previous?.key === key && previous.changes === changes && Number.isSafeInteger(changes);
    const over = cached ? previous.over : this.sql.exec(
      `SELECT 1 FROM ${table} WHERE ${predicate.sql} LIMIT 1 OFFSET 5000`, ...predicate.bindings,
    ).toArray().length !== 0;
    if (!cached && key.length <= 4096) lastEntryWindowProof.set(this.sql, { key, changes, over });
    if (over) throw new DocumentQueryError("QUERY_SCAN_LIMIT",
      "This Entries date window exceeds the 5000-row search budget. Request a smaller date window or an explicit count.");
    return { table, ...predicate };
  }

  private queryTreatmentRows(
    query: DocumentQuery,
    policy: MaterializationPolicy,
    collection: Api3CollectionName = TREATMENTS,
    maxLimit = MAX_LIMIT,
    windowSource?: SqlPredicate & { table: string },
  ): DbDocumentV4[] {
    let source = windowSource?.table ?? (collection === ENTRIES ? this.entryQuerySource(query.filters ?? [], policy) : "documents");
    const identity = (query.filters ?? []).find(filter => filter.field === "_id"
      && filter.operator === "eq" && typeof filter.value === "string")
      ?? (query.filters ?? []).find(filter => filter.field === "identifier"
        && filter.operator === "eq" && typeof filter.value === "string");
    if (collection === TREATMENTS && identity?.field === "identifier" && this.hasDocumentIdentifierIndex()) {
      // Measured plans otherwise walk every time-ordered treatment to find a
      // single identifier. Duplicate identifiers still get the complete
      // original filter/order/page over their indexed candidate set.
      source = "documents INDEXED BY documents_collection_identifier";
    }
    // A literal Entries collection predicate lets SQLite prove partial-index
    // eligibility. Other collections retain the shared bound predicate.
    const clauses = collection === ENTRIES ? ["collection = 'entries'"] : ["collection = ?"];
    const bindings: SqlStorageValue[] = collection === ENTRIES ? [] : [collection];
    if (windowSource) {
      clauses.push(windowSource.sql);
      bindings.push(...windowSource.bindings);
    }
    if (collection === TREATMENTS && policy === "legacy") {
      // Canonical bodies are serialized JSON. Spell out the existing partial
      // index predicate so latest-N REST reads can walk created_at in order
      // instead of scanning and sorting the entire treatment collection.
      // Every canonical body is serialized JSON, so this is equivalent for
      // explicit sorts as well. Keep all generic scalar/array predicates and
      // the requested tie direction; never truncate before those filters.
      clauses.push("collection IN ('treatments', 'devicestatus')", "json_valid(body)", "collection = 'treatments'");
    }
    if (query.includeDeleted !== true) {
      if (policy === "api3") clauses.push("is_valid != 0");
      else if (collection === TREATMENTS || collection === ENTRIES || collection === DEVICESTATUS) clauses.push(LEGACY_VISIBLE_DOCUMENT_SQL);
    }
    // Keep the original predicate/binding contract independently. Only small
    // filter lists may add the balanced eight-slot alternative: a legal
    // near-depth query must not grow past SQLite's expression-tree limit.
    const shortArrays = collection === TREATMENTS && Array.isArray(query.filters) && query.filters.length <= 16
      && query.filters.some(filter => filter !== null && typeof filter === "object" && filter.field === "eventType"
        && filter.operator === "eq" && typeof filter.value === "string" && filter.value.length <= 512);
    const shortClauses = shortArrays ? [...clauses] : clauses;
    const shortBindings = shortArrays ? [...bindings] : bindings;
    for (const filter of query.filters ?? []) {
      appendFilter(
        clauses,
        bindings,
        filter,
        policy,
        collection,
        query.legacyUuidHandling !== false,
      );
      if (shortArrays) appendFilter(shortClauses, shortBindings, filter, policy, collection,
        query.legacyUuidHandling !== false, true);
    }

    let order = policy === "legacy"
      ? collection === ENTRIES
        ? "sort_time DESC, id ASC"
        : "json_extract(body, '$.created_at') DESC, id ASC"
      : "sort_time DESC, srv_modified DESC, id ASC";
    const sortBindings: SqlStorageValue[] = [];
    if (query.sort !== undefined) {
      const sorts = orderedSorts(query.sort);
      const orderParts: string[] = [];
      for (const sort of sorts) {
        const expression = fieldExpression(sort.field, policy, collection);
        orderParts.push(`${expression.sql} ${sort.direction === "asc" ? "ASC" : "DESC"}`);
        sortBindings.push(...expression.bindings);
      }
      if (!sorts.some((sort) => sort.field === "_id")) {
        const tieDirection = sorts[sorts.length - 1]?.direction === "desc" ? "DESC" : "ASC";
        orderParts.push(`id ${tieDirection}`);
      }
      order = orderParts.join(", ");
    }
    const limit = boundedLimit(query.limit, maxLimit);
    const skip = boundedSkip(query.skip);
    const originalSource = source;

    const predicates: SqlPredicate[] = [{ sql: clauses.join(" AND "), bindings }];
    const api3IndexedPredicate = collection === TREATMENTS && policy === "api3"
      ? { sql: `${clauses.join(" AND ")} AND collection IN ('treatments', 'devicestatus')
          AND json_valid(body) AND collection = 'treatments'`, bindings }
      : undefined;
    if (api3IndexedPredicate !== undefined && order.startsWith("json_extract(body, '$.created_at') ")) {
      // Match the existing raw-created_at partial index without replacing the
      // original predicate. Near SQL/binding limits retain the preceding path.
      predicates.unshift(api3IndexedPredicate);
    }
    const dateLower = collection === TREATMENTS && policy === "legacy"
      ? (query.filters ?? []).find(filter => filter.field === "created_at"
        && filter.operator === "gte" && typeof filter.value === "string"
        && CANONICAL_ISO_QUERY_DATE.test(filter.value))
      : undefined;
    if (dateLower !== undefined) {
      // Preserve the complete Mongo predicate, including array membership.
      // For a digit-leading ISO lower bound, any matching scalar also passes
      // this raw bound. An array's raw JSON starts with '[' (after digits in
      // BINARY order), so every array still passes this necessary superset.
      // This lets the date index skip old scalar history. Never infer an
      // upper bound or apply this reasoning to arbitrary text such as 'zzz'.
      predicates.unshift({ sql: `${clauses.join(" AND ")} AND json_extract(body, '$.created_at') >= ?`,
        bindings: [...bindings, sqlValue(dateLower.value)] });
    }
    const category = collection === TREATMENTS && identity === undefined
      && (policy === "api3" || order === "json_extract(body, '$.created_at') DESC, id ASC")
      ? (query.filters ?? []).find(filter => filter.field === "eventType"
        && filter.operator === "eq" && typeof filter.value === "string")
      : undefined;
    const originalChoices = predicates.map(predicate => ({
      statement: `SELECT * FROM ${originalSource} WHERE ${predicate.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      bindings: [...predicate.bindings, ...sortBindings, limit, skip],
    }));
    const originalSelected = originalChoices.find(choice => sqlQueryFitsLimits(choice.statement, choice.bindings))
      ?? originalChoices.at(-1)!;
    // An optimization may shorten JSON expressions or add joins. Preserve the
    // original query limit/rejection contract and retain its legal SQL as the
    // fallback when an optional expanded statement exceeds platform limits.
    assertSqlQueryWithinLimits(originalSelected.statement, originalSelected.bindings);
    const readOriginals = new WeakMap<SqlPredicate, SqlPredicate>();
    const shorten = (predicate: SqlPredicate): SqlPredicate => {
      const read = {
        sql: predicate.sql.replace(clauses.join(" AND "), shortClauses.join(" AND ")),
        bindings: [...shortBindings, ...predicate.bindings.slice(bindings.length)],
      };
      readOriginals.set(read, predicate);
      return read;
    };
    let readPredicates = shortArrays
      ? predicates.flatMap(predicate => [shorten(predicate), predicate]) : predicates;
    const readSelected = shortArrays ? readPredicates.map(predicate => ({
      statement: `SELECT * FROM ${originalSource} WHERE ${predicate.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      bindings: [...predicate.bindings, ...sortBindings, limit, skip],
    })).find(choice => sqlQueryFitsLimits(choice.statement, choice.bindings)) ?? originalSelected : originalSelected;
    const membershipCategory = collection === TREATMENTS && identity === undefined
      ? (query.filters ?? []).find(filter => filter.field === "eventType"
        && filter.operator === "eq" && typeof filter.value === "string") : undefined;
    const membershipView = membershipCategory !== undefined && this.treatmentReadCache !== undefined
      ? new TreatmentMembershipReadView(this.sql, this.treatmentReadCache) : undefined;
    // A leading bound JSON sort cannot use a native expression index: SQLite
    // must evaluate/order all matches before LIMIT. Keep the complete original
    // WHERE and ORDER (including ties), varying only fields/limit/skip. Indexed
    // prefix sorts retain their lazy error and read boundaries.
    const canBuildOrderView = collection === TREATMENTS && identity === undefined
      && query.sort !== undefined && sortBindings.length > 0
      && fieldExpression(orderedSorts(query.sort)[0]!.field, policy, collection).bindings.length > 0;
    // Native/indexed reads may reuse an already successful complete first
    // page too. They never start the optional unindexed-order probe/build.
    const orderView = collection === TREATMENTS && identity === undefined && this.treatmentReadCache !== undefined
      ? new TreatmentOrderReadView(this.sql, this.treatmentReadCache) : undefined;
    const orderViewKey = orderView?.key(originalSelected.statement, originalSelected.bindings);
    if (orderView !== undefined && orderViewKey !== undefined) {
      // Reuse a complete native result observed on a preceding first page
      // before an unrelated pending membership scan can add prewarm work.
      // Pending orders do no SQL here; a complete member view still wins
      // before any optional order probe/build below.
      const ready = orderView.read<DbDocumentV4>(orderViewKey,
        originalSelected.statement, originalSelected.bindings, limit, skip, undefined, false);
      if (ready !== undefined) return ready;
    }
    if (membershipView !== undefined) {
      const ids = membershipView.candidates(membershipCategory!.value as string);
      if (ids !== undefined) {
        if (ids.length === 0) return [];
        // LIMIT -1 prevents SQLite from flattening the PK candidate subquery
        // back into a collection/date scan. Every original residual and the
        // native sort/page remain outside this complete necessary superset.
        const statement = originalSelected.statement.replace(
          `FROM ${originalSource} WHERE`,
          `FROM (SELECT * FROM documents WHERE collection = 'treatments'
            AND id IN (SELECT value FROM json_each(?)) LIMIT -1) WHERE`,
        );
        const values = [JSON.stringify(ids), ...originalSelected.bindings];
        if (sqlQueryFitsLimits(statement, values)) return this.sql.exec<DbDocumentV4>(statement, ...values).toArray();
      }
      // Legacy already excludes malformed bodies with json_valid. An API3
      // range/OR bound can change the native plan and encounter a malformed
      // unknown suffix before a preceding LIMIT match, so keep its old path.
      const prefix = policy === "legacy" && (query.filters?.length ?? 0) <= 16
        ? membershipView.partialPrefix(membershipCategory!.value as string) : undefined;
      if (prefix !== undefined) {
        // Keep the entire unknown suffix and all old/new mutation candidates.
        // Only the validated prefix's non-members are omitted; the original
        // residual, SQLite order and page still decide the result.
        const barrier = prefix.ids.length === 0 ? "id > ?"
          : "(id > ? OR id IN (SELECT value FROM json_each(?)))";
        const extra: SqlStorageValue[] = prefix.ids.length === 0 ? [prefix.after]
          : [prefix.after, JSON.stringify(prefix.ids)];
        const guarded = new WeakMap<SqlPredicate, SqlPredicate>();
        const addPrefix = (predicate: SqlPredicate): SqlPredicate => {
          const cached = guarded.get(predicate);
          if (cached !== undefined) return cached;
          const read = { sql: `${barrier} AND ${predicate.sql}`, bindings: [...extra, ...predicate.bindings] };
          guarded.set(predicate, read);
          const original = readOriginals.get(predicate);
          if (original !== undefined) readOriginals.set(read, addPrefix(original));
          return read;
        };
        const narrowed = readPredicates.map(addPrefix).filter(predicate => sqlQueryFitsLimits(
          `SELECT * FROM ${originalSource} WHERE ${predicate.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
          [...predicate.bindings, ...sortBindings, limit, skip],
        ));
        // Optional bounds must not reject original legal near-limit queries.
        readPredicates = [...narrowed, ...readPredicates];
      }
    }
    if (canBuildOrderView && orderView !== undefined && orderViewKey !== undefined) {
      let boundedSource: TreatmentOrderReadSource | undefined;
      if (dateLower !== undefined) {
        const indexedSource = "documents INDEXED BY documents_collection_created_at";
        const raw = "collection = 'treatments' AND collection IN ('treatments', 'devicestatus') AND json_valid(body) AND json_extract(body, '$.created_at') >= ?";
        // Probe and build share a forced existing index and the same proven
        // necessary bound. Merely counting few matches would still permit an
        // unindexed builder to walk the tenant's entire older history.
        boundedSource = {
          probeStatement: `SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${indexedSource} WHERE ${raw} LIMIT 5001)`,
          probeBindings: [sqlValue(dateLower.value)],
          buildStatement: readSelected.statement.replace(`FROM ${originalSource} WHERE`, `FROM ${indexedSource} WHERE`)
            .replace(" ORDER BY ", " AND json_extract(body, '$.created_at') >= ? ORDER BY "),
          buildBindings: [...readSelected.bindings.slice(0, -sortBindings.length - 2),
            sqlValue(dateLower.value), ...sortBindings, limit, skip],
        };
      }
      const rows = orderView.read<DbDocumentV4>(orderViewKey,
        readSelected.statement, readSelected.bindings, limit, skip, boundedSource);
      if (rows !== undefined) return rows;
    }
    const executeRead = (statement: string, values: SqlStorageValue[], precedingReads = 0): DbDocumentV4[] => {
      const generation = this.treatmentReadCache?.generation;
      const cursor = this.sql.exec<DbDocumentV4>(statement, ...values);
      const rows = cursor.toArray();
      const reads = cursor.rowsRead + precedingReads;
      membershipView?.noteExpensiveRead(reads);
      if (orderViewKey !== undefined && orderView !== undefined) {
        // All selected sources retain the full original WHERE/native ORDER.
        // A short first page proves complete output; reuse that successful
        // scan rather than probing/building the same native order next time.
        if (reads > 512 && generation !== undefined) {
          orderView.observeCompleteRead(orderViewKey, rows, limit, skip, generation);
        }
        if (canBuildOrderView) orderView.noteExpensiveRead(orderViewKey, reads);
      }
      return rows;
    };
    // Optional source/index planning is needed only after in-memory views miss.
    const sideReady = collection === TREATMENTS && treatmentReadSideState(this.sql)?.complete === true;
    let selectedColumns = "*";
    let sourceOrder = order;
    let nativeApi3Order = false;
    if (collection === TREATMENTS && policy === "api3" && identity === undefined
      && order === "sort_time DESC, srv_modified DESC, id ASC"
      && hasTreatmentsApi3OrderReadIndex(this.sql)) {
      source = `documents INDEXED BY ${TREATMENTS_API3_ORDER_READ_INDEX}`;
      nativeApi3Order = true;
    } else if (sideReady && identity === undefined) {
      if (policy === "api3" && order === "sort_time DESC, srv_modified DESC, id ASC") {
        source = treatmentSideSource(TREATMENT_SIDE_API3);
        sourceOrder = "read_sort_time DESC, read_srv_modified DESC, read_document_id ASC";
        selectedColumns = "documents.*";
      } else if (policy === "legacy" && order === "json_extract(body, '$.created_at') DESC, id ASC") {
        source = treatmentSideSource(TREATMENT_SIDE_DATE);
        sourceOrder = treatmentSideDateSql(order).replace(/\bid\b/g, "read_document_id");
        selectedColumns = "documents.*";
      }
    }

    if (collection === TREATMENTS && policy === "legacy" && identity === undefined
      && order === "json_extract(body, '$.created_at') DESC, id ASC"
      && limit === 1 && skip === 0 && !sideReady && !this.hasTreatmentCategoryReadIndex()) {
      // The old date index has id DESC ties. Seek the first matching date key,
      // then reverse only that exact key to get the original id ASC winner.
      // Both phases retain every original predicate; NULL is matched with IS.
      for (const predicate of readPredicates) {
        const originalStatement = `SELECT * FROM ${source} WHERE ${predicate.sql} ORDER BY ${order} LIMIT ? OFFSET ?`;
        if (!sqlQueryFitsLimits(originalStatement, [...predicate.bindings, ...sortBindings, limit, skip])) continue;
        const oldSource = "documents INDEXED BY documents_collection_created_at";
        const firstStatement = `SELECT json_extract(body, '$.created_at') AS __date_key
          FROM ${oldSource} WHERE ${predicate.sql}
          ORDER BY json_extract(body, '$.created_at') DESC LIMIT 1`;
        const selectedStatement = `SELECT * FROM ${oldSource} WHERE ${predicate.sql}
          AND json_extract(body, '$.created_at') IS ? ORDER BY id ASC LIMIT 1`;
        if (!sqlQueryFitsLimits(firstStatement, predicate.bindings)
          || !sqlQueryFitsLimits(selectedStatement, [...predicate.bindings, null])) continue;
        const generation = this.treatmentReadCache?.generation;
        const firstCursor = this.sql.exec<{ __date_key: SqlStorageValue }>(firstStatement, ...predicate.bindings);
        const first = firstCursor.toArray()[0];
        if (first === undefined) {
          membershipView?.noteExpensiveRead(firstCursor.rowsRead);
          if (firstCursor.rowsRead > 512 && generation !== undefined && orderViewKey !== undefined) {
            orderView?.observeCompleteRead(orderViewKey, [], limit, skip, generation);
          }
          return [];
        }
        if (typeof first.__date_key === "number" && !Number.isFinite(first.__date_key)) break;
        return executeRead(selectedStatement, [...predicate.bindings, first.__date_key], firstCursor.rowsRead);
      }
    }
    if (category !== undefined && Number.isSafeInteger(limit + skip) && (sideReady || this.hasTreatmentCategoryReadIndex())) {
      // Legacy date order can merge both ordered branches. API3 retains its
      // original time/custom order over the complete filtered candidates.
      const categorySource = sideReady ? treatmentSideSource(TREATMENT_SIDE_CATEGORY)
        : "documents INDEXED BY documents_treatments_event_type_created_at";
      const eventKind = sideReady ? "read_event_type" : "json_type(body, '$.eventType')";
      const eventKey = sideReady ? "read_event_value" : TREATMENT_EVENT_TYPE_INDEX_VALUE_SQL;
      const createdKey = sideReady ? "read_date_key" : "json_extract(body, '$.created_at')";
      const categoryColumns = sideReady ? "documents.*" : "*";
      const categoryPredicates = policy === "api3"
        ? shortArrays ? [shorten(api3IndexedPredicate!), api3IndexedPredicate!] : [api3IndexedPredicate!]
        : readPredicates;
      for (const predicate of categoryPredicates) {
        // The scalar bucket cannot visit an array. Keep its complete original
        // predicate instead of binding/evaluating an unused eight-slot branch.
        const scalarPredicate = readOriginals.get(predicate) ?? predicate;
        const statement = policy === "api3" ? `SELECT * FROM (
        SELECT ${categoryColumns} FROM ${categorySource} WHERE ${sideReady ? treatmentSideDateSql(scalarPredicate.sql) : scalarPredicate.sql}
          AND ${eventKind} = 'text'
          AND ${eventKey} = ?
        UNION ALL
        SELECT ${categoryColumns} FROM ${categorySource} WHERE ${sideReady ? treatmentSideDateSql(predicate.sql) : predicate.sql}
          AND ${eventKind} = 'array'
          AND ${eventKey} IS NULL
        ) ORDER BY ${order} LIMIT ? OFFSET ?`
          : `SELECT ${categoryColumns}, ${createdKey} AS __treatment_order${sideReady ? ", read_document_id AS __treatment_id" : ""}
        FROM ${categorySource} WHERE ${sideReady ? treatmentSideDateSql(scalarPredicate.sql) : scalarPredicate.sql}
          AND ${eventKind} = 'text'
          AND ${eventKey} = ?
        UNION ALL
        SELECT ${categoryColumns}, ${createdKey} AS __treatment_order${sideReady ? ", read_document_id AS __treatment_id" : ""}
        FROM ${categorySource} WHERE ${sideReady ? treatmentSideDateSql(predicate.sql) : predicate.sql}
          AND ${eventKind} = 'array'
          AND ${eventKey} IS NULL
        ORDER BY __treatment_order DESC, ${sideReady ? "__treatment_id" : "id"} ASC LIMIT ? OFFSET ?`;
        const categoryBindings: SqlStorageValue[] = [
          ...scalarPredicate.bindings, sqlValue(category.value), ...predicate.bindings,
          ...(policy === "api3" ? sortBindings : []), limit, skip,
        ];
        // Try the original predicate too: a derived bound or repeated branch
        // must never reject a previously valid near-limit query.
        if (sqlQueryFitsLimits(statement, categoryBindings)) {
          if (policy === "api3") {
            // Sorting thousands of common-category rows would regress a fast
            // time-index LIMIT read. Admit only a small, complete candidate
            // set; each covered bucket probe stops at the shared 17th key.
            const cap = 16;
            const countBucket = (where: string, values: SqlStorageValue[], remaining: number): number =>
              this.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM (
                SELECT 1 FROM ${sideReady ? `treatment_read_side_keys INDEXED BY ${TREATMENT_SIDE_CATEGORY}` : categorySource}
                WHERE ${sideReady ? "1" : "collection = 'treatments' AND json_valid(body)"} AND ${where}
                LIMIT ?
              )`, ...values, remaining).one().count;
            const scalarCount = countBucket(`${eventKind} = 'text'
              AND ${eventKey} = ?`, [sqlValue(category.value)], cap + 1);
            if (scalarCount > cap) break;
            const arrayCount = countBucket(`${eventKind} = 'array'
              AND ${eventKey} IS NULL`, [], cap + 1 - scalarCount);
            if (scalarCount + arrayCount > cap) break;
          }
          return executeRead(statement, categoryBindings);
        }
      }
    }
    // Arbitrary JSON fields, compound fallback sorts, and regex/negative
    // predicates have no general SQLite index. Probe the indexed date/id
    // candidate set and fail closed before executing when it exceeds the
    // explicit Free-plan budget. Never truncate then filter: that would return
    // a plausible but incorrect empty/page result.
    if (collection === ENTRIES && !windowSource) this.assertEntryQueryWithinScanBudget(query, policy);
    const choices = readPredicates.map(predicate => ({
      statement: `SELECT ${selectedColumns} FROM ${source}
        WHERE ${selectedColumns === "documents.*" ? treatmentSideDateSql(predicate.sql) : predicate.sql}${nativeApi3Order ? " AND collection = 'treatments'" : ""}
        ORDER BY ${sourceOrder} LIMIT ? OFFSET ?`,
      bindings: [...predicate.bindings, ...sortBindings, limit, skip],
    }));
    const selectedIndex = choices.findIndex(choice => sqlQueryFitsLimits(choice.statement, choice.bindings));
    const selected = choices[selectedIndex] ?? originalSelected;
    assertSqlQueryWithinLimits(selected.statement, selected.bindings);
    if (collection === DEVICESTATUS && policy === "api3" && selectedIndex >= 0
      && this.api3DeviceStatusReadCache !== undefined) {
      const predicate = readPredicates[selectedIndex]!;
      return this.api3DeviceStatusReadCache.read(query, {
        where: predicate.sql, bindings: predicate.bindings,
        order: sourceOrder, orderBindings: sortBindings, limit, skip,
      }, () => executeRead(selected.statement, selected.bindings), () => this.sql);
    }
    return executeRead(selected.statement, selected.bindings);
  }

  queryTreatments(query: DocumentQuery = {}): JsonDocument[] {
    return this.queryTreatmentRows(query, "api3")
      .map((row) => materializeApi3(row, TREATMENTS))
      .map((document) => project(document, query.fields));
  }

  queryDocumentsForApi3(
    collection: Api3CollectionName,
    query: DocumentQuery = {},
  ): JsonDocument[] {
    return this.queryTreatmentRows(query, "api3", collection)
      .map((row) => materializeApi3(row, collection))
      .map((document) => project(document, query.fields));
  }

  queryLegacyDocuments(
    collection: Api3CollectionName,
    query: DocumentQuery = {},
  ): JsonDocument[] {
    return this.queryTreatmentRows(query, "legacy", collection)
      .map((row) => materializeLegacy(row, collection))
      .map((document) => project(document, query.fields));
  }

  queryLegacyTreatments(query: DocumentQuery = {}): JsonDocument[] {
    return this.queryLegacyDocuments(TREATMENTS, query);
  }

  private upsertLegacyEntry(entry: ValidatedEntry): DocumentMutationResult {
    const incoming = parseBody(entry.documentJson);
    let shadow = this.findEntryShadowByDedupeKey(entry.dedupeKey);
    let existing: DbDocumentV4 | undefined;
    if (shadow !== undefined) {
      const candidate = this.findByIdRow(shadow.id, ENTRIES);
      if (candidate !== undefined) {
        const candidateDocument = parseBody(candidate.body);
        if (
          candidateDocument.sysTime === entry.sysTime
          && candidateDocument.type === entry.type
        ) {
          // The ordinary replay path is two indexed lookups: shadow's UNIQUE
          // dedupe key followed by documents' (collection,id) primary key.
          existing = candidate;
        } else {
          this.sql.exec("DELETE FROM entries WHERE id = ?", shadow.id);
          shadow = undefined;
        }
      }
    }
    existing ??= this.findLegacyEntryBySysTimeType(entry.sysTime, entry.type);
    if (shadow !== undefined && existing?.id !== shadow.id) {
      const shadowCanonical = this.findByIdRow(shadow.id, ENTRIES);
      if (existing !== undefined || shadowCanonical !== undefined) {
        // The canonical Mongo-equivalent sysTime+type lookup wins. This can
        // repair a shadow left stale by an older deployment after API3
        // changed type, without forcing a duplicate primary-key insert.
        this.sql.exec("DELETE FROM entries WHERE id = ?", shadow.id);
        shadow = undefined;
      }
    }
    if (
      existing !== undefined
      && entry.requestedId !== null
      && entry.requestedId !== existing.id
    ) {
      // Mongo rejects changing _id in the $set portion of an upsert. The
      // current item rolls back atomically; earlier ordered-batch items have
      // already committed and the remaining suffix is never attempted.
      throw new Error("MongoServerError: immutable field _id was altered");
    }
    if (
      existing === undefined
      && entry.requestedId !== null
      && this.findByIdRow(entry.requestedId, ENTRIES) !== undefined
    ) {
      throw new Error("E11000 duplicate key error collection: entries index: _id_");
    }
    delete incoming._id;
    const original = existing === undefined ? {} : parseBody(existing.body);
    delete original._id;
    const document = { ...original, ...incoming };
    const id = existing?.id ?? shadow?.id ?? entry.requestedId ?? randomObjectId();
    const mutation = this.writeSnapshot(
      id,
      document,
      existing,
      existing === undefined ? "create" : "replace",
      "legacy",
      undefined,
      ENTRIES,
    );
    this.writeLegacyEntryShadow(id, entry.dedupeKey, mutation.document, shadow);
    return mutation;
  }

  upsertLegacyEntries(entries: ValidatedEntry[]): DocumentMutationResult[] {
    const mutations: DocumentMutationResult[] = [];
    for (const entry of entries) {
      // Mongo bulkWrite({ ordered: true }) commits every successful operation
      // before the first failure and never executes the remaining suffix. A
      // transaction per item is the matching SQLite DO boundary; wrapping the
      // whole array in one transaction would incorrectly erase that prefix.
      mutations.push(this.storage.transactionSync(() => this.upsertLegacyEntry(entry)));
    }
    return mutations;
  }

  queryLegacyEntries(query: HistoryQuery, completeWindow = false): JsonDocument[] {
    const filters: DocumentFilter[] = query.filters.map((filter) => ({ ...filter }));
    if (query.type !== null && query.type !== undefined) {
      filters.push({ field: "type", operator: "eq", value: query.type });
    }
    // The HTTP adapter applies ENTRIES_MAX_COUNT before constructing this
    // query. Do not reapply the generic collection cap to a validated export;
    // the independent unindexed scan budget still applies below this boundary.
    return this.queryTreatmentRows({
      filters,
      sort: query.sort.map((sort) => ({ ...sort })),
      limit: query.count,
      includeDeleted: filters.some(filter => filter.field === "isValid"),
    }, "legacy", ENTRIES, Number.MAX_SAFE_INTEGER, completeWindow ? this.completeEntryWindowSource(query) : undefined)
      .map((row) => materializeLegacy(row, ENTRIES));
  }

  countLegacyDocuments(
    query: HistoryQuery,
    collection: Api3CollectionName = ENTRIES,
  ): number {
    const filters: DocumentFilter[] = query.filters.map((filter) => ({ ...filter }));
    if (query.type !== null && query.type !== undefined) {
      filters.push({ field: "type", operator: "eq", value: query.type });
    }
    const countQuery: DocumentQuery = { filters };
    if (collection === ENTRIES) this.assertEntryQueryWithinScanBudget(countQuery, "legacy");

    const source = collection === ENTRIES ? this.entryQuerySource(filters, "legacy") : "documents";
    const clauses = collection === ENTRIES ? ["collection = 'entries'"] : ["collection = ?"];
    const bindings: SqlStorageValue[] = collection === ENTRIES ? [] : [collection];
    if (!filters.some(filter => filter.field === "isValid")) clauses.push(LEGACY_VISIBLE_DOCUMENT_SQL);
    for (const filter of filters) {
      appendFilter(clauses, bindings, filter, "legacy", collection);
    }
    const statement = `SELECT COUNT(*) AS count FROM ${source}
       WHERE ${clauses.join(" AND ")}`;
    assertSqlQueryWithinLimits(statement, bindings);
    return this.sql.exec<CountRow>(statement, ...bindings).one().count;
  }

  queryLegacySgvBucket(count: number): JsonDocument[] {
    const documents: JsonDocument[] = [];
    for (const row of this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = 'entries' AND ${LEGACY_VISIBLE_DOCUMENT_SQL}
         AND sort_time >= ?
         AND ${realtimeNumericMeasurementSql("$.sgv")}
         AND NOT ${realtimeJsonTruthySql("$.mbg")}
       ORDER BY sort_time DESC, id ASC
       LIMIT 1000`,
      Date.now() - 2 * 24 * 60 * 60 * 1_000,
    )) {
      const document = materializeLegacy(row, ENTRIES);
      // Locked dataloader classifies mbg first, then applies Number() to a
      // truthy sgv. Keep the properties/clock bucket aligned with realtime.
      if (document.mbg || !document.sgv) continue;
      const sgv = Number(document.sgv);
      if (!Number.isFinite(sgv)) continue;
      documents.push({ ...document, sgv, type: "sgv" });
      if (documents.length >= count) break;
    }
    return documents;
  }

  findLegacyEntryById(id: string): JsonDocument | null {
    const normalized = OBJECT_ID.test(id) ? id.toLowerCase() : id;
    const find = (key: string) => this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents WHERE collection='entries' AND id=? AND ${LEGACY_VISIBLE_DOCUMENT_SQL} LIMIT 1`, key,
    ).toArray()[0];
    // Prior to normalization a string key could retain the uploader's original case.
    const row = find(normalized) ?? (id === normalized ? undefined : find(id));
    return row === undefined ? null : materializeLegacy(row, ENTRIES);
  }

  currentLegacyEntries(): JsonDocument[] {
    return this.queryLegacyEntries({
      count: 1,
      filters: [{
        field: "date",
        operator: "gte",
        value: Date.now() - LEGACY_ENTRY_DEFAULT_WINDOW_MS,
      }],
      sort: [{ field: "date", direction: "desc" }],
      type: null,
    });
  }

  deleteLegacyEntries(
    ids: string[],
    lte: number | null,
    gte: number | null,
    type: string | null = null,
    dateString: string | null = null,
    date: number | null = null,
    dateStringLte: string | null = null,
    dateStringGte: string | null = null,
  ): number {
    return this.storage.transactionSync(() => {
      if (
        ids.length === 0
        && lte === null
        && gte === null
        && dateString === null
        && date === null
        && dateStringLte === null
        && dateStringGte === null
      ) return 0;
      const clauses = ["collection = 'entries'"];
      const bindings: SqlStorageValue[] = [];
      if (ids.length > 0) {
        clauses.push(`id IN (${ids.map(() => "?").join(", ")})`);
        bindings.push(...ids);
      } else {
        if (lte !== null) {
          clauses.push("sort_time <= ?");
          bindings.push(lte);
        }
        if (gte !== null) {
          clauses.push("sort_time >= ?");
          bindings.push(gte);
        }
        if (dateString !== null) {
          clauses.push("json_extract(body, '$.dateString') = ?");
          bindings.push(dateString);
        }
        if (date !== null) {
          clauses.push("sort_time = ?");
          bindings.push(date);
        }
        if (dateStringLte !== null) {
          clauses.push("json_extract(body, '$.dateString') <= ?");
          bindings.push(dateStringLte);
        }
        if (dateStringGte !== null) {
          clauses.push("json_extract(body, '$.dateString') >= ?");
          bindings.push(dateStringGte);
        }
      }
      if (type !== null) {
        clauses.push("json_extract(body, '$.type') = ?");
        bindings.push(type);
      }
      const rows = this.sql.exec<{ id: string; identifier: string | null }>(
        `SELECT id, identifier FROM documents WHERE ${clauses.join(" AND ")} LIMIT ?`,
        ...bindings,
        MAX_SYNCHRONOUS_ENTRY_DELETES + 1,
      ).toArray();
      if (rows.length > MAX_SYNCHRONOUS_ENTRY_DELETES) return -1;
      let changeRows = 0;
      for (const row of rows) {
        const remaining = MAX_SYNCHRONOUS_ENTRY_DELETES - changeRows + 1;
        changeRows += this.sql.exec<{ change_id: number }>(
          `SELECT change_id FROM document_changes
           WHERE collection = 'entries' AND id = ? LIMIT ?`,
          row.id,
          remaining,
        ).toArray().length;
        if (changeRows > MAX_SYNCHRONOUS_ENTRY_DELETES) return -1;
      }
      for (const row of rows) {
        this.sql.exec(
          "DELETE FROM document_changes WHERE collection = 'entries' AND id = ?",
          row.id,
        );
        this.sql.exec(
          "DELETE FROM documents WHERE collection = 'entries' AND id = ?",
          row.id,
        );
        this.sql.exec("DELETE FROM entries WHERE id = ?", row.id);
        this.onApi3RealtimeMutation?.({
          type: "delete",
          collection: ENTRIES,
          identifier: row.identifier || row.id,
          recordRootUpdate: false,
        });
      }
      if (rows.length > 0) this.onDataMutation?.(ENTRIES);
      return rows.length;
    });
  }

  private websocketFirstByFields(
    collection: WebsocketRootCollectionName,
    fields: Array<[
      "NSCLIENT_ID" | "created_at" | "eventType" | "startDate",
      JsonValue | undefined,
    ]>,
  ): DbDocumentV4 | undefined {
    const bindings: SqlStorageValue[] = [collection];
    const clauses: string[] = collection === PROFILE ? [] : [LEGACY_VISIBLE_DOCUMENT_SQL];
    for (const [field, value] of fields) {
      const scalar = websocketSqlScalar(value);
      if (scalar === undefined) return undefined;
      clauses.push(`json_extract(body, '$.${field}') IS ?`);
      bindings.push(scalar);
    }
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = ? AND ${clauses.join(" AND ")}
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      ...bindings,
    ).toArray()[0];
  }

  private websocketSimilarTreatment(document: JsonDocument): DbDocumentV4 | undefined {
    const createdAt = new Date(document.created_at as string | number).getTime();
    if (!Number.isFinite(createdAt)) return undefined;
    const lower = new Date(createdAt - 2_000).toISOString();
    const upper = new Date(createdAt + 2_000).toISOString();
    const selected: Array<[
      | "insulin"
      | "carbs"
      | "percent"
      | "absolute"
      | "duration"
      | "NSCLIENT_ID"
      | "eventType",
      JsonValue | undefined,
    ]> = [];
    for (const field of ["insulin", "carbs", "percent", "absolute", "duration"] as const) {
      if (document[field]) selected.push([field, document[field]]);
    }
    if (document.NSCLIENT_ID) selected.push(["NSCLIENT_ID", document.NSCLIENT_ID]);
    selected.push(["eventType", document.eventType]);

    const identity = treatmentFallbackFields(document, false);
    const bindings: SqlStorageValue[] = [TREATMENTS, lower, upper, ...identity.bindings];
    const clauses = [
      "collection IN ('treatments', 'devicestatus')", "json_valid(body)", LEGACY_VISIBLE_DOCUMENT_SQL,
      "json_type(body, '$.created_at') = 'text'",
      "json_extract(body, '$.created_at') >= ?",
      "json_extract(body, '$.created_at') <= ?",
      identity.sql,
    ];
    for (const [field, value] of selected) {
      const scalar = websocketSqlScalar(value);
      if (scalar === undefined) return undefined;
      clauses.push(`json_extract(body, '$.${field}') IS ?`);
      bindings.push(scalar);
    }
    return this.sql.exec<DbDocumentV4>(
      `SELECT * FROM documents
       WHERE collection = ? AND ${clauses.join(" AND ")}
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      ...bindings,
    ).toArray()[0];
  }

  /** Raw main-namespace dbAdd semantics from locked websocket.js. */
  addWebsocketRootDocument(
    collection: WebsocketRootCollectionName,
    input: JsonDocument,
    receivedAt: number,
    readAllowed = false,
  ): WebsocketRootAddResult {
    return this.storage.transactionSync(() => {
      const document = sanitizeStoredDocument(input);
      if (!hasOwn(document, "created_at")) {
        document.created_at = new Date(receivedAt).toISOString();
      }
      if (collection === TREATMENTS && !hasOwn(document, "eventType")) {
        document.eventType = "<none>";
      }

      if (collection === TREATMENTS) {
        const key = fallbackKey(document);
        const fields = treatmentFallbackFields(document, false);
        // A normal NSClient retry has the same timestamp and type. Seek that
        // bucket before looking for the same client identity at any time.
        let exact = key === null ? undefined : this.sql.exec<DbDocumentV4>(
          `SELECT * FROM documents WHERE collection = ? AND fallback_key = ? AND ${LEGACY_VISIBLE_DOCUMENT_SQL}
           AND json_extract(body, '$.created_at') IS ? AND ${fields.sql}
           ORDER BY created_at ASC, id ASC LIMIT 1`,
          TREATMENTS, key, websocketSqlScalar(document.created_at) ?? null, ...fields.bindings,
        ).toArray()[0];
        if (exact === undefined && document.NSCLIENT_ID) {
          exact = this.websocketFirstByFields(TREATMENTS, [["NSCLIENT_ID", document.NSCLIENT_ID]]);
        }
        if (exact !== undefined) {
          return { documents: [readAllowed ? materializeLegacy(exact) : { ...document, _id: exact.id }], changed: false };
        }
        const similar = document.NSCLIENT_ID ? undefined : this.websocketSimilarTreatment(document);
        if (similar !== undefined) {
          const updated = materializeLegacy(similar);
          updated.created_at = document.created_at!;
          const mutation = this.writeSnapshot(
            similar.id,
            updated,
            similar,
            "patch",
            "legacy",
            undefined,
            TREATMENTS,
          );
          return { documents: [readAllowed ? mutation.document : { ...document, _id: similar.id }], changed: true };
        }
      } else if (collection === DEVICESTATUS) {
        const exact = document.NSCLIENT_ID
          ? this.websocketFirstByFields(DEVICESTATUS, [["NSCLIENT_ID", document.NSCLIENT_ID]])
          : this.websocketFirstByFields(DEVICESTATUS, [["created_at", document.created_at]]);
        if (exact !== undefined) {
          return { documents: [readAllowed ? materializeLegacy(exact) : { ...document, _id: exact.id }], changed: false };
        }
      } else if (collection === PROFILE) {
        const existing = document.NSCLIENT_ID
          ? this.websocketFirstByFields(PROFILE, [["NSCLIENT_ID", document.NSCLIENT_ID]])
          : document.startDate
            ? this.websocketFirstByFields(PROFILE, [["startDate", document.startDate]])
            : undefined;
        if (existing !== undefined) {
          document._id = existing.id;
          const mutation = this.writeSnapshot(
            existing.id,
            document,
            existing,
            "replace",
            "legacy",
            undefined,
            PROFILE,
          );
          return { documents: [mutation.document], changed: true };
        }
      }

      const id = websocketStorageId(document._id) ?? randomObjectId();
      document._id = id;
      const mutation = this.writeSnapshot(
        id,
        document,
        undefined,
        "create",
        "legacy",
        undefined,
        collection,
      );
      return { documents: [mutation.document], changed: true };
    });
  }

  updateWebsocketRootDocument(
    collection: WebsocketRootCollectionName,
    id: string,
    fields: JsonDocument,
  ): boolean {
    return this.storage.transactionSync(() => {
      const storageId = websocketStorageId(id);
      if (storageId === null) return false;
      const existing = this.findByIdRow(storageId, collection);
      if (existing === undefined) return false;
      const updated = websocketSetFields(materializeLegacy(existing), sanitizeStoredDocument(fields));
      this.writeSnapshot(
        existing.id,
        updated,
        existing,
        "patch",
        "legacy",
        undefined,
        collection,
      );
      if (collection === ENTRIES) this.sql.exec("DELETE FROM entries WHERE id = ?", existing.id);
      return true;
    });
  }

  unsetWebsocketRootDocument(
    collection: WebsocketRootCollectionName,
    id: string,
    fields: JsonDocument,
  ): boolean {
    return this.storage.transactionSync(() => {
      const storageId = websocketStorageId(id);
      if (storageId === null) return false;
      const existing = this.findByIdRow(storageId, collection);
      if (existing === undefined) return false;
      const updated = websocketUnsetFields(materializeLegacy(existing), fields);
      this.writeSnapshot(
        existing.id,
        updated,
        existing,
        "patch",
        "legacy",
        undefined,
        collection,
      );
      if (collection === ENTRIES) this.sql.exec("DELETE FROM entries WHERE id = ?", existing.id);
      return true;
    });
  }

  deleteWebsocketRootDocument(collection: WebsocketRootCollectionName, id: string): boolean {
    const storageId = websocketStorageId(id);
    return storageId === null ? false : this.deleteDocumentById(collection, storageId);
  }

  private upsertPreparedLegacyTreatment(
    document: JsonDocument,
    uuidHandling = true,
  ): DocumentMutationResult {
    const existing = this.findTreatmentUpsertCandidate(document, uuidHandling);
    if (requestedIdentifier(document) !== null) delete document._id;
    const id = existing?.id ?? requestedId(document) ?? randomObjectId();
    return this.writeSnapshot(
      id,
      document,
      existing,
      existing === undefined ? "create" : "replace",
      "legacy",
    );
  }

  /** Locked treatments.save(): normalize and upsert one document, without POST fan-out. */
  upsertTreatment(input: JsonDocument, uuidHandling = true): DocumentMutationResult {
    return this.storage.transactionSync(() => {
      const prepared = prepareLegacyTreatment(normalizeTreatmentIdentity(input, uuidHandling));
      return this.upsertPreparedLegacyTreatment(prepared.document, uuidHandling);
    });
  }

  /**
   * Locked treatments.create()/upsert() including the preBolus carb record.
   * Cloudflare tightens the two writes into one synchronous SQLite transaction
   * so a failed shifted timestamp cannot leave a half-created meal treatment.
   */
  createLegacyTreatmentBundle(
    input: JsonDocument,
    uuidHandling = true,
  ): DocumentMutationResult[] {
    return this.storage.transactionSync(() => {
      const prepared = prepareLegacyTreatment(normalizeTreatmentIdentity(input, uuidHandling));
      const primary = this.upsertPreparedLegacyTreatment(prepared.document, uuidHandling);
      if (prepared.preBolusCarbs === null) return [primary];

      const preBolus = Number(prepared.document.preBolus);
      const primaryCreatedAt = Date.parse(String(prepared.document.created_at));
      const shiftedCreatedAt = new Date(primaryCreatedAt + preBolus * 60_000).toISOString();
      const shifted: JsonDocument = {
        created_at: shiftedCreatedAt,
        carbs: prepared.preBolusCarbs,
      };
      if (prepared.document.eventType !== undefined) {
        shifted.eventType = prepared.document.eventType;
      }
      if (prepared.document.notes) shifted.notes = prepared.document.notes;
      const carbRecord = this.upsertPreparedLegacyTreatment(shifted, uuidHandling);
      return [primary, carbRecord];
    });
  }

  createLegacyDocument(
    collection: Api3CollectionName,
    input: JsonDocument,
  ): DocumentMutationResult {
    return this.storage.transactionSync(() => {
      const document = normalizeTreatmentIdentity(input);
      const id = requestedId(document) ?? randomObjectId();
      return this.writeSnapshot(
        id,
        document,
        undefined,
        "create",
        "legacy",
        undefined,
        collection,
      );
    });
  }

  saveLegacyDocument(
    collection: Api3CollectionName,
    input: JsonDocument,
  ): DocumentMutationResult {
    return this.storage.transactionSync(() => {
      // Locked Profile/Food storage constructs a fresh ObjectId when save() is
      // called without an _id or with a value the MongoDB ObjectId constructor
      // rejects. Keep that internal storage contract here. Public v1/v2 routes
      // still perform their locked ObjectId validation before reaching this
      // adapter, so accepting the direct-storage shape does not weaken HTTP
      // mutation validation.
      const document = { ...input };
      const id = requestedId(document) ?? randomObjectId();
      const existing = this.findByIdRow(id, collection);
      return this.writeSnapshot(
        id,
        document,
        existing,
        existing === undefined ? "create" : "replace",
        "legacy",
        undefined,
        collection,
      );
    });
  }

  createTreatmentForApi3(
    input: JsonDocument,
    options: Api3MutationOptions,
    collection: Api3CollectionName = TREATMENTS,
  ): Api3MutationDecision {
    return this.storage.transactionSync(() => {
      const document = normalizeTreatmentIdentity(input);
      const existing = this.findApi3CreateCandidate(document, collection);
      if (existing !== undefined) {
        if (!options.canUpdate) return { ok: false, reason: "missing-update-permission" };
        this.assertClientStorageIdCompatible(existing, document);
        this.assertApi3ImmutableFields(existing, document, true, false, collection);
        if (options.validate !== false) assertApi3Common(document);
        normalizeTreatmentDuration(document);
      } else {
        if (!options.canCreate) return { ok: false, reason: "missing-create-permission" };
        // Mongo insertOne cannot overwrite an existing `_id`; the canonical
        // collection therefore rejects an occupied storage key with E11000.
        if (this.requestedStorageIdIsOccupied(document, collection)) {
          return this.duplicateStorageIdDecision(collection);
        }
        if (options.validate !== false) {
          assertApi3Identifier(document);
          assertApi3Common(document);
        }
      }
      if (options.actor !== null) document.subject = options.actor;
      const id = existing?.id ?? requestedId(document) ?? randomObjectId();
      const mutation = this.writeSnapshot(
        id,
        document,
        existing,
        existing === undefined ? "create" : "replace",
        "api3",
        undefined,
        collection,
      );
      return {
        ok: true,
        mutation: this.emitApi3RealtimeMutation(
          collection,
          mutation,
          options.emitRealtime,
        ),
      };
    });
  }

  createDocumentForApi3(
    collection: Api3CollectionName,
    input: JsonDocument,
    options: Api3MutationOptions,
  ): Api3MutationDecision {
    return this.createTreatmentForApi3(input, options, collection);
  }

  createTreatment(input: JsonDocument): DocumentMutationResult {
    const decision = this.createTreatmentForApi3(input, {
      canCreate: true,
      canUpdate: true,
      actor: null,
      ifUnmodifiedSince: null,
      validate: false,
    });
    if (!decision.ok) throw new Error(decision.reason);
    return decision.mutation;
  }

  replaceTreatmentForApi3(
    identity: string,
    input: JsonDocument,
    options: Api3MutationOptions,
    collection: Api3CollectionName = TREATMENTS,
  ): Api3MutationDecision {
    return this.storage.transactionSync(() => {
      const existing = this.findApi3MutationCandidate(identity, collection);
      if (existing === undefined) {
        if (!options.canCreate) return { ok: false, reason: "missing-create-permission" };
        const document = normalizeTreatmentIdentity({ ...input, identifier: identity });
        if (this.requestedStorageIdIsOccupied(document, collection)) {
          return this.duplicateStorageIdDecision(collection);
        }
        if (options.validate !== false) {
          assertApi3Identifier(document);
          assertApi3Common(document);
        }
        if (options.actor !== null) document.subject = options.actor;
        const mutation = this.writeSnapshot(
          requestedId(document) ?? randomObjectId(),
          document,
          undefined,
          "create",
          "api3",
          undefined,
          collection,
        );
        return {
          ok: true,
          mutation: this.emitApi3RealtimeMutation(
            collection,
            mutation,
            options.emitRealtime,
          ),
        };
      }
      if (existing.is_valid === 0) return { ok: false, reason: "gone" };
      if (this.preconditionFailed(existing, options.ifUnmodifiedSince, collection)) {
        return { ok: false, reason: "precondition-failed" };
      }
      if (!options.canUpdate) return { ok: false, reason: "missing-update-permission" };
      const document = normalizeTreatmentIdentity({ ...input });
      this.assertClientStorageIdCompatible(existing, document);
      document._id = existing.id;
      document.identifier = identity;
      this.assertApi3ImmutableFields(existing, document, false, true, collection);
      if (options.validate !== false) assertApi3Common(document);
      normalizeTreatmentDuration(document);
      if (options.actor !== null) document.subject = options.actor;
      const resolvedExisting = materializeApi3(existing, collection);
      if (resolvedExisting.srvCreated !== undefined) {
        document.srvCreated = resolvedExisting.srvCreated;
      }
      const serverSrvCreated = finiteInteger(resolvedExisting.srvCreated);
      const mutation = this.writeSnapshot(
        existing.id,
        document,
        existing,
        "replace",
        "api3",
        serverSrvCreated ?? undefined,
        collection,
      );
      return {
        ok: true,
        mutation: this.emitApi3RealtimeMutation(
          collection,
          mutation,
          options.emitRealtime,
        ),
      };
    });
  }

  replaceDocumentForApi3(
    collection: Api3CollectionName,
    identity: string,
    input: JsonDocument,
    options: Api3MutationOptions,
  ): Api3MutationDecision {
    return this.replaceTreatmentForApi3(identity, input, options, collection);
  }

  replaceTreatment(identity: string, input: JsonDocument): DocumentMutationResult {
    const decision = this.replaceTreatmentForApi3(identity, input, {
      canCreate: true,
      canUpdate: true,
      actor: null,
      ifUnmodifiedSince: null,
      validate: false,
    });
    if (!decision.ok) {
      throw new Error(decision.reason === "gone" ? "document is deleted" : decision.reason);
    }
    return decision.mutation;
  }

  patchTreatmentForApi3(
    identity: string,
    patch: JsonDocument,
    options: Api3MutationOptions,
    collection: Api3CollectionName = TREATMENTS,
  ): Api3MutationDecision {
    return this.storage.transactionSync(() => {
      if (!options.canUpdate) return { ok: false, reason: "missing-update-permission" };
      const existing = this.findApi3MutationCandidate(identity, collection);
      if (existing === undefined) return { ok: false, reason: "not-found" };
      if (existing.is_valid === 0) return { ok: false, reason: "gone" };
      if (this.preconditionFailed(existing, options.ifUnmodifiedSince, collection)) {
        return { ok: false, reason: "precondition-failed" };
      }
      patch = sanitizeStoredDocument(patch);
      this.assertApi3ImmutableFields(existing, patch, false, true, collection);
      if (options.validate !== false) assertApi3Common(patch, true);
      const original = materializeLegacy(existing);
      const serverPatch = { ...patch };
      if (options.actor !== null) serverPatch.modifiedBy = options.actor;
      normalizeTreatmentDuration(serverPatch, original);
      const document = { ...original, ...serverPatch };
      const mutation = this.writeSnapshot(
        existing.id,
        document,
        existing,
        "patch",
        "api3",
        undefined,
        collection,
      );
      return {
        ok: true,
        mutation: this.emitApi3RealtimeMutation(
          collection,
          mutation,
          options.emitRealtime,
        ),
      };
    });
  }

  patchDocumentForApi3(
    collection: Api3CollectionName,
    identity: string,
    patch: JsonDocument,
    options: Api3MutationOptions,
  ): Api3MutationDecision {
    return this.patchTreatmentForApi3(identity, patch, options, collection);
  }

  patchTreatment(identity: string, patch: JsonDocument): DocumentMutationResult | null {
    const decision = this.patchTreatmentForApi3(identity, patch, {
      canCreate: true,
      canUpdate: true,
      actor: null,
      ifUnmodifiedSince: null,
      validate: false,
    });
    if (!decision.ok) {
      if (decision.reason === "not-found") return null;
      throw new Error(decision.reason === "gone" ? "document is deleted" : decision.reason);
    }
    return decision.mutation;
  }

  deleteTreatment(
    identity: string,
    permanent = false,
    actor: string | null = null,
    collection: Api3CollectionName = TREATMENTS,
    emitRealtime = false,
  ): DocumentDeleteResult {
    return this.storage.transactionSync(() => {
      // SQLite stores one physical form of a 24-hex _id. Older data can
      // still contain both a legacy _id row and a v3 identifier row for it.
      const identified = this.sql.exec<DbDocumentV4>(
        `SELECT * FROM documents WHERE collection = ? AND identifier = ? LIMIT ?`,
        collection, identity, MAX_SYNCHRONOUS_ENTRY_DELETES + 1,
      ).toArray();
      const byId = this.findByIdRow(websocketStorageId(identity) ?? identity, collection);
      if (byId !== undefined && !parseBody(byId.body).identifier && !identified.some(row => row.id === byId.id)) {
        identified.push(byId);
      }
      if (identified.length === 0) return { deleted: false, permanent };
      if (identified.length > MAX_SYNCHRONOUS_ENTRY_DELETES) return { deleted: false, permanent, tooLarge: true };
      for (const row of identified) this.assertWritable(row);
      if (permanent) {
        // Bound the total history work across all stored forms before the
        // first mutation. The indexed subquery stops at the existing cap.
        const revisions = this.sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM (
            SELECT 1 FROM document_changes WHERE collection = ?
              AND id IN (SELECT value FROM json_each(?)) LIMIT ?
          )`, collection, JSON.stringify(identified.map(row => row.id)), MAX_SYNCHRONOUS_ENTRY_DELETES + 1,
        ).one().n;
        if (revisions > MAX_SYNCHRONOUS_ENTRY_DELETES) return { deleted: false, permanent, tooLarge: true };
      }

      let result: DocumentDeleteResult = { deleted: true, permanent };
      for (const row of identified) {
        if (permanent) {
          const finishReadMutation = this.onBeforeDataMutation?.(collection, row.id, row.body, undefined);
          try {
            this.sql.exec("DELETE FROM document_changes WHERE collection = ? AND id = ?", collection, row.id);
            this.sql.exec("DELETE FROM documents WHERE collection = ? AND id = ?", collection, row.id);
            if (collection === ENTRIES) this.sql.exec("DELETE FROM entries WHERE id = ?", row.id);
            this.onDataMutation?.(collection);
          } finally { finishReadMutation?.(); }
        } else {
          const document = materializeLegacy(row);
          document.isValid = false;
          if (actor !== null) document.modifiedBy = actor;
          const mutation = this.writeSnapshot(row.id, document, row, "delete", "api3", undefined, collection);
          if (mutation.srvModified === null) throw new Error("soft delete has no srvModified");
          result = { deleted: true, permanent, revision: mutation.revision, srvModified: mutation.srvModified };
        }
      }
      if (emitRealtime && this.onApi3RealtimeMutation !== undefined) {
        this.onApi3RealtimeMutation({ type: "delete", collection, identifier: identity });
      }
      return result;
    });
  }

  deleteDocumentForApi3(
    collection: Api3CollectionName,
    identity: string,
    permanent = false,
    actor: string | null = null,
  ): DocumentDeleteResult {
    return this.deleteTreatment(identity, permanent, actor, collection, true);
  }

  /** Bounded admin cleanup; every deleted snapshot keeps the normal invalidation/events. */
  maintenanceDelete(
    collection: "entries" | "treatments" | "devicestatus" | "profile",
    from: number | null,
    to: number | null,
    keep: number | null,
    batch: boolean,
  ): { n: number; more: boolean; limited: boolean } {
    if (collection === "profile"
      ? keep === null || !Number.isSafeInteger(keep) || keep < 10 || keep > 10000
      : from === null || to === null || !Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      throw new Error("invalid maintenance selector");
    }
    return this.storage.transactionSync(() => {
      const maximum = batch ? 64 : 128;
      const rows = collection === "profile"
        ? this.sql.exec<{ id: string }>(
          `SELECT id FROM documents WHERE collection = 'profile' AND json_valid(body)
           ORDER BY json_extract(body, '$.startDate') DESC, id DESC LIMIT ? OFFSET ?`,
          maximum + 1, keep!,
        ).toArray()
        : collection === "entries"
          ? this.sql.exec<{ id: string }>(
            `SELECT id FROM documents WHERE collection = 'entries' AND sort_time >= ? AND sort_time <= ?
             ORDER BY sort_time DESC, id DESC LIMIT ?`,
            from!, to!, maximum + 1,
          ).toArray()
          : this.sql.exec<{ id: string }>(
            `SELECT id FROM documents WHERE collection = ?
             AND collection IN ('treatments', 'devicestatus') AND json_valid(body)
             AND json_extract(body, '$.created_at') >= ? AND json_extract(body, '$.created_at') <= ?
             ORDER BY json_extract(body, '$.created_at') DESC, id DESC LIMIT ?`,
            collection, new Date(from!).toISOString(), new Date(to!).toISOString(), maximum + 1,
          ).toArray();
      const limitResult = { n: 0, more: true, limited: true };
      if (!batch && rows.length > maximum) return limitResult;
      const selected: string[] = [];
      let revisions = 0;
      for (const row of rows.slice(0, maximum)) {
        const changes = this.sql.exec<{ change_id: number }>(
          `SELECT change_id FROM document_changes WHERE collection = ? AND id = ? LIMIT ?`,
          collection, row.id, 129 - revisions,
        ).toArray().length;
        if (revisions + changes > 128) {
          if (!batch || selected.length === 0) return limitResult;
          break;
        }
        revisions += changes;
        selected.push(row.id);
      }
      for (const id of selected) this.deleteDocumentById(collection, id);
      return { n: selected.length, more: rows.length > selected.length, limited: false };
    });
  }

  deleteDocumentById(collection: StoredDocumentCollectionName, id: string): boolean {
    return this.storage.transactionSync(() => {
      const existing = this.findByIdRow(id, collection);
      if (existing === undefined) return false;
      const finishReadMutation = this.onBeforeDataMutation?.(collection, id, existing.body, undefined);
      try {
        this.sql.exec("DELETE FROM document_changes WHERE collection = ? AND id = ?", collection, id);
        this.sql.exec("DELETE FROM documents WHERE collection = ? AND id = ?", collection, id);
        if (collection === ENTRIES) this.sql.exec("DELETE FROM entries WHERE id = ?", id);
        if (collection !== "activity") {
          this.onApi3RealtimeMutation?.({
            type: "delete",
            collection,
            identifier: existing.identifier || existing.id,
            recordRootUpdate: false,
          });
        }
        this.onDataMutation?.(collection);
        return true;
      } finally { finishReadMutation?.(); }
    });
  }

  deleteTreatmentById(id: string): boolean {
    return this.deleteDocumentById(TREATMENTS, id);
  }

  deleteLegacyTreatment(identity: string, uuidHandling = true): boolean {
    return this.storage.transactionSync(() => {
      const existing = OBJECT_ID.test(identity)
        ? this.findByIdRow(identity.toLowerCase())
        : UUID.test(identity)
          ? uuidHandling
            ? this.findByIdentifierRow(identity) ?? this.findByIdRow(identity)
            : this.findByIdRow(identity)
          : undefined;
      if (existing === undefined) return false;
      const finishReadMutation = this.onBeforeDataMutation?.(TREATMENTS, existing.id, existing.body, undefined);
      try {
        this.sql.exec(
          "DELETE FROM document_changes WHERE collection = ? AND id = ?",
          TREATMENTS,
          existing.id,
        );
        this.sql.exec(
          "DELETE FROM documents WHERE collection = ? AND id = ?",
          TREATMENTS,
          existing.id,
        );
        this.onApi3RealtimeMutation?.({
          type: "delete",
          collection: TREATMENTS,
          identifier: existing.identifier || existing.id,
          recordRootUpdate: false,
        });
        this.onDataMutation?.(TREATMENTS);
        return true;
      } finally { finishReadMutation?.(); }
    });
  }

  treatmentsLastModified(collection: Api3CollectionName = TREATMENTS): number | null {
    const row = this.sql.exec<{ effective_modified: number }>(
      `SELECT effective_modified
       FROM documents
       WHERE collection = ?
         AND effective_modified IS NOT NULL
       ORDER BY effective_modified DESC, id ASC
       LIMIT 1`,
      collection,
    ).toArray()[0];
    return row === undefined ? null : Math.trunc(row.effective_modified);
  }

  collectionLastModified(collection: Api3CollectionName): number | null {
    return this.treatmentsLastModified(collection);
  }

  treatmentHistory(
    query: DocumentHistoryQuery,
    collection: Api3CollectionName = TREATMENTS,
  ): JsonDocument[] {
    if (!Number.isFinite(query.since)) throw new Error("history timestamp must be finite");
    const comparison = query.inclusive === true ? ">=" : ">";
    const rows = this.sql.exec<DbDocumentV4>(
      `SELECT *
       FROM documents
       WHERE collection = ?
         AND effective_modified ${comparison} ?
       ORDER BY effective_modified ASC, id ASC
       LIMIT ?`,
      collection,
      Math.trunc(query.since),
      boundedLimit(query.limit),
    ).toArray();
    return rows
      .map((row) => materializeApi3(row, collection))
      .map((document) => project(document, query.fields, collection === ENTRIES ? "standalone" : "anywhere"));
  }

  documentHistory(
    collection: Api3CollectionName,
    query: DocumentHistoryQuery,
  ): JsonDocument[] {
    return this.treatmentHistory(query, collection);
  }

  entriesHistoryPage(query: EntriesHistoryPageQuery): EntriesHistoryPage {
    if (!Number.isFinite(query.since)) throw new Error("history timestamp must be finite");
    const select = "SELECT id, body, effective_modified FROM documents WHERE collection = 'entries'";
    const after = query.after;
    // A reverse scan of (collection, effective_modified DESC, id ASC) returns
    // each millisecond in ascending order, with descending IDs within ties.
    // Two disjoint seeks skip an already-consumed timestamp prefix in the index.
    const ranges = after === undefined
      ? `${select} AND effective_modified ${query.inclusive ? ">=" : ">"} ?`
      : `${select} AND effective_modified = ? AND id < ?
         UNION ALL ${select} AND effective_modified > ?`;
    const bindings = after === undefined ? [Math.trunc(query.since)] : [after.modified, after.id, after.modified];
    const rows = this.sql.exec<{ id: string; body: string; effective_modified: number }>(
      `${ranges} ORDER BY effective_modified ASC, id DESC LIMIT ?`,
      ...bindings, boundedLimit(query.limit),
    ).toArray();
    const last = rows.at(-1);
    return {
      documents: rows.map(row => project(materializeApi3(row, ENTRIES), query.fields, "standalone")),
      last: last === undefined ? null : { modified: last.effective_modified, id: last.id },
    };
  }
}
