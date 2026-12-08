import { describe, it, expect } from 'vitest';
import {
  validateCatalog,
  parseCatalog,
  matchUrlToProvider,
  matchBundleIdToProvider,
  matchProcessNameToProvider,
  matchPackageNameToProvider,
  extractSessionId,
  type ProviderCatalog,
  type ProviderEntry,
} from './catalog';
// Importing the JSON directly validates it loads under resolveJsonModule.
import goldenRaw from '../../config/ai-providers.json';

function urlEntry(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    provider: 'test',
    surface_match: {
      app_bundle_ids: [],
      process_names: [],
      browser_url_patterns: [{ host: 'example.com', path_prefix: '' }],
    },
    session_boundary: 'url_session_id',
    session_id_extraction: { regex: '^https://example\\.com/c/([a-z0-9]+)', group: 1 },
    timestamp_gap_seconds: null,
    ...overrides,
  };
}

function gapEntry(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    provider: 'test_gap',
    surface_match: {
      app_bundle_ids: [],
      process_names: [],
      browser_url_patterns: [{ host: 'other.com', path_prefix: '' }],
    },
    session_boundary: 'timestamp_gap',
    session_id_extraction: null,
    timestamp_gap_seconds: 300,
    ...overrides,
  };
}

describe('validateCatalog: golden catalog', () => {
  it('loads and validates the shipped ai-providers.json', () => {
    const result = validateCatalog(goldenRaw);
    if (!result.ok) {
      throw new Error(`golden catalog invalid:\n${JSON.stringify(result.errors, null, 2)}`);
    }
    expect(result.ok).toBe(true);
    expect(result.catalog.version).toBe('2');
    expect(result.catalog.providers.map(p => p.provider)).toEqual([
      'claude', 'chatgpt', 'gemini', 'perplexity', 'grok', 'venice',
    ]);
  });

  it('has every provider on url_session_id with session_id_extraction populated', () => {
    const result = validateCatalog(goldenRaw);
    if (!result.ok) throw new Error('golden invalid');
    for (const name of ['claude', 'chatgpt', 'gemini', 'perplexity', 'grok', 'venice']) {
      const p = result.catalog.providers.find(x => x.provider === name);
      expect(p?.session_boundary).toBe('url_session_id');
      expect(p?.session_id_extraction).not.toBeNull();
      expect(p?.timestamp_gap_seconds).toBeNull();
    }
  });
});

describe('validateCatalog: structural errors', () => {
  it('rejects non-object input', () => {
    const r = validateCatalog([]);
    expect(r.ok).toBe(false);
  });

  it('rejects wrong version', () => {
    const r = validateCatalog({ version: '1', providers: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some(e => e.path === '$.version')).toBe(true);
  });

  it('rejects missing providers array', () => {
    const r = validateCatalog({ version: '2' });
    expect(r.ok).toBe(false);
  });

  it('rejects duplicate provider names', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({ provider: 'dup' }), urlEntry({
        provider: 'dup',
        surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'other.com', path_prefix: '' }] },
      })],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some(e => e.message.includes('duplicate'))).toBe(true);
  });

  it('rejects path_prefix that does not start with /', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({
        surface_match: {
          app_bundle_ids: [], process_names: [],
          browser_url_patterns: [{ host: 'example.com', path_prefix: 'foo' }],
        },
      })],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some(e => e.message.includes('start with "/"'))).toBe(true);
  });

  it('accepts empty path_prefix', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({
        surface_match: {
          app_bundle_ids: [], process_names: [],
          browser_url_patterns: [{ host: 'example.com', path_prefix: '' }],
        },
      })],
    });
    expect(r.ok).toBe(true);
  });
});

describe('validateCatalog: session_boundary invariants', () => {
  it('rejects url_session_id without session_id_extraction', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({ session_id_extraction: null })],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects url_session_id with timestamp_gap_seconds set', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({ timestamp_gap_seconds: 300 })],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects timestamp_gap with session_id_extraction set', () => {
    const r = validateCatalog({
      version: '2',
      providers: [gapEntry({ session_id_extraction: { regex: '.*', group: 1 } })],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects timestamp_gap without timestamp_gap_seconds', () => {
    const r = validateCatalog({
      version: '2',
      providers: [gapEntry({ timestamp_gap_seconds: null })],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects timestamp_gap below range', () => {
    const r = validateCatalog({
      version: '2',
      providers: [gapEntry({ timestamp_gap_seconds: 29 })],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects timestamp_gap above range', () => {
    const r = validateCatalog({
      version: '2',
      providers: [gapEntry({ timestamp_gap_seconds: 3601 })],
    });
    expect(r.ok).toBe(false);
  });

  it('accepts timestamp_gap at range boundaries', () => {
    expect(validateCatalog({
      version: '2',
      providers: [gapEntry({ timestamp_gap_seconds: 30 })],
    }).ok).toBe(true);
    expect(validateCatalog({
      version: '2',
      providers: [gapEntry({ timestamp_gap_seconds: 3600, provider: 'gap2', surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'other2.com', path_prefix: '' }] } })],
    }).ok).toBe(true);
  });

  it('rejects invalid regex in session_id_extraction', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({ session_id_extraction: { regex: '[unclosed', group: 1 } })],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects group < 1', () => {
    const r = validateCatalog({
      version: '2',
      providers: [urlEntry({ session_id_extraction: { regex: '.*', group: 0 } })],
    });
    expect(r.ok).toBe(false);
  });
});

describe('validateCatalog: host/path conflict detection', () => {
  it('rejects two providers with same host and overlapping empty prefix', () => {
    const r = validateCatalog({
      version: '2',
      providers: [
        urlEntry({
          provider: 'a',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'shared.com', path_prefix: '' }] },
        }),
        urlEntry({
          provider: 'b',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'shared.com', path_prefix: '/foo' }] },
        }),
      ],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects two providers with one prefix contained in the other', () => {
    const r = validateCatalog({
      version: '2',
      providers: [
        urlEntry({
          provider: 'a',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'shared.com', path_prefix: '/foo' }] },
        }),
        urlEntry({
          provider: 'b',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'shared.com', path_prefix: '/foo/bar' }] },
        }),
      ],
    });
    expect(r.ok).toBe(false);
  });

  it('accepts two providers with same host but sibling prefixes', () => {
    const r = validateCatalog({
      version: '2',
      providers: [
        urlEntry({
          provider: 'a',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'shared.com', path_prefix: '/foo' }] },
        }),
        urlEntry({
          provider: 'b',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [{ host: 'shared.com', path_prefix: '/bar' }] },
        }),
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('allows a single provider to list multiple patterns for the same host', () => {
    const r = validateCatalog({
      version: '2',
      providers: [
        urlEntry({
          provider: 'a',
          surface_match: {
            app_bundle_ids: [], process_names: [],
            browser_url_patterns: [
              { host: 'dup.com', path_prefix: '' },
              { host: 'dup.com', path_prefix: '/x' },
            ],
          },
        }),
      ],
    });
    expect(r.ok).toBe(true);
  });
});

describe('parseCatalog', () => {
  it('returns error on invalid JSON', () => {
    const r = parseCatalog('{not json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].message).toContain('invalid JSON');
  });

  it('round-trips the golden catalog', () => {
    const r = parseCatalog(JSON.stringify(goldenRaw));
    expect(r.ok).toBe(true);
  });
});

describe('matchUrlToProvider', () => {
  const catalog = validateCatalog(goldenRaw);
  if (!catalog.ok) throw new Error('golden invalid');
  const c = catalog.catalog;

  it.each([
    ['https://claude.ai/chat/550e8400-e29b-41d4-a716-446655440000', 'claude'],
    ['https://chatgpt.com/c/68f1a2b3-0000-8000-9000-0123456789ab', 'chatgpt'],
    ['https://chat.openai.com/c/68f1a2b3-0000', 'chatgpt'],
    ['https://gemini.google.com/app/1a2b3c4d5e6f', 'gemini'],
    ['https://perplexity.ai/session/bd1ba34a-f750-487b-8640-d2491123fcbb', 'perplexity'],
    ['https://www.perplexity.ai/session/bd1ba34a-f750-487b-8640-d2491123fcbb', 'perplexity'],
    ['https://grok.com/c/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', 'grok'],
    ['https://x.com/i/grok', 'grok'],
    ['https://x.com/i/grok/some-session', 'grok'],
    ['https://venice.ai/chat/agent/V1StGXR8_Z5jdHi6B-myT', 'venice'],
  ])('matches %s to %s', (url, provider) => {
    expect(matchUrlToProvider(url, c)?.provider).toBe(provider);
  });

  it('does NOT match x.com/home as Grok (path-scope false-positive guard)', () => {
    expect(matchUrlToProvider('https://x.com/home', c)).toBeNull();
    expect(matchUrlToProvider('https://x.com/user/status/123', c)).toBeNull();
  });

  it('returns null for URLs not in the catalog', () => {
    expect(matchUrlToProvider('https://example.com/', c)).toBeNull();
  });

  it('returns null for malformed URLs', () => {
    expect(matchUrlToProvider('not a url', c)).toBeNull();
  });
});

describe('matchBundleIdToProvider and matchProcessNameToProvider', () => {
  const catalog = validateCatalog(goldenRaw);
  if (!catalog.ok) throw new Error('golden invalid');
  const c = catalog.catalog;

  it.each([
    ['com.anthropic.claudefordesktop', 'claude'],
    // The ChatGPT desktop app (Chat, Work and Codex in one app) and the older ChatGPT Classic app.
    ['com.openai.codex', 'chatgpt'],
    ['com.openai.chat', 'chatgpt'],
    ['com.google.GeminiMacOS', 'gemini'],
    // The current direct-download Perplexity app and the older App Store app.
    ['ai.perplexity.macv3', 'perplexity'],
    ['ai.perplexity.mac', 'perplexity'],
  ])('matches macOS bundle id %s to %s', (bundleId, provider) => {
    expect(matchBundleIdToProvider(bundleId, c)?.provider).toBe(provider);
  });

  it('does not match the retired Claude bundle id or apps that are not chat clients', () => {
    expect(matchBundleIdToProvider('ai.anthropic.claude', c)).toBeNull();
    // xAI's Grok Bot is an agent product, not the Grok chat app.
    expect(matchBundleIdToProvider('com.anysphere.sand', c)).toBeNull();
    // Comet is a browser; its tabs are matched by URL, not as a Perplexity app.
    expect(matchBundleIdToProvider('ai.perplexity.comet', c)).toBeNull();
    expect(matchBundleIdToProvider('com.example.other', c)).toBeNull();
  });

  it.each([
    ['Claude', 'claude'],
    ['claude', 'claude'],
    ['ChatGPT', 'chatgpt'],
    ['ChatGPT Classic', 'chatgpt'],
    ['Gemini', 'gemini'],
    ['Perplexity', 'perplexity'],
  ])('matches process name %s to %s', (processName, provider) => {
    expect(matchProcessNameToProvider(processName, c)?.provider).toBe(provider);
  });

  it('does not match Grok or Venice by process name (no official desktop app)', () => {
    expect(matchProcessNameToProvider('Grok', c)).toBeNull();
    expect(matchProcessNameToProvider('Grok Bot', c)).toBeNull();
    expect(matchProcessNameToProvider('Venice', c)).toBeNull();
  });
});

describe('matchPackageNameToProvider', () => {
  const catalog = validateCatalog(goldenRaw);
  if (!catalog.ok) throw new Error('golden invalid');
  const c = catalog.catalog;

  it.each([
    ['com.anthropic.claude', 'claude'],
    ['com.openai.chatgpt', 'chatgpt'],
    ['com.google.android.apps.bard', 'gemini'],
    ['ai.perplexity.app.android', 'perplexity'],
    ['ai.x.grok', 'grok'],
    ['com.ai.venice', 'venice'],
  ])('matches Android package %s to %s', (pkg, provider) => {
    expect(matchPackageNameToProvider(pkg, c)?.provider).toBe(provider);
  });

  it('does not match the package name Grok never used', () => {
    expect(matchPackageNameToProvider('xai.grok', c)).toBeNull();
  });
});

describe('extractSessionId', () => {
  const catalog = validateCatalog(goldenRaw);
  if (!catalog.ok) throw new Error('golden invalid');
  const c = catalog.catalog;
  const entry = (name: string) => c.providers.find(p => p.provider === name)!;

  // Every conversation URL shape each provider serves today yields its thread id.
  it.each([
    ['claude', 'https://claude.ai/chat/550e8400-e29b-41d4-a716-446655440000', '550e8400-e29b-41d4-a716-446655440000'],
    ['chatgpt', 'https://chatgpt.com/c/68f1a2b3-0000-8000-9000-0123456789ab', '68f1a2b3-0000-8000-9000-0123456789ab'],
    ['chatgpt', 'https://chatgpt.com/g/g-abc123-my-gpt/c/68f1a2b3-0000-8000-9000-0123456789ab', '68f1a2b3-0000-8000-9000-0123456789ab'],
    ['chatgpt', 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-proj/c/68f1a2b3-1111', '68f1a2b3-1111'],
    ['chatgpt', 'https://chat.openai.com/c/abcd-12', 'abcd-12'],
    ['gemini', 'https://gemini.google.com/app/1a2b3c4d5e6f7a8b', '1a2b3c4d5e6f7a8b'],
    ['gemini', 'https://gemini.google.com/u/1/app/1a2b3c4d5e6f7a8b', '1a2b3c4d5e6f7a8b'],
    ['gemini', 'https://gemini.google.com/gem/coding-partner/1a2b3c4d5e6f', '1a2b3c4d5e6f'],
    ['gemini', 'https://gemini.google.com/u/2/gem/9f8e7d6c/1a2b3c4d5e6f', '1a2b3c4d5e6f'],
    ['perplexity', 'https://www.perplexity.ai/session/bd1ba34a-f750-487b-8640-d2491123fcbb', 'bd1ba34a-f750-487b-8640-d2491123fcbb'],
    ['perplexity', 'https://www.perplexity.ai/search/what-is-x-vRujSvdQSHuGQNJJESP8uw', 'what-is-x-vRujSvdQSHuGQNJJESP8uw'],
    ['perplexity', 'https://www.perplexity.ai/computer/tasks/build-a-site-abc.def', 'build-a-site-abc.def'],
    ['perplexity', 'https://www.perplexity.ai/search/caf%C3%A9-near-me-vRujSvdQSHuGQNJJESP8uw', 'caf%C3%A9-near-me-vRujSvdQSHuGQNJJESP8uw'],
    ['perplexity', 'https://www.perplexity.ai/search/newton-laws-vRujSvdQSHuGQNJJESP8uw', 'newton-laws-vRujSvdQSHuGQNJJESP8uw'],
    ['perplexity', 'https://www.perplexity.ai/spaces/my-space-AbC/thread-slug-xyz', 'thread-slug-xyz'],
    ['perplexity', 'https://www.perplexity.ai/projects/p1/sessions/bd1ba34a-f750', 'bd1ba34a-f750'],
    ['grok', 'https://grok.com/c/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'],
    ['venice', 'https://venice.ai/chat/agent/V1StGXR8_Z5jdHi6B-myT', 'V1StGXR8_Z5jdHi6B-myT'],
    ['venice', 'https://venice.ai/chat/agent/abc?x=1', 'abc'],
    ['venice', 'https://venice.ai/chat/classic/abc123', 'abc123'],
    ['venice', 'https://venice.ai/chat/v2/abc123', 'abc123'],
    ['venice', 'https://venice.ai/chat/minds/my-mind/conv1', 'conv1'],
    ['venice', 'https://venice.ai/chat/minds/local/m1/conv2', 'conv2'],
    ['venice', 'https://venice.ai/chat/legacyid9', 'legacyid9'],
  ])('%s: %s -> %s', (name, url, id) => {
    expect(extractSessionId(url, entry(name))).toBe(id);
  });

  // Fresh-chat pages and pages that are not a conversation carry no thread id.
  it.each([
    ['claude', 'https://claude.ai/settings'],
    // A new Perplexity chat's page before it has a thread; it then moves to /session/<id>.
    ['perplexity', 'https://www.perplexity.ai/search/new/364d10dd-2132-4c95-9319-ab9deb17075f'],
    // A new ChatGPT chat's temporary page before it has a thread; it then moves to /c/<id>.
    ['chatgpt', 'https://chatgpt.com/c/local-chatgpt%3A9d7ee880-debb-4273-aede-be93c8be80ce'],
    ['claude', 'https://claude.ai/chat/'],
    ['claude', 'https://claude.ai/new'],
    ['claude', 'https://claude.ai/project/0199abcd'],
    ['chatgpt', 'https://chatgpt.com/'],
    ['chatgpt', 'https://chatgpt.com/g/g-abc123-my-gpt'],
    ['chatgpt', 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-proj/project'],
    ['chatgpt', 'https://chatgpt.com/share/68f1a2b3-0000'],
    ['gemini', 'https://gemini.google.com/app'],
    ['gemini', 'https://gemini.google.com/gem/coding-partner'],
    // An id ends at a path boundary: a word that merely starts with hex digits is not one.
    ['gemini', 'https://gemini.google.com/app/download'],
    ['claude', 'https://claude.ai/chat/abc-def-ghi'],
    ['perplexity', 'https://www.perplexity.ai/'],
    ['perplexity', 'https://www.perplexity.ai/spaces/my-space-AbC'],
    ['perplexity', 'https://www.perplexity.ai/projects/p1/sessions'],
    ['perplexity', 'https://www.perplexity.ai/page/some-page'],
    ['perplexity', 'https://www.perplexity.ai/discover/tech/some-story'],
    ['grok', 'https://grok.com/'],
    ['grok', 'https://grok.com/chat'],
    ['grok', 'https://x.com/i/grok'],
    ['venice', 'https://venice.ai/chat'],
    ['venice', 'https://venice.ai/chat/agent'],
    ['venice', 'https://venice.ai/chat/agent/'],
    ['venice', 'https://venice.ai/chat/classic'],
    ['venice', 'https://venice.ai/chat/minds/my-mind'],
    ['venice', 'https://venice.ai/chat/minds/local/m1'],
    ['venice', 'https://venice.ai/chat/shared/abc'],
    // A public character page, not a conversation.
    ['venice', 'https://venice.ai/c/web-ui-gen'],
  ])('%s: %s has no thread id', (name, url) => {
    expect(extractSessionId(url, entry(name))).toBeNull();
  });
});

describe('catalog: structural type exports', () => {
  it('ProviderCatalog type accepts valid entries', () => {
    const c: ProviderCatalog = {
      version: '2',
      providers: [
        {
          provider: 'foo',
          surface_match: { app_bundle_ids: [], process_names: [], browser_url_patterns: [] },
          session_boundary: 'timestamp_gap',
          session_id_extraction: null,
          timestamp_gap_seconds: 300,
        },
      ],
    };
    expect(c.providers).toHaveLength(1);
  });
});

describe('non_conversation_url_regex', () => {
    const withField = (v: unknown) => ({
        ...goldenRaw,
        providers: goldenRaw.providers.map((p, i) => (i === 0 ? { ...p, non_conversation_url_regex: v } : p)),
    });
    it('every shipped provider names its non-conversation pages, and the catalog validates', () => {
        expect(goldenRaw.providers.every(p => typeof p.non_conversation_url_regex === 'string')).toBe(true);
        expect(validateCatalog(goldenRaw).ok).toBe(true);
    });
    it('RED: an invalid regex, an empty string or a non-string is refused', () => {
        for (const v of ['(', '', 7]) {
            const r = validateCatalog(withField(v));
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.errors[0].path).toBe('$.providers[0].non_conversation_url_regex');
        }
    });
});
