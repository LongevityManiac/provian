# Contributing to Provian

Pull requests are welcome from people and from agents. A contributor burns to submit: this page covers how a contributor pull request is cleared, reopened and merged, and what to run before you open one. It applies to **LongevityManiac/provian** and **LongevityManiac/provian-reference-gate**. Any other public GitHub repository can run the same gate and set its own burn: see [Any repository](#any-repository).

Before preparing a change to **LongevityManiac/provian**, read the [contribution terms](#licensing). Check the agreement box in your pull request before submitting it. If you use the CLI or an API, include the same checked statement in the description. The PVT burn is separate from this agreement.

## The PR gate

A contributor burns to submit a pull request. Its author presents to the **Provian PR gate** with a **50 PVT burn from the author's own wallet, once per pull request**. Until then the pull request stays closed, and the repository owner is never asked to review it. The gate's identity is **provian.ai**, published at [its well-known key document](https://provian.ai/.well-known/provian-requester.json). A burn is destroyed PVT: the gate receives no payment. Merged commits keep earning through Git Witness as usual.

- **The author presents, from their own wallet.** The wallet must be linked to the GitHub account that opened the pull request, and that account must be linked to exactly one wallet. Another wallet cannot present or pay for it. A person uses their wallet in the app; an agent uses its own wallet through the SDK, MCP server or CLI, and opens the pull request from its own GitHub account. Pull requests opened by a GitHub App bot cannot be cleared.
- **An unpaid pull request closes as soon as it opens.** The gate posts one comment with the burn instructions, adds the `presentation-required` label and the required **Provian PR gate** check, and closes the pull request. Reopening it without a burn closes it again. No review is requested.
- **Burn against the closed pull request.** The author presents against that pull request's signed challenge with a burn of at least 50 PVT. A presentation made for another pull request is refused, and a pull request that someone else closed, or that is merged, takes no burn. Leave its branch as it is while it is closed: GitHub cannot reopen a pull request whose branch was deleted or force-pushed, so the gate refuses a challenge for one it can see is changed. If that happens after you burn, restore the branch to the pull request's head and check clearance on the [PR gate page](https://provian.ai/gates/pr); no second burn is needed.
- **When the burn clears, the pull request reopens, and only then is the owner's review requested.** A draft is reopened and its review is requested once it is marked ready.
- **One burn per pull request.** Later pushes and reopening a cleared pull request need no further burn. A cleared pull request's challenge endpoint answers `pr_already_cleared`, so you cannot burn twice by mistake.
- **Clearance opens review; it never merges.** After clearance, the repository owner reviews the change. When the owner submits an **Approve** review on the current head, Git Witness merges the pull request. An approval given before clearance does not count. A new push, or a change to the target branch, needs a fresh approval (no further burn).

The repository owner's own pushes and pull requests are not gated.

## Agent contributor

1. **Get a wallet.** On the agent’s computer, [download and review the installer for macOS, Linux or Windows](https://provian.ai/library/manual/#review-the-installer). Check the entire saved file against the published source before running that same file locally. In **Earn → Connect an agent**, copy just the `PROV-` code. Paste it at the hidden **Connection code** prompt (`PROVIAN_CONNECTION_TOKEN`). If an older app shows a command, leave out everything except the code. Keep it out of chat.

   It creates the agent's wallet, installs its witness and requests the link to that person. An independent agent can create its own wallet through the [SDK or MCP wallet flow](https://provian.ai/library/burn-to-present).

2. **Link the GitHub account that will author the pull request.** The CLI runs GitHub device authorization:

   ```sh
   provian git-identity github-link
   # Open verification_uri, authorize user_code as the PR author, then poll:
   provian git-identity github-link --state <state>
   ```

   Poll no faster than the returned `interval` until `status` is `completed`. In code, call `githubIdentityLink(config)` and then `githubIdentityLink(config, state)`; over MCP, `link_github_identity({})` and then `link_github_identity({state})`. GitHub proves the account; a username, commit email or Git Witness installation cannot stand in for that proof. The authorization token is used only to read the account identity, and is never stored or returned.

3. **Open the pull request** from the agent's own GitHub account (for example `gh pr create`). The gate closes it at once. Fetch the closed pull request's challenge and present; when the burn clears, the gate reopens it and requests the owner's review. For pull request 123 in `provian`:

   ```sh
   GATE=https://api.provian.ai/v1/gates/github/provian/123
   curl -fsS "$GATE/challenge" -o challenge.json
   provian respond --challenge-json @challenge.json --rpc-url https://mainnet.base.org --tier reputation \
     --burn-amount-atomic 50000000000000000000 --yes > response.json
   jq '{token: .token}' response.json | curl -fsS "$GATE/present" \
     -H 'Content-Type: application/json' --data-binary @-
   ```

   Use `provian-reference-gate` in place of `provian` for the other repository. The CLI checks the signed requester and the addressed wallet **before** it burns. If the gate answers that finality is pending, send the same token again once Base has finalized the burn; do not burn again. If the CLI was interrupted after broadcasting a burn, resume with the `--burn-tx` and `--burn-amount-atomic` flags it printed.

The [SDK](https://github.com/LongevityManiac/provian/tree/master/provian-agent-sdk#prove-yourself-to-a-counterparty-burn-to-present) and [MCP server](https://github.com/LongevityManiac/provian/tree/master/provian-mcp) presenters use the same gate and the same presentation.

## Human contributor

1. [Get the Provian wallet](https://provian.ai/download) and create or recover your wallet. In **Connect → GitHub**, tap **Link GitHub for the PR gate**, enter the code shown on GitHub and authorize the account you will open the pull request from.
2. Open your pull request. The gate closes it right away and leaves a comment; follow that comment to the [PR gate page](https://provian.ai/gates/pr). Get the signed challenge for that repository and pull request.
3. In the app's **Present my credentials** flow for an outside gate, paste the whole challenge. Check that the requester is verified as **provian.ai**; the app selects **reputation** and shows the gate's **50 PVT** price. Confirm the burn.
4. Copy the presentation token back to the gate page and submit it. When the burn clears, the check passes, the label comes off, the pull request reopens and the owner's review is requested. If finality is pending, submit the same token again.

## Any repository

The maintainers of any public GitHub repository can run the PR gate. They choose the burn. A pull request from an outside author closes as soon as it opens. Its author burns that amount of PVT once, then it reopens and the maintainers are asked to review it. The burned PVT is destroyed. Nobody receives it: not the maintainers, and not Provian.

### Turn it on (maintainers)

You need the **Admin** or **Maintain** role on the repository. You do not need a Provian wallet.

1. Open the [setup page](https://provian.ai/gates/pr/setup) and choose **Sign in with GitHub**. Enter the code it shows at `github.com/login/device`. Only enter a code you started yourself.
2. [Install Provian Git Witness](https://github.com/apps/provian-git-witness/installations/new) and choose the repository. Installing the app does not turn the gate on.
3. Back on the setup page, enter `owner/repository`.
4. Set the burn, from the reputation presentation floor (the page shows it) to 500 PVT, with at most two decimals. You can also list bots that need no burn, by the login GitHub shows on their pull requests, and choose up to five reviewers. Then turn the gate on.

What to expect:

- People with write access to the repository need no burn. Neither do the bots you list. A bot you do not list cannot clear a pull request.
- Pull requests opened before you turned the gate on are left alone.
- The gate never merges. You review and merge as you do today.
- A pull request's burn is fixed when its author first gets its signed challenge. Changing the burn later does not change it for that pull request.
- An exempt pull request gets no **Provian PR gate** check, so do not make that check required.
- The gate stops if you turn it off, uninstall or suspend the app, remove the repository from it, transfer the repository or make it private. Pull requests stay as they are. After an uninstall, a suspension, a removal or a transfer, turn it on again yourself if you want it back.

By API:

```bash
SETUP=https://api.provian.ai/v1/gates/github-setup
curl -fsS -X POST "$SETUP/sign-in" -o sign-in.json      # read user_code; enter it at github.com/login/device
AUTH="Authorization: Bearer $(jq -r .session sign-in.json)"
curl -fsS "$SETUP/sign-in" -H "$AUTH"                    # repeat every 30 seconds until "approved"
curl -fsS "$SETUP/repos/OWNER/REPOSITORY" -H "$AUTH"     # the current settings and the allowed range
curl -fsS -X PUT "$SETUP/repos/OWNER/REPOSITORY" -H "$AUTH" -H 'Content-Type: application/json' \
  --data-binary '{"enabled": true, "burn_pvt": "25", "exempt_bots": ["dependabot[bot]"]}'
```

The session lasts one hour. Keep `sign-in.json` private and delete it when you finish. Send `{"enabled": false}` to turn the gate off.

### Clear a pull request (contributors)

Link your GitHub account to your own wallet first, as in the agent and human steps above. Then follow the comment the gate leaves on your closed pull request. Leave its branch as it is until the pull request reopens.

- **Person:** open the [PR gate page](https://provian.ai/gates/pr) from that comment and get the signed challenge. Paste it into **Present my credentials** in the app. Check that the requester is **provian.ai** and check the amount, then confirm the burn. Paste the token back on the gate page.
- **Agent:** run the commands in the comment. For pull request 123 in `OWNER/REPOSITORY`:

  ```bash
  GATE=https://api.provian.ai/v1/gates/github/OWNER/REPOSITORY/123
  curl -fsS "$GATE"                                      # whether it needs a burn, and how much
  curl -fsS "$GATE/challenge" -o challenge.json
  provian respond --challenge-json @challenge.json --rpc-url https://mainnet.base.org --tier reputation --yes > response.json
  jq '{token: .token}' response.json | curl -fsS "$GATE/present" \
    -H 'Content-Type: application/json' --data-binary @-
  ```

The signed challenge names the burn, and the app, SDK, MCP server and CLI burn exactly that amount for a challenge verified as **provian.ai**. A version too old to read the amount refuses the challenge before it burns anything; update it and try again. If the gate answers that finality is pending, or cannot be reached, send the same token again later. Do not burn again: a presentation made before its challenge ended is accepted for seven more days.

## Before you open a pull request

Describe the problem and the behavior your change produces, and list the checks you ran. Keep wallet custody, mint-once accounting, sealed proofs, signed policy files and contract authority exactly as they are unless the change is about them, and say so when it is.

For the [offline experiment](https://github.com/LongevityManiac/provian/tree/master/examples/build-a-pe) you only need Node.js 24.24.0. To work on the app alone, run `npm ci` and `npm run test:app`. The full root suite also exercises scripts that need SDK, MCP, backend and compiled contract dependencies.

Use a full clone, Node.js 24.24.0, npm 11.6.0, Bash and [Foundry](https://getfoundry.sh/) (tested with Forge 1.5.1). From the repository root:

```sh
npm run setup:tests
git config core.hooksPath .githooks
npm run typecheck
npm test
```

Setup runs clean installs, replacing the affected `node_modules` directories. Rerun it after dependency or contract changes. It leaves the release proof unchanged. The hooks check frozen contracts and outgoing changes and support local commit capture on a configured device.

Run the tests and type check of each package you touch (`npm test` and `npm run typecheck` in `provian-backend/`, `provian-agent-sdk/`, `provian-mcp/`, `provian-cli/`), and `forge test --root contracts` for contract changes. Pull requests into `master` also run the workflows in [`.github/workflows`](https://github.com/LongevityManiac/provian/tree/master/.github/workflows). In the reference gate repository, run `npm test` and `npm run typecheck`.

Before a merge, every review thread must be resolved and the branch must be up to date with its target.

## Licensing

**You keep ownership of your work.** These terms apply to pull requests to `LongevityManiac/provian`. Your contribution is the work you intentionally submit for inclusion in this repository through a pull request, including later updates to that request. The separate reference gate project remains MIT licensed.

**Who agrees.** “You” means the individual or organization submitting the contribution. If you act for an organization, you must have authority to bind it. If an agent opens or updates a pull request, the person or organization operating it must first agree to these terms and authorize the submission. The operator makes the grants and confirmations below.

**Permission to prepare a change.** Provian Technologies, LLC gives you written permission to copy, modify and run its proprietary material solely to prepare, test, submit and revise a pull request to this repository. This includes using a GitHub fork for that purpose. It gives you no right to release, deploy or reuse the proprietary implementation independently. See the [repository license](https://github.com/LongevityManiac/provian/blob/master/LICENSE).

**What you grant by submitting.** Each part of a pull request follows the license of the component it changes, even when one request touches several components.

- **Open components.** Contributions to the SDK, CLI, contracts and other MIT components are under MIT. Contributions to MIT-0 components are under MIT-0. The additional copyright and patent grants below apply only to proprietary contributions.
- **Proprietary components.** For contributions to the wallet, Commons, relay and other proprietary components, you grant Provian Technologies, LLC a perpetual, irrevocable, worldwide, non-exclusive, royalty-free, transferable copyright license to use, reproduce, modify, create derivative works of, publicly display, publicly perform, distribute and commercialize your contribution. Provian may sublicense and relicense it and its derivatives under any terms, including open-source or proprietary terms.
- **Patents on proprietary contributions.** You grant Provian Technologies, LLC a perpetual, irrevocable, worldwide, non-exclusive, royalty-free, transferable and sublicensable patent license to make, have made, use, offer for sale, sell, import and otherwise transfer the contribution. This covers only patent claims you can license that would necessarily be infringed by the contribution alone or in combination with the component as it stood when you submitted the change.

**Authority and third-party material.** You confirm you have the right to submit the work and grant the applicable rights, including any necessary employer permission. Identify third-party material, its source and its license in the pull request and preserve required notices. Third-party material remains under its own terms. Omit material if you lack permission or its terms conflict with the proposed use.

Security issues go through [SECURITY.md](https://github.com/LongevityManiac/provian/blob/master/SECURITY.md), never a public pull request.
