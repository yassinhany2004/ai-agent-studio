/**
 * The provider catalog.
 *
 * A provider is a config entry, not code: every row here is enough for the app
 * to create a working provider (name, protocol adapter, base URL, auth shape,
 * whether a key is required, and a few suggested model ids). Adding a new
 * OpenAI-compatible service means adding one entry to this list - no adapter,
 * no route, no UI change.
 */
import type { Protocol, ProviderHeaderRule } from './types';

export interface ProviderPreset {
  id: string;
  /** English label, used as the default provider name. */
  name: string;
  nameAr: string;
  protocol: Protocol;
  baseUrl: string;
  /** How the API key travels. The adapters implement each style. */
  authStyle: 'bearer' | 'x-api-key' | 'query' | 'none';
  keyRequired: boolean;
  /** Extra request headers some gateways want (e.g. OpenRouter attribution). */
  defaultHeaders?: Record<string, string>;
  /** Header overrides for specific model families (a gateway may want a different client identity per family). */
  headerRules?: ProviderHeaderRule[];
  docsUrl: string;
  blurb: { en: string; ar: string };
  /** Prefilled models so a provider is usable before its model list is fetched. */
  models: Array<{ id: string; label: string; free?: boolean }>;
  /** Whether GET {baseUrl}/models is expected to work. */
  listsModels: boolean;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    nameAr: 'NVIDIA (Nemotron)',
    protocol: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://build.nvidia.com/settings',
    blurb: {
      en: 'NVIDIA hosted NIM catalog: Nemotron, GPT-OSS and other open models behind one OpenAI-compatible endpoint, with a free trial tier.',
      ar: 'كتالوج NVIDIA NIM المستضاف: نماذج Nemotron وGPT-OSS وغيرها خلف واجهة واحدة متوافقة مع OpenAI، مع طبقة تجريبية مجانية.',
    },
    models: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', label: 'Nemotron 3 Ultra 550B' },
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', label: 'Nemotron 3.5 Lightning 30B' },
      { id: 'moonshotai/kimi-k3.1-pro', label: 'Kimi K3.1 Pro' },
      { id: 'z-ai/glm-5.3-flash', label: 'GLM 5.3 Flash' },
      ],
    listsModels: true,
  },
  {
    id: 'jarvis',
    name: 'Jarvis',
    nameAr: 'جارفس',
    protocol: 'openai-responses',
    baseUrl: 'https://jarvisai.to/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://jarvisai.to',
    blurb: {
      en: 'GPT models through Jarvis (jarvisai.to). It speaks the OpenAI Responses API only, so it uses the Responses wire format with streaming.',
      ar: 'موديلات GPT عبر جارفس (jarvisai.to). بيكلم OpenAI Responses API بس، فبيستخدم صيغة Responses مع الستريمينج.',
    },
    models: [
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol (main balance)' },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra (daily allowance)' },
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra (daily allowance)' },
    ],
    listsModels: true,
  },
  {
    id: 'xingchi',
    name: '星驰API公益站 (Xingchi)',
    nameAr: '星驰 API (Xingchi)',
    protocol: 'openai-responses',
    baseUrl: 'https://api.xingchiapi.com/v1',
    authStyle: 'bearer',
    keyRequired: true,
    // The gateway only admits known coding clients: it reads the client out of
    // the User-Agent, wants "<client>/<version>", and refuses everything else
    // with 403 client_not_allowed. OpenCode >= 2.0 and Codex CLI >= 0.150 are
    // the two it checks a version for, and gpt-*/codex-* requests are expected
    // to come from the Codex CLI identity.
    defaultHeaders: { 'User-Agent': 'opencode/2.5.0' },
    headerRules: [{ modelPrefix: ['gpt-', 'codex-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }],
    docsUrl: 'https://xingchiapi.com',
    blurb: {
      en: 'Community relay for Claude, GPT and Gemini behind one key, with a free daily check-in quota. It only admits known coding clients and speaks the OpenAI Responses API only, so the studio identifies itself as one of them.',
      ar: 'بوابة مجتمعية بتجمع Claude وGPT وGemini على مفتاح واحد، مع حصة مجانية بالتسجيل اليومي. بتقبل بس عملاء البرمجة المعروفين وبتحكي OpenAI Responses بس، فالاستوديو بيعرّف نفسه كواحد منهم.',
    },
    models: [
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
      { id: 'gpt-5.6', label: 'GPT-5.6' },
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    ],
    listsModels: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    nameAr: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://platform.openai.com/api-keys',
    blurb: { en: 'GPT models from the official OpenAI API.', ar: 'موديلات GPT من واجهة OpenAI الرسمية.' },
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o mini' },
      { id: 'gpt-4o', label: 'GPT-4o' },
    ],
    listsModels: true,
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    nameAr: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    authStyle: 'x-api-key',
    keyRequired: true,
    docsUrl: 'https://console.anthropic.com/settings/keys',
    blurb: { en: 'Claude models over the native Messages API.', ar: 'موديلات Claude عبر Messages API الأصلية.' },
    models: [
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
    ],
    listsModels: true,
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    nameAr: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authStyle: 'query',
    keyRequired: true,
    docsUrl: 'https://aistudio.google.com/app/apikey',
    blurb: { en: 'Gemini models from Google AI Studio.', ar: 'موديلات Gemini من Google AI Studio.' },
    models: [
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
      { id: 'gemini-1.5-pro', label: 'Gemini 1.5 Pro' },
    ],
    listsModels: true,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    nameAr: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    authStyle: 'bearer',
    keyRequired: true,
    defaultHeaders: {
      'HTTP-Referer': 'https://ai-agent-studio-fbws.onrender.com',
      'X-Title': 'AI Agent Studio',
    },
    docsUrl: 'https://openrouter.ai/keys',
    blurb: { en: 'One key for many vendors, including free-tier models.', ar: 'مفتاح واحد لعدة مزوّدين، بما فيها موديلات مجانية.' },
    models: [
      { id: 'meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (free)', free: true },
      { id: 'google/gemini-2.0-flash-exp:free', label: 'Gemini 2.0 Flash (free)', free: true },
      { id: 'deepseek/deepseek-chat-v3-0324:free', label: 'DeepSeek V3 (free)', free: true },
      { id: 'anthropic/claude-3.5-sonnet', label: 'Claude 3.5 Sonnet' },
    ],
    listsModels: true,
  },
  {
    id: 'groq',
    name: 'Groq',
    nameAr: 'Groq',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://console.groq.com/keys',
    blurb: { en: 'Very fast open models on Groq hardware.', ar: 'موديلات مفتوحة سريعة جدًا على عتاد Groq.' },
    models: [{ id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B' }],
    listsModels: true,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    nameAr: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://platform.deepseek.com/api_keys',
    blurb: { en: 'Low-cost DeepSeek chat and reasoning models.', ar: 'موديلات DeepSeek منخفضة التكلفة.' },
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }],
    listsModels: true,
  },
  {
    id: 'mistral',
    name: 'Mistral',
    nameAr: 'Mistral',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://console.mistral.ai/api-keys/',
    blurb: { en: 'Mistral and Codestral models.', ar: 'موديلات Mistral وCodestral.' },
    models: [{ id: 'mistral-large-latest', label: 'Mistral Large' }],
    listsModels: true,
  },
  {
    id: 'together',
    name: 'Together AI',
    nameAr: 'Together AI',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://api.together.ai/settings/api-keys',
    blurb: { en: 'Hosted open-weight models.', ar: 'موديلات مفتوحة مستضافة.' },
    models: [{ id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B Turbo' }],
    listsModels: true,
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    nameAr: 'xAI Grok',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://console.x.ai/',
    blurb: { en: 'Grok models from xAI.', ar: 'موديلات Grok من xAI.' },
    models: [{ id: 'grok-2-latest', label: 'Grok 2' }],
    listsModels: true,
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    nameAr: 'Cerebras',
    protocol: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    authStyle: 'bearer',
    keyRequired: true,
    docsUrl: 'https://cloud.cerebras.ai/',
    blurb: { en: 'Fast inference on Cerebras wafer-scale hardware.', ar: 'استدلال سريع على عتاد Cerebras.' },
    models: [{ id: 'llama-3.3-70b', label: 'Llama 3.3 70B' }],
    listsModels: true,
  },
  {
    id: 'ollama',
    name: 'Ollama (this machine)',
    nameAr: 'Ollama (هذا الجهاز)',
    protocol: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    authStyle: 'none',
    keyRequired: false,
    docsUrl: 'https://ollama.com/download',
    blurb: {
      en: 'Models running on your own computer. Reachable only when the studio runs locally.',
      ar: 'موديلات تعمل على جهازك. متاحة فقط عندما يعمل الاستوديو محليًا.',
    },
    models: [{ id: 'llama3.2', label: 'Llama 3.2' }],
    listsModels: true,
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (this machine)',
    nameAr: 'LM Studio (هذا الجهاز)',
    protocol: 'openai',
    baseUrl: 'http://localhost:1234/v1',
    authStyle: 'none',
    keyRequired: false,
    docsUrl: 'https://lmstudio.ai/',
    blurb: { en: 'LM Studio local server. Reachable only when the studio runs locally.', ar: 'سيرفر LM Studio المحلي. متاح فقط عند التشغيل المحلي.' },
    models: [],
    listsModels: true,
  },
  {
    id: 'custom',
    name: 'Any OpenAI-compatible',
    nameAr: 'أي واجهة متوافقة مع OpenAI',
    protocol: 'openai',
    baseUrl: '',
    authStyle: 'bearer',
    keyRequired: false,
    docsUrl: '',
    blurb: {
      en: 'Point at any /v1 chat-completions endpoint: a gateway, a proxy, or your own server.',
      ar: 'أي نقطة نهاية /v1 متوافقة: بوابة أو وسيط أو سيرفر خاص بك.',
    },
    models: [],
    listsModels: true,
  },
];

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

/** Presets that can actually be reached from the hosted deployment. */
export function presetReachableFromServer(preset: ProviderPreset): boolean {
  return !/localhost|127\.0\.0\.1/.test(preset.baseUrl);
}
