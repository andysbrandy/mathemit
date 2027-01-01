#!/usr/bin/env node
"use strict";

const https = require("node:https");

const API_KEY = process.env.BUFFER_API_KEY;
const CHANNEL_ID = process.env.TIKTOK_CHANNEL_ID;
const VIDEO_URL = process.env.TEST_VIDEO_URL || "https://mapi.andybrandy.at/vid/tt/dreiecke-2026-12-01.mp4";

if (!API_KEY) {
  process.stderr.write("FEHLER: BUFFER_API_KEY nicht gesetzt\n");
  process.exit(1);
}
if (!CHANNEL_ID) {
  process.stderr.write("FEHLER: TIKTOK_CHANNEL_ID nicht gesetzt\n");
  process.exit(1);
}

const caption = "🧪 Test-Post von Mathemit — Buffer API (TikTok)\n\n" +
  "Dies ist ein automatischer Test der Buffer-Anbindung.\n\n" +
  "#MatheLernApp #MatheTiktok #fyp #mathe #lernapp #Test";

const graphqlQuery = {
  query: `mutation {
    createPost(input: {
      text: ${JSON.stringify(caption)}
      channelId: "${CHANNEL_ID}"
      schedulingType: automatic
      mode: addToQueue
      assets: [{ video: { url: ${JSON.stringify(VIDEO_URL)} } }]
    }) {
      ... on PostActionSuccess {
        post { id dueAt }
      }
      ... on MutationError {
        message
      }
    }
  }`
};

const body = JSON.stringify(graphqlQuery);

const options = {
  hostname: "api.buffer.com",
  port: 443,
  path: "/1/publish/create/post.json",
  method: "POST",
  headers: {
    "Authorization": "Bearer " + API_KEY,
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body)
  }
};

const req = https.request(options, (res) => {
  let data = "";
  res.on("data", (chunk) => { data += chunk; });
  res.on("end", () => {
    process.stdout.write("HTTP-Status: " + res.statusCode + "\n");
    process.stdout.write("Antwort: " + data + "\n");

    try {
      const parsed = JSON.parse(data);
      if (parsed.createPost?.post?.id) {
        process.stdout.write("\n✅ ERFOLG: Post erstellt!\n");
        process.stdout.write("   Post-ID: " + parsed.createPost.post.id + "\n");
        process.stdout.write("   Veröffentlichung um: " + parsed.createPost.post.dueAt + "\n");
        process.exit(0);
      } else if (parsed.createPost?.message) {
        process.stderr.write("\n❌ FEHLER vom Buffer: " + parsed.createPost.message + "\n");
        process.exit(1);
      } else if (parsed.errors) {
        process.stderr.write("\n❌ GRAPHQL-FEHLER: " + JSON.stringify(parsed.errors) + "\n");
        process.exit(1);
      } else {
        process.stderr.write("\n❌ Unerwartete Antwortstruktur\n");
        process.exit(1);
      }
    } catch (e) {
      process.stderr.write("\n❌ Antwort nicht parsebar: " + e.message + "\n");
      process.exit(1);
    }
  });
});

req.on("error", (e) => {
  process.stderr.write("\n❌ Netzwerkfehler: " + e.message + "\n");
  process.exit(1);
});

req.write(body);
req.end();
