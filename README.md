# Reading Conversations

A small web app where students talk through an assigned reading with an AI Socratic tutor, in place of a reading quiz. The instructor reviews each conversation, an evidence-based report per student, and a class summary.

This is a first working version. Read "What has and has not been tested" before using it with a class.

## How it is hosted

The app runs on **Cloudflare Workers** and deploys itself from this GitHub repository: every push to `main` goes live in about a minute.

| Piece | Where | Notes |
|---|---|---|
| The app (pages and API) | Cloudflare Worker `socratic-tutor` | Configured in `wrangler.jsonc`. The AI key stays on the server, never in the browser. |
| Conversations and reports | Cloudflare D1 database `socratic-tutor-db` | SQLite managed by Cloudflare. Tables are created automatically on first use. |
| AI | Cloudflare Workers AI (default) | Open model `@cf/google/gemma-4-26b-a4b-it`. No key needed; the free plan includes 10,000 Neurons a day (see "AI usage" below). Claude through the Anthropic API is still available by setting `AI_PROVIDER` to `anthropic`. |

The Workers free plan (100,000 requests a day) is plenty for a class. There is no separate server, no analytics, and no third-party scripts or fonts.

## One-time Cloudflare setup

1. **Connect the repo.** In the Cloudflare dashboard, go to *Workers & Pages* > *Create* > *Import a repository*, sign in to GitHub, and pick `socratic-tutor`. Keep the defaults (build command empty, deploy command `npx wrangler deploy`) and press *Deploy*. The Worker name must stay `socratic-tutor` to match `wrangler.jsonc`.
2. **Add the secrets.** Open the new Worker > *Settings* > *Variables and Secrets* > *Add*, choose type *Secret*, and add:
   - `INSTRUCTOR_PASSWORD`: 12+ characters
   - `SESSION_SECRET`: 32+ random characters (for example, run `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - `ANTHROPIC_API_KEY`: only if you switch `AI_PROVIDER` to `anthropic` (from console.anthropic.com)
   Until these exist, the site shows "The tutor is not set up yet."
3. **Open the site** at the `*.workers.dev` address shown on the Worker's page, then go to `/instructor`.
4. **Optional: your own address.** Worker > *Settings* > *Domains & Routes* > *Add* > *Custom domain* (for example `tutor.yourdomain.com`; the domain must be on Cloudflare).

Plain settings (`AI_PROVIDER`, `CF_AI_MODEL`, `ANTHROPIC_MODEL`, `MIN_STUDENT_TURNS`, `MAX_STUDENT_TURNS`, `EMBED_ORIGINS`) live in the `vars` section of `wrangler.jsonc`. Change them there and push. Logs are under the Worker's *Observability* tab.

## AI usage

With `AI_PROVIDER` set to `cloudflare`, replies come from Cloudflare Workers AI. The Workers free plan includes 10,000 Neurons a day, resetting at 00:00 UTC (5 p.m. Mountain in winter, 6 p.m. in summer). Every tutor reply resends the whole reading, so usage grows with reading length and conversation length. As a rough guide with the default model, a 10-turn conversation about a 6,000-word reading plus its report uses roughly 1,200 Neurons, so about 8 such conversations a day fit in the free allowance. Shorter readings or excerpts stretch it further. When the allowance runs out, replies fail until the reset. For a whole class working on the same day, the Workers Paid plan ($5 a month) bills extra usage per Neuron, which is small at this scale. Usage is shown under *Workers AI* in the Cloudflare dashboard.

To switch models, change `CF_AI_MODEL` in `wrangler.jsonc` to another model from the Workers AI catalog and push. To use Claude instead, set `AI_PROVIDER` to `anthropic`, add the `ANTHROPIC_API_KEY` secret, and update the notice in `public/student.html`.

## Try it on your own computer

1. Install Node.js 22 or newer, then in this folder run `npm install`.
2. Copy `.dev.vars.example` to `.dev.vars` and fill in a password and session secret. Leave `AI_PROVIDER=mock` to click through with placeholder replies and no AI account.
3. `npm run dev`, then open http://localhost:8787/instructor. Local data is kept in `.wrangler/` and never touches the live database.

## Link it from your site

In the instructor area, each reading has a student link. Add it to your course page as an ordinary link or button. Or paste the reading's iframe snippet into a Custom HTML block and add your site's address to `EMBED_ORIGINS` in `wrangler.jsonc` (for example `https://yourdomain.com https://www.yourdomain.com`). The instructor area can never be embedded.

Things only you can do: create the Cloudflare and Anthropic accounts, choose the passwords, and confirm with your institution that this use of student data fits its policies (see Privacy).

## How it is organized

Each part can be revised without touching the others.

| Part | Where | How to change it |
|---|---|---|
| Tutor instructions | `prompts/tutor.md` | Edit the file and push. Takes effect on the next deploy. |
| Opening question, reflection question, closing line | `prompts/fixed-messages.json` | Edit the file and push. |
| Teaching-voice guide | Stored per course | Instructor area, Course settings. |
| Reading content | Stored per reading | Instructor area: paste text or upload a PDF. |
| Student conversations | Database (`conversations`, `messages`) | Never edited; exported or deleted from the instructor area. |
| Report instructions | `prompts/report.md`, `prompts/class-summary.md` | Edit the files and push, then use "Rewrite report". |
| Reports | Database (`reports`, `class_summaries`), separate from conversations | Regenerated on request. |
| AI provider | `src/ai.js` | The only file that talks to the AI service. |

## How the conversation works

1. The student opens the reading's link, reads a plain notice about what is recorded, enters their name, and confirms.
2. The tutor opens with the fixed opening question, then asks one question at a time, guided by `prompts/tutor.md`, your voice guide, and the reading text.
3. After `MIN_STUDENT_TURNS` responses the student may press "Finish conversation" (the conversation also wraps up automatically at `MAX_STUDENT_TURNS`).
4. The app asks for a short final reflection, saves it, and closes the conversation.

PDF uploads are converted to text with `[Page N]` markers so the tutor can point to pages. Scanned PDFs (images of pages) contain no text and will not work until run through OCR; the upload warns you when this appears to be the case. Always skim the extracted text before saving.

## Reports

Reports are drafted only when you ask, by the same AI service. They describe what a student showed in the conversation and are not grades.

- Each finding carries a support label: well supported, some support, or limited evidence.
- Each finding quotes the student. The app checks every quote against the transcript and flags any that do not match word for word.
- The student's initial reaction is shown separately from comprehension.
- Main ideas that never came up are listed as untested, not as misunderstood.
- The class summary is built from the individual reports with names removed, gives approximate counts, and states its limits.
- Print any report from the browser (Print, then "Save as PDF" if you want a file), or download it as a text file.

AI-drafted reports can still be wrong. The transcript is always shown beneath the report so you can check.

## Privacy and security

- **Collected:** student name, messages, tutor replies, timestamps. Nothing else. No student accounts, no cookies for students, no analytics.
- **Sent to the AI service:** the reading text, your voice guide, and the conversation messages. Student names are not sent. Students are told not to put private information in messages. The student notice names Cloudflare Workers AI; if you change `AI_PROVIDER`, update the notice in `public/student.html`.
- **Student access:** starting a conversation creates a random private key kept in that student's browser. Only that browser and the instructor can see the conversation. Only a scrambled (hashed) copy of the key is stored on the server.
- **Instructor access:** password sign-in with an 8-hour, HTTP-only, signed cookie; sign-in attempts are rate-limited (per Cloudflare server, so treat it as a speed bump; the password length is the real protection).
- **Secrets:** the API key, password, and signing secret are stored as Cloudflare secrets on the server and never sent to the browser.
- **Export:** per reading (JSON with everything, or CSV of transcripts) and "Export all data".
- **Delete:** a single conversation, all conversations for a reading, a reading, or a course. Deleting removes the transcripts and their reports from the database. Backups made by your host are outside the app's control.

Known limits of this first version:

- **Student identity is not verified.** A student types their name; anyone with the reading link could type any name. Share links only with your class. Adding campus sign-in would need your institution's IT office.
- **One instructor password**, no multiple instructor accounts.
- **A student who clears their browser data or switches devices** cannot reopen their conversation and would need to start a new one.
- **Institutional policy.** Student conversations are education records. Before using this with a class, check with your institution about approved services for student data and the data terms of your AI account.

## What has and has not been tested

Tested in mock mode (placeholder AI): instructor sign-in and rejection of wrong passwords and cross-site requests; creating courses and readings; PDF text extraction with page markers; the full student flow in a real browser at phone width, including refresh mid-conversation, finishing, and the final reflection; report and class summary pages; JSON and CSV export; deletion.

The Cloudflare version was tested locally with `wrangler dev` in mock mode: sign-in, courses, readings, PDF extraction, the full student API flow, reports, summaries, exports, and cross-site blocking.

Not tested: a live call to the Anthropic API (no key was available while building), and the first deploy to Cloudflare. The first thing to do after adding your key is run one conversation yourself and read the tutor's replies and the report. If the AI call fails, the Worker's logs in Cloudflare show the reason; the most likely cause is a model name that needs updating in `ANTHROPIC_MODEL`.
