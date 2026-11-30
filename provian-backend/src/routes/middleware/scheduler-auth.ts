/**
 * Cloud Scheduler authentication for the relay's internal job routes.
 *
 * The ONLY accepted credential is a Google-signed OIDC identity token whose audience is
 * one of this service's URLs and whose `email` claim is exactly the scheduler service
 * account. There is no shared-secret header: a static secret can be copied, logged or
 * leaked and is then valid forever, while an identity token is short-lived and minted
 * only for a principal granted to mint it. Every Cloud Scheduler job already sends OIDC;
 * an operator invoking a job by hand mints the same token by impersonating the scheduler
 * account (`gcloud auth print-identity-token --impersonate-service-account=... --audiences=...
 * --include-email`).
 */

import type { Request } from 'express';

export const EXPECTED_SCHEDULER_EMAIL = 'provian-scheduler@provian-ai.iam.gserviceaccount.com';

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
  expectedEmail?: string;
  onRefused?: () => void;
}

export function createSchedulerAuthenticator(deps: SchedulerAuthDeps): (req: Request) => Promise<boolean> {
  const expectedEmail = deps.expectedEmail ?? EXPECTED_SCHEDULER_EMAIL;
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
    try {
      // Validates the Google signature, expiry, issuer and audience.
      const ticket = await deps.verifier.verifyIdToken({ idToken, audience: deps.audiences });
      email = ticket.getPayload()?.email;
    } catch (error) {
      return refuse(`oidc_verification_failed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
    if (email !== expectedEmail) return refuse(`oidc_email_mismatch: ${email ?? 'none'}`);
    return true;
  };
}
