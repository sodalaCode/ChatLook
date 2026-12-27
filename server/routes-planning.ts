import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from './routes.ts';

const id = z.coerce.number().int().positive(), params = z.object({ id });
const line = z.string().max(2_000), text = z.string().max(100_000);
const address = z.object({ name: line, address: line });

/** Subscribed calendars, categories of events, and what the AI does for the calendar, contacts and tasks on request. */
export function registerPlanningRoutes(app: FastifyInstance, s: Services) {
  const { calendar, planner } = s, ok = { ok: true };
  app.post('/api/calendars/subscribe', async (req) => {
    const b = z.object({ url: line, name: line.default(''), color: z.string().regex(/^(#[0-9a-f]{6})?$/i).default('') }).parse(req.body);
    await calendar.subscribe(b.url, b.name, b.color);
    return ok;
  });
  app.post('/api/calendars/:id/refresh', async (req) => { await calendar.refreshFeed(params.parse(req.params).id); return ok; });
  app.put('/api/calendar/:id/category', (req) => { calendar.setCategory(params.parse(req.params).id, z.object({ categoryId: id.nullable() }).parse(req.body).categoryId); return ok; });

  app.post('/api/ai/meeting', (req) => {
    const { eventId, ...b } = z.object({ eventId: id.nullable(), title: line, description: text, location: line, start: z.number(), end: z.number(), people: z.array(address).max(200) }).parse(req.body);
    return planner.meeting({ ...b, uid: eventId ? calendar.uidOf(eventId) : '', organizer: eventId ? calendar.organizerOf(eventId) : null });
  });
  app.get('/api/calendar/:id/note', (req) => ({ note: planner.meetingNote(calendar.uidOf(params.parse(req.params).id), z.object({ start: z.coerce.number() }).parse(req.query).start) }));
  app.get('/api/ai/person', (req) => ({ note: planner.personNote(z.object({ address: line }).parse(req.query).address) }));
  app.post('/api/ai/person', (req) => planner.person(z.object({ address: line.min(3) }).parse(req.body).address));
  app.post('/api/ai/plan', () => planner.day());
  app.post('/api/ai/steps', async (req) => { const b = z.object({ title: line.min(1), notes: text }).parse(req.body); return { steps: await planner.steps(b.title, b.notes) }; });
  app.post('/api/ai/understand', (req) => planner.quick(z.object({ text: line.trim().min(3) }).parse(req.body).text));
}
