const VAST = "https://console.vast.ai";
const GH = process.env.GITHUB_API_URL || "https://api.github.com";

/** Tests replace sleep so retries take no wall time. */
export const io = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * need: the fine-grained token permission the call requires, named in the error on a 403 so a
 * missing permission is not mistaken for a refusal with no reason.
 * retryUnsure: false is for calls that must not be sent twice (renting a box). A timeout,
 * network error or 5xx may still have been carried out, so it throws with err.unsure set
 * and the caller checks what exists instead. A 429 was refused, so it is always retried.
 */
export async function call(url, opts, what, { retryUnsure = true, need = "" } = {}) {
  for (let i = 1; ; i++) {
    let res;
    try {
      res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      if (retryUnsure && i < 4) { await io.sleep(2000 * i); continue; }
      const err = new Error(`${what}: ${e.message}`);
      err.unsure = true;
      throw err;
    }
    if (res.status >= 500 && !retryUnsure) {
      const err = new Error(`${what}: HTTP ${res.status}`);
      err.status = res.status;
      err.unsure = true;
      throw err;
    }
    if ((res.status === 429 || res.status >= 500) && i < 4) {
      await io.sleep(3000 * i);
      continue;
    }
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 300) }; }
    if (!res.ok) {
      let msg = `${what}: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`;
      if (res.status === 403 && need) {
        const accepted = res.headers?.get?.("x-accepted-github-permissions");
        msg += `. The github-token likely lacks "${need}"${accepted ? ` (GitHub accepts: ${accepted})` : ""}.`;
      }
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return body;
  }
}

export function vast(apiKey) {
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  return {
    searchOffers: (q) => call(`${VAST}/api/v0/bundles/`, { method: "POST", headers: h, body: JSON.stringify(q) }, "vast search offers").then((b) => b.offers || []),
    create: (offerId, body) => call(`${VAST}/api/v0/asks/${offerId}/`, { method: "PUT", headers: h, body: JSON.stringify(body) }, "vast create instance", { retryUnsure: false }),
    destroy: (id) => call(`${VAST}/api/v0/instances/${id}/`, { method: "DELETE", headers: h }, `vast destroy ${id}`),
    /** All instances on the account, optionally filtered server-side by exact label. */
    async list(label) {
      const out = [];
      let token = null;
      do {
        const p = new URLSearchParams({
          select_cols: JSON.stringify(["id", "label", "actual_status", "cur_state", "intended_status", "gpu_name", "num_gpus", "dph_total", "start_date", "status_msg", "geolocation", "machine_id"]),
        });
        if (label) p.set("select_filters", JSON.stringify({ label: { eq: label } }));
        if (token) p.set("after_token", token);
        const b = await call(`${VAST}/api/v1/instances/?${p}`, { headers: h }, "vast list instances");
        out.push(...(b.instances || []));
        token = b.next_token;
      } while (token);
      return out;
    },
  };
}

export function github(token, repo) {
  const h = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "vast-gpu-runner" };
  const base = `${GH}/repos/${repo}/actions/runners`;
  const ADMIN_W = "Administration: read and write";
  return {
    jitConfig: (name, labels) => call(`${base}/generate-jitconfig`, { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify({ name, runner_group_id: 1, labels }) }, "github generate-jitconfig", { need: ADMIN_W }),
    async runners(name) {
      const out = [];
      for (let page = 1; ; page++) {
        const p = new URLSearchParams({ per_page: "100", page: String(page) });
        if (name) p.set("name", name);
        const b = await call(`${base}?${p}`, { headers: h }, "github list runners", { need: "Administration: read" });
        out.push(...(b.runners || []));
        if ((b.runners || []).length < 100) return out;
      }
    },
    pull: (n) => call(`${GH}/repos/${repo}/pulls/${n}`, { headers: h }, `github pull ${n}`, { need: "Pull requests: read" }),
    runAttempt: (fullRepo, runId, attempt) => call(`${GH}/repos/${fullRepo}/actions/runs/${runId}/attempts/${attempt}`, { headers: h }, `github run ${runId} attempt ${attempt}`, { need: `Actions: read on ${fullRepo}` }),
    /** Metadata: read, which every fine-grained token has for the repositories it can see. */
    repoVisible: (fullRepo) => call(`${GH}/repos/${fullRepo}`, { headers: h }, `github repo ${fullRepo}`).then(() => true, (e) => { if (e.status === 404) return false; throw e; }),
    deleteRunner: (id) => call(`${base}/${id}`, { method: "DELETE", headers: h }, `github delete runner ${id}`, { need: ADMIN_W }),
    latestRunnerUrl: async () => {
      const b = await call(`${GH}/repos/actions/runner/releases/latest`, { headers: h }, "github runner release");
      const a = (b.assets || []).find((x) => /^actions-runner-linux-x64-[\d.]+\.tar\.gz$/.test(x.name));
      if (!a) throw new Error("no linux-x64 asset in the latest actions/runner release");
      return { version: b.tag_name, url: a.browser_download_url, size: a.size };
    },
  };
}
