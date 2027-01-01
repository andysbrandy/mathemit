import os, json, requests, datetime, re, sys

GH_TOKEN = os.getenv('GH_TOKEN')
HF_TOKEN = os.getenv('HF_API_TOKEN')
REPO = os.getenv('GITHUB_REPOSITORY')  # z. B. "andysbrandy/mathemit"

def gh_get(url):
    r = requests.get(url, headers={'Authorization': f'token {GH_TOKEN}', 'Accept': 'application/vnd.github+json'}, timeout=30)
    r.raise_for_status()
    return r.json()

def extract_chat_content(response):
    """Holt choices[0].message.content robust heraus.

    GitHub Models / HF / Pollinations antworten mitunter 200 aber mit leerem
    oder Nicht-JSON-Body (Proxy-Loginseite, SSE-Stream, HTML). Dann wirft
    response.json() und riss bisher den ganzen Wochenlauf mit — obwohl eine
    Fallback-Kette existierte, die wegen des Absturzes nie erreicht wurde.
    Deshalb: Parse und Pfad-Zugriff absichern, bei allem Unerwarteten None
    zurueckgeben statt werfen. Der Aufrufer entscheidet dann ueber den
    naechsten Anbieter. """
    try:
        data = response.json()
    except Exception as e:
        print("Antwort war kein JSON:", type(e).__name__, "-", (response.text or '')[:200])
        return None
    try:
        content = data['choices'][0]['message']['content']
    except (KeyError, IndexError, TypeError):
        print("Antwort ohne choices[0].message.content:", str(data)[:200])
        return None
    return content

def gh_models_query(prompt):
    # Primär: GitHub Models - kostenlos, Secret GH_TOKEN existiert bereits.
    API_URL = "https://models.github.ai/inference/chat/completions"
    if not GH_TOKEN:
        print("GitHub-Models-Fehler: GH_TOKEN nicht gesetzt.")
        return None
    headers = {"Authorization": f"Bearer {GH_TOKEN}"}
    try:
        response = requests.post(API_URL, headers=headers, json={
            "model": "openai/gpt-4o-mini",
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": 500
        }, timeout=90)
    except Exception as e:
        print("GitHub-Models-Fehler (Netz/Timeout):", e)
        return None
    if not response.ok:
        print("GitHub-Models-Fehler:", response.status_code, ":", response.text[:300])
        return None
    content = extract_chat_content(response)
    if content and content.strip():
        print("KI via GitHub Models (openai/gpt-4o-mini)")
        return content
    print("GitHub-Models: 200 aber kein verwertbarer Inhalt:", (response.text or '')[:200])
    return None

def pollinations_query(prompt):
    # Keyless-Fallback: Pollinations.ai (kostenlos, kein Account/Token noetig)
    try:
        response = requests.post(
            "https://text.pollinations.ai/openai",
            headers={"Content-Type": "application/json"},
            json={"model": "openai", "messages": [{"role": "user", "content": prompt}]},
            timeout=90
        )
        if response.ok:
            content = extract_chat_content(response)
            if content and content.strip():
                print("KI via Pollinations (keyless)")
                return content
            print("Pollinations: 200 aber kein verwertbarer Inhalt:", response.text[:200])
            return None
        print("Pollinations-Fehler:", response.status_code, ":", response.text[:200])
    except Exception as e:
        print("Pollinations-Fehler:", e)
    return None

def hf_query(prompt):
    # KI-Kette: 1. GitHub Models, 2. HF (dynamische Modell-Erkennung),
    # 3. Pollinations (keyless).
    gh = gh_models_query(prompt)
    if gh:
        return gh

    # Serverless-Modelle rotieren staendig -> dynamisch abfragen, welche
    # Modelle fuer diesen Token verfuegbar sind, dann Kandidaten probieren.
    API_URL = "https://router.huggingface.co/v1"
    headers = {"Authorization": f"Bearer {HF_TOKEN}"}
    try:
        listing = requests.get(f"{API_URL}/models", headers=headers, timeout=30)
        available = [m.get('id', '') for m in listing.json().get('data', [])] if listing.ok else []
        print(f"HF: {len(available)} Modelle fuer Token verfuegbar")
    except Exception as e:
        available = []
        print("HF-Modell-Listing fehlgeschlagen:", e)

    # Praeferenz: kleine Instruct-Modelle sind schnell + billig
    preferred = [m for m in available if 'instruct' in m.lower() or 'smol' in m.lower() or 'qwen3' in m.lower() or 'glm' in m.lower()]
    candidates = (preferred + [m for m in available if m not in preferred])[:6]

    last_err = None
    for model in candidates:
        try:
            response = requests.post(f"{API_URL}/chat/completions", headers=headers, json={
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "max_tokens": 400
            }, timeout=120)
            if response.ok:
                content = extract_chat_content(response) or ''
                if content.strip():
                    print("KI via HF:", model, f"({len(content)} Zeichen)")
                    return content
                # Leere Antwort (z. B. nur Reasoning, kein Content) -> naechstes Modell
                last_err = f"{model} -> 200 aber leere Antwort: {response.text[:200]}"
                print("HF-Fehler (leer):", last_err)
                continue
            last_err = f"{model} -> {response.status_code}: {response.text[:200]}"
            print("HF-Fehler:", last_err)
        except Exception as e:
            last_err = f"{model} -> {e}"
            print("HF-Fehler:", last_err)

    # Statischer Notfall-Fallback, falls das Listing leer war
    for model in ["Qwen/Qwen3-4B-Instruct-2507", "zai-org/GLM-4.5-Air"]:
        try:
            response = requests.post(f"{API_URL}/chat/completions", headers=headers, json={
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "max_tokens": 400
            }, timeout=120)
        except Exception as e:
            last_err = f"{model} -> {e}"
            print("HF-Fehler:", last_err)
            continue
        if response.ok:
            content = extract_chat_content(response) or ''
            if content.strip():
                print("KI via HF (statisch):", model, f"({len(content)} Zeichen)")
                return content
            last_err = f"{model} -> 200 aber leere Antwort: {response.text[:200]}"
            print("HF-Fehler (leer):", last_err)
        last_err = f"{model} -> {response.status_code}: {response.text[:200]}"
        print("HF-Fehler:", last_err)

    pol = pollinations_query(prompt)
    if pol:
        return pol

    raise RuntimeError("Kein KI-Anbieter verfuegbar (GitHub Models + HF + Pollinations). "
                       "Loesung A: HF-Account -> settings/inference-providers -> Provider aktivieren. "
                       f"Letzter HF-Fehler: {last_err}")

def openrouter_query(prompt):
    key = os.getenv('OPENROUTER_API_KEY')
    if not key:
        print('OPENROUTER_API_KEY fehlt; Notfallbericht wird erstellt.')
        return None
    max_tokens = 4000
    for attempt in range(2):
        try:
            response = requests.post('https://openrouter.ai/api/v1/chat/completions',
                headers={'Authorization': f'Bearer {key}'},
                json={'model': 'openrouter/free', 'messages': [{'role': 'user', 'content': prompt}], 'max_tokens': max_tokens},
                timeout=90)
            if response.ok:
                try:
                    data = response.json()
                    choice = data['choices'][0]
                    content = choice['message'].get('content')
                    model = data.get('model', '')
                    if not isinstance(model, str) or not re.fullmatch(r'[A-Za-z0-9._:/-]{1,120}', model):
                        model = 'unbekannt'
                    usage = data.get('usage') or {}
                    if not isinstance(usage, dict):
                        usage = {}
                    counts = ', '.join(f'{name}={usage[name]}' for name in ('prompt_tokens', 'completion_tokens', 'total_tokens') if type(usage.get(name)) is int and 0 <= usage[name] <= 10000000)
                    print(f'OpenRouter: Modell={model}, max_tokens={max_tokens}, {counts or "Tokenverbrauch unbekannt"}.')
                    finish = choice.get('finish_reason')
                    if isinstance(content, str) and content.strip() and finish != 'length':
                        print('OpenRouter: verwertbare Textantwort erhalten.')
                        return content.strip()
                    # Whitelist only: never print provider payloads, prompts or tokens.
                    finish = finish if finish in ('stop', 'length', 'content_filter', 'tool_calls', 'error') else 'unbekannt'
                    print(f'OpenRouter: leere, unvollstaendige oder nicht-textuelle Antwort (finish_reason={finish}, Versuch {attempt + 1}/2).')
                    if finish == 'length':
                        max_tokens = 8000
                except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                    print(f'OpenRouter: ungueltiges Antwortformat (Versuch {attempt + 1}/2).')
            else:
                print(f'OpenRouter HTTP {response.status_code} (Versuch {attempt + 1}/2).')
                if response.status_code not in (408, 429) and response.status_code < 500:
                    break
        except requests.RequestException as e:
            print(f'OpenRouter Netzwerkfehler: {type(e).__name__} (Versuch {attempt + 1}/2).')
        if attempt == 0:
            import time
            time.sleep(2)
    print('OpenRouter: keine verwertbare Antwort; Notfallbericht folgt.')
    return None

def create_summary_issue(title, body):
    # 4. Benachrichtigungs-Issue mit Zuweisung (GitHub mailt dem Owner automatisch)
    owner = REPO.split('/')[0]
    r = requests.post(
        f'https://api.github.com/repos/{REPO}/issues',
        headers={'Authorization': f'token {GH_TOKEN}', 'Accept': 'application/vnd.github+json'},
        json={'title': title, 'body': body, 'labels': ['wochenbericht'], 'assignees': [owner]}, timeout=30
    )
    r.raise_for_status()
    issue = r.json()
    return ensure_assignee(issue)

def main():
    today = datetime.date.today()
    week_ago = (today - datetime.timedelta(days=7)).isoformat()
    iso_week = today.isocalendar()[1]

    # 1. Feedback-Issues der letzten 7 Tage holen (Label-ODER-Titel-Filter,
    #    da GitHub beim Issue-Erstellen ohne existierendes Label das Label still verwirft)
    issues = []
    page = 1
    while True:
        batch = gh_get(f'https://api.github.com/repos/{REPO}/issues?state=all&since={week_ago}T00:00:00Z&per_page=100&page={page}')
        issues.extend(i for i in batch if not i.get('pull_request') and
                      (any(l.get('name') == 'feedback' for l in i.get('labels', []))
                       or i.get('title', '').lower().startswith('feedback')))
        if len(batch) < 100:
            break
        page += 1

    feedback_texts = []
    for issue in issues:
        try:
            payload = json.loads(issue['body'])
            fb = payload.get('feedback', '')
            q = payload.get('exercise', {}).get('question', '')
            feedback_texts.append(f"- Aufgabe: {q[:80]} | Feedback: {fb[:200]}")
        except (ValueError, TypeError, AttributeError):
            feedback_texts.append(f"- {issue.get('title', '')} | Feedback: {str(issue.get('body') or '')[:500]}")

    # 2. EIN verdichteter Prompt an die kostenlose KI
    prompt = f"""Du bist ein pädagogischer Assistent fuer eine Mathe-Lern-App. Erstelle eine Wochen-Zusammenfassung des Nutzer-Feedbacks mit EXAKT diesen vier Abschnitten:

## Hauptthemen
Drei bis fuenf haeufigste Themen/Kritikpunkte der Woche.

## Priorisierte Verbesserungen
Nummerierte Liste, sortiert nach Wichtigkeit. Format: "1. [Kategorie] Vorschlag | Aufwand (XS/S/M/L)"

## 🤖 Entwicklungsprompt
Ein fertiger, kopierbarer Entwicklungsauftrag (max. 10 Zeilen) fuer einen KI-Coding-Assistenten, der die App entsprechend verbessert. Formuliere ihn als direkte Anweisung ("Verbessere die Mathe-Lern-App wie folgt: 1. ...").

## Statistik
Anzahl Feedbacks: {len(feedback_texts)}

--- Nutzer-Feedback der Woche ---
""" + ("\n".join(feedback_texts[:30]) or '(kein Feedback diese Woche)')

    summary = openrouter_query(prompt)
    if not summary or not summary.strip():
        summary = "## ⚠️ Ohne KI-Auswertung\n\nDer KI-Dienst war nicht verfügbar. Das Feedback wurde nicht automatisch analysiert.\n\n" + ("\n".join(feedback_texts) or "Kein Feedback diese Woche.")
    if len(feedback_texts) > 30:
        summary += f"\n\nHinweis: Nur 30 von {len(feedback_texts)} Feedbacks wurden an die KI übergeben."

    # 3. Summary-Datei schreiben
    os.makedirs('feedback', exist_ok=True)
    week_tag = f"{today.isocalendar()[0]}-W{iso_week:02d}"
    out_file = f"feedback/{week_tag}_summary.md"
    if '## ⚠️ Ohne KI-Auswertung' in summary and os.path.exists(out_file):
        with open(out_file, encoding='utf-8') as existing:
            if '## ⚠️ Ohne KI-Auswertung' not in existing.read():
                print('Vorhandener KI-Bericht bleibt erhalten; Notfallbericht nicht überschrieben.')
                return
    with open(out_file, 'w', encoding='utf-8') as f:
        f.write(f"# 📊 Wochen-Feedback-Bericht {week_tag}\n\n")
        f.write(f"Erstellt: {datetime.datetime.now().isoformat()} | Feedback-Issues: {len(feedback_texts)}\n\n")
        f.write(summary + "\n")

    print(f"Summary geschrieben: {out_file}")

def notify():
    today = datetime.date.today()
    week_tag = f"{today.isocalendar()[0]}-W{today.isocalendar()[1]:02d}"
    out_file = f"feedback/{week_tag}_summary.md"
    with open(out_file, encoding='utf-8') as f:
        summary = f.read()
    prefix = f"📊 Wochenbericht {week_tag}"
    page = 1
    while True:
        batch = gh_get(f'https://api.github.com/repos/{REPO}/issues?state=all&per_page=100&page={page}')
        if any(not i.get('pull_request') and i.get('title', '').startswith(prefix) for i in batch):
            print('Wochenbericht-Issue existiert bereits; keine erneute Benachrichtigung.')
            return
        if len(batch) < 100:
            break
        page += 1
    # Benachrichtigungs-Issue (GitHub mailt je nach Einstellungen bei Zuweisung)
    issue_body = f"Automatischer Wochenbericht der Feedback-Issues in `{out_file}`.\n\n---\n\n{summary[:2000]}"
    issue = create_summary_issue(f"📊 Wochenbericht {week_tag} – Feedback-Auswertung", issue_body)
    send_email('📊 Wochenbericht ' + week_tag + ' – Feedback-Auswertung', issue_body)
    print(f"Benachrichtigungs-Issue erstellt: #{issue.get('number')}")

def send_email(subject, body):
    key = os.getenv('RESEND_API_KEY')
    to = os.getenv('MAIL_TO')
    if not key or not to:
        print('Mail uebersprungen (RESEND_API_KEY oder MAIL_TO nicht gesetzt).')
        return
    r = requests.post('https://api.resend.com/emails', headers={'Authorization': 'Bearer ' + key}, json={'from': 'onboarding@resend.dev', 'to': [to], 'subject': subject, 'text': body}, timeout=30)
    r.raise_for_status()
    print('Resend hat die Mail angenommen; Zustellung nicht bestätigt.')

def ensure_assignee(issue):
    owner = REPO.split('/')[0]
    if not issue.get('assignees'):
        try:
            r2 = requests.post('https://api.github.com/repos/' + REPO + '/issues/' + str(issue.get('number')) + '/assignees', headers={'Authorization': 'token ' + GH_TOKEN, 'Accept': 'application/vnd.github+json'}, json={'assignees': [owner]}, timeout=30)
            if not r2.ok:
                print(f'WARNUNG: Issue-Zuweisung fehlgeschlagen (HTTP {r2.status_code}); GH_TOKEN-Berechtigungen prüfen. Mailversand wird trotzdem versucht.')
        except requests.RequestException:
            print('WARNUNG: Issue-Zuweisung fehlgeschlagen; Mailversand wird trotzdem versucht.')
    return issue
if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.argv[1] not in ('report', 'notify', 'diagnose'):
        sys.exit('Aufruf: weekly_summary.py report|notify|diagnose')
    if sys.argv[1] == 'diagnose':
        result = openrouter_query('Antworte auf Deutsch mit einem kurzen Satz: Was ist zwei plus zwei?')
        if not result:
            sys.exit('Diagnose fehlgeschlagen: keine vollständige Textantwort.')
        print('Diagnose erfolgreich: vollständige Textantwort erhalten.')
    elif sys.argv[1] == 'report':
        main()
    else:
        notify()

