// Instructor API. Everything except /login requires the signed session cookie.
import { Hono } from 'hono';
import { q } from './db.js';
import { config } from './env.js';
import { passwordMatches, setSession, clearSession, isInstructor, requireInstructor, sameOriginOnly, rateLimiter, randomToken, clientIp } from './auth.js';
import { generateReport, getReport, generateSummary, getSummary } from './reports.js';

export const instructor = new Hono();
instructor.use(sameOriginOnly);

const MAX_READING_CHARS = 300_000;
const loginLimit = rateLimiter(10, 15 * 60_000);
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const body = async c => { try { return await c.req.json(); } catch { return {}; } };

instructor.post('/login', async c => {
  if (!loginLimit(clientIp(c))) return c.json({ error: 'Too many attempts. Please wait 15 minutes.' }, 429);
  if (!passwordMatches((await body(c))?.password)) return c.json({ error: 'Incorrect password.' }, 401);
  setSession(c);
  return c.json({ ok: true });
});
instructor.post('/logout', c => { clearSession(c); return c.json({ ok: true }); });
instructor.get('/me', c => c.json({ signedIn: isInstructor(c), mock: config.provider === 'mock' }));

instructor.use(requireInstructor);

// ---- Courses ----
instructor.get('/courses', async c => c.json(await q.all(
  `SELECT c.id, c.name, (SELECT COUNT(*) FROM readings r WHERE r.course_id = c.id) AS readings FROM courses c ORDER BY c.id DESC`)));

instructor.post('/courses', async c => {
  const b = await body(c);
  const name = text(b?.name, 200);
  if (!name) throw fail(400, 'Please give the course a name.');
  const { lastInsertRowid } = await q.run('INSERT INTO courses (name, voice_guide) VALUES (?, ?)', name, text(b?.voice_guide, 4000));
  return c.json({ id: Number(lastInsertRowid) }, 201);
});

const course = async id => (await q.get('SELECT * FROM courses WHERE id = ?', id)) || (() => { throw fail(404, 'Course not found.'); })();
const reading = async id => (await q.get('SELECT * FROM readings WHERE id = ?', id)) || (() => { throw fail(404, 'Reading not found.'); })();

instructor.get('/courses/:id', async c => {
  const co = await course(c.req.param('id'));
  const readings = await q.all(
    `SELECT r.id, r.title, r.assignment, r.slug, r.is_open,
            (SELECT COUNT(*) FROM conversations v WHERE v.reading_id = r.id) AS conversations
     FROM readings r WHERE r.course_id = ? ORDER BY r.id DESC`, co.id);
  return c.json({ ...co, readings });
});

instructor.put('/courses/:id', async c => {
  const co = await course(c.req.param('id'));
  const b = await body(c);
  const name = text(b?.name, 200);
  if (!name) throw fail(400, 'Please give the course a name.');
  await q.run('UPDATE courses SET name = ?, voice_guide = ? WHERE id = ?', name, text(b?.voice_guide, 4000), co.id);
  return c.json({ ok: true });
});

instructor.delete('/courses/:id', async c => {
  await q.run('DELETE FROM courses WHERE id = ?', (await course(c.req.param('id'))).id);
  return c.json({ ok: true });
});

// ---- Readings ----
function readingFields(b) {
  const title = text(b?.title, 300);
  const content = String(b?.content ?? '').trim();
  const source_url = text(b?.source_url, 1000);
  if (!title) throw fail(400, 'Please give the reading a title.');
  if (content.length < 200) throw fail(400, 'The reading text looks too short. Paste the full text or upload a PDF.');
  if (content.length > MAX_READING_CHARS) throw fail(400, `The reading is too long (limit ${MAX_READING_CHARS.toLocaleString()} characters). Use an excerpt.`);
  if (source_url && !/^https?:\/\//i.test(source_url)) throw fail(400, 'The link to the reading must start with http:// or https://');
  return { title, content, source_url, assignment: text(b?.assignment, 300) };
}

instructor.post('/courses/:id/readings', async c => {
  const co = await course(c.req.param('id'));
  const f = readingFields(await body(c));
  const { lastInsertRowid } = await q.run(
    'INSERT INTO readings (course_id, slug, title, assignment, source_url, content) VALUES (?, ?, ?, ?, ?, ?)',
    co.id, randomToken(8), f.title, f.assignment, f.source_url, f.content);
  return c.json({ id: Number(lastInsertRowid) }, 201);
});

const conversationList = async readingId => (await q.all(
  `SELECT v.id, v.student_name, v.status, v.started_at, v.completed_at,
          (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = v.id AND m.role = 'student') AS student_turns,
          (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = v.id) AS message_count,
          rp.message_count AS report_message_count
   FROM conversations v LEFT JOIN reports rp ON rp.conversation_id = v.id
   WHERE v.reading_id = ? ORDER BY v.student_name COLLATE NOCASE, v.id`, readingId))
  .map(({ message_count, report_message_count, ...v }) => ({
    ...v, report: report_message_count == null ? 'none' : report_message_count === message_count ? 'current' : 'stale',
  }));

instructor.get('/readings/:id', async c => {
  const r = await reading(c.req.param('id'));
  return c.json({ ...r, course_name: (await course(r.course_id)).name, conversations: await conversationList(r.id), summary: await getSummary(r.id) });
});

instructor.put('/readings/:id', async c => {
  const r = await reading(c.req.param('id'));
  const b = await body(c);
  const f = readingFields(b);
  await q.run('UPDATE readings SET title = ?, assignment = ?, source_url = ?, content = ?, is_open = ? WHERE id = ?',
    f.title, f.assignment, f.source_url, f.content, b?.is_open === false ? 0 : 1, r.id);
  return c.json({ ok: true });
});

instructor.delete('/readings/:id', async c => {
  await q.run('DELETE FROM readings WHERE id = ?', (await reading(c.req.param('id'))).id);
  return c.json({ ok: true });
});

instructor.delete('/readings/:id/conversations', async c => {
  const r = await reading(c.req.param('id'));
  await q.batch([
    ['DELETE FROM conversations WHERE reading_id = ?', r.id],
    ['DELETE FROM class_summaries WHERE reading_id = ?', r.id],
  ]);
  return c.json({ ok: true });
});

// PDF upload: returns extracted text for the instructor to review before saving.
instructor.post('/extract-pdf', async c => {
  if (Number(c.req.header('content-length') || 0) > 30 * 1024 * 1024) throw fail(413, 'That is too large to upload.');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) throw fail(400, 'Please choose a PDF file.');
  let pages;
  try {
    const { getDocumentProxy, extractText } = await import('unpdf');
    const pdf = await getDocumentProxy(bytes);
    ({ text: pages } = await extractText(pdf, { mergePages: false }));
  } catch { throw fail(400, 'That file could not be read as a PDF.'); }
  const cleaned = pages.map(p => p.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim());
  const text = cleaned.map((p, i) => `[Page ${i + 1}]\n${p}`).join('\n\n');
  const chars = cleaned.join('').length;
  return c.json({
    text, pages: pages.length,
    warning: chars < 200 * pages.length
      ? 'Very little text was found. This PDF may be a scan (images of pages). Scanned PDFs need text recognition (OCR) first, or you can paste the text instead.'
      : '',
  });
});

// ---- Conversations and reports ----
const conversation = async id => (await q.get('SELECT * FROM conversations WHERE id = ?', id)) || (() => { throw fail(404, 'Conversation not found.'); })();
const transcript = id => q.all('SELECT role, kind, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id', id);

instructor.get('/conversations/:id', async c => {
  const v = await conversation(c.req.param('id'));
  const r = await reading(v.reading_id);
  const { token_hash, ...safe } = v;
  return c.json({
    ...safe, reading_title: r.title, assignment: r.assignment, course_name: (await course(r.course_id)).name,
    messages: await transcript(v.id),
    report: await getReport(v.id),
  });
});

instructor.delete('/conversations/:id', async c => {
  await q.run('DELETE FROM conversations WHERE id = ?', (await conversation(c.req.param('id'))).id);
  return c.json({ ok: true });
});
instructor.post('/conversations/:id/report', async c => c.json(await generateReport((await conversation(c.req.param('id'))).id)));
instructor.post('/readings/:id/summary', async c => c.json(await generateSummary((await reading(c.req.param('id'))).id)));

// ---- Export ----
async function exportReading(r) {
  const convs = await q.all('SELECT id, student_name, status, started_at, completed_at FROM conversations WHERE reading_id = ? ORDER BY id', r.id);
  const conversations = [];
  for (const v of convs) conversations.push({ ...v, messages: await transcript(v.id), report: await getReport(v.id) });
  return {
    reading: { id: r.id, title: r.title, assignment: r.assignment, course: (await course(r.course_id)).name },
    class_summary: await getSummary(r.id),
    conversations,
  };
}
const download = (c, name, type, payload) => c.body(payload, 200, {
  'Content-Type': type,
  'Content-Disposition': `attachment; filename="${name}"`,
});
const stamp = () => new Date().toISOString().slice(0, 10);

instructor.get('/readings/:id/export.json', async c => {
  const r = await reading(c.req.param('id'));
  return download(c, `reading-${r.id}-conversations-${stamp()}.json`, 'application/json; charset=utf-8',
    JSON.stringify({ exported_at: new Date().toISOString(), ...(await exportReading(r)) }, null, 2));
});

instructor.get('/readings/:id/export.csv', async c => {
  const r = await reading(c.req.param('id'));
  // Prefix cells that a spreadsheet could read as a formula.
  const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const rows = await q.all(
    `SELECT v.id AS conversation_id, v.student_name, v.status, m.created_at, m.role, m.kind, m.content
     FROM messages m JOIN conversations v ON v.id = m.conversation_id WHERE v.reading_id = ? ORDER BY v.id, m.id`, r.id);
  const header = ['conversation_id', 'student_name', 'status', 'created_at', 'role', 'kind', 'content'];
  return download(c, `reading-${r.id}-conversations-${stamp()}.csv`, 'text/csv; charset=utf-8',
    '﻿' + [header.join(','), ...rows.map(row => header.map(h => cell(row[h])).join(','))].join('\r\n'));
});

instructor.get('/export-all.json', async c => {
  const courses = [];
  for (const co of await q.all('SELECT * FROM courses ORDER BY id')) {
    const readings = [];
    for (const r of await q.all('SELECT * FROM readings WHERE course_id = ? ORDER BY id', co.id)) readings.push(await exportReading(r));
    courses.push({ id: co.id, name: co.name, voice_guide: co.voice_guide, readings });
  }
  return download(c, `reading-tutor-all-data-${stamp()}.json`, 'application/json; charset=utf-8',
    JSON.stringify({ exported_at: new Date().toISOString(), courses }, null, 2));
});
