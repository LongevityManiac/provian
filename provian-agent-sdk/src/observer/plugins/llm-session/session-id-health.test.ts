/**
 * Session-id health: which provider pages are judged, the shapes they report, and the hourly tally.
 *
 * RED controls (permanent, in-suite):
 *   - the catalog as it stood before its URLs were brought current judges the three page shapes
 *     that had silently stopped yielding a session id (Perplexity /session/, Venice /chat/agent/,
 *     ChatGPT /g/<gpt>/c/) as "no session id" — the alert would have fired;
 *   - a fresh-chat page and a settings page with no id are never judged, even under that catalog;
 *   - a shape never carries an id, slug or query from the URL.
 */
import { describe, it, expect, vi } from 'vitest';
import goldenRaw from '../../config/ai-providers.json';
import { validateCatalog, extractSessionId, type ProviderEntry } from './catalog';
import {
  MAX_SHAPES_PER_REPORT,
  SESSION_ID_HEALTH_SCHEMA,
  SESSION_ID_SHAPE_PATTERN,
  SessionIdHealthTally,
  isIdLikeSegment,
  isNonConversationPage,
  judgeConversationPage,
} from './session-id-health';

const parsed = validateCatalog(goldenRaw);
if (!parsed.ok) throw new Error('shipped catalog invalid');
const catalog = parsed.catalog;
const entry = (name: string): ProviderEntry => catalog.providers.find(p => p.provider === name)!;

/** The shipped entry with its extraction regex as it stood before the catalog was brought current. */
const before = (name: string, regex: string): ProviderEntry => ({
  ...entry(name),
  session_id_extraction: { regex, group: 1 },
});

describe('judgeConversationPage on the shipped catalog', () => {
  it.each([
    ['claude', 'https://claude.ai/chat/550e8400-e29b-41d4-a716-446655440000', '/chat/:id'],
    ['chatgpt', 'https://chatgpt.com/c/68f1a2b3-0000-8000-9000-0123456789ab', '/c/:id'],
    ['chatgpt', 'https://chatgpt.com/g/g-abc123-my-gpt/c/68f1a2b3-0000-8000-9000-0123456789ab', '/g/:id/:x/:id'],
    ['gemini', 'https://gemini.google.com/app/1a2b3c4d5e6f7a8b', '/app/:id'],
    ['gemini', 'https://gemini.google.com/u/1/app/1a2b3c4d5e6f7a8b', '/u/:x/:x/:id'],
    ['gemini', 'https://gemini.google.com/gem/coding-partner/1a2b3c4d5e6f', '/gem/:x/:id'],
    ['perplexity', 'https://www.perplexity.ai/session/bd1ba34a-f750-487b-8640-d2491123fcbb', '/session/:id'],
    ['perplexity', 'https://www.perplexity.ai/search/what-is-x-vRujSvdQSHuGQNJJESP8uw', '/search/:id'],
    ['perplexity', 'https://www.perplexity.ai/spaces/my-space-AbC/thread-slug-xyz', '/spaces/:x/:x'],
    ['grok', 'https://grok.com/c/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', '/c/:id'],
    ['venice', 'https://venice.ai/chat/agent/V1StGXR8_Z5jdHi6B-myT', '/chat/:x/:id'],
    ['venice', 'https://venice.ai/chat/minds/local/m1/conv2', '/chat/:x/:x/:x/:x'],
  ])('%s: %s yields an id, shape %s', (name, url, shape) => {
    expect(judgeConversationPage(url, entry(name))).toEqual({ shape, withId: true });
  });

  // New-chat and home pages, and pages that carry an id but are not a chat, are never judged.
  it.each([
    ['claude', 'https://claude.ai/'],
    ['claude', 'https://claude.ai/new'],
    ['claude', 'https://claude.ai/project/0199abcd-1234-7000-8000-0123456789ab'],
    ['claude', 'https://claude.ai/share/550e8400-e29b-41d4-a716-446655440000'],
    ['claude', 'https://claude.ai/code/session_01AbCdEf23456789'],
    ['claude', 'https://claude.ai/settings/profile'],
    ['chatgpt', 'https://chatgpt.com/'],
    ['chatgpt', 'https://chatgpt.com/g/g-abc123-my-gpt'],
    ['chatgpt', 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-proj/project'],
    ['chatgpt', 'https://chatgpt.com/share/68f1a2b3-0000-8000-9000-0123456789ab'],
    ['chatgpt', 'https://chatgpt.com/codex/tasks/task_e_68a1b2c3d4e5f60718293a4b5c6d7e8f'],
    ['chatgpt', 'https://chatgpt.com/gpts/editor/g-abc123xyz'],
    ['gemini', 'https://gemini.google.com/app'],
    ['gemini', 'https://gemini.google.com/u/2/app'],
    ['gemini', 'https://gemini.google.com/gem/9f8e7d6c5b4a'],
    ['gemini', 'https://gemini.google.com/share/1a2b3c4d5e6f'],
    ['gemini', 'https://gemini.google.com/gems/edit/1a2b3c4d5e6f'],
    ['perplexity', 'https://www.perplexity.ai/'],
    ['perplexity', 'https://www.perplexity.ai/spaces/my-space-AbC123xy'],
    ['perplexity', 'https://www.perplexity.ai/projects/p1x2y3z4w5/sessions'],
    ['perplexity', 'https://www.perplexity.ai/page/some-page-AbC123xyz'],
    ['perplexity', 'https://www.perplexity.ai/discover/tech/story-2026-abc'],
    ['perplexity', 'https://www.perplexity.ai/computer'],
    ['grok', 'https://grok.com/'],
    ['grok', 'https://grok.com/chat'],
    ['grok', 'https://x.com/i/grok'],
    ['grok', 'https://x.com/i/grok?conversation=1931234567890123456'],
    ['grok', 'https://grok.com/imagine/post/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'],
    ['grok', 'https://grok.com/share/bGVnYWN5LTE5MzEy'],
    ['venice', 'https://venice.ai/chat'],
    ['venice', 'https://venice.ai/chat/agent'],
    ['venice', 'https://venice.ai/chat/minds/my-mind'],
    ['venice', 'https://venice.ai/chat/shared/abc123def456'],
    ['venice', 'https://venice.ai/c/web-ui-gen2026'],
    // Pages on no list whose path carries no id: not a conversation either.
    ['claude', 'https://claude.ai/upgrade'],
    ['chatgpt', 'https://chatgpt.com/explore/trending'],
    ['perplexity', 'https://www.perplexity.ai/collections/my-reading-list'],
    // A new chat's page (its uuid is the page's, not a thread's): a fresh page, never "no session id".
    ['perplexity', 'https://www.perplexity.ai/search/new/364d10dd-2132-4c95-9319-ab9deb17075f'],
    ['chatgpt', 'https://chatgpt.com/c/local-chatgpt%3A9d7ee880-debb-4273-aede-be93c8be80ce'],
    ['grok', 'https://grok.com/c'],
    ['venice', 'https://venice.ai/pricing'],
  ])('%s: %s is not judged', (name, url) => {
    expect(judgeConversationPage(url, entry(name))).toBeNull();
  });

  it('judges a page of an unknown shape that carries an id as "no session id"', () => {
    expect(judgeConversationPage('https://www.perplexity.ai/thread/bd1ba34a-f750-487b-8640-d2491123fcbb', entry('perplexity')))
      .toEqual({ shape: '/thread/:id', withId: false });
    expect(judgeConversationPage('https://claude.ai/chats/550e8400-e29b-41d4-a716-446655440000', entry('claude')))
      .toEqual({ shape: '/chats/:id', withId: false });
  });

  it('never judges a page whose URL is not parseable or has no path', () => {
    expect(judgeConversationPage('not a url', entry('claude'))).toBeNull();
    expect(judgeConversationPage('https://claude.ai', entry('claude'))).toBeNull();
  });
});

describe('RED control: the catalog before its URLs were brought current', () => {
  const old = {
    chatgpt: before('chatgpt', '^https://(?:chat\\.openai\\.com|chatgpt\\.com)/c/([a-f0-9-]+)'),
    perplexity: before('perplexity', '^https://(?:www\\.)?perplexity\\.ai/search/([a-z0-9-]+)'),
    venice: before('venice', '^https://venice\\.ai/c/([A-Za-z0-9_-]+)'),
  };

  it.each([
    ['perplexity', 'https://www.perplexity.ai/session/bd1ba34a-f750-487b-8640-d2491123fcbb', '/session/:id'],
    ['venice', 'https://venice.ai/chat/agent/V1StGXR8_Z5jdHi6B-myT', '/chat/:x/:id'],
    ['chatgpt', 'https://chatgpt.com/g/g-abc123-my-gpt/c/68f1a2b3-0000-8000-9000-0123456789ab', '/g/:id/:x/:id'],
  ])('%s: %s is judged "no session id" (shape %s), so the alert fires', (name, url, shape) => {
    expect(judgeConversationPage(url, old[name as keyof typeof old])).toEqual({ shape, withId: false });
  });

  it('the pages that kept working are still judged "with id", and fresh pages are still not judged', () => {
    expect(judgeConversationPage('https://chatgpt.com/c/68f1a2b3-0000-8000-9000-0123456789ab', old.chatgpt)?.withId).toBe(true);
    expect(judgeConversationPage('https://chatgpt.com/', old.chatgpt)).toBeNull();
    expect(judgeConversationPage('https://chatgpt.com/g/g-abc123-my-gpt', old.chatgpt)).toBeNull();
    expect(judgeConversationPage('https://venice.ai/chat/agent', old.venice)).toBeNull();
  });
});

describe('shapes carry no URL content', () => {
  const urls = [
    ['perplexity', 'https://www.perplexity.ai/search/my-private-question-about-taxes-vRujSvdQSHuGQNJJESP8uw?q=1#x'],
    ['gemini', 'https://gemini.google.com/gem/my-therapist/1a2b3c4d5e6f'],
    ['venice', 'https://venice.ai/chat/minds/johns-diary/conv1abc2'],
    ['chatgpt', 'https://chatgpt.com/g/g-p-0123456789abcdef-personal-finances/c/68f1a2b3-1111'],
    ['perplexity', 'https://www.perplexity.ai/spaces/therapy/notes-on-my-week-Ab1'],
    // A name the person chose that is also an ordinary route word still never leaves.
    ['perplexity', 'https://www.perplexity.ai/spaces/travel/plan-AbC12345'],
    ['perplexity', 'https://www.perplexity.ai/spaces/finance/q3-budget-AbC123'],
    ['venice', 'https://venice.ai/chat/minds/blog/conv1abc2'],
    ['venice', 'https://venice.ai/chat/minds/agent/conv1abc2'],
  ] as const;
  it.each(urls)('%s: %s', (name, url) => {
    const j = judgeConversationPage(url, entry(name));
    expect(j).not.toBeNull();
    expect(j!.shape).toMatch(SESSION_ID_SHAPE_PATTERN);
    for (const word of ['private', 'taxes', 'therapist', 'johns', 'diary', 'personal', 'finances', 'therapy', 'notes', 'week', 'q=', 'travel', 'finance', 'blog', 'agent', 'minds']) {
      expect(j!.shape).not.toContain(word);
    }
    // Only the first segment may be a word; every deeper one is :id or :x.
    expect(j!.shape.split('/').slice(2).every(seg => seg === ':id' || seg === ':x')).toBe(true);
  });

  it('every shape the fixtures produce matches the pattern the relay accepts', () => {
    const shapes = [
      judgeConversationPage('https://gemini.google.com/u/1/app/1a2b3c4d5e6f7a8b', entry('gemini'))!.shape,
      judgeConversationPage('https://venice.ai/chat/minds/local/m1/conv2', entry('venice'))!.shape,
      judgeConversationPage('https://claude.ai/a/b/c/d/e/f/g/h/1234abcd5678', entry('claude'))!.shape,
    ];
    for (const s of shapes) expect(s).toMatch(SESSION_ID_SHAPE_PATTERN);
    expect(shapes[2].split('/').length - 1).toBe(6);
  });
});

describe('catalog: non-conversation pages and conversation pages never overlap', () => {
  const conversations: [string, string][] = [
    ['claude', 'https://claude.ai/chat/550e8400-e29b-41d4-a716-446655440000'],
    ['chatgpt', 'https://chatgpt.com/c/68f1a2b3-0000-8000-9000-0123456789ab'],
    ['chatgpt', 'https://chatgpt.com/g/g-abc123-my-gpt/c/68f1a2b3-0000-8000-9000-0123456789ab'],
    ['gemini', 'https://gemini.google.com/u/2/gem/9f8e7d6c/1a2b3c4d5e6f'],
    ['perplexity', 'https://www.perplexity.ai/projects/p1/sessions/bd1ba34a-f750'],
    ['perplexity', 'https://www.perplexity.ai/computer/tasks/build-a-site-abc.def'],
    ['grok', 'https://grok.com/c/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'],
    ['venice', 'https://venice.ai/chat/classic/abc123'],
    ['venice', 'https://venice.ai/chat/legacyid9'],
  ];
  it.each(conversations)('%s: %s yields an id and is not a non-conversation page', (name, url) => {
    expect(extractSessionId(url, entry(name))).not.toBeNull();
    expect(isNonConversationPage(url, entry(name))).toBe(false);
  });

  it('every provider names its non-conversation pages', () => {
    expect(catalog.providers.length).toBeGreaterThan(0);
    for (const p of catalog.providers) expect(typeof p.non_conversation_url_regex).toBe('string');
  });
});

describe('isIdLikeSegment', () => {
  it.each(['550e8400-e29b', 'V1StGXR8_Z5jdHi6B-myT', '1a2b3c4d5e6f', 'conv1abc2'])('%s looks like an id', s => {
    expect(isIdLikeSegment(s)).toBe(true);
  });
  it.each(['settings', 'profile', 'recents', 'a1b2c3', '12345678', 'library-of-things'])('%s does not', s => {
    expect(isIdLikeSegment(s)).toBe(false);
  });
});

describe('SessionIdHealthTally', () => {
  const HOUR = 3_600_000;
  it('sends each finished hour once, one report per provider', () => {
    let now = 10 * HOUR + 5;
    const send = vi.fn();
    const t = new SessionIdHealthTally({ now: () => now, send });
    t.record('chatgpt', { shape: '/c/:id', withId: true });
    t.record('chatgpt', { shape: '/c/:id', withId: true });
    t.record('chatgpt', { shape: '/g/:id/:x/:id', withId: false });
    t.record('claude', { shape: '/chat/:id', withId: true });
    t.flushDue();
    expect(send).not.toHaveBeenCalled();
    now = 11 * HOUR;
    t.flushDue();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith({
      schema: SESSION_ID_HEALTH_SCHEMA, provider: 'chatgpt',
      shapes: [{ shape: '/c/:id', pages: 2, pages_with_id: 2 }, { shape: '/g/:id/:x/:id', pages: 1, pages_with_id: 0 }],
    });
    t.flushDue();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps at most the per-report shape cap and flushes everything on stop', () => {
    const send = vi.fn();
    const t = new SessionIdHealthTally({ now: () => 5, send });
    for (let i = 0; i < MAX_SHAPES_PER_REPORT + 3; i++) t.record('venice', { shape: `/s${i}/:id`, withId: false });
    t.flushAll();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].shapes).toHaveLength(MAX_SHAPES_PER_REPORT);
  });

  it('never throws when sending fails', () => {
    const t = new SessionIdHealthTally({ now: () => 5, send: () => { throw new Error('offline'); } });
    t.record('grok', { shape: '/c/:id', withId: true });
    expect(() => t.flushAll()).not.toThrow();
  });
});
