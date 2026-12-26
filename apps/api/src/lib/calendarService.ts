import { startOfWeek, endOfWeek, addWeeks, startOfDay, endOfDay } from 'date-fns';
import { utcToZonedTime, formatInTimeZone } from 'date-fns-tz';
import { graphGet } from './graphClient';

/**
 * Leitura da agenda Outlook (Microsoft Graph). Usada pelas rotas GET /calendar/*
 * e pela ferramenta ver_agenda do cérebro com Claude. Quem chama confere antes
 * se o OAuth está configurado (getToken).
 */
const TIMEZONE = 'America/Sao_Paulo';

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  location?: string;
  isOnlineMeeting: boolean;
}

/** Formata uma data como ISO local de São Paulo (sem offset), como o Graph espera. */
export function formatDateTimeISO(date: Date): string {
  return formatInTimeZone(date, TIMEZONE, "yyyy-MM-dd'T'HH:mm:ss");
}

/** Converte um evento do Microsoft Graph para o formato do Elvis. */
export function transformEvent(event: any): CalendarEvent {
  return {
    id: event.id,
    title: event.subject,
    start: event.start?.dateTime || event.start?.date || '',
    end: event.end?.dateTime || event.end?.date || '',
    location: event.location?.displayName,
    isOnlineMeeting: event.isOnlineMeeting || false,
  };
}

async function calendarView(start: Date, end: Date): Promise<CalendarEvent[]> {
  const query = `/me/calendarView?startDateTime=${encodeURIComponent(formatDateTimeISO(start))}&endDateTime=${encodeURIComponent(formatDateTimeISO(end))}`;
  const response = await graphGet(query);
  return (response.data.value || []).map(transformEvent);
}

/** Eventos de hoje (fuso de São Paulo). */
export async function getTodayEvents(): Promise<{ date: string; events: CalendarEvent[] }> {
  const now = utcToZonedTime(new Date(), TIMEZONE);
  const events = await calendarView(startOfDay(now), endOfDay(now));
  return { date: formatInTimeZone(now, TIMEZONE, 'yyyy-MM-dd'), events };
}

/** Eventos desta semana e da próxima (segunda a domingo, fuso de São Paulo). */
export async function getWeekEvents(): Promise<{ this_week: CalendarEvent[]; next_week: CalendarEvent[] }> {
  const now = utcToZonedTime(new Date(), TIMEZONE);
  const this_week = await calendarView(
    startOfWeek(now, { weekStartsOn: 1 }),
    endOfWeek(now, { weekStartsOn: 1 })
  );
  const next_week = await calendarView(
    startOfWeek(addWeeks(now, 1), { weekStartsOn: 1 }),
    endOfWeek(addWeeks(now, 1), { weekStartsOn: 1 })
  );
  return { this_week, next_week };
}
