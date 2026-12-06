/**
 * The iPhone web app's new lines are in all 12 languages; the back-up badge no longer says "Mac";
 * the passkey backup no longer says it restores only "on another computer"; and the screens use
 * these keys where they should.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../../..');
const LOCALES_DIR = resolve(ROOT, 'src/i18n/locales');
const locales = readdirSync(LOCALES_DIR).filter(f => /^[a-z]{2}\.json$/.test(f));
const KEYS = [
    'webApp.backup.recommendedApple', 'webApp.backup.passkeyDesc',
    'webApp.homeScreen.beforeWallet', 'webApp.homeScreen.withWallet', 'webApp.homeScreen.hide',
    'webApp.homeScreen.shareIconLabel',
    'webApp.homeScreen.macBeforeWallet', 'webApp.homeScreen.macWithWallet',
    'webApp.appStore.title', 'webApp.appStore.body', 'webApp.appStore.open',
];

function lookup(tree: unknown, key: string): unknown {
    return key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), tree);
}

export function copyProblems(file: string, tree: unknown): string[] {
    const problems: string[] = [];
    for (const key of KEYS) {
        const value = lookup(tree, key);
        if (typeof value !== 'string' || !value.trim()) problems.push(`${file}: ${key} missing`);
    }
    if (lookup(tree, 'webApp.backup.recommendedMac') !== undefined) problems.push(`${file}: recommendedMac still present`);
    const badge = lookup(tree, 'webApp.backup.recommendedApple');
    if (typeof badge === 'string' && /\bMac\b/.test(badge)) problems.push(`${file}: the Apple badge names only the Mac`);
    for (const key of ['webApp.homeScreen.beforeWallet', 'webApp.homeScreen.withWallet']) {
        const line = lookup(tree, key);
        if (typeof line === 'string' && !line.includes('•••')) problems.push(`${file}: ${key} does not say where Share is on newer iPhones`);
        // Safari's Share icon is drawn once, inside the sentence, as a picture of what to tap.
        if (typeof line === 'string' && line.split('{{shareIcon}}').length !== 2) problems.push(`${file}: ${key} does not place the Share icon exactly once`);
    }
    for (const key of ['webApp.homeScreen.macBeforeWallet', 'webApp.homeScreen.macWithWallet']) {
        const line = lookup(tree, key);
        if (typeof line === 'string' && line.includes('{{shareIcon}}')) problems.push(`${file}: ${key} draws the iPhone Share icon on a Mac`);
    }
    return problems;
}

/**
 * The Share icon in the Home Screen line is a picture, not a button: drawn inside the sentence's Text,
 * in the text's muted colour, announced as an image, and the line's only pressable is the close control.
 */
export function shareIconProblems(source: string): string[] {
    const problems: string[] = [];
    const icon = source.match(/<Ionicons name="share-outline"[^>]*\/>/s)?.[0];
    if (!icon) return ['no Share icon drawn'];
    if (!icon.includes('color={COLORS.chromeMuted}')) problems.push('the Share icon is not in the text colour');
    if (!icon.includes('accessibilityRole="image"')) problems.push('the Share icon is not announced as an image');
    const textOpen = source.indexOf('<Text style={styles.text}>');
    const textClose = source.indexOf('</Text>', textOpen);
    const at = source.indexOf(icon);
    if (textOpen < 0 || at < textOpen || at > textClose) problems.push('the Share icon sits outside the sentence');
    if ((source.match(/<ActionPressable/g) ?? []).length !== 1 || /<Action(Touchable|Pressable)[^>]*>\s*<Ionicons name="share-outline"/s.test(source)) {
        problems.push('something besides the close control is pressable');
    }
    return problems;
}

const read = (file: string): unknown => JSON.parse(readFileSync(resolve(LOCALES_DIR, file), 'utf8'));

describe('iPhone web app copy', () => {
    it('all 12 locales carry every new line', () => {
        expect(locales).toHaveLength(12);
        expect(locales.flatMap(file => copyProblems(file, read(file)))).toEqual([]);
    });

    it('RED: a locale missing a line, or still saying "Mac", is caught', () => {
        const en = read('en.json') as { webApp: Record<string, Record<string, string>> };
        const broken = JSON.parse(JSON.stringify(en)) as typeof en;
        delete broken.webApp.homeScreen.withWallet;
        broken.webApp.backup.recommendedMac = 'Recommended on a Mac';
        broken.webApp.backup.recommendedApple = 'Recommended on a Mac';
        broken.webApp.homeScreen.beforeWallet = broken.webApp.homeScreen.beforeWallet.replace('{{shareIcon}} ', '');
        broken.webApp.homeScreen.macWithWallet += ' {{shareIcon}}';
        expect(copyProblems('en.json', broken)).toEqual([
            'en.json: webApp.homeScreen.withWallet missing',
            'en.json: recommendedMac still present',
            'en.json: the Apple badge names only the Mac',
            'en.json: webApp.homeScreen.beforeWallet does not place the Share icon exactly once',
            'en.json: webApp.homeScreen.macWithWallet draws the iPhone Share icon on a Mac',
        ]);
    });

    it('the screens use the new keys', () => {
        const backup = readFileSync(resolve(ROOT, 'src/screens/Onboarding/CloudBackupConfirmScreen.web.tsx'), 'utf8');
        expect(backup).toContain("'webApp.backup.recommendedApple'");
        expect(backup).toContain('backupOrder(passkeyOk, apple)');
        expect(backup).not.toContain('isMacBrowser');
        const hint = readFileSync(resolve(ROOT, 'src/platform/WebHomeScreenHint.web.tsx'), 'utf8');
        expect(hint).toContain('homeScreenHintKey(safariKind(), isHomeScreenApp(), walletHere)');
        expect(shareIconProblems(hint)).toEqual([]);
        const card = readFileSync(resolve(ROOT, 'src/platform/WebAppStoreCard.web.tsx'), 'utf8');
        expect(card).toContain("navigation.navigate('AddYourPhone')");
        expect(card).toContain('Linking.openURL(listing)');
        const home = readFileSync(resolve(ROOT, 'src/screens/Dashboard/HomeScreen.tsx'), 'utf8');
        expect(home).toContain('<WebAppStoreCard />');
        const app = readFileSync(resolve(ROOT, 'App.tsx'), 'utf8');
        expect(app).toContain('<WebHomeScreenHint />');
        const recovery = readFileSync(resolve(ROOT, 'src/screens/Recovery/RecoveryStartScreen.tsx'), 'utf8');
        expect(recovery.indexOf('{isWeb && !qrLast && qrPanel}')).toBeLessThan(recovery.indexOf("t('webApp.restore.optionTitle')"));
        expect(recovery.indexOf('{isWeb && qrLast && qrPanel}')).toBeGreaterThan(recovery.indexOf("t('recoveryStart.phraseTitle')"));
    });

    it('RED: a Share icon drawn as a coloured button beside the sentence is caught', () => {
        const asButton = `<View style={styles.bar}>
            <ActionPressable onPress={() => undefined}><Ionicons name="share-outline" size={18} color={COLORS.primaryLight} /></ActionPressable>
            <Text style={styles.text}>{t(key)}</Text>
            <ActionPressable accessibilityRole="button" onPress={() => setHidden(true)}><Ionicons name="close" /></ActionPressable>
        </View>`;
        expect(shareIconProblems(asButton)).toEqual([
            'the Share icon is not in the text colour',
            'the Share icon is not announced as an image',
            'the Share icon sits outside the sentence',
            'something besides the close control is pressable',
        ]);
    });

    it('the native builds draw neither web piece', () => {
        for (const file of ['src/platform/WebHomeScreenHint.tsx', 'src/platform/WebAppStoreCard.tsx']) {
            expect(readFileSync(resolve(ROOT, file), 'utf8')).toMatch(/\(\): null \{\n\s+return null;\n\}/);
        }
    });

    it('the web app may ask Apple\'s lookup, and nothing else new', () => {
        const nginx = readFileSync(resolve(ROOT, 'web-app/nginx.conf'), 'utf8');
        expect(nginx).toMatch(/connect-src 'self' https:\/\/api\.provian\.ai https:\/\/itunes\.apple\.com /);
    });

    it('the page is a Home Screen web app with the Provian name and icon', () => {
        const html = readFileSync(resolve(ROOT, 'public/index.html'), 'utf8');
        expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
        expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Provian" />');
        expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
        expect(html).toContain('<link rel="manifest" href="/manifest.json" />');
        const manifest = JSON.parse(readFileSync(resolve(ROOT, 'public/manifest.json'), 'utf8')) as { display: string; name: string; start_url: string; icons: { src: string }[] };
        expect(manifest).toMatchObject({ display: 'standalone', name: 'Provian', start_url: '/' });
        for (const icon of manifest.icons) expect(() => readFileSync(resolve(ROOT, 'public', icon.src.slice(1)))).not.toThrow();
    });

    it('provian.ai: the browser card speaks all 12 languages, and the iPhone card leads with the web app', () => {
        const card = readFileSync(resolve(ROOT, 'provian-website/src/components/WebAppCard.tsx'), 'utf8');
        const blocks = [...card.matchAll(/\n  ([a-z]{2}): \{\n([\s\S]*?)\n  \},/g)];
        expect(blocks.map(b => b[1]).sort()).toEqual(locales.map(f => f.slice(0, 2)).sort());
        for (const [, lang, body] of blocks) {
            for (const key of ['title', 'body', 'open', 'addPhoneLead', 'addPhone']) {
                expect(body, `${lang}.${key}`).toMatch(new RegExp(`(^|\\n)    ${key}: '.+',`));
            }
        }
        // The browser card reads right on a phone: it no longer says "on your computer" alone.
        expect(card).not.toContain('Use Provian on your computer');
        const pending = readFileSync(resolve(ROOT, 'provian-website/src/components/PendingStoreCard.tsx'), 'utf8');
        // While the iPhone app is in review, the main button opens the web app, above the email signup.
        const button = pending.indexOf('<a href={webAppHref || WEB_APP_URL} className="btn-primary');
        expect(button).toBeGreaterThan(-1);
        expect(button).toBeLessThan(pending.indexOf('<NotifyForm'));
        expect(pending).toContain("IOS_REVIEW_OPEN = 'Use Provian in your browser'");
        // Adding the iPhone app later copies the wallet to it; nothing says the wallet leaves the browser.
        for (const file of ['provian-website/src/components/PendingStoreCard.tsx', 'provian-website/src/content/public/download.md',
            'provian-website/src/content/public/promise.md', 'provian-website/public/legal/download.html', 'provian-website/public/legal/promise.html']) {
            const text = readFileSync(resolve(ROOT, file), 'utf8');
            expect(text, file).not.toMatch(/moves to the iPhone app/);
            expect(text, file).toMatch(/add it to the iPhone app when the app arrives\. It stays in your browser too\./);
        }
    });
});
