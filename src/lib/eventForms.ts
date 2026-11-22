// Registration forms: a host can add one form to an event, which buyers fill in at
// checkout before paying (e.g. runner details for a marathon). The form is asked
// once per registration, or once for every person registered (one per ticket).

import { z } from 'zod';
import { badRequest, conflict } from './errors.js';
import { FORM_FILE_KEY_RE } from './storage.js';

export const FIELD_TYPES = [
  'short_text',
  'long_text',
  'number',
  'date',
  'phone',
  'email',
  'select',
  'multi_select',
  'checkbox',
  'image',
  'file', // a photo or a PDF, e.g. a signed consent form
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

const CHOICE_TYPES: ReadonlySet<FieldType> = new Set(['select', 'multi_select']);
/** Questions answered with an uploaded file. */
export const UPLOAD_TYPES: ReadonlySet<FieldType> = new Set(['image', 'file']);

/** Who a question is asked to, by age on the event day (worked out from the date of birth). */
export const SHOW_IF = ['under18', 'adult'] as const;
export type ShowIf = (typeof SHOW_IF)[number];
export const ADULT_AGE = 18;

const MAX_FIELDS = 30;
const MAX_OPTIONS = 30;

const fieldSchema = z
  .object({
    id: z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/, 'Invalid field id'),
    label: z.string().trim().min(1, 'Every question needs a label').max(120),
    type: z.enum(FIELD_TYPES),
    required: z.boolean().default(false),
    help: z.string().trim().max(200).optional(),
    options: z.array(z.string().trim().min(1).max(80)).max(MAX_OPTIONS).optional(),
    /** Offer "Same as Person 1" for this question in group registrations (not for uploads). */
    copyable: z.boolean().optional(),
    /** This date question is the person's date of birth: used for age rules. */
    dob: z.boolean().optional(),
    /** Only ask people under 18, or only 18 and over, on the event day. */
    showIf: z.enum(SHOW_IF).optional(),
  })
  .transform((f, ctx) => {
    f = {
      ...f,
      copyable: f.copyable && !UPLOAD_TYPES.has(f.type) ? true : undefined,
      dob: f.dob && f.type === 'date' ? true : undefined,
      showIf: f.showIf || undefined,
    };
    if (f.dob && f.showIf) {
      ctx.addIssue({ code: 'custom', message: `"${f.label}" is the date of birth, so it must be asked to everyone` });
      return z.NEVER;
    }
    if (CHOICE_TYPES.has(f.type)) {
      const options = [...new Set(f.options ?? [])];
      if (options.length < 2) {
        ctx.addIssue({ code: 'custom', message: `"${f.label}" needs at least 2 choices` });
        return z.NEVER;
      }
      return { ...f, options, help: f.help || undefined };
    }
    return { ...f, options: undefined, help: f.help || undefined };
  });

export const eventFormInputSchema = z
  .object({
    name: z.string().trim().min(1, 'Give the form a name').max(100),
    description: z.string().trim().max(1000).default(''),
    perTicket: z.boolean().default(false),
    fields: z.array(fieldSchema).min(1, 'Add at least one question').max(MAX_FIELDS),
  })
  .superRefine((form, ctx) => {
    const ids = new Set<string>();
    for (const f of form.fields) {
      if (ids.has(f.id)) ctx.addIssue({ code: 'custom', message: 'Two questions share an id' });
      ids.add(f.id);
    }
    const dobs = form.fields.filter((f) => f.dob);
    if (dobs.length > 1) ctx.addIssue({ code: 'custom', message: 'Only one question can be the date of birth' });
    if (form.fields.some((f) => f.showIf)) {
      if (!dobs.length) {
        ctx.addIssue({ code: 'custom', message: 'Questions asked only by age need a required date of birth question' });
      } else if (!dobs[0].required) {
        ctx.addIssue({ code: 'custom', message: `"${dobs[0].label}" must be required, because some questions depend on age` });
      }
    }
  });

export type FormField = z.infer<typeof fieldSchema>;
export type EventFormDefinition = z.infer<typeof eventFormInputSchema>;
export type AnswerValue = string | number | boolean | string[];
export type FormAnswers = Record<string, AnswerValue>;

/** What's stored on a booking: the form as it was, plus one set of answers per person. */
export type BookingFormAnswers = {
  name: string;
  perTicket: boolean;
  fields: FormField[];
  answers: FormAnswers[];
};

type StoredForm = { name: string; description: string; perTicket: boolean; fields: string };

export function parseStoredForm(form: StoredForm): EventFormDefinition {
  return {
    name: form.name,
    description: form.description,
    perTicket: form.perTicket,
    fields: JSON.parse(form.fields) as FormField[],
  };
}

export function serializeEventForm(form: (StoredForm & { updatedAt?: Date }) | null | undefined) {
  if (!form) return null;
  return parseStoredForm(form);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isEmpty(v: unknown): boolean {
  return (
    v === undefined ||
    v === null ||
    v === false ||
    (typeof v === 'string' && v.trim() === '') ||
    (Array.isArray(v) && v.length === 0)
  );
}

/** Checks one answer and returns it cleaned up, or throws a message the buyer can act on. */
function cleanAnswer(field: FormField, raw: unknown, who: string, userId?: string): AnswerValue | undefined {
  const fail = (msg: string): never => {
    throw badRequest(`${who}${field.label}: ${msg}`);
  };
  if (isEmpty(raw)) {
    if (field.required) fail(field.type === 'checkbox' ? 'please tick this' : 'this is required');
    return field.type === 'checkbox' ? false : undefined;
  }
  switch (field.type) {
    case 'short_text':
    case 'long_text': {
      if (typeof raw !== 'string') return fail('enter text');
      const max = field.type === 'short_text' ? 200 : 2000;
      const v = raw.trim();
      if (v.length > max) fail(`keep it under ${max} characters`);
      return v;
    }
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
      if (!Number.isFinite(n)) fail('enter a number');
      return n;
    }
    case 'date': {
      if (typeof raw !== 'string' || !DATE_RE.test(raw) || Number.isNaN(Date.parse(raw))) {
        fail('enter a date as YYYY-MM-DD');
      }
      return raw as string;
    }
    case 'phone': {
      if (typeof raw !== 'string') return fail('enter a phone number');
      const v = raw.replace(/[\s()-]/g, '');
      if (!/^\+?\d{10,15}$/.test(v)) fail('enter a valid phone number');
      return v;
    }
    case 'email': {
      if (typeof raw !== 'string' || !EMAIL_RE.test(raw.trim())) fail('enter a valid email');
      return (raw as string).trim().toLowerCase();
    }
    case 'select': {
      if (typeof raw !== 'string' || !field.options!.includes(raw)) fail('choose one of the options');
      return raw as string;
    }
    case 'multi_select': {
      if (!Array.isArray(raw) || raw.some((o) => typeof o !== 'string' || !field.options!.includes(o))) {
        fail('choose from the options');
      }
      return [...new Set(raw as string[])];
    }
    case 'checkbox': {
      if (typeof raw !== 'boolean') fail('answer yes or no');
      return raw as boolean;
    }
    case 'image':
    case 'file': {
      // The key from POST /me/form-uploads. It must be one this person uploaded.
      const again = field.type === 'image' ? 'upload the image again' : 'upload the file again';
      if (typeof raw !== 'string' || !FORM_FILE_KEY_RE.test(raw)) return fail(again);
      if (field.type === 'image' && raw.endsWith('.pdf')) return fail('upload a photo, not a PDF');
      if (userId && !raw.startsWith(`form/${userId}/`)) return fail(again);
      return raw;
    }
  }
}

/** The calendar day of an instant in India, as YYYY-MM-DD. */
function indiaDay(d: Date): string {
  return new Date(d.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** Age in whole years on a day, from a YYYY-MM-DD date of birth. Null if either is unusable. */
export function ageOn(dob: unknown, on: Date): number | null {
  if (typeof dob !== 'string' || !DATE_RE.test(dob)) return null;
  const [by, bm, bd] = dob.split('-').map(Number);
  const [y, m, d] = indiaDay(on).split('-').map(Number);
  let age = y - by;
  if (m < bm || (m === bm && d < bd)) age -= 1;
  return age;
}

/** Whether an age-dependent question applies to someone of this age. */
export function fieldApplies(field: Pick<FormField, 'showIf'>, age: number | null): boolean {
  if (!field.showIf) return true;
  if (age === null) return false;
  return field.showIf === 'under18' ? age < ADULT_AGE : age >= ADULT_AGE;
}

/** Every uploaded-image key in a set of stored answers. */
export function formImageKeys(stored: BookingFormAnswers | null): string[] {
  if (!stored) return [];
  const imageIds = stored.fields.filter((f) => UPLOAD_TYPES.has(f.type)).map((f) => f.id);
  return stored.answers.flatMap((a) => imageIds.map((id) => a[id]).filter((v): v is string => typeof v === 'string'));
}

/**
 * Validates a buyer's answers against an event's form. Returns what to store on the
 * booking, or null when the event has no form.
 */
export function validateFormAnswers(
  form: EventFormDefinition | null,
  qty: number,
  input: unknown,
  /** The person registering; image answers must be their own uploads. */
  userId?: string,
  /** For age rules: the event day, and the youngest age the chosen pass allows. */
  rules: { eventDate?: Date; minAge?: number | null; passName?: string } = {},
): BookingFormAnswers | null {
  if (!form) return null;
  const expected = form.perTicket ? qty : 1;
  if (!Array.isArray(input) || input.length !== expected) {
    throw badRequest(
      form.perTicket
        ? `Fill in "${form.name}" for each of the ${qty} ticket${qty === 1 ? '' : 's'}`
        : `Fill in "${form.name}" before paying`,
    );
  }
  const answers = input.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw badRequest(`Fill in "${form.name}" before paying`);
    }
    const who = form.perTicket && expected > 1 ? `Person ${i + 1}, ` : '';
    const raw = entry as Record<string, unknown>;
    const cleaned: FormAnswers = {};
    // The date of birth first, since other questions depend on it.
    const dobField = form.fields.find((f) => f.dob);
    let age: number | null = null;
    if (dobField) {
      const dob = cleanAnswer(dobField, raw[dobField.id], who, userId);
      if (dob !== undefined && rules.eventDate) {
        age = ageOn(dob, rules.eventDate);
        if (age === null || age < 0 || age > 110) throw badRequest(`${who}${dobField.label}: enter a real date of birth`);
        if (rules.minAge && age < rules.minAge) {
          throw badRequest(
            `${who}${rules.passName ? `the ${rules.passName} pass` : 'this pass'} is for people aged ${rules.minAge} or over on the event day`,
          );
        }
      }
    }
    for (const field of form.fields) {
      // Questions for another age group are skipped, and anything sent for them is dropped.
      if (!fieldApplies(field, age)) continue;
      const v = cleanAnswer(field, raw[field.id], who, userId);
      if (v !== undefined) cleaned[field.id] = v;
    }
    return cleaned;
  });
  return { name: form.name, perTicket: form.perTicket, fields: form.fields, answers };
}

/**
 * Once people have booked, a form can only change in ways that keep their answers
 * complete: wording, new optional questions, extra choices, and making questions optional.
 */
export function assertFormChangeKeepsAnswers(
  before: EventFormDefinition | null,
  after: EventFormDefinition | null,
) {
  if (!before) {
    if (after?.fields.some((f) => f.required)) {
      throw conflict('People have already registered, so new questions must be optional');
    }
    return;
  }
  if (!after) throw conflict("People have already registered, so this form can't be removed");
  if (before.perTicket !== after.perTicket) {
    throw conflict("People have already registered, so you can't change how often the form is asked");
  }
  const next = new Map(after.fields.map((f) => [f.id, f]));
  for (const old of before.fields) {
    const f = next.get(old.id);
    if (!f) throw conflict(`People have already signed up, so "${old.label}" can't be removed`);
    if (f.type !== old.type) throw conflict(`People have already signed up, so "${old.label}" can't change type`);
    if (f.required && !old.required) {
      throw conflict(`People have already signed up, so "${f.label}" can't become required`);
    }
    if (old.options?.some((o) => !f.options?.includes(o))) {
      throw conflict(`People have already signed up, so choices can't be removed from "${f.label}"`);
    }
  }
  const oldIds = new Set(before.fields.map((f) => f.id));
  const added = after.fields.find((f) => !oldIds.has(f.id) && f.required);
  if (added) throw conflict(`People have already signed up, so the new question "${added.label}" must be optional`);
}

/** One row per person, for the host's spreadsheet download. */
export type TableColumn = { label: string; type: FieldType | 'meta' | 'datetime' | 'status' };

/** One row per person, as columns + rows, for the host and admin registrations table and the CSV. */
export function answersToTable(
  form: EventFormDefinition,
  bookings: Array<{
    orderNo: string;
    createdAt: Date;
    status: string;
    qty: number;
    tierName: string;
    buyerName: string;
    buyerId: string;
    buyerEmail: string | null;
    buyerPhone: string | null;
    formAnswers: string | null;
  }>,
  /** Sports events: registration wording in the header. */
  registration = false,
  /** Links for uploaded images, by key. */
  fileUrls: Record<string, string> = {},
): { columns: TableColumn[]; rows: string[][] } {
  // Questions from the current form first, then any only older bookings have.
  const columns: Array<{ id: string; label: string; type: FieldType }> = form.fields.map((f) => ({ id: f.id, label: f.label, type: f.type }));
  const known = new Set(columns.map((c) => c.id));
  for (const b of bookings) {
    const stored = b.formAnswers ? (JSON.parse(b.formAnswers) as BookingFormAnswers) : null;
    for (const f of stored?.fields ?? []) {
      if (!known.has(f.id)) {
        known.add(f.id);
        columns.push({ id: f.id, label: f.label, type: f.type });
      }
    }
  }

  const base = registration
    ? ['Order', 'Registered at', 'Status', 'Pass', 'People', 'Person', 'Registered by', 'Email', 'Phone', 'User ID']
    : ['Order', 'Booked at', 'Status', 'Pass', 'Tickets', 'Person', 'Buyer', 'Buyer email', 'Buyer phone', 'User ID'];
  // Keep in step with FIRST_FORM_COL in the website's RegistrationsTable.
  const baseTypes: TableColumn['type'][] = ['meta', 'datetime', 'status', 'meta', 'meta', 'meta', 'meta', 'meta', 'meta', 'meta'];
  const header: TableColumn[] = [
    ...base.map((label, i) => ({ label, type: baseTypes[i] })),
    ...columns.map((c) => ({ label: c.label, type: c.type })),
  ];
  const rows: string[][] = [];
  for (const b of bookings) {
    const stored = b.formAnswers ? (JSON.parse(b.formAnswers) as BookingFormAnswers) : null;
    const sets = stored?.answers.length ? stored.answers : [{}];
    sets.forEach((answers, i) => {
      rows.push([
        b.orderNo,
        b.createdAt.toISOString(),
        b.status,
        b.tierName,
        String(b.qty),
        stored?.perTicket ? `${i + 1} of ${sets.length}` : 'Whole registration',
        b.buyerName,
        b.buyerEmail ?? '',
        b.buyerPhone ?? '',
        b.buyerId,
        ...columns.map((c) =>
          UPLOAD_TYPES.has(c.type) && typeof answers[c.id] === 'string'
            ? fileUrls[answers[c.id] as string] ?? 'Uploaded'
            : formatAnswer(answers[c.id]),
        ),
      ]);
    });
  }
  return { columns: header, rows };
}

/** The same table as a spreadsheet file. */
export function answersToCsv(...args: Parameters<typeof answersToTable>): string {
  const { columns, rows } = answersToTable(...args);
  return [columns.map((c) => c.label), ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function formatAnswer(v: AnswerValue | undefined): string {
  if (v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.join('; ');
  return String(v);
}

function csvCell(v: string): string {
  // A leading = + - @ would run as a formula in Excel or Sheets.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
