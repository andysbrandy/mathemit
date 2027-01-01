#!/usr/bin/env node
"use strict";

/*
 * P7.4.6 (vorbereitet) — Lokale Freigabe per Link.
 *
 * Nach dem Queue-Lauf liegt fertiges Material auf der Platte. Bis das Posten
 * automatisiert wird, muss dieses Material angesehen und freigegeben werden.
 * Dieses Skript stellt dafuer einen kleinen Server bereit, der auf einem
 * Rechner im eigenen Netz laeuft: er zeigt alle Queue-Episoden mit Video,
 * Caption und Hashtags und nimmt die Freigabe per Klick entgegen.
 *
 * Bewusste Grenzen — das ist kein Webserver und soll keiner werden:
 *
 * - Er bindet an alle Schnittstellen, damit der Link auch vom Handy im
 *   selben WLAN erreichbar ist. Das ist nur sicher, solange das Netz privat
 *   ist; das Netz ist ausdruecklich gemeint.
 * - Es gibt keine Anmeldung, weil es keine Nutzer gibt. Jeder im Netz darf
 *   freigeben. Deshalb wird der Token beim Start erzeugt und muss im Link
 *   mitgeschickt werden: ohne ihn werden keine Aenderungen angenommen.
 * - Es wird nichts veroeffentlicht. Der Server liest und schreibt ausschliesslich
 *   innerhalb von work/queue/ und ruft keine Plattform auf.
 * - Er beendet sich mit Strg-C. Es gibt keinen Dienst und keinen Watchdog.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const scene = require("./lib/isolated-scene");
const queue = require("./queue-episode");
const control = require("./lib/pipeline-control");

const fail = scene.fail;
const resolvePipelinePath = scene.resolvePipelinePath;

const DEFAULT_QUEUE = "content-pipeline/work/queue";
const DEFAULT_PORT = 8787;
const MANIFEST_NAME = "episode.json";
const VIDEO_NAME = "clip.mp4";

/* Nur diese Endpunkte. Alles andere wird abgelehnt statt "irgendwie" beantwortet. */
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp4": "video/mp4"
};

function usage() {
  return [
    "Verwendung: node content-pipeline/review-server.js [Optionen]",
    "",
    "  --queue <verzeichnis>  Zu pruefende Queue (Standard: " + DEFAULT_QUEUE + ")",
    "  --port <nummer>        Port (Standard: " + DEFAULT_PORT + ")",
    "  --host <adresse>       Nur an diese Adresse binden (Standard: alle)",
    "  --token <text>         Freigabe-Token; ohne Angabe wird eines erzeugt",
    "  --open                Oberflaeche mit Laufsteuerung (Standard: an)",
    "  --help                 Diese Hilfe anzeigen"
  ].join("\n");
}

function parseArgs(argv) {
  const opts = {
    queue: DEFAULT_QUEUE,
    port: DEFAULT_PORT,
    host: "0.0.0.0",
    token: "",
    /* P7.5 — Oberflaeche an; die reine Freigabeliste bleibt moeglich. */
    open: true
  };
  const known = ["--queue", "--port", "--host", "--token", "--open", "--list-only"];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(usage() + "\n");
      process.exit(0);
    }
    if (arg === "--open") {
      opts.open = true;
      continue;
    }
    if (arg === "--list-only") {
      opts.open = false;
      continue;
    }
    if (!known.includes(arg)) fail("Unbekannte Option: " + arg + "\n\n" + usage());
    if (i + 1 >= argv.length) fail("Für " + arg + " fehlt ein Wert.");
    const value = argv[++i];
    if (arg === "--queue") opts.queue = value;
    else if (arg === "--port") opts.port = Number(value);
    else if (arg === "--host") opts.host = value;
    else if (arg === "--token") opts.token = value;
  }
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) {
    fail("Port muss eine ganze Zahl zwischen 1024 und 65535 sein.");
  }
  opts.queue = resolvePipelinePath(opts.queue);
  if (!opts.token) opts.token = crypto.randomBytes(9).toString("base64url");
  return opts;
}


/*
 * Der Token muss im Link mitkommen. Ohne ihn wird nichts angenommen — das
 * ist der einzige Schutz, den dieser Server kennt, und mehr soll er nicht
 * vortaeuschen.
 */
function tokenOk(url, opts) {
  const given = url.searchParams.get("token");
  if (!given) return false;
  /* Vergleich in konstanter Zeit: ein Timing-Leak ist hier unwahrscheinlich,
     aber der Aufwand ist eine Zeile. */
  const a = Buffer.from(given);
  const b = Buffer.from(opts.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, function (char) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
  });
}

/*
 * Slugs werden aus dem Dateisystem gelesen und in HTML eingesetzt. Damit kein
 * fremder Pfad oder eine fremde Datei entsteht, wird jeder Slug gegen das
 * erlaubte Muster geprueft und jeder Zugriff auf work/queue/ begrenzt.
 */
function validSlug(slug) {
  return /^[A-Za-z0-9._-]{1,64}$/.test(slug) && slug.indexOf("..") === -1;
}

function episodeDir(opts, slug) {
  if (!validSlug(slug)) fail("Ungueltiger Name: " + slug);
  const dir = path.join(opts.queue, slug);
  if (path.dirname(path.resolve(dir)) !== path.resolve(opts.queue)) {
    fail("Name zeigt aus der Queue heraus: " + slug);
  }
  return dir;
}

function readManifest(opts, slug) {
  const file = path.join(episodeDir(opts, slug), MANIFEST_NAME);
  if (!fs.existsSync(file)) fail("Keine Queue-Episode in " + slug);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/*
 * P7.5 — Navigation.
 *
 * Von jeder Seite kommt man ueber die Leiste oben zurueck zur Werkstatt.
 * Ohne sie waere die Episodenseite eine Sackgasse: der einzige Weg zurueck
 * fuehrt ueber die Freigabeliste, und wer direkt auf "/e/..." verlinkt wird,
 * kommt nie bei der Werkstatt an.
 *
 * Die Leiste wird aus einer Quelle gebaut, damit Start, Freigabeliste und
 * Episodenseite nicht drei verschiedene Kopien pflegen.
 */
function nav(opts, active) {
  const q = "?token=" + encodeURIComponent(opts.token);
  const item = function (href, label, key) {
    const style = key === active ? ' class="on" aria-current="page"' : "";
    return "<a href=\"" + href + q + "\"" + style + ">" + escapeHtml(label) + "</a>";
  };
  return "<nav class=\"nav\">"
    + item("/", "Werkstatt", "studio")
    + item("/freigabe", "Freigabeliste", "freigabe")
    + "</nav>";
}

function page(opts, body, active) {
  return [
    "<!doctype html><html lang=\"de\"><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>Mathemit — Videowerkstatt</title><style>",
    ".brand{display:flex;align-items:center;gap:10px;margin-bottom:24px}.brand img{width:53px;height:53px;object-fit:contain;background:#fff;border-radius:14px;padding:4px}.brand span{display:grid;line-height:1.15}.brand strong{font-size:20px;letter-spacing:-.03em}.brand small{font-size:12px;color:#c5ded8}.dash-steps .process-button{display:grid;gap:8px;text-align:left;background:#f5f8fa;color:#1f2e45;border:1px solid #e4ecea;border-radius:12px;padding:15px;cursor:pointer;font:inherit;width:100%}.process-button:hover,.process-button:focus-visible{border-color:#168268;background:#eaf7f1;outline:2px solid #168268;outline-offset:2px}.process-button b{color:#168268;font-size:12px}.process-button small{color:#637589}.process-button span{color:#14705a;font-size:12px;font-weight:700;margin-top:8px}dialog{border:0;border-radius:20px;max-width:680px;width:calc(100% - 48px);max-height:85vh;padding:26px;box-shadow:0 24px 80px #102c4855;color:#1f2e45;line-height:1.6}dialog::backdrop{background:#102436aa}.modal-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}.modal-head h2{margin:4px 0 12px}.modal-close{font-size:28px;line-height:1;background:#edf3f1;color:#1f2e45;padding:3px 12px}.modal-done{margin-top:8px}.doc-links{overflow-wrap:anywhere}.doc-section a{display:inline-block;margin:4px 8px 4px 0}.doc-page{max-width:1000px;margin:auto}.doc-page pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6;background:#fff;padding:22px;border:1px solid #e2e8ee}",
    "body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f2f5f9;color:#1f2e45;margin:0;padding:24px}",
    ".dash-hero{background:linear-gradient(120deg,#102c48,#1d645a);color:white;padding:28px;border-radius:20px;display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:20px}.dash-hero h2{font-size:30px;margin:6px 0}.dash-hero p{margin:0;color:#d4e8e4}.dash-eyebrow{font-size:11px;letter-spacing:.13em;font-weight:800;color:#72d3bc}.dash-chip,.dash-count{border-radius:100px;padding:8px 12px;background:#dff4e9;color:#145c45;font-size:12px;font-weight:800;white-space:nowrap}.dash-steps{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.dash-steps div{background:#f5f8fa;border-radius:12px;padding:15px;display:grid;gap:8px}.dash-steps b{color:#168268;font-size:12px}.dash-steps small,.dash-item span,.dash-item small{color:#637589}.dash-list-head,.dash-title{display:flex;justify-content:space-between;align-items:center;gap:16px}.dash-item{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:16px 2px;border-top:1px solid #e8edf2;text-decoration:none;color:inherit}.dash-item:hover{background:#f7faf9}.dash-item div{display:grid;gap:5px}.dash-item span,.dash-item small{font-size:13px}.dash-right{text-align:right}.dash-right b{color:#1b7758;font-size:13px}.video-dash{max-width:1200px;margin:auto}.back{display:inline-block;margin-bottom:22px}.dash-title{margin-bottom:20px}.dash-title p{color:#637589}.detail-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px}.detail-grid video{margin:0 auto 24px;max-height:520px;width:auto;max-width:100%}.detail-steps{margin:0;padding:0;list-style:none}.detail-steps li{display:flex;justify-content:space-between;gap:16px;padding:13px 0;border-bottom:1px solid #e8edf2}.detail-steps span{text-align:right;color:#5b6b82;font-size:14px}@media(max-width:700px){body{padding:14px}.dash-hero,.dash-title{align-items:flex-start;flex-direction:column}.dash-steps{grid-template-columns:1fr 1fr}.detail-grid{grid-template-columns:1fr}.dash-item{align-items:flex-start}.dash-right{max-width:45%}}",
    "h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:0 0 12px}",
    ".meta{color:#5b6b82;font-size:14px;margin-bottom:20px}",
    ".card{background:#fff;border-radius:16px;padding:20px;margin-bottom:20px;box-shadow:0 1px 4px rgba(31,46,69,.10)}",
    "video{width:100%;max-width:360px;display:block;border-radius:12px;background:#000}",
    "pre{white-space:pre-wrap;font-family:inherit;font-size:14px;background:#f7f9fc;padding:12px;border-radius:10px}",
    ".tag{display:inline-block;background:#fdf0d5;color:#8a5a0b;padding:4px 10px;border-radius:999px;margin:0 6px 6px 0;font-size:13px;font-weight:600}",
    ".caption-grid{display:grid;gap:14px;grid-template-columns:1fr}",
    "@media(min-width:768px){.caption-grid{grid-template-columns:1fr 1fr 1fr}}",
    ".caption-card{background:#fff;border-radius:12px;padding:16px;margin-bottom:16px;box-shadow:0 1px 4px rgba(31,46,69,.10)}",
    ".caption-card h3{font-size:13px;margin:0 0 8px;text-transform:uppercase;letter-spacing:.04em;color:#5b6b82}",
    ".caption-tiktok h3{color:#000000}",
    ".caption-youtube h3{color:#ff0000}",
    ".caption-instagram h3{color:#C13584}",
    ".platform-label{display:inline-block;background:#f7f9fc;color:#5b6b82;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:700;margin-bottom:6px}",
    "button{background:#1f7a4d;color:#fff;border:0;padding:12px 20px;border-radius:10px;font-size:15px;font-weight:700;cursor:pointer}",
    "ul{list-style:none;padding:0;margin:0}a{color:#1f5fa8}",
    ".bereit{color:#1f7a4d;font-weight:700}.unvollstaendig{color:#b4341f;font-weight:700}",
    /* Die Leiste ist der Weg zurueck. Sie steht deshalb ueber allem. */
    ".nav{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}",
    ".nav a{padding:7px 14px;border-radius:999px;background:#fff;border:1px solid #dde4ee;font-size:14px;font-weight:600}",
    ".nav a.on{background:#1f2e45;color:#fff;border-color:#1f2e45}",
    /* P7.5 — Grosse Vorschau: Clip links gross, Angaben rechts daneben. */
    ".two{display:grid;grid-template-columns:minmax(320px,460px) 1fr;gap:18px;align-items:start}",
    "@media(max-width:860px){.two{grid-template-columns:1fr}}",
    ".player video{max-width:100%;border-radius:12px}",
    "dl{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:0;font-size:14px}",
    "dt{color:#5b6b82}dd{margin:0;overflow-wrap:anywhere}",
    /* Die Zeitleiste zeigt die Segmentanteile im Verhaeltnis der Dauer. */
    ".bar{display:flex;height:34px;border-radius:9px;overflow:hidden;border:1px solid #dde4ee}",
    ".part{background:#1f5fa8;color:#fff;display:flex;align-items:center;justify-content:center;",
    "font-size:11px;font-weight:700;overflow:hidden;white-space:nowrap;min-width:0}",
    ".part:nth-child(2n){background:#2f7ab5}.part:nth-child(3n){background:#1f2e45}",
    "</style></head><body>",
    nav(opts, active),
    body,
    "</body></html>"
  ].join("");
}

/*
 * P7.5 — Die grosse Vorschau.
 *
 * Auf der Episodenseite ist der Player nur eine von vier Karten. Wer sich
 * den Clip wirklich ansehen will, braucht ihn gross und die Angaben daneben.
 * Deshalb eine eigene Seite, erreichbar ueber den Link an der Videokarte
 * und aus der Warteschlange heraus.
 *
 * Der Ton startet nicht von selbst: ein Clip, der beim Oeffnen loslaeuft,
 * ist auf dem Handy unangenehm und nicht zurueckzunehmen.
 */
function renderPreview(opts, slug) {
  const record = readManifest(opts, slug);
  const hasVideo = fs.existsSync(path.join(episodeDir(opts, slug), record.artifacts.video));
  const tech = record.technical || {};
  const source = record.source || {};

  /* Fallback: aeltere Queue-Episoden haben noch die alte 'caption'-Struktur.
   * Dann wird dieselbe Caption fuer alle drei Plattformen verwendet. */
  const captions = record.captions || {
    tiktok: record.caption || "",
    youtube: record.caption || "",
    instagram: record.caption || ""
  };
  const hashtags = Array.isArray(record.hashtags) ? { tiktok: record.hashtags } : record.hashtags || {
    tiktok: [],
    youtube: [],
    instagram: []
  };

  const tags = hashtags.tiktok.map(function (tag) {
    return "<span class=\"tag\">" + escapeHtml(tag) + "</span>";
  }).join("");

  /* Die Zeitleiste macht sichtbar, was wann passiert — eine Angabe, die man
     sonst nur durch Zusehen pruefen kann. */
  const parts = [];
  let total = 0;
  /* Segmente stehen in der Reihenfolge, in der sie im Clip kommen. Eine
     feste Liste waere hier falsch: "vorher" gibt es nur in einer Vorlage. */
  const segments = Array.isArray(record.segments) ? record.segments : [];
  segments.forEach(function (segment) { total += segment.seconds || 0; });
  segments.forEach(function (segment) {
    const share = total ? Math.round((segment.seconds / total) * 100) : 0;
    const label = {
      hook: "Frage", vorher: "Schulweg", reveal: "Reveal",
      pause: "Denkpause", solution: "Auflösung", endcard: "Endcard"
    }[segment.id] || segment.id;
    const title = label + " — " + segment.seconds + " s";
    parts.push("<div class=\"part\" style=\"flex:" + Math.max(share, 4) + "\" title=\""
      + escapeHtml(title) + "\"><span>" + escapeHtml(label) + " "
      + escapeHtml(String(segment.seconds)) + "s</span></div>");
  });

  const shown = source.exerciseIndex === undefined ? (record.index || 0) : source.exerciseIndex;
  /* P7.5.2 — Gezeigt wird die Aufgabe aus dem Bild. Ohne Beleg wird nichts
     behauptet: eine erfundene "1." ist genau der Fehler, der zur falschen
     Caption gefuehrt hat. */
  const shownLabel = Number.isInteger(shown) && source.exerciseIndex !== undefined
    ? (shown + 1) + ". von " + (source.exerciseCount || "?")
    : "unbekannt";

  const rows = [
    ["Seed (Wiederholbar)", String(source.seed)],
    ["Schwierigkeitsstufe", String(source.difficulty)],
    ["Aufgaben in der Episode", String(source.exerciseCount)],
    ["Gezeigte Aufgabe", shownLabel],
    ["Frage im Clip", String(source.shownPrompt || "—")],
    ["Hook-Vorlage", String(record.hook || source.hook || "frage")],
    ["Format", tech.stage ? tech.stage.width + " × " + tech.stage.height : "—"],
    ["Dauer", String(tech.durationSeconds) + " s"],
    ["Bilder", String(tech.frameCount) + " Frames"],
    ["Bildrate", String(tech.fps || "—") + " fps"],
    ["Gegengeprüft", tech.verified ? "ja" : "nein"],
    ["Codec", tech.codecs ? tech.codecs.video + " / " + tech.codecs.pixFmt : "—"],
    ["Ton", tech.codecs ? (tech.codecs.audio ? "ja" : "nein (stumm)") : "—"],
    ["Status", String(record.status)],
    ["Freigegeben am", record.releasedAt ? String(record.releasedAt) : "noch nicht"],
    ["Clip-Prüfsumme", String(tech.clipSha256 || "—").slice(0, 16)],
    ["Frame-Prüfsumme", String(tech.frameSetSha256 || "—").slice(0, 16)]
  ];
  const facts = rows.map(function (row) {
    return "<dt>" + escapeHtml(row[0]) + "</dt><dd>" + escapeHtml(row[1]) + "</dd>";
  }).join("");

  const player = hasVideo
    ? "<video controls playsinline preload=\"metadata\" poster=\"\" src=\"/v/" + encodeURIComponent(slug)
      + "?token=" + encodeURIComponent(opts.token) + "\"></video>"
      + "<p class=\"meta\" style=\"margin:10px 0 0\">"
      + "<a download=\"" + escapeHtml(slug) + ".mp4\" href=\"/v/" + encodeURIComponent(slug)
      + "?token=" + encodeURIComponent(opts.token) + "\">MP4 herunterladen</a> · "
      + "<a href=\"/e/" + encodeURIComponent(slug) + "?token=" + encodeURIComponent(opts.token)
      + "\">Zur Freigabe</a></p>"
    : "<p class=\"unvollstaendig\">In dieser Episode liegt kein MP4. "
      + "Deshalb gibt es hier nichts zu pruefen.</p>";

  return page(opts,
    "<h1>Vorschau — " + escapeHtml(slug) + "</h1>"
    + "<p class=\"meta\">Episode in der Warteschlange</p>"
    + "<div class=\"two\">"
    + "<div class=\"card\"><h2>Clip</h2><div class=\"player\">" + player + "</div>"
    + (parts.length
      ? "<h2 style=\"margin-top:20px\">Aufbau</h2><div class=\"bar\">" + parts.join("") + "</div>"
      : "")
    + "</div>"
    + "<div>"
    + "<div class=\"card\"><h2>Angaben</h2><dl>" + facts + "</dl></div>"
    + "<div class=\"card\"><h2>Caption</h2>"
    + "<div class=\"caption-grid\">"
    + "<div class=\"caption-card caption-tiktok\"><span class=\"platform-label\">TikTok</span><h3>TikTok</h3><pre>" + escapeHtml(captions.tiktok) + "</pre></div>"
    + "</div></div>"
    + "<div class=\"card\"><h2>Hashtags (" + hashtags.tiktok.length + ")</h2><div>" + tags + "</div></div>"
    + "</div></div>",
    "freigabe");
}

function renderIndex(opts) {
  const rows = queue.list(opts.queue);
  const q = "?token=" + encodeURIComponent(opts.token);
  const head = "<h1>Freigabeliste</h1>"
    + "<p class=\"meta\">" + rows.length + " Episode(en). Eine Freigabe kann die Buffer-Planung auslösen.</p>";

  if (!rows.length) {
    return page(opts, head + "<div class=\"card\"><p>Die Queue ist leer. "
      + "Ein Lauf aus der Werkstatt fuellt sie automatisch.</p></div>", "freigabe");
  }

  /* Jede Zeile fuehrt zur Freigabe und zusaetzlich zur grossen Vorschau —
     ansehen und entscheiden sind zwei verschiedene Handgriffe. */
  const items = rows.map(function (row) {
    const base = "/e/" + encodeURIComponent(row.slug) + q;
    return "<li><a href=\"" + base + "\">" + escapeHtml(row.slug) + "</a>"
      + " <span class=\"" + row.status + "\">" + escapeHtml(row.status) + "</span>"
      + (row.gaps.length ? " <em class=\"meta\">(" + escapeHtml(row.gaps.join("; ")) + ")</em>" : "")
      + "<br><a class=\"small\" href=\"/p/" + encodeURIComponent(row.slug) + q
      + "\">Vorschau ansehen</a> · <a class=\"small\" href=\"" + base + "\">freigeben</a></li>";
  }).join("");

  return page(opts, head + "<div class=\"card\"><ul>" + items + "</ul></div>", "freigabe");
}

function renderEpisode(opts, slug) {
  const record = readManifest(opts, slug);
  const hasVideo = fs.existsSync(path.join(episodeDir(opts, slug), record.artifacts.video));
  const released = record.status === "freigegeben";
  /* Freigabe nur anbieten, wenn die Episode vollstaendig ist — dieselbe
     Bedingung, die queue-episode.js bei --release durchsetzt. */
  const canRelease = record.status === "bereit" && hasVideo;
  const tech = record.technical || {};
  const source = record.source || {};

  /* Fallback: aeltere Queue-Episoden haben noch die alte 'caption'-Struktur. */
  const captions = record.captions || {
    tiktok: record.caption || "",
    youtube: record.caption || "",
    instagram: record.caption || ""
  };
  const hashtags = Array.isArray(record.hashtags) ? { tiktok: record.hashtags } : record.hashtags || {
    tiktok: [],
    youtube: [],
    instagram: []
  };

  const tags = hashtags.tiktok.map(function (tag) {
    return "<span class=\"tag\">" + escapeHtml(tag) + "</span>";
  }).join("");

  const action = released
    ? "<p class=\"bereit\">Freigegeben am " + escapeHtml(String(record.releasedAt)) + "</p>"
    : canRelease
      ? "<form method=\"post\" action=\"/release\">"
        + "<input type=\"hidden\" name=\"token\" value=\"" + escapeHtml(opts.token) + "\">"
        + "<input type=\"hidden\" name=\"slug\" value=\"" + escapeHtml(slug) + "\">"
        + "<button type=\"submit\">Freigeben</button></form>"
      : "<p class=\"unvollstaendig\">Nicht freigabefaehig: "
        + escapeHtml((record.gaps || []).join("; ") || "unbekannte Luecke") + "</p>";

  /* Jedes Feld wird benannt, statt es dem Fachbegriff zu ueberlassen:
     "stage", "verified" oder "frameSetSha256" sagt einem Menschen nichts. */
  const shown = source.exerciseIndex === undefined ? (record.index || 0) : source.exerciseIndex;
  /* P7.5.2 — Ohne Beleg wird nichts behauptet; siehe die Vorschau. */
  const shownLabel = Number.isInteger(shown) && source.exerciseIndex !== undefined
    ? (shown + 1) + ". von " + (source.exerciseCount || "?")
    : "unbekannt";

  const rows = [
    ["Seed (Wiederholbar)", String(source.seed)],
    ["Schwierigkeitsstufe", String(source.difficulty)],
    ["Aufgaben in der Episode", String(source.exerciseCount)],
    ["Gezeigte Aufgabe", shownLabel],
    ["Frage im Clip", String(source.shownPrompt || "—")],
    ["Hook-Vorlage", String(record.hook || source.hook || "frage")],
    ["Format", tech.stage ? tech.stage.width + " × " + tech.stage.height : "—"],
    ["Dauer", String(tech.durationSeconds) + " s"],
    ["Bilder", String(tech.frameCount) + " Frames"],
    ["Gegengeprüft", tech.verified ? "ja" : "nein"],
    ["Codec", tech.codecs ? tech.codecs.video + " / " + tech.codecs.pixFmt : "—"],
    ["Ton", tech.codecs ? (tech.codecs.audio ? "ja" : "nein (stumm)") : "—"],
    ["Clip-Prüfsumme", String(tech.clipSha256 || "—").slice(0, 16)]
  ];

  const facts = rows.map(function (row) {
    return "<dt>" + escapeHtml(row[0]) + "</dt><dd>" + escapeHtml(row[1]) + "</dd>";
  }).join("");

  return page(opts,
    "<h1>" + escapeHtml(slug) + "</h1>"
    + "<p class=\"meta\">Episode in der Warteschlange</p>"
    + "<div class=\"card\"><h2>Video</h2>"
    + (hasVideo
      ? "<video controls playsinline preload=\"metadata\" src=\"/v/" + encodeURIComponent(slug)
        + "?token=" + encodeURIComponent(opts.token) + "\"></video>"
        + "<p class=\"meta\" style=\"margin:12px 0 0\"><a href=\"/p/" + encodeURIComponent(slug)
        + "?token=" + encodeURIComponent(opts.token) + "\">Groesse Vorschau mit allen Angaben oeffnen</a></p>"
      : "<p class=\"unvollstaendig\">In dieser Episode liegt kein MP4.</p>")
    + "</div>"
    + "<div class=\"card\"><h2>Caption</h2>"
    + "<div class=\"caption-grid\">"
    + "<div class=\"caption-card caption-tiktok\"><span class=\"platform-label\">TikTok</span><h3>TikTok</h3><pre>" + escapeHtml(captions.tiktok) + "</pre></div>"
    + "</div></div>"
    + "<div class=\"card\"><h2>Hashtags (" + hashtags.tiktok.length + ")</h2><div>" + tags + "</div></div>"
    + "<div class=\"card\"><h2>Angaben</h2><dl>" + facts + "</dl>"
    + "<p class=\"" + record.status + "\" style=\"margin-top:14px\">Status: " + escapeHtml(record.status) + "</p>"
    + action + "</div>",
    "freigabe");
}

/*
 * P7.5 — Die Oberflaeche.
 *
 * Sie startet Laeufe, zeigt den Zustand und stellt den fertigen Clip zur
 * Pruefung bereit. Bewusst ohne Framework und ohne Build: das Ding laeuft
 * neben dem Server aus einem Quellbaum, und eine Abhaengigkeit, die nur fuer
 * eine Seite eingefuehrt wird, waere hier Aufwand ohne Gegenwert.
 *
 * Der Zustand kommt per Abfrage aus /api/status, nicht aus localStorage —
 * so zeigt die Seite immer das, was wirklich auf der Platte liegt, auch
 * wenn sie neu geoeffnet wurde.
 */
/*
 * Das Skript der Oberflaeche steht als Zeichenkette im Server. Grund: ein
 * Blockkommentar im ausgelieferten HTML wuerde beim Zerlegen des Dokuments
 * den String zerreissen. Die Klammern sind deshalb hier bewusst vermieden.
 */
function studioScript() {
  return [
    "var $ = function (id) { return document.getElementById(id); };",
    "function txt(el, s) { if (el) el.textContent = s; }",
    "function setHtml(el, s) { if (el) el.innerHTML = s; }",
    "function esc(s) { return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) {",
    "  return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]; }); }",
    "function post(path, body) {",
    "  return fetch(path, { method: 'POST',",
    "    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },",
    "    body: new URLSearchParams(body).toString() })",
    "    .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, data: j }; }); });",
    "}",
    "function facts(items) {",
    "  setHtml($('facts'), items.map(function (pair) {",
    "    return '<dt>' + esc(pair[0]) + '</dt><dd>' + esc(pair[1]) + '</dd>'; }).join(''));",
    "}",
    "function draw(s) {",
    "  var st = $('state');",
    "  if (s.running) { st.className = 'pill run'; txt(st, 'laeuft'); }",
    "  else if (s.hasVideo && s.report && s.report.verified) { st.className = 'pill ok'; txt(st, 'bereit'); }",
    "  else { st.className = 'pill bad'; txt(st, 'kein Clip'); }",
    "  $('go').disabled = !!s.running;",
    "  $('kill').hidden = !s.running;",
    "  $('seed').disabled = !!s.running;",
    "  txt($('log'), (s.log && s.log.length) ? s.log.join('\\n') : '(noch nichts)');",
    "  var l = $('log'); l.scrollTop = l.scrollHeight;",
    "  var hooks = s.hooks || [];",
    "  if ($('hook').options.length === 0) {",
    "    setHtml($('hook'), hooks.map(function (h) {",
    "      return '<option value=\"' + esc(h.id) + '\">' + esc(h.label) + ' (' + h.seconds + ' s)</option>'; }).join(''));",
    "  }",
    "  if (s.hook) { $('hook').value = s.hook; }",
    "  var t = s.toolchain || {};",
    "  var ok = [['ffmpeg', t.ffmpeg ? 'gefunden' : 'FEHLT'],",
    "    ['Chrome', t.chrome ? 'gefunden' : 'FEHLT']];",
    "  /* Die Werkzeugkarte wird nur gezeigt, wenn etwas fehlt. Eine leere",
    "     Karte sieht nach Fehler aus und lenkt vom eigentlichen Zustand ab. */",
    "  var missing = ok.filter(function (row) { return row[1] === 'FEHLT'; });",
    "  var box = $('tools').parentNode;",
    "  setHtml($('tools'), ok.map(function (row) {",
    "    return '<dt>' + esc(row[0]) + '</dt><dd class=\"'",
    "      + (row[1] === 'FEHLT' ? 'unvollstaendig' : 'bereit') + '\">' + esc(row[1]) + '</dd>';",
    "  }).join(''));",
    "  box.hidden = !missing.length;",
    "  facts([['Aufgaben', String(s.episodeCount || 0)],",
    "    ['Clip', s.hasVideo ? (Math.round((s.videoBytes || 0) / 1024) + ' KB') : '—'],",
    "    ['Bilder', s.report ? String(s.report.frameCount) : '—'],",
    "    ['Dauer', s.report ? s.report.durationSeconds + ' s' : '—'],",
    "    ['Format', s.clipManifest ? s.clipManifest.width + ' × ' + s.clipManifest.height : '—'],",
    "    ['Gegengeprüft', s.report ? (s.report.verified ? 'ja' : 'nein') : '—'],",
    "    ['Letzter Lauf', s.lastExitCode == null ? '—' : (s.lastExitCode === 0 ? 'erfolgreich' : 'Fehler ' + s.lastExitCode)]]);",
    "  setHtml($('queue'), (s.queue || []).length ? s.queue.map(function (q) {",
    "    var cls = q.status === 'freigegeben' ? 'ok' : (q.status === 'bereit' ? 'run' : 'bad');",
    "    /* P7.5 — Der Weg zum Clip fuehrt ueber die Warteschlange: der Eintrag",
    "       zeigt den Clip mit allen Angaben, darueber kommt die Freigabe. */",
    "    return '<li><a href=\"/p/' + encodeURIComponent(q.slug) + '?token=' + encodeURIComponent(TOKEN) + '\">'",
    "      + esc(q.slug) + '</a> <span class=\"pill ' + cls + '\">' + esc(q.status) + '</span>'",
    "      + (q.gaps && q.gaps.length ? ' <span class=\"note\">' + esc(q.gaps.join('; ')) + '</span>' : '')",
    "      + (q.status === 'freigegeben'",
    "        ? ''",
    "        : q.status === 'unvollstaendig'",
    "          ? ''",
    "          : ' <a class=\"mini\" href=\"/e/' + encodeURIComponent(q.slug) + '?token='",
    "            + encodeURIComponent(TOKEN) + '\">freigeben</a>')",
    "      + '</li>';",
    "  }).join('') : '<li class=\"note\">leer</li>');",
    "}",
    "function poll() {",
    "  fetch('/api/status?token=' + encodeURIComponent(TOKEN)).then(function (r) { return r.json(); })",
    "    .then(draw).catch(function () { txt($('state'), 'Server nicht erreichbar'); });",
    "}",
    "$('startForm').addEventListener('submit', function (e) {",
    "  e.preventDefault();",
    "  post('/api/start?token=' + encodeURIComponent(TOKEN), {",
    "    seed: $('seed').value, hook: $('hook').value,",
    "    count: $('count').value, index: $('index').value, token: TOKEN })",
    "    .then(function (r) { if (r.ok) draw(r.data.status); else { poll(); } })",
    "    .catch(function () { poll(); });",
    "});",
    "$('kill').addEventListener('click', function () {",
    "  post('/api/stop?token=' + encodeURIComponent(TOKEN), { token: TOKEN }).then(poll);",
    "});",
    "poll();",
    "setInterval(poll, 1500);"
  ].join("\n");
}

/*
 * P7.5.2 — Alle Indizes anbieten, die die Epischengroesse erlaubt. Vorher
 * endete die Liste bei der dritten Aufgabe, obwohl oben bis zu fuenf
 * Aufgaben gewaehlt werden koennen: die vierte und fuenfte waren gar nicht
 * auswaehlbar.
 */
const INDEX_OPTIONS = [0, 1, 2, 3, 4].map(function (value) {
  return "<option value=\"" + value + "\">die " + (value + 1) + ".</option>";
}).join("");

function dashboardData(opts) {
  if (!fs.existsSync(opts.queue)) return [];
  return fs.readdirSync(opts.queue).filter(validSlug).map(function (slug) {
    try {
      const file = path.join(opts.queue, slug, "episode.json");
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      return { slug: slug, record: record, modified: fs.statSync(file).mtimeMs,
        video: fs.existsSync(path.join(opts.queue, slug, "clip.mp4")),
        locked: fs.existsSync(path.join(opts.queue, slug, ".buffer-publish-lock")) };
    } catch (_) { return null; }
  }).filter(Boolean).sort(function (a, b) { return b.modified - a.modified; });
}

function dashboardStatus(item) {
  const b = item.record.buffer || {};
  if (b.state === "creating" || item.locked) return ["Prüfung nötig", "Buffer-Ergebnis unklar – vor erneutem Versuch in Buffer prüfen."];
  if (b.state === "failed") return ["Fehler", b.error || "Verarbeitung fehlgeschlagen"];
  if (b.postId) return ["In Buffer geplant", "TikTok-Veröffentlichung noch nicht bestätigt"];
  if (b.state === "uploading_asset") return ["In Bearbeitung", "Video an Buffer übergeben"];
  if (item.record.status === "freigegeben") return ["Freigegeben", "Noch nicht in Buffer bestätigt"];
  if (item.record.status === "bereit") return ["Bereit", "Wartet auf Freigabe"];
  return ["Prüfung nötig", "Technische Prüfung oder Artefakte fehlen"];
}

const PROCESS_DETAILS = [
  { title: "Produktion", summary: "Täglich 19:00 · Mac-Zeit", paragraphs: [
    "Der launchd-Agent com.mathemit.daily startet run-daily.sh täglich um 19:00 Uhr nach der lokalen Zeitzone des Macs. Der Mac, der angemeldete Benutzer und der Agent müssen verfügbar sein; das Dashboard überwacht den nächsten Lauf nicht live.",
    "run-daily.sh lädt die lokale .env mit Node und startet weekly.js --daily --kein-server. Ein Lock in work/.weekly.lock verhindert parallele weekly-Läufe; Locks älter als 45 Minuten werden ersetzt. Der Tages-Seed tag-YYYY-MM-TT und die Hook-Rotation basieren auf dem UTC-Datum.",
    "run-pipeline.js wählt Aufgaben anhand des Seeds, rendert Frames, montiert das MP4 und prüft es gegen die Frames. queue-episode.js speichert Clip, Caption, technische Belege und Prüfsummen in work/queue/<slug>/; freigegebene Episoden werden nicht überschrieben.",
    "Protokolle liegen unter content-pipeline/work/logs/. Ein Fehler vor der Queue-Erstellung kann nur im Protokoll sichtbar sein, nicht als eigene Video-Karte."
  ], docs: ["README.md", "WOCHENRUNBOOK.md", "MESSPROTOKOLL.md"] },
  { title: "Prüfung & Freigabe", summary: "Automatisch bei bestandener Prüfung", paragraphs: [
    "Die Pipeline prüft das gerenderte Video und vergleicht unter anderem Frame- und Clip-Belege. Die Queue erfasst Lücken, etwa fehlende Artefakte, fehlenden Aufgabenbezug oder inkonsistente Hashes.",
    "auto-publish.js verlangt Status bereit, ein leeres gaps-Array, technical.verified=true, eine TikTok-Caption, clip.mp4 und eine gültige SHA-256-Prüfsumme. Die Datei wird erneut gehasht; nur bei Übereinstimmung wird releasedBy=automatisch gesetzt.",
    "Diese technische Prüfung ist keine menschliche Qualitäts- oder Inhaltskontrolle. Ein automatischer Lauf wird über MATHEMIT_AUTO_PUBLISH=1 im Tages-Skript aktiviert; gewöhnliche weekly-Aufrufe bleiben davon getrennt."
  ], docs: ["README.md", "MESSPROTOKOLL.md"] },
  { title: "FTPS-Upload", summary: "Verschlüsselt zu World4You", paragraphs: [
    "Nach der Freigabe prüft der Publisher FTP- und Buffer-Konfiguration sowie den TikTok-Kanal. curl lädt clip.mp4 per explizitem FTPS hoch: --ssl-reqd verlangt TLS, die Zertifikatsprüfung bleibt eingeschaltet. Benutzername und Passwort werden über curl-Standardeingabe übergeben, nicht als Argumente.",
    "W4Y_FTP_PATH legt den FTP-Zielordner fest. Die öffentliche URL wird getrennt davon unter https://mapi.andybrandy.at/vid/tt/ gebildet; diese Zuordnung wurde für /mapi/vid/tt/ getestet. Ein zufälliger Dateinamenszusatz verhindert das Überschreiben anderer Uploads.",
    "Die Datei ist über HTTPS öffentlich erreichbar und verbleibt auf dem Webspace. Der Publisher bereinigt sie nicht automatisch. Die .env wird vom Tagesdienst geladen, ist Git-ignoriert und kann trotzdem durch Synology Drive synchronisiert werden."
  ], docs: ["BUFFER_AUTOMATION.md", "README.md"] },
  { title: "Buffer & TikTok", summary: "Asset übernehmen und einplanen", paragraphs: [
    "Nach jedem Tageslauf prüft schedule-backlog.js die gesamte lokale Queue und die belegten Buffer-Plätze. Standardmäßig werden höchstens zehn geplante Posts zugelassen und freie Plätze mit geprüften Videos gefüllt. Es werden höchstens zwei Posts pro Wiener Kalendertag für 13:00 und 19:30 eingeplant; bereits gesendete und geplante Beiträge zählen mit, soweit Buffer deren Zeitstempel liefert.",
    "Der Publisher ermittelt über die Buffer-GraphQL-API die Organisation zum konfigurierten TikTok-Kanal. Anschließend fordert er uploads.buffer.com/uploads/url auf, die öffentliche MP4 als Asset zu importieren. Bei processing wird der Asset-Status mit zunehmendem Abstand abgefragt; nur ready wird für den Post verwendet.",
    "createPost erhält Caption, Kanal-ID und Video-Asset-ID sowie schedulingType=automatic und mode=customScheduled mit dem ausgewählten Zeitpunkt. Post-ID, Asset-ID, URL, Kanal und dueAt werden atomar in episode.json gespeichert. Die manuelle Einzelfreigabe verwendet weiterhin Buffers Queue-Slots und beachtet die Zwei-pro-Tag-Regel nicht.",
    "Eine lokale Sperre begrenzt parallele Aufrufe. Bei unklarer Antwort nach dem Post-Aufruf bleibt state=creating und die Sperre bestehen: vor einer erneuten Ausführung unbedingt Buffer auf einen vorhandenen Post prüfen. Das Dashboard zeigt lokale Momentaufnahmen, keinen aktuellen Buffer- oder TikTok-Livestatus.",
    "Die Planung bestätigt weder eine erfolgreiche Veröffentlichung auf TikTok noch deren Zeitpunkt. Buffer und TikTok können die Veröffentlichung später ablehnen oder anders handhaben."
  ], docs: ["BUFFER_AUTOMATION.md", "WOCHENRUNBOOK.md"] }
];

function processDetails(opts) {
  const token = encodeURIComponent(opts.token);
  return PROCESS_DETAILS.map(function (step, index) {
    const docs = step.docs.map(function (file) {
      return '<a href="/docs/' + encodeURIComponent(file) + '?token=' + token + '">' + escapeHtml(file) + '</a>';
    }).join(' · ');
    return '<dialog id="process-' + index + '" aria-labelledby="process-title-' + index + '"><div class="modal-head"><div><span class="dash-eyebrow">PROZESSSCHRITT 0' + (index + 1) + '</span><h2 id="process-title-' + index + '">' + escapeHtml(step.title) + '</h2></div><form method="dialog"><button class="modal-close" aria-label="Details schließen">×</button></form></div>'
      + step.paragraphs.map(function (p) { return '<p>' + escapeHtml(p) + '</p>'; }).join("")
      + '<h3>Dokumentation</h3><p class="doc-links">' + docs + '</p><form method="dialog"><button class="modal-done">Schließen</button></form></dialog>';
  }).join("");
}

function renderDashboard(opts) {
  const items = dashboardData(opts);
  const cards = items.map(function (item) {
    const r = item.record, status = dashboardStatus(item), due = r.buffer?.dueAt;
    const link = "/dashboard/" + encodeURIComponent(item.slug) + "?token=" + encodeURIComponent(opts.token);
    return '<a class="dash-item" href="' + link + '"><div><strong>' + escapeHtml(item.slug) + '</strong><span>'
      + escapeHtml(r.source?.shownPrompt || "Video öffnen") + '</span></div><div class="dash-right"><b>' + escapeHtml(status[0]) + '</b><small>'
      + escapeHtml(due ? "Buffer: " + new Date(due).toLocaleString("de-AT", { timeZone: "Europe/Vienna", dateStyle: "medium", timeStyle: "short" }) + " Uhr" : status[1]) + '</small></div></a>';
  }).join("");
  return '<section class="dash-hero"><div><div class="brand"><img src="/assets/logo.svg?token=' + encodeURIComponent(opts.token) + '" alt="Mathemit Eulenlogo"><span><strong>Mathemit</strong><small>andybrandy.at</small></span></div><span class="dash-eyebrow">TIKTOK · AUTOMATISIERUNG</span><h2>Deine Videowerkstatt</h2><p>Von der täglichen Produktion bis zur Planung – jeder Schritt auf einen Blick.</p></div><span class="dash-chip">Täglich · 19:00 Uhr</span></section>'
    + '<section class="card dash-flow"><h2>So läuft die Kette</h2><p class="note">Wähle einen Schritt für technische Details und Dokumentation.</p><div class="dash-steps">' + PROCESS_DETAILS.map(function (step, index) { return '<button type="button" class="process-button" data-dialog="process-' + index + '" aria-haspopup="dialog"><b>0' + (index + 1) + '</b><strong>' + escapeHtml(step.title) + '</strong><small>' + escapeHtml(step.summary) + '</small><span>Details ansehen →</span></button>'; }).join("") + '</div><p class="note">Der Tagesdienst muss installiert und der Mac verfügbar sein. Buffer-Planung ist keine bestätigte TikTok-Veröffentlichung.</p></section>' + processDetails(opts)
    + '<section class="card doc-section"><h2>Dokumentation</h2><p class="note">Lokale Projektdateien im Browser öffnen. Ältere Abschnitte können als historisch gekennzeichnet sein.</p>' + ["README.md", "BUFFER_AUTOMATION.md", "WOCHENRUNBOOK.md", "MESSPROTOKOLL.md"].map(function (file) { return '<a href="/docs/' + encodeURIComponent(file) + '?token=' + encodeURIComponent(opts.token) + '">' + escapeHtml(file) + '</a>'; }).join(' · ') + '</section>'
    + '<section class="card dash-list"><div class="dash-list-head"><div><h2>Videos im Überblick</h2><p class="note">Ein Video auswählen, um Status, Caption und Prüfdaten zu sehen.</p></div><span class="dash-count">' + items.length + ' Videos</span></div>' + (cards || '<p>Noch keine Videos in der Queue.</p>') + '</section>';
}

function renderVideoDashboard(opts, slug) {
  const item = dashboardData(opts).find(function (entry) { return entry.slug === slug; });
  if (!item) throw Error("Episode nicht gefunden.");
  const r = item.record, b = r.buffer || {}, status = dashboardStatus(item);
  const due = b.dueAt ? new Date(b.dueAt).toLocaleString("de-AT", { timeZone: "Europe/Vienna", dateStyle: "full", timeStyle: "short" }) + " Uhr (Wien)" : "Noch nicht geplant";
  const steps = [
    ["Produktion", item.video ? "Video vorhanden" : "Video fehlt"],
    ["Technische Prüfung", r.technical?.verified ? "Bestanden" : "Nicht bestätigt"],
    ["Freigabe", r.status === "freigegeben" ? (r.releasedBy === "automatisch" ? "Automatisch freigegeben" : "Manuell freigegeben") : r.status],
    ["FTPS-Upload", b.videoUrl ? "Upload-URL dokumentiert" : "Noch nicht bestätigt"],
    ["Buffer", b.postId ? "Eingeplant · " + due : status[1]],
    ["TikTok", "Veröffentlichung nicht automatisch geprüft"]
  ];
  const token = encodeURIComponent(opts.token);
  return page(opts, '<div class="video-dash"><a class="back" href="/?token=' + token + '">← Zur Übersicht</a><div class="dash-title"><div><span class="dash-eyebrow">VIDEO-DASHBOARD · TIKTOK</span><h1>' + escapeHtml(slug) + '</h1><p>' + escapeHtml(r.source?.shownPrompt || "") + '</p></div><span class="dash-chip">' + escapeHtml(status[0]) + '</span></div><div class="detail-grid"><section class="card"><h2>Vorschau</h2>' + (item.video ? '<video controls preload="metadata" src="/v/' + encodeURIComponent(slug) + '?token=' + token + '"></video>' : '<p>Video fehlt.</p>') + '<h2>Caption</h2><pre>' + escapeHtml(r.captions?.tiktok || r.caption || "Keine Caption") + '</pre></section><div><section class="card"><h2>End-to-End-Status</h2><ol class="detail-steps">' + steps.map(function (s) { return '<li><strong>' + escapeHtml(s[0]) + '</strong><span>' + escapeHtml(s[1]) + '</span></li>'; }).join("") + '</ol></section><section class="card"><h2>Details & Hinweise</h2><p>' + escapeHtml(status[1]) + '</p>' + (b.error ? '<p class="unvollstaendig">' + escapeHtml(b.error) + '</p>' : '') + '<p>Buffer-Post: ' + escapeHtml(b.postId || "—") + '</p><p>Asset: ' + escapeHtml(b.assetId || "—") + '</p><p>Geplant: ' + escapeHtml(due) + '</p><a href="/e/' + encodeURIComponent(slug) + '?token=' + token + '">Technische Details und manuelle Freigabe →</a></section></div></div></div>', "studio");
}

function renderStudio(opts) {
  const tokenQuery = "token=" + encodeURIComponent(opts.token);
  const body = [
    "<style>",
    ":root{--bg:#f2f5f9;--card:#fff;--ink:#1f2e45;--muted:#5b6b82;--line:#dde4ee;",
    "--go:#1f7a4d;--stop:#b4341f;--warn:#8a5a0b}",
    "*{box-sizing:border-box}",
    "body{margin:0;padding:20px;background:var(--bg);color:var(--ink);",
    "font-family:system-ui,-apple-system,Segoe UI,sans-serif}",
    "header{display:flex;flex-wrap:wrap;align-items:baseline;gap:12px;margin-bottom:18px}",
    "h1{font-size:22px;margin:0}h2{font-size:15px;margin:0 0 12px;text-transform:uppercase;",
    "letter-spacing:.06em;color:var(--muted)}",
    "a{color:#1f5fa8;text-decoration:none}a:hover{text-decoration:underline}",
    /*
     * P7.5 — Zwei Spalten. Die dritte Spalte gab es nur fuer den Player auf
     * dieser Seite; der Clip wird ueber die Warteschlange angesehen.
     */
    ".grid{display:grid;gap:18px;align-items:start;",
    "grid-template-columns:minmax(300px,1fr) minmax(300px,420px)}",
    "@media(max-width:900px){.grid{grid-template-columns:1fr}}",
    ".card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;",
    "margin-bottom:16px}",
    "label{display:block;font-size:13px;color:var(--muted);margin:12px 0 4px}",
    "input,select{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:9px;",
    "font-size:15px;background:#fff;color:var(--ink)}",
    ".row{display:flex;gap:10px}.row>*{flex:1}",
    "button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;font-size:15px;",
    "font-weight:700;cursor:pointer;background:var(--go);color:#fff}",
    "button[disabled]{background:#9aa8bb;cursor:default}",
    "button.stop{background:var(--stop)}",
    ".pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700}",
    ".pill.run{background:#fdf0d5;color:var(--warn)}.pill.ok{background:#dff3e6;color:var(--go)}",
    ".pill.bad{background:#fbe3df;color:var(--stop)}",
    "pre{margin:0;padding:12px;background:#f7f9fc;border-radius:10px;font-size:12px;",
    "max-height:260px;overflow:auto;white-space:pre-wrap;font-family:ui-monospace,Menlo,monospace}",
    "video{width:100%;border-radius:12px;background:#000;display:block}",
    "dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0;font-size:14px}",
    "dt{color:var(--muted)}dd{margin:0;font-variant-numeric:tabular-nums}",
    "ul{list-style:none;margin:0;padding:0}li{padding:6px 0;border-bottom:1px solid var(--line)}",
    ".note{font-size:13px;color:var(--muted);margin-top:10px}",
    /* Der zweite Weg je Warteschlangen-Eintrag, kleiner als der Clip-Name. */
    "a.mini{font-size:13px;color:var(--muted);margin-left:6px}",
    "</style></head><body>",
    renderDashboard(opts),
    "<details class=\"card\"><summary>Produktion manuell steuern &amp; Protokoll anzeigen</summary>",
    "<header><h1>Mathemit — Videowerkstatt</h1>",
    "<span class=\"pill\" id=\"state\"></span></header>",
    "<div class=\"grid\"><div>",
    "<section class=\"card\"><h2>Neuen Clip erzeugen</h2>",
    "<form id=\"startForm\">",
    /* Jedes Feld benennt, was es tut. "Seed" und "Index" sagen einem
       Menschen nichts — der Hilfstext darunter schon. */
    "<label for=\"seed\">Seed — bestimmt den Aufgaben-Inhalt</label>",
    "<input id=\"seed\" name=\"seed\" placeholder=\"leer lassen = heutiges Datum\" autocomplete=\"off\">",
    "<p class=\"note\">Gleicher Seed erzeugt denselben Clip. Leer bedeutet: einer für heute.</p>",
    "<label for=\"hook\">Hook — der erste Eindruck</label>",
    "<select id=\"hook\" name=\"hook\"></select>",
    "<p class=\"note\">Legt Überschrift, Einstieg und Länge des Clips fest.</p>",
    "<div class=\"row\"><div>",
    "<label for=\"count\">Aufgaben in der Episode</label>",
    "<select id=\"count\" name=\"count\"><option>3</option><option>4</option><option>5</option></select>",
    "<p class=\"note\">Wählt der Reihenfolge nach, welche davon im Clip landen.</p></div>",
    "<div><label for=\"index\">Davon im Clip zeigen</label>",
    "<select id=\"index\" name=\"index\">" + INDEX_OPTIONS + "</select>",
    "<p class=\"note\">Das Clip zeigt genau eine dieser Aufgaben — sie steht später in der Caption.</p></div></div>",
    "<button type=\"submit\" id=\"go\">Clip erzeugen</button>",
    "<button type=\"button\" class=\"stop\" id=\"kill\" hidden>Lauf abbrechen</button>",
    "</form><p class=\"note\">Dauert etwa eine Minute. Es läuft immer nur ein Auftrag.</p></section>",
    "<section class=\"card\"><h2>Protokoll</h2><pre id=\"log\">(noch nichts)</pre></section>",
    "</div><div>",
    "<section class=\"card\"><h2>Zustand des letzten Laufs</h2><dl id=\"facts\"></dl></section>",
    "<section class=\"card\"><h2>Werkzeug auf diesem Rechner</h2><dl id=\"tools\"></dl></section>",
    "<section class=\"card\"><h2>Warteschlange</h2>",
    "<p class=\"note\">Nach jedem Lauf landet der Clip hier. Klick auf den Namen zeigt den Clip, „freigeben\" führt zur Freigabe.</p>",
    "<ul id=\"queue\"><li class=\"note\">leer</li></ul></section>",
    "</div></div>",
    "<script>",
    "var TOKEN=" + JSON.stringify(opts.token) + ";",
    "document.querySelectorAll('[data-dialog]').forEach(function(button){button.addEventListener('click',function(){document.getElementById(button.dataset.dialog).showModal();});});",
    studioScript(),
    "</script></details>"
  ].join("");
  /* Die Werkstatt nutzt page(), damit die Navigation aus derselben Quelle
     kommt wie auf den Freigabeseiten. Ihr eigenes CSS steht als erster
     Block im Rumpf und ueberschreibt das der Seite. */
  return page(opts, body, "studio");
}
/* Nur MP4 wird ausgeliefert — keine beliebigen Dateien aus dem Queue-Ordner. */
function sendVideo(opts, res, slug) {
  const dir = episodeDir(opts, slug);
  const file = path.join(dir, VIDEO_NAME);
  if (!fs.existsSync(file)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("kein MP4 in dieser Episode");
    return;
  }
  const stat = fs.statSync(file);
  res.writeHead(200, {
    "Content-Type": "video/mp4",
    "Content-Length": stat.size,
    "Cache-Control": "no-store"
  });
  fs.createReadStream(file).pipe(res);
}

function sendHtml(res, status, body) {
  res.writeHead(status, { "Content-Type": CONTENT_TYPES[".html"], "Cache-Control": "no-store" });
  res.end(body);
}

/* JSON-Antworten: die Oberflaeche fragt den Zustand in einem festen Takt ab. */
function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": CONTENT_TYPES[".json"],
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise(function (resolve) {
    const chunks = [];
    req.on("data", function (chunk) {
      chunks.push(chunk);
      /* Obergrenze: ein Freigabeformular ist klein. */
      if (chunks.reduce(function (sum, c) { return sum + c.length; }, 0) > 64 * 1024) {
        req.destroy();
      }
    });
    req.on("end", function () { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", function () { resolve(""); });
  });
}

function createServer(opts) {
  return http.createServer(async function (req, res) {
    const url = new URL(req.url, "http://localhost");

    /*
     * Ohne Token wird nichts angezeigt und nichts geaendert.
     *
     * Beim GET steht der Token in der Adresse, beim POST im Formular — der
     * muss vorher aus dem Body gelesen werden. Sonst wuerde jedes Formular
     * abgewiesen und die Freigabe waere unmoeglich.
     */
    let formToken = null;
    let form = null;
    if (req.method === "POST") {
      form = new URLSearchParams(await readBody(req));
      formToken = form.get("token");
    }
    if (!tokenOk(url, opts) && formToken !== opts.token) {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/e/"))) {
        sendHtml(res, 401, page(opts,
          "<h1>Freigabe</h1><div class=\"card\"><p>Dieser Link fehlt der Token. "
          + "Der vollstaendige Link steht im Terminal, mit dem der Server gestartet wurde.</p></div>"));
        return;
      }
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("kein gueltiger Token");
      return;
    }

    try {
      if (req.method === "GET" && url.pathname === "/assets/logo.svg") {
        const logo = fs.readFileSync(path.join(__dirname, "..", "logo.svg"));
        res.writeHead(200, { "Content-Type": "image/svg+xml", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
        res.end(logo);
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/docs/")) {
        const name = decodeURIComponent(url.pathname.slice(6));
        const allowed = ["README.md", "BUFFER_AUTOMATION.md", "WOCHENRUNBOOK.md", "MESSPROTOKOLL.md"];
        if (!allowed.includes(name)) { res.writeHead(404); res.end("Dokument nicht gefunden"); return; }
        const content = fs.readFileSync(path.join(__dirname, name), "utf8");
        sendHtml(res, 200, page(opts, '<main class="doc-page"><a href="/?token=' + encodeURIComponent(opts.token) + '">← Zur Werkstatt</a><h1>' + escapeHtml(name) + '</h1><p>Lokale Markdown-Datei als Text. Einzelne Abschnitte können historisch sein.</p><pre>' + escapeHtml(content) + '</pre></main>', "studio"));
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        sendHtml(res, 200, opts.open ? renderStudio(opts) : renderIndex(opts));
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/dashboard/")) {
        sendHtml(res, 200, renderVideoDashboard(opts, decodeURIComponent(url.pathname.slice(11))));
        return;
      }
      /*
       * P7.5 — Steuerung. Ohne --open gibt es diese Endpunkte nicht: dann
       * laeuft der Server nur als Freigabeliste und kann keine Laeufe starten.
       */
      if (opts.open && req.method === "GET" && url.pathname === "/api/status") {
        sendJson(res, 200, control.status());
        return;
      }
      if (opts.open && req.method === "POST" && url.pathname === "/api/start") {
        const result = control.start({
          seed: form.get("seed"),
          hook: form.get("hook"),
          count: form.get("count"),
          index: form.get("index")
        });
        sendJson(res, result.ok ? 200 : 400, Object.assign({ status: control.status() }, result));
        return;
      }
      if (opts.open && req.method === "POST" && url.pathname === "/api/stop") {
        const result = control.stop();
        sendJson(res, result.ok ? 200 : 400, Object.assign({ status: control.status() }, result));
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/e/")) {
        sendHtml(res, 200, renderEpisode(opts, decodeURIComponent(url.pathname.slice(3))));
        return;
      }
      /* P7.5 — Die grosse Vorschau. Bewusst vor /e/, damit "/p/x" nicht
         versehentlich als Episodenname "p" missverstanden wuerde. */
      if (req.method === "GET" && url.pathname.startsWith("/p/")) {
        sendHtml(res, 200, renderPreview(opts, decodeURIComponent(url.pathname.slice(3))));
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/v/")) {
        /*
         * P7.5 — "/v/current" zeigt den Clip des letzten Laufs, ohne dass er
         * schon in der Queue liegen muss. Das ist der Unterschied zur
         * Freigabeliste: hier wird direkt nach einem Lauf geprueft.
         */
        const slug = decodeURIComponent(url.pathname.slice(3));
        if (slug === "current") {
          if (!fs.existsSync(control.VIDEO)) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("noch kein Clip");
            return;
          }
          const stat = fs.statSync(control.VIDEO);
          res.writeHead(200, {
            "Content-Type": "video/mp4",
            "Content-Length": stat.size,
            "Cache-Control": "no-store"
          });
          fs.createReadStream(control.VIDEO).pipe(res);
          return;
        }
        sendVideo(opts, res, slug);
        return;
      }
      /* Die alte Freigabeliste bleibt erreichbar, damit alte Links nicht
         tot werden. */
      if (req.method === "GET" && url.pathname === "/freigabe") {
        sendHtml(res, 200, renderIndex(opts));
        return;
      }
      if (req.method === "POST" && url.pathname === "/release") {
        /* Der Body wurde oben bereits gelesen und geprueft. */
        const slug = form.get("slug") || "";
        /*
         * Die Freigabe laeuft ueber genau dieselbe Funktion wie --release an
         * der Kommandozeile. Der Server kann also nichts freigeben, was das
         * Skript nicht auch freigeben wuerde.
         */
        const dir = episodeDir(opts, slug);
        const record = queue.release(dir);

        /* Paket 4.1 — Nach Freigabe automatisch an Buffer übergeben.
         * Das Publishing-Skript lädt die MP4 per FTP hoch und ruft die
         * Buffer API auf. Umgebungsvariablen werden durchgereicht. */
        const publishResult = spawn(process.execPath, [
          path.join(__dirname, "scripts", "publish-to-buffer.js"),
          dir
        ], {
          env: process.env,
          stdio: "ignore"
        });
        publishResult.on("error", function (error) { console.error("Publish-Start fehlgeschlagen: " + error.message); });
        const publishHtml = "<p>Buffer-Übertragung gestartet. Status im Video-Dashboard aktualisieren.</p>";

        let html = renderEpisode(opts, record.slug);
        html = html.replace("</body>", publishHtml + "</body>");
        sendHtml(res, 200, html);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("nicht gefunden");
    } catch (error) {
      sendHtml(res, 400, page(opts,
        "<h1>Nicht moeglich</h1><div class=\"card\"><p class=\"unvollstaendig\">"
        + escapeHtml(error && error.message ? error.message : String(error)) + "</p>"
        + "<p><a href=\"/?token=" + encodeURIComponent(opts.token) + "\">zurueck</a></p></div>"));
    }
  });
}

/* Alle IPv4-Adressen des Rechners — der Link soll auch vom Handy im WLAN gelten. */
function localAddresses() {
  const found = [];
  const interfaces = os.networkInterfaces();
  Object.keys(interfaces).forEach(function (name) {
    (interfaces[name] || []).forEach(function (entry) {
      if (entry.family === "IPv4" && !entry.internal) found.push(entry.address);
    });
  });
  return found;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.queue)) {
    process.stdout.write("Hinweis: " + opts.queue + " existiert noch nicht — die Seite wird leer sein.\n");
  }
  const server = createServer(opts);
  server.listen(opts.port, opts.host, function () {
    process.stdout.write("\nMathemit — Freigabe laeuft\n\n");
    process.stdout.write("  http://localhost:" + opts.port + "/?token=" + opts.token + "\n");
    localAddresses().forEach(function (address) {
      process.stdout.write("  http://" + address + ":" + opts.port + "/?token=" + opts.token + "  (Handy im WLAN)\n");
    });
    process.stdout.write("\nNur im eigenen Netz verwenden. Freigabe kann Buffer-Planung auslösen. Beenden mit Strg-C.\n\n");
  });
  server.on("error", function (error) {
    process.stderr.write("FEHLER: " + error.message + "\n");
    process.exit(1);
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs: parseArgs,
  tokenOk: tokenOk,
  validSlug: validSlug,
  episodeDir: episodeDir,
  escapeHtml: escapeHtml,
  createServer: createServer,
  localAddresses: localAddresses
};
