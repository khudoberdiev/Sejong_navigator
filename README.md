# Sejong Navigator

Find any page on Sejong University's websites and get guided there step by step.

[![Demo video](https://img.youtube.com/vi/wBWSML-q1mA/0.jpg)](https://www.youtube.com/watch?v=wBWSML-q1mA)

## What it is

Sejong Navigator is a Chrome extension for Sejong University students, especially freshmen and anyone new to
the university's websites. Ask for a page and it guides you there across Portal, SJPT, e-Campus and the
Library, highlighting each menu item to click, one step at a time. It also answers questions about the
academic calendar.

## Features

- **Search in English or Korean:** "where are my grades?" or "성적 조회". Synonyms count too ("GPA", "marks", "kontrakt"), and a typo gets a "Did you mean …?" link.
- **Step-by-step highlights across sites:** each menu item is outlined in turn, even when the route moves from the Portal into SJPT, e-Campus or the Library.
- **Upcoming deadlines:** the widget shows the next important dates right away ("Course registration: in 1 day").
- **Academic calendar answers:** "when is course registration?" returns the dates, and whether that period is current, upcoming or past.
- **Study room booking guide:** for the library's study rooms, cinema rooms and S-Lounge.
- **Pop-up translation:** the sites' Korean alerts and pop-ups are shown in English, using a Sejong glossary so terms like 수강신청 always come out the same.
- **In-page hints:** tips for tricky pages, such as which button to press on the tuition bill page, or a link to the dates when a page only works during its registration period.

## How to run

Requirements: Python 3.11+ and Google Chrome.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m server
```

The server listens on `http://127.0.0.1:8000`. The first start downloads the search model, which takes a minute.

Then load the extension:

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension/` folder.

Open a Sejong site, click the extension icon and ask for a page.

## How it works

The backend is an HTTP/1.1 server written directly on raw TCP sockets, using only Python's standard library:

- It listens on port 8000 and gives each client its own thread.
- Connections stay open (keep-alive), so one connection can serve many requests.
- Request bodies are framed by `Content-Length`.
- It parses requests and writes responses by hand: the request line, headers, percent-encoded query and JSON body.

| Endpoint | Returns |
|---|---|
| `GET /health` | `{"status": "ok"}` |
| `GET /search?q=<text>` | The best-matching menu pages: keyword search combined with a multilingual embedding model |
| `GET /route?from=<id>&to=<id>` | The menu items to click, in order |
| `GET /suggest?prefix=<text>` | Autocomplete suggestions |
| `GET /did_you_mean?q=<text>` | `{"did_you_mean": "<corrected query>"}` for a typo, or `null` |
| `GET /calendar?q=<text>` | An academic-calendar answer card, or `null` |
| `GET /upcoming?today=<date>&n=<1-10>` | The next academic-calendar dates, for the widget's deadline badge |

The extension uses the route to highlight each menu item on the live page, waits for your click, and moves on
to the next step.

## Privacy

- No passwords are handled. The extension never asks for or stores login details.
- It runs in your own browser, on pages you are already logged in to.
- Only the menu structure of the sites is indexed (labels, links and buttons), never personal data.
- Personal pages and pop-up text never leave the browser. Pop-ups are translated on your computer by Chrome's built-in translator.

Built with Claude Code.
