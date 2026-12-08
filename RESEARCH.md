# Research: ephemeral GitHub Actions GPU runner on Vast (CWORK-1342)

Read on 2026-12-08. "Opened" means I read the page in this session. "Search result" means I only saw a search summary.

## How others do it

| Project | How it works | Source |
|---|---|---|
| machulav/ec2-github-runner | One action, two modes. `start` launches EC2, registers a runner, outputs `label` and the instance id. `stop` runs in a third job with `needs: [start, job]` and `if: always()`. Needs a PAT with `repo` scope. Optional JIT mode (`use-jit: true`) uses `generate-jitconfig`, so the box gets a one-runner config, not a reusable token. Waits for the runner to show online (quiet period, then polls, 5 minute timeout). | https://github.com/machulav/ec2-github-runner (README, opened) |
| RunsOn | A control plane in the user's AWS account gets the GitHub `workflow_job` webhook and boots one EC2 VM per job, picked by `runs-on:` labels (`family=g4dn`, `image=ubuntu24-gpu-x64`). Destroyed at job end. Paid license; needs a CloudFormation stack and a GitHub App. | https://runs-on.com/ (opened) |
| vela-desktop/vela PR 199 | The closest prior art, on Vast. A Python script on a GitHub-hosted runner picks the cheapest fitting Vast offer, a GitHub App creates a JIT runner, a custom image starts it, teardown runs with `if: always()` and deletes instances and runners by label. Lessons: hosts vary (missing render node, an extra GPU visible, slow CPUs, a slow image pull ate a 15 minute window), so it retries up to five offers and skips tried machines. Not a reusable action. Merged 2026-11-03. | https://github.com/vela-desktop/vela/pull/199 (opened) |
| tensor4all/tenferro-benchmark PR 124 | Same pattern on RunPod: provision a pod, register a JIT runner, run, delete the pod on success or failure. A repo script, not an action. | https://github.com/tensor4all/tenferro-benchmark/pull/124 (search result) |
| laurigates/loractl issue 262 | Plan for the same three-job pattern on RunPod. Notes "terminate, not stop: a stopped pod keeps billing its disk". | https://github.com/laurigates/loractl/issues/262 (search result) |
| RunPod's own runner | No official RunPod GitHub Action found. Everyone found builds it from a script. | web search, 2026-12-08 |
| Pukujan/vastai-gpu-broker | An early design issue for an agent GPU broker, not a CI runner. | https://github.com/Pukujan/vastai-gpu-broker/issues/1 (search result) |

Takeaway: the three-job shape (start, job, stop with `if: always()`) is the standard. JIT config is the safest registration. Two projects (vela on Vast, tenferro on RunPod) wrote this by hand in November 2026, which is the demand a reusable action answers.

## GitHub API

Source: https://docs.github.com/en/rest/actions/self-hosted-runners (opened) and https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens (opened).

- `POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig`. Body: `name`, `runner_group_id` (1 is the default group), `labels` (1 to 100), optional `work_folder`. Returns `runner.id` and `encoded_jit_config`. The runner starts with `./run.sh --jitconfig <encoded>` and skips `config.sh`. A JIT runner is single-use: it takes one job and deregisters.
- `POST .../actions/runners/registration-token` gives a token that can register any number of runners for one hour. JIT is better here, because only a one-runner config reaches the rented box.
- `GET .../actions/runners?name=<name>` to see `status: online`. `DELETE .../actions/runners/{id}` to remove a runner that never took a job.
- Token: needs admin on the repo. Fine-grained PAT: repository permission **Administration: write**. Classic PAT: `repo`. The workflow's built-in `GITHUB_TOKEN` cannot create runners, so users store a PAT (or GitHub App token) as a secret.
- Runner releases: `GET https://api.github.com/repos/actions/runner/releases/latest`. On 2026-12-08 the latest was v2.338.2, `actions-runner-linux-x64-2.338.2.tar.gz`.
- Fork pull requests: secrets are not passed to `pull_request` workflows from forks, so a fork run has no Vast key. The danger is `pull_request_target` (secrets present, fork code may be checked out) and repos that pass secrets to forks. GitHub's own advice is not to use self-hosted runners for public repos' fork PRs.

## Vast API

Sources (all opened): https://docs.vast.ai/llms.txt, https://docs.vast.ai/api-reference/search/search-offers.md, https://docs.vast.ai/api-reference/instances/create-instance.md, https://docs.vast.ai/api-reference/creating-instances-with-api.md, https://docs.vast.ai/api-reference/instances/show-instances.md, https://docs.vast.ai/api-reference/instances/destroy-instance.md, https://docs.vast.ai/guides/instances/docker-environment.md.

- Auth: `Authorization: Bearer $VAST_API_KEY`, base `https://console.vast.ai`.
- Search: `POST /api/v0/bundles/` with filters as `{op: value}` (`eq`, `gte`, `in`, `notin`, ...), e.g. `gpu_name: {in: ["RTX 4090"]}`, `gpu_ram: {gte: 24000}` (MB in REST, GB in the CLI), `reliability`, `verified`, `rentable`, `dph_total`, `inet_down`, `geolocation`, `type: "ondemand"`, `order`, `limit`.
- Create: `PUT /api/v0/asks/{offer_id}/` with `image`, `label`, `disk`, `runtype`, `env`, `onstart`. Returns `new_contract`, which is the instance id. `onstart` is capped at 4048 characters (gzip and base64 longer scripts). `label` can be set at create time, so no second call is needed.
- Image tag `@vastai-automatic-tag` picks the image tag that matches the host's CUDA (the create-instance default is `vastai/base-image:@vastai-automatic-tag`).
- Status: poll `GET /api/v1/instances/?select_filters=...`. `GET /api/v0/instances/` now returns `deprecated_endpoint` (seen 2026-12-08). Docs: if `actual_status` becomes `exited`, `unknown` or `offline`, it will never reach `running`; destroy and retry.
- Destroy: `DELETE /api/v0/instances/{id}/`. Stopping is not enough: a stopped instance still bills storage.
- Inside every instance Vast sets `CONTAINER_ID` and `CONTAINER_API_KEY`, a per-instance key the box can use to destroy itself ("You can also stop or destroy the instance from within"). This is how the 4 hour self-destroy backstop works without the account key ever reaching the box.
- Live check, 2026-12-08: the five cheapest single 3090/4090 on-demand offers with reliability 0.98+ and 200 Mbps+ down were $0.17 to $0.19/h, two of them in China. GitHub is often slow or blocked from mainland China, so the action excludes `CN` by default.

## What this means for the design

1. Three jobs, like ec2-github-runner: `start` on `ubuntu-latest`, the GPU job on the unique label, `stop` with `if: always()`.
2. JIT config, not a registration token. Only the one-runner config reaches the box.
3. Instance label `gha:<owner>/<repo>:<run_id>:...`, so `stop` and a janitor find leaks by label alone.
4. Three layers of cleanup: `stop` (always), the box destroys itself when the runner exits, and a 4 hour self-destroy timer, plus a scheduled janitor.
5. Retry on a bad host: if a box goes `exited` or the runner is not online in time, destroy it and try the next offer, as vela learned to.

## What the live tests taught (2026-12-08)

- **The runner download was the slowest step.** One stream from GitHub's release CDN ran at 1 to 3 MB/s on a host with 1 Gbps listed, so the 228 MB runner took 161 s (run 48138912604). Fetching 8 byte ranges at once took 12 s (run 48142421521).
- **Network not ready at onstart.** On one host, every TLS connect (github.com, console.vast.ai, release-assets.githubusercontent.com) failed with curl error 35 in the first seconds after onstart, then worked a few seconds later (instance 64814472, run 48143155869). The box could not fetch the runner and could not destroy itself. The action timed out, destroyed it, and the second offer worked. The bootstrap now waits up to 3 minutes for `api.github.com` before it starts, and the action stops waiting as soon as a box disappears.
- **`GET /api/v0/instances/` is deprecated** and returns `deprecated_endpoint`; `/api/v1/instances/` works, with `select_filters` on `label`. The `vastai` CLI 1.0.13 `ssh-url` command still calls the old endpoint and fails.
- **`CONTAINER_API_KEY` is present in the onstart environment** on `vastai/pytorch` images, and `DELETE /api/v0/instances/{id}/` with it destroys the box (seen in the logs: `{"success": true}`).
- **`vastai/pytorch:@vastai-automatic-tag`** resolved to `cuda-13.0.3-auto` on driver 580 hosts and started within about a minute, so it was cached there.
- **Vast bills bandwidth.** Each run downloaded about 0.3 GB (runner plus checkout) at $0.015 to $0.019 per GB, about a quarter of the run's cost. Disk is billed at $0.048/h for 40 GB.
