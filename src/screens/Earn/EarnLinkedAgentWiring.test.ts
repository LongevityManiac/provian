import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const hub = readFileSync(`${root}/src/screens/Earn/EarnHubScreen.tsx`, 'utf8');
const connections = readFileSync(`${root}/src/core/earn/earningConnections.ts`, 'utf8');
const detail = readFileSync(`${root}/src/screens/Earn/EarnSurfaceDetailScreen.tsx`, 'utf8');
const agentHub = readFileSync(`${root}/src/screens/Agent/AgentHubScreen.tsx`, 'utf8');
const relay = readFileSync(`${root}/provian-backend/src/server.ts`, 'utf8');

describe(' linked-agent truth wiring', () => {
    it('Earn hub and detail resolve the cheap identity view before rich enrichment', () => {
        expect(hub).toContain('refreshEarningConnections(address)');
        expect(connections).toContain('getLinkedAgentIdentities({ throwOnError: true })');
        expect(detail).toContain('getLinkedAgentIdentities({ throwOnError: true })');
        expect(connections.indexOf('getLinkedAgentIdentities({ throwOnError: true })'))
            .toBeLessThan(connections.indexOf('getLinkedAgents({ throwOnError: true })'));
        expect(detail.indexOf('getLinkedAgentIdentities({ throwOnError: true })'))
            .toBeLessThan(detail.indexOf('getLinkedAgents({ throwOnError: true })'));
    });

    it('RED: agent screens never turn a failed linked-agent read into []', () => {
        expect(connections).not.toContain("getLinkedAgents().catch(() => ({ linked_agents: [] }))");
        expect(detail).not.toContain("getLinkedAgents().catch(() => ({ linked_agents: [] }))");
        expect(agentHub).toContain('getLinkedAgents({ throwOnError: true })');
    });

    it('coalesces rich Agent Hub loads on the shared app refresh triggers', () => {
        expect(agentHub).toContain('if (loadInFlight.current) return loadInFlight.current;');
        expect(agentHub).toContain('subscribeAppRefresh(() => { void loadData(); })');
        expect(agentHub).not.toContain('setInterval(loadData');
    });

    it('the relay identity response exits before PE-count enrichment', () => {
        const routeStart = relay.indexOf("app.get('/v1/relay/agent/sessions'");
        const identityExit = relay.indexOf("if (req.query.view === 'identity')", routeStart);
        const enrichment = relay.indexOf('const linked_agents = await Promise.all', routeStart);
        expect(routeStart).toBeGreaterThanOrEqual(0);
        expect(identityExit).toBeGreaterThan(routeStart);
        expect(enrichment).toBeGreaterThan(identityExit);
    });
});
