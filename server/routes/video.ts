/**
 * Videos: the films this instance has rendered.
 *
 * The agent makes them with the `video_create` tool; this is the door the page
 * and the browser use. A film is a file under the data directory plus a small
 * JSON index beside it, so a restart does not lose the list and a delete is a
 * delete.
 */
import type { Express } from 'express';
import type { VideoService } from '../video/service';

export interface VideoRouteDeps {
  video: VideoService;
  ah: (fn: any) => any;
}

export function mountVideoRoutes(app: Express, deps: VideoRouteDeps): void {
  const { video, ah } = deps;

  app.get('/api/video', ah(async (_req: any, res: any) => {
    res.json({ available: video.available(), videos: await video.list() });
  }));

  app.post('/api/video', ah(async (req: any, res: any) => {
    const job = await video.create((req.body || {}) as Record<string, any>);
    res.status(201).json(job);
  }));

  app.get('/api/video/:name', ah(async (req: any, res: any) => {
    const name = String(req.params.name || '');
    const id = name.replace(/\.mp4$/i, '');
    const file = video.pathFor(id);
    if (!file) {
      res.status(404).json({ error: 'No such video.' });
      return;
    }
    res.sendFile(file);
  }));

  app.delete('/api/video/:id', ah(async (req: any, res: any) => {
    res.json({ deleted: video.remove(String(req.params.id || '')) });
  }));
}
