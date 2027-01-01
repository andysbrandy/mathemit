#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

async function publish(dir, env = process.env, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const curl = deps.curl || spawnSync;
  const manifest = path.join(dir, "episode.json");
  const video = path.join(dir, "clip.mp4");
  let record = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const caption = record.captions?.tiktok || record.caption;
  const host = env.W4Y_FTP_HOST, user = env.W4Y_FTP_USER, pass = env.W4Y_FTP_PASS;
  const ftpPath = env.W4Y_FTP_PATH || "/mapi/vid/tt/";
  const token = env.BUFFER_API_KEY, channel = env.TIKTOK_CHANNEL_ID;
  if (record.status !== "freigegeben" || !fs.existsSync(video) || !caption) throw Error("Freigegebene Episode, Video und Caption erforderlich.");
  if (!host || !user || !pass || !token || !channel) throw Error("FTP- oder Buffer-Zugangsdaten fehlen.");
  if (!/^[a-zA-Z0-9.-]+$/.test(host) || !/^\/[a-zA-Z0-9/_-]*\/?$/.test(ftpPath) || !/^[a-zA-Z0-9_-]+$/.test(record.slug || "") || /[\r\n]/.test(user + pass)) throw Error("Ungültiger FTP-Host, Pfad, Slug oder Zugangsdaten.");
  const lock = path.join(dir, ".buffer-publish-lock");
  try { fs.mkdirSync(lock); } catch (e) { if (e.code === "EEXIST") throw Error("Publish-Sperre vorhanden: Buffer zuerst auf bestehenden Post prüfen."); throw e; }
  let uncertain = false;
  const save = () => {
    const temp = manifest + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
    try { fs.writeFileSync(temp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 }); fs.renameSync(temp, manifest); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  };
  async function request(url, options) {
    const response = await fetcher(url, { ...options, signal: AbortSignal.timeout(90000) });
    const text = await response.text(); let data;
    try { data = JSON.parse(text); } catch { throw Error("Ungültige Buffer-Antwort (HTTP " + response.status + ")"); }
    if (!response.ok || data.errors) throw Error("Buffer HTTP " + response.status + ": " + (data.errors?.map(e => e.message).join("; ") || data.error || "Anfrage fehlgeschlagen"));
    return data;
  }
  const gql = async (query, variables = {}) => (await request("https://api.buffer.com", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ query, variables }) })).data;
  try {
    record = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (record.buffer?.postId || record.buffer?.state === "creating") throw Error("Post bereits vorhanden oder Ergebnis unklar; Buffer manuell prüfen.");
    const account = await gql("query { account { organizations { id } } }");
    const matches = [];
    for (const org of account.account.organizations) {
      const result = await gql("query($id: OrganizationId!) { channels(input: { organizationId: $id }) { id name service } }", { id: org.id });
      if (result.channels.some(c => c.id === channel && String(c.service).toLowerCase() === "tiktok")) matches.push(org.id);
    }
    if (matches.length !== 1) throw Error("TikTok-Kanal nicht eindeutig einer Organisation zugeordnet.");
    const filename = record.slug + "-" + crypto.randomBytes(6).toString("hex") + ".mp4";
    const publicUrl = "https://mapi.andybrandy.at/vid/tt/" + filename;
    const quote = value => '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    const result = curl("curl", ["--config", "-", "-sS", "--ssl-reqd", "--max-time", "300", "-T", video, "ftp://" + host + ftpPath.replace(/\/$/, "") + "/" + filename], { encoding: "utf8", input: "user = " + quote(user + ":" + pass) + "\n" });
    if (result.status !== 0) throw Error("FTPS-Upload fehlgeschlagen (curl " + result.status + ").");
    record.buffer = { state: "uploading_asset", videoUrl: publicUrl, channelId: channel, updatedAt: new Date().toISOString() };
    save();
    const asset = await request("https://uploads.buffer.com/uploads/url", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", prefer: "wait=30" }, body: JSON.stringify({ url: publicUrl, metadata: { filename, organizationId: matches[0] } }) });
    if (!asset.id) throw Error("Buffer lieferte keine Asset-ID.");
    let status = asset.status;
    for (let delay = 5000; status === "processing" && delay <= 40000; delay *= 2) {
      await (deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))))(delay);
      const data = await gql("query($org: OrganizationId!, $ids: [AssetId!]!) { assets(input: { organizationId: $org, ids: $ids }) { edges { node { id status } } } }", { org: matches[0], ids: [asset.id] });
      status = data.assets.edges.find(edge => edge.node.id === asset.id)?.node.status;
    }
    if (status !== "ready") throw Error("Buffer-Asset nicht bereit: " + status);
    record.buffer = { state: "creating", assetId: asset.id, videoUrl: publicUrl, channelId: channel, startedAt: new Date().toISOString() };
    save(); uncertain = true;
    const scheduling = deps.dueAt ? { mode: "customScheduled", dueAt: deps.dueAt } : { mode: "addToQueue" };
    const data = await gql("mutation CreatePost($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id dueAt status } } ... on MutationError { message } } }", { input: { text: caption, channelId: channel, schedulingType: "automatic", ...scheduling, assets: [{ video: { id: asset.id } }] } });
    if (!data.createPost?.post?.id) {
      if (data.createPost?.message) { record.buffer.state = "failed"; record.buffer.error = data.createPost.message; record.buffer.retryable = /scheduled posts limit reached/i.test(data.createPost.message); save(); uncertain = false; }
      throw Error("Buffer-Post nicht bestätigt: " + (data.createPost?.message || "unbekannte Antwort"));
    }
    record.buffer = { ...record.buffer, state: "scheduled", postId: data.createPost.post.id, dueAt: data.createPost.post.dueAt, postStatus: data.createPost.post.status, createdAt: new Date().toISOString() };
    save(); uncertain = false;
    return record.buffer;
  } catch (error) {
    if (uncertain) {
      record.buffer.error = "Ergebnis unklar: " + String(error.message).slice(0, 400);
      try { save(); } catch (_) { /* Sperre bleibt bestehen. */ }
    }
    if (!uncertain && !record.buffer?.postId && record.buffer?.state !== "creating") {
      record.buffer = { ...record.buffer, state: "failed", error: String(error.message).slice(0, 500), retryable: record.buffer?.retryable ?? true, updatedAt: new Date().toISOString() };
      try { save(); } catch (_) { /* Originalfehler bleibt sichtbar. */ }
    }
    throw error;
  } finally { if (!uncertain) fs.rmSync(lock, { recursive: true, force: true }); }
}

if (require.main === module) publish(process.argv[2] || "", process.env).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error("FEHLER: " + error.message); process.exitCode = 1; });
module.exports = { publish };