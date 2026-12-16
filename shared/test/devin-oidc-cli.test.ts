import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEVIN_OIDC_SCRIPT } from "../devin-oidc-cli";

const FAKE_CURL = `#!/usr/bin/env bash
echo "$@" >> "$CURL_CALLS_LOG"
beh=$(head -1 "$CURL_BEHAVIORS" 2>/dev/null || true)
tail -n +2 "$CURL_BEHAVIORS" > "$CURL_BEHAVIORS.tmp" 2>/dev/null && mv "$CURL_BEHAVIORS.tmp" "$CURL_BEHAVIORS"
case "$beh" in
  ok)
    printf '{"access_token":"tok"}\\n200'
    ;;
  http:*)
    rest="\${beh#http:}"
    printf '%s\\n%s' "\${rest#*:}" "\${rest%%:*}"
    ;;
  fail:*)
    rest="\${beh#fail:}"
    echo "\${rest#*:}" >&2
    exit "\${rest%%:*}"
    ;;
  *)
    echo "unexpected curl call: $*" >&2
    exit 99
    ;;
esac
`;

const FAKE_SLEEP = `#!/usr/bin/env bash
echo "$1" >> "$SLEEP_LOG"
`;

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[][];
  sleeps: string[];
}

function setup(): { dir: string; run: (behaviors: string[], args?: string[]) => RunResult } {
  const dir = mkdtempSync(join(tmpdir(), "devin-oidc-"));

  const script = join(dir, "devin-oidc");
  writeFileSync(script, DEVIN_OIDC_SCRIPT);
  chmodSync(script, 0o755);

  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, content] of [
    ["curl", FAKE_CURL],
    ["sleep", FAKE_SLEEP],
  ]) {
    writeFileSync(join(bin, name), content);
    chmodSync(join(bin, name), 0o755);
  }

  const iss = Buffer.from(JSON.stringify({ iss: "https://issuer.example" })).toString("base64url");
  const tokenFile = join(dir, "oidc_token");
  writeFileSync(tokenFile, `x.${iss}.y`);

  const callsLog = join(dir, "curl-calls.log");
  const behaviorsFile = join(dir, "curl-behaviors");
  const sleepLog = join(dir, "sleep-calls.log");

  const run = (behaviors: string[], args: string[] = []): RunResult => {
    writeFileSync(callsLog, "");
    writeFileSync(behaviorsFile, behaviors.join("\n") + "\n");
    writeFileSync(sleepLog, "");
    const result = spawnSync("bash", [script, "token", "--audience", "aud", ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        DEVIN_OIDC_TOKEN_FILE: tokenFile,
        CURL_CALLS_LOG: callsLog,
        CURL_BEHAVIORS: behaviorsFile,
        SLEEP_LOG: sleepLog,
      },
      encoding: "utf8",
    });
    const calls = readFileSync(callsLog, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.split(" "));
    const sleeps = readFileSync(sleepLog, "utf8").split("\n").filter((line) => line.length > 0);
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, calls, sleeps };
  };

  return { dir, run };
}

function callUrls(result: RunResult): string[] {
  return result.calls.map((args) => {
    const i = args.indexOf("POST");
    assert.ok(i >= 0 && i + 1 < args.length, `no -X POST <url> in curl args: ${args}`);
    return args[i + 1];
  });
}

test("a curl failure is retried and a later success prints the token", () => {
  const { run } = setup();
  const result = run(["fail:28:curl: (28) Resolving timed out after 5001 milliseconds", "ok"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "tok\n");
  assert.equal(result.calls.length, 2);
  assert.deepEqual(result.sleeps, ["1"]);
  assert.match(result.stderr, /retrying/);
});

test("three curl failures exhaust the retries", () => {
  const { run } = setup();
  const fail = "fail:28:curl: (28) Resolving timed out after 5001 milliseconds";
  const result = run([fail, fail, fail]);
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 3);
  assert.deepEqual(result.sleeps, ["1", "2"]);
  assert.match(result.stderr, /token exchange failed/);
  assert.match(result.stderr, /Resolving timed out/);
});

test("an HTTP 503 is retried", () => {
  const { run } = setup();
  const result = run(["http:503:{\"error\":\"unavailable\"}", "ok"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "tok\n");
  assert.equal(result.calls.length, 2);
});

test("an HTTP 400 is not retried", () => {
  const { run } = setup();
  const result = run(["http:400:{\"error\":\"bad\"}"]);
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.sleeps, []);
});

test("gitproxy fallback: the session-local proxy is tried once, the public one retries", () => {
  const { run } = setup();
  const result = run([
    "http:403:{\"error\":\"requires git proxy\"}",
    "fail:6:curl: (6) Could not resolve host: git-manager.local",
    "fail:28:curl: (28) Resolving timed out after 5001 milliseconds",
    "ok",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "tok\n");
  const urls = callUrls(result);
  assert.deepEqual(urls, [
    "https://issuer.example/api/oidc/token",
    "http://git-manager.local:7000/oidc/token",
    "https://git-manager.example/oidc/token",
    "https://git-manager.example/oidc/token",
  ]);
});

test("--exchange-url retries transient failures", () => {
  const { run } = setup();
  const result = run(["fail:28:curl: (28) Resolving timed out after 5001 milliseconds", "ok"], [
    "--exchange-url",
    "https://x.example/t",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "tok\n");
  assert.equal(result.calls.length, 2);
  assert.deepEqual(callUrls(result), ["https://x.example/t", "https://x.example/t"]);
});
