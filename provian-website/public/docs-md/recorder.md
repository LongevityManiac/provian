# The recorder

The recorder keeps a record of the work a person does on their own computer, with AI tools and by hand. It counts the two separately. It sends the figures to the apps the person connects. It sends them straight to the app. Provian's relay is not involved.

A person needs no wallet and no Provian account. They need the app, which may know them by an email address and nothing else.

This page says what the recorder does and defines the contract an app implements. Any app can implement it, on the same terms. There is nothing to register and no key to ask for.

## What it records

| Figure | Field | How it is counted |
|---|---|---|
| AI active time | `active_ms` | The time between recorded moments in a session, where a gap counts for at most 5 minutes. Sessions that overlap count once. |
| Hands-on time | `hands_on_ms` | Time between saves in a project, with the same 5-minute limit on each gap. Time near an AI session in that project is left out. |
| Sessions | `sessions` | Sessions of an AI tool with anything recorded in them. |
| Model responses | `model_responses` | Complete answers from a model. |
| Tokens | `input_tokens`, `output_tokens` | As the AI tool recorded them. Input includes tokens the provider wrote to or read from its cache. |
| Commits | `commits` | Commits made on this computer. Commits fetched from elsewhere are not counted. An amended commit takes the place of the one it replaced. |
| Files and lines | `files_changed`, `lines_added`, `lines_removed` | From each commit. A file changed in two commits counts twice. A merge counts no files or lines: they were written in other commits. |
| How much a person directed | `person_messages`, `directed_share_bps` | Messages a person typed, and the share of model responses that came within 10 minutes after one, in the same session. 10,000 is all of them. |
| Tools and models | `tools`, `models` | Names, most used first, up to 20 of each and 80 characters long. |

`person_messages` and `directed_share_bps` are known for Claude Code and Codex, in sessions a person opened. Their records tell a person's message from one a program wrote. For any other tool the recorder does not guess: the tool is named in `person_unknown`, and the share covers only the responses it could judge.

The recorder reads the session files AI tools write on the computer, such as those of Claude Code, Codex and Grok Build (formerly Cursor). A tool that keeps no session file it knows is not recorded. Neither is a tool whose file gives no times. Work done in a browser is not recorded.

In the Grok Build app, the recorder reads each chat with its folder, when the app gives one, and counts it toward that folder's project.

On a computer that also makes Provenance Envelopes, some programs are witnessed another way: from a described session store, through OpenTelemetry, through the model proxy, or by the commands they run. The recorder reads their session files too, when it knows the format, and that changes nothing about how they are witnessed. Some keep no such file. Then their sessions go uncounted, and `provian recorder status` names them under `sessions_not_counted`.

Recording starts when the person sets it up. Looking for earlier work is a separate choice.

### Coding by hand

Give a folder to a project and the recorder watches for saves there and in the same part of the repository's other worktrees. It looks at when a file changed, without reading the code. It keeps a time, the project's ref and a hash, never the file's name, path or extension.

It follows the folder's `.gitignore` files. It skips hidden folders, dependencies, build output, logs, lock files and temporary files. It waits four seconds to leave out a burst of more than five files in two seconds and saves within three seconds of Git changing the worktree's head or index. It also stops counting a file written more than twenty times in a row at a steady beat. It keeps at most one save per project every 30 seconds.

One save alone counts no time. Save again two minutes later and that counts two minutes. Come back an hour later and the gap counts five minutes. The recorder takes out the time an AI tool was active in the same project and the five minutes on either side of every moment in its session. A session read late can change a day the app already has.

This is an estimate. A program can save files too. Time without a save goes unseen, and accepting a completion in an editor looks like typing. Hands-on time never makes a Provenance Envelope or earns PVT. It stays out of work receipts.

## What never leaves the computer

Prompts, answers, code, commands, the output of commands, file names, folder paths and conversations are never sent to anyone. The recorder reads session files to count what is in them, and keeps only times, counts, tool and model names, and hashes.

Three things need saying exactly:

- **Folder paths** of the person's projects are kept on the computer, in the list of which folder belongs to which project. They are not sent.
- **Project names** are the words the person typed. They go to the app that project is reported to. They never go to Provian and never to a blockchain. If a client's name is confidential, the person can give the project another name.
- **Tool and model names** come from the tools' own records, where something else can stand in their place: the path of a model's file, or a title made of a command. Anything longer than 80 characters, or that could be a path or a title, is recorded and sent as `other`. A tool from an MCP server is sent under its own name, without the name the person gave the server.

The recorder does ask Provian for one thing: whether there is a newer version of itself. That request carries nothing about the person or their work.

Everything is in `~/.provian/recorder` on the person's computer. The files are plain text and only that user can read them.

## Connect it

The app shows one line. The person pastes it into a terminal.

On macOS or Linux:

```bash
curl -fsSL https://provian.ai/install.sh | PROVIAN_RECORDER_APP=app.example.com PROVIAN_RECORDER_CODE=ABCD-EFGH-JKLM sh
```

On Windows, in PowerShell:

```powershell
$env:PROVIAN_RECORDER_APP='app.example.com'; $env:PROVIAN_RECORDER_CODE='ABCD-EFGH-JKLM'; irm https://provian.ai/install.ps1 | iex
```

That installs the recorder, connects it and starts it. It runs in the background and starts again at login. If Provian is already on the computer, the same line updates it and connects the app.

With Provian installed, this does the same:

```bash
provian recorder connect app.example.com --code ABCD-EFGH-JKLM
```

If the shell doesn't find `provian`, use `"$HOME/.provian/bin/provian"`.

## Say which folder is which project

```bash
provian recorder project add ~/code/zebra --name "Zebra website"
```

Everything under that folder now belongs to the project: its subfolders and, for a git repository, its other worktrees wherever they are. A folder inside it can be given to another project, and so can a worktree. The closest folder wins, and a worktree with a project of its own keeps to it.

The assignment is for good. It survives restarts, updates and turning on proof. To change it:

```bash
provian recorder project move ~/code/zebra --to "Zebra maintenance"
```

A name that is new makes a new project. Work is stamped with its project when it is recorded. After a move, new work goes to the new project and recorded work stays where it was.

AI sessions and commits outside projects are counted on the computer and sent to no one. The recorder watches for saves only in project folders.

A project goes to one app: the one that is connected, or the one named with `--app` when there are several. Run `project add` again with another `--app` to report it to a second app too. An app gets work from the moment the project was given to it.

## Found on this computer

If your app takes earlier work, you can ask the recorder to look for it.

```bash
provian recorder find --app app.example.com --since 2026-10-01
```

With one app you can leave out `--app`. The first time, the terminal asks whether to send that app the figures. It remembers your yes for that connection. A script can give the same answer with `--yes`. This lets you run the command again. It gives the app no permission to start a search.

You can also allow the app to ask when you press a button there. Choose that when you get the connection code. The connect output tells you whether you allowed it. Connecting alone starts no search.

The recorder looks back up to 365 days. A later `--since` starts at midnight UTC on that date. It uses only the projects you had given that app when you asked. It follows the folder in the session's own records, including worktrees. It stops before the project was given and leaves out anything the recorder already recorded, even if the folder moved to a different project.

It reads in the background, one search at a time. After a restart it picks up from the last complete file. Run `provian recorder status` to see the search under the app's `find`, including files checked, stores it couldn't read and how many project days it found. The Grok Build app keeps chats in databases. Reading them needs a Node.js with SQLite, such as the one the installer provides.

The figures are AI active time, sessions, model responses, tools, models and the token counts the files give. They use the same five-minute gap and overlap rules as recorded time. A single moment adds no time. There are no commits or hands-on hours. Missing files or folders the tool didn't name leave work out. **The times tell you when a tool worked. They can't tell you whether a person was there. Anyone with access to the computer could change the files.**

The app gets these figures separately, under **Found on this computer**. They stay out of the person's record. They make no witness record, Provenance Envelope or meter act and earn no PVT. They never go into a receipt's `measure` line. A person can describe them in their own words.

## The commands

| Command | What it does |
|---|---|
| `provian recorder connect <app> --code <code>` | Connects this computer to an app. |
| `provian recorder project add <folder> --name "<project>" [--app <app>]` | Gives a folder to a project. |
| `provian recorder project list` | Lists the projects, their folders and their apps. |
| `provian recorder project move <folder> --to "<project>" [--app <app>]` | Gives a folder to another project from now on. |
| `provian recorder find [--app <app>] [--since YYYY-MM-DD] [--yes]` | Looks for earlier AI work and sends that app the figures separately. |
| `provian recorder status` | Shows what is connected, what was last sent, today's figures and the programs whose sessions can't be counted. |
| `provian recorder report` | Sends what is new now. It also happens every five minutes. |
| `provian recorder share-actions <app> [--off]` | Lets an app see each action, or stops it. |
| `provian recorder share-status <app> [--name "<label>"] [--off]` | Lets an app see whether this computer is recording, or stops it. |
| `provian recorder disconnect <app>` | Ends a connection. |
| `provian recorder prove` | Explains how to turn on proof and opens the page. |

Each prints one JSON object. The exit code is 0 when it worked and 2 when something in the command was wrong.

## A company's console

A company may want to see what the AI tools on its computers do, action by action. That is separate from the figures, and off until the person turns it on for one app:

```bash
provian recorder share-actions console.example.com
```

From then on that app gets a row for each tool call: when, what kind of action, which tool, which AI tool made it and whether it worked. It covers every AI tool the recorder reads on this computer, not only work in a project. It never includes what was asked, the command, the file or the output.

`--off` stops it and deletes what was waiting to be sent.

## Whether it is recording

Run `provian recorder status` to see today's `active_ms` and `hands_on_ms`. If the recorder can't watch a project, `hands_on_not_counted` gives its ref and the reason. On Linux the recorder uses at most 4,000 directory watches across all projects. It tries again on a later turn. These details stay on this computer.

Reports usually go out only when there is something new. An app you let ask for a search also gets an empty report on a quiet day while it has projects. An app that hears nothing can't tell a quiet day from a recorder that stopped. To let one app see the difference:

```bash
provian recorder share-status console.example.com --name "Studio Mac"
```

Every five minutes the recorder then tells that app:

- whether it is recording, and since when without a break
- which AI tools it found on this computer, and whether it can read them
- how many actions the app was to get were dropped, and how many records could not be read
- its version, and the name you gave this computer, if you gave one
- the public host name of this computer's own agent, such as `atlas.provian.ai`, if the agent published one and its key is here

It is off until you turn it on. `--off` stops it and tells the app that you did. An AI tool the recorder does not know is called `other`, and the recorder says that it can't read it.

## Disconnect

```bash
provian recorder disconnect app.example.com
```

The connection's key is deleted first, and then the app is told. Nothing more can be sent, whether or not the app could be reached. The app keeps what it already had. The person's own record stays on their computer.

An app can end the connection from its side as well. The recorder then deletes its key.

`provian uninstall --yes` removes the recorder and its record.

## Turning on proof

An app must show the figures from the recorder’s ledger as **recorded** and earlier work separately as **Found on this computer**. It must not call it proven or verified.

Proof is separate. With it, each act gets a Provenance Envelope that anyone can check, and the person has their own wallet. `provian recorder prove` opens the page and prints the steps: install the Provian app, scan the code on the page, and run the line it gives. Envelopes start that day.

Work from before that day stays recorded. It is never turned into proof and never shown as proven. Reports say when proof began, in `proof_since_ms`. The projects and connections stay as they are.

A person can put both in a [work receipt](https://provian.ai/docs-md/work-receipts.md): the proven acts as `work` lines, and the recorded figures apart from hands-on time as a `measure` line.

---

# For an app

An app publishes one document, shows a person a code and answers signed requests. [A small working app](https://github.com/LongevityManiac/provian/tree/master/examples/recorder-app) does all of it in plain Node.js.

## 1. Publish where to connect

`GET https://<app>/.well-known/provian-recorder` answers with JSON:

```json
{
  "v": 1,
  "name": "Example",
  "measures": ["hands_on_ms"],
  "found": true,
  "connect_url": "https://app.example.com/recorder/connect",
  "reports_url": "https://app.example.com/recorder/reports",
  "actions_url": "https://app.example.com/recorder/actions",
  "status_url": "https://app.example.com/recorder/status"
}
```

- `<app>` is the host name the person types. Every address must be `https`, on that host or a name below it, with no port and no user name.
- `actions_url` is only for an app that takes actions, and `status_url` only for one that takes the recorder's status. An app without them gets neither.
- `name` is shown to the person, up to 80 characters.
- Publish `"found": true` only if you accept earlier work separately. Omit it and no search runs for your app.
- `measures` is an optional list of strings. Include `hands_on_ms` to receive hands-on time. The recorder ignores names it doesn't know. Leave it out and you get the same reports as before, with no row for a day of hands-on work alone.
- The recorder reads this document at connection and checks it again at most once a day. A failed check changes nothing. It does not follow redirects. Keep the original addresses answering.
- The recorder refuses addresses on a private network, `localhost` included. To try an app from your own machine, give it a public `https` address.

## 2. Show a code

The app makes a code for the signed-in person and puts it in the install line. A code is 4 to 64 letters, digits and hyphens. Make it random, let it work once and let it expire. The example uses 12 characters and 15 minutes.

## 3. Accept the connection

The recorder makes an Ed25519 key for this connection only and POSTs to `connect_url`:

```json
{
  "v": 1,
  "code": "ABCD-EFGH-JKLM",
  "public_key": { "kty": "OKP", "crv": "Ed25519", "x": "…" },
  "recorder_version": "1.36.0",
  "scope": "activity"
}
```

The request is signed with that key. Check the signature with the key in the body, so nobody can connect a key they don't hold. Then answer 200:

```json
{ "connection_id": "con_5b1e…", "account": "sam@example.com" }
```

- If the person explicitly allowed searches from your app when they got the code, store `find: true` on that code. Return `"find": true` in the connect answer for that code only. A later report cannot grant this permission.
- `connection_id` is 1 to 128 letters, digits, `_` and `-`.
- `account` is optional. The person sees it in `recorder status`, so they know whose account this computer reports to.
- Store the public key with the connection. It signs everything that follows.
- If the answer is lost, the recorder sends the same request again. Give the same key the same connection.
- For a code that is wrong, used or expired, answer 403.

## 4. Check every signature

Requests follow [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421), with the body covered by an [RFC 9530](https://www.rfc-editor.org/rfc/rfc9530) digest. They look like this:

```
POST /recorder/reports HTTP/1.1
Host: app.example.com
Content-Type: application/json
Content-Digest: sha-256=:…:
Signature-Input: sig1=("@method" "@authority" "@path" "content-digest");created=1798761600;expires=1798761660;nonce="…";keyid="…";alg="ed25519";tag="web-bot-auth"
Signature: sig1=:…:
```

To check one:

1. `Content-Digest` must be the SHA-256 of the body's bytes as they arrived.
2. The list must cover `@method`, `@authority`, `@path` and `content-digest`, and `@query` when the address has a query.
3. Build the signature base: one line `"<component>": <value>` for each component in order, then `"@signature-params": ` and everything after `sig1=`, joined by newlines. Take `@authority` from your own settings, never from the request.
4. Check the Ed25519 signature with the connection's stored key.
5. `keyid` must be that key's [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638) thumbprint, base64url.
6. The time must be between `created` and `expires`, which are 60 seconds apart. Allow about 30 seconds for clocks that differ.

[The example's check](https://github.com/LongevityManiac/provian/blob/master/examples/recorder-app/signature.mjs) is one short file with no dependencies.

## 5. Take reports

The recorder POSTs to `reports_url` when there is something new. It looks every five minutes, and at once when the person runs `recorder report` or adds a project:

```json
{
  "v": 1,
  "connection_id": "con_5b1e…",
  "seq": 12,
  "sent_at_ms": 1798761600000,
  "recorder_version": "1.36.0",
  "proof_since_ms": null,
  "projects": [ { "ref": "prj_9a41…", "name": "Zebra website" } ],
  "days": [
    {
      "day": "2026-12-31",
      "project_ref": "prj_9a41…",
      "measures": {
        "active_ms": 5400000, "hands_on_ms": 1200000, "sessions": 3, "model_responses": 81,
        "input_tokens": 912000, "output_tokens": 48000,
        "commits": 4, "files_changed": 11, "lines_added": 320, "lines_removed": 95,
        "person_messages": 14, "directed_share_bps": 7200
      },
      "tools": ["claude-code"],
      "models": ["claude-opus-5-6"],
      "person_unknown": [],
      "from_ms": 1798675200000,
      "to_ms": 1798761599999
    }
  ]
}
```

- **A row states the whole day so far. It replaces the row you had** for that connection, project and day. Never add it to what is there.
- `day` is a UTC day. `from_ms` and `to_ms` are the part of the day the row covers. A project given to the app at noon starts at noon.
- `projects` is the full list this app may see, with today's names. `ref` is `prj_` and 32 hex characters. It is random and never changes. Only the name can.
- Names in `tools`, `models` and `person_unknown` are 1 to 80 printable ASCII characters, up to 20 in each list.
- `active_ms` is always AI time. When you start taking `hands_on_ms`, the recorder counts saves from the moment it learns of the change. It can send that day's row again with the new figure. Earlier days stay as they were.
- Every measure is a whole number. A measure that is missing is unknown. It is not zero.
- `person_unknown` names the tools whose responses `directed_share_bps` does not cover.
- `proof_since_ms` is when this computer started making Provenance Envelopes, or null while it makes none.
- `days` can be empty when only a name changed. A report holds about 200 rows. More follow in the next one. Accept bodies up to 1 MB.

Answer 200 with the highest `seq` you have stored:

```json
{ "last_seq": 12 }
```

`seq` only goes up. It can skip numbers. When a report arrives whose `seq` you already have, its answer was lost on the way: answer `last_seq` again and change nothing. Store the days first and the number last, so a crash in between only means the same report comes again.

A person with two computers has two connections. Add their rows together to get a day's figures, and remember what that means: time worked on both at once counts twice, and shares can't be added. Weigh `directed_share_bps` by `model_responses` for a fair average. Sessions are counted per day, so one that ran past midnight counts on both days.

### Ask for earlier work

Only after the person presses your Find button, include a request in a successful report answer.

```json
{ "last_seq": 12, "find": { "id": "search_1", "since_ms": 1790812800000 } }
```

Use a fresh id for each press, 1 to 128 letters, digits, underscores or hyphens. Give the earliest time in whole milliseconds since the Unix epoch, or zero for the full 365 days. Repeat the same id if the answer was lost. The recorder remembers which ids it has accepted. For a connection allowed to ask this way, with a project, the recorder sends a report even when quiet about every five minutes so your answer can reach it.

The next reports can include a separate `found` list covered by the report signature. Each row has the same project, UTC day, time bounds and lists as a row in `days`. Its `measures` holds only `active_ms`, `sessions`, `model_responses` and, where known, `input_tokens` and `output_tokens`. Treat direction as unknown for every tool. An empty search sends `"found": []`.

Replace a found row by connection, project and day within its own list. Keep `days` separate even when both lists name the same day. Acknowledge the report only after storing both lists. Never send found figures as recorded work in a receipt request.

## 6. Take actions, if you asked for them

Only when the person turned it on, the recorder POSTs to `actions_url`:

```json
{
  "v": 1,
  "connection_id": "con_5b1e…",
  "seq": 1798761600001,
  "sent_at_ms": 1798761605000,
  "actions": [
    { "at_ms": 1798761598000, "type": "command", "tool": "Bash", "result": "ok", "agent": "claude-code" }
  ]
}
```

- `type` is `command`, `read`, `edit`, `web`, `mcp`, `agent` or `other`. It comes from the tool's name.
- `tool` is the tool's own name, up to 80 letters, digits, `_` and `-`. Any other name is sent as `other`. An MCP tool comes without its server's name.
- `result` is `ok`, `error` or `unknown`. It is what the AI tool recorded. It is `unknown` when no result was recorded within an hour.
- There are 1 to 500 actions in a request. Unlike days, they are new each time: add them.
- `seq` here is its own series, separate from the reports'. Answer `{ "last_seq": … }` in the same way.
- An app that can't be reached for 30 days misses what is older than that.

## 7. Take the recorder's status, if you asked for it

Only when the person turned it on, the recorder POSTs to `status_url` every five minutes while it runs:

```json
{
  "v": 1,
  "connection_id": "con_5b1e…",
  "seq": 288,
  "sent_at_ms": 1798761600000,
  "recorder_version": "1.36.0",
  "name": "Studio Mac",
  "agent_host": "atlas.provian.ai",
  "agent_proof": { "keyid": "…", "signature": "…" },
  "recording": {
    "on": true,
    "since_ms": 1798700000000,
    "sources": [
      { "tool": "claude-code", "covered": true },
      { "tool": "gemini", "covered": false }
    ]
  },
  "dropped": { "actions": 0 },
  "unread": { "records": 0 }
}
```

- `recording.on` is true while the recorder reads sessions and can keep what it reads. It turns false within five minutes when it can't write down what it read, or can open none of the sessions it found. It is also false when the observer runs with its own session reader turned off, even if it reads the sessions of programs set up another way. A computer with no AI tool's sessions yet is recording: nothing is missed. `since_ms` is when that began without a break longer than five minutes. It is null while `on` is false.
- `sources` lists the AI tools the recorder found. `covered` is false when it knows a tool is at work and can't read its sessions, or can't open some of its files or folders. It is also false when a tool keeps its sessions in a database and Node.js is too old to read one (that needs Node.js 22.13 or newer), when there are more than 5,000 recent session files and some of the tool's are left out, and for a week after a record longer than 16 MB was passed over. A tool it does not know is `other`, never covered, and listed for a week after its last session. A tool it never noticed is not in the list.
- `dropped.actions` counts actions you were to get and never will, since the person last turned actions on. It happens when you could not be reached for 30 days, when one day held more than 20 MB, or when more than 10,000 actions waited for a folder that could not be written. Actions that wait are lost uncounted if the recorder stops before it can write them.
- `unread.records` counts tool calls in the sessions of tools marked not covered that the recorder saw and could not read, and records longer than 16 MB, which it passes over. Those of `other` are not counted.
- `name`, `agent_host` and `agent_proof` can be missing. `agent_host` never comes without `agent_proof`.
- `seq` is its own series. Answer `{ "last_seq": … }` in the same way as for reports.
- **A status is never sent again.** If you miss one, the next has the next number and the time it was sent.

**What a missing status means: the computer was off, asleep or offline, or the recorder was not running.** It does not say which, and it does not say that any work was done. Allow for one that is late or lost before you show a gap. Your own app being down looks the same.

When the person turns status off, one last message says so: the envelope above with `"ended": true` and nothing else. The connection goes on. It is sent once, so an app that was down does not hear it.

### Which agent it is

`agent_host` is a claim until you check it. The agent signed this text with the key it publishes at `https://<agent_host>/.well-known/http-message-signatures-directory`:

```
provian-recorder-status-v1
app: app.example.com
connection_id: con_5b1e…
connection_key: <the RFC 7638 thumbprint of this connection's public key>
agent_host: atlas.provian.ai
seq: 288
sent_at_ms: 1798761600000
```

The lines are joined by single newlines, with none at the end. `app` is your own host name, from your own settings. To check it:

1. Accept only a name directly on `provian.ai`, so a message can't make you call an address of its choosing.
2. Fetch the directory and find the key whose thumbprint is `agent_proof.keyid`.
3. Check the Ed25519 signature, `agent_proof.signature` in base64url, over the text.

If it holds, the key that agent publishes is on this computer. That does not say the agent did the work in the reports. [The example's check](https://github.com/LongevityManiac/provian/blob/master/examples/recorder-app/agent.mjs) is one short file.

## 8. Know when it ends

When a person disconnects, the recorder POSTs one last signed message to `reports_url`:

```json
{ "v": 1, "connection_id": "con_5b1e…", "seq": 13, "sent_at_ms": 1798765200000, "ended": true }
```

It is sent once. If the app was down, it doesn't hear it, so show when each computer last reported.

To end a connection from the app, answer its next request with 410.

## What each answer means

| Answer | What the recorder does |
|---|---|
| 200 with `last_seq` at or above the `seq` sent | Done. |
| 402 with `{"error":"ended"}` on a report | Keeps the connection and the days. Tries reports at most once an hour until accepted, then sends the rest. `recorder status` shows the pause and `retry_at_ms`. |
| 401 or 410 | The connection is over. The recorder deletes its key and sends nothing more. |
| 408, 429, 5xx, or no answer | Sends the same body again later, with a new signature. It waits longer each time, up to an hour. |
| Any other 4xx | Drops that body and puts together a new one under the next `seq`. |

These hold for a status too, except that it is never sent again and never waits longer: the next one goes five minutes later.

**Use 401 and 410 only to end a connection.** For a clock that is wrong, answer 400. For a signature that doesn't match, answer 403. Otherwise one bad request would disconnect the person for good.

## What an app owes the person

- Show recorded figures and **Found on this computer** separately. Neither is proof.
- Reject a request with fields this page does not name. Then nothing can ride along unseen.
- Limit how often a code can be tried and how large a body can be.
- Let the person disconnect from the app too.
- Show the person everything their company sees.
