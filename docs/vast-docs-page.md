---
title: "GPU CI with GitHub Actions"
description: "Run your GitHub Actions GPU tests on a Vast.ai GPU that is rented for one job and destroyed afterward."
---

# GPU CI with GitHub Actions

GitHub's hosted runners have no GPU, or cost several times the market rate. With the `vast-gpu-runner` action, each workflow run rents one Vast.ai GPU, runs your GPU job on it as a self-hosted runner, and destroys it when the job ends. You pay per second for the minutes the job runs.

In our tests on an RTX 3090 at $0.15 to $0.18 per hour, the GPU job started about 2 minutes after the workflow started, and a run with a 20 second test cost about 2 cents, including disk and bandwidth.

## How it works

1. A `start-runner` job on a free GitHub-hosted runner searches Vast for the cheapest offer matching your filters and rents it.
2. The rented instance downloads the GitHub Actions runner and registers with a just-in-time config: it takes exactly one job, then exits.
3. Your GPU job runs on it with `runs-on: ${{ needs.start-runner.outputs.label }}`.
4. A `stop-runner` job destroys the instance, even when the GPU job fails or is canceled.

Each instance carries the label `gha:<owner>/<repo>:<run_id>:...`, so you can find CI instances in the console or with `vastai show instances`.

## Before you start

- A Vast.ai account with credit, and an API key from [Keys](https://cloud.vast.ai/manage-keys/).
- A GitHub token that can register runners on your repository. GitHub's built-in `GITHUB_TOKEN` cannot. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) for the repository with **Administration: Read and write**.

## Step 1: add the secrets

In your repository, open **Settings → Secrets and variables → Actions** and add:

| Name | Value |
|---|---|
| `VAST_API_KEY` | Your Vast.ai API key |
| `RUNNER_ADMIN_TOKEN` | The GitHub token from above |

## Step 2: add the workflow

Save this as `.github/workflows/gpu-tests.yml`. Change the steps in `gpu-test` to run your own tests.

```yaml
name: GPU tests

on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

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
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - run: nvidia-smi
      - run: /venv/main/bin/python -c "import torch; assert torch.cuda.is_available(); print(torch.cuda.get_device_name(0))"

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

Push it. The **start-runner** job prints the GPU, price, and location it rented, and the run summary shows the estimated cost when the instance is destroyed.

<Note>
Keep `if: ${{ always() }}` on `stop-runner`. It is what destroys the instance when your tests fail.
</Note>

## Choosing a GPU

| Input | Default | What it does |
|---|---|---|
| `gpu-name` | any | Comma-separated GPU names as Vast lists them: `RTX 4090`, `RTX 3090`, `RTX 5090`, `L4`, `A100 SXM4`, `H100 SXM` |
| `min-vram-gb` | `16` | Minimum memory per GPU |
| `num-gpus` | `1` | GPUs per instance |
| `max-price` | none | Highest total $/hour to accept |
| `min-reliability` | `0.98` | Host reliability score |
| `verified` | `true` | Only verified hosts |
| `image` | `vastai/pytorch:@vastai-automatic-tag` | Any Docker image. The default has PyTorch in `/venv/main` and is cached on many hosts, so it starts fast. |

To see what matches before you run, use the CLI:

```bash
vastai search offers 'gpu_name in ["RTX 4090","RTX 3090"] gpu_ram>=24 reliability>0.98 verified=true rentable=true' -o dph_total
```

If an instance does not bring the runner online in time (default 10 minutes), the action destroys it and tries the next offer, up to 3 times.

## Cleaning up leaked instances

The action destroys instances in three ways: the `stop-runner` job, the instance destroying itself when its one job ends, and a 4 hour self-destroy timer. As a fourth layer, schedule the janitor. It destroys this repository's `gha:` instances older than a limit.

```yaml
name: Vast runner janitor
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

## Security

- **Pull requests from forks are refused by default.** A fork's code would run on an instance you pay for. To allow them, set `allow-fork-prs: true` and turn on **Require approval for all external contributors** under **Settings → Actions → General**.
- **Your Vast API key and GitHub token never reach the instance.** They stay on GitHub's hosted runner. The instance gets only a single-use runner config.
- **The host can see what runs on its machine.** Do not give the GPU job production or deploy credentials. Keep those in GitHub-hosted jobs.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `No Vast offer matches` | Widen `gpu-name`, lower `min-vram-gb` or `min-reliability`, or raise `max-price`. |
| `github generate-jitconfig: HTTP 403` | The token lacks **Administration: write** on the repository. |
| `vast-api-key is empty` on a pull request | GitHub does not pass secrets to pull requests from forks. See Security. |
| Runner never comes online | The action retries other hosts. If all fail, check the instance log in the Vast console. |
