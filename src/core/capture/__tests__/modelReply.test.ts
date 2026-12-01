import { describe, it, expect } from 'vitest';
import { createOnMessageHandler } from '../onMessage';
import { MetricsBuffer, type BufferedMetric } from '../MetricsBuffer';
import { chatModelUsage } from '../ChatPEEmitter';
import { buildInjectedScript } from '../injectedScript';

const reply = (r: Partial<NonNullable<BufferedMetric['modelReply']>>): BufferedMetric => ({
  provider: 'claude', surface: 'mobile_wrapper', receivedAtMs: 1, turnCount: 0, charCount: 0, imageCount: 0, videoSeconds: 0,
  modelReply: { model: null, inputTokens: null, outputTokens: null, ...r },
});

describe('in-app chat model replies', () => {
  it('the injected script posts only the model id and token counts of a reply', () => {
    const js = buildInjectedScript('chatgpt');
    expect(() => new Function(js)).not.toThrow();
    expect(js).toContain("t: 'model_reply'");
    // Nothing in the posted object can carry reply text.
    expect(js).toMatch(/postMessage\(JSON\.stringify\(\{ v: 1, t: 'model_reply', provider: PROVIDER, model: model, inputTokens: inTok, outputTokens: outTok \}\)\)/);
  });

  it('a model_reply message reaches the buffer; RED: a malformed model id or a foreign provider does not', () => {
    const buffer = new MetricsBuffer();
    const drops: string[] = [];
    const on = createOnMessageHandler({ buffer, now: () => 5, onDrop: r => drops.push(r) });
    on({ nativeEvent: { data: JSON.stringify({ v: 1, t: 'model_reply', provider: 'claude', model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 3 }) } });
    on({ nativeEvent: { data: JSON.stringify({ v: 1, t: 'model_reply', provider: 'claude', model: 'has spaces and text', inputTokens: 'x' }) } });
    on({ nativeEvent: { data: JSON.stringify({ v: 1, t: 'model_reply', provider: 'not-a-provider', model: 'm1' }) } });
    const got = buffer.drain();
    expect(got).toHaveLength(1);
    expect(got[0].modelReply).toEqual({ model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 3 });
    expect(drops).toEqual(['schema-mismatch', 'provider-not-in-catalog']);
  });

  it('session usage lists every model and totals tokens only when every reply named them', () => {
    expect(chatModelUsage([reply({ model: 'a', inputTokens: 5, outputTokens: 1 }), reply({ model: 'b', inputTokens: 7, outputTokens: 2 })]))
      .toEqual({ models: ['a', 'b'], input_tokens: 12, output_tokens: 3 });
    // RED: one reply without counts makes the total unknown, never a partial sum.
    expect(chatModelUsage([reply({ model: 'a', inputTokens: 5, outputTokens: 1 }), reply({ model: 'a' })]))
      .toEqual({ models: ['a'], input_tokens: null, output_tokens: null });
    expect(chatModelUsage([{ ...reply({}), modelReply: undefined }])).toBeNull();
  });
});
