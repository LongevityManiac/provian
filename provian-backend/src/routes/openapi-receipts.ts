/** OpenAPI paths for work receipts, owner halts and agent request-key directories. */

const text = (description: string): Record<string, unknown> => ({ type: 'string', description });
const path = (name: string, description: string): Record<string, unknown> => ({
  name, in: 'path', required: true, description, schema: { type: 'string' },
});
const body = (required: readonly string[], properties: Record<string, unknown>): Record<string, unknown> => ({
  required: true,
  content: { 'application/json': { schema: { type: 'object', required, properties } } },
});
const RECEIPT_ID = path('id', 'The receipt id (rcp_…)');
const RATE_LIMITED = { description: '`rate_limited`: wait for Retry-After' };

export const RECEIPT_AND_HALT_PATHS: Record<string, unknown> = {
  '/v1/receipts': {
    post: {
      tags: ['Work receipts'],
      summary: 'Start publishing a work receipt',
      description:
        'A work receipt is a signed account of work that anyone can check for free. The issuer signs it and burns 5 PVT for it from '
        + 'the same wallet. No account. Send the receipt first, then its acts, then publish. The burn is spent only by a receipt '
        + 'that passes every check. The format and the checks are in docs/WORK_RECEIPTS.md.',
      security: [],
      requestBody: body(['receipt', 'signature', 'burn_tx_hash'], {
        receipt: { type: 'object', description: 'A provian.receipt.v1 receipt' },
        signature: text("The issuer's wallet signature over the receipt's digest text"),
        burn_tx_hash: text('The burn on Base, made for this receipt'),
        burn_atomic: text('The amount burned, in PVT atomic units. 5 PVT when left out.'),
      }),
      responses: {
        '200': { description: '`receipt_id`, `status` and the `upload_token` for the next two calls' },
        '400': { description: 'The receipt, signature or burn was refused; `error` names why' },
        '429': RATE_LIMITED,
      },
    },
  },
  '/v1/receipts/preflight': {
    post: {
      tags: ['Work receipts'],
      summary: 'Ask before burning',
      description: 'Would this issuer be accepted, for acts of this account, and how much is the burn? Costs nothing. Call it before every burn.',
      security: [],
      requestBody: body(['issuer', 'actor_id'], {
        issuer: { type: 'object', description: '{ kind: person | agent, address }' },
        actor_id: text('The account id in the batches the receipt will cover'),
      }),
      responses: { '200': { description: '`ok` and `minimum_burn_atomic`' }, '403': { description: '`issuer_not_found` or `act_of_another_account`' }, '429': RATE_LIMITED },
    },
  },
  '/v1/receipts/{id}/acts': {
    post: {
      tags: ['Work receipts'],
      summary: "Send a receipt's acts in parts",
      description: 'Authorization: Bearer <upload_token>. At most 200 kB a part and 120 parts. Sending a part again replaces it.',
      security: [],
      parameters: [RECEIPT_ID],
      requestBody: body(['part', 'batches', 'acts'], {
        part: { type: 'integer', minimum: 0, maximum: 119 },
        batches: { type: 'array', items: { type: 'object' } },
        acts: { type: 'array', items: { type: 'object' } },
      }),
      responses: { '200': { description: 'The part is held' }, '401': { description: 'The upload token does not match' }, '429': RATE_LIMITED },
    },
  },
  '/v1/receipts/{id}/publish': {
    post: {
      tags: ['Work receipts'],
      summary: 'Check, spend the burn and publish',
      description: 'Authorization: Bearer <upload_token>. The relay runs the published verifier over the finished evidence before the burn is spent.',
      security: [],
      parameters: [RECEIPT_ID],
      requestBody: body(['parts'], { parts: { type: 'integer', minimum: 0, maximum: 120 } }),
      responses: { '200': { description: 'Published. `confirming` until every act is in a daily root on Base, then `confirmed`.' }, '400': { description: 'Refused; the burn is not spent' }, '429': RATE_LIMITED },
    },
  },
  '/v1/receipts/{id}': {
    get: {
      tags: ['Work receipts'],
      summary: 'Read a work receipt and its answers',
      security: [],
      parameters: [RECEIPT_ID],
      responses: { '200': { description: 'The receipt, its status, digest, answers and evidence_url' }, '404': { description: 'No such receipt' } },
    },
  },
  '/v1/receipts/{id}/evidence': {
    get: {
      tags: ['Work receipts'],
      summary: 'Download the evidence file',
      description: 'One file holding everything a checker needs. `provian receipt check <file>` checks it with a Base RPC and no Provian server.',
      security: [],
      parameters: [RECEIPT_ID],
      responses: { '200': { description: 'A provian.receipt-evidence.v1 file' }, '404': { description: 'No such receipt' } },
    },
  },
  '/v1/receipts/{id}/answers': {
    post: {
      tags: ['Work receipts'],
      summary: 'Approve a receipt, accept its milestone or question lines',
      description:
        "A client answers by email, with no account and no wallet, from any app. The relay emails a six-digit code and signs the answer once the code comes back. "
        + "The receipt never shows the address, only a salted hash of it.",
      security: [],
      parameters: [RECEIPT_ID],
      requestBody: body(['email', 'email_salt', 'answer', 'sealed'], {
        email: { type: 'string', format: 'email' },
        email_salt: text('Random, chosen by the app; only its holder can match the hash to the address'),
        answer: { type: 'string', enum: ['approved', 'milestone_accepted', 'questioned'] },
        lines: { type: 'array', items: { type: 'integer' }, description: 'The lines a question is about; only with `questioned`' },
        sealed: { type: 'object', description: "The client's words, sealed with the receipt link's key: { alg, iv, ciphertext }" },
        language: text('The language of the email'),
      }),
      responses: { '200': { description: 'The code was sent; returns answer_id and expires_at_ms' }, '404': { description: 'No such receipt' }, '429': RATE_LIMITED },
    },
  },
  '/v1/receipts/{id}/answers/{answer_id}/confirm': {
    post: {
      tags: ['Work receipts'],
      summary: 'Confirm an answer with the emailed code',
      description: 'The first approval of a receipt mints once to whoever did the work. An answer from a known address of the same owner is recorded and mints nothing.',
      security: [],
      parameters: [RECEIPT_ID, path('answer_id', 'From the previous call')],
      requestBody: body(['code'], { code: text('The six digits') }),
      responses: { '200': { description: "Provian's signed statement of the answer" }, '400': { description: 'The code is wrong or expired' }, '429': RATE_LIMITED },
    },
  },
  '/v1/agent-halts': {
    post: {
      tags: ['Gates'],
      summary: 'Halt your agent at every gate, or lift the halt',
      description:
        "Only the person an agent is linked to can do this. That person's own wallet signature is the authorization, so any app may send it. While halted, the "
        + "agent gets no new presentation, and gates that follow the standing feed end its sessions within minutes. It keeps recording, earning and spending. docs/BURN_TO_PRESENT.md has the text to sign.",
      security: [],
      requestBody: body(['agent_wallet_id', 'action', 'signed_at_ms', 'signature'], {
        agent_wallet_id: text('wallet_aw_…'),
        action: { type: 'string', enum: ['halt', 'lift'] },
        signed_at_ms: { type: 'integer', description: 'The time in the signed text, at most five minutes old' },
        signature: text("The owner's EIP-191 signature"),
      }),
      responses: { '200': { description: 'The state now, and whether this call changed it' }, '403': { description: 'Not signed by the linked owner' }, '429': RATE_LIMITED },
    },
  },
  '/v1/agent/wallet/{wallet_id}/web-bot-auth': {
    post: {
      tags: ['Agent sign-in'],
      summary: "Publish an agent's request keys on its own provian.ai hostname",
      description:
        "Web Bot Auth. The relay serves the signed directory at https://<name>.provian.ai/.well-known/http-message-signatures-directory, and a signed statement tying the keys to "
        + "the agent's standing handle at /.well-known/provian-agent. Only public keys are sent. `provian publish-directory` does this in one step.",
      parameters: [path('wallet_id', "The agent's wallet id")],
      requestBody: body(['host', 'keys', 'signatures'], {
        host: text('<name>.provian.ai, the name this wallet holds'),
        keys: { type: 'array', items: { type: 'object' }, description: 'Ed25519 public keys (JWK)' },
        signatures: { type: 'array', items: { type: 'object' }, description: 'One signature by each key over the directory response' },
      }),
      responses: { '200': { description: 'Published' }, '403': { description: 'The name belongs to another wallet' } },
    },
  },
  '/v1/agent/wallet/{wallet_id}/web-bot-auth/{host}': {
    delete: {
      tags: ['Agent sign-in'],
      summary: "Take down an agent's request-key directory",
      parameters: [path('wallet_id', "The agent's wallet id"), path('host', '<name>.provian.ai')],
      responses: { '200': { description: '`removed`: whether there was one' } },
    },
  },
};
