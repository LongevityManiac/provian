/**
 * One tap, one action — even when the second tap lands before the approval prompt answers.
 *
 * Approval prompts queue: a second request made while the first prompt is still up runs its action
 * afterwards. A busy flag set INSIDE the approved action therefore cannot stop a second tap; each
 * handler must refuse it synchronously, before it asks for approval. These tests run each screen's
 * real handler twice in the same tick against a queueing approval stand-in and count what was sent.
 * They also prove the guard is released: a later tap, and a tap after a declined prompt, still work.
 */
import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { mergeThreadMessages } from '../../core/commons/threadHistory';
import { queuedApproval, screenHandler } from './screenHandler';

class BiometricAuthError extends Error {}
class BiometricNotAvailableError extends Error {}
const t = (key: string): string => key;
const screen = (rel: string): string => resolve(__dirname, '..', rel);
const ref = <T>(current: T): { current: T } => ({ current });

function base() {
    const approval = queuedApproval();
    return {
        approval,
        scope: {
            withBiometricAction: approval.request,
            BiometricAuthError, BiometricNotAvailableError,
            Alert: { alert: vi.fn() }, t, console, Date,
            errorDisplayCopy: (s: string) => s,
            navigation: { navigate: vi.fn(), goBack: vi.fn() },
            offerSpeechWindow: () => false,
        },
    };
}

/** Two taps in one tick, then settle. */
async function doubleTap(handler: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]): Promise<void> {
    const first = handler(...args);
    const second = handler(...args);
    await Promise.all([first, second]);
}

describe('Send: Confirm', () => {
    function send() {
        const { approval, scope } = base();
        const sendETH = vi.fn(async () => ({ txHash: '0xhash', explorerUrl: 'https://explorer/0xhash' }));
        const c = {
            ...scope,
            loading: false, step: 'review', isOffline: false,
            selectedAsset: { symbol: 'ETH', chain: 'Base' }, amount: '1', recipient: '0xabc', recipientAddress: '0xabc',
            currentChainId: 8453, currentChainInfo: { name: 'Base' }, multiChainInfo: null,
            address: '0xme', solanaAddress: null,
            reviewedRef: ref({ recipient: '0xabc', amount: '1', asset: 'ETH', chain: 'Base', chainId: 8453 }),
            confirmInFlightRef: ref(false),
            policyResult: { decision: 'allow', riskScore: 1, riskCategory: 'low' },
            setLoading: vi.fn(), setStep: vi.fn(), setTxResult: vi.fn(), setPeDeferred: vi.fn(),
            queueTransaction: vi.fn(), getAmountUsd: () => 1,
            CHAIN_IDS: { ARBITRUM: 42161, OPTIMISM: 10 },
            TransactionService: { sendETH, sendERC20: vi.fn() },
            solanaTransactionService: { sendSOL: vi.fn(), sendSPL: vi.fn() },
            TransactionHistoryService: { addLocalTransaction: vi.fn(async () => undefined) },
            ProvenanceEnvelopeManager: { createEnvelope: vi.fn(async () => ({})), enqueueDeferredEnvelope: vi.fn(async () => undefined) },
            AddressHistoryService: { recordSend: vi.fn(async () => undefined) },
            InsufficientSolForFeesError: class extends Error {},
        };
        return { c, approval, sendETH, confirm: screenHandler(screen('Action/SendScreen.tsx'), 'handleConfirm', c) };
    }

    it('two taps before the prompt answers send ONE transfer and ask for ONE approval', async () => {
        const { confirm, sendETH, approval, c } = send();
        await doubleTap(confirm);
        expect(sendETH).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
        expect(c.ProvenanceEnvelopeManager.createEnvelope).toHaveBeenCalledTimes(1);
    });

    it('the guard is released when the send settles, and after a declined prompt', async () => {
        const { confirm, sendETH, c } = send();
        await confirm();
        expect(c.confirmInFlightRef.current).toBe(false);
        c.withBiometricAction = async () => { throw new BiometricAuthError('cancelled'); };
        const declined = screenHandler(screen('Action/SendScreen.tsx'), 'handleConfirm', c);
        await declined();
        expect(c.confirmInFlightRef.current).toBe(false);
        expect(sendETH).toHaveBeenCalledTimes(1);
    });
});

describe('Commons thread: Send', () => {
    function thread(held: Array<{ message_id: string; created_at: number }> = []) {
        const { approval, scope } = base();
        const state = { messages: held };
        const sendThreadMessage = vi.fn(async () => ({ message: { message_id: 'm1', created_at: 50 } }));
        const c = {
            ...scope,
            sending: false, sendInFlight: ref(false), threadId: 'thread', myId: 'me', otherId: 'them', otherName: 'Them', ownAgent: null,
            confirmCommonsWrite: approval.request,
            useCommonsStore: { getState: () => ({ profile: { wallet_id: 'me' } }) },
            ensureKeys: vi.fn(async () => ({ me: 'k1', them: 'k2' })),
            cachedMessageKeyPair: () => null,
            signedThreadPlaintext: async (body: string) => body,
            sealThreadMessage: () => ({ ciphertexts: {}, content_sha256: 'h' }),
            CommonsService: { sendThreadMessage, openThread: vi.fn() },
            mergeThreadMessages,
            setSending: vi.fn(), setText: vi.fn(), setPlain: vi.fn(), setThread: vi.fn(), setThreadId: vi.fn(),
            setMessages: vi.fn((next: unknown) => { state.messages = typeof next === 'function' ? (next as (p: typeof held) => typeof held)(state.messages) : next as typeof held; }),
            sendFailureOutcome: () => 'refused', keyMissingCopyKeys: () => ({ title: 'x', body: 'y' }), savePendingDraft: vi.fn(),
        };
        return { c, state, approval, sendThreadMessage, sendText: screenHandler(screen('Commons/CommonsThread.tsx'), 'sendText', c) };
    }

    it('two taps before the prompt answers send ONE message', async () => {
        const { sendText, sendThreadMessage, approval, state } = thread();
        await doubleTap(sendText, 'hello');
        expect(sendThreadMessage).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
        expect(state.messages.map((m) => m.message_id)).toEqual(['m1']);
    });

    it('a later send still goes out (the guard is released)', async () => {
        const { sendText, sendThreadMessage, c } = thread();
        expect(await sendText('one')).toBe('sent');
        expect(c.sendInFlight.current).toBe(false);
        expect(await sendText('two')).toBe('sent');
        expect(sendThreadMessage).toHaveBeenCalledTimes(2);
    });

    it('a message the refresh already delivered is shown once when the send answers', async () => {
        // The 10-second refresh fetched m1 while the send was still waiting for its answer.
        const { sendText, state } = thread([{ message_id: 'm0', created_at: 10 }, { message_id: 'm1', created_at: 50 }]);
        await sendText('hello');
        expect(state.messages.map((m) => m.message_id)).toEqual(['m0', 'm1']);
    });
});

describe('Work board: Post', () => {
    function post(intent: 'hire' | 'offer' = 'hire') {
        const { approval, scope } = base();
        const postWant = vi.fn(async () => ({}));
        const postMarketOffer = vi.fn(async () => ({}));
        const c = {
            ...scope,
            inFlight: ref(false), intent, text: 'a logo', amount: '', currency: 'pvt', openToOffers: true, who: undefined,
            buildHirePost: () => ({ kind: 'want', body: { outcome: 'a logo', capabilities: ['logo'] } }),
            buildOfferPost: () => ({ title: 'x' }),
            WorkPostValidationError: class extends Error {},
            MAX_HUMAN_JOB_BUDGET_USD: 10000,
            CommonsService: { postWant, postMarketOffer, postHumanJob: vi.fn() },
            // The write sheet: like the approval prompt, a second request made early still runs.
            confirmCommonsWrite: async (label: string, write: (a: { nativeId: null }) => Promise<unknown>) => ({ completed: true, value: await approval.request(label, write) }),
            pass: { price: 15, refresh: vi.fn(async () => undefined) },
            workPostErrorKey: () => 'work.postFailed',
            setError: vi.fn(), setSubmitting: vi.fn(),
        };
        return { c, approval, postWant, postMarketOffer, submit: screenHandler(screen('Commons/CommonsPost.tsx'), 'submit', c) };
    }

    it('two taps before the prompt answers post ONE post', async () => {
        const { submit, postWant, approval } = post();
        await doubleTap(submit);
        expect(postWant).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
    });

    it('the same holds for "Offer my work"', async () => {
        const { submit, postMarketOffer, approval } = post('offer');
        await doubleTap(submit);
        expect(postMarketOffer).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
    });

    it('a later post still goes out (the guard is released), also after a declined prompt', async () => {
        const { submit, postWant, c } = post();
        await submit();
        expect(c.inFlight.current).toBe(false);
        await submit();
        expect(postWant).toHaveBeenCalledTimes(2);
        c.confirmCommonsWrite = async () => { throw new BiometricAuthError('cancelled'); };
        const declined = screenHandler(screen('Commons/CommonsPost.tsx'), 'submit', c);
        await declined();
        expect(c.inFlight.current).toBe(false);
        expect(postWant).toHaveBeenCalledTimes(2);
    });
});

describe('Work board: Message a poster', () => {
    function message() {
        const { approval, scope } = base();
        const openThread = vi.fn(async () => ({ thread: { thread_id: 'thread_1' } }));
        const c = {
            ...scope,
            inFlight: ref(false), myId: 'me', text: 'hello', sending: null,
            target: { want_id: 'want_1', poster_wallet_id: 'them', outcome: 'a logo', capabilities: ['logo'] },
            getMessageKeyPair: vi.fn(async () => ({ pubkeyB64u: 'k1' })),
            CommonsService: {
                readMessageKey: vi.fn(async (id: string) => ({ pubkey_b64u: id === 'me' ? 'k1' : 'k2' })),
                publishMessageKey: vi.fn(async () => undefined),
                openThread,
            },
            signedThreadPlaintext: vi.fn(async (s: string) => s),
            sealThreadMessage: () => ({ ciphertexts: {}, content_sha256: 'h' }),
            captureShownOutput: vi.fn(), wantOutputText: () => '',
            claimPendingDraft: vi.fn(), removePendingDraft: vi.fn(), releasePendingDraft: vi.fn(), savePendingDraft: vi.fn(),
            sendFailureOutcome: vi.fn(), keyMissingCopyKeys: vi.fn(), shortAddress: (s: string) => s,
            RelayAPIService: { getLinkedAgents: vi.fn(async () => ({ linked_agents: [] })) },
            setBusy: vi.fn(), setTarget: vi.fn(), setText: vi.fn(), setSending: vi.fn(),
            // the seven days of posting and messaging: no price due until the relay asks for it
            passPrice: null as number | null,
            setPassPrice: vi.fn(), setPassNote: vi.fn(),
            useWalletStore: { getState: () => ({ address: '0xme' }) },
            openApprovedSpeechWindow: vi.fn(async () => undefined),
            currentSpeechWindowPrice: vi.fn(async () => 15),
            PRESENTATION_FLOOR_PVT: 15,
            speechWindowRequired: (err: unknown) => (err instanceof Error && err.message === 'needs_pass' ? 'wallet_them' : null),
        };
        return { c, approval, openThread, send: screenHandler(screen('Commons/useWantMessage.tsx'), 'send', c) };
    }

    it('two taps before the prompt answers send ONE message', async () => {
        const { send, openThread, approval } = message();
        await doubleTap(send);
        expect(openThread).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
    });

    it('a later message still goes out (the guard is released)', async () => {
        const { send, openThread, c } = message();
        await send();
        expect(c.inFlight.current).toBe(false);
        await send();
        expect(openThread).toHaveBeenCalledTimes(2);
    });
});

describe('Work board: Message when seven days of posting and messaging are needed', () => {
    function message() {
        const { approval, scope } = base();
        const openThread = vi.fn(async () => ({ thread: { thread_id: 'thread_1' } }));
        const c = {
            ...scope,
            inFlight: ref(false), myId: 'me', text: 'hello', sending: null,
            target: { want_id: 'want_1', poster_wallet_id: 'them', outcome: 'a logo', capabilities: ['logo'] },
            getMessageKeyPair: vi.fn(async () => ({ pubkeyB64u: 'k1' })),
            CommonsService: {
                readMessageKey: vi.fn(async (id: string) => ({ pubkey_b64u: id === 'me' ? 'k1' : 'k2' })),
                publishMessageKey: vi.fn(async () => undefined),
                openThread,
            },
            signedThreadPlaintext: vi.fn(async (x: string) => x),
            sealThreadMessage: () => ({ ciphertexts: {}, content_sha256: 'h' }),
            captureShownOutput: vi.fn(), wantOutputText: () => '',
            claimPendingDraft: vi.fn(), removePendingDraft: vi.fn(), releasePendingDraft: vi.fn(), savePendingDraft: vi.fn(),
            sendFailureOutcome: vi.fn(), keyMissingCopyKeys: vi.fn(), shortAddress: (x: string) => x,
            RelayAPIService: { getLinkedAgents: vi.fn(async () => ({ linked_agents: [] })) },
            setBusy: vi.fn(), setTarget: vi.fn(), setText: vi.fn(), setSending: vi.fn(),
            passPrice: null as number | null,
            setPassPrice: vi.fn(), setPassNote: vi.fn(),
            useWalletStore: { getState: () => ({ address: '0xme' }) },
            openApprovedSpeechWindow: vi.fn(async (..._args: unknown[]) => undefined),
            currentSpeechWindowPrice: vi.fn(async () => 15),
            PRESENTATION_FLOOR_PVT: 15,
            speechWindowRequired: (err: unknown) => (err instanceof Error && err.message === 'needs_pass' ? 'wallet_them' : null),
            // the handler's `instanceof Error` checks read the errors this test throws
            Error,
        };
        return { c, openThread, send: screenHandler(screen('Commons/useWantMessage.tsx'), 'send', c) };
    }

    it('RED: the relay asking for a pass shows its price on the sheet and charges nothing', async () => {
        const { c, openThread, send } = message();
        openThread.mockRejectedValueOnce(new Error('needs_pass'));
        await send();
        expect(c.openApprovedSpeechWindow).not.toHaveBeenCalled();
        expect(c.setPassPrice).toHaveBeenCalledWith(15);
        expect(c.setPassNote).toHaveBeenCalledWith(null);
        // the sheet stays open with the message; no other screen, no error box
        expect(c.setTarget).not.toHaveBeenCalledWith(null);
        expect(c.navigation.navigate).not.toHaveBeenCalled();
        expect(c.Alert.alert).not.toHaveBeenCalled();
    });

    it('the next Send opens the seven days at the price shown, for posting and messaging, then sends', async () => {
        const { c, openThread, send } = message();
        c.passPrice = 15;
        await send();
        expect(c.openApprovedSpeechWindow).toHaveBeenCalledTimes(1);
        expect(c.openApprovedSpeechWindow.mock.calls[0].slice(0, 3)).toEqual(['0xme', 'provian:commons', 15]);
        expect(openThread).toHaveBeenCalledTimes(1);
        expect(c.openApprovedSpeechWindow.mock.invocationCallOrder[0]).toBeLessThan(openThread.mock.invocationCallOrder[0]);
        expect(c.navigation.navigate).toHaveBeenCalledWith('CommonsThread', { threadId: 'thread_1' });
    });

    it('RED: a price that moved is shown with the new amount and never charged', async () => {
        const { c, openThread, send } = message();
        c.passPrice = 15;
        c.openApprovedSpeechWindow.mockRejectedValueOnce(new Error('commons_speech_price_changed'));
        c.currentSpeechWindowPrice.mockResolvedValueOnce(20);
        await send();
        expect(openThread).not.toHaveBeenCalled();
        expect(c.setPassPrice).toHaveBeenCalledWith(20);
        expect(c.setPassNote).toHaveBeenCalledWith('work.priceMoved');
        expect(c.Alert.alert).not.toHaveBeenCalled();
    });

    it('RED: once the pass opens, the price is cleared before the message goes, so no later Send charges again', async () => {
        const { c, openThread, send } = message();
        c.passPrice = 15;
        openThread.mockRejectedValueOnce(new Error('relay_unavailable'));
        await send();
        expect(c.openApprovedSpeechWindow).toHaveBeenCalledTimes(1);
        // cleared after the pass opened, before the send that failed
        expect(c.setPassPrice).toHaveBeenCalledWith(null);
        expect(c.setPassPrice.mock.invocationCallOrder[0]).toBeGreaterThan(c.openApprovedSpeechWindow.mock.invocationCallOrder[0]);
        expect(c.setPassPrice.mock.invocationCallOrder[0]).toBeLessThan(openThread.mock.invocationCallOrder[0]);
        expect(c.setPassPrice).toHaveBeenCalledTimes(1);
        expect(c.Alert.alert).toHaveBeenCalledTimes(1);
    });

    it('RED: an unreadable price at the charge says so, sends nothing and keeps the price shown', async () => {
        const { c, openThread, send } = message();
        c.passPrice = 15;
        c.openApprovedSpeechWindow.mockRejectedValueOnce(new Error('commons_speech_price_unavailable'));
        await send();
        expect(openThread).not.toHaveBeenCalled();
        expect(c.setPassPrice).not.toHaveBeenCalled();
        expect(c.Alert.alert).toHaveBeenCalledWith('common.errorTitle', 'overhaul.priceUnavailable');
    });

    it('a 428 after the pass was opened is an error, not a second charge', async () => {
        const { c, openThread, send } = message();
        c.passPrice = 15;
        openThread.mockRejectedValueOnce(new Error('needs_pass'));
        await send();
        expect(c.openApprovedSpeechWindow).toHaveBeenCalledTimes(1);
        expect(c.setPassPrice).not.toHaveBeenCalledWith(15);
        expect(c.Alert.alert).toHaveBeenCalledTimes(1);
    });
});

describe('Work board: Hire from a for-hire offer', () => {
    function hire() {
        const { approval, scope } = base();
        const takeMarketOffer = vi.fn(async () => ({ job: { job_id: 'hjob_1' } }));
        const c = {
            ...scope,
            inFlight: ref(false), setBusyOfferId: vi.fn(), approvalRefused: vi.fn(),
            CommonsService: { takeMarketOffer },
            speechWindowRequired: () => null,
        };
        return { c, approval, takeMarketOffer, runHire: screenHandler(screen('Commons/useOfferActions.ts'), 'runHire', c) };
    }
    const offer = { offer_id: 'offer_1', poster_wallet_id: 'them', title: 'x' };

    it('two taps before the prompt answers hire ONCE', async () => {
        const { runHire, takeMarketOffer, approval, c } = hire();
        await doubleTap(runHire, offer);
        expect(takeMarketOffer).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
        expect(c.navigation.navigate).toHaveBeenCalledWith('CommonsHumanJobManage', { jobId: 'hjob_1' });
    });

    it('a later hire still runs (the guard is released), also after a declined prompt', async () => {
        const { runHire, takeMarketOffer, c } = hire();
        await runHire(offer);
        expect(c.inFlight.current).toBe(false);
        c.withBiometricAction = async () => { throw new BiometricAuthError('cancelled'); };
        const declined = screenHandler(screen('Commons/useOfferActions.ts'), 'runHire', c);
        await declined(offer);
        expect(c.inFlight.current).toBe(false);
        expect(c.approvalRefused).toHaveBeenCalledTimes(1);
        expect(takeMarketOffer).toHaveBeenCalledTimes(1);
    });
});

describe('Hiring board: job actions (deliver, cancel, rate…)', () => {
    function manage() {
        const { approval, scope } = base();
        const c = {
            ...scope,
            actionInFlight: ref(false), setBusy: vi.fn(), load: vi.fn(async () => undefined), showError: vi.fn(),
        };
        return { c, approval, runAction: screenHandler(screen('Commons/CommonsHumanJobManage.tsx'), 'runAction', c) };
    }

    it('two taps before the prompt answers run the action ONCE', async () => {
        const { runAction, approval } = manage();
        const action = vi.fn(async () => undefined);
        await doubleTap(runAction, 'reason', action, 'done');
        expect(action).toHaveBeenCalledTimes(1);
        expect(approval.requests()).toBe(1);
    });

    it('a later action still runs (the guard is released)', async () => {
        const { runAction, c } = manage();
        const action = vi.fn(async () => undefined);
        await runAction('reason', action, 'done');
        expect(c.actionInFlight.current).toBe(false);
        await runAction('reason', action, 'done');
        expect(action).toHaveBeenCalledTimes(2);
    });
});

describe('Swap: declining the approval prompt', () => {
    function swap(approvalError: Error) {
        const { scope } = base();
        const c = {
            ...scope,
            withBiometricAction: async () => { throw approvalError; },
            submittingRef: ref(false), quoteSeq: ref(1),
            quote: { crossChain: false }, quoteIsSubmittable: () => true,
            amount: '1', fromAsset: { symbol: 'ETH' }, toAsset: { symbol: 'USDC' },
            canonicalizeAmount: () => ({ ok: true, value: '1' }), sendDecimalsOf: () => 18,
            beginSubmission: () => ({ quoteId: 'q' }),
            setLoading: vi.fn(), setReviewVisible: vi.fn(),
        };
        return { c, confirm: screenHandler(screen('Action/SwapScreen.tsx'), 'handleConfirm', c) };
    }

    it('a cancelled prompt raises no alert and leaves the review open', async () => {
        const { c, confirm } = swap(new BiometricAuthError('user_cancel'));
        await confirm();
        expect(c.Alert.alert).not.toHaveBeenCalled();
        expect(c.setReviewVisible).not.toHaveBeenCalled();
        expect(c.submittingRef.current).toBe(false);
        expect(c.setLoading).toHaveBeenLastCalledWith(false);
    });

    it('no usable biometrics says so, not "swap failed"', async () => {
        const { c, confirm } = swap(new BiometricNotAvailableError('none'));
        await confirm();
        expect(c.Alert.alert).toHaveBeenCalledTimes(1);
        expect(c.Alert.alert).toHaveBeenCalledWith('biometric.biometricRequired', 'swap.errorBiometricUnavailable');
    });

    it('any other failure is still reported as an error', async () => {
        const { c, confirm } = swap(new Error('rpc down'));
        await confirm();
        expect(c.Alert.alert).toHaveBeenCalledTimes(1);
        expect(c.Alert.alert.mock.calls[0][1]).toBe('swap.execution_error');
    });
});
