import compression from 'compression';
import type { Request, Response } from 'express';

/** Compress large responses with no reflected secrets. For the sealed mailbox, this
 * mainly removes JSON and base64 overhead. Wallet/auth responses keep their format. */
export function costCompression() {
  return compression({
    threshold: 1024,
    level: 4,
    filter: (req: Request, res: Response) => {
      const path = req.originalUrl.split('?')[0]; // Mounted routers strip req.path before headers are sent.
      const eligible = path === '/v1/bootstrap/agent.js'
        || path === '/v1/meter/mobile/mailbox/receipt'
        || path.startsWith('/api/proxy/alchemy/rpc/');
      return eligible && compression.filter(req, res);
    },
  });
}
