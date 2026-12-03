// Cloudflare Worker entry point. Serves the pages in /public and the /api routes.
import { Hono } from 'hono';
import { config, loadConfig } from './env.js';
import { useDatabase } from './db.js';
import { student } from './routes-student.js';
import { instructor } from './routes-instructor.js';

const app = new Hono();

// Settings check, database setup, and security headers.
// No third-party scripts, fonts, or trackers are loaded anywhere.
app.use(async (c, next) => {
  const problems = loadConfig(c.env);
  const path = c.req.path;
  if (problems.length && path !== '/healthz')
    return c.text('The tutor is not set up yet. Its settings are incomplete; see the Worker logs in Cloudflare for details.', 503);
  if (path.startsWith('/api/')) await useDatabase(c.env.DB);

  await next();

  const instructorArea = path.startsWith('/instructor') || path.startsWith('/api/instructor');
  const frames = instructorArea ? "'none'" : `'self' ${config.embedOrigins}`.trim();
  // Responses from the static file server are read-only, so copy before adding headers.
  c.res = new Response(c.res.body, c.res);
  const h = c.res.headers;
  h.set('Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors ${frames}`);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'no-referrer');
  if (config.production) h.set('Strict-Transport-Security', 'max-age=31536000');
  if (path.startsWith('/api/') || path.startsWith('/instructor')) {
    h.set('Cache-Control', 'no-store');
    h.set('X-Robots-Tag', 'noindex');
  }
});

app.route('/api/instructor', instructor);
app.route('/api', student);
app.all('/api/*', c => c.json({ error: 'Not found.' }, 404));

const page = (c, file) => c.env.ASSETS.fetch(new URL('/' + file, c.req.url));
app.get('/r/:slug', async c => {
  const res = await page(c, 'student.html');
  const out = new Response(res.body, res);
  out.headers.set('X-Robots-Tag', 'noindex');
  return out;
});
app.get('/instructor', c => page(c, 'instructor.html'));
app.get('/', c => page(c, 'index.html'));
app.get('/favicon.ico', c => c.body(null, 204));
app.get('/healthz', c => c.json({ ok: true }));
app.get('*', async c => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  return res.status === 404 ? c.text('Page not found.', 404) : res;
});
app.all('*', c => c.text('Page not found.', 404));

// Errors: show a plain message, keep details in the Worker log.
app.onError((err, c) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  const message = status < 500 || status === 502 ? err.message : 'Something went wrong on the server.';
  return c.json({ error: message }, status);
});

export default app;
