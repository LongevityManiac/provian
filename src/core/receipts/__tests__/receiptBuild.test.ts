/** What a drafted receipt holds, what it leaves out and what hiding a line leaves behind. */
import { describe, expect, it } from 'vitest';
import { receiptLineLeafOf, receiptPrivateAad, receiptShapeError } from '../../meter/receipt-wire';
import {
    actsNotAnchored, addNote, draftReceipt, fromBase64Url, groupWork, hiddenCount, lineOf, openReceiptText, projectsIn, receiptLink, receiptWitnessOf,
    removeNote, sealDraft, setHidden, setNames, toBase64Url, type DraftRequest, type OpenBatches, type ReceiptState,
} from '../receiptBuild';
import { rehearse } from '../receiptPublish';
import { DEVICE, NOW, person, REPO, START, USER, WINDOW } from './receiptTestkit';

const ADDRESS = `0x${'AB'.repeat(20)}`;
async function draft(request: Partial<DraftRequest> = {}, open: OpenBatches | null = null, verified = true): Promise<ReceiptState> {
    const who = await person({ verified });
    return draftReceipt({ collected: await who.collect(), request: { ...WINDOW, ...request }, address: ADDRESS, actorId: USER, open, now: NOW });
}
const kinds = (s: ReceiptState): string[] => s.lines.map((l, i) => {
    const line = lineOf(l, i + 1, s.acts);
    return line.kind === 'work' ? `${line.witness} ${line.action_type} ${line.count}` : line.kind;
});

describe('drafting', () => {
    it('groups the person\'s own acts by witness and type and says what it left out', async () => {
        const s = await draft();
        expect(kinds(s)).toEqual(['device ai_conversation 5', 'relay service:github_commit 1', 'measure']);
        expect(s.left_out).toEqual([{ reason: 'not_sent_yet', count: 1 }, { reason: 'other_account', count: 1 }]);
        expect(s.issuer).toEqual({ kind: 'person', address: ADDRESS.toLowerCase() });
        expect(lineOf(s.lines[0], 1, s.acts)).toMatchObject({ detail: { models: ['claude-opus-5-6'], measures: { input_tokens: 500, output_tokens: 200 } } });
        expect(actsNotAnchored(s)).toBe(2);
        const receipt = sealDraft(s);
        expect(receiptShapeError(receipt)).toBeNull();
        expect(await rehearse(s, receipt)).toBeNull();
    });

    it('RED: says so when some records, or the list of archived days, could not be read', async () => {
        const collected = await (await person()).collect();
        const unread = (what: string): number | undefined =>
            draftReceipt({ collected: { ...collected, incomplete: [{ what, reason: 'x' }] }, request: WINDOW, address: ADDRESS, actorId: USER, open: null, now: NOW })
                .left_out.find((l) => l.reason === 'unreadable')?.count;
        // As the collector names them.
        for (const what of ['archive: the list of your days', `archive day hw_1 2026-12-30`, `pe ${DEVICE}#1`, 'received pe_1', 'mailbox: PEs sealed to you waiting on the relay']) {
            expect(unread(what)).toBe(1);
        }
        // Control: a missing private detail takes no act off the receipt.
        expect(unread(`detail of pe ${DEVICE}#1`)).toBeUndefined();
    });

    it('RED: an act of another account, or one whose batch the relay does not know, never reaches a line', async () => {
        const who = await person();
        const collected = await who.collect();
        const agent = collected.received.find((l) => l.pe.pe_id === 'pe_agent');
        expect(agent?.inclusion?.batch.actor_id).toBe('agent_9');
        const s = await draft({}, { missing: new Set([who.batches[1].hash]), found: new Map() });
        expect(kinds(s)[0]).toBe('device ai_conversation 3');
        expect(s.left_out).toContainEqual({ reason: 'batch_no_longer_held', count: 2 });
        // Control: put on a line anyway, the agent's act fails the published verifier.
        if (agent?.inclusion == null) throw new Error('no agent act');
        const forced: ReceiptState = {
            ...s, batches: [...s.batches, { ...agent.inclusion.batch, acts_root: agent.inclusion.acts_root }],
            acts: [...s.acts, { batch: s.batches.length, act: { ...s.acts[0].act, pe_hash: agent.pe.pe_hash }, act_proof: [], usage: null }],
        };
        const bad = { ...forced, lines: groupWork(forced.acts, forced.acts.map((_, at) => ({ at, witness: 'device' as const }))) };
        expect(await rehearse(bad, sealDraft(bad))).toMatchObject({ code: 'WOULD_NOT_VERIFY', detail: 'act_of_another_account' });
    });

    it('work from before proof was on is only a measure, never proven', async () => {
        const s = await draft();
        const measure = lineOf(s.lines[2], 3, s.acts);
        expect(measure).toMatchObject({ kind: 'measure', witness: 'recorder', from_ms: START - 1_000, measures: { sessions: 1, active_ms: 90_000 }, models: ['claude-sonnet-5-6'] });
        expect(s.acts.some((a) => a.act.pe_id === 'before_proof')).toBe(false);
    });

    it('keeps to the chosen dates and project', async () => {
        const two = await draft({ fromMs: START + 60_000, toMs: START + 120_000 });
        expect(kinds(two)).toEqual(['device ai_conversation 2']);
        expect((await draft({ fromMs: START + 60_000, toMs: START + 60_000 })).scope).toMatchObject({ kind: 'range', from_ms: START + 60_000, to_ms: START + 60_000 });
        const who = await person();
        expect(projectsIn(await who.collect())).toEqual([{ name: REPO, count: 1 }]);
        const project = await draft({ project: REPO });
        expect(kinds(project)).toEqual(['relay service:github_commit 1']);
        expect(project.scope).toMatchObject({ kind: 'project', project_ref: expect.stringMatching(/^prj_[0-9a-f]{32}$/) });
        const milestone = await draft({ milestone: 'First release' });
        expect(milestone.scope).toMatchObject({ kind: 'milestone', milestone_ref: expect.stringMatching(/^mil_[0-9a-f]{32}$/) });
        expect(JSON.stringify(sealDraft(milestone))).not.toContain('First release');
    });

    it('never puts two witnesses in one line, whatever the type', () => {
        const act = (timestamp: number) => ({ batch: 0, act: { action_type: 'chain_transfer', timestamp } as never, act_proof: [], usage: null });
        const lines = groupWork([act(1), act(2), act(3)], [{ at: 0, witness: 'chain' }, { at: 1, witness: 'relay' }, { at: 2, witness: 'chain' }]);
        expect(lines.map((l) => [l.witness, l.acts])).toEqual([['chain', [0, 2]], ['relay', [1]]]);
    });

    it('splits a line at 500 acts and names a witness only where it holds', async () => {
        const s = await draft();
        const many = Array.from({ length: 1_001 }, () => ({ at: 0, witness: 'device' as const }));
        expect(groupWork(s.acts, many).map((l) => l.acts.length)).toEqual([500, 500, 1]);
        const act = s.acts[0].act;
        const report = { ...act, pricing: { ...act.pricing, hardware_witness: { scheme: 'tpm2' } } };
        expect(receiptWitnessOf(report, DEVICE)).toBe('hardware');
        expect(receiptWitnessOf({ ...act, pricing: { ...act.pricing, hardware_witness: { scheme: 'apple', assertion: 'x' } } }, DEVICE)).toBe('device');
        expect(receiptWitnessOf({ ...act, pricing: { metadata: { verified: false } } }, `relay:${USER}`)).toBeNull();
        expect(receiptWitnessOf({ ...act, pricing: { metadata: { verified: true, tx_hash: `0x${'1'.repeat(64)}` } } }, `relay:${USER}`)).toBe('chain');
    });
});

describe('hiding and names', () => {
    it('a hidden line leaves its number and commitment, is counted, and takes its words with it', async () => {
        const s = addNote(setNames(await draft(), { title: 'December', client: 'Dana Ltd' }), 'Only for me');
        const line = lineOf(s.lines[3], 4, s.acts);
        const hidden = setHidden(s, 4, true);
        const receipt = sealDraft(hidden);
        expect(hiddenCount(hidden)).toBe(1);
        expect(receipt.hidden).toEqual([{ n: 4, leaf: receiptLineLeafOf(line) }]);
        expect(receipt.lines_root).toBe(sealDraft(s).lines_root);
        const words = (state: ReceiptState) => openReceiptText(state.link_key, receiptPrivateAad(state.receipt_id), sealDraft(state).private);
        expect(words(hidden)).toEqual({ title: 'December', client: 'Dana Ltd' });
        // Control: shown, the same note is in the part every holder of the link can read.
        expect(words(s)).toEqual({ title: 'December', client: 'Dana Ltd', notes: { 4: 'Only for me' } });
        expect(JSON.stringify(receipt)).not.toMatch(/Dana|December|Only for me/);
        expect(openReceiptText(toBase64Url(new Uint8Array(32)), receiptPrivateAad(s.receipt_id), receipt.private)).toBeNull();
    });

    it('RED: a receipt cannot hide every line, and a recorded line cannot be taken off unseen', async () => {
        const s = await draft();
        const all = s.lines.reduce((x, _, i) => setHidden(x, i + 1, true), s);
        expect(() => sealDraft(all)).toThrow('NOTHING_VISIBLE');
        expect(() => sealDraft(setHidden(all, 1, false))).not.toThrow();
        expect(() => removeNote(s, 1)).toThrow('LINE_NOT_FOUND');
        expect(removeNote(addNote(s, 'x'), 4).lines).toHaveLength(3);
        expect(() => sealDraft(setNames(s, { title: 'x'.repeat(201) }))).toThrow('TEXT_TOO_LONG');
    });

    it('RED: nothing on a receipt changes once its burn is made', async () => {
        const open = { ...await draft(), burn: { tx_hash: '0x1', amount_atomic: '5' } };
        const fixed = { ...open, fixed: true };
        const edits: ((s: ReceiptState) => ReceiptState)[] = [(s) => setNames(s, {}), (s) => setHidden(s, 1, true), (s) => addNote(s, 'hi')];
        for (const edit of edits) {
            expect(() => edit(fixed)).toThrow('receipt_fixed');
            // Control: a draft that took over a saved burn is still open.
            expect(edit(open).burn).toEqual(open.burn);
        }
    });

    it('the link carries the key after the #, and base64url matches Node\'s', async () => {
        const s = await draft();
        expect(receiptLink(s)).toMatch(/^https:\/\/provian\.ai\/receipt\?id=rcp_[0-9a-f]{32}#k=[A-Za-z0-9_-]{43}$/);
        for (let n = 0; n < 40; n += 1) {
            const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
            expect(toBase64Url(bytes)).toBe(Buffer.from(bytes).toString('base64url'));
            expect([...fromBase64Url(toBase64Url(bytes))]).toEqual([...bytes]);
        }
    });
});
