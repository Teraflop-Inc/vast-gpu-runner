# vast-gpu-runner

A GitHub Action that rents one [Vast.ai](https://vast.ai) GPU, registers it as a single-job GitHub Actions runner, runs your GPU job on it, and destroys it.

Real-GPU CI with no runner to keep alive.

## How it works

Three jobs, the same shape as [machulav/ec2-github-runner](https://github.com/machulav/ec2-github-runner):

1. `start-runner` (on `ubuntu-latest`): searches Vast offers by your filters, rents the cheapest match, and starts the GitHub runner on it with a [just-in-time config](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-a-repository). It waits until the runner is online and outputs its unique label. If a box does not come up in time, it destroys it and tries the next offer.
2. Your GPU job: `runs-on: ${{ needs.start-runner.outputs.label }}`.
3. `stop-runner` (on `ubuntu-latest`, `if: always()`): destroys the box with its label and checks it is gone from the instance list. With no label (start failed before setting one), it destroys nothing and warns: start already destroys its own boxes when it fails, and the other layers below cover the rest.

Cleanup has four layers, so a box is not left billing:

| Layer | When it fires |
|---|---|
| `stop` mode | Always, after the GPU job, including on failure or cancel. |
| Self-destroy on exit | The JIT runner exits after one job; the box then destroys itself with Vast's per-instance key. |
| Max runtime | The box destroys itself after `max-runtime-minutes` (default 240), whatever happens. |
| Janitor | A scheduled workflow destroys `gha:` boxes older than `max-age-minutes`, and boxes with no start time whose run has completed. |

## Setup

1. Add two repository secrets:
   - `VAST_API_KEY`: from https://cloud.vast.ai/manage-keys/
   - `RUNNER_ADMIN_TOKEN`: a token that can register runners. GitHub's built-in `GITHUB_TOKEN` cannot. Either a classic token with the `repo` scope, or a fine-grained personal access token for this repo with these repository permissions:

     | Permission | Used for |
     |---|---|
     | Administration: Read and write | Create the just-in-time runner config, list runners, delete runners (`start`, `stop`, `janitor`) |
     | Actions: Read | `janitor`: check the run of a box that has no start time |
     | Pull requests: Read | `start` on `issue_comment`: look up the pull request's head repository. Contents: Read also works. |
     | Metadata: Read | Every fine-grained token has it. `janitor` uses it to tell a deleted run from a repository the token cannot see. |

     Without Actions: Read, the janitor leaves boxes with no start time in place and warns. Without Pull requests: Read, `start` refuses `issue_comment` runs. A 403 from GitHub names the missing permission in the log. With `janitor-scope: account`, the token also needs Actions: Read on every repository whose boxes it should check.
2. Copy [`.github/workflows/gpu-test.yml`](.github/workflows/gpu-test.yml) and change the GPU job's steps.
3. Optional: copy [`.github/workflows/janitor.yml`](.github/workflows/janitor.yml).

```yaml
permissions:
  contents: read

jobs:
  start-runner:
    runs-on: ubuntu-latest
    outputs:
      label: ${{ steps.vast.outputs.label }}
    steps:
      - id: vast
        uses: Teraflop-Inc/vast-gpu-runner@v1
        with:
          mode: start
          vast-api-key: ${{ secrets.VAST_API_KEY }}
          github-token: ${{ secrets.RUNNER_ADMIN_TOKEN }}
          gpu-name: "RTX 4090,RTX 3090"
          min-vram-gb: 24

  gpu-test:
    needs: start-runner
    runs-on: ${{ needs.start-runner.outputs.label }}
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - run: nvidia-smi
      - run: /venv/main/bin/python -m pytest tests/gpu

  stop-runner:
    needs: [start-runner, gpu-test]
    if: ${{ always() }}
    runs-on: ubuntu-latest
    steps:
      - uses: Teraflop-Inc/vast-gpu-runner@v1
        with:
          mode: stop
          vast-api-key: ${{ secrets.VAST_API_KEY }}
          github-token: ${{ secrets.RUNNER_ADMIN_TOKEN }}
          label: ${{ needs.start-runner.outputs.label }}
```

## Inputs

See [`action.yml`](action.yml) for every input and default. The main ones:

| Input | Default | Notes |
|---|---|---|
| `mode` | | `start`, `stop` or `janitor` |
| `gpu-name` | any | Comma-separated Vast names, e.g. `RTX 4090,RTX 3090,L4` |
| `min-vram-gb` | `16` | Per GPU, in GB as the card is sold (24 matches RTX 4090, RTX 3090, L4) |
| `num-gpus` | `1` | |
| `min-reliability` | `0.98` | Vast host reliability score |
| `verified` | `true` | Only verified hosts |
| `max-price` | none | Total $/hour cap. Without it, the cheapest match is rented. |
| `exclude-countries` | `CN` | GitHub is often slow or unreachable from mainland China. |
| `image` | `vastai/pytorch:@vastai-automatic-tag` | Vast picks the tag that matches the host's CUDA. PyTorch is in `/venv/main`. |
| `max-runtime-minutes` | `240` | Self-destroy backstop |
| `allow-fork-prs` | `false` | See Security |

Outputs: `label`, `instance-id`, `gpu-name`, `price-per-hour`.

## Security

**What reaches the rented box:** the runner's just-in-time config, passed as an environment variable when the box is created. It can register one runner, once, for this repo, and that runner takes one job. It is not a reusable token. Then, while the job runs, everything the job has: your code, the job's `GITHUB_TOKEN`, and any secret you pass to the job.

**What never reaches the box:** your Vast API key and the admin token in `github-token`. Both stay on GitHub's hosted runner and are masked in logs.

**What the job can read:** the job runs as root on the box, so it can read the runner config. The bootstrap only removes it from `/etc/environment` and keeps it off the runner's command line (so it is not in `ps` output). It is still in `/proc/<pid>/environ` of the processes started with it (the container's first process, the bootstrap, and `run.sh`), and the runner writes it, decoded, to `.runner`, `.credentials` and `.credentials_rsaparams` in `/opt/actions-runner`. With those a job can act as its own runner, which is registered for this one job only. Vast's per-instance key (`CONTAINER_API_KEY`) is removed from the runner's environment but is also in the container's first process; its worst use is stopping or destroying that same box.

**What the host can still see:** a Vast host controls the machine, so it can read anything in the container, including the runner config before the runner uses it. A host that does so can start the runner itself and take the job, with the job's `GITHUB_TOKEN` and secrets. So:

- Give the GPU job no secrets, and keep deploy credentials on GitHub-hosted jobs.
- Set `permissions: contents: read` (or less) on the workflow, so the job's `GITHUB_TOKEN` cannot write.
- Check out with `persist-credentials: false`, so the token is not left in `.git/config` on the host's disk.

**Labels:** the runner gets one label, unique to the run (see Labels). No shared label is added, because a runner with a shared label can be taken by any queued job that asks for that label, including one from another workflow. Do not use `runs-on: self-hosted` alone in a repository that uses this action: if GitHub gives the runner its default labels, such a job could take the box.

**Fork pull requests:** `start` refuses to rent when the run could execute a fork's code. It checks `pull_request`, `pull_request_target`, `pull_request_review` and `pull_request_review_comment` (the pull request's head repository), `workflow_run` (the triggering run's head repository), `check_run` and `check_suite` (refused unless the payload shows the head repository, or lists only pull requests from this repository), `status` (refused unless the commit is on a branch of this repository), and `issue_comment` on a pull request (it asks GitHub for the head repository with `github-token`, and refuses if it cannot tell). A missing head repository, as with a deleted fork, counts as a fork. Other events are not checked. This check runs before the Vast key is read, so a fork run fails with `Refusing to rent a GPU`. To allow forks, set `allow-fork-prs: true` and require approval for fork workflows (Settings, Actions, "Require approval for all external contributors"), or run the GPU job behind an environment with required reviewers.

## Janitor

```yaml
on:
  schedule:
    - cron: "17 * * * *"
jobs:
  janitor:
    runs-on: ubuntu-latest
    steps:
      - uses: Teraflop-Inc/vast-gpu-runner@v1
        with:
          mode: janitor
          vast-api-key: ${{ secrets.VAST_API_KEY }}
          github-token: ${{ secrets.RUNNER_ADMIN_TOKEN }}
          max-age-minutes: 240
```

By default it only touches boxes labeled `gha:<this repo>:`. `janitor-scope: account` widens it to every `gha:` box on the Vast account. `dry-run: true` lists without destroying.

- A box older than `max-age-minutes` is destroyed. A box that is already gone counts as destroyed.
- Vast leaves a box's start time empty until it starts, and a box stuck before that never runs its own self-destroy timer. For such a box, the janitor asks GitHub about the run attempt in its label, and destroys the box once that attempt has completed, or once the run has been deleted (GitHub answers 404 for the run but the token can see the repository). If GitHub cannot say (no token, a missing permission, or no access to that repository), the box is left and the run shows a warning.
- With a token, it also deletes offline `vast-*` runners whose box is gone. Without one, the run shows a warning.
- If any destroy, delete or runner list fails, the janitor still tries the rest and prints its warnings, then fails the run and lists what failed.

## Labels

Each box is labeled `gha:<owner>/<repo>:<run_id>:<run_attempt>:<random>`. The runner label is `vast-<run_id>-<run_attempt>-<random>`, and the runner has no other label. You can see every CI box on your Vast account by its `gha:` label.

## Tests

`node --test` runs the unit tests (no network). `test/modes.test.mjs` runs start, stop and janitor against stubbed Vast and GitHub clients.

## License

MIT. See [LICENSE](LICENSE).
