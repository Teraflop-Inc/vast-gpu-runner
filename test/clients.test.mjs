import test from "node:test";
import assert from "node:assert/strict";
import { vast, github, io } from "../src/clients.mjs";

const slept = [];
io.sleep = async (ms) => { slept.push(ms); };

/** Each element is a Response to return or an Error to throw, in order. */
function stubFetch(script) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || "GET" });
    const next = script.shift();
    if (!next) throw new Error("unexpected extra fetch");
    if (next instanceof Error) throw next;
    return next;
  };
  return calls;
}

const json = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test("create is sent once: a 5xx or network error throws with unsure set instead of retrying", async () => {
  slept.length = 0;
  let calls = stubFetch([json(502)]);
  await assert.rejects(vast("k").create(1, {}), (e) => e.unsure === true && e.status === 502);
  assert.equal(calls.length, 1);

  calls = stubFetch([new TypeError("fetch failed")]);
  await assert.rejects(vast("k").create(1, {}), (e) => e.unsure === true && /fetch failed/.test(e.message));
  assert.equal(calls.length, 1);
  assert.deepEqual(slept, [], "no retry wait");
});

test("create retries a 429, which was refused and so cannot have rented a box", async () => {
  const calls = stubFetch([json(429), json(200, { new_contract: 9 })]);
  assert.deepEqual(await vast("k").create(1, {}), { new_contract: 9 });
  assert.equal(calls.length, 2);
});

test("other calls retry a 5xx or network error, then give up with unsure set", async () => {
  let calls = stubFetch([json(503), new TypeError("fetch failed"), json(200, { instances: [{ id: 1 }] })]);
  assert.deepEqual(await vast("k").list(), [{ id: 1 }]);
  assert.equal(calls.length, 3);

  calls = stubFetch([1, 2, 3, 4].map(() => new TypeError("fetch failed")));
  await assert.rejects(vast("k").destroy(5), (e) => e.unsure === true);
  assert.equal(calls.length, 4);
});

test("a 4xx is not retried", async () => {
  const calls = stubFetch([json(404, { msg: "no such instance" })]);
  await assert.rejects(vast("k").destroy(5), (e) => e.status === 404 && !e.unsure);
  assert.equal(calls.length, 1);
});

test("a 403 names the token permission the call needs", async () => {
  const gh = github("t", "acme/kernels");
  stubFetch([json(403, { message: "Resource not accessible by personal access token" }, { "X-Accepted-GitHub-Permissions": "actions=read" })]);
  await assert.rejects(gh.runAttempt("acme/kernels", 1, 1), /lacks "Actions: read on acme\/kernels" \(GitHub accepts: actions=read\)/);
  stubFetch([json(403, {})]);
  await assert.rejects(gh.pull(7), /lacks "Pull requests: read"/);
  stubFetch([json(403, {})]);
  await assert.rejects(gh.runners(), /lacks "Administration: read"/);
  stubFetch([json(403, {})]);
  await assert.rejects(gh.jitConfig("n", ["n"]), /lacks "Administration: read and write"/);
});

test("repoVisible is false on 404 and true on 200", async () => {
  const gh = github("t", "acme/kernels");
  stubFetch([json(404)]);
  assert.equal(await gh.repoVisible("other/private"), false);
  stubFetch([json(200, { full_name: "acme/kernels" })]);
  assert.equal(await gh.repoVisible("acme/kernels"), true);
});
