import { scrubSecret } from '../crypto';

export type ProviderErrorCode =
  | 'AUTH'
  | 'NO_KEY'
  | 'NOT_FOUND'
  | 'RATE_LIMIT'
  | 'FREE_QUOTA'
  | 'BAD_REQUEST'
  | 'SERVER'
  | 'NETWORK'
  | 'ABORTED'
  | 'BLOCKED'
  | 'PARSE'
  | 'UNKNOWN';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status?: number;
  readonly detail?: string;

  constructor(code: ProviderErrorCode, message: string, status?: number, detail?: string) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function truncateDetail(text: string, max = 600): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function extractErrorMessage(bodyText: string): string {
  if (!bodyText) return '';
  try {
    const json = JSON.parse(bodyText);
    const msg =
      json?.error?.message ||
      json?.error?.msg ||
      json?.message ||
      (typeof json?.error === 'string' ? json.error : '') ||
      json?.detail ||
      '';
    if (msg) return truncateDetail(String(msg));
  } catch {
    /* not JSON */
  }
  // Strip HTML tags for readability.
  return truncateDetail(bodyText.replace(/<[^>]+>/g, ' '));
}

export function errorFromResponse(status: number, bodyText: string, apiKey?: string): ProviderError {
  const detail = scrubSecret(extractErrorMessage(bodyText), apiKey);
  const suffix = detail ? ` ${detail}` : '';
  // The free endpoint runs out of a shared daily quota; say that instead of a
  // bare 429/503 the user cannot act on.
  if (/free limit reached|replies a day|classic api is at its limit/i.test(detail)) {
    return new ProviderError('FREE_QUOTA', `Free trial quota reached.${suffix}`, status, detail);
  }
  if (status === 401 || status === 403) {
    return new ProviderError('AUTH', `Authentication failed (HTTP ${status}). Check the API key and permissions.${suffix}`, status, detail);
  }
  if (status === 404) {
    return new ProviderError('NOT_FOUND', `Endpoint or model not found (HTTP 404). Check the Base URL and model ID.${suffix}`, status, detail);
  }
  if (status === 429) {
    return new ProviderError('RATE_LIMIT', `Rate limit or quota exceeded (HTTP 429). Try again later.${suffix}`, status, detail);
  }
  if (status >= 500) {
    return new ProviderError('SERVER', `Provider server error (HTTP ${status}).${suffix}`, status, detail);
  }
  return new ProviderError('BAD_REQUEST', `Provider rejected the request (HTTP ${status}).${suffix}`, status, detail);
}

export function mapFetchError(err: unknown, signal?: AbortSignal, apiKey?: string): ProviderError {
  if (err instanceof ProviderError) return err;
  const anyErr = err as any;
  if (signal?.aborted || anyErr?.name === 'AbortError' || anyErr?.code === 'ABORT_ERR') {
    return new ProviderError('ABORTED', 'Request was cancelled.');
  }
  const cause = anyErr?.cause?.code || anyErr?.code || anyErr?.cause?.message || anyErr?.message || 'Network error';
  const detail = scrubSecret(String(cause), apiKey);
  return new ProviderError('NETWORK', `Network error while contacting the provider: ${truncateDetail(detail, 200)}`, undefined, detail);
}

export function errorCodeToMessages(code: string | undefined, status?: number, detail?: string): { messageEn: string; messageAr: string } {
  const d = detail ? ` (${truncateDetail(detail, 180)})` : '';
  switch (code) {
    case 'AUTH':
      return {
        messageEn: `Authentication failed. Check your API key.${d}`,
        messageAr: `فشلت المصادقة. تحقق من مفتاح API.${d}`,
      };
    case 'NO_KEY':
      return {
        messageEn: 'No API key is configured for this provider.',
        messageAr: 'لا يوجد مفتاح API مُعدّ لهذا المزوّد.',
      };
    case 'NOT_FOUND':
      return {
        messageEn: `Endpoint or model not found. Check the Base URL or model ID.${d}`,
        messageAr: `لم يتم العثور على العنوان أو النموذج. تحقق من Base URL أو معرّف النموذج.${d}`,
      };
    case 'RATE_LIMIT':
      return {
        messageEn: `Rate limit or quota exceeded. Try again later.${d}`,
        messageAr: `تم تجاوز حد الطلبات أو الحصة. حاول لاحقًا.${d}`,
      };
    case 'FREE_QUOTA':
      return {
        messageEn:
          'The free trial is out of replies for today. It allows about 100 replies a day, shared by everyone using this server, and it resets at 00:00 UTC. Switch to the built-in local model (no key, runs in your browser) or add a provider key.',
        messageAr:
          'انتهت ردود الخطة المجانية لليوم. الحد نحو ١٠٠ رد يومياً مشتركة بين كل من يستخدم هذا الخادم، ويتجدّد عند 00:00 بتوقيت UTC. استخدم النموذج المحلي المدمج (بلا مفتاح، يعمل في متصفحك) أو أضف مفتاح مزوّد.',
      };
    case 'BAD_REQUEST':
      return {
        messageEn: `The provider rejected the request.${d}`,
        messageAr: `رفض المزوّد الطلب.${d}`,
      };
    case 'SERVER':
      return {
        messageEn: `The provider returned a server error${status ? ` (HTTP ${status})` : ''}.${d}`,
        messageAr: `أعاد المزوّد خطأ في الخادم${status ? ` (HTTP ${status})` : ''}.${d}`,
      };
    case 'NETWORK':
      return {
        messageEn: `Could not reach the provider. Check the Base URL and your connection.${d}`,
        messageAr: `تعذّر الوصول إلى المزوّد. تحقق من Base URL والاتصال.${d}`,
      };
    case 'ABORTED':
      return { messageEn: 'Request cancelled.', messageAr: 'تم إلغاء الطلب.' };
    case 'BLOCKED':
      return { messageEn: `Request blocked for security reasons.${d}`, messageAr: `تم حظر الطلب لأسباب أمنية.${d}` };
    case 'PARSE':
      return { messageEn: `Unexpected response format from the provider.${d}`, messageAr: `صيغة استجابة غير متوقعة من المزوّد.${d}` };
    default:
      return { messageEn: `Connection failed.${d}`, messageAr: `فشل الاتصال.${d}` };
  }
}
