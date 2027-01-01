# 🔄 Buffer-API Automatisierung — Posten nach Freigabe

**Nachfüllen:** Der tägliche launchd-Lauf ruft nach der Produktion `scripts/schedule-backlog.js` auf, auch bei Produktionsfehlern. Er liest Buffer-Posts, füllt bis standardmäßig zehn geplante Posts und vergibt maximal zwei Termine je Tag in Europe/Vienna (13:00/19:30). `BUFFER_MAX_SCHEDULED` kann die lokale Obergrenze ändern; Buffers eigene Kontogrenze bleibt maßgeblich. Fehler oder unklare Antworten stoppen den Lauf, gesperrte bzw. mögliche doppelte Episoden werden nicht erneut eingeplant. Ein manueller Einzel-Publish nutzt unabhängig davon Buffers Queue und kann mehr als zwei Beiträge pro Tag erzeugen.

> **Aktueller Stand:** Der Tagesagent verwendet automatische Freigabe nach technischer Prüfung, FTPS, den Buffer-URL-Upload mit Asset-ID und die Buffer-TikTok-Warteschlange. Der erfolgreiche Live-Test hat die Planung bestätigt, nicht die tatsächliche Veröffentlichung. Das Video-Dashboard zeigt lokale, zuletzt gespeicherte Zustände; es synchronisiert den TikTok-Veröffentlichungsstatus noch nicht. Die nachfolgenden ursprünglichen Paketbeschreibungen können veraltet sein. Bei `creating` oder vorhandener `.buffer-publish-lock` vor einem manuellen Eingriff zuerst den Buffer-Account auf einen vorhandenen Post prüfen; kein automatischer Retry.

> **Ziel:** Nach dem manuellen Freigabeklick im Review-Server wird der Clip automatisch über Buffer API auf TikTok (später auch YouTube Shorts + Instagram Reels) gepostet. Buffer übernimmt das Scheduling, wir liefern nur die öffentliche Video-URL und die Caption.

## Architektur

```
Clip fertig (lokal, work/queue/<slug>/clip.mp4)
  → Freigabe-Klick im Review-Server (manuell, zwingend)
  → World4You Webspace: clip.mp4 hochladen (öffentliche, dauerhafte URL)
  → Buffer-API (GraphQL): POST pro Kanal in die Warteschlange
  → Buffer veröffentlicht zu den eingestellten Slots
```

## Warum dieser Aufbau?

- **Buffer kann Videos nicht selbst hochladen.** Wir müssen jedes Video unter einer öffentlichen, dauerhaften URL bereitstellen. Buffer lädt erst beim Veröffentlichungstermin (Stunden/Tage später).
- **Die URL muss ohne Login erreichbar sein** und darf nicht ablaufen (keine S3-signed URLs).
- **Fehler kommen als HTTP 200.** Der Workflow muss `message`/`errors` prüfen.
- **Free-Plan:** max. 10 geplante Posts pro Kanal gleichzeitig.

## Hosting der Videos

**Primär: World4You Webspace** (`https://mathemit.andybrandy.at/clips/`)
- Kein neuer Dienst, keine Kosten, FTP-Upload reicht
- Dateien erst nach 14 Tagen löschen (wenn Post sicher draußen)

**Alternativen:** Cloudflare R2 (Gratis-Stufe), Cloudinary


## Umsetzungspakete (nach und nach abarbeiten)

### Paket 1: Buffer API Setup & Recherche (einmalig)

| # | Aufgabe | Test |
|---|---------|------|
| 1.1 | Buffer Free-Account anlegen (bereits getan) | Login funktioniert |
| 1.2 | API-Key in Buffer unter API-Einstellungen erstellen | Key liegt in n8n-Credentials, nie im Repo |
| 1.3 | Kanal-IDs holen (TikTok, YouTube, Instagram) | `account → organizations → channels(organizationId)` |
| 1.4 | Timezone & Posting-Slots in Buffer einstellen (z. B. Di/Do/Sa 17:00) | Slots sichtbar im Buffer-Dashboard |
| 1.5 | **Test-Post per curl** auf TikTok mit öffentlicher Test-URL | `PostActionSuccess` mit `post.id` und `dueAt` |

**Abnahme Paket 1:** Ein curl-Test-Post landet als geplanter TikTok-Post in Buffer.

### Paket 2: Video-Hosting auf World4You

| # | Aufgabe | Test |
|---|---------|------|
| 2.1 | Ordner `clips/` auf World4You anlegen (FTP) | Ordner existiert, öffentlich erreichbar |
| 2.2 | Test-Datei hochladen (`test.mp4`) | `https://mathemit.andybrandy.at/clips/test.mp4` liefert 200 im Inkognito-Fenster |
| 2.3 | Node.js FTP-Upload-Skript schreiben | Skript lädt `clip.mp4` hoch, gibt öffentliche URL zurück |
| 2.4 | Aufräumen-Skript (älter als 14 Tage löschen) | Skript läuft ohne Fehler, alte Dateien verschwinden |

**Abnahme Paket 2:** Ein fertiger Clip aus der Queue kann per Skript auf World4You hochgeladen und öffentlich abgerufen werden.

### Paket 3: Post-Fluss (Node.js Skript oder n8n)

| # | Aufgabe | Test |
|---|---------|------|
| 3.1 | `content-pipeline/scripts/publish-to-buffer.js` erstellen | Datei existiert, `node --check` OK ✅ |
| 3.2 | Input: `episode.json` (aus Queue) lesen, `captions.tiktok`, `hashtags.tiktok` extrahieren | Korrekte Caption/Hashtags im Output |
| 3.3 | Video-URL aus Paket 2 ermitteln (bereits hochgeladen oder hochladen) | Öffentliche URL verfügbar |
| 3.4 | GraphQL-Mutation für TikTok bauen (`createPost`) | Mutation ist valides GraphQL |
| 3.5 | POST an `https://api.buffer.com` mit `Authorization: Bearer <KEY>` | HTTP 200, `PostActionSuccess` |
| 3.6 | Fehlerprüfung: `message` / `errors` im Antwort-Body | Fehler werden erkannt und geloggt |
| 3.7 | Status in `episode.json` aktualisieren (`postedToBuffer: true`, `bufferPostId`, `bufferPostedAt`) | Manifest spiegelt Post-Status wider |

**Abnahme Paket 3:** Nach Freigabe-Klick im Review-Server landet der TikTok-Post automatisch in der Buffer-Warteschlange.


### Paket 4: Integration in Review-Server & Pipeline

| # | Aufgabe | Test |
|---|---------|------|
| 4.1 | `review-server.js`: Nach Freigabe (`POST /release`) automatisch `scripts/publish-to-buffer.js` aufrufen | Post wird ausgelöst |
| 4.2 | Falls Post fehlschlägt: Fehler auf der Freigabeseite anzeigen, nicht still ignorieren | Fehlermeldung sichtbar |
| 4.3 | Idempotenz: Doppel-Freigabe führt nicht zu doppeltem Post | `buffer` in `episode.json` prüfen vor neuem Post |
| 4.4 | `queue-episode.js`: `artifacts` um `bufferUrl` erweitern | Queue-Manifest enthält Buffer-URL |

## Umgebungsvariablen (niemals ins Repo commiten!)

| Variable | Beschreibung | Beispiel |
|----------|--------------|----------|
| `W4Y_FTP_HOST` | FTP-Host von World4You | `ftp.world4you.com` |
| `W4Y_FTP_USER` | FTP-Benutzer | `u12345` |
| `W4Y_FTP_PASS` | FTP-Passwort | *(geheim)* |
| `W4Y_FTP_PATH` | Zielpfad auf dem Server (optional, Default `/vid/tt/`) | `/vid/tt/` |
| `BUFFER_API_KEY` | Buffer Personal Access Key | *(geheim)* |
| `TIKTOK_CHANNEL_ID` | Buffer-Kanal-ID für TikTok | *(aus Buffer Dashboard)* |

Aufruf:
```bash
W4Y_FTP_HOST=... W4Y_FTP_USER=... W4Y_FTP_PASS=... \
BUFFER_API_KEY=... TIKTOK_CHANNEL_ID=... \
node content-pipeline/scripts/publish-to-buffer.js \
  content-pipeline/work/queue/woche-2026-W49-i0
```

**Abnahme Paket 4:** Der Review-Server postet nach Freigabe automatisch und zeigt den Status.

### Paket 5: Erweiterung auf YouTube Shorts & Instagram Reels

| # | Aufgabe | Test |
|---|---------|------|
| 5.1 | YouTube-Kanal-ID hinzufügen, eigene Titel-Metadaten prüfen | YouTube-Post erscheint in Buffer |
| 5.2 | Instagram-Kanal-ID hinzufügen, Reel-Typ prüfen | Instagram-Post erscheint in Buffer |
| 5.3 | Drei parallele Posts (TT + YT + IG) pro Clip | Alle drei Kanäle gepostet |

**Abnahme Paket 5:** Ein Clip wird nach Freigabe auf allen drei Kanälen geplant.

### Paket 6: Tests & Fehlerbehandlung

| # | Aufgabe | Test |
|---|---------|------|
| 6.1 | Unit-Tests für `post-to-buffer.js` (Mutation-Building, Fehler-Parsing) | Alle Tests grün |
| 6.2 | Integrationstest: echter Buffer-API-Aufruf mit Test-Video | Post landet in Buffer |
| 6.3 | Fehler-Szenarien: ungültige URL, Buffer-Queue voll (>10), abgelaufener API-Key | Jeder Fehler wird geloggt und gemeldet |
| 6.4 | n8n-Workflow exportieren (falls n8n genutzt wird) | Workflow importierbar |

**Abnahme Paket 6:** Alle Tests grün, Fehler werden zuverlässig erkannt.

## Risiken & Prüfpunkte

| Risiko | Prüfung |
|--------|---------|
| TikTok erfordert Werbe-Kennzeichnung für App-Promo | Test-Post auf TikTok beobachten, ob TikTok die Kennzeichnung verlangt |
| TikTok verlangt verifizierte Domain für fremde URLs | Falls Test scheitert: auf R2/Cloudinary ausweichen |
| Instagram/YouTube benötigen eigene Metadaten-Felder | Buffer Doku unter `developers.buffer.com` prüfen |
| Queue-Limit 10 Posts/Kanal | Bei ~5 Posts/Woche nicht kritisch, Backlog-Schub schon |
| API-Key nie ins Repo commiten | Key nur in n8n-Credentials oder `.env` (git-ignoriert) |

## Nächste Schritte (sofort umsetzbar)

1. **Paket 1 starten:** Buffer API-Key erstellen, Kanal-IDs notieren, Test-Post per curl.
2. **Paket 2 vorbereiten:** World4You FTP-Zugang prüfen, `clips/` Ordner anlegen.
3. **Dokumentation:** Diese Datei ist der Master-Plan. Jedes Paket bekommt bei Start einen eigenen Issue bzw. Commit.

## Abnahmekriterien (Gesamt)

- [ ] Paket 1–6 alle grün
- [ ] Nach Freigabe im Review-Server erscheint der Post automatisch in Buffer
- [ ] Fehler werden auf der Freigabeseite angezeigt
- [ ] Keine API-Keys im Git-Repository
- [ ] `node --check` und alle bestehenden Tests bleiben grün
