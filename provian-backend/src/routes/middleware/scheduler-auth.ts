/**
 * Cloud Scheduler authentication for the relay's internal job routes.
 *
 * The ONLY accepted credential is a Google-signed OIDC identity token whose audience is
 * one of this service's URLs and whose verified `email` claim is exactly one of two service
 * accounts: the scheduler's, or the operator service's runtime account (the private ops engine
 * refreshes the relay's product answers and runs operator actions on these routes). There is no shared-secret header: a static secret can be copied, logged or
 * leaked and is then valid forever, while an identity token is short-lived and minted
 * only for a principal granted to mint it. Every Cloud Scheduler job already sends OIDC;
 * an operator invoking a job by hand mints the same token by impersonating the scheduler
 * account (`gcloud auth print-identity-token --impersonate-service-account=... --audiences=...
 * --include-email`).
 */

import type { Request } from 'express';

export const EXPECTED_SCHEDULER_EMAIL = 'provian-scheduler@provian-ai.iam.gserviceaccount.com';
/** The operator service's Cloud Run runtime identity; it mints its own ID token from its metadata server. */
export const OPS_RUNTIME_EMAIL = 'provian-ops-runtime@provian-ai.iam.gserviceaccount.com';
export const SCHEDULER_ROUTE_IDENTITIES: readonly string[] = [EXPECTED_SCHEDULER_EMAIL, OPS_RUNTIME_EMAIL];

/**
 * Cloud Scheduler mints its OIDC token with an audience equal to the URL it invokes (the
 * canonical *.run.app service URL), not the custom domain, so both are accepted.
 * CLOUD_RUN_SERVICE_URL may be a comma-separated list. Verifying the audience keeps the
 * token bound to this service.
 */
export function schedulerOidcAudiences(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.CLOUD_RUN_SERVICE_URL || 'https://api.provian.ai')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The subset of google-auth-library's OAuth2Client the authenticator uses. */
export interface IdTokenVerifier {
  verifyIdToken(options: { idToken: string; audience: string[] }): Promise<{
    getPayload(): { email?: string; email_verified?: boolean } | undefined;
  }>;
}

export interface SchedulerAuthDeps {
  verifier: IdTokenVerifier;
  audiences: string[];
  expectedEmails?: readonly string[];
  onRefused?: () => void;
}

export function createSchedulerAuthenticator(deps: SchedulerAuthDeps): (req: Request) => Promise<boolean> {
  const expectedEmails = new Set(deps.expectedEmails ?? SCHEDULER_ROUTE_IDENTITIES);
  const refuse = (reason: string): false => {
    console.warn(`[Scheduler Auth] refused: ${reason}`);
    deps.onRefused?.();
    return false;
  };
  return async function authenticateScheduler(req: Request): Promise<boolean> {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return refuse('no_oidc_token');
    const idToken = authHeader.substring('Bearer '.length);
    if (idToken.length === 0) return refuse('no_oidc_token');
    let email: string | undefined;
    let emailVerified: boolean | undefined;
    try {
      // Validates the Google signature, expiry, issuer and audience.
      const ticket = await deps.verifier.verifyIdToken({ idToken, audience: deps.audiences });
      const payload = ticket.getPayload();
      email = payload?.email;
      emailVerified = payload?.email_verified;
    } catch (error) {
      return refuse(`oidc_verification_failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    if (email === undefined || !expectedEmails.has(email)) return refuse(`oidc_email_mismatch: ${email ?? 'none'}`);
    if (emailVerified !== true) return refuse('oidc_email_unverified');
    return true;
  };
}
