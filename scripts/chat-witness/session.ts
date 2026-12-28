/**
 * One chat screen's capture, outside the app: the same modules the chat screen wires (session state
 * machine, navigation gate, turn watcher verdicts, record emitter), fed by a live provider page in
 * Chrome instead of a WebView. Each `wire` below is the chat screen's own handler, line for line
 * (src/screens/Chat/ChatWebViewScreen.tsx); only the WebView and React plumbing around them differ.
 * The app is always on screen here, so its state is 'active'.
 *
 * A record is what the emitter hands to the envelope manager: one `ai_conversation` PE. The check
 * counts them; nothing is signed or sent.
 */
import { MobileSessionStateMachine, type MachineInput, type MachineOutput } from '../../src/core/capture/MobileSessionStateMachine';
import { NavigationGate, effectOfWatcherMessage, navigationMayRevive, pathOfUrl, stepForKeyboard } from '../../src/core/capture/chatScreenSignals';
import { parseTurnWatcherMessage, buildTurnWatcherScript, type TurnWatcherMessage } from '../../src/core/capture/turnMarkers';
import { buildInjectedScript, type SupportedProvider } from '../../src/core/capture/injectedScript';
import { createOnMessageHandler } from '../../src/core/capture/onMessage';
import { ChatPEEmitter } from '../../src/core/capture/ChatPEEmitter';
import { FingerprintCache } from '../../src/core/capture/FingerprintCache';
import { providerContextFromUrl } from '../../src/core/capture/providerContext';

const APP_STATE = 'active';
const TICK_INTERVAL_MS = 1_000;

export interface SessionLog {
  records: number;
  emissions: number;
  turnsAdded: number;
  keyboardInputs: number;
  chatgptPath?: 'local' | 'created' | 'other';
  markerVerdicts: Array<Extract<TurnWatcherMessage, { t: 'marker_health' }>>;
  authFormVisible: boolean;
}

export class ChatCaptureSession {
  readonly log: SessionLog = { records: 0, emissions: 0, turnsAdded: 0, keyboardInputs: 0, markerVerdicts: [], authFormVisible: false };
  private readonly machine = new MobileSessionStateMachine();
  private readonly emitter: ChatPEEmitter;
  private readonly gate: NavigationGate;
  private readonly metricsOnMessage = createOnMessageHandler();
  private lastUrl: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pendingEmits: Array<Promise<unknown>> = [];

  constructor(readonly provider: SupportedProvider, startUrl: string) {
    const memory = new Map<string, string>();
    this.emitter = new ChatPEEmitter({
      fingerprintCache: new FingerprintCache({ storage: { getItem: async (k: string) => memory.get(k) ?? null, setItem: async (k: string, v: string) => { memory.set(k, v); }, removeItem: async (k: string) => { memory.delete(k); } } as never }),
      envelopeManager: { createEnvelope: async () => { this.log.records += 1; return { envelope_id: `check-${this.log.records}` } as never; } },
      log: () => undefined,
    });
    this.gate = new NavigationGate({
      step: input => this.step(input),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    this.lastUrl = startUrl;
  }

  /** What the WebView injects after each page load. */
  injectedScript(): string { return buildInjectedScript(this.provider) + buildTurnWatcherScript(this.provider); }

  start(): void { this.timer = setInterval(() => this.step({ t: 'tick', ts: Date.now() }), TICK_INTERVAL_MS); }

  private step(input: MachineInput): void {
    const outputs: MachineOutput[] = this.machine.step(input);
    if (input.t !== 'tick' && process.env.CHAT_WITNESS_TRACE) process.stderr.write(`  [${this.provider}] step ${JSON.stringify(input).slice(0, 160)}\n`);
    if (outputs.length === 0) return;
    if (process.env.CHAT_WITNESS_TRACE) for (const o of outputs) process.stderr.write(`  [${this.provider}] EMIT ${o.t} session=${o.sessionId} inputs=${o.inputEventCount} turns=${o.turnCount}\n`);
    this.log.emissions += outputs.length;
    this.pendingEmits.push(this.emitter.handleEmissions(outputs).catch(() => undefined));
  }

  /** The screen's onNavigationStateChange. */
  onNavigation(url: string): void {
    if (process.env.CHAT_WITNESS_TRACE) process.stderr.write(`  [${this.provider}] nav ${url.slice(0, 120)}\n`);
    this.lastUrl = url;
    if (!navigationMayRevive(APP_STATE)) return;
    this.gate.navigate(providerContextFromUrl(url), pathOfUrl(url), Date.now());
  }

  /** The screen's onMessage (iOS: no media gate). */
  onPageMessage(raw: string): void {
    const msg = parseTurnWatcherMessage(raw, this.provider);
    if (msg && process.env.CHAT_WITNESS_TRACE) process.stderr.write(`  [${this.provider}] page ${raw.slice(0, 160)}\n`);
    if (!msg) { this.metricsOnMessage({ nativeEvent: { data: raw } } as never); return; }
    // Track only the shape of a new ChatGPT thread, never the thread identifier.
    if (this.provider === 'chatgpt' && msg.t === 'path_change') {
      this.log.chatgptPath = msg.path.startsWith('/c/local-') ? 'local'
        : this.log.chatgptPath === 'local' && msg.created && /^\/c\/[0-9a-f-]{8,}/.test(msg.path)
          ? 'created' : 'other';
    }
    if (msg.t === 'turns_added') this.log.turnsAdded += 1;
    if (msg.t === 'marker_health') this.log.markerVerdicts.push(msg);
    const effect = effectOfWatcherMessage(msg, APP_STATE, Date.now());
    if (effect.authFormVisible !== undefined) this.log.authFormVisible = effect.authFormVisible;
    if (effect.step) this.gate.input(effect.step);
    if (effect.pathVerdict) this.gate.verdict(effect.pathVerdict.path, effect.pathVerdict.created, effect.pathVerdict.kept);
  }

  /** The screen's Keyboard keyboardDidShow listener. */
  onKeyboardShown(): void {
    const step = stepForKeyboard({ url: this.lastUrl, authFormVisible: this.log.authFormVisible, appState: APP_STATE }, Date.now());
    if (!step) return;
    this.log.keyboardInputs += 1;
    this.gate.input(step);
  }

  /** The screen unmounting: the session ends and its record is made. */
  async shutdown(): Promise<SessionLog> {
    if (this.timer) clearInterval(this.timer);
    this.gate.release();
    this.step({ t: 'shutdown', ts: Date.now() });
    await Promise.all(this.pendingEmits);
    return this.log;
  }
}
