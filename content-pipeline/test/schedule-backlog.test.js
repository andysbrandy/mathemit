"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run, slots } = require("../scripts/schedule-backlog");

async function main() {
  const queue = fs.mkdtempSync(path.join(os.tmpdir(), "mathemit-refill-"));
  const env = { BUFFER_API_KEY: "test", TIKTOK_CHANNEL_ID: "test", BUFFER_MAX_SCHEDULED: "2" };
  const now = new Date("2027-01-01T10:00:00Z");
  const existing = [{ status: "sent", sentAt: "2027-01-01T08:00:00Z", text: "sent" }, { status: "scheduled", dueAt: "2027-01-01T18:30:00Z", text: "old" }];
  const due = slots(existing, 2, now);
  assert.deepEqual(due, ["2027-01-02T12:00:00.000Z", "2027-01-02T18:30:00.000Z"]);
  assert.equal(slots([], 1, new Date("2027-07-01T08:00:00Z"))[0], "2027-07-01T11:00:00.000Z");
  function episode(name, record) { const dir = path.join(queue, name); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, "episode.json"), JSON.stringify(record)); }
  const base = { status: "bereit", captions: { tiktok: "first" }, gaps: [], technical: { verified: true } };
  const calls = [];
  try {
    episode("a", base);
    episode("b", { ...base, captions: { tiktok: "second" } });
    episode("c", { ...base, captions: { tiktok: "old" } });
    episode("d", { ...base, status: "freigegeben", buffer: { state: "creating" } });
    episode("e", { ...base, captions: { tiktok: "third" } });
    fs.mkdirSync(path.join(queue, "e", ".buffer-publish-lock"));
    const deps = { queue, env, now, getPosts: async () => existing, verify: () => {}, log: () => {}, auto: async (dir, e, injected) => injected.publish(dir, e), publish: async (dir, e, opts) => { calls.push([path.basename(dir), opts.dueAt]); return { postId: "mock", dueAt: opts.dueAt }; } };
    assert.equal((await run(deps)).scheduled, 1);
    assert.deepEqual(calls, [["a", "2027-01-02T12:00:00.000Z"]]);
    calls.length = 0;
    assert.equal((await run({ ...deps, getPosts: async () => [existing[1], existing[1]] })).reason, "full");
    assert.equal(calls.length, 0);
    fs.mkdirSync(path.join(queue, ".buffer-refill-lock"));
    await assert.rejects(run(deps), /Sperre/);
    fs.rmSync(path.join(queue, ".buffer-refill-lock"), { recursive: true });
    await assert.rejects(run({ ...deps, getPosts: async () => { throw Error("offline"); } }), /offline/);
    assert.equal(fs.existsSync(path.join(queue, ".buffer-refill-lock")), false);
    console.log("SCHEDULE_BACKLOG_OK");
  } finally { fs.rmSync(queue, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });