/**
 * The restore and re-key screens offer the same macOS/Linux ↔ Windows choice as the connect screen,
 * and show the command for the chosen OS: the PowerShell installer on Windows, never install.sh.
 *
 * The builders' Windows lines are proven in agentRecovery.test.ts and agentRekeyCrypto.test.ts.
 *
 * RED control: a screen that still renders the sh command alone (no toggle, or the toggle not
 * wired to the command it shows) fails the source checks below.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const toggleSrc = readFileSync(resolve(__dirname, 'RestoreOsToggle.tsx'), 'utf8');

describe('restore / re-key: the command matches the chosen OS', () => {
    it('the toggle picks the Windows command only for Windows', () => {
        expect(toggleSrc).toContain("return os === 'windows' ? commands.windowsCommand : commands.command;");
    });

    for (const screen of ['RecoverAgentScreen.tsx', 'RekeyAgentScreen.tsx']) {
        it(`${screen} renders the toggle and shows the chosen OS's command`, () => {
            const src = readFileSync(resolve(__dirname, screen), 'utf8');
            expect(src).toContain('<RestoreOsToggle os={os} onChange={setOs} />');
            expect(src).toContain('const command = commands ? restoreCommandFor(os, commands) : null;');
            expect(src).toMatch(/setCommands\(\{ command: \w+\.command, windowsCommand: \w+\.windowsCommand \}\)/);
            expect(src).not.toMatch(/setCommand\(/);
        });
    }
});
