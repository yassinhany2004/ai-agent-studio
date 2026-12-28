/**
 * Typed access to the optional Android WebView bridge (window.AIASNative).
 * In a normal browser every helper degrades safely to "not available"; the
 * Screen Pilot page uses browser getDisplayMedia + in-page control instead.
 */

export interface NativeControlInfo {
  supported: boolean;
  sdk: number;
  accessibility: boolean;
  canScreenshot: boolean;
}

export interface NativeFrameDetail {
  dataUrl: string;
  width: number;
  height: number;
}

export function hasNativeBridge(): boolean {
  return typeof window !== 'undefined' && !!window.AIASNative;
}

export function getNativeControlInfo(): NativeControlInfo {
  const fallback: NativeControlInfo = { supported: false, sdk: 0, accessibility: false, canScreenshot: false };
  try {
    const raw = window.AIASNative?.deviceControlInfo?.();
    if (!raw) return fallback;
    const parsed = JSON.parse(String(raw));
    return {
      supported: !!parsed.supported,
      sdk: Number(parsed.sdk) || 0,
      accessibility: !!parsed.accessibility,
      canScreenshot: !!parsed.canScreenshot,
    };
  } catch {
    return fallback;
  }
}

export function openAccessibilitySettings(): void {
  try {
    window.AIASNative?.openAccessibilitySettings?.();
  } catch {
    /* ignore */
  }
}

export function requestNativeScreenshot(): boolean {
  try {
    const res = window.AIASNative?.requestScreenshot?.();
    return res !== 'false' && res !== undefined;
  } catch {
    return false;
  }
}

export function performNativeAction(action: Record<string, any>): { ok: boolean; error?: string } {
  try {
    const raw = window.AIASNative?.performControl?.(JSON.stringify(action));
    if (!raw) return { ok: false, error: 'Native bridge unavailable' };
    const parsed = JSON.parse(String(raw));
    return { ok: !!parsed.ok, error: parsed.error ? String(parsed.error) : undefined };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message || 'Native control failed' };
  }
}

/** Listen for JPEG frames captured by the Android accessibility service. */
export function onNativeFrame(handler: (frame: NativeFrameDetail) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<NativeFrameDetail>).detail;
    if (detail && typeof detail.dataUrl === 'string') handler(detail);
  };
  window.addEventListener('aias-native-frame', listener as EventListener);
  return () => window.removeEventListener('aias-native-frame', listener as EventListener);
}
