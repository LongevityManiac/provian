/**
 * Routes any website may call. Each is authorized by what the request itself carries (an owner's
 * signature, an emailed code) or publishes what anyone may read, so no origin is more trusted than
 * another and none may send cookies. Every other route keeps the fixed origin list in `server.ts`.
 */
export const OPEN_API_PREFIXES = ['/v1/agent-halts', '/v1/agent-hosts', '/v1/receipts'] as const;

export function isOpenApiPath(path: string): boolean {
  return OPEN_API_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}
