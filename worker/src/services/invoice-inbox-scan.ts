import { logExpense, mentionsSource, type ReceiptFetcher } from './jobber-expense-create.js';
import { EXPENSE_QUERIES, expenseDateFilter } from './ops-assistant-expenses.js';
import type { JobberReadClient, ReceiptTarget } from './ops-assistant-read.js';

const SENDER_HINTS = [/20four7/i, /four7\s*va/i];
const SQUARE_SENDER = /<[^>]*@messaging\.squareup\.com>|^[^<]*@messaging\.squareup\.com$/i;
const SQUARE_SUBJECT = /you paid an invoice/i;
const SQUARE_PAID = /you have paid invoice|paid invoice #|invoice paid|total paid/i;
// Home Depot e-receipts arrive from homedepot.com. Match the
// angle-bracket address when present, else the bare From, so a display name cannot spoof it.
const HOME_DEPOT_SENDER = /<[^>]*@(?:[a-z0-9-]+\.)*homedepot\.com(?![.\w-])[^>]*>|^[^<]*@(?:[a-z0-9-]+\.)*homedepot\.com(?![.\w-])$/i;
const HOME_DEPOT_RECEIPT = /\b(?:receipt|order|purchase|e-?receipt)\b/i;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MAX_PER_RUN = 25;
/** Vendors (squashed) whose invoices are logged with nobody looking; any other vendor goes to the review list (card fae9e3e9). */
const AUTO_LOG_VENDORS = ['20four7va'];

const HOME_DEPOT_JOBS_QUERY = `query InvoiceInboxJobs($first: Int!, $after: String) {
  jobs(first: $first, after: $after) { edges { node { id jobNumber title jobStatus property { address { street1 street2 city province postalCode } } } } pageInfo { hasNextPage endCursor } }
}`;
const JOB_PAGE_SIZE = 100;
const MAX_JOB_PAGES = 10;
/** Lowercase, letters and digits only, so "77 Elm St." and "77 elm st" compare. */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const STREET_WORDS: Record<string, string> = {
  north: 'n', south: 's', east: 'e', west: 'w',
  street: 'st', avenue: 'ave', av: 'ave', boulevard: 'blvd', drive: 'dr', road: 'rd', court: 'ct', place: 'pl', lane: 'ln', terrace: 'ter', parkway: 'pkwy',
};
/** squash for a job or a street, with "North" and "N", and "Street" and "St", alike. */
const squashPlace = (s: string) => squash(s.toLowerCase().replace(/[a-z]+/g, (word) => STREET_WORDS[word] ?? word));
/** What someone may type for a street line, cut only after a whole word: "77 N Elm Street" is "77 n elm" too, never "77 n el". */
function streetKeys(street: string): string[] {
  const words = street.split(/\s+/).map(squashPlace).filter(Boolean);
  if (!/^\d/.test(words[0] ?? '')) return [];
  const name = words.findIndex((word, i) => i > 0 && /[a-z]{3}/.test(word));
  return name === -1 ? [] : words.slice(name).map((_, i) => words.slice(0, name + i + 1).join(''));
}

export interface GmailInvoiceMessage {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  bodyText: string;
  snippet?: string;
  attachmentNames: string[];
  /** The Square invoice link from the email HTML; the only route to the receipt PDF. */
  receiptUrl?: string | null;
  /** The attached receipt PDF of a Home Depot email, and its text. */
  pdf?: Uint8Array | null;
  pdfText?: string;
}

export interface InvoiceScanResult {
  scanned: number;
  wouldLog: number;
  uncertain: number;
  skipped: number;
}

export function classifyInvoiceMessage(
  message: Pick<GmailInvoiceMessage, 'from' | 'subject' | 'bodyText' | 'snippet' | 'attachmentNames'>,
): boolean {
  // Home Depot promos can carry a PDF too; match sender + SUBJECT words
  // only, so "Order now" in a promo body is not read as a receipt.
  if (HOME_DEPOT_SENDER.test(message.from)) {
    return HOME_DEPOT_RECEIPT.test(message.subject);
  }
  // Square's "You paid an invoice!" mail carries no PDF - the document is a link.
  // The same subject also goes out for unpaid/overdue invoices, so require the body
  // or snippet to state the invoice was actually paid.
  if (SQUARE_SENDER.test(message.from) && SQUARE_SUBJECT.test(message.subject)) {
    return SQUARE_PAID.test(`${message.bodyText}\n${message.snippet ?? ''}`);
  }
  if (!message.attachmentNames.some((name) => /\.pdf$/i.test(name))) return false;
  return SENDER_HINTS.some((hint) => hint.test(message.from)) || /\binvoice\b/i.test(message.subject);
}

export function invoiceDedupeKey(
  vendor: string | null,
  number: string | null,
  amount: number | null,
  date: string | null,
): string | null {
  if (vendor && number) return `${vendor}|${number}`.toLowerCase();
  if (vendor && amount !== null && date) return `${vendor}|${Math.round(amount * 100)}|${date}`.toLowerCase();
  return null;
}

/**
 * Turn a Home Depot e-receipt's HTML into the plain text the text/plain part would give
 * (card f9e131f8 T2): block tags become newlines, then entities are decoded.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*(?:br|\/p|\/tr|\/div|\/td)\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#36;/g, '$')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function draftFromMessage(message: GmailInvoiceMessage): {
  messageId: string;
  vendor: string | null;
  invoiceNumber: string | null;
  amount: number | null;
  expenseDate: string | null;
  attachmentName: string | null;
  jobName: string | null;
  status: 'would_log' | 'uncertain';
  reason: string | null;
} {
  const lt = message.from.indexOf('<');
  const rawVendor = (lt === -1 ? message.from : message.from.slice(0, lt)).replace(/['"]/g, '').trim();
  const vendor = rawVendor || null;

  const text = [message.subject, message.bodyText, message.snippet ?? '', message.pdfText ?? ''].join('\n');
  if (HOME_DEPOT_SENDER.test(message.from)) return draftFromHomeDepot(message, text);
  const numberMatch = text.match(/#\s*([A-Za-z0-9][A-Za-z0-9-]{2,})/);
  const invoiceNumber = numberMatch ? numberMatch[1].toUpperCase() : null;

  // Amount comes only from a labelled total (total / amount due / balance due); an
  // unlabelled $ token is a guess, and several different labelled totals are ambiguous.
  const labelledTotals = [...text.matchAll(/\b(?:total|amount\s+due|balance\s+due)\b[^$]{0,40}\$\s?([0-9][0-9,]*\.[0-9]{2})/gi)]
    .map((match) => Math.round(parseFloat(match[1].replace(/,/g, '')) * 100) / 100);
  const distinctTotals = [...new Set(labelledTotals)];
  const paidInvoice = text.match(/\bpaid\s+(?:an\s+)?invoice\b[^$]{0,80}?\bfor\s+\$\s?([0-9][0-9,]*\.[0-9]{2})/i);
  const amount = distinctTotals.length === 1
    ? distinctTotals[0]
    : !distinctTotals.length && paidInvoice
      ? Math.round(parseFloat(paidInvoice[1].replace(/,/g, '')) * 100) / 100
      : null;

  const isoDate = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const namedDate = text.match(/\b([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})\b/);
  let expenseDate: string | null = null;
  if (isoDate) {
    const iso = new Date(isoDate[1] + 'T12:00:00Z');
    expenseDate = !Number.isNaN(iso.getTime()) && iso.toISOString().slice(0, 10) === isoDate[1] ? isoDate[1] : null;
  } else if (namedDate) {
    const parsedNamed = Date.parse(`${namedDate[1]} ${namedDate[2]}, ${namedDate[3]} 12:00:00 UTC`);
    if (!Number.isNaN(parsedNamed)) {
      const named = new Date(parsedNamed);
      const matchesCaptured =
        named.getUTCFullYear() === Number(namedDate[3]) &&
        named.getUTCMonth() === MONTHS.indexOf(namedDate[1]) &&
        named.getUTCDate() === Number(namedDate[2]);
      if (matchesCaptured) expenseDate = named.toISOString().slice(0, 10);
    }
  }

  const attachmentName = message.attachmentNames.find((name) => /\.pdf$/i.test(name)) ?? null;

  const missing: string[] = [];
  if (!vendor) missing.push('vendor');
  if (!invoiceNumber) missing.push('invoiceNumber');
  if (!expenseDate) missing.push('expenseDate');
  if (!attachmentName && !SQUARE_SENDER.test(message.from)) missing.push('attachment');

  const reasons: string[] = [];
  if (amount === null) reasons.push('no unambiguous total');
  if (missing.length > 0) reasons.push('missing ' + missing.join(', '));

  return {
    messageId: message.id,
    vendor,
    invoiceNumber,
    amount,
    expenseDate,
    attachmentName,
    jobName: null,
    status: reasons.length > 0 ? 'uncertain' : 'would_log',
    reason: reasons.length > 0 ? reasons.join('; ') : null,
  };
}

/**
 * A Home Depot e-receipt (card f9e131f8 T2): vendor is always Home Depot and the PO/job name is
 * kept for the review list. Nothing is logged until job matching lands in T4.
 */
function draftFromHomeDepot(message: GmailInvoiceMessage, text: string) {
  // The captured token must contain a digit, so "Order Total" is never read as an order number.
  const orderMatch = text.match(/\b(?:order|receipt|invoice)\s*#?\s*([A-Za-z0-9-]*\d[A-Za-z0-9-]{2,})/i);
  // A till e-receipt has no order number: its store, register and transaction numbers name it,
  // printed on one line with the day as MM/DD/YY ("1234 00002 56789 12/22/26"). The number keeps
  // its spaces: that is how the team types it, and Jobber's search does not find it with dashes.
  const till = text.match(/\b(\d{4})\s+(\d{5})\s+(\d{5})\s+(\d{2})\/(\d{2})\/(\d{2})\b/);
  const invoiceNumber = orderMatch ? orderMatch[1].toUpperCase() : till ? `${till[1]} ${till[2]} ${till[3]}` : null;
  // A minus sign before the amount is a refund, which is not an expense: no total, so it goes to the review list.
  const totals = [...text.matchAll(/\b(?:order\s+total|total|amount)\b[^$-]{0,40}\$\s?([0-9][0-9,]*\.[0-9]{2})/gi)]
    .map((match) => Math.round(parseFloat(match[1].replace(/,/g, '')) * 100) / 100);
  const distinctTotals = [...new Set(totals)];
  const amount = distinctTotals.length === 1 ? distinctTotals[0] : null;

  const isoDate = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const namedDate = text.match(/\b([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})\b/);
  const orderDay = text.match(/Customer Receipt\s+(\d{2})\/(\d{2})\/(\d{4})\b/);
  let expenseDate: string | null = null;
  if (isoDate) {
    const iso = new Date(isoDate[1] + 'T12:00:00Z');
    expenseDate = !Number.isNaN(iso.getTime()) && iso.toISOString().slice(0, 10) === isoDate[1] ? isoDate[1] : null;
  } else if (namedDate) {
    const parsed = Date.parse(`${namedDate[1]} ${namedDate[2]}, ${namedDate[3]} 12:00:00 UTC`);
    if (!Number.isNaN(parsed)) {
      const named = new Date(parsed);
      if (named.getUTCFullYear() === Number(namedDate[3]) && named.getUTCMonth() === MONTHS.indexOf(namedDate[1]) && named.getUTCDate() === Number(namedDate[2])) {
        expenseDate = named.toISOString().slice(0, 10);
      }
    }
  } else if (till || orderDay) {
    // Only the day on the till line or under the receipt's title counts; other MM/DD/YY text (return policy dates) is not the purchase day.
    const day = till ? `20${till[6]}-${till[4]}-${till[5]}` : `${orderDay![3]}-${orderDay![1]}-${orderDay![2]}`;
    const parsed = new Date(`${day}T12:00:00Z`);
    expenseDate = !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : null;
  }

  // Word end + a required ':' or '#' so "points", "power tools" or "Pro Xtra" are not a PO/job name.
  // No \b before the delimiter: a dotted label like "P.O.:" has a non-word period before the colon.
  // The order receipt prints the name before its label, on the same line.
  const jobMatch = text.match(/^[ \t]*(\S[^\n\r]{1,59}?)[ \t]*PO \/ Job Name/m) ?? text.match(/\b(?:job\s*name|job|p\.?\s?o\.?(?:\s*(?:number|#))?)\s*[:#]\s*([^\n\r]{2,60})/i);
  const jobName = jobMatch ? jobMatch[1].trim() : null;
  const attachmentName = message.attachmentNames.find((name) => /\.pdf$/i.test(name)) ?? null;

  return {
    messageId: message.id,
    vendor: 'Home Depot',
    invoiceNumber,
    amount,
    expenseDate,
    attachmentName,
    jobName,
    // T2 is dry-run: job matching and the Jobber write land in T4.
    status: 'uncertain' as const,
    reason: amount === null && attachmentName ? 'home depot receipt: the PDF gave no total' : 'home depot receipt: job match pending',
  };
}

export async function scanInvoiceInbox(deps: {
  messages: GmailInvoiceMessage[];
  db: D1Database;
}): Promise<InvoiceScanResult> {
  const result: InvoiceScanResult = { scanned: 0, wouldLog: 0, uncertain: 0, skipped: 0 };
  for (const message of deps.messages.slice(0, MAX_PER_RUN)) {
    result.scanned++;
    if (!classifyInvoiceMessage(message)) continue;
    const draft = draftFromMessage(message);
    const key = invoiceDedupeKey(draft.vendor, draft.invoiceNumber, draft.amount, draft.expenseDate);
    let duplicate = false;
    if (key) {
      duplicate = Boolean(
        await deps.db
          .prepare('SELECT 1 FROM invoice_inbox_items WHERE dedupe_key = ? AND message_id != ? LIMIT 1')
          .bind(key, message.id)
          .first(),
      );
    }
    // No dedupe key means the row could never be recognised as a repeat — never would_log.
    const status = duplicate ? 'skipped' : !key ? 'uncertain' : draft.status;
    await deps.db
      .prepare(
        'INSERT INTO invoice_inbox_items (message_id, thread_id, vendor, invoice_number, amount, expense_date, attachment_name, dedupe_key, status, reason, job_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING',
      )
      .bind(
        message.id,
        message.threadId,
        draft.vendor,
        draft.invoiceNumber,
        draft.amount,
        draft.expenseDate,
        draft.attachmentName,
        key,
        status,
        duplicate ? 'duplicate of an earlier invoice' : draft.reason,
        draft.jobName,
      )
      .run();
    if (status === 'skipped') result.skipped++;
    else if (status === 'would_log') result.wouldLog++;
    else result.uncertain++;
  }
  return result;
}

interface WouldLogRow { status: string; reason: string | null; dedupe_key: string | null; vendor: string | null; invoice_number: string | null; amount: number | null; expense_date: string | null; jobber_job_id: string | null; job_name: string | null }
interface ExpenseNode { id?: string; title?: string | null; description?: string | null; total?: number | null; date?: string | null }
/** `priorTitle`: the name this vendor's latest expense carries, so a new one reads the same. */
interface ExistingExpense { found: ExpenseNode | null; complete: boolean; priorTitle?: string | null }
export interface InvoiceLiveDeps { jobber: JobberReadClient; target: ReceiptTarget; userId: string; log?: typeof logExpense; fetchReceipt?: ReceiptFetcher; label?: (messageId: string) => Promise<{ ok: true } | { ok: false; reason: string }>; homeDepotGoLive?: boolean }

const DAY_MS = 86_400_000;
const EXPENSE_PAGE_SIZE = 50;
const MAX_EXPENSE_PAGES = 10;
const NO_RECEIPT_LINK = 'no receipt link in the email';

/** Whole calendar days between two YYYY-MM-DD dates, or null when either is unparseable. */
function dayGap(a: string, b: string): number | null {
  const da = Date.parse(`${a}T00:00:00Z`);
  const db = Date.parse(`${b}T00:00:00Z`);
  if (Number.isNaN(da) || Number.isNaN(db)) return null;
  return Math.abs(da - db) / DAY_MS;
}

/**
 * The Jobber expense that already records this invoice, if any: same vendor, amount and day
 * (within one), or the vendor together with the invoice number on any day.
 */
async function findExistingExpense(
  jobber: JobberReadClient,
  vendor: string,
  invoiceNumber: string | null,
  amount: number,
  expenseDate: string,
): Promise<ExistingExpense> {
  type ExpensePage = {
    expenses?: {
      edges?: Array<{ node: ExpenseNode }>;
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    } | null;
  };
  const needle = squash(vendor);
  if (!needle) return { found: null, complete: false };
  const words = (node: ExpenseNode) => `${node.title ?? ''}\n${node.description ?? ''}`;
  // Jobber narrows to the days around the invoice, so the check does not depend on how many expenses exist.
  const filter = expenseDateFilter(expenseDate, expenseDate);
  let after: string | null = null;
  let complete = false;
  for (let page = 0; page < MAX_EXPENSE_PAGES && !complete; page++) {
    const reply: ExpensePage = await jobber.graphqlRequest<ExpensePage>(EXPENSE_QUERIES.EXPENSES_QUERY, { first: EXPENSE_PAGE_SIZE, after, searchTerm: null, filter });
    const found = (reply.expenses?.edges ?? []).map((edge) => edge.node).find((node) => {
      if (!node.id) return false;
      if (Math.round(Number(node.total) * 100) !== Math.round(amount * 100)) return false;
      const gap = dayGap(String(node.date ?? '').slice(0, 10), expenseDate);
      if (gap === null || gap > 1) return false;
      return squash(words(node)).includes(needle);
    });
    if (found) return { found, complete: true };
    const pageInfo = reply.expenses?.pageInfo;
    if (!pageInfo?.hasNextPage) complete = true;
    else if (!pageInfo.endCursor) break;
    else after = pageInfo.endCursor;
  }
  if (!complete) return { found: null, complete: false };
  if (!invoiceNumber) return { found: null, complete: true };
  // A hand entry dated another day still names the invoice number.
  const byNumber: ExpensePage = await jobber.graphqlRequest<ExpensePage>(EXPENSE_QUERIES.EXPENSES_QUERY, { first: 20, after: null, searchTerm: invoiceNumber, filter: null });
  const named = (byNumber.expenses?.edges ?? []).map((edge) => edge.node)
    .find((node) => Boolean(node.id) && mentionsSource(words(node), invoiceNumber) && squash(words(node)).includes(needle));
  if (named || !AUTO_LOG_VENDORS.includes(needle)) return { found: named ?? null, complete: true };
  const byVendor: ExpensePage = await jobber.graphqlRequest<ExpensePage>(EXPENSE_QUERIES.EXPENSES_QUERY, { first: 20, after: null, searchTerm: vendor, filter: null });
  const latest = (byVendor.expenses?.edges ?? []).map((edge) => edge.node)
    .filter((node) => squash(node.title ?? '').includes(needle))
    .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))[0];
  return { found: null, complete: true, priorTitle: latest?.title ?? null };
}

async function setItem(db: D1Database, id: string, status: string, reason: string | null, expenseId: string | null = null): Promise<void> {
  await db
    .prepare('UPDATE invoice_inbox_items SET status = ?, reason = ?, jobber_expense_id = ? WHERE message_id = ?')
    .bind(status, reason, expenseId, id)
    .run();
}

/** Match each pending Home Depot row to exactly one active Jobber job (card f9e131f8 T4); reads no Jobber data otherwise. */
export async function matchHomeDepotJobs(messages: GmailInvoiceMessage[], db: D1Database, jobber: JobberReadClient, homeDepotGoLive = true) {
  const out = { matched: 0, unmatched: 0, ambiguous: 0 };
  const pending: Array<{ id: string; needle: string; amount: number | null; expenseDate: string | null; dedupeKey: string | null }> = [];
  for (const m of messages) {
    const row = await db.prepare("SELECT job_name, amount, expense_date, dedupe_key FROM invoice_inbox_items WHERE message_id = ? AND vendor = 'Home Depot' AND status = 'uncertain'").bind(m.id).first<{ job_name: string | null; amount: number | null; expense_date: string | null; dedupe_key: string | null }>();
    if (row?.job_name) pending.push({ id: m.id, needle: squashPlace(row.job_name), amount: row.amount, expenseDate: row.expense_date, dedupeKey: row.dedupe_key });
  }
  if (!pending.length) return out;
  const jobs: Array<{ id: string; keys: string[]; changeOrder: boolean }> = [];
  let after: string | null = null, complete = false;
  for (let page = 0; page < MAX_JOB_PAGES; page++) {
    const reply: { jobs?: { edges?: Array<{ node: any }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } = await jobber.graphqlRequest<{ jobs?: { edges?: Array<{ node: any }>; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } }>(HOME_DEPOT_JOBS_QUERY, { first: JOB_PAGE_SIZE, after });
    for (const { node: n } of reply.jobs?.edges ?? []) {
      if (!n.id || String(n.jobStatus ?? '').toLowerCase() === 'archived') continue;
      const a = n.property?.address;
      const keys = [n.title, n.jobNumber == null ? null : String(n.jobNumber), [a?.street1, a?.street2, a?.city, a?.province, a?.postalCode].filter(Boolean).join(' ') || null].filter(Boolean).map(squashPlace);
      jobs.push({ id: n.id, keys: [...keys, ...streetKeys(a?.street1 ?? '')], changeOrder: /^CO:/i.test(n.title ?? '') });
    }
    const info: { hasNextPage?: boolean; endCursor?: string | null } | undefined = reply.jobs?.pageInfo;
    if (!info?.hasNextPage) { complete = true; break; }
    if (!info.endCursor) break;
    after = info.endCursor;
  }
  for (const { id, needle, amount, expenseDate, dedupeKey } of pending) {
    if (!complete) { await setItem(db, id, 'uncertain', 'home depot receipt: job list incomplete'); out.ambiguous++; continue; }
    const all = jobs.filter((j) => j.keys.includes(needle));
    // A change order shares its job's address; the team books the receipt on the job itself.
    const main = all.filter((j) => !j.changeOrder);
    const hits = main.length ? main : all;
    // Only a row that logWouldLogRows can actually log may become would_log (card f9e131f8 T4).
    if (hits.length === 1 && (amount === null || !expenseDate || !dedupeKey)) { await setItem(db, id, 'uncertain', 'home depot receipt: missing amount, date or dedupe key'); out.ambiguous++; continue; }
    // A Home Depot match stays would_log while HOME_DEPOT_GO_LIVE is not 'true' (card f9e131f8 T5).
    if (hits.length === 1) { await db.prepare('UPDATE invoice_inbox_items SET status = ?, reason = ?, jobber_job_id = ? WHERE message_id = ?').bind('would_log', homeDepotGoLive ? null : 'home depot dry run', hits[0].id, id).run(); out.matched++; }
    else if (!hits.length) { await setItem(db, id, 'uncertain', 'home depot receipt: no matching job'); out.unmatched++; }
    else { await setItem(db, id, 'uncertain', 'home depot receipt: several matching jobs'); out.ambiguous++; }
  }
  return out;
}

/** Create the would_log rows in Jobber once each; never retries an unknown reply. */
async function logWouldLogRows(
  messages: GmailInvoiceMessage[],
  db: D1Database,
  live: InvoiceLiveDeps,
): Promise<{ logged: number; skipped: number; uncertain: number; retry: number }> {
  const log = live.log ?? logExpense;
  const result = { logged: 0, skipped: 0, uncertain: 0, retry: 0 };
  for (const message of messages.slice(0, MAX_PER_RUN)) {
    const row = await db
      .prepare('SELECT status, reason, dedupe_key, vendor, invoice_number, amount, expense_date, jobber_job_id, job_name FROM invoice_inbox_items WHERE message_id = ?')
      .bind(message.id)
      .first<WouldLogRow>();
    // A row parked before its receipt link could be read (T9) is picked up again once the link is there.
    const rescued = row?.status === 'uncertain' && row.reason === NO_RECEIPT_LINK && Boolean(message.receiptUrl);
    if (!row || (row.status !== 'would_log' && !rescued) || !row.dedupe_key || row.amount === null || !row.expense_date) continue;
    // Home Depot logging is off until HOME_DEPOT_GO_LIVE is 'true'; leave the matched row would_log.
    if ((row.vendor ?? '') === 'Home Depot' && live.homeDepotGoLive !== true) continue;
    if (!message.receiptUrl && !message.pdf) {
      await setItem(db, message.id, 'uncertain', NO_RECEIPT_LINK);
      result.uncertain++;
      continue;
    }
    let existing: ExistingExpense;
    try {
      existing = await findExistingExpense(live.jobber, row.vendor ?? '', row.invoice_number, row.amount, row.expense_date);
    } catch {
      // Jobber could not be read: nothing was created, so the next run tries again.
      await setItem(db, message.id, 'would_log', 'retry: existing-expense check failed');
      result.retry++;
      continue;
    }
    if (!existing.complete) {
      await setItem(db, message.id, 'uncertain', 'existing-expense check incomplete');
      result.uncertain++;
      continue;
    }
    if (existing.found) {
      await setItem(db, message.id, 'skipped', 'already in Jobber', existing.found.id ?? null);
      result.skipped++;
      continue;
    }
    const vendor = row.vendor ?? '';
    const homeDepot = vendor === 'Home Depot';
    if (!homeDepot && !AUTO_LOG_VENDORS.includes(squash(vendor))) {
      await setItem(db, message.id, 'uncertain', 'vendor not on the auto-log list');
      result.uncertain++;
      continue;
    }
    const base = {
      sourceKey: row.dedupe_key,
      // Home Depot titles read like the team's own entries: "<job name> - Home Depot - <number>".
      title: (existing.priorTitle ?? (homeDepot ? [row.job_name, vendor, row.invoice_number].filter(Boolean).join(' - ') : `${vendor} ${row.invoice_number ?? ''}`)).trim().slice(0, 120),
      description: `${vendor} ${homeDepot ? 'receipt' : 'invoice'} #${row.invoice_number ?? ''} (${row.dedupe_key})`,
      date: row.expense_date,
      total: row.amount,
      // The matched Jobber job, when there is one, links the expense (card f9e131f8 T4/T8).
      jobId: row.jobber_job_id ?? undefined,
    };
    let outcome: Awaited<ReturnType<typeof log>>;
    try {
      outcome = message.pdf
        ? await log(live.jobber, db, live.target, live.userId, base, message.pdf)
        : await log(live.jobber, db, live.target, live.userId, { ...base, receiptUrl: message.receiptUrl }, live.fetchReceipt);
    } catch (err) {
      await setItem(db, message.id, 'uncertain', err instanceof Error ? err.message : 'log_expense threw');
      result.uncertain++;
      continue;
    }
    const expenseId = 'expenseId' in outcome ? outcome.expenseId : null;
    if ((outcome.outcome === 'created' || outcome.outcome === 'duplicate') && expenseId) {
      await setItem(db, message.id, 'logged', null, expenseId);
      result.logged++;
      // A missing label scope must not undo a logged row; keep it logged and record the note.
      const applied = await live.label?.(message.id);
      if (applied && !applied.ok) await setItem(db, message.id, 'logged', `label skipped: ${applied.reason}`, expenseId);
    } else {
      const notPdf = 'failure' in outcome && outcome.failure.code === 'receipt_unavailable' && outcome.failure.detail === 'not_a_pdf';
      // logExpense gave its claim back for these three, so nothing exists in Jobber and the next run may try again.
      const retry = 'failure' in outcome && !notPdf && ['duplicate_check_failed', 'receipt_unavailable', 'receipt_store_failed'].includes(outcome.failure.code);
      const reason = 'message' in outcome && typeof outcome.message === 'string'
        ? outcome.message
        : 'failure' in outcome
          ? notPdf ? 'receipt is not a PDF' : outcome.failure.message
          : 'log_expense did not confirm the expense';
      await setItem(db, message.id, retry ? 'would_log' : 'uncertain', retry ? `retry: ${reason}` : reason);
      if (retry) result.retry++;
      else result.uncertain++;
    }
  }
  return result;
}

/** Invoice inbox poll: every 4 hours (Ben 2026-11-24). Keep in sync with worker/wrangler.toml [triggers]. */
export const INVOICE_INBOX_CRON = '0 */4 * * *';

export async function runInvoiceInboxScan(
  service: {
    fetchInvoiceMessages(limit?: number): Promise<GmailInvoiceMessage[]>;
    fetchMailboxAddress(): Promise<string | null>;
    addLabel?(messageId: string, name: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  },
  db: D1Database,
  live?: InvoiceLiveDeps | null,
  goLive = live != null,
): Promise<void> {
  try {
    const mailbox = await service.fetchMailboxAddress();
    const messages = await service.fetchInvoiceMessages();
    const result = await scanInvoiceInbox({ messages, db });
    console.log(
      `[invoice-inbox] ${goLive ? 'live' : 'dry-run'} scanned=${result.scanned} would_log=${result.wouldLog} uncertain=${result.uncertain} skipped=${result.skipped} mailbox=${mailbox ?? 'unknown'}`,
    );
    if (goLive && live) {
      const addLabel = service.addLabel?.bind(service);
      const withLabel = {
        ...live,
        label: live.label ?? (addLabel ? (id: string) => addLabel(id, 'Cotiza/Logged') : undefined),
      };
      const matched = await matchHomeDepotJobs(messages, db, withLabel.jobber, withLabel.homeDepotGoLive === true);
      console.log(`[invoice-inbox] home-depot matched=${matched.matched} unmatched=${matched.unmatched} ambiguous=${matched.ambiguous}`);
      const pass = await logWouldLogRows(messages, db, withLabel);
      console.log(`[invoice-inbox] logged=${pass.logged} skipped=${pass.skipped} uncertain=${pass.uncertain} retry=${pass.retry}`);
    }
  } catch (err) {
    console.error('[invoice-inbox] scan failed', err);
  }
}
