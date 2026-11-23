// Sports events (runs, races) and workshops are registrations, not bookings: people register and get a pass.
// Every other event keeps booking/ticket wording. Keep in step with the copies in rhoddo-web
// (src/lib/eventWords.ts) and rhoddo-app- (src/lib/eventWords.ts).

export const REGISTRATION_CATEGORIES = ['sports', 'workshop'];

/** Who signs up, for headings: runners at a race, participants at a workshop. */
export const participantsWord = (category: string | null | undefined) =>
  category === 'sports' ? 'Runners' : category === 'workshop' ? 'Participants' : 'Details';

export function isRegistrationEvent(category: string | null | undefined): boolean {
  return !!category && REGISTRATION_CATEGORIES.includes(category);
}

export function eventWords(category: string | null | undefined) {
  return isRegistrationEvent(category)
    ? {
        registration: true,
        booking: 'registration',
        bookings: 'registrations',
        book: 'register',
        booked: 'registered',
        ticket: 'pass',
        tickets: 'passes',
        sold: 'registered',
      }
    : {
        registration: false,
        booking: 'booking',
        bookings: 'bookings',
        book: 'book',
        booked: 'booked',
        ticket: 'ticket',
        tickets: 'tickets',
        sold: 'sold',
      };
}

export type EventWords = ReturnType<typeof eventWords>;

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
