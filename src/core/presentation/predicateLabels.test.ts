import { describe, it, expect, beforeAll } from 'vitest';
import i18next, { type TFunction } from 'i18next';
import { readFileSync } from 'fs';
import path from 'path';
import en from '../../i18n/locales/en.json';
import { describeField, describePredicateSentence, formatFieldValue, ISSUER_ROOT_NAMES, FIXED_FIELDS, ISSUANCE_TIME_FIELD_SPECS, WITNESS_CLASS_KEYS } from './predicateLabels';
import { ISSUANCE_TIME_FIELDS } from './presentationContents';

// The single source: the PE schema the relay serves, as the SDK ships it.
const SCHEMA = JSON.parse(readFileSync(path.resolve(__dirname, '../../../provian-agent-sdk/schema/pe-schema.json'), 'utf8')) as {
    presentation: { vocabulary: { groups: { group: string; fields: string[] }[]; windows: { fields: string[] }; dynamic_patterns: { pattern: string; regex: string }[] } };
    hardware: { schemes: { scheme: string; root_fingerprint_sha256: string }[] };
};

let t: TFunction;
beforeAll(async () => {
    const inst = i18next.createInstance();
    await inst.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
    t = inst.t.bind(inst) as TFunction;
});

const schemaFixedFields = (): string[] => {
    const v = SCHEMA.presentation.vocabulary;
    return [...v.groups.flatMap((g) => g.fields), ...v.windows.fields].filter((f) => !f.includes('<') && !f.includes('['));
};

describe('every served vocabulary field has plain words', () => {
    it('every fixed and windowed field in the served schema is known, with a non-empty label that is not its own name', () => {
        const fields = schemaFixedFields();
        expect(fields.length).toBeGreaterThan(60); // RED guard: never a pass over an empty population
        for (const f of fields) {
            const d = describeField(t, f);
            expect(d.known, f).toBe(true);
            expect(d.label.length, f).toBeGreaterThan(0);
            expect(d.label, f).not.toBe(f);
            expect(d.label, f).not.toContain('vocab.');
        }
    });

    it('the table has no field the schema does not serve (no stale words)', () => {
        const served = new Set(schemaFixedFields());
        for (const f of Object.keys(FIXED_FIELDS)) expect(served.has(f), f).toBe(true);
    });

    it('every pinned hardware issuer root in the schema has a name, and only those', () => {
        const roots = SCHEMA.hardware.schemes.map((s) => s.root_fingerprint_sha256).filter((fp) => fp.length === 64);
        expect(roots.length).toBeGreaterThan(0);
        expect(Object.keys(ISSUER_ROOT_NAMES).sort()).toEqual([...roots].sort());
    });

    it('every issuance-time fact (device and session) is known, with words, never its own name', () => {
        expect(ISSUANCE_TIME_FIELDS.length).toBe(5); // RED guard: never a pass over an empty population
        for (const f of ISSUANCE_TIME_FIELDS) {
            const d = describeField(t, f);
            expect(d.known, f).toBe(true);
            expect(d.label, f).not.toBe(f);
            expect(d.label, f).not.toContain('vocab.');
        }
        // and the words table names exactly those facts (no stale entry)
        expect(Object.keys(ISSUANCE_TIME_FIELD_SPECS).sort()).toEqual([...ISSUANCE_TIME_FIELDS].sort());
    });

    it('every dynamic pattern the schema serves is known for every witness class and a sample of each name', () => {
        const patterns = SCHEMA.presentation.vocabulary.dynamic_patterns;
        expect(patterns.length).toBeGreaterThan(5);
        const samples: string[] = [];
        for (const { pattern, regex } of patterns) {
            const re = new RegExp(regex);
            const classes = pattern.includes('<witness_class>') ? Object.keys(WITNESS_CLASS_KEYS) : ['x'];
            for (const win of pattern.includes('[_<window>]') ? ['', '_30d'] : ['']) {
                for (const cls of classes) {
                    const f = pattern
                        .replace('[_<window>]', win)
                        .replace('<witness_class>', cls)
                        .replace(/<family>|<class>/, 'git')
                        .replace('<coarse>', 'us')
                        .replace('<digest>', `sha384:${'a'.repeat(96)}`)
                        .replace('<fingerprint>', Object.keys(ISSUER_ROOT_NAMES)[0] as string);
                    expect(re.test(f), f).toBe(true);
                    samples.push(f);
                }
            }
        }
        expect(samples.length).toBeGreaterThan(20);
        for (const f of samples) {
            const d = describeField(t, f);
            expect(d.known, f).toBe(true);
            expect(d.label, f).not.toContain('vocab.');
        }
    });

    it('the issuance-time facts read as sentences: a device question, a key level and a session level', () => {
        expect(describePredicateSentence(t, { field: 'device.bound', op: 'eq', threshold: 1 }, 'en-US')).toBe('Presented from a device bound to them');
        expect(describePredicateSentence(t, { field: 'device.continuity_days', op: 'gte', threshold: 30 }, 'en-US')).toBe('Days the presenting device has witnessed their work: at least 30 days');
        expect(describePredicateSentence(t, { field: 'device.non_exportability', op: 'eq', threshold: 2 }, 'en-US')).toBe('Presenting device’s key protection: proven by its hardware');
        expect(describePredicateSentence(t, { field: 'device.non_exportability', op: 'gte', threshold: 1 }, 'en-US')).toBe('Presenting device’s key protection: at least stated by the device, not proven');
        expect(describePredicateSentence(t, { field: 'session.content', op: 'eq', threshold: 2 }, 'en-US')).toBe('Work session content: only own or vouched content');
        expect(describePredicateSentence(t, { field: 'device.witnessed_share_bps', op: 'gte', threshold: 5000 }, 'en-US')).toBe('The presenting device’s share of their witnessed work: at least 50%');
    });

    it('RED: a windowed form of an issuance-time fact is not a real field and falls back', () => {
        expect(describeField(t, 'device.continuity_days_30d').known).toBe(false);
    });

    it('RED: an unknown field falls back to its own name, marked unknown', () => {
        expect(describeField(t, 'made.up_field')).toEqual({ label: 'made.up_field', unit: 'count', known: false });
    });
});

describe('predicates read as sentences', () => {
    it('reads the common asks in words', () => {
        expect(describePredicateSentence(t, { field: 'continuity.active_days', op: 'gte', threshold: 30 }, 'en-US')).toBe('Active: at least 30 days');
        expect(describePredicateSentence(t, { field: 'standing.adverse_events', op: 'in', set: [0] }, 'en-US')).toBe('Adverse events: none');
        expect(describePredicateSentence(t, { field: 'standing.bond_active', op: 'eq', threshold: 1 }, 'en-US')).toBe('Has an active bond');
        expect(describePredicateSentence(t, { field: 'actor.is_agent', op: 'eq', threshold: 0 }, 'en-US')).toBe('Is a person');
        expect(describePredicateSentence(t, { field: 'money.repeat_payers_90d', op: 'gte', threshold: 3 }, 'en-US')).toBe('Independent payers who paid them on at least two different days (last 90 days): at least 3');
        expect(describePredicateSentence(t, { field: 'money.independent_payers_90d', op: 'gte', threshold: 3 }, 'en-US')).toBe('Independent people who paid them (last 90 days): at least 3');
        expect(describePredicateSentence(t, { field: 'money.witnessed_payment_volume_usd', op: 'gte', threshold: 1000 }, 'en-US')).toBe('Witnessed USDC payments: at least $1,000');
        expect(describePredicateSentence(t, { field: 'money.promise_fulfillment_rate_bps', op: 'gte', threshold: 9500 }, 'en-US')).toBe('Promises kept: at least 95%');
        expect(describePredicateSentence(t, { field: 'share.witness_90d.hardware_rooted', op: 'gte', threshold: 5000 }, 'en-US')).toBe('Share of their work witnessed by secure hardware (last 90 days): at least 50%');
        expect(describePredicateSentence(t, { field: 'composition.issuer.1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932', op: 'gte', threshold: 1 }, 'en-US')).toBe('Work proven by Apple App Attest: at least 1');
        expect(describePredicateSentence(t, { field: 'work.git.forge_witnessed', op: 'gte', threshold: 10 }, 'en-US')).toBe('git work witnessed by a code host: at least 10');
        expect(describePredicateSentence(t, { field: 'standing.pvt_reputation_slashed', op: 'eq', threshold: 0 }, 'en-US')).toBe('Reputation penalties: none');
        expect(describePredicateSentence(t, { field: 'standing.adverse_events', op: 'lte', threshold: 0 }, 'en-US')).toBe('Adverse events: none');
        expect(describePredicateSentence(t, { field: 'accountability.human_beneficiary', op: 'gte', threshold: 1 }, 'en-US')).toBe('Linked to a person');
        expect(describePredicateSentence(t, { field: 'continuity.first_seen_ms', op: 'lte', threshold: Date.UTC(2026, 0, 3, 12) }, 'en-US')).toBe('First seen: on or before 1/3/2026');
    });

    it('formats each unit', () => {
        expect(formatFieldValue(t, 'days', 1)).toBe('1 day');
        expect(formatFieldValue(t, 'bps', 1250, 'en-US')).toBe('12.5%');
        expect(formatFieldValue(t, 'flag', 1)).toBe('Yes');
    });
});
