#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const auto = require("../lib/auto-publish");
const publisher = require("./publish-to-buffer");

/* Lokale Zeit wird explizit in Wien interpretiert; auch im Sommer gilt 13/19:30. */
function dayKey(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
function slots(posts, count, now = new Date()) {
  const counts = new Map(), occupied = new Set();
  for (const post of posts) {
    if (!["scheduled", "sent"].includes(post.status)) continue;
    const when = post.status === "sent" ? post.sentAt : post.dueAt;
    if (!when) { if (post.status === "scheduled") throw Error("Geplanter Buffer-Post ohne Termin; keine Planung möglich."); continue; }
    const date = new Date(when);
    if (!Number.isFinite(date.getTime())) throw Error("Ungültiger Buffer-Termin; keine Planung möglich.");
    const key = dayKey(date);
    counts.set(key, (counts.get(key) || 0) + 1);
    occupied.add(date.getTime());
  }
  const result = [];
  /* Tageskalender für Wien via Intl statt Prozess-Zeitzone. */
  const today = dayKey(now);
  const [year, month, day] = today.split("-").map(Number);
  for (let d = 0; d < 370 && result.length < count; d++) {
    const base = new Date(Date.UTC(year, month - 1, day + d));
    const key = base.toISOString().slice(0, 10);
    for (const [hour, minute] of [[13, 0], [19, 30]]) {
      const local = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute);
      let candidate = local;
      for (let i = 0; i < 2; i++) {
        const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(candidate));
        const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
        candidate += local - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
      }
      if (candidate < now.getTime() + 300000 || (counts.get(key) || 0) >= 2 || occupied.has(candidate)) continue;
      counts.set(key, (counts.get(key) || 0) + 1); occupied.add(candidate); result.push(new Date(candidate).toISOString());
      if (result.length === count) break;
    }
  }
  return result;
}

async function getPosts(env, fetcher = fetch) {
  async function gql(query, variables = {}) {
    const response = await fetcher("https://api.buffer.com", { method: "POST", headers: { authorization: "Bearer " + env.BUFFER_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30000) });
    const data = await response.json();
    if (!response.ok || data.errors) throw Error("Buffer-Abfrage fehlgeschlagen: " + JSON.stringify(data.errors || response.status));
    return data.data;
  }
  const account = await gql("{ account { organizations { id } } }");
  const posts = [];
  for (const org of account.account.organizations) {
    let cursor = null;
    do {
      const result = await gql("query($org: OrganizationId!, $ch: ChannelId!, $after: String) { posts(first: 100, after: $after, input: { organizationId: $org, filter: { channelIds: [$ch] } }) { edges { node { id text status dueAt sentAt } } pageInfo { hasNextPage endCursor } } }", { org: org.id, ch: env.TIKTOK_CHANNEL_ID, after: cursor });
      posts.push(...result.posts.edges.map(e => e.node));
      const next = result.posts.pageInfo.hasNextPage ? result.posts.pageInfo.endCursor : null;
      if (result.posts.pageInfo.hasNextPage && (!next || next === cursor)) throw Error("Buffer-Paginierung unvollständig.");
      cursor = next;
    } while (cursor);
  }
  return posts;
}

async function run(options = {}) {
  const env = options.env || process.env;
  const queue = options.queue || path.resolve(__dirname, "../work/queue");
  const maxScheduled = Number(env.BUFFER_MAX_SCHEDULED || 10);
  if (!env.BUFFER_API_KEY || !env.TIKTOK_CHANNEL_ID || !Number.isInteger(maxScheduled) || maxScheduled < 1) throw Error("Buffer-Konfiguration unvollständig.");
  fs.mkdirSync(queue, { recursive: true });
  const lock = path.join(queue, ".buffer-refill-lock");
  try { fs.mkdirSync(lock); } catch (error) { if (error.code === "EEXIST") throw Error("Nachfüll-Sperre vorhanden; laufenden oder abgebrochenen Prozess prüfen."); throw error; }
  const log = options.log || console.log;
  try {
    const posts = await (options.getPosts || getPosts)(env);
    const free = Math.max(0, maxScheduled - posts.filter(p => p.status === "scheduled").length);
    if (!free) { log("Buffer voll: keine freien Plätze; beim nächsten Lauf erneut prüfen."); return { scheduled: 0, reason: "full" }; }
    const captions = new Set(posts.filter(p => p.status !== "draft").map(p => p.text));
    const candidates = [];
    for (const slug of fs.readdirSync(queue).sort()) {
      const dir = path.join(queue, slug), file = path.join(dir, "episode.json");
      if (!fs.existsSync(file)) continue;
      let r;
      try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { log("Übersprungen: Manifest unlesbar", slug); continue; }
      if (!(r.status === "bereit" || (r.status === "freigegeben" && r.buffer?.state === "failed")) || !r.captions?.tiktok?.trim() || r.buffer?.postId || fs.existsSync(path.join(dir, ".buffer-publish-lock"))) continue;
      if (r.buffer?.state === "failed" && r.buffer.retryable === false) { log("Übersprungen: Buffer-Fehler manuell prüfen", slug); continue; }
      if (r.status === "freigegeben" && (r.releasedBy !== "automatisch" || r.technical?.verified !== true || !Array.isArray(r.gaps) || r.gaps.length)) { log("Übersprungen: fehlender automatischer Prüfbeleg", slug); continue; }
      try { (options.verify || auto.verify)(dir, r.status); } catch (error) { log("Übersprungen: Prüfung fehlgeschlagen", slug, error.message); continue; }
      if (captions.has(r.captions.tiktok)) { log("Übersprungen: identische Caption bereits in Buffer", slug); continue; }
      captions.add(r.captions.tiktok); candidates.push({ slug, dir, record: r });
      if (candidates.length === free) break;
    }
    const due = slots(posts, candidates.length, options.now || new Date());
    if (due.length !== candidates.length) throw Error("Nicht genügend freie Termine.");
    let scheduled = 0;
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      if (Date.parse(due[i]) < Date.now() + 60000 && !options.now) throw Error("Termin zu nah; Nachfülllauf angehalten.");
      log("START", item.slug, due[i]);
      const result = item.record.status === "bereit"
        ? await (options.auto || auto.run)(item.dir, env, { publish: (dir, e) => (options.publish || publisher.publish)(dir, e, { dueAt: due[i] }) })
        : await (options.publish || publisher.publish)(item.dir, env, { dueAt: due[i] });
      log("OK", item.slug, result.postId, result.dueAt);
      if (Date.parse(result.dueAt) !== Date.parse(due[i])) throw Error("Buffer-Termin abweichend: " + item.slug);
      scheduled++;
    }
    log("Nachgefüllt:", scheduled, "von", free, "freien Plätzen.");
    return { scheduled, reason: "done" };
  } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

if (require.main === module) run().catch(error => { console.error("NACHFÜLLEN FEHLGESCHLAGEN:", error.message); process.exitCode = 1; });
module.exports = { run, slots, getPosts };