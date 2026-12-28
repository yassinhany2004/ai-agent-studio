export interface OptimizedOutput {
  text: string;
  truncated: boolean;
  originalChars: number;
  includedChars: number;
  omittedChars: number;
}

const KEY_LINE_RE = new RegExp(
  [
    '\\b(error|exception|failed|failure|fatal|denied|not found|cannot|unable|refused|timeout|timed out|warning)\\b',
    '(?:^|\\s)(?:[\\w.@-]+\\/)+[\\w.@-]+\\.(?:java|kt|smali|xml|json|js|ts|tsx|jsx|py|html|css|so|dex|apk|gradle|properties|md)\\b',
    'https?://',
    '\\b(permission|secret|api[_-]?key|token|password|credential|exported|debuggable)\\b',
    '^(?:package:|uses-permission:|launchable-activity:|sdkVersion:|targetSdkVersion:)',
  ].join('|'),
  'i',
);

/**
 * Truncates long tool output before it is sent back to the model.
 * Keeps the head, tail, and high-signal lines (errors, file paths, permissions)
 * from the middle so debugging information survives while tokens stay bounded.
 */
export function optimizeToolOutput(toolName: string, rawText: string, maxChars = 7000): OptimizedOutput {
  const text = String(rawText ?? '');
  const originalChars = text.length;
  if (originalChars <= maxChars) {
    return { text, truncated: false, originalChars, includedChars: originalChars, omittedChars: 0 };
  }

  const lines = text.split('\n');
  const headBudget = Math.floor(maxChars * 0.42);
  const tailBudget = Math.floor(maxChars * 0.28);
  const keyBudget = Math.floor(maxChars * 0.2);

  const head: string[] = [];
  let headLen = 0;
  let headEnd = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const clipped = line.length > 600 ? `${line.slice(0, 600)}…` : line;
    if (headLen + clipped.length + 1 > headBudget && head.length > 0) break;
    head.push(clipped);
    headLen += clipped.length + 1;
    headEnd = i + 1;
  }

  const tail: string[] = [];
  let tailLen = 0;
  let tailStart = lines.length;
  for (let i = lines.length - 1; i >= headEnd; i--) {
    const line = lines[i];
    const clipped = line.length > 600 ? `${line.slice(0, 600)}…` : line;
    if (tailLen + clipped.length + 1 > tailBudget && tail.length > 0) break;
    tail.unshift(clipped);
    tailLen += clipped.length + 1;
    tailStart = i;
  }

  const middle = lines.slice(headEnd, Math.max(headEnd, tailStart));
  const keyLines: string[] = [];
  let keyLen = 0;
  let omittedLines = 0;
  for (const line of middle) {
    if (KEY_LINE_RE.test(line)) {
      const clipped = line.length > 320 ? `${line.slice(0, 320)}…` : line;
      if (keyLen + clipped.length + 1 <= keyBudget) {
        keyLines.push(clipped);
        keyLen += clipped.length + 1;
        continue;
      }
    }
    omittedLines++;
  }

  const omittedChars = Math.max(
    0,
    originalChars - (head.join('\n').length + tail.join('\n').length + keyLines.join('\n').length),
  );
  const parts: string[] = [...head];
  parts.push(
    `\n… [${toolName || 'tool'} output truncated: ${originalChars} chars / ${lines.length} lines total; ` +
      `${omittedLines} middle line(s) omitted, key lines preserved]\n`,
  );
  if (keyLines.length) {
    parts.push('--- key lines from omitted section ---', ...keyLines, '--- end key lines ---\n');
  }
  parts.push(...tail);

  const out = parts.join('\n');
  return {
    text: out,
    truncated: true,
    originalChars,
    includedChars: out.length,
    omittedChars,
  };
}
