import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start, stop, janitor, waitOnline } from "../src/modes.mjs";

const repo = "acme/kernels";
const dir = mkdtempSync(join(tmpdir(), "vgr-test-"));
process.env.GITHUB_OUTPUT = join(dir, "output");
process.env.GITHUB_STEP_SUMMARY = join(dir, "summary");

function withInputs(inputs) {
  for (const k of Object.keys(process.env)) if (k.startsWith("INPUT_")) delete process.env[k];
  for (const [k, v] of Object.entries(inputs)) process.env[`INPUT_${k.toUpperCase()}`] = String(v);
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, "");
  writeFileSync(process.env.GITHUB_OUTPUT, "");
}

const httpError = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...extra });

function fakeVast(instances = []) {
  const v = {
    instances,
    destroyed: [],
    created: [],
    destroyErrors: {},
    offers: [],
    createBehavior: null,
    async list(label) { return v.instances.filter((i) => !label || i.label === label).map((i) => ({ ...i })); },
    async destroy(id) {
      if (v.destroyErrors[id]) throw v.destroyErrors[id];
      if (!v.instances.some((i) => i.id === id)) throw httpError(404);
      v.destroyed.push(id);
      v.instances = v.instances.filter((i) => i.id !== id);
      return { success: true };
    },
    async searchOffers() { return v.offers; },
    async create(offerId, body) {
      v.created.push({ offerId, body });
      return v.createBehavior(offerId, body);
    },
  };
  return v;
}

function fakeGh(runners = []) {
  const g = {
    runnerList: runners,
    deleted: [],
    jit: [],
    runAttempts: {},
    async runners(name) { return g.runnerList.filter((r) => !name || r.name === name); },
    async deleteRunner(id) { g.deleted.push(id); g.runnerList = g.runnerList.filter((r) => r.id !== id); },
    async jitConfig(name, labels) { g.jit.push({ name, labels }); return { encoded_jit_config: "jit-secret" }; },
    async latestRunnerUrl() { return { version: "v2.0.0", url: "https://example.com/r.tar.gz", size: 1000 }; },
    async runAttempt(fullRepo, runId, attempt) {
      const r = g.runAttempts[`${fullRepo}:${runId}:${attempt}`];
      if (!r) throw httpError(404);
      return r;
    },
  };
  return g;
}

function ctxFor(vast, gh, extra = {}) {
  let clock = 1_800_000_000_000;
  const logs = [];
  const warnings = [];
  return {
    vast, gh, repo, runId: "555", runAttempt: "1",
    log: (m) => logs.push(m),
    warn: (m) => warnings.push(m),
    sleep: async (ms) => { clock += ms; if (extra.onSleep) await extra.onSleep(); },
    now: () => clock,
    logs, warnings,
    ...extra,
  };
}

const offer = (id, machine) => ({ id, machine_id: machine, num_gpus: 1, gpu_name: "RTX 3090", gpu_ram: 24576, dph_total: 0.17, geolocation: "California, US", reliability: 0.99, driver_version: "580" });

test("stop with no label sweeps only this run attempt's boxes and deletes their runners", async () => {
  withInputs({});
  const vast = fakeVast([
    { id: 1, label: `gha:${repo}:555:1:aaaaaa`, gpu_name: "RTX 3090", dph_total: 0.2, start_date: 1_800_000_000 - 600 },
    { id: 2, label: `gha:${repo}:555:2:bbbbbb`, gpu_name: "RTX 3090", dph_total: 0.2, start_date: 1_800_000_000 - 600 },
    { id: 3, label: `gha:${repo}:556:1:cccccc`, gpu_name: "RTX 3090", dph_total: 0.2, start_date: 1_800_000_000 - 600 },
    { id: 4, label: "my-notebook", gpu_name: "H100", dph_total: 2 },
  ]);
  const gh = fakeGh([{ id: 10, name: "vast-555-1-aaaaaa", status: "offline", busy: false }, { id: 11, name: "vast-556-1-cccccc", status: "online", busy: true }]);
  const ctx = ctxFor(vast, gh);
  const found = await stop(ctx);
  assert.deepEqual(vast.destroyed, [1], "only run 555 attempt 1 is swept");
  assert.deepEqual(found.map((f) => f.id), [1]);
  assert.deepEqual(gh.deleted, [10], "its runner is deleted, others are kept");
  assert.ok(ctx.logs.some((l) => l.startsWith("Verified: 1 gone")), "destroy is verified");
  assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /Estimated rental .*\$0\.0333/);
});

test("stop with a label whose box already destroyed itself says so instead of reporting $0", async () => {
  withInputs({ label: "vast-555-1-abcdef" });
  const ctx = ctxFor(fakeVast([]), fakeGh());
  await stop(ctx);
  const s = readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(s, /destroyed itself/);
  assert.doesNotMatch(s, /\$0\.0000/);
});

test("stop fails when a destroyed box stays listed", async () => {
  withInputs({ label: "vast-555-1-abcdef" });
  const vast = fakeVast([{ id: 1, label: `gha:${repo}:555:1:abcdef`, gpu_name: "RTX 3090" }]);
  vast.destroy = async () => ({ success: true });
  await assert.rejects(stop(ctxFor(vast, null)), /still listed after destroy: 1/);
});

test("janitor keeps going past a box that is already gone and fails at the end on other errors", async () => {
  withInputs({ "max-age-minutes": 60 });
  const old = 1_800_000_000 - 7200;
  const vast = fakeVast([
    { id: 1, label: `gha:${repo}:1:1:aaaaaa`, start_date: old },
    { id: 2, label: `gha:${repo}:2:1:bbbbbb`, start_date: old },
    { id: 3, label: `gha:${repo}:3:1:cccccc`, start_date: old },
    { id: 4, label: `gha:${repo}:4:1:dddddd`, start_date: 1_800_000_000 - 60 },
    { id: 5, label: "gha:other/repo:5:1:eeeeee", start_date: old },
  ]);
  vast.destroyErrors[1] = httpError(404);
  vast.destroyErrors[2] = httpError(500);
  const gh = fakeGh([
    { id: 20, name: "vast-3-1-cccccc", status: "offline", busy: false },
    { id: 21, name: "vast-4-1-dddddd", status: "offline", busy: false },
  ]);
  const ctx = ctxFor(vast, gh);
  await assert.rejects(janitor(ctx), /1 failure\(s\): destroy 2/);
  assert.deepEqual(vast.destroyed, [3], "box 3 is destroyed after box 1 was gone and box 2 failed");
  assert.ok(ctx.logs.some((l) => /1 was already gone/.test(l)));
  assert.deepEqual(gh.deleted, [20], "the young box keeps its runner");
});

test("janitor destroys a box with no start time only when its run attempt has completed", async () => {
  withInputs({});
  const vast = fakeVast([
    { id: 1, label: `gha:${repo}:1:1:aaaaaa`, start_date: null },
    { id: 2, label: `gha:${repo}:2:1:bbbbbb`, start_date: null },
    { id: 3, label: `gha:${repo}:3:1:cccccc`, start_date: null },
  ]);
  const gh = fakeGh();
  gh.runAttempts[`${repo}:1:1`] = { status: "completed" };
  gh.runAttempts[`${repo}:2:1`] = { status: "in_progress" };
  const ctx = ctxFor(vast, gh);
  await janitor(ctx);
  assert.deepEqual(vast.destroyed, [1]);
  assert.equal(ctx.warnings.length, 1, "run 3 is unknown to GitHub, so it is left with a warning");
  assert.match(ctx.warnings[0], /^3 /);
});

test("janitor without a GitHub token warns instead of passing quietly", async () => {
  withInputs({});
  const vast = fakeVast([{ id: 1, label: `gha:${repo}:1:1:aaaaaa`, start_date: null }]);
  const ctx = ctxFor(vast, null);
  await janitor(ctx);
  assert.deepEqual(vast.destroyed, []);
  assert.ok(ctx.warnings.some((w) => /github-token is empty/.test(w)));
  assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /janitor warnings/);
});

test("janitor dry run destroys and deletes nothing", async () => {
  withInputs({ "dry-run": "true", "max-age-minutes": 1 });
  const vast = fakeVast([{ id: 1, label: `gha:${repo}:1:1:aaaaaa`, start_date: 1 }]);
  const gh = fakeGh([{ id: 20, name: "vast-9-1-ffffff", status: "offline", busy: false }]);
  await janitor(ctxFor(vast, gh));
  assert.deepEqual(vast.destroyed, []);
  assert.deepEqual(gh.deleted, []);
});

const labels = { runner: "vast-555-1-abcdef", instance: `gha:${repo}:555:1:abcdef` };

test("waitOnline returns true once the runner is online", async () => {
  const vast = fakeVast([{ id: 7, label: labels.instance, actual_status: "loading" }]);
  const gh = fakeGh();
  let polls = 0;
  const ctx = ctxFor(vast, gh, {
    onSleep: () => { if (++polls === 3) gh.runnerList.push({ id: 1, name: labels.runner, status: "online", busy: false }); },
  });
  assert.equal(await waitOnline(ctx, labels, 7, 600_000), true);
  assert.equal(polls, 3);
});

test("waitOnline gives up when the box exits, disappears, or times out", async () => {
  const exited = ctxFor(fakeVast([{ id: 7, label: labels.instance, actual_status: "exited" }]), fakeGh());
  assert.equal(await waitOnline(exited, labels, 7, 600_000), false);
  assert.ok(exited.logs.some((l) => /went exited/.test(l)));

  const gone = ctxFor(fakeVast([]), fakeGh());
  assert.equal(await waitOnline(gone, labels, 7, 600_000), false);
  assert.ok(gone.logs.some((l) => /destroyed itself/.test(l)));

  const slow = ctxFor(fakeVast([{ id: 7, label: labels.instance, actual_status: "loading" }]), fakeGh());
  assert.equal(await waitOnline(slow, labels, 7, 60_000), false);
  assert.ok(slow.logs.some((l) => /timed out after 1 min/.test(l)));
});

test("start registers the runner with only its unique label", async () => {
  withInputs({ attempts: 1 });
  const vast = fakeVast();
  const gh = fakeGh();
  vast.offers = [offer(100, 1)];
  vast.createBehavior = (offerId, body) => {
    vast.instances.push({ id: 900, label: body.label, actual_status: "running" });
    gh.runnerList.push({ id: 1, name: gh.jit.at(-1).name, status: "online", busy: false });
    return { new_contract: 900 };
  };
  const got = await start(ctxFor(vast, gh));
  assert.deepEqual(gh.jit[0].labels, [got.runner]);
  assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /instance-id=900/);
});

test("start destroys a box that never brings its runner online", async () => {
  withInputs({ attempts: 1, "startup-timeout-minutes": 1 });
  const vast = fakeVast();
  const gh = fakeGh();
  vast.offers = [offer(100, 1)];
  vast.createBehavior = (offerId, body) => {
    vast.instances.push({ id: 900, label: body.label, actual_status: "loading" });
    return { new_contract: 900 };
  };
  const ctx = ctxFor(vast, gh);
  await assert.rejects(start(ctx), /No runner came online after 1 attempts/);
  assert.deepEqual(vast.destroyed, [900]);
  assert.ok(ctx.logs.some((l) => l.startsWith("Start failed; cleaning up")));
});

test("start's catch path sweeps the label and the runner when a later call throws", async () => {
  withInputs({ attempts: 2 });
  const vast = fakeVast();
  const gh = fakeGh();
  vast.offers = [offer(100, 1), offer(101, 2)];
  vast.createBehavior = (offerId, body) => {
    vast.instances.push({ id: 900, label: body.label, actual_status: "exited" });
    gh.runnerList.push({ id: 1, name: gh.jit.at(-1).name, status: "offline", busy: false });
    return { new_contract: 900 };
  };
  // Vast keeps listing a destroyed box for a few seconds.
  vast.destroy = async (id) => { vast.destroyed.push(id); };
  let searches = 0;
  vast.searchOffers = async () => { if (++searches === 2) throw new Error("vast search offers: fetch failed"); return vast.offers; };
  const ctx = ctxFor(vast, gh);
  await assert.rejects(start(ctx), /fetch failed/);
  assert.ok(ctx.logs.some((l) => /Destroying instance 900 .*start failed/.test(l)), "the catch path destroys by label");
  assert.deepEqual(gh.deleted, [1], "the runner is deleted");
});

test("an unsure create is not sent again: the box is found by label and adopted", async () => {
  withInputs({ attempts: 3 });
  const vast = fakeVast();
  const gh = fakeGh();
  vast.offers = [offer(100, 1), offer(101, 2)];
  vast.createBehavior = (offerId, body) => {
    vast.instances.push({ id: 900, label: body.label, actual_status: "running" });
    gh.runnerList.push({ id: 1, name: gh.jit.at(-1).name, status: "online", busy: false });
    throw httpError(504, { unsure: true });
  };
  const ctx = ctxFor(vast, gh);
  await start(ctx);
  assert.equal(vast.created.length, 1, "one create call, no second rental");
  assert.ok(ctx.logs.some((l) => /adopting instance 900/.test(l)));
  assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /instance-id=900/);
});

test("an unsure create that left no box moves on to the next offer", async () => {
  withInputs({ attempts: 2 });
  const vast = fakeVast();
  const gh = fakeGh();
  vast.offers = [offer(100, 1), offer(101, 2)];
  vast.createBehavior = (offerId, body) => {
    if (offerId === 100) throw Object.assign(new Error("timeout"), { unsure: true });
    vast.instances.push({ id: 901, label: body.label, actual_status: "running" });
    gh.runnerList.push({ id: 1, name: gh.jit.at(-1).name, status: "online", busy: false });
    return { new_contract: 901 };
  };
  const ctx = ctxFor(vast, gh);
  await start(ctx);
  assert.deepEqual(vast.created.map((c) => c.offerId), [100, 101]);
  assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /instance-id=901/);
});
