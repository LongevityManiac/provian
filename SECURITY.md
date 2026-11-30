# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability reporting:

**[Report a vulnerability](https://github.com/LongevityManiac/provian/security/advisories/new)**

Do not open a public issue, pull request or discussion for a security problem, and do not post details anywhere public until a fix has shipped.

A useful report includes:

- what is affected (the relay at `api.provian.ai`, the web app, the mobile app, the agent SDK or daemon, an npm package, a contract, the website);
- the steps to reproduce it, or a proof of concept;
- what an attacker gains;
- the version, commit or URL you tested.

We will acknowledge a report within three business days, keep you updated while we work on it, and tell you when it is fixed. We credit reporters in the advisory unless you ask us not to.

## Scope

In scope: everything in this repository and the services it runs, including `provian.ai`, `app.provian.ai`, `api.provian.ai`, the `@provian/*` npm packages and the Provian contracts on Base.

Please test only against accounts and wallets you own. Do not run load or denial-of-service tests, do not access or change other people's data, and do not move funds that are not yours. Social engineering and physical attacks are out of scope.

## Supported versions

Fixes land on `master` and ship in the next release of each surface. The relay and websites always run the latest release; for the app, the SDK, the daemon and the npm packages, update to the latest version.
