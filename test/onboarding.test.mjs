import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { onboarding } from "../dist/application/onboarding.js";
import { grantCollaborator } from "../dist/application/collaborator.js";
import { HttpTransport, NodeHttpLive } from "../dist/platform/http.js";
import { fixture, provided, server, send, call } from "./helpers.mjs";

const fingerprint = "a".repeat(64);
const ready = (extra = {}) => ({
  schema: "ags.repository-onboarding.v1",
  repository: "team/project",
  repository_id: 12,
  base_branch: "main",
  source_sha: "b".repeat(40),
  fingerprint,
  desired: {
    forgejo_repository: "ci/project",
    merge_method: "fast-forward-only",
    ci_backend: "forgejo",
    required_checks: [],
  },
  configured: true,
  loaded: true,
  provider_ready: true,
  seeded: true,
  ready: true,
  changes: [],
  blockers: [],
  remaining_steps: ["verify_real_pull_request_and_ci"],
  completed_stages: ["configured", "loaded", "provider_ready", "seeded"],
  ...extra,
});

async function setup(t, handle) {
  const f = fixture(t),
    ghConfig = join(f.root, "gh");
  mkdirSync(ghConfig, { mode: 0o700 });
  const hosts = "ags.example.test:\n  api_host: api.example.test\n";
  writeFileSync(join(ghConfig, "hosts.yml"), hosts, { mode: 0o600 });
  const api = await server(t, handle),
    requests = [],
    processes = [];
  const input = { gh: process.execPath, ghConfig };
  const transport = (request) => {
    requests.push(request);
    assert.equal(request.endpoint, "https://api.example.test");
    assert.equal(request.credential, "native-fixture-only");
    return Effect.gen(function* () {
      return yield* (yield* HttpTransport).request({ ...request, endpoint: api.endpoint });
    }).pipe(Effect.provide(NodeHttpLive));
  };
  const runProcess = (spec) => {
    processes.push(spec);
    assert.ok(!spec.args.includes("create") && !spec.args.includes("ssh"));
    const stdout =
      spec.args[0] === "remote"
        ? "http://ags.example.test:6666/team/project.git"
        : spec.args[0] === "auth"
          ? "native-fixture-only"
          : "gh version 2.101.0\n";
    return Effect.succeed({ exitCode: 0, stdout, stderr: "" });
  };
  return {
    f,
    input,
    api,
    requests,
    processes,
    grant: (extra = {}) =>
      provided(f, grantCollaborator({ ...input, ...extra }), transport, runProcess),
    run: (mode, extra = {}) =>
      provided(f, onboarding({ ...input, ...extra }, mode), transport, runProcess),
    checkConfig: () => assert.equal(readFileSync(join(ghConfig, "hosts.yml"), "utf8"), hosts),
  };
}

test("onboarding plan uses the native API and preserves explicit empty CI policy without writes", async (t) => {
  let writes = 0;
  const s = await setup(t, (request, res) => {
    if (request.path.endsWith("/apply")) writes++;
    assert.equal(request.path, "/api/ext/v1/repos/team/project/onboarding/plan");
    assert.equal(request.method, "POST");
    assert.deepEqual(request.body, {
      forgejo_repository: "ci/project",
      merge_method: "fast-forward-only",
      fast_forward_ack: true,
      ci_backend: "forgejo",
      required_checks: [],
    });
    send(
      res,
      200,
      ready({
        ready: false,
        configured: false,
        loaded: false,
        provider_ready: false,
        seeded: false,
        changes: ["configure_mapping"],
        completed_stages: [],
      }),
    );
  });
  const policy = {
    forgejoRepository: "ci/project",
    mergeMethod: "fast-forward-only",
    fastForwardAck: true,
    ciBackend: "forgejo",
    requiredChecks: [],
  };
  const first = await s.run("plan", policy),
    second = await s.run("plan", policy);
  assert.equal(first.planned, true);
  assert.equal(first.ready, false);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(writes, 0);
  assert.equal(s.api.requests.length, 2);
  s.checkConfig();
});

test("an omitted CI policy stays unknown and status preserves the remaining real acceptance", async (t) => {
  const s = await setup(t, (request, res) => {
    if (request.path.endsWith("/plan")) {
      assert.deepEqual(request.body, {});
      send(
        res,
        200,
        ready({
          ready: false,
          configured: false,
          loaded: false,
          provider_ready: false,
          seeded: false,
          source_sha: "",
          fingerprint: "",
          desired: { required_checks: null },
          blockers: ["merge_policy_required"],
          completed_stages: [],
        }),
      );
    } else
      send(res, 200, ready({ provider: { token: "provider-secret" }, token: "server-secret" }));
  });
  const plan = await s.run("plan");
  assert.equal(plan.desired.required_checks, null);
  assert.equal(plan.desired.merge_method, undefined);
  const status = await s.run("status");
  assert.equal(status.ready, true);
  assert.deepEqual(status.remaining_steps, ["verify_real_pull_request_and_ci"]);
  assert.ok(!JSON.stringify(status).includes("secret"));
  assert.equal(s.api.requests.at(-1).method, "GET");
});

test("an explicit native host and repository work without consulting a local origin", async (t) => {
  const s = await setup(t, (_req, res) => send(res, 200, ready()));
  const result = await s.run("status", { host: "ags.example.test", repository: "team/project" });
  assert.equal(result.repository, "team/project");
  assert.ok(s.processes.every((p) => p.args[0] !== "remote"));
  assert.ok(
    s.processes
      .filter((p) => p.args[0] === "auth")
      .every((p) => p.args.at(-1) === "ags.example.test"),
  );
});

test("apply requires an explicit write and sends the reviewed fingerprint exactly once", async (t) => {
  const s = await setup(t, (req, res) => {
    assert.equal(req.path, "/api/ext/v1/repos/team/project/onboarding/apply");
    assert.deepEqual(req.body, {
      merge_method: "fast-forward-only",
      required_checks: [],
      expected_plan: fingerprint,
    });
    send(res, 200, ready());
  });
  const input = { expectedPlan: fingerprint, mergeMethod: "fast-forward-only", requiredChecks: [] };
  const dry = await s.run("apply", input);
  assert.equal(dry.planned, true);
  assert.equal(s.requests.length, 0);
  assert.ok(s.processes.every((p) => p.args[0] !== "auth"));
  const offline = await s.run("apply", {
    ...input,
    host: "ags.example.test",
    repository: "team/project",
    gh: "/not-installed/gh",
    ghConfig: "/not-accessible/gh",
  });
  assert.equal(offline.planned, true);
  assert.equal(s.requests.length, 0);
  const result = await s.run("apply", { ...input, apply: true });
  assert.equal(result.ready, true);
  assert.equal(s.api.requests.length, 1);
  s.checkConfig();
});

test("a disconnected apply is read back once without replaying its write or claiming success", async (t) => {
  let committed = false;
  const s = await setup(t, (req, res) => {
    if (req.path.endsWith("/apply")) {
      committed = true;
      res.destroy();
    } else {
      assert.equal(committed, true);
      send(res, 200, ready());
    }
  });
  await assert.rejects(s.run("apply", { expectedPlan: fingerprint, apply: true }), (e) => {
    assert.equal(e.code, "outcome_unknown");
    assert.equal(e.details.writeAttempts, 1);
    assert.equal(e.details.readback.status, "observed");
    assert.equal(e.details.readback.onboarding.ready, true);
    return true;
  });
  assert.deepEqual(
    s.api.requests.map((r) => r.method),
    ["POST", "GET"],
  );
});

test("stale plan rejection and partial failure retain safe observations with no second apply", async (t) => {
  const incomplete = ready({
    ready: false,
    loaded: false,
    provider_ready: false,
    seeded: false,
    changes: ["reload_configuration"],
    completed_stages: ["configured"],
  });
  const s = await setup(t, (req, res) => {
    if (req.path.endsWith("/apply"))
      send(res, 409, { message: "private-provider-secret", onboarding: incomplete });
    else send(res, 200, incomplete);
  });
  await assert.rejects(s.run("apply", { expectedPlan: fingerprint, apply: true }), (e) => {
    assert.equal(e.code, "conflict");
    assert.equal(e.details.onboarding.configured, true);
    assert.equal(e.details.readback.onboarding.loaded, false);
    assert.ok(!JSON.stringify(e).includes("private-provider-secret"));
    return true;
  });
  assert.equal(s.api.requests.filter((r) => r.path.endsWith("/apply")).length, 1);
});

test("unavailable apply readback cannot turn a possibly completed write into failure certainty", async (t) => {
  const s = await setup(t, (req, res) =>
    send(res, req.method === "POST" ? 503 : 500, { message: "private diagnostic" }),
  );
  await assert.rejects(s.run("apply", { expectedPlan: fingerprint, apply: true }), (e) => {
    assert.equal(e.code, "outcome_unknown");
    assert.equal(e.details.readback.status, "unavailable");
    assert.equal(e.details.writeAttempts, 1);
    return true;
  });
  assert.equal(s.api.requests.length, 2);
});

test("incomplete status and incomplete apply are non-success with explicit persisted and loaded facts", async (t) => {
  const incomplete = ready({
    ready: false,
    loaded: false,
    provider_ready: false,
    seeded: false,
    completed_stages: ["configured"],
  });
  const s = await setup(t, (_req, res) => send(res, 200, incomplete));
  for (const mode of ["status", "apply"])
    await assert.rejects(s.run(mode, { expectedPlan: fingerprint, apply: true }), (e) => {
      assert.equal(e.code, "pending");
      assert.equal(e.details.onboarding.configured, true);
      assert.equal(e.details.onboarding.loaded, false);
      return true;
    });
  assert.equal(s.api.requests.length, 2);
});

test("read-only plan transport failure never reports an unknown write", async (t) => {
  const s = await setup(t, (_req, res) => res.destroy());
  await assert.rejects(s.run("plan"), (e) => e.code === "unavailable");
  assert.equal(s.api.requests.length, 1);
  assert.ok(s.api.requests.every((r) => r.path.endsWith("/plan")));
});

test("wrong repository and contradictory ready reports cannot claim a completed apply", async (t) => {
  for (const bad of [
    ready({ repository: "other/project" }),
    ready({ loaded: false }),
    { status: "ok" },
  ]) {
    const s = await setup(t, (req, res) => send(res, 200, req.method === "POST" ? bad : ready()));
    await assert.rejects(
      s.run("apply", { expectedPlan: fingerprint, apply: true }),
      (e) => e.code === "outcome_unknown",
    );
    assert.deepEqual(
      s.api.requests.map((r) => r.method),
      ["POST", "GET"],
    );
  }
});

test("input conflicts fail before reading credentials or contacting the server", async (t) => {
  const s = await setup(t, (_req, res) => send(res, 500, {}));
  for (const input of [
    { host: "ags.example.test" },
    { repository: "team/project" },
    { host: "ags.example.test", repository: "team/../project" },
    { forgejoRepository: "https://provider.example.test/project" },
    { requiredChecks: ["check", "check"] },
    { requiredChecks: [" "] },
    { mergeMethod: "merge" },
  ])
    await assert.rejects(s.run("plan", input));
  await assert.rejects(s.run("apply", { expectedPlan: "\n", apply: true }));
  assert.equal(s.requests.length, 0);
  assert.ok(s.processes.every((p) => p.args[0] !== "auth"));
});

test("onboarding discovery exposes bounded companion commands without restoring repo creation", async (t) => {
  const f = fixture(t);
  for (const [name, risk] of [
    ["plan", "read"],
    ["apply", "write"],
    ["status", "read"],
  ]) {
    const result = await call(f, "schema", { command: `onboarding.${name}` });
    assert.equal(result.result.data.commands[0].risk, risk);
  }
  await assert.rejects(call(f, "repo.create"), (e) => e.code === "invalid_input");
});

test("onboarding plan attaches actionable hints for Forgejo CI and visibility blockers and preserves allowlisted serverCode", async (t) => {
  const s = await setup(t, (request, res) => {
    if (request.path === "/api/ext/v1/repos/team/missing/onboarding/plan") {
      return send(res, 404, { code: "not_found", message: "Repository not found" });
    }
    return send(res, 200, {
      ...ready({
        ready: false,
        blockers: ["forgejo_ci_backend_required", "native_provider_visibility_policy_conflict"],
        changes: [],
        fingerprint: "",
      }),
    });
  });
  const planned = await s.run("plan", { mergeMethod: "rebase", requiredChecks: [] });
  assert.equal(planned.planned, true);
  assert.equal(planned.hints.length, 2);
  await assert.rejects(
    s.run("plan", {
      host: "ags.example.test",
      repository: "team/missing",
      mergeMethod: "rebase",
      requiredChecks: [],
    }),
    (e) => e.code === "unsupported" && e.details?.serverCode === "not_found",
  );
});

test("collaborator grant plans without network and sends PUT /api/ext/v1/.../collaborators/<user> on --apply", async (t) => {
  const s = await setup(t, (request, res) => {
    if (
      request.method === "PUT" &&
      request.path === "/api/ext/v1/repos/team/project/collaborators/alice"
    ) {
      return send(res, 200, {
        schema: "ags.collaborator-grant.v1",
        repository: "team/project",
        username: "alice",
        permission: "admin",
        granted: true,
      });
    }
    return send(res, 403, { code: "forbidden", message: "secret-should-not-reflect" });
  });
  const dry = await s.grant({
    host: "ags.example.test",
    repository: "team/project",
    user: "alice",
    permission: "admin",
  });
  assert.equal(dry.planned, true);
  assert.equal(s.requests.length, 0);

  const applied = await s.grant({
    host: "ags.example.test",
    repository: "team/project",
    user: "alice",
    permission: "admin",
    apply: true,
  });
  assert.equal(applied.granted, true);
  assert.equal(s.requests.length, 1);
  assert.equal(s.requests[0].method, "PUT");
  assert.deepEqual(s.requests[0].body, { permission: "admin" });

  await assert.rejects(
    s.grant({
      host: "ags.example.test",
      repository: "team/project",
      user: "bob",
      permission: "write",
      apply: true,
    }),
    (e) =>
      e.code === "denied" &&
      e.details?.serverCode === "forbidden" &&
      !JSON.stringify(e).includes("secret-should-not-reflect"),
  );
});
