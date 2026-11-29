#!/usr/bin/env node
import { pathToFileURL } from "node:url";

const packageName = "@yoyooyoooyoooo/agsx";
const audience = "npm:registry.npmjs.org";
const repository = "yoyooyooo/agsx";
const workflowRef = repository + "/.github/workflows/publish.yml@refs/heads/main";
const exchangeUrl =
  "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@yoyooyoooyoooo%2fagsx";
const responseLimit = 64 * 1024;
const expectedClaims = {
  iss: "https://token.actions.githubusercontent.com",
  aud: audience,
  repository,
  ref: "refs/heads/main",
  workflow_ref: workflowRef,
  environment: "npm-publish",
  runner_environment: "github-hosted",
};
const publicErrorCodes = new Set([
  "E400",
  "E401",
  "E403",
  "E404",
  "E409",
  "E429",
  "E500",
  "E502",
  "E503",
  "E504",
  "ENEEDAUTH",
  "EOTP",
]);

// Only fixed labels leave this boundary. Upstream messages can contain credentials.
function rejection(body) {
  const code = body?.code ?? body?.error?.code;
  const message = [body?.message, body?.error, body?.error?.message]
    .filter((value) => typeof value === "string")
    .join(" ")
    .toLowerCase();
  let hint = "unclassified";
  if (/(?:trusted publisher|trust configuration)/.test(message) && /expir/.test(message))
    hint = "publisher_expiry_reported";
  else if (/claim/.test(message) && /mismatch|invalid|does not match/.test(message))
    hint = "claim_mismatch_reported";
  else if (
    /(?:trusted publisher|trust configuration)/.test(message) &&
    /not found|missing|no matching/.test(message)
  )
    hint = "publisher_missing_reported";
  else if (/package not found/.test(message)) hint = "package_not_found_reported";
  return { code: publicErrorCodes.has(code) ? code : "remote_rejected", hint };
}

async function request(fetch, url, method, authorization) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: "Bearer " + authorization, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { http_status: null, code: "transport_failed" };
  }
  const http_status = response.status;
  if (http_status >= 300 && http_status < 400) {
    await response.body?.cancel().catch(() => {});
    return { http_status, code: "redirect_refused" };
  }
  let reader;
  try {
    reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > responseLimit) {
        await reader.cancel();
        return { http_status, code: "response_too_large" };
      }
      chunks.push(chunk.value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body))
      return { http_status, code: "invalid_response" };
    return { http_status, body };
  } catch {
    await reader?.cancel().catch(() => {});
    return { http_status, code: "invalid_response" };
  } finally {
    reader?.releaseLock();
  }
}

// This is a maintainer diagnostic, not an alternative publisher. No npm config,
// credential file, subprocess, package upload or token persistence is involved.
export async function diagnoseOidc({ env = process.env, fetch = globalThis.fetch } = {}) {
  const report = {
    schema: "agsx.oidc-diagnostic.v1",
    package: packageName,
    context: "rejected",
    github_id_token: { state: "not_attempted", http_status: null },
    npm_exchange: { state: "not_attempted", http_status: null },
  };
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !== workflowRef ||
    env.GITHUB_JOB !== "diagnose_oidc" ||
    Boolean(env.AGSX_DIAGNOSTIC_TAG)
  )
    return report;
  report.context = "accepted";

  let idTokenUrl;
  try {
    idTokenUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    if (
      idTokenUrl.protocol !== "https:" ||
      !idTokenUrl.hostname.endsWith(".actions.githubusercontent.com") ||
      idTokenUrl.port ||
      idTokenUrl.username ||
      idTokenUrl.password ||
      idTokenUrl.hash ||
      !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    )
      throw new Error();
    idTokenUrl.searchParams.set("audience", audience);
  } catch {
    report.github_id_token = {
      state: "failed",
      http_status: null,
      code: "invalid_oidc_environment",
    };
    return report;
  }

  const identity = await request(fetch, idTokenUrl, "GET", env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  report.github_id_token = {
    state: "failed",
    http_status: identity.http_status,
    ...(identity.code ? { code: identity.code } : {}),
  };
  if (identity.code) return report;
  if (identity.http_status !== 200) {
    Object.assign(report.github_id_token, rejection(identity.body));
    return report;
  }
  let idToken = identity.body.value;
  delete identity.body.value;
  let claims;
  try {
    if (
      typeof idToken !== "string" ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(idToken)
    )
      throw new Error();
    claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new Error();
  } catch {
    idToken = undefined;
    report.github_id_token.code = "invalid_id_token";
    return report;
  }

  // These decoded claims are diagnostics; npm performs signature verification.
  // Unexpected values and extra claims are never reflected into logs.
  const mismatches = Object.keys(expectedClaims).filter(
    (key) => claims[key] !== expectedClaims[key],
  );
  report.claims = Object.fromEntries(
    Object.entries(expectedClaims).map(([key, expected]) => [
      key,
      claims[key] === expected ? expected : "unexpected",
    ]),
  );
  for (const key of ["repository_id", "repository_owner_id"]) {
    if (typeof claims[key] === "string" && /^\d{1,20}$/.test(claims[key]))
      report.claims[key] = claims[key];
  }
  report.claims.subject =
    claims.sub === "repo:" + repository + ":environment:npm-publish"
      ? "repository_environment"
      : "custom_or_immutable";
  if (mismatches.length) {
    idToken = undefined;
    report.github_id_token.code = "claim_mismatch";
    report.github_id_token.mismatches = mismatches;
    return report;
  }
  report.github_id_token.state = "accepted";
  const exchange = await request(fetch, exchangeUrl, "POST", idToken);
  idToken = undefined;
  report.npm_exchange = {
    state: "failed",
    http_status: exchange.http_status,
    ...(exchange.code ? { code: exchange.code } : {}),
  };
  if (exchange.code) return report;
  if (exchange.http_status !== 200 && exchange.http_status !== 201) {
    Object.assign(report.npm_exchange, rejection(exchange.body));
    return report;
  }
  const receivedToken =
    exchange.body.token_type === "oidc" &&
    typeof exchange.body.token === "string" &&
    exchange.body.token.length > 0;
  // Discard the credential without using, printing, returning or saving it.
  delete exchange.body.token;
  if (!receivedToken) report.npm_exchange.code = "invalid_response";
  else report.npm_exchange.state = "accepted";
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const report = await diagnoseOidc();
    process.stdout.write(JSON.stringify(report) + "\n");
    process.exitCode = report.npm_exchange.state === "accepted" ? 0 : 1;
  } catch {
    // Never serialize an exception from credential handling or HTTP.
    process.stdout.write(
      JSON.stringify({
        schema: "agsx.oidc-diagnostic.v1",
        package: packageName,
        code: "diagnostic_failed",
      }) + "\n",
    );
    process.exitCode = 1;
  }
}
