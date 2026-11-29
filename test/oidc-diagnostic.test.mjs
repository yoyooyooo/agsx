import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { diagnoseOidc } from "../scripts/diagnose-oidc.mjs";

const requestToken = "synthetic-actions-request-secret";
const npmToken = "synthetic-npm-exchange-secret";
const unexpectedSecret = "synthetic-unexpected-secret";
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "yoyooyooo/agsx",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF: "yoyooyooo/agsx/.github/workflows/publish.yml@refs/heads/main",
  GITHUB_JOB: "diagnose_oidc",
  ACTIONS_ID_TOKEN_REQUEST_URL:
    "https://pipelines.actions.githubusercontent.com/test/idtoken?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
};
const claims = {
  iss: "https://token.actions.githubusercontent.com",
  aud: "npm:registry.npmjs.org",
  repository: env.GITHUB_REPOSITORY,
  ref: env.GITHUB_REF,
  workflow_ref: env.GITHUB_WORKFLOW_REF,
  environment: "npm-publish",
  runner_environment: "github-hosted",
  repository_id: "123456789",
  repository_owner_id: "123456",
  sub: "repo:yoyooyooo/agsx:environment:npm-publish",
  unknown: unexpectedSecret,
};
function jwt(overrides = {}) {
  return (
    Buffer.from('{"alg":"RS256"}').toString("base64url") +
    "." +
    Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString("base64url") +
    ".signature"
  );
}
function json(body, status = 200) {
  return Response.json(body, { status });
}
function exchange() {
  return json({ token_type: "oidc", token: npmToken, unexpected: unexpectedSecret }, 201);
}
function fixture(responses) {
  const calls = [];
  return {
    calls,
    fetch: async (url, options) => {
      calls.push({ url: String(url), options });
      const response = responses[calls.length - 1];
      if (response instanceof Error) throw response;
      assert.ok(response, "No extra network calls are allowed");
      return response;
    },
  };
}
function noSecrets(report, extra = []) {
  const output = JSON.stringify(report);
  for (const secret of [requestToken, npmToken, unexpectedSecret, ...extra])
    assert.equal(output.includes(secret), false, "Diagnostic output exposed a synthetic secret");
}

test("OIDC diagnostic exchanges only the fixed package and discards all credentials", async () => {
  const token = jwt();
  const f = fixture([json({ value: token, unknown: unexpectedSecret }), exchange()]);
  const report = await diagnoseOidc({ env, fetch: f.fetch });
  assert.equal(report.context, "accepted");
  assert.equal(report.github_id_token.state, "accepted");
  assert.deepEqual(report.npm_exchange, { state: "accepted", http_status: 201 });
  assert.equal(report.claims.subject, "repository_environment");
  assert.equal(f.calls.length, 2);
  const idUrl = new URL(f.calls[0].url);
  assert.equal(idUrl.origin, "https://pipelines.actions.githubusercontent.com");
  assert.equal(idUrl.searchParams.get("audience"), "npm:registry.npmjs.org");
  assert.equal(idUrl.searchParams.get("api-version"), "2.0");
  assert.equal(f.calls[0].options.method, "GET");
  assert.equal(f.calls[0].options.headers.Authorization, "Bearer " + requestToken);
  assert.equal(
    f.calls[1].url,
    "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@yoyooyoooyoooo%2fagsx",
  );
  assert.equal(f.calls[1].options.method, "POST");
  assert.equal(f.calls[1].options.headers.Authorization, "Bearer " + token);
  for (const { options } of f.calls) {
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal instanceof AbortSignal);
  }
  noSecrets(report, [token]);
});

test("OIDC diagnostic rejects other identities, tags and unsafe endpoints before network", async (t) => {
  const rejected = [
    { GITHUB_ACTIONS: "false" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REPOSITORY: "other/agsx" },
    { GITHUB_REF: "refs/tags/v0.3.0" },
    { GITHUB_REF: "refs/heads/other" },
    { GITHUB_WORKFLOW_REF: "yoyooyooo/agsx/.github/workflows/other.yml@refs/heads/main" },
    { GITHUB_JOB: "main" },
    { AGSX_DIAGNOSTIC_TAG: "v0.3.0" },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
    { ACTIONS_ID_TOKEN_REQUEST_URL: "http://pipelines.actions.githubusercontent.com/idtoken" },
    { ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.githubusercontent.com.attacker.test/idtoken" },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL:
        "https://user:password@pipelines.actions.githubusercontent.com/idtoken",
    },
    { ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com:444/idtoken" },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL:
        "https://pipelines.actions.githubusercontent.com/idtoken#fragment",
    },
  ];
  for (const [index, override] of rejected.entries()) {
    await t.test(String(index), async () => {
      let calls = 0;
      const report = await diagnoseOidc({
        env: { ...env, ...override },
        fetch: async () => {
          calls++;
        },
      });
      assert.equal(calls, 0);
      assert.equal(report.npm_exchange.state, "not_attempted");
      noSecrets(report);
    });
  }
});

test("OIDC diagnostic reports claim names without reflecting mismatched values", async (t) => {
  for (const key of [
    "iss",
    "aud",
    "repository",
    "ref",
    "workflow_ref",
    "environment",
    "runner_environment",
  ]) {
    await t.test(key, async () => {
      const token = jwt({ [key]: unexpectedSecret });
      const f = fixture([json({ value: token })]);
      const report = await diagnoseOidc({ env, fetch: f.fetch });
      assert.equal(f.calls.length, 1);
      assert.equal(report.github_id_token.code, "claim_mismatch");
      assert.deepEqual(report.github_id_token.mismatches, [key]);
      assert.equal(report.claims[key], "unexpected");
      noSecrets(report, [token]);
    });
  }
});

test("OIDC diagnostic allows a custom subject without logging it", async () => {
  const token = jwt({ sub: unexpectedSecret });
  const f = fixture([json({ value: token }), exchange()]);
  const report = await diagnoseOidc({ env, fetch: f.fetch });
  assert.equal(report.npm_exchange.state, "accepted");
  assert.equal(report.claims.subject, "custom_or_immutable");
  noSecrets(report, [token]);
});

test("npm rejection emits only allowlisted codes and normalized hints, with no retry", async () => {
  const token = jwt();
  const f = fixture([
    json({ value: token }),
    json(
      {
        code: "E401",
        message: "Trusted publisher configuration expired: " + token,
        token: npmToken,
        extra: unexpectedSecret,
      },
      401,
    ),
  ]);
  const report = await diagnoseOidc({ env, fetch: f.fetch });
  assert.deepEqual(report.npm_exchange, {
    state: "failed",
    http_status: 401,
    code: "E401",
    hint: "publisher_expiry_reported",
  });
  assert.equal(f.calls.length, 2);
  noSecrets(report, [token]);
});

test("unknown remote codes and exception messages are never reflected or retried", async (t) => {
  for (const [name, response, expectedCode] of [
    ["upstream", json({ code: unexpectedSecret, message: npmToken }, 503), "remote_rejected"],
    ["transport", new Error(requestToken + npmToken), "transport_failed"],
    [
      "redirect",
      new Response(null, { status: 307, headers: { Location: "https://attacker.test" } }),
      "redirect_refused",
    ],
    ["malformed", new Response(npmToken, { status: 201 }), "invalid_response"],
    ["missing token", json({ token_type: "oidc", unknown: npmToken }, 201), "invalid_response"],
  ]) {
    await t.test(name, async () => {
      const token = jwt();
      const f = fixture([json({ value: token }), response]);
      const report = await diagnoseOidc({ env, fetch: f.fetch });
      assert.equal(report.npm_exchange.code, expectedCode);
      assert.equal(f.calls.length, 2);
      noSecrets(report, [token]);
    });
  }
});

test("GitHub failures stop before npm, including redirects and bounded response bodies", async (t) => {
  for (const [name, response, code] of [
    ["transport", new Error(requestToken), "transport_failed"],
    ["rejected", json({ code: "E403", message: unexpectedSecret }, 403), "E403"],
    [
      "redirect",
      new Response(null, { status: 302, headers: { Location: "https://attacker.test" } }),
      "redirect_refused",
    ],
    ["malformed", new Response(unexpectedSecret), "invalid_response"],
    ["large", new Response("x".repeat(64 * 1024 + 1)), "response_too_large"],
    ["invalid JWT", json({ value: requestToken }), "invalid_id_token"],
  ]) {
    await t.test(name, async () => {
      const f = fixture([response]);
      const report = await diagnoseOidc({ env, fetch: f.fetch });
      assert.equal(report.github_id_token.code, code);
      assert.equal(report.npm_exchange.state, "not_attempted");
      assert.equal(f.calls.length, 1);
      noSecrets(report);
    });
  }
});

test("diagnostic executable refuses a local invocation with a safe machine-readable result", () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/diagnose-oidc.mjs", import.meta.url))],
    { env: {}, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.context, "rejected");
  assert.equal(report.github_id_token.state, "not_attempted");
  noSecrets(report);
});
