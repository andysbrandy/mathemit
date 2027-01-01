"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const queue = require("../queue-episode");
const publisher = require("../scripts/publish-to-buffer");

/* Automatische Freigabe nur mit nachweisbarer Prüfung und unverändertem Clip. */
function verify(dir, allowedStatus = "bereit") {
  const file = path.join(dir, "episode.json");
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  if (record.status !== allowedStatus || !Array.isArray(record.gaps) || record.gaps.length || record.technical?.verified !== true) {
    throw Error("Automatische Freigabe abgelehnt: Prüfung nicht vollständig oder Episode nicht bereit.");
  }
  if (!record.captions?.tiktok?.trim() || !/^[a-f0-9]{64}$/i.test(record.technical.clipSha256 || "") || record.artifacts?.video !== "clip.mp4") {
    throw Error("Automatische Freigabe abgelehnt: TikTok-Caption, Clip oder Prüfsumme fehlt.");
  }
  const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, "clip.mp4"))).digest("hex");
  if (hash !== record.technical.clipSha256.toLowerCase()) throw Error("Automatische Freigabe abgelehnt: Clip-Prüfsumme stimmt nicht.");
  return record;
}

async function run(dir, env, deps = {}) {
  verify(dir);
  queue.release(dir, "automatisch");
  return (deps.publish || publisher.publish)(dir, env);
}

module.exports = { run, verify };

if (require.main === module) {
  run(process.argv[2] || "", process.env).then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error("FEHLER: " + error.message); process.exitCode = 1; });
}