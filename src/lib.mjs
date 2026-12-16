import { readFileSync, appendFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";

export function input(name, fallback = "") {
  const v = process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
  return v === undefined || v === "" ? fallback : v.trim();
}

export const bool = (v) => String(v).toLowerCase() === "true";
export const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

export function mask(value) {
  if (value) for (const line of String(value).split("\n")) if (line) console.log(`::add-mask::${line}`);
}

export function setOutput(name, value) {
  const f = process.env.GITHUB_OUTPUT;
  if (f) appendFileSync(f, `${name}=${value}\n`);
  else console.log(`output ${name}=${value}`);
}

export function summary(md) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (f) appendFileSync(f, md + "\n");
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Lowest gpu_ram (MB) that counts as a card sold with `gb` GB.
 * Vast reports what the driver sees, not the box label: a 24 GB RTX 4090 is 24564, and a card
 * with ECC on loses 1/16 plus a few MB (a 24 GB L4 is 23034, a 48 GB L40S is 46068).
 * The biggest cards sit close to that too (a 192 GB B200 is 183359, 0.933 of 192 GiB).
 * 0.92 of N GiB admits all of those and still shuts out the next size down (an 11 GB card
 * at 11264 stays under 12, a 22 GB card at 22528 under 24).
 */
export const vramFloorMb = (gb) => Math.floor(Number(gb) * 1024 * 0.92);

/** Vast search body. REST takes gpu_ram in MB. */
export function offerQuery(o) {
  const q = {
    rentable: { eq: true },
    rented: { eq: false },
    num_gpus: { eq: Number(o.numGpus) },
    gpu_ram: { gte: vramFloorMb(o.minVramGb) },
    reliability: { gte: Number(o.minReliability) },
    inet_down: { gte: Number(o.minInetDown) },
    disk_space: { gte: Number(o.diskGb) },
    cpu_arch: { eq: "amd64" },
    type: "ondemand",
    order: [["dph_total", "asc"]],
    limit: 20,
  };
  if (o.verified) q.verified = { eq: true };
  if (o.gpuNames.length) q.gpu_name = { in: o.gpuNames };
  if (o.maxPrice !== "") q.dph_total = { lte: Number(o.maxPrice) };
  return q;
}

/** geolocation looks like "California, US"; the server-side notin filter wants exact strings. */
export function countryOf(offer) {
  const g = String(offer.geolocation || "");
  return g.includes(",") ? g.split(",").pop().trim() : g.trim();
}

const PR_EVENTS = new Set(["pull_request", "pull_request_target", "pull_request_review", "pull_request_review_comment"]);

/**
 * Returns a reason string when the run may execute code from a fork, else null.
 * A fork's code would run on a box this repo pays for, with a runner registered here.
 * issue_comment payloads do not say where the pull request's head lives, so the caller
 * looks it up and passes commentPrHead: a "owner/repo" string, null for a deleted fork,
 * or undefined when the lookup was not possible (treated as a fork).
 */
export function forkReason(eventName, event, repo, commentPrHead) {
  const pr = event?.pull_request;
  if (pr || PR_EVENTS.has(eventName)) {
    const head = pr?.head?.repo;
    if (!head) return `${eventName} from a deleted or unknown fork`;
    if (head.full_name !== repo) return `${eventName} from fork ${head.full_name}`;
    return null;
  }
  if (eventName === "workflow_run" || event?.workflow_run) {
    const head = event?.workflow_run?.head_repository;
    if (!head) return "workflow_run from a deleted or unknown fork";
    if (head.full_name !== repo) return `workflow_run from fork ${head.full_name}`;
    return null;
  }
  if (eventName === "check_run" || eventName === "check_suite") {
    // GitHub leaves pull_requests empty for a fork's commits, so only a listed same-repo pull
    // request or head repository proves the commit came from here.
    const suite = event?.check_suite || event?.check_run?.check_suite;
    if (suite?.head_repository?.full_name) {
      return suite.head_repository.full_name === repo ? null : `${eventName} from fork ${suite.head_repository.full_name}`;
    }
    const heads = (suite?.pull_requests || []).map((p) => p?.head?.repo?.url || "");
    if (heads.length && heads.every((u) => u.toLowerCase().endsWith(`/repos/${repo}`.toLowerCase()))) return null;
    return `${eventName} whose head repository could not be determined`;
  }
  if (eventName === "status") {
    // A commit on one of this repo's branches was pushed or merged by someone with write access.
    if (event?.branches?.length) return null;
    return "status on a commit that is on no branch of this repository";
  }
  if (eventName === "issue_comment" && event?.issue?.pull_request) {
    const n = event.issue.number;
    if (commentPrHead === undefined) return `issue_comment on pull request #${n} whose head repo could not be checked`;
    if (commentPrHead === null) return `issue_comment on pull request #${n} from a deleted fork`;
    if (commentPrHead !== repo) return `issue_comment on pull request #${n} from fork ${commentPrHead}`;
  }
  return null;
}

export function readEvent() {
  try {
    return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return {};
  }
}

export function newLabels(repo, runId, attempt) {
  const rand = randomBytes(3).toString("hex");
  const runner = `vast-${runId}-${attempt}-${rand}`;
  return { runner, instance: instanceLabelFor(repo, runner) };
}

/** Instance label is derived from the runner label, so stop only needs the one output. */
export function instanceLabelFor(repo, runnerLabel) {
  const m = /^vast-(\d+)-(\d+)-([0-9a-f]+)$/.exec(runnerLabel);
  if (!m) throw new Error(`not a vast-gpu-runner label: ${runnerLabel}`);
  return `gha:${repo}:${m[1]}:${m[2]}:${m[3]}`;
}

export function runnerLabelFor(instanceLabel) {
  const p = parseInstanceLabel(instanceLabel);
  return p ? `vast-${p.runId}-${p.attempt}-${p.rand}` : null;
}

export function parseInstanceLabel(instanceLabel) {
  const m = /^gha:([^:]+):(\d+):(\d+):([0-9a-f]+)$/.exec(String(instanceLabel || ""));
  return m ? { repo: m[1], runId: m[2], attempt: m[3], rand: m[4] } : null;
}

const ONSTART_MAX = 4048;

/** Vast caps onstart at 4048 chars, so pack the script when it is longer. */
export function packOnstart(script) {
  if (script.length <= ONSTART_MAX) return script;
  const b64 = gzipSync(script).toString("base64");
  const packed = `echo ${b64} | base64 -d | gunzip > /root/vast-gha-boot.sh && bash /root/vast-gha-boot.sh`;
  if (packed.length > ONSTART_MAX) throw new Error(`onstart script too long even gzipped: ${packed.length}`);
  return packed;
}

export function renderBootstrap(template, vars) {
  return template.replace(/__([A-Z_]+)__/g, (m, k) => {
    if (!(k in vars)) throw new Error(`bootstrap placeholder ${k} has no value`);
    return String(vars[k]);
  });
}
