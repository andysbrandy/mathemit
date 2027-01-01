"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { publish } = require("../scripts/publish-to-buffer");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "buffer-test-"));
  const manifest = path.join(dir, "episode.json");
  const env = { W4Y_FTP_HOST: "example.test", W4Y_FTP_USER: "user", W4Y_FTP_PASS: "password", W4Y_FTP_PATH: "/mapi/vid/tt/", BUFFER_API_KEY: "key", TIKTOK_CHANNEL_ID: "channel" };
  const write = data => fs.writeFileSync(manifest, JSON.stringify(data));
  const base = { status: "freigegeben", slug: "test", captions: { tiktok: "caption" } };
  let requests = 0;
  let expectedDue = null;
  const fetch = async (url, opts) => {
    requests++;
    const body = JSON.parse(opts.body);
    let data;
    if (url.includes("uploads.buffer.com")) { assert.match(body.url, /^https:\/\/mapi\.andybrandy\.at\/vid\/tt\/test-/); data = { id: "asset", status: "processing" }; }
    else if (body.query.includes("account")) data = { data: { account: { organizations: [{ id: "org" }] } } };
    else if (body.query.includes("channels")) data = { data: { channels: [{ id: "channel", service: "tiktok" }] } };
    else if (body.query.includes("query($org")) data = { data: { assets: { edges: [{ node: { id: "asset", status: "ready" } }] } } };
    else { assert.equal(body.variables.input.assets[0].video.id, "asset"); assert.equal(body.variables.input.text, "caption"); assert.equal(body.variables.input.mode, expectedDue ? "customScheduled" : "addToQueue"); if (expectedDue) assert.equal(body.variables.input.dueAt, expectedDue); data = { data: { createPost: { post: { id: "post", status: "scheduled", dueAt: expectedDue || "later" } } } }; }
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  };
  const curl = (command, args, options) => { assert.equal(command, "curl"); assert(args.includes("--ssl-reqd")); assert(!args.includes("-u")); assert(options.input.includes("password")); return { status: 0 }; };
  try {
    fs.writeFileSync(path.join(dir, "clip.mp4"), "fake"); write(base);
    const result = await publish(dir, env, { fetch, curl, sleep: async () => {} });
    assert.equal(result.postId, "post"); assert.equal(JSON.parse(fs.readFileSync(manifest)).buffer.assetId, "asset");
    await assert.rejects(publish(dir, env, { fetch, curl }), /bereits vorhanden/);
    expectedDue = "2027-01-01T12:00:00.000Z"; write(base);
    assert.equal((await publish(dir, env, { fetch, curl, sleep: async () => {}, dueAt: expectedDue })).dueAt, expectedDue);
    expectedDue = null;
    write(base); await assert.rejects(publish(dir, { ...env, BUFFER_API_KEY: "" }, { fetch, curl }), /fehlen/);
    write({ ...base, status: "bereit" }); await assert.rejects(publish(dir, env, { fetch, curl }), /Freigegebene/);
    write(base); await assert.rejects(publish(dir, env, { fetch, curl: () => ({ status: 1 }) }), /FTPS/);
    assert.equal(fs.existsSync(path.join(dir, ".buffer-publish-lock")), false);
    write(base); await assert.rejects(publish(dir, env, { fetch: async (url, opts) => { if (url.includes("uploads")) throw Error("upload failed"); return fetch(url, opts); }, curl }), /upload failed/);
    write(base); await assert.rejects(publish(dir, env, { fetch: async (url, opts) => { if (JSON.parse(opts.body).query?.includes("mutation CreatePost")) throw Error("network"); return fetch(url, opts); }, curl, sleep: async () => {} }), /network/);
    assert.equal(JSON.parse(fs.readFileSync(manifest)).buffer.state, "creating");
    assert(fs.existsSync(path.join(dir, ".buffer-publish-lock")));
    assert(requests > 0);
    console.log("PUBLISH_BUFFER_OK");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });