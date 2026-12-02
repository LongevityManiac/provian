/**
 * A proxy-witnessed turn carries the host its request names, so the desktop-chat lane can tell an
 * exchange in a provider's desktop app (Claude's Code tab routed through the proxy) from a CLI's work:
 * the same exchange then mints as its tool turns and never also as a chat.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ProgramProxyTurns, requestHost } from './program-turns';
import { TurnLedger } from '../../turn-ledger';
import { chatCoveredByTurns } from '../llm-session/LLMSessionPlugin';
import type { ModelTurnObservation } from './parse';

const obs = (id: string): ModelTurnObservation => ({
  provider: 'anthropic', protocol: 'anthropic_messages', model: 'm', tokens: null, responseId: id, streamed: false, recognized: true,
  toolCalls: [{ id: 'toolu_' + id, name: 'Bash', input: {} }],
});

describe('the proxy records the host its request names', () => {
  it('reads Claude Code\'s entrypoint from its user agent and Codex\'s originator header; RED: nothing else names a host', () => {
    expect(requestHost({ 'user-agent': 'claude-cli/2.1.330 (external, claude-desktop)' })).toBe('claude-desktop');
    expect(requestHost({ 'user-agent': 'claude-cli/2.1.330 (external, cli, agent-sdk/0.2.0)' })).toBe('cli');
    expect(requestHost({ originator: 'Codex Desktop' })).toBe('codex-desktop');
    expect(requestHost({ originator: 'codex_cli_rs' })).toBe('codex-cli-rs');
    expect(requestHost({ 'user-agent': 'Mozilla/5.0 (external, claude-desktop)' })).toBeNull();
    expect(requestHost({ 'user-agent': 'python-httpx/0.27' })).toBeNull();
    expect(requestHost({})).toBeNull();
  });

  it('a Code-tab turn through the proxy covers the desktop chat of its time (it mints once, as the turn); RED: a CLI\'s proxy turn, or one naming no host, does not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-proxy-host-'));
    const ledger = new TurnLedger(path.join(dir, 'ledger.json'));
    const turns = new ProgramProxyTurns(path.join(dir, 'journal.json'), () => ledger);
    const now = Date.now();
    const ctx = (host: string | null) => ({ start: now, end: now + 10, witness: null, digest: 'sha256:x', host });
    turns.observe('claude', obs('desk'), ctx(requestHost({ 'user-agent': 'claude-cli/2.1.330 (external, claude-desktop)' })));
    expect(turns.drain()).toHaveLength(1);
    expect(chatCoveredByTurns('claude', now - 1000, now + 1000, ledger.turns(), true)).toBe(true);

    const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-proxy-host-'));
    const cliLedger = new TurnLedger(path.join(cliDir, 'ledger.json'));
    const cli = new ProgramProxyTurns(path.join(cliDir, 'journal.json'), () => cliLedger);
    cli.observe('claude', obs('cli'), ctx(requestHost({ 'user-agent': 'claude-cli/2.1.330 (external, cli)' })));
    cli.observe('claude', obs('bare'), ctx(requestHost({})));
    expect(cli.drain()).toHaveLength(2);
    expect(cliLedger.turns().map(t => t.host ?? null)).toEqual(['cli', null]);
    expect(chatCoveredByTurns('claude', now - 1000, now + 1000, cliLedger.turns(), true)).toBe(false);
  });
});
