/**
 * A Windows command line split into its words, as the C runtime splits a program's own arguments: the
 * program name runs to the next quote when quoted (no escapes in it), else to the first space; after it,
 * spaces separate words outside quotes, a quote toggles quoting, `\"` is a literal quote, 2n backslashes
 * before a quote are n backslashes and the quote toggles, and backslashes elsewhere are literal.
 */
export function windowsArgv(commandLine: string): string[] {
  const out: string[] = [];
  let i = 0;
  const s = commandLine;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (i >= s.length) return out;
  let first = '';
  if (s[i] === '"') { i++; while (i < s.length && s[i] !== '"') first += s[i++]; i++; }
  else while (i < s.length && !/\s/.test(s[i])) first += s[i++];
  out.push(first);
  let word = '', inWord = false, quoted = false;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      let n = 0; while (s[i] === '\\') { n++; i++; }
      if (s[i] === '"') { word += '\\'.repeat(n >> 1); if (n & 1) { word += '"'; i++; } inWord = true; }
      else { word += '\\'.repeat(n); inWord = true; }
      continue;
    }
    if (c === '"') {
      if (quoted && s[i + 1] === '"') { word += '"'; i += 2; inWord = true; continue; }
      quoted = !quoted; inWord = true; i++; continue;
    }
    if (!quoted && /\s/.test(c)) { if (inWord) { out.push(word); word = ''; inWord = false; } i++; continue; }
    word += c; inWord = true; i++;
  }
  if (inWord) out.push(word);
  return out;
}
