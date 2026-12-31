/**
 * The two files an agent publishes on its own provian.ai hostname, and the routes that manage them.
 *
 *   GET    /v1/agent-hosts/:host/http-message-signatures-directory   public
 *   GET    /v1/agent-hosts/:host/provian-agent                       public
 *   POST   /v1/agent/wallet/:wallet_id/web-bot-auth                  the agent's API key
 *   DELETE /v1/agent/wallet/:wallet_id/web-bot-auth/:host            the agent's API key
 *
 * `https://<host>/.well-known/…` answers with the first two.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { AgentHostError, DIRECTORY_CONTENT_TYPE, publishDirectory, readBinding, readDirectory, removeDirectory } from '../core/agent-hosts/web-bot-auth';
import { loadPresentationSigningKey } from '../core/presentation/signer';

export interface AgentHostsDeps {
  readonly db: Firestore;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

function fail(res: Response, error: unknown): void {
  if (error instanceof AgentHostError) {
    res.status(error.status).json({ error: error.reason });
    return;
  }
  console.error('[AgentHosts] request failed:', error);
  res.status(503).json({ error: 'agent_host_unavailable' });
}

/** Mounted at `/v1/agent-hosts`. */
export function createAgentHostsRouter(deps: AgentHostsDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  router.get('/:host/http-message-signatures-directory', async (req: Request, res: Response): Promise<void> => {
    try {
      const served = await readDirectory(deps.db, req.params.host, now());
      if (served === null) {
        res.status(404).json({ error: 'directory_not_published' });
        return;
      }
      res.set({
        'Content-Type': DIRECTORY_CONTENT_TYPE, 'Signature-Input': served.signatureInput, Signature: served.signature,
        'Cache-Control': `public, max-age=${served.maxAgeSeconds}`,
      });
      res.send(Buffer.from(served.body, 'utf8'));
    } catch (error) {
      fail(res, error);
    }
  });
  router.get('/:host/provian-agent', async (req: Request, res: Response): Promise<void> => {
    try {
      const key = loadPresentationSigningKey(deps.env ?? process.env);
      if (!key.ok) throw new AgentHostError(503, 'signing_key_unavailable');
      const statement = await readBinding(deps.db, req.params.host, key.key, now(), deps.env ?? process.env);
      if (statement === null) {
        res.status(404).json({ error: 'directory_not_published' });
        return;
      }
      res.set({ 'Content-Type': 'application/jwt', 'Cache-Control': 'public, max-age=60' });
      res.send(Buffer.from(statement, 'utf8'));
    } catch (error) {
      fail(res, error);
    }
  });
  return router;
}

/** Mounted at `/v1/agent/wallet`. */
export function createAgentHostPublishRouter(deps: AgentHostsDeps & { readonly authenticateAgent: RequestHandler }): Router {
  const router = Router();
  const own = (req: Request): string => {
    if (!req.agentWallet || req.agentWallet.id !== req.params.wallet_id) throw new AgentHostError(403, 'wallet_mismatch');
    return req.agentWallet.id;
  };
  router.post('/:wallet_id/web-bot-auth', deps.authenticateAgent, async (req: Request, res: Response): Promise<void> => {
    try {
      const { host, keys, signatures } = (req.body ?? {}) as Record<string, unknown>;
      res.json(await publishDirectory(deps.db, { walletId: own(req), host, keys, signatures }, (deps.now ?? Date.now)()));
    } catch (error) {
      fail(res, error);
    }
  });
  router.delete('/:wallet_id/web-bot-auth/:host', deps.authenticateAgent, async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ removed: await removeDirectory(deps.db, own(req), req.params.host) });
    } catch (error) {
      fail(res, error);
    }
  });
  return router;
}
