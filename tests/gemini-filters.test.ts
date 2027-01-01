import { describe, expect, it } from 'vitest';
import { buildBody, geminiSafetySettings, geminiSupportsCivicIntegrity } from '../server/providers/gemini';
import type { ProviderChatRequest, ProviderConfig } from '../server/providers/types';

function req(model: string): ProviderChatRequest {
  return {
    model,
    system: 'You are a test assistant.',
    messages: [{ role: 'user', content: 'Hello' }],
    maxTokens: 128,
    temperature: 0.3,
    stream: false,
  };
}

function cfg(filtersOff: boolean | undefined): ProviderConfig {
  return { name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com', protocol: 'gemini', apiKey: 'k', geminiFiltersOff: filtersOff };
}

const categoriesOf = (body: Record<string, any>): string[] => (body.safetySettings || []).map((s: any) => s.category);

describe('Gemini filters switch', () => {
  it('sends no safetySettings at all when the account has not asked for it', () => {
    for (const off of [undefined, false]) {
      const body = buildBody(req('gemini-2.5-flash'), cfg(off));
      expect('safetySettings' in body).toBe(false);
    }
  });

  it('turns every category off on a model that accepts all five', () => {
    const body = buildBody(req('gemini-2.5-flash'), cfg(true));
    expect(categoriesOf(body)).toEqual([
      'HARM_CATEGORY_HARASSMENT',
      'HARM_CATEGORY_HATE_SPEECH',
      'HARM_CATEGORY_SEXUALLY_EXPLICIT',
      'HARM_CATEGORY_DANGEROUS_CONTENT',
      'HARM_CATEGORY_CIVIC_INTEGRITY',
    ]);
    for (const setting of body.safetySettings) expect(setting.threshold).toBe('BLOCK_NONE');
  });

  it('leaves CIVIC_INTEGRITY out on a model older than 1.5, which would 400 on it', () => {
    for (const model of ['gemini-pro', 'gemini-pro-vision', 'gemini-1.0-pro', 'models/gemini-1.0-pro-001']) {
      const body = buildBody(req(model), cfg(true));
      expect(categoriesOf(body)).toEqual([
        'HARM_CATEGORY_HARASSMENT',
        'HARM_CATEGORY_HATE_SPEECH',
        'HARM_CATEGORY_SEXUALLY_EXPLICIT',
        'HARM_CATEGORY_DANGEROUS_CONTENT',
      ]);
      expect(geminiSupportsCivicIntegrity(model)).toBe(false);
    }
  });

  it('treats 1.5 and newer as accepting the fifth category', () => {
    for (const model of ['gemini-1.5-pro', 'gemini-1.5-flash-002', 'gemini-2.0-flash', 'gemini-2.5-pro', 'models/gemini-2.5-pro', 'gemini-exp-1206']) {
      expect(geminiSupportsCivicIntegrity(model)).toBe(true);
      expect(geminiSafetySettings(model)).toHaveLength(5);
    }
  });

  it('keeps the rest of the body identical whether the switch is on or off', () => {
    const off = buildBody(req('gemini-2.5-flash'), cfg(false));
    const on = buildBody(req('gemini-2.5-flash'), cfg(true));
    const { safetySettings: _ignored, ...rest } = on;
    expect(rest).toEqual(off);
  });
});
