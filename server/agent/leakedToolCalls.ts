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

/**
 * DeepSeek and friends emit their tool protocol with full-width bars and a
 * separator glyph rather than ASCII, so the markers arrive as <|tool calls|>,
 * <|tool call begin|> and "function run_command". Mapping those characters up
 * front is what makes the markup recognisable at all; without it the whole
 * block is ordinary prose and lands in the bubble, which is what happened.
 */
function normalizeMarkup(input: string): string {
  return input
    // A spaced form of the same tokens shows up too: "< | DSML | calls>".
    .replace(/<\s+\|/g, '<|')
    .replace(/<\/\s+\|/g, '</|')
    .replace(/\|\s+>/g, '|>')
    .replace(/\uFF5C/g, '|')
    .replace(/\u2581/g, ' ')
    .replace(/\uFF1C/g, '<')
    .replace(/\uFF1E/g, '>');
}

const MARKUP_HINT = /<\|\s*(DSML|tool[\s_]*calls?|tool[\s_]*call[\s_]*(?:begin|end)|tool|function|invoke)\b|<function\s*=|<\/\|\s*(DSML|tool[\s_]*calls?)\s*\|>/i;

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

/**
 * DeepSeek's own special-token form, after normalizeMarkup:
 *   <|tool calls|><|tool call begin|>function run_command
 *   ```json {"command": "..."} ```
 *   <|tool call end|><|/tool calls|>
 * The tool name follows the word "function"; the arguments are the JSON after
 * it, sometimes inside a markdown fence.
 */
function parseDeepseekBlock(block: string): LeakedCall[] {
  const out: LeakedCall[] = [];
  const beginRe = /<\|\s*tool\s*call\s*begin\s*\|>([\s\S]*?)(?=<\|\s*tool\s*call\s*end\s*\|>|<\|\s*tool\s*call\s*begin\s*\|>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = beginRe.exec(block))) {
    const body = (m[1] || '').trim();
    const named = /^function\s+([A-Za-z0-9_.:-]+)\s*([\s\S]*)$/i.exec(body);
    if (!named) continue;
    const name = named[1];
    const rest = (named[2] || '')
      .trim()
      .replace(/^```[a-zA-Z]*\s*/, '')
      .replace(/```\s*$/, '')
      .trim();
    if (!rest) {
      out.push({ name, arguments: '{}' });
      continue;
    }
    const parsed = safeJson(rest);
    out.push({ name, arguments: parsed ? JSON.stringify(parsed) : rest });
  }
  return out;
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
  const text = normalizeMarkup(String(input || ''));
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
  const hermesRe = /<\|\s*tool[\s_]*calls?\s*\|>([\s\S]*?)(?:<\|\s*\/\s*tool[\s_]*calls?\s*\|>|$)/gi;
  cleaned = cleaned.replace(hermesRe, (whole, inner) => {
    const deepseek = parseDeepseekBlock(String(inner));
    if (deepseek.length) {
      calls.push(...deepseek);
      return '';
    }
    const call = parseJsonCall(String(inner)) || parseDsml(String(inner));
    if (call) calls.push(call);
    else unparsed.push(whole.trim());
    return '';
  });

  // A begin/end block that arrived without its outer calls wrapper.
  const bareBeginRe = /<\|\s*tool\s*call\s*begin\s*\|>[\s\S]*?(?:<\|\s*tool\s*call\s*end\s*\|>|$)/gi;
  cleaned = cleaned.replace(bareBeginRe, (whole) => {
    const parsed = parseDeepseekBlock(whole);
    if (parsed.length) {
      calls.push(...parsed);
      return '';
    }
    unparsed.push(whole.trim());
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
    .replace(/<\|\s*(DSML|tool[\s_]*calls?|tool[\s_]*call[\s_]*(?:begin|end)|function|invoke|parameter)[^>]*>/gi, '')
    .replace(/<\/\|\s*(DSML|tool[\s_]*calls?|tool[\s_]*call[\s_]*(?:begin|end)|function|invoke|parameter)\s*\|?>/gi, '')
    .replace(/<\s*\/?\s*\|?\s*DSML\s*\|?\s*>/gi, '')
    .replace(/^\s*function\s+[A-Za-z0-9_.:-]+\s*$/gim, '')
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

/**
 * Split streamed text into what is safe to paint now and a tail that might be
 * the beginning of a tool-call tag. A per-delta regex paints the opening
 * bracket of a tag and then has to erase it, which reads as flicker; holding
 * the tail until the tag closes (or is proven to be prose) never shows it.
 */
export function splitStreamSafe(input: string): { safe: string; hold: string } {
  const text = String(input || '');
  const lastOpen = Math.max(text.lastIndexOf('<'), text.lastIndexOf('\uFF1C'));
  if (lastOpen < 0) return { safe: text, hold: '' };
  const tail = text.slice(lastOpen);
  if (/[>\uFF1E]/.test(tail)) return { safe: text, hold: '' };
  // "a < b" is prose: only a bracket followed by a marker character can start
  // a tag, so anything else is released at once.
  if (!/[|\uFF5C/!A-Za-z]/.test(tail.slice(1, 2))) return { safe: text, hold: '' };
  // A lone '<' that never closes is prose (math, an arrow), not a tag: holding
  // it forever would stall the stream.
  if (tail.length > 200) return { safe: text, hold: '' };
  return { safe: text.slice(0, lastOpen), hold: tail };
}
