import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import {
  offerQuery, countryOf, forkReason, newLabels, instanceLabelFor, runnerLabelFor,
  packOnstart, renderBootstrap,
} from "../src/lib.mjs";

const repo = "acme/kernels";

test("offer query converts GB to MB and only adds optional filters when set", () => {
  const base = { gpuNames: [], numGpus: "1", minVramGb: "24", minReliability: "0.98", verified: true, maxPrice: "", minInetDown: "500", diskGb: "40" };
  const q = offerQuery(base);
  assert.deepEqual(q.gpu_ram, { gte: 24576 });
  assert.equal(q.gpu_name, undefined, "no gpu filter when none given");
  assert.equal(q.dph_total, undefined, "no price cap when max-price is empty");
  assert.deepEqual(q.verified, { eq: true });
  const q2 = offerQuery({ ...base, gpuNames: ["RTX 4090"], maxPrice: "0.5", verified: false });
  assert.deepEqual(q2.gpu_name, { in: ["RTX 4090"] });
  assert.deepEqual(q2.dph_total, { lte: 0.5 });
  assert.equal(q2.verified, undefined);
});

test("country code comes from the end of geolocation", () => {
  assert.equal(countryOf({ geolocation: "California, US" }), "US");
  assert.equal(countryOf({ geolocation: "China, CN" }), "CN");
  assert.equal(countryOf({ geolocation: "SE" }), "SE");
  assert.equal(countryOf({}), "");
});

test("fork pull requests are detected, same-repo ones are not", () => {
  const same = { pull_request: { head: { repo: { full_name: repo } } } };
  const fork = { pull_request: { head: { repo: { full_name: "mallory/kernels" } } } };
  assert.equal(forkReason("pull_request", same, repo), null);
  assert.match(forkReason("pull_request_target", fork, repo), /mallory\/kernels/);
  assert.match(forkReason("pull_request", { pull_request: { head: {} } }, repo), /deleted fork/);
  assert.match(forkReason("workflow_run", { workflow_run: { head_repository: { full_name: "mallory/kernels" } } }, repo), /fork/);
  assert.equal(forkReason("push", {}, repo), null);
  assert.equal(forkReason("workflow_dispatch", { inputs: {} }, repo), null);
});

test("runner and instance labels round-trip", () => {
  const l = newLabels(repo, "123456", "2");
  assert.match(l.runner, /^vast-123456-2-[0-9a-f]{6}$/);
  assert.equal(l.instance, `gha:${repo}:123456:2:${l.runner.split("-")[3]}`);
  assert.equal(instanceLabelFor(repo, l.runner), l.instance);
  assert.equal(runnerLabelFor(l.instance), l.runner);
  assert.throws(() => instanceLabelFor(repo, "ubuntu-latest"));
  assert.equal(runnerLabelFor("my-notebook"), null);
});

test("bootstrap renders, fits Vast's onstart limit, and is valid bash", () => {
  const tpl = readFileSync(new URL("../src/bootstrap.sh", import.meta.url), "utf8");
  const script = renderBootstrap(tpl, { RUNNER_URL: "https://example.com/r.tar.gz", RUNNER_SIZE: 228071396, MAX_SECS: 14400 });
  assert.ok(!/__[A-Z_]+__/.test(script), "no placeholder left");
  execFileSync("bash", ["-n"], { input: script });
  const packed = packOnstart(script);
  assert.ok(packed.length <= 4048, `onstart is ${packed.length} chars`);
  assert.throws(() => renderBootstrap("__NOPE__", {}));
});

test("long scripts are gzipped and still decode", () => {
  const long = "echo hi\n".repeat(1000);
  const packed = packOnstart(long);
  assert.ok(packed.length <= 4048);
  const b64 = packed.split(" ")[1];
  assert.equal(gunzipSync(Buffer.from(b64, "base64")).toString(), long);
});
