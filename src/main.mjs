import { input, bool, mask, sleep, forkReason, readEvent } from "./lib.mjs";
import { vast as vastClient, github as githubClient } from "./clients.mjs";
import { start, stop, janitor } from "./modes.mjs";

const repo = process.env.GITHUB_REPOSITORY;

function clients(needGithub) {
  const vastKey = input("vast-api-key");
  const ghToken = input("github-token");
  mask(vastKey);
  mask(ghToken);
  if (!vastKey) throw new Error("vast-api-key is empty. Check that the secret exists and that this event gets secrets.");
  if (needGithub && !ghToken) throw new Error("github-token is empty. It needs admin on the repo (fine-grained PAT: Administration write).");
  return { vast: vastClient(vastKey), gh: ghToken ? githubClient(ghToken, repo) : null };
}

/** issue_comment payloads lack the pull request's head repo, so ask GitHub. */
async function commentPrHead(eventName, event) {
  if (eventName !== "issue_comment" || !event?.issue?.pull_request) return undefined;
  const token = input("github-token");
  if (!token) return undefined;
  try {
    const pr = await githubClient(token, repo).pull(event.issue.number);
    return pr.head?.repo ? pr.head.repo.full_name : null;
  } catch {
    return undefined;
  }
}

async function run(mode) {
  if (mode === "start") {
    const eventName = process.env.GITHUB_EVENT_NAME;
    const event = readEvent();
    const fork = forkReason(eventName, event, repo, await commentPrHead(eventName, event));
    if (fork && !bool(input("allow-fork-prs", "false"))) {
      throw new Error(`Refusing to rent a GPU for ${fork}. Set allow-fork-prs: true only if fork runs need approval first (see README).`);
    }
  }
  const ctx = {
    ...clients(mode === "start"),
    repo,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || "1",
    log: (m) => console.log(m),
    warn: (m) => console.log(`::warning::${m}`),
    sleep,
    now: () => Date.now(),
  };
  await { start, stop, janitor }[mode](ctx);
}

const mode = input("mode");
if (!["start", "stop", "janitor"].includes(mode)) {
  console.log(`::error::mode must be start, stop or janitor, got "${mode}"`);
  process.exit(1);
}
run(mode).catch((e) => {
  console.log(`::error::${e.message}`);
  process.exit(1);
});
