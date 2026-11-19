// Sports events (runs, races) are registrations, not bookings: people register and get a pass.
// Every other event keeps booking/ticket wording. Keep in step with the copies in rhoddo-web
// (src/lib/eventWords.ts) and rhoddo-app- (src/lib/eventWords.ts).
export const REGISTRATION_CATEGORIES = ['sports'];
export function isRegistrationEvent(category) {
    return !!category && REGISTRATION_CATEGORIES.includes(category);
}
export function eventWords(category) {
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
export const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
