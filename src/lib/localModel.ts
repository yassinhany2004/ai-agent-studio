/**
 * Built-in local model.
 *
 * Runs a small instruction-tuned model entirely in the browser with WebLLM
 * (WebGPU). Nothing leaves the device and no provider key is needed, which is
 * what makes the studio usable on a fresh account. It is deliberately opt-in:
 * the first use downloads the weights, and the app keeps working exactly as
 * before for anyone who would rather add an API key.
 */

export const LOCAL_PROVIDER_ID = 'local';
export const LOCAL_MODEL_ID = 'webllm';

export interface LocalModelOption {
  id: string;
  label: string;
  /** Rough download size in MB, shown before the first download. */
  sizeMb: number;
  note: { en: string; ar: string };
}

export const LOCAL_MODELS: LocalModelOption[] = [
  {
    id: 'SmolLM2-360M-Instruct-q4f16_1-MLC',
    label: 'SmolLM2 360M',
    sizeMb: 380,
    note: { en: 'Tiny and quick. Best on laptops and phones that support WebGPU.', ar: 'صغير وسريع. الأنسب للحواسيب والهواتف التي تدعم WebGPU.' },
  },
  {
    id: 'Llama-3.2-1B-Instruct-q4f16_1-MLC',
    label: 'Llama 3.2 1B',
    sizeMb: 880,
    note: { en: 'Better answers, needs about 2 GB of free memory.', ar: 'إجابات أفضل، ويحتاج نحو ٢ جيجابايت من الذاكرة الحرة.' },
  },
];

export const DEFAULT_LOCAL_MODEL = LOCAL_MODELS[0].id;

export type LocalEngineState = 'idle' | 'checking' | 'downloading' | 'ready' | 'unsupported' | 'error';

export interface LocalEngineStatus {
  state: LocalEngineState;
  modelId: string | null;
  progress: number;
  text: string;
  error?: string;
}

type Listener = (status: LocalEngineStatus) => void;

let status: LocalEngineStatus = { state: 'idle', modelId: null, progress: 0, text: '' };
const listeners = new Set<Listener>();
let engine: any = null;
let engineModel: string | null = null;
let loading: Promise<any> | null = null;
let webllmModule: any = null;

function setStatus(next: Partial<LocalEngineStatus>): void {
  status = { ...status, ...next };
  for (const l of listeners) l(status);
}

export function getLocalStatus(): LocalEngineStatus {
  return status;
}

export function subscribeLocalStatus(fn: Listener): () => void {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

/** WebGPU is what makes this practical; without it the option stays hidden. */
export function localModelSupported(): boolean {
  if (typeof navigator === 'undefined') return false;
  return !!(navigator as any).gpu;
}

async function loadWebllm(): Promise<any> {
  if (webllmModule) return webllmModule;
  // Loaded on demand from a CDN so the studio bundle stays small and anyone who
  // never touches the local model never pays for it.
  const url = 'https://esm.run/@mlc-ai/web-llm';
  webllmModule = await import(/* @vite-ignore */ url);
  return webllmModule;
}

/** Creates (or reuses) the engine for one model id. */
export async function ensureLocalEngine(modelId: string = DEFAULT_LOCAL_MODEL): Promise<any> {
  if (engine && engineModel === modelId) return engine;
  if (!localModelSupported()) {
    setStatus({ state: 'unsupported', modelId, text: 'WebGPU is not available in this browser.' });
    throw new Error('WebGPU is not available in this browser.');
  }
  if (loading) return loading;
  setStatus({ state: 'downloading', modelId, progress: 0, text: 'Starting…', error: undefined });
  loading = (async () => {
    const webllm = await loadWebllm();
    const created = await webllm.CreateMLCEngine(modelId, {
      initProgressCallback: (report: { progress?: number; text?: string }) => {
        setStatus({
          state: 'downloading',
          modelId,
          progress: Math.max(0, Math.min(1, Number(report?.progress ?? 0))),
          text: String(report?.text || 'Downloading…').slice(0, 160),
        });
      },
    });
    engine = created;
    engineModel = modelId;
    setStatus({ state: 'ready', modelId, progress: 1, text: 'Ready' });
    return created;
  })()
    .catch((err) => {
      engine = null;
      engineModel = null;
      setStatus({ state: 'error', modelId, text: 'Could not load the local model.', error: String(err?.message || err).slice(0, 240) });
      throw err;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

export interface LocalTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Streams one completion, calling onDelta with each new piece of text.
 * Returns the full reply.
 */
export async function runLocalCompletion(
  messages: LocalTurn[],
  opts: { modelId?: string; onDelta?: (chunk: string, full: string) => void; maxTokens?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const modelId = opts.modelId || DEFAULT_LOCAL_MODEL;
  const eng = await ensureLocalEngine(modelId);
  const chunks = await eng.chat.completions.create({
    messages,
    stream: true,
    temperature: 0.7,
    max_tokens: opts.maxTokens ?? 768,
  });
  let full = '';
  for await (const part of chunks) {
    if (opts.signal?.aborted) break;
    const delta = part?.choices?.[0]?.delta?.content || '';
    if (delta) {
      full += delta;
      opts.onDelta?.(delta, full);
    }
  }
  return full;
}

export function resetLocalEngine(): void {
  try {
    engine?.unload?.();
  } catch {
    /* ignore */
  }
  engine = null;
  engineModel = null;
  setStatus({ state: 'idle', modelId: null, progress: 0, text: '' });
}
