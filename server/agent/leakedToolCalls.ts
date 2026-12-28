/**
 * Some models leak their tool-call protocol into the visible text instead of
 * returning structured tool calls. The runner parses that text here so the user
 * sees a tool card (or, when the payload is broken, one small notice) rather
 * than a wall of markup.
 *
 * Formats seen in the wild, all handled below:
 *  - DSML:        <|DSML| calls> <|DSML| invoke> name="terminal_run" ...
 *  - Hermes/DeepSeek: <|tool_call|>{"name": "...", "arguments": {...}}<|/tool_call|>
 *  - function tag: <function=terminal_run>{"command":"..."}</function>
 *  - plain JSON:   {"name": "terminal_run", "arguments": {"command": "..."}}
 */

export interface LeakedCall {
  name: string;
  arguments: string;
}

export interface LeakResult {
  text: string;
  calls: LeakedCall[];
  unparsed: string[];
}

const MARKUP_HINT = /<\|\s*(DSML|tool_call|tool_calls|tool|function|invoke)\b|<function\s*=|<\/\|\s*(DSML|tool_call)\s*\|>/i;

/** A bare JSON tool-call object sitting on its own line (not inside prose/code). */
const PLAIN_JSON_LINE = /^[ \t]*\{\s*"(?:name|tool)"\s*:\s*"[^"]+"\s*,\s*"(?:arguments|parameters|args)"\s*:\s*\{[\s\S]*?\}\s*\}[ \t]*$/m;

function safeJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Pull the parameter list out of a DSML invoke block. */
function parseDsml(block: string): LeakedCall | null {
  // The tool name: `invoke name="x"`, or a bare `name="x"` before the first parameter.
  const invokeName = /<\|\s*DSML\s*\|\s*invoke[^>]*?\bname\s*=\s*"([^"]+)"/i.exec(block);
  const firstParamAt = block.search(/<\|\s*DSML\s*\|\s*parameter\b/i);
  const head = firstParamAt >= 0 ? block.slice(0, firstParamAt) : block;
  const looseName = /name\s*=\s*"([^"]+)"/i.exec(head);
  const name = (invokeName ? invokeName[1] : looseName ? looseName[1] : '').trim();
  if (!name) return null;

  const args: Record<string, unknown> = {};
  const paramRe = /<\|\s*DSML\s*\|\s*parameter\b([^>]*)>([\s\S]*?)(?=<\|\s*DSML\s*\|\s*parameter\b|<\/\|\s*DSML\s*\|\s*(?:parameter|invoke|calls)\s*>|<\|\s*DSML\s*\|\s*calls\s*>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = paramRe.exec(block))) {
    const attrs = m[1] || '';
    const key = (/name\s*=\s*"([^"]+)"/i.exec(attrs) || [])[1];
    if (!key) continue;
    const raw = (m[2] || '').replace(/<\/?\s*\|?\s*DSML\s*\|?\s*[^>]*>/gi, '');
    const value = raw.replace(/<[^>]*>/g, '').trim();
    args[key] = value;
  }
  if (!Object.keys(args).length) return null;
  return { name, arguments: JSON.stringify(args) };
}

function parseJsonCall(raw: string): LeakedCall | null {
  const obj = safeJson(raw.trim());
  if (!obj) return null;
  const name = typeof obj.name === 'string' ? obj.name : typeof obj.tool === 'string' ? obj.tool : '';
  if (!name) return null;
  const args = obj.arguments ?? obj.parameters ?? obj.args ?? {};
  return { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) };
}

export function extractLeakedToolCalls(input: string): LeakResult {
  const text = String(input || '');
  if (!text) return { text, calls: [], unparsed: [] };
  const hasMarkup = MARKUP_HINT.test(text);
  const hasPlainJson = PLAIN_JSON_LINE.test(text);
  if (!hasMarkup && !hasPlainJson) return { text, calls: [], unparsed: [] };

  const calls: LeakedCall[] = [];
  const unparsed: string[] = [];
  let cleaned = text;

  // DSML blocks: from the opening marker to the closing calls tag (or the end).
  const dsmlRe = /<\|\s*DSML\s*\|\s*calls\s*>([\s\S]*?)(?:<\/\|\s*DSML\s*\|\s*calls\s*>|$)/gi;
  cleaned = cleaned.replace(dsmlRe, (whole, inner) => {
    const call = parseDsml(String(inner));
    if (call) calls.push(call);
    else unparsed.push(whole.trim());
    return '';
  });

  // Hermes / DeepSeek tool_call blocks.
  const hermesRe = /<\|\s*tool_calls?\s*\|>([\s\S]*?)(?:<\|\s*\/\s*tool_calls?\s*\|>|$)/gi;
  cleaned = cleaned.replace(hermesRe, (whole, inner) => {
    const call = parseJsonCall(String(inner)) || parseDsml(String(inner));
    if (call) calls.push(call);
    else unparsed.push(whole.trim());
    return '';
  });

  // <function=name>{...}</function>
  const fnRe = /<function\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)(?:<\/function>|$)/gi;
  cleaned = cleaned.replace(fnRe, (whole, name, inner) => {
    const body = String(inner).trim();
    const obj = safeJson(body);
    if (obj) {
      calls.push({ name: String(name), arguments: JSON.stringify(obj) });
      return '';
    }
    const call = parseDsml(String(inner));
    if (call) calls.push(call);
    else unparsed.push(whole.trim());
    return '';
  });

  // Bare JSON tool-call objects on their own line.
  const jsonRe = /\{\s*"(?:name|tool)"\s*:\s*"[^"]+"\s*,\s*"(?:arguments|parameters|args)"\s*:\s*\{[\s\S]*?\}\s*\}/g;
  cleaned = cleaned.replace(jsonRe, (whole) => {
    const call = parseJsonCall(whole);
    if (!call) return whole;
    calls.push(call);
    return '';
  });

  // Leftover fragments of the protocol must never reach the screen.
  cleaned = cleaned
    .replace(/<\|\s*(DSML|tool_calls?|function|invoke|parameter)\s*\|?/gi, '')
    .replace(/<\/\|\s*(DSML|tool_calls?|function|invoke|parameter)\s*\|?>/gi, '')
    .replace(/<\s*\/?\s*\|?\s*DSML\s*\|?\s*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text: cleaned, calls, unparsed };
}

/** Titles must never carry the model's own bracket or tag artifacts. */
export function stripTitleArtifacts(raw: string): string {
  let t = String(raw || '');
  // Leading bracketed tags like "[G] [G]", "【thinking】", "<|tag|>", "(note)".
  for (let i = 0; i < 6; i++) {
    const next = t
      .replace(/^\s*\[[^\]]{0,40}\]\s*/, '')
      .replace(/^\s*【[^】]{0,40}】\s*/, '')
      .replace(/^\s*<\|[^|]{0,40}\|>\s*/, '')
      .replace(/^\s*<[^>]{0,40}>\s*/, '')
      .replace(/^\s*\((?:thinking|note|analysis)[^)]{0,60}\)\s*/i, '')
      .replace(/^\s*(?:…|\.\.\.|\.{2,})\s*/, '');
    if (next === t) break;
    t = next;
  }
  // Any bracketed or protocol tag left inside the title is the model's own artifact.
  t = t
    .replace(/\s*\[[^\]]{0,20}\]/g, ' ')
    .replace(/\s*<\|\s*[^|]{0,40}\s*\|>/g, ' ')
    .replace(/\s*<\|?\s*\/?\s*(?:DSML|tool_calls?|function|invoke|parameter|end|thinking)\s*\|?>/gi, ' ');
  return t.replace(/\s+/g, ' ').trim();
}
