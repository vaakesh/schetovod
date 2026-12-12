import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { UploadQueue } from "../src/uploadQueue.ts";

const photo = new File(["invoice"], "page.jpg", { type: "image/jpeg" });
const owner = "meat/17";
const saved = {
  id: "A", version: 1, status: "filling", photos: ["image_1.jpg"],
  error: null, retries: 0, retry_at: null, invoice_id: null, summary: null,
};
const queued = { ...saved, status: "queued", version: 2 };
const failed = { ...saved, status: "failed", error: "503", retries: 3, version: 4 };

function setup(t, remote, actions = {}) {
  const calls = [];
  const queue = new UploadQueue(owner, {
    list: async () => remote,
    start: async (id, version) => {
      calls.push(["start", id, version]);
      return { ...queued, id, version: version + 1 };
    },
    remove: async (id, version, name) => calls.push(["remove", id, version, name]),
    save: async (transfer) => {
      calls.push(["save", transfer]);
      return { ...saved, id: transfer.id, status: transfer.start ? "queued" : "filling" };
    },
    remember: async (transfer) => calls.push(["remember", transfer]),
    forget: async (transfer) => calls.push(["forget", transfer]),
    pending: async () => [],
    ...actions,
  });
  t.after(queue.subscribe(() => {}));
  return { queue, calls, slots: () => queue.getSnapshot().slots };
}

test("a reload restores a failed upload without sending any photos or starting a job", async (t) => {
  const { queue, calls, slots } = setup(t, [failed]);

  await queue.refresh();

  assert.deepEqual(slots(), [failed]);
  assert.deepEqual(calls, []);
});

test("a double click on retry only starts the saved upload once", async (t) => {
  const { queue, calls, slots } = setup(t, [failed]);
  await queue.refresh();

  queue.retry("A");
  queue.retry("A");
  await setImmediate();

  assert.deepEqual(calls, [["start", "A", 4]]);
  assert.deepEqual(slots(), [{ ...queued, version: 5 }]);
});

test("a single upload saves a scoped backup then submits and clears it", async (t) => {
  const { queue, calls, slots } = setup(t, []);
  await queue.refresh();

  const { id } = queue.addFiles(null, [photo], true);
  await setImmediate();

  const transfer = { id, owner, files: [photo], version: 0, start: true };
  assert.deepEqual(calls, [["remember", transfer], ["save", transfer], ["forget", transfer]]);
  assert.deepEqual(slots(), [{ ...saved, id, status: "queued" }]);
});

test("an interrupted transfer resumes once with its original key on reload", async (t) => {
  const transfer = { id: "A", owner, files: [photo], version: 0, start: false };
  const { queue, calls, slots } = setup(t, [], {
    pending: async (key) => key === owner ? [transfer] : [],
  });

  await Promise.all([queue.refresh(), queue.refresh()]);
  await setImmediate();

  assert.deepEqual(calls, [["save", transfer], ["forget", transfer]]);
  assert.deepEqual(slots(), [saved]);
});

test("a lost response never resends an already accepted photo", async (t) => {
  const transfer = { id: "A", owner, files: [photo], version: 0, start: true };
  const { queue, calls, slots } = setup(t, [queued], {
    pending: async () => [transfer],
  });

  await queue.refresh();

  assert.deepEqual(calls, [["forget", transfer]]);
  assert.deepEqual(slots(), [queued]);
});

test("an older poll cannot overwrite a retry in progress", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  let first = true;
  const { queue, slots } = setup(t, [], {
    list: () => {
      if (!first) return promise;
      first = false;
      return Promise.resolve([failed]);
    },
  });
  await queue.refresh();

  const late = queue.refresh();
  queue.retry("A");
  await setImmediate();
  resolve([failed]);
  await late;

  assert.deepEqual(slots(), [{ ...queued, version: 5 }]);
});

test("starting a batch does not restart failed or already queued uploads", async (t) => {
  const { queue, calls } = setup(t, [saved, { ...failed, id: "B" }, { ...queued, id: "C" }]);
  await queue.refresh();

  queue.start();
  queue.start();
  await setImmediate();

  assert.deepEqual(calls, [["start", "A", 1]]);
});

test("removing a saved page changes the version used to start recognition", async (t) => {
  const { queue, calls } = setup(t, [{ ...saved, photos: ["image_1.jpg", "image_2.jpg"] }]);
  await queue.refresh();

  await queue.remove("A", "image_1.jpg");
  queue.start();
  await setImmediate();

  assert.deepEqual(calls, [["remove", "A", 1, "image_1.jpg"], ["start", "A", 2]]);
});

test("a failed refresh leaves the previous cards in place", async (t) => {
  let offline = false;
  const { queue, slots } = setup(t, [], {
    list: async () => {
      if (offline) throw new Error("offline");
      return [failed];
    },
  });
  await queue.refresh();
  offline = true;

  await queue.refresh();

  assert.deepEqual(slots(), [failed]);
  assert.equal(queue.getSnapshot().error, "offline");
});
