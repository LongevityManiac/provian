import { describe, expect, it } from 'vitest';
import { detectTool } from './report-pe';

describe('report-pe detectTool: the coding tool a commit came from', () => {
  it('Grok Build terminal tool: GROK_AGENT on every command it runs', () => {
    expect(detectTool({ GROK_AGENT: '1', TERM_PROGRAM: 'Apple_Terminal' })).toBe('grok-build');
  });
  it('Grok Build desktop agent: CURSOR_AGENT wins over the desktop terminal\'s TERM_PROGRAM=vscode', () => {
    expect(detectTool({ CURSOR_AGENT: '1', TERM_PROGRAM: 'vscode' })).toBe('grok-build');
  });
  it('a TERM_PROGRAM naming Grok Build (or its former name) is Grok Build', () => {
    expect(detectTool({ TERM_PROGRAM: 'grok-build' })).toBe('grok-build');
    expect(detectTool({ TERM_PROGRAM: 'Cursor' })).toBe('grok-build');
  });
  it('RED CONTROL: a plain VS Code terminal and an unmarked shell are not Grok Build', () => {
    expect(detectTool({ TERM_PROGRAM: 'vscode' })).toBe('vscode');
    expect(detectTool({})).toBe('unknown');
    expect(detectTool({ CLAUDE_CODE: '1' })).toBe('claude-code');
  });
});
