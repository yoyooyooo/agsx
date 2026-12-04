import { Effect, Schema } from "effect";
import { onboardingPolicyFields, type Input } from "../domain/commands.js";
import { attempt, invariant, problem, slug, repoPath, CliError } from "../domain/errors.js";
import { decode, hostname } from "../domain/model.js";
import { HttpTransport, type HttpResponse } from "../platform/http.js";
import { credential, originTarget, responseBody, target } from "./connection.js";

const optional = Schema.optionalKey;
const strings = Schema.Array(Schema.String);
const Report = Schema.Struct({
  schema: Schema.Literal("ags.repository-onboarding.v1"),
  repository: Schema.String,
  repository_id: Schema.Number,
  base_branch: Schema.String,
  source_sha: Schema.String,
  fingerprint: Schema.String,
  desired: Schema.Struct({
    forgejo_repository: optional(Schema.String),
    merge_method: optional(Schema.String),
    fast_forward_ack: optional(Schema.Boolean),
    ci_backend: optional(Schema.String),
    required_checks: optional(Schema.NullOr(strings)),
  }),
  configured: Schema.Boolean,
  loaded: Schema.Boolean,
  provider_ready: Schema.Boolean,
  seeded: Schema.Boolean,
  ready: Schema.Boolean,
  changes: strings,
  blockers: strings,
  remaining_steps: strings,
  completed_stages: strings,
});

function readReport(value: unknown, repository: string) {
  const report = Schema.decodeUnknownSync(Report, { onExcessProperty: "ignore" })(value);
  invariant(
    report.repository === repository,
    "Onboarding response names a different repository.",
    "conflict",
  );
  invariant(
    Number.isSafeInteger(report.repository_id) && report.repository_id > 0,
    "Onboarding response has no native repository identity.",
    "integrity_error",
  );
  invariant(
    report.fingerprint.length <= 256 && !/[\s\u0000]/.test(report.fingerprint),
    "Onboarding response has an invalid fingerprint.",
    "integrity_error",
  );
  invariant(
    report.source_sha === "" || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(report.source_sha),
    "Onboarding response has an invalid source commit.",
    "integrity_error",
  );
  if (report.ready) {
    invariant(
      report.configured &&
        report.loaded &&
        report.provider_ready &&
        report.seeded &&
        report.blockers.length === 0 &&
        report.source_sha.length > 0,
      "Onboarding response claims readiness without its required facts.",
      "integrity_error",
    );
  }
  return report;
}

function reportResponse(response: HttpResponse, repository: string, write = false) {
  if (response.status === 200) return readReport(response.body, repository);
  let observed: ReturnType<typeof readReport> | undefined;
  try {
    const body = response.body;
    if (body !== null && typeof body === "object" && "onboarding" in body)
      observed = readReport(body.onboarding, repository);
  } catch {
    /* Unverified remote diagnostics cannot enter the public result. */
  }
  if (write && response.status >= 500)
    throw problem(
      "outcome_unknown",
      "The server could not prove the apply outcome. Read back the exact repository before another apply.",
      "onboarding_apply_status",
      {
        status: response.status,
        ...(observed ? { onboarding: observed } : {}),
      },
    );
  try {
    responseBody(response);
  } catch (error) {
    if (error instanceof CliError)
      throw problem(error.code, error.message, error.stage, {
        ...error.details,
        status: response.status,
        ...(observed ? { onboarding: observed } : {}),
      });
    throw error;
  }
  throw problem("unsupported", "Unexpected onboarding response.", "onboarding_response");
}

function blockerHints(blockers: readonly string[]): string[] {
  const hints: string[] = [];
  if (blockers.includes("forgejo_ci_backend_required")) {
    hints.push(
      "Pass --ci-backend <configured-forgejo-backend> matching the server Forgejo CI backend.",
    );
  }
  if (blockers.includes("native_provider_visibility_policy_conflict")) {
    hints.push(
      "Repository visibility conflicts with server forgejo.private_repos policy; make the repository private or enable forgejo.allow_public_repos on the server.",
    );
  }
  return hints;
}

function policy(input: Input) {
  const value = decode(Schema.Struct(onboardingPolicyFields), {
    ...(input.forgejoRepository !== undefined
      ? { forgejoRepository: input.forgejoRepository }
      : {}),
    ...(input.mergeMethod !== undefined ? { mergeMethod: input.mergeMethod } : {}),
    ...(input.fastForwardAck !== undefined ? { fastForwardAck: input.fastForwardAck } : {}),
    ...(input.ciBackend !== undefined ? { ciBackend: input.ciBackend } : {}),
    ...(input.requiredChecks !== undefined ? { requiredChecks: input.requiredChecks } : {}),
  });
  if (value.forgejoRepository !== undefined) slug(value.forgejoRepository);
  if (value.ciBackend !== undefined)
    invariant(
      value.ciBackend.length > 0 &&
        value.ciBackend.length <= 128 &&
        value.ciBackend.trim() === value.ciBackend &&
        !/[\r\n\u0000]/.test(value.ciBackend),
      "CI backend must name a configured server backend.",
    );
  if (value.requiredChecks !== undefined)
    invariant(
      value.requiredChecks.length <= 100 &&
        value.requiredChecks.every(
          (check) =>
            check.length > 0 &&
            check.length <= 256 &&
            check.trim() === check &&
            !/[\r\n\u0000]/.test(check),
        ) &&
        new Set(value.requiredChecks).size === value.requiredChecks.length,
      "Required checks must be unique bounded check names; use [] only for an explicitly empty policy.",
    );
  return {
    ...(value.forgejoRepository !== undefined
      ? { forgejo_repository: value.forgejoRepository }
      : {}),
    ...(value.mergeMethod !== undefined ? { merge_method: value.mergeMethod } : {}),
    ...(value.fastForwardAck !== undefined ? { fast_forward_ack: value.fastForwardAck } : {}),
    ...(value.ciBackend !== undefined ? { ci_backend: value.ciBackend } : {}),
    ...(value.requiredChecks !== undefined ? { required_checks: value.requiredChecks } : {}),
  };
}

export const onboarding = (input: Input, mode: "plan" | "apply" | "status") =>
  Effect.gen(function* () {
    const parsed = yield* attempt("onboarding_input", () => {
      invariant(
        (input.host === undefined) === (input.repository === undefined),
        "Supply both --host and --repository, or omit both to use origin.",
      );
      const repository = input.repository === undefined ? undefined : slug(input.repository);
      if (mode === "apply")
        invariant(
          typeof input.expectedPlan === "string" &&
            input.expectedPlan.length > 0 &&
            input.expectedPlan.length <= 256 &&
            !/[\s\u0000]/.test(input.expectedPlan),
          "Apply requires the exact fingerprint from an onboarding plan.",
        );
      return { repository, policy: policy(input), expectedPlan: input.expectedPlan };
    });
    if (mode === "apply" && !input.apply) {
      const local =
        typeof input.host === "string"
          ? yield* attempt("onboarding_target", () => ({
              host: hostname(input.host),
              repository: slug(parsed.repository),
            }))
          : yield* originTarget(input);
      return {
        planned: true,
        host: local.host,
        repository: local.repository,
        expectedPlan: parsed.expectedPlan,
        requested: parsed.policy,
        writes: false,
        next: "Use onboarding plan to inspect current facts; add --apply only for the reviewed fingerprint.",
      };
    }
    const selected = yield* target(input);
    const repository = yield* attempt("onboarding_target", () =>
      slug(parsed.repository ?? selected.repository),
    );
    const rt = yield* credential(input, selected.host),
      http = yield* HttpTransport;
    const path = `/api/ext/v1/repos/${repoPath(repository)}/onboarding`;
    const common = {
      endpoint: selected.endpoint,
      credential: rt.token,
      maxBytes: 512 * 1024,
      ...(rt.caFile ? { caFile: rt.caFile } : {}),
    };
    const readStatus = () =>
      Effect.gen(function* () {
        const response = yield* http.request({ ...common, path, method: "GET", timeoutMs: 30_000 });
        return yield* attempt("onboarding_status", () => reportResponse(response, repository));
      });
    if (mode === "status") {
      const report = yield* readStatus();
      if (!report.ready)
        return yield* Effect.fail(
          problem(
            "pending",
            "Repository onboarding is incomplete. Inspect the reported facts and plan the remaining changes.",
            "onboarding_status",
            { onboarding: report },
          ),
        );
      return report;
    }
    if (mode === "plan") {
      const response = yield* http
        .request({
          ...common,
          path: path + "/plan",
          method: "POST",
          body: parsed.policy,
          timeoutMs: 60_000,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.fail(
              error.code === "outcome_unknown"
                ? problem(
                    "unavailable",
                    "The read-only onboarding plan could not be obtained; no apply was sent.",
                    "onboarding_plan",
                  )
                : error,
            ),
          ),
        );
      const report = yield* attempt("onboarding_plan", () => reportResponse(response, repository));
      const hints = blockerHints(report.blockers);
      return { ...report, planned: true, ...(hints.length > 0 ? { hints } : {}) };
    }
    const applyOnce = Effect.gen(function* () {
      const response = yield* http.request({
        ...common,
        path: path + "/apply",
        method: "POST",
        body: { ...parsed.policy, expected_plan: parsed.expectedPlan },
        timeoutMs: 120_000,
      });
      return yield* attempt("onboarding_apply_response", () => {
        try {
          return reportResponse(response, repository, true);
        } catch (error) {
          if (response.status !== 200) throw error;
          throw problem(
            "outcome_unknown",
            "The apply response could not prove its result. Read back the exact repository before another apply.",
            "onboarding_apply_response",
          );
        }
      });
    });
    const result = yield* applyOnce.pipe(
      Effect.catch((error: CliError) =>
        Effect.gen(function* () {
          const readback = yield* readStatus().pipe(
            Effect.map((report) => ({ status: "observed", onboarding: report })),
            Effect.catch((readError) =>
              Effect.succeed({ status: "unavailable", code: readError.code }),
            ),
          );
          return yield* Effect.fail(
            problem(error.code, error.message, error.stage, {
              ...error.details,
              repository,
              expectedPlan: parsed.expectedPlan,
              writeAttempts: 1,
              readback,
              next: "Read a fresh onboarding plan with the same policy. Do not blindly replay this apply.",
            }),
          );
        }),
      ),
    );
    if (!result.ready)
      return yield* Effect.fail(
        problem(
          "pending",
          "The server returned incomplete onboarding; no write was replayed.",
          "onboarding_apply",
          { onboarding: result, writeAttempts: 1 },
        ),
      );
    return result;
  });
