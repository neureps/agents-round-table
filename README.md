<p align="center">
  <a href="docs/assets/round-table-banner-4k.jpg"><img src="docs/assets/round-table-banner.jpg" alt="Agents of the Round Table" width="100%"></a>
</p>

<h1 align="center">Agents of the Round Table</h1>

<p align="center">
  <strong>Keep coding agents from stalling, drifting, or faking "done" — supervised from outside the chat by local code.</strong><br>
  <sub>Works solo or by combining Claude Code &amp; OpenAI Codex · Zero npm dependencies · English &amp; Korean UI (<strong>원탁의 AI</strong>)</sub>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#what-is-agents-of-the-round-table">Overview</a> ·
  <a href="#when-agents-go-off-track">Why This?</a> ·
  <a href="#key-capabilities">Capabilities</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#how-to-use-it">How to Use It</a> ·
  <a href="#documentation">Docs</a>
</p>

---

## What is Agents of the Round Table?

> **"Code drives the workflow; agents make the judgments."**

Coding agents like **Claude Code** and **OpenAI Codex** are great inside a single turn, but leave them running on a longer task and familiar problems show up: they sit still waiting for a nudge, claim *"Done!"* while tests are still failing, spin on the same error, or wander into files and commands you never allowed.

**Agents of the Round Table** wraps your official local CLIs with an **external supervisor written in code**. Instead of letting an agent police itself inside its own chat loop, the program watches from the outside:

- **Nudges stalled runs** — sends bounded **Goal reminders** when an agent sits idle, and stops repeated zero-progress retries.
- **Refuses unproven "done" claims** — checks real test exit codes, output patterns, file SHA-256 hashes, or numeric targets before closing a goal.
- **Blocks drift and unsafe commands** — asks agents to run **one command at a time** so every command is checked against hard-stop guardrails and read-excluded paths.
- **Combines agents by role when you need more eyes** — start with **1 solo agent**, or pair **Claude Code** and **OpenAI Codex** as a read-only **Coordinator**, workspace-write **Worker**, and read-only **Reviewer** (used for stall diagnosis and overnight **Quiet Mode**).

---

## When Agents Go Off-Track

| Left Unsupervised | Managed from Outside by Roundtable |
| :--- | :--- |
| **Sits idle or forgets the goal** | Sends bounded **Goal reminders** on schedule so work keeps moving without manual babysitting. |
| **Self-reports "done" while tests fail** | Never trusts a text reply alone — requires configured verifiers (test exit codes, output checks, SHA-256 hashes, or sign-off). |
| **Spins on the same error or drifts off-spec** | Halts blind retries when progress stalls, brings in an independent **Reviewer** to diagnose why, and lets the **Coordinator** propose recovery options. |
| **Runs `git push`, unsafe deletes, or reads secrets** | Enforces one-command-at-a-time checks, blocks hard-stop actions per goal (with **Allow once and continue** where safe), and hides read-excluded paths. |
| **Freezes overnight on a minor question** | In **Quiet Mode**, the Coordinator decides routine questions, an independent Reviewer audits each decision (up to 2 rounds), and everything is saved to the **Quiet Mode record**. |

*Parallel worktree/Kanban tools mostly launch multiple tabs side by side, and shell `while true` loops keep running without brakes. Roundtable sits outside the chat to actively steer, verify, and gate your agents.*

---

## Key Capabilities

- **External nudges & proof-based completion** — Automatically reminds idle agents within configured limits, stops zero-progress loops for independent diagnosis, and only marks work complete when configured verifiers pass.
- **One-command-at-a-time guardrails & hard stops** — Disallows `$` expansions and `;` / `&&` / `|` chaining so every command can be checked. Irreversible deletes, `git push`/deploys, secrets, billing switches, out-of-folder writes, and your *must-ask* rules stop **only that goal**; **Allow once and continue** lets a single stopped action through without loosening your policy *(never offered for secrets or billing)*. Supports read-only reference folders and read-excluded paths (`readExclude`).
- **Solo start, cross-provider Round Table when needed** — Start with **1 solo agent** for nudges, verification, and hard stops, or combine **Claude Code** and **OpenAI Codex** across `Coordinator + Worker`, `Worker + Reviewer`, or `Coordinator + Worker + Reviewer`. Chat mid-run without interrupting work, and *(macOS)* jump into any idle CLI session via **Open in terminal**.
- **Quiet Mode for overnight runs** *(requires a separate Reviewer)* — Delegates routine decisions to the Coordinator with independent Reviewer audits (up to 2 rounds with concrete alternatives), takes a git checkpoint before each goal, closes manual-check-only goals as **provisionally complete**, skips after 3 identical failures, pauses automatically when finished or stalled, and logs every choice in the **Quiet Mode record**.
- **Local-first workspace, optional remote web access & bilingual UI** — Pure Node.js `24.19+` built-ins (**zero npm dependencies**, zero telemetry, zero model calls on UI refreshes). The server listens only on `127.0.0.1`, and if you put **Cloudflare Tunnel** (or a similar tunnel) in front of it, you can open the web UI from outside on a laptop or phone browser to monitor runs, chat, approve commands, and answer the Decision Inbox (protected by password sign-in or Cloudflare Access, with optional Web Push notifications; see [`docs/EXTERNAL_ACCESS.en.md`](docs/EXTERNAL_ACCESS.en.md)). Also includes **Studio** ↔ **IDE** layouts (Claude rate-limit capacity shown in IDE), **한 / EN** switching (keeps unsaved text, per-project agent language), Light/Dark themes, multi-device GPU timetable, and a local **Outside Session API** ([`docs/OUTSIDE-SESSIONS.en.md`](docs/OUTSIDE-SESSIONS.en.md)).

<p align="center">
  <img src="docs/images/dashboard.png" alt="Agents of the Round Table — IDE workspace view" width="100%">
</p>

---

## Quick Start

### Requirements
- **Node.js `24.19.0+`** on **macOS** (primary), **Linux**, or **Windows WSL2**
- **Agent CLI** *(install and sign in only to what you use)*:
  - **Claude Code** (`claude`) and/or **OpenAI Codex** (`codex` CLI or Codex desktop app)
  - **Google Antigravity** *(experimental, **off by default** — Google has suspended accounts used from third-party tools; `ROUNDTABLE_ENABLE_ANTIGRAVITY=1` enables it at your own risk, Worker seat only)*

> **Before you connect an account:** Roundtable runs each vendor's official CLI unchanged on your computer and never reads or extracts your login tokens. Check each vendor's terms for automated subscription runs, or use an API key.

### Install & Run (30 seconds, no `npm install`)

```sh
git clone https://github.com/neureps/agents-round-table.git
cd agents-round-table
./scripts/install.sh
npm run doctor   # check detected CLIs (zero model calls)
npm start        # opens http://127.0.0.1:4317/
```

Everyday commands: `npm start -- --no-open`, `node src/cli.js open` (fresh sign-in link), `node src/cli.js status`, `node src/cli.js stop`. For macOS background services (`roundtable-up.sh` / `roundtable-down.sh` / `roundtable-update.sh <commit-hash>`) and SQLite backups (`scripts/backup-db.mjs`), see [`docs/RUNNING.en.md`](docs/RUNNING.en.md).

---

## How to Use It

1. **Check your agents**: Open **Agents** to confirm that `claude` or `codex` is detected and signed in. Nothing to create here — the agent for each role is created automatically when you start your first project. *(1 agent is enough to start.)*
2. **Start work**:
   - **Structured Project**: Enter a prompt or attach a `.md` backlog on **Home** → pick your folder, optional reference/read-excluded paths, and team layout (`Solo`, `Coordinator + Worker`, `Worker + Reviewer`, or `Coordinator + Worker + Reviewer`) → answer the Coordinator's clarifying questions (usually a few) → approve the goal plan.
   - **Quick Goal**: Inside a project, write one sentence, pick the folder, completion check (*Check command*, *Your check*, or *Both*), and time cap (`30m`/`1h`/`3h`) → **Start**.
3. **Hands-on or Quiet Mode**: Chat mid-run and answer prompts in the **Decision Inbox**, or configure **What the Coordinator can do in Quiet Mode** and turn **Quiet Mode** on — then review every delegated choice in the **Quiet Mode record**.

```text
                ┌──────────── External Supervisor (Code) ─────────────┐
                │  • Goal reminders when idle                         │
                │  • One-command-at-a-time & hard-stop gate           │
                │  • Real test / SHA-256 verification                 │
                │  • Zero-progress stall brake                        │
                └──────┬───────────────────────────────▲──────────────┘
                       ▼                               │
          [Agent / Worker CLI] ──── outputs ───────────┴──▶ [Decision Inbox]─┐
                  ▲                                                          │
                  └── (Optional team / Quiet Mode: Coordinator + Reviewer) ──┘
```

---

## Configuration & Testing

Optional settings live in `~/.config/agent-roundtable/local.env` (see [`config/local.env.example`](config/local.env.example)):
`ROUNDTABLE_PORT` (`4317`, bound to `127.0.0.1`), `ROUNDTABLE_DATA_DIR` (OS user data folder), `ROUNDTABLE_TZ` (time zone for the overnight rule; default: this computer’s), `ROUNDTABLE_LANG` (`en` / `ko` for CLI output; web UI switches via **한 / EN**), `ROUNDTABLE_NO_OPEN`, `ROUNDTABLE_TERMINAL` (`iterm` supported on macOS), `ROUNDTABLE_PUSH_SUBJECT`, and `ROUNDTABLE_ENABLE_ANTIGRAVITY`.

```sh
npm run check   # syntax check across src/, public/, scripts/, test/
npm test        # full unit & integration suite (node:test)
```

---

## Documentation

- **[Installation & Operations (`docs/RUNNING.en.md`)](docs/RUNNING.en.md)** — Agent setup, background service helpers, updates, backups, troubleshooting
- **[Workspace & UX Guide (`docs/UX.en.md`)](docs/UX.en.md)** — Concepts, workflows, Decision Inbox, Studio & IDE views
- **[Outside Sessions & Local API (`docs/OUTSIDE-SESSIONS.en.md`)](docs/OUTSIDE-SESSIONS.en.md)** — Submitting requests and reading results from external sessions
- **[System Architecture (`docs/ARCHITECTURE.en.md`)](docs/ARCHITECTURE.en.md)** — State machine invariants, Quiet Mode contracts, recovery
- **[External Access (`docs/EXTERNAL_ACCESS.en.md`)](docs/EXTERNAL_ACCESS.en.md)** — Cloudflare Tunnel, password auth, Cloudflare Access & Web Push
- **[Shared Hardware (`docs/RESOURCES.en.md`)](docs/RESOURCES.en.md)** · **[Multi-Device Pairing (`docs/NETWORK.en.md`)](docs/NETWORK.en.md)** · **[Development (`docs/DEVELOPMENT.en.md`)](docs/DEVELOPMENT.en.md)**

---

## Security & License

- **Local-only by default**: Listens only on `127.0.0.1` with loopback checks, CSRF enforcement, and per-port session limits; even with external access on, Quiet Mode changes that widen permissions (allowed commands, work folder shell, write folders, removing read exclusions) need this computer's screen or a Cloudflare Access sign-in.
- **Safe restarts & non-intrusive GPU scheduling**: Interrupted requests are marked as uncertain (no blind duplicate retries, one-click recovery), and shared GPU reservations coordinate participating machines without killing external processes.
- **License**: MIT © 2026 neureps — see [`LICENSE`](LICENSE) · **Contact**: support@neureps.com
