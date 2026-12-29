import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from './locales/en.json';
import { HELP_FAQ } from '../screens/Settings/helpFaq.generated';

const { transformIOSCopy }: {
    transformIOSCopy: (path: string, source: string) => string;
} = require('../../scripts/ios-wallet-copy.cjs');
const root = resolve(__dirname, '../..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const ios = (file: string) => transformIOSCopy(file, read(file));
const localeDir = 'src/i18n/locales';
const faqFile = 'src/screens/Settings/helpFaq.generated.ts';
const registry = 'src/core/earn/EarningSurfaceRegistry.ts';
const locales = readdirSync(resolve(root, localeDir)).filter(file => file.endsWith('.json'));
const feature = /swap|jupiter|li\.fi|0[.,]25\s*%|スワップ|스왑|兑换|स्वैप|hoán đổi|intercambia|troque|échangez|ubadilishaji|magpalit|dan tukar/i;

describe('iOS wallet build copy', () => {
    it('checks all language packs, including the final English onboarding override', () => {
        expect(locales).toHaveLength(12);
        const english: typeof en = JSON.parse(ios(localeDir + '/en.json'));
        const override = ios(localeDir + '/enOnboardingNarrative.ts');
        expect(override).toContain(JSON.stringify(english.onboarding.unified.walletFeaturesSubtext));
        expect(english.onboarding.unified.walletFeaturesSubtext).toContain('Send and receive');
        expect(english.help.faq.isProvianFreeA).toContain('currently every 30 days');
    });

    it.each(locales)('%s removes the feature from onboarding, help and phone earnings only', file => {
        const path = localeDir + '/' + file;
        const shared: typeof en = JSON.parse(read(path));
        const copy: typeof en = JSON.parse(ios(path));
        const narrative = JSON.parse(ios('src/i18n/narrative/' + file));
        expect(narrative['onboarding.unified.walletFeaturesSubtext']).toEqual(copy.onboarding.unified.walletFeaturesSubtext);
        // The unmodified non-iOS resources must trip the check in every language.
        const text = (pack: typeof en) => JSON.stringify([
            pack.onboarding, pack.help, pack.earn.surfaces.wallet_activity, pack.uiErrors, pack.peArchive,
        ]);
        expect(text(shared)).toMatch(feature);
        expect(text(copy)).not.toMatch(feature);
        expect(copy.dashboard).not.toHaveProperty('swap');
        expect(copy).not.toHaveProperty('swap');
        expect(copy.send.to).toBeTruthy();
        expect(copy.uiErrors.m41fcde8570cc).toEqual(shared.uiErrors.m41fcde8570cc);
        expect(copy.help.faq.isProvianFreeA).toMatch(/15 PVT|PVT 15/);
        expect(copy.help.faq.isProvianFreeA).toContain('USDC');
        expect(copy.help.faq.howBuyCryptoA).toEqual(shared.help.faq.howBuyCryptoA);
        expect(copy.help.faq.supportedChainsA).toContain('Solana');
        expect(copy.walletConnect).toEqual(shared.walletConnect);
        expect(copy.dashboard.transactionSwap).toEqual(shared.dashboard.transactionSwap);
        expect(copy.transactionDetail).toEqual(shared.transactionDetail);
        expect(copy.actionTypes).toEqual(shared.actionTypes);
        expect(copy.earn.surfaces.agent_external_wallet).toEqual(shared.earn.surfaces.agent_external_wallet);
    });

    it('drops just the one FAQ entry and phone example, retaining the historical match and outside wallets', () => {
        const faq = ios(faqFile).split(' = ')[1].trim().replace(/;$/, '');
        expect(JSON.parse(faq)).toEqual(HELP_FAQ.map(section => ({
            ...section,
            items: section.items.filter(item => item.questionKey !== 'help.faq.howSwap'),
        })));
        expect(ios(registry)).toEqual(read(registry).replace(/\s*\{ actionType: 'swap' \},/, ''));
        expect(ios(registry)).toContain("matchExact: ['send', 'swap', 'receive'");
    });

    it('fails visibly on stale or missing translations and leaves other resources unchanged', () => {
        const file = localeDir + '/en.json';
        expect(() => transformIOSCopy(file, read(file).replace('Every swap,', 'Swapping,'))).toThrow(/fee disclosure/);
        expect(() => transformIOSCopy(localeDir + '/new.json', read(file))).toThrow(/Missing iOS/);
        expect(() => transformIOSCopy(faqFile, read(faqFile).replace('howSwap', 'otherKey'))).toThrow(/FAQ/);
        for (const name of ['privacy', 'terms']) {
            const path = 'src/screens/Legal/' + name + 'Content.generated.ts';
            expect(ios(path)).toBe(read(path));
        }
    });
});
