import assert from "node:assert/strict";
import test from "node:test";
import { answerHost } from "./run-answer.test-support.ts";
import { runView, type RunEvent } from "./run-view.ts";

const host = "https://ci.invalid", run = `${host}/runs/run-1`;

test("a run's page answers its questions for a person who signed in, once each, and says who answered", { timeout: 60_000 }, async t => {
  const { runtime, visitor } = await answerHost();
  t.after(() => runtime.dispose());
  await (await runtime.dispatchFetch(`${host}/start/run-1`)).text();
  const ada = await visitor({ email: "ada@example.com" }), grace = await visitor({ email: "grace@example.com" }), service = await visitor({ common_name: "agent.access" });
  const page = async (who: Record<string, string>) => {
    const response = await runtime.dispatchFetch(run, { headers: { ...who, accept: "text/html" } });
    return { status: response.status, html: await response.text() as string, headers: response.headers };
  };
  const shown = await page(ada);
  assert.match(shown.html, /content="ada@example\.com"/);
  assert.deepEqual([shown.headers.get("content-security-policy"), shown.headers.get("x-frame-options")], ["frame-ancestors 'none'", "DENY"]);
  assert.match((await page(service)).html, /content=""/, "a service token looks, without buttons");
  assert.equal((await page({ "cf-access-authenticated-user-email": "ada@example.com" })).status, 401, "nothing without Access in front");

  /** The page's own view, read until `ready`. */
  const view = async (ready: (view: ReturnType<typeof runView>) => boolean) => {
    const response = await runtime.dispatchFetch(`${run}/events`, { headers: ada }), reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      text += value ?? "";
      const events = text.split("\n").slice(0, -1).map(line => JSON.parse(line) as RunEvent), seen = runView("run-1", events, Date.now(), host);
      if (ready(seen)) { await reader.cancel(); return seen; }
      assert.ok(!done, text);
    }
  };
  const answer = async (url: string, decision: string, who: Record<string, string>, from: Record<string, string> = { "sec-fetch-site": "same-origin" }) => {
    const response = await runtime.dispatchFetch(url, { method: "POST", body: JSON.stringify({ decision }), headers: { ...who, ...from, origin: host, "content-type": "application/json" } });
    return [response.status, (await response.text()).trim()];
  };
  const [staging] = (await view(({ questions }) => questions.length === 1)).questions;
  assert.equal((await answer(staging!.url, "approved", service))[0], 403);
  assert.equal((await answer(staging!.url, "approved", ada))[0], 200);
  assert.deepEqual(await answer(staging!.url, "rejected", grace), [409, "ada@example.com approved this before; this answer changed nothing."]);
  const second = await view(({ questions }) => questions.length === 2);
  assert.deepEqual(second.questions.map(({ title, answer, answeredAt }) => [title, answer, answeredAt !== undefined]),
    [["Ship to staging?", "Approved by ada@example.com", true], ["Ship to production?", undefined, false]], "one answer is for one question");
  assert.equal((await answer(second.questions[1]!.url, "rejected", grace))[0], 200);
  const ended = await view(({ over }) => over);
  assert.deepEqual(ended.questions.map(({ answer }) => answer), ["Approved by ada@example.com", "Rejected by grace@example.com"]);
  // An agent passes on a yes with `ci approve`: the run says that, and never a person's name.
  await (await runtime.dispatchFetch(`${host}/start/run-2`)).text();
  const forged = { ...service, "cf-access-authenticated-user-email": "ada@example.com" };
  const other = (url: string) => url.replace("run-1", "run-2");
  assert.equal((await answer(other(staging!.url), "approved", forged, {}))[0], 200);
  assert.deepEqual(await answer(other(second.questions[1]!.url), "approved", { "x-access": "1", "cf-access-authenticated-user-email": "ada@example.com" }), [403, "Only a person who signs in to this host can answer here."]);
  assert.equal((await answer(other(second.questions[1]!.url), "approved", { "x-access": "1", "cf-access-authenticated-user-email": "ada@example.com" }, {}))[0], 200);
  assert.deepEqual((await (await runtime.dispatchFetch(`${host}/output/run-2`)).json() as { output: unknown }).output, { answers: ["approved by an agent token", "approved by somebody signed in through Access"] });
  assert.deepEqual((await (await runtime.dispatchFetch(`${host}/output/run-1`)).json() as { output: unknown }).output, { answers: ["approved by ada@example.com", "rejected by grace@example.com"] });
});
