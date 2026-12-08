import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  input, bool, list, mask, setOutput, summary, sleep, offerQuery, countryOf, forkReason,
  readEvent, newLabels, instanceLabelFor, runnerLabelFor, packOnstart, renderBootstrap,
} from "./lib.mjs";
import { vast as vastClient, github as githubClient } from "./clients.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = process.env.GITHUB_REPOSITORY;
const log = (m) => console.log(m);
const FATAL_STATES = new Set(["exited", "offline"]);

function keys(needGithub) {
  const vastKey = input("vast-api-key");
  const ghToken = input("github-token");
  mask(vastKey);
  mask(ghToken);
  if (!vastKey) throw new Error("vast-api-key is empty. For fork pull requests, secrets are not passed (see allow-fork-prs).");
  if (needGithub && !ghToken) throw new Error("github-token is empty. It needs admin on the repo (fine-grained PAT: Administration write).");
  return { vast: vastClient(vastKey), gh: ghToken ? githubClient(ghToken, repo) : null };
}

const costOf = (inst) => {
  const hours = inst.start_date ? (Date.now() / 1000 - inst.start_date) / 3600 : 0;
  return { hours, dollars: hours * (inst.dph_total || 0) };
};

async function destroyByLabel(vast, label, why) {
  const found = await vast.list(label);
  for (const inst of found) {
    const c = costOf(inst);
    log(`Destroying instance ${inst.id} (${inst.gpu_name}, $${(inst.dph_total || 0).toFixed(3)}/h, up ${(c.hours * 60).toFixed(1)} min, about $${c.dollars.toFixed(4)}): ${why}`);
    try { await vast.destroy(inst.id); } catch (e) { if (e.status !== 404) throw e; }
  }
  return found;
}

async function deleteRunner(gh, name) {
  if (!gh) return;
  for (const r of await gh.runners(name)) {
    if (r.name !== name) continue;
    if (r.busy) { log(`Runner ${name} is busy; leaving it (the box is gone, so it will drop off).`); continue; }
    try { await gh.deleteRunner(r.id); log(`Deleted runner ${name} (${r.id}).`); } catch (e) { if (e.status !== 404) throw e; }
  }
}

async function start() {
  const event = readEvent();
  const fork = forkReason(process.env.GITHUB_EVENT_NAME, event, repo);
  if (fork && !bool(input("allow-fork-prs", "false"))) {
    throw new Error(`Refusing to rent a GPU for ${fork}. Set allow-fork-prs: true only if fork runs need approval first (see README).`);
  }
  const { vast, gh } = keys(true);

  const opts = {
    gpuNames: list(input("gpu-name")),
    numGpus: input("num-gpus", "1"),
    minVramGb: input("min-vram-gb", "16"),
    minReliability: input("min-reliability", "0.98"),
    verified: bool(input("verified", "true")),
    maxPrice: input("max-price", ""),
    minInetDown: input("min-inet-down-mbps", "500"),
    diskGb: input("disk-gb", "40"),
  };
  const excluded = new Set(list(input("exclude-countries", "CN")).map((c) => c.toUpperCase()));
  const attempts = Number(input("attempts", "3"));
  const startupMs = Number(input("startup-timeout-minutes", "10")) * 60_000;
  const maxSecs = Number(input("max-runtime-minutes", "240")) * 60;
  const image = input("image", "vastai/pytorch:@vastai-automatic-tag");

  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT || "1";
  const labels = newLabels(repo, runId, runAttempt);
  const runnerLabels = [labels.runner, "vast-gpu", ...list(input("runner-labels"))];
  log(`Runner label ${labels.runner}, instance label ${labels.instance}`);

  const release = await gh.latestRunnerUrl();
  log(`actions/runner ${release.version}`);
  const template = readFileSync(join(here, "bootstrap.sh"), "utf8");
  const onstart = packOnstart(renderBootstrap(template, { RUNNER_URL: release.url, RUNNER_SIZE: release.size, MAX_SECS: maxSecs }));

  const triedMachines = new Set();
  const t0 = Date.now();
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const offers = (await vast.searchOffers(offerQuery(opts)))
        .filter((o) => !excluded.has(countryOf(o)) && !triedMachines.has(o.machine_id));
      if (!offers.length) throw new Error(`No Vast offer matches ${JSON.stringify(opts)} outside ${[...excluded].join(",") || "no countries"}.`);
      const offer = offers[0];
      triedMachines.add(offer.machine_id);
      log(`Attempt ${attempt}/${attempts}: offer ${offer.id}, ${offer.num_gpus}x ${offer.gpu_name} ${Math.round(offer.gpu_ram / 1024)} GB, $${offer.dph_total.toFixed(3)}/h, ${offer.geolocation}, reliability ${offer.reliability?.toFixed?.(3)}, driver ${offer.driver_version}`);

      await deleteRunner(gh, labels.runner);
      const jit = await gh.jitConfig(labels.runner, runnerLabels);
      mask(jit.encoded_jit_config);

      let created;
      try {
        created = await vast.create(offer.id, {
          image,
          label: labels.instance,
          disk: Number(opts.diskGb),
          runtype: "ssh",
          env: { GHA_JITCONFIG: jit.encoded_jit_config },
          onstart,
        });
      } catch (e) {
        log(`Create failed (offer likely taken): ${e.message}`);
        continue;
      }
      const instanceId = created.new_contract;
      log(`Created instance ${instanceId}. Waiting for the runner to come online.`);

      const ok = await waitOnline(vast, gh, labels, instanceId, startupMs);
      if (ok) {
        const secs = ((Date.now() - t0) / 1000).toFixed(0);
        log(`Runner online after ${secs}s.`);
        setOutput("label", labels.runner);
        setOutput("instance-id", instanceId);
        setOutput("gpu-name", offer.gpu_name);
        setOutput("price-per-hour", offer.dph_total.toFixed(4));
        summary(`### Vast GPU runner\n\n| | |\n|---|---|\n| GPU | ${offer.num_gpus}x ${offer.gpu_name} |\n| Price | $${offer.dph_total.toFixed(3)}/h |\n| Instance | ${instanceId} (${labels.instance}) |\n| Where | ${offer.geolocation} |\n| Ready in | ${secs}s, attempt ${attempt} |\n`);
        return;
      }
      await destroyByLabel(vast, labels.instance, `attempt ${attempt} did not come up`);
    }
    throw new Error(`No runner came online after ${attempts} attempts.`);
  } catch (e) {
    log(`Start failed; cleaning up. ${e.message}`);
    await destroyByLabel(vast, labels.instance, "start failed").catch((x) => log(`cleanup: ${x.message}`));
    await deleteRunner(gh, labels.runner).catch((x) => log(`cleanup: ${x.message}`));
    throw e;
  }
}

async function waitOnline(vast, gh, labels, instanceId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    await sleep(10_000);
    const listed = await vast.list(labels.instance).catch(() => null);
    const inst = listed?.find((i) => i.id === instanceId);
    const runner = (await gh.runners(labels.runner).catch(() => [])).find((r) => r.name === labels.runner);
    const state = `instance=${inst?.actual_status ?? "pending"} runner=${runner?.status ?? "not registered"}${inst?.status_msg ? ` (${String(inst.status_msg).slice(0, 80)})` : ""}`;
    if (state !== last) { log(`  ${state}`); last = state; }
    if (runner && (runner.status === "online" || runner.busy)) return true;
    if (inst && FATAL_STATES.has(inst.actual_status)) { log(`  instance went ${inst.actual_status}`); return false; }
    // The bootstrap destroys its own box when it cannot reach GitHub or fetch the runner.
    if (listed && !inst) { log("  instance is gone (it destroyed itself; see its log for why)"); return false; }
  }
  log(`  timed out after ${timeoutMs / 60000} min`);
  return false;
}

async function stop() {
  const { vast, gh } = keys(false);
  const label = input("label");
  let found;
  if (label) {
    found = await destroyByLabel(vast, instanceLabelFor(repo, label), "job finished");
    await deleteRunner(gh, label);
  } else {
    // start failed before it set an output; sweep this run attempt's boxes.
    const prefix = `gha:${repo}:${process.env.GITHUB_RUN_ID}:${process.env.GITHUB_RUN_ATTEMPT || "1"}:`;
    found = [];
    for (const inst of (await vast.list()).filter((i) => (i.label || "").startsWith(prefix))) {
      found.push(...(await destroyByLabel(vast, inst.label, "no label given; sweeping this run")));
      await deleteRunner(gh, runnerLabelFor(inst.label));
    }
  }
  for (let i = 0; i < 12 && found.length; i++) {
    const left = (await vast.list()).filter((x) => found.some((f) => f.id === x.id));
    if (!left.length) { log(`Verified: ${found.map((f) => f.id).join(", ")} gone from the instance list.`); break; }
    if (i === 11) throw new Error(`Instances still listed after destroy: ${left.map((x) => x.id).join(", ")}`);
    await sleep(5000);
  }
  if (!found.length) log("No instance with this label is left (the box destroys itself when its job ends).");
  const total = found.reduce((s, f) => s + costOf(f).dollars, 0);
  summary(`### Vast GPU runner stopped\n\nDestroyed: ${found.map((f) => `${f.id} (${f.gpu_name})`).join(", ") || "none"}. Estimated rental: $${total.toFixed(4)}.\n`);
}

async function janitor() {
  const { vast, gh } = keys(false);
  const maxAgeSecs = Number(input("max-age-minutes", "240")) * 60;
  const scope = input("janitor-scope", "repo");
  const dry = bool(input("dry-run", "false"));
  const prefix = scope === "account" ? "gha:" : `gha:${repo}:`;
  const now = Date.now() / 1000;
  const all = await vast.list();
  const mine = all.filter((i) => (i.label || "").startsWith(prefix));
  log(`${mine.length} instance(s) labeled ${prefix}* of ${all.length} on the account.`);
  const liveRunnerNames = new Set();
  for (const inst of mine) {
    const age = inst.start_date ? now - inst.start_date : null;
    const old = age !== null && age > maxAgeSecs;
    log(`  ${inst.id} ${inst.label} ${inst.actual_status} age=${age === null ? "unknown" : (age / 60).toFixed(0) + "m"}${old ? " -> destroy" : ""}`);
    if (old && !dry) await vast.destroy(inst.id);
    if (!old) liveRunnerNames.add(runnerLabelFor(inst.label));
  }
  if (gh) {
    for (const r of await gh.runners()) {
      if (!/^vast-\d+-\d+-[0-9a-f]+$/.test(r.name) || r.busy || r.status !== "offline" || liveRunnerNames.has(r.name)) continue;
      log(`  runner ${r.name} is offline with no box -> delete`);
      if (!dry) await gh.deleteRunner(r.id);
    }
  }
}

const mode = input("mode");
const modes = { start, stop, janitor };
if (!modes[mode]) {
  console.log(`::error::mode must be start, stop or janitor, got "${mode}"`);
  process.exit(1);
}
modes[mode]().catch((e) => {
  console.log(`::error::${e.message}`);
  process.exit(1);
});
