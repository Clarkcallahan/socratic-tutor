// Student-facing API. Students have no accounts and no cookies: starting a
// conversation returns a private random token that the browser keeps and sends
// back with each request. Only a hash of the token is stored.
import { Hono } from 'hono';
import { q } from './db.js';
import { config } from './env.js';
import { complete } from './ai.js';
import { tutorSystem, tutorMessages, fixedMessages } from './prompts.js';
import { sha256, randomToken, rateLimiter, clientIp } from './auth.js';

export const student = new Hono();

const MAX_MESSAGE_CHARS = 4000;
const startLimit = rateLimiter(300, 3600_000);   // conversations started per IP per hour (a whole class may share one campus IP)
const messageLimit = rateLimiter(20, 60_000);    // messages per conversation per minute

const publicReading = slug => q.get(
  `SELECT r.id, r.slug, r.title, r.assignment, r.source_url, r.is_open, c.name AS course
   FROM readings r JOIN courses c ON c.id = r.course_id WHERE r.slug = ?`, slug);

const messagesFor = id => q.all('SELECT id, role, kind, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id', id);
const insertMessage = (id, role, kind, content) =>
  ['INSERT INTO messages (conversation_id, role, kind, content) VALUES (?, ?, ?, ?)', id, role, kind, content];

async function view(conv) {
  const messages = await messagesFor(conv.id);
  return {
    status: conv.status,
    student_name: conv.student_name,
    messages: messages.map(({ role, kind, content }) => ({ role, kind, content })),
    student_turns: messages.filter(m => m.role === 'student' && m.kind === 'chat').length,
    min_turns: config.minTurns,
    max_turns: config.maxTurns,
  };
}

async function loadConversation(c, next) {
  const token = c.req.header('x-conversation-token');
  const conv = typeof token === 'string' && token.length === 64
    ? await q.get('SELECT * FROM conversations WHERE token_hash = ?', sha256(token)) : null;
  if (!conv) return c.json({ error: 'Conversation not found. It may have been deleted.' }, 404);
  c.set('conv', conv);
  await next();
}

const body = async c => { try { return await c.req.json(); } catch { return {}; } };

student.get('/readings/:slug', async c => {
  const r = await publicReading(c.req.param('slug'));
  if (!r) return c.json({ error: 'This reading link is not valid.' }, 404);
  return c.json({ title: r.title, assignment: r.assignment, course: r.course, source_url: r.source_url, open: !!r.is_open });
});

student.post('/readings/:slug/conversations', async c => {
  if (!startLimit(clientIp(c))) return c.json({ error: 'Too many new conversations from this network. Please try again later.' }, 429);
  const r = await publicReading(c.req.param('slug'));
  if (!r) return c.json({ error: 'This reading link is not valid.' }, 404);
  if (!r.is_open) return c.json({ error: 'This reading is not open for conversations right now.' }, 403);
  const b = await body(c);
  const name = String(b?.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 100);
  if (name.length < 2) return c.json({ error: 'Please enter your name.' }, 400);
  if (b?.consent !== true) return c.json({ error: 'Please confirm that you have read the notice.' }, 400);

  const token = randomToken();
  const { lastInsertRowid } = await q.run('INSERT INTO conversations (reading_id, token_hash, student_name) VALUES (?, ?, ?)', r.id, sha256(token), name);
  await q.batch([insertMessage(lastInsertRowid, 'tutor', 'opening', fixedMessages().opening)]);
  return c.json({ token, ...(await view(await q.get('SELECT * FROM conversations WHERE id = ?', lastInsertRowid))) }, 201);
});

student.get('/conversation', loadConversation, async c => c.json(await view(c.get('conv'))));

student.post('/conversation/messages', loadConversation, async c => {
  const conv = c.get('conv');
  if (conv.status === 'complete') return c.json({ error: 'This conversation is finished.' }, 409);
  if (!messageLimit(conv.id)) return c.json({ error: 'Please slow down a little and try again in a moment.' }, 429);
  const text = String((await body(c))?.text ?? '').trim();
  if (!text) return c.json({ error: 'Please write a response first.' }, 400);
  if (text.length > MAX_MESSAGE_CHARS) return c.json({ error: `Please keep each response under ${MAX_MESSAGE_CHARS} characters.` }, 400);

  const fixed = fixedMessages();

  // Final reflection: save it and close. No AI call.
  if (conv.status === 'reflection') {
    await q.batch([
      insertMessage(conv.id, 'student', 'reflection', text),
      insertMessage(conv.id, 'tutor', 'closing', fixed.closing),
      [`UPDATE conversations SET status = 'complete', completed_at = datetime('now') WHERE id = ?`, conv.id],
    ]);
    return c.json(await view({ ...conv, status: 'complete' }));
  }

  const history = await messagesFor(conv.id);
  const turns = history.filter(m => m.role === 'student').length + 1;

  // At the turn limit, move straight to the reflection question.
  if (turns >= config.maxTurns) {
    await q.batch([
      insertMessage(conv.id, 'student', 'chat', text),
      insertMessage(conv.id, 'tutor', 'reflection_prompt', fixed.reflection_prompt),
      [`UPDATE conversations SET status = 'reflection' WHERE id = ?`, conv.id],
    ]);
    return c.json(await view({ ...conv, status: 'reflection' }));
  }

  const reading = await q.get('SELECT * FROM readings WHERE id = ?', conv.reading_id);
  const course = await q.get('SELECT * FROM courses WHERE id = ?', reading.course_id);
  let reply;
  try {
    reply = await complete({
      task: 'tutor',
      system: tutorSystem(course, reading, turns, config.maxTurns),
      messages: tutorMessages([...history, { role: 'student', content: text }]),
      maxTokens: 600,
    });
  } catch {
    // Nothing is saved on failure, so the student can simply send again.
    return c.json({ error: 'The tutor could not respond just now. Your message was not lost: please press Send again.' }, 502);
  }
  await q.batch([
    insertMessage(conv.id, 'student', 'chat', text),
    insertMessage(conv.id, 'tutor', 'chat', reply),
  ]);
  return c.json(await view(conv));
});

student.post('/conversation/finish', loadConversation, async c => {
  const conv = c.get('conv');
  if (conv.status !== 'active') return c.json(await view(conv));
  const turns = (await q.get(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'student'`, conv.id)).n;
  if (turns < config.minTurns)
    return c.json({ error: `Please respond at least ${config.minTurns} times before finishing.` }, 400);
  await q.batch([
    insertMessage(conv.id, 'tutor', 'reflection_prompt', fixedMessages().reflection_prompt),
    [`UPDATE conversations SET status = 'reflection' WHERE id = ?`, conv.id],
  ]);
  return c.json(await view({ ...conv, status: 'reflection' }));
});
