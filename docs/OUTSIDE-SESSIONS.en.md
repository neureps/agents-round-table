# Submitting requests and reading results from an outside session

Audience: a person outside the Roundtable app, or another AI session (for example Claude) on the same computer. This document describes the approach that **uses the app as the only channel**.

## Principles

- Both the request and the result **go through the Roundtable app.** Sessions do not relay requests or results to each other by message (so that it also works when the agent is not Claude: regardless of provider, the app directs the Coordinator, Worker and Reviewer agents inside a project).
- An outside session does not talk directly to the agents inside a project. Instructions to the Coordinator are also given only through the app's “Talk to the Coordinator” (people) or its API (sessions on the same computer).

## 1. Path through the web screen, used by people

1. **Sign in**: Running `node src/cli.js open` on the computer where the server is running prints a sign-in link (usable only once, within 5 minutes) and opens the browser. If you lose the link, get a new one with the same command. An external address, if you set one up, requires its own sign-in (username and password, or Cloudflare Access). On the external address the screen shows only reduced (redacted) information, and some things such as choosing folders and widening the policy are blocked (see [External access](EXTERNAL_ACCESS.en.md)).
2. **New request (new project)**: Start by entering the requirement on Home → on the start screen choose the Coordinator agent, work folder, read folders (“Read folders”), excluded paths and roles (Coordinator/Worker/Reviewer), then “Start” → when the Coordinator creates questions, answer them or choose “Use the recommendation” → approve the plan (list of remaining goals) → the goal starts.
3. **Request to an existing project**: In the chat window of the project screen, choose “Talk to the Coordinator” as the recipient and press “Send” with the original request text (both to ask or discuss and to change the flow).
4. **Quiet Mode**: When you turn it on from the project screen, the Coordinator decides on your behalf and records it (in the Decision Inbox and the “Quiet Mode record” you can see what was decided, by whom and how). Before turning it on, set the autonomy policy card, “What the Coordinator can do in Quiet Mode” (what the Coordinator may decide, what must be asked, read folders, excluded paths). The policy cannot be edited during Quiet Mode.
5. **Seeing results**: The goal cards on the project screen (status, result summary), activity, live chat (the Worker agent's replies), the summary card of the Quiet Mode record, and the files the agents wrote (work folder).

## 2. API and CLI path for another session on the same computer

### Connection and permissions

- The server address and admin token are in `connection.json` in the data folder (default location: macOS `~/Library/Application Support/AgentRoundtable`, Linux `~/.local/share/agent-roundtable` or under `XDG_DATA_HOME`, Windows `%LOCALAPPDATA%\AgentRoundtable`; `ROUNDTABLE_DATA_DIR` changes it; format `{ "url": "http://127.0.0.1:4317", "token": "…", "pid": … }`; file permission 0600). **Do not copy the token into output, logs or messages.** Read the file in code and use it only in the header.
- Add `Authorization: Bearer <token>` to every call. This token carries the management permission of this device (local + admin), so it can use not only project requests but every local feature such as the policy and shutdown (see the least-privilege item under "Current limitations" below). Bearer calls need no CSRF value.
- CLI: `node src/cli.js status` (full status JSON), `open` (sign-in link), `stop` (shut down; `--abort`), `doctor`. There is no dedicated CLI command for submitting a request → use the API.

### Submitting a request

| Task | Call |
| --- | --- |
| Talk to the Coordinator of an existing project | `POST /api/projects/<project id>/chat` `{ "requestId": "<UUID>", "text": "<original request text>", "targetRole": "coordinator" }` → `{ deliveryId, status, queued, targetRole, sessionId }`. Sending the same requestId again returns the same response. A resting Quiet Mode is woken by this message |
| Start a new project (setup) | `POST /api/projects/intake/start` `{ "requestId": "<UUID>", "requirement": "<original request text>" }` → project (in setup state, `setup`). Then answer the setup decision that chooses the Coordinator, work folder and roles with `POST /api/decisions/answer` (following the shape of the request the screen sends) |
| Turn Quiet Mode on or off | `POST /api/projects/<id>/quiet-mode` `{ "enabled": true }` |
| Read or edit the autonomy policy | `GET`/`PUT /api/projects/<id>/autonomy-policy` (`expectedRevision` required; cannot be edited during Quiet Mode. Read folders `readFolders`, excluded paths `readExclude`) |
| Answer a Decision Inbox item | `GET /api/decisions`, `POST /api/decisions/answer` |
| Handle the user's part of the Quiet Mode record | `GET /api/projects/<id>/quiet-decisions`, `POST …/quiet-decisions/<record id>/resolve` (confirm or reject a provisionally complete goal and so on) |

The setup answer sent through `POST /api/decisions/answer` after `intake/start`, and answering other Decision Inbox items from an outside session, have not been verified end to end.

### Getting status and results

| What you want to know | Call |
| --- | --- |
| A project's recent events (120 summaries in time order) | `GET /api/projects/<id>/activity` → `{ items:[{id,at,kind,text}], since }` |
| Chat and list of requests | `GET /api/projects/<id>/chat?role=all&limit=25` → `{ project, participants, activeRun, queuedCount, deliveries, bundles }` |
| Full status (projects, goals, requests, sessions) | `GET /api/state` (full; it grows with your data) or `GET /api/state/summary` (summary) |
| One goal's list of requests and replies | `GET /api/runs/<goal id>/deliveries` → `{ deliveries, next }`, `GET /api/deliveries/<delivery id>` → `{ delivery }` (`result` is the agent's reply text) |
| The Worker agent's live messages and tool use | `GET /api/deliveries/<delivery id>/stream?after=<number>` (tool execution details only on this device and in Access-authenticated sessions) |
| Change notifications | `GET /api/events` (server-sent events: only change signals arrive; read the content with the APIs above) |
| Quiet Mode decisions, blocks and skips | `GET /api/projects/<id>/quiet-decisions` (summary card `summary`, counts `counts`) |
| Result files | Files the agents wrote are in the project's work folder (`run.cwd` / the setup folder). On the same computer, read them as files. The records the app keeps are in `<data folder>/projects/<project id>/` (`deliveries/<delivery id>.md`, goal handoff `handoff-…md`, `decisions.md`) |

## 3. Current limitations

1. **No API reports the progress of one request in a single call.** To know where a request sent through chat (`requestId`/`deliveryId`) is along Coordinator reply → goal candidate → plan approval → goal run → completion, you have to scan `/api/state` or `activity` (sentence summaries).
2. **Deliverables are hard to find from outside.** No API lists which files a goal created (path, size, hash) (`…/artifacts/<name>` is only for the evidence of manual criteria). From another computer there is no general way to receive the files the agents wrote.
3. **There is only one admin token, so there is no least-privilege channel.** An outside session that reads it receives full management permission over this device. There is no narrow token (with expiry and revocation) limited to submitting requests and reading status and results.
4. **Completion and block notifications are inconvenient to receive.** `/api/events` gives only change signals and does not filter by project or request. `activity` has `since`, but it cannot be filtered by block or completion kind.
5. **The start settings of a new project (Coordinator, work folder, roles, read folders, excluded paths) are not documented as an API.** You have to follow the shape of the screen's requests, and no call starts with "requirement + settings" at once (quick goal start works in one call, but it is a different path from project setup).
6. **No CLI handles the autonomy policy or Quiet Mode.** Apart from commands such as `status`, `open`, `stop` and `doctor`, you call the API directly.
7. **There is no one-page summary of the results of one request.** The Quiet Mode summary card covers a period.
8. **The full status is large.** There is no lookup that returns only one project's goals and requests, so polling is expensive.
9. **The external address is meant for human sign-in.** A way for a non-interactive session to submit requests to the external address is not provided.
