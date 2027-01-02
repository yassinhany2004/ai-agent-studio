/**
 * Research, writing, design, data and automation: the rest of what a person
 * uses an agent for, each one a procedure rather than a slogan.
 */
import { skill, type LibrarySkill } from './library';

export const REST_SKILLS: LibrarySkill[] = [
  skill('computer-use-with-approvals', 'Computer Use With Approvals', 'automation', 'Drives a browser, a desktop and a terminal on a target machine, gating anything that can change it behind an approval and recording every action.', 'When a task has to happen in a real application rather than an API: a web app with no API, a desktop app, a machine the user is not sitting at.', 'A paired target (a device worker or a hosted browser) and the approval gate. The technique is NOCA, and a full port needs a sandbox host and a target VM this server does not have.', `## What this is
The shape NOCA (github.com/NVIDIA/NOCA, Apache-2.0) uses for computer-use agents: a planner proposes steps, an executor acts through computer, browser or terminal tools on a separate target machine, and every action that can change the target waits for approval. The Studio has the same three pieces in a smaller form - a paired device or a hosted browser as the target, tool kinds that decide what needs approval, and an action trail you can read after the run.

## Workflow
1. Say which target you are driving, and what "done" looks like before the first action.
2. Read before you act: take a screenshot or read the page, then act on what you saw.
3. Anything that writes, sends, deletes, installs or spends waits for approval. A screenshot or a read does not.
4. One action at a time, and check the result before the next one. An accepted action is not a completed effect.
5. Leave the trail: after the run, the actions are in the conversation's action log with what was proposed, who approved it and how it ended.

## Rules
- An approval covers the exact action and arguments that were shown, nothing near it.
- Never retry an action that may have succeeded; look at the target first.
- Credentials for the target stay on the host, never in a command or a prompt.

## What needs more than this server
NOCA runs the agent inside an OpenShell sandbox on its own host and controls a separate VM over HTTPS services. On a 512MB instance there is no room for a sandbox, a VM and a browser at once: this skill drives a target that already exists, and says so rather than pretending to isolate one.`,
  ),

  // ---- Research -----------------------------------------------------------
  skill('deep-research-plan', 'Deep Research Plan', 'research', 'Breaks a question into sub-questions, gathers evidence per sub-question, and synthesises with the gaps named.', 'Any question that needs more than one source, or a decision the user will act on.', 'Web search and page fetch.',
    `## Workflow
1. Restate the question in one sentence, and say what a good answer would contain.
2. Split it into 3-6 sub-questions that can each be answered by evidence.
3. Search per sub-question, not per keyword: the sub-question is the query.
4. Keep the source with every fact, as you collect it. Do not reconstruct citations later.
5. Synthesise: the answer first, then the evidence, then what is still unknown.
6. Report conflicts between sources rather than averaging them.`,
    { repo: 'dzhng/deep-research', url: 'https://github.com/dzhng/deep-research', license: 'MIT' }),
  skill('source-triage', 'Source Triage', 'research', 'Ranks sources by who wrote them, when, and whether they show evidence, before any of them is used.', 'Every research task, before the first claim is repeated.', 'Nothing.',
    `## The order
1. Primary: the organisation itself, the filing, the documentation, the dataset.
2. Reputable secondary: reporting that names its sources and links them.
3. Aggregators and summaries: useful for leads only.
4. Anonymous posts, undated pages, content farms: not evidence.

## Workflow
1. For each source, note author, date, and whether it cites anything.
2. Check the date against the claim: a 2023 number cannot describe 2027.
3. Look for the claim in a second, independent source before relying on it.
4. Say when the only source is weak.`),
  skill('fact-checking', 'Fact Checking', 'research', 'Checks a claim against the primary source before it reaches the user, and marks what could not be checked.', 'Any load-bearing number, date, price, policy, or quote.', 'The primary source, and the time to open it.',
    `## Workflow
1. Identify the claim precisely: what exactly is being asserted, about whom, when.
2. Find the primary source: the page, the filing, the document.
3. Read the part that matters, not the summary of it.
4. Check the date and the version: terms change.
5. If the primary source cannot be reached, say so and mark the claim unverified. Do not soften it into a fact.`,
    { repo: 'assafelovic/gpt-researcher', url: 'https://github.com/assafelovic/gpt-researcher', license: 'Apache-2.0' }),
  skill('competitive-analysis', 'Competitive Analysis', 'research', 'Compares products on the dimensions that decide a purchase, from their own pages and current pricing.', 'Choosing between tools, or when the user asks how something compares.', 'Web access to the vendors.',
    `## Workflow
1. Fix the comparison set: 3-5 options, no more.
2. Fix the dimensions before looking: price, what is included, limits, platform support, exit cost.
3. Fill the table from the vendor pages, with the date checked.
4. Mark what is unknown rather than filling it with an assumption.
5. End with the decision rule: which option wins for which kind of user.`),
  skill('literature-review', 'Literature Review', 'research', 'Maps what is known on a topic: the main positions, who holds them, and where the evidence is thin.', 'Academic or technical background work before a decision or a document.', 'Access to papers or abstracts.',
    `## Workflow
1. Define the scope: field, period, and the question.
2. Collect the most cited and the most recent, then follow their references.
3. Group by position, not by paper.
4. Note the method behind each finding: sample size, setting, conflicts.
5. State the gaps: what nobody has measured.`),
  skill('web-extraction', 'Web Extraction', 'research', 'Pulls structured data out of pages that were built for humans, and keeps the provenance.', 'Getting prices, listings, tables or contacts out of pages, at more than one page.', 'Page fetching or a browser.',
    `## Workflow
1. Fetch one page, look at the structure, and decide: static HTML, or does it need a browser.
2. Extract the fields you need, with the source URL and the fetch time on every row.
3. Handle the empty case explicitly: a missing field is null, not an empty string that looks like data.
4. Rate limit, identify the client, and respect robots.txt.
5. Validate: spot-check three rows against the page by hand.

## Rules
- Never scrape behind a login you were not given.
- Keep the raw response for the rows you report, so a number can be checked.`,
    { repo: 'apify/crawlee', url: 'https://github.com/apify/crawlee', license: 'Apache-2.0' }),
  skill('long-form-structure', 'Long Form Structure', 'writing', 'Plans a long document before writing it: the argument in one line, the sections that carry it, the evidence per section.', 'Any document over 800 words.', 'Nothing.',
    `## Workflow
1. Write the argument in one sentence. If it takes two, there are two documents.
2. List the sections as claims, not topics.
3. Put the evidence under each claim before writing prose.
4. Order by what the reader needs next, not by what you researched first.
5. Write the introduction last.`,
    { repo: 'anthropics/skills', url: 'https://github.com/anthropics/skills', license: 'see repository' }),
  skill('editing-pass', 'Editing Pass', 'writing', 'Cuts a draft to what earns its place: shorter sentences, one idea each, no throat clearing.', 'Every draft before it is delivered.', 'A draft.',
    `## The passes
1. Structure: does each paragraph do one job.
2. Sentences: split anything over 25 words; delete the first clause if it is a wind-up.
3. Words: replace the inflated with the plain; cut adverbs that prop up weak verbs.
4. Repetition: the same idea twice is one idea.
5. Read it aloud. Where you stumble, rewrite.`),
  skill('tone-matching', 'Tone Matching', 'writing', 'Writes in the voice of a specific person or brand, grounded in their own words rather than a description of them.', 'Anything sent as the user, or in a brand voice.', 'Samples of the real voice.',
    `## Workflow
1. Collect samples: three to ten real messages from that person or brand.
2. Note the mechanics: sentence length, contractions, punctuation habits, greetings and sign-offs, emoji or none.
3. Note the register: formal or casual, direct or softened, how they say no.
4. Draft, then compare against the samples line by line.
5. Remove anything the person would not say, even if it reads well.`,
    { repo: 'anthropics/skills', url: 'https://github.com/anthropics/skills', license: 'see repository' }),
  skill('arabic-prose', 'Arabic Prose', 'writing', 'Writes Arabic that reads as Arabic: correct agreement, natural word order, and none of the translationese of English syntax.', 'Any Arabic text the user will read or send.', 'Nothing.',
    `## The traps
1. Word order: Arabic puts the verb first in narrative and the topic first in explanation. English order pasted in reads as translation.
2. Agreement: verb before subject stays singular; adjectives follow the noun and agree in four ways.
3. Connectives: fewer than English, and not every sentence needs one.
4. Pronouns: Arabic tolerates long pronoun chains; English does not. Do not import the habit either way.
5. Register: MSA for documents, the local dialect for chat, and never a mix in one paragraph.

## Workflow
Read the draft aloud. Anything you would not say, rewrite.`,
    { repo: 'ConardLi/garden-skills', url: 'https://github.com/ConardLi/garden-skills', license: 'MIT' }),
  skill('email-drafting', 'Email Drafting', 'writing', 'Drafts an email that gets answered: the ask in the first two lines, the context after, one clear next step.', 'Any email the user sends.', 'The thread, the recipient, and what the user wants.',
    `## Workflow
1. Write the ask in the first sentence. No preamble.
2. One paragraph of context: why this person, why now.
3. One next step with a date, not "let me know".
4. Match the register of the thread you are replying to.
5. Read it as the recipient: is there anything to answer.

## Rules
- No flattery, no apology for writing.
- If it needs a document, attach it, do not describe it.`),
  skill('readme-and-docs', 'README and Docs', 'writing', 'Writes the page a newcomer needs: what it is, how to run it, and the one task they came for.', 'A new project, a public repo, or an internal tool nobody can start.', 'The code, and a terminal.',
    `## Workflow
1. One sentence: what it is and who it is for.
2. Install and run, with the exact commands and their output.
3. The first real task, step by step.
4. Configuration table: variable, default, effect.
5. What it does not do.

## Rules
- Every command is run before it is written.
- A screenshot beats a paragraph for anything visual.`),
  skill('translation-review', 'Translation Review', 'writing', 'Reviews a translation for meaning, register and idiom, instead of word-by-word equivalence.', 'Before any translated text is published or sent.', 'The source and the translation.',
    `## Workflow
1. Read the translation alone: does it read as if written in that language.
2. Compare meaning paragraph by paragraph, not word by word.
3. Check the terms of art: names, product terms, legal phrases.
4. Check numbers, dates and units, which are the most common silent errors.
5. Fix the idiom, keep the meaning, and list anything that changed on purpose.`),
  skill('summarisation', 'Summarisation', 'writing', 'Compresses a document to the decisions, the facts and the numbers, at the length the reader asked for.', 'Long documents, transcripts, threads, or research output.', 'The source text.',
    `## Workflow
1. Decide the reader and what they will do with the summary.
2. Keep: decisions, numbers, names, dates, commitments.
3. Drop: process, restatement, and anything that only makes sense with the original.
4. Write it in the order of importance, not the order of the document.
5. Mark what the summary leaves out, so nobody assumes it is complete.

## Rules
- A summary that is a third of the original is an edit.
- Never introduce a fact the source did not contain.`),
  skill('storytelling-arc', 'Storytelling Arc', 'writing', 'Shapes a narrative with a setup, a turn and a resolution, so the reader has a reason to keep going.', 'Any piece that must hold attention: a talk, a launch post, a video script.', 'Nothing.',
    `## Workflow
1. Setup: the situation and what was expected, in two sentences.
2. Turn: what broke, changed or was discovered. This is the piece.
3. Resolution: what is true now, and what it cost.
4. Cut the throat clearing: start at the turn if the setup can wait.
5. One story per piece.`),
  skill('design-tokens', 'Design Tokens', 'design', 'Defines colour, type, spacing, radius and shadow as named values, so a design stays consistent as it grows.', 'Starting a design system, or when a UI has forty shades of grey.', 'Nothing.',
    `## Workflow
1. Name by role, not by value: surface, text-muted, accent, danger. A token called blue-500 will be wrong in dark mode.
2. Two scales: spacing on a 4px grid, type on a modular scale (1.125 or 1.2).
3. One accent, one danger, one success, one warning. No more.
4. Every token has a light and a dark value.
5. Document the pairing rules: which text colour on which surface.`,
    { repo: 'shadcn-ui/ui', url: 'https://github.com/shadcn-ui/ui', license: 'MIT' }),
  skill('typography-scale', 'Typography Scale', 'design', 'Sets a type system with a small number of sizes, sensible line heights and a clear hierarchy.', 'Any interface or document with more than two text sizes.', 'Nothing.',
    `## Workflow
1. Pick a ratio: 1.125 for dense UI, 1.2 for editorial, 1.333 for display.
2. Five sizes are enough: caption, body, lead, heading, display.
3. Line height inversely with size: 1.6 body, 1.25 heading, 1.1 display.
4. One family for text, at most one for display.
5. Check the longest line: 60-75 characters for reading, less on mobile.

## Rules
- Never letter-space Arabic.
- Line height under 1.15 clips Arabic descenders.`),
  skill('colour-system', 'Colour System', 'design', 'Builds a palette with a job for every colour, and contrast that passes for text.', 'Any new interface, or a palette that looks muddy.', 'Nothing.',
    `## Workflow
1. One background, one surface above it, one border, one text, one muted text, one accent.
2. The accent gets one job. A second accent needs a reason.
3. Check contrast: 4.5:1 for body, 3:1 for large text and UI borders.
4. Test in both themes; a palette that only works in dark is half a palette.
5. Desaturate before adding a colour: most interfaces need fewer, not more.`),
  skill('layout-grid', 'Layout Grid', 'design', 'Sets the page on a grid with consistent margins, rhythm and breakpoints, so nothing is eyeballed.', 'Any page or screen with more than one block.', 'Nothing.',
    `## Workflow
1. Safe margin as a proportion of the width (6-10%), not a fixed pixel value.
2. One vertical rhythm: spacing steps from the same scale.
3. Breakpoints at content needs, not device names: 360, 720, 1100.
4. Align to the grid, then optically adjust the few places the eye disagrees with the maths.
5. Check the longest and shortest content in each slot, not the average.`),
  skill('ui-motion', 'UI Motion', 'design', 'Moves interface elements with purpose: state changes, arrivals, and nothing that delays a task.', 'Any interface with transitions, or when motion feels janky.', 'Nothing.',
    `## The set
1. 160ms for state, 280ms for arrivals, 480ms for blocks. Nothing longer in a UI.
2. Ease out for things arriving, ease in-out for things moving, linear only for progress.
3. Animate transform and opacity; never width, height or top.
4. Respect prefers-reduced-motion: replace movement with a fade.
5. One thing moves per interaction.

## Rules
- Motion that makes the user wait for it is a bug.
- A skeleton is better than a spinner that jumps.`,
    { repo: 'motion-canvas/motion-canvas', url: 'https://github.com/motion-canvas/motion-canvas', license: 'MIT' }),
  skill('accessibility-audit', 'Accessibility Audit', 'design', 'Checks an interface for the things that actually block people: contrast, focus, labels, semantics, and keyboard order.', 'Before shipping any interface.', 'The page, and a keyboard.',
    `## The pass
1. Keyboard only: can you reach and use everything, in an order that makes sense.
2. Focus visible on every interactive element.
3. Every input has a label; every image has alt text that says what it is for.
4. Contrast: 4.5:1 body, 3:1 large and borders.
5. Landmarks and headings in order, so a screen reader can navigate.
6. Errors are announced and describe how to fix them.`),
  skill('responsive-breakpoints', 'Responsive Breakpoints', 'design', 'Makes a layout work from 320px to a wide desktop without a separate mobile design.', 'Any layout that must work on a phone.', 'A browser with a resizable viewport.',
    `## Workflow
1. Start at 360px: one column, thumb-reachable actions.
2. Add width when the content needs it, not at device widths.
3. Use fluid type with clamp() instead of jumping sizes.
4. Test at 320, 360, 414, 768, 1024, 1440.
5. Check the longest word, the longest name, and the empty state at each size.

## Rules
- Horizontal scroll on a phone is always a bug.
- Tap targets at least 44px.`),
  skill('component-library', 'Component Library', 'design', 'Builds a small set of components with clear APIs, so screens are assembled rather than redrawn.', 'When the same button has been built four times.', 'A component framework.',
    `## Workflow
1. Inventory what exists; most libraries are smaller than people think.
2. Each component: one job, a small prop surface, sensible defaults.
3. Variants as props, not as copies.
4. States designed: default, hover, focus, active, disabled, loading, error.
5. Document with a live example, not a screenshot.

## Rules
- A component with twelve props is three components.
- If a page needs a custom version, the component is missing a variant.`),
  skill('iconography', 'Iconography', 'design', 'Chooses and uses icons consistently: one set, one stroke weight, one size scale, always with a label where meaning matters.', 'Any interface with icons.', 'An icon set.',
    `## Workflow
1. One set, one licence, one stroke weight.
2. Size from the type scale, aligned to the text baseline.
3. Icon-only buttons get an accessible label and a tooltip.
4. Icons clarify, they do not decorate: if the label says it, the icon can go.
5. Check them at 16px: an icon that turns to mush is the wrong icon.`),
  skill('rtl-layout', 'RTL Layout', 'design', 'Makes a right-to-left layout that is designed rather than mirrored: direction-aware spacing, icons that flip, numbers that do not.', 'Any Arabic or Hebrew interface.', 'Nothing.',
    `## Workflow
1. Use logical properties (inline-start, margin-inline) instead of left and right.
2. Flip arrows and chevrons; do not flip clocks, media controls or logos.
3. Numbers and Latin brand names stay left-to-right inside the RTL sentence.
4. Icons with a direction (send, reply, next) mirror; icons with a meaning (a tick) do not.
5. Check the punctuation: it attaches to the RTL side of the sentence.

## Rules
- A mirrored screenshot is not an RTL design.
- Test with a mixed string: Arabic, a number, and a Latin word.`),
  skill('design-critique', 'Design Critique', 'design', 'Reviews a screen against its brief: hierarchy, alignment, contrast, and the one thing a user must do.', 'Before showing a design, or when something looks wrong but the reason is unclear.', 'The screen and its brief.',
    `## The pass
1. Squint: what is the first thing you see, and is that the right thing.
2. One focal point per screen; if there are three, there are none.
3. Alignment: everything on the grid, margins equal.
4. Contrast: is the primary action the most visible element.
5. The empty, loading and error states.
6. The 360px version.

## Rules
- Critique against the brief, not against taste.
- Name the fix, not the feeling: "the CTA is the same weight as the secondary button" beats "it feels flat".`,
    { repo: 'edisonmbli/refactoring-ui-skill', url: 'https://github.com/edisonmbli/refactoring-ui-skill', license: 'see repository' }),

  // ---- Data ---------------------------------------------------------------
  skill('data-cleaning', 'Data Cleaning', 'data', 'Makes a dataset usable: types, missing values, duplicates, and a record of every change.', 'Before any analysis of a file someone sent.', 'The dataset.',
    `## Workflow
1. Look at the raw file first: encoding, delimiter, header, sample rows.
2. Type every column deliberately; a number stored as text will sort wrong.
3. Count missing values per column before deciding what to do with them.
4. Find duplicates by key, not by whole row.
5. Log every transformation, so the analysis can be reproduced.

## Rules
- Never silently drop rows. Report how many and why.
- Keep the raw file untouched.`),
  skill('csv-analysis', 'CSV Analysis', 'data', 'Answers a question about a spreadsheet with a reproducible script, not with a manual pass.', 'Any question about a table of data.', 'The file and a runtime (Python or Node).',
    `## Workflow
1. Write the question as a computation before writing code.
2. Load, check the shape, then compute.
3. Print intermediate results: the row count, the group sizes, a sample.
4. Sanity check the total against a known figure.
5. Report the answer with the method, in one paragraph.

## Rules
- A number without its denominator is not an answer.
- If the result surprises you, check the join before reporting it.`),
  skill('sql-analytics', 'SQL Analytics', 'data', 'Answers business questions in SQL with the right grain, the right join, and a check that the totals add up.', 'Questions about stored data: counts, cohorts, trends, funnels.', 'Database access.',
    `## Workflow
1. Write down the grain of the answer: one row per what.
2. Build it in steps: base set, then joins, then aggregation.
3. Check the row count after every join; a fan-out multiplies your numbers.
4. Compare a total against the source table.
5. Save the query with a comment naming the question it answers.`),
  skill('chart-selection', 'Chart Selection', 'data', 'Picks the chart that answers the question, and refuses the ones that hide the answer.', 'Any time a number becomes a picture.', 'The data.',
    `## The rule
1. Comparison across categories: bar, sorted by value.
2. Change over time: line, with the axis starting at zero unless it is a rate.
3. Distribution: histogram or strip, never a pie.
4. Part of a whole: stacked bar; a pie only with two slices.
5. Correlation: scatter, with the outliers labelled.

## Rules
- No 3D, no shadows, no gradient fills.
- Label the axis and the unit, or it is decoration.`),
  skill('dashboard-design', 'Dashboard Design', 'data', 'Builds a dashboard around the decisions it supports, with the fewest numbers that answer them.', 'When someone asks for a dashboard.', 'The questions the dashboard must answer.',
    `## Workflow
1. Ask what decision the viewer makes, and how often.
2. Six tiles maximum on the first screen; the rest goes below.
3. Each tile: one number, its comparison, and its time window.
4. Consistent units and rounding across tiles.
5. The empty and stale states matter as much as the populated one.

## Rules
- A dashboard nobody opens is a report. Send the report.
- Never put a chart where a number answers it.`),
  skill('spreadsheet-model', 'Spreadsheet Model', 'data', 'Builds a spreadsheet that can be trusted: inputs separated from calculations, one formula pattern, checks that fail loudly.', 'Budgets, forecasts, trackers.', 'A spreadsheet.',
    `## Workflow
1. Three zones: inputs, calculations, outputs. Colour-code them.
2. One formula pattern, filled down; no hand-edited cells in a column.
3. Named ranges for anything referenced across sheets.
4. Checks row: totals that must match, flags when they do not.
5. Version the file, and date the assumptions.

## Rules
- A hard-coded number inside a formula is a bug waiting to be copied.
- If the model cannot be explained in five minutes, it cannot be trusted.`),
  skill('data-validation', 'Data Validation', 'data', 'Checks incoming data against its contract before it is used, and fails with a message that names the row.', 'Any pipeline that takes data from elsewhere.', 'A schema or a set of expectations.',
    `## Workflow
1. Write the contract: types, ranges, required fields, uniqueness, foreign keys.
2. Validate at the boundary, once, with a clear error naming the row and the field.
3. Quarantine bad rows instead of dropping them.
4. Report counts: received, valid, quarantined, by reason.
5. Alert when the shape changes, not only when it breaks.`),
  skill('statistics-basics', 'Statistics Basics', 'data', 'Reads a number honestly: the sample, the spread, the base rate, and whether the difference is bigger than the noise.', 'Any claim of improvement, difference or trend.', 'The data behind the claim.',
    `## The checks
1. What is the sample, and who is missing from it.
2. Mean without spread is half a fact: give the range or the standard deviation.
3. A percentage needs its denominator, and the base rate.
4. Correlation is not causation, and the third variable is usually time or money.
5. A difference smaller than the noise is not a result.`),

  // ---- Automation ---------------------------------------------------------
  skill('browser-automation', 'Browser Automation', 'automation', 'Drives a real browser to do a task a person would do, with checks that the page actually changed.', 'Filling forms, booking, checking a dashboard, anything behind a login.', 'A browser driver and the account access.',
    `## Workflow
1. Do the task by hand once and write down every step, including the waits.
2. Wait for the element or the state, never for a fixed number of seconds.
3. Assert after every mutation: the confirmation text, the new row, the URL.
4. Take a screenshot at the point of no return.
5. On failure, capture the page state before retrying once.

## Rules
- Never retry a submit that may have succeeded.
- The last step is confirming, not clicking.`,
    { repo: 'browser-use/browser-use', url: 'https://github.com/browser-use/browser-use', license: 'MIT' }),
  skill('form-filling', 'Form Filling', 'automation', 'Fills a form from known data, checks the preview, and stops before submitting when the data is load-bearing.', 'Any form filled on behalf of a person: applications, bookings, registrations.', 'The data, and a browser.',
    `## Workflow
1. Map every field to a source before typing: which value, from where.
2. Fill; never guess a field the source does not cover.
3. Read the filled values back from the page.
4. Check the summary or preview against the source.
5. Submit only when the data is confirmed, and capture the confirmation.

## Rules
- A wrong date or a wrong name is worse than an unfinished form.
- Never invent a value to get past a required field.`),
  skill('polite-scraping', 'Polite Scraping', 'automation', 'Collects data from sites without hammering them: rate limits, robots.txt, caching, and an honest user agent.', 'Any repeated collection from a site.', 'Network access.',
    `## Workflow
1. Read robots.txt and the terms before the first request.
2. One request at a time, with a delay between them; back off on 429.
3. Cache what you fetched, so a rerun does not refetch.
4. Identify the client honestly.
5. Stop when the shape of the site changes: that is a signal, not an obstacle to route around.

## Rules
- Never scrape behind a login you were not given.
- Personal data collected for one purpose is not reused for another.`),
  skill('scheduled-jobs', 'Scheduled Jobs', 'automation', 'Runs a task on a schedule with idempotency, a lock, and a record of each run.', 'Recurring work: reports, checks, reminders.', 'A scheduler.',
    `## Workflow
1. Make the job idempotent: running it twice must not double the effect.
2. Take a lock so two instances do not run at once.
3. Record each run: start, end, outcome, what changed.
4. Alert on failure and on silence; a job that stops running is the failure that hides.
5. Keep the run short; long jobs get split.

## Rules
- Never schedule a job whose failure nobody would notice.
- Timezone in the schedule, explicitly.`),
  skill('webhook-integration', 'Webhook Integration', 'automation', 'Receives an external event safely: signature check, idempotency key, fast acknowledgement, async work.', 'Any incoming webhook.', 'A public endpoint.',
    `## Workflow
1. Verify the signature against the raw body, before parsing.
2. Acknowledge fast; do the work after, in a queue.
3. De-duplicate on the provider id; webhooks retry.
4. Handle out-of-order delivery: the event carries its own timestamp.
5. Log the payload, minus the secrets.

## Rules
- An unverified webhook is an open door with your name on it.
- Retrying a webhook you already handled must be harmless.`),
  skill('email-automation', 'Email Automation', 'automation', 'Sorts, labels and drafts email by rule, while keeping the sending decision with the person.', 'A busy inbox, or a recurring type of mail.', 'Mailbox access.',
    `## Workflow
1. Write the rules as conditions on sender, subject and content.
2. Draft, never auto-send, unless the person has explicitly approved that exact rule.
3. Keep an audit list: what was moved, labelled or drafted.
4. Re-check the rules monthly; senders change.
5. Anything that looks like a request for money or credentials goes to a human.

## Rules
- Never delete mail automatically.
- Never send as the person from a rule they have not seen.`),
  skill('podcast-to-reel', 'Podcast to Reel', 'video', 'Cuts a short vertical clip out of a long recording: finds the moment, frames it, adds captions, exports 9:16.', 'When the user has a recording and wants a clip for social.', 'The recording, ffmpeg, the video tools.',
    `## Workflow
1. Transcribe, then pick the moment that stands alone: a claim, a number, a turn.
2. Cut at sentence boundaries, 20-40s for a reel.
3. Reframe to 9:16: crop to the speaker, keep the face in the upper third.
4. Burn captions, two lines maximum, high contrast.
5. Add a title card in the first second, and the source at the end.
6. Check it muted before delivering: most people watch it that way.

## Rules
- Never cut mid-word.
- The clip must make sense without the episode around it.`,
    { repo: 'jianchang512/pyvideotrans', url: 'https://github.com/jianchang512/pyvideotrans', license: 'GPL-3.0' }),
];
