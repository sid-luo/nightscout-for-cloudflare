import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const LOCKED_COMMIT = "c6a0d8ed65637bc90d3090e6e7a0f752041c57fd";
const LOCKED_FILES = new Map([
  ["vendor/nightscout/lib/authorization/storage.js", "da557d18d42aae95155ca048eb16eb95f9669600310254334a07b1200f23d77c"],
  ["vendor/nightscout/lib/authorization/index.js", "499a9cdc93f4751855fe2e792c8aa5faf1d6486b83d6bc4f6947afcd006768a9"],
  ["vendor/nightscout/lib/authorization/endpoints.js", "d47b884ffc957f7e0a61c93912e4edc5f311cd7ed73c9882deaadebfc1903863"],
  ["vendor/nightscout/lib/authorization/delaylist.js", "8b75145622e88e8d46830b5fc26c9fef3cb12d2c6e3b66a49069412415d6c3fe"],
  ["vendor/nightscout/lib/api/verifyauth.js", "adb5b9edbce174fd02c3431fdf9d386270e286662bb80db1f673f6e6e349ff73"],
  ["vendor/nightscout/lib/server/enclave.js", "3c0c512e595a7a1cb24a1d109238459e9f1aa2a00fd0dc977db439367bfff13d"],
  ["vendor/nightscout/tests/api.security.test.js", "aec17e17420f956fff0359861be1e96ccce6b3cfa56fafc0e23c02474f198a13"],
  ["vendor/nightscout/tests/api.verifyauth.test.js", "d54c3042c51b28a52deb12e16b1e829a241a820755c6620845ddf7c6205f769d"],
  ["vendor/nightscout/tests/hashauth.modern.test.js", "2fbf957c778b87ee542076f59fe25a033b9200160c4d31a71381f95db830f341"],
  ["vendor/nightscout/tests/identity-matrix.test.js", "f1189c3e7673ab3db5af85ef45be429f2867cfe2d1e09f9751e52f8b927c3215"],
  ["vendor/nightscout/tests/security.test.js", "6bc8a191c39116915a36dc818b93dd772ce03c190bc26fcb665fff14e8613e61"],
  ["vendor/nightscout/tests/verifyauth.test.js", "715dc67da0ed94ecf3cea629cf7b42f7a545a6d25323e0d28dfe8a8a888da003"],
]);

function source(relativePath) {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function sha1(value) {
  return createHash("sha1").update(value).digest("hex");
}

function loadLockedStorage() {
  const module = { exports: {} };
  const upstreamRequire = createRequire(join(REPO_ROOT, "vendor/nightscout/package.json"));
  const require = createRequire(join(REPO_ROOT, "vendor/nightscout/lib/authorization/storage.js"));
  vm.runInNewContext(
    `(function (require, module, exports) {\n${source("vendor/nightscout/lib/authorization/storage.js")}\n})(require, module, module.exports);`,
    { require, module },
    { filename: "vendor/nightscout/lib/authorization/storage.js" },
  );
  const init = module.exports;
  return init(
    { authentication_collections_prefix: "", enclave: {} },
    { moment: upstreamRequire("moment-timezone"), settings: {}, language: { translate: (text) => text },
      store: { collection: () => ({}) } },
  );
}

function lockedJavascriptFiles(relativeDirectory) {
  const results = [];
  function visit(relativePath) {
    for (const entry of readdirSync(join(REPO_ROOT, relativePath), { withFileTypes: true })) {
      const child = join(relativePath, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.name.endsWith(".js")) results.push(child);
    }
  }
  visit(relativeDirectory);
  return results;
}

function loadLockedDelayList(now) {
  const module = { exports: {} };
  const require = createRequire(join(REPO_ROOT, "vendor/nightscout/lib/authorization/delaylist.js"));
  vm.runInNewContext(
    `(function (require, module, exports) {\n${source("vendor/nightscout/lib/authorization/delaylist.js")}\n})(require, module, module.exports);`,
    {
      require,
      module,
      Date: { now: () => now.value },
      setInterval: () => ({ unref() {} }),
    },
    { filename: "vendor/nightscout/lib/authorization/delaylist.js" },
  );
  return module.exports({ trustProxy: false, settings: { authFailDelay: 50 } });
}

test("authorization audit is pinned to the exact v15.0.9 commit and source/test bytes", () => {
  const manifest = JSON.parse(source("upstream/manifest.json"));
  assert.equal(manifest.release, "v15.0.9");
  assert.equal(manifest.commit, LOCKED_COMMIT);
  for (const [relativePath, expected] of LOCKED_FILES) {
    const actual = createHash("sha256").update(source(relativePath)).digest("hex");
    assert.equal(actual, expected, relativePath);
  }
});

test("locked storage produces the reviewed subject derivation vector", () => {
  const storage = loadLockedStorage();
  const apiSecret = "this is my long pass phrase";
  const subjectId = "0123456789abcdef01234567";
  const apiSecretDigest = storage.getSHA1(apiSecret);
  const digest = storage.getSHA1(`${apiSecretDigest}${subjectId}`);
  const accessToken = `phone1-${digest.slice(0, 16)}`;
  assert.deepEqual(
    { apiSecretDigest, digest, accessToken, accessTokenDigest: storage.getSHA1(accessToken) },
    {
      apiSecretDigest: "b723e97aa97846eb92d5264f084b2823f57c4aa1",
      digest: "25b05783401c1be264c17d3ad6556eb6fb9a38f9",
      accessToken: "phone1-25b05783401c1be2",
      accessTokenDigest: "4abeabb5ba9d6c69f4cccb8cb96e47dc268fac18",
    },
  );
  assert.equal(sha1(accessToken), storage.getSHA1(accessToken));
});

test("locked storage accepts its exact prefix/alias vectors in presented order", () => {
  const storage = loadLockedStorage();
  const subject = {
    _id: "0123456789abcdef01234567",
    name: "Phone #1!",
    digest: "25b05783401c1be264c17d3ad6556eb6fb9a38f9",
    accessToken: "phone1-25b05783401c1be2",
    accessTokenDigest: "4abeabb5ba9d6c69f4cccb8cb96e47dc268fac18",
    roles: ["readable"],
  };
  storage.subjects = [subject];
  assert.equal(storage.findSubject(subject.accessToken), subject);
  assert.equal(storage.findSubject("cosmetic-prefix-25b05783401c1be2"), subject);
  assert.equal(storage.findSubject("4abeabb5ba9d6c69"), subject);
  assert.equal(storage.findSubject("25b05783401c1be"), null);
  assert.equal(storage.findSubject("cosmetic-prefix-25B05783401C1BE2"), null);
  assert.equal(storage.findSubject(["not-valid", "alias-25b05783401c1be2"]), subject);
});

test("locked sources retain request priority, body deletion, hash case, and mutation timestamps", () => {
  const authorization = source("vendor/nightscout/lib/authorization/index.js");
  const enclave = source("vendor/nightscout/lib/server/enclave.js");
  const storage = source("vendor/nightscout/lib/authorization/storage.js");
  const verifyauth = source("vendor/nightscout/lib/api/verifyauth.js");

  assert.ok(authorization.indexOf("req.header('Authorization')") < authorization.indexOf("req.query.token"));
  assert.match(authorization, /req\.query && req\.query\.secret \? req\.query\.secret : req\.header\('api-secret'\)/);
  assert.match(authorization, /delete req\.body\[0\]\.token/);
  assert.match(authorization, /delete req\.body\.secret/);
  assert.ok(authorization.indexOf("authorizeAdminSecret(data.api_secret)") < authorization.indexOf("verifyJWT(data.token)"));
  assert.match(enclave, /keyValue\.toLowerCase\(\) == secrets\[apiKeySHA1\] \|\| keyValue == secrets\[apiKeySHA512\]/);
  assert.match(storage, /hasOwnProperty\.call\(doc, 'created_at'\)/);
  assert.match(storage, /if \(!doc\.created_at\)/);
  assert.match(verifyauth, /permissions: result\.defaults \? 'DEFAULT' : 'ROLE'/);
  assert.match(verifyauth, /rolefound: result\.subject \? 'FOUND' : 'NOTFOUND'/);
});

test("Worker seenPermissions is exactly generated from locked static isPermitted guards", () => {
  const locked = new Set();
  for (const relativePath of lockedJavascriptFiles("vendor/nightscout/lib")) {
    for (const match of source(relativePath).matchAll(/\.isPermitted\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      locked.add(match[1]);
    }
  }
  const worker = source("src/index.ts");
  const registry = /const SEEN_PERMISSIONS = \[([\s\S]*?)\] as const;/.exec(worker);
  assert.ok(registry, "Worker seen-permission registry missing");
  const adapted = Array.from(
    registry[1].matchAll(/"([^"]+)"/g),
    (match) => match[1],
  );
  assert.deepEqual(adapted, [...locked].sort());
});

test("locked delay-list accumulates failures, resets elapsed entries, and clears success", () => {
  const now = { value: 1_000 };
  const delayList = loadLockedDelayList(now);
  const keys = delayList.keysFor({ ip: "198.51.100.1", token: "synthetic-test-token" });
  assert.equal(keys.length, 2);
  assert.equal(delayList.shouldDelayRequest(keys), false);
  delayList.addFailedRequest(keys);
  assert.equal(delayList.shouldDelayRequest(keys), 50);
  now.value = 1_025;
  delayList.addFailedRequest(keys);
  assert.equal(delayList.shouldDelayRequest(keys), 75);
  now.value = 1_100;
  assert.equal(delayList.shouldDelayRequest(keys), false);
  delayList.addFailedRequest(keys);
  assert.equal(delayList.shouldDelayRequest(keys), 50);
  delayList.requestSucceeded(keys);
  assert.equal(delayList.shouldDelayRequest(keys), false);
});
