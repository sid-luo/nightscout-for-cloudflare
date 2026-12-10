// Upstream v15.0.9 lib/api/index.js and lib/server/count.js.
export interface V1CountEnvironment {
  API_V1_COUNT_LEADING_NUMBER?: string;
  API_V1_COUNT_ZERO_WINDOW?: string;
}

export type V1CountMode = "normal" | "invalid" | "empty" | "window";
export interface V1Count {
  mode: V1CountMode;
  warning?: string;
}

export const V1_COUNT_WINDOW_LIMIT = 1000;
const dateFields = ["date", "dateString", "created_at", "mills", "sysTime", "startDate", "srvCreated", "srvModified"];
const leadingWarning = "a count followed by other text is deprecated (API_V1_COUNT_LEADING_NUMBER) and may be refused by a future major release; send count as a whole number only";
const zeroWarning = "count=0 is deprecated (API_V1_COUNT_ZERO_WINDOW) and may be refused by a future major release; send a whole number of documents, 1 or greater";

function enabled(value: string | undefined): boolean {
  return !/^(off|false)$/i.test(value ?? "");
}

export function normalizeV1Count(method: string, url: URL, env: V1CountEnvironment): V1Count {
  if (method !== "GET" && method !== "HEAD" && method !== "DELETE") return { mode: "normal" };
  const params = url.searchParams;
  const values = params.getAll("count");
  if (values.length > 1 || [...params.keys()].some(key => key.startsWith("count["))) return { mode: "invalid" };
  let value = values[0];
  if (!value) {
    if (value === "") params.delete("count");
    return { mode: "normal" };
  }
  let warning: string | undefined;
  const leading = method !== "DELETE" && enabled(env.API_V1_COUNT_LEADING_NUMBER)
    ? /^\s*(\d+)\?/.exec(value)?.[1] : undefined;
  if (leading !== undefined) {
    value = leading;
    warning = leadingWarning;
  }
  if (!/^\s*\d+\s*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    return warning ? { mode: "invalid", warning } : { mode: "invalid" };
  }
  if (Number(value) > 0) {
    // Normalize even for `7?...`: the credential suffix is never forwarded.
    if (values[0] !== String(Number(value))) params.set("count", String(Number(value)));
    return warning ? { mode: "normal", warning } : { mode: "normal" };
  }
  if (method === "DELETE") return { mode: "invalid" };
  if (!enabled(env.API_V1_COUNT_ZERO_WINDOW)) {
    params.set("count", "0");
    return warning ? { mode: "empty", warning } : { mode: "empty" };
  }
  const window = dateFields.some(field =>
    (params.has(`find[${field}][$gte]`) || params.has(`find[${field}][$gt]`)) &&
    (params.has(`find[${field}][$lte]`) || params.has(`find[${field}][$lt]`)));
  if (window) params.set("count", String(V1_COUNT_WINDOW_LIMIT + 1));
  else params.delete("count");
  return { mode: window ? "window" : "normal", warning: zeroWarning };
}

const logged = new Set<string>();
export function warnV1Count(response: Response, warning: string | undefined): Response {
  if (!warning) return response;
  if (!logged.has(warning)) {
    logged.add(warning);
    console.warn("API v1: " + warning + " (logged once)");
  }
  const headers = new Headers(response.headers);
  headers.set("Deprecation", "true");
  headers.set("Warning", '299 - "' + warning + '"');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
