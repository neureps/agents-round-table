# Screens and user flows

This is the current UX contract. The text screens below are design examples. For the actual screen see the [dashboard image](images/dashboard.png), and for the run flow and scope see the [running guide](RUNNING.en.md). Implementation boundaries: [architecture](ARCHITECTURE.en.md).

The icon added to the home screen uses the same brown background (`#352519`) and gold mark (`#dfae68`) as the round table in the sidebar. Regular icons are 192 and 512 px, the maskable icon is 512 px and the Apple icon is 180 px; the manifest and Apple links use the `-v2` paths. The old icon paths are kept with the same images. When an already installed device picks up the update may differ from device to device.

## Terms

Screens, documents, and conversations between agents and people use the names below. Code identifiers, API paths, event types, CSS classes and file names are not renamed to these.

| Name | Meaning | Earlier or internal wording |
|---|---|---|
| **host device** | The one device that hosts Roundtable. It serves the dashboard and grants bookings on the shared hardware timetable. | hub, booking hub |
| **linked device** | A device that has joined the host device. It has its own agents and hardware. The host device is also one of the devices with its own agents and hardware. | participant, peer, node |
| **dashboard** | The screen served by the host device. It shows the projects and agent status of linked devices together. It is the name of a screen and does not refer to a device or a holder of authority. | |
| **agent** | One AI conversation that takes on work (Codex, Claude, Antigravity). It has a role (Coordinator, Worker, Reviewer) and a name. | session |
| **session** | Used only when talking about an agent's internal connection information (native ID, session UUID, provider session UUID, connection route, reconnection). Sign-in sessions keep this word too. | |
| **booking server** | The TLS server that the host device turns on. It handles timetable grants and issues agent credentials. | booking hub's server, resource server |
| **shared hardware** | Hardware that a linked device chose to share when joining (for example RTX 3080 Laptop 16GB). It is shown in the timetable. | resource, slot |
| **timetable** | A table that shows, for each piece of shared hardware, who uses it and when. Every agent that goes through the dashboard uses shared hardware only after getting a grant from the timetable. | scheduler, booking status |
| **book → grant → use → release** | The order of using shared hardware. If something else is using it, the request waits in the booked state. | reserve(queued) → grant → start → finish |

## 1. Information structure

The sidebar menu is `Home`, `Projects`, `Devices`, `Agents` and `Advanced` (the five tabs are always visible). The first screen is `Home`. In the `Projects` tab you register projects, and you open a project to add a `New goal`. On the first visit, `New goal` is introduced. All core features can be used with just one agent. The app does not show a multi-agent discussion screen first, or require sign-in or setup for a provider you will not use.

The `Goal` list shows status, project, Worker, the number of completion criteria met, and the next action. A goal and its evidence do not disappear when a connection drops, and agent status and goal status are separate. Because an external supervisor owns goals, criteria, order, bindings, evidence, reviews and budgets, a flow in which the user must keep telling the model to check a queue just so the app can display it is not the default. The execution source of the app or CLI and the status of the external supervision connection are shown separately.

Agent status distinguishes idle, running, waiting for approval, disconnected, request result unknown, and stalled. For an unknown request result the screen shows `Not sending new work; checking the existing result`, and resending is not offered as the default action. After an interruption, `Stopped by user, kept stopped` is distinguished from whether an actual runtime interrupt was confirmed, and a reload or reconnection alone does not resume it automatically.

### 1-1. Home and team setup

- **Home** (the first screen; top to bottom on a phone): (1) a one-line banner only when one or more decisions are waiting (pressing it opens the list behind the bell at the top), (2) cards for projects in progress (project name, stage, agent in charge, elapsed / limit (paused and stopped time excluded), one line of latest news (secrets are masked); pressing a card opens the goal detail), (3) today's combined timetable (current time line, rows = shared hardware and devices, bar color = project; pressing `Open wide view` opens the existing timetable screen (with the editing features as they are), and `← Home` takes you back). Empty states: with no agents, the three lines of `Get started` (Find agents on this computer · Start your first project · Link another device (optional); finished lines are checked off, and once (1) and (2) are done the card disappears and only (3) remains as a one-line link); with agents but nothing in progress, one `What should we do?` input and `Start` (1 text entry + 1 click), the 3 most recently finished projects (`Continue` = open that project and start a new goal), one line `Agents ready: N · devices linked: M`, and if there are no bookings today, one line `No bookings today` instead of the grid. The first screen of the Projects tab is the project list and `Register project`.
- `Advanced` tab: Quit the app (this device only), notifications, external access, connection diagnostics.
- **Devices** tab: a device used for the first time has only two buttons, `Make this the host device` / `Join a host device`, and a short explanation. A device that is already the host shows by default only the host side (approve join requests, linked devices, invite again, hardware and bookings), and one that is already a linked device shows only the linked side (connection status, reconnect, leave). On the host device too, manual joining and the observation connection can be opened from the advanced settings. Host side (top to bottom): host device card (name, accepting join requests on/off; while it is on, only the name and time left, the note "On the linked device, press “Join a host device” and this device appears in its list" and the 8-character ID mark; the address, booking server and TLS fingerprint appear only once, inside the `Address and fingerprint for manual entry (advanced)` fold) → join requests → joined linked devices → hardware and bookings (a one-line explanation; the detailed explanation and the booking host settings are folded). The clicks are `Make this the host device` (1) → turn on `Accept join requests (10 min)` (2) → `Approve` the join request (3, only when the 6-digit codes on both sides match). Setting up the booking server by hand and the "booking host device settings (check and save)" are folded in the advanced settings. Linked side: it automatically finds host devices that accept join requests on the same network (mDNS) and Tailscale and shows them first as a list (8-character ID mark, name and address); you pick one and press `Connect` (click 2) → compare the verification codes. The list shows candidates only, so if the certificate read while connecting differs from the advertised ID mark, it stops; trust is established only by checking the codes on both sides and approving. The address, TLS fingerprint and manual entry open only when nothing is found (or from the advanced settings). After joining, a "Remembered host device" card is shown (name, status, last connection, `Reconnect`, `Delete join data`); if the connection drops, the app reconnects automatically every minute, and after about 5 minutes of consecutive failures it reports this in the Decision Inbox. On the host side, the table of joined linked devices shows the last connection, and removed devices are handled with `Invite again` and `Delete from list`. Detected GPUs are checked by default as hardware to share. The name of this device is asked only once (default "This Mac" / "This PC"); after that you change it with the name and the pencil (✎) button. From an external address (phone), the device role, name and booking host settings cannot be changed (the server blocks this too), so instead of the first-use cards only the line "Choose a device's role at that device." and the status of the linked device are shown, while join approval and invite again on the host side can still be used.
- If decisions are waiting, the decision panel comes first above the cards, and the `Open goals` list (including paused goals and goals waiting for a decision) follows below the cards. `New goal` uses the project where a goal was most recently created if no project is selected, and if there are no projects it opens project registration first.
- There is no global team setup at the top. In a detailed goal you choose to proceed alone or with split roles, and in quick start the role choice is changed inside a fold. The displayed device, decision delegation, booking management device and agent roles are selected on their respective screens.
- Bookings that need a release check (waiting for release confirmation, past the slot, uncertain after a restart) appear in the decision panel with a `Confirm release` button and are included in the `Decisions waiting` count of the home banner.
- Folded into the advanced settings: handoff note, run limits and idle reminders, agent connection sign-in method, allowed access, connection recheck, diagnostic buttons and manual connection, the connection method of a new agent, manual entry of the TLS fingerprint on a linked device, timetable settings, reminders and status log in the goal detail, and the connection diagnostics and quit in the sidebar. The form for turning on the booking server is also a fold, but because it is currently the only path it starts out expanded.
- `Available agents` at the top of the Agents screen shows, for each detected CLI, a one-line status ("Signed in, ready to use." / "Not installed. Install guide." / "Sign-in needed. Run … in a terminal.") and one button. From Home, two clicks, `Add agent` → `Use this agent`, create it and return to Home. You choose a role (Worker, Reviewer, Coordinator) and then create the agent. The connection test runs automatically when the first goal starts, and the goal detail and the home card show `Testing the connection`.
- `Open in terminal` on an agent card (local screen of this Mac, idle managed CLI sessions only) opens that agent in a terminal and continues the same conversation.
  While it is open the status is `In use in a terminal`, and Roundtable sends no requests to that agent (the goal waits with "In use in a terminal…"). Take it back with `Hand back to Roundtable` (also works on a phone) or `Check connection`. The public address (phone) has no open button.
- `New goal` on Home is the quick start screen: one input box, 3 recent goal buttons, a row for choosing folder, agent, completion criteria and time limit, and one `Start` button. With the defaults (recent folder, recently used provider, your own check, 1 hour), it starts with 2 clicks and 1 input. The name is created automatically from the first line of the input. The detailed form is under `Advanced · Create a detailed goal` on the same screen. The path at the top reads "Home".
- The start failure screen (entry.js) and the connection error screen have a `Reload` button, and if the public address was opened over http, a link to the https address appears.

## 2. New goal

```text
New goal

What should be completed?
[Goal input                                           ]

Work folder
[/local/project/path                         ] [Browse]

Completion criteria
[The tests pass                                       ]
How to check [Run tests ▾]               [+ Add criterion]

Worker agent
[Claude Code / Codex]    [App / CLI]
[Select an existing agent / Create a new agent]

□ Add an external review
□ Goal reminder when stalled

Run limits  [Max rounds] [Max time]
            (Help: time paused or with the app stopped is not counted; waiting for the timetable or your decision is counted)
[Advanced settings]                      [Review and start]
```

Input goes from top to bottom, and the values are kept even if the user moves between steps. So that default choices
are not mistaken for verified ones, `Review and start` summarizes the actual path, target and limits.
If the completion criteria are empty or there is no target binding, it does not start and shows the input that is needed.

The ways to check a completion criterion are running tests, checking a file or result, measuring a number,
agent self-assessment, Reviewer assessment and your own check. Who judges each method is shown. The check command to run
is set explicitly; shell commands are never guessed from the goal text and run.

## 3. Choosing an agent

```text
Codex · App

Select  Agent name        Work folder       Status     Automatic run
 ○      Screen work       …/project-a       Working    Connection check needed
 ○      API fix           …/project-a       Idle       Possible

[Refresh list] [How to register an agent] [Create a new agent]
```

If titles are the same, a short ID and the actual folder are shown with them. If no agent is found, an empty list and
`They cannot be found automatically on this connection. Register from the agent you want to use.` are shown.
A general error is distinguished from a list that is really empty. Refreshing the list does not call a model.

The registration guide is a one-time connection procedure that fits the current target interface. When a helper has to be run
inside an app agent, the reason is explained briefly. When registration completes, the real agent is added to the list.

### New agent

The selected project folder is shown as the default, with `Create in this folder`.
After creation, the actual work folder is shown. If the app uses its own worktree, it is shown separately from the original
project. If automatic creation is not possible, the action to take in that app and a folder path to copy are provided,
and the flow continues with `Connect the created agent`. The user is not asked to enter the whole goal again.

When the history of the same session ID is continued in a new runtime, check that the earlier run has ended.
If the context of an existing agent is needed, choose an explicit resume, and keep this distinct from creating a new empty agent.

**Codex agents managed by Roundtable are meant to be visible in the Codex app as well.**
Before creation, Roundtable checks for a registered app project that matches the actual folder, and after creation it checks that the same
native ID is assigned to the project. `Open in app` uses the official link for that existing ID.
Managed execution and display in the app are verified separately. Showing live progress of a run in the app is not verified,
so check the progress of a managed run in Roundtable. Roundtable does not hide an app display problem by creating another agent with the same name.

If the creation result is uncertain during preparation, keep the input and show the diagnostic ID, the progress step and any
known existing ID. `Check the creation result again` checks the setup reply of the same request/ID and does not send the model
request again. On success, register it in the list with the original name, role, description and cwd.

## 4. Add an external review

Checking it expands the provider → app/CLI → agent selection. The same agent as the Worker cannot be selected
as the Reviewer. A different agent from the same provider is allowed.

The times to review are `When it looks complete`, `When verification fails`, `At a specified stage` and `On direct request`.
The default is when it looks complete, and it is not called automatically for every message. The server composes the role,
question and relevant results, and the Reviewer makes only the judgment needed. The screen states that reviews use extra model capacity.

## 5. Run screen

```text
Goal: Finish the work to meet the specified completion criteria
Status: Verifying the result                [Pause] [Stop goal]

Verification criteria met: 5 / 8       Round: 3 / 10
─────────────────────────────────────────────────────
Completion criterion       Verdict         Evidence
Core tests                 Passed          Test run #12
Windows restart recovery   Failed          Reproduction record #13
UI usability               Review pending  External review planned
…
─────────────────────────────────────────────────────
Now: Checking the run result
Next: Send the restart recovery failure evidence to the Worker
Worker: Codex · CLI · actual project path
Reviewer: Claude Code · App (optional feature)

[Work/chat] [Check results] [Reminder log] [Run settings]
```

The numbers are examples that explain the screen layout. The actual screen counts only from stored evidence.
The current round and elapsed time are progress information and are kept distinct from how complete the goal is. Items passed by
self-assessment get an `Agent self-assessment` badge and do not look the same as machine verification.

When it is blocked, the cause and possible actions are shown as follows.

- Waiting for approval: handle the required approval in that app, then continue.
- Disconnected: reconnect or select a new agent. An existing unconfirmed send is not resent unconditionally.
- No progress: show the repeated failures and the changes already tried, then revise the goal, criteria or approach, or end it.
- Limit reached: show the rounds and time used and the remaining criteria; it can be extended explicitly.
- Cannot verify: show the lack of evidence or of a verification method, and do not arbitrarily mark it complete.

`Pause` blocks new requests. If running work should also be interrupted, a separate action is shown where it is supported.
A connection without an interrupt feature is not promised that “all work stops immediately”.

## 5-1. Project screen: agent status and pause

When you open a project, **agent status boxes** are shown right next to the title (below the title if narrow). There is one for each agent bound to a goal that has not ended
(including paused goals and goals that are wrapping up), and the same agent appears only once.

- The label is `role/name (provider)`. For example: `Coordinator/ar-lab-box (Codex)`, `Reviewer/review-gpu-box (Claude)`.
  An agent that is the Worker in that goal is shown as `Worker`. The providers are Codex, Claude and Antigravity.
- The color is the connection status. Green means ready to start, idle or working; red means every other state (disconnected, unknown, needs a permission check and so on).
  Color is not the only distinction: `●` (connected) / `✕` (disconnected) is shown with it. The title tooltip and accessible name contain the exact status,
  the first 8 characters of the native ID, and the connection route.
- An agent that is working now (one that is processing a received request or has a dedicated execution running) gets a thick border and a `Working` mark.
- Remote project cards show the same boxes as read-only. A current peer sends the agent name and role, so they are shown as `role/name (provider)`; a snapshot from an old peer without names is shown as `Agent on a linked device <8 characters of the ID> (provider)`. If the connection drops, the last received status is shown in red with `Disconnected · last seen …`. The project name on the card is the one saved by the peer, and if the goal it belongs to is paused, a `Project paused` badge is added.

Pressing the `Pause` button at the top of the screen lets work that has already started finish, and everything waits.

- While it is finishing, a `Pausing` badge, the number of jobs being finished and the elapsed time are shown. During this time `Resume project` is blocked as `Resume after work finishes`.
- When finishing is done, `Paused` and a **table of where each agent stopped** (agent · role · how far · status) are shown. The goal row also shows the criteria left,
  where it starts on resume, and whether waiting bookings are `Released` or `Release waiting to reach the linked device`.
- `Resume project` resumes only the goals stopped by that same pause. The results are listed per goal as `Resumed` and `On hold` (reason).
  Goals paused individually, blocked goals and finished goals are not touched.
- The individual `Pause` / `Resume` actions in the goal detail stay as they are. On a goal that is wrapping up, both buttons are disabled.

## 5-1-1. Project setup and changing roles

- **New project (setup, with a single entrance).** In the "What should we do?" box on Home (or `New project`), write what you want to do in just **one sentence** and press `Start` (this also works from the public address). At this point no model is called and no folder is asked for.
  The Decision Inbox opens right away and asks for the **Coordinator agent, model, reasoning effort and work folder**. When a usable agent is detected, a new Coordinator is preselected with a preferred provider and its default Coordinator model and reasoning effort; the work folder of an earlier project is not filled in. `Start` cannot be pressed until the provider, model, work folder and how to work are chosen (for a provider without a model list, you type the model name),
  and for the folder, on this device you pick a recent folder chip or type it or use `Browse`, while on the public address you can only pick a folder name chip. When you press `Start` after choosing, the Coordinator then creates the first questions. Before starting, the project can be deleted with `Cancel`. Quick start (one goal without questions) is used only from `New goal` inside a project.
  The Coordinator only reads the work folder and creates questions that fill in the blanks (around 7 per round are recommended, with no limit on the number of rounds). The questions arrive as items in the **Decision Inbox** and can be answered on a phone or PC, and you can also choose `Use recommendations for the rest` or `Later`.
  The `Request · spec` card on the project screen shows only the status and the value and source of each field (your answer / quoted from the request / open). Once you confirm the spec, first goal candidates arrive in the Decision Inbox, and only approved ones become goals.
  Values are filled only with quotes from sentences the user wrote (no guessing). The spec document is stored in the data folder, and only the file name is shown on screen.
- **Choosing model and reasoning effort.** The agent creation, quick start and setup forms prefill a model and reasoning effort that fit the role (Coordinator, Reviewer, Worker), and you press only to change them. A model not in the list can be typed by name.
  Claude and Codex have model lists and per-role defaults (the Codex list is read from the installed Codex CLI). App-connected agents such as the Claude app and Codex desktop are shown as `Model set in the app`.
- **Allowed access (ssh, network).** If the request or goal text contains `ssh <host>` or a hint of network access, the server finds candidates and puts them in the Decision Inbox as items (allow / do not allow; after a denial the same hint is not asked again). Allowing and denying also work from a phone (public address).
  For a hint that comes from goal text written by an agent, the card says so.
  The **Allowed access** card on the project screen shows allowed items (type, who, when, source) and past records, and `Revoke` (press twice to confirm) takes effect from the next request (requests in progress finish as they are).
  With `Add allowed access` you can directly allow an ssh alias or the whole network (including from the public address). Grants apply only to Claude and Codex CLI sessions that change files (review and read-only sessions and app-connected agents are excluded), and remote access matches only the form `ssh -- <alias> <command>`.
- **Permission to run (approval) card (Claude CLI).** When a Claude CLI session that changes files is about to do something other than editing (such as running a command), a card arrives in the Decision Inbox:
  it shows which agent is about to do what with which tool, with the **full original command** (folded if long; only secret values are masked), the work folder name and the time left.
  You choose `Allow once`, `Always allow (only this command in this project)` (only the **exactly identical command** in that project; press twice to confirm; revoke it from the Allowed access card) or `Deny`, and if there is no answer within 10 minutes or an error occurs, it is denied automatically. For new goals this asking is on by default if the session supports it.
- **Changing roles.** In `Change roles` on a project that is in progress or paused, choose the Coordinator (provider, model, reasoning effort), Reviewer and Worker (an existing Codex app agent), write a one-line instruction if needed, and press `Change` (1 button + up to 3 choices + 1 Change).
  Every role starts at `Keep as is`, and you choose only what to change. The work in progress is finished first and then handed over to a new session; results, evidence and time stay as they are. It can also be used from the public address (phone) (no folder input).
  Progress is shown in one line at the top of the project screen (finishing → saving → connecting the new session → resuming), and you can `Cancel` while it is finishing or saving. After the goal is bound to the new session it cannot be cancelled; you can only retry.
  The `Handoff` fold in each goal detail keeps who handed over to whom and the full handoff note the new session received. The old session is not deleted and is left idle.

## 5-2. Devices screen and Timetable screen

The **Devices** screen (sidebar `⬡ Devices`) shows two panels depending on the device role. If this device has already joined or is joining, the linked device panel comes first; otherwise the host device panel comes first.

- Host device panel: (1) if there is no booking server yet, a form that turns it on with a private IP and certificate and key file paths, (2) `Accept join requests (10 min)` and, while it is on, the address, TLS fingerprint and time left, (3) join request cards (device name, shared hardware, a large 6-digit verification code, approve and reject), (4) joined linked devices with their shared hardware status (waiting to register, online, offline) and `Remove`, (5) hardware sharing checkboxes for this device (unchecked by default).
- Linked device panel: request to join with the address, TLS fingerprint (read it with `Check fingerprint` and compare it with the host device screen), device name and detected hardware checkboxes (unchecked by default). After the request, a large verification code is shown with the note "Check that it is the same as the code on the host device screen. If it differs, do not approve; cancel." Once approved, `Joined · Host device … · sharing: …` is shown. After rejection, expiry or failure, you can join again, with the reason shown.
- **Devices screen layout**: at the top, `This device` (rename) and `Hardware and agent bookings` (host device selection, detected hardware, current bookings); below that, the host device panel (turning on the booking server and observation connection, accepting join requests, join requests, table of joined linked devices, shared hardware of this device) and the linked device panel (join request, waiting for approval, joined); at the bottom, the folded `Advanced: connect observation only, by hand` (for exchanging project status read-only without joining: open a status-only TLS connection, create a read-only permission, connect to the other side's TLS connection, connection list).
- The table of joined linked devices has an **observation** column (connected with the time last received / waiting for first receipt / disconnected / no connection). The `Joined` card on a linked device shows the status of project status sharing (connected or disconnected), a `Reconnect` button, and the notice shown when the host device has revoked the agent booking credentials ("remove this device on the host device, then join again").
- The table of joined linked devices has an **Agent credentials** column. It shows the number of booking credentials received by the agents of that device, the first 8 characters of each nativeId, and a per-agent `Revoke credential` button (tokens and hashes never appear). A revoked agent cannot get one again on its own, and `Remove` revokes both the device and its agent credentials.
- To delete the join data on a linked device while open bookings remain (only when the host device has been unreachable for more than 3 minutes), you force the deletion in a second confirmation dialog. The booking goals of that device will be stopped, and the bookings are freed only after this device is removed by force on the host device. If the host device removed it first, the data can be deleted from the `Removed` card without checking for open bookings.
- If the server stops while the join data is being deleted, a `Removing` mark stays in the state file, and the deletion is finished when the server starts again. While a join is being finished, both deletion and a new join are refused. If an agent of this device has an open booking or an unfinished booking goal, deletion is refused (it has to be removed on the host device), and after deletion, failure records of the earlier connection do not carry over to a new join.
- If removal from the device card on the host device is refused because of open bookings or manual bookings, the `Force remove an offline device` confirmation dialog appears. Forced removal is allowed only when none of that device's shared hardware is online, there has been no authenticated request with that device's device or agent credentials for more than 3 minutes, and the host device has been running for more than 3 minutes (observation status is not considered). It closes only the bookings on that device's own hardware (waiting and granted ones are cancelled, ones in use fail), cancels the waiting and granted bookings that the device's agents hold on other hardware and their virtual runner bookings, and leaves only honor-based bookings in use as `unconfirmed` so that the user confirms the release (hardware held by an unconfirmed booking is not promoted automatically, and freed hardware passes to the next waiting booking). An online device cannot be removed by force.
- If accepting join requests is turned on without a port, the last opened port is used again (4321 the first time), and the join address in the response contains the actual port. If the port cannot be opened, the request to open ends with an error.
- If the host device has been unreachable for more than 3 minutes (when it cannot be checked whether this device was removed), the Joined card shows a notice and a `Delete join data and join again` button. After a confirmation dialog, it deletes the device credentials, agent booking credentials, host device settings and project status connections, returning to the not-joined state (the same cleanup is done when joining again from the `Removed` card after removal). `/api/join/reset` is allowed from the public address too.
- When the host device removes this device (even if it was removed while offline, at the next connection check), the card on the linked device changes to `Removed` and you can join again right away on the same screen. On rejoining, all agent credentials issued automatically in the earlier join (including revocation marks) are discarded, and the agents request them anew.
- Secrets (credentials, private keys, tokens) do not appear on screen or in API responses. Only fingerprints, verification codes and public key hashes are visible.

The **Timetable** screen (opened from Home with `Open wide view`) shows one card for each piece of shared hardware. Times are shown and entered in your device's local time zone (the browser's).

- Notice at the top: "The timetable is an agreement. It assumes everyone follows it, starting and ending inside the granted slot; the program does not enforce it. A grant is not permission to run anything. Enforced start and end checks become available only after a dedicated runner is added. Use outside Roundtable is only observed and warned about."
- Agent bookings are shown as `Agent booking · honor-based` (dashed border), with the states `Waiting for grant → Granted · waiting for start notice → In use → Checking release → Waiting for release confirmation (you)`. `Start notice is late`, `Past its slot` and `Device not responding` are warnings only and do not cut off the booking (the next booking waits until release). Only the host device has a `Confirm release` button for items waiting for release confirmation or past their slot; linked devices do not.
- The agent status box on the project screen adds, in small text, the name of the shared hardware that the agent is using (`in_use`).
- In the timetable settings you can change the start deadline (default 10 minutes: cancelled if there is no start within this time after the grant; for honor-based bookings it is also used as the grace period for the start notice), the wait for a check-in reply (default 5 minutes), the maximum check-in requests (default 3) and their interval (default 5 minutes).
- Horizontal timeline (`Today` is 0–24 h in your device's local time zone, `7 days` is 7 days). Manual bookings are amber with diagonal hatching, agent bookings are blue, and a dashed border means waiting. The red vertical line is the current time. Color is not the only distinction: the bar text, the `Manual booking` / `Agent booking` labels in the item table and the status text are used together.
- Item table: type · time (your device's local time zone) · status (scheduled, in use, waiting for earlier use to end, ended, released early, waiting for grant, granted) · purpose (added by). A manual booking that overlaps an agent booking in use gets the warning "the actual start waits until its end is confirmed. It is not cut off."
- On the host device only: the `Add a manual booking` form (shared hardware, purpose, start and end in your device's local time zone), `Cancel` before the start, `Release early` after the start, and the thresholds for detecting use outside the timetable (GPU memory in GiB, utilization %).
- When use outside the timetable is detected (when memory grows by 2 GiB or utilization by 40 percentage points or more over the first observed values), the card shows "Use outside the timetable detected". "Reset to current values" in the timetable settings sets the baseline again. Nothing is blocked. On linked devices the same timetable appears read-only, without controls.

### Default access for agents

Default access for agents: one line above the list of available agents reads "A Worker can change files only inside this project folder. A Reviewer is read-only.", and when quick start creates a new agent, the same note is added to the result. It can also be changed after creation with `Allow file editing` / `Turn off file editing` in the agent row (only when there is no goal in progress; from the next request).

## 5-2-1. Decision Inbox

The stack of cards at the top of the screen is the Decision Inbox. The server computes in one place everything the user has to answer (`GET /api/decisions` → `{items, counts, generatedAt}`), and the screen renders it as is.

- Types: needs your check (approve a manual criterion or request changes), permission to run (command or file change permission with "Allow once" or "Deny", only for goals where it is on), decision needed, request with an unknown result, connection test failed, blocked, limit reached, app permission (cannot be answered here), release check, join request, waiting for recovery, work on another device (read-only), no follow-up goal (notice only, not counted).
- Answers are sent through one call, `POST /api/decisions/answer {id, option, text?}`. The server calls the existing engine methods (manual, change, reconcile, join approval, release confirmation). Options that need a reason or instruction (request changes, fix the goal, handle a request with an unknown result) use an input box inside the card, and nothing is sent if it is empty.
- Item IDs have the form `type:goal:version:round…`. When the goal version changes, the ID changes, and answering with an already handled ID returns 409 "Already handled." with the current list, and the screen redraws right away from that list.
- A reached limit is undone only with "Raise the limit and continue" (`POST /api/runs/:id/extend`): it raises only the limits actually reached, time +60 minutes, rounds +10, requests +30 (within the caps used when adding a goal: 1440 minutes, 100 rounds, 300 requests), and after the goal is at the same version in the paused state, it continues by the normal resume rules (agent and host device readiness). If the resume is refused, the goal stays paused and the reason is shown. The event `run.extended` records the values before and after the raise.
- "Fix the goal" on a blocked goal appends the instruction to the end of the description as `[change instruction]`, creates a new version with the completion criteria unchanged, and resumes.
- Items that cannot be answered here, such as goals on another device or app permissions, are shown as "You cannot answer here. Handle it on {where}." The Decision Inbox can also be used from an external address.
- **Permission to run.** If you turn on the "Permission to run" switch on the goal screen (only for goals of managed Codex app agents), it appears in the Decision Inbox when the agent asks for permission to run a command or change a file. The card shows the command, folder and reason with "Only this one request is allowed. Without an answer within 10 minutes it is denied automatically.", and pausing or ending the goal or turning the switch off denies it right away. The default is off (denied automatically).
- The "Decisions waiting: N" count on Home equals the number of items in the Decision Inbox.
- **Bell button and sheet.** Decision cards are not in the body of Home but behind the bell button on the right of the top bar (so that cards do not fill the first screen on a phone). The bell shows the number of decisions that can be answered on this device in a red badge (hidden at 0, 99+ above 99), and its accessible name is "Decisions: N". Pressing it opens, on a phone (720 px or less), a sheet that rises from the bottom of the screen (85% height, only the inside scrolls, closed with the backdrop, the close button or Esc), and on a desktop, a panel below the button (maximum height 70vh). The first line is the "Get notifications on this device" toggle (push on an external address, tab notification permission on this address (http); if it cannot be turned on, a one-line reason and iOS home screen instructions), and the decision cards are below it. When empty, "Nothing needs your decision now." is shown. "View N decisions waiting" on a home goal card opens the same sheet.
- After an answer, the list updates in place inside the sheet and the sheet stays open. When the last decision is handled, "All handled." is shown and the sheet closes automatically 2 seconds later. Pressing a push notification (`/#decision=<id>`) opens the sheet, scrolls to that card and highlights it (if it has already been handled, only the list is shown). The notification card in connection diagnostics uses the same on and off switch.

## 5-3. External access sign-in and settings cards

- Opening the screen while not signed in (from the public address or locally) shows a **username and password form** below the notice (`autocomplete="username"` / `"current-password"`). On failure only "The username or password is incorrect." is shown, and the reason (unknown username, lockout and so on) is not revealed. If external access is off or there is no credential file, only "Sign-in is not available at this address right now" appears instead of the form. On success the screen is loaded again and enters the dashboard.
- The `External access` card on the **connection diagnostics** screen: public address and session length in days, sign-in status (`Sign-in available` · N users, hashes stored · how many plain-text passwords were converted to hashes this time; if off, the reason and the warning "A plain-text password is still in the file"), credential file path (host device only), lockout (number of IPs and usernames; the `Unlock` button on the host device only), whether the roundtable tunnel of cloudflared is running, and recent sign-in attempts (time, first part of the IP, local/external, success/failure/rejected while locked). Usernames and passwords appear nowhere. If external access is not configured, only "Off — auth/public.json is missing" is shown.
- When opened from the public address, controls such as shutting down the server, browsing folders and hosting settings are refused with "Do this directly on the host device".

## 6. Nudge settings

Goal reminders are off by default and are bound to a goal and a Worker. The screen shows the mode, interval, send limit,
expiry, the next scheduled one and the reason for recent sends or holds. If an external run loop is already preparing follow-up work,
it shows `Reminder skipped because the next work is scheduled`.

A connection that lacks the ability to receive shows `Cannot be woken automatically`. The difference between automatic runs and
assisted runs is explained by the action the user actually needs to take, not by technical terms.

## 7. Remote control and cost display

Remote control is an optional feature in the agent detail. If it is supported, show how to turn it on and the connection address;
if manual setup is needed, show guidance for that app; if it is not possible, show the reason. Do not substitute a button that exposes the local server to the outside.

The cost screen shows only observable calls and usage. Dashboard refreshes, timers and connection checks
use no model. If actual token usage is not received, show `Not provided` instead of an estimated number.

## 8. Starting and quitting the app

The structure is **a lightweight launcher + a local server + a web UI**.
One run command starts the server and automatically opens the authenticated web UI in the default browser.
Projects, agents, goals, completion criteria, reviews and nudges are set up in the web UI.

### Starting and reopening the screen

- If a server for the same user and data directory is already running, check the instance and only open the existing screen.
  A port being open is not enough to conclude that it is a Roundtable server.
- Provide an option that leaves out opening the browser automatically. If automatic opening fails, still report the server status and how to connect.
- Closing the browser tab does not stop the server or goal work. The screen explains this behavior.
- Describe the process lifetime of the run command and what happens when the terminal is closed as actually implemented.
  Do not let closing a tab be confused with ending the terminal or server process.
- If the server is completely off, start it again with the same run command. Do not offer, on a dead localhost page,
  a server start button that does not work.

### Goal controls and quitting the app

| Button | Behavior |
| --- | --- |
| Pause goal | Blocks new requests and nudges for that goal and still receives results in progress. |
| Stop goal | Ends the loop of that goal and requests cancellation, where the adapter supports it, for work in progress. |
| Quit the app | Blocks all new sends, saves the run state and then shuts down the server. |

Quit the app is placed in the global menu, with a location and name distinct from the stop button of an individual goal.
If there is no work in progress, the state is saved and the app quits. If there is work in progress, the following choices are offered.

1. **Quit after current work finishes** — the default choice. Results of runs and verifications in progress are collected and saved,
   but no new rounds, reviews or nudges are started. The screen shows that it is waiting to shut down.
2. **Stop work and quit** — requests cancellation where supported, saves the state and quits.
   A failed cancellation check or a timeout is not treated as complete; it is preserved as a request with an unknown result.

If it does not finish while waiting to shut down because of an approval or connection problem, show the reason and let the user choose to stop and quit.
Roundtable manages the lifetime only of child processes it created and does not close the user's existing provider apps.
Recall or immediate interruption of requests sent to external agents is not guaranteed.

A quit request is handled by a state-changing API with authentication and Origin/CSRF checks.
Deliver the response and the quit notice first and then close the server connection, so that it is distinct from an ordinary connection error screen.
On the next run, restore the saved state and do not automatically resend requests whose result is unknown.

### Not implemented: tray launchers

A thin launcher that provides `Open screen` and `Quit the app` in the Mac menu bar or the Windows/Linux tray is not implemented.
No separate resident server or auto-start service is installed for the sake of a start button in the web UI.

## 9. Progress across several devices at a glance

Each device (for example a Mac and a WSL server) runs its own projects, and from either web UI you see
the progress of the devices connected over the same LAN or Tailscale. The view is read-only;
direct connections across the internet and remote control are not supported ([Joining and observation](NETWORK.en.md)).

- Device filter at the top: `All devices` / `This device` / connected linked devices (names chosen by the user).
- Project card: the device that owns the work, project name, goal, number of completion criteria met, current work, blockage, recent check records,
  time last received, project pause mark. Remote cards carry a `view only` mark and offer no run control buttons.
- If the connection drops, keep the last received status and show it as `Disconnected · last seen …`.
  Do not make old status look like current run status, and do not conclude that it failed.
- Connecting: join a host device from the `Devices` screen (§5-2), or exchange status only with `Advanced: connect observation only, by hand`
  (choose the projects to share → enter the displayed address, TLS fingerprint and one-time code that expires → status is shared).
- No settings for external IP, DDNS, relay or tunnel are provided for this connection.
- Disconnecting stops status sharing only. The global `Quit the app` also applies only to the current local server.
  Shutting down the other server or stopping the other side's goals is not offered.

Because the web UI is served locally, this does not work by opening another environment's management web page directly in the browser.
It shows the status that the server received and stored, and uses no model for refreshing the screen or checking connection status.

## 10. Current default flow for connecting an agent

The shortest flow is the `Available agents` list: `Add agent` → `Use this agent` (§1-1). Under
`Advanced · Detailed creation and diagnostics` on the Agents screen, choose the provider, work folder and subscription/API method, and proceed through
(1) a readiness check (0 model calls), (2) creating a new agent and confirming an actual reply and resumption of the same UUID (2 requests for the new agent),
(3) creating a goal with the connected agent. A successful connection is not shown merely on the basis of being installed or of a readiness record.

Claude and Codex are the supported providers. Antigravity is experimental, turned off by default, and takes only the Worker role. The Coordinator and the Reviewer
are read-only; only the Worker edits files. Gemini CLI is no longer offered for new connections.
For Claude, CLI sign-in and an actual reply are distinguished. An existing Gemini registration shows separately the Google authentication method setting,
sign-in validity not checked, and the trust action for that folder. For each blocking step, show the minimum action the user must take
in that CLI, and do not switch to the API automatically or change trust settings on the user's behalf.

Manual connection from an existing chat is an advanced item. Creating the guide is distinguished from successful registration, and the order
`Copy registration guide → paste it into the chat input box of that existing chat → confirm the real UUID / register → confirm success on screen`
is shown. When the code expires, block copying and tell the user to issue it again. If the UUID is unknown, go back to the new automated
CLI path. Even after success, each job must be read and replied to by hand, and automatic waking is not promised.
