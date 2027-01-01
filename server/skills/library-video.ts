/**
 * The video and montage skills.
 *
 * This is the category the product is judged on, so these are the longest
 * entries in the library: the craft rules are written down where the agent will
 * actually read them, and each one names the open-source project the technique
 * comes from.
 */
import { skill, type LibrarySkill } from './library';

export const VIDEO_SKILLS: LibrarySkill[] = [
  skill(
    'code-video-timeline',
    'Code Video Timeline',
    'video',
    'Renders a scene spec into an MP4 where every frame is computed from the time value, then encodes it with the voice track.',
    'Any request for a video, promo, reel, explainer or animated title, and any change to one already rendered.',
    'The video_create tool (ffmpeg-static and @resvg/resvg-js on the server). No provider key.',
    `## What this does
Turns words into a film: the spec lists scenes, each scene has one statement and a duration, and the renderer draws every frame from the time value alone. Frame 400 is the same picture whether it was drawn after 399 or on its own, so a fix is a change to one number and the render is repeatable.

## Workflow
1. Write the script first, one statement per shot, in the user's language.
2. Choose the frame: 1920x1080 landscape, 1080x1920 vertical for reels, 1080x1080 for a feed post.
3. Give each scene a real duration: hook 2.5-3.5s, body 2-3s, name or call to action 2.5-3s. Vary them.
4. Call video_create with the scenes, one accent colour, and the voice line when there is one.
5. Give the user the URL the tool returns, in the same turn, with one line on what the film says.
6. To change it, render a new spec. Keep the old file.

## Rules
- Never describe a film you did not render.
- A render takes a few seconds per ten seconds of film: say it is rendering, do not call it twice.
- One accent colour per film. A second accent is a second film.`,
    { repo: 'heygen-com/hyperframes', url: 'https://github.com/heygen-com/hyperframes', license: 'Apache-2.0' },
  ),
  skill(
    'kinetic-typography',
    'Kinetic Typography',
    'video',
    'Moves type with weight: one statement per shot, eased entrances, staggered lines, and a type size chosen from the words.',
    'When the text is the picture: titles, promos, quotes, lower thirds, a name card.',
    'The video tools only.',
    `## The three rules
- **One shot, one statement.** A headline that needs a comma to make sense is two shots. Shrinking type until it fits is worse than cutting words.
- **An entrance is eased, never linear.** A line arrives decelerating hard (outQuint, 0.55-0.6s) and rises 18-26px as it fades. Nothing moves at constant speed.
- **Stagger, do not group.** Lines enter 80-110ms apart, never all at once, never with the same duration as the element above.

## Workflow
1. Break the text into shots: hook alone, support on the next.
2. Size from the longest line: it fills 70-85% of the safe width, never touches it.
3. Order the entrances: label, rule, statement, support, each a little later.
4. Accent one element per shot: the rule, or the number, or the name. Not all three.
5. A number that must land gets an overshoot (outBack ~1.5, 0.65-0.7s). Everything else decelerates only.

## Rules
- Never letter-space Arabic: it breaks the joins.
- Line height 1.15 or more for Arabic, or descenders collide.
- Below 45% of the original size, the problem is the script, not the layout.`,
    { repo: 'motion-canvas/motion-canvas', url: 'https://github.com/motion-canvas/motion-canvas', license: 'MIT' },
  ),
  skill(
    'cut-rhythm',
    'Cut Rhythm',
    'video',
    'Derives each shot length from the spoken line, trims silence instead of padding it, and keeps the cut on the sentence boundary.',
    'Any film with a voiceover, or any film the user calls slow, dragging or slideshow-like.',
    'The voice line and the scene durations in the same spec.',
    `## What this does
Treats silence as a cost. The picture is cut to what is said, rather than padded to a fixed grid.

## Workflow
1. Write the voice line first, one sentence per beat, one beat per scene.
2. Estimate the spoken length: about 2.2 Arabic words per second, 2.6 English, at a normal pace.
3. Set each scene to its sentence plus 0.2-0.3s of air, never less than the sentence.
4. Read the durations back as a rhythm: short, short, long. Three identical lengths is the tell of an unedited film.
5. With a music bed, put the cuts on the bed's accents. Without one, keep them on sentence boundaries.

## Rules
- No dead air at head or tail: the first frame moves, the last frame is the call to action.
- A shot holding more than 4s with nothing new is a shot to cut.
- If the user says it feels long, remove a scene before shortening the others.`,
    { repo: 'WyattBlue/auto-editor', url: 'https://github.com/WyattBlue/auto-editor', license: 'Unlicense' },
  ),
  skill(
    'motion-timing-system',
    'Motion Timing System',
    'video',
    'A small set of named durations, three easings and one stagger, so separate animations read as one system.',
    'When more than one thing moves: a multi-shot film, a product tour, a page with scroll motion, a UI with panels and toasts.',
    'Nothing: it is a set of decisions written down before animating.',
    `## The set
- **Durations:** 160ms state change, 280ms element arriving, 480ms block arriving, 700ms something landing. Four values, not fourteen.
- **Easing:** outQuint for arrivals, inOutQuad for moves, outBack(1.5) for landings. Linear only for progress and loops.
- **Stagger:** 90ms between siblings; never animate a list as one object.
- **Distance:** arrivals travel 18-26px, never the height of the screen.
- **One thing at a time per region:** two elements moving in the same corner read as a glitch.

## Workflow
1. Write the four durations and three easings as constants and use only those.
2. Assign every element by what it is, not by how it looks that day.
3. Watch at 0.25x. If two unrelated things move together, fix the stagger.
4. Respect reduced motion: a system that only works with movement needs a still version.

## Rules
- Nothing linear except progress. Nothing overshoots except a landing.
- A new duration means one of the four was wrong: change it everywhere.`,
    { repo: 'remotion-dev/remotion', url: 'https://github.com/remotion-dev/remotion', license: 'Remotion License' },
  ),
  skill(
    'scene-assembly',
    'Scene Assembly',
    'video',
    'Assembles a multi-scene edit: a shot list, transitions that carry meaning, stills that move, and a bed ducked under the voice.',
    'A film with more than four shots, a reel with music, or an edit built from separate pieces.',
    'The video tools and a voice line. Music must be licensed, and its licence named.',
    `## Workflow
1. **Shot list first.** One line per shot: what is on screen, what is said, how long. A shot with no job is deleted before rendering, not after.
2. **Transitions carry meaning.** A cut is the default. A dissolve says time passed or a place changed. Do not use a different transition between every pair.
3. **Stills move.** Give a still a slow scale (1.00 to 1.04 across the shot) so it is alive without being noticed.
4. **Sound sits under the picture.** The voice is foreground: a bed goes 12-18dB below it and steps down further while the voice speaks. If you cannot duck it, leave it out.
5. **Level:** peaks around -1 dBFS, speech audible on a phone speaker, no clipping, no pumping, no silence at the ends.
6. **Watch it back at the beats that changed.** A film is not checked by reading the spec.

## Rules
- Every scene earns its seconds.
- The last shot is the call to action, not a fade to nothing.
- Say which music you used and its licence; if you synthesised it, say that.`,
    { repo: 'mifi/editly', url: 'https://github.com/mifi/editly', license: 'MIT' },
  ),
  skill(
    'arabic-motion-type',
    'Arabic Motion Type',
    'video',
    'Arabic type on screen: no tracking, line height that leaves room for descenders, RTL anchoring, and one digit system per film.',
    'Any Arabic text that moves or is set large: titles, captions, lower thirds, name cards.',
    'The video tools only.',
    `## The five mistakes
1. **Letter-spacing.** It separates joined letters, which in Arabic is a spelling error. Tracking belongs on Latin kickers only.
2. **Line height.** Arabic descenders (ي ج ح) and ascenders (أ ل) collide at Latin line heights. Use 1.15 or more; if a reveal mask clips the bottom of a line, pad the mask.
3. **Anchoring.** Centred is fine for a title card. Left-aligned Arabic in an RTL layout is the most common layout bug in Arabic interfaces.
4. **Digits.** Pick Arabic-Indic (٣٠٠) or Latin (300) per film, not both. Arabic-Indic zero is a dot, so a big number reads as a shape; Latin digits are safer when the number must be instantly legible.
5. **Faux bold.** If the weight does not exist in the font, do not synthesise it: use the real Bold file, or size and colour for emphasis.

## Workflow
1. Set the string, then look at the joins.
2. Check descenders on the largest line at the smallest viewport.
3. Check the line break: Arabic breaks on words, but a break that separates a word from its preposition reads badly. Re-wrap the hook by hand.
4. Check mixed strings (Arabic plus a Latin brand) for bidi: the Latin run stays left-to-right inside the sentence.
5. Only then animate.`,
  ),
  skill(
    'video-storyboard',
    'Video Storyboard',
    'video',
    'Turns a brief into a shot list with a job per shot, a duration, and the line that is said, before anything is rendered.',
    'At the start of any film longer than three shots, or when the user gives a brief rather than a script.',
    'Nothing.',
    `## What this does
A storyboard is the cheapest part of a film and the only part that can be fixed for free.

## Workflow
1. Write the one sentence the film must leave in the viewer's head. Every shot either serves it or is cut.
2. List the shots: what is on screen, what is said, how long, and the job it does (hook, proof, detail, name, call to action).
3. Check the list for two shots doing the same job. Merge them.
4. Check the running time: 20-30s for a promo, 15-20s for a reel, 45-60s for an explainer. If it is over, cut a shot.
5. Only then write the spec and render.

## Rules
- A shot list with more than 12 shots is a script problem.
- Say the storyboard out loud before rendering: if a sentence is hard to say, it is hard to hear.`,
  ),
  skill(
    'voiceover-sync',
    'Voiceover Sync',
    'video',
    'Writes the spoken line to fit the film, and lets the picture hold until the sentence ends instead of cutting the voice off.',
    'Whenever a film has a voice, or the user asks for narration.',
    'The speech engine built into the app (no key) and the video tools.',
    `## Workflow
1. Write for the ear: short sentences, no subordinate clauses, no numbers that need reading twice.
2. Estimate the length before rendering: 2.2 Arabic words per second, 2.6 English.
3. Match the beats to the scenes: one sentence per scene, the last sentence on the name or the call to action.
4. Let the renderer hold the last frame while the sentence finishes. Never trim the voice to the picture.
5. Listen to the result, not the spec: if a word is mispronounced, respell it phonetically for the engine rather than rewriting the sentence.

## Rules
- No more than three sentences per film unless the user asked for a narration.
- Say which language and which engine produced the voice.`,
  ),
  skill(
    'captions-subtitles',
    'Captions and Subtitles',
    'video',
    'Burns readable captions into a film or exports an SRT, with line lengths and timings that survive a phone screen.',
    'Reels, stories, anything watched muted, or any film that needs a subtitle file.',
    'The video tools; a transcript for SRT (from the voice line or a speech-to-text pass).',
    `## Workflow
1. Break the transcript at natural pauses, not every N words.
2. Two lines maximum, about 32 characters a line on a phone in portrait, 42 in landscape.
3. Hold each caption 1.2-2.0s, and never across a cut.
4. Bottom-safe: keep captions inside the lower third but above the platform's own UI band.
5. High contrast: a solid or 70% scrim behind the text, never bare text on a busy frame.
6. Export SRT with HH:MM:SS,mmm timings, and check that the last caption is not orphaned.

## Rules
- Captions are not a transcript: do not include speaker labels unless there are two speakers.
- Arabic captions: right-align, no tracking, and keep the punctuation out of the line end where it reads as a break.`,
  ),
  skill(
    'music-bed-ducking',
    'Music Bed and Ducking',
    'video',
    'Puts a licensed or synthesised bed under the voice, ducked 12-18dB, at a level that survives a phone speaker.',
    'Any film with narration or a long silent stretch that needs energy.',
    'The video tools; a licensed track or a synthesised bed, with its licence named.',
    `## Workflow
1. Choose the bed for the edit's energy, not for its genre.
2. Set the voice as foreground: the bed sits 12-18dB below it, and steps down further while the voice speaks.
3. Cut the bed to the film: no fade-in longer than 0.4s, no abrupt stop; end under the last shot.
4. Check the mix on a phone speaker, not headphones.
5. Peak around -1 dBFS. If the bed is the loudest thing, it is not a bed.

## Rules
- Never ship a bed you cannot name the licence of. Say "synthesised" when you made it.
- A bed that fights the voice is worse than silence.`,
  ),
  skill(
    'colour-discipline',
    'Colour Discipline',
    'video',
    'Gives a film one accent with one job, two greys and a consistent background set, instead of a different palette per shot.',
    'Any multi-shot film, and any product video that must look like one brand.',
    'The video tools.',
    `## The rule
An accent colour gets one job per film: the live state, or the name, or the call to action. When it does two jobs, the viewer learns nothing from it.

## Workflow
1. Write the palette down: background (one or two), text, muted text, accent. Four values.
2. Assign the accent its job before designing a single shot.
3. Two greys only: one for supporting text, one for rules and borders.
4. Check every shot against the palette. A shot that introduces a fifth colour is a mistake, not variety.
5. Check contrast: body text at 4.5:1 against its background, large type at 3:1.

## Rules
- Mint, teal or purple on every card is a template, not a design.
- A dark film and a light film in the same piece need a transition that explains it.`,
  ),
  skill(
    'vertical-reels',
    'Vertical Reels',
    'video',
    'Recomposes a film for 9:16 instead of letterboxing it: bigger type, a single column, safe zones for platform UI.',
    'When the user wants the same film for reels, stories, shorts or TikTok.',
    'The video tools; the original script.',
    `## What changes in 9:16
- **Recompose, do not crop.** A 16:9 frame letterboxed into a phone is a postage stamp. Rebuild the beats at 1080x1920: one column, one idea, bigger type.
- **Safe zones.** Keep text out of the top 12% and the bottom 20%, where the platform puts its own chrome.
- **Type scale.** A headline that was 90px in 16:9 needs 120-140px here to read at arm's length.
- **Rhythm.** Vertical films are watched faster: cut 10-15% off each shot.

## Workflow
1. Take the script, not the file.
2. Rebuild each beat in one column, verify it at 1080x1920.
3. Check the first frame: it has to work as a still thumbnail.
4. Watch it on a phone, muted, then with sound.`,
  ),
  skill(
    'explainer-animation',
    'Explainer Animation',
    'video',
    'Builds a precise explanatory animation: a diagram that reveals in the order the idea needs, with labels that appear when named.',
    'When the film has to explain a mechanism, a process, a comparison or a number.',
    'The video tools; for mathematical scenes, the technique from Manim.',
    `## Workflow
1. Write the idea as three steps: what it is, how it works, why it matters.
2. Draw the diagram as the simplest shape that carries the idea: boxes, arrows, one axis.
3. Reveal in the order of the sentence: the part named first appears first, and nothing appears before it is mentioned.
4. Label at the moment of naming, then keep the label until the end of the beat.
5. Keep the diagram on screen long enough to be read: 1.5s minimum after the last element arrives.

## Rules
- No decoration: every line in the diagram carries information.
- Numbers get a unit and a comparison, or they mean nothing.
- One idea per shot; a second idea is a second diagram.`,
    { repo: '3b1b/manim', url: 'https://github.com/3b1b/manim', license: 'MIT' },
  ),
  skill(
    'data-animation',
    'Data Animation',
    'video',
    'Animates a chart or a number so the change is legible: axes fixed, values counted, one series highlighted at a time.',
    'When the argument is data: a growth number, a comparison, a trend.',
    'The video tools; the data and its source.',
    `## Workflow
1. Decide the one number the shot is about.
2. Fix the axes before animating: a moving axis makes any change look dramatic and none of it true.
3. Count the value up over 0.8-1.2s with an easing that settles, and hold the final number at least 1s.
4. Highlight one series at a time; the others go grey, not invisible.
5. Cite the source in small type in the corner of the same shot.

## Rules
- Never animate a truncated axis.
- Round honestly: 47.6% is 48% on screen, and the source says which.
- A chart that needs a legend to be understood needs a better chart.`,
    { repo: 'vega/vega-lite', url: 'https://github.com/vega/vega-lite', license: 'BSD-3-Clause' },
  ),
  skill(
    'video-qa-frames',
    'Video QA by Frames',
    'video',
    'Checks a finished film by extracting frames at the beats and looking at them, instead of trusting the render log.',
    'Before delivering any film, and after any change to the renderer or the spec.',
    'The video tools; ffmpeg to extract frames.',
    `## Workflow
1. Extract one frame at the middle of each shot, plus the first and last frame of the film.
2. Look at each frame: is the text inside the safe area, is anything clipped, is the contrast readable, is the accent doing one job.
3. Extract the frames around every cut to check the dissolve is not showing a doubled frame.
4. Check the audio: waveform or listening pass, no clipping, no dead air at the ends.
5. Report what you looked at, and what you could not check.

## Rules
- A film is not verified by its file size, its exit code, or its duration.
- If a frame is wrong, fix the spec and render again. Never deliver a known-bad frame.`,
  ),
  skill(
    'silent-autocut',
    'Silent Autocut',
    'video',
    'Cuts the silence out of a recording, so a talking-head take loses its pauses instead of its energy.',
    'When the user gives a recording of speech and wants it tight, or a long take that needs trimming.',
    'ffmpeg; the recording.',
    `## Workflow
1. Measure the audio first: ffmpeg can report silence intervals (silencedetect) with a threshold and a minimum duration.
2. Cut at -35dB with a minimum silence of 0.35s: shorter and you cut breaths, longer and the film drags.
3. Leave 0.1s of air on each side of a cut so speech does not clip.
4. Re-encode rather than stream-copy when cuts are frame-inexact.
5. Listen to three cuts at random. A cut you can hear is a cut that is too tight.

## Rules
- Never cut silence inside a word.
- Keep the pauses that carry meaning: before a reveal, after a question.
- Say how much was removed, in seconds.`,
    { repo: 'WyattBlue/auto-editor', url: 'https://github.com/WyattBlue/auto-editor', license: 'Unlicense' },
  ),
  skill(
    'render-pipeline',
    'Render Pipeline',
    'video',
    'Turns a frame sequence into a delivery-ready MP4: correct pixel format, faststart, sensible bitrate, no colour shift.',
    'Whenever frames are encoded by hand, or a render must be reproducible on a server.',
    'ffmpeg (the bundled ffmpeg-static is enough).',
    `## The command that works
- Frames: -framerate <fps> -i f%05d.png
- Video: -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 20 -movflags +faststart
- Audio: -c:a aac -b:a 128k -ac 2 -ar 44100
- Length: -t <seconds>, and pad the last frame with tpad=stop_mode=clone when the audio is longer

## Rules
- yuv420p or half the world cannot play it.
- +faststart or the file starts only after it downloads.
- Even dimensions: odd width or height fails on yuv420p.
- Render at the delivery size, not 4K then downscale on a 512MB instance.
- Keep the frame sequence out of the data directory when it is temporary: a 30s film is a thousand files.`,
    { repo: 'FFmpeg/FFmpeg', url: 'https://github.com/FFmpeg/FFmpeg', license: 'LGPL-2.1' },
  ),
  skill(
    'broll-kenburns',
    'B-roll and Ken Burns',
    'video',
    'Moves a still photograph so it reads as footage, and places B-roll where the voice needs proof rather than decoration.',
    'When the film has photographs, screenshots or product stills instead of footage.',
    'The video tools; the images.',
    `## Ken Burns, done properly
- Scale 1.00 to 1.04-1.08 across the shot, one direction only, never back and forth.
- Move toward the subject, not the centre: a face or a product should end nearer the frame centre than it started.
- 4-6s per still; less and the move is not read, more and it is boring.
- Never zoom a low-resolution image past its native size.

## Placing B-roll
- Put it where the voice makes a claim that needs proof.
- Cut on the word, not between words.
- Return to the speaker or the main frame before the next claim.

## Rules
- A still that is not moving is a slide.
- Say where each image came from and that you have the right to use it.`,
  ),
  skill(
    'transition-meaning',
    'Transitions With Meaning',
    'video',
    'Chooses transitions by what changed: a cut for continuation, a dissolve for time or place, a colour change for a new section.',
    'Any edit with more than one scene.',
    'The video tools.',
    `## The vocabulary
- **Cut:** the default. Same place, same idea, next beat.
- **Dissolve (0.3-0.4s):** time passed or the place changed. More than 0.5s reads as a mistake.
- **Hard cut with a colour change:** a new section. The strongest punctuation available.
- **Match cut:** two shots joined by the same shape or movement. Use once per film, at the turn.
- **Whip or slide:** energy, for a reel. Never in a product film.

## Rules
- One transition family per film.
- A different transition between every pair is decoration, not editing.
- If you cannot say what a transition means, use a cut.`,
  ),
  skill(
    'thumbnail-first-frame',
    'Thumbnail and First Frame',
    'video',
    'Designs the first frame so it works as a still: one subject, readable at 120px wide, with the title legible.',
    'Any film that will be posted somewhere with a preview, or when a cover image is asked for.',
    'The video tools; a frame extractor.',
    `## Workflow
1. Design the first frame as a poster: one subject, one line of text, one accent.
2. Check it at 120px wide: if the text is unreadable there, it is unreadable in a feed.
3. Put the hook in the frame, not in the caption.
4. Contrast: light type on dark ground, or a scrim behind the type.
5. Extract the frame from the render and look at it; do not trust the design file.

## Rules
- No more than five words in the first frame.
- A face or a product, not a logo.
- The first frame must be true to the film: a promise the film does not keep costs the viewer's trust.`,
  ),
  skill(
    'video-file-hygiene',
    'Video File Hygiene',
    'video',
    'Names, stores and delivers video files so they can be found: one naming scheme, one folder, a poster frame, and the source spec kept.',
    'After every render, and when the user asks where a film went.',
    'The video tools; the workspace.',
    `## The scheme
- <project>-<cut>-<width>x<height>-<yyyymmdd>.mp4, lower case, no spaces.
- Keep the spec beside the film as JSON: it is the only thing that can reproduce the render.
- Keep a poster frame as <name>.jpg for the places that want a still.
- Deliver a link, not a path: a path in a chat is not a file the user can open.

## Rules
- Never overwrite a delivered cut. A new cut gets a new name.
- Delete the frame sequence; keep the film and the spec.
- Say the resolution, the length and the size when you hand it over.`,
  ),
];
