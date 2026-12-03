/**
 * The Android release build shrinks code with R8. The Google API client fills Drive's model
 * objects (File, FileList) by reflection over their @Key fields and generic signatures; without
 * keep rules R8 strips those fields and makes FileList abstract, and every Drive backup and
 * restore fails ("unable to create new instance of class ... because it is abstract"). These
 * rules must stay in the app's ProGuard file.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const RULES = readFileSync(resolve(__dirname, '../../../../android/app/proguard-rules.pro'), 'utf8');

/** `expo prebuild` rewrites the ProGuard file from app.json's expo-build-properties `extraProguardRules`. */
function prebuildRules(): string {
    const appJson = JSON.parse(readFileSync(resolve(__dirname, '../../../../app.json'), 'utf8')) as { expo: { plugins: unknown[] } };
    for (const plugin of appJson.expo.plugins) {
        if (Array.isArray(plugin) && plugin[0] === 'expo-build-properties') {
            const rules = (plugin[1] as { android?: { extraProguardRules?: string } }).android?.extraProguardRules;
            if (typeof rules === 'string') return rules;
        }
    }
    return '';
}

const REQUIRED: Array<[string, RegExp]> = [
    ['generic signatures and annotations kept', /^-keepattributes\s+[^\n]*\bSignature\b[^\n]*\bRuntimeVisibleAnnotations\b/m],
    ['Drive model classes kept whole', /^-keep class com\.google\.api\.services\.drive\.\*\* \{ \*; \}/m],
    ['Google API client kept whole', /^-keep class com\.google\.api\.client\.\*\* \{ \*; \}/m],
    ['GenericJson subclasses kept', /^-keep class \* extends com\.google\.api\.client\.json\.GenericJson \{ \*; \}/m],
    ['@Key fields kept', /^-keepclassmembers class \* \{\s*@com\.google\.api\.client\.util\.Key <fields>;\s*\}/m],
];

export function missingDriveRules(rules: string): string[] {
    const live = rules.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
    return REQUIRED.filter(([, pattern]) => !pattern.test(live)).map(([name]) => name);
}

describe('Android release shrinking keeps the Drive client working', () => {
    it('the app ProGuard file keeps the Drive model and the API client', () => {
        expect(missingDriveRules(RULES)).toEqual([]);
    });

    it('a regenerated Android project keeps them too (app.json carries the same rules)', () => {
        expect(missingDriveRules(prebuildRules())).toEqual([]);
    });

    it('RED: a file without them, or with them commented out, is caught', () => {
        expect(missingDriveRules('-keep class com.swmansion.reanimated.** { *; }\n')).toHaveLength(REQUIRED.length);
        const commented = RULES.split('\n').map(line => (line.includes('com.google.api.services.drive') ? `# ${line}` : line)).join('\n');
        expect(missingDriveRules(commented)).toEqual(['Drive model classes kept whole']);
    });
});
