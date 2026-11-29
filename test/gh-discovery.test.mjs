import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { child, fixture } from "./helpers.mjs";

const systemPaths = ["/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh"];

function executable(path, label) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, "#!/bin/sh\nprintf '%s\\n' 'gh version 2.101.0 (" + label + ")'\n", {
    mode: 0o700,
  });
  return path;
}

function discovery(t) {
  const f = fixture(t);
  const config = join(f.root, "gh-config");
  mkdirSync(config, { mode: 0o700 });
  const paths = {
    user: executable(join(f.root, ".local", "bin", "gh"), "user"),
    flag: executable(join(f.root, "flag-gh"), "flag"),
    environment: executable(join(f.root, "environment-gh"), "environment"),
    pathOnly: executable(join(f.root, "path-bin", "gh"), "path-only"),
    systems: systemPaths.map((_, index) =>
      executable(join(f.root, "system-" + index, "gh"), "system-" + index),
    ),
  };

  async function run({ systems = [], env = {}, args = [] } = {}) {
    const preload = join(f.root, "system-availability.mjs");
    // Only host installation locations are substituted. The bundled CLI still
    // selects the executable and really spawns it; no auth or network is used.
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import os from "node:os";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const locations = new Map(" +
          JSON.stringify(
            systemPaths.map((path, index) => [
              path,
              systems.includes(index) ? paths.systems[index] : null,
            ]),
          ) +
          ");",
        "const access = fs.accessSync, realpath = fs.realpathSync;",
        "fs.accessSync = (path, mode) => {",
        "  if (!locations.has(path)) return access(path, mode);",
        "  const actual = locations.get(path);",
        '  if (actual === null) throw Object.assign(new Error("fixture absent"), { code: "ENOENT" });',
        "  return access(actual, mode);",
        "};",
        "fs.realpathSync = (path, options) => realpath(locations.get(path) ?? path, options);",
        "os.homedir = () => " + JSON.stringify(f.root) + ";",
        "syncBuiltinESMExports();",
      ].join("\n"),
      { mode: 0o600 },
    );
    const result = await child(
      process.execPath,
      [
        "--import",
        preload,
        resolve(".test-build/candidate/dist/cli.js"),
        "doctor",
        "--gh-config",
        config,
        ...args,
      ],
      { cwd: f.cwd, env: { ...f.env, PATH: dirname(paths.pathOnly), ...env } },
    );
    assert.equal(result.stderr, "");
    return { ...result, output: JSON.parse(result.stdout) };
  }
  return { ...f, paths, run };
}

function selected(result, path, label) {
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.output.status, "ok");
  assert.equal(result.output.data.officialGh.path, path);
  assert.equal(result.output.data.officialGh.version, "gh version 2.101.0 (" + label + ")");
  assert.deepEqual(result.output.data.network, { checked: false });
}

test("bundled doctor consumes the executable in the standard user prefix", async (t) => {
  const f = discovery(t);
  selected(await f.run(), f.paths.user, "user");
  selected(await f.run({ env: { HOME: undefined } }), f.paths.user, "user");
});

test("system installation priority stays ahead of the user prefix", async (t) => {
  const f = discovery(t);
  for (const systems of [[0, 1, 2], [1, 2], [2]]) {
    const first = systems[0];
    selected(await f.run({ systems }), f.paths.systems[first], "system-" + first);
  }
});

test("explicit flag and environment choices retain priority over every default", async (t) => {
  const f = discovery(t);
  const env = { AGSX_GH: f.paths.environment };
  selected(
    await f.run({ systems: [0, 1, 2], env, args: ["--gh", f.paths.flag] }),
    f.paths.flag,
    "flag",
  );
  selected(await f.run({ systems: [0, 1, 2], env }), f.paths.environment, "environment");
  selected(
    await f.run({ env: { HOME: "relative", AGSX_GH: f.paths.environment } }),
    f.paths.environment,
    "environment",
  );
});

test("an unavailable explicit choice never falls back to another executable", async (t) => {
  const f = discovery(t);
  const missing = join(f.root, "missing-gh");
  for (const input of [
    { args: ["--gh", missing], env: { AGSX_GH: f.paths.environment } },
    { env: { AGSX_GH: missing } },
  ]) {
    const result = await f.run({ systems: [0, 1, 2], ...input });
    assert.equal(result.code, 3, result.stdout);
    assert.equal(result.output.error.code, "unsupported");
  }
});

test("default discovery rejects invalid HOME before a cwd executable can be selected", async (t) => {
  const f = discovery(t);
  for (const home of [
    "",
    "relative-home",
    ".",
    join(f.root, "invalid\nhome"),
    join(f.root, "invalid\thome"),
    join(f.root, "invalid\u007fhome"),
  ]) {
    executable(resolve(f.cwd, home, ".local", "bin", "gh"), "unsafe-home");
    const result = await f.run({ env: { HOME: home } });
    assert.equal(result.code, 3, result.stdout);
    assert.equal(result.output.error.code, "config_error");
  }
});

test("default discovery does not scan PATH when known executables are unavailable", async (t) => {
  const f = discovery(t);
  chmodSync(f.paths.user, 0o600);
  const result = await f.run();
  assert.equal(result.code, 3, result.stdout);
  assert.equal(result.output.error.code, "unsupported");
});
