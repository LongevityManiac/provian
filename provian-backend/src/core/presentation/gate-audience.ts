import { RAIL_COMMONS_AUDIENCE } from '../rail/handshake';
import { VALIDATION_CHALLENGE_PREFIX } from './types';

/**
 * A halt stops an agent at gates. Speaking in the Commons and asking Provian about the agent's own
 * record are not gates, and a halt leaves them alone.
 */
export function isGateAudience(audience: string, challenge: string): boolean {
  return audience !== RAIL_COMMONS_AUDIENCE && !(audience === 'provian.ai' && challenge.startsWith(VALIDATION_CHALLENGE_PREFIX));
}
