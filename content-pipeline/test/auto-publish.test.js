"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const auto = require("../lib/auto-publish");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mathemit-auto-"));
  const file = path.join(dir, "episode.json");
  const data = Buffer.from("test video");
  const record = { status: "bereit", gaps: [], captions: { tiktok: "Caption" }, technical: { verified: true, clipSha256: crypto.createHash("sha256").update(data).digest("hex") }, artifacts: { video: "clip.mp4" } };
  let published = 0;
  const deps = { publish: async () => { published++; return { postId: "mock" }; } };
  try {
    fs.writeFileSync(path.join(dir, "clip.mp4"), data);
    fs.writeFileSync(file, JSON.stringify(record));
    await auto.run(dir, {}, deps);
    assert.equal(JSON.parse(fs.readFileSync(file)).releasedBy, "automatisch");
    assert.equal(published, 1);
    await assert.rejects(auto.run(dir, {}, deps), /abgelehnt/);
    fs.writeFileSync(file, JSON.stringify({ ...record, technical: { ...record.technical, clipSha256: "a".repeat(64) } }));
    await assert.rejects(auto.run(dir, {}, deps), /Prüfsumme/);
    fs.writeFileSync(file, JSON.stringify({ ...record, gaps: ["Lücke"] }));
    await assert.rejects(auto.run(dir, {}, deps), /abgelehnt/);
    assert.equal(published, 1);
    console.log("AUTO_PUBLISH_OK");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });