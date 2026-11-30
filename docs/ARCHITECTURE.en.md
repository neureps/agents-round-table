# Architecture

Authoritative description of the current structure. macOS comes first, and Node.js 24.19+ is required. The structure described here is not by itself verification that every provider connection works in your environment.

The basic flow is **backlog and requirements → choosing an existing registration or explicitly creating a new one for the work folder and the Coordinator → plan confirmation → execution and verification → required approvals**. The [backlog template](templates/README.en.md) is a guide for optionally structuring existing material. Merely opening setup calls no model.

Terminology follows [the Terms section of Screens and user flows](UX.en.md#terms). For running and installing, see the [running guide](RUNNING.en.md). The contracts below are based on the current implementation, and designs that are not implemented are kept separately in §12. Type and protocol examples explain contracts; for actual commands, APIs, and constraints, follow the [running guide](RUNNING.en.md). The policy table is in §11.

Each feature contract is owned by its own document.

| Topic | Document |
| --- | --- |
| Shared hardware, timetable, honor-based booking, agent credentials, executor | [Shared hardware bookings](RESOURCES.en.md) |
| Joining devices, observation snapshots, project sharing scope | [Joining and observation](NETWORK.en.md) |
| Public address, password sign-in, blocked APIs | [External access](EXTERNAL_ACCESS.en.md) |
| Quiet Mode: delegated autonomous progress, autonomy policy, hard stops, the list of decisions made during Quiet Mode, continuing after restart, clearing pending approvals, handling Coordinator ask_user decisions, retrying temporary failures | [§3 of this document](#ai-dlc-setup-and-quiet-mode-state) |

## 1. Core principles

**An external program is responsible for repeatable work, and agents make only the judgments that carry meaning.**

External supervision is a premise of the product that takes precedence over every connection method. Roundtable durably stores the project goals, versioned completion criteria, work order, exact agent connections (bindings), verification records, review procedure, and execution budget, and external code leads assignment, status checks, resumption, and stopping. An agent's voluntary continued execution or model polling is not used as a substitute for the supervisor, and this responsibility is not handed to a Coordinator agent inside an app in order to gain visibility in that app.

- The Worker agent performs the assigned task and the Reviewer agent provides semantic assessment. Conditions that code can judge, such as command exit values, files, and numbers, are checked by the supervisor. It does not claim that code judges semantic validity. The allowed evaluators and evidence are fixed per condition, and something is treated as complete only after it passes the configured independent review, disagreement recording, and user decision procedures.
- No model is added as a central moderator. Agent discovery, queues, delivery, ordering of progress, reminders, and screen updates are handled by deterministic code, while validity of content, reviews, alternatives, and qualitative completion judgments are left to the connected agents. The API and the screen distinguish status queries that call no model from sends that wake a model.
- The basic flow is execution supervision that carries on the project's backlog and approved plan. The recommended pair setup is a read-only Coordinator plus a Worker, and solo/review/lead can also be selected. A goal currently has one Worker at a time. Independent review follows the selected policy, and the Coordinator and Reviewer are read-only. Agents are not asked to keep the loop going by waiting or polling. A facilitator for discussion between agents is not implemented (§12).
- Provider execution and observation implementations are owned by adapters. Some provider-specific branches and metadata dependencies remain in the Engine and web (§12). The facts of a connection and the actually verified scope are distinguished for official APIs, app-internal bridges, and manual connections (mailbox).

### Execution sources and auxiliary connections

The current provider registry selects a route in this order: Codex managed app-server, existing Codex desktop, Claude app connection, managed CLI. The separate process of the managed app-server and the bridge to an existing app are not assumed to be the same execution source.

The managed CLI and the Roundtable screen are the paths currently provided. Roundtable does not bypass an existing app's refusal to receive, or its account or host approvals, and merely having read an MCP tool list or a final rollout does not prove real-time automatic reception.

### State, stop, and recovery invariants

- State is distinguished per entity. A session has states such as prepared/idle/working/unknown/approval_required/disconnected/terminal; a delivery has states such as queued/claimed/running/uncertain; a goal has states such as ready/waiting_result/blocked/paused/awaiting_user. Session unknown, delivery uncertain, and goal blocked are not merged into one enum. A connection heartbeat is not evidence of work reception, goal progress, or model idleness.
- Each delivery is bound to the native ID, registration generation, run version, delivery ID, attempt, and current registration generation. External code sends after a durable claim and prevents duplicates and races. Whether a provider supports idempotency is also verified separately. Connection expiry alone is not taken to mean that external work did not run.
- If communication is lost after delivery, it is held as an uncertain delivery. Restart and reconnection read state and replies first and do not automatically send again. A new execution is allowed only after the result of the previous delivery has been confirmed or it has gone through explicit reconciliation.
- The user stop latch is stored durably, and generations and versions prevent races. Hooks, the scheduler, and restart recovery cannot release it; only an explicit resume by the user does. Stopping while waiting is distinguished from stopping runtime work, and whether an actual provider interrupt was confirmed is recorded. **A turn being interrupted/idle is also separate from the termination of commands and child processes that have already started.** If process termination could not be confirmed, that fact is recorded and the user stop latch blocks follow-up work. Without evidence that the original work ended, native idle alone does not permit safe reassignment, budget reset, or a new execution.
- External code checks count, time, no-progress, and message limits, and reconnecting does not reset budgets. If a provider does not supply usage, the product does not claim that an exact token limit is guaranteed.

## 2. Module map and source locations

It consists of one local server per user account, JavaScript ESM, SQLite built into Node, and a browser screen. There is no build step and no external npm runtime dependency.

```mermaid
flowchart TB
    APP["public/app.js · composition root"] --> CORE["core.js · screen lifecycle"]
    CORE --> REFRESH["controllers/refresh · ticket + auth"]
    APP --> MANUAL["controllers/manual · injected approval flow"]
    REFRESH --> WEB["web/server · routes · authentication"]
    MANUAL --> WEB
    WEB --> DTO["state-summary · delivery-queries"]
    WEB --> ENGINE["Engine facade + feature mixins"]
    ENGINE --> ALLOC["IntakeAllocation · explicit ports"]
    ALLOC --> PORTS["store · claims · preparation · usage · discovery · dispatch"]
    ENGINE --> PROVIDERS["agents/providers · connection facts/execution"]
    ENGINE --> HW["hardware · booking · executor"]
    ENGINE --> STORE["Store · SQLite · transaction"]
    STORE -. "recover handler" .-> POLICY["agents/goals restart pure policies"]
    STORE --> CHANGE["change: same transaction"]
    CHANGE --> JOURNAL["journal_history · journal"]
    STORE --> COMMIT["event/callback batch after commit"]
    COMMIT --> RECORDS["records · file copy queue"]
    WEB --> DEVICES["devices · joining · observation"]
    DEVICES --> HW
```

| Responsibility | Source |
| --- | --- |
| SQLite, transaction, post-commit notification, recovery compatibility facade | `src/core/store.js`. `store.recover()` calls the handler that `goals/startup.js` registers, which imports `agents/restart-policy.js` and `goals/restart-policy.js`. Journal recording rules are owned by the subscriber |
| Goal engine (assembly and shutdown) | `src/engine.js`. Feature modules are attached to `Engine.prototype` by `src/goals/mixin.js` |
| Goal creation and changes, tick and reminders, sending and closing out, evaluation and decisions, recovery, project pause, request bodies | `src/goals/goals.js`, `scheduler.js`, `dispatch.js`, `evaluate.js`, `recovery.js`, `project-pause.js`, `prompts.js` (state sets are in `states.js`) |
| Setup Coordinator candidates, claim, atomic allocation, legacy joining | `src/goals/intake-allocation.js`, `intake-lead.js` (Engine facade), `intake.js` (rounds) |
| AI-DLC analysis of an existing folder, minimal questions, spec and Unit candidates | `src/goals/intake.js`, `intake-plan.js`, `spec-goal.js`; regression baseline `test/intake-aidlc.test.js` |
| Quiet Mode | `quiet-v2.js` (preconditions for turning on, limit exemptions; state is written in one place, `quiet/state.js`), `quiet/send-gate.js` (check just before sending), `autonomy-policy.js`, `quiet-decisions.js` (records and summary card), `quiet-loop.js`→`quiet/delegate/` (delegated decisions: queue selection and locking, machine steps, send, apply, prompts, protocol), `quiet-guard.js`→`quiet/` (tick, recovery/{uncertain,resume,heal}, guards/limits, rest, format-gate, remaining-work, checkpoint), `quiet/run-policy.js` (the Quiet Mode hook points called by normal paths), `quiet/labels.js` (record sentences), `quiet/constants.js` (time and count constants), `quiet/tool-decision.js` and `quiet/readonly-ask.js`, `quiet-policy.js` and `hard-stop.js` (tool policy application and hard stop judgment), `quiet-classify.js` and `quiet-session-kind.js`, `quiet-notifications.js`, `quiet-approval-queue.js`, `autopilot.js`, `dispatch.js` |
| Protection by registration usage purpose and booking uncertainty | `src/agents/session-usage.js`, `src/goals/states.js`, `src/hardware/reservation-query.js` |
| Browser summary DTO and authenticated detail queries | `src/web/state-summary.js`, `src/core/delivery-queries.js`, `src/web/routes/state.js` |
| File, command, and numeric verification | `src/goals/verifiers.js` |
| Agent creation, connection, editing, manual connections | `src/agents/sessions.js`, `mailbox.js` |
| Provider-specific connections (Codex app server and desktop, Claude app and PTY host, direct CLI execution). `CliAdapters` delegates provider-specific connection calls to the registry and handles readiness diagnostics and session format composition | `src/agents/providers/index.js` (registry), `codex-managed.js`, `codex-desktop.js`, `claude-app.js`, `claude-host.js`, `cli.js` |
| Provider CLI, authentication, cancelling owned children | `src/agents/adapters.js`, `auth.js`, `process.js` |
| Shared hardware, timetable, booking server (the scheduler accepts booking-method plugins) | `src/hardware/*` (`resources.js` is the scheduler) |
| Honor-based booking: lifecycle and askId, guidance, notification, and confirmation queries, planning and acceptance, timetable display | `src/hardware/honor/lifecycle.js`, `confirmation.js`, `plan.js`, `view.js` |
| Device joining, observation exchange, device list | `src/devices/join.js`, `join-crypto.js`, `observation.js`, `registry.js` |
| Owner-only files, private TLS, data folder file names | `src/core/private-files.js`, `tls.js`, `paths.js` |
| Secret masking and diagnostic messages | `src/core/diagnostics.js` |
| Loopback authenticated API, SSE, static screens, Host and Origin, public blocking, sign-in | `src/web/server.js`, `external-access.js` |
| Handling per API path (state, system, agents, journal, goals, joining, timetable, external access, network) | `src/web/routes/*.js` |
| Project journal: history recording rules, file export (asynchronous, batched, secret masking) | `src/journal/journal.js`, `exporter.js` |
| Screen assembly, state, transitions, pure rendering | `public/app.js`, `core.js`, `ui.js`, `views/*`, `shared/*`; `controllers/refresh.js` and `manual.js` have no imports and work through injection |
| Start, reuse, diagnostics, helper | `src/cli.js` |

The responsibility boundaries of the logical modules are as follows (source locations are in the table above).

| Logical module | Responsibility it owns |
| --- | --- |
| Settings and projects | Interface selection, folder validation, creation requests, confirming the actual cwd |
| Agent list (registry) | Agent entities, registration generations, capabilities, liveness information, display aliases |
| Adapter management | Adapter launch, connection, version negotiation, exit detection |
| Delivery | Storage, per-recipient queues, attempt records, isolating uncertain results |
| Supervisor | Single-Worker work → verification → follow-up request, optional review, repeat limits and stopping |
| Goals and progress | Goal versions, completion criteria, evidence and progress calculation |
| Scheduler and reminders | External timer, idle determination, coalescing and cancelling reminders |
| Context | Keeping repeated instructions outside, composing relevant changes per recipient |
| Screen and API | Settings, observation, and user control. Does not make judgments for agents |

Storage keeps versioned JSON records in separate SQLite tables and maintains atomic enqueue/claim, verification records, and recovery. Tables: sessions, runs, deliveries, invites, meta, peers, events, projects, journal, journal_history. `events` is the history of normalized events and verification records. The schema version is checked with `PRAGMA user_version`, and startup is refused for an unsupported version. Browser delivery summaries are read with JSON projection SQL. The stored schema is not duplicated into separate query tables.

### State and policy owners

| State or data | Owner | Boundary |
| --- | --- | --- |
| Project, intake, plan, continuation | goals/intake, intake-plan, continuation, autopilot | The DB is authoritative; a completion claim in material is not a current verification pass |
| Run version, criteria, evidence, pause time | goals/goals, evaluate, project-pause, decisions | Raising a limit is extend, distinct from a direct resume |
| Session connection, instance, connection test | agents/sessions, restart-policy | The native ID is separate from the registration ID/generation |
| Delivery attempts, results, uncertainty | goals/dispatch, recovery, agents/providers | Unconfirmed results are not automatically resent |
| References for deletion and setup reassignment | agents/session-usage, goals/states | Work, project role, claim, and booking uncertainty are checked together |
| Booking and execution evidence | hardware, reservation-query | A failed query is unknown; normally unconfigured is none |
| Record copies | goals/records | Queued after commit; the DB is authoritative |
| Browser snapshot, selection, authentication generation | public/ui, controllers/refresh | One writer applies a new snapshot; detail bodies have a separate cache |
| Manual approval target | controllers/manual | Authentication, view, run/version, and lastDeliveryId must match and the detail read must succeed |

The `terminal` set is a compatibility export. Choose the pure policy that fits the purpose.

| Goal state | executionEnded | referencesReleased | editingReleased / quickAssignmentReleased |
| --- | --- | --- | --- |
| completed / cancelled | true | true | true |
| limit_reached | true | false | true |
| paused / blocked / awaiting_user / in-progress states | false | false | false |

`limit_reached` means execution has ended but can be continued with extend, so references for registration deletion and setup reassignment are retained. Editing and quick start keep their existing behavior. The terminal does not borrow this table; it checks platform, connection, session, and delivery states. Different purposes are not unified into a single terminal judgment.

## 3. Work areas and agent identity

```text
Server start → attach requirements/backlog on Home → setup (0 model calls)
 → choose an existing folder and Coordinator or confirm new creation → setup questions and spec → confirm plan candidates, constraints, delegation scope
 → goal execution, verification, Coordinator judgment → required approval or next approved goal → backlog export
```

- A project has a display name, and a goal has a work folder (the actual cwd) and the project it belongs to. The cwd of an existing agent is an observed value that settings do not change. A new CLI agent starts with an executable + argument array + cwd, without a shell string. A new app agent is created only when the adapter's creation capability has been confirmed. An app that accepts only a project ID is given one after mapping the selected local path to an app project (for Codex, see §9). If automatic creation is impossible, the folder to choose in the app is shown, and Roundtable waits for registration of the agent the user created. If the app creates its own worktree, both the original project and the actual work path are recorded.
- The server checks that the folder exists, is accessible, and what its real path is. A folder picker for browser uploads is not treated as cwd selection; a local folder browsing API and absolute path input are provided. The folder browsing API is called only from an authenticated local screen and does not return file contents (on the public address `/api/folders` is also refused. [External access](EXTERNAL_ACCESS.en.md)). Selecting a project records the permitted work scope of that folder but does not widen an existing app's sandbox, and file browsing for multiple users is out of scope. Roundtable does not silently start in the home or a temporary folder when no folder is specified, and the server does not change an existing checkout or check out branches because of a discussion or a connection. Concurrent reviews may use the same folder, and concurrent editing can opt into separate worktrees.
- An agent's internal connection information (`SessionBinding`) has an immutable Roundtable-internal ID, `provider`, `interface` (app/cli), execution environment ID (machine + OS execution environment installation ID; WSL is separate), native ID (a verified value only when observable, otherwise unverified), registration generation (`instance` in the implementation), project and observed cwd, display name and role, capabilities, evidence, last checked time, and runtime state. The display name is for display only and is not a routing key.
- Discovery has three layers. ① Managed agents: the ID and cwd are obtained directly from a runtime that Roundtable created. ② Official and app-internal discovery: candidates are obtained with permitted listing features and the receiving path is verified. ③ Self-registration: a helper started in the target registers with a one-time code. A one-time registration code has a short expiry (5 minutes in the implementation) and single use, and is checked against the registration generation (the design contract also has a nonce and a helper handshake, but the current implementation checks code, generation, and cwd). The screen shows the actual agent ID and path before connecting to the selected counterpart. Self-reported fields are distinguished from verified provider IDs, and Roundtable does not scan other processes' environments or authentication DBs to gather credentials.
- A stored list, a live process, a connected receiver, and state the model has read are all different things. State that an adapter does not provide is unknown and is not filled in by periodically asking the model. A restart replaces the generation, and a new connection with the same native ID also re-verifies ownership of the old address. Undelivered messages headed to a previous generation are held and handled by a rebinding policy. Deliveries that are already uncertain are not sent again merely because of a new registration.

### Choosing how to work on screen

A global normal/collaboration mode is not used. For a detailed goal, you choose per goal between Solo and Split into roles. Quick start defaults to Solo and applies the role choice identically to the preview and the actual request. A project team confirmed during setup keeps the server's `useProjectRoles` path. The separate path that creates the first goal from the spec is also kept. The Devices screen chooses its default view from the current host or linked role, and manual joining and observation of the host device are provided in advanced settings.

### AI-DLC setup and Quiet Mode state

The existing AI-DLC setup analyzes the selected folder and codebase, records the source of material, and then minimizes the necessary questions so that known answers and attachments are not repeated. The confirmed spec is split into Unit candidates and metadata, and only an allowed `verifyCommand` is kept. Instructions that come from attachments are not treated as current approval, and automatic starting and widening of access are restricted. `test/intake-aidlc.test.js` is the regression test for this path.

Turning Quiet Mode on delegates decisions to the Coordinator. Every decision the Coordinator makes on the user's behalf is applied after a Reviewer check (an objection requires an alternative, at most 2 times), and the single autonomy policy (`autonomyPolicy`) received during project setup is the basis of authority. When a hard stop that only a person decides occurs (irreversible destruction, sending outside, secrets, switching to paid billing, user-designated items), only that goal is stopped; everything else is decided by the Coordinator and the Reviewer and left in the list of decisions made during Quiet Mode (to resume / assumptions to check / notes). It has no end time and ends when the user turns it off, and it continues after restarts. Roundtable does not push, and writing inside the work folder is allowed in advance.

- **Policy and state:** A per-project autonomy policy (`autonomyPolicy`: what the Coordinator may decide, what must be asked, writing outside the work folder, safe/test command lists, version history, `autonomy-policy.js`) and the state `quietMode = {enabled, policyRevision, startedAt, endedAt, state: running|idle|stopped_by_user, idleReason, generation}`. Preconditions for turning it on (`quiet-v2.js` `quietMissing`): setup confirmed, policy saved, work folder, and distinct Coordinator/Worker/Reviewer (Coordinator and Reviewer read-only, app-connected sessions not allowed, a session that does not exist yet is satisfied if there is a role setting). The check just before sending has only three items: generation match, the user stop latch, and the goal not being stopped_hard/skipped. While it is on, per-goal time, message, and repeat limits and the Auto-run default budget are waived. Only notifications and badges are turned off; Decision Inbox items remain visible. It persists across restarts, and data in the old (v1) shape is read as off.
- **Decision records:** Decisions made during Quiet Mode remain as `quiet-decision:<id>` records (10 kinds: assumption, scope interpretation, review incorporation, disagreement, retry, recovery, skip, hard stop, access refusal, rest; followUp none/confirm/resume), and at the moment it is turned off a summary card (`quiet-summary:<project>:<generation>`) is created without a model call. The “Quiet Mode record” screen and its action APIs (Resume, Correct, Differently) act only after Quiet Mode has been turned off.
- **Delegated decision loop (`quiet/delegate/`):** Plan confirmation, setup questions, result checks, remaining-work checks, recovery questions, and decisions that the Coordinator ended with ask_user (proceeding with a revision instruction) are handled one per project: Coordinator proposal → Reviewer check (at most 2 times; an objection requires an alternative) → final choice (disagreement recorded), and applied with the same internal function as a user's answer. The step is stored, so after busy or an exception it continues from that step. Items that widen access are not approved. A hard stop flag is not applied, and the goal is stopped.
- **Recovery and protective conditions (guards under `quiet/`):** An uncertain delivery is resolved by collecting the reply from the conversation record, resending with a new ID, or continuing from the current state (no resend with the same ID); connection failures go through backoff → reconnect → replacement with a new session (limit of 3 per hour); the same failure 3 times leads to skip; no remaining work or consecutive lack of progress leads to idle (one narrative summary); a user message, a new goal, or the start of a booked slot wakes it; and a start checkpoint is made only for goals started from setup.
- **Hard stop application (`hard-stop.js`, `quiet-policy.js`):** The deterministic judge `hardStopCheck` (destroy, export, secret, billing) and the tool request judgment order (① hard stop ② inside the folder ③ safe/test lists and existing allowances ④ refuse) are applied to the Claude approval tool and Codex escalation requests, and sessions without an approval channel are blocked by after-the-fact detection on the stream. After-the-fact detection cannot undo a command that has already run.

### Managed work folders for public setup

A dedicated root that the owner approved in local settings is disabled by default, and public requests do not receive paths. `src/goals/managed-folder.js` records the booking, ownership evidence, state, and actual path identity in the setup project's `intake.managedFolder`, and keeps the history of used roots in `meta`. The public recent folder list and token resolution exclude anything under current and past managed roots from general selection. Only that project's ready folder is selected through project-level verification, and `intake.folder` is fixed at the final Coordinator connection. Interruptions or conflicts without ownership evidence, and identity replacement, are not automatically adopted. Public serialization excludes the managed fields and root history. The exception to the Codex CLI Git repository check uses the official `--skip-git-repo-check` only for calls in which the server has verified the delivery's project and goal assignment, the managed folder identity, ownership evidence, and actual cwd. It is verified again after authentication and just before execution, and automatic connection checks are allowed only through an assigned goal. Ordinary folders and standalone connection checks follow the existing rules. For detailed operating procedures, follow [External access](EXTERNAL_ACCESS.en.md).

### Setup Coordinator allocation and ports

`IntakeAllocation` is created in the Engine composition. The Engine's `intakeLeadOptions`, `finishIntakeSetupLocked`, `bindIntakeLead`, and `releaseIntakeLead` are a compatibility facade. The whole Engine is not passed to the service.

| Port | Responsibility provided |
| --- | --- |
| store / claims | Record lookup and transaction / setup claim Map within the same process |
| now / isDraining | Injected time / whether shutdown is being waited for |
| sessionPreparation | Latest workFolder check, preparing unregistered sessions |
| usage | Judging registration usage blockers (role, ownership, delivery, booking, concurrent work) |
| detection / folders | Discovery of installed, signed-in, usable providers / resolving local folders and public identification tokens |
| dispatch | Access proposals, Auto-run defaults, starting the first round, recording failures, looking up running jobs |

An explicit existing choice receives the exact ID, instance, revision, selectionKey, and change confirmation. An unused actor/custom is changed into a read-only coordinator while preserving the ID, name, cwd, and native ID. The user instructions of a registration that is already a coordinator are also preserved. An explicit new choice creates one even if an identical idle registration exists. App/mailbox candidates show the reason in the candidate list and are not allocated as setup Coordinator.

The claim protects against registration deletion, editing, reconnection, and another setup selection during external awaits. After the await, the latest candidate and connection information are checked again, and the registration + project are saved in the same DB transaction. It is released when the first question job ends or fails before starting. A retry after a lost response with the same setup fingerprint does not add a registration or a first question.

Only the legacy `startIntake` provider/model API keeps reusing an existing idle Coordinator, and it uses the same claim/atomic connection path. A project being prepared is a draft in memory, and queries return clones. A binding rollback does not contaminate the caller draft or the DB. If a legacy requestId exists, identical input is merged and different input gets 409. Separate starts without a requestId are not merged into the same project on content alone.

## 4. Adapter contract

Installation, version, discovery scope, and connection state are checked through probe/discover/diagnose and connection records. This readiness check calls no model, and an actual round-trip response test is separate. The current static support contract is connectionCapabilities below and the actual provider methods.

`CliAdapters` currently provides the `probe`, `appConnections`, `createApp`, `recoverCreatedSession`, `inspectExisting`, `updateSession`, `deliver`, `recoverReply`, `discover`, `diagnose`, `session`, and `close` paths. A provider object's `matches` determines the route, and `probe/create/recoverCreation/inspect/deliver/recoverReply/update/close` are implemented only where supported. Do not assume that general observe/detach/message broker interfaces are implemented. The manual connection (mailbox) helper uses a separate credential and is not an automatic model receiving path.

`connectionCapabilities(session)` returns `route`, `automaticDelivery`, `modelControl`, `inspect`, `update`, `replyRecovery`, `intakeCoordinator`, and `terminal`. These are **facts of static connection support**, not results of installation, sign-in, or live response verification. State, role, folder, in-use references, and platform judgments are owned by each feature.

| Connection | Automatic delivery | Model change | inspect / update / reply recovery | Setup Coordinator / terminal |
| --- | --- | --- | --- | --- |
| Managed Codex and Claude CLI | Yes | Yes | None / none / none | Yes / yes on Mac |
| Managed Antigravity CLI (`agy`, experimental, off by default) | Yes | Yes | None / none / none | None / none |
| Managed Gemini CLI route (existing registrations only) | Yes | Yes | None / none / none | Static path exists / none |
| Codex app-server | Yes | Set in the app | Yes / yes / yes | None / none |
| Codex desktop | Yes | Set in the app | Yes / yes / yes | None / none |
| Claude app | Yes | Set in the app | Yes / none / yes | None / none |
| mailbox, unsupported apps | No | No | None / none / none | None / none |

Gemini CLI is no longer offered: new connections cannot be created and the CLI is not probed. The code path remains so that existing registrations and old backups can still be read, which is not a judgment that it is currently usable. Antigravity is the experimental provider. It is off unless `ROUNDTABLE_ENABLE_ANTIGRAVITY=1` is set and takes only the Worker role with subscription sign-in, because read-only execution cannot be enforced for it. The Coordinator and the Reviewer are read-only; only the Worker edits files. Check discovery and authentication usable status separately. Worker credentials and the Coordinator role are not approved on capability alone. App and mailbox connections cannot be assigned as setup Coordinator.

### Remote control

Native Remote Control is a provider feature, and Roundtable only tracks the `remote` capability and state. Where supported, it can enable it or give guidance, but it does not approve account or organization policies or the initial confirmation on anyone's behalf. Roundtable's local web screen is separate from a provider's mobile Remote Control. Roundtable does not itself implement remotely controlling agents on another machine or sending them work (§12). Read-only observation of multiple environments is owned by [Joining and observation](NETWORK.en.md). This is not replaced by exposing the loopback binding of the management screen and API to the outside. Opening the dashboard from outside goes through a tunnel the user configured, and the server continues to listen only on `127.0.0.1` ([External access](EXTERNAL_ACCESS.en.md)).

Model selection provides both a per-provider list and direct ID input with format validation. Claude, Codex and Antigravity have model lists and per-role defaults in `src/agents/models.js` (Antigravity model IDs include the effort level, so it has no separate effort value). Fetching the list does not by itself guarantee that an actual model request will succeed, and connections in which the external app decides the model follow the app's settings. A delivery keeps a snapshot of the model and reasoning effort requested at the time, and the actual model confirmed in the response of the same call is kept separately. A model without response evidence, and past deliveries, are shown as unconfirmed.

The model field is one component across the whole screen (`public/views/model-field.js`; the markup pieces are in `render-model-field.js`): role=combobox + a popup listbox shows the provider's full list without filtering it by the current value, and text is accepted only when “Type a name…” at the bottom is chosen. The value (exact ID) is kept in a hidden input, and the screen shows only a human-readable name (`public/shared/model-names.js`: Opus 5.5, GPT 6 Astra; an alias is Opus (latest)). The Claude list is the latest ID per family read from the installed CLI (`claude-models.js`, cache keyed on version, size, and mtime; a fixed list on failure). The default Reviewer provider is the same provider as the Coordinator when it can be used (otherwise a recently used provider, then the preferred one); an independent review by another provider happens when the user picks that provider.

Attachments: there are only two kinds, file upload and a file path on this device (link attachments cannot be added; ones already saved can only be read and removed). A path expands `~/` and blocks only secret names and sensitive folders (`src/core/sensitive-paths.js`: .ssh, .aws, .gnupg, .config/gh, keychains, and so on; case-insensitive on macOS after realpath), allows hidden folders in general, and accepts code and text extensions (.mjs .js .ts .py .sh .toml .ini .xml .html .css and others; UTF-8; 1MB per file). The moment an item is added to the pending list, the server is asked for a “check only” (POST /api/attachments/check-path, which does not read the content and applies only stat, extension, size, and blocking rules, only on this device) so that the reason for failure is shown immediately, and if it passes, the actual size is shown. The original path, mtime, and SHA of a path attachment exist only in server-only meta (`attach-path:<project>:<n>`), and if the original changes, “The source changed · Attach again” is shown (the button appears only in stages where attachments can be changed). The attachment checkbox (“The content of these files is sent to the model”) is kept per scope.

Setup: saving an answer only saves it, and a round goes out only when “Send to the Coordinator” is pressed (Auto-run also waits if there is a draft the user has answered). A field without quoted evidence is shown as a Coordinator proposal (`sources[field].kind='proposal'`, with evidence or “no evidence”) and each field offers Correct/Edit, and “Confirm spec” records the remaining proposals as accepted in bulk. A truly necessary question is not discarded because the same field was filled with a quotation, and a reply with 0 questions that is not complete does not go to spec review; after a format re-request it ends in “The Coordinator’s reply was not in the expected format.” If a file outside the work folder cannot be read, the server shows “Paste the document text”, “Send a summary”, and “Copy into the work folder” as fixed choices; if copied, it is copied into `.roundtable/attachments/` (excluded from git; the original path and SHA are kept only on the server) and then applied with “Refresh (write questions again)”. The agent display name is “project name · role · model name”, computed on screen (`public/shared/agent-names.js`), and a name the user chose (`nameSource: 'user'`) is not changed.

The Codex CLI selection list reads `model/list` page by page from the same work folder and authentication method as actual sending. Entering the project creation screen and an explicit refresh perform a new query, and if the folder is not yet decided, the result is marked as provisional. A list query is not a model run. A failed query is distinguished from an existing selection that is not in the list, and there is no automatic substitution. With subscription sign-in, an account change cannot be identified from the environment alone, so the list is not reused. When saving the user's selection before sending, the list for that context and the per-model reasoning effort values are checked. Only a structured model refusal from the provider is reported separately; on a timeout or partial execution, the result stays uncertain.

## 5. Delivery and retries

The authoritative record of a delivery is the JSON record in `deliveries`. The main connection information is `id`, `runId`, `version`, `sessionId`, registration `instance`, `kind`, `body/sentBody/result`, `status`, `createdAt/finishedAt`, `attempts`, and `inReplyTo`. The sender for a helper is determined from the credential and binding and is not changed by a sender claim in the body. SQLite is owned by the local server process, and no network-shared DB is used.

```text
queued → claimed (managed send) or running (mailbox) → succeeded | failed | refused | uncertain | not_sent
queued → waiting_for_binding | cancelled
restart claimed/running → uncertain (auxiliary setup and handoff requests become abandoned)
restart queued → waiting_for_binding
```

Reception and transport acceptance are evidence observed by an adapter, and not every provider is assumed to provide them as a common state. Exactly-once side effects are not guaranteed. The request retry contract is owned by each entry point (creation request ID, setup fingerprint, legacy requestId, and so on), and no general deduplication API for arbitrary messages is promised.

- The claim is persisted before an attempt, and if a worker dies after the claim, success is not guessed.
- Delivery ID deduplication on the receiving side is not assumed for every connection. Checking an existing result and making a new model request are separate.
- A failure to send is recorded as `not_sent` with a reason, and there is no general backoff automatic resender. The separate path that, after confirming nothing was sent while waiting for shared hardware, puts the same delivery back to queued is distinct from user resume, retry, and query-only recovery. If the result is not confirmed after sending, it is left `uncertain` and not automatically resent.
- Transport acceptance is not shown as model reception. A reply is a separate relationship. Exactly-once side effects (such as file edits) are not guaranteed. No model is called to confirm reception, and if the runtime does not confirm it, it remains unconfirmable.
- Sending is serialized per agent through checks for in-progress, pending, and uncertain deliveries and a running Map. A new model request is not sent on top of existing work. No general busy_input/steer API is provided.
- A running job has `{runId, sessionId, deliveryId, kind}`, and cancellation targets only **the job owned by that goal**, not a session name (`abortOwned`, `abortRun`: shared by stop and time limit). For a shared agent such as a Reviewer, another goal's job is not touched, and a team goal cancels the job of the Worker session that the work actually went to. An automatic connection test attributed to a goal has the same ownership and takes part in project and goal pause: the response to a request already started is received and the next request is not sent (checkpoint), and on resume only the remaining steps continue with the same native ID. A session test the user pressed directly has no owning goal.
- An honor-based booking cannot be ended with an ordinary `finish` (the only exception is `failed` cleanup before use starts; the rules are in [RESOURCES](RESOURCES.en.md)). Because the notification to a linked device includes `confirm_asked` and `confirmed`, the ability of an agent credential to query and confirm by itself is an intended limit of honor-based booking.
- A reply is collected through an explicit reply tool or as the result of an execution turn owned by the adapter, is linked to the starting delivery, and is not mixed with the output of other goals. The full conversation content of an existing app is not automatically spread around.

## 6. Goals and verification

A goal has the user's original text, scope, completion criteria, and version, and each criterion has a verification method and evidence (command and test results, file and commit references, user confirmation, agent self-report). Criterion states are `pending | awaiting_review | passed | failed | blocked`. Evidence has a source, observation time, artifact reference, verifier, and goal version. The designed goal-level states are `draft | active | paused | blocked | completed | cancelled`; in the current implementation the run states below make this concrete. Machine verification with explicit judgment rules is aggregated by the server, and for qualitative judgments a verdict with evidence is received and whether it is self-reported is shown. External verifier execution is limited to the allowed project and command scope, and reading a goal does not cause arbitrary shell commands to be run. A plain-text "I'm done" does not change a criterion to `passed`, and forced completion by the user records a separate override reason. The screen shows the number passed / total and the individual evidence, uses weights only when specified in advance, and does not hide unconfirmed or blocked items from the denominator. When the criteria change, a new goal version is made to distinguish it from past measurements, and token, time, and round-trip counts are only operational indicators, not converted into an achievement rate.

### Per-goal execution loop

A Run has a goal version, one Worker agent binding, optional review, allowed scope, judgment policy, and round, time, and message limits. It does not start as an infinite loop without a goal.

```text
paused (before start) → ready → waiting_result → evaluating
  evaluating → completed | awaiting_user | monitoring
  evaluating → waiting_review → evaluating
  evaluating → ready (compose unmet criteria and the next task)
  any active → paused | blocked | limit_reached | cancelled
  any active → pausing → paused | completed | limit_reached   (project pause)
  paused (project) → ready | evaluating | awaiting_user | monitoring   (project resume)
  limit_reached → paused → ready | evaluating   (the user's "Raise the limit and continue"; see "Reaching a limit and raising it" below)
```

#### Reaching a limit and raising it

`limit_reached` is an end state (`terminal`), but this one path is an exception. Only "Raise the limit and continue" in the Decision Inbox (`POST /api/runs/:id/extend`) reverses this state.

- **Time.** From the moment a limit is reached, that goal's time stops flowing. The 9 places that change the state to `limit_reached` directly open an excluded interval (`pausedAt`) at the moment of reaching it with `limitPause(run, now)` (no estimate such as the last delivery time is used; it is accurate even when the limit is reached in the middle of long work or while monitoring). Even if the user looks at the Decision Inbox late, that time is not deducted from the raised limit. Only a `limit_reached` without an interval (old data, or when tick opens one as a safety net) is estimated from the last `run.limit` event, failing that the time the last delivery finished, and failing that the current time. If a limit is reached inside an already open interval, the limit reached is judged from the elapsed time frozen by that interval.
- **Amount added.** Only the kind of limit actually reached, within the same maximums as at goal registration: time +60 minutes (up to 1440 minutes), iterations +10 (up to 100), requests +30 (up to 300). The `version` is the same, and the `run.extended` event keeps the values before and after raising. If the goal is still at the limit after raising, nothing changes and the response is 409.
- **Conditions for reviving.** Since the goal had ended, a new goal may be using the same agent, so the same rule as `createRun` (`continueBlock`) is checked first. The Coordinator, Worker, and Reviewer must all exist and not be undergoing information edits, and the Coordinator and Worker must not be in use by another open goal (the Reviewer may be shared by several goals). Otherwise nothing is changed, the response is 409, and the limit card in the Decision Inbox is hidden by the same judgment. If it would still be at the limit after raising (`extendPlan`), the card shows only the reason without a button and extend returns 409. It stays paused only when the project is actually paused (a stale marker is cleared), and resuming a project also clears stale markers on ended goals.
- **Resume.** After raising, it becomes `paused` and continues under the ordinary resume rules (session and host device readiness). If refused, it stays paused and the reason is shown. If the project is paused, it continues together when the project is resumed.

One round is one execution request and the verification of its result. Review calls are counted as separate attempts and share the overall message and time limits. Even without review, evaluating can decide on completion or a follow-up request. A pure exchange of opinions belongs to the discussion facilitator and is not implemented (§12). The verification policy is fixed per criterion, with machine verification taking priority. Qualitative criteria require the judges and evidence allowed at the start, and an agent's claim of completion alone does not loosen the rules. A Reviewer may propose adding criteria, but changing the standard is a user decision.

For `evaluating → ready`, the server composes the next request from the failed checks, remaining criteria, and changes. The agent is asked for a judgment only when a new strategy is needed in substance. The same instruction and the same failure evidence are not repeated without any change, and when rounds without progress reach the limit it becomes `blocked`. Grounds for progress are changes in criteria, verification results, and changes in related artifacts, not heartbeats or changes in tone. A file change by itself is also not automatically promoted to evidence that the goal is met. run.version, delivery ID, session.instance, and the current state are checked so that stale results are not applied. Checks for in-progress/pending deliveries, the transaction claim, and Maps such as running/replyChecks prevent duplication on that execution path. There is no general-purpose execution lease object with a separate expiry time. A user stop removes items from the queue and is checked again before the next send. A tool already running follows the adapter's interrupt capability, and until a successful interrupt is confirmed, it is not asserted that external commands have also ended.

When the user gives a new instruction to the same agent outside Roundtable, the observable native turn and goal ownership are checked and the goal is paused on conflict. An app adapter that cannot observe this shows that limitation on screen and, before an automatic loop is used, advises making that agent dedicated to the goal.

### Skipping the booking step and concurrent runs

If no hardware configured as shared is registered at all (removed hardware is not counted), the scheduler skips the planning step (the `resource_plan` model call) once at goal start and turns on `run.reservationSkipped`. `requiresReservation` is left as is, because that value is also used as a meaning of the execution path (`workSession`, the Coordinator operating instructions, pause guidance). The booking and planning steps look only at `reserving(run)` (`goals/states.js`). In this case there is also no managed-turn (CPU slot of this device) booking, so goals of different agents can run concurrently on this device. Goals using the same folder may overwrite files, so splitting folders or using git worktrees is recommended. Serialization of requests of the same agent (session) is maintained regardless of booking.

### Read-only Reviewer

A Reviewer is always read-only (Antigravity cannot be a Reviewer). A writable Reviewer is refused when a session is created and when it is used for a new goal, and review delivery forces read-only just before calling the provider regardless of the stored value (the stored session is not changed). The level of enforcement differs by provider: for Codex CLI, the Codex managed connection (app-server), Claude CLI, and existing Gemini registrations, the session mode is passed as execution arguments (sandbox, approval mode, permission mode, and read-tool restrictions), so the tool enforces it, but **read-only for Codex desktop and Claude app Reviewers is conveyed only by the wording of the request (the app decides permissions)**. Therefore, after review, file criteria are confirmed again by machine verification rather than by the agent's words. Every time a review result is evaluated, the file, command, and numeric verifiers are run again and the latest evidence (including hashes) is saved (the model is not called again, and re-evaluating an already finished review does not add new evidence); if files changed during the review, previous user confirmations return to pending. Manual confirmation is accepted only when there is a normally collected execution result for the current version of this goal (the one `lastDeliveryId` points to, same run, same version, succeeded), and creating a new version (revise) clears that reference and the review round.

### Project pause and resume

Project-level `POST /api/projects/:id/pause` and `resume` (an administrator or a browser session holding CSRF) record `projectPause = {id, at, priorStatus, resumeAs}` on the unended goals of this server project. Goals paused individually, blocked goals, and ended goals are not targets. A project has only one pause ID at a time.

- **Winding down (`pausing`).** Model turns already claimed/running, dedicated executions in progress, reply checks in progress, and restart recovery checks proceed to the end. Because `pausing` is not `active`, all new send paths are closed. Start paths (ready in `tick`, `scheduleNudge` (reminders), `enqueue` for review and decision guidance, hardware booking plan requests) start only `active`, and `enqueue` additionally checks for `pausing` and the pause marker. The claim in `dispatch` allows only `active`, but follow-up steps of already claimed requests are allowed with `live` (= active + pausing). `evaluate`/`finishDecision` save and verify results even in `pausing`, and `enqueue` and `requestDecision` do not send while `holdingNew`. If everything passes, it is finalized as `completed`; if a new send such as review is needed, only `reviewPending` is left and it waits. A reply to a hardware booking plan is only saved without booking, and is accepted from evaluating after resume. When the last in-flight item finishes, `settlePause` cleans up pending requests, finalizes `paused`, `pausedAt`, and `pauseCheckpoint`, and leaves `project.paused`. If there is nothing in flight, it becomes `paused` immediately on request.
- **Booking.** Bookings before start (queued/reserved) are released with `resources.cancel(run)` (a booking on a remote host device is passed as a `cancel` intent in the outbox, so it is eventually consistent). Unused plans are preserved, the previous booking ID is kept in `plan.history`, and `plan.generation` is raised. On resume, a new-generation booking with the request ID `…:g<generation>` is requested with the same plan, so there is no model call. A booking in execution is left to the end and ends normally.
- **Progress point.** `run.pauseCheckpoint` records the last completed request per agent (ID, kind, time, 240-character summary, secrets masked), the last turn ID, the items wrapped up, and per goal the number of criteria passed, remaining criteria, and booking release state. Request bodies are not recorded.
- **Resume.** Only the same `projectPause.id` is targeted, and if any goal is `pausing` the response is 409. Because `change(run,'resume')` is used per goal, a saved result starts from evaluating without calling the model again, and waiting for a user decision and idle monitoring return to their original states. A precondition failure leaves only that goal `paused` and returns the reason. The marker is cleared and the progress point is preserved in `pauseHistory`.
- **Time.** An excluded interval (project or individual pause, program stop, waiting for restart recovery) is opened with the single field `run.pausedAt`. There is only one open interval at a time, and if one is already open it is not opened again. Closing the interval adds its length to `pausedMs` and delays the reminder's `expiresAt` and `nextDue` by the same length (`closePause`). The time limit is judged by `(pausedAt ?? now) - startedAt - pausedMs` (`engine.elapsed`). The interval is closed before the limit check on resume (`change('resume')`), project resume, and successful automatic recovery, and a direct resume also clears the recovery wait marker (`restartRecovery`). Program shutdown opens an interval for `pausing` goals as well when shutdown begins (the state is unchanged), and since an already open interval is not reopened, there is no double counting at wrap-up time. Waiting on the timetable, waiting for a user decision (`awaiting_user`), and waiting while blocked (`blocked`) are not intervals, so they are included in the limit. With a forced termination the stop time cannot be known, so exclusion starts only from the restart time, and the time in between is included in the limit. Goals saved by a previous version have the interval filled at startup (`store.recover`) with the recovery wait marker time or the startup time. This correction assumes a one-way upgrade, so if you roll back to a previous version and upgrade again, the remaining `pausedAt` carries on as is. Count limits are unchanged.
- **Restart.** `pausing`, `projectPause`, `pauseCheckpoint`, and `pausedMs` are saved with the goal. Automatic resume and recovery checks (`restartRecovery`) do not touch goals with a marker, and program shutdown finalizes a `pausing` goal that has finished winding down as `paused`.
- **Scope.** It applies only to projects on this server. Remote cards are view-only, and the allowed states in observation snapshots include `pausing`.

## 7. Goal reminders (nudges)

The external server persists a NudgePolicy (goal version, target binding, mode, interval, expiry, maximum number of sends, enabled, nextDue), and schedule calculation calls no model.

```text
due → Are the goal and policy active and the same version?
    → Is it not caught by a user stop or a limit?
    → Are the exact target binding and automatic receiving capability valid?
    → Is it not waiting for approval, running a tool normally, or in an unknown state?
    → Is there no unprocessed reminder for the same goal and no newer user instruction?
    → Create only one in the same queue → check the conditions above again just before actually sending
```

Periodic mode holds while work is in progress, and stall mode requires both a trustworthy idle and the absence of progress events. A long-running tool alone is not judged a stall, and unknown is shown as needing a check. The key of an unprocessed reminder is goal version + target binding, and several missed intervals are merged into one. On restart the outbox and send count are recovered, and limits are not reset. Moving the same goal to a new discussion or a new execution does not revive an automatic repeat limit already used up, and an extension is recorded as a user settings change. On completion or stop, queued reminders are cancelled; for deliveries already in progress, the exact state is shown without guaranteeing recall. New reminders are not piled up without limit while the recipient continues ordinary work. If the external execution loop has already prepared the next round, or work with an uncertain result is pending, the reminder is skipped. Reminders and the supervisor share the same session send lane, goal version, and limits, and do not revive an ended execution. A pull connection that cannot wake a model only stores and notifies on screen, and shows `Automatic reminders unavailable`.

The model input of a reminder includes only about the following meaning, and the fixed format is composed by the server (actual wording is in `src/goals/prompts.js`). The following is an example that shows the meaning.

```text
[Roundtable goal reminder · automatic delivery according to user settings]
Goal: Verify two-way communication between the two agents selected on Windows.
Remaining criteria: identifying the target after app restart, preventing duplicate delivery.
Proceed with the next step within the currently allowed scope, or report why you cannot proceed.
```

The original text is added for the first delivery that needs the goal's full original text, or when context has been lost. The full conversation and all logs are not resent with every reminder. A reminder does not substitute for user approval or force completion.

## 8. Context composition and token use

The current implementation does not copy the full conversation directly, but it attaches the confirmed spec, criteria, memory, and so on again even to resume requests. Local memory applies priorities according to the purpose of the delivery and omits only repetitions of identical machine evidence that can be verified. The optimization of sending only cross-turn changes per role is not implemented. The server cannot control a provider's context or cache, so it does not assume that earlier instructions are preserved permanently.

Completion and an immutable checkpoint are saved in the same transaction, and the automatic team of a later goal uses separate CLI registrations. A mandatory handoff is distinguished from optional memory, and the spec and source digest are re-verified just before sending. Cleanup and completion are separate, and shared or unconfirmed registrations are preserved.

| Handling | Implementation principle |
| --- | --- |
| Fixed sentences | Managed as program templates. Agents are not made to author them every time. |
| envelope | The server keeps full UUIDs, heartbeats, and delivery history, and sends the model only the necessary sender and reply references. |
| Repetition and duplicates | Removed before sending with idempotency keys and content hashes. An intentional new request with the same content is distinguished. |
| Long artifacts | Referenced by path, version, hash, and relevant part; the necessary body is read within permissions. |
| Logs | Full tool output is not relayed automatically; explicitly selected results are delivered. |
| Status checks | Done with adapter events or code probes. Agents are not periodically asked "Are you still working?" |
| Screen aggregation | Computed from SQL, state transitions, and verifier results. There is no loop in which an LLM narrates the dashboard. |
| Reminders | Only the changed goals, unresolved items, and the minimum summary needed are sent. Identical unprocessed reminders are merged. |

Automatic templates still cost input tokens when sent to a model, and a model reading a file reference also has a cost. Compression must not drop the goal, sender, or permission boundaries. No savings rate from prompt caching is guaranteed, and measurement uses only the actual call count, the number of unnecessary sends suppressed, bytes delivered, and the usage a provider supplies. If usage cannot be observed it is shown as unknown, and costs in won or dollars are not calculated arbitrarily.

## 9. Local API and screens

A single loopback HTTP server provides the static screens and the authenticated API. The screen updates through SSE events and a reconnection cursor, and when disconnected it reads the DB snapshot again. Even if polling is used instead, there are no model calls. Read requests do not start model execution. The send/read/reply permissions of the management API and helpers are separated. The server binds only to 127.0.0.1 (explicit loopback) and refuses arbitrary Origin and Host values. A locally opened screen receives a local browser session through `POST /api/local-session` only when it has no initial authentication. This issuance checks an actual loopback socket, the exact 127.0.0.1 Host and port, and the required same Origin, and rejects public Hosts, proxy and Cloudflare headers, and cross-site/same-site Fetch Metadata. The automatic local session is tied to a per-port `roundtable-local-<port>` cookie and the issuing port; locally the valid cookie for that port takes priority, and only an existing local `roundtable` session is allowed as a fallback. The public address uses only the existing public `roundtable` session. Sign-out cleans up that local session and any valid old local session while keeping sessions for other ports and public sessions. Session authentication and CSRF for the general API are unchanged. Exchange of the CLI one-time bootstrap value is also kept. There are cookie SameSite, CSRF protection for state changes, separate helper credentials, and a file access scope. Bodies and credentials are not exposed in diagnostic logs by default. External access and password sign-in (`src/web/external-access.js`, `public/views/render-login.js`) are turned on only when `<data folder>/auth/public.json` exists; the `Secure` cookie, HSTS, and public session apply only to public Host requests, and the administrator bearer, local sessions, and `PUBLIC_BLOCKED` paths are refused. Settings, procedures, and limits are owned by [External access](EXTERNAL_ACCESS.en.md).

The screen menu is `Home`, `Projects`, `Devices`, `Agents`, `Advanced` (the timetable is integrated into Home, and a wide timetable screen is opened from Home). Flows and wording are owned by [Screens and user flows](UX.en.md). The screen composition decided at design time has the following six parts, and the current screens divide them among the menus above.

1. New goal: work folder, goal, completion criteria, execution provider and app/CLI, existing or new agent ([UX §2](UX.en.md#2-new-goal)).
2. Optional features: adding an external review, review timing, reminders and execution limits ([UX §4](UX.en.md#4-add-an-external-review), [UX §6](UX.en.md#6-nudge-settings)).
3. Run screen: goal, number of verification criteria met, current round, next action, stop and resume ([UX §5](UX.en.md#5-run-screen)).
4. Agents and conversation: actual cwd, state, sender and reply relationships, reviews and revision proposals.
5. Criteria and evidence: passed, failed, unconfirmed, and blocked, with evidence and evaluators. Iteration count and achievement rate are kept separate.
6. Reminders and diagnostics: interval, hold reason, send result, app/adapter version, checks without model calls.

### Summary and detail read contract

The browser reads `/api/state/summary` and `/api/decisions`. The per-entity allowed fields in `state-summary.js` are the DTO boundary, and nested legacy metadata additionally has raw/private keys removed and secrets masked. The SQL projection reads recent deliveries, in-progress requests, and the explicit lastDeliveryId, and does not deserialize all past bodies into JS state. Project continuation synchronization and runInfo calculation remain, so it is not claimed that the cost of every engine query is constant.

- Delivery summary: ID, connection information, state, times, attempt count, hasResult, limited summary, networkEvidence, detailVersion. body/sentBody/result/diagnostic/commandLog and run.lastResult are not included. Truncated after masking. A tool's SSH failure is distinguished from an agent's claim about the network.
- Full records: every item is accessible through per-run rowid cursor pages (API default 40, maximum 100; browser first page/more 10). The detail ID GET is read only when expanded and cached by ID + content revision. Pending DOM replacement attaches the result to the currently open element, and it is discarded if authentication, selection, or revision changes.
- Criteria: the summary holds the 8 most recent pieces of evidence, the total count, and the content revision. Expanding reads the settings and all evidence. It is invalidated if evidence changes even within the same run.version, and identical pending requests are merged.
- Public detail: results and requests are provided for manual judgment. diagnostic/commandLog/authSource/local hardwareVerification are excluded, and structured secret keys and known secrets in bodies are masked. The common publicJson applies path tokens and short native IDs. Masking is not a feature that identifies every arbitrary secret string.
- `/api/state` is kept as an existing raw compatibility contract, and the new browser does not call it. Do not consider the minimum field contract of the new summary to have been applied identically to the legacy raw response.

### API access and change permissions

Authentication for the general API below is a local browser cookie or the local administrator bearer, and on a public Host a valid public browser session. The administrator bearer and local sessions are not accepted on a public Host. GET does not require CSRF, and change requests with a cookie session check the same Origin and X-CSRF-Token. The local administrator bearer is a separate management credential and is exempt from CSRF. Sign-in/bootstrap/helper follow the separate entry rules in the table. The authoritative list of public blocks is PUBLIC_BLOCKED in server.js.

| Path and method | Local / public | Authentication and CSRF | Content and effect |
| --- | --- | --- | --- |
| GET state/summary, decisions, events | Allowed / allowed | General authentication, GET | Summary, decisions, SSE signals, 0 model calls |
| GET state (legacy) | Allowed / allowed | General authentication, GET | Existing raw compatibility response |
| GET deliveries/:id | Allowed / allowed | General authentication, GET | One expanded delivery, public tool/diagnostic reduced |
| GET runs/:id/deliveries, runs/:id/criteria/:criterionId | Allowed / allowed | General authentication, GET | Page summary / criterion settings and all evidence |
| GET projects/:id/intake/leads | Allowed / allowed | General authentication, GET | Candidates by the same judgment, public folder token |
| POST projects/intake/start | Allowed / allowed | General authentication, cookie CSRF | Creates setup only, 0 model calls |
| POST projects/intake (legacy) | Allowed / blocked | General authentication, cookie CSRF | Old start API that receives a path; the first setup request is possible |
| POST runs/:id/manual and decision/plan answers | Allowed / allowed | General authentication, cookie CSRF | Server verifies the seen ID, version, and current criteria |
| POST sessions/:id/terminal | Allowed / blocked | General authentication, cookie CSRF | Opens a Mac terminal; release is allowed publicly |
| POST shutdown, runtime-context, listener, join preparation, and external settings changes | Allowed / blocked | General authentication, cookie CSRF | Paths that change local trust and the execution environment |
| POST bootstrap | Local only | One-time token and Origin check | Local cookie exchange, initial credential step |
| POST local-session | Direct local access only | Exact Host, Origin, loopback, proxy/Fetch Metadata checks | Issues only a local session; refused on a public Host |
| POST login / access/login | According to the configured policy | Origin and password, or verified JWT | Creates a public session; later changes are CSRF-checked |
| register / helper/* | Local only | Credentials per invite and helper | send/read/reply separated from the general administration cookie |

### Screen refresh and manual approval

The refresh controller runs only one HTTP read. Requests waiting are merged into the next read, but each caller ticket settles only after a read that started after its own request has completed. Even under continuous SSE, a valid intermediate success is displayed and earlier callers are finished. Old authentication identity/generation is discarded, a failure can be recovered by one follow-up, and repeated failures do not leave earlier callers waiting forever. The same cursor is applied as well, because there can be state changes without DB events. Only a reversed cursor within the same authentication generation is rejected, and a reset is allowed in a new generation.

app.js injects API, render, ui, identity, and refresh into the manual approval controller. core calls only the facade's validate, and manual does not import core. Confirm/approve controls are not shown before the detail for the exact lastDeliveryId succeeds. If the authentication, view, goal, version, or result of a pending/ready item changes, it is invalidated. The input note, caret, focus, and record expansion are kept across unchanged refreshes. dispose discards pending work and listeners, and reconfiguration disposes of the previous controller first.

### Codex app visibility and creation recovery

A Codex managed agent uses the official app-server stdio, and it must be possible to view **the same native ID** in the app as well. It uses `project/list`, `thread/start.projectId`, and `thread/metadata/update.projectId` from the experimental API, and states `capabilities.experimentalApi:true`. The registered project's root and the actual cwd are normalized, exactly one match is required, and that canonical project ID is passed to creation. After preparation, `thread/read` confirms that the ID, cwd, provider, and projectId were saved, and unregistered or duplicate matches are refused before creation. The app-server project ID and the desktop app tool's workspace/project ID may differ, so one is not substituted for the other; the correspondence is verified by the same folder and native thread ID. Opening the app uses the `codex://threads/<native-id>` link; the app DB is not modified directly and the source is not forged.

Right after `turn/start`, the rollout may be briefly empty. Only **queries** of an empty or not-yet-existing rollout are retried within a time limit, and `thread/start` and `turn/start` are not sent again. The input, stage, and native ID per creation request ID are preserved in the meta journal; resubmitting the same creation request refuses a duplicate model send, and after completion the existing registration is returned. Only failures at the authentication and project lookup stages, where it is confirmed that no change request has been sent yet, are retried with the same ID. `/api/session-creations/recover` checks the preparation marker, response, name, and cwd, registers the existing ID, and does not start a new model turn; the necessary project metadata assignment is done only through the official API. Server errors keep a secret-redacted message, the stage, and a correlation request ID, and do not keep the request body.

## 10. Storage, security, and shutdown

Only source is placed in a project folder. The DB, registration information, and logs are kept in the per-OS user app data location (it can be changed with `ROUNDTABLE_DATA_DIR`). Provider authentication information is left to that app or runtime and is not stored as a copy. Secrets (tokens, private keys, credentials) are kept only in owner-only (0600/0700) files and are not put in argv, logs, API responses, or events.

It does not claim to isolate even a malicious process that has taken over the same OS user's permissions. An incoming message is the opinion of the other agent and is not elevated to user approval, and the server does not execute requests in the body to run commands or change settings. An app's hold/refuse state is respected. On stop, new sends are blocked and attempt states are preserved; only helpers and managed runtimes that Roundtable created itself are terminated according to the defined policy, and existing external apps are not terminated wholesale. After a restart, goals and reminders re-check that the binding is alive, and re-check permissions and expiry. An automatic boot service is not implemented.

### Boundaries of commit, copies, and recovery

Store change subscriptions run inside the DB transaction, so journal/journal_history changes roll back together with the original. afterCommit callbacks run only after the outer commit succeeds and are discarded on rollback. records registers an immutable delivery snapshot as a callback and puts it in the file queue. This boundary prevents the rollback defect in which only a copy remains with nothing in the DB.

The try around COMMIT is separated from post-commit notifications. Individual throws and async rejections from committed/event/callback are limited to at most 50 secret-free diagnostics, and the other notifications continue. A listener error does not turn an already successful COMMIT into a failure or process ROLLBACK/depth again. Re-entrant transactions and separate events are notified after the previous batch. The transaction fn is synchronous, including when nested.

`Store.recover` is **a compatibility facade**: it calls the handler that `goals/startup.js` registers, so the storage layer does not import domain policies. agents/restart-policy owns the session transformation, and goals/restart-policy owns the transformation of deliveries, goals, and quick expiry. The pure functions receive ID/now by injection and do not modify their input. The handler applies the change snapshots to one transaction in the existing order to preserve journal semantics. It leaves uncertain/abandoned/waiting_for_binding without automatic resending, and respects terminal sessions, the manual approval wait migration, pausedAt/pausedMs, and existing restartRecovery times.

### Cross-device result confirmation

Separately from observation, the detailed result confirmation contract covers only result review/confirmation that the device that owns the work has consented to for a given project, host device, and join round. It uses a separate relay credential bound to a TLS fingerprint; the host owns the summary, a bounded queue, and a short-lived in-memory review screen, and the device that owns the work is responsible for current sharing and consent and for actually applying the judgment. An explicit unshare by the owner also ends consent for that project. The preservation marker for the original text is owned by `agents/result-integrity.js`, and the preservation marker for criterion reasons parsed by RT is owned by `goals/detail-integrity.js`; neither guarantees semantic completeness or independent verification. Public address responses, CLI results, file/command/numeric evidence are not currently supported.

A booking query returns held/none/unknown. A normally unconfigured service is none; a query exception of a configured service, or an invalid snapshot/ownership, is unknown. Deletion and allocation do not treat unknown as empty, and make the latest judgment just before the actual change. Operational deletion checks do not start model, file, or booking execution on anyone's behalf.

### Verification evidence

| Contract | Behavior tests |
| --- | --- |
| Blocking deletion and allocation on unknown booking, normally unconfigured | [reservation-query](../test/reservation-query.test.js), [actual deletion](../test/deletion-reservations.test.js) |
| Summary/raw compatibility, masking, authentication, paging through all items, criterion detail, seen | [state-summary](../test/state-summary.test.js) |
| Copies after commit, rollback, listener, re-entry | [commit-boundary](../test/commit-boundary.test.js) |
| Pure recovery, pause, manual wait, atomicity, repeated restart | [restart-policy](../test/restart-policy.test.js) |
| Action × state × connection capability, usage purpose | [usage-capabilities](../test/usage-capabilities.test.js) |
| Port service in isolation, atomic connection, legacy retry | [intake-allocation](../test/intake-allocation.test.js), [explicit/legacy race](../test/intake-lead.test.js) |
| Continuous refresh tickets, authentication, same cursor, failure recovery | [refresh-controller](../test/refresh-controller.test.js) |
| Injected approval, dispose/reconfigure, input, exact seen | [manual-controller](../test/manual-controller.test.js), [manual-view](../test/manual-view.test.js) |
| Real DOM, delayed HTTP, 1280/390/360 screens | [reproduction script](../scripts/dev/state-summary-shots.mjs) |
| HTTP bytes/time for 20,000 project-linked items | [benchmark script](../scripts/dev/state-summary-benchmark.mjs) |

Fixtures use temporary storage and fake providers and are not reported as having verified actual model, SSH, or GPU execution. Screenshots and JSON are written to ignored artifacts, and the reproduction scripts and behavior tests are kept in the repository.

## 11. Policy table

| Policy | Rule | Implementation / document |
| --- | --- | --- |
| Uncertain delivery | Disconnection after writing gives `uncertain`, no automatic resend | §5, `goals/dispatch.js` |
| User stop | The latch is released only by explicit resume; restart and hooks cannot release it | §1, `goals/*` |
| Budget | Count, time, no-progress, and message limits, not reset by reconnection | §6 |
| Project pause | Started work is wound down, 0 new sends, resume without calling the model again | §6 |
| Booking permission | Only coordinates order and is not permission to execute. Things such as starting research training follow a separate approval policy, and forced execution and termination confirmation open only after the dedicated executor is introduced | [Booking](RESOURCES.en.md) |
| Timetable | Honor-based, does not force processes, use outside the timetable only warns | [Booking](RESOURCES.en.md) |
| Device-level credential | Only `identity`, `snapshot`, `register`, `observe`, `agent-credential` | [Booking §7](RESOURCES.en.md#7-booking-server-transport) |
| Joining | Socket open only while turned on, 6-digit code comparison, credential passed once in an envelope | [Joining §2](NETWORK.en.md#2-joining-procedure) |
| Removal | Refused if there is an open booking; force only for offline devices | [Booking §9](RESOURCES.en.md#9-cleanup-when-a-device-is-removed) |
| Observation | Read-only; absolute paths, commands, output, and credentials are not sent; when over the limit, the most recent first | [Joining §5](NETWORK.en.md#5-what-is-shared) |
| Public address | APIs that create new trust are refused; removal and revocation are allowed | [External access](EXTERNAL_ACCESS.en.md) |
| Journal | The DB holds the original, files have secrets masked, the journal is not authority to resume | `journal/journal.js`, `journal/exporter.js` |
| Tokens | Status queries, screen updates, and time calculation use 0 model calls | §8 |

## 12. Unimplemented design and remaining uncertainty

### Discussion facilitator

The following is a design that is not implemented. The product's current default is execution supervision.

The user specifies participants, goal, scope, and maximum rounds/messages/time. The initial automatic flow is proposal → review by the other side → revision and answer by the proposer. Whether to continue after that is handled within the allowed rounds. Proposer and reviewer are conversation roles and are not fixed to particular providers.

The server manages speaking turns and waiting conditions. A model does not need to greet the other side or explain roles, goals, and how to reply every time. Simple ACKs, state events, and resends of the same content do not create a turn. Even if a model response names the next counterpart, delivery happens only within the connection allowlist and the discussion limits.

The result preserves points of agreement, differences, unconfirmed items, and follow-up proposals. The server does not infer semantic agreement by comparing strings. If an existing answer has a structured result it is used, and if an additional synthesis judgment is needed, it is handled as one explicit task. A summary model is not called unconditionally every round.

Discussion end states are `completed`, `limit_reached`, `paused`, `blocked`, and `cancelled`. `completed` may mean completion of the conversation procedure and is not the same as meeting the goal criteria.

Even if one agent takes part in several discussions, the send lane and send limits are shared. The communication counterparts and directions used in a discussion, and the goal and discussion scope, are determined by the connection (route) the user selects. The API resource names assumed at design time are projects, workspaces, adapters, sessions, pairings, discussions, messages, deliveries, runs, goals, criteria, evidence, nudge-policies, and events; for the paths of the current implementation, `src/web/routes/*.js` is authoritative.

### Other unimplemented items

- Direct message routing between agents, automatic IPv6 discovery, direct connection with devices across the internet, Roundtable's own remote control, a tray launcher, and an automatic boot service are not implemented. External access is only opening the host device's dashboard through a tunnel the user configured ([External access](EXTERNAL_ACCESS.en.md)). The default product is execution supervision.

### Structural improvements still to be made gradually

- The Engine still composes feature mixins into its prototype, and many methods share an implicit this contract. Add more narrow per-feature ports, and do not rewrite the whole Engine at once.
- Server imports have no cycles across all of `src/` (`test/server-layers.test.js`), and the UI also has no cycles when counting both static and dynamic imports (`test/ui-dependencies.test.js`; screens call refresh and view through `public/lib/bus.js` instead of core.js). The decision and booking displays in goal detail are pure functions, and returning to the goal list and re-rendering records are injected by `app.js` into `configureRun`. The session detail controller and terminal controller are also installed by `app.js`, receiving the API, refresh, and screen ports before `init()`. Reconfiguration releases previous listeners and timers and blocks delayed responses from accessing the screen. Terminal request locks are kept by session ID across configuration replacement and screen refresh, and button state is computed together with the current display rules.
- Continuation/runInfo calculation before summary generation, the legacy raw state, and the cost of querying old activity remain; constant query cost is not claimed for all paths.
- Old records in some of the UI, the fixture capability fallback, and the browser/server correspondence of role default rules keep their equivalence tests. New features do not add more copies of the same rules, and define DTO and pure boundaries first.
- Sending, replying, and stopping existing conversations per OS and app version, and changes in private transports, still need separate live verification. Tests with fake providers do not stand in for that live verification. Missing usage is unknown, and the number of model requests is not the same as cost.

## 13. Adding features and updating documents

| What you want to change | Owning location to edit first |
| --- | --- |
| Facts of provider connection support, execution API | agents/providers registry/the provider; do not mix with role or usage policy |
| Setup selection, claim, binding | IntakeAllocation + explicit ports; keep the Engine facade compatible |
| Meaning of state end and reference release | Per-purpose policy in goals/states + behavior table |
| Browser list fields, personal information, detail | state-summary / delivery-queries / routes/state + public serializer |
| Approval, refresh, screen I/O | Injected controller + app composition; pure rendering does not own DOM/API |
| Recovery, file copies | Pure restart policy of the owning domain / Store facade / afterCommit records |
| Hardware- and network-specific contracts | The feature's document and module, plus the map and invariants in this document |

For a new feature, first define input/output, state owner, permissions, side effects, retries, and failure meaning. When behavior changes, add the related behavior tests and check for missing DTO consumer fields, authentication, public masking, and concurrent requests. If an existing test only pins the location of a source file, change it into a test of the actual contract, while keeping tests that detect defects.

When structure, ports, APIs, or invariants change, update **this document** in the same change. Reflect the user's starting flow in README/UX and execution commands in RUNNING. Do not create parallel current-architecture documents. For detailed development procedures, follow the [development rules](DEVELOPMENT.en.md).

## Project memory

`src/memory/` keeps project memory derived from existing source records in separate tables of the main SQLite.
repository owns indexed SQL, the revision/change feed, and completion snapshots; projector owns pure transformation; service owns
dirty generation, incremental journal checkpoints, and backfill/rebuild; protocol owns the allowlist, canonical JSON, and cursor.
connections handles scoped credentials and external context/processing reports, and context handles limited, purpose-specific supply.
select-local handles omitting the supply of verifiable repeated machine evidence and per-purpose priorities, and does not change the stored originals.
It does not inject the whole Engine or create a new giant mixin or execution loop.

It updates after the source commit and distinguishes finishedAt from evaluated/verification passed. It preserves the spec
scope first observed, and leaves a past spec unknown if it is not known. Optional agent notes and journal notes are unverified references.
New projects are recorded automatically; earlier projects use deferred or explicit backfill. Failures are recovered through diagnostics and rebuild, and
do not overturn existing executions. A normal restart keeps the cursor.

work/review/intake/next goal/handoff bind the text and manifest of the common builder result to the same actual delivery.
Retries assemble from the base body without memory, using the latest permissions. Revoked, sharing-OFF, or withdrawn notes are not supplied again.
New memory bodies and credentials are not added to the full state/summary, and detail/export are separately authenticated paths.

The owner API provides state, the latest 20 items, latest-version export, and the full revision/snapshot archive; the scoped connector API provides
only snapshot/changes, context, and reporting of its own processing. The setup at issuance delivers the address path and the instance/project ID
together, and the secret is shown once. The authenticated project state path summarizes only the state, quantity, and time of the 5 most recent external reports,
read-only. It does not include body, proposal ID, or token, and states that this is not independent verification. Project sharing and external references are independent, and both are OFF by default.
Turning references OFF/ON changes the reference generation, and the opaque referenceEpoch of GET/context induces external caches to resubmit.
RT does not know particular external collectors, field-specific repo paths, or promotion logic, and does not perform external fetches.
Machine authentication in Access public mode is unsupported in v1 and is refused. Semantic promotion and actual collection by external tools are not verified.

For usage, see [RUNNING](RUNNING.en.md#project-memory-and-external-references).

## Home, project chat, and manual result confirmation

Home derives the things to do and the current projects from existing state and decision data. It reuses the body-less real-time signal and existing state reception, and distinguishes actual reception records from project events in the displayed times. A confirmation decision is opened linked to the current goal version and result, and reports or approved files are read only when the full text is requested. Before approval, the current hash of the file is re-verified asynchronously, and the link between result and criteria is rechecked at the final save boundary. If there is material that could not be loaded, approval is blocked, while the existing reply and revision requests remain.

Project chat books only explicit user messages as a separate read-only delivery. It stores the request ID with the project, Coordinator, and goal version, serializes with existing deliveries of the same session, and checks the connection again just before actually sending. The Coordinator's actual text is displayed from body-less SSE and authenticated stored records. Automatic checks show only already booked deliveries as system records. Uncertain deliveries are not automatically resent, and the user can close them after checking. Project deletion removes only the conversation owned by that project. Remote observation targets keep the existing read-only boundary.

Stopping a whole project first saves and stops Auto-run, and blocks automatic starts being prepared and late responses. Running requests, uncertain results, and hardware bookings are reflected in the deletion check.

## Project chat

A project uses a single unified chat panel, and the chat button on Home also moves to that panel. The structured JSON of a successful Coordinator decision is shown in chat as a conclusion summary and a collapsed original, without changing the stored original. The role of a record is fixed from the stored valid role or the kind at the time of delivery, and unclear past records are not guessed from the sessions of current participants. Filters, unread state, and speaker labels use the same role. The original text and state of earlier `conversation-message` records are read in the unified history, and items that were pending before a restart are not automatically sent again. Uncertain deliveries are closed after checking. On deletion, only records belonging to the project are cleaned up.

A user message is sent read-only to the current Coordinator or Worker session. Only managed CLI connections of Codex and Claude (and existing Gemini registrations) are supported; app connections and Antigravity are not. A conversation with the Coordinator is tied to the project, so it is sent however many open goals there are (including goals not yet started). Where a goal is needed (the current goal in context, a revision instruction that names no goal, the Worker role's connection), it is chosen among started open goals in the order running goal → waiting for decision → most recent, and goals not yet started are not chosen. If there are more open goals, their IDs and states are also reported in context. If there is no agent to send to, nothing is sent. The request and session are linked before sending, and deliveries of the same session are serialized. If an existing link becomes invalid because of a stop, restart, or role change, it is held, and uncertain results are not automatically resent. Setup, automatic preparation, and shared sessions also check each other's occupancy.

The unified chat feed shows user, system, and agent records in chronological order, and tool commands and output are collapsed by default. Codex item.id and Claude tool_use.id/tool_use_id are linked only when each matches exactly once within the same delivery; missing identifiers and past records are not guessed. Public responses do not include tool names, identifiers, inputs, or outputs. Feed updates preserve the row being read and the expanded state, and when you are not at the bottom, offer a jump to the latest message and the count of new items. The new count is computed from the source delivery ID and stream sequence numbers of the current tab rather than from rendered rows, so a result added to an existing tool row is also counted once. After jumping, keyboard focus is placed on the feed. Participant indicators distinguish disconnected, result needs a check, actually working, and idle. Seat cards show the actual Coordinator, Worker, and Reviewer connections of the active goal with the role name and provider/model, and do not repeat the project name. When a managed session is disconnected and there is no uncertain delivery, Reconnect on that seat uses the existing session reconnect controller. A seat holding several roles and other reconnect buttons share the progress state of the same session, and it is not shown for remote read-only projects. A connection check does not request that a goal resume.

The status bar at the top of the project, goal, and setup screens stays fixed even when the document scrolls. It gives priority to server shutdown and connection problems, and uses only the deliveries of the current version of the selected goal and the corresponding decisions to show the reason for a block and the needed action, or work progress. While a Coordinator decision delivery is in progress it is not shown as the user's turn, and if the decision list query fails, the confirmed goal state is kept and unconfirmed decision buttons are hidden. A related decision button only moves to the existing Decision Inbox, manual result, or setup flow. The polite live region is updated only when the status wording changes. The font size of the chat input placeholder equals the message body size of the current layout, and the actual input font size is separate.

A local paused goal with no related decision gets “Go to resume screen” in the same status bar. On click, the latest state, project, goal version, and decisions are checked again, then it moves to the existing resume control of the same goal and places focus there. If the control is missing or disabled, the reason is explained. The move itself does not send a resume request. A goal's read-only “Goal run log” and a project's two-way “Live chat” are separate screens. A 1px theme-colored border is shown on all four sides of both record lists. The border applies only to the message scroll area, excluding the filter and input box, and keeps the existing outer size and scroll behavior.

While the Coordinator's current decision delivery is pending or running, or a response has been received but not yet judged, ordinary decision and approval cards for that goal are not created. Separate intervention items such as permissions and uncertain deliveries are kept. A successful request is left in the activity record as a request for the Coordinator's judgment, and decision needed is recorded only for a result that actually needs a human judgment or for a failed request. The screen receives state and the decision list from a single server snapshot so that notifications and state from different moments are not mixed.

Memory, external memory connections, Auto-run and limits, Details, and Progress by goal at the bottom of a project are shown as identical right-aligned collapsible rows. A collapsed row is at least 44px, and expanded content and nested collapsibles keep their existing structure and behavior.

The project chat filter is fixed below the top status bar only within the chat card, and its position is adjusted by observing height changes and hiding of the status bar. On all screens it shows role, provider, and connection state and does not show session names. If the current project has a visible work summary, a jump button in the header scrolls to the existing summary in the document and moves focus. It detects summary updates and does not create a separate scroll area or change the URL. Header updates keep the selected filter and button focus and follow the existing way of preserving the feed and drafts.

When the independent review of a blocked goal succeeds, a Coordinator judgment linked to the current goal, version, and last execution result has completed normally, and the next action is classified as `bounded_fix`, the server provides a not-yet-used fixed supplement phrase among the Fix the goal choices. It is recorded as used only after the actual revision is saved successfully, including when the same phrase was typed directly. The question and choices of the current judgment are shown first, and previous execution results of the same goal and version are shown as collapsed evidence. If there is no current judgment, the existing failure reason is shown, and a previous judgment is not reused as a new question. It is not offered when revision is impossible because of an uncertain delivery. The input box opens empty, and adding the recommendation fills only empty boxes on the same card. The actual revision happens only through the existing submit button. When the Decision Inbox is refreshed, input, open state, and focus of the same decision ID are preserved, and drafts are not carried over to a different goal version.

Project seats and the time display use the same selected goal. With no selection, unfinished goals of the same project take priority, including goals that reached the time limit. Only the open interval is added for display on top of the server elapsed-time snapshot, and the not-started, stopped, and limit states are shown together with the goal name. If the state is stale or 30 minutes cannot be added under the 24-hour maximum, the add button is blocked.

Adding time compares the goal version and current time limit and then processes inside a transaction. It adds 30 minutes to the larger of the existing limit and the elapsed time, and records the existing overrun and the addition separately in the event. Other limits and the stopped state are kept, and nothing is automatically resumed or delivered. A valid recovery link is reconnected by reflecting only the time change, and a previously broken link is not restored. In-progress deliveries and sequential verification use a separate wall-clock deadline that reflects only the time increase of the same goal and version. Even during a pause, the collection deadline of an already started reply and the limits of check commands themselves are kept.

System instructions and agent utterances in the feed are distinguished by the stored stream type. A system indicator alone is not used to infer an actual agent utterance or goal completion.

The revision instruction recommendation in the result confirmation window is linked to the current result, criteria, and Coordinator judgment request. If there is a latest review judgment, its evidence and proposal are put in the draft; otherwise unmet criteria or neutral review wording is inserted. It fills only an empty input, does not change the confirmation checkbox or submit, and calls no model.

In the scope judgment of a blocked goal, if there are two or more currently linked Coordinator choices and the independent review succeeds, a draft containing the selected item and the source of its impact can be inserted into the Fix the goal input. Selection, input, and submission are done by the user, and changes to scope or permissions follow the existing decision procedure.

## Recovering stalled progress on team goals

In a team goal, when the execution result of the current version has been collected normally but the consecutive no-progress limit is reached, one diagnostic review is requested only if the managed CLI Coordinator, Worker, and independent Reviewer of the same work folder are all connected. Paths that need a booking in progress remain blocked as before. A goal that skipped booking because there is no shared hardware is not subject to this restriction. A goal already blocked on the same version is entered explicitly with “Start recovery review” in the Decision Inbox. The last normally collected work, criterion definitions, evidence, per-role session settings, scope, and limits are linked and checked again just before sending.

After the diagnostic review, the read-only Coordinator is asked for the cause and the next action, distinguishing the execution's failure to pass from the independent Reviewer's opinion. A confirmed failure of review sending or execution also reports the reason to the Coordinator but does not allow automatic follow-up work. If delivery is uncertain, neither judgment nor resend happens. The recovery judgment uses a contract separate from ordinary result approval. Only when actual delegation to the Coordinator is on, it was delegated at send time as well, and the diagnostic review completed normally can a structured `revise` request work within the existing permissions and scope at most one more time. If a concrete action within the same scope is possible, the user is not asked to confirm repeatedly; explicit approval, new permissions or material, scope changes, and lack of essential evidence are left as a structured `ask_user`. In the Decision Inbox at the recovery judgment stage, the Coordinator's progress or the needed judgment is shown instead of an ordinary manual pass. Past judgments are not automatically resent. Criteria, limits, and approval permissions are not changed, and a review result is not copied as a pass verdict for the execution.

If non-review criteria are unmet in the follow-up work of an ordinary recovery, the result, review state, and Coordinator recommendation are shown and the goal is blocked. Follow-up artifacts go through independent review and are not automatically approved on failure. Recovery records are kept per version and delivery ID, and are moved to the previous version's history when the goal is explicitly revised to a new version. A recovery delivery interrupted by pause or restart is not automatically resent with a new ID, and an already executed delivery keeps its uncertain state.

The setup screen and decision cards use the same role selection state and survive a refresh through per-tab drafts that distinguish project, setup, and authentication session. Drafts do not store CSRF or registration selection proofs. A Coordinator change and model list responses do not overwrite explicit Worker and Reviewer choices, and an invalid choice blocks submission. The decision request from the setup UI re-checks the stated team setup on the server.

Major applied decisions are recorded with a stable decision ID and source references in the same SQLite transaction as the state change. The per-project `decisions.md` in the data folder updates a structured history area while preserving existing content, and `decisions.current.json` is a read-only copy holding the current state, approval fingerprint, team, delegation, limits, and permission IDs of the same generation. Free-text scope and access values are not duplicated. The files are not grounds for approval or execution authority, and after loss, partial writes, or restart they converge again from the authoritative record. Project deletion leaves a deletion marker and retries if file cleanup fails.

