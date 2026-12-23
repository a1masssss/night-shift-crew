import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createNotifier,
  endText,
  givenUpText,
  type NotifyFetch,
  type NotifyRequestInit,
  send,
  startText,
  WEBHOOK_PLACEHOLDER,
  type Webhook,
} from "../src/notify.ts";
import type { RunEvent, RunLogFields } from "../src/runlog.ts";

const WEBHOOK = "https://hooks.example/services/T000/B000/secret-token";
const RUN = "night-20261222T200000Z";
const END_AT = "2026-12-23T07:00:00.000Z";
const REPORT = "reports/2026-12-23.md";
const COUNTS = { merged: 3, failed: 1, "needs-human": 2 };

interface Post {
  readonly url: string;
  readonly init: NotifyRequestInit;
}

interface Logged {
  readonly event: RunEvent;
  readonly fields: RunLogFields;
}

/**
 * A webhook that reaches no network: it records each post and answers with `reply`, a status or
 * what the client throws. `logged` is what was written to the run log.
 */
function fakeWebhook(reply: unknown = 200) {
  const posts: Post[] = [];
  const logged: Logged[] = [];
  const fetch: NotifyFetch = async (target, init) => {
    posts.push({ url: target, init });
    if (typeof reply !== "number") throw reply;
    return { status: reply };
  };
  const webhook: Webhook = {
    url: WEBHOOK,
    fetch,
    log: (event, fields) => void logged.push({ event, fields }),
  };
  return { webhook, fetch, posts, logged };
}

/** The one `notify.failed` of a post that failed, as the run log holds it. */
function failure(kind: string, error: string): Logged {
  return { event: "notify.failed", fields: { role: "supervisor", detail: { kind, error } } };
}

test("the start message names the run and its end time", () => {
  assert.equal(
    startText({ runId: RUN, endAt: END_AT }),
    `Night shift run ${RUN} started; it ends at ${END_AT}.`,
  );
});

test("the given-up message names the item by its id and its title, with the reason there is", () => {
  const item = { id: "github-issue-44", title: "Add webhook notifications" };

  assert.equal(
    givenUpText(item),
    "Night shift left an item for a human: github-issue-44 (Add webhook notifications).",
  );
  assert.equal(
    givenUpText({ ...item, reason: "time budget exceeded" }),
    "Night shift left an item for a human: github-issue-44 (Add webhook notifications). Reason: time budget exceeded",
  );
  assert.equal(givenUpText({ ...item, reason: undefined }), givenUpText(item));
});

test("the end message states the headline numbers and where the report is", () => {
  assert.equal(
    endText({ runId: RUN, counts: COUNTS, report: REPORT }),
    `Night shift run ${RUN} finished: 3 merged, 1 failed, 2 left for a human. Report: ${REPORT}`,
  );
  assert.equal(
    endText({ runId: RUN, counts: COUNTS, report: undefined }),
    `Night shift run ${RUN} finished: 3 merged, 1 failed, 2 left for a human. The report was not written.`,
  );
});

test("a message is one POST of a JSON text to the webhook, with a time limit", async () => {
  const { webhook, posts, logged } = fakeWebhook(204);

  await send(webhook, "start", 'Run "one" started');

  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.equal(post?.url, WEBHOOK);
  assert.equal(post?.init.method, "POST");
  assert.deepEqual(post?.init.headers, { "Content-Type": "application/json" });
  assert.equal(post?.init.body, '{"text":"Run \\"one\\" started"}');
  assert.ok(post?.init.signal instanceof AbortSignal);
  assert.equal(post.init.signal.aborted, false);
  assert.deepEqual(logged, []);
});

test("without a webhook URL nothing is posted and nothing is logged", async () => {
  for (const url of [undefined, ""]) {
    const { webhook: on, posts, logged } = fakeWebhook(500);
    const webhook = { ...on, url };
    const notifier = createNotifier({ ...webhook, runId: RUN, counts: () => COUNTS });

    await send(webhook, "start", "hello");
    await notifier.started(END_AT);
    await notifier.givenUp({ id: "a", title: "Do a" });
    await notifier.finished(REPORT);

    assert.deepEqual(posts, []);
    assert.deepEqual(logged, []);
  }
});

test("a post the client rejects is logged once and not sent again", async () => {
  const { webhook, posts, logged } = fakeWebhook(new Error("connect ECONNREFUSED"));

  assert.equal(await send(webhook, "given-up", "hello"), undefined);

  assert.equal(posts.length, 1);
  assert.deepEqual(logged, [failure("given-up", "connect ECONNREFUSED")]);
});

test("an answer that is not a 2xx is logged once with its status and not sent again", async () => {
  for (const status of [199, 300, 404, 500]) {
    const { webhook, posts, logged } = fakeWebhook(status);

    assert.equal(await send(webhook, "end", "hello"), undefined);

    assert.equal(posts.length, 1);
    assert.deepEqual(logged, [failure("end", `the webhook answered ${status}`)]);
  }
});

test("a post that ran out of time is a failure like any other, with no second try", async () => {
  const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const { webhook, posts, logged } = fakeWebhook(timeout);

  assert.equal(await send(webhook, "start", "hello"), undefined);

  assert.equal(posts.length, 1);
  assert.deepEqual(logged, [failure("start", "The operation was aborted due to timeout")]);
});

test("the webhook URL is never logged, whatever the error says", async () => {
  const cause = new Error(`Failed to parse URL from ${WEBHOOK}`);
  const errors = [
    new TypeError("fetch failed", { cause }),
    new Error(`cannot reach ${WEBHOOK} or ${WEBHOOK}`),
    `refused by ${WEBHOOK}`,
  ];
  for (const error of errors) {
    const { webhook, logged } = fakeWebhook(error);

    await send(webhook, "start", "hello");

    assert.equal(logged.length, 1);
    assert.doesNotMatch(JSON.stringify(logged), /hooks\.example|secret-token/);
  }
  const { webhook, logged } = fakeWebhook(errors[0]);
  await send(webhook, "start", "hello");
  assert.deepEqual(logged, [
    failure("start", `fetch failed: Failed to parse URL from ${WEBHOOK_PLACEHOLDER}`),
  ]);
});

test("a long error is cut before it is logged", async () => {
  const { webhook, logged } = fakeWebhook(new Error("x".repeat(2000)));

  await send(webhook, "start", "hello");

  assert.deepEqual(logged, [failure("start", "x".repeat(500))]);
});

test("without a client of its own a message goes out through the global fetch", async (t) => {
  const { webhook, fetch, posts } = fakeWebhook();
  t.mock.method(globalThis, "fetch", fetch as unknown as typeof globalThis.fetch);

  await send({ url: webhook.url, log: webhook.log }, "start", "hello");

  assert.deepEqual(
    posts.map((post) => post.url),
    [WEBHOOK],
  );
});

test("the notifier of a run posts its three messages, each once", async () => {
  const { webhook, posts, logged } = fakeWebhook();
  const notifier = createNotifier({ ...webhook, runId: RUN, counts: () => COUNTS });
  const item = { id: "a", title: "Do a", reason: "time budget exceeded" };

  await notifier.started(END_AT);
  await notifier.givenUp(item);
  await notifier.finished(REPORT);

  assert.deepEqual(
    posts.map((post) => JSON.parse(String(post.init.body))),
    [
      { text: startText({ runId: RUN, endAt: END_AT }) },
      { text: givenUpText(item) },
      { text: endText({ runId: RUN, counts: COUNTS, report: REPORT }) },
    ],
  );
  assert.deepEqual(logged, []);
});

test("a notifier whose webhook is down logs each message it could not post", async () => {
  const { webhook, posts, logged } = fakeWebhook(503);
  const notifier = createNotifier({ ...webhook, runId: RUN, counts: () => COUNTS });

  await notifier.started(END_AT);
  await notifier.givenUp({ id: "a", title: "Do a" });
  await notifier.finished(undefined);

  assert.equal(posts.length, 3);
  assert.deepEqual(
    logged,
    ["start", "given-up", "end"].map((kind) => failure(kind, "the webhook answered 503")),
  );
});
