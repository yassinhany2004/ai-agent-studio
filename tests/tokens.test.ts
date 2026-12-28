import { describe, expect, it } from 'vitest';
import {
  IMAGE_TOKEN_ESTIMATE,
  calculateUsageCost,
  clampNumber,
  computeUsage,
  contextPercent,
  estimateAttachmentTokens,
  estimateConversationTokens,
  estimateMessageTokens,
  estimatePromptTokens,
  estimateTokens,
  formatCost,
  formatTokens,
  mergeUsage,
  truncateMiddle,
} from '../shared/tokens';
import type { ChatMessage } from '../shared/types';

describe('token estimator', () => {
  it('returns 0 for empty input', async () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens(null)).toBe(0);
    expect(estimateTokens(undefined)).toBe(0);
  });

  it('estimates Latin text at roughly 3.8 chars/token', async () => {
    const text = 'a'.repeat(380);
    expect(estimateTokens(text)).toBe(100);
  });

  it('charges non-Latin scripts (Arabic/CJK) more tokens per character', async () => {
    const arabic = 'مرحبا بالعالم هذا اختبار لتقدير عدد الرموز';
    const latinLength = arabic.length;
    expect(estimateTokens(arabic)).toBeGreaterThan(estimateTokens('a'.repeat(latinLength)));
    expect(estimateTokens('مرحبا')).toBe(Math.ceil(5 / 1.6));
  });

  it('counts message framing and attachments', async () => {
    const msg: ChatMessage = { role: 'user', content: 'hello' };
    expect(estimateMessageTokens(msg)).toBe(4 + estimateTokens('hello'));
    const withImage: ChatMessage = {
      role: 'user',
      content: '',
      attachments: [{ type: 'image', name: 'a.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA', size: 3 }],
    };
    expect(estimateMessageTokens(withImage)).toBe(4 + IMAGE_TOKEN_ESTIMATE);
    expect(
      estimateAttachmentTokens({ type: 'text', name: 'notes.txt', mime: 'text/plain', text: 'abc', size: 3 }),
    ).toBe(estimateTokens('abc') + estimateTokens('notes.txt') + 6);
  });

  it('sums conversation and prompt tokens including tool schemas', async () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    expect(estimateConversationTokens(msgs)).toBe(3 + estimateMessageTokens(msgs[0]) + estimateMessageTokens(msgs[1]));
    const withTools = estimatePromptTokens({
      system: 'You are helpful',
      messages: msgs,
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    });
    const withoutTools = estimatePromptTokens({ system: 'You are helpful', messages: msgs });
    expect(withTools).toBeGreaterThan(withoutTools);
  });
});

describe('usage, cost and formatting', () => {
  it('calculates cost from per-million pricing', async () => {
    expect(calculateUsageCost(1_000_000, 500_000, 2, 8)).toBe(6);
    expect(calculateUsageCost(1000, 500, 2, 8)).toBe(0.006);
    expect(calculateUsageCost(1000, 500, -5, NaN)).toBe(0);
  });

  it('computes usage with estimated flag and merges usage', async () => {
    const u = computeUsage({ promptTokens: 1000, completionTokens: 500, inputPrice: 2, outputPrice: 8 });
    expect(u).toMatchObject({ promptTokens: 1000, completionTokens: 500, totalTokens: 1500, cost: 0.006, estimated: false });
    const est = computeUsage({ promptTokens: 10, completionTokens: 20, estimated: true });
    expect(est.estimated).toBe(true);
    expect(est.cost).toBe(0);
    const merged = mergeUsage(u, est);
    expect(merged.promptTokens).toBe(1010);
    expect(merged.totalTokens).toBe(1530);
    expect(merged.estimated).toBe(true);
    expect(merged.cost).toBeCloseTo(0.006, 6);
  });

  it('formats tokens and costs compactly', async () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(12_345)).toBe('12.3k');
    expect(formatTokens(250_000)).toBe('250k');
    expect(formatTokens(2_500_000)).toBe('2.50M');
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.0042)).toBe('$0.00420');
    expect(formatCost(0.1234)).toBe('$0.1234');
    expect(formatCost(12.5)).toBe('$12.50');
  });

  it('clamps, computes context percent and truncates in the middle', async () => {
    expect(clampNumber('150', 0, 100, 50)).toBe(100);
    expect(clampNumber(-4, 0, 100, 50)).toBe(0);
    expect(clampNumber('abc', 0, 100, 50)).toBe(50);
    expect(contextPercent(64_000, 128_000)).toBe(50);
    expect(contextPercent(10, 0)).toBe(0);
    expect(contextPercent(999, 100)).toBe(100);
    const truncated = truncateMiddle('x'.repeat(500), 120);
    expect(truncated.length).toBeLessThan(200);
    expect(truncated).toContain('chars omitted');
    expect(truncated.startsWith('x')).toBe(true);
    expect(truncateMiddle('short', 120)).toBe('short');
  });
});
