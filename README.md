# vast-gpu-runner

A GitHub Action that rents one [Vast.ai](https://vast.ai) GPU, registers it as a single-job GitHub Actions runner, runs your GPU job on it, and destroys it.

Real-GPU CI for cents a run, with no runner to keep alive.

## How it works

Three jobs, the same shape as [machulav/ec2-github-runner](https://github.com/machulav/ec2-github-runner):

1. `start-runner` (on `ubuntu-latest`): searches Vast offers by your filters, rents the cheapest match, and starts the GitHub runner on it with a [just-in-time config](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-a-repository). It waits until the runner is online and outputs its unique label. If a box does not come up in time, it destroys it and tries the next offer.
2. Your GPU job: `runs-on: ${{ needs.start-runner.outputs.label }}`.
3. `stop-runner` (on `ubuntu-latest`, `if: always()`): destroys the box and checks it is gone from the instance list.

Cleanup has four layers, so a box is not left billing:

| Layer | When it fires |
|---|---|
| `stop` mode | Always, after the GPU job, including on failure or cancel. |
| Self-destroy on exit | The JIT runner exits after one job; the box then destroys itself with Vast's per-instance key. |
| Max runtime | The box destroys itself after `max-runtime-minutes` (default 240), whatever happens. |
| Janitor | A scheduled workflow destroys `gha:` boxes older than `max-age-minutes`. |

## Setup

1. Add two repository secrets:
   - `VAST_API_KEY`: from https://cloud.vast.ai/manage-keys/
   - `RUNNER_ADMIN_TOKEN`: a fine-grained personal access token for this repo with **Administration: read and write** (or a classic token with `repo`). GitHub's built-in `GITHUB_TOKEN` cannot register runners.
2. Copy [`.github/workflows/gpu-test.yml`](.github/workflows/gpu-test.yml) and change the GPU job's steps.
3. Optional: copy [`.github/workflows/janitor.yml`](.github/workflows/janitor.yml).

```yaml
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
| `min-vram-gb` | `16` | Per GPU |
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

**What reaches the rented box:** only the runner's just-in-time config, passed as an environment variable. It can register one runner, once, for this repo, and the runner takes one job. It is not a reusable token.

**What never reaches the box:** your Vast API key and your GitHub token. Both stay on GitHub's hosted runner and are masked in logs.

**What the box has anyway:** Vast puts a per-instance key (`CONTAINER_API_KEY`) in every container; it acts only on that instance. The bootstrap removes it from the runner's environment, but your job runs as root and could still find it. The worst it allows is stopping or destroying that same box.

**Hosts:** a Vast host can see what runs on its machine. Do not put production secrets in a GPU job's environment. Use the box for tests that need a GPU, and keep deploy credentials on GitHub-hosted jobs.

**Fork pull requests:** `start` refuses to rent for a pull request from a fork, because the fork's code would run on a box you pay for, on a runner registered to your repo. GitHub does not pass secrets to `pull_request` runs from forks, so those fail anyway; the check matters for `pull_request_target` and `workflow_run`. To allow forks, set `allow-fork-prs: true` and require approval for fork workflows (Settings, Actions, "Require approval for all external contributors"), or run the GPU job behind an environment with required reviewers.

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

By default it only touches boxes labeled `gha:<this repo>:`. `janitor-scope: account` widens it to every `gha:` box on the Vast account. `dry-run: true` lists without destroying. With a token, it also deletes offline `vast-*` runners whose box is gone.

## Labels

Each box is labeled `gha:<owner>/<repo>:<run_id>:<run_attempt>:<random>`. The runner label is `vast-<run_id>-<run_attempt>-<random>`, plus `vast-gpu`. You can see every CI box on your Vast account by its `gha:` label.

## Tests

`node --test` runs the unit tests (no network).
