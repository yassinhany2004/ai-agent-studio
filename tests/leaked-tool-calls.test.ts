import { describe, expect, it } from 'vitest';
import { extractLeakedToolCalls, splitStreamSafe } from '../server/agent/leakedToolCalls';

// The real tokens use a fullwidth bar and a separator glyph, not ASCII.
const BAR = '\uFF5C';
const SEP = '\u2581';
const CALLS_OPEN = `<${BAR}tool${SEP}calls${BAR}>`;
const CALL_BEGIN = `<${BAR}tool${SEP}call${SEP}begin${BAR}>`;
const CALL_END = `<${BAR}tool${SEP}call${SEP}end${BAR}>`;
const CALLS_CLOSE = `<${BAR}/tool${SEP}calls${BAR}>`;
const FENCE = '```';

describe('leaked tool calls', () => {
  it('parses DeepSeek special tokens written with fullwidth bars', () => {
    const block = `${CALLS_OPEN}${CALL_BEGIN}function${SEP}run_command\n${FENCE}json\n{"command":"ls -la /home"}\n${FENCE}${CALL_END}${CALLS_CLOSE}`;
    const out = extractLeakedToolCalls(`تمام، هشوف الملفات.\n${block}`);
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].name).toBe('run_command');
    expect(JSON.parse(out.calls[0].arguments)).toEqual({ command: 'ls -la /home' });
    expect(out.text).toBe('تمام، هشوف الملفات.');
    expect(out.text).not.toContain(BAR);
    expect(out.text).not.toContain(SEP);
  });

  it('parses the same block without the markdown fence', () => {
    const raw = `${CALL_BEGIN}function${SEP}read_file{"path":"a.txt"}${CALL_END}`;
    const out = extractLeakedToolCalls(raw);
    expect(out.calls).toHaveLength(1);
    expect(JSON.parse(out.calls[0].arguments)).toEqual({ path: 'a.txt' });
    expect(out.text).toBe('');
  });

  it('still parses the ASCII DSML form', () => {
    const raw = '<|DSML| calls><|DSML| invoke name="terminal_run"><|DSML| parameter name="command">echo hi</|DSML| parameter></|DSML| invoke></|DSML| calls>';
    const out = extractLeakedToolCalls(`قبل\n${raw}\nبعد`);
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].name).toBe('terminal_run');
    expect(JSON.parse(out.calls[0].arguments)).toEqual({ command: 'echo hi' });
    expect(out.text).not.toContain('DSML');
  });

  it('never leaves markup behind when it cannot parse the block', () => {
    const raw = `${CALLS_OPEN}${CALL_BEGIN}garbage${CALL_END}${CALLS_CLOSE}`;
    const out = extractLeakedToolCalls(raw);
    expect(out.calls).toHaveLength(0);
    expect(out.text).not.toContain(BAR);
    expect(out.text).not.toContain('tool');
  });

  it('parses the spaced ASCII form: < | DSML | calls>', () => {
    const raw = '< | DSML | calls> < | DSML | invoke name="run_command"> < | DSML | parameter name="command" string="true">cd lab && sed -n 90,220p out.txt</ | DSML | parameter> </ | DSML | invoke> </ | DSML | calls>';
    const out = extractLeakedToolCalls(`قبل\n${raw}\nبعد`);
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].name).toBe('run_command');
    expect(JSON.parse(out.calls[0].arguments)).toEqual({ command: 'cd lab && sed -n 90,220p out.txt' });
    expect(out.text).not.toContain('DSML');
    expect(out.text.trim()).toBe('قبل\n\nبعد'.trim());
  });
});

describe('streaming guard', () => {
  it('holds a tail that may be the start of a tag', () => {
    expect(splitStreamSafe(`hello <${BAR}tool`).safe).toBe('hello ');
    expect(splitStreamSafe(`hello <${BAR}tool`).hold).toBe(`<${BAR}tool`);
  });

  it('releases everything once the tag closes', () => {
    const s = 'hello <|tool calls|> world';
    expect(splitStreamSafe(s)).toEqual({ safe: s, hold: '' });
  });

  it('releases prose that merely contains a less-than sign', () => {
    expect(splitStreamSafe('a < b')).toEqual({ safe: 'a < b', hold: '' });
    expect(splitStreamSafe('plain text')).toEqual({ safe: 'plain text', hold: '' });
  });
});
