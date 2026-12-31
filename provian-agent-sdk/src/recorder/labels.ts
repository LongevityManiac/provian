/**
 * The names the recorder may write down and send: a tool's own name and a model's id.
 *
 * Both come from records other programs wrote, and what stands there is not always a name: a title made
 * of a command, a model loaded from a file on this computer, a server the person named after a client.
 * Whatever could be one of those is replaced by `other`. Nothing is shortened to fit, so a part of a
 * path never passes for a name.
 */

/** The longest name in any row, report or action. An app may count on it. */
export const LABEL_MAX = 80;
const OTHER = 'other';
/** What providers let a tool be called. No dot, slash, colon or space: those are in paths and titles. */
const TOOL_NAME = /^[A-Za-z0-9_-]+$/;
/** A file's ending. A version (`gpt-4.1`, `qwen2.5-coder`) has a digit after its last dot. */
const FILE_ENDING = /\.[A-Za-z][A-Za-z0-9]*$|\.(?:gguf|ggml|safetensors|llamafile|bin|pth?|onnx)(?![A-Za-z0-9])/i;

/**
 * A tool's name as it may be sent. An MCP tool is called `mcp__<server>__<tool>`, and the server's name is
 * whatever the person called it (a client, or a path with its slashes made underscores), so only what
 * follows the last `__` is kept.
 */
export function toolLabel(name: string): string {
  const own = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : /^mcp_/i.test(name) ? '' : name;
  return own.length <= LABEL_MAX && TOOL_NAME.test(own) ? own : OTHER;
}

/** A model's id as it may be sent: `model` or `vendor/model`. */
export function modelLabel(id: string): string {
  // A fine-tuned model's id ends with its owner's organization and the name they gave it.
  const own = /^(ft:[^:]+):/.exec(id)?.[1] ?? id;
  const path = own.split('/').length > 2 || /^[A-Za-z]:\//.test(own) || own.includes('\\') || FILE_ENDING.test(own);
  // An `arn:` id holds an account's number.
  return own.length > LABEL_MAX || path || /^arn:/i.test(own) || !/^[\x21-\x7e]+$/.test(own) ? OTHER : own;
}
