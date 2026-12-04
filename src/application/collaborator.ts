import { Effect, Schema } from "effect";
import type { Input } from "../domain/commands.js";
import { attempt, invariant, problem, repoPath, slug, CliError } from "../domain/errors.js";
import { hostname } from "../domain/model.js";
import { HttpTransport } from "../platform/http.js";
import { credential, originTarget, responseBody, target } from "./connection.js";

const GrantResult = Schema.Struct({
  schema: Schema.Literal("ags.collaborator-grant.v1"),
  repository: Schema.String,
  username: Schema.String,
  permission: Schema.String,
  granted: Schema.Boolean,
});

const USER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const grantCollaborator = (input: Input) =>
  Effect.gen(function* () {
    const parsed = yield* attempt("collaborator_input", () => {
      invariant(
        (input.host === undefined) === (input.repository === undefined),
        "Supply both --host and --repository, or omit both to use origin.",
      );
      const repository = input.repository === undefined ? undefined : slug(input.repository);
      const user = typeof input.user === "string" ? input.user.trim() : "";
      invariant(USER_PATTERN.test(user), "Collaborator username must be a valid AGS login.");
      const permission =
        typeof input.permission === "string" && input.permission.trim().length > 0
          ? input.permission.trim()
          : "write";
      invariant(
        ["read", "triage", "write", "maintain", "admin", "pull", "push"].includes(permission),
        "Permission must be one of read, triage, write, maintain, or admin.",
      );
      return { repository, user, permission };
    });
    if (!input.apply) {
      const local =
        typeof input.host === "string"
          ? yield* attempt("collaborator_target", () => ({
              host: hostname(input.host),
              repository: slug(parsed.repository),
            }))
          : yield* originTarget(input);
      return {
        planned: true,
        host: local.host,
        repository: local.repository,
        user: parsed.user,
        permission: parsed.permission,
        writes: false,
        next: "Add --apply to grant direct collaborator access on the selected AGS repository.",
      };
    }
    const selected = yield* target(input);
    const repository = yield* attempt("collaborator_target", () =>
      slug(parsed.repository ?? selected.repository),
    );
    const rt = yield* credential(input, selected.host),
      http = yield* HttpTransport;
    const response = yield* http.request({
      endpoint: selected.endpoint,
      credential: rt.token,
      path: `/api/ext/v1/repos/${repoPath(repository)}/collaborators/${encodeURIComponent(parsed.user)}`,
      method: "PUT",
      body: { permission: parsed.permission },
      timeoutMs: 30_000,
      maxBytes: 64 * 1024,
      ...(rt.caFile ? { caFile: rt.caFile } : {}),
    });
    return yield* attempt("collaborator_grant", () => {
      if (response.status >= 500)
        throw problem(
          "outcome_unknown",
          "The server could not prove the collaborator grant outcome. Read back collaborators before retrying.",
          "collaborator_grant_status",
          { status: response.status },
        );
      const body = responseBody(response);
      const decoded = Schema.decodeUnknownSync(GrantResult, { onExcessProperty: "ignore" })(body);
      invariant(
        decoded.repository === repository && decoded.username === parsed.user && decoded.granted,
        "Collaborator grant response did not confirm the requested repository and user.",
        "integrity_error",
      );
      return decoded;
    }).pipe(
      Effect.catch((error) =>
        Effect.fail(
          error instanceof CliError
            ? error
            : problem(
                "integrity_error",
                "Unexpected collaborator grant response.",
                "collaborator_grant",
              ),
        ),
      ),
    );
  });
