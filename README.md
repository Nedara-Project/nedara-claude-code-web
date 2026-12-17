# Nedara Claude Code Web

<p align="center">
 <img src="static/favicon.svg" width="96" height="96" alt="">
</p>

Your local Claude Code sessions, in the browser.

Nedara Claude Code Web is a small self-hosted server that runs next to Claude Code on your
own machine. It shows every session you have, including those of Claude Desktop, and
mirrors them live. It also lets you continue them, or start new ones, from any browser:
the laptop at home, a tablet, your phone.

Nothing leaves your machine except what Claude Code already sends: the app reads the
transcripts Claude Code writes to `~/.claude` and drives the `claude` CLI you already
have through the official [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-python).

Built with [NedaraJS](https://github.com/Nedara-Project/nedarajs), Tailwind CSS, Flask and
Socket.IO.

> **Independent project.** Nedara Claude Code Web is made by the Nedara Project and is not
> affiliated with, endorsed by or sponsored by Anthropic. Claude, Claude Code and Claude
> Desktop are trademarks of Anthropic, PBC, named here only to say what this software
> works with.

<p align="center">
  <img src="docs/screenshots/conversation-dark.png" alt="A Claude Desktop session mirrored in the browser, with its tool calls, answer and turn summary" width="100%">
</p>

## Features

- **All your sessions**: Claude Desktop, CLI and web sessions in one sidebar, with
  Desktop's titles and archive flag. Grouped by day or by project, and searchable.
- **Live mirroring**: a session running in Claude Desktop or a terminal updates in the
  browser as it happens.
- **Continue or start sessions** with the model, effort and permission mode of your choice.
  Answers stream in as Claude types.
- **Tabs**: keep several sessions open above the conversation and switch between them. Each
  tab keeps its unsent message, attachments, scroll position and side pane; a dot shows
  which ones are working or waiting for your answer. `[` and `]` go to the previous / next
  tab, a middle click closes one. Tabs come back after a reload.
- **Attachments**: attach files to a message with the paperclip, by pasting (screenshots)
  or by dropping them on the conversation. Images are shown to Claude directly, every file
  is also saved on this machine for its Read tool (PDF, text, code…).
- **Permission prompts in the browser**: allow once, allow for the session, or deny.
  Claude's questions (`AskUserQuestion`) and plan approvals (`ExitPlanMode`) are answered
  the same way.
- **Desktop-like transcript**: Markdown, collapsible tool calls with their output, edit
  diffs, the pinned task list (`update_plan`), turn summaries, pasted text and thinking.
- **Side pane**, per session: the git changes of the session folder, a **file manager**
  (browse, upload by button or drag and drop, download, new file or folder, rename, delete,
  edit text files, mention a file in your message), a **terminal** (a shell in the session
  folder, which keeps running when you switch tabs or close the pane) and session details.
  The pane can be widened.
- **Plan usage**: your 5-hour and weekly limits with their reset times, and usage credits, as Claude Code
  reports them on each turn run from the app, or on demand with the refresh button.
- **No clash with Claude Desktop**: a session still open in another Claude process is
  never written to. Replying to it continues it in a copy (a fork), with its full history.
  See [Claude Desktop sessions](#claude-desktop-sessions-what-works-and-what-does-not)
  for what this means.
- **Light and dark themes**, a phone layout, and keyboard shortcuts (`N` new session,
  `/` search, `Esc` stop).
- **Guided first start**: a setup page protected by a one-time code from the server log.
- **Security first**: master password plus optional TOTP, strict Content-Security-Policy,
  CSRF protection, loopback-only by default, an audit log. See [SECURITY.md](SECURITY.md).

## Screenshots

| | |
|---|---|
| ![Light theme with the git changes of the session in the side pane](docs/screenshots/changes-light.png) | ![A permission request answered from the browser while Claude works](docs/screenshots/permission-dark.png) |
| Light theme, with the session's uncommitted changes | Allow or deny Claude's actions from the browser |
| ![The sign-in page](docs/screenshots/sign-in.png) | <img src="docs/screenshots/mobile-light.png" alt="The same session on a phone" width="45%"> |
| Master password, plus an optional second factor | The same session on a phone |

The projects and sessions shown are fictional demo data (`tools/make_demo.py`).

## How it works

```
 browser ──HTTPS/WebSocket──▶ Flask + Socket.IO ──reads──▶ ~/.claude/projects/*/<session>.jsonl
                                     │                     ~/.claude/sessions/*.json (live processes)
                                     │                     Claude Desktop metadata (titles)
                                     └──Claude Agent SDK──▶ claude CLI ──▶ Anthropic API
```

The transcript file is the single source of truth. Whoever writes to it (Claude Desktop,
a terminal, or this app through the Agent SDK), the server tails it and pushes the new
events to the browsers watching that session. The SDK connection only adds what the file
cannot carry: streamed text, run state and permission requests.

## Requirements

- Linux or macOS (Windows untested), Python 3.11+ with `venv`.
- `git`, to clone the repository and for the Changes pane.
- A way to sign in to Claude: a Claude account or an Anthropic API key (see
  [Signing in to Claude](#signing-in-to-claude)).
- The tools Claude will use in your projects (git, Python, Node, SSH…): Claude runs them
  on this machine, as it would in a terminal.

Not needed:

- **Claude Desktop.** Without it the app works the same; you only lose Desktop's session
  titles (titles then come from the transcripts) and, obviously, the live view of
  Desktop's own sessions.
- **The Claude Code CLI.** The `claude-agent-sdk` package ships one, used when no `claude`
  is on `PATH`. Installing Claude Code is still handy for `claude --resume` in a terminal.
- **Node.js.** The built CSS, the Socket.IO client and the font are committed; Node is only
  needed to change the styles (see Development).

## Installation

```bash
git clone --recurse-submodules https://github.com/Nedara-Project/nedara-claude-code-web.git
cd nedara-claude-code-web
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp config.ini.example config.ini
.venv/bin/python app.py
```

On the first start the server prints a one-time **setup code**. Open
http://127.0.0.1:5070: the setup page asks for that code, your master password, and
optionally sets up two-factor authentication (QR code) and a Claude token. The page is
gone once this is done.

Prefer the terminal? `.venv/bin/python app.py set-password` does the same before the
first start.

The front-end assets (`static/css/app.css`, the Socket.IO client, the Inter font) are
committed, so Node.js is only needed to change the styles (see Development).

### Two-factor authentication

```bash
.venv/bin/python app.py totp enable
```

Scan the QR code with any authenticator app (Aegis, 1Password, Google Authenticator…)
and type a code to confirm. Every browser is signed out when this changes.
`totp disable` turns it off, and `revoke-sessions` signs every browser out.

### Signing in to Claude

The app runs the `claude` CLI found on `PATH`, or the one bundled with the Agent SDK. That
CLI needs credentials of its own; Claude Desktop's sign-in is not shared with it. Pick one:

- **A long-lived token (Claude account).** Run `claude setup-token`, then paste the token on
  the setup page, or store it in a file readable by you only (`chmod 600`) and point
  `oauth_token_file` at it in `config.ini`. Without Claude Code installed, use the CLI
  bundled with the SDK:

  ```bash
  "$(.venv/bin/python -c 'import claude_agent_sdk, pathlib; print(pathlib.Path(claude_agent_sdk.__file__).parent / "_bundled" / "claude")')" setup-token
  ```

- **The CLI's own login.** Run `claude` once in a terminal and sign in, as the user who runs
  the app.
- **An Anthropic API key.** Set `ANTHROPIC_API_KEY` in the app's environment (for the
  systemd service: an `Environment=` line). Usage is then billed to that API key.

If Claude is not signed in, it answers "Failed to authenticate" in the transcript.

The refresh button of the plan usage meter reads the limits through the CLI's own login,
without running a turn: a `claude setup-token` token cannot read them (it lacks the profile
scope). To use the button with a token, sign the CLI in once as well (`claude auth login`).

## Running it as a service (systemd)

To keep the app running in the background and start it at boot, run it as a systemd
service. Two options: the **user service** is the recommended one; the **system service**
suits a machine where the app should start before anyone logs in.

### User service (recommended)

It runs as you, so Claude sees exactly what you see: your `~/.claude`, your projects, your
git and SSH setup. A ready-made unit is in
[deploy/systemd/nedara-claude-code-web.service](deploy/systemd/nedara-claude-code-web.service):

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/nedara-claude-code-web.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now nedara-claude-code-web
```

On the first start, read the one-time setup code from the journal, then open
http://127.0.0.1:5070:

```bash
journalctl --user -u nedara-claude-code-web -n 20
```

User services stop when you log out. To keep it running (and start it at boot without a
login):

```bash
sudo loginctl enable-linger $USER
```

Everyday commands:

```bash
systemctl --user status nedara-claude-code-web
systemctl --user restart nedara-claude-code-web
journalctl --user -u nedara-claude-code-web -f
```

### System service

Use it when the app must start with the machine under a given account. It still runs as
that user, never as root:

```ini
# /etc/systemd/system/nedara-claude-code-web.service
[Unit]
Description=Nedara Claude Code Web
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=alice
Group=alice
Environment=HOME=/home/alice
Environment=PATH=/home/alice/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=PYTHONUNBUFFERED=1
WorkingDirectory=/home/alice/nedara-claude-code-web
ExecStart=/home/alice/nedara-claude-code-web/.venv/bin/python app.py
Restart=on-failure
RestartSec=5
KillMode=control-group

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nedara-claude-code-web
sudo journalctl -u nedara-claude-code-web -n 20    # one-time setup code
```

### Notes for both

- `PATH` must reach the `claude` CLI you use in your shell (usually `~/.local/bin`);
  otherwise the app falls back to the CLI bundled with the Agent SDK.
- A service does not inherit your desktop session: no `SSH_AUTH_SOCK`, so git over SSH
  needs a key without passphrase or an agent socket set with `Environment=`.
- Do not add `NoNewPrivileges=true` if Claude must be able to run `sudo` for you.
- No ordering with a reverse proxy is needed: the app only listens
  on `127.0.0.1` and the proxy connects when it is ready.

## Reaching it from another device

The app listens on `127.0.0.1` only and refuses to start on another address unless
`allow_remote = 1` is set. Pick one of these:

- **A VPN** (WireGuard, Tailscale…): set `host` to the VPN address and `allow_remote = 1`.
- **A TLS reverse proxy** on the same machine. With Caddy:

  ```
  claude.example.com {
      reverse_proxy 127.0.0.1:5070
  }
  ```

  With nginx, forward the WebSocket upgrade as well:

  ```nginx
  location / {
      proxy_pass http://127.0.0.1:5070;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
  }
  ```

  Then set `behind_proxy = 1` (secure cookies and the real client address for the
  login lockout).

Never publish the plain HTTP port on the internet: whoever signs in can make Claude run
commands on your machine.

## Docker / Podman

```bash
cp config.ini.example config.ini
cat > .env <<EOF
UID=$(id -u)
GID=$(id -g)
HOME=$HOME
PROJECTS=$HOME/dev
EOF
docker compose build
docker compose up -d
docker compose logs nccw   # shows the one-time setup code
```

Then open http://127.0.0.1:5070 to finish the setup.

Podman works the same with `podman compose` (uncomment `userns_mode: keep-id` for rootless
Podman). With rootless Docker, set `UID=0` and `GID=0`: root inside the container is your
own user on the host.

The container mounts `~/.claude`, Claude Desktop's folder (read-only) and your projects
folder at the same absolute paths as on the host, because sessions record their folder.
It shares the host's process namespace (`pid: host`) so it can see which sessions Claude
Desktop holds.

The image includes the Claude Code CLI bundled with the Agent SDK: build it for your own
use, and see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) before publishing it anywhere.

Keep in mind that **Claude's tools then run inside the container**: git, the shell, Python,
SSH keys and VPN routes are the container's, not your machine's. For the exact same
behaviour as Claude Desktop, run the app directly on the host.

## Configuration

Every key is documented in [config.ini.example](config.ini.example). The main ones:

| Section | Key | Default | Purpose |
|---|---|---|---|
| server | `host`, `port` | `127.0.0.1`, `5070` | Where the app listens |
| server | `allow_remote` | `0` | Required for a non-loopback `host` |
| server | `behind_proxy` | `0` | Trust one reverse proxy hop, secure cookies |
| claude | `allowed_roots` | home folder | Folders whose sessions are shown and usable |
| claude | `oauth_token_file` | | Token from `claude setup-token` |
| claude | `show_automated` | `0` | Also list Agent SDK sessions run by scripts and bots |
| agent | `read_only` | `0` | Mirror sessions without ever sending anything |
| agent | `allowed_permission_modes` | `default, acceptEdits, plan, auto` | Modes offered in the composer |
| files | `file_viewer`, `denylist` | `1` | File browser and the files it never shows |
| files | `file_manager` | `1` | Upload, download, create, rename, edit and delete in the file browser |
| files | `upload_max_mb`, `upload_retention_days` | `25`, `30` | Size limit of attachments and uploads; how long attachments are kept |
| terminal | `enabled` | `1` | A shell per session in the side pane |
| terminal | `shell`, `max_terminals` | login shell, `16` | Shell to run, and how many may run at once |

## Claude Desktop sessions: what works and what does not

**Claude Desktop does not need to be running.** The app reads the transcripts Claude Code
writes to `~/.claude` and runs its own `claude` CLI through the Agent SDK, signed in with
the CLI's own login or the token from `claude setup-token`. Desktop only matters for the
sessions it has open.

**Messages sent from Claude Desktop show up on the web live.** Desktop appends every turn
to the session's transcript, and the app streams the file to the browser as it grows.

**Messages sent from the web do not show up in Claude Desktop.** This is a limitation of
how Desktop works, not something the app can fix:

- Claude Desktop keeps a Claude Code process alive for each of its recent sessions, holding
  the conversation in memory. If the web wrote into the same session, Desktop would not see
  those turns, and its next message would carry on from its own last message: the web turns
  would end up on a dead branch of the history.
- So when a session is held by Claude Desktop (or by a `claude` running in a terminal), a
  reply from the web **continues it in a copy**: a new session with the full history, run
  by the app. Nothing is lost and neither side overwrites the other.
- Claude Desktop only lists the sessions it created itself, and its own import skips
  sessions run through the Agent SDK, so **the copy does not appear in Desktop**. On the
  web it is marked "Web copy", linked to its original, and the original links to its
  copies. In a terminal, `claude --resume <session id>` reopens it (the Info pane shows the
  exact command).
- Sessions that no process holds (old Desktop sessions whose process has ended, finished
  CLI sessions, sessions started here) are continued **in place**, without a copy.
- **Sessions started from the web do not appear in Claude Desktop either**, and Desktop's
  Troubleshooting > Import does not pick them up: it deliberately skips every session run
  through the Agent SDK (they are recorded with the `sdk-py` entrypoint), the same way it
  skips scripts and bots. The app does not disguise its sessions to get around that filter.
  Reopen them with `claude --resume <session id>`, or start the session in Claude Desktop
  if you want it there and follow it on the web.

To work on the **same** Claude Desktop session from both sides, use Anthropic's own
Remote Control (claude.ai/code or the Claude mobile app), which drives the Desktop session
itself. This app is the right tool for the other cases: following everything live,
working on sessions Desktop does not hold, and starting new ones from any browser.

**Other differences**

- The plan usage meter is updated by turns run from the web, not by turns run in Claude
  Desktop: Claude Code reports usage to the program that runs the turn. Use its refresh
  button to read the current figures (see [Signing in to Claude](#signing-in-to-claude)).
  The meter says when it was last updated.

- Tools that only exist inside Claude Desktop (its task list, panes, side sessions…) are not
  available to sessions run from here. Their past calls still render.
- Permission prompts of a turn run from the web are answered on the web; those of a turn
  run in Desktop are answered in Desktop.

## Development

```bash
npm install
npm run watch     # rebuild static/css/app.css on change
npm run vendor    # refresh the Socket.IO client, xterm.js and the Inter font from node_modules
```

The README screenshots come from a fictional demo workspace, never from real sessions:

```bash
python3 tools/make_demo.py /tmp/nccw-demo
python3 -c "from security import AuthStore; AuthStore('/tmp/nccw-demo/data').set_password('demo-password-123')"
HOME=/tmp/nccw-demo/home NCCW_CONFIG=/tmp/nccw-demo/config.ini .venv/bin/python app.py &
DEMO_PASSWORD=demo-password-123 node tools/screenshots.mjs http://127.0.0.1:5072 docs/screenshots
```

`tools/screenshots.mjs` drives headless Chrome (set `CHROME` if it is not `google-chrome`).

The UI is a set of NedaraJS widgets (`static/js/widgets/`) rendering the templates in
`static/html/templates.html`. Templates use escaped `{{vars}}`, trusted `{{{html}}}` built
in JS (or sanitised on the server) and loops, never `{{#if}}`: its `Function()` evaluation
is blocked by the Content-Security-Policy.

## License

[MIT](LICENSE) — a [Nedara Project](https://nedara.org) ([GitHub](https://github.com/Nedara-Project)),
not affiliated with Anthropic. Third-party components and their licences are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
