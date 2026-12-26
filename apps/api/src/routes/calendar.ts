import { Router } from 'express';
import { addMinutes, parseISO, format } from 'date-fns';
import { getToken } from '../lib/oauthService';
import { graphGet, graphPost } from '../lib/graphClient';
import { sanitizeError } from '../lib/logger';
import { getTodayEvents, getWeekEvents, transformEvent } from '../lib/calendarService';

const router = Router();
const TIMEZONE = 'America/Sao_Paulo';

/**
 * GET /calendar/today
 * Returns events for today (São Paulo timezone)
 */
router.get('/calendar/today', async (_req, res) => {
  try {
    const token = await getToken();

    if (!token) {
      return res.status(503).json({ error: 'Microsoft OAuth not configured' });
    }

    res.json(await getTodayEvents());
  } catch (err) {
    console.error('GET /calendar/today error:', sanitizeError(err));
    res.status(502).json({ error: 'Failed to fetch calendar events' });
  }
});

/**
 * GET /calendar/week
 * Returns events for this week and next week (São Paulo timezone)
 */
router.get('/calendar/week', async (_req, res) => {
  try {
    const token = await getToken();

    if (!token) {
      return res.status(503).json({ error: 'Microsoft OAuth not configured' });
    }

    res.json(await getWeekEvents());
  } catch (err) {
    console.error('GET /calendar/week error:', sanitizeError(err));
    res.status(502).json({ error: 'Failed to fetch calendar events' });
  }
});

/**
 * POST /calendar/events
 * Create or preview a calendar event
 * Body: { title, start (ISO), duration_min, dry_run? (default true), location?, reminders? (default [1440,120]) }
 */
router.post('/calendar/events', async (req, res) => {
  try {
    const token = await getToken();

    if (!token) {
      return res.status(503).json({ error: 'Microsoft OAuth not configured' });
    }

    const { title, start, duration_min, dry_run = true, location, reminders = [1440, 120] } = req.body;

    // Parse start as wall-clock time and add duration (no TZ conversion — Graph API handles TZ via timeZone field)
    const startDate = parseISO(start);
    const endDate = addMinutes(startDate, duration_min);

    const startISO = start; // Already ISO format from client
    const endISO = format(endDate, "yyyy-MM-dd'T'HH:mm:ss");

    // Check for conflicts using calendarView
    const conflictQuery = `/me/calendarView?startDateTime=${encodeURIComponent(startISO)}&endDateTime=${encodeURIComponent(endISO)}`;
    const conflictResponse = await graphGet(conflictQuery);
    const conflicts = (conflictResponse.data.value || []).map(transformEvent);

    // Build the event payload for Graph API
    const graphEventBody = {
      subject: title,
      start: {
        dateTime: startISO,
        timeZone: TIMEZONE,
      },
      end: {
        dateTime: endISO,
        timeZone: TIMEZONE,
      },
      ...(location && { location: { displayName: location } }),
      reminderMinutesBeforeStart: Math.min(...reminders),
      isReminderOn: true,
    };

    // Preview mode
    if (dry_run) {
      return res.json({
        preview: {
          title,
          start: startISO,
          end: endISO,
          duration_min,
          location,
        },
        action: 'dry_run',
        conflicts,
      });
    }

    // Create the event
    const createResponse = await graphPost('/me/events', graphEventBody);
    const createdEvent = transformEvent(createResponse.data);

    res.json({
      event: createdEvent,
      action: 'created',
      conflicts,
    });
  } catch (err) {
    console.error('POST /calendar/events error:', sanitizeError(err));
    res.status(502).json({ error: 'Failed to create calendar event' });
  }
});

export default router;
