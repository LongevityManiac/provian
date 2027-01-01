import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url));
const skill = read('skills/provian/SKILL.md').toString('utf8');

/** Installer files whose published checksum the skill does not state correctly. */
function wrongChecksums(text, files) {
    return Object.entries(files).filter(([name, bytes]) => {
        const stated = new RegExp(`\\[${name.replace('.', '\\.')}\\]\\([^)]*\\):\\s+\`([0-9a-f]{64})\``).exec(text)?.[1];
        return stated !== createHash('sha256').update(bytes).digest('hex');
    }).map(([name]) => name);
}

describe('agent skill installer checksums', () => {
    const files = {
        'install.sh': read('provian-website/public/install.sh'),
        'install.ps1': read('provian-website/public/install.ps1'),
    };
    it('states the checksum of each installer the website serves', () => {
        expect(wrongChecksums(skill, files)).toEqual([]);
    });
    it('reports a changed installer and a missing checksum', () => {
        expect(wrongChecksums(skill, { ...files, 'install.sh': Buffer.from('changed') })).toEqual(['install.sh']);
        expect(wrongChecksums('', files)).toEqual(['install.sh', 'install.ps1']);
    });
});
