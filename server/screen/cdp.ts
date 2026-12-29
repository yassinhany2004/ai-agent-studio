/**
 * A very small Chrome DevTools Protocol client.
 *
 * We speak CDP directly instead of pulling Playwright into the image: the only
 * things the Screen tab needs are a screencast, an ack, and input dispatch, and
 * Playwright would add a browser download the free instance cannot hold.
 * Node's global WebSocket is enough.
 */

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private handlers = new Map<string, Array<(params: any) => void>>();
  private sessionId: string | null = null;
  private closed = false;

  static async connect(url: string, timeoutMs = 15_000): Promise<CdpClient> {
    const client = new CdpClient();
    await client.open(url, timeoutMs);
    return client;
  }

  private open(url: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* already closed */
        }
        reject(new Error('Timed out connecting to the browser.'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Could not connect to the browser.'));
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const [, p] of this.pending) p.reject(new Error('Browser connection closed.'));
        this.pending.clear();
        this.emit('__closed', {});
      });
      ws.addEventListener('message', (event: MessageEvent) => {
        let msg: any;
        try {
          msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
        } catch {
          return;
        }
        if (typeof msg.id === 'number') {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(String(msg.error.message || 'CDP error')));
          else p.resolve(msg.result);
          return;
        }
        if (typeof msg.method === 'string') this.emit(msg.method, msg.params || {});
      });
    });
  }

  private emit(method: string, params: any): void {
    const list = this.handlers.get(method);
    if (!list) return;
    for (const fn of list) {
      try {
        fn(params);
      } catch {
        // A broken listener must not take the stream down.
      }
    }
  }

  on(method: string, fn: (params: any) => void): void {
    const list = this.handlers.get(method) || [];
    list.push(fn);
    this.handlers.set(method, list);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (!this.ws || this.closed) return Promise.reject(new Error('Browser connection closed.'));
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    const sid = sessionId ?? this.sessionId;
    if (sid) payload.sessionId = sid;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  /** Attach to the first real page target and remember its session. */
  async attachToPage(): Promise<void> {
    const { targetInfos } = (await this.send('Target.getTargets')) as {
      targetInfos: Array<{ targetId: string; type: string }>;
    };
    const page = (targetInfos || []).find((t) => t.type === 'page');
    if (!page) throw new Error('The browser has no page to show.');
    const { sessionId } = (await this.send('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true,
    })) as { sessionId: string };
    this.sessionId = sessionId;
  }

  /**
   * Start (or re-parameterise) the screencast.
   *
   * The caller receives an `ack` and decides when to send it: Chrome will not
   * produce the next frame before that ack, which makes the ack the frame-rate
   * control. Only one capture exists per client, so a restart replaces the
   * previous frame handler instead of stacking a second one.
   */
  async startScreencast(
    onFrame: (frame: { data: string; width: number; height: number }, ack: () => void) => void,
    opts: { width: number; height: number; quality: number },
  ): Promise<void> {
    this.handlers.delete('Page.screencastFrame');
    this.on('Page.screencastFrame', (params: any) => {
      const ack = () => {
        void this.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
      };
      onFrame(
        {
          data: String(params.data || ''),
          width: Number(params.metadata?.deviceWidth || opts.width),
          height: Number(params.metadata?.deviceHeight || opts.height),
        },
        ack,
      );
    });
    await this.send('Page.enable');
    await this.send('Page.startScreencast', {
      format: 'jpeg',
      quality: opts.quality,
      maxWidth: opts.width,
      maxHeight: opts.height,
      everyNthFrame: 1,
    });
  }

  async navigate(url: string): Promise<void> {
    await this.send('Page.navigate', { url });
  }

  async mouse(type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number, button = 'left'): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type,
      x: Math.round(x),
      y: Math.round(y),
      button: type === 'mouseMoved' ? 'none' : button,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
  }

  async key(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }

  async keyDown(key: string, code: string, windowsVirtualKeyCode: number): Promise<void> {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* already gone */
    }
  }
}
