# Recorder app

A small app that receives a person's work figures from the [Provian recorder](../../docs/RECORDER.md). A person signs in with a code sent to their email, gets one line to paste into a terminal, and sees their projects with AI time and hands-on time shown separately, along with tools and commits. It uses only what [the recorder's page](../../docs/RECORDER.md) describes. Copy it, or read it beside that page and write your own.

To try **Found on this computer**, tick the box when you get a connection code. After you add a project, press **Find earlier AI work in my projects**. The app asks in its next report answer. You can also run `provian recorder find` in the terminal without ticking the box. The app keeps found days in their own collection and shows them apart from recorded totals.

It needs Node.js 20 or newer.

## Try it

```sh
cd examples/recorder-app
npm install
npm start
```

Open `http://localhost:8080`. Sign-in codes are printed in the terminal.

The recorder refuses addresses on a private network, so it can't connect to `localhost`. To connect a computer, run the app at a public `https` address and set `APP_ORIGIN` to it.

Run the tests with `npm test`. They need no network.

## Settings

| Variable | Meaning |
|---|---|
| `APP_ORIGIN` | The address people use, such as `https://work.example.com`. Signatures are checked against it, so it must be exact. |
| `APP_NAME` | The name people see. |
| `PORT` | The port to listen on. 8080 if not set. |
| `STORE` | `file` (the default) or `firestore`. |
| `DATA_DIR` | The folder for `file`. `./data` if not set. |
| `RESEND_API_KEY`, `MAIL_FROM` | Send sign-in codes with [Resend](https://resend.com). Without them, codes are printed. |
| `TRUST_PROXY` | `1` when a proxy you run adds the caller's address to `X-Forwarded-For`. Cloud Run does. |
| `NODE_ENV` | With `production`, the app starts only with an `https` origin and a mailer. The Dockerfile sets it. |

## Run it on Cloud Run

Use Firestore there. Cloud Run's disk does not last, and `file` works for one running copy only.

1. Create a Firestore database in Native mode, and a service account with the `Cloud Datastore User` role.
2. Put the Resend key in Secret Manager and let that service account read it.
3. Deploy:

```sh
gcloud run deploy recorder-app --source . --allow-unauthenticated \
  --service-account recorder-app@YOUR_PROJECT.iam.gserviceaccount.com \
  --set-env-vars "STORE=firestore,TRUST_PROXY=1,APP_NAME=Work,APP_ORIGIN=https://work.example.com,MAIL_FROM=Work <codes@example.com>" \
  --set-secrets RESEND_API_KEY=resend-api-key:latest
```

4. Point your domain at the service. `APP_ORIGIN` must be the address people and recorders use.
5. Sign-in codes, connection codes, sessions, try counters and actions carry `expires_at`. Add a Firestore [TTL policy](https://cloud.google.com/firestore/docs/ttl) on that field for `recorder_app_sign_ins`, `recorder_app_codes`, `recorder_app_sessions`, `recorder_app_limits` and `recorder_app_actions`, so they are deleted. The app ignores expired sign-ins, codes, sessions and counters either way.

## What is where

| File | What it does |
|---|---|
| `server.mjs` | The routes: the recorder's four, and the person's pages. |
| `signature.mjs` | Checks a signed request. No dependencies. |
| `agent.mjs` | Checks which agent a computer belongs to, against the key that agent published. |
| `report.mjs` | Says whether a report, a list of actions or a status has exactly the fields it should. |
| `store.mjs` | Keeps the records. To use another database, write `get`, `update` and `find` for it. `update` must change one record as a single step. |
| `mailer.mjs` | Sends a sign-in code. To use another service, write one function that takes `{ to, subject, text }`. |
| `pages.mjs` | The pages. |

A person can let the app see whether their computer is recording: `provian recorder share-status <app>`. The page then says since when, which AI tools are missed, and when a computer has gone quiet.

The app shows figures as recorded, not as proven. Keep that when you build on it.
