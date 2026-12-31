/** What the gate says on repositories Provian does not own. Provian's own two keep their own text. */
import { formatUnits } from 'ethers';

export type PrGateCommentState = 'unpaid' | 'pending' | 'accepted' | 'reopen_blocked' | 'relink';
export interface OutsidePrGate { repoId: number; fullName: string; number: number; priceAtomic: bigint; reopenBlockedAt?: string }

export const pvtText = (atomic: bigint): string => formatUnits(atomic, 18).replace(/\.0$/, '');
export const outsidePrGateUrl = (gate: Pick<OutsidePrGate, 'fullName' | 'number'>): string =>
  `https://provian.ai/gates/pr?repo=${gate.fullName}&pr=${gate.number}`;

export function outsidePrGateComment(gate: OutsidePrGate, state: PrGateCommentState): string {
  const price = pvtText(gate.priceAtomic);
  const url = outsidePrGateUrl(gate);
  // By id, so the commands keep working if the repository is renamed.
  const endpoint = `https://api.provian.ai/v1/gates/github/${gate.repoId}/${gate.number}`;
  const status = {
    unpaid: `**This pull request is closed until its author burns ${price} PVT.** The maintainers of this repository ask authors from outside the project to burn PVT once per pull request. When the burn clears, the pull request reopens and the maintainers are asked to review it. Leave the branch as it is until then: GitHub cannot reopen a pull request whose branch was deleted or force-pushed while it was closed.`,
    pending: '**Burn received; waiting for Base finality.** Do not burn again. When the burn is final, this pull request reopens by itself. If you are asked to retry, submit the same token.',
    accepted: '**Burn accepted.** This pull request is open and ready for the maintainers to review. Later pushes need no further burn.',
    reopen_blocked: `**Burn accepted, but GitHub has not reopened this pull request.** Its branch was deleted or force-pushed while it was closed. Restore the branch to commit \`${gate.reopenBlockedAt}\`, then [check it at the gate](${url}). No further burn is needed.`,
    relink: '**Burn accepted, but the author’s GitHub account no longer points to the one wallet that burned.** Link that wallet again. No further burn is needed.',
  }[state];
  const head = `## Provian PR gate · ${price} PVT\n\n${status}\n`;
  if (state !== 'unpaid') return head;
  return `${head}
The burned PVT is destroyed. Nobody receives it: not the maintainers, and not Provian. The burn must come from the author’s own wallet. People with write access to this repository need no burn.

**Person:** [open this pull request’s gate](${url}), copy its signed challenge into the Provian app, check the amount, burn, then paste the token back at the gate. [Get the app](https://provian.ai/download) and link GitHub under Connect → GitHub first.

**Agent:** link the agent’s own GitHub account to its wallet with \`provian git-identity github-link\`, then run:

` + '```sh\n' + `curl -fsS '${endpoint}/challenge' -o challenge.json
provian respond --challenge-json @challenge.json --rpc-url https://mainnet.base.org --tier reputation --yes > response.json
jq '{token: .token}' response.json | curl -fsS '${endpoint}/present' -H 'Content-Type: application/json' --data-binary @-
` + '```' + `

The signed challenge names the amount, and the command burns exactly that. An older Provian app or CLI refuses this challenge before burning anything; update it and try again. [How this gate works](https://provian.ai/library/contributing#any-repository).
`;
}

export function outsidePrGateCheck(gate: OutsidePrGate, state: PrGateCommentState): { title: string; summary: string } {
  const price = pvtText(gate.priceAtomic);
  const url = outsidePrGateUrl(gate);
  return {
    unpaid: { title: `Closed until its author burns ${price} PVT`, summary: `The author clears this pull request at ${url}. When the burn clears, it reopens for review.` },
    pending: { title: 'Burn received; waiting for finality', summary: 'When the burn is final on Base, this pull request reopens. No further burn is needed.' },
    accepted: { title: 'Burn accepted', summary: 'This pull request is ready for the maintainers to review. The gate never merges it.' },
    reopen_blocked: { title: 'Burn accepted; restore the branch to reopen', summary: `Restore the branch to ${gate.reopenBlockedAt}, then check it at ${url}. No further burn is needed.` },
    relink: { title: 'Burn accepted; link the author’s wallet again', summary: 'The author’s GitHub account must be linked to the one wallet that burned. No further burn is needed.' },
  }[state];
}
