import { describe, expect, it } from 'vitest';
import { frameSvg, fitHeadline, wrapText } from '../server/video/render';
import { normalizeSpec, sceneAt, totalSeconds } from '../server/video/spec';

const spec = normalizeSpec({
  title: 'Nool',
  preset: 'reel',
  scenes: [
    { text: 'كان عندي فكرة', seconds: 2 },
    { text: 'وبقى عندي ريل', seconds: 2, bg: 'mint' },
  ],
});

describe('the video spec', () => {
  it('turns a preset into a frame size a model does not have to remember', () => {
    expect(spec.width).toBe(1080);
    expect(spec.height).toBe(1920);
  });

  it('derives a duration when the model did not give one', () => {
    const auto = normalizeSpec({ scenes: [{ text: 'جملة قصيرة' }] });
    expect(auto.scenes[0].seconds).toBeGreaterThanOrEqual(0.8);
  });

  it('refuses a headline that is a paragraph', () => {
    expect(() => normalizeSpec({ scenes: [{ text: 'x'.repeat(90) }] })).toThrow(/one thing/);
  });

  it('knows which scene is on screen', () => {
    expect(sceneAt(spec, 0.5).index).toBe(0);
    expect(sceneAt(spec, 2.5).index).toBe(1);
    expect(totalSeconds(spec)).toBe(4);
  });
});

describe('the renderer', () => {
  it('is a function of time alone', () => {
    const a = frameSvg(spec, 1.25);
    const b = frameSvg(spec, 1.25);
    expect(a).toBe(b);
    expect(a).not.toBe(frameSvg(spec, 3.25));
  });

  it('keeps a long Arabic word inside the frame', () => {
    const fit = fitHeadline('السيناريو', { width: 1080, height: 1920, maxHeight: 650 });
    const safe = 1080 - 2 * Math.round(1080 * 0.085);
    const widest = fit.lines.reduce((max, line) => Math.max(max, line.length), 0);
    expect(widest * fit.size * 0.54).toBeLessThanOrEqual(safe);
  });

  it('wraps on word boundaries', () => {
    expect(wrapText('one two three four', 7)).toEqual(['one two', 'three', 'four']);
  });
});
