import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import {
  offerQuery, vramFloorMb, countryOf, forkReason, newLabels, instanceLabelFor, runnerLabelFor, parseInstanceLabel,
  packOnstart, renderBootstrap,
} from "../src/lib.mjs";

const repo = "acme/kernels";

test("offer query converts GB to MB and only adds optional filters when set", () => {
  const base = { gpuNames: [], numGpus: "1", minVramGb: "24", minReliability: "0.98", verified: true, maxPrice: "", minInetDown: "500", diskGb: "40" };
  const q = offerQuery(base);
  assert.deepEqual(q.gpu_ram, { gte: 22609 });
  assert.equal(q.gpu_name, undefined, "no gpu filter when none given");
  assert.equal(q.dph_total, undefined, "no price cap when max-price is empty");
  assert.deepEqual(q.verified, { eq: true });
  const q2 = offerQuery({ ...base, gpuNames: ["RTX 4090"], maxPrice: "0.5", verified: false });
  assert.deepEqual(q2.gpu_name, { in: ["RTX 4090"] });
  assert.deepEqual(q2.dph_total, { lte: 0.5 });
  assert.equal(q2.verified, undefined);
});

// gpu_ram values as live Vast offers report them (vastai search offers --raw, 2026-12-15).
const sold = {
  16: { "RTX 4060 Ti": 16380, "RTX 4080": 16376, "RTX 5080": 16303, "RTX A4000 (ECC on)": 15352, "Tesla T4": 15360 },
  24: { "RTX 4090": 24564, "RTX 3090": 24576, "RTX PRO 4000": 24467, "L4": 23034, "A10": 23028 },
  32: { "RTX 5090": 32607, "RTX PRO 4500": 32623, "RTX 5000Ada": 32760, "Tesla V100S": 32768 },
  48: { "RTX A6000": 49140, "RTX 6000Ada": 49140, "L40S": 46068, "A40": 46068, "Q RTX 8000": 46080 },
  80: { "H100 SXM": 81559, "A100 SXM4": 81920 },
  192: { "B200": 183359 },
};

for (const [gb, cards] of Object.entries(sold)) {
  test(`min-vram-gb ${gb} matches every card sold as ${gb} GB`, () => {
    const floor = offerQuery({ gpuNames: [], numGpus: "1", minVramGb: gb, minReliability: "0.98", verified: true, maxPrice: "", minInetDown: "500", diskGb: "40" }).gpu_ram.gte;
    for (const [card, mb] of Object.entries(cards)) assert.ok(mb >= floor, `${card} at ${mb} MB should match min-vram-gb ${gb} (floor ${floor})`);
  });
}

test("min-vram-gb still shuts out the next size down", () => {
  const smaller = [
    [12, "RTX 2080 Ti 11 GB", 11264],
    [16, "RTX 3060 12 GB", 12288],
    [24, "RTX 2080 Ti 22 GB", 22528],
    [24, "RTX 4000Ada 20 GB", 20475],
    [32, "RTX 4090 24 GB", 24564],
    [48, "A100 40 GB", 40960],
    [80, "A100 64 GB", 65536],
  ];
  for (const [gb, card, mb] of smaller) assert.ok(mb < vramFloorMb(gb), `${card} at ${mb} MB should not match min-vram-gb ${gb}`);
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
  assert.match(forkReason("pull_request", { pull_request: { head: {} } }, repo), /deleted or unknown fork/);
  assert.match(forkReason("workflow_run", { workflow_run: { head_repository: { full_name: "mallory/kernels" } } }, repo), /fork/);
  assert.equal(forkReason("push", {}, repo), null);
  assert.equal(forkReason("workflow_dispatch", { inputs: {} }, repo), null);
});

test("every pull request event from a fork is refused", () => {
  const fork = { pull_request: { head: { repo: { full_name: "mallory/kernels" } } } };
  const same = { pull_request: { head: { repo: { full_name: repo } } } };
  for (const ev of ["pull_request", "pull_request_target", "pull_request_review", "pull_request_review_comment"]) {
    assert.match(forkReason(ev, fork, repo), /mallory\/kernels/, ev);
    assert.equal(forkReason(ev, same, repo), null, ev);
    assert.match(forkReason(ev, {}, repo), /unknown fork/, `${ev} with an unreadable payload`);
  }
  assert.match(forkReason("workflow_run", { workflow_run: { head_repository: null } }, repo), /deleted or unknown fork/);
  assert.equal(forkReason("workflow_run", { workflow_run: { head_repository: { full_name: repo } } }, repo), null);
});

test("check_run, check_suite and status are refused unless the commit is shown to be from this repo", () => {
  const prTo = (r) => ({ head: { repo: { url: `https://api.github.com/repos/${r}` } } });
  for (const ev of ["check_run", "check_suite"]) {
    const wrap = (suite) => (ev === "check_suite" ? { check_suite: suite } : { check_run: { check_suite: suite } });
    assert.equal(forkReason(ev, wrap({ pull_requests: [prTo(repo)] }), repo), null, `${ev} on a same-repo pull request`);
    assert.equal(forkReason(ev, wrap({ head_repository: { full_name: repo } }), repo), null, ev);
    assert.match(forkReason(ev, wrap({ head_repository: { full_name: "mallory/kernels" } }), repo), /fork mallory\/kernels/, ev);
    assert.match(forkReason(ev, wrap({ pull_requests: [] }), repo), /could not be determined/, `${ev} with no pull request (as for a fork)`);
    assert.match(forkReason(ev, wrap({ pull_requests: [prTo(repo), prTo("mallory/kernels")] }), repo), /could not be determined/, ev);
    assert.match(forkReason(ev, {}, repo), /could not be determined/, `${ev} with an unreadable payload`);
  }
  assert.equal(forkReason("status", { branches: [{ name: "main" }] }, repo), null);
  assert.match(forkReason("status", { branches: [] }, repo), /no branch of this repository/);
  assert.match(forkReason("status", {}, repo), /no branch of this repository/);
});

test("issue_comment on a pull request is checked against the looked-up head repo", () => {
  const onPr = { issue: { number: 7, pull_request: { url: "x" } } };
  assert.equal(forkReason("issue_comment", onPr, repo, repo), null);
  assert.match(forkReason("issue_comment", onPr, repo, "mallory/kernels"), /#7 from fork mallory\/kernels/);
  assert.match(forkReason("issue_comment", onPr, repo, null), /deleted fork/);
  assert.match(forkReason("issue_comment", onPr, repo, undefined), /could not be checked/);
  assert.equal(forkReason("issue_comment", { issue: { number: 8 } }, repo), null, "a comment on an issue runs no fork code");
});

test("runner and instance labels round-trip", () => {
  const l = newLabels(repo, "123456", "2");
  assert.match(l.runner, /^vast-123456-2-[0-9a-f]{6}$/);
  assert.equal(l.instance, `gha:${repo}:123456:2:${l.runner.split("-")[3]}`);
  assert.equal(instanceLabelFor(repo, l.runner), l.instance);
  assert.equal(runnerLabelFor(l.instance), l.runner);
  assert.throws(() => instanceLabelFor(repo, "ubuntu-latest"));
  assert.equal(runnerLabelFor("my-notebook"), null);
  assert.deepEqual(parseInstanceLabel(l.instance), { repo, runId: "123456", attempt: "2", rand: l.runner.split("-")[3] });
  assert.equal(parseInstanceLabel(null), null);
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
