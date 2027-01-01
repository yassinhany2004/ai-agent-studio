/**
 * Video tools: the agent makes a film, not a storyboard.
 *
 * The model writes a spec - the words, the order, how long each shot holds -
 * and the renderer turns it into an MP4 in the workspace, with the voice on it
 * if the spec asked for one. The tool result names the file and the URL, so the
 * agent can hand the user a link in the same turn.
 *
 * The description carries the craft rules rather than leaving the model to
 * guess: one statement per shot, a real duration per shot, and the headline
 * sized to the words. That is what separates a film from a slideshow, and a
 * model that has not been told will produce the slideshow.
 */
import type { AgentTool, ToolRuntime } from './types';
import { ToolError } from './types';
import type { VideoService } from '../video/service';

function human(bytes: number): string {
  if (bytes > 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function createVideoTools(video: VideoService): AgentTool[] {
  const create: AgentTool = {
    name: 'video_create',
    description:
      'Render an MP4 film from a scene spec. This server renders up to about 1.1 megapixels per frame: use preset "reel" (720x1280) or "landscape" (1280x720), and a film of 30 seconds or less. Use it when the user asks for a video, a promo, a reel, a story, an explainer or an animated title. ' +
      'A short reel story is a handful of beats (4 to 7), one line each, with preset "reel". ' +
      'Write each beat at 12 words or fewer and give it 2-3 seconds: a beat that needs four seconds is two beats. ' +
      'Use the structure the renderer gives you - kicker for the label, big for a number or one word that lands, accent on exactly one element per shot - so the film is composed rather than five text cards. ' +
      'Only text is required per scene; everything else has a sensible default, so a minimal call is scenes: [{text: "..."}]. ' +
      'Craft rules the renderer enforces: one statement per shot (headline under 64 characters - put the rest in sub or a new scene), ' +
      'an explicit seconds per scene (0.8 to 12), and at most 24 scenes / 90 seconds per film. ' +
      'Fields per scene: text (the statement, required), sub (one supporting line), kicker (a small label above), big (a number or one word built large behind the statement), seconds, bg (midnight, ink, paper, mint or #rrggbb), accent (#rrggbb). ' +
      'Add voice {text, lang} to speak one line over the whole film in the app\'s speech engine; the picture holds until the sentence ends. ' +
      'The result gives you a URL the user can open and the file path on disk. Renders take a few seconds per ten seconds of film, so tell the user it is rendering rather than calling it twice.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Small corner mark carried through the film, usually the product name.' },
        preset: {
          type: 'string',
          enum: ['reel', 'landscape', 'square'],
          description: 'Frame preset: reel is 1080x1920 vertical (stories and reels), landscape is 1920x1080, square is 1080x1080. Ignored when width and height are given.',
        },
        width: { type: 'number', description: 'Pixels. Default 1280. 1080x1920 for a vertical reel, 1920x1080 for landscape.' },
        height: { type: 'number', description: 'Pixels. Default 720.' },
        fps: { type: 'number', description: 'Frames per second, 12 to 30. Default 25.' },
        accent: { type: 'string', description: 'Accent colour for the whole film, e.g. #3DDC97.' },
        voice: {
          type: 'object',
          description: 'Optional spoken line over the film.',
          properties: {
            text: { type: 'string', description: 'What is said. Keep it to two or three sentences.' },
            lang: { type: 'string', description: 'Language code, e.g. ar or en.' },
          },
          required: ['text'],
        },
        scenes: {
          type: 'array',
          description: 'The shots, in order.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'The one statement of this shot.' },
              sub: { type: 'string', description: 'One supporting line.' },
              kicker: { type: 'string', description: 'Small label above the statement.' },
              big: { type: 'string', description: 'A number or single word built large behind the statement, e.g. "300" or "٣٠٠".' },
              seconds: { type: 'number', description: 'How long the shot holds, 0.8 to 12. Leave it out and the length is derived from the words.' },
              bg: { type: 'string', description: 'midnight, ink, paper, mint, or #rrggbb.' },
              accent: { type: 'string', description: 'Accent for this shot only.' },
            },
            required: ['text'],
          },
        },
      },
      required: ['scenes'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => {
      const scenes = Array.isArray(args?.scenes) ? args.scenes : [];
      const seconds = scenes.reduce((sum: number, scene: any) => sum + (Number(scene?.seconds) || 3), 0);
      return {
        title: 'Render a video',
        summary: `${scenes.length} shot${scenes.length === 1 ? '' : 's'}, about ${seconds.toFixed(1)}s${args?.voice?.text ? ', with voice' : ''}: ${String(scenes[0]?.text ?? '').slice(0, 90)}`,
        kind: 'write' as const,
      };
    },
    execute: async (args, ctx) => {
      // The service is closed over, not read off the runtime: the runtime is
      // built by the runner and knows nothing about video.
      const svc = video;
      const ready = svc.available();
      if (!ready.ok) throw new ToolError(ready.reason || 'Video rendering is not available on this server.');
      const job = await svc.create(args || {});
      return {
        output:
          `Rendered ${job.title}: ${job.seconds}s, ${job.width}x${job.height} at ${job.fps}fps, ${job.frames} frames, ${human(job.bytes)}.\n` +
          `Open it: ${job.url}\nOn disk: ${job.file}\n` +
          (job.voice ? 'The voice track is on it; the last frame holds until the sentence ends.' : 'No voice track: the spec had no voice line.'),
        data: job,
      };
    },
  };

  const list: AgentTool = {
    name: 'video_list',
    description: 'List the films rendered on this instance, newest first, with their URLs. Use it before re-rendering something the user already has.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'List videos', summary: 'List the rendered films' }),
    execute: async (_args, ctx) => {
      const svc = video;
      const jobs = await svc.list();
      if (!jobs.length) return { output: 'No films have been rendered on this instance yet.' };
      return {
        output: jobs
          .map((job) => `${job.id}  ${job.seconds}s  ${job.width}x${job.height}  ${new Date(job.createdAt).toISOString()}  ${job.title}  ${job.url}`)
          .join('\n'),
        data: jobs,
      };
    },
  };

  return [create, list];
}
