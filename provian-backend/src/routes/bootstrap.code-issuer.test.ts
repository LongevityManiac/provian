/**
 * A live code's check names whose code it is — the person's public Commons name, and for a fleet
 * code the issuing agent's public name — so the install can say who the agent is about to be linked
 * to, and whose phone holds its recovery copy, before it links. Only public names leave the relay.
 */
import { describe, it, expect } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import type { Firestore } from 'firebase-admin/firestore';
import { createBootstrapRouter, readCodeIssuerPublicNames } from './bootstrap';
import { AGENT_BOOTSTRAP_CODE_CHECK_ROUTE } from '../core/agent-bootstrap-script';

const LATER = Date.now() + 3_600_000;
const HUMAN_CODE = 'PROV-ABCD-2345';
const FLEET_CODE = 'PROV-ABCD-2347';
const PRIVATE_CODE = 'PROV-ABCD-2348';
const LEFT_CODE = 'PROV-ABCD-2349';
const EXPIRED_CODE = 'PROV-ABCD-2352';

const ROWS: Record<string, Record<string, Record<string, unknown>>> = {
  connection_tokens: {
    [HUMAN_CODE]: { user_id: 'user-pat', expires_at: LATER },
    [FLEET_CODE]: { kind: 'fleet', user_id: 'user-pat', issued_by_agent_wallet_id: 'wallet_aw_atlas', expires_at: LATER, used: false },
    [PRIVATE_CODE]: { user_id: 'user-noprofile', expires_at: LATER },
    [LEFT_CODE]: { user_id: 'user-left', expires_at: LATER },
    [EXPIRED_CODE]: { user_id: 'user-pat', expires_at: Date.now() - 1000 },
  },
  commons_profiles: {
    'user-pat': { wallet_id: 'user-pat', participant_type: 'human', status: 'active', display_name: 'Pat Lee', bio: 'private-ish', pvt_balance: 12 },
    'user-left': { wallet_id: 'user-left', participant_type: 'human', status: 'inactive', display_name: 'Gone Person' },
  },
  agent_wallets: {
    wallet_aw_atlas: { status: 'active', linked_human_user_id: 'user-pat', display_name: 'Atlas', address: '0xabc' },
  },
};

function fakeDb(): Firestore {
  return {
    collection: (name: string) => ({
      doc: (id: string) => ({
        async get() {
          const row = ROWS[name]?.[id];
          return { exists: row !== undefined, data: () => row };
        },
      }),
    }),
  } as unknown as Firestore;
}

const cache = {
  async checkRateLimit() { return { allowed: true }; },
  async getConnectionToken() { return null; },
};

function app() {
  const a = express();
  a.use('/v1/bootstrap', createBootstrapRouter({ db: fakeDb(), cache }));
  return a;
}

describe('readCodeIssuerPublicNames', () => {
  it('a person\'s code names them by their public Commons name, and nothing else', async () => {
    const names = await readCodeIssuerPublicNames(fakeDb(), cache, HUMAN_CODE);
    expect(names).toEqual({ kind: 'human', human_display_name: 'Pat Lee' });
  });

  it('a fleet code names the person and the agent that issued it', async () => {
    expect(await readCodeIssuerPublicNames(fakeDb(), cache, FLEET_CODE))
      .toEqual({ kind: 'fleet', human_display_name: 'Pat Lee', issuing_agent_display_name: 'Atlas' });
  });

  it('RED control: no public profile, or a profile that left the Commons, names no one', async () => {
    expect(await readCodeIssuerPublicNames(fakeDb(), cache, PRIVATE_CODE)).toEqual({ kind: 'human' });
    expect(await readCodeIssuerPublicNames(fakeDb(), cache, LEFT_CODE)).toEqual({ kind: 'human' });
  });
});

describe('GET /v1/bootstrap/agent/code names the issuer only for a live code', () => {
  it('a live code carries the public names, and no id, address or balance', async () => {
    const res = await request(app()).get(AGENT_BOOTSTRAP_CODE_CHECK_ROUTE).set('x-provian-token', FLEET_CODE);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'live', issuer: { kind: 'fleet', human_display_name: 'Pat Lee', issuing_agent_display_name: 'Atlas' } });
    const text = JSON.stringify(res.body);
    for (const secret of ['user-pat', 'wallet_aw_atlas', '0xabc', 'private-ish', '12']) expect(text).not.toContain(secret);
  });

  it('RED control: a dead code says nothing about whose it was', async () => {
    const res = await request(app()).get(AGENT_BOOTSTRAP_CODE_CHECK_ROUTE).set('x-provian-token', EXPIRED_CODE);
    expect(res.status).toBe(410);
    expect(res.body.issuer).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('Pat Lee');
  });
});
