import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  input, bool, list, mask, setOutput, summary, offerQuery, countryOf,
  newLabels, instanceLabelFor, runnerLabelFor, parseInstanceLabel, packOnstart, renderBootstrap,
} from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FATAL_STATES = new Set(["exited", "offline"]);

/**
 * ctx: { vast, gh, repo, runId, runAttempt, log, warn, sleep, now }.
 * now() returns milliseconds; tests pass a fake clock that sleep() advances.
 */

export function costOf(inst, nowMs) {
  if (!inst.start_date) return null;
  const hours = (nowMs / 1000 - inst.start_date) / 3600;
  return { hours, dollars: hours * (inst.dph_total || 0) };
}

export async function destroyByLabel(ctx, label, why) {
  const found = await ctx.vast.list(label);
  for (const inst of found) {
    const c = costOf(inst, ctx.now());
    const up = c ? `up ${(c.hours * 60).toFixed(1)} min, about $${c.dollars.toFixed(4)}` : "start time unknown";
    ctx.log(`Destroying instance ${inst.id} (${inst.gpu_name}, $${(inst.dph_total || 0).toFixed(3)}/h, ${up}): ${why}`);
    try { await ctx.vast.destroy(inst.id); } catch (e) { if (e.status !== 404) throw e; }
  }
  return found;
}

export async function deleteRunner(ctx, name) {
  if (!ctx.gh) return;
  for (const r of await ctx.gh.runners(name)) {
    if (r.name !== name) continue;
    if (r.busy) { ctx.log(`Runner ${name} is busy; leaving it (the box is gone, so it will drop off).`); continue; }
    try { await ctx.gh.deleteRunner(r.id); ctx.log(`Deleted runner ${name} (${r.id}).`); } catch (e) { if (e.status !== 404) throw e; }
  }
}

/** After an unsure create, the box may exist anyway. Find it by label so it is used, not leaked. */
async function findCreated(ctx, label, skipIds) {
  for (let i = 0; i < 3; i++) {
    const listed = await ctx.vast.list(label).catch(() => []);
    const inst = listed.find((x) => !skipIds.has(x.id));
    if (inst) return inst;
    await ctx.sleep(10_000);
  }
  return null;
}

export async function start(ctx) {
  const { vast, gh } = ctx;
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

  const labels = newLabels(ctx.repo, ctx.runId, ctx.runAttempt);
  // Only the unique label: any shared label would let another queued job take this box.
  const runnerLabels = [labels.runner];
  ctx.log(`Runner label ${labels.runner}, instance label ${labels.instance}`);

  const release = await gh.latestRunnerUrl();
  ctx.log(`actions/runner ${release.version}`);
  const template = readFileSync(join(here, "bootstrap.sh"), "utf8");
  const onstart = packOnstart(renderBootstrap(template, { RUNNER_URL: release.url, RUNNER_SIZE: release.size, MAX_SECS: maxSecs }));

  const triedMachines = new Set();
  const discarded = new Set();
  const t0 = ctx.now();
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const offers = (await vast.searchOffers(offerQuery(opts)))
        .filter((o) => !excluded.has(countryOf(o)) && !triedMachines.has(o.machine_id));
      if (!offers.length) throw new Error(`No Vast offer matches ${JSON.stringify(opts)} outside ${[...excluded].join(",") || "no countries"}.`);
      const offer = offers[0];
      triedMachines.add(offer.machine_id);
      ctx.log(`Attempt ${attempt}/${attempts}: offer ${offer.id}, ${offer.num_gpus}x ${offer.gpu_name} ${Math.round(offer.gpu_ram / 1024)} GB, $${offer.dph_total.toFixed(3)}/h, ${offer.geolocation}, reliability ${offer.reliability?.toFixed?.(3)}, driver ${offer.driver_version}`);

      await deleteRunner(ctx, labels.runner);
      const jit = await gh.jitConfig(labels.runner, runnerLabels);
      mask(jit.encoded_jit_config);

      let instanceId;
      try {
        const created = await vast.create(offer.id, {
          image,
          label: labels.instance,
          disk: Number(opts.diskGb),
          runtype: "ssh",
          env: { GHA_JITCONFIG: jit.encoded_jit_config },
          onstart,
        });
        instanceId = created.new_contract;
      } catch (e) {
        if (!e.unsure) {
          ctx.log(`Create failed (offer likely taken): ${e.message}`);
          continue;
        }
        ctx.log(`Create got no clear answer (${e.message}); looking for the box by label instead of renting again.`);
        const found = await findCreated(ctx, labels.instance, discarded);
        if (!found) { ctx.log("No box with this label appeared; trying the next offer."); continue; }
        instanceId = found.id;
        ctx.log(`The create went through: adopting instance ${instanceId}.`);
      }
      ctx.log(`Created instance ${instanceId}. Waiting for the runner to come online.`);

      const ok = await waitOnline(ctx, labels, instanceId, startupMs);
      if (ok) {
        const secs = ((ctx.now() - t0) / 1000).toFixed(0);
        ctx.log(`Runner online after ${secs}s.`);
        setOutput("label", labels.runner);
        setOutput("instance-id", instanceId);
        setOutput("gpu-name", offer.gpu_name);
        setOutput("price-per-hour", offer.dph_total.toFixed(4));
        summary(`### Vast GPU runner\n\n| | |\n|---|---|\n| GPU | ${offer.num_gpus}x ${offer.gpu_name} |\n| Offer price | $${offer.dph_total.toFixed(3)}/h |\n| Instance | ${instanceId} (${labels.instance}) |\n| Where | ${offer.geolocation} |\n| Ready in | ${secs}s, attempt ${attempt} |\n`);
        return labels;
      }
      for (const inst of await destroyByLabel(ctx, labels.instance, `attempt ${attempt} did not come up`)) discarded.add(inst.id);
    }
    throw new Error(`No runner came online after ${attempts} attempts.`);
  } catch (e) {
    ctx.log(`Start failed; cleaning up. ${e.message}`);
    await destroyByLabel(ctx, labels.instance, "start failed").catch((x) => ctx.log(`cleanup: ${x.message}`));
    await deleteRunner(ctx, labels.runner).catch((x) => ctx.log(`cleanup: ${x.message}`));
    throw e;
  }
}

export async function waitOnline(ctx, labels, instanceId, timeoutMs) {
  const deadline = ctx.now() + timeoutMs;
  let last = "";
  while (ctx.now() < deadline) {
    await ctx.sleep(10_000);
    const listed = await ctx.vast.list(labels.instance).catch(() => null);
    const inst = listed?.find((i) => i.id === instanceId);
    const runner = (await ctx.gh.runners(labels.runner).catch(() => [])).find((r) => r.name === labels.runner);
    const state = `instance=${inst?.actual_status ?? "pending"} runner=${runner?.status ?? "not registered"}${inst?.status_msg ? ` (${String(inst.status_msg).slice(0, 80)})` : ""}`;
    if (state !== last) { ctx.log(`  ${state}`); last = state; }
    if (runner && (runner.status === "online" || runner.busy)) return true;
    if (inst && FATAL_STATES.has(inst.actual_status)) { ctx.log(`  instance went ${inst.actual_status}`); return false; }
    // The bootstrap destroys its own box when it cannot reach GitHub or fetch the runner.
    if (listed && !inst) { ctx.log("  instance is gone (it destroyed itself; see its log for why)"); return false; }
  }
  ctx.log(`  timed out after ${timeoutMs / 60000} min`);
  return false;
}

export async function stop(ctx) {
  const { vast } = ctx;
  const label = input("label");
  let found = [];
  if (label) {
    found = await destroyByLabel(ctx, instanceLabelFor(ctx.repo, label), "job finished");
    await deleteRunner(ctx, label);
  } else {
    // Sweeping the run attempt's boxes would also hit other matrix jobs' live boxes. A box from a
    // start that died before it set its label is left to its own timer and the janitor.
    ctx.warn("stop got no label (start failed before it set one), so nothing was destroyed. start destroys its own boxes when it fails; any left over destroy themselves after max-runtime-minutes, or the janitor removes them.");
    summary("### Vast GPU runner stop skipped\n\nNo label was given, so no box was destroyed. See the warning in the log.\n");
    return found;
  }
  for (let i = 0; i < 12 && found.length; i++) {
    const left = (await vast.list()).filter((x) => found.some((f) => f.id === x.id));
    if (!left.length) { ctx.log(`Verified: ${found.map((f) => f.id).join(", ")} gone from the instance list.`); break; }
    if (i === 11) throw new Error(`Instances still listed after destroy: ${left.map((x) => x.id).join(", ")}`);
    await ctx.sleep(5000);
  }
  if (!found.length) {
    ctx.log("No instance with this label is left (the box destroys itself when its job ends).");
    summary("### Vast GPU runner stopped\n\nNo box was left to destroy: it destroyed itself when its job ended. Its cost is in your Vast account's billing history.\n");
    return found;
  }
  const costs = found.map((f) => costOf(f, ctx.now()));
  const known = costs.filter(Boolean);
  const est = known.length === costs.length
    ? `Estimated rental (hourly rate times uptime, without bandwidth): $${known.reduce((s, c) => s + c.dollars, 0).toFixed(4)}.`
    : "Some start times were unknown, so no estimate. See your Vast account's billing history.";
  summary(`### Vast GPU runner stopped\n\nDestroyed: ${found.map((f) => `${f.id} (${f.gpu_name})`).join(", ")}. ${est}\n`);
  return found;
}

/**
 * A 404 on the run attempt means the run was deleted only when the token can see the repository:
 * a fine-grained token also gets 404 for a repository outside its scope (janitor-scope: account).
 */
export async function runGone(gh, p) {
  try {
    const run = await gh.runAttempt(p.repo, p.runId, p.attempt);
    return run.status === "completed" ? { gone: true, why: "start time unknown and its run attempt has completed" } : {};
  } catch (e) {
    if (e.status !== 404) return { warning: `GitHub did not answer about its run (${e.message})` };
  }
  try {
    if (await gh.repoVisible(p.repo)) return { gone: true, why: `start time unknown and run ${p.runId} no longer exists in ${p.repo}` };
    return { warning: `the github-token cannot see ${p.repo}, so its run could not be checked` };
  } catch (e) {
    return { warning: `run ${p.runId} was not found and GitHub did not answer about ${p.repo} (${e.message})` };
  }
}

/**
 * Age rule: a box older than max-age-minutes is destroyed. Vast leaves start_date empty until a
 * box starts, and a box stuck before that never runs its self-destroy timer, so for an unknown
 * age the janitor asks GitHub about the run attempt in the label: completed means no job can
 * still need the box, and so does a run that was deleted. If GitHub cannot say, the box is left
 * and a warning is printed.
 */
export async function janitor(ctx) {
  const { vast, gh } = ctx;
  const maxAgeSecs = Number(input("max-age-minutes", "240")) * 60;
  const scope = input("janitor-scope", "repo");
  const dry = bool(input("dry-run", "false"));
  const prefix = scope === "account" ? "gha:" : `gha:${ctx.repo}:`;
  const now = ctx.now() / 1000;
  const failures = [];
  const warnings = [];
  if (!gh) warnings.push("github-token is empty: offline runners were not deleted, and boxes with an unknown start time were not checked against their run.");

  const all = await vast.list();
  const mine = all.filter((i) => (i.label || "").startsWith(prefix));
  ctx.log(`${mine.length} instance(s) labeled ${prefix}* of ${all.length} on the account.`);
  const liveRunnerNames = new Set();
  for (const inst of mine) {
    const age = inst.start_date ? now - inst.start_date : null;
    let destroy = age !== null && age > maxAgeSecs;
    let why = destroy ? "older than max-age-minutes" : "";
    if (age === null) {
      const p = parseInstanceLabel(inst.label);
      if (!gh || !p) {
        warnings.push(`${inst.id} ${inst.label}: start time unknown and its run could not be checked; left in place.`);
      } else {
        const r = await runGone(gh, p);
        if (r.gone) { destroy = true; why = r.why; }
        else if (r.warning) warnings.push(`${inst.id} ${inst.label}: start time unknown and ${r.warning}; left in place.`);
      }
    }
    ctx.log(`  ${inst.id} ${inst.label} ${inst.actual_status} age=${age === null ? "unknown" : (age / 60).toFixed(0) + "m"}${destroy ? ` -> destroy (${why})` : ""}`);
    if (destroy && !dry) {
      try {
        await vast.destroy(inst.id);
      } catch (e) {
        if (e.status === 404) ctx.log(`    ${inst.id} was already gone.`);
        else failures.push(`destroy ${inst.id}: ${e.message}`);
      }
    }
    if (!destroy) liveRunnerNames.add(runnerLabelFor(inst.label));
  }
  if (gh) {
    let runners = [];
    try { runners = await gh.runners(); } catch (e) { failures.push(`list runners: ${e.message}`); }
    for (const r of runners) {
      if (!/^vast-\d+-\d+-[0-9a-f]+$/.test(r.name) || r.busy || r.status !== "offline" || liveRunnerNames.has(r.name)) continue;
      ctx.log(`  runner ${r.name} is offline with no box -> delete`);
      if (dry) continue;
      try { await gh.deleteRunner(r.id); } catch (e) { if (e.status !== 404) failures.push(`delete runner ${r.name}: ${e.message}`); }
    }
  }
  for (const w of warnings) ctx.warn(w);
  if (warnings.length) summary(`### Vast runner janitor warnings\n\n${warnings.map((w) => `- ${w}`).join("\n")}\n`);
  if (failures.length) throw new Error(`Janitor finished with ${failures.length} failure(s): ${failures.join("; ")}`);
}

/**
 * issue_comment payloads lack the pull request's head repo, so ask GitHub. Returns "owner/repo",
 * null for a deleted fork, or undefined when it could not be looked up (start then refuses).
 */
export async function commentPrHead(gh, eventName, event, warn) {
  if (eventName !== "issue_comment" || !event?.issue?.pull_request) return undefined;
  if (!gh) { warn("github-token is empty, so the commented pull request's head repository could not be checked."); return undefined; }
  try {
    const pr = await gh.pull(event.issue.number);
    return pr.head?.repo ? pr.head.repo.full_name : null;
  } catch (e) {
    warn(`Could not look up pull request #${event.issue.number}: ${e.message}`);
    return undefined;
  }
}
