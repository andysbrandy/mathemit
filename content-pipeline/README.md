# Content-Pipeline (P7.3)

## Buffer-Nachfüllen (TikTok)

Der installierte Tagesdienst versucht nach der Produktion – auch bei Produktionsfehlern – freie Buffer-Plätze mit geprüften Queue-Episoden aufzufüllen. Voreinstellung: maximal 10 gleichzeitig geplante Posts (`BUFFER_MAX_SCHEDULED`), höchstens zwei belegte Termine pro Wiener Kalendertag, 13:00 und 19:30. Buffer wird vor jedem Lauf abgefragt. Es gibt keinen separaten dauernden oder stündlichen Nachfüll-Dienst; ein voller Buffer wird beim nächsten Tageslauf erneut geprüft. Manuelle Einzel-Freigaben umgehen diese Terminauswahl. Ein Buffer-Fehler stoppt den Lauf, und bei unklarem Post-Ergebnis bleibt die Episode gesperrt. Gleiche Captions werden vorsichtshalber übersprungen. Laufprotokolle stehen unter `work/logs/`. Wenn nach Absturz `.buffer-refill-lock` bestehen bleibt, zuerst sicherstellen, dass kein Nachfüllprozess läuft, und Buffer auf unklare Posts prüfen, bevor die Sperre manuell entfernt wird. `.buffer-publish-lock` niemals ohne Prüfung auf einen vorhandenen Post entfernen.

> **Aktueller Betrieb – TikTok:** Der installierte Tagesdienst startet um 19:00 Uhr (lokale Mac-Zeit). Nach bestandener technischer Prüfung und automatischer Freigabe überträgt er den Clip per FTPS, lädt ihn als Buffer-Asset hoch und plant ihn in Buffer ein. Die tatsächliche Veröffentlichung auf TikTok wird nicht automatisch überprüft. Die Videowerkstatt zeigt den gespeicherten Stand je Episode. Zugangsdaten stehen ausschließlich in der ignorierten lokalen `.env`. Der Tagesdienst benötigt einen laufenden bzw. verfügbaren Mac und einen aktiven launchd-Agenten. Die folgenden älteren Wochenanleitungen beschreiben den manuellen Workflow und sind nicht die Beschreibung des Tagesdienstes.

## 🗓️ Wochendurchlauf (7.5)

Ein Clip pro Woche für YouTube Shorts, TikTok und Instagram Reels. Alles außer
dem Hochladen macht **ein Befehl**:

```bash
npm run woche          # rendern, in die Queue legen, Freigabe-Server, Mail
npm run woche:dry      # nur zeigen, was passieren würde
npm run woche -- --hook streak    # bestimmten Hook erzwingen
```

Der Hook kommt sonst aus einer festen Rotation über alle fünf Vorlagen, gesteuert
von der Kalenderwoche; der Seed ist daraus abgeleitet, derselbe Clip ist also
reproduzierbar. Nach dem Lauf kommt eine Mail mit Freigabe-Link, Caption,
Hashtags und MP4-Pfad an `mathemit@andybrandy.at`. **Das Hochladen bleibt manuell** —
der Freigabeschritt ist zwingend (7.4, „Bewusste Reihenfolge" Punkt 2).

Für den Mailversand wird ein Resend-Schlüssel gebraucht, der **lokal** abgelegt
wird (in der Umgebung als `RESEND_API_KEY` oder in `content-pipeline/.mail-key`,
steht in `.gitignore`). Fehlt er, läuft der Durchlauf trotzdem durch — nur ohne
Mail, und der Freigabe-Link steht im Terminal.

**Täglich automatisch** (einmal einrichten, dann ohne Zutun): zwei launchd-Agents
halten den Freigabe-Server dauerhaft am Leben und rendern jeden Tag einen Clip mit
anschließender Freigabe-Mail. Der Link zeigt auf den Tailscale-Host und geht damit
auch am Handy auf. Einrichten mit `bash launchd/install.sh`, Details im
[Täglichen Automatismus](WOCHENRUNBOOK.md#täglicher-automatismus-einmal-einrichten-dann-läuft-es)
des Runbooks.

**Ausführlich:** [`WOCHENRUNBOOK.md`](WOCHENRUNBOOK.md) ·
**Messwerte eintragen:** [`MESSPROTOKOLL.md`](MESSPROTOKOLL.md)

## Tests: nach Bereich getrennt, nur Geändertes prüfen

`npm test` läuft **alle 12 Suiten durch und braucht ~230 Sekunden** — davon allein
143s für `render-frames`. Wer eine Farbe in `style-base.css` änderte, zahlte damit
vier Minuten für Tests, die den Code gar nicht kennen.

Deshalb sind die Suiten in **Blöcke** gruppiert, und `test:changed` rechnet aus den
tatsächlich geänderten Dateien heraus, welche Blöcke überhaupt betroffen sind.

```bash
npm run test:bloecke     # Übersicht: Blöcke, Dauer, enthaltene Suiten
npm run test:changed     # nur die Blöcke, die zu den Änderungen passen
npm run test:app         # ein Block gezielt
npm test                 # weiterhin alles (unverändert, für vor dem Release)
```

| Block | Dauer | Suiten | Ausgelöst durch |
|---|---|---|---|
| `app` | ~1,4s | select-exercises | `app-base.js`, `index.html` |
| `frontend` | ~4,8s | render-preview, png-probe | `app-active.js`, `style-*.css`, Renderer |
| `frames` | **~143s** | render-frames | `render-frames.js`, `content-pipeline/lib/` |
| `video` | ~16s | assemble-video, verify-clip | Video-Tools |
| `pipeline` | ~62s | run-pipeline, timeline, timeline-hooks | Pipeline + Timeline |
| `queue` | ~2,5s | queue-episode, pipeline-control | Queue/Veröffentlichung |
| `review` | ~4,2s | review-server | Review-Server |

Gemessene Einsparung, gleiche Abdeckung:

| Änderung | vorher | jetzt |
|---|---|---|
| Rechenlogik (`app-base.js`) | 230s | **1,4s** |
| Garten/UI (`app-active.js`, `style-base.css`) | 230s | **4,8s** |
| Doku (`ROADMAP.md`), `VERSION` | 230s | **0s** |
| Video-Werkstatt | 230s | **16s** |

**Neue Suite anlegen:** In den ersten 12 Zeilen `// @block <name>` eintragen und
in `test/runs.js` dem Block zuordnen. `test/runs.js` prüft beides beim Start und
bricht mit einer klaren Meldung ab, wenn die Zuordnung fehlt oder auseinanderläuft —
eine Suite kann also nicht unbemerkt im falschen Block landen.

**Zwei bewusste Ausnahmen, beide gemessen begründet:**
- `app-base.js` löst **nicht** `frames` aus. `render-frames.js` bettet die Datei
  nur per `readFileSync` als Text in die Bühne ein (Zeile 272) und führt sie nie
  aus. Rechenlogik fängt der Block `app` in 1,4s ab.
- `index.html` löst `app` aus, obwohl keine Suite die Datei liest: sie bindet
  `app-base.js`/`app-active.js` per `<script>` ein, und ein Tippfehler dort lässt
  die komplette App tot aussehen.

`test:changed` vergleicht gegen `origin/main` **und** die noch nicht committete
Arbeitszone. Ist beides leer, läuft nichts — das ist der Normalfall direkt nach
einem Push.

## 7.3.1 — Aufgaben auswählen

Voraussetzung: Node.js (im Projekt bereits vorhanden; alternativ eine aktuelle LTS-Version).

```bash
cd content-pipeline

# Reproduzierbares Beispiel mit 3 Aufgaben der Stufe „Training“
npm run select -- --seed wochenserie-01 --difficulty 2 --count 3

# Ausgabe nur ins Terminal (z. B. zum Prüfen)
npm run select -- --seed wochenserie-01 --difficulty 2 --count 3 --stdout

# Eine feste Auswahl aus drei bis fünf bekannten Generator-Keys
npm run select -- \
  --seed wochenserie-02 \
  --difficulty 3 \
  --generators dreieckFlaeche,gleichungEinfach,bruchAddition

# Alle Generatoren einmal aufdecken (für einen Vollständigkeitstest)
npm run select -- --seed generator-matrix --difficulty 1 --all-generators --stdout

# Abnahme: Determinismus, alle Generatoren × 3 Stufen, Fehler und Dateiausgabe
npm test
```

Ohne Optionen entsteht `content-pipeline/work/episode.json`, unabhängig davon, ob der Befehl im Repository-Wurzelverzeichnis oder in `content-pipeline/` gestartet wird. Das gesamte `work/`-Verzeichnis ist absichtlich in `.gitignore`, damit keine Aufgabe mit zufälligem Fortschritt oder personenbezogenen Daten versehentlich committed wird.

## Reproduzierbarkeit

- Gleiche Optionen **und derselbe Seed** erzeugen byteidentisches JSON.
- Der Seed bestimmt die Reihenfolge der ausgewählten Generatoren und wird zusätzlich in `app-base.js` für die Zufallswerte der Aufgaben verwendet.
- Kein `Date`, keine Systemuhr und kein Netzwerk fließen in die Ausgabe ein.
- Es werden nur die Generatorfunktionen aus `app-base.js` aufgerufen. Die normale Lern-App wird nicht gestartet; es gibt keine Anmeldung und keinen Fortschritts-Write.

## Aufgaben-Datenträger

Jede Episode enthält:

- Metadaten (`schemaVersion`, Seed, Stufe, Anzahl)
- Generator-Key, Thema und Lehrplanbezug
- Frage, Hinweis, Antwort, Erklärung und gegebenenfalls Auswahlmöglichkeiten
- Input-Typ, Einheit und Toleranz
- Badge und unverändertes SVG für die spätere Blueprint-Szene

Weitere Arbeitspakete bauen darauf auf: Browser-Übergabe (7.3.2), vertikales Rendering (7.3.3), ffmpeg (7.3.4), Hook/Endcard (7.3.5) und Queue/Freigabe (7.3.6).

## 7.3.2 bis 7.3.5 — Clip bauen

Nach dem Auswählen wird der Clip in vier Stufen erzeugt. Jede Stufe hat einen eigenen Beleg, und bricht eine ab, laufen die folgenden nicht:

```bash
# Alles in einem Lauf (Auswahl → Frames → MP4 → Gegenprobe)
npm run e2e -- --seed wochenserie-01 --count 3

# Mit Hook-Vorlage (P7.4.1)
npm run e2e -- --seed wochenserie-01 --count 3 --hook countdown

# Einzelne Stufen
npm run preview -- --index 0          # Standbild der Aufgabe
npm run frames  -- --index 0          # 9:16-Frames, 30 fps
npm run video                            # Frames → MP4
npm run verify:clip                      # Gegenprobe am fertigen Clip

# Abnahme
npm run test:pipeline
```

## 7.4 — Hook-Vorlagen

Fünf Vorlagen, ausgewählt mit `--hook <name>`. Die Reihenfolge ist überall gleich (Frage → Reveal → Denkpause → Auflösung → Endcard), variiert werden Eyebrow, Hook-Text und die Denkpause.

| Vorlage | Dauer | Aufbau | Einsatz |
|---|---|---|---|
| `frage` | 16 s | Standard, ohne Zusatz | Classic; **bisheriges Verhalten, bytegleich** |
| `countdown` | 19 s | 5-s-Pause mit sichtbarem Timer 5→1 | „Kannst du das in 5 Sekunden lösen?" |
| `erwachsenen` | 16 s | Eyebrow „Mittelschul-Niveau" | „Können Erwachsene das?" |
| `streak` | 16 s | Eyebrow „Streak" | Konkurrenzmoment, ohne echte Nutzerdaten |
| `vorher-nachher` | 18 s | zusätzliches Segment „Schulweg" vor dem Blueprint | „So erklärt's die Schule vs. so macht's die App" |

Zwei Punkte, die bewusst so gelöst sind:

- **Der Countdown zählt dieselbe Zahl herunter, die der Hook verspricht.** Ein Hook, der „10 Sekunden" ankündigt, während sichtbar „3" steht, ist der häufigste Fehler in solchen Clips. 5 s Pause statt 10 s — 10 s wären zwar im Zeitfenster, aber ein echter Retention-Killer.
- **Ohne `--hook` bleibt alles bytegleich.** `frage` ist exakt der Ablauf aus 7.3.5; das ist als Test festgeschrieben, nicht nur behauptet.

## 7.4 — Freigabe per Link

Nach `npm run queue` liegt fertiges Material in `work/queue/`. Der Review-Server zeigt es im Browser und nimmt die Freigabe per Klick entgegen:

```bash
npm run queue      # Material erzeugen
npm run review     # Freigabe-Server starten
```

Beim Start erscheinen zwei Links: `localhost` für den Rechner und die IP für das **Handy im selben WLAN**. Der Token steht im Link — ohne ihn zeigt der Server nichts.

**Grenzen, die wichtig sind:**

- **Nur im eigenen Netz.** Der Server bindet auf alle Schnittstellen, damit der Handy-Link funktioniert. Es gibt keine Anmeldung, weil es keine Nutzer gibt.
- **Nichts wird veröffentlicht.** Der Server liest und schreibt nur innerhalb von `work/queue/` und ruft keine Plattform auf. Das Posten bleibt manuell.
- **Die Freigabe läuft über dieselbe Funktion wie `--release`.** Der Server kann also nichts freigeben, was das Skript nicht auch freigeben würde. Eine unvollständige Episode zeigt keinen Knopf und lehnt auch einen erzwungenen Klick ab.
- Beenden mit Strg-C. Es gibt keinen Dienst und keinen Watchdog.

## 7.5 — Videowerkstatt (GUI)

`npm run review` startet nicht nur die Freigabeliste, sondern eine Oberfläche, in der sich der ganze Ablauf bedienen lässt:

```bash
npm run review
```

Im Browser (Link aus dem Terminal, funktioniert auch am Handy im WLAN):

- **Clip erzeugen** — Seed (leer = heute), Hook-Vorlage, Aufgabenzahl. Dauert etwa eine Minute.
- **Protokoll** — die Ausgabe des Laufs, live mitlaufend.
- **Zustand und Warteschlange** — rechte Spalte: Frame-Zahl, Dauer, Format, ob gegengeprüft wurde. Die Karte „Werkzeug" erscheint nur, wenn ffmpeg oder Chrome fehlen.

Jedes Eingabefeld trägt eine Bezeichnung, die sagt, was es bewirkt, und darunter einen Hilfetext. „Seed", „Index" oder „Hook" allein sagen einem Menschen nichts; „Davon im Clip zeigen" mit dem Wert „die 1." schon.

Nach dem Lauf liegt das Material automatisch in der Queue; freigegeben wird weiterhin **manuell** auf der Freigabeseite.

**Clip und Caption können nicht auseinanderlaufen.** Das Feld „Davon im Clip zeigen" bestimmt die Aufgabe im Bild, und genau diese Aufgabe steht anschließend in Caption und Tags. Die Queue liest den Index aus dem Frame-Manifest, also aus dem Beleg des Laufs — nicht aus einer Annahme. Widersprechen sich Manifest und Auswahl, gilt die Episode als unvollständig und lässt sich nicht freigeben. Vorschau und Freigabeseite nennen zusätzlich die Frage, die im Clip steht.

### Kein Player auf der Startseite

Die Startseite zeigt **keinen Videoplayer**. Sie startet Läufe und zeigt den Zustand; den Clip sieht man über die Warteschlange auf `/p/<slug>`. Bewusst so: die Startseite bleibt eine reine Steuerung, und der Clip ist an einer Stelle zu prüfen statt an zweien.

### Vier Seiten, immer zurück

| Seite | Adresse | Inhalt |
| --- | --- | --- |
| Werkstatt | `/` | Lauf starten, Protokoll, Zustand, Warteschlange — **ohne Player** |
| Freigabeliste | `/freigabe` | alle Episoden mit zwei Wegen je Zeile: Vorschau und Freigabe |
| Vorschau | `/p/<slug>` | Clip groß, alle Angaben, Aufbau-Zeitleiste, Caption, Hashtags |
| Freigabe | `/e/<slug>` | Clip, Caption, Hashtags, Angaben, Freigabeknopf |

Oben auf jeder Seite steht dieselbe Leiste mit „Werkstatt" und „Freigabeliste"; der aktuelle Eintrag ist markiert. Von jeder Seite kommt man damit direkt zur Werkstatt zurück — auch wenn jemand einen Episodenlink direkt öffnet. Ohne diese Leiste wäre die Episodenseite eine Sackgasse, weil der einzige Rückweg über die Freigabeliste führte.

Die große Vorschau zeigt zusätzlich den **Aufbau** des Clips als Balken im Verhältnis der tatsächlichen Dauer: Frage, Reveal, Denkpause, Auflösung, Endcard. Damit lässt sich der Rhythmus prüfen, ohne den Clip Bild für Bild durchzugehen. Der Ton startet nicht von selbst.

Drei Eigenschaften, die bewusst so gebaut sind:

- **Es läuft immer nur ein Auftrag.** Ein zweiter Klick wird abgelehnt — zwei gleichzeitige Läufe würden in dieselben `work/`-Ordner schreiben und den ersten zerstören.
- **Der Abbruch beendet auch die Browserprozesse.** Der Lauf startet selbst Chrome; abgeschickt wird deshalb an die ganze Prozessgruppe, sonst liefe Chrome im Hintergrund weiter.
- **Alles Angezeigte steht in einer Datei.** Die Oberfläche rechnet nichts nach, sie liest `pipeline-report.json` und `clip-manifest.json`. Deshalb stimmt sie auch nach einem Neuladen der Seite.

Nur die Freigabeliste ohne Steuerung: `npm run review -- --list-only`

## 7.6 — Buffer-API Automatisierung (P7.7)

Nach dem manuellen Freigabeklick kann der Clip automatisch über die Buffer API
auf TikTok (und später YouTube Shorts + Instagram Reels) gepostet werden.
Der vollständige Plan mit sechs Umsetzungspaketen steht in
[`BUFFER_AUTOMATION.md`](BUFFER_AUTOMATION.md).

Der Freigabe-Schritt bleibt manuell. Erst nach dem Klick auf „Freigeben" wird
der Post an Buffer übergeben.

Das Publishing-Skript liegt unter
`content-pipeline/scripts/publish-to-buffer.js` und benötigt als
Umgebungsvariablen (nie ins Repo commiten!):

- `W4Y_FTP_HOST`, `W4Y_FTP_USER`, `W4Y_FTP_PASS` — World4You FTP-Zugang
- `W4Y_FTP_PATH` — Zielpfad (Default: `/vid/tt/`)
- `BUFFER_API_KEY` — Buffer Personal Access Key
- `TIKTOK_CHANNEL_ID` — Buffer-Kanal-ID für TikTok

## 7.3.6 — Queue und manuelle Freigabe

Aus einem belegten Lauf entsteht eine Queue-Episode mit Caption, Hashtags, Quellen-/Seed-Daten und den technischen Prüfergebnissen. Das MP4 wird in die Queue kopiert, damit ihr Bestand unabhängig vom Arbeitsordner bleibt.

```bash
# Episode anlegen (liest Vorgaben aus work/)
npm run queue

# Die Aufgabe festlegen, die der Clip zeigt — sonst zaehlt der Index im Frame-Manifest
npm run queue -- --index 1

# Status ansehen
npm run queue -- --list content-pipeline/work/queue

# Manuell freigeben — zwingend ein eigener Schritt
npm run queue -- --release content-pipeline/work/queue/<slug>
```

**Es wird nichts veröffentlicht.** Das Skript kennt keinen Netzwerkpfad und keinen Upload; es schreibt ausschließlich Dateien unter `work/queue/`.

Vier Punkte, die die Abnahme tragen:

- **Unvollständig heißt nicht freigegeben.** Fehlt das MP4, ist der Lauf nicht gegengeprüft oder stimmt die Hash-Kette nicht, lautet der Status `unvollstaendig`, die Gründe stehen in `gaps`, und `--release` wird abgelehnt.
- **Die Hash-Kette wird an drei Gliedern geprüft** — Frames, Clip und Laufbericht müssen denselben Framesatz nennen. Sonst würde die Queue Zahlen zu einem Clip veröffentlichen, den es so nie gab.
- **Die Caption beschreibt die Aufgabe, die im Bild steht.** Der Clip zeigt genau eine Aufgabe, nicht die ganze Auswahl. Maßgeblich ist der `exerciseIndex` aus dem Frame-Manifest — er entsteht beim Rendern und nennt die Aufgabe, die tatsächlich auf der Bühne war. Ein abweichendes `--index` wird nicht still übernommen, sondern als Lücke gemeldet. Steht im Manifest kein Index oder ein Generator, der nicht zur Aufgabenliste passt, ist die Episode ebenfalls nicht freigabefähig: eine Caption, die sich nicht belegen lässt, ist keine Grundlage für eine Freigabe.
- **Geschrieben wird atomar** (erst temporär, dann umbenannt). Ein Abbruch hinterlässt keine halbe Episode.

Aufbau einer Episode:

```
work/queue/<slug>/
  clip.mp4      # byteidentische Kopie des geprüften Clips
  episode.json  # Caption, Hashtags, Seed-Daten, Prüfergebnisse, Status
```
