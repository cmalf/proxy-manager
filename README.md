# Proxy Manager

A local web app to manage proxy (`.txt`) files. All proxy files live in
the `proxy/` subfolder (created automatically), separate from the scripts. It runs as a
Node.js server on your own computer — open it in your browser, no installs
needed (zero npm dependencies, Node >= 18).

## Run it

```bash
bash start.sh
```

The server opens your browser automatically. Opt out with
`NO_OPEN=1 bash start.sh` or `bash start.sh --no-open` (auto-open is also
skipped over SSH, in CI, and when output is not a terminal). Or manually:

```bash
node server.mjs
# then open http://localhost:3457 in your browser
```

- Default port **3457** (uncommon enough to rarely clash, unlike 3000/8080).
  Change it with `PORT=3458 node server.mjs` (or `PORT=3458 bash start.sh`).
- If the default port is taken, the server moves to the next free port and
  opens/prints the URL it actually uses. An explicitly set `PORT` is strict:
  if it is taken, startup fails instead of silently using another port.
- The server listens on `127.0.0.1` only — not reachable from other
  computers or the internet. Every API call also needs a per-run token
  (injected into the page it serves) and a loopback `Host` header, so
  other websites you visit cannot call the local API.

Then just add and remove proxies in the browser; everything is saved to
plain `.txt` files in the `proxy/` folder.

## Features

- **Import mixed proxies** — paste a mixed list from many countries, in any
  format. Each proxy is checked, then saved automatically into its country
  file (`us.txt`, `id.txt`, …), created if needed. Dead and invalid lines
  are reported in the UI, never saved. Progress streams live.
- **Files grouped by country** — every `.txt` file in the `proxy/` folder
  is grouped
  by country. The country is read from a `country-XX` marker inside the file
  (e.g. `country-us`), otherwise from the file name: `us.txt` → US
  (legacy `proxy-us.txt` also works).
- **Full proxy checks** — "Check all" (one file) or "Check all files".
  Per proxy: active/dead status, ping (ms), exit IP, country, city, ISP/Org.
  Results stream in live (SSE). Checking tunnels through the proxy to
  `ip-api.com` — 10 second timeout per proxy, 5 proxies in parallel.
  HTTP, HTTPS, SOCKS4, SOCKS5 and SOCKS5h proxies are all checked for real.
- **Auto-remove dead proxies** — after a check, dead lines are removed from
  the file (checkbox can turn this off). Safety nets:
  - the old file is copied to `<name>.bak` first,
  - removed proxies are archived in `dead-<name>.txt` (with a date),
  - `dead-*` and `*.bak` files don't show in the list.
- **File management** — create, edit (textarea), rename, delete files
  (delete = move to Trash (macOS) or a local `.trash/` folder).
- **Row management** — copy the full URL, check one proxy, delete one line.
- **Saved check results** — reopen the app and the last results (status,
  ping, IP, location) are still there. Stored in
  `proxy/.proxy-manager-state.json`.
- **Automatic `proxy/` folder** — created on startup if missing. Proxy
  files left in the app root by older versions (`*.txt`, `dead-*.txt`,
  `*.bak`) are migrated into it on startup; on a name collision the
  incoming file gets a `-1`/`-2` suffix instead of overwriting.
- **Privacy** — proxy passwords show as `•••` in the table (the full URL
  only appears when editing or copying). Credentials are never written to
  the server log.

## Proxy formats

One proxy per line. All of these are accepted everywhere (add, import,
create) and normalized internally to `protocol://user:pass@host:port`:

```
http://user:pass@host:port
https://user:pass@host:port
socks5://user:pass@host:port
socks5h://host:port
socks4://host:port
user:pass@host:port
host:port@user:pass
host:port:user:pass
user:pass:host:port
host:port
```

Usernames may contain a country marker (`...-country-us-session-xxxxx-ttl-60`)
used for grouping.

## File layout

```
proxy-manager/
├── server.mjs                 # Node.js server (zero dependencies)
├── public/
│   └── index.html             # web UI (dark theme, no build step)
├── start.sh                   # start the server
├── README.md                  # this file
├── .port                      # port the server is using
└── proxy/                     # all proxy data (auto-created, git-ignored)
    ├── us.txt                 # one proxy per line, named by country
    ├── id.txt
    ├── .proxy-manager-state.json  # last check results
    ├── *.bak                  # backup before edits / auto-remove
    └── dead-*.txt             # archive of dead proxies
```

## Troubleshooting

- **Server won't start / port clash** — watch the terminal output when you
  run `node server.mjs`; it prints the final URL. If ports 3457–3466 are all
  taken, run `PORT=3500 node server.mjs`.
- **Every proxy shows "dead" but they should work** — the check endpoint
  (`ip-api.com`) may be unreachable from your network. Try
  `curl http://ip-api.com/json/` in a terminal; if that fails, the problem
  is not your proxies.
- **Checking is slow** — 10 second timeout per proxy; a file with 50 proxies
  is checked 5 at a time, so roughly 1–2 minutes if many are dead/timing out.

## Proxy Recommendations

This tool works with any standard HTTP/SOCKS5 proxy provider. If you don't have one set up yet for testing or production, I've had a good experience with **[Proxies.fo](https://app.proxies.fo/sign-up?ref=8b1abd0f-c734-1602-5985-612caedf4c7b)**—their residential, ISP, mobile, and datacenter proxies integrate smoothly out of the box.
