# browser-logs

A browser extension + Node.js backend that captures every API request a website makes — URLs, methods, headers, and request/response bodies — so you can analyze the traffic, reverse-engineer undocumented APIs, and generate MCP tool definitions from real data.

> ⚠️ This captures sensitive traffic (auth tokens, cookies, personal data). Run it only against apps you're allowed to test, keep the backend on `localhost`, and never commit the `backend/data/` directory.

## Repo layout

- `extension/` — Chrome MV3 extension (`chrome.debugger`-based capture, batching, popup control)
- `backend/` — zero-dependency Node.js server: ingest, storage, query, HAR/OpenAPI/MCP exports, built-in viewer UI

## Quick start

```bash
cd backend
npm start          # listens on $PORT or 3777
```

Open `http://localhost:3777` for the traffic viewer.

Load the extension: `chrome://extensions` → Developer mode → **Load unpacked** → select `extension/`.
Click the toolbar icon, set the backend URL, and toggle **capture enabled**. Chrome shows a "debugging this browser" banner while capture is active — that is how the extension reads response bodies.
