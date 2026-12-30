// Loading, parsing and derivation. Nothing here draws.
//
// The workbook computes; this file only reshapes what it pushed. Two rules
// run through all of it. Months are YYYY-MM strings and are compared as
// strings, which works because the format sorts correctly. And a missing
// value stays null the whole way to the chart, because zero would plot as a
// real observation and mean the opposite of what it is.

export const DATA_DIR = 'data';

// Anything at or after the current month is still accruing. The clearest
// case in the data is a month carrying negative acquisition cost, which is
// a credit posted before the month's spend has landed. This only ever caps
// the window from above; the months a push holds in full are decided from the
// push itself in load().
const CURRENT_MONTH = new Date().toISOString().slice(0, 7);

// How far back anything on this page is allowed to reach. A hard limit rather
// than a per chart window, applied once where the data is read, so no chart
// can quietly reach further: several of the findings here turned on exactly
// that, where a longer reach pulled in an era that behaved differently and the
// extra months did the work.
//
// The window opens at the first month the QB Expenses tab carries, which is
// 2024-01 on the current push. That is not a preference but a floor: before it
// a cohort has revenue and no acquisition cost to set against it. The customer
// file runs back to 2018-12 and is clean well before 2024 (its live counts
// match the summary exactly in every month checked), so the day the ledger
// reaches further back, the window follows it without a change here.
//
// Both ends are read from the push, never from the reader's clock. The start
// used to be today less 32 months, so it slid forward a month on the first of
// every month with nothing pushed, and on 1 October it dropped 2024-01 and
// turned the full 2024-02 intake into a censored boundary. The 32 months
// survive only as a ceiling: the window never runs more than 32 months back
// from the last complete month, so a ledger extended back to 2020 does not
// silently put six years on every chart.
const MONTHS_OF_HISTORY = 32;

// The event types that mean a customer was in the base that month. 'churn' is
// the month they left and 'inactive' is a row carried for a customer who was
// not there at all, so neither counts. Anything else is presence, whether or
// not money moved.
export const LIVE_EVENTS = new Set([
  'new', 'reactivation', 'flat', 'expansion', 'contraction',
]);

// Every event type this page knows how to read. LIVE_EVENTS decides presence;
// these two are understood and deliberately absent from the base.
//
// The set matters because it is closed. Anything outside it is treated as not
// present, silently, and that is how a push that introduced `inactive` on
// 21,018 rows rendered as 541 logos and $308k of MRR with every chart drawn
// and no error. Nothing on the page said a word. See checkVocabulary.
export const KNOWN_EVENTS = new Set([...LIVE_EVENTS, 'churn', 'inactive']);

export function num(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;

  let text = String(value).trim();
  if (text === '' || text === '-' || text === '--' || /^n\/?a$/i.test(text)) return null;

  let negative = false;
  if (text.startsWith('(') && text.endsWith(')')) {
    negative = true;
    text = text.slice(1, -1);
  }

  const percent = text.endsWith('%');
  if (percent) text = text.slice(0, -1);

  text = text.replace(/[$,\s ]/g, '');
  if (text.startsWith('-')) {
    negative = true;
    text = text.slice(1);
  }
  if (text === '' || text === '.') return null;

  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;

  const signed = negative ? -parsed : parsed;
  return percent ? signed / 100 : signed;
}

// Annual billings are spread by the pipeline as of v116.
//
// This file used to do it: `is_annual` and `annual_line_gross` were on the row
// and `eop_mrr` carried the whole year in one month, so dividing by twelve here
// was right. From v116 the pipeline spreads it upstream and, importantly, ADDS
// the monthly share to whatever else that customer pays rather than replacing
// it. Norm Garner reads 332.92 in the month the annual lands: 250 of ordinary
// MRR plus 82.92 of spread annual.
//
// Doing it here as well would set the row to 82.92 and destroy the 250. The
// correction became the error the moment upstream started doing it properly,
// which is the argument for removing a workaround rather than leaving it to
// rot quietly.

// Does the push use words this page understands, and did all of it arrive?
//
// Two questions, because they fail differently. An unrecognised event type is
// silently dropped from every count, so the page under-reports and looks fine.
// A row count that disagrees with the header means part of the file did not
// parse, which is the same silence from the other direction.
//
// The pipeline now states its own vocabulary in `event_type_counts`, so this
// compares what arrived against what the push says it sent rather than against
// a list held here. A type both sides agree on but this page has never heard
// of is still flagged, because agreement between them says nothing about
// whether the charts know what to do with it.
function checkVocabulary(doc, customers) {
  const seen = new Map();
  for (const row of doc.rows) {
    const type = row.event_type || '(blank)';
    seen.set(type, (seen.get(type) || 0) + 1);
  }

  const unknown = [...seen.entries()]
    .filter(([type]) => !KNOWN_EVENTS.has(type))
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count);

  // The header is optional and has come and gone between pushes, so its
  // absence is worth noting but is not itself a fault.
  const declared = doc.event_type_counts || null;
  const disagreements = [];
  if (declared) {
    for (const type of new Set([...Object.keys(declared), ...seen.keys()])) {
      const said = declared[type] || 0;
      const got = seen.get(type) || 0;
      if (said !== got) disagreements.push({ type, said, got });
    }
  }

  const statedRows = doc.row_count;
  const rowCountOff = Number.isFinite(statedRows) && statedRows !== doc.rows.length
    ? { said: statedRows, got: doc.rows.length }
    : null;

  return {
    counts: Object.fromEntries(seen),
    unknown,
    unknownRows: unknown.reduce((s, u) => s + u.count, 0),
    declared,
    disagreements,
    rowCountOff,
    windowed: customers.length,
    ok: !unknown.length && !disagreements.length && !rowCountOff,
  };
}

// A month as the page compares it. Anything else, 2025-1 or 1/1/2025, is what
// Sheets hands back for an unprotected month and would sort into the wrong
// place, so it is kept out of the window rather than compared.
const isMonth = value => /^\d{4}-\d{2}$/.test(String(value || ''));

export function monthAdd(month, offset) {
  const [year, m] = month.split('-').map(Number);
  const total = year * 12 + (m - 1) + offset;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export function monthDiff(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return (ty * 12 + tm) - (fy * 12 + fm);
}

// The deployed copy of each JSON file is sealed: gzipped, base64-encoded and
// written back under the same name behind this marker, by scripts/seal_data.py
// at deploy time. A text fetch of the site then gets a marker and a wall of
// base64 rather than the numbers, which is the point; a browser decodes it
// here. The repository's own data/ and the local preview are never sealed and
// pass straight through, so the same code reads both.
const SEALED = 'CHIIRP-SEALED-1\n';

async function unseal(text) {
  const packed = text.slice(SEALED.length).replace(/\s+/g, '');
  const bytes = Uint8Array.from(atob(packed), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

async function readFile(name) {
  const response = await fetch(`${DATA_DIR}/${name}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);

  // The push may or may not compress the large tab, and the deploy may or may
  // not have sealed the file, so handle all three.
  let doc;
  if (name.endsWith('.gz')) {
    const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
    doc = JSON.parse(await new Response(stream).text());
  } else {
    const text = await response.text();
    doc = text.startsWith(SEALED) ? await unseal(text) : JSON.parse(text);
  }
  return widen(doc, name);
}

// The push can send rows either way.
//
// Until v102 every row was an object with its column names repeated on it.
// That is 40 keys spelled out 49,115 times in one file, so the pipeline now
// has the option of sending bare arrays with `columns` carrying the names in
// order and `row_format: "arrays"` saying so. Both forms arrive in the wild,
// including mid-session, so this reads the declaration rather than sniffing
// the first row: a tab that legitimately has no rows would sniff as neither.
//
// Everything downstream reads `r.column_name`, so arrays are widened back
// into objects here and nothing else in the file needs to know. That costs
// the memory the compact form just saved, which is the right trade while the
// alternative is rewriting every consumer.
function widen(doc, name) {
  if (!doc || doc.row_format !== 'arrays') return doc;
  // index.json carries the declaration for the whole push and has no rows of
  // its own. It is fetched directly rather than through here, but the guard
  // costs nothing and stops this throwing if that ever changes.
  if (!('rows' in doc)) return doc;

  if (!Array.isArray(doc.columns) || !doc.columns.length) {
    throw new Error(`${name}: row_format is "arrays" but columns is missing`);
  }
  // hs-v67 stamps its version onto the last column's name
  // ("opened_in_a_bulk_day [hs-v67]"). The stamp belongs to the push, not the
  // column, so it is dropped and the column read by its own name.
  const columns = doc.columns.map(c => String(c).replace(/\s*\[[a-z]+-v\d+\]\s*$/i, ''));

  const rows = (doc.rows || []).map((row, index) => {
    if (!Array.isArray(row)) return row;
    // A short row is padded and a long one is a real disagreement about the
    // shape, which is worth stopping for rather than silently truncating.
    if (row.length > columns.length) {
      throw new Error(
        `${name}: row ${index} has ${row.length} values against ${columns.length} columns`);
    }
    const out = {};
    for (let i = 0; i < columns.length; i += 1) out[columns[i]] = row[i];
    return out;
  });

  return { ...doc, rows };
}

// Tabs the charts actually read. Anything else in the index is left alone:
// new tabs have arrived unannounced more than once, and fetching every file
// meant one bad or renamed file took the whole page down rather than one chart.
const REQUIRED_TABS = ['Waterfall Summary', 'CAC Monthly', 'QB Expenses', 'Customer Waterfall'];
// The file each tab is pushed to, for reading a tab the latest index left out.
const TAB_FILES = {
  'Waterfall Summary': 'waterfall_summary.json', 'CAC Monthly': 'cac_monthly.json',
  'QB Expenses': 'qb_expenses.json', 'Customer Waterfall': 'customer_waterfall.json',
  'QB Accounts': 'qb_accounts.json', 'Subscription Lifetimes': 'subscription_lifetimes.json',
  'New Customer Cohorts': 'signup_pricing.json', 'Serve Monthly': 'serve_monthly.json',
  'Event Costs': 'event_costs.json', 'Cash Detail': 'cash_detail.json',
  'Lead Counts': 'lead_counts.json', 'Marketing Monthly': 'marketing_monthly.json',
  'Webinars': 'webinars.json', 'Event Leads': 'event_leads.json', 'Setters': 'setters.json',
};
const OPTIONAL_TABS = ['QB Accounts', 'Subscription Lifetimes', 'New Customer Cohorts',
  'Serve Monthly', 'Event Costs', 'Cash Detail', 'Lead Counts', 'Marketing Monthly', 'Webinars', 'Event Leads', 'Setters'];

// The pipeline calls any lead source with a year prefix an event. A few that
// carry a year are not events by their own name: "2025 - Smart AC Webinar" is
// a webinar and "2026 - Tommy Mello Podcast" a podcast. They are read as what
// their names say, so a webinar is not costed against the event calendar and
// a podcast, which is bought and judged separately from events, gets a channel
// of its own. The pipeline's own value is kept as leadMediumRaw.
//
// HubSpot can store a value that differs from the label people pick. The
// option labelled "2025 - Blue Sky Mastermind (Tradesformation)" is stored as
// "Blue Sky Mastermind (Tradesformation) (contact)", with no year, so the
// pipeline reads it as the partner. It is the 2025 event, and is read as one.
const LEAD_SOURCE_EVENT_VALUES = new Set(['Blue Sky Mastermind (Tradesformation) (contact)']);

// Two names HubSpot holds for one event. The 2026 Wealthy Plumber event and
// Home Service Hoorah 2026 are the same event (Josh, 9 Oct 2026), so the
// first is read as the second wherever a source is read, and its cost row is
// dropped as a duplicate.
const SOURCE_MERGE = { '2026 - Wealthy Plumber': '2026 - Home Service Hoorah',
  // A misspelt option holding one contact.
  '2026 - HSF Freedom': '2026 - Home Service Freedom' };
// The v186 tab carries CertainPath's October event twice: "CertainPath Partner
// Jam 2026" with the HubSpot tag and "CertainPath Connect 2026" without one.
// They are one event (Hilton Cancun, 14 to 16 Oct 2026); the tagged row is
// kept and carries the cost (3 Nov 2026).
const EVENT_ROWS_MERGED = new Set(['Wealthy Plumber 2026', 'CertainPath Connect 2026']);
// Two labels HubSpot files under partners that are not partners (Josh, 29 Dec
// 2026). "Tommy Mello" is his podcast and videos: on recorded calls these
// customers name his content, none a referral. "The Vault" is our own webinar
// series, on HubSpot's webinar list; "Vault" and "Tool Vault" are its tags.
const PODCAST_LABELS = new Set(['Tommy Mello']);
const WEBINAR_LABELS = new Set(['Vault', 'The Vault', 'Tool Vault']);
const mergeSource = v => { const t = String(v || '').trim(); return SOURCE_MERGE[t] || t || null; };
function leadMediumOf(source, medium) {
  const name = String(source || '').trim();
  const raw = String(medium || '').trim() || null;
  if (!name) return raw;
  if (LEAD_SOURCE_EVENT_VALUES.has(name)) return 'event';
  if (/podcast/i.test(name) || PODCAST_LABELS.has(name)) return 'podcast';
  if (/webinar/i.test(name) || WEBINAR_LABELS.has(name)) return 'webinar';
  return raw;
}

export async function load() {
  const index = await fetch(`${DATA_DIR}/index.json`, { cache: 'no-store' })
    .then(async r => {
      if (!r.ok) throw new Error(`index.json: HTTP ${r.status}`);
      const text = await r.text();
      return text.startsWith(SEALED) ? unseal(text) : JSON.parse(text);
    });
  const byTab = {};
  const missing = [];

  const wanted = index.files.filter(
    e => REQUIRED_TABS.includes(e.tab) || OPTIONAL_TABS.includes(e.tab));

  await Promise.all(wanted.map(async entry => {
    try {
      byTab[entry.tab] = await readFile(entry.file);
    } catch (err) {
      if (REQUIRED_TABS.includes(entry.tab)) throw err;
      missing.push(entry.tab);
    }
  }));

  // A push that leaves a tab out of its index does not delete the tab's file
  // from the repository. The 5 Oct 2026 push listed nine tabs and dropped the
  // Customer Waterfall, which every customer chart needs; rather than show no
  // site, the last file pushed is read and named as stale (staleTabs).
  const staleTabs = [];
  await Promise.all(Object.entries(TAB_FILES)
    .filter(([tab]) => !byTab[tab] && !index.files.some(e => e.tab === tab))
    .map(async ([tab, file]) => {
      try {
        byTab[tab] = await readFile(file);
        staleTabs.push({ tab, pushedAt: byTab[tab].pushed_at || null,
          pipelineVersion: byTab[tab].pipeline_version || null });
      } catch (err) { /* not in the repository either */ }
    }));

  for (const tab of REQUIRED_TABS) {
    if (!byTab[tab]) throw new Error(`${tab} is missing from the push`);
  }

  // Event Leads carries only the contacts that still hold an event's tag, and
  // HubSpot keeps one tag: a later form, import, workflow or rep overwrites
  // it, and the contact drops out of the event that produced it (EGIA 2026
  // lost Aether and Richards, both won, to LAB forms). The contacts whose tag
  // was set by a form, a booking or a rep and later overwritten are read from
  // the tag's history into event_retargeted.json (Josh, 14 Dec 2026) and
  // added back as Event Leads rows, judged by the same rules as every other
  // row. A row the push already carries for that company and day is not added
  // twice.
  try {
    const later = await readFile('event_retargeted.json');
    const tab = byTab['Event Leads'];
    if (tab && later && Array.isArray(later.rows)) {
      const key = r => `${mergeSource(r.source)}|${String(r.company_id ?? '').trim()}|${String(r.created || '').slice(0, 10)}`;
      const have = new Set(tab.rows.map(key));
      byTab['Event Leads'] = { ...tab, rows: [...tab.rows, ...later.rows.filter(r => !have.has(key(r)))] };
    }
  } catch (err) { /* not on the site: Event Leads stands as pushed */ }

  // One gate for every tab: after the window opens, and no later than the last
  // month both sides hold in full.
  //
  // The clock alone is not enough. Stripe closes a month the day it ends;
  // QuickBooks closes it two to four weeks later. A push taken in between
  // carries a whole month of revenue against a few days of cost, and every
  // chart that sets one against the other reads that month as nearly free to
  // run: the 1 October push put a month of revenue against $114,865 of a
  // usual $1.5M of ledger. So the last month is also capped at the last month
  // whose ledger is at least half the median of the six before it, which a
  // closed month always clears and an open one does not.
  const ledgerTotals = new Map();
  for (const r of byTab['QB Expenses'].rows) {
    const value = num(r.amount);
    if (!r.month || value === null) continue;
    ledgerTotals.set(r.month, (ledgerTotals.get(r.month) || 0) + value);
  }
  const ledgerMonths = [...ledgerTotals.keys()].filter(m => m < CURRENT_MONTH).sort();
  let ledgerThrough = null;
  ledgerMonths.forEach((m, i) => {
    const prior = ledgerMonths.slice(Math.max(0, i - 6), i).map(k => ledgerTotals.get(k))
      .sort((a, b) => a - b);
    const mid = prior.length >> 1;
    const median = !prior.length ? null
      : prior.length % 2 ? prior[mid] : (prior[mid - 1] + prior[mid]) / 2;
    if (median === null || ledgerTotals.get(m) >= median * 0.5) ledgerThrough = m;
  });

  // An ended month QuickBooks has not closed yet is estimated rather than
  // left out, so the page runs to the last month Stripe has (decided 9 Oct
  // 2026: September closes on the 15th). Each account is the larger of what
  // is already posted and its median over the three months before; the cost
  // tab built from the ledger (Serve Monthly) takes the same medians. Revenue
  // stays Stripe's actual. The month is named as estimated wherever it shows,
  // and the estimate stops the moment the real close arrives, because that
  // month then passes the test above on its own.
  let estimatedMonth = null;
  const summaryHas = new Set(byTab['Waterfall Summary'].rows.map(r => r.month));
  const nextMonth = ledgerThrough ? monthAdd(ledgerThrough, 1) : null;
  if (nextMonth && nextMonth < CURRENT_MONTH && summaryHas.has(nextMonth)) {
    estimatedMonth = nextMonth;
    const prior = [3, 2, 1].map(k => monthAdd(nextMonth, -k));
    const median3 = vals => { const v = [...vals].sort((x, y) => x - y); return v.length ? v[1] ?? v[0] : 0; };
    const qb = byTab['QB Expenses'];
    const byAccount = new Map();
    for (const r of qb.rows) {
      if (r.month !== nextMonth && !prior.includes(r.month)) continue;
      const key = `${r.account}|${r.section}|${r.bucket}`;
      if (!byAccount.has(key)) byAccount.set(key, { template: r, posted: 0, by: new Map() });
      const a = byAccount.get(key);
      const v = num(r.amount) || 0;
      if (r.month === nextMonth) a.posted += v;
      else a.by.set(r.month, (a.by.get(r.month) || 0) + v);
      if (r.month >= a.template.month) a.template = r;
    }
    const estimatedRows = [];
    for (const a of byAccount.values()) {
      const typical = median3(prior.map(m => a.by.get(m) || 0));
      const amount = Math.abs(a.posted) >= Math.abs(typical) ? a.posted : typical;
      if (!amount) continue;
      estimatedRows.push({ ...a.template, month: nextMonth, amount, estimated: true });
    }
    qb.rows = [...qb.rows.filter(r => r.month !== nextMonth), ...estimatedRows];
    ledgerTotals.set(nextMonth, estimatedRows.reduce((t, r) => t + r.amount, 0));
    ledgerThrough = nextMonth;

    const serveTab = byTab['Serve Monthly'];
    const row = serveTab && serveTab.rows.find(r => r.month === nextMonth);
    const priorRows = serveTab ? prior.map(m => serveTab.rows.find(r => r.month === m)).filter(Boolean) : [];
    if (row && priorRows.length === 3) {
      const derived = new Set(['month', 'active_logos', 'mrr', 'arpa', 'cogs_per_logo', 'opex_per_logo', 'total_cost',
        'total_per_logo', 'gross_contribution_per_logo', 'gross_margin', 'net_contribution_per_logo', 'net_margin']);
      for (const k of Object.keys(row)) {
        if (derived.has(k)) continue;
        const vals = priorRows.map(r => num(r[k])).filter(v => v !== null);
        if (vals.length === 3) row[k] = median3(vals);
      }
      const n = num(row.active_logos);
      const arpa = num(row.arpa);
      const cogs = num(row.cogs_total) || 0;
      const opex = num(row.opex_total) || 0;
      row.total_cost = cogs + opex;
      if (n) {
        row.cogs_per_logo = cogs / n;
        row.opex_per_logo = opex / n;
        row.total_per_logo = row.total_cost / n;
        if (arpa !== null) {
          row.gross_contribution_per_logo = arpa - row.cogs_per_logo;
          row.net_contribution_per_logo = arpa - row.total_per_logo;
          row.gross_margin = arpa ? row.gross_contribution_per_logo / arpa : null;
          row.net_margin = arpa ? row.net_contribution_per_logo / arpa : null;
        }
      }
      row.estimated = true;
    }
  }
  // The last complete month is the earlier of the ledger's last full month and
  // the last month the Waterfall Summary carries, and the window runs back from
  // it to the first month of the ledger, at most MONTHS_OF_HISTORY months.
  const summaryMonths = byTab['Waterfall Summary'].rows.map(r => r.month)
    .filter(m => isMonth(m) && m < CURRENT_MONTH).sort();
  const lastComplete = [ledgerThrough ?? ledgerMonths[ledgerMonths.length - 1],
    summaryMonths[summaryMonths.length - 1]].filter(Boolean).sort()[0] || null;
  const ledgerStarts = [...ledgerTotals.keys()].filter(isMonth).sort()[0] || null;
  const ceiling = lastComplete ? monthAdd(lastComplete, -(MONTHS_OF_HISTORY - 1)) : null;
  const historyStarts = [ledgerStarts, ceiling].filter(Boolean).sort().pop() || null;
  const inWindow = month => isMonth(month) && month < CURRENT_MONTH
    && (historyStarts === null || month >= historyStarts)
    && (lastComplete === null || month <= lastComplete);
  const complete = rows => rows.filter(r => inWindow(r.month));

  // What it costs to keep a logo, as opposed to winning one. The revenue side
  // of this tab is not populated, so arpa and every contribution column in it
  // are null; the costs are real and are what the build uses. Contribution is
  // computed here from the base's own MRR instead, which is the same
  // arithmetic the tab intends.
  const serveRows = byTab['Serve Monthly'] ? complete(byTab['Serve Monthly'].rows) : [];
  const serve = serveRows.map(r => ({
    month: r.month,
    activeLogos: num(r.active_logos),
    cogsTotal: num(r.cogs_total),
    cogsPerLogo: num(r.cogs_per_logo),
    // The pipeline states a gross margin of its own. It is (mrr - cogs) / mrr,
    // which ignores usage and one-time revenue entirely, so it is not the same
    // quantity as the platform margin solved below and the two should not be
    // swapped for one another. It is read so the page can check its own
    // arithmetic against the pipeline's and say so when they part company.
    grossMargin: num(r.gross_margin),
    netMargin: num(r.net_margin),
    fromSplit: num(r.from_split),
    opexTotal: num(r.opex_total),
    opexPerLogo: num(r.opex_per_logo),
    totalCost: num(r.total_cost),
    totalPerLogo: num(r.total_per_logo),
    teams: Object.entries(r)
      .filter(([key]) => /^\d{4}-\d{2} /.test(key))
      .map(([key, value]) => ({
        code: key.slice(0, 7),
        label: key.slice(8),
        amount: num(String(value).replace(/[$,]/g, '')),
      })),
  })).filter(r => r.cogsPerLogo !== null && r.activeLogos);

  const waterfall = complete(byTab['Waterfall Summary'].rows).map(r => ({
    month: r.month,
    bopMrr: num(r.bop_mrr),
    eopMrr: num(r.eop_mrr),
    newMrr: num(r.new_mrr),
    churnMrr: num(r.churn_mrr),
    activeLogos: num(r.active_logos),
    newLogos: num(r.new_logos),
    reactivatedLogos: num(r.reactivated_logos),
    churnedLogos: num(r.churned_logos),
    netLogoChange: num(r.net_logo_change),
  }));

  // The pipeline applies the settled splits itself: Customer Success at 0% of
  // acquisition cost, Partnerships at 100%, Technical Account Manager to cost
  // of sales. cac_total_actual already reflects that, so the site reads it
  // rather than re-deriving a total from the expense lines.
  //
  // Only the cost is taken from here. The logo counts on this tab are a second
  // definition of the same thing and are deliberately not read: there is one
  // count now, derived from when a customer actually started.
  const expenses = byTab['QB Expenses'].rows
    .filter(r => inWindow(r.month))
    .map(r => ({
      account: r.account,
      section: r.section,
      month: r.month,
      amount: num(r.amount),
      bucket: r.bucket,
      estimated: Boolean(r.estimated),
    }));

  // Acquisition cost is built from the expense lines rather than read from
  // CAC Monthly. See isAcquisition for why. The pipeline's own figure is kept
  // alongside as `reported` so the two can be compared on the page.
  const acquisitionByMonth = new Map();
  for (const row of expenses) {
    if (!isAcquisition(row)) continue;
    acquisitionByMonth.set(row.month, (acquisitionByMonth.get(row.month) || 0) + (row.amount || 0));
  }

  const cacMonthly = complete(byTab['CAC Monthly'].rows).map(r => ({
    month: r.month,
    cacTotalActual: acquisitionByMonth.has(r.month)
      ? acquisitionByMonth.get(r.month)
      : num(r.cac_total_actual),
    reported: num(r.cac_total_actual),
    derived: acquisitionByMonth.has(r.month),
    logosBasis: r.logos_basis || null,
  }));

  // Real Stripe subscription start dates. A customer with a record here has a
  // knowable cohort even when the revenue pivots start after they did.
  const lifetimes = new Map();
  const lifetimeRecords = [];
  const lifetimeTab = byTab['Subscription Lifetimes'];
  if (lifetimeTab) {
    const find = pattern => lifetimeTab.columns.find(c => pattern.test(c || ''));
    const idKey = find(/stripe customer id/i);
    const startKey = find(/start date/i);
    const endKey = find(/end date/i);
    const statusKey = find(/status/i);
    const nameKey = find(/^account$/i);

    if (idKey && startKey) {
      for (const row of lifetimeTab.rows) {
        const id = row[idKey];
        if (!id) continue;
        const startFull = String(row[startKey] || '').slice(0, 10);
        const endFull = endKey ? String(row[endKey] || '').slice(0, 10) : '';
        const start = startFull.slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(start) && inWindow(start)) lifetimes.set(id, start);
        lifetimeRecords.push({
          id,
          start: startFull,
          end: endFull,
          status: statusKey ? row[statusKey] : null,
          account: nameKey ? row[nameKey] : null,
        });
      }
    }
  }

  // The month still open (Josh, 21 Oct 2026, v182 carries it with
  // month_complete): what each customer has paid in it so far. Kept out of
  // every figure; read only so a won deal billed this month can say so.
  const monthToDate = { month: CURRENT_MONTH, byName: new Map() };
  for (const r of byTab['Customer Waterfall'].rows) {
    if (r.month !== CURRENT_MONTH || !r.company_name) continue;
    const cash = num(r.net_cash) || 0;
    const mrr = num(r.eop_mrr) || 0;
    if (cash > 0 || mrr > 0) monthToDate.byName.set(companyKey(r.company_name), { id: r.customer_id, cash, mrr });
  }

  const customers = byTab['Customer Waterfall'].rows
    .filter(r => inWindow(r.month))
    .map(r => ({
      id: r.customer_id,
      name: r.company_name || null,
      // v170: the customer in its own Stripe account; only the pipeline knows
      // which of the two environments a customer is in.
      stripeLink: /^https:\/\/dashboard\.stripe\.com\//.test(String(r.stripe_link || '')) ? String(r.stripe_link) : null,
      source: r.source || null,
      canonicalId: r.canonical_id || null,
      month: r.month,
      eventType: r.event_type || '',
      active: LIVE_EVENTS.has(r.event_type),
      eopMrr: num(r.eop_mrr),
      // A coupon: Stripe's invoice discounts in the month. A month whose
      // discount took the whole charge, with no MRR and no cash, is a free
      // month: the customer is live and paused, not leaving and not paying.
      discount: num(r.invoice_discounts) || 0,
      freeMonth: (num(r.invoice_discounts) || 0) > 0 && !((num(r.net_cash) || 0) > 0) && !((num(r.eop_mrr) || 0) > 0),
      // The subscription booked when a customer joins, and the cash that
      // actually arrived. new_mrr is the only price measure that exists for
      // every month in the window; starting_mrr is richer but only populated
      // from 2026-01, which is too short to show the shape.
      newMrr: num(r.new_mrr),
      startingMrr: num(r.starting_mrr),
      startType: r.start_type || '',
      netCash: num(r.net_cash),
      usage: num(r.usage_revenue) || 0,
      oneTime: num(r.onetime_revenue) || 0,
      passThrough: num(r.passthrough_revenue) || 0,
      recognisedElsewhere: num(r.recognised_elsewhere_revenue) || 0,
      // Kept because the flag is still worth reading — an annual customer is a
      // different kind of customer — but the spreading is the pipeline's job
      // now and must not be repeated here.
      isAnnual: String(r.is_annual || '').toLowerCase() === 'true'
        || num(r.is_annual) === 1,
      annualGross: num(r.annual_line_gross) || 0,
      // Billed and not collected. A customer being invoiced and not paying is
      // still a customer, which is why they stay in the base, but the share of
      // them is a leading indicator rather than a footnote. See pastDueNow.
      subscriptionStatus: r.subscription_status || '',
      unpaidDue: num(r.unpaid_due) || 0,
      unpaidInvoices: num(r.unpaid_invoice_count) || 0,
      // v133: the deal amount when won, and whether any tagged deal was won.
      // Without a win, signed_mrr is an open or lost amount, so it is kept
      // only where lead_won says yes.
      leadWon: /^y/i.test(String(r.lead_won || '')),
      signedMrr: /^y/i.test(String(r.lead_won || '')) ? num(r.signed_mrr) : null,
      // Where HubSpot says the customer came from, matched to Stripe by the
      // pipeline (v120). Blank means nobody tagged them, about four in ten
      // live customers, which is not the same as organic. leadMedium is event, webinar,
      // digital or partner or referral; an event value carries a year prefix.
      leadSource: mergeSource(r.lead_source),
      leadMedium: leadMediumOf(mergeSource(r.lead_source), r.lead_medium),
      leadMediumRaw: String(r.lead_medium || '').trim() || null,
      // v138: the first value the HubSpot lead source property ever held, and
      // when. lead_source itself is the pipeline's resolved source (v156).
      leadSourceFirst: mergeSource(r.lead_source_first),
      leadSourceFirstAt: /^\d{4}-\d{2}-\d{2}/.test(String(r.lead_source_first_at || '')) ? String(r.lead_source_first_at).slice(0, 10) : null,
      // The lead source on the deal that won this customer (Oct 2026). Blank
      // where no won deal is linked, about seven in eight customers.
      wonDealSource: mergeSource(r.won_deal_source) || mergeSource(HUBSPOT_WON_DEAL_LINKS[r.customer_id] || null),
      // The pipeline's grade of an event tag (v147, rules v148): direct is the
      // won deal naming the event, with the record made on or after it or
      // within 45 days before; indirect is the tag naming it while the won
      // deal names something else or the record is older; tag only is no won
      // deal. Blank for anything that is not an event, or an event with no
      // date to test against. Lag is months from the event to first payment.
      eventCredit: (v => (['direct', 'indirect', 'tag only'].includes(v) ? v : null))(String(r.event_credit || '').trim().toLowerCase()),
      eventLag: String(r.event_lag_months ?? '').trim() === '' ? null : num(r.event_lag_months),
      // When the HubSpot record carrying the source was created, and when the
      // source field was first given a value (v128). Blank stays null.
      leadDate: /^\d{4}-\d{2}-\d{2}/.test(String(r.lead_date || '')) ? String(r.lead_date).slice(0, 10) : null,
      leadSetAt: /^\d{4}-\d{2}-\d{2}/.test(String(r.lead_set_at || '')) ? String(r.lead_set_at).slice(0, 10) : null,
      // Set by the pipeline (v129) where this customer's source had 50 or more
      // contacts created on one day: "992 on 2025-11-11". A flag on the
      // source, not on the customer; whether this customer was in that batch
      // is their own record date against the batch date.
      // Every "N on date" pair is read: a source can have had more than one.
      leadBulk: (() => {
        const bursts = [...String(r.lead_bulk || '').matchAll(/(\d[\d,]*)\s+on\s+(\d{4}-\d{2}-\d{2})/g)]
          .map(m => ({ count: Number(m[1].replace(/,/g, '')), date: m[2] }));
        return bursts.length ? bursts : null;
      })(),
    }));


  // What a customer was sold, as opposed to what they have paid since. The
  // three columns this was meant to denormalise into the waterfall arrive
  // empty, so it is joined on customer_id instead.
  const signups = [];
  const signupTab = byTab['New Customer Cohorts'];
  if (signupTab) {
    const monthOf = value => {
      const text = String(value || '').trim();
      const slashed = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (slashed) return `${slashed[3]}-${String(slashed[1]).padStart(2, '0')}`;
      return /^\d{4}-\d{2}/.test(text) ? text.slice(0, 7) : null;
    };
    for (const row of signupTab.rows) {
      const month = monthOf(row.cohort_month);
      if (!month || !row.customer_id || !inWindow(month)) continue;
      signups.push({
        id: row.customer_id,
        name: row.customer_name || null,
        month,
        startingMrr: num(row.starting_mrr) || 0,
        platformMrr: num(row.platform_mrr) || 0,
        upgradeMrr: num(row.upgrade_mrr) || 0,
        firstPayment: num(row.first_payment) || 0,
        nonMrr: num(row.non_mrr_amount) || 0,
        setupFee: num(row.setup_fee) || 0,
        startType: String(row.start_type || '').trim().toLowerCase() || null,
        status: row.subscription_status || null,
        state: row.current_state || null,
        canceledAt: row.canceled_at || null,
      });
    }
  }

  // Every dollar a customer paid, decomposed. The waterfall carries net_cash
  // and the revenue classes beside it but never states the relationship; this
  // tab does, and the identity it publishes is the only independent statement
  // of revenue the page can check itself against.
  const cashDetail = byTab['Cash Detail']
    ? complete(byTab['Cash Detail'].rows).map(r => ({
        id: r.customer_id,
        month: r.month,
        recurring: num(r.recurring) || 0,
        usage: num(r.usage) || 0,
        oneTime: num(r.onetime) || 0,
        passThrough: num(r.passthrough) || 0,
        unclassified: num(r.unclassified) || 0,
        tax: num(r.tax_collected) || 0,
        credits: num(r.credits) || 0,
        refunded: num(r.refunded) || 0,
        residual: num(r.residual) || 0,
        netCash: num(r.net_cash) || 0,
      }))
    : [];

  // What each event cost, one row per event in the month it happened. Not
  // windowed: an event's cost belongs to it whenever the customers it brought
  // were billed. Sponsor is the 6100-07 fee, travel the 6100-41 to 45 lines.
  // A row with no usable month is kept with month null, so its cost still
  // counts and the tab can say it is undated, rather than dropping it.
  const eventCosts = byTab['Event Costs']
    ? byTab['Event Costs'].rows
        .filter(r => r.event)
        .map(r => ({
          event: String(r.event).trim(),
          // v184: the HubSpot sub_lead_source this cost belongs to, written out
          // by the pipeline from the live list. Cost rows join to leads on it;
          // a blank tag is an event with no lead tag (no lead count possible),
          // and a push without the column falls back to the name.
          tag: r.tag === undefined ? undefined : mergeSource(r.tag),
          month: /^\d{4}-\d{2}$/.test(String(r.month || '')) ? r.month : null,
          sponsor: num(r.sponsor),
          travel: num(r.travel),
          costSource: String(r.cost_source || '').trim() || null,
          // v133: a cost the pipeline knows is not final. 'settling' is under 45
          // days since the event, 'pending' has no cost found yet, 'not yet'
          // is an event still ahead. Worked out by the pipeline from the date.
          // v152: 'absent' is a fee that was expected and not found, which is
          // unknown rather than free.
          costState: /not yet/i.test(String(r.cost_source || '')) ? 'not yet'
            : /absent/i.test(String(r.cost_source || '')) ? 'absent'
            : /pending/i.test(String(r.cost_source || '')) ? 'pending'
            : /settling/i.test(String(r.cost_source || '')) ? 'settling' : null,
          note: String(r.note || '').trim() || null,
          // v188: the Event Purpose tab, carried as a column ('lead gen' or
          // 'strategic'). Undefined on a push without the column, null where
          // the event has no label yet.
          purpose: r.purpose === undefined ? undefined
            : (/lead/i.test(String(r.purpose)) ? 'lead gen' : /strateg/i.test(String(r.purpose)) ? 'strategic'
              : byEventName(EVENT_PURPOSE_TAB, String(r.event).trim(), r.month) || null),
        }))
    : [];

  // HubSpot contacts per lead source (hs-v23): total, earned (a booth scan,
  // meeting, form, rep or chat) against list (a file loaded), and for an event
  // with a date, before and after it. Counts arrive as text; blank stays null.
  const count = v => (String(v ?? '').trim() === '' || String(v).trim() === '..' ? null : num(v));
  const leadCounts = byTab['Lead Counts']
    ? byTab['Lead Counts'].rows.filter(r => r.source).map(r => ({
        source: String(r.source).trim(),
        medium: String(r.medium || '').trim() || null,
        eventDate: /^\d{4}-\d{2}-\d{2}/.test(String(r['event date'] || '')) ? String(r['event date']).slice(0, 10) : null,
        total: count(r.total), earned: count(r.earned), list: count(r.list),
        booth: count(r['booth scan']), meeting: count(r['booked a meeting']), form: count(r['form fill']),
        rep: count(r['rep added']), chat: count(r.chat), swept: count(r['swept in']),
        before: count(r['before the event']), after: count(r['after the event']),
        confirmed: count(r.confirmed), contradicted: count(r.contradicted),
        withCompany: count(r['with a company']), withStripe: count(r['with a stripe id']),
        customerAfter: count(r.customer_after_event),
        // v139: earned and created on or after the event (dated events only),
        // and the Stripe customers carrying the tag.
        earnedAfter: count(r.earned_after_event),
        // v185: earned contacts HubSpot already held that the event brought
        // back. Shown beside earnedAfter, never added to it (pipeline, 3 Nov
        // 2026): they are not new leads.
        reEngaged: count(r.re_engaged),
        customersTotal: count(r.customers_total),
        // v148: contacts counted from a HubSpot first-touch campaign where
        // nobody typed a lead source.
        fromCampaign: count(r.from_campaign_not_a_tag),
        readAs: String(r['read this as'] || '').trim() || null,
      }))
    : [];
  // A row under a merged name is added into its target's row, keeping the
  // target's date and medium.
  for (const [from, to] of Object.entries(SOURCE_MERGE)) {
    const src = leadCounts.find(x => x.source === from);
    if (!src) continue;
    const dst = leadCounts.find(x => x.source === to);
    if (!dst) { src.source = to; continue; }
    for (const k of Object.keys(src)) {
      if (typeof src[k] === 'number' && k !== 'eventDate') dst[k] = (dst[k] || 0) + src[k];
    }
    dst.readAs = [dst.readAs, `includes ${from}, the same event`].filter(Boolean).join('; ');
    leadCounts.splice(leadCounts.indexOf(src), 1);
  }

  // Leads and deals by month and marketing category, built from HubSpot by
  // the pipeline (gh-v7). Replaces MARKETING_SNAPSHOT when present.
  const monthOfText = v => (/^\d{4}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 7) : null);
  const marketingMonthly = byTab['Marketing Monthly']
    ? byTab['Marketing Monthly'].rows.filter(r => monthOfText(r.month) && r.category).map(r => ({
        month: monthOfText(r.month),
        category: String(r.category).trim(),
        leads: count(r.leads), dealsOpened: count(r.deals_opened), dealsWon: count(r.deals_won),
        wonMrr: num(r.won_mrr), openedInBulk: count(r.opened_in_a_bulk_day),
      }))
    : null;
  // One row per webinar: registered, attended, no-shows, and leads earned after.
  const webinars = byTab['Webinars']
    ? byTab['Webinars'].rows.filter(r => r.webinar).map(r => ({
        webinar: String(r.webinar).trim(),
        type: String(r.type || '').trim() || null,
        date: /^\d{4}-\d{2}-\d{2}/.test(String(r.date || '')) ? String(r.date).slice(0, 10) : null,
        registered: count(r.registered), attended: count(r.attended), noShows: count(r.no_shows),
        earnedAfter: count(r.earned_after),
        matchedTag: String(r.matched_tag || '').trim() || null,
      }))
    : null;

  // One row per contact tagged to an event (pull hs-v82). A blank is never a
  // zero: a blank booked_by is a lead nobody recorded booking, a blank
  // demoed_by with no deal is no deal, a blank event date is an undated
  // event. Each is kept as null and named on the page.
  const yesNo = v => { const t = String(v ?? '').trim().toLowerCase(); return t === 'yes' || t === 'true' ? true : t === 'no' || t === 'false' ? false : null; };
  const isoDay = v => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : null);
  // HubSpot users the pull cannot name, because they have left: mapped to the
  // person, so their deals and sets are one line with the rest of their work.
  const person = v => {
    const t = String(v ?? '').trim();
    if (!t) return null;
    const id = (t.match(/^(?:user\s+)?(\d{6,})\b/i) || [])[1];
    return id && HUBSPOT_USER_NAMES[id] ? HUBSPOT_USER_NAMES[id] : t;
  };
  const eventLeadRows = byTab['Event Leads']
    ? byTab['Event Leads'].rows.filter(r => r.source).map(r => ({
        source: mergeSource(r.source),
        eventDate: isoDay(r.event_date),
        contactId: String(r.contact_id ?? r.hubspot_id ?? '').trim() || null,
        dealId: String(r.deal_id ?? '').trim() || null,
        stripeId: (String(r.stripe_customer_id ?? r.stripe_id ?? '').match(/cus_[A-Za-z0-9]+/) || [])[0] || null,
        stripeUrl: /^https:\/\/dashboard\.stripe\.com\//.test(String(r.stripe_url ?? '')) ? String(r.stripe_url) : null,
        company: String(r.company ?? '').trim() || null,
        // hs-v87: the company's HubSpot record, how the contact converted
        // (HubSpot's own type, not a match on words), where HubSpot says the
        // record first came from (set once, never by a rep), and how many deals
        // the company already had when the lead arrived.
        companyId: String(r.company_id ?? '').trim() || null,
        companyLink: /^https:\/\/app[\w-]*\.hubspot\.com\//.test(String(r.company_link || '')) ? String(r.company_link) : null,
        contactLink: /^https:\/\/app[\w-]*\.hubspot\.com\//.test(String(r.contact_link || '')) ? String(r.contact_link) : null,
        conversionType: String(r.conversion_type ?? '').trim() || null,
        originalSource: String(r.original_source ?? '').trim() || null,
        dealsBefore: num(r.deals_before),
        created: isoDay(r.created),
        afterEvent: yesNo(r.after_the_event),
        // hs-v84: how the contact arrived (list, form fill, booked a meeting,
        // rep added, chat, booth scan, swept in) and the conversion that
        // brought them, such as an event's meetings link. A meeting booked
        // through the event's own link counts as arriving at it.
        arrivedAs: String(r.arrived_as ?? '').trim() || null,
        conversion: String(r.conversion ?? '').trim() || null,
        bookedBy: person(r.booked_by),
        demoedBy: person(r.demoed_by),
        dealCreated: isoDay(r.deal_created),
        won: yesNo(r.won),
        wonMrr: num(r.won_mrr),
        // Who set the lead: the setter HubSpot records, or, where that is
        // blank, the rep the event form names ("Form: BDR - Spark - 2026 (Ky
        // Decker)") when a meeting followed (a deal opened). Blank where
        // nothing names anyone (Josh, 13 Oct 2026).
        setterFromForm: setterNamedIn(r.conversion),
        // The source the lead's won deal names, where HubSpot was checked
        // live and Stripe cannot say (no payment yet).
        wonDealSource: mergeSource(HUBSPOT_WON_DEAL_BY_COMPANY[String(r.company_id ?? '').trim()] || null),
        readAs: String(r['read this as'] ?? '').trim() || null,
        // Only on rows from event_retargeted.json: the source that overwrote
        // the event's tag, when, and how.
        retargetedTo: String(r.retargeted_to ?? '').trim() || null,
        retargetedOn: isoDay(r.retargeted_on),
        retargetedBy: String(r.retargeted_by ?? '').trim() || null,
        retargetNote: String(r.note ?? '').trim() || null,
      }))
    : null;
  // The same leads totalled per setter per event by the pipeline; kept to
  // check against the rows, which are the source of truth.
  const setterRows = byTab['Setters']
    ? byTab['Setters'].rows.filter(r => r.setter || r.source).map(r => ({
        setter: person(r.setter), source: mergeSource(r.source),
        leads: count(r.leads ?? r.set), sits: count(r.sits), wins: count(r.wins), wonMrr: num(r.won_mrr),
        taggedBefore: count(r.tagged_before_the_event),
        readAs: String(r['read this as'] ?? '').trim() || null,
      }))
    : null;

  const vocabulary = checkVocabulary(byTab['Customer Waterfall'], customers);
  const newestPush = Object.values(byTab).map(d => d && d.pushed_at).filter(Boolean).sort().pop() || null;

  return {
    // A push writes the tabs first and the index last, so one that stops
    // part way (7 Oct 2026, v147) leaves newer tabs under an older index. The
    // date shown is the newest tab's, and the gap is said.
    pushedAt: newestPush || index.pushed_at || null,
    // gh-v11: the HubSpot pull's own version, so a stale pull shows.
    pullVersion: index.pull_version || null,
    // An ended month QuickBooks has not closed, carried on estimated costs.
    estimatedMonth,
    pushGaps: {
      missingRequired: Array.isArray(index.missing_required) ? index.missing_required : [],
      failed: Array.isArray(index.failed) ? index.failed.map(f => (typeof f === 'string' ? f : f && (f.tab || f.name) ? `${f.tab || f.name}${f.reason ? ` (${f.reason})` : ''}` : JSON.stringify(f))) : [],
    },
    unfinishedPush: newestPush && index.pushed_at && newestPush > index.pushed_at
      ? { indexPushedAt: index.pushed_at, indexVersion: index.pipeline_version || null } : null,
    ledgerThrough,
    hasLeadSource: (byTab['Customer Waterfall'].columns || []).includes('lead_source'),
    pipelineVersion: byTab['Customer Waterfall'].pipeline_version || null,
    historyStarts,
    waterfall,
    cacMonthly,
    expenses,
    customers,
    cashDetail,
    eventCosts,
    leadCounts,
    marketingMonthly,
    marketingMonthlyPushedAt: byTab['Marketing Monthly'] ? byTab['Marketing Monthly'].pushed_at || null : null,
    webinars,
    eventLeadRows,
    setterRows,
    lifetimes,
    lifetimeRecords,
    monthToDate,
    signups,
    serve,
    vocabulary,
    missingTabs: missing,
    staleTabs,
    lastMonth: waterfall.length ? waterfall[waterfall.length - 1].month : null,
  };
}



// Cohorts, derived from the per-customer waterfall.
//
// A customer's cohort is the first month they carried revenue, not the first
// month they appear. A signed customer can sit at zero for months, and
// counting them from signature would credit the wrong month with the
// acquisition and stretch every retention curve.
export function buildCohorts(data) {
  // Gross profit is measured against the month a customer was actually served
  // in, not against a flat assumption. See platformMargins.
  const platform = platformMargins(data);
  const marginsAt = month => (platform.measured
    ? { ...CLASS_MARGINS, platform: platform.byMonth.get(month) ?? platform.mean }
    : CLASS_MARGINS);
  const firstRevenueMonth = new Map();
  const activeByCustomer = new Map();
  const revenueByCustomer = new Map();
  const rowByCustomerMonth = new Map();

  for (const row of data.customers) {
    if (!row.active) continue;

    const seen = firstRevenueMonth.get(row.id);
    if (seen === undefined || row.month < seen) firstRevenueMonth.set(row.id, row.month);

    if (!activeByCustomer.has(row.id)) {
      activeByCustomer.set(row.id, new Set());
      revenueByCustomer.set(row.id, new Map());
    }
    activeByCustomer.get(row.id).add(row.month);
    revenueByCustomer.get(row.id).set(row.month, row.eopMrr);
    rowByCustomerMonth.set(row.id + '|' + row.month, row);
  }

  // Left censoring.
  //
  // A customer whose first observed month is the first month of the data
  // window did not necessarily start then. They existed before it and the
  // window simply cannot see when, so dating them to the boundary invents a
  // cohort and inflates it. They are excluded rather than guessed at.
  //
  // The exception is a real Stripe start date. Where subscription_lifetimes
  // carries one, the cohort is known whatever the revenue window does.
  //
  // The boundary is read from the data rather than hardcoded, so this keeps
  // working when the pivots are extended backwards.
  // The boundary is the first month that carries any revenue at all, not the
  // first row in the file. A month of zero-revenue rows in front of the window
  // would otherwise move the boundary off the month that actually censors.
  const windowStart = data.customers
    .filter(r => r.active)
    .reduce((earliest, r) => (earliest === null || r.month < earliest ? r.month : earliest), null);
  //
  // The push now classifies these by hand. A customer marked 'shifted forward'
  // in start_type is one the workbook has already identified as starting
  // before the window, which beats inferring it from where their first row
  // happens to fall: the inference catches everyone sitting on the boundary,
  // including customers who genuinely started there.
  const shiftedForward = new Set(
    data.customers.filter(r => /shifted forward/i.test(r.startType || '')).map(r => r.id));

  const censored = [];
  for (const [id, month] of [...firstRevenueMonth]) {
    const known = data.lifetimes?.has(id);
    const stated = shiftedForward.has(id);
    if ((month === windowStart || stated) && !known) {
      firstRevenueMonth.delete(id);
      censored.push(id);
    }
  }

  const members = new Map();
  for (const [id, month] of firstRevenueMonth) {
    const known = data.lifetimes?.get(id);
    // A lifetime record only overrides when it is inside the window; a start
    // date before the window has no revenue to attach to it here.
    const cohortMonth = (known && known >= windowStart && known <= month) ? known : month;
    if (!members.has(cohortMonth)) members.set(cohortMonth, []);
    members.get(cohortMonth).push(id);
  }

  const lastMonth = data.lastMonth;
  const cohorts = [...members.keys()].sort().map(month => {
    const ids = members.get(month);
    const maxOffset = monthDiff(month, lastMonth);

    const logos = [];
    const revenue = [];
    const profit = [];

    // Everything a customer pays that is not subscription, kept one stream per
    // array rather than folded into revenue[]. Every existing chart on this
    // page is built on subscription alone, and silently widening that would
    // move twenty of them at once; keeping the streams apart also lets chart 33
    // switch them on and off individually. Together they are about a tenth more
    // than subscription over the last twelve months.
    const usageRevenue = [];
    const oneTimeRevenue = [];
    const passThroughRevenue = [];

    // Until mid-2025 a joining charge was booked into eop_mrr in a customer's
    // first month and came off again the next, so month 0 carries roughly
    // double what the cohort actually pays per month. Every 2024 cohort runs
    // between 1.9x and 2.9x its own month 1; by 2026 the ratio is 1.0.
    //
    // It is real money and is not thrown away, but leaving it inside MRR makes
    // a recurring measure carry a one-off and makes the eras incomparable:
    // a 2024 cohort recovers more than half its acquisition cost in month 0
    // purely because it charged a fee that 2026 does not. It is separated here
    // and offered as a revenue switch, which is where a one-off belongs.
    const joiningFee = [];

    // Survival, which is not the same as presence.
    //
    // logos[] counts who is present at each age, so a customer who leaves and
    // returns is counted again and the curve can rise. A retention curve that
    // goes up is not a retention curve: it read 100.2% at month 2 for the 2025
    // cohorts and ran 89% then 95% then 87% for 2026. Survival counts a
    // customer only while they have been present every month since their
    // first, so once they are gone they stay gone and the line can only fall.
    //
    // Both are kept. Presence is the right measure for revenue, because a
    // returning customer really is paying again. Survival is the right measure
    // for retention, because the question is how much of an intake is left.
    // What each member was worth at the start, taken from their second month
    // rather than their first. Until mid-2025 the first month carried a joining
    // charge as MRR that came off again the next month, so month one overstates
    // a customer by roughly the size of that fee.
    const startingMrr = new Map();
    for (const id of ids) {
      const second = rowByCustomerMonth.get(id + '|' + monthAdd(month, 1));
      const first = rowByCustomerMonth.get(id + '|' + month);
      startingMrr.set(id, second ? (second.eopMrr || 0) : (first ? (first.eopMrr || 0) : 0));
    }

    const runLength = new Map();
    for (const id of ids) {
      const months = activeByCustomer.get(id);
      let k = 0;
      while (k <= maxOffset && months.has(monthAdd(month, k))) k += 1;
      runLength.set(id, k);
    }
    const survivors = [];

    // Revenue from the survivors alone, as against revenue from whoever is
    // present. A retention chart has to hold one population: the logo line
    // counts customers who have been there since month one, so the money line
    // beside it has to count the money those same customers pay. Presence
    // lets in members the cohort did not start with, through a Stripe start
    // date that predates their first billed month or a return after an
    // absence, and a "revenue kept" line that can be lifted by customers who
    // were not in the base is not measuring what it says.
    const survivorRevenue = [];

    // Revenue churn, which is not the same question as revenue kept.
    //
    // survivorRevenue moves for two reasons at once: customers leaving, and
    // the ones who stay paying more or less. That nets expansion against
    // churn, which is why it can sit above its own starting point and does
    // not line up with the logo curve beside it.
    //
    // This weights each customer by what they were worth at the start and
    // then only asks whether they are still here. It is logo churn with the
    // customers weighted by size, so a cohort that keeps its small accounts
    // and loses its large ones shows the damage that counting heads hides.
    // Monotonic by construction, and directly comparable to the logo line.
    //
    // On its own it turned out to be nearly the logo curve redrawn: across
    // the three eras it sits within four points of it at every age, because
    // departures are not strongly sized. Kept because it isolates that one
    // effect, but it is not the chart to read revenue churn off.
    const retainedStartingRevenue = [];

    // Gross revenue retention, which is the standard measure and the one that
    // actually moves away from the count.
    //
    // Each customer is capped at what they were paying at the start, so
    // expansion cannot lift the line above 100% and a cohort cannot grow its
    // way out of having lost money. What is left falls for both of the ways
    // revenue actually goes away: customers leaving, and customers staying on
    // less than they arrived on. The second is the larger effect here and the
    // one the logo curve cannot see at all, not least because a customer
    // booked down to zero MRR is still counted as present.
    //
    // It is not strictly monotonic, and should not be forced to be. A
    // customer who downgrades and later returns to their original rate adds
    // their money back, and flattening that with a running minimum would hide
    // a real recovery.
    const cappedRetainedRevenue = [];
    for (let offset = 0; offset <= maxOffset; offset += 1) {
      const at = monthAdd(month, offset);
      let live = 0;
      let mrr = 0;
      let gp = 0;
      let usage = 0;
      let oneTime = 0;
      let passThrough = 0;
      for (const id of ids) {
        if (activeByCustomer.get(id).has(at)) {
          live += 1;
          const row = rowByCustomerMonth.get(id + '|' + at);
          mrr += row ? (row.eopMrr || 0) : 0;
          gp += row ? grossProfit(row, marginsAt(at)) : 0;
          usage += row ? (row.usage || 0) : 0;
          oneTime += row ? (row.oneTime || 0) : 0;
          passThrough += row ? (row.passThrough || 0) : 0;
        }
      }
      logos.push(live);
      revenue.push(mrr);
      profit.push(gp);
      usageRevenue.push(usage);
      oneTimeRevenue.push(oneTime);
      passThroughRevenue.push(passThrough);
      let intact = 0;
      let intactMrr = 0;
      let intactStartingMrr = 0;
      let intactCappedMrr = 0;
      for (const id of ids) {
        if (runLength.get(id) <= offset) continue;
        intact += 1;
        const row = rowByCustomerMonth.get(id + '|' + at);
        intactMrr += row ? (row.eopMrr || 0) : 0;
        const started = startingMrr.get(id) || 0;
        intactStartingMrr += started;
        intactCappedMrr += Math.min(row ? (row.eopMrr || 0) : 0, started);
      }
      survivors.push(intact);
      survivorRevenue.push(intactMrr);
      retainedStartingRevenue.push(intactStartingMrr);
      cappedRetainedRevenue.push(intactCappedMrr);
    }

    // The fee is whatever month 0 carries above the per-logo rate the cohort
    // settles at in month 1. Measured against the cohort's own next month
    // rather than a fixed figure, because the charge changed size over the
    // period and then stopped. Never negative: a cohort whose month 0 is
    // already at or below its month 1 simply has no fee to separate.
    for (let k = 0; k <= maxOffset; k += 1) joiningFee.push(0);
    if (maxOffset >= 1 && logos[0] > 0 && logos[1] > 0) {
      const settled = revenue[1] / logos[1];
      const excess = revenue[0] - settled * logos[0];
      if (excess > 0) joiningFee[0] = excess;
    }

    // What the cohort pays on a recurring basis, with the one-off taken out.
    const recurringRevenue = revenue.map((v, k) => v - (joiningFee[k] || 0));

    return { month, size: logos[0] || ids.length, ids, logos, survivors, revenue,
             survivorRevenue, retainedStartingRevenue, cappedRetainedRevenue,
             profit, usageRevenue, oneTimeRevenue, passThroughRevenue,
             joiningFee, recurringRevenue, maxOffset };
  });

  const built = cohorts.filter(c => c.size > 0);
  built.censoredCount = censored.length;
  built.windowStart = windowStart;
  return built;
}

// Unit economics per cohort, at the chosen split and margin.
//
// LTV here is gross profit actually realised to date, not a projection. That
// understates young cohorts, which is why the age of a cohort has to stay
// visible wherever this is drawn.
// The month a cohort covered its cost, using observed data only.
//
// Both the cohort table and the break-even projection need this, and when
// each had its own copy they disagreed on 2025-09 by a month, because one
// tested cumulative over cost against one and the other tested cumulative
// against cost. Floating point makes those different questions at the
// boundary. One implementation, one answer.
export function observedPayback(cohort, cost, margin) {
  if (!cost) return null;
  let cumulative = 0;
  for (let k = 0; k <= cohort.maxOffset; k += 1) {
    const gp = cohort.profit ? cohort.profit[k] : cohort.revenue[k] * margin;
    cumulative += gp / cohort.size;
    if (cumulative >= cost) return k + 1;
  }
  return null;
}

export function cohortEconomics(data, cohorts, { margin }) {
  // The pipeline's own total, already carrying the settled splits.
  const cac = new Map(data.cacMonthly.map(r => [r.month, r.cacTotalActual]));
  // One denominator, used on both halves of the ratio. The cohort is what this
  // build can see starting in a month, and the same count divides the cost and
  // the gross profit, so multiplying the two returns the spend rather than a
  // number nobody spent. Earlier versions divided cost by one count and profit
  // by another, which is how three different answers to what a logo costs
  // ended up on one page.

  return cohorts.map(cohort => {
    const spend = cac.get(cohort.month);

    // A cohort month with no recorded spend has no cost per logo, and forcing
    // one would invent a number.
    const costPerLogo = (spend === undefined || !cohort.size) ? null : spend / cohort.size;

    let running = 0;
    // Per class where the push carries the classes, flat margin otherwise.
    const monthly = cohort.profit && cohort.profit.length ? cohort.profit : null;
    const cumulativeGpPerLogo = cohort.revenue.map((mrr, i) => {
      const gp = monthly ? monthly[i] : mrr * margin;
      running += gp / cohort.size;
      return running;
    });

    const recovery = costPerLogo === null
      ? []
      : cumulativeGpPerLogo.map(gp => gp / costPerLogo);

    const payback = observedPayback(cohort, costPerLogo, margin);

    return {
      month: cohort.month,
      size: cohort.size,
      maxOffset: cohort.maxOffset,
      costPerLogo,
      cohortLogos: cohort.size,
      cumulativeGpPerLogo,
      recovery,
      payback,
      ltvCac: costPerLogo === null
        ? null
        : cumulativeGpPerLogo[cumulativeGpPerLogo.length - 1] / costPerLogo,
    };
  });
}



// The one rule for what counts as acquisition spend.
//
// Everything that divides by a cost per logo goes through this, and so does
// the cost table, so the categories on that table always sum to the number
// every other chart divides by. They did not before: the table read the
// expense lines while the ratios read cac_total_actual from CAC Monthly, and
// the two ran $114,624 apart over twelve months, almost all of it in two
// months where Customer Success appears to have been counted as acquisition
// despite being settled at 0%.
//
// The expense lines win because they are the ones that can be checked. Each
// category on the table is an account you can point at, and they add up.
// cac_total_actual is still read and carried as `reported`, so the gap stays
// visible rather than being quietly resolved.
export function isAcquisition(expense) {
  if (expense.bucket === 'CAC') return true;
  // Partnerships is the one split line that reaches acquisition, at 100%.
  // Customer Success is settled at 0% and Technical Account Manager sits in
  // cost of sales, so neither does.
  return expense.bucket === 'SPLIT' && /Partnerships/i.test(expense.account || '');
}

// Two operational changes the business made going into 2026 leave the same
// fingerprint in this file, and it is the fingerprint that separates the logo
// curve from the revenue curve.
//
// The first is requiring a customer to serve out their next billing period
// before a cancellation takes effect. That customer has decided to leave, but
// they sit in the count for another period with their revenue already stopped.
// It shows up as a rising share of present, previously paying customers whose
// MRR drops to zero while they stay on the books.
//
// The second is offering coupons more freely. These are not discounts off the
// rate: the median rate a customer starts on has risen, not fallen. They are
// free periods, so they show up as new customers whose second month books no
// MRR at all.
//
// Both keep a customer in the head count and take their revenue out of it,
// which is exactly the gap between charts 8 and 9. Computed rather than
// asserted, so the callout moves if the behaviour does.
export function policySignals(data, { split = '2026-01', from = '2025-01' } = {}) {
  const byCustomer = new Map();
  for (const row of data.customers) {
    if (!byCustomer.has(row.id)) byCustomer.set(row.id, []);
    byCustomer.get(row.id).push(row);
  }

  let beforeLive = 0, beforeZero = 0, afterLive = 0, afterZero = 0;
  const startRates = { before: [], after: [] };
  let beforeNew = 0, beforeFree = 0, afterNew = 0, afterFree = 0;

  for (const [, rows] of byCustomer) {
    rows.sort((a, b) => (a.month < b.month ? -1 : 1));

    // Paying last month, still present this month, now at nothing.
    for (let i = 1; i < rows.length; i += 1) {
      const previous = rows[i - 1];
      const current = rows[i];
      if (current.month < from) continue;
      if (!previous.active || !current.active || !(previous.eopMrr > 0)) continue;
      const stopped = !(current.eopMrr > 0);
      if (current.month < split) { beforeLive += 1; if (stopped) beforeZero += 1; }
      else { afterLive += 1; if (stopped) afterZero += 1; }
    }

    // A new customer's second month, which is where a free period shows.
    const first = rows.find(r => r.eventType === 'new');
    if (!first || first.month < from) continue;
    const second = rows[rows.indexOf(first) + 1];
    if (!second || !second.active) continue;
    const rate = second.eopMrr || 0;
    const side = first.month < split ? 'before' : 'after';
    if (rate > 0) startRates[side].push(rate);
    if (side === 'before') { beforeNew += 1; if (!(rate > 0)) beforeFree += 1; }
    else { afterNew += 1; if (!(rate > 0)) afterFree += 1; }
  }

  const median = values => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  return {
    split,
    stopPaying: {
      before: beforeLive ? beforeZero / beforeLive : null,
      after: afterLive ? afterZero / afterLive : null,
      beforeMonths: beforeLive,
      afterMonths: afterLive,
    },
    freeStart: {
      before: beforeNew ? beforeFree / beforeNew : null,
      after: afterNew ? afterFree / afterNew : null,
      beforeCustomers: beforeNew,
      afterCustomers: afterNew,
    },
    medianStart: { before: median(startRates.before), after: median(startRates.after) },
  };
}

// Departures counted from the file rather than taken from the summary.
//
// churned_logos books a departure when the pipeline sees the transition. A
// customer whose subscription simply drops out of the Stripe export never
// produces one: they are present one month, absent the next, and no churn is
// recorded. Until the September 2026 push that was a third of departures, and
// they were real departures rather than test accounts. On the current push the
// two counts agree in every month (chart 5 checks this on every load),
// but the difference decides whether the base is growing or shrinking, so both
// are carried and the charts say which they are using.
export function departures(data) {
  const live = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!live.has(row.month)) live.set(row.month, new Set());
    live.get(row.month).add(row.id);
  }
  const months = [...live.keys()].sort();
  return months.map((month, i) => {
    if (!i) return { month, left: null, entered: null, base: live.get(month).size, rate: null };
    const prev = live.get(months[i - 1]);
    const now = live.get(month);
    let left = 0;
    for (const id of prev) if (!now.has(id)) left += 1;
    let entered = 0;
    for (const id of now) if (!prev.has(id)) entered += 1;
    return { month, left, entered, base: prev.size, rate: prev.size ? left / prev.size : null };
  });
}





// What the projected part of a cohort bar rests on.
//
// The hatched section of chart 1 is a model, and a reader is entitled to know
// which one and whether it can be trusted. This assembles the answer from the
// same donor set the projection uses, so the page states its own basis rather
// than describing it from memory.
//
// The projection is a revenue path, but it is mostly a churn path: after the
// first month, revenue per surviving customer is roughly flat, so almost all
// of the monthly decay is customers leaving rather than the ones who stay
// paying less. The first step is the exception and is not churn at all, it is
// the first month's charge dropping out.
//
// The check that matters is the last one. The donors skew old by construction,
// since a cohort needs months behind it to contribute a path, and at a twelve
// month threshold that excluded every 2026 cohort outright and built the path
// projecting them entirely out of the two years that retained better. Six
// months lets the newest cohorts into the steps they have. The deep steps
// still come from older cohorts and always will, which is why the comparison
// below is run and reported rather than assumed.
export function projectionBasis(cohorts) {
  const { donors, path, terminal } = donorTrajectory(cohorts);
  const donorSet = new Set(donors.map(c => c.month));
  const rest = cohorts.filter(c => !donorSet.has(c.month) && c.maxOffset >= 5);

  // Pooled monthly survival over months 2 to 6, the range both groups reach.
  const survivalStep = group => {
    let kept = 0, from = 0;
    for (const c of group) {
      for (let k = 1; k <= 5 && k < c.survivors.length; k += 1) {
        if (c.survivors[k - 1] > 0) { kept += c.survivors[k]; from += c.survivors[k - 1]; }
      }
    }
    return from ? kept / from : null;
  };
  const toSix = group => {
    let a = 0, b = 0;
    for (const c of group) if (c.maxOffset >= 5) { a += c.survivors[5]; b += c.survivors[0]; }
    return b ? a / b : null;
  };

  // How much of the steady-state monthly decay is customers leaving, as
  // against survivors paying less. Month 1 is excluded because its step is
  // the first month's charge coming off, not churn.
  const steady = [...path.entries()].filter(([k]) => k >= 2 && k <= 12);
  const revenueStep = steady.length
    ? steady.reduce((s, [, v]) => s + v, 0) / steady.length : null;
  const donorSurvival = survivalStep(donors);

  return {
    donors: donors.length,
    minMonths: 6,
    terminal,
    revenueStep,
    donorSurvival,
    // Roughly what fraction of the monthly revenue decay is churn rather than
    // shrinking spend per survivor.
    churnShareOfDecay: (revenueStep !== null && donorSurvival !== null && revenueStep < 1)
      ? Math.min(1, (1 - donorSurvival) / (1 - revenueStep)) : null,
    recentSurvival: survivalStep(rest),
    donorToSix: toSix(donors),
    recentToSix: toSix(rest),
    recentCohorts: rest.length,
    firstDonor: donors.length ? donors[0].month : null,
    lastDonor: donors.length ? donors[donors.length - 1].month : null,
  };
}

// LTV:CAC with every cohort measured at the same age.
//
// The plain version of this chart is age-biased by construction: an old
// cohort has had two years to return its cost and a young one two months, so
// the bars slope even if nothing changed. Cutting every cohort at the same
// age removes that, and what is left is a like-for-like comparison. The price
// is that only cohorts old enough to reach the age appear at all.
export function ltvAtAge(data, cohorts, { age = 6, margin = LEGACY_PLATFORM_MARGIN } = {}) {
  const cac = new Map(data.cacMonthly.map(r => [r.month, r.cacTotalActual]));
  const offset = age - 1;
  const { path, terminal } = donorTrajectory(cohorts);

  return cohorts.map(cohort => {
    const spend = cac.get(cohort.month);
    const costPerLogo = (spend === undefined || !cohort.size) ? null : spend / cohort.size;

    // No recorded spend means no denominator, and inventing one would invent
    // the whole ratio. These stay absent whatever the age.
    if (costPerLogo === null) {
      return {
        month: cohort.month, size: cohort.size, costPerLogo: null,
        ratio: null, observed: null, projected: null, gpPerLogo: null,
        monthsObserved: cohort.maxOffset + 1, complete: false, survival: null,
      };
    }

    const monthly = cohort.profit && cohort.profit.length ? cohort.profit : null;
    const effective = realisedMargin(cohort, margin);

    // Two accumulators rather than one. A cohort younger than the chosen age
    // used to be dropped, which quietly removed every recent cohort from the
    // chart exactly when the reader moved the slider far enough to ask an
    // interesting question. It carries what it has actually returned plus
    // what the donor trajectory says it will return by that age, and the two
    // are kept apart so the column can show which is which.
    let observedGp = 0;
    let projectedGp = 0;
    let carried = null;
    for (let k = 0; k <= offset; k += 1) {
      if (k <= cohort.maxOffset) {
        observedGp += monthly ? monthly[k] : cohort.revenue[k] * margin;
      } else {
        const step = path.has(k) ? path.get(k) : terminal;
        carried = (carried === null ? projectedRevenue(cohort)[cohort.maxOffset] : carried) * step;
        projectedGp += carried * effective;
      }
    }

    const complete = cohort.maxOffset >= offset;
    const lastSeen = Math.min(offset, cohort.maxOffset);
    return {
      month: cohort.month,
      size: cohort.size,
      costPerLogo,
      gpPerLogo: (observedGp + projectedGp) / cohort.size,
      observed: (observedGp / cohort.size) / costPerLogo,
      projected: (projectedGp / cohort.size) / costPerLogo,
      ratio: ((observedGp + projectedGp) / cohort.size) / costPerLogo,
      monthsObserved: cohort.maxOffset + 1,
      complete,
      // Survival is only ever read from an observed month. Projecting a
      // logo count would put a made-up number in the tooltip beside two
      // real ones.
      survival: cohort.survivors[0] ? cohort.survivors[lastSeen] / cohort.survivors[0] : null,
      // The offset, which charts 4, 6 and 8 label month N. Chart 1's age 6 is
      // offsets 0 to 5, so its last observed survival is at month 5.
      survivalAt: lastSeen,
    };
  });
}

// Price at signup across the whole window, and what each price bought.
//
// signupEconomics() reads the New Customer Cohorts tab, which only covers
// 2026-01 onward. Over seven months price looks like it rose 44%. Over
// twenty-four it is a V: the average new subscription was $1,325 in
// 2024-09, fell to $741 by 2025-11 and has climbed back to about $1,300.
// The recent rise is a recovery to where the business already was, not a
// new high, and no chart drawn on seven months can show that.
//
// The price here is new_mrr, the subscription booked when a customer joins,
// which is the only price measure that exists for all twenty-four months.
// It is lower than starting_mrr because it excludes fees and waived amounts,
// so read the shape rather than the level.
export function signupPriceHistory(data) {
  // Two prices, because new_mrr is not one series.
  //
  // Until mid-2025 the first month's charge was booked as MRR and taken off
  // again the next month as a contraction: a customer booked at $1,488 pays
  // $488 from month two, and the $1,000 appears as contraction. The setup_fee
  // column is zero for those, so the fee was never recorded as a fee. From
  // about 2025-10 the practice stops and new_mrr equals what the customer
  // goes on paying.
  //
  // Booked price therefore falls by half across the window without any price
  // changing, and a chart of it shows a collapse and a recovery that did not
  // happen. What a customer actually pays is their MRR in the following
  // month, which is comparable the whole way along. Both are returned so the
  // gap can be shown rather than asserted.
  const byMonth = new Map();
  const seen = new Map();
  for (const row of data.customers) {
    if (!seen.has(row.id)) seen.set(row.id, new Map());
    seen.get(row.id).set(row.month, row.eopMrr || 0);
  }

  for (const row of data.customers) {
    if (row.eventType !== 'new') continue;
    const price = row.newMrr;
    if (!price || price <= 0) continue;
    if (!byMonth.has(row.month)) byMonth.set(row.month, []);
    byMonth.get(row.month).push({
      booked: price,
      recurring: seen.get(row.id)?.get(monthAdd(row.month, 1)) ?? null,
    });
  }

  const mid = xs => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  const mean = xs => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);

  return [...byMonth.keys()].sort().map(month => {
    const rows = byMonth.get(month);
    const booked = rows.map(r => r.booked);
    // Only customers still paying the month after can show a recurring price;
    // one who left immediately has none to show rather than a zero.
    const kept = rows.filter(r => r.recurring !== null && r.recurring > 0);
    return {
      month,
      count: rows.length,
      mean: mean(booked),
      median: mid(booked),
      booked: booked.reduce((s, v) => s + v, 0),
      recurringMean: mean(kept.map(r => r.recurring)),
      recurringN: kept.length,
      // Above zero while the first month carried a charge that did not recur.
      firstMonthPremium: kept.length ? mean(kept.map(r => r.booked - r.recurring)) : null,
    };
  });
}

// What a price band actually returns.
//
// The question a dual axis cannot answer: is there a price that maximises
// revenue? A crossing point on that chart is an artefact of two scales and
// means nothing, but the underlying question is real and this is where it
// can be asked. Each band is followed the same number of months, so the
// comparison is age-matched.
//
// Banded on what a customer pays from their second month, not on the booked
// new_mrr. Until mid-2025 the booked figure carried the joining charge (see
// signupPriceHistory), so it put fee-era customers two bands above what they
// went on paying: 63% of starts changed band and the top two bands were mostly
// 2024. A customer with no paid second month (gone, or a free
// month) is banded on the booked price, which is the only one they have.
//
// Survival is presence at the last month of the window, start + horizon - 1,
// which is month horizon - 1 in chart 8's terms where the signup month is 0.
export const FEE_ERA_ENDS = '2025-07';
export function priceBands(data, { horizon = 6, edges = [0, 500, 750, 1000, 1500, Infinity] } = {}) {
  const live = new Map();
  const cash = new Map();
  const mrr = new Map();
  for (const row of data.customers) {
    if (row.active) {
      if (!live.has(row.month)) live.set(row.month, new Set());
      live.get(row.month).add(row.id);
    }
    if (!cash.has(row.id)) cash.set(row.id, new Map());
    cash.get(row.id).set(row.month, row.netCash || 0);
    if (row.active) {
      if (!mrr.has(row.id)) mrr.set(row.id, new Map());
      mrr.get(row.id).set(row.month, row.eopMrr || 0);
    }
  }
  const last = data.lastMonth;

  const starts = [];
  for (const row of data.customers) {
    if (row.eventType !== 'new' || !row.newMrr || row.newMrr <= 0) continue;
    if (monthAdd(row.month, horizon - 1) > last) continue;
    const second = mrr.get(row.id)?.get(monthAdd(row.month, 1));
    const paid = second !== undefined && second > 0 ? second : null;
    starts.push({ id: row.id, month: row.month, booked: row.newMrr,
                  price: paid ?? row.newMrr, onBooked: paid === null,
                  feeEra: row.month < FEE_ERA_ENDS });
  }
  const bandOf = price => edges.findIndex((lo, i) => i < edges.length - 1 && price >= lo && price < edges[i + 1]);
  const bookedBandChanged = starts.filter(s => bandOf(s.price) !== bandOf(s.booked)).length;

  const bands = [];
  for (let i = 0; i < edges.length - 1; i += 1) {
    const lo = edges[i], hi = edges[i + 1];
    const group = starts.filter(s => s.price >= lo && s.price < hi);
    if (group.length < 10) continue;
    const target = s => monthAdd(s.month, horizon - 1);
    const alive = group.filter(s => live.get(target(s))?.has(s.id)).length;
    const total = group.reduce((sum, s) => {
      let paid = 0;
      for (let k = 0; k < horizon; k += 1) paid += cash.get(s.id)?.get(monthAdd(s.month, k)) || 0;
      return sum + paid;
    }, 0);
    const price = group.reduce((s, x) => s + x.price, 0) / group.length;
    bands.push({
      lo, hi, n: group.length,
      label: hi === Infinity ? `$${lo.toLocaleString()}+`
        : `$${lo.toLocaleString()}–${hi.toLocaleString()}`,
      survival: alive / group.length,
      price,
      cashPerCustomer: total / group.length,
      // Cash over the window per dollar of what the band pays a month. Flat
      // would mean price buys exactly proportional revenue; falling means
      // diminishing returns. The first month's cash still carries the old
      // joining charge, which is real money and is not taken out.
      perDollar: total / group.length / price,
      feeEraShare: group.filter(s => s.feeEra).length / group.length,
      onBooked: group.filter(s => s.onBooked).length,
      total,
    });
  }
  return { horizon, bands, n: starts.length, bookedBandChanged, feeEraEnds: FEE_ERA_ENDS };
}


// Pricing strategies compared, on the site's own data.
//
// The question is whether one fixed price would have beaten the gradual climb
// that was actually run, or a skim that starts high and comes down. It cannot
// be answered by fitting a demand curve, because price was never varied
// independently of time: the elasticity is -0.20 with a t of -1.1, and adding
// a trend flips it positive. So elasticity is swept rather than estimated, and
// what matters is whether the ranking holds across the sweep. It does.
//
// Two inputs come from the data rather than from assumption. Months paid rises
// with price, fitted across the observed bands, which is why a cheap customer
// is a short customer twice over. And cost per logo has no relationship to
// price, so a pricing choice is not allowed to move it.
export function pricingScenarios(data, { months = 23, horizon = 12, cac: cacOverride = null } = {}) {
  const live = new Map();
  const cash = new Map();
  const mrr = new Map();
  for (const row of data.customers) {
    if (row.active) {
      if (!live.has(row.month)) live.set(row.month, new Set());
      live.get(row.month).add(row.id);
    }
    if (!cash.has(row.id)) { cash.set(row.id, new Map()); mrr.set(row.id, new Map()); }
    cash.get(row.id).set(row.month, row.netCash || 0);
    mrr.get(row.id).set(row.month, row.eopMrr || 0);
  }
  const last = data.lastMonth;

  // Price is the second month's MRR, which is clean of the first-month charge.
  const starts = [];
  for (const row of data.customers) {
    if (row.eventType !== 'new') continue;
    const price = mrr.get(row.id)?.get(monthAdd(row.month, 1)) || 0;
    if (price > 0) starts.push({ id: row.id, month: row.month, price });
  }

  const matured = starts.filter(s => monthAdd(s.month, horizon - 1) <= last);
  const BANDS = [[0, 600], [600, 800], [800, 1100], [1100, 1500]];
  const bands = BANDS
    .map(([lo, hi]) => {
      const g = matured.filter(s => s.price >= lo && s.price < hi);
      if (g.length < 12) return null;
      const paid = g.reduce((sum, s) => {
        let k = 0;
        for (let i = 0; i < horizon; i += 1) {
          if (live.get(monthAdd(s.month, i))?.has(s.id)) k += 1;
        }
        return sum + k;
      }, 0) / g.length;
      return { lo, hi, price: g.reduce((s, x) => s + x.price, 0) / g.length,
               paid, n: g.length };
    }).filter(Boolean);

  // How far the months-paid fit is actually supported. Beyond the top of the
  // highest band that survived the twelve customer minimum, the line below is
  // an extrapolation and nothing in this file tests it. Plans that price above
  // this are flagged rather than silently scored, because the fit keeps
  // returning a number long after it has stopped having evidence behind it.
  const fitCeiling = bands.length ? bands[bands.length - 1].hi : null;
  const aboveCeiling = fitCeiling ? matured.filter(s => s.price >= fitCeiling) : [];
  const everAboveCeiling = fitCeiling ? starts.filter(s => s.price >= fitCeiling) : [];
  const topBand = bands.length ? bands[bands.length - 1] : null;

  // Straight line through the bands: months paid as a function of price.
  const mp = bands.reduce((s, b) => s + b.price, 0) / bands.length;
  const mm = bands.reduce((s, b) => s + b.paid, 0) / bands.length;
  const slope = bands.reduce((s, b) => s + (b.price - mp) * (b.paid - mm), 0)
    / bands.reduce((s, b) => s + (b.price - mp) ** 2, 0);
  const paidAt = p => Math.max(1, Math.min(horizon, mm + slope * (p - mp)));

  // The price at which the fit stops discriminating. Above it the line asks
  // for more months than the horizon has, so every plan is credited with a
  // customer who never leaves inside the window and the only thing left
  // pushing back on price is the elasticity. Any scenario priced above this
  // is being scored on an assumption rather than on the data, and the number
  // is carried out so the page can say where that starts.
  let capsAtPrice = null;
  for (let price = 100; price <= 10000; price += 10) {
    if (mm + slope * (price - mp) >= horizon) { capsAtPrice = price; break; }
  }

  // The base: the eleven months before any rise, and the window's cost per logo.
  // Volumes and cost per logo on the cohort count, the denominator charts 1,
  // 2, 7, 17 and 26 use, so this cannot price a logo differently from them.
  const started = logosStarted(data);
  const intake = data.waterfall.map(w => ({ month: w.month, newLogos: started.get(w.month) ?? null }));
  const early = intake.filter(w => w.month < '2025-08' && w.newLogos);
  const baseQ = early.reduce((s, w) => s + w.newLogos, 0) / (early.length || 1);
  const byMonth = new Map(data.cacMonthly.map(r => [r.month, r.cacTotalActual]));
  const cpl = intake
    .filter(w => w.newLogos && byMonth.has(w.month))
    .map(w => byMonth.get(w.month) / w.newLogos);
  // Two costs per logo, because which one you use is a real decision rather
  // than a detail. The mean across the whole window is the cheaper, historical
  // figure; the trailing twelve months is what a logo costs now and is the one
  // a forward looking recommendation should be judged against. The caller can
  // override either, which is what the chart's slider does.
  const cacWindow = cpl.reduce((s, v) => s + v, 0) / cpl.length;
  const recentCpl = cpl.slice(-12);
  const cacRecent = recentCpl.length
    ? recentCpl.reduce((s, v) => s + v, 0) / recentCpl.length : cacWindow;
  const cac = cacOverride !== null ? cacOverride : cacRecent;
  const basePrices = starts.filter(s => s.month < '2025-08').map(s => s.price);
  const baseP = basePrices.reduce((s, v) => s + v, 0) / basePrices.length;

  const plans = [
    { label: 'Fixed, never raised', at: () => baseP },
    { label: 'What happened, a gradual rise', at: t => baseP + (930 - baseP) * Math.min(1, t / 14) },
    { label: 'Fixed at $930 from month one', at: () => 930 },
    { label: 'Fixed at $1,200', at: () => 1200 },
    { label: 'Skim, $1,300 down to $800', at: t => Math.max(800, 1300 - 500 * t / (months - 1)) },
    { label: 'Skim, $2,500 down to $1,200',
      at: t => Math.max(1200, 2500 - 1300 * t / (months - 1)) },
  ];

  // The real months, not a flat assumption repeated.
  //
  // This ran on one cost per logo and one monthly volume held constant across
  // the window. Both were contradicted by the same page: cost per logo has run
  // between $2,231 and $7,000 a month and the intake between 29 and 63, and a
  // page arguing that acquisition cost is the problem cannot then hold it
  // still in the model that follows. Each month now carries its own cost and
  // its own volume, and the elasticity scales that month's actual intake
  // rather than a constant.
  //
  // The flat figure is kept as an override so the sensitivity rows can ask
  // what happens at a cost per logo the business has not yet seen.
  const series = intake
    .filter(w => w.newLogos && byMonth.has(w.month))
    .map(w => ({ month: w.month, logos: w.newLogos, cpl: byMonth.get(w.month) / w.newLogos }));

  const run = (at, elasticity, cacOverrideForRun = null) => {
    let gross = 0;
    let customers = 0;
    let cost = 0;
    series.forEach((m, t) => {
      const p = at(t);
      const q = m.logos * Math.pow(p / baseP, elasticity);
      gross += q * p * paidAt(p);
      customers += q;
      cost += q * (cacOverrideForRun !== null ? cacOverrideForRun : m.cpl);
    });
    return { gross, customers, net: gross - cost };
  };

  const elasticities = [0, -0.25, -0.5, -1];
  // What the ranking does if a logo costs more than it ever has. Asked because
  // the flat version of this model was fairly accused of assuming the problem
  // away, and the answer is worth having on the page rather than in a drawer.
  const sensitivity = [null, 6000, 8000].map(level => ({
    level,
    label: level === null ? 'Each month at its own cost per logo' : `Every month at $${level.toLocaleString()} a logo`,
    plans: plans.map(pl => ({
      label: pl.label,
      net: run(pl.at, -0.5, level).net,
    })),
  }));
  return {
    baseP, baseQ, cac, cacWindow, cacRecent,
    cacRange: cpl.length ? [Math.min(...cpl), Math.max(...cpl)] : null,
    horizon, months, bands, slope,
    elasticities,
    series,
    sensitivity,
    realMonths: series.length,
    realVolume: series.length ? series.reduce((s, m) => s + m.logos, 0) / series.length : null,
    realCplRange: series.length
      ? [Math.min(...series.map(m => m.cpl)), Math.max(...series.map(m => m.cpl))] : null,
    fitCeiling,
    capsAtPrice,
    maxObservedStart: starts.reduce((hi, x) => Math.max(hi, x.price), 0),
    // Every starting price ever recorded, sorted, so the page can ask its own
    // questions of the upper tail rather than having thresholds baked in here.
    // The tail is the whole argument for a high opening price, and it is
    // thinner and more interesting than a single maximum suggests.
    startPrices: starts.map(x => x.price).sort((a, b) => a - b),
    topBand,
    aboveCeiling: aboveCeiling.length,
    everAboveCeiling: everAboveCeiling.length,
    // The demand side drawn out as a curve rather than as six chosen points.
    //
    // Holding one price for the whole window, what share of the base intake
    // still arrives, and what does the month's worth of them return after the
    // cost of winning them. One curve per elasticity, because elasticity is
    // not identified here and the honest picture is a family of curves rather
    // than a line. The peak of each is the price that maximises contribution
    // under that assumption, which is the number the six strategies are only
    // ever approximating.
    priceCurve: (() => {
      const prices = [];
      for (let price = 400; price <= 4000; price += 100) prices.push(price);
      // A wider sweep than the table uses, and deliberately past the point
      // where the answer changes. With constant elasticity demand, revenue
      // rises with price for anything milder than -1 and falls for anything
      // steeper, so a curve only turns over on the far side of -1. Stopping
      // the sweep at -1, as the table does, shows only curves that rise and
      // makes "charge more" look like a finding rather than an assumption.
      const curveElasticities = [0, -0.5, -1, -1.5, -2];
      return {
        prices,
        fitCeiling,
        capsAtPrice,
        elasticities: curveElasticities,
        series: curveElasticities.map(elasticity => {
          const volume = prices.map(price => baseQ * Math.pow(price / baseP, elasticity));
          const perMonth = prices.map((price, i) =>
            volume[i] * (price * paidAt(price) - cac));
          const best = perMonth.reduce((bi, v, i) => (v > perMonth[bi] ? i : bi), 0);
          return {
            elasticity,
            volume,
            // A month's intake at that price, over the whole window, so the
            // level is comparable with the table above.
            net: perMonth.map(v => v * months),
            bestPrice: prices[best],
            bestNet: perMonth[best] * months,
            bestVolume: volume[best],
            shareOfBase: volume[best] / baseQ,
          };
        }),
      };
    })(),
    plans: plans.map(pl => {
      // The highest price the plan ever asks for, against the highest price
      // the fit was built on. A plan that opens above the ceiling is scored
      // the same way as the others and then marked, so a reader can see which
      // numbers rest on observed behaviour and which on a straight line drawn
      // past the end of it.
      let peak = 0;
      for (let t = 0; t < months; t += 1) peak = Math.max(peak, pl.at(t));
      return {
        label: pl.label,
        peak,
        extrapolated: fitCeiling ? peak > fitCeiling : false,
        byElasticity: elasticities.map(e => ({ elasticity: e, ...run(pl.at, e) })),
      };
    }),
  };
}

// Three ways to price the same demand curve, and what each leaves behind.
//
// The lesson rather than the model. A single price wins one rectangle under
// the curve: price times however many buyers will pay it. Negotiating each
// deal down from an anchor toward a floor instead collects what each buyer is
// actually willing to pay, which is the area under the curve between those two
// prices rather than a rectangle inside it. The difference between the two is
// money left on the table, and it is large.
//
// Buyers above the anchor pay the anchor, not their true maximum, because an
// anchor is a ceiling on what anyone is asked for. Buyers below the floor are
// not served at all, under any of the three. So the comparison is honest about
// both ends: nobody here is credited with perfect discrimination.
export function priceComparison(data, { anchor = 2500, floor = 1250, elasticity = -0.5 } = {}) {
  const s = pricingScenarios(data);
  const baseP = s.baseP;
  const baseQ = s.baseQ;
  const quantity = price => baseQ * Math.pow(price / baseP, elasticity);
  const willingness = units => baseP * Math.pow(units / baseQ, 1 / elasticity);

  // Numerically, because the closed form has a singularity at unit elasticity
  // and the slider runs straight through it.
  const areaUnder = (from, to, steps = 4000) => {
    const width = (to - from) / steps;
    let total = 0;
    for (let i = 0; i < steps; i += 1) total += willingness(from + width * (i + 0.5)) * width;
    return total;
  };

  const atAnchor = quantity(anchor);
  const atFloor = quantity(floor);
  const negotiated = anchor * atAnchor + areaUnder(atAnchor, atFloor);

  const rows = [
    {
      label: `Fixed at $${Math.round(anchor).toLocaleString()}`,
      detail: 'One price, take it or leave it',
      logos: atAnchor,
      mrr: anchor * atAnchor,
      missing: 'everyone who would pay between the floor and the anchor',
    },
    {
      label: `Fixed at $${Math.round(floor).toLocaleString()}`,
      detail: 'One price, set low enough to win the volume',
      logos: atFloor,
      mrr: floor * atFloor,
      missing: 'the extra every high payer would have paid',
    },
    {
      label: 'Anchor high, negotiate to the floor',
      detail: 'Each deal closed at what that customer will pay',
      logos: atFloor,
      mrr: negotiated,
      missing: null,
    },
  ];

  return {
    anchor,
    floor,
    elasticity,
    baseP,
    baseQ,
    months: s.months,
    rows: rows.map(row => ({ ...row, left: negotiated - row.mrr })),
    best: negotiated,
  };
}


// Every cost the business carries, sorted into groups a reader can switch on
// and off, and defined so that switching them all on counts each dollar once.
//
// The groups partition the expense lines rather than describing them: the
// tests are mutually exclusive and, between them, catch every cost row in the
// file. That is the property the whole chart depends on. Overlapping groups
// would let a reader tick two boxes and charge the same salary twice, and
// gaps would let a cost vanish from a chart whose whole claim is that it holds
// all of them.
//
// What is deliberately outside every group: revenue (4000 and Other Income)
// and taxes. Taxes are a consequence of profit rather than a cost of serving
// anybody, and putting them in the denominator of a recovery ratio would make
// a good month look worse than a bad one.
export const COST_GROUPS = [
  // Charged once, in the month the cohort arrived, because that is when it was
  // spent. Read from the same derived total every other chart divides by, so
  // this chart and chart 1 cannot drift apart.
  { key: 'acquisition', label: 'Acquisition', once: true, defaultOn: true,
    hint: 'Sales, marketing and partnerships. One charge, in the month the cohort signed.',
    match: isAcquisition },

  // Software and hosting only. Merchant processing used to sit here because it
  // shares the 5000-00 section, but it is charged on every payment and so
  // scales with what customers pay, not with how many there are. Every other
  // cost map on the page (COST_LAYERS, serveSpend, priceFloors) already put it
  // with revenue share, and the forecast in chart 48 carried it per customer
  // when it moves with the bill. It goes with revenue share below.
  { key: 'platform', label: 'Platform cost of sales', defaultOn: true,
    hint: 'Software and hosting. The closest thing here to a true per-customer cost.',
    match: r => r.bucket === 'COGS' && /^5000-00/.test(r.section || '')
      && !/^5000-04/.test(r.account || '') },

  // Support, technical account management and customer success are one team
  // from a customer's point of view and are split three ways only because the
  // chart of accounts splits them. Rolled up, because a reader deciding
  // whether to charge "the people who look after customers" against a cohort
  // is not going to want to tick that box three times.
  //
  // Customer Success reaches this group through the SPLIT bucket, where it is
  // settled at 0% acquisition. Partnerships is the other half of that bucket
  // and goes to acquisition at 100%, which is why the test excludes it by name
  // rather than by bucket.
  { key: 'support', label: 'Customer Support', defaultOn: true,
    hint: 'Support, technical account management and customer success together. '
        + 'Salaries, bonuses, taxes and benefits.',
    match: r => (r.bucket === 'COGS' && /^5050-[12]0/.test(r.section || ''))
      || (r.bucket === 'SPLIT' && !/Partnerships/i.test(r.account || '')) },

  // Booked to cost of sales, and correctly: this is the Service Titan revenue
  // share and partner rebates, both paid on revenue from customers already
  // won. They scale with what those customers bill, they recur while the
  // customer stays, and they would carry on if acquisition stopped tomorrow.
  // Strictly it is contra-revenue; it sits in cost of sales because there is
  // nothing here to net it against.
  { key: 'revshare', label: 'Merchant fees, revenue share and partner rebates', defaultOn: true,
    hint: 'Card processing on every payment, and revenue share and rebates on partner customers. '
        + 'Paid on what existing customers bill, so it recurs while they stay.',
    match: r => (r.bucket === 'COGS' && /^6100-00/.test(r.section || ''))
      || (r.bucket === 'COGS' && /^5000-04/.test(r.account || '')) },

  { key: 'ga', label: 'General and administrative', defaultOn: false,
    hint: 'Rent, insurance, legal, accounting and the G&A payroll. Spread evenly across active logos.',
    match: r => /^6200-/.test(r.section || '') },

  { key: 'rd', label: 'Research and development', defaultOn: false,
    hint: 'The product engineering payroll and its software. Spread evenly across active logos.',
    match: r => /^6300-/.test(r.section || '') },

  { key: 'da', label: 'Depreciation and amortisation', defaultOn: false,
    hint: 'Non-cash. Off by default, because a recovery ratio is a cash question.',
    match: r => /^8000-/.test(r.section || '') },
];


// The revenue side, split the same way the cost side is.
//
// Every other chart on this page counts subscription and stops. That is the
// conservative reading and it is also the wrong one for a recovery ratio: the
// hosting, carrier and merchant lines sitting in the denominator are largely
// there to carry exactly the usage that subscription-only leaves out. Over the
// last twelve months the three non-subscription streams are about a tenth more
// on top of subscription, so leaving them out is not a rounding choice.
//
// They are switches rather than a decision because they are genuinely
// arguable. Pass-through in particular is money that arrives and leaves again,
// and a reader who wants it out should be able to take it out and watch what
// happens rather than be told it does not matter.
export const REVENUE_GROUPS = [
  { key: 'subscription', label: 'Subscription', defaultOn: true,
    hint: 'Recurring MRR, with the old first-month joining charge taken out of it.',
    pick: (c, k) => (c.recurringRevenue ? c.recurringRevenue[k] : c.revenue[k]) || 0 },

  { key: 'usage', label: 'Usage: message and AI credits', defaultOn: true,
    hint: 'Metered messaging, AI and voice. The largest of the three.',
    pick: (c, k) => (c.usageRevenue && c.usageRevenue[k]) || 0 },

  // The joining charge joins the other one-offs here. Switching this off is
  // the only way to compare a 2024 cohort with a 2026 one on equal terms,
  // because 2024 charged the fee and 2026 does not.
  { key: 'setup', label: 'Setup, onboarding and the old joining charge', defaultOn: true,
    hint: 'Charged once, in the first month. 2024 cohorts carry a large joining fee here '
        + 'that was phased out during 2025. Switch this off to compare eras fairly.',
    pick: (c, k) => ((c.oneTimeRevenue && c.oneTimeRevenue[k]) || 0)
      + ((c.joiningFee && c.joiningFee[k]) || 0) },

  { key: 'passthrough', label: '10DLC and carrier pass-through', defaultOn: true,
    hint: 'Registration and carrier fees. Arrives and leaves again, so arguably not ours.',
    pick: (c, k) => (c.passThroughRevenue && c.passThroughRevenue[k]) || 0 },
];


// Monthly cost per active logo for each group, plus the acquisition total.
//
// Everything ongoing divides by the company-wide active logo count for the
// month, which is the same denominator chart 28 uses. Acquisition does not: it
// divides by the size of the cohort that arrived. The two are different
// questions and the numbers are not interchangeable, which is why the
// acquisition group is flagged `once` and handled apart from the rest.
//
// The denominator leaves out the accounts that never carried a subscription,
// the same rule costToServe and every serve-cost chart applies. Counting them
// here divided chart 28's costs by one count and its revenue by another, 767
// against 718 in the first month of the window.
export function costRates(data) {
  const never = neverPaidIds(data);
  const liveByMonth = new Map();
  for (const row of data.customers) {
    if (!row.active || never.has(row.id)) continue;
    liveByMonth.set(row.month, (liveByMonth.get(row.month) || 0) + 1);
  }

  const ongoing = COST_GROUPS.filter(g => !g.once);
  const totals = new Map();
  for (const row of data.expenses) {
    if (row.amount === null) continue;
    const group = ongoing.find(g => g.match(row));
    if (!group) continue;
    if (!totals.has(row.month)) totals.set(row.month, new Map());
    const bucket = totals.get(row.month);
    bucket.set(group.key, (bucket.get(group.key) || 0) + row.amount);
  }

  const months = [...liveByMonth.keys()].filter(m => totals.has(m)).sort();
  const rates = new Map();
  for (const month of months) {
    const logos = liveByMonth.get(month);
    if (!logos) continue;
    const row = {};
    for (const g of ongoing) row[g.key] = (totals.get(month).get(g.key) || 0) / logos;
    rates.set(month, row);
  }

  // A cohort measured at month 18 runs past the end of the file, and those
  // months need a rate. Each group is carried on the rule chart 48 uses for it
  // (COST_DRIVERS): payroll at the mean of the last three months, platform at
  // the mean of six, merchant fees and revenue share at the median of six.
  // A flat mean of three carried August's revenue-share bill, pulled before
  // its credit was posted, into every projected month at full size. The fact
  // that it is a carried figure is reported alongside, so the chart can say
  // how much of its own cost side is assumed.
  const carried = {};
  for (const g of ongoing) {
    const rule = COST_DRIVERS[g.key] || { window: 3 };
    const vals = months.slice(-(rule.window || 3)).map(m => rates.get(m)[g.key]).sort((a, b) => a - b);
    if (!vals.length) { carried[g.key] = 0; continue; }
    const mid = vals.length >> 1;
    carried[g.key] = rule.robust
      ? (vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2)
      : vals.reduce((t, v) => t + v, 0) / vals.length;
  }

  return { rates, carried, months, lastMonth: months[months.length - 1] || null };
}


// What each cohort has returned against everything it has cost, at a matched
// age, with the cost side assembled from whichever groups are switched on.
//
// This is chart 1 with the assumed margin taken out and replaced by the actual
// cost lines. Chart 1 multiplies revenue by a fixed 75.7% and compares the
// result against acquisition alone; here the numerator is the revenue itself
// and every cost sits in the denominator where it can be seen and switched
// off. The two answer the same question and only this one shows its working.
//
// Months a cohort has not lived through yet are projected, both the revenue it
// will bring and the logos that will still be there to cost money. Projecting
// one without the other would be the flattering version of this chart: revenue
// carried forward while the cost of serving it stops.
export function fullCostRecovery(data, cohorts, { age = 6, groups = null,
                                                 revenueGroups = null,
                                                 halfLife = 9,
                                                 horizon = 60 } = {}) {
  const on = groups || new Set(COST_GROUPS.filter(g => g.defaultOn).map(g => g.key));
  const revOn = revenueGroups
    || new Set(REVENUE_GROUPS.filter(g => g.defaultOn).map(g => g.key));
  const offset = age - 1;
  const cac = new Map(data.cacMonthly.map(r => [r.month, r.cacTotalActual]));
  const { rates, carried, lastMonth } = costRates(data);
  // Projected on recency-weighted retention rather than a flat pool, because a
  // cohort that arrived last month will live in this year's conditions and not
  // in 2024's. Chart 1 and the projected break-even chart still use the flat
  // pool, so this one reads slightly harder on recent cohorts than they do.
  const { path, terminal } = donorTrajectory(cohorts, { halfLife, recurring: false });
  const logoPath = donorLogoPath(cohorts, { halfLife });

  const ongoingOn = COST_GROUPS.filter(g => !g.once && on.has(g.key)).map(g => g.key);
  const rateAt = month => {
    const row = rates.has(month) ? rates.get(month) : carried;
    let total = 0;
    for (const key of ongoingOn) total += row[key] || 0;
    return { total, measured: rates.has(month) };
  };

  // What a customer pays, counting only the streams switched on. Charging every
  // cost against subscription alone would be asking the wrong question: the
  // hosting and carrier lines in the denominator are largely there to serve
  // exactly the usage that leaves out.
  const streams = REVENUE_GROUPS.filter(g => revOn.has(g.key));
  const paid = (cohort, k) => {
    let total = 0;
    for (const s of streams) total += s.pick(cohort, k);
    return total;
  };

  if (!streams.length) return [];

  return cohorts.map(cohort => {
    const spend = cac.get(cohort.month);
    const acquisition = on.has('acquisition') && spend !== undefined ? spend : 0;

    // No recorded acquisition spend and acquisition switched on means no
    // denominator, and inventing one would invent the whole ratio.
    if (on.has('acquisition') && (spend === undefined || !cohort.size)) {
      return { month: cohort.month, size: cohort.size, ratio: null, observed: null,
               projected: null, costPerLogo: null, revenuePerLogo: null,
               breakEven: null, breakEvenProjected: false,
               complete: false, monthsObserved: cohort.maxOffset + 1 };
    }

    // One walk forward, long enough to answer both questions. The ratio stops
    // at the chosen age; break-even keeps going until the cohort has covered
    // itself or the horizon runs out, because a break-even that only ever
    // reported ages the slider happened to be sitting on would be useless.
    const deepest = Math.max(offset, horizon);
    let observedRevenue = 0;
    let projectedRevenue = 0;
    let ongoing = 0;
    let assumedCost = 0;
    let carriedRevenue = null;
    let carriedLogos = null;

    let cumRevenue = 0;
    let cumCost = acquisition;
    let breakEven = null;
    let breakEvenProjected = false;

    for (let k = 0; k <= deepest; k += 1) {
      const month = monthAdd(cohort.month, k);
      const { total: rate, measured } = rateAt(month);

      let logos;
      let revenue;
      const seen = k <= cohort.maxOffset;
      if (seen) {
        revenue = paid(cohort, k);
        logos = cohort.logos[k];
      } else {
        const step = path.has(k) ? path.get(k) : terminal;
        carriedRevenue = (carriedRevenue === null ? paid(cohort, cohort.maxOffset)
                                                  : carriedRevenue) * step;
        revenue = carriedRevenue;

        const logoStep = logoPath.path.has(k) ? logoPath.path.get(k) : logoPath.terminal;
        carriedLogos = (carriedLogos === null ? cohort.logos[cohort.maxOffset]
                                              : carriedLogos) * logoStep;
        logos = carriedLogos;
      }

      const cost = rate * logos;

      if (k <= offset) {
        if (seen) observedRevenue += revenue; else projectedRevenue += revenue;
        ongoing += cost;
        if (!measured || !seen) assumedCost += cost;
      }

      if (breakEven === null) {
        cumRevenue += revenue;
        cumCost += cost;
        if (cumRevenue >= cumCost) {
          breakEven = k + 1;
          breakEvenProjected = !seen;
        }
      }
    }

    const totalCost = acquisition + ongoing;
    const revenue = observedRevenue + projectedRevenue;
    const complete = cohort.maxOffset >= offset
      && monthAdd(cohort.month, offset) <= (lastMonth || '9999-99');

    return {
      month: cohort.month,
      size: cohort.size,
      complete,
      monthsObserved: cohort.maxOffset + 1,
      acquisition,
      acquisitionPerLogo: cohort.size ? acquisition / cohort.size : null,
      ongoingPerLogo: cohort.size ? ongoing / cohort.size : null,
      costPerLogo: cohort.size ? totalCost / cohort.size : null,
      revenuePerLogo: cohort.size ? revenue / cohort.size : null,
      ratio: totalCost > 0 ? revenue / totalCost : null,
      observed: totalCost > 0 ? observedRevenue / totalCost : null,
      projected: totalCost > 0 ? projectedRevenue / totalCost : null,
      // The month cumulative revenue first covers cumulative cost, counting
      // the signup month as month 1. Null means it has not covered itself
      // inside the horizon, which is a different statement from a large
      // number and is drawn differently.
      breakEven,
      // Whether that crossing happened in a month anybody has observed or in
      // a projected one. A break-even the model reached on its own is worth
      // less than one the ledger did.
      breakEvenProjected,
      horizon,
      halfLife,
      assumedCostShare: totalCost > 0 ? assumedCost / totalCost : null,
    };
  });
}


// The same donor pooling as donorTrajectory, run on logo counts instead of
// revenue.
//
// The revenue path alone is not enough here. A projected month needs to know
// how many customers are still there to cost money, and reusing the revenue
// step for that would assume revenue per logo never moves — which is exactly
// the assumption the rest of this page spends its time disproving.
function donorLogoPath(cohorts, { halfLife = null } = {}) {
  const donors = cohorts.filter(c => c.month >= '2023-01' && c.maxOffset >= 6);
  const weigh = donorWeights(donors, halfLife);
  const numerator = new Map();
  const denominator = new Map();
  const counts = new Map();
  for (const cohort of donors) {
    const w = weigh(cohort);
    for (let k = 1; k < cohort.logos.length; k += 1) {
      if (cohort.logos[k - 1] <= 0) continue;
      numerator.set(k, (numerator.get(k) || 0) + w * cohort.logos[k]);
      denominator.set(k, (denominator.get(k) || 0) + w * cohort.logos[k - 1]);
      counts.set(k, (counts.get(k) || 0) + w);
    }
  }
  const minDonors = Math.max(2, weigh.total / 2);
  const path = new Map();
  for (const [k, den] of denominator) {
    if (den > 0 && (counts.get(k) || 0) >= minDonors) path.set(k, numerator.get(k) / den);
  }
  return { path, terminal: terminalRate(path, 6, counts, minDonors) };
}


// How much each donor cohort counts toward the pooled path.
//
// Without this every donor counts the same, which quietly makes a projection
// for a 2026 cohort mostly a statement about how 2024 behaved. That is the one
// assumption this page spends its time disproving: chart 8 is an argument that
// the retention era changed, and a projection built on the old era contradicts
// it. Weighting by recency does not throw the old cohorts away — they are the
// only evidence that exists past month eight — but it stops them outvoting the
// recent ones at ages where both have something to say.
//
// The effect is not a level shift and cannot be done with one multiplier. At
// month 1 recent cohorts retain BETTER, because deferred cancellation holds a
// leaver in for another billing period; by months four to seven they retain
// two points a month worse. A flat factor averages those to nothing.
//
// Half-life is in months and is measured back from the newest donor, so the
// weights move with the data rather than being pinned to a date.
function donorWeights(donors, halfLife) {
  if (!halfLife || !donors.length) {
    const flat = () => 1;
    flat.total = donors.length;
    return flat;
  }
  const newest = donors.reduce((a, c) => (c.month > a ? c.month : a), donors[0].month);
  const weigh = cohort => Math.pow(0.5, monthDiff(cohort.month, newest) / halfLife);
  // The threshold below counts weight rather than cohorts, so it has to be
  // measured against the weight that exists. With flat weights this is the
  // donor count and the rule is exactly the one it replaces; the first version
  // of this left the threshold at half the raw count, which no weighted age
  // could reach, and the revenue path lost half its depth without saying so.
  weigh.total = donors.reduce((s, c) => s + weigh(c), 0);
  return weigh;
}


// Where the business goes over the next twelve months, on its own numbers.
//
// A projection is only worth drawing if it can be checked, so this one is
// built to be backtested: run it from twelve months ago with the new-logo
// counts that actually happened and it lands within 3.4% on logos and 2.6% on
// MRR. That is the accuracy claim, it is recomputed on every load, and it is
// printed on the chart rather than asserted here.
//
// The model is a cohort roll-forward and nothing more clever than that:
//
//   every customer sits in a bucket by how many months they have been here;
//   each month a bucket keeps its measured age-specific survival rate and the
//   survivors age by one; a new bucket arrives at age zero; and revenue is the
//   logo count at each age times what a logo of that age actually pays.
//
// Two things it deliberately does not do. It does not model price changes,
// because nothing in the file forecasts them. And it does not forecast new
// logo volume, because that is a decision rather than a prediction — the
// scenarios are three volumes the business has actually run, and the reader
// picks which one they believe.
// Customers by the month they first appear in the customer file, which is
// what enters a projection that counts everyone present. The window's first
// month is blank: everyone already there appears in it.
export function logosAppeared(data) {
  const first = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!first.has(row.id) || row.month < first.get(row.id)) first.set(row.id, row.month);
  }
  const start = [...first.values()].sort()[0];
  const counts = new Map();
  for (const m of first.values()) if (m !== start) counts.set(m, (counts.get(m) || 0) + 1);
  if (start) counts.set(start, null);
  return counts;
}

export function projectBase(data, { months = 12 } = {}) {
  const first = new Map();
  const live = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!live.has(row.month)) live.set(row.month, new Map());
    live.get(row.month).set(row.id, row.eopMrr || 0);
    if (!first.has(row.id) || row.month < first.get(row.id)) first.set(row.id, row.month);
  }
  const all = [...live.keys()].sort();
  if (all.length < 13) return null;
  const last = all[all.length - 1];

  // A customer already present when the window opens has an age the file
  // cannot see. Dating them from the window's first month put 767 long-standing
  // customers into the age-0 to age-12 buckets through 2024, so the survival
  // curve for a new customer was mostly the curve for an old one. They go in
  // the oldest bucket instead, the rule chart 31 applies to the same people,
  // unless Stripe gives a real start date, which wins as it does in
  // buildCohorts.
  const windowStart = all[0];
  const OLDEST = 24;
  const startOf = new Map();
  for (const [id, m] of first) {
    if (m !== windowStart) { startOf.set(id, m); continue; }
    const known = data.lifetimes?.get(id);
    startOf.set(id, known && known <= m ? known : null);
  }
  const ageAt = (id, month) => {
    const start = startOf.get(id);
    return start === null || start === undefined ? OLDEST : monthDiff(start, month);
  };

  // Age-specific monthly survival, pooled over every month-pair in the window.
  // Ages with a thin denominator fall back to the overall rate rather than
  // carrying a number built on a handful of customers.
  const kept = new Map();
  const seen = new Map();
  for (let i = 0; i < all.length - 1; i += 1) {
    const now = live.get(all[i]);
    const next = live.get(all[i + 1]);
    for (const id of now.keys()) {
      const age = Math.min(ageAt(id, all[i]), OLDEST);
      seen.set(age, (seen.get(age) || 0) + 1);
      if (next.has(id)) kept.set(age, (kept.get(age) || 0) + 1);
    }
  }
  let heldTotal = 0;
  let sawTotal = 0;
  for (const [age, n] of seen) { sawTotal += n; heldTotal += kept.get(age) || 0; }
  const blended = sawTotal ? heldTotal / sawTotal : 0.955;
  const survival = age => {
    const k = Math.min(age, 24);
    return (seen.get(k) || 0) >= 30 ? kept.get(k) / seen.get(k) : blended;
  };

  // What a logo of a given age pays, measured across the last six months so
  // the curve reflects current pricing rather than the whole window's.
  const payN = [];
  const payS = [];
  for (const month of all.slice(-6)) {
    for (const [id, mrr] of live.get(month)) {
      const age = Math.min(ageAt(id, month), 36);
      payN[age] = (payN[age] || 0) + 1;
      payS[age] = (payS[age] || 0) + mrr;
    }
  }
  const deep = payN.length
    ? payS.slice(24).reduce((s, v) => s + (v || 0), 0)
      / Math.max(payN.slice(24).reduce((s, v) => s + (v || 0), 0), 1)
    : 0;
  const pays = age => {
    const k = Math.min(age, 36);
    return payN[k] >= 10 ? payS[k] / payN[k] : deep;
  };

  const stateAt = month => {
    const v = [];
    for (const id of live.get(month).keys()) {
      const age = ageAt(id, month);
      v[age] = (v[age] || 0) + 1;
    }
    return v.map(x => x || 0);
  };

  // The age curve is an average over six months, so applied to one month's
  // base it does not reproduce that month's MRR: on the push this was written
  // against it priced the August book 8% below what it actually billed, and
  // every path then fell 6 to 10% in its first month before anybody had left.
  // The curve is scaled so that, applied to the latest base, it reproduces the
  // MRR that base actually bills, and only the movement from there is the
  // model's. The backtest walks with the same scale, so it tests the model as
  // drawn; scaling it at its own start instead would price a year-old base on
  // today's curve twice over.
  const observedMrr = month => [...live.get(month).values()].reduce((s, v) => s + v, 0);
  const calibrationAt = month => {
    const modelled = stateAt(month).reduce((s, v, age) => s + v * pays(age), 0);
    return modelled > 0 ? observedMrr(month) / modelled : 1;
  };
  const scale = calibrationAt(last);

  const run = (from, steps, arrivals) => {
    let state = stateAt(from);
    const out = [];
    for (let k = 1; k <= steps; k += 1) {
      const next = [];
      for (let age = 0; age < state.length; age += 1) {
        next[age + 1] = (next[age + 1] || 0) + state[age] * survival(age);
      }
      next[0] = typeof arrivals === 'function' ? arrivals(k) : arrivals;
      state = next.map(x => x || 0);
      out.push({
        month: monthAdd(from, k),
        logos: state.reduce((s, v) => s + v, 0),
        mrr: scale * state.reduce((s, v, age) => s + v * pays(age), 0),
      });
    }
    return out;
  };

  // The accuracy claim, recomputed rather than remembered. Run the same model
  // from twelve months back using the arrivals that actually happened, and
  // compare the last step against what the file says.
  const backFrom = all[all.length - 13];
  // Arrivals that actually happened, as first appearances in the customer
  // file: the same quantity the model's age 0 counts.
  const arrivalsByMonth = logosAppeared(data);
  const test = run(backFrom, 12, k => arrivalsByMonth.get(monthAdd(backFrom, k)) ?? 0);
  const endLogos = live.get(last).size;
  const endMrr = [...live.get(last).values()].reduce((s, v) => s + v, 0);
  const tail = test[test.length - 1];

  const history = all.slice(-18).map(month => ({
    month,
    logos: live.get(month).size,
    mrr: [...live.get(month).values()].reduce((s, v) => s + v, 0),
  }));

  return {
    lastMonth: last,
    history,
    run: arrivals => run(last, months, arrivals),
    survival,
    pays,
    calibration: scale,
    blended,
    backtest: {
      from: backFrom,
      logoError: endLogos ? (tail.logos - endLogos) / endLogos : null,
      mrrError: endMrr ? (tail.mrr - endMrr) / endMrr : null,
    },
  };
}


// The three arrival rates worth drawing, each one a volume the business has
// actually run rather than a number chosen to make a point.
export function arrivalScenarios(data) {
  // First appearances, the quantity projectBase enters at age 0, read from
  // the customer file rather than the summary tab.
  const appeared = logosAppeared(data);
  const w = data.waterfall.map(r => ({ month: r.month, newLogos: appeared.get(r.month) ?? null }))
    .filter(r => r.newLogos != null);
  if (!w.length) return [];
  const mean = rows => rows.reduce((s, r) => s + r.newLogos, 0) / rows.length;
  const latest = w[w.length - 1];
  return [
    { key: 'long', label: 'Long-run average', rate: Math.round(mean(w)),
      hint: 'the average across the whole window' },
    { key: 'recent', label: 'Recent three months', rate: Math.round(mean(w.slice(-3))),
      hint: 'the average of the last three months' },
    { key: 'latest', label: 'Latest month holds', rate: latest.newLogos,
      hint: `${fmtMonth(latest.month)} repeated` },
  ].sort((a, b) => b.rate - a.rate);
}

function fmtMonth(m) {
  const [y, mm] = m.split('-');
  return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
          'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(mm) - 1] + " '" + y.slice(2);
}



// Whether asking is realistic at all.
//
// The floor overrides the cap for very small accounts, which is arithmetically
// correct and practically absurd: an account paying $1 lands on a $600 target,
// a 600x ask that nobody is going to make. Those are not upgrade candidates,
// they are cleanup. The test is deliberately generous — a customer who has
// held the price before is an upgrade however large the multiple looks.
export function isUpgradeCandidate(current, peak, { floor = 600, cap = 3 } = {}) {
  if ((peak || 0) >= floor) return true;
  return current > 0 && (floor / current) <= cap;
}

// What the upgrade campaign is worth, under assumptions you can change.
//
// The list below says who to call and what to ask for. This says what happens
// if they say yes, and what happens if they mostly say no. Both halves are
// assumptions rather than measurements, which is the point of making them
// switches: nobody has run this campaign yet, so the honest output is a range
// with the inputs visible.
// Engagement bands, and why they change the answer.
//
// Billing data cannot tell you whether a customer uses the product. A
// spreadsheet of logins and message volume can, and the moment you have it
// the pricing conclusion inverts.
//
// All three bands pay about the same. They cost very different amounts to
// serve, because hosting and messaging follow usage while the per-seat
// licence does not. So the group that looks most attractive to re-price
// (dormant accounts paying full price for nothing) is in fact the most
// profitable business on the book, and the group that looks like a loyal
// core is the one whose price is out of line with what it consumes.
//
// Band membership comes from the engagement export of 11 Nov 2026 (every
// client on Stripe account S1), saved as site/engagement_bands.json (Stripe
// customer id -> band). It is not in the pushed workbook, so membership is as
// stale as that date. Bands are set by texts sent alone; logins are not used
// (Josh, 11 Nov 2026). The 22 Sep 2026 export it replaces covered only the
// accounts then under $500 and banded on logins as well.
//
// What each band pays is read from Stripe, not the export (Josh, 11 Nov 2026:
// "the number of accounts seems low"). This constant used to carry an mrr per
// band of 29,689 / 11,682 / 16,295, and they were the export's sum of its
// "upgrade amount" column: the dollar increase each account needed to reach
// $600, not what it pays. Every band showed "pays" of about $385 when Stripe
// bills them about $200, which overstated what each band keeps by nearly 2x.
export const ENGAGEMENT = {
  asOf: '2026-11-11',
  source: 'band membership from the engagement export; pay from Stripe',
  bands: [
    {
      key: 'users', label: 'Active users',
      // Hosting and messaging cost relative to the average logo. A heavy
      // sender costs multiples of a dormant one and the flat per-logo figure
      // used everywhere else hides it.
      usageMultiple: 2.2,
      definition: '50 or more texts sent a month, averaged over three months.',
      meaning: 'Actively using it and would notice losing it.',
    },
    {
      key: 'light', label: 'Light users',
      usageMultiple: 0.6,
      definition: 'Sends texts, but fewer than 50 a month.',
      meaning: 'Real but shallow engagement. The size of the ask decides the answer.',
    },
    {
      key: 'dormant', label: 'Dormant',
      usageMultiple: 0.05,
      definition: 'No texts sent in the last three months.',
      meaning: 'Not price-sensitive. Already gone and has not cancelled.',
    },
  ],
};

// What each band actually keeps, once cost follows usage rather than headcount.
// `bandOf` maps Stripe customer id to band (site/engagement_bands.json). Each
// band is the export's accounts still paying in the last complete month, at
// what Stripe bills them that month.
export function bandMembers(data, bandOf) {
  const out = new Map(ENGAGEMENT.bands.map(b => [b.key, []]));
  let paying = 0;
  for (const r of data.customers) {
    if (r.month !== data.lastMonth || !r.active || !(r.eopMrr > 0)) continue;
    paying += 1;
    const band = bandOf.get(r.id) || (r.canonicalId && bandOf.get(r.canonicalId));
    if (band && out.has(band)) out.get(band).push({ id: r.id, canonicalId: r.canonicalId, mrr: r.eopMrr });
  }
  return { members: out, paying };
}

export function bandEconomics(data, bandOf) {
  const f = priceFloors(data);
  if (!f || !bandOf) return null;
  const c = f.components;
  const avgMrr = f.paying.length ? f.totalMrr / f.paying.length : 0;
  const merchantShare = avgMrr ? c.merchant / avgMrr : 0.043;
  const { members, paying } = bandMembers(data, bandOf);
  const exported = {};
  for (const k of bandOf.values()) exported[k] = (exported[k] || 0) + 1;

  const bands = ENGAGEMENT.bands.map(def => {
    const list = members.get(def.key);
    const b = { ...def, members: list, accounts: list.length, exported: exported[def.key] || 0,
      mrr: list.reduce((s, m) => s + m.mrr, 0) };
    const pays = b.accounts ? b.mrr / b.accounts : 0;
    // Per-seat licence is the same for everyone; hosting scales with use;
    // the merchant fee is a share of whatever they pay.
    const fixedCost = c.software + c.hosting * b.usageMultiple;
    const cost = fixedCost + pays * merchantShare;
    return {
      ...b,
      pays,
      fixedCost,
      cost,
      keeps: pays - cost,
      keepsTotal: (pays - cost) * b.accounts,
      returnOnCost: cost ? pays / cost : null,
    };
  });

  const totalAccounts = bands.reduce((s, b) => s + b.accounts, 0);
  return {
    asOf: ENGAGEMENT.asOf,
    source: ENGAGEMENT.source,
    month: data.lastMonth,
    bands,
    inputs: { software: c.software, hosting: c.hosting, merchantShare },
    totalAccounts,
    totalExported: bandOf.size,
    // Paying accounts the export never covered. It was pulled for the
    // upgrade list's accounts, not the whole book.
    notExported: paying - totalAccounts,
    totalKeeps: bands.reduce((s, b) => s + b.keepsTotal, 0),
  };
}

// The campaign, run band by band, on contribution rather than revenue.
//
// Revenue is the wrong measure here: a dormant account and a heavy user
// paying the same amount are worth very different things, and a plan that
// maximises revenue will happily trade a $294 contribution for a $221 one.
export function bandCampaign(data, { ask = ['users'], rule = 'tiered', churn = null, bandOf = null } = {}) {
  const econ = bandEconomics(data, bandOf);
  if (!econ) return null;
  const f = priceFloors(data);

  // Churn when asked: scales with the multiple, then by how attached the band
  // is. Left alone, each band still churns at its background rate.
  const background = { users: 0.02, light: 0.04, dormant: 0.15 };
  const resistance = { users: 0.5, light: 1.0, dormant: 2.2 };

  // Account by account, on what each pays in Stripe. Only the accounts the
  // list marks viable are asked, the same pool as the headline, so a $10
  // account is not priced to $600 here when the headline leaves it alone.
  const listRule = rule === 'tiered' ? 'tiered' : 'floor';
  const list = upgradeList(data, { lowBand: 500, floor: 600, rule: listRule });
  const viable = new Map((list ? list.low : []).filter(r => r.viable).map(r => [r.id, r]));

  const rows = econ.bands.map(b => {
    const askBand = ask.includes(b.key);
    let revenue = 0;
    let kept = 0;
    let lost = 0;
    let asked = 0;
    for (const m of b.members) {
      const listed = viable.get(m.id) || (m.canonicalId && viable.get(m.canonicalId));
      const o = askBand && listed ? outcome(listed, listRule, churn, 600, 3) : null;
      const rises = !!(o && o.asked);
      let p;
      if (!rises) p = background[b.key];
      else if (churn !== null) p = churn;
      else p = Math.min(0.85, o.churn * resistance[b.key]);
      if (rises) asked += 1;
      revenue += (1 - p) * (rises ? o.target : m.mrr);
      kept += 1 - p;
      lost += p;
    }
    // The merchant fee is in variablePct, which follows the new price. b.cost
    // carries it too, on the old price, so subtracting both charged it twice;
    // only the per-account part of the cost is taken per survivor here.
    const contribution = revenue - kept * b.fixedCost - revenue * f.variablePct;
    return { key: b.key, label: b.label, asked, revenue, kept, lost, contribution };
  });

  const doNothing = econ.bands.reduce((s, b) => {
    const p = background[b.key];
    const rev = b.mrr * (1 - p);
    return s + rev - b.accounts * (1 - p) * b.fixedCost - rev * f.variablePct;
  }, 0);

  const contribution = rows.reduce((s, r) => s + r.contribution, 0);
  return {
    rows,
    revenue: rows.reduce((s, r) => s + r.revenue, 0),
    kept: rows.reduce((s, r) => s + r.kept, 0),
    lost: rows.reduce((s, r) => s + r.lost, 0),
    contribution,
    doNothing,
    gain: contribution - doNothing,
  };
}


export const CHURN_PRESETS = [
  { key: 'light', label: 'Light resistance', rate: 0.20,
    blurb: 'Plausible if the ask is mostly a return to a price they held before.' },
  { key: 'expected', label: 'Expected', rate: 0.33, defaultOn: true,
    blurb: 'The working assumption, and roughly what a rise of this size costs '
         + 'in most businesses.' },
  { key: 'hard', label: 'Hard going', rate: 0.50,
    blurb: 'Where the exercise stops being clearly worth doing.' },
  { key: 'scaled', label: 'Scaled to the ask', rate: null,
    blurb: 'Rises with the size of the increase, halved where the customer has '
         + 'held that price before. Most realistic, least certain.' },
];

export const PRICING_PRESETS = [
  { key: 'floor', label: 'Everyone to the floor', defaultOn: true,
    blurb: 'One number for all of them. Simplest to run and to explain, and it '
         + 'clears the cost floor by a margin at every churn level.' },
  { key: 'tiered', label: 'Tiered by what they pay now',
    blurb: '$300 or less to $500, over $300 to $750. Asks less of the cheapest '
         + 'accounts, more of the ones already close to covering themselves.' },
];

// The highest price an account actually held on a recurring basis.
//
// Peak MRR is not it. Until mid-2025 a joining charge was booked into eop_mrr
// in a customer's first month, so a raw peak can be a one-off dressed as a
// subscription: about thirty of the accounts on this list carry an inflated
// peak, typically $200 too high, and renderUpgradeList counts them live rather
// than this comment carrying a figure that moves with every push. Asking
// a customer to "return" to a number they were only ever charged once is a
// conversation that ends badly and deserves to.
//
// Dropping each customer's first month removes it at the cost of losing
// genuinely short-lived accounts, which is the right trade: an account with
// one month of history has not demonstrated a price either way.
export function settledPeaks(data) {
  const first = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!first.has(row.id) || row.month < first.get(row.id)) first.set(row.id, row.month);
  }
  const peak = new Map();
  for (const row of data.customers) {
    if (!row.active || row.month === first.get(row.id)) continue;
    peak.set(row.id, Math.max(peak.get(row.id) || 0, row.eopMrr || 0));
  }
  return peak;
}


// One account's outcome under a given rule and churn assumption.
function outcome(account, rule, churnRate, floor, cap) {
  const cur = account.mrr;
  let target;
  if (rule === 'tiered') target = cur <= 300 ? 500 : 750;
  else target = floor;

  if (target <= cur) return { target: cur, churn: 0, asked: false };

  let churn;
  if (churnRate !== null) {
    churn = churnRate;
  } else {
    const mult = target / Math.max(cur, 1);
    churn = Math.min(0.8, Math.max(0.10, 0.333 * (mult - 1)));
    // The settled peak, the same test the list's "held it before" uses. The
    // raw peak counts a one-off joining charge as a price once held, which
    // halved the churn on accounts the list does not mark as having held it.
    if (target <= (account.settledPeak || 0)) churn *= 0.5;
  }
  return { target, churn, asked: true };
}

// The spread of targets each rule produces, so a button can state its own
// numbers rather than describe them.
// Each rule on its own pool: whether an account is viable depends on what it
// would be asked for, so the tiered button used to price the floor rule's 108
// accounts while the calculator ran the tiered rule's 114.
export function ruleSpread(data, { floor = 600, cap = 3 } = {}) {
  const pools = {};
  for (const rule of ['floor', 'tiered']) {
    const list = upgradeList(data, { lowBand: 500, floor, rule });
    if (!list) return {};
    pools[rule] = list.low.filter(r => r.viable);
  }
  const median = a => {
    const s = a.slice().sort((x, y) => x - y);
    if (!s.length) return null;
    const i = s.length >> 1;
    return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
  };
  const targets = rule => pools[rule].map(r => {
    if (rule === 'tiered') return r.mrr <= 300 ? 500 : 750;
    return floor;
  });
  const out = {};
  for (const rule of ['floor', 'tiered']) {
    const t = targets(rule);
    out[rule] = { median: median(t), max: Math.max(...t), n: t.length,
      total: t.reduce((s, v) => s + v, 0) };
  }
  return out;
}

// Which accounts to ask (Josh, 11 Nov 2026: the headline did not move with
// the band switches). With `ask` and `bandOf`, only viable accounts in the
// ticked bands are asked; an account the engagement export does not list is
// 'unbanded' and asked only when that is ticked. The rest keep paying what
// they pay, as every account outside the pool already does.
export const campaignBandOf = (r, bandOf) => (bandOf
  ? bandOf.get(r.id) || (r.canonicalId && bandOf.get(r.canonicalId)) || 'unbanded'
  : null);

// Round two: an ask for each account, priced from what round one showed
// (Josh, 11 Nov 2026: "disregard the 600 and step 500 750. we can go beyond
// for some and under for others"; then "lets consider upgrading everyone
// under 800 too").
//
// Round one moved 36 accounts in September and 15 left. The plan an account
// was on decided it far more than the size of the rise: the $200-212 legacy
// plan, mostly cleaning businesses, lost about 75% at $500, while accounts
// paying $62-192 took +150% to +700% and mostly stayed. So each account is
// priced on its own group's curve, shifted by how much it uses the product,
// and the price is the lowest that captures 97% of the most revenue it could
// add. Past the peak a higher price adds a few dollars and loses customers.
//
// The curves are the midpoint of a smooth and a cliff scenario fitted to round
// one (the "Price increase round two" write-up). Asks stay inside what round
// one tested: +100% on the $200 plan, +90% from $213 up, and no more than $500
// under $200 for accounts paying $62 or more. Every group is optimized the same
// way (Josh, 12 Nov 2026: "optimize all"). Nothing paying $500 or more was in
// round one, so that group borrows the $262+ curve and is labelled untested.
//
// Engagement (refit 12 Nov 2026 from first_round_price_increase_enriched.csv;
// Josh: "write out the optimal formula based on all the relevant features").
// Every feature the export carries for every account was tested on round
// one's 34 texting accounts (the two that sent 0 and 1 texts a month left out,
// as the list never asks a dormant account), each model scored on accounts it
// had not seen. Contacts replying a month beat texts sent (leave-one-out AUC
// 0.875 against 0.850, and in 245 of 300 bootstrap resamples); with it in,
// texts add nothing (p = 0.68), nor do manual texts (p = 0.16), cleaning
// (p = 0.35), reply rate, the trend in texts, age, tickets, logins, failed
// charges or the size of the rise. The fit:
//   logit P(leave) = 2.554 + 3.982 x [$200 plan] - 3.214 x log10(contacts replying a month + 1)
// $200 plan p = 0.004, contacts replying p = 0.010. Round one's curves give the
// shape against the size of the rise for the reference account, round one's
// median of 46 contacts replying a month (where the fit and the $200 curve
// agree: 76% and 75% leaving at +150%), and each account moves from there by
// -3.214 x (log10(its replying + 1) - log10(47)), held at 500 at most. Cleaning
// is 0, so both $200-plan groups share one curve. It is the same measure the
// 500+ model uses (fewer than 20 contacts replying). An account the export
// does not list stands at its band's median (active 69, light 3).
// Round one measured engagement only among accounts that got a rise, so it
// acts on the rise: with no rise every account is at its group's normal churn,
// and the shift builds to its full size by +40% (the smallest rise round one
// tested off the $200 plan was +38%). Without that, an account with no one
// replying would be put at 90%+ churn even with no rise, and no rise could
// make it worse, which pushed its ask to the top of the range (12 Nov 2026).
export const ROUND_ONE = {
  curves: {
    clean200: [[0, 0.056], [0.2, 0.09], [0.3, 0.113], [0.4, 0.142], [0.5, 0.176], [0.75, 0.29], [1, 0.441], [1.5, 0.75]],
    tier262: [[0, 0.027], [0.2, 0.045], [0.3, 0.057], [0.4, 0.073], [0.5, 0.093], [0.75, 0.168], [1, 0.283]],
  },
  maxUp: { clean200: 1, trades200: 1, tier262: 0.9, over500: 0.9 },
  logistic: { intercept: 2.554, plan: 3.982, cleaning: 0, log10Usage: -3.214 },
  usageRef: 46,
  usageMax: 500,
  // Engagement acts on the rise: none at no rise, all of it from +40%.
  usageRamp: 0.4,
  bandUsage: { users: 69, light: 3 },
  share: 0.97,
  step: 25,
  // Two guards (12 Nov 2026, from the per-account check): never ask a price at
  // which the account is more likely to leave than stay, and do not ask for
  // less than $10 a month after churn.
  maxLeave: 0.5,
  minGain: 10,
  underTarget: 500,
  underMinTested: 62,
};
// Trades on the $200 plan: the cleaning curve less the cleaning effect (0 since the refit).
ROUND_ONE.curves.trades200 = ROUND_ONE.curves.clean200.map(([x, p]) =>
  [x, 1 / (1 + Math.exp(-(Math.log(p / (1 - p)) - ROUND_ONE.logistic.cleaning)))]);
export const CLEANING_RE = /clean|wash|carpet|maid|janitor|pressure|steam|duct|upholster|window|gutter|chem-?dry|kwik dry|rapid dry|mold|restor/i;
export const PRICE_GROUPS = [
  { key: 'under200', label: 'Under $200',
    hint: 'Round one moved accounts paying $62 to $192 to $500 and most stayed. Optimized up to $500, set by contacts replying; below $62 was never tested.' },
  { key: 'clean200', label: '$200 plan, cleaning',
    hint: 'The group that left in round one: about 75% at $500. Asks up to +100%, set by contacts replying.' },
  { key: 'trades200', label: '$200 plan, trades',
    hint: 'Same plan and the same curve: once contacts replying are counted, being a cleaner does not change who leaves. Asks up to +100%, set by contacts replying.' },
  { key: 'tier262', label: '$213 to $499',
    hint: 'Round one lost about 10% of these at +40% to +90%. Asks up to +90%, set by contacts replying.' },
  { key: 'over500', label: '$500 to $799', defaultOff: true,
    hint: 'Not in round one. Each account starts at its 500+ model score (10% to 35% leave in 3 months with no rise) and the rise adds what it added for round one\'s $262+ accounts. Off by default; its row below shows what asking would do.' },
];
export function priceGroup(mrr, cleaning) {
  if (mrr < 200) return 'under200';
  if (mrr <= 212) return cleaning ? 'clean200' : 'trades200';
  return mrr < 500 ? 'tier262' : 'over500';
}
function curveAt(pts, x) {
  if (x <= 0) return pts[0][1];
  for (let i = 1; i < pts.length; i += 1) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    if (x <= x1) return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
  }
  const [x0, y0] = pts[pts.length - 2], [x1, y1] = pts[pts.length - 1];
  return Math.min(0.9, y1 + (y1 - y0) * (x - x1) / (x1 - x0));
}
// The account as the model sees it: group, band, usage (contacts replying a
// month), with texts sent kept for the list.
export function roundOneProfile(row, engagement) {
  const eng = engagement || {};
  const band = (eng.bandOf && (eng.bandOf.get(row.id) || (row.canonicalId && eng.bandOf.get(row.canonicalId)))) || 'unbanded';
  const own = eng.texts && (eng.texts.get(row.id) ?? (row.canonicalId ? eng.texts.get(row.canonicalId) : undefined));
  const texts = own ?? null;
  const ownUse = eng.replying && (eng.replying.get(row.id) ?? (row.canonicalId ? eng.replying.get(row.canonicalId) : undefined));
  const replying = ownUse ?? ROUND_ONE.bandUsage[band] ?? null;
  // With no company name the industry is unknown. On the $200 plan that is
  // priced as cleaning, the group that left in round one, so an unnamed
  // cleaner is never asked a trades price.
  // An account in the export has its industry read from the export's own
  // name, so only accounts outside it can be unknown.
  // From the 11 Nov export (second file) the industry is the export's own
  // classification, from the name and the texts sent, and it overrides the
  // name: cleaning is exactly the export's cleaning industries.
  const named = !!(row.name && String(row.name).trim());
  const flagged = !!(eng.cleaning && (eng.cleaning.has(row.id) || (row.canonicalId && eng.cleaning.has(row.canonicalId))));
  const fromExport = !!eng.cleaning && band !== 'unbanded';
  const industry = eng.industry ? (eng.industry.get(row.id) || (row.canonicalId && eng.industry.get(row.canonicalId)) || null) : null;
  const cleaning = industry ? flagged : flagged || (named ? CLEANING_RE.test(row.name) : fromExport ? false : null);
  const ageDays = eng.ageDays ? (eng.ageDays.get(row.id) ?? null) : null;
  // Round one's own accounts are not asked again (12 Nov 2026): they were told
  // a new price in September, and some (Gutter Now, Testerman's Pro Wash) are
  // still on the old one or a negotiated one, which a second ask two months on
  // would reopen.
  const excluded = (eng.excluded ? (eng.excluded.get(row.id) || (row.canonicalId && eng.excluded.get(row.canonicalId)) || null) : null)
    || (ROUND_ONE_TEST_IDS.has(row.id) || (row.canonicalId && ROUND_ONE_TEST_IDS.has(row.canonicalId))
      ? 'In round one: told a new price in September, not asked again' : null);
  const mrr = row.eopMrr ?? row.mrr ?? 0;
  const group = priceGroup(mrr, cleaning !== false);
  const risk500 = group === 'over500' && eng.risk500
    ? (eng.risk500.get(row.id) ?? (row.canonicalId ? eng.risk500.get(row.canonicalId) : undefined) ?? null) : null;
  return { mrr, band, texts, textsMeasured: own != null, replying, replyingMeasured: ownUse != null, ageDays, excluded, industry, cleaning: cleaning !== false,
    industryKnown: cleaning !== null, group, risk500, riskShift: risk500 != null ? riskShiftFor(risk500) : null };
}
// How sure round one is, for the confidence intervals (Josh, 11 Nov 2026;
// refit 12 Nov). Standard errors are the refit's own, on the 34 texting
// accounts: the $200 plan 1.38, contacts replying 1.245 per tenfold, the level
// off the plan at the reference account 1.12, and cleaning 1.45 (its estimate
// with replying in, +1.36, is left out but its uncertainty is kept). The shape
// term is half the gap, on the log-odds scale, between round one's smooth and
// cliff readings of the cleaning curve (8% / 3% at no rise, 22% / 13% at +50%,
// 48% / 40% at +100%).
// Drawn jointly (12 Nov 2026, Josh: "the confidence ranges are very wide"):
// the off-plan level at the reference account, the $200-plan effect and the
// contacts-replying effect come from the fit's own covariance, through this
// Cholesky factor. Drawn apart, as before, the plan's level carried 1.78 on the
// log-odds scale; the fit says 0.67, because the off-plan level and the plan
// effect are strongly opposed (correlation -0.88). Cleaning is out of the model
// and out of the draws, so both $200-plan groups have one curve and one range.
// The level draws build with the rise like engagement (none at no rise, full
// from +40%): round one measured churn after a rise, not without one.
export const ROUND_ONE_UNCERTAINTY = {
  se: { plan: 1.382, cleaning: 0, texts: 1.245, offPlan: 1.121 },
  chol: [[1.1211, 0, 0], [-1.2127, 0.6635, 0], [0.6637, -0.2309, 1.0277]],
  shape: [[0, 0.52], [0.25, 0.385], [0.5, 0.32], [0.75, 0.245], [1, 0.16], [1.5, 0]],
  level: 0.9,
};
const logit = p => Math.log(p / (1 - p));
const sigmoid = z => 1 / (1 + Math.exp(-z));
const shapeAt = x => curveAt(ROUND_ONE_UNCERTAINTY.shape, Math.max(0, x));
// The $500 to $799 accounts were not in round one. The 500+ model (Model C in
// the "Churn & Price-Increase Forecast Models" doc, 12 Nov 2026) scores each
// one's chance of leaving in three months with NO price change, fitted on 732
// $500+ accounts and 117 cancellations from 12 Aug to 11 Nov. So the score is
// the account's churn at no rise, and a rise adds what it added for round
// one's $262+ accounts on the log-odds scale: the $262+ curve is moved until
// it starts at the score.
export function riskShiftFor(risk) {
  return logit(risk) - logit(curveAt(ROUND_ONE.curves.tier262, 0));
}
// Repeatable random draws of round one's uncertain parts: one set of shifts
// per draw, the same set for every account, so totals carry the correlation.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normalFrom(rand) {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}
function gammaFrom(rand, k) {
  // Marsaglia and Tsang; k >= 1 here (counts plus one).
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x, v;
    do { x = normalFrom(rand); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}
export function betaFrom(rand, a, b) { const x = gammaFrom(rand, a); return x / (x + gammaFrom(rand, b)); }
const DRAW_CACHE = new Map();
export function churnDraws(n = 400, seed = 20261111) {
  const key = n + '|' + seed;
  if (DRAW_CACHE.has(key)) return DRAW_CACHE.get(key);
  const rand = mulberry32(seed);
  const [c0, c1, c2] = ROUND_ONE_UNCERTAINTY.chol;
  const out = Array.from({ length: n }, () => {
    const z = [normalFrom(rand), normalFrom(rand), normalFrom(rand)];
    return {
      off: c0[0] * z[0],
      plan: c1[0] * z[0] + c1[1] * z[1],
      texts: c2[0] * z[0] + c2[1] * z[1] + c2[2] * z[2],
      cleaning: 0,
      shape: rand() * 2 - 1, seed: Math.floor(rand() * 2 ** 31),
    };
  });
  DRAW_CACHE.set(key, out);
  return out;
}
export const quantile = (sorted, q) => {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
};
export const rangeOf = (values, level = ROUND_ONE_UNCERTAINTY.level) => {
  const s = [...values].sort((a, b) => a - b);
  return { low: quantile(s, (1 - level) / 2), high: quantile(s, 1 - (1 - level) / 2), median: quantile(s, 0.5) };
};

export function roundOneChurn(acc, price, { textsScale = 1, churnScale = 1, draw = null } = {}) {
  const x = price / acc.mrr - 1;
  // Engagement: per tenfold contacts replying a month (plus one), from the
  // reference account at 46. textsScale is the card's "counts half as much".
  const coef = (ROUND_ONE.logistic.log10Usage + (draw ? draw.texts : 0)) * textsScale;
  const usage = acc.replying != null
    ? coef * (Math.log10(Math.min(Math.max(acc.replying, 0), ROUND_ONE.usageMax) + 1) - Math.log10(ROUND_ONE.usageRef + 1)) : 0;
  let p;
  if (acc.group === 'under200') {
    // Round one's fit for accounts off the $200 plan. Every one of them got
    // +150% or more and the size of the rise did not predict leaving, so the
    // fit holds from +150%; a smaller rise ramps up to it from normal churn.
    // The level is the refit's off the plan at the reference account;
    // contacts replying move it from there.
    const base = 0.03;
    if (x <= 0) p = base;
    else {
      const L = ROUND_ONE.logistic;
      const z = L.intercept + L.log10Usage * Math.log10(ROUND_ONE.usageRef + 1) + (acc.cleaning ? L.cleaning : 0) + usage
        + (draw ? draw.off + (acc.cleaning ? draw.cleaning : 0) : 0);
      const fit = Math.max(base, sigmoid(z));
      p = base + (fit - base) * Math.min(1, x / 1.5);
    }
  } else if (acc.group === 'over500' && acc.riskShift != null) {
    // Starts at the 500+ model's score, which already reflects engagement
    // (contacts replying, age), so no usage shift. The level at no rise is
    // pinned by 732 accounts; what is uncertain is how much the rise adds.
    p = sigmoid(logit(curveAt(ROUND_ONE.curves.tier262, x)) + acc.riskShift
      + (draw ? draw.off * Math.min(1, Math.max(0, x) / 0.4) + draw.shape * (shapeAt(x) - shapeAt(0)) : 0));
  } else {
    let z = logit(curveAt(ROUND_ONE.curves[acc.group === 'over500' ? 'tier262' : acc.group], x));
    if (draw) {
      const level = draw.off + (acc.group === 'clean200' || acc.group === 'trades200' ? draw.plan : 0);
      z += level * Math.min(1, Math.max(0, x) / ROUND_ONE.usageRamp) + draw.shape * shapeAt(x);
    }
    p = sigmoid(z + usage * Math.min(1, Math.max(0, x) / ROUND_ONE.usageRamp));
  }
  return Math.min(0.95, p * churnScale);
}
export function roundOneAsk(acc, opts = {}) {
  const stay = why => ({ target: acc.mrr, asked: false, churn: roundOneChurn(acc, acc.mrr, opts),
    churnNow: roundOneChurn(acc, acc.mrr, opts), why });
  if (!(acc.mrr > 0)) return stay('Pays nothing');
  if (acc.excluded) return stay(acc.excluded);
  if (acc.band === 'dormant') return stay('Dormant: left alone');
  let target;
  let why = '';
  if (acc.group === 'under200' && acc.mrr < ROUND_ONE.underMinTested) return stay('Below what round one tested');
  {
    // Every price from now up to the tested limit, in $25 steps: +100% on the
    // $200 plan, +90% from $213, and $500 under $200 (round one's move).
    const top = acc.group === 'under200' ? ROUND_ONE.underTarget : acc.mrr * (1 + ROUND_ONE.maxUp[acc.group]);
    const grid = [acc.mrr];
    for (let p = Math.ceil(acc.mrr / ROUND_ONE.step) * ROUND_ONE.step; p <= top + 1e-9; p += ROUND_ONE.step) {
      if (p > acc.mrr) grid.push(p);
    }
    const rev = p => (1 - roundOneChurn(acc, p, opts)) * p;
    const base = rev(acc.mrr);
    const allowed = grid.filter(p => p === acc.mrr || roundOneChurn(acc, p, opts) <= ROUND_ONE.maxLeave);
    const best = Math.max(...allowed.map(rev));
    target = best > base
      ? Math.min(...allowed.filter(p => rev(p) - base >= ROUND_ONE.share * (best - base)))
      : acc.mrr;
    if (target > acc.mrr && rev(target) - base < ROUND_ONE.minGain) {
      return stay(`Not worth asking: adds under $${ROUND_ONE.minGain} a month after churn`);
    }
    const capped = allowed.length < grid.length && target === allowed[allowed.length - 1] && target > acc.mrr;
    if (target >= grid[grid.length - 1] && target > acc.mrr) why = acc.group === 'under200'
      ? 'At $500, the most round one tested under $200' : 'At the top of the tested range';
    if (capped) why = 'Held where leaving stays less likely than staying';
    if (target === acc.mrr) why = 'No rise pays: the customers it would lose cost more than it adds';
    if (acc.group === 'over500') why = acc.risk500 != null
      ? `500+ model: ${Math.round(acc.risk500 * 100)}% leave in 3 months with no rise` : 'Not in round one or the 500+ model';
    if (acc.group === 'clean200' && acc.industryKnown === false) why = 'No name in Stripe: priced as cleaning';
  }
  return { target, asked: target > acc.mrr, churn: roundOneChurn(acc, target, opts),
    churnNow: roundOneChurn(acc, acc.mrr, opts), why };
}

export const TRUST_PRESETS = [
  { key: 'fitted', label: 'Round one as fitted', defaultOn: true,
    blurb: 'The group curves and the usage effect as round one measured them.' },
  { key: 'halfTexts', label: 'Engagement counts half as much', textsScale: 0.5,
    blurb: 'The contacts-replying effect is strong (p = 0.01) but rests on 34 accounts. Narrows the asks between quiet and engaged accounts.' },
  { key: 'harsher', label: 'Half as many again leave', churnScale: 1.5,
    blurb: 'Every curve 50% higher, in case round one was a kind sample.' },
];

// What round two is worth: each account asked its own price.
export function roundTwo(data, {
  lowBand = 800, engagement = null, bands = null, groups = null, textsScale = 1, churnScale = 1,
} = {}) {
  const list = upgradeList(data, { lowBand, rule: 'account', engagement, textsScale, churnScale });
  const floors = priceFloors(data);
  if (!list || !floors) return null;
  const c = floors.components;
  const usage = { users: 2.2, light: 0.6, dormant: 0.05, unbanded: 1 };
  const runCost = (r, price) => c.software + c.hosting * (usage[r.band] ?? 1) + floors.variablePct * price;
  const contribution = (r, price, churn) => (1 - churn) * (price - runCost(r, price));

  const byGroup = Object.fromEntries(PRICE_GROUPS.map(g => [g.key,
    { ...g, n: 0, mrr: 0, asked: 0, lost: 0, gain: 0, contribution: 0, targets: [] }]));
  let asked = 0, lost = 0, gain = 0, contrib = 0;
  const askedRows = [];
  // The export's own industries, for the asked accounts in ticked groups.
  const byIndustry = {};
  // Cleaning businesses against everyone else, for the write-up at the top.
  const side = () => ({ asked: 0, mrr: 0, asks: 0, lost: 0, extra: 0, gain: 0 });
  const byCleaning = {};
  // Every group is costed whether or not it is ticked, so an unticked group
  // still shows what asking it would do; only ticked groups reach the totals.
  for (const r of list.low) {
    const g = byGroup[r.group];
    g.n += 1; g.mrr += r.mrr;
    g.ticked = !groups || groups.has(r.group);
    if (!r.viable || (bands && !bands.has(r.band))) continue;
    const dRev = (1 - r.churn) * r.target - (1 - r.churnNow) * r.mrr;
    const dCon = contribution(r, r.target, r.churn) - contribution(r, r.mrr, r.churnNow);
    g.asked += 1; g.lost += r.churn; g.gain += dRev; g.contribution += dCon; g.targets.push(r.target);
    if (!g.ticked) continue;
    asked += 1; lost += r.churn; gain += dRev; contrib += dCon;
    askedRows.push(r);
    const ind = r.industry || 'Not in the export';
    const bi = byIndustry[ind] = byIndustry[ind] || { industry: ind, asked: 0, lost: 0, gain: 0, mrr: 0, targets: [], rises: [] };
    bi.asked += 1; bi.lost += r.churn; bi.gain += dRev; bi.mrr += r.mrr; bi.targets.push(r.target); bi.rises.push(r.target / r.mrr - 1);
    const bg = byCleaning[r.group] = byCleaning[r.group] || { cleaning: side(), other: side() };
    const sd = bg[r.cleaning ? 'cleaning' : 'other'];
    sd.asked += 1; sd.mrr += r.mrr; sd.asks += r.target; sd.lost += r.churn; sd.extra += r.churn - r.churnNow; sd.gain += dRev;
  }
  const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
  for (const g of Object.values(byGroup)) {
    g.typical = median(g.targets);
    g.low = g.targets.length ? Math.min(...g.targets) : null;
    g.high = g.targets.length ? Math.max(...g.targets) : null;
  }
  const logosAfter = floors.paying.length - lost;
  const floorAfter = (floors.fixedPerMonth / logosAfter) / (1 - floors.variablePct);
  return {
    month: list.month, lowBand,
    eligible: list.low.length,
    offered: list.low.filter(r => r.viable).length,
    asked, lost, kept: asked - lost,
    change: gain, annual: gain * 12, contribution: contrib,
    before: floors.totalMrr, after: floors.totalMrr + gain,
    logosBefore: floors.paying.length, logosAfter,
    floorBefore: floors.allocatedFloor, floorAfter,
    belowFloor: askedRows.filter(r => r.target < floorAfter).length,
    overSix: askedRows.filter(r => r.target > 600).length,
    unnamedAsCleaning: askedRows.filter(r => r.why === 'No name in Stripe: priced as cleaning').length,
    byGroup: PRICE_GROUPS.map(g => byGroup[g.key]),
    // Averages throughout, so pays, ask and rise in a row agree: the rise is
    // the industry's asks over what the same accounts pay now.
    byIndustry: Object.values(byIndustry).map(b => {
      const asks = b.targets.reduce((x, y) => x + y, 0);
      return { ...b, typical: median(b.targets), averageAsk: asks / b.asked, averagePays: b.mrr / b.asked, rise: asks / b.mrr - 1 };
    })
      .sort((x, y) => y.gain - x.gain),
    usageMeasured: list.low.some(r => r.replyingMeasured),
    byCleaning,
  };
}

// ---- Tradeoff curves and the 12-month view (Josh, 11 Nov 2026: optimal
// amounts for each category, tradeoff curves by industry, engagement,
// relative and absolute increase, and 12 months of revenue after churn).

// A typical account in each price group: the group's median price on the
// list (groupMedianPrices), at a stated usage. These prices are the
// fallback when the list is not to hand; they were the medians on 11 Nov 2026.
export const TYPICAL = {
  clean200: { mrr: 200, label: '$200 plan, cleaning' },
  trades200: { mrr: 200, label: '$200 plan, trades' },
  tier262: { mrr: 350, label: '$213 to $499' },
  under200: { mrr: 100, label: 'Under $200' },
  over500: { mrr: 700, label: '$500 to $799' },
};
// The median price in each group among the accounts that could be asked
// (on the list, not dormant, not excluded), so "typical" is a named account
// price rather than a round number.
export function groupMedianPrices(data, { lowBand = 800, engagement = null } = {}) {
  const list = upgradeList(data, { lowBand, rule: 'account', engagement });
  const out = Object.fromEntries(Object.entries(TYPICAL).map(([k, v]) => [k, v.mrr]));
  if (!list) return out;
  for (const key of Object.keys(TYPICAL)) {
    const v = list.low.filter(r => r.group === key && r.band !== 'dormant' && !r.excluded && r.mrr > 2)
      .map(r => r.mrr).sort((a, b) => a - b);
    if (v.length) out[key] = v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  }
  return out;
}
// The median contacts replying a month in each group, among the same
// accounts, for charts that show each group's median account.
export function groupMedianUsage(data, { lowBand = 800, engagement = null } = {}) {
  const list = upgradeList(data, { lowBand, rule: 'account', engagement });
  const out = Object.fromEntries(Object.keys(TYPICAL).map(k => [k, ROUND_ONE.usageRef]));
  if (!list) return out;
  for (const key of Object.keys(TYPICAL)) {
    const v = list.low.filter(r => r.group === key && r.band !== 'dormant' && !r.excluded && r.mrr > 2 && r.replyingMeasured)
      .map(r => r.replying).sort((a, b) => a - b);
    if (v.length) out[key] = v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  }
  return out;
}
// Under $200, round one tested one move: to $500 from $62 to $192. What that
// move does to one account, by what it pays now, at a given engagement.
export function underMoveCurve(prices, { usage = ROUND_ONE.usageRef, cleaning = false } = {}, opts = {}) {
  return prices.map(p => {
    const acc = { mrr: p, group: 'under200', replying: usage, band: 'users', cleaning, industryKnown: true };
    const target = ROUND_ONE.underTarget;
    const churn = roundOneChurn(acc, target, opts), churnNow = roundOneChurn(acc, p, opts);
    return { price: p, target, churn, churnNow, gain: (1 - churn) * target - (1 - churnNow) * p };
  });
}
// Four levels of engagement, contacts replying a month: the 500+ model's
// "few replying" line, round one's median, and a quiet and a busy account.
export const USAGE_LEVELS = [
  { usage: 5, label: '5 replying a month' },
  { usage: 20, label: '20' },
  { usage: ROUND_ONE.usageRef, label: `${ROUND_ONE.usageRef} (round one's median)` },
  { usage: 150, label: '150' },
];
export const typicalAccount = (group, usage = ROUND_ONE.usageRef, mrr = TYPICAL[group].mrr) => ({
  mrr, group, replying: usage, band: 'users', cleaning: group === 'clean200', industryKnown: true,
});

// Churn and revenue kept for one account across a range of rises. Revenue
// kept is (1 + rise) x (1 - churn), as a share of what the account pays now,
// so 1.0 is break-even with changing nothing and no churn at all.
export function tradeoffCurve(acc, rises, opts = {}) {
  return rises.map(x => {
    const churn = roundOneChurn(acc, acc.mrr * (1 + x), opts);
    return { rise: x, churn, kept: (1 + x) * (1 - churn) };
  });
}

// The optimum for each group at each usage level, by the same rule as the
// list's asks, so the table and the list cannot disagree.
export function optimalAsks(opts = {}, prices = null) {
  const rows = [];
  for (const group of ['clean200', 'trades200', 'tier262', 'under200', 'over500']) {
    for (const lvl of USAGE_LEVELS) {
      const acc = typicalAccount(group, lvl.usage, (prices && prices[group]) || TYPICAL[group].mrr);
      const a = roundOneAsk(acc, opts);
      const keptNow = (1 - a.churnNow) * acc.mrr;
      const keptAsk = (1 - a.churn) * a.target;
      rows.push({ group, usage: lvl.usage, mrr: acc.mrr, target: a.target, rise: a.target / acc.mrr - 1,
        added: a.target - acc.mrr, churn: a.churn, churnNow: a.churnNow, gain: keptAsk - keptNow, why: a.why });
    }
  }
  return rows;
}

// Normal churn by price, for the 12-month view. Two readings (12 Nov 2026):
//
// 'year' (the default): follow every account paying under the band and 12
// months or older at a start month for a year, and take the share no longer
// paying 12 months later, pooled over the last few start months; the monthly
// rate is the one that compounds to it, 1 - (1 - lost)^(1/12). Josh asked
// whether losing half the revenue in a year was right: it was not. Of the
// accounts in these groups in Apr, Jul and Oct 2025, 59% to 65% were still
// paying a year later, where the month-by-month share (about 7% a month)
// compounds to 57% lost. The riskiest accounts leave first, so a group followed
// for a year loses less each month than the book's monthly share, which stays
// high only because new at-risk accounts keep reaching 12 months.
//
// 'month' (the old reading): the share of those accounts gone the next month,
// over the last six or twelve months. Kept as an option to compare.
//
// Cached per data set, band, window and reading: it scans every customer row.
//
// Round one's 36 test accounts are left out (12 Nov 2026): their leaving is
// what the rise curves already count, and in the last six months 12 of the 23
// $200-plan accounts gone were theirs, which put "normal" churn on that plan at
// 6.2% a month against 4.0% without them (3.4% in the year before the test).
// Stripe customer ids from first_round_price_increase_enriched.csv.
export const ROUND_ONE_TEST_IDS = new Set(('cus_Hqu1k1XInnV23a cus_HtyLHDV88bQbP3 cus_L2gMje0TmO4F9w cus_L2n6eY1Ow2iSC0 '
  + 'cus_LChTjIICuhgcpk cus_LDGRqz4ph6Cg5O cus_LEhZnSf7SBCatu cus_LFQnvaRi3NJ34b cus_LIaE7B9OQHfnfc cus_LV9w0UYlDyepBe '
  + 'cus_LYaDxiZ9KLn3Ds cus_LlOo8gPtFNqjTA cus_LxK9cjqXzwLeSx cus_MAiQkfujqc0vWK cus_MTVztSpOO7RExo cus_MYKmtQFIMqTw7B '
  + 'cus_MjyrfkVsmJ5UJU cus_MlnuTI8rbjQ0xZ cus_Mq3WCRQdPph4NF cus_NCV5nkb3hFUaGS cus_NGZrqijCo6z4UH cus_NN0FXEIuYcKJT6 '
  + 'cus_NP95Pk2lDX7mDj cus_NScjN6LB9iU901 cus_NVAgkQCAwagyBC cus_NkTBD8JEDF8eXH cus_Nu40WC8e6VoD1B cus_OaaxfQ5j3kzQfW '
  + 'cus_PC4MAnpf6BjEUN cus_Pp1RycoTNLrfoe cus_Pyp6XM6Q0uf68v cus_Q40n9fmfzMfR4O cus_RFUGrXTIHGraF3 cus_RlEukeDgtbIj4N '
  + 'cus_SVhDZ208pxCQKr cus_SekKic7jmkB77v').split(' '));
const BASELINE_CACHE = new WeakMap();
export function listBaselineChurn(data, { lowBand = 800, months = 6, method = 'year' } = {}) {
  const byData = BASELINE_CACHE.get(data) || new Map();
  BASELINE_CACHE.set(data, byData);
  const key = lowBand + '|' + months + '|' + method;
  if (!byData.has(key)) {
    byData.set(key, method === 'year' ? computeYearChurn(data, { lowBand, months }) : computeBaselineChurn(data, { lowBand, months }));
  }
  return byData.get(key);
}
// Year on year: the last `months` start months whose year has ended. The
// tally is scaled to distinct accounts (each account appears once per start
// month), so the ranges' draws are not made narrower by the overlap.
function computeYearChurn(data, { lowBand, months }) {
  const last = data.lastMonth;
  const firstPaid = new Map();
  const paid = new Map();
  for (const r of data.customers) {
    if (!r.active || !(r.eopMrr > 0)) continue;
    if (!firstPaid.has(r.id) || r.month < firstPaid.get(r.id)) firstPaid.set(r.id, r.month);
    paid.set(r.id + '|' + r.month, r.eopMrr);
  }
  const bucket = mrr => (mrr < 200 ? 'under200' : mrr <= 212 ? 'plan200' : mrr < 500 ? 'tier262' : 'over500');
  const raw = {};
  const starts = [];
  for (let k = 0; k < months; k += 1) {
    const start = monthAdd(last, -12 - k);
    let any = false;
    for (const [key, mrr] of paid) {
      const [id, month] = key.split('|');
      if (month !== start || mrr >= lowBand) continue;
      if (monthDiff(firstPaid.get(id), start) < 12) continue;
      if (ROUND_ONE_TEST_IDS.has(id)) continue;
      any = true;
      const b = bucket(mrr);
      raw[b] = raw[b] || { atRisk: 0, gone: 0 };
      raw[b].atRisk += 1;
      if (!paid.has(id + '|' + monthAdd(start, 12))) raw[b].gone += 1;
    }
    if (any) starts.push(start);
  }
  const n = Math.max(1, starts.length);
  const rate = {}, lostYear = {}, tally = {};
  let a = 0, g = 0;
  for (const [b, t] of Object.entries(raw)) {
    lostYear[b] = t.atRisk ? t.gone / t.atRisk : 0;
    rate[b] = 1 - Math.pow(1 - lostYear[b], 1 / 12);
    tally[b] = { atRisk: t.atRisk / n, gone: t.gone / n, accountYears: t.atRisk, goneYears: t.gone };
    a += t.atRisk; g += t.gone;
  }
  lostYear.all = a ? g / a : 0;
  rate.all = 1 - Math.pow(1 - lostYear.all, 1 / 12);
  return { rate, tally, months, method: 'year', lostYear, starts: starts.sort() };
}
function computeBaselineChurn(data, { lowBand, months }) {
  const all = [...new Set(data.customers.map(r => r.month))].sort();
  const last = data.lastMonth;
  const upto = all.filter(m => m <= last);
  const firstPaid = new Map();
  const paid = new Map();
  for (const r of data.customers) {
    if (!r.active || !(r.eopMrr > 0)) continue;
    if (!firstPaid.has(r.id) || r.month < firstPaid.get(r.id)) firstPaid.set(r.id, r.month);
    paid.set(r.id + '|' + r.month, r.eopMrr);
  }
  const bucket = mrr => (mrr < 200 ? 'under200' : mrr <= 212 ? 'plan200' : mrr < 500 ? 'tier262' : 'over500');
  const tally = {};
  for (const m of upto.slice(-months)) {
    const prev = monthAdd(m, -1);
    for (const [key, mrr] of paid) {
      const [id, month] = key.split('|');
      if (month !== prev || mrr >= lowBand) continue;
      if (monthDiff(firstPaid.get(id), prev) < 12) continue;
      if (ROUND_ONE_TEST_IDS.has(id)) continue;
      const b = bucket(mrr);
      tally[b] = tally[b] || { atRisk: 0, gone: 0 };
      tally[b].atRisk += 1;
      if (!paid.has(id + '|' + m)) tally[b].gone += 1;
    }
  }
  const rate = {};
  let a = 0, g = 0;
  for (const [b, t] of Object.entries(tally)) { rate[b] = t.atRisk ? t.gone / t.atRisk : 0; a += t.atRisk; g += t.gone; }
  rate.all = a ? g / a : 0;
  return { rate, tally, months, method: 'month' };
}
const baselineFor = (base, group) => base.rate[group === 'clean200' || group === 'trades200' ? 'plan200' : group] ?? base.rate.all;

// The accounts a scenario could touch: the list under the band, in the ticked
// bands and groups, never dormant.
function scenarioPool(data, { lowBand = 800, engagement = null, bands = null, groups = null, ...opts } = {}) {
  const list = upgradeList(data, { lowBand, rule: 'account', engagement, ...opts });
  if (!list) return null;
  // scope: every account in the ticked groups, asked or not, which is the
  // revenue the 12-month view follows.
  const scope = list.low.filter(r => !groups || groups.has(r.group));
  return { list, scope, pool: scope.filter(r => r.band !== 'dormant' && !r.excluded && r.mrr > 2
    && (!bands || bands.has(r.band))) };
}

// The list asked one rise for everyone, relative or absolute. Each account
// keeps its own churn curve, so the same rise costs cleaners more than trades.
export function portfolioCurve(data, { kind = 'relative', steps, ...rest } = {}) {
  const sp = scenarioPool(data, rest);
  if (!sp) return null;
  const opts = { textsScale: rest.textsScale ?? 1, churnScale: rest.churnScale ?? 1 };
  const profiles = sp.pool.map(r => ({ r, acc: { mrr: r.mrr, group: r.group, replying: r.replying, band: r.band,
    cleaning: r.cleaning, industryKnown: true, riskShift: r.riskShift } }));
  const points = steps.map(s => {
    let gain = 0, lost = 0, extra = 0;
    const byGroup = {};
    for (const { acc } of profiles) {
      const price = kind === 'relative' ? acc.mrr * (1 + s) : acc.mrr + s;
      const c1 = roundOneChurn(acc, price, opts), c0 = roundOneChurn(acc, acc.mrr, opts);
      const d = (1 - c1) * price - (1 - c0) * acc.mrr;
      gain += d; lost += c1; extra += c1 - c0;
      const g = byGroup[acc.group] = byGroup[acc.group] || { gain: 0, extra: 0 };
      g.gain += d; g.extra += c1 - c0;
    }
    return { step: s, gain, lost, extra, byGroup };
  });
  const best = points.reduce((a, b) => (b.gain > a.gain ? b : a), points[0]);
  return { kind, points, best, accounts: profiles.length };
}

// Every account asked, with its engagement set to one level (Josh, 12 Nov
// 2026: "as number of text messages increase what is the average increase for
// all customers for rev kept relative to the size of the rise ... toggle the
// industries to separate"; the model's engagement is contacts replying a month
// since the refit that day). The pool is chart 5's: everyone the card asks,
// each on its own group's curve at its own price; only engagement changes.
export const SWEEP_UNKNOWN = 'Not in the export';
export function sweepPool(data, rest = {}) {
  const sp = scenarioPool(data, rest);
  if (!sp) return null;
  const opts = { textsScale: rest.textsScale ?? 1, churnScale: rest.churnScale ?? 1 };
  const accounts = sp.pool.map(r => ({ industry: r.industry || SWEEP_UNKNOWN,
    acc: { mrr: r.mrr, group: r.group, replying: r.replying, band: r.band, cleaning: r.cleaning, industryKnown: true,
      riskShift: r.riskShift } }));
  const tally = new Map();
  for (const a of accounts) {
    const t = tally.get(a.industry) || { key: a.industry, n: 0, mrr: 0, cleaning: a.acc.cleaning };
    t.n += 1; t.mrr += a.acc.mrr; tally.set(a.industry, t);
  }
  return { opts, accounts, industries: [...tally.values()].sort((a, b) => b.n - a.n || a.key.localeCompare(b.key)) };
}
// Revenue kept against no rise, for the ticked industries together and, when
// split, each on its own: sum of (1 + rise)(1 - churn) x price over sum of
// (1 - churn at no rise) x price, so a line is the MRR-weighted average.
export function sweepLines(pool, { usage, rises, ticked = null, split = false, bestUpTo = 1 } = {}) {
  const lines = new Map();
  const line = (key, label) => lines.get(key) || lines.set(key, { key, label, n: 0, mrr: 0,
    num: rises.map(() => 0), den: 0, lost: rises.map(() => 0) }).get(key);
  for (const { industry, acc } of pool.accounts) {
    if (ticked && !ticked.has(industry)) continue;
    const a = { ...acc, replying: usage };
    const c0 = roundOneChurn(a, a.mrr, pool.opts);
    const c = rises.map(x => roundOneChurn(a, a.mrr * (1 + x), pool.opts));
    for (const l of split ? [line('all', 'All ticked'), line(industry, industry)] : [line('all', 'All ticked')]) {
      l.n += 1; l.mrr += a.mrr; l.den += (1 - c0) * a.mrr;
      rises.forEach((x, i) => { l.num[i] += (1 + x) * (1 - c[i]) * a.mrr; l.lost[i] += c[i]; });
    }
  }
  return [...lines.values()].map(l => {
    const points = rises.map((x, i) => ({ rise: x, kept: l.den ? l.num[i] / l.den : null,
      churn: l.n ? l.lost[i] / l.n : null, gain: l.num[i] - l.den }));
    // The best rise stays inside what round one tested (+100% on the $200 plan).
    const best = points.filter(p => p.rise <= bestUpTo + 1e-9).reduce((a, b) => (b.kept > a.kept ? b : a), points[0]);
    return { key: l.key, label: l.label, n: l.n, mrr: l.mrr, points, best };
  });
}

// The two-stage rollout (Josh, 12 Nov 2026: "a smaller 1st stage then a larger
// 2nd stage where we adjust on the first stage results"; "make a tab called
// upgrade plan"). Checked before it was built: sending a ladder of three ask
// sizes in each group taught no more about how leaving climbs with the rise
// than sending each account its own ask (the asks already span +13% to +100%
// on the $200 plan and +77% to +567% under $200, because they follow
// engagement) and lost more customers, so every account gets its own ask,
// rounded down to $50. What limits learning is how many leave, so stage 1 is
// drawn at random from every price-and-engagement cell, and the accounts held
// for stage 2 are the comparison group while stage 1 runs. The $500 to $799
// accounts were never tested: a pilot goes with stage 1 and the rest wait on it.
export const PLAN = {
  // Josh, 12 Nov 2026: "each stage will be 50 accounts ... jan 1 is the first one then mar 1 and that may be
  // higher than 50 depending on how jan 1 turns out. so that first 50 will be the most important."
  // Josh, 13 Nov 2026: stage 1 is the 20-customer platform pilot that goes with
  // the 1 Jan 10DLC and credit rises ("use the upgrade plan and rebuild the
  // upgrade list with diversity"), not 50.
  stage1Size: 20, stage2Size: 50, seed: 20261112, round: 50, draws: 400,
  // Stage 1 is split evenly over the four price groups (Josh, 12 Nov 2026: "just
  // make it even and diversified"): 5 each, every engagement level in a group
  // getting at least one before the rest go in proportion to size, and inside
  // each cell an industry not yet in stage 1 is taken first (Josh, 13 Nov:
  // "diversifying by usage and industry and current monthly sub price").
  stage1Groups: ['under200', 'plan200', 'tier262', 'over500'],
  // 30 days' notice before each start. Stage 1 starts 1 Jan, so notices go by 2 Dec (1 Dec leaves a day).
  // Stage 2 starts 1 Mar, so its notices go by 30 Jan (29 Jan, a Friday, leaves a day), and the stage 1
  // read-out has to come first: 26 Jan, 56 days after the notices, when most stage 1 accounts have had their
  // first bill at the new price. The second bills (February) confirm it before any third stage.
  dates: {
    notice1: '2026-12-01', notice1Latest: '2026-12-02', effective1: '2027-01-01', readout1: '2027-01-26',
    notice2: '2027-01-29', notice2Latest: '2027-01-30', effective2: '2027-03-01', readout2: '2027-03-26',
    notice3: '2027-04-01', effective3: '2027-05-01',
  },
  noticeDays: 30,
};
// Stripe S1 customers who bought credits (Stripe Sigma, Aug to Oct 2026; read 13
// Nov 2026). They get the 1 Jan credit rise, so stage 1 leaves them out and
// nobody gets a credit rise and a platform rise on the same day; later stages may
// still ask them.
export const CREDIT_BUYER_IDS = new Set('cus_G5YQmgOBamnCw3 cus_HtX1tDMVivvyAL cus_HxLCI8QOfIZcg0 cus_JbVw3py6dk1aFP cus_L7ypcPUB1VyJ71 cus_LChTjIICuhgcpk cus_LMtwZzVr5GPKMG cus_LQL9R1wfZ0ZpUH cus_LTGYIz5lg1u1xa cus_LV9w0UYlDyepBe cus_LcJtc11I4swtSJ cus_LhtonRVpb13ic4 cus_LlAmoVDKrA2BoS cus_Llh2NQP7kiGAlf cus_Ln7tyOkeCmmX2N cus_LpfSKitXWOtm4d cus_LrhtFR55jynlJu cus_Lt8mBrxaxoYrgo cus_LxK9cjqXzwLeSx cus_MJmJYPbgmiy2ZW cus_MlTtxkLd5Mb9Qo cus_MlnuTI8rbjQ0xZ cus_Mq3WCRQdPph4NF cus_N0v5H3VlwuVxik cus_N1fqriChDQSinO cus_NIthfnqrKfMsHV cus_NMbsvhuaqJa7UN cus_NRofWeS4UDioq8 cus_NSdRSaoiloGLJH cus_Ng1IGqn3S6t07u cus_NhZxm7p0s5i5o4 cus_NjSt2JvKX7qqZF cus_Njkmo8ZW2q3qoJ cus_NttVDnFUqkJvmL cus_Nu40WC8e6VoD1B cus_O0fus47oZoC6FW cus_O25PaNAzWFVS19 cus_O5vFRjldV1uPxW cus_O74WJnii9caySi cus_O8X3d6YgnNW8eB cus_O9aU4mahXPTuRs cus_OHWrkZX9fjVg8Q cus_OK77HhTKaifxgo cus_ONSjmyzj3OZRe3 cus_OPh4VvMcHeioZg cus_OQ53No0SsGwn0U cus_OS0se8HeNRebiy cus_OTYiIPiLMy4Bgc cus_OUZ5bWCWNcRe1K cus_OXGpEe667GQ8xe cus_OawUwgvQkuFdIf cus_Odw1qProfYCA43 cus_OjC8RzwGng85tg cus_OnMz2g8dkvKb4a cus_OvcIdgXcisyhUI cus_P04KuvlP5JIW0y cus_P5K3A2tj5kwtRy cus_P6Tm1AO6RbEnRJ cus_PEEjwKh600ecsI cus_PIodfuCCA1xsTW cus_PLnOXqCACfTsbF cus_PO2eoNXVr0QZkU cus_POnJoVOfc47OSC cus_POoGVfPQhNu8Kx cus_PQKVGP4bZmj6jb cus_PRk262UfSeUKof cus_PU56GMnsdGhobn cus_PUTiksAf0cAsv2 cus_Pgpbcy2LlnzJ4H cus_PicFJ07b7w6TY5 cus_Pie7CvTuzxQ3AD cus_Pj1xWPCAxj6tAJ cus_PjmF1QBa4QB9ws cus_Pjp7PrKcCLl7PA cus_Pk6zE4xbuCNUSC cus_Pk71NwppRvtm5b cus_PlHd70QXnTj769 cus_PobytUTgj3Yz44 cus_Pp1RycoTNLrfoe cus_PpTY20bYQZrp6S cus_PqYeIO4SJL7P4a cus_PrxQik4MYzJVkE cus_PwUdRmATSjeDa6 cus_Pyjqng4t7cv7XS cus_Pyo6pujiyjw4me cus_Q2BIxWdN0r4CLW cus_Q44mdDWg79fmXM cus_Q6Feonseo507JK cus_Q9HSjmlEgNP2ri cus_QCDRlebC7yEYtN cus_QCxMPlQbhhU11L cus_QN8w6WAxtaUWpV cus_QNXksQ56uiUjWg cus_QUYTDAVlD0E83t cus_QUYyaibLB2ny8T cus_QZ8JF46bqrwGMd cus_QcsjtfNG14NnkH cus_QeNFrOo6JOZ07X cus_Qhk6UmkReHgA8v cus_QpZXm9tlfy3LNr cus_Qt0VSVEVcshFOc cus_Qwi4E2zNbhaOar cus_R2Moha7wHLzPXC cus_R2fAUdwGGISOkv cus_R5MIuHNIxHdhTI cus_R8jYktb4vz4Ktc cus_RCPP46eH4PA92v cus_RFQTd6vFgWUQ9C cus_RFUGrXTIHGraF3 cus_RPtEvJgH0jQHWx cus_RY98Oa7bqkrig9 cus_Ra3FjmIs3T8TCB cus_RceIlXRB9foaNK cus_Rd7Co2WCxdZEZy cus_RfJCGx87DKJK5h cus_RiLsr8VVuBCgBR cus_Rj3lGBG763eUGG cus_RlMcxMBsxZFwHK cus_RnaTcemTo7JmqR cus_RnbDXRMw6D1V7x cus_RnbDxVHfDKhjmm cus_RnbELlQ60O5RnA cus_RnbEXmE7AngOWT cus_RnbFILXeuPY51d cus_RsN4WxJuCoWduG cus_RwTSwc1kGpVTDC cus_Rz7kkpsHlOmeqA cus_S0eO0NtV2dMiId cus_S11clxsakopJnh cus_SAhEXT6HbSxAh4 cus_SE5iLoS39S1yc8 cus_SGnJt7K9Skvpyp cus_SM08VgOQBdrD4B cus_SOD4dftcCFwOfh cus_SQSt6r5YlVjYK8 cus_SRGfRsg5VThvQU cus_SWAUNwGfuFralE cus_SWAUVBgzX3KTPA cus_SWAVZPfrUI3mp4 cus_SWAVn7iM7dsz8B cus_SXB30j3qdhmxBs cus_SXDroGlz9PIbn2 cus_SayvybXl79igMy cus_SbLkH2S4zCIhjW cus_Sdbj7u5AfnZ2AY cus_Sjuc9m7kM2vEKi cus_SmuSdAuvEEyaIe cus_Sn66QE5pRGsFhI cus_Sromx0XgjP2346 cus_SzdKX3304fReV7 cus_SzjAJSmvnPIgHN cus_T1uhkx8gnX5qXh cus_T3pDUhCS2ZMw78 cus_T7UWZOyr6bXJCW cus_TCmha78GYtJnJi cus_TKegN7ddOuZZgC cus_TOqK3uW3Ql3gHC cus_TPDqkSF5txap1J cus_TPyEXQF1SSSelh cus_TQHutqxGWfNTcI cus_TSI32O34gLo3l8 cus_TmTmGUGCdO8XwQ cus_TsQkAZyccNRaPP cus_TsR4hl1WRX75u8 cus_TuGIbCBVn7mJne cus_TxclSd9rv2EssW cus_U0FQkuJfUNpMey cus_U4kz3oLLPtp5gG cus_U5D64iewu2SzMn cus_U89qSPhmkWgdzm cus_UA4aEtdtH4JYGp cus_UJP2QYv6ri6Mfr cus_UNp2ivpfqnfLUZ cus_UeMUohw3L2M7nf cus_Ugw41gDTdDHpdY cus_UqffEEYRWxj5kQ cus_UsxNLhiGl86GsC cus_UxnRnVhNh03UqS'.split(' '));
export const PLAN_GROUPS = { under200: 'Under $200', plan200: '$200 plan', tier262: '$213 to $499', over500: '$500 to $799' };
export const planEngagement = u => (u == null ? 'unknown' : u < 20 ? 'quiet' : u < 50 ? 'middle' : 'engaged');
// Split n over cells in proportion to their size (largest remainder), never more than a cell holds.
function allocate(cells, n) {
  const total = cells.reduce((t, [, v]) => t + v.length, 0);
  if (!total || n <= 0) return new Map(cells.map(([k]) => [k, 0]));
  const want = Math.min(n, total);
  const q = new Map(cells.map(([k, v]) => [k, Math.min(v.length, Math.floor(want * v.length / total))]));
  let left = want - [...q.values()].reduce((t, v) => t + v, 0);
  const order = [...cells].sort((a, b) => (want * b[1].length / total % 1) - (want * a[1].length / total % 1));
  while (left > 0) {
    let moved = false;
    for (const [k, v] of order) { if (left > 0 && q.get(k) < v.length) { q.set(k, q.get(k) + 1); left -= 1; moved = true; } }
    if (!moved) break;
  }
  return q;
}
// Every non-empty cell gets one before the rest go in proportion to size.
function allocateSpread(cells, n) {
  const order = [...cells].filter(([, v]) => v.length).sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  const q = new Map(cells.map(([k]) => [k, 0]));
  let left = n;
  for (const [k] of order) { if (left > 0) { q.set(k, 1); left -= 1; } }
  if (left > 0) {
    const rest = allocate(order.map(([k, v]) => [k, v.slice(1)]), left);
    for (const [k, v] of rest) q.set(k, q.get(k) + v);
  }
  return q;
}
export function upgradePlan(data, { engagement = null, lowBand = 800, stage2Size = PLAN.stage2Size, stage1Size = PLAN.stage1Size } = {}) {
  const list = upgradeList(data, { lowBand, rule: 'account', engagement });
  if (!list) return null;
  const bands = new Set(['users', 'light', 'unbanded']);
  const gkey = g => (g === 'clean200' || g === 'trades200' ? 'plan200' : g);
  // Nobody billed on Chiirp AI (S2) is raised (Josh, 13 Nov 2026: "no one in s2
  // should be upgraded").
  const rows = list.low.filter(r => r.viable && bands.has(r.band) && r.target > r.mrr && !/S2/.test(r.source || ''))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const accOf = r => ({ mrr: r.mrr, group: r.group, replying: r.replying, band: r.band, cleaning: r.cleaning,
    industryKnown: true, riskShift: r.riskShift });
  const askOf = r => { const p = Math.floor(r.target / PLAN.round) * PLAN.round; return p > r.mrr ? p : r.target; };
  const rand = mulberry32(PLAN.seed);
  const cells = new Map();
  for (const r of rows) {
    const key = `${gkey(r.group)}|${planEngagement(r.replying)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(r);
  }
  for (const v of cells.values()) {
    for (let i = v.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [v[i], v[j]] = [v[j], v[i]]; }
  }
  const under = [...cells.entries()].filter(([k]) => !k.startsWith('over500|'));
  const over = [...cells.entries()].filter(([k]) => k.startsWith('over500|'));
  // Even over the price groups, then in proportion over each group's cells.
  const G = PLAN.stage1Groups;
  const groupSize = g => [...cells.entries()].filter(([k]) => k.startsWith(g + '|')).reduce((t, [, v]) => t + v.length, 0);
  const share = new Map(G.map((g, i) => [g, Math.floor(stage1Size / G.length) + (i < stage1Size % G.length ? 1 : 0)]));
  // A group too small for its share passes the rest on to the others.
  let spare = 0;
  for (const g of G) { const take = Math.min(share.get(g), groupSize(g)); spare += share.get(g) - take; share.set(g, take); }
  for (const g of G) { const room = groupSize(g) - share.get(g); const add = Math.min(room, spare); share.set(g, share.get(g) + add); spare -= add; }
  const q1 = new Map(), qp = new Map();
  for (const g of G) {
    const gc = [...cells.entries()].filter(([k]) => k.startsWith(g + '|'));
    for (const [k, v] of allocateSpread(gc, share.get(g))) (g === 'over500' ? qp : q1).set(k, v);
  }
  // Inside each cell, move the picks to the front: in the shuffled order, an
  // industry stage 1 has fewest of goes first (unknown industry last).
  const seenInd = new Map();
  for (const g of G) {
    for (const [k, v] of [...cells.entries()].filter(([key]) => key.startsWith(g + '|')).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const want = (g === 'over500' ? qp : q1).get(k) || 0;
      const chosen = [];
      const rest = [...v];
      for (let n = 0; n < want && rest.some(r => !CREDIT_BUYER_IDS.has(r.id)); n += 1) {
        // Credit buyers never go in stage 1; a named account goes before an unnamed one.
        const score = r => (CREDIT_BUYER_IDS.has(r.id) ? 1e6 : (r.industry ? (seenInd.get(r.industry) || 0) : 99) + (r.name ? 0 : 0.5));
        let best = 0;
        for (let i = 1; i < rest.length; i += 1) if (score(rest[i]) < score(rest[best])) best = i;
        const [r] = rest.splice(best, 1);
        chosen.push(r);
        if (r.industry) seenInd.set(r.industry, (seenInd.get(r.industry) || 0) + 1);
      }
      v.splice(0, v.length, ...chosen, ...rest);
      (g === 'over500' ? qp : q1).set(k, chosen.length);
    }
  }
  const pilotN = [...qp.values()].reduce((t, v) => t + v, 0);
  const seg = new Map();
  for (const [k, v] of under) v.forEach((r, i) => seg.set(r, i < q1.get(k) ? 's1' : 's2'));
  // Stage 2 takes every remaining account under $500, then, only if there was a
  // pilot, fills to its size with $500 to $799 accounts in a random order.
  const s2count = [...seg.values()].filter(s => s === 's2').length;
  let fill = pilotN > 0 ? Math.max(0, stage2Size - s2count) : 0;
  const restOver = [];
  for (const [k, v] of over) v.forEach((r, i) => { if (i < qp.get(k)) seg.set(r, 'p1'); else restOver.push(r); });
  for (let i = restOver.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [restOver[i], restOver[j]] = [restOver[j], restOver[i]]; }
  for (const r of restOver) { seg.set(r, fill > 0 ? 'x2' : 'later'); if (fill > 0) fill -= 1; }

  // Leaving over the read-out window: what the rise adds (the model) plus each
  // group's measured normal churn over the same months (year on year).
  const base = listBaselineChurn(data, { lowBand, months: 6 });
  const readMonths = (Date.parse(PLAN.dates.readout1) - Date.parse(PLAN.dates.notice1)) / 86400000 / 30.44;
  const normalOver = g => 1 - Math.pow(1 - baselineFor(base, g), readMonths);
  const items = rows.map(r => {
    const a = accOf(r), ask = askOf(r);
    const c1 = roundOneChurn(a, ask), c0 = roundOneChurn(a, r.mrr), normal = normalOver(r.group);
    const s = seg.get(r);
    return { r, acc: a, group: gkey(r.group), eng: planEngagement(r.replying), seg: s,
      stage: s === 's1' || s === 'p1' ? 'stage1' : s === 's2' || s === 'x2' ? 'stage2' : 'later',
      ask, rise: ask / r.mrr - 1, c1, c0, normal, window: Math.min(1, Math.max(0, c1 - c0) + normal),
      gain: (1 - c1) * ask - (1 - c0) * r.mrr };
  });
  const KEYS = ['s1', 'p1', 'stage1', 's2', 'x2', 'stage2', 'later'];
  const keysOf = x => [x.seg, x.stage].filter((k, i, a) => a.indexOf(k) === i);
  const stats = Object.fromEntries(KEYS.map(k => {
    const v = items.filter(x => keysOf(x).includes(k));
    return [k, { n: v.length, mrr: v.reduce((t, x) => t + x.r.mrr, 0), asks: v.reduce((t, x) => t + x.ask, 0),
      gain: v.reduce((t, x) => t + x.gain, 0), extra: v.reduce((t, x) => t + x.c1 - x.c0, 0),
      normal: v.reduce((t, x) => t + x.normal, 0), window: v.reduce((t, x) => t + x.window, 0) }];
  }));
  // "seen": round one's doubts and chance together. "chance": the model's own
  // figures and chance alone, which is what stage 1 tests, so it sets the triggers.
  const sim = Object.fromEntries(KEYS.map(k => [k, { gain: [], seen: [], chance: [] }]));
  const coin = mulberry32(PLAN.seed + 1);
  for (const d of churnDraws(PLAN.draws, PLAN.seed)) {
    const t = Object.fromEntries(KEYS.map(k => [k, { gain: 0, seen: 0 }]));
    for (const x of items) {
      const c1 = roundOneChurn(x.acc, x.ask, { draw: d }), c0 = roundOneChurn(x.acc, x.r.mrr, { draw: d });
      const g = (1 - c1) * x.ask - (1 - c0) * x.r.mrr, gone = coin() < Math.min(1, Math.max(0, c1 - c0) + x.normal);
      for (const k of keysOf(x)) { t[k].gain += g; if (gone) t[k].seen += 1; }
    }
    for (const k of KEYS) { sim[k].gain.push(t[k].gain); sim[k].seen.push(t[k].seen); }
  }
  for (let i = 0; i < 4000; i += 1) {
    const n = Object.fromEntries(KEYS.map(k => [k, 0]));
    for (const x of items) if (coin() < x.window) for (const k of keysOf(x)) n[k] += 1;
    for (const k of KEYS) sim[k].chance.push(n[k]);
  }
  for (const k of KEYS) {
    const seen = [...sim[k].seen].sort((a, b) => a - b), chance = [...sim[k].chance].sort((a, b) => a - b);
    stats[k].gainRange = rangeOf(sim[k].gain);
    stats[k].seen = { low: quantile(seen, 0.05), high: quantile(seen, 0.95) };
    stats[k].chance = { low: quantile(chance, 0.05), high: quantile(chance, 0.95), median: quantile(chance, 0.5) };
  }
  const cellRows = [...cells.keys()].sort().map(key => {
    const [group, eng] = key.split('|');
    const v = items.filter(x => x.group === group && x.eng === eng);
    return { group, eng, n: v.length, first: v.filter(x => x.stage === 'stage1').length,
      second: v.filter(x => x.stage === 'stage2').length, later: v.filter(x => x.stage === 'later').length,
      pays: v.reduce((t, x) => t + x.r.mrr, 0) / v.length, ask: v.reduce((t, x) => t + x.ask, 0) / v.length,
      leave: v.reduce((t, x) => t + x.window, 0) / v.length };
  });
  return { month: list.month, items, stages: stats, cells: cellRows, normalRate: base.rate, pilot: pilotN, stage2Size, share,
    under500: under.reduce((t, [, v]) => t + v.length, 0), over500: over.reduce((t, [, v]) => t + v.length, 0) };
}

// ---- The 10DLC and credit price proposals (Josh, 12 Nov 2026: "make a tab
// about the 10 dlc and one about the credit charge increase"). Snapshots of
// the two Drive sheets behind the 6 Nov proposal to Ryan, Taylor and Alicia:
// "10DLC and Credit Price Increase Proposal (Nov 2026)" (Summary, 10DLC
// Collections, Kevin Handoff tabs, read 12 Nov 2026) and "Credit Price
// Increase Model" (Dashboard, Verification, Audit, Volume loss tabs). Totals
// and tier figures only: the sheets hold the per-account detail.
export const DLC_PLAN = {
  asOf: '2026-11-12',
  feeNow: 12, feeNew: 20, newFrom: '2027-01-01', tcrMonthly: 10, tcrBrand: 4.5,
  year: { paidTcr: 142301.50, collected: 106873.84, monthly: 94538.84, oneTime: 12335 },
  perMonth: { tcr: 11858, collectedAll: 8906, collectedMonthly: 7878 },
  coverage: [
    { when: 'Today', all: 0.75, monthly: 0.66 },
    // Recomputed 16 Nov 2026 on the 277 campaigns billed from 12 Nov (not the
    // 290 in the export) and $15 on 888: (monthly fees + new revenue after the
    // haircut) over TCR's cost less the 76 cancelled campaigns. Goettl's 2 added
    // at $15 (16 Nov) is +$5 a month and leaves both at 1.29 / 1.20.
    { when: 'After billing the unbilled campaigns and cancelling unused ones', all: 1.07, monthly: 0.98 },
    // Josh, 17 Nov 2026: "make $20 the plan". At $20: $18,306 collected ($17,323 monthly fees) over
    // TCR's $11,098 after the 76 cancellations = 1.65 / 1.56.
    { when: 'After $20 from 1 Jan 2027', all: 1.65, monthly: 1.56 },
  ],
  salesTax: 0.07, // TCR adds sales tax from 1 Jan 2027 (opted in); 7% is an assumption.
  haircut: 0.10,
  steps: [
    // Josh, 16 Nov 2026: the non-payers were upgraded +$12 (done 12 Nov); on
    // 1 Jan every billed campaign goes from $12 to $15. The export's two steps
    // (114 in Chiirp + 176 in Stripe = 290) were done as one, in Stripe, on the
    // 277 campaigns left after the review.
    { step: 'Bill the campaigns nobody was charged for: the $12 line on 274 Stripe subscriptions', campaigns: 277, billable: 277,
      perMonth: 2992, owner: 'Josh (signed off by Taylor Roberts)', status: 'Done 12 Nov; each starts at its next renewal, all by 12 Dec' },
    { step: 'Switch the toggle on (already billed in Stripe)', campaigns: 14, billable: 14, perMonth: 0, owner: 'Kevin', status: 'To do (Kevin)' },
    { step: 'Cancel unused campaigns with TCR (cost saved)', campaigns: 76, billable: 76, perMonth: 760, owner: 'To assign',
      status: '24 by early Dec, 52 by early Feb' },
    // 613 billed before 12 Nov + 277 billed from 12 Nov = 890, Goettl's 2 included
    // (Josh, 16 Nov 2026: Goettl goes up too). 890 x $8 x 0.9 = $6,408 at $20 (Josh, 17 Nov 2026: "make $20
    // the plan"; it was 890 x $3 x 0.9 = $2,403 at $15).
    { step: 'Raise $12 to $20 on every billed campaign from 1 Jan', campaigns: 890, billable: 890, perMonth: 6408, owner: 'Leadership',
      status: 'From 1 Jan; signed off by Ryan Fenn 17 Nov' },
  ],
  totalPerMonth: 10160, // 6,155 at $15, + $4,005 for $20
  // $20 against the earlier $15 plan (Josh, 17 Nov 2026: "if 10 dlc went from 12 to 20 give me those numbers",
  // then "make $20 the plan"). Same 890 billed campaigns and 10% haircut: $6,408 at $20 vs $2,403 at $15.
  // Collected from 1 Jan, all fees: $18,306 at $20, $14,301 at $15 ($17,323 / $13,318 monthly fees), against
  // TCR's $11,098 after the 76 cancellations, before its sales tax. $20 beats $15 unless over 25% of billed
  // campaigns drop.
  alt15: { fee: 15, raise: 2403, total: 6155, collected: 14301, monthly: 13318, planCollected: 18306, planMonthly: 17323, cost: 11098,
    breakEvenLoss: 0.25 },
  buckets: { total: 1015, billed: 613, unbilled: 290, cancel: 76, review: 36 },
  notPaying: { total: 54, chase: 11, collectOrCut: 7, trialing: 3, cancelCandidates: 33 },
  october: { campaigns: 570, paid: 6668.23, expected: 613 * 12, gap: 687.77, unpaidLines: 39, unpaid: 466, freeCampaigns: 14, givenAway: 173.48, notInvoiced: 4 },
  cancelTiming: { within30: 24, oneToThree: 52 }, // live sheet, 16 Nov 2026 (was 28 / 48 on 12 Nov)
  review: { done: 154, of: 492, kevin: 4, cancelToSubmit: 83, cancelSubmitted: 0 },
  handoff: { campaigns: 277, clients: 274 },
  // 12 Nov 2026: turning on the Chiirp toggle does not change Stripe billing
  // (tested on one account), so the $12 line went onto all 274 subscriptions
  // through the Stripe API instead, starting at each next renewal (by 12 Dec).
  billing: { on: '2026-11-12', campaigns: 277, customers: 274, perMonth: 277 * 12, by: '2026-12-12',
    signedOff: { by: 'Taylor Roberts', on: '2026-11-12' }, reviewed: { by: 'Zeus Acosta and Alicia Schmaling', on: '2026-11-11' } },
  stillTexting: { campaigns: 31, ifBilled: 335 },
  noRaise: 'Goettl (7 accounts sharing 2 TCR campaigns) goes to $20 with everyone else (decided 16 Nov 2026).',
  timeline: [
    ['Wed 11 Nov 2026', 'Zeus and Alicia finish the campaign review (due date; see progress above)'],
    ['After their approval', 'Kevin starts billing the unbilled campaigns: the handoff list has 277 campaigns for 274 clients'],
    ['By 1 Dec 2026', 'Tell customers by in-Chiirp message that 10DLC goes from $12 to $20 a month on 1 January'],
    ['Early Dec 2026', 'Cancel with TCR the 24 unused campaigns whose terms end within 30 days'],
    ['Fri 1 Jan 2027', '$20 a month starts on every billed campaign; TCR starts adding sales tax'],
    ['Early Feb 2027', 'The other 52 unused campaigns are out of their TCR terms; all 76 saved'],
  ],
};
// Checklists for the plan pages (Josh, 12 Nov 2026: "make a checklist of the
// plan pages so we can check off parts of the plan ... include who signed off
// on each step"). A step with `done` is recorded here as done, for everyone;
// the rest can be ticked in each person's browser. `signoff` names who
// approved a step and when; `needsSignoff` marks a step that still needs one.
// Recorded sign-offs: Zeus Acosta and Alicia Schmaling reviewed and okayed the
// 10DLC campaigns on 11 Nov 2026 (Josh); Taylor Roberts approved billing the
// 277 unbilled campaigns on 12 Nov 2026 at 3:33 pm (Slack DM, "You're good to
// go"), and the $12 line went onto all 274 subscriptions that day. Owners
// (Josh, 12 Nov 2026): credits are Taylor Roberts and Kevin, told to customers
// by an in-Chiirp message, then $2 per 100 credits going forward; 10DLC's $15
// is Taylor's sign-off, told by in-Chiirp message (Josh, 13 Nov; was email), and Product (Kevin and Taylor) sets new
// Stripe subscriptions to $15 from 1 Jan.
export const PLAN_CHECKLISTS = {
  plan: [
    // Done before this plan (Josh, 12 Nov 2026: "include the main check boxes
    // for what was already done including the past august upgrade analysis").
    { id: 'plan-r1', step: 'Round one, the August price test: 36 accounts moved to a $500 base ($512 on the $200 plan)',
      done: '2026-08-01', doneLabel: 'Aug 2026', note: 'New prices from September' },
    { id: 'plan-list0', step: 'Upgrade list built: every account under $800 and 12 months or older, with the price to ask', owner: 'Josh', done: '2026-09-21' },
    { id: 'plan-r1-results', step: 'Round one results analysed: 15 of 36 left; the $200 plan decided most of it', owner: 'Josh', done: '2026-11-11' },
    { id: 'plan-asks', step: "Round two asks set: each account priced on round one's curves; already-raised and migrated accounts excluded",
      owner: 'Josh', done: '2026-11-11' },
    { id: 'plan-model', step: 'Churn model refit with the forecast models: contacts replying, every group optimized, the 500+ model as no-rise churn',
      owner: 'Josh', done: '2026-11-12' },
    { id: 'plan-check', step: 'All 347 accounts checked one by one; round-one accounts kept out of round two', owner: 'Josh', done: '2026-11-12' },
    { id: 'plan-rollout', step: 'Rollout set: 50 accounts from 1 Jan, 50 or more from 1 Mar', owner: 'Josh', done: '2026-11-12' },
    { id: 'plan-twenty', step: 'Stage 1 cut to 20, the platform pilot beside the 1 Jan 10DLC and credit rises: 5 per price group, every engagement level, spread over industry; nobody on Chiirp AI, no credit buyers', owner: 'Josh', done: '2026-11-13' },
    { id: 'plan-refit', step: 'Refit the model counting only "paid the new price" as accepted', owner: 'Josh', due: '2026-11-30' },
    { id: 'plan-list', step: 'Stage 1 replaced by the Jan 1 platform pilot: 60 accounts, +20%, +30% or +60%, capped (Jan 1 proposal tab)', owner: 'Josh', done: '2026-11-13', note: 'Josh, 16 Nov: the Jan 1 tab is the plan' },
    { id: 'plan-testerman', step: "Decide Testerman's Pro Wash's second subscription", owner: 'Josh', due: '2026-11-30' },
    { id: 'plan-notice-text', step: 'Write the price-change notice', owner: 'Josh', done: '2026-11-13', note: 'The pilot notice, on the Jan 1 tab' },
    { id: 'plan-approve1', step: 'Sign-off on the stage 1 accounts, asks and notice', owner: 'Leadership', due: '2026-11-30', needsSignoff: true },
    { id: 'plan-stripe1', step: 'Schedule each stage 1 price in Stripe from the first bill on or after 1 Jan (no part-month charges)', due: '2026-11-30' },
    { id: 'plan-notices1', step: 'Send stage 1 notices (30 days; 2 Dec is the last day)', due: '2026-12-01' },
    { id: 'plan-start1', step: 'Stage 1 prices take effect', due: '2027-01-01' },
    { id: 'plan-log', step: 'Log every reply, cancellation, negotiation and failed payment in the plan CSV', due: '2027-01-25' },
    { id: 'plan-readout1', step: 'Stage 1 read-out against the trigger', due: '2027-01-26' },
    { id: 'plan-refit2', step: 'Refit on round one and stage 1; set the stage 2 size and asks', owner: 'Josh', due: '2027-01-28' },
    { id: 'plan-approve2', step: 'Sign-off on stage 2', owner: 'Leadership', due: '2027-01-28', needsSignoff: true },
    { id: 'plan-notices2', step: 'Send stage 2 notices (30 Jan is the last day)', due: '2027-01-29' },
    { id: 'plan-second', step: "Confirm stage 1's second bills at the new price", due: '2027-02-28' },
    { id: 'plan-start2', step: 'Stage 2 prices take effect', due: '2027-03-01' },
    { id: 'plan-readout2', step: 'Stage 2 read-out', due: '2027-03-26' },
  ],
  dlc: [
    { id: 'dlc-goettl', step: 'Goettl (7 accounts sharing 2 campaigns): kept out of the 12 Nov billing step; goes to $20 on 1 January with everyone else (decided 16 Nov)', owner: 'Josh', done: '2026-11-16' },
    { id: 'dlc-review', step: 'Review every campaign and set the exclusions', owner: 'Zeus Acosta and Alicia Schmaling',
      signoff: { by: 'Zeus Acosta and Alicia Schmaling', on: '2026-11-11' }, done: '2026-11-11' },
    { id: 'dlc-list', step: "List the campaigns that should pay $12 but don't: 277 campaigns, 274 customers (live subscription, paid before, Zeus's exclusions applied)",
      owner: 'Josh', done: '2026-11-12' },
    { id: 'dlc-signoff', step: 'Sign-off to bill them $12 a month', signoff: { by: 'Taylor Roberts', on: '2026-11-12' }, done: '2026-11-12' },
    { id: 'dlc-bulk', step: 'Add the $12 10DLC line to all 274 Stripe subscriptions (no part-month charge; each starts at its next renewal)',
      owner: 'Josh', signoff: { by: 'Taylor Roberts', on: '2026-11-12' }, done: '2026-11-12', note: 'First charge invoiced the same day' },
    { id: 'dlc-renewals', step: 'Every one of the 274 renewed with the $12 line; follow up failed payments', due: '2026-12-12' },
    { id: 'dlc-email', step: 'In-Chiirp message to customers that 10DLC goes from $12 to $20 a month on 1 January (not sent yet; 30 days\' notice, 2 Dec at the latest)',
      due: '2026-12-01' },
    { id: 'dlc-kevin', step: "Kevin's list: 4 campaigns not billed that should be", owner: 'Kevin' },
    { id: 'dlc-stop', step: 'Stop billing the 1 Stripe 10DLC line with no campaign', owner: 'Kevin' },
    { id: 'dlc-texting', step: 'Decide on the 31 campaigns still texting with no live subscription: bill or cut off', owner: 'Account managers' },
    { id: 'dlc-nonpay', step: 'Chase the 11 non-paying balances; collect or cut off the other 7', owner: 'Account managers' },
    { id: 'dlc-cancel1', step: 'Cancel with TCR the 24 unused campaigns whose terms end within 30 days (some are already cancelled: TCR bills for up to 3 months after a cancellation)', due: '2026-12-01' },
    // Josh, 17 Nov 2026: "ryan fenn signed off today".
    { id: 'dlc-approve15', step: 'Sign-off on $20 from 1 January', owner: 'Ryan Fenn', signoff: { by: 'Ryan Fenn', on: '2026-11-17' }, done: '2026-11-17' },
    { id: 'dlc-raise', step: 'Move every billed campaign to $20 in Stripe from 1 January (890, including Goettl\'s 2)',
      owner: 'Product (Kevin and Taylor)', due: '2026-12-31' },
    { id: 'dlc-new15', step: 'Make every new Stripe subscription created from 1 January use the $20 10DLC price', owner: 'Product (Kevin and Taylor)',
      due: '2027-01-01' },
    { id: 'dlc-start15', step: '$20 starts; TCR starts adding sales tax', due: '2027-01-01' },
    { id: 'dlc-cancel2', step: 'Cancel the other 52 unused campaigns as their terms end', due: '2027-02-01' },
  ],
  credit: [
    { id: 'cr-proposal', step: 'Send the proposal to Ryan Fenn, Taylor Roberts and Alicia Schmaling', owner: 'Josh', done: '2026-11-06' },
    { id: 'cr-shared', step: 'Shared-billing check: every group of accounts paying on one card or bank account gets one credit rate (Goettl\'s 8 and Steam Master\'s 7 at +25%; 07_FL moved into Steam Master; Goettl\'s High Desert Mechanical, on its own card, is priced on its own)', owner: 'Josh', done: '2026-11-16' },
    { id: 'cr-tenpct', step: 'Correct the 6 Nov follow-up: $17,422 assumes no lost volume ($11,063 with 10% less)', owner: 'Josh', done: '2026-11-16', note: 'In the final proposal message, 16 Nov' },
    // Josh, 17 Nov 2026: Ryan Fenn "signed off on all of it today" (10DLC, credits, anniversary increases), as proposed.
    { id: 'cr-hold', step: 'Decide: hold the 19 accounts already on newer pricing (recommended) or raise them too',
      owner: 'Taylor Roberts and Kevin', signoff: { by: 'Ryan Fenn', on: '2026-11-17' }, done: '2026-11-17', note: 'Held, as proposed' },
    { id: 'cr-contracts', step: 'Check signed agreements for a fixed credit price among the top-tier customers', owner: 'Taylor Roberts and Kevin',
      due: '2026-11-25' },
    { id: 'cr-approve', step: 'Sign-off on the tiers (special pricing)', owner: 'Taylor Roberts and Kevin', signoff: { by: 'Ryan Fenn', on: '2026-11-17' }, done: '2026-11-17' },
    { id: 'cr-prices', step: 'Set each customer\'s new credit price in Chiirp and Stripe, to start 1 January', owner: 'Taylor Roberts and Kevin',
      due: '2026-11-30' },
    { id: 'cr-notices', step: 'In-Chiirp message to every affected customer about their new credit price (not sent yet; 30 days\' notice, 2 Dec at the latest)',
      owner: 'Taylor Roberts and Kevin', due: '2026-12-01' },
    { id: 'cr-pilot', step: 'Keep the 9 platform-pilot accounts that buy credits on their current credit price until the pilot read-out (Josh, 13 Nov)', owner: 'Taylor Roberts and Kevin', due: '2027-01-01' },
    { id: 'cr-start', step: 'New credit prices take effect', due: '2027-01-01' },
    { id: 'cr-pilot-end', step: 'Move the 9 platform-pilot accounts to their new credit price after the read-out', owner: 'Taylor Roberts and Kevin', due: '2027-02-01' },
    { id: 'cr-standard', step: 'Charge $2 per 100 credits (2 cents a credit, double the legacy $1 per 100) going forward, except the 50 biggest buyers ($1.25 and $1.50 per 100)', owner: 'Product (Kevin and Taylor)',
      due: '2027-01-01' },
    { id: 'cr-recharge', step: 'Confirm that auto-recharge firing several times within seconds is intended', owner: 'Product (Kevin and Taylor)' },
    { id: 'cr-future', step: 'Consider future credit increases, re-ranking the tiers on trailing 3-month spend' },
  ],
  jan1: [
    { id: 'j1-options', step: 'Compare: 10DLC + credits + a platform pilot, against a platform rise only', owner: 'Josh', done: '2026-11-13' },
    // Josh, 17 Nov 2026: drop the 60-account pilot; raise every account at its anniversary within its contract, testing three rates.
    { id: 'j1-anniv', step: 'Platform: every account goes up once a year at its anniversary, within its contract. Wave 1 (January) and Wave 2 (February) test three rates: +10%, +20% or +30% with no cap, +4.5%, +5.5% or +6.5% under the 7% cap; dormant accounts left out', owner: 'Josh', done: '2026-11-17' },
    { id: 'j1-contracts', step: 'Contract rules by start date: before 15 May 2024 no contract; to 1 Jun 2025 60 days\' notice, no cap; after that 30 days\' notice, 7% cap. Term from HubSpot, 12 months if blank; month-to-month only at the 12-month point', owner: 'Josh', done: '2026-11-17' },
    { id: 'j1-partners', step: 'Ask Ryan P and Justin which partners or affiliates have referral terms that block a price increase at renewal', owner: 'Josh', due: '2026-11-20' },
    { id: 'j1-owners', step: 'Zeus checks the Wave 1 and Wave 2 lists (Who, churn likelihood, verdict in the sheet)', owner: 'Zeus Acosta', due: '2026-11-20' },
    { id: 'j1-approve', step: 'CEO sign-off: 10DLC, the credit tiers, and the anniversary increases (meeting 17 Nov)', owner: 'CEO', signoff: { by: 'Ryan Fenn', on: '2026-11-17' }, done: '2026-11-17' },
    { id: 'j1-faq', step: 'FAQ for the support team on the three changes', owner: 'Zeus Acosta', due: '2026-11-25' },
    { id: 'j1-send', step: 'Send every notice at once on 1 Dec: 10DLC and credits by in-Chiirp message, each Wave 1 and Wave 2 account by email with its new price and date', due: '2026-12-01' },
    { id: 'j1-stripe', step: 'Set each Wave 1 and Wave 2 Stripe subscription schedule the day its notice goes out', owner: 'Josh or Product (Kevin and Taylor)', due: '2026-12-01' },
    { id: 'j1-start', step: '10DLC and credits take effect; Wave 1 accounts go up on their January anniversaries', due: '2027-01-01' },
    { id: 'j1-feb', step: 'Wave 2 goes up: the 60-day contracts renewing in January on 1 Feb, the rest on their February anniversaries', due: '2027-02-01' },
    { id: 'j1-log', step: 'Log notice, schedule, first bill paid, cancellations and negotiations for each wave account in the sheet', owner: 'Josh', due: '2027-02-28' },
    { id: 'j1-readout', step: 'Read Wave 1 (early March): cancellations and failed payments by rate and trade; set the rates for later anniversaries', owner: 'Josh', due: '2027-03-05' },
  ],

};
// Shared billing (Josh, 16 Nov 2026: "make sure they all get upgraded the
// same"): 07_FL ($67 a month of credits) pays on Steam Master's card and is
// Dave's seventh location, so it moves from its own +100% into Steam Master's
// +25%: top tier now $30,427 -> $36,709 (+$6,282), 51 and up 107 companies at
// $8,973 -> $16,847 (+$7,873), total +$17,422 (was +$17,472). The stress,
// break-even and held figures are recomputed on the same tiers. Losing the top
// 4 companies (Five Star, Steam Master, Goettl, CaterSquad) now erases it.
// HSMH referrals (Josh, 17 Nov 2026: "exclude upgrading those"): Moss Mechanical ($166.67 a month of credits),
// Torq Electricians ($33.33) and McCullough Solutions on Chiirp AI ($221.67) stay at $1 per 100: $421.67 of
// +100% spend not raised. 51 and up: +$7,451; total +$17,000 (was +$17,422); company counts unchanged (they include
// held accounts, as the model's Dashboard does). Stress, break-even, next 12 months and losing the top buyer are
// recomputed the same way on the new 'after'; the flat +50% comparison is on all credit income, so it is unchanged.
export const CREDIT_PLAN = {
  asOf: '2026-11-05', regrouped: '2026-11-16',
  base: 46167, window: 'Aug to Oct 2026, net of refunds, credit notes, balance-paid invoices and lost disputes',
  tiers: [
    { tier: 'Top 1 to 25', rise: 0.25, companies: 25, now: 30427, after: 36709, added: 6282 },
    { tier: 'Ranks 26 to 50', rise: 0.50, companies: 25, now: 6767, after: 10033, added: 3267 },
    { tier: '51 and up (incl. the 10 S2 buyers)', rise: 1.00, companies: 107, now: 8973, after: 16425, added: 7451 },
  ],
  total: { companies: 157, now: 46167, after: 63167, added: 17000, perYear: 204004, next12: 191485, blended: 0.368 },
  held: { accounts: 19, perMonth: 6632, ifRaised: 19542, ifRaisedYear: 234508 },
  hsmh: { accounts: 3, perMonth: 422, names: 'Moss Mechanical, Torq Electricians and McCullough Solutions (Chiirp AI)' },
  topShare: { income: 0.66, ofIncrease: 0.370 },
  flat50: 23083,
  concentration: { buyers: 179, paying: 1036, top10: 0.391, top20: 0.531, heavy: 38, heavyShare: 0.46, topStable: 13 },
  stress: [
    { lost: 0, added: 17000 }, { lost: 0.10, added: 10684 }, { lost: 0.20, added: 4367 }, { lost: 0.30, added: -1950 },
  ],
  breakEven: 0.269, topCompaniesErase: 4, loseOnlyTop1: 11584,
  trend: -0.010,
  open: [
    'Leadership: confirm holding the 19 accounts already on newer pricing (2 to 7 times the legacy rate) rather than raising them too (+$2,542 a month more if raised).',
    'Contracts: confirm no top-tier customer has a signed agreement that fixes its credit price. All sales are one-time packs, so Stripe holds no contract price to check.',
    'Product: auto-recharge fires several times within seconds for heavy senders (about $10,000 a month of invoices come within 60 seconds of another). Each delivered its own credits, so the income is real, but confirm with engineering it is intended.',
    'Tiers move: only 13 of this quarter\'s top 25 were in last quarter\'s, and last quarter\'s biggest buyer bought nothing this quarter. Re-rank every quarter on trailing 3-month spend.',
  ],
};

// The 1 January 2027 proposal for the CEO (Josh, 13 Nov 2026): 10DLC to $20 (was $15 until 17 Nov)
// and the credit tiers on 1 Jan, plus a platform pilot instead of a platform
// rise for everyone. Every figure on the tab is read from DLC_PLAN,
// CREDIT_PLAN and upgradePlan's stage 1 (the pilot: "use the upgrade plan and
// rebuild the upgrade list with diversity"), never retyped; this holds only
// the dates.
// Credit tier list by company (Josh, 16 Nov 2026: show who is in each tier). From the Credit Price Increase
// Model, Tier Assignments tab, read 16 Nov 2026: [rank, company, Stripe accounts, credits a month now,
// held price per 100 (on newer pricing, not raised) or null, added a month]. Rounded to the dollar as the sheet shows them.
export const CREDIT_SHEET_URL = 'https://docs.google.com/spreadsheets/d/1H6LCSf6idK9HG-29LaLPFhTjM0dcjpQTbzX2W5jh-3I/edit';
export const CREDIT_TIER_LIST = [[1, "Five Star Home Services", 1, 4333, null, 1083], [2, "Steam Master Cleaning (7 accounts, incl. 07_FL)", 7, 3635, null, 909], [3, "Goettl (8 accounts)", 8, 3326, null, 832], [4, "CaterSquad", 1, 2700, null, 675], [5, "D&H Air Conditioning Company, Inc.", 1, 2333, 2.0, 0], [6, "John Henry's Plumbing, Heating, Air & Electrical", 1, 1633, null, 408], [7, "HomeFirst Services", 1, 1632, 7.35, 0], [8, "Legendary Home Services", 1, 1267, null, 317], [9, "ASAP Commercial Doors", 1, 1200, null, 300], [10, "Sunline Heating & Air", 1, 900, 5.0, 0], [11, "Squeegee Magic", 1, 800, null, 200], [12, "A1 Garage", 1, 700, null, 175], [13, "Gutter Now", 1, 667, null, 167], [14, "Paul The Plumber", 1, 567, null, 142], [15, "Elite garage doors and gates", 1, 500, null, 125], [16, "Loves Air", 1, 467, null, 117], [17, "Hope Plumbing, Heating, and Cooling", 1, 467, null, 117], [18, "Akian Plumbing LLC", 1, 467, null, 117], [19, "Wickstrom Plumbing Heating and Cooling", 1, 433, 2.0, 0], [20, "Air Repair Pros", 1, 433, null, 108], [21, "Haygood Family Enterprise", 1, 433, null, 108], [22, "Hers & His Plumbing", 1, 400, null, 100], [23, "Pink Sponge", 1, 400, null, 100], [24, "Healthy Home Heating and Cooling LLC", 1, 367, null, 92], [25, "Local Garage Door Pros", 1, 367, null, 92], [26, "BWS Plumbing Heating and Air Conditioning", 1, 367, null, 183], [27, "Flotilla Partners LLC", 1, 333, null, 167], [28, "Lawn Sense", 1, 333, null, 167], [29, "Stuart Pro Heating & Air", 1, 333, null, 167], [30, "One Source Heating, Cooling, Plumbing & Electrical", 1, 300, null, 150], [31, "The Dryer Vent Guys", 1, 300, null, 150], [32, "EZ Air Duct Cleaning LLC", 1, 300, null, 150], [33, "Gladiator Pro Wash", 1, 300, null, 150], [34, "First Class Plumbing and Rooter", 1, 300, null, 150], [35, "(no name) cus_Llh2NQP7kiGAlf", 1, 300, null, 150], [36, "Steamy Concepts Carpet Cleaning", 1, 267, null, 133], [37, "Naiad Irrigation Systems", 1, 267, null, 133], [38, "Vista Services", 1, 267, null, 133], [39, "(no name) cus_NttVDnFUqkJvmL", 1, 267, null, 133], [40, "Handy Bros. Home Comfort Inc.", 1, 267, null, 133], [41, "Spot On Plumbing", 1, 267, null, 133], [42, "W.L. Staton Plumbing, Heating and Cooling", 1, 233, null, 117], [43, "S and J Plumbing", 1, 233, null, 117], [44, "Electricode", 1, 233, null, 117], [45, "Sani-Bright", 1, 233, null, 117], [46, "Seaside Plumbing Inc.", 1, 233, null, 117], [47, "Curl Curl Plumbing", 1, 233, 5.0, 0], [48, "Northern One Hour Heating, Ben Franklin Plumbing & Mister Sparky Electric", 1, 200, null, 100], [49, "(no name) cus_O5vFRjldV1uPxW", 1, 200, null, 100], [50, "Sutton Brothers", 1, 200, null, 100], [51, "Baethke Plumbing, Inc", 1, 200, null, 200], [52, "(no name) cus_JbVw3py6dk1aFP", 1, 200, null, 200], [53, "(no name) cus_L7ypcPUB1VyJ71", 1, 200, null, 200], [54, "Jim Needham Heating Cooling Plumbing and Drain", 1, 167, null, 167], [55, "Service Champions", 1, 167, null, 167], [56, "Buehler Air & Plumbing", 1, 167, null, 167], [57, "A Second Opinion LLC", 1, 167, null, 167], [58, "ClearWater Plumbers", 1, 167, null, 167], [59, "Best Virginia HVAC", 1, 167, null, 167], [60, "Midwest Heating and Cooling", 1, 167, null, 167], [61, "Moss Mechanical (HSMH referral, not raised)", 1, 167, 1.0, 0], [62, "(no name) cus_O0fus47oZoC6FW", 1, 167, null, 167], [63, "Do It Right Plumbers", 1, 167, null, 167], [64, "Steam Smart Pro", 1, 167, null, 167], [65, "(no name) cus_MJmJYPbgmiy2ZW", 1, 167, null, 167], [66, "Chinook Chemdry", 1, 167, 2.0, 0], [67, "Beltway HVAC", 1, 133, null, 133], [68, "Golden Rule Plumbing, Heating, and Cooling", 1, 133, null, 133], [69, "Perfect Star Heating And Air Conditioning", 1, 133, null, 133], [70, "Tuck & Howell, Inc.", 1, 133, null, 133], [71, "Cardinal Heating, Cooling, Plumbing & Electric", 1, 133, null, 133], [72, "R&R Plumbing Services Inc.", 1, 133, null, 133], [73, "Iceberg Home Services", 1, 133, null, 133], [74, "Schar Heating and Cooling", 1, 133, null, 133], [75, "Comfort Matters", 1, 133, null, 133], [76, "The Gutter Boys Co. #2", 1, 133, null, 133], [77, "National Enrollment Partners, LLC", 1, 133, 2.0, 0], [78, "Tillman's Services", 1, 133, 2.0, 0], [79, "TR Miller", 1, 100, null, 100], [80, "Harris Plumbing, Heating, Air, and Electric", 1, 100, null, 100], [81, "The Chill Brothers", 1, 100, null, 100], [82, "Saffer Plumbing and Electric", 1, 100, null, 100], [83, "Pristine Plumbing", 1, 100, 2.0, 0], [84, "Right Touch Electrical", 1, 100, 2.0, 0], [85, "Reliant Plumbing & Drain Cleaning", 1, 100, null, 100], [86, "Torch Service Company", 1, 100, null, 100], [87, "Stuart services", 1, 100, 2.0, 0], [88, "Advanced Air Duct Cleaning", 1, 100, null, 100], [89, "Attic Pros", 1, 100, null, 100], [90, "Billfish Air Conditioning", 1, 100, null, 100], [91, "Graham Plumbing and Drain Cleaning Inc", 1, 100, null, 100], [92, "Pool of Leads FZCO", 1, 100, 2.0, 0], [93, "Brighter Days Window Cleaning", 1, 100, null, 100], [94, "Guardian Roofing & Gutters", 1, 67, null, 67], [95, "Maintain It All", 1, 67, null, 67], [96, "Richard's Heating & Air", 1, 67, 2.0, 0], [97, "Ambient Edge", 1, 67, null, 67], [98, "Southwest Irrigation Systems", 1, 67, null, 67], [99, "Comfort First Heating and Cooling, Inc", 1, 67, null, 67], [100, "Lord's Chimney", 1, 67, null, 67], [101, "JDV electric", 1, 67, null, 67], [102, "Western HVAC Services LLC", 1, 67, null, 67], [103, "Braytech Electrical Pty Ltd", 1, 67, 5.0, 0], [104, "Zeppelin Cleaning Services", 1, 67, null, 67], [105, "Dealers Direct U.S.A.", 1, 67, null, 67], [106, "(no name) cus_MlnuTI8rbjQ0xZ", 1, 67, null, 67], [107, "Daisy Carpet Cleaning", 1, 67, null, 67], [108, "A/C Warehouse", 1, 67, null, 67], [109, "(no name) cus_LChTjIICuhgcpk", 1, 67, null, 67], [110, "AirWorks Solutions", 1, 67, null, 67], [111, "First Response Heating & Cooling", 1, 67, null, 67], [112, "Top Hat Chimney Sweeps", 1, 33, 2.0, 0], [113, "Chimney Savers Inc", 1, 33, null, 33], [114, "Best Services of Oconee", 1, 33, null, 33], [115, "Davis & Green Electrical", 1, 33, 2.0, 0], [116, "Force Home Services", 1, 33, null, 33], [117, "Paradise Heating and Air", 1, 33, null, 33], [118, "Arc Angel Electic", 1, 33, null, 33], [119, "Edelman Heating, Cooling, Plumbing, Electric & Solar", 1, 33, null, 33], [120, "Shaw's Home Comfort", 1, 33, null, 33], [121, "AllTech Services, Inc.", 1, 33, null, 33], [122, "Grove Mechanical", 1, 33, null, 33], [123, "Grand Canyon Home Services", 1, 33, null, 33], [124, "Green Energy Mechanical", 1, 33, null, 33], [125, "Dial One Johnson Plumbing", 1, 33, null, 33], [126, "Pelletier Heating & Air", 1, 33, null, 33], [127, "Service Wizard", 1, 33, null, 33], [128, "Chenevert's Home Services", 1, 33, null, 33], [129, "(no name) cus_NIthfnqrKfMsHV", 1, 33, null, 33], [130, "DeWolfe Contracting", 1, 33, null, 33], [131, "Dawson's Electric & Air", 1, 33, null, 33], [132, "Torq Electricans (HSMH referral, not raised)", 1, 33, 1.0, 0], [133, "Mr. Reliable Heating & Air", 1, 33, null, 33], [134, "Aiello Home Services", 1, 33, null, 33], [135, "Interior Care Carpet Cleaning Inc", 1, 33, null, 33], [136, "Silver Olas Carpet Tile Flood Cleaning", 1, 33, null, 33], [137, "Curran Plumbing, Electrical, Heating & Air", 1, 33, 5.0, 0], [138, "Zoom Drain Rhode Island", 1, 33, null, 33], [139, "Register Appliance Service", 1, 33, null, 33], [140, "(no name) cus_LTGYIz5lg1u1xa", 1, 33, null, 33], [141, "McCormick heating n cooling", 1, 33, null, 33], [142, "McWilliams Heating Cooling and Plumbing", 1, 33, null, 33], [143, "Diamond's Window Cleaning", 1, 33, null, 33], [144, "(no name) cus_LMtwZzVr5GPKMG", 1, 33, null, 33], [145, "Big Wave Window", 1, 33, null, 33], [146, "Testerman's Pro Wash", 1, 33, null, 33], [147, "Pineapple Carpet Cleaning", 1, 33, null, 33], [148, "Dryer Vent Tech", 1, 33, null, 33], [149, "Nashoba Air and Boilerworks", 1, 33, null, 33], [150, "Bucksworth Services", 1, 33, null, 33], [151, "Champion Services", 1, 33, null, 33], [152, "Andreas Plumbing, Heating and Air Conditioning, Inc.", 1, 33, 2.0, 0], [153, "Air Care Professionals Llc", 1, 33, null, 33], [154, "Service All Stars", 1, 33, null, 33], [155, "Canyon Hills Plumbing", 1, 33, null, 33], [156, "Simply AC", 1, 33, null, 33], [157, "Chiirp AI credit buyers (9 accounts, grouped)", 9, 185, null, 185], [157, "McCullough Solutions LLC (Chiirp AI; HSMH referral, not raised)", 1, 222, 1.0, 0]];
// The 76 unused 10DLC campaigns suggested for cancelling with TCR, from the 10DLC sheet's Zeus + Alicia Review tab
// (read 16 Nov 2026). Some are already cancelled in TCR, which keeps billing up to 3 months after a cancellation
// (Josh, 16 Nov 2026); the sheet doesn't record which. The reviewers sent All Pro's 2 to Kevin's billing list instead.
export const DLC_SHEET_URL = 'https://docs.google.com/spreadsheets/d/1PPvOcKpMgNKXrFRyeFNCUpWX67wem_LmfG79a57FLrM/edit';
export const DLC_CANCEL_LIST = [{"campaign": "CBU1898","platform": "S1","client": "5368","name": "Trimlight Phoenix","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-12"},{"campaign": "C40J0YP","platform": "S2","client": "47","name": "Honey's Air & Solar","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-10"},{"campaign": "C3XF6ZQ","platform": "S2","client": "70","name": "All Pro Plumbing and Air","why": "Stripe subscription canceled, no texts in 30 days","status": "Kevin's list (should be billed, not cancelled)","termEnds": "2026-11-20"},{"campaign": "CKZC3AV","platform": "S2","client": "70","name": "All Pro Plumbing and Air","why": "Stripe subscription canceled, no texts in 30 days","status": "Kevin's list (should be billed, not cancelled)","termEnds": "2026-11-19"},{"campaign": "CHLNJKP","platform": "S2","client": "59","name": "Brubaker Inc.","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-13"},{"campaign": "CGKMIF7","platform": "S2","client": "59","name": "Brubaker Inc.","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-06"},{"campaign": "CLZA2GM","platform": "S2","client": "32","name": "Technology Gateway","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-14"},{"campaign": "CO6X581","platform": "S2","client": "54","name": "Good Day Garage Doors","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-04"},{"campaign": "CSCKFPR","platform": "S2","client": "86","name": "Rhoden Roofing LLC","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-01"},{"campaign": "CBCCJ9C","platform": "S2","client": "57","name": "Edison Electric Inc","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-08"},{"campaign": "COCFNUE","platform": "S2","client": "94","name": "Renew Electric LLC","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-22"},{"campaign": "CIFGKAS","platform": "S2","client": "82","name": "Lions Heating and Air Conditioning","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-17"},{"campaign": "C285TTE","platform": "S2","client": "69","name": "Holtzople Heating, Air Conditioning & Electrical Services","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-14"},{"campaign": "CLVIY6I","platform": "S1","client": "5520","name": "Tuckers HVAC & Plumbing","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-03"},{"campaign": "CV5635H","platform": "S2","client": "165","name": "Interstate Heating & Air Conditioning","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-08"},{"campaign": "CMULK04","platform": "S2","client": "158","name": "Thermo Direct Inc.","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-28"},{"campaign": "CJR7N5M","platform": "S2","client": "119","name": "Cape Fear Pro Wash LLC","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-19"},{"campaign": "C12SZG9","platform": "S2","client": "151","name": "Genteel Plumbers","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-25"},{"campaign": "CG4E961","platform": "S2","client": "118","name": "Patriot Illumination","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-12"},{"campaign": "CG3N11L","platform": "S1","client": "5557","name": "Bigfoot Windows and Roofing","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-06"},{"campaign": "CMI8PPW","platform": "S1","client": "3144","name": "Chem-Dry","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-05"},{"campaign": "C61PHEL","platform": "S1","client": "4809","name": "Diamond Heating & Cooling","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-20"},{"campaign": "C2N4TH5","platform": "S1","client": "5969","name": "Major League Plumbing","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-28"},{"campaign": "C0NKRE1","platform": "S1","client": "5521","name": "Maston's Plumbing and Drain","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-20"},{"campaign": "C2X9GDG","platform": "S1","client": "5862","name": "Mechanical Heating, Cooling & Electrical","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-05"},{"campaign": "CHFQG84","platform": "S1","client": "5765","name": "One Hour Air Conditioning and Heating","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-03"},{"campaign": "CE2QMGU","platform": "S1","client": "4743","name": "Air Solutions Heating, Cooling, Plumbing & Electrical","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-16"},{"campaign": "C5JZTNX","platform": "S2","client": "81","name": "Air Control Air Conditioning, Inc","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-20"},{"campaign": "CZ06XDT","platform": "S1","client": "5124","name": "Infinity Pools DBA California Pools Philadelphia","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-20"},{"campaign": "CKLFU5L","platform": "S1","client": "4566","name": "Endless Energy New England","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-05"},{"campaign": "CVJHM3Q","platform": "S1","client": "5936","name": "First Rate Plumbing, Heating and Cooling Inc.","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-02"},{"campaign": "CJPVSVO","platform": "S1","client": "5647","name": "Vinton Roofing","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-28"},{"campaign": "CVTQMA6","platform": "S1","client": "2627","name": "Absolute Services","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-05"},{"campaign": "CFN61NF","platform": "S1","client": "5525","name": "EMC Electric","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-27"},{"campaign": "CAVYQP2","platform": "S1","client": "3654","name": "Landscape Lighting Secrets","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-29"},{"campaign": "C5EYX95","platform": "S1","client": "5486","name": "Hammond Services","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-15"},{"campaign": "CL7ORE4","platform": "S1","client": "5752","name": "DropStar Plumbing","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-06"},{"campaign": "CLWCTXK","platform": "S1","client": "3480","name": "Southern Air","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-08"},{"campaign": "CM5K3U5","platform": "S2","client": "84","name": "Simply Mechanical LLC","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-02"},{"campaign": "CPKFLUG","platform": "S1","client": "4183","name": "Accurate Home Services","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-09"},{"campaign": "CO1AHWU","platform": "S2","client": "189","name": "Davis Heating & Air LLC","why": "Stripe subscription canceled, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-14"},{"campaign": "CHUEALQ","platform": "S1","client": "4706","name": "Air Worth Heating & Cooling","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-03"},{"campaign": "CNAB8FZ","platform": "S1","client": "4919","name": "Alpha Kings Construction","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-23"},{"campaign": "CBRNO88","platform": "S1","client": "4841","name": "Bumble Roofing of Greater Philadelphia","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-05"},{"campaign": "C9WHUWJ","platform": "S1","client": "3764","name": "Fixed Right & Guaranteed","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-31"},{"campaign": "CYGXNA9","platform": "S1","client": "4914","name": "Guardian Home Pro","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-24"},{"campaign": "CX5HFEI","platform": "S1","client": "3714-3720","name": "Premier Heating & Air (GA locations)","why": "No Stripe customer, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-24"},{"campaign": "C2EMBC5","platform": "S1","client": "4587","name": "Sparkle Grill of Long Island","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-16"},{"campaign": "C82LU1R","platform": "S1","client": "5339","name": "Superior Service Electric","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-02"},{"campaign": "C87MUQ1","platform": "S1","client": "4814","name": "Wishfully Clean","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-24"},{"campaign": "CM0DK0E","platform": "S1","client": "3896","name": "208 Dryer Vents","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-17"},{"campaign": "CQ1SWTY","platform": "S1","client": "4778","name": "Action Plumbing, Heating, Air and Electric","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-01"},{"campaign": "CN3R27I","platform": "S1","client": "4686","name": "Always Affordable Plumbing & Hvac","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-19"},{"campaign": "C2WPQUR","platform": "S1","client": "4847","name": "Artisan Electrical","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-27"},{"campaign": "CA0EXC8","platform": "S1","client": "4701","name": "Black Lion Heating and Air Conditioning","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-08"},{"campaign": "CL1R508","platform": "S1","client": "4666","name": "Clear the Air","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-06"},{"campaign": "C6YXVPL","platform": "S1","client": "4798","name": "EAMS Plumbing","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-26"},{"campaign": "CIWEWD2","platform": "S1","client": "4600","name": "Elite System Inc.","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-30"},{"campaign": "CYZDLWV","platform": "S1","client": "4474","name": "Flow Pro Plumbing","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-02"},{"campaign": "COMS8VW","platform": "S1","client": "4843","name": "Freeflow Enviromental","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-09"},{"campaign": "CYMQGK3","platform": "S1","client": "922","name": "Hard Rock Tool","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-04"},{"campaign": "C3YKVSQ","platform": "S1","client": "4755","name": "Home Ops Electric","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-21"},{"campaign": "CQT83S4","platform": "S1","client": "4947","name": "HydroMax Cleaning","why": "No Stripe customer, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-03"},{"campaign": "CBVTLM6","platform": "S1","client": "4304","name": "Kahuna Window Cleaning","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-24"},{"campaign": "CWUNCD1","platform": "S1","client": "4511","name": "LakeView Remodeling","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-22"},{"campaign": "CO6MNGH","platform": "S1","client": "4700","name": "Omaha Drain","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-14"},{"campaign": "C89YG69","platform": "S1","client": "2820","name": "Online Access, Inc.","why": "No Stripe customer, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-31"},{"campaign": "CSEV0AN","platform": "S1","client": "127","name": "Pro Leads Marketing LLC","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-05"},{"campaign": "C2QPXFS","platform": "S1","client": "3496","name": "Pro Techs Refrigeration","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-12"},{"campaign": "CHU8II2","platform": "S1","client": "4751","name": "Service All-Stars Plumbing, Heating and Air","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-31"},{"campaign": "CZV737M","platform": "S1","client": "417","name": "SignBright Solar Programs","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-11-30"},{"campaign": "CUSAY5H","platform": "S1","client": "3477","name": "Stable Temp HVAC Inc","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-07"},{"campaign": "CYELLCE","platform": "S1","client": "4224","name": "Summit Basement Company","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-06"},{"campaign": "CLPXM5R","platform": "S1","client": "3784","name": "The Chosen Smoke","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-01-16"},{"campaign": "CSHJX87","platform": "S1","client": "3817","name": "We Wash Windows","why": "No subscription, no texts in 30 days","status": "Cancel in TCR","termEnds": "2027-02-06"},{"campaign": "CVMBFHV","platform": "S1","client": "2496","name": "onTrack HRI","why": "No Stripe customer, no texts in 30 days","status": "Cancel in TCR","termEnds": "2026-12-23"}];

export const JAN1_PROPOSAL = {
  asOf: '2026-11-17', decideBy: '2026-11-17', noticesBy: '2026-12-01', effective: '2027-01-01',
  // Stage 1 accounts the push carries no name for, named from Stripe (13 Nov 2026).
  names: { cus_LVcUUcvNOfPBpr: 'The Junk Medics', cus_LsOCrjmicWtR5M: 'Neighborly Plumbing & Services', cus_MJIsJFeUvnU2Fe: 'Horizon' },
  // Accounts sharing a pilot account's card, raised with it but not in the test
  // (Josh, 16 Nov 2026: "same whichever is lower"). OC Tasker goes +100%
  // (+$130); on $100, +100% (+$100) is lower than +$130. Leave chances are
  // OC Tasker's (same owner, same decision). Stripe: $1,200 over 12 charges.
  linked: [
    { id: 'cus_L5O3MAhBHKsiR3', name: 'OC Tasker\'s second account', with: 'OC Tasker', price: 100, spend: 100, d: 100, pct: 100, newPrice: 200,
      base: 0.19, fc: 0.3 },
  ],
};

// Anniversary increases (Josh, 17 Nov 2026), replacing the 60-account platform pilot ("drop the churn pilot"):
// every account goes up once a year at its anniversary, within its contract. Contract rules by start date (Josh):
// before 15 May 2024 no contract, no cap; 15 May 2024 to 1 Jun 2025 60 days' notice, no cap; after 1 Jun 2025
// 30 days' notice, 7% cap. Term from HubSpot (company contract_term_length), 12 months if blank; month-to-month
// only at the 12-month point. Renewal date: HubSpot Renewal Pipeline next_renewal_date where present, else start
// date + term. Notices go out 1 Dec 2026, so 60-day contracts renewing in January go up 1 Feb (Wave 2).
// Test rates ("4.5 5.5 6.5 so we can make a trend ... by trade"; "for the no cap do 10% 20% and 30%"): spread
// evenly at random within cap group x trade group x price band. Dormant accounts (no texts in the 3 months to
// 11 Nov, Chiirp export) are left out ("remove dormant"). Shared billing groups get one rate (the main account's;
// equal accounts take the most common draw) and $1 sub-accounts are ignored (Josh, 17 Nov: Steam Master, Precision Garage Door). Prices are the whole monthly subscription, new price
// rounded up to the next dollar; added $ are if all stay. base = Model C 3-month churn with no increase
// (churn_risk_500.json, else Model C's rule from replying and age; null where unknown, e.g. Chiirp AI).
// Rows: [name, stripe id, S1|S2, rate, increase date, notice by, contract (none|60|30), term, started, trade group,
//        industry, MRR, new MRR, added, base, notes]. Built from the Wave 1 sheet's lists (17 Nov 2026).
export const ANNIV_SHEET_URL = 'https://docs.google.com/spreadsheets/d/11CzCqhCbJYs1OtV3NAujDp7dsQ7z22Yzrn2pNbtGw_c/edit';
export const ANNIV_PLAN = {
  asOf: '2026-11-17',
  rules: [
    { started: 'Before 15 May 2024', contract: 'None', notice: 'None required (30 days given)', cap: 'No cap', rates: [0.10, 0.20, 0.30] },
    { started: '15 May 2024 to 1 Jun 2025', contract: '60 days’ notice', notice: '60 days', cap: 'No cap', rates: [0.10, 0.20, 0.30] },
    { started: 'After 1 Jun 2025', contract: '30 days’ notice', notice: '30 days', cap: '7% cap', rates: [0.045, 0.055, 0.065] },
  ],
  book: { none: [302, 168155], d60: [208, 162603], d30: [457, 375694] },
  jan: [["Electricode","cus_PIodfuCCA1xsTW","S1",0.2,"2027-01-02","2026-12-03","none","12 months (HubSpot)","2024-01-02","Core trades","Multi-trade (HVAC/Plumbing/Electric)",700,840,140,0.104,""],["Audio Video Concepts","cus_Ktnan1TQQrtH2m","S1",0.2,"2027-01-03","2026-12-04","none","12 months (assumed)","2022-01-03","Specialty trades","Unclassified / non-trade",60,72,12,0.104,""],["Iron Mountain Plumbing","cus_N6oqij2li5sOpm","S1",0.055,"2027-01-04","2026-12-05","30","12 months (HubSpot)","2026-01-28","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1500,1583,83,0.104,"Check: paying since 2023-01 but current Stripe subscription started 2026-01-28. If they signed a new agreement then, this row is right; if not, they are No contract. HubSpot renewal date differs from the start-date anniversary (2027-01-28)"],["Carney All Seasons","cus_PJq86C1bSaPm2d","S1",0.3,"2027-01-05","2026-12-06","none","12 months (assumed)","2024-01-05","Core trades","HVAC",1100,1430,330,0.104,"Stripe status: unpaid"],["Great Dane Heating & Air Conditioning","cus_PJuwshk73wETgq","S1",0.1,"2027-01-05","2026-12-06","none","Month-to-month (12-month point)","2024-01-05","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1000,1100,100,0.104,""],["Climate Control","cus_TkDgqhc6ZJPQgc","S1",0.055,"2027-01-06","2026-12-07","30","12 months (assumed)","2026-01-06","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1300,1372,72,0.148,""],["Rebel A/C & Plumbing","cus_O7FMnRNrPAoo2s","S1",0.045,"2027-01-08","2026-12-09","30","6 months (HubSpot)","2026-01-08","Core trades","Multi-trade (HVAC/Plumbing/Electric)",950,993,43,0.104,"Check: paying since 2023-06 but current Stripe subscription started 2026-01-08. If they signed a new agreement then, this row is right; if not, they are No contract"],["Cool Beans Heating and Air LLC","cus_TlKziILtRaHP3l","S1",0.065,"2027-01-09","2026-12-10","30","12 months (assumed)","2026-01-09","Core trades","HVAC",1550,1651,101,0.148,""],["Quality Heating, Cooling, Plumbing & Electric","cus_N94hgbEfvR7XZm","S1",0.3,"2027-01-10","2026-12-11","none","12 months (assumed)","2023-01-10","Core trades","Multi-trade (HVAC/Plumbing/Electric)",500,650,150,0.264,""],["Ferraras Air, Inc","cus_PMDHellWj1XfG0","S1",0.1,"2027-01-11","2026-12-12","none","12 months (assumed)","2024-01-11","Core trades","HVAC",550,605,55,0.264,""],["7th Element Heating and Cooling","cus_PMcjsXrDxxnpUO","S1",0.3,"2027-01-12","2026-12-13","none","12 months (assumed)","2024-01-12","Core trades","HVAC",650,845,195,0.104,""],["Grove Mechanical","cus_TmTmGUGCdO8XwQ","S1",0.055,"2027-01-12","2026-12-13","30","12 months (assumed)","2026-01-12","Core trades","HVAC",849,896,47,0.148,""],["Jet Plumbing","cus_TmNXxROcoY6PPV","S1",0.045,"2027-01-12","2026-12-13","30","12 months (assumed)","2026-01-12","Core trades","Plumbing",749,783,34,0.148,""],["Zoom Zoom Air Conditioning","cus_TmoXaMSYGczPYw","S1",0.055,"2027-01-13","2026-12-14","30","12 months (assumed)","2026-01-13","Core trades","HVAC",1049,1107,58,0.148,""],["Jim’s Plumbing Now","cus_TnBdoRKcB3lEDX","S1",0.045,"2027-01-14","2026-12-15","30","12 months (assumed)","2026-01-14","Core trades","Plumbing",1300,1359,59,0.148,""],["Boston Standard Plumbing","cus_TnZ0z2cOdEXZ1v","S1",0.045,"2027-01-15","2026-12-16","30","12 months (HubSpot)","2026-01-15","Core trades","Plumbing",1049,1097,48,0.148,""],["Hudson Valley Powerwashing","cus_TnYy3qxW2MTx4c","S1",0.045,"2027-01-15","2026-12-16","30","16 months (HubSpot)","2026-01-15","Cleaning","Window & Exterior Cleaning",699,731,32,0.148,"HubSpot renewal date differs from the start-date anniversary (2027-05-15)"],["Advanced Air Duct Cleaning","cus_PO2eoNXVr0QZkU","S1",0.3,"2027-01-16","2026-12-17","none","12 months (assumed)","2024-01-16","Core trades","HVAC",850,1105,255,0.104,""],["Prolift Garage Doors","cus_Tnw5m6HMJpeG2H","S1",0.065,"2027-01-16","2026-12-17","30","12 months (assumed)","2026-01-16","Specialty trades","Garage Door",1000,1065,65,0.148,"Stripe status: live in Stripe"],["Coopers Service Company","cus_Kz18evxwApwCoX","S1",0.3,"2027-01-17","2026-12-18","none","12 months (assumed)","2022-01-17","Specialty trades","Home Services (unspecified trade)",95,124,29,0.264,""],["Mr. Electric of Clark County","cus_Uu3afDdolK0Fcj","S2",0.065,"2027-01-17","2026-12-18","30","3 months (HubSpot)","2026-07-17","Unknown","",2000,2130,130,null,""],["Guardian Roofing & Gutters","cus_POoGVfPQhNu8Kx","S1",0.1,"2027-01-18","2026-12-19","none","Month-to-month (12-month point)","2024-01-18","Specialty trades","Roofing & Gutters",1550,1705,155,0.104,""],["Healthy Home Heating and Cooling LLC","cus_POnJoVOfc47OSC","S1",0.2,"2027-01-18","2026-12-19","none","12 months (assumed)","2024-01-18","Core trades","HVAC",900,1080,180,0.104,""],["Access Heating Air and Plumbing","cus_Tp1ERCJC5RH2gp","S1",0.055,"2027-01-19","2026-12-20","30","15 months (HubSpot)","2026-01-19","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1299,1371,72,0.348,"HubSpot renewal date differs from the start-date anniversary (2027-04-19)"],["Barten Bros.","cus_NCV5nkb3hFUaGS","S1",0.1,"2027-01-19","2026-12-20","none","12 months (assumed)","2023-01-19","Specialty trades","Unclassified / non-trade",200,220,20,0.104,""],["Door Serv Pro","cus_NCo49l8dwDpgJ8","S1",0.2,"2027-01-20","2026-12-21","none","12 months (assumed)","2023-01-20","Specialty trades","Remodeling & Construction",675,810,135,0.104,""],["Oleada Electrical","cus_TpSBILyupBYZlb","S1",0.045,"2027-01-20","2026-12-21","30","12 months (assumed)","2026-01-20","Core trades","Electrical",1050,1098,48,0.148,""],["Crowe Electric","cus_ND7iB0heYrah5v","S1",0.2,"2027-01-21","2026-12-22","none","12 months (assumed)","2023-01-21","Core trades","Electrical",700,840,140,0.104,""],["First Class Home Services","cus_TpjHemjkvo2Qs5","S1",0.065,"2027-01-21","2026-12-22","30","12 months (assumed)","2026-01-21","Core trades","HVAC",699,745,46,0.348,""],["A Clean Start Pressure Washing & Handyman Service, LLC","cus_L0tQOk2x1iGMA3","S1",0.3,"2027-01-22","2026-12-23","none","12 months (assumed)","2022-01-22","Cleaning","Window & Exterior Cleaning",60,78,18,0.264,"light user"],["Quality Comfort Pros","cus_Tq8xrXjU5qY2EB","S1",0.055,"2027-01-22","2026-12-23","30","12 months (assumed)","2026-01-22","Core trades","HVAC",950,1003,53,0.148,""],["Gering Valley Plumbing and Heating","cus_PQiFSidOO1DVwb","S1",0.2,"2027-01-23","2026-12-24","none","12 months (assumed)","2024-01-23","Core trades","Multi-trade (HVAC/Plumbing/Electric)",550,660,110,0.104,""],["Holloway Plumbing","cus_Tqb0qg8qg6UfS2","S1",0.065,"2027-01-23","2026-12-24","30","12 months (assumed)","2026-01-23","Core trades","Plumbing",900,959,59,0.348,""],["Marshall Cleaning Service","cus_PQQiZQeSfq0kGE","S1",0.1,"2027-01-23","2026-12-24","none","12 months (assumed)","2024-01-23","Cleaning","Carpet & Upholstery Cleaning",650,715,65,0.104,""],["Udderly Gutters","cus_PRQcOZwENqEBHj","S1",0.3,"2027-01-25","2026-12-26","none","12 months (assumed)","2024-01-25","Specialty trades","Roofing & Gutters",850,1105,255,0.104,""],["Boston Budget Plumbing Heating and Cooling","cus_TrecWCz7rZ78Lw","S1",0.065,"2027-01-26","2026-12-27","30","12 months (assumed)","2026-01-26","Core trades","Multi-trade (HVAC/Plumbing/Electric)",2300,2450,150,0.148,""],["Clear Water Concepts","cus_TrinEOE0zJcNbq","S1",0.045,"2027-01-26","2026-12-27","30","12 months (assumed)","2026-01-26","Specialty trades","Water Treatment",2300,2404,104,0.348,""],["Squeegee Magic","cus_PRk262UfSeUKof","S1",0.2,"2027-01-26","2026-12-27","none","12 months (assumed)","2024-01-26","Cleaning","Window & Exterior Cleaning",650,780,130,0.104,""],[".+Like New Carpet Care","cus_L2jep8TRcy2G1R","S1",0.2,"2027-01-27","2026-12-28","none","12 months (assumed)","2022-01-27","Cleaning","Carpet & Upholstery Cleaning",100,120,20,0.264,""],["MyGuy Plumbing","cus_NFSrLrc4griUaZ","S1",0.1,"2027-01-27","2026-12-28","none","12 months (assumed)","2023-01-27","Core trades","Plumbing",750,825,75,0.104,""],["Siggy's Carpet Cleaning","cus_L2n6eY1Ow2iSC0","S1",0.1,"2027-01-27","2026-12-28","none","12 months (assumed)","2022-01-27","Cleaning","Carpet & Upholstery Cleaning",200,220,20,0.104,""],["Aiello Home Services","cus_TsQkAZyccNRaPP","S1",0.055,"2027-01-28","2026-12-29","30","12 months (assumed)","2026-01-30","Specialty trades","Home Services (unspecified trade)",500,528,28,0.148,"HubSpot renewal date differs from the start-date anniversary (2027-01-30)"],["Popsicle Air","cus_TsS8onsfPavVeI","S1",0.065,"2027-01-28","2026-12-29","30","12 months (assumed)","2026-01-30","Core trades","HVAC",1650,1758,108,0.148,"HubSpot renewal date differs from the start-date anniversary (2027-01-30)"],["Cool Sunshine Heating and Air Conditioning","cus_PTIGVxzvDpybtS","S1",0.1,"2027-01-30","2026-12-31","none","12 months (assumed)","2024-01-30","Core trades","HVAC",700,770,70,0.104,""],["Perfect Temp Heating & Cooling LLC","cus_NGZrqijCo6z4UH","S1",0.3,"2027-01-30","2026-12-31","none","12 months (assumed)","2023-01-30","Core trades","HVAC",110,143,33,0.104,""]],
  feb: [["Advanced Plumbing Heating and Air","cus_Rb7lUzmrT0jaxX","S1",0.3,"2027-02-01","2026-12-01","60","12 months (HubSpot)","2025-01-16","Core trades","Multi-trade (HVAC/Plumbing/Electric)",700,910,210,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Air Repair Pros","cus_Rd7Co2WCxdZEZy","S1",0.1,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-21","Core trades","Multi-trade (HVAC/Plumbing/Electric)",900,990,90,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["American Home Pros","cus_RceZs14ADxuGws","S1",0.3,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-20","Specialty trades","Home Services (unspecified trade)",900,1170,270,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Chip Shop, LLC","cus_IrtaJRQ88kJELk","S1",0.1,"2027-02-01","2027-01-02","none","12 months (assumed)","2021-02-01","Specialty trades","Unclassified / non-trade",99,109,10,0.104,""],["Dayco Systems","cus_Rb7EWJkvsZ2j3j","S1",0.2,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-16","Specialty trades","Unclassified / non-trade",1100,1320,220,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["De Hart Plumbing Heating and Cooling","cus_Rg5NqqzDV2CZEb","S1",0.3,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-29","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1100,1430,330,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Do It Right Plumbers","cus_RY98Oa7bqkrig9","S1",0.1,"2027-02-01","2026-12-01","60","12 months (HubSpot)","2025-01-08","Core trades","Plumbing",700,770,70,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Exxel Mechanical Services","cus_RVzqSYlsnBeybn","S1",0.1,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-02","Core trades","HVAC",850,935,85,0.264,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Finch Home Solutions","cus_PU56GMnsdGhobn","S1",0.2,"2027-02-01","2027-01-02","none","12 months (assumed)","2024-02-01","Core trades","Multi-trade (HVAC/Plumbing/Electric)",700,840,140,0.104,""],["Hagler Heating & Cooling","cus_RYsXgqmBXcB9a0","S1",0.3,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-10","Core trades","HVAC",769,1000,231,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Hall's Heat & Air","cus_RbAP7ZYIE1UYOP","S1",0.2,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-16","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1100,1320,220,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["HarmonAire Ductless Heat Pumps","cus_Rfh0k9S8fZYDx3","S1",0.3,"2027-02-01","2026-12-01","60","12 months (HubSpot)","2025-01-28","Core trades","HVAC",650,845,195,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb. light user"],["Hesse-Schniederjan Heating and Air Conditioning","cus_PU0ioSznGgZlSX","S1",0.3,"2027-02-01","2027-01-02","none","Month-to-month (12-month point)","2024-02-01","Core trades","HVAC",700,910,210,0.104,""],["Naiad Irrigation Systems","cus_RceIlXRB9foaNK","S1",0.2,"2027-02-01","2026-12-01","60","12 months (assumed)","2025-01-20","Specialty trades","Landscaping & Lawn",749,899,150,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["OC Tasker Smart Hows","cus_L4YJzTRNuPglVX","S1",0.3,"2027-02-01","2027-01-02","none","12 months (assumed)","2022-02-01","Specialty trades","Unclassified / non-trade",129.99,169,39.01,0.104,""],["Plumbing & Heating Paramedics","cus_Ra1m49AIOwGqpB","S1",0.2,"2027-02-01","2026-12-01","60","12 months (HubSpot)","2025-01-13","Core trades","Multi-trade (HVAC/Plumbing/Electric)",650,780,130,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Triple A AC Heat Plumbing","cus_RXlUR9k2uc1ZBW","S1",0.1,"2027-02-01","2026-12-01","60","12 months (HubSpot)","2025-01-07","Core trades","Multi-trade (HVAC/Plumbing/Electric)",900,990,90,0.104,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["Western Heating and Air Conditioning","cus_RYc0pmN4lmauJl","S1",0.1,"2027-02-01","2026-12-01","60","12 months (HubSpot)","2025-01-09","Core trades","HVAC",1050,1155,105,0.264,"60-day contract with a January renewal: 1 Dec notice is too late, so it goes up 1 Feb"],["DynaMech Solutions","cus_TuJgQOVJu1QVXf","S1",0.065,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1050,1119,69,0.148,""],["Precision Garage Door Service of Central Florida","cus_TuEPRKe1Zb9GeC","S1",0.055,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Specialty trades","Garage Door",750,792,42,0.148,"Shared billing group: Precision Garage Door, one rate for the group"],["Precision Garage Door Service of Columbus","cus_TuEcVYI1nPvksG","S1",0.055,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Specialty trades","Garage Door",750,792,42,0.148,"Shared billing group: Precision Garage Door, one rate for the group"],["Precision Garage Door Service of Dallas","cus_TuErgzVEiRjrbE","S1",0.055,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Specialty trades","Garage Door",750,792,42,0.348,"Shared billing group: Precision Garage Door, one rate for the group. light user"],["Precision Garage Door Service of Jacksonville","cus_TuEYNv8CQHJKq7","S1",0.055,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Specialty trades","Garage Door",750,792,42,0.148,"Shared billing group: Precision Garage Door, one rate for the group"],["Precision Garage Door Service of Oklahoma City","cus_TuEL9B7nCsAcH2","S1",0.055,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Specialty trades","Garage Door",750,792,42,0.348,"Shared billing group: Precision Garage Door, one rate for the group. light user"],["Precision Garage Door Service of Phoenix","cus_TuESFzNDjIM3vZ","S1",0.055,"2027-02-02","2027-01-03","30","12 months (assumed)","2026-02-02","Specialty trades","Garage Door",750,792,42,0.148,"Shared billing group: Precision Garage Door, one rate for the group. light user"],["Cool Zone Air Conditioning and Heating","cus_Tuffxp4qvJTM39","S1",0.055,"2027-02-03","2027-01-04","30","12 months (assumed)","2026-02-03","Core trades","HVAC",1050,1108,58,0.348,""],["Sharp Carpet & Air Duct Cleaning","cus_NI0LyMXVEWyN4z","S1",0.1,"2027-02-03","2027-01-04","none","12 months (assumed)","2023-02-03","Cleaning","Carpet & Upholstery Cleaning",500,550,50,0.104,""],["Sharper Look Exteriors","cus_UzIvBd3GG034AC","S1",0.055,"2027-02-03","2027-01-04","30","6 months (HubSpot)","2026-08-03","Specialty trades","Roofing & Gutters",1000,1055,55,0.348,"Stripe status: live in Stripe. light user"],["Flotilla Partners LLC","cus_RiLsr8VVuBCgBR","S1",0.3,"2027-02-04","2026-12-06","60","12 months (assumed)","2025-02-04","Specialty trades","Unclassified / non-trade",1650,2145,495,0.104,""],["Metro Builders, Inc","cus_Tv4NYVWcm6Z0h7","S1",0.065,"2027-02-04","2027-01-05","30","12 months (assumed)","2026-02-04","Specialty trades","Remodeling & Construction",949,1011,62,0.148,""],["Olson Superior Plumbing","cus_RiJ1Lgjh69TLK8","S1",0.2,"2027-02-04","2026-12-06","60","12 months (HubSpot)","2025-02-04","Core trades","Plumbing",850,1020,170,0.104,""],["Legend Air - Heating & Cooling, LLC","cus_NIthfnqrKfMsHV","S1",0.2,"2027-02-05","2027-01-06","none","12 months (assumed)","2023-02-05","Core trades","HVAC",550,660,110,0.104,""],["Thompson Plumbing, Heating, Cooling & Electrical","cus_TvMFT0fLmySSCx","S1",0.055,"2027-02-05","2027-01-06","30","12 months (assumed)","2026-02-05","Core trades","Multi-trade (HVAC/Plumbing/Electric)",850,897,47,0.148,""],["NISI Home Improvement Inc.","cus_Rj7CdTDlttrMJb","S1",0.1,"2027-02-06","2026-12-08","60","12 months (assumed)","2025-02-06","Specialty trades","Remodeling & Construction",650,715,65,0.104,""],["Paradise Heating and Air","cus_Rj3lGBG763eUGG","S1",0.2,"2027-02-06","2026-12-08","60","12 months (HubSpot)","2025-02-06","Core trades","HVAC",900,1080,180,0.104,""],["Top Flight Electric","cus_PWHdKpHkpb0orp","S1",0.1,"2027-02-07","2027-01-08","none","12 months (HubSpot)","2024-02-07","Core trades","Electrical",1100,1210,110,0.104,""],["BC Power Washing Inc.","cus_NJy3H3CMNmoq0L","S1",0.2,"2027-02-08","2027-01-09","none","12 months (assumed)","2023-02-08","Cleaning","Window & Exterior Cleaning",200,240,40,0.104,""],["Brevard Commercial Cleaning LLC, DBA:  Beacon Cleaning","cus_L7ypcPUB1VyJ71","S1",0.2,"2027-02-10","2027-01-11","none","12 months (assumed)","2022-02-10","Cleaning","House & Commercial Cleaning",500,600,100,0.104,""],["Highfill Painting","cus_TxJ2aDqdiTsDcS","S1",0.045,"2027-02-10","2027-01-11","30","6 months (HubSpot)","2026-02-10","Specialty trades","Remodeling & Construction",1000,1045,45,0.148,""],["Allegiance heating and cooling","cus_TxfXj4eUyuLtKV","S1",0.045,"2027-02-11","2027-01-12","30","12 months (assumed)","2026-02-11","Core trades","HVAC",1300,1359,59,0.348,""],["Pioneer Garage Doors","cus_TxfdFY7xkRdJe7","S1",0.065,"2027-02-11","2027-01-12","30","12 months (assumed)","2026-02-11","Specialty trades","Garage Door",1300,1385,85,0.348,"Stripe status: past_due"],["Texas Air Doctors","cus_RkxsCZDAqM94zE","S1",0.2,"2027-02-11","2026-12-13","60","12 months (assumed)","2025-02-11","Core trades","HVAC",900,1080,180,0.104,""],["Home Service Solutions","cus_RlEukeDgtbIj4N","S1",0.3,"2027-02-12","2026-12-14","60","12 months (assumed)","2025-02-12","Cleaning","Window & Exterior Cleaning",500,650,150,0.104,""],["Discount Plumbing SD","cus_Rld7T4Q8XFhlgE","S1",0.1,"2027-02-13","2026-12-15","60","12 months (assumed)","2025-02-13","Core trades","Plumbing",700,770,70,0.104,""],["Tuck & Howell, Inc.","cus_RlMcxMBsxZFwHK","S1",0.2,"2027-02-13","2026-12-15","60","12 months (assumed)","2025-02-13","Core trades","Multi-trade (HVAC/Plumbing/Electric)",1100,1320,220,0.104,""],["Home Service Nerds LLC","cus_Rm1azsfCt9hZii","S1",0.3,"2027-02-14","2026-12-16","60","12 months (assumed)","2025-02-14","Core trades","HVAC",700,910,210,0.104,""],["Zeppelin Cleaning Services","cus_NMbsvhuaqJa7UN","S1",0.2,"2027-02-15","2027-01-16","none","12 months (assumed)","2023-02-15","Cleaning","House & Commercial Cleaning",500,600,100,0.104,""],["Testerman's Pro Wash","cus_NN0FXEIuYcKJT6","S1",0.1,"2027-02-16","2027-01-17","none","12 months (assumed)","2023-02-16","Cleaning","Window & Exterior Cleaning",160,176,16,0.104,""],["Busby's Heating & Air Conditioning","cus_TzuPTNXAdTX3Ht","S1",0.055,"2027-02-17","2027-01-18","30","12 months (HubSpot)","2026-02-17","Core trades","HVAC",750,792,42,0.148,""],["Electric Doctor","cus_TztWZmw25WXUuQ","S1",0.065,"2027-02-17","2027-01-18","30","12 months (assumed)","2026-02-17","Core trades","Electrical",1250,1332,82,0.348,""],["PacificPro Carpet Cleaning","cus_Rn8ZMbDB3mzoTp","S1",0.3,"2027-02-17","2026-12-19","60","12 months (assumed)","2025-02-17","Cleaning","Carpet & Upholstery Cleaning",650,845,195,0.104,""],["ProSeal Asphalt Maintenance Inc.","cus_Rn7Fy7mqtLHmPM","S1",0.1,"2027-02-17","2026-12-19","60","12 months (assumed)","2025-02-17","Specialty trades","Remodeling & Construction",850,935,85,0.264,""],["Supreme Service Today","cus_NNMnLexQj9wmRZ","S1",0.3,"2027-02-17","2027-01-18","none","12 months (assumed)","2023-02-17","Core trades","Plumbing",850,1105,255,0.264,"Stripe status: unpaid. light user"],["Richard's Heating & Air","cus_U0FQkuJfUNpMey","S1",0.045,"2027-02-18","2027-01-19","30","12 months (assumed)","2026-02-18","Core trades","HVAC",1550,1620,70,0.148,""],["Steam Master Cleaning","cus_RnaTcemTo7JmqR","S1",0.1,"2027-02-18","2026-12-20","60","12 months (HubSpot)","2025-02-18","Cleaning","Carpet & Upholstery Cleaning",2195,2415,220,0.104,"Shared billing group: Steam Master Cleaning (Dave), one rate for the group"],["AAA Movers Inc - Minneapolis","cus_RnrVIXO69gEczV","S1",0.1,"2027-02-19","2026-12-21","60","12 months (assumed)","2025-02-19","Specialty trades","Moving & Junk",625,688,63,0.264,""],["FarSuperior Partners","cus_IyaNf4J6NAvq6w","S1",0.2,"2027-02-19","2027-01-20","none","12 months (assumed)","2021-02-19","Specialty trades","Unclassified / non-trade",113,136,23,0.264,"light user"],["Kanon Electric","cus_PamI402lQipNkp","S1",0.3,"2027-02-19","2027-01-20","none","12 months (assumed)","2024-02-19","Core trades","Electrical",1250,1625,375,0.264,""],["Resicon Heating and Air, Plumbing & Electrical","cus_Rnw7HX3v4qu8js","S1",0.1,"2027-02-19","2026-12-21","60","12 months (assumed)","2025-02-19","Core trades","Multi-trade (HVAC/Plumbing/Electric)",900,990,90,0.104,""],["Allen Norris HVAC","cus_RoIYANfA9rDZQ7","S1",0.1,"2027-02-20","2026-12-22","60","12 months (assumed)","2025-02-20","Core trades","HVAC",350,385,35,0.264,"light user"],["Ayoub N&H","cus_NOTPMvQcbbZxlM","S1",0.1,"2027-02-20","2027-01-21","none","12 months (assumed)","2023-02-20","Cleaning","Carpet & Upholstery Cleaning",550,605,55,0.104,""],["Mission Comfort","cus_NOpm6SW2fdBIYN","S1",0.3,"2027-02-21","2027-01-22","none","12 months (assumed)","2023-02-21","Core trades","HVAC",500,650,150,0.104,""],["Zoom Drain Philadelphia","cus_Rog2Fzt2dOykzo","S1",0.3,"2027-02-21","2026-12-23","60","12 months (assumed)","2025-02-21","Specialty trades","Septic & Drain",599,779,180,0.104,""],["Bay Breeze chemdry","cus_NPFlbkShY8eIHU","S1",0.3,"2027-02-22","2027-01-23","none","12 months (assumed)","2023-02-22","Cleaning","Carpet & Upholstery Cleaning",75,98,23,0.104,""],["Ryson Roofing","cus_UZ34l9zQnv1tuo","S1",0.045,"2027-02-22","2027-01-23","30","3 months (HubSpot)","2026-05-22","Specialty trades","Roofing & Gutters",1300,1359,59,0.148,""],["Soft Works Power Washing","cus_NP8ub3boWL2xVq","S1",0.3,"2027-02-22","2027-01-23","none","12 months (assumed)","2023-02-22","Cleaning","Window & Exterior Cleaning",180,234,54,0.104,""],["Americas Home Pros","cus_U27dtULOi0yG9O","S1",0.065,"2027-02-23","2027-01-24","30","12 months (assumed)","2026-02-23","Specialty trades","Home Services (unspecified trade)",1200,1278,78,0.148,""],["Comfort Zone Heating & Cooling LLC","cus_U29bWD2QyU6Plo","S1",0.045,"2027-02-23","2027-01-24","30","12 months (HubSpot)","2026-02-23","Core trades","HVAC",850,889,39,0.348,""],["Top Care Cleaning","cus_LChTjIICuhgcpk","S1",0.3,"2027-02-23","2027-01-24","none","12 months (assumed)","2022-02-23","Cleaning","House & Commercial Cleaning",100,130,30,0.104,""],["Warweg & Company, Inc.","cus_NPZVpkmfDgY77R","S1",0.2,"2027-02-23","2027-01-24","none","12 months (assumed)","2023-02-23","Specialty trades","Unclassified / non-trade",550,660,110,0.104,""],["Chem-Dry of Nebraska","cus_NPeqjKR6PXrGPs","S1",0.2,"2027-02-24","2027-01-25","none","12 months (assumed)","2023-02-24","Cleaning","Carpet & Upholstery Cleaning",75,90,15,0.264,""],["Famously Clean","cus_U2WlOXC4tDC88C","S1",0.055,"2027-02-24","2027-01-25","30","12 months (assumed)","2026-02-24","Cleaning","House & Commercial Cleaning",1000,1055,55,0.148,""],["Tried & True Solutions LLC","cus_ShH2ZWSX1G2go5","S1",0.065,"2027-02-24","2027-01-25","30","12 months (assumed)","2026-02-24","Core trades","HVAC",550,586,36,0.104,"Shared billing group: Lokal (agency paying for its clients), one rate for the group. Stripe status: live in Stripe"],["Big Wave Heating and Air Conditioning","cus_RqCO9K3aOA2A64","S1",0.1,"2027-02-25","2026-12-27","60","12 months (assumed)","2025-02-25","Core trades","HVAC",500,550,50,0.264,""],["First Mate Heating & Cooling","cus_NQ1QBb7ZkywcPs","S1",0.1,"2027-02-25","2027-01-26","none","12 months (HubSpot)","2023-02-25","Core trades","HVAC",537.5,592,54.5,0.104,""],["Badger Bob's Services","cus_PdPtUlYQJvDxWn","S1",0.1,"2027-02-26","2027-01-27","none","Month-to-month (12-month point)","2024-02-26","Core trades","HVAC",1500,1650,150,0.104,""],["Certified Clean Care","cus_RqWhVmOfCOOsrI","S1",0.2,"2027-02-26","2026-12-28","60","12 months (assumed)","2025-02-26","Cleaning","House & Commercial Cleaning",1150,1380,230,0.104,""],["Chem-Dry of Long Beach and Immaculate Home Chem-Dry","cus_Pdn5wILw9wqBn3","S1",0.1,"2027-02-27","2027-01-28","none","12 months (assumed)","2024-02-27","Cleaning","Carpet & Upholstery Cleaning",200,220,20,0.104,""],["Dryer Vent Pro","cus_U3bSiIctKokWsb","S1",0.045,"2027-02-27","2027-01-28","30","12 months (assumed)","2026-02-27","Cleaning","Duct & Dryer Vent Cleaning",1000,1045,45,0.148,""],["Royalty Carpet","cus_NR0IQd34RD3EBZ","S1",0.3,"2027-02-27","2027-01-28","none","12 months (assumed)","2023-02-27","Cleaning","Carpet & Upholstery Cleaning",200,260,60,0.264,"light user"],["Scott Brothers Heating and Air","cus_Rqv77FPUMfsjT0","S1",0.2,"2027-02-27","2026-12-29","60","12 months (HubSpot)","2025-02-27","Core trades","HVAC",900,1080,180,0.104,""],["General Air Conditioning & Plumbing","cus_PeWAeP0bzsEyPh","S1",0.3,"2027-02-28","2027-01-29","none","12 months (assumed)","2024-02-29","Core trades","Multi-trade (HVAC/Plumbing/Electric)",900,1170,270,0.104,""],["Plumbing Solutions of Idaho","cus_PeZOmnNEaiAXbR","S1",0.3,"2027-02-28","2027-01-29","none","12 months (HubSpot)","2024-02-29","Core trades","Plumbing",700,910,210,0.104,""]],
  skipped: { jan: ["Tim Kyle Electric, Heating & Cooling"], feb: ["Mr. SteamLux","Nashoba Air and Boilerworks","Champion Exteriors","Lokal","Gillette Services"] },
  // Currently migrating to Chiirp AI (Migration Key): left out of the waves until the migration is done.
  migrating: [["BURNSIDE AC","Feb"]],
  // HSMH referrals (Home Service Marketing Hub, Nancy O'Hare-Zika): never upgraded (Josh, 17 Nov 2026).
  // [name, stripe id, would-be wave or '', first 2027 anniversary, contract, MRR]
  hsmh: [["West Houston Electric","cus_PQiQ6FikxoINIX","","2027-01-23","none",700],["Green Dot Heating & Air","cus_RYamD58Ep0ob7o","Feb","2027-02-01","60",900],["Mrs. Michael Plumbers, Electricians, and HVAC Technicians","cus_PYZGPvsRBr6moP","Feb","2027-02-13","none",1850],["Gianni Electrical Service","cus_RsMsHYuNJa6BVT","","2027-03-03","60",900],["Drainworks Plumbing & Septic","cus_NWJ0Su6dFhf0Ub","","2027-03-13","none",1100],["Trailblazer Plumbing","cus_PtB12gMkWDrp60","","2027-04-08","none",900],["Covenant Plumbing","cus_NmQ5LveLrnP7UZ","","2027-04-25","none",900],["Franklin Plumbing and Drain Cleaning","cus_SE4AaRCOIBwdWu","","2027-04-30","60",700],["O'Leary Plumbing, Heating, and Electrical","cus_Q7id1vktyua9II","","2027-05-17","60",700],["Draingo Plumbing & Septic Services Of Alabama","cus_UbgtXkeW41VIzL","","2027-05-29","30",850],["The Plumbing Authority","cus_Upu7QtjNspHQe6","","2027-07-06","30",1500],["Moss Mechanical","cus_SmuSdAuvEEyaIe","","2027-08-01","30",850],["Emerald Heating and Cooling","cus_T2fC0jJEfsjaAU","","2027-09-12","30",900],["Notturno Plumbing and Heating","cus_T5FlRVBBu012NB","","2027-09-19","30",800],["Stuart Services","cus_TsR4hl1WRX75u8","","2027-09-30","30",0],["Cornwell Plumbing","cus_TCMt2r8CLDJi5p","","2027-10-08","30",899],["McCullough Solutions LLC","cus_UXcuf9dvsPzCJq","","2027-10-21","30",1500],["Southport Heating","cus_UPlVrVEH3IeJOG","","2027-10-27","30",1500],["Torq Electricans","cus_TPyEXQF1SSSelh","","2027-11-13","30",550],["Ostrom Electrical Plumbing Heating and Air","cus_RDcL1paVIUIFZE","","2027-11-14","60",1550]],
  // [name, stripe id, S1|S2, would-be wave, renewal, contract, MRR, Stripe status]
  dormant: [["Fire & Ice Heating and Air Conditioning","cus_RYW970EpWvRrJU","S1","Feb","2027-02-01","60",0,"unpaid"],["Valley Wash Pros LLC","cus_RciHd0yFqmFd9f","S1","Feb","2027-02-01","60",0,"unpaid"],["Precision Garage Door Service of Tulsa","cus_TuEVpGbboFOJIi","S1","Feb","2027-02-02","30",750,"active"],["Next Phase","cus_L5O3MAhBHKsiR3","S1","Feb","2027-02-03","none",100,"active"],["Apple Door Systems","cus_PVXoIUnSFwyaEq","S1","Feb","2027-02-05","none",650,"active"],["Advanced garage doors","cus_RijEXIwPmWF9sV","S1","Feb","2027-02-05","60",550,"active"],["GeltenPro Heating","cus_L7CaAsB5PHrqGq","S1","Feb","2027-02-08","none",0,"unpaid"],["Powersol USA Marketing","cus_R9rWiTJ3mQLMwW","S1","Feb","2027-02-13","none",0,"active"],["Above and Below Contracting","cus_NM74xSwlOF3La8","S1","Feb","2027-02-14","none",200,"active"],["WireNut Home Services","cus_PZiruVsCbrv90T","S2","Feb","2027-02-16","none",2050,"live in Stripe"],["Rapid Response Restoration","cus_TzULa1vjC85MIv","S1","Feb","2027-02-16","30",500,"active"],["Madewell Roofing and Exteriors","cus_RnZSAYCS3tyAGs","S1","Feb","2027-02-18","60",0,"unpaid"],["ChemDry of Seattle & Snohomish","cus_NQ2Me8Tdz3S5e7","S1","Feb","2027-02-25","none",0,"unpaid"],["My Aire","cus_LDrPHzDAnrocM8","S1","Feb","2027-02-26","none",0,"unpaid"],["Professional Carpet Systems","cus_Ktzvmgcik1Sza0","S1","Jan","2027-01-04","none",95,"active"],["United Safety HomeServices","cus_Tk7PYRNTEK0nEP","S1","Jan","2027-01-06","30",0,"unpaid"],["Aspen Pressure Washing","cus_UZ5yVZQaepV1nD","S1","Jan","2027-01-22","30",750,"active"],["West Houston Electric","cus_PQiQ6FikxoINIX","S1","Jan","2027-01-23","none",700,"active"],["Elite Pro Services","cus_PojpNg7gVHuEsf","S1","Jan","2027-01-24","none",50,"active"],["The Drain King","cus_L1waFOSNaj36JI","S1","Jan","2027-01-25","none",95,"active"],["King Electric LLC","cus_Rgm1zA7X8fbxCw","S1","Jan","2027-01-31","60",0,"unpaid"]],
  // [first increase month, accounts, MRR of paying ones, added at low / middle / high rates] (planning only after Feb)
  months: [["2027-01",52,40783,2639,4340,6045],["2027-02",108,70698,5784,10720,15656],["2027-03",97,73424,5295,9252,13221],["2027-04",94,72073,5942,11063,16190],["2027-05",77,54587,4107,7325,10558],["2027-06",75,50320,3453,5867,8292],["2027-07",75,56890,3650,5965,8287],["2027-08",94,58456,3952,6661,9381],["2027-09",72,62037,3794,6025,8252],["2027-10",86,69495,4507,7422,10340],["2027-11",67,39910,2808,4845,6879],["2027-12",48,37897,2787,4920,7049],["later",2,333,16,19,22]],
};

// ---- The new churn model and its two upgrade lists (Josh, 13 Nov 2026: "two
// goals highest revenue increasing upgrade list and lowest churn with price
// increase list"; "get the upgrade list and models into the site"). From the
// other chat's churn_models.py v2 with its audit fixes (13 Nov 2026), scored
// book was site/upgrade_model_p.json (removed 16 Nov 2026 with its tab; Josh: the Jan 1 tab is the plan). Stages per account:
//   1 Baseline  Model C: 3-month churn with no increase (fit on 643 $500+ accounts); scored in the file as pC.
//   2 Notice    Model L: lift on top of the account's own baseline, fit on the 36 August test accounts:
//               logit p = logit pC + b0 (any increase) + b1 x log10(clip($ increase) / 300) + b2 x cleaning.
//               (Model P, which could put an increase below baseline, is now reference only.)
//   3 First bill not modelled yet (0).
//   4 Combine   total = max(L, C); increase-driven = total - C (always above 0 now).
//   5 Pick      every +$10 step up to the tested top; expected gain on TOTAL spend (fee + add-ons + overage):
//               (spend + D)(1 - total) - spend(1 - C).
// The two lists differ only in step 5's limit:
//   revenue:   the most gain with increase-driven churn at or under 10 points (the model's own rule;
//              reproduces its CSV for every account).
//   lowChurn:  the most gain with TOTAL churn at or under the cap (10% by default), so an account whose
//              baseline is already near the cap is not asked.
export function modelPNotice(spec, a, d) {
  const L = spec.L;
  const [lo, hi] = spec.tested;
  const pc = Math.min(Math.max(a.pC, 1e-6), 1 - 1e-6);
  const z = Math.log(pc / (1 - pc)) + L.b0_any_increase
    + L.b1_per_log10_usd * Math.log10(Math.min(Math.max(d, lo), hi) / L.ref_usd) + (a.cleaning ? L.b2_cleaning : 0);
  return 1 / (1 + Math.exp(-z));
}
export const MODEL_P_STEP = 10;
export function modelPSteps(spec) {
  const top = Math.floor(spec.tested[1] / MODEL_P_STEP) * MODEL_P_STEP;
  const out = [];
  for (let d = MODEL_P_STEP; d <= top; d += MODEL_P_STEP) out.push(d);
  return out;
}
export function modelPAsk(spec, a, { goal = 'revenue', cap = 0.10, steps = modelPSteps(spec) } = {}) {
  let best = null;
  for (const d of steps) {
    const pP = modelPNotice(spec, a, d);
    const total = Math.max(pP, a.pC);
    const driven = total - a.pC;
    const ok = goal === 'revenue' ? driven <= 0.10 + 1e-9 : total <= cap + 1e-9;
    if (!ok) continue;
    const gain = (a.spend + d) * (1 - total) - a.spend * (1 - a.pC);
    if (!best || gain > best.gain) best = { d, pP, total, driven, gain };
  }
  return best && best.gain > 0 ? { ...best, asked: true } : { d: 0, asked: false, total: a.pC, driven: 0, gain: 0 };
}
// Twelve months of a list both ways, on total spend. With no increase each
// account leaves at its baseline: Model C's 3-month churn as a monthly rate.
// With the increase, the extra the notice causes (total - baseline) leaves in
// month 1, then the same baseline every month. Month 0 is today.
export function modelPProject(rows, horizon = 12) {
  const none = { mrr: new Array(horizon + 1).fill(0), logos: new Array(horizon + 1).fill(0) };
  const rise = { mrr: new Array(horizon + 1).fill(0), logos: new Array(horizon + 1).fill(0) };
  for (const { a, ask } of rows) {
    const m = 1 - Math.pow(1 - a.pC, 1 / 3);
    const extra = Math.max(0, ask.total - a.pC);
    for (let t = 0; t <= horizon; t += 1) {
      const keep = Math.pow(1 - m, t);
      none.mrr[t] += a.spend * keep; none.logos[t] += keep;
      const keepR = t === 0 ? 1 : keep * (1 - extra);
      rise.mrr[t] += (t === 0 ? a.spend : a.spend + ask.d) * keepR; rise.logos[t] += keepR;
    }
  }
  const sum12 = x => x.mrr.slice(1).reduce((s, v) => s + v, 0);
  return { none, rise, revenue12: { none: sum12(none), rise: sum12(rise) } };
}

// The Jan 1 platform pilot, phase 1 (Josh, 13 Nov 2026: "update" with
// price_test_wave1_60_accounts (2).csv, the latest): 60 accounts on the Chiirp Stripe account, all told on
// Cleaners keep the list's own forecasts (Josh, 16 Nov 2026: the ranges stay as sent to Ryan, Taylor and
// Alicia). Without the notice model's cleaning term the pilot would add more (+$3,015); left as upside.
// 1 Dec (the list's two batches were dropped, Josh 16 Nov 2026; the batch field stays in the data), arms of +20%, +30% and +60% of the platform price (arm, dTest), then capped (cap: +30%
// at most, +20% for cleaners, a +100% minimum for small accounts); d, pct and newPrice are after
// the cap. base = Model C 3-month churn with no increase, fc = the model at the capped increase.
// flags = the list's review flags. paid / paid12 = what it paid Nov 2025 to Oct 2026, from the
// list pasted earlier the same day; for the 7 accounts not on it, net successful Stripe charges by
// calendar month (the same method reproduces that list exactly for the accounts in both). credit = bought credits
// in Stripe S1 Aug to Oct (credit price held to the read-out).
export const PRICE_TEST_P1 = [
  {"id": "cus_LlhBy1qi6KDAmW", "client": "2597", "name": "Naugher Heating and Cooling", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 1", "age": 4.5, "replying": 25, "price": 200.0, "spend": 224.0, "arm": "+20%", "dTest": 40.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "none", "base": 0.192, "fc": 0.303, "flags": null, "credit": false, "paid": [212.0, 212.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0], "paid12": 2664.0},
  {"id": "cus_LsOCrjmicWtR5M", "client": "2642", "name": "Neighborly Plumbing & Services", "industry": "Plumbing", "group": "Core trades", "band": "<$500", "batch": "Batch 2", "age": 4.4, "replying": 45, "price": 200.0, "spend": 226.9, "arm": "+20%", "dTest": 40.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "none", "base": 0.19, "fc": 0.3, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 226.9, 226.9, 226.9, 226.9, 226.9, 226.9, 226.9], "paid12": 2648.3},
  {"id": "cus_LTGYIz5lg1u1xa", "client": "2504", "name": "Pure Aire", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 1", "age": 4.6, "replying": 175, "price": 200.0, "spend": 445.33, "arm": "+60%", "dTest": 120.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "30% cap", "base": 0.109, "fc": 0.183, "flags": null, "credit": true, "paid": [412.0, 512.0, 412.0, 412.0, 412.0, 412.0, 512.0, 412.0, 412.0, 412.0, 512.0, 412.0], "paid12": 5244.0},
  {"id": "cus_LcLavIuvAhmR1I", "client": "2564", "name": "Superior Air Duct", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 2", "age": 4.5, "replying": 41, "price": 200.0, "spend": 224.0, "arm": "+60%", "dTest": 120.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "30% cap", "base": 0.145, "fc": 0.236, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0, 224.0], "paid12": 2652.0},
  {"id": "cus_LugkJqcqUUO12r", "client": "2693", "name": "Family Heating & Air Conditioning", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 1", "age": 4.4, "replying": 38, "price": 200.0, "spend": 212.0, "arm": "+30%", "dTest": 60.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "none", "base": 0.17, "fc": 0.272, "flags": "1 failed charge(s) in 3 mo; refund $200 in 3 mo", "credit": false, "paid": [0.0, 412.0, 424.0, 424.0, 424.0, 424.0, 12.0, 12.0, 12.0, 224.0, 28.61, 224.0], "paid12": 2620.61},
  {"id": "cus_SkGx3KLhQQ5Ygf", "client": "5331", "name": "Balanced Comfort", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 1", "age": 1.3, "replying": 126, "price": 425.0, "spend": 437.0, "arm": "+20%", "dTest": 85.0, "d": 85.0, "pct": 20.0, "newPrice": 510.0, "cap": "none", "base": 0.106, "fc": 0.178, "flags": "Stripe subscription $425 vs fee+add-ons $437: confirm line items", "credit": false, "paid": [425.0, 625.0, 1225.0, 525.0, 425.0, 425.0, 425.0, 425.0, 425.0, 425.0, 425.0, 425.0], "paid12": 6200.0},
  {"id": "cus_LNf2NXYU5vUkGa", "client": "2479", "name": "HomePros Cooling and Heating", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 2", "age": 4.6, "replying": 50, "price": 200.0, "spend": 212.0, "arm": "+30%", "dTest": 60.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "none", "base": 0.166, "fc": 0.266, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0], "paid12": 2544.0},
  {"id": "cus_SOcVlVTgSqX86l", "client": "5208", "name": "All Weather Heating and Air Conditioning", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 1", "age": 1.5, "replying": 42, "price": 350.0, "spend": 362.0, "arm": "+30%", "dTest": 105.0, "d": 105.0, "pct": 30.0, "newPrice": 455.0, "cap": "none", "base": 0.187, "fc": 0.296, "flags": null, "credit": false, "paid": [362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0], "paid12": 4344.0},
  {"id": "cus_QaGGBPQsBTQ8YS", "client": "4560", "name": "TemperaturePro Mokena", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 1", "age": 2.3, "replying": 21, "price": 400.0, "spend": 462.0, "arm": "+60%", "dTest": 240.0, "d": 120.0, "pct": 30.0, "newPrice": 520.0, "cap": "30% cap", "base": 0.161, "fc": 0.259, "flags": "borderline engagement (<25 replying/mo); franchise location: other locations are customers", "credit": false, "paid": [462.0, 462.0, 462.0, 462.0, 462.0, 462.0, 462.0, 462.0, 462.0, 462.0, 462.0, 462.0], "paid12": 5544.0},
  {"id": "cus_LSzZBTCempaDUL", "client": "2502", "name": "Tri Star Electrical, LLC", "industry": "Electrical", "group": "Core trades", "band": "<$500", "batch": "Batch 2", "age": 4.6, "replying": 76, "price": 200.0, "spend": 212.0, "arm": "+20%", "dTest": 40.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "none", "base": 0.178, "fc": 0.283, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0], "paid12": 2544.0},
  {"id": "cus_M0IpsZtN4MvjgC", "client": "2720", "name": "Front Range Water Heater and Excavation", "industry": "Plumbing", "group": "Core trades", "band": "<$500", "batch": "Batch 2", "age": 4.4, "replying": 69, "price": 200.0, "spend": 212.0, "arm": "+60%", "dTest": 120.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "30% cap", "base": 0.181, "fc": 0.287, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0], "paid12": 2544.0},
  {"id": "cus_OFG268mGL2dWap", "client": "3595", "name": "Arndt Heating and Cooling LLC", "industry": "HVAC", "group": "Core trades", "band": "<$500", "batch": "Batch 2", "age": 3.3, "replying": 35, "price": 350.0, "spend": 362.0, "arm": "+30%", "dTest": 105.0, "d": 105.0, "pct": 30.0, "newPrice": 455.0, "cap": "none", "base": 0.175, "fc": 0.279, "flags": null, "credit": false, "paid": [362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0], "paid12": 4344.0},
  {"id": "cus_RLph6XjAWWGR3o", "client": "4858", "name": "SBC Cooling + Heating", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 1.9, "replying": 142, "price": 650.0, "spend": 712.0, "arm": "+30%", "dTest": 195.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "none", "base": 0.122, "fc": 0.205, "flags": "Stripe subscription $700 vs fee+add-ons $712: confirm line items", "credit": false, "paid": [700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0], "paid12": 8400.0},
  {"id": "cus_Njkmo8ZW2q3qoJ", "client": "3389", "name": "Air Unlimited Heating and Cooling", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 3.6, "replying": 112, "price": 365.0, "spend": 600.33, "arm": "+30%", "dTest": 110.0, "d": 105.0, "pct": 28.8, "newPrice": 470.0, "cap": "30% cap", "base": 0.141, "fc": 0.231, "flags": null, "credit": true, "paid": [362.0, 362.0, 562.0, 562.0, 562.0, 562.0, 562.0, 562.0, 562.0, 562.0, 562.0, 577.0], "paid12": 6359.0},
  {"id": "cus_P04KuvlP5JIW0y", "client": "3830", "name": "JDV electric", "industry": "Electrical", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 3.0, "replying": 62, "price": 650.0, "spend": 751.0, "arm": "+60%", "dTest": 300.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "30% cap", "base": 0.101, "fc": 0.173, "flags": "texts down 69% (2848 -> 878)", "credit": true, "paid": [912.0, 912.0, 1012.0, 1050.4, 963.0, 963.0, 1263.0, 863.0, 751.0, 951.0, 751.0, 751.0], "paid12": 11142.4},
  {"id": "cus_TEFsfPRCjusrI8", "client": "5515", "name": "Guardian Plumbing and Heating", "industry": "Multi-trade (HVAC/Plumbing/Electric)", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 1.1, "replying": 46, "price": 599.0, "spend": 649.0, "arm": "+20%", "dTest": 120.0, "d": 120.0, "pct": 20.0, "newPrice": 719.0, "cap": "none", "base": 0.134, "fc": 0.22, "flags": "just over 1 year old", "credit": false, "paid": [649.0, 649.0, 649.0, 649.0, 649.0, 649.0, 649.0, 649.0, 649.0, 649.0, 0.0, 0.0], "paid12": 6490.0},
  {"id": "cus_Ob1nZA6Iy9S2XH", "client": "3724", "name": "GRmetro Heating and Cooling Inc", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 3.2, "replying": 20, "price": 500.0, "spend": 762.0, "arm": "+60%", "dTest": 300.0, "d": 150.0, "pct": 30.0, "newPrice": 650.0, "cap": "30% cap", "base": 0.158, "fc": 0.256, "flags": "borderline engagement (<25 replying/mo)", "credit": false, "paid": [762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0], "paid12": 9144.0},
  {"id": "cus_SJNsRs5ZVHjaP1", "client": "5181", "name": "Hawley Air Heating and Cooling", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 1.5, "replying": 245, "price": 650.0, "spend": 662.0, "arm": "+30%", "dTest": 195.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "none", "base": 0.114, "fc": 0.193, "flags": null, "credit": false, "paid": [662.0, 762.0, 662.0, 762.0, 662.0, 662.0, 862.0, 862.0, 662.0, 662.0, 662.0, 662.0], "paid12": 8544.0},
  {"id": "cus_Rfh0k9S8fZYDx3", "client": "4945", "name": "HarmonAire Ductless Heat Pumps", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 1.8, "replying": 31, "price": 650.0, "spend": 662.0, "arm": "+60%", "dTest": 300.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "30% cap", "base": 0.333, "fc": 0.481, "flags": null, "credit": false, "paid": [662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0], "paid12": 7944.0},
  {"id": "cus_OawUwgvQkuFdIf", "client": "2983", "name": "Western HVAC Services LLC", "industry": "Multi-trade (HVAC/Plumbing/Electric)", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 4.0, "replying": 280, "price": 200.0, "spend": 651.02, "arm": "+60%", "dTest": 120.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "30% cap", "base": 0.065, "fc": 0.113, "flags": "pays $651/mo vs $262 subscription (usage/overage)", "credit": true, "paid": [362.0, 762.0, 662.0, 262.0, 262.0, 784.35, 784.35, 784.35, 784.35, 584.35, 784.35, 584.35], "paid12": 7400.45},
  {"id": "cus_Sr3z1geiXNzEWI", "client": "5374", "name": "Safety First Electric", "industry": "Electrical", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 1.2, "replying": 41, "price": 700.0, "spend": 712.0, "arm": "+20%", "dTest": 140.0, "d": 140.0, "pct": 20.0, "newPrice": 840.0, "cap": "none", "base": 0.169, "fc": 0.271, "flags": "Stripe subscription $700 vs fee+add-ons $712: confirm line items; just over 1 year old", "credit": false, "paid": [700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0, 700.0], "paid12": 8400.0},
  {"id": "cus_NfctXAW1XuFkPb", "client": "3344", "name": "Efficient Comfort", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 3.6, "replying": 222, "price": 700.0, "spend": 762.0, "arm": "+20%", "dTest": 140.0, "d": 140.0, "pct": 20.0, "newPrice": 840.0, "cap": "none", "base": 0.094, "fc": 0.159, "flags": null, "credit": false, "paid": [1112.0, 1112.0, 1112.0, 1112.0, 1112.0, 1112.0, 1112.0, 1156.63, 1156.63, 1156.63, 626.94, 791.75], "paid12": 12672.58},
  {"id": "cus_T7F8VycHq6tCKg", "client": "5480", "name": "Mariner Mechanical HVAC", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 1.1, "replying": 21, "price": 699.0, "spend": 711.0, "arm": "+20%", "dTest": 140.0, "d": 140.0, "pct": 20.0, "newPrice": 839.0, "cap": "none", "base": 0.186, "fc": 0.294, "flags": "Stripe subscription $699 vs fee+add-ons $711: confirm line items; borderline engagement (<25 replying/mo); just over 1 year old", "credit": false, "paid": [699.0, 699.0, 699.0, 699.0, 699.0, 699.0, 699.0, 699.0, 699.0, 699.0, 699.0, 699.0], "paid12": 8388.0},
  {"id": "cus_RYsXgqmBXcB9a0", "client": "4910", "name": "Hagler Heating & Cooling", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 1.8, "replying": 39, "price": 699.0, "spend": 781.0, "arm": "+30%", "dTest": 210.0, "d": 205.0, "pct": 29.3, "newPrice": 904.0, "cap": "30% cap", "base": 0.15, "fc": 0.247, "flags": null, "credit": false, "paid": [761.0, 761.0, 761.0, 761.0, 781.0, 781.0, 781.0, 781.0, 781.0, 781.0, 781.0, 781.0], "paid12": 9292.0},
  {"id": "cus_SWnpp6IDj9r5JO", "client": "5264", "name": "Ethical Plumbing", "industry": "Plumbing", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 1.4, "replying": 157, "price": 600.0, "spend": 612.0, "arm": "+20%", "dTest": 120.0, "d": 120.0, "pct": 20.0, "newPrice": 720.0, "cap": "none", "base": 0.079, "fc": 0.135, "flags": "Stripe subscription $600 vs fee+add-ons $612: confirm line items", "credit": false, "paid": [600.0, 600.0, 600.0, 600.0, 600.0, 600.0, 600.0, 600.0, 636.0, 0.0, 0.0, 636.0], "paid12": 6072.0},
  {"id": "cus_PU0ioSznGgZlSX", "client": "3997", "name": "Hesse Heat & Air", "industry": "HVAC", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 2.8, "replying": 138, "price": 650.0, "spend": 754.67, "arm": "+60%", "dTest": 300.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "30% cap", "base": 0.11, "fc": 0.187, "flags": null, "credit": false, "paid": [712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 753.6, 753.6, 753.6, 753.6], "paid12": 8710.4},
  {"id": "cus_Rld7T4Q8XFhlgE", "client": "4999", "name": "Discount Plumbing SD", "industry": "Plumbing", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 1.7, "replying": 20, "price": 650.0, "spend": 712.0, "arm": "+60%", "dTest": 300.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "30% cap", "base": 0.128, "fc": 0.214, "flags": "borderline engagement (<25 replying/mo)", "credit": false, "paid": [712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0], "paid12": 8544.0},
  {"id": "cus_PeZOmnNEaiAXbR", "client": "4111", "name": "Plumbing Solutions of Idaho", "industry": "Plumbing", "group": "Core trades", "band": "$500-799", "batch": "Batch 1", "age": 2.7, "replying": 69, "price": 650.0, "spend": 712.0, "arm": "+30%", "dTest": 195.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "none", "base": 0.105, "fc": 0.179, "flags": null, "credit": false, "paid": [712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0], "paid12": 8544.0},
  {"id": "cus_TFloMZUR0UrAde", "client": "5527", "name": "Evergreen Plumbing LLC", "industry": "Plumbing", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 1.1, "replying": 91, "price": 650.0, "spend": 748.75, "arm": "+30%", "dTest": 195.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "none", "base": 0.117, "fc": 0.197, "flags": "Stripe subscription $700 vs fee+add-ons $712: confirm line items; 1 failed charge(s) in 3 mo; texts down 70% (2803 -> 827); just over 1 year old", "credit": false, "paid": [73.0, 700.0, 700.0, 700.0, 700.0, 700.0, 748.75, 748.75, 748.75, 748.75, 748.75, 748.75], "paid12": 8065.5},
  {"id": "cus_NFSrLrc4griUaZ", "client": "3115", "name": "MyGuy Plumbing", "industry": "Plumbing", "group": "Core trades", "band": "$500-799", "batch": "Batch 2", "age": 3.8, "replying": 139, "price": 500.0, "spend": 762.0, "arm": "+20%", "dTest": 100.0, "d": 100.0, "pct": 20.0, "newPrice": 600.0, "cap": "none", "base": 0.103, "fc": 0.173, "flags": null, "credit": false, "paid": [762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0, 762.0], "paid12": 9144.0},
  {"id": "cus_LpjEXMcyuHIdWE", "client": "2607", "name": "Silver Bells", "industry": "Lighting Installation", "group": "Specialty trades", "band": "<$500", "batch": "Batch 1", "age": 4.4, "replying": 55, "price": 350.0, "spend": 362.0, "arm": "+20%", "dTest": 70.0, "d": 70.0, "pct": 20.0, "newPrice": 420.0, "cap": "none", "base": 0.201, "fc": 0.315, "flags": null, "credit": false, "paid": [362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0, 362.0], "paid12": 4344.0},
  {"id": "cus_LdLAQJ13Jk7xKd", "client": "2571", "name": "K & B Doormasters", "industry": "Remodeling & Construction", "group": "Specialty trades", "band": "<$500", "batch": "Batch 2", "age": 4.5, "replying": 61, "price": 200.0, "spend": 226.0, "arm": "+20%", "dTest": 40.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "none", "base": 0.158, "fc": 0.255, "flags": "card expiring by 12/31", "credit": false, "paid": [212.0, 212.0, 212.0, 226.0, 326.0, 226.0, 226.0, 226.0, 226.0, 226.0, 226.0, 226.0], "paid12": 2770.0},
  {"id": "cus_L4YJzTRNuPglVX", "client": "2340", "name": "OC Tasker", "industry": "Handyman", "group": "Specialty trades", "band": "<$500", "batch": "Batch 1", "age": 4.8, "replying": 46, "price": 129.99, "spend": 139.99, "arm": "+30%", "dTest": 130.0, "d": 130.0, "pct": 100.0, "newPrice": 259.99, "cap": "small account: +100% minimum", "base": 0.19, "fc": 0.3, "flags": "card expiring by 12/31", "credit": false, "paid": [139.99, 139.99, 139.99, 139.99, 139.99, 139.99, 139.99, 139.99, 139.99, 139.99, 139.99, 139.99], "paid12": 1679.88},
  {"id": "cus_LVCa2YzXkf1EoX", "client": "2521", "name": "JunkMD", "industry": "Moving & Junk", "group": "Specialty trades", "band": "<$500", "batch": "Batch 1", "age": 4.6, "replying": 96, "price": 200.0, "spend": 212.0, "arm": "+60%", "dTest": 120.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "30% cap", "base": 0.106, "fc": 0.178, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0], "paid12": 2544.0},
  {"id": "cus_LMgT1QBF4PYQ33", "client": "2468", "name": "Westlake Glass", "industry": "Remodeling & Construction", "group": "Specialty trades", "band": "<$500", "batch": "Batch 2", "age": 4.6, "replying": 104, "price": 100.0, "spend": 119.45, "arm": "+60%", "dTest": 100.0, "d": 100.0, "pct": 100.0, "newPrice": 200.0, "cap": "small account: +100% minimum", "base": 0.197, "fc": 0.309, "flags": null, "credit": false, "paid": [112.0, 112.0, 112.0, 112.0, 119.35, 119.45, 119.45, 119.45, 119.45, 119.45, 119.45, 119.45], "paid12": 1403.5},
  {"id": "cus_Ktnan1TQQrtH2m", "client": "2288", "name": "Audio Video Concepts", "industry": "Home AV / Smart Home", "group": "Specialty trades", "band": "<$500", "batch": "Batch 2", "age": 4.9, "replying": 30, "price": 60.0, "spend": 72.0, "arm": "+30%", "dTest": 60.0, "d": 60.0, "pct": 100.0, "newPrice": 120.0, "cap": "small account: +100% minimum", "base": 0.278, "fc": 0.413, "flags": null, "credit": false, "paid": [110.0, 72.0, 72.0, 72.0, 72.0, 72.0, 72.0, 72.0, 72.0, 72.0, 72.0, 72.0], "paid12": 902.0},
  {"id": "cus_PRQcOZwENqEBHj", "client": "3981", "name": "Udderly Gutters", "industry": "Roofing & Gutters", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 2.8, "replying": 21, "price": 650.0, "spend": 662.0, "arm": "+30%", "dTest": 195.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "none", "base": 0.188, "fc": 0.301, "flags": "borderline engagement (<25 replying/mo)", "credit": false, "paid": [862.0, 1322.0, 962.0, 1262.0, 862.0, 862.0, 862.0, 862.0, 862.0, 431.0, 862.0, 0.0], "paid12": 10011.0},
  {"id": "cus_TGsJY224yndfUO", "client": "5532", "name": "Concierge Home Remodeling", "industry": "Remodeling & Construction", "group": "Specialty trades", "band": "<$500", "batch": "Batch 1", "age": 1.1, "replying": 83, "price": 450.0, "spend": 462.0, "arm": "+60%", "dTest": 270.0, "d": 135.0, "pct": 30.0, "newPrice": 585.0, "cap": "30% cap", "base": 0.104, "fc": 0.175, "flags": "Stripe subscription $450 vs fee+add-ons $462: confirm line items; just over 1 year old", "credit": false, "paid": [450.0, 450.0, 450.0, 450.0, 450.0, 450.0, 450.0, 450.0, 450.0, 450.0, 450.0, 450.0], "paid12": 5400.0},
  {"id": "cus_NCo49l8dwDpgJ8", "client": "3096", "name": "Door Serv Pro", "industry": "Remodeling & Construction", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 3.8, "replying": 144, "price": 425.0, "spend": 687.0, "arm": "+60%", "dTest": 255.0, "d": 125.0, "pct": 29.4, "newPrice": 550.0, "cap": "30% cap", "base": 0.114, "fc": 0.19, "flags": "1 failed charge(s) in 3 mo", "credit": false, "paid": [487.0, 687.0, 687.0, 687.0, 687.0, 687.0, 687.0, 687.0, 687.0, 687.0, 687.0, 687.0], "paid12": 8044.0},
  {"id": "cus_LVcUUcvNOfPBpr", "client": "2525", "name": "The Junk Medics", "industry": "Moving & Junk", "group": "Specialty trades", "band": "<$500", "batch": "Batch 2", "age": 4.6, "replying": 33, "price": 200.0, "spend": 212.0, "arm": "+30%", "dTest": 60.0, "d": 60.0, "pct": 30.0, "newPrice": 260.0, "cap": "none", "base": 0.112, "fc": 0.187, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0], "paid12": 2544.0},
  {"id": "cus_Rj7CdTDlttrMJb", "client": "4974", "name": "NISI Home Improvement Inc.", "industry": "Remodeling & Construction", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 1.8, "replying": 36, "price": 650.0, "spend": 662.0, "arm": "+20%", "dTest": 130.0, "d": 130.0, "pct": 20.0, "newPrice": 780.0, "cap": "none", "base": 0.149, "fc": 0.242, "flags": null, "credit": false, "paid": [662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0], "paid12": 7944.0},
  {"id": "cus_LpfSKitXWOtm4d", "client": "2606", "name": "Dryer Vent Tech", "industry": "Duct & Dryer Vent Cleaning", "group": "Specialty trades", "band": "<$500", "batch": "Batch 2", "age": 4.4, "replying": 92, "price": 130.0, "spend": 187.36, "arm": "+20%", "dTest": 130.0, "d": 130.0, "pct": 100.0, "newPrice": 260.0, "cap": "small account: +100% minimum", "base": 0.128, "fc": 0.211, "flags": "1 failed charge(s) in 3 mo; pays $187/mo vs $142 subscription (usage/overage)", "credit": true, "paid": [242.0, 142.0, 342.0, 142.0, 142.0, 254.03, 254.03, 154.03, 154.03, 154.03, 154.03, 254.03], "paid12": 2388.21},
  {"id": "cus_Rog2Fzt2dOykzo", "client": "5021", "name": "Zoom Drain Philadelphia", "industry": "Septic & Drain", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 1.7, "replying": 182, "price": 599.0, "spend": 646.94, "arm": "+30%", "dTest": 180.0, "d": 175.0, "pct": 29.2, "newPrice": 774.0, "cap": "30% cap", "base": 0.09, "fc": 0.154, "flags": "franchise location: other locations are customers", "credit": false, "paid": [611.0, 611.0, 646.94, 634.34, 646.94, 646.94, 646.94, 646.94, 646.94, 646.94, 646.94, 646.94], "paid12": 7678.8},
  {"id": "cus_T2jcQhoDFrZg3j", "client": "5453", "name": "Culligan of Charlotte", "industry": "Water Treatment", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 1.2, "replying": 24, "price": 699.0, "spend": 761.0, "arm": "+30%", "dTest": 210.0, "d": 205.0, "pct": 29.3, "newPrice": 904.0, "cap": "30% cap", "base": 0.166, "fc": 0.27, "flags": "past dispute; borderline engagement (<25 replying/mo); just over 1 year old", "credit": false, "paid": [761.0, 0.0, 761.0, 761.0, 1522.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0], "paid12": 9132.0},
  {"id": "cus_SE4AaRCOIBwdWu", "client": "5143", "name": "Franklin Plumbing and Drain Cleaning", "industry": "Septic & Drain", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 1.5, "replying": 21, "price": 650.0, "spend": 765.33, "arm": "+20%", "dTest": 130.0, "d": 130.0, "pct": 20.0, "newPrice": 780.0, "cap": "none", "base": 0.12, "fc": 0.199, "flags": "borderline engagement (<25 replying/mo)", "credit": false, "paid": [712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 712.0, 764.0, 764.0, 764.0, 764.0, 768.0], "paid12": 8808.0},
  {"id": "cus_QyCxH22rAzwROW", "client": "4727", "name": "KJ Doors", "industry": "Garage Door", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 2.1, "replying": 74, "price": 650.0, "spend": 752.0, "arm": "+30%", "dTest": 195.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "none", "base": 0.023, "fc": 0.042, "flags": null, "credit": false, "paid": [712.0, 712.0, 712.0, 751.0, 738.4, 751.0, 751.0, 751.0, 751.0, 751.0, 751.0, 751.0], "paid12": 8882.4},
  {"id": "cus_RFqmdvqPvUYJJo", "client": "4829", "name": "A&C Pest Management", "industry": "Pest Control", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 2.0, "replying": 111, "price": 650.0, "spend": 662.0, "arm": "+60%", "dTest": 300.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "30% cap", "base": 0.134, "fc": 0.223, "flags": null, "credit": false, "paid": [662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0, 662.0], "paid12": 7944.0},
  {"id": "cus_T1dn64GvE7VyrA", "client": "5437", "name": "Routon Enterprises, Inc. DBA American Le", "industry": "Leak Detection", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 1.2, "replying": 38, "price": 699.0, "spend": 761.0, "arm": "+20%", "dTest": 140.0, "d": 140.0, "pct": 20.0, "newPrice": 839.0, "cap": "none", "base": 0.155, "fc": 0.251, "flags": "just over 1 year old", "credit": false, "paid": [761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0, 761.0], "paid12": 9132.0},
  {"id": "cus_Sdbj7u5AfnZ2AY", "client": "5292", "name": "Register Appliance Service", "industry": "Appliance Repair", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 1.3, "replying": 378, "price": 499.0, "spend": 511.0, "arm": "+30%", "dTest": 150.0, "d": 145.0, "pct": 29.1, "newPrice": 644.0, "cap": "30% cap", "base": 0.118, "fc": 0.197, "flags": "Stripe subscription $499 vs fee+add-ons $511: confirm line items", "credit": true, "paid": [499.0, 699.0, 599.0, 499.0, 699.0, 499.0, 899.0, 799.0, 699.0, 599.0, 499.0, 499.0], "paid12": 7488.0},
  {"id": "cus_PqUhLhPHcjTGPx", "client": "4180", "name": "Gutter Gliders", "industry": "Roofing & Gutters", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 2.6, "replying": 85, "price": 500.0, "spend": 512.0, "arm": "+20%", "dTest": 100.0, "d": 100.0, "pct": 20.0, "newPrice": 600.0, "cap": "none", "base": 0.091, "fc": 0.155, "flags": null, "credit": false, "paid": [712.0, 712.0, 512.0, 512.0, 512.0, 512.0, 512.0, 512.0, 512.0, 512.0, 512.0, 512.0], "paid12": 6544.0},
  {"id": "cus_QWTO2UxyuCaUT5", "client": "4529", "name": "OGC LTD", "industry": "Remodeling & Construction", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 2.3, "replying": 85, "price": 650.0, "spend": 650.0, "arm": "+60%", "dTest": 300.0, "d": 195.0, "pct": 30.0, "newPrice": 845.0, "cap": "30% cap", "base": 0.14, "fc": 0.232, "flags": null, "credit": false, "paid": [650.0, 650.0, 650.0, 650.0, 650.0, 650.0, 650.0, 650.0, 650.0, 650.0, 650.0, 650.0], "paid12": 7800.0},
  {"id": "cus_ONRa6Iw0cg5yu6", "client": "3638", "name": "A-1 Chimney Specialist LLC", "industry": "Hearth & Fireplace", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 3.3, "replying": 34, "price": 650.0, "spend": 785.67, "arm": "+20%", "dTest": 130.0, "d": 130.0, "pct": 20.0, "newPrice": 780.0, "cap": "none", "base": 0.193, "fc": 0.304, "flags": null, "credit": false, "paid": [724.0, 724.0, 724.0, 724.0, 724.0, 724.0, 784.13, 784.13, 784.13, 784.13, 784.13, 784.13], "paid12": 9048.78},
  {"id": "cus_T6TJKjFc9U9f1o", "client": "5477", "name": "Alan Smith Pool Plastering, Inc.", "industry": "Pool & Spa", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 1", "age": 1.1, "replying": 72, "price": 699.0, "spend": 761.0, "arm": "+60%", "dTest": 300.0, "d": 205.0, "pct": 29.3, "newPrice": 904.0, "cap": "30% cap", "base": 0.128, "fc": 0.215, "flags": "Stripe subscription $749 vs fee+add-ons $761: confirm line items; just over 1 year old", "credit": false, "paid": [749.0, 749.0, 749.0, 749.0, 749.0, 749.0, 749.0, 749.0, 749.0, 749.0, 749.0, 749.0], "paid12": 8988.0},
  {"id": "cus_SwM9XRSqkHvshH", "client": "5407", "name": "Kilauea Pest Control", "industry": "Pest Control", "group": "Specialty trades", "band": "$500-799", "batch": "Batch 2", "age": 1.2, "replying": 58, "price": 500.0, "spend": 512.0, "arm": "+60%", "dTest": 300.0, "d": 150.0, "pct": 30.0, "newPrice": 650.0, "cap": "30% cap", "base": 0.114, "fc": 0.191, "flags": "Stripe subscription $500 vs fee+add-ons $512: confirm line items; just over 1 year old", "credit": false, "paid": [500.0, 500.0, 500.0, 500.0, 500.0, 500.0, 500.0, 500.0, 500.0, 500.0, 500.0, 500.0], "paid12": 6000.0},
  {"id": "cus_MJhOZl7KXezDBK", "client": "2807", "name": "T&T Powerwash", "industry": "Window & Exterior Cleaning", "group": "Cleaning", "band": "<$500", "batch": "Batch 1", "age": 4.2, "replying": 26, "price": 200.0, "spend": 212.0, "arm": "+60%", "dTest": 120.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "20% cleaning cap", "base": 0.12, "fc": 0.47, "flags": null, "credit": false, "paid": [212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0, 212.0], "paid12": 2544.0},
  {"id": "cus_LQL9R1wfZ0ZpUH", "client": "2493", "name": "Steam Smart Pro", "industry": "Carpet & Upholstery Cleaning", "group": "Cleaning", "band": "<$500", "batch": "Batch 1", "age": 4.6, "replying": 286, "price": 200.0, "spend": 462.73, "arm": "+20%", "dTest": 40.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "none", "base": 0.06, "fc": 0.293, "flags": "pays $463/mo vs $212 subscription (usage/overage)", "credit": true, "paid": [612.0, 412.0, 629.4, 629.4, 429.4, 429.4, 429.4, 329.4, 429.4, 429.4, 429.4, 329.4], "paid12": 5518.0},
  {"id": "cus_MOKewbgk94ozyh", "client": "2864", "name": "Allen Rapid Dry", "industry": "Carpet & Upholstery Cleaning", "group": "Cleaning", "band": "<$500", "batch": "Batch 1", "age": 4.2, "replying": 33, "price": 200.0, "spend": 212.0, "arm": "+30%", "dTest": 60.0, "d": 40.0, "pct": 20.0, "newPrice": 240.0, "cap": "20% cleaning cap", "base": 0.217, "fc": 0.643, "flags": "Stripe subscription $200 vs fee+add-ons $212: confirm line items", "credit": false, "paid": [200.0, 200.0, 200.0, 200.0, 200.0, 200.0, 200.0, 200.0, 200.0, 200.0, 200.0, 200.0], "paid12": 2400.0},
  {"id": "cus_OvcIdgXcisyhUI", "client": "3812", "name": "Interior Care Carpet Cleaning Inc", "industry": "Carpet & Upholstery Cleaning", "group": "Cleaning", "band": "$500-799", "batch": "Batch 2", "age": 3.0, "replying": 24, "price": 500.0, "spend": 545.33, "arm": "+60%", "dTest": 300.0, "d": 100.0, "pct": 20.0, "newPrice": 600.0, "cap": "20% cleaning cap", "base": 0.113, "fc": 0.453, "flags": "borderline engagement (<25 replying/mo)", "credit": true, "paid": [612.0, 612.0, 512.0, 512.0, 512.0, 712.0, 512.0, 512.0, 512.0, 512.0, 512.0, 612.0], "paid12": 6644.0},
  {"id": "cus_Pk71NwppRvtm5b", "client": "4147", "name": "Gladiator Pro Wash", "industry": "Window & Exterior Cleaning", "group": "Cleaning", "band": "$500-799", "batch": "Batch 2", "age": 2.7, "replying": 685, "price": 350.0, "spend": 750.0, "arm": "+30%", "dTest": 105.0, "d": 70.0, "pct": 20.0, "newPrice": 420.0, "cap": "20% cleaning cap", "base": 0.07, "fc": 0.329, "flags": "pays $750/mo vs $350 subscription (usage/overage)", "credit": true, "paid": [550.0, 350.0, 450.0, 350.0, 0.0, 400.0, 200.0, 0.0, 0.0, 550.0, 750.0, 650.0], "paid12": 4250.0},
  {"id": "cus_PQQiZQeSfq0kGE", "client": "3977", "name": "Marshall Cleaning Service", "industry": "Carpet & Upholstery Cleaning", "group": "Cleaning", "band": "$500-799", "batch": "Batch 2", "age": 2.8, "replying": 141, "price": 650.0, "spend": 722.13, "arm": "+20%", "dTest": 130.0, "d": 130.0, "pct": 20.0, "newPrice": 780.0, "cap": "none", "base": 0.113, "fc": 0.453, "flags": "1 failed charge(s) in 3 mo", "credit": false, "paid": [662.0, 662.0, 662.0, 662.0, 662.0, 722.13, 722.13, 722.13, 722.13, 722.13, 722.13, 722.13], "paid12": 8364.91},
];

// Twelve months of the list's revenue under a scenario. Normal churn runs
// every month at the group's own rate (listBaselineChurn); the extra churn a
// rise causes (its curve less the curve at no rise) lands over months 1 to 3.
export function projectScenario(data, { scenario = 'none', rise = 0, add = 0, horizon = 12, baseMonths = 6, baseMethod = 'year', ...rest } = {}) {
  const sp = scenarioPool(data, rest);
  if (!sp) return null;
  const opts = { textsScale: rest.textsScale ?? 1, churnScale: rest.churnScale ?? 1 };
  const base = listBaselineChurn(data, { lowBand: rest.lowBand ?? 800, months: baseMonths, method: baseMethod });
  const out = projectCore(sp, { scenario, rise, add, horizon, rate: base.rate, opts });
  return { scenario, rise, add, ...out, accounts: sp.scope.length, baseline: base };
}
function projectCore(sp, { scenario, rise, add, horizon = 12, rate, opts }) {
  const inPool = sp.inPool || (sp.inPool = new Set(sp.pool.map(r => r.id)));
  const mrr = new Array(horizon + 1).fill(0);
  const logos = new Array(horizon + 1).fill(0);
  let liftLost = 0;
  for (const r of sp.scope) {
    const acc = { mrr: r.mrr, group: r.group, replying: r.replying, band: r.band, cleaning: r.cleaning, industryKnown: true,
      riskShift: r.riskShift };
    let price = r.mrr;
    if (inPool.has(r.id)) {
      if (scenario === 'asks' && sp.asks && sp.asks.has(r.id)) price = sp.asks.get(r.id);
      else if (scenario === 'account' && r.viable) price = r.target;
      else if (scenario === 'relative') price = r.mrr * (1 + rise);
      else if (scenario === 'absolute') price = r.mrr + add;
    }
    const excess = price > r.mrr ? Math.max(0, roundOneChurn(acc, price, opts) - roundOneChurn(acc, r.mrr, opts)) : 0;
    liftLost += excess;
    const h = rate[r.group === 'clean200' || r.group === 'trades200' ? 'plan200' : r.group] ?? rate.all;
    // Cancelled since the last month (in the export) is gone from month 1 in
    // every scenario, so it moves the levels and not the gaps between them.
    const gone = /^Cancelled/.test(r.excluded || '');
    for (let t = 0; t <= horizon; t += 1) {
      const stay = gone && t > 0 ? 0 : Math.pow(1 - h, t) * (1 - excess * Math.min(t, 3) / 3);
      mrr[t] += (t === 0 ? r.mrr : price) * stay;
      logos[t] += stay;
    }
  }
  const months = mrr.slice(1);
  return {
    mrr, logos,
    averageMrr: months.reduce((t, v) => t + v, 0) / months.length,
    arr12: mrr[horizon] * 12,
    revenue12: months.reduce((t, v) => t + v, 0),
    liftLost, normalLost: logos[0] - logos[horizon] - liftLost,
  };
}

// ---- Confidence intervals (Josh, 11 Nov 2026: "establish confidence
// intervals where necessary"). Every range is the middle 90% of 400 draws of
// what round one could not pin down (ROUND_ONE_UNCERTAINTY); in the 12-month
// view, each draw also redraws each group's normal churn from its own counts.
// The asks stay as set: the ranges are what those asks could bring.

// The card: revenue, customers lost, by group and by industry.
export function roundTwoRange(data, { lowBand = 800, engagement = null, bands = null, groups = null,
  textsScale = 1, churnScale = 1, draws = 1000 } = {}) {
  const list = upgradeList(data, { lowBand, rule: 'account', engagement, textsScale, churnScale });
  if (!list) return null;
  const rows = list.low.filter(r => r.viable && (!bands || bands.has(r.band)));
  const accs = rows.map(r => ({ r, acc: { mrr: r.mrr, group: r.group, replying: r.replying, band: r.band, cleaning: r.cleaning,
    industryKnown: true, riskShift: r.riskShift } }));
  const tot = [], lost = [], byGroup = {}, byIndustry = {};
  for (const d of churnDraws(draws)) {
    const o = { textsScale, churnScale, draw: d };
    let g = 0, l = 0;
    const gG = {}, lG = {}, gI = {};
    for (const { r, acc } of accs) {
      const c1 = roundOneChurn(acc, r.target, o), c0 = roundOneChurn(acc, r.mrr, o);
      const dv = (1 - c1) * r.target - (1 - c0) * r.mrr;
      gG[r.group] = (gG[r.group] || 0) + dv; lG[r.group] = (lG[r.group] || 0) + c1;
      if (groups && !groups.has(r.group)) continue;
      g += dv; l += c1;
      const ind = r.industry || 'Not in the export';
      gI[ind] = (gI[ind] || 0) + dv;
    }
    tot.push(g); lost.push(l);
    for (const k of Object.keys(gG)) {
      (byGroup[k] = byGroup[k] || { gain: [], lost: [] }).gain.push(gG[k]);
      byGroup[k].lost.push(lG[k]);
    }
    for (const k of Object.keys(gI)) (byIndustry[k] = byIndustry[k] || []).push(gI[k]);
  }
  return {
    gain: rangeOf(tot), lost: rangeOf(lost),
    byGroup: Object.fromEntries(Object.entries(byGroup).map(([k, v]) => [k, { gain: rangeOf(v.gain), lost: rangeOf(v.lost) }])),
    byIndustry: Object.fromEntries(Object.entries(byIndustry).map(([k, v]) => [k, rangeOf(v)])),
    draws,
  };
}

// One account's curve, with the range at each rise: chance of leaving, and
// revenue kept against no rise.
export function curveRange(acc, rises, opts = {}, draws = 400) {
  const ch = rises.map(() => []), kept = rises.map(() => []);
  for (const d of churnDraws(draws)) {
    const o = { ...opts, draw: d };
    const c0 = roundOneChurn(acc, acc.mrr, o);
    rises.forEach((x, i) => {
      const c = roundOneChurn(acc, acc.mrr * (1 + x), o);
      ch[i].push(c); kept[i].push((1 + x) * (1 - c) / (1 - c0));
    });
  }
  return { churn: ch.map(v => rangeOf(v)), kept: kept.map(v => rangeOf(v)) };
}

// The 12-month view: each scenario's range, and its gap to changing nothing
// drawn in the same world (same churn draw, same normal churn), so the gap's
// range is not two independent ranges subtracted.
export function projectRange(data, { scenarios, horizon = 12, baseMonths = 6, baseMethod = 'year', draws = 400, ...rest } = {}) {
  const sp = scenarioPool(data, rest);
  if (!sp) return null;
  const base = listBaselineChurn(data, { lowBand: rest.lowBand ?? 800, months: baseMonths, method: baseMethod });
  const opts = { textsScale: rest.textsScale ?? 1, churnScale: rest.churnScale ?? 1 };
  const acc = Object.fromEntries(scenarios.map(sc => [sc.key, { mrr: Array.from({ length: horizon + 1 }, () => []),
    dMrr: Array.from({ length: horizon + 1 }, () => []), dCum: Array.from({ length: horizon + 1 }, () => []),
    arr12: [], averageMrr: [], revenue12: [], dArr12: [], dAverage: [], dRevenue12: [], lost: [] }]));
  for (const d of churnDraws(draws)) {
    const rand = mulberry32(d.seed);
    const rate = { ...base.rate };
    // A year's loss under 'year', a month's under 'month'; either way a monthly rate.
    for (const [b, t] of Object.entries(base.tally)) {
      const q = betaFrom(rand, t.gone + 1, t.atRisk - t.gone + 1);
      rate[b] = base.method === 'year' ? 1 - Math.pow(1 - q, 1 / 12) : q;
    }
    const o = { ...opts, draw: d };
    const none = projectCore(sp, { scenario: 'none', horizon, rate, opts: o });
    for (const sc of scenarios) {
      const r = sc.key === 'none' ? none : projectCore(sp, { scenario: sc.key, rise: sc.rise || 0, add: sc.add || 0, horizon, rate, opts: o });
      const a = acc[sc.key];
      r.mrr.forEach((v, t) => a.mrr[t].push(v));
      // The month's revenue added over changing nothing, and its running total
      // from month 1, both in the same draw as changing nothing.
      let cum = 0;
      r.mrr.forEach((v, t) => { const dv = v - none.mrr[t]; if (t > 0) cum += dv; a.dMrr[t].push(dv); a.dCum[t].push(cum); });
      a.arr12.push(r.arr12); a.averageMrr.push(r.averageMrr); a.revenue12.push(r.revenue12);
      a.dArr12.push(r.arr12 - none.arr12); a.dAverage.push(r.averageMrr - none.averageMrr);
      a.dRevenue12.push(r.revenue12 - none.revenue12); a.lost.push(r.liftLost);
    }
  }
  return Object.fromEntries(Object.entries(acc).map(([k, a]) => [k, {
    mrr: a.mrr.map(v => rangeOf(v)), dMrr: a.dMrr.map(v => rangeOf(v)), dCum: a.dCum.map(v => rangeOf(v)),
    arr12: rangeOf(a.arr12), averageMrr: rangeOf(a.averageMrr), revenue12: rangeOf(a.revenue12),
    dArr12: rangeOf(a.dArr12), dAverage: rangeOf(a.dAverage), dRevenue12: rangeOf(a.dRevenue12), liftLost: rangeOf(a.lost),
  }]));
}

// The platform pilot's next 12 months (Josh, 13 Nov 2026: "just make this for
// the platform increase ... to forecast churn with price increase relative to
// if no increase happened"). The Upgrade list's own engine (projectCore, with
// listBaselineChurn and the same 400 draws as projectRange), run on the plan's
// stage 1 accounts only, at the plan's asks (rounded down to $50), against the
// same accounts at today's price. Tracks customers as well as MRR.
export function projectPilot(data, items, { horizon = 12, baseMonths = 6, baseMethod = 'year', draws = 400, lowBand = 800 } = {}) {
  if (!items || !items.length) return null;
  const rows = items.map(x => x.r);
  const sp = { scope: rows, pool: rows, asks: new Map(items.map(x => [x.r.id, x.ask])) };
  const base = listBaselineChurn(data, { lowBand, months: baseMonths, method: baseMethod });
  const opts = { textsScale: 1, churnScale: 1 };
  const none = projectCore(sp, { scenario: 'none', horizon, rate: base.rate, opts });
  const rise = projectCore(sp, { scenario: 'asks', horizon, rate: base.rate, opts });
  const keys = ['noneMrr', 'riseMrr', 'noneLogos', 'riseLogos', 'dMrr', 'dCum'];
  const acc = Object.fromEntries(keys.map(k => [k, Array.from({ length: horizon + 1 }, () => [])]));
  const rev = { none: [], rise: [], d: [] };
  for (const d of churnDraws(draws)) {
    const rand = mulberry32(d.seed);
    const rate = { ...base.rate };
    for (const [b, t] of Object.entries(base.tally)) {
      const q = betaFrom(rand, t.gone + 1, t.atRisk - t.gone + 1);
      rate[b] = base.method === 'year' ? 1 - Math.pow(1 - q, 1 / 12) : q;
    }
    const o = { ...opts, draw: d };
    const n = projectCore(sp, { scenario: 'none', horizon, rate, opts: o });
    const r = projectCore(sp, { scenario: 'asks', horizon, rate, opts: o });
    let cum = 0;
    for (let t = 0; t <= horizon; t += 1) {
      const dv = r.mrr[t] - n.mrr[t];
      if (t > 0) cum += dv;
      acc.noneMrr[t].push(n.mrr[t]); acc.riseMrr[t].push(r.mrr[t]);
      acc.noneLogos[t].push(n.logos[t]); acc.riseLogos[t].push(r.logos[t]);
      acc.dMrr[t].push(dv); acc.dCum[t].push(cum);
    }
    rev.none.push(n.revenue12); rev.rise.push(r.revenue12); rev.d.push(r.revenue12 - n.revenue12);
  }
  const ranges = Object.fromEntries(keys.map(k => [k, acc[k].map(v => rangeOf(v))]));
  let cum = 0;
  const dMrr = rise.mrr.map((v, t) => v - none.mrr[t]);
  const dCum = dMrr.map((v, t) => (t > 0 ? (cum += v) : 0));
  return { none, rise, dMrr, dCum, ranges, revenue12: { none: rangeOf(rev.none), rise: rangeOf(rev.rise), d: rangeOf(rev.d) },
    baseline: base, n: rows.length, asks: items.reduce((t, x) => t + x.ask, 0) };
}

export function campaign(data, {
  rule = 'floor', churn = 0.33, floor = 600, cap = 3, viableOnly = true, ask = null, bandOf = null,
} = {}) {
  const list = upgradeList(data, { lowBand: 500, floor, rule });
  const floors = priceFloors(data);
  if (!list || !floors) return null;

  const viable = viableOnly ? list.low.filter(r => r.viable) : list.low;
  const pool = ask && bandOf ? viable.filter(r => ask.has(campaignBandOf(r, bandOf))) : viable;
  const byBand = {};
  if (bandOf) for (const r of viable) { const k = campaignBandOf(r, bandOf); byBand[k] = (byBand[k] || 0) + 1; }
  const others = floors.paying.filter(v => v >= 500);

  let asked = 0;
  let lost = 0;
  let after = others.reduce((s, v) => s + v, 0);
  // Accounts under the band that are not in the pool keep paying what they pay,
  // and so do the ones the eligibility rules exclude. Those were in `before`
  // and never added back, which put every outcome $4,127 a month too low.
  for (const r of list.low) {
    if (pool.includes(r)) continue;
    after += r.mrr;
  }
  for (const r of list.excludedRows) after += r.mrr;
  let before = floors.totalMrr;

  for (const r of pool) {
    const o = outcome(r, rule, churn, floor, cap);
    if (!o.asked) { after += r.mrr; continue; }
    asked += 1;
    lost += o.churn;
    after += o.target * (1 - o.churn);
  }

  const logosAfter = floors.paying.length - lost;
  const newFloor = (floors.fixedPerMonth / logosAfter) / (1 - floors.variablePct);
  // Two different questions, and mixing them made the test useless.
  //
  // Does the campaign leave the accounts it touched above the floor it
  // creates? That is the test of the campaign. Taking the minimum across the
  // whole book instead answers a different question — are there any cheap
  // accounts left anywhere — and the answer is always yes, because the
  // non-viable accounts it deliberately does not touch are still there.
  const touched = pool
    .map(r => outcome(r, rule, churn, floor, cap))
    .filter(o => o.asked)
    .map(o => o.target);
  const lowestTouched = touched.length ? Math.min(...touched) : null;

  const untouchedBelow = [
    ...others,
    ...list.low.filter(r => !pool.includes(r)).map(r => r.mrr),
    ...list.excludedRows.map(r => r.mrr),
  ];

  return {
    rule, churn, floor,
    asked,
    lost: Math.round(lost),
    kept: Math.round(asked - lost),
    poolSize: pool.length,
    viableSize: viable.length,
    byBand,
    before: Math.round(before),
    after: Math.round(after),
    change: Math.round(after - before),
    annual: Math.round((after - before) * 12),
    logosBefore: floors.paying.length,
    logosAfter: Math.round(logosAfter),
    floorBefore: floors.allocatedFloor,
    floorAfter: newFloor,
    lowestTouched,
    clears: lowestTouched === null ? true : lowestTouched >= newFloor,
    // Accounts the campaign does not touch that still sit under the new floor.
    // Reported rather than folded into the verdict, because they are a
    // separate decision and hiding them inside a pass or fail loses that.
    untouchedBelowFloor: untouchedBelow.filter(v => v < newFloor).length,
    untouchedBelowMrr: untouchedBelow.filter(v => v < newFloor)
      .reduce((s, v) => s + v, 0),
  };
}


// Two eligibility rules on top of the price band, both of which remove
// accounts that are technically candidates and practically not.
//
// A dollar a month is a free account with a token charge on it, not a cheap
// customer, so anything at or under $2 is out. And an account needs twelve
// months behind it: a customer three months in has not yet shown what they
// are worth, and re-pricing them is negotiating against your own onboarding.
// The round-two cards build the same list several times per redraw (asks,
// curves, four projections), so the last few are kept, keyed on the inputs.
const UPGRADE_CACHE = [];
export function upgradeList(data, args = {}) {
  const { lowBand = 500, floor = 600, minMrr = 2, minTenure = 12, rule = 'floor',
    engagement = null, textsScale = 1, churnScale = 1 } = args;
  const key = JSON.stringify([lowBand, floor, minMrr, minTenure, rule, textsScale, churnScale]);
  const hit = UPGRADE_CACHE.find(c => c.data === data && c.engagement === engagement && c.key === key);
  if (hit) return hit.value;
  const value = buildUpgradeList(data, { lowBand, floor, minMrr, minTenure, rule, engagement, textsScale, churnScale });
  UPGRADE_CACHE.unshift({ data, engagement, key, value });
  UPGRADE_CACHE.length = Math.min(UPGRADE_CACHE.length, 8);
  return value;
}
function buildUpgradeList(data, {
  lowBand = 500, floor = 600, minMrr = 2, minTenure = 12, rule = 'floor',
  engagement = null, textsScale = 1, churnScale = 1,
} = {}) {
  const months = [...new Set(data.customers.filter(r => r.active).map(r => r.month))].sort();
  if (!months.length) return null;
  const last = months[months.length - 1];

  const firstSeen = new Map();
  // Peak across the whole window, not just the six months shown, because a
  // price held two years ago is still evidence that it was acceptable.
  const peakBy = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!firstSeen.has(row.id) || row.month < firstSeen.get(row.id)) {
      firstSeen.set(row.id, row.month);
    }
    peakBy.set(row.id, Math.max(peakBy.get(row.id) || 0, row.eopMrr || 0));
  }
  const settledBy = settledPeaks(data);

  // Six months of history per account, so a caller can see whether this is a
  // customer who has always been small or one who has fallen.
  const window = months.slice(-6);
  const historyBy = new Map();
  for (const row of data.customers) {
    if (!row.active || !window.includes(row.month)) continue;
    if (!historyBy.has(row.id)) historyBy.set(row.id, new Map());
    historyBy.get(row.id).set(row.month, row.eopMrr || 0);
  }

  const build = row => {
    const hist = historyBy.get(row.id) || new Map();
    const series = window.map(m => (hist.has(m) ? hist.get(m) : null));
    const seen = series.filter(v => v !== null);
    const peak = seen.length ? Math.max(...seen) : 0;
    const peakEver = peakBy.get(row.id) || 0;
    const settled = settledBy.get(row.id) || 0;
    // The list shows what the selected rule would ask for, so the table and
    // the calculator above it can never disagree.
    const cur = row.eopMrr || 0;
    // 'account' prices each account on its own (roundOneAsk); the flat rules
    // are kept for the charts that still compare them.
    const prof = rule === 'account' ? roundOneProfile(row, engagement) : null;
    const own = prof ? roundOneAsk(prof, { textsScale, churnScale }) : null;
    const target = own ? own.target : rule === 'tiered' ? (cur <= 300 ? 500 : 750) : floor;
    return {
      ...(own ? { group: prof.group, band: prof.band, industry: prof.industry, cleaning: prof.cleaning, risk500: prof.risk500, riskShift: prof.riskShift, texts: prof.texts, ageDays: prof.ageDays, excluded: prof.excluded,
        textsMeasured: prof.textsMeasured, replying: prof.replying, replyingMeasured: prof.replyingMeasured, churn: own.churn, churnNow: own.churnNow, why: own.why } : {}),
      id: row.id,
      canonicalId: row.canonicalId || null,
      name: row.name || null,
      source: row.source || null,
      since: firstSeen.get(row.id) || null,
      // What to ask for, and whether they have held that price before. The
      // second matters more than the first: it decides which call this is.
      peakEver,
      settledPeak: settled,
      target,
      ask: (row.eopMrr || 0) > 0 ? target / (row.eopMrr || 1) : null,
      heldBefore: own ? own.asked && settled >= target : settled >= target,
      viable: own ? own.asked : isUpgradeCandidate(cur, settled, { floor: target }),
      tenure: firstSeen.has(row.id) ? monthDiff(firstSeen.get(row.id), last) : null,
      mrr: row.eopMrr || 0,
      cash: row.netCash || 0,
      usage: row.usage || 0,
      oneTime: row.oneTime || 0,
      series,
      peak,
      // A customer who used to pay more is a different conversation from one
      // who never did: the first is a recovery, the second is an upgrade.
      fallen: peak > (row.eopMrr || 0),
    };
  };

  // A never-payer is not an upgrade prospect, it is a record to clean up.
  const never = neverPaidIds(data);
  const live = data.customers.filter(r => r.active && r.month === last
    && !never.has(r.id));
  const zeros = live.filter(r => !(r.eopMrr > 0)).map(build);
  const lowAll = live.filter(r => r.eopMrr > 0 && r.eopMrr < lowBand).map(build);
  const low = lowAll.filter(r => r.mrr > minMrr && (r.tenure || 0) >= minTenure);
  const excluded = {
    tooCheap: lowAll.filter(r => r.mrr <= minMrr).length,
    tooYoung: lowAll.filter(r => r.mrr > minMrr && (r.tenure || 0) < minTenure).length,
  };

  const byGap = (a, b) => (b.peak - b.mrr) - (a.peak - a.mrr) || a.mrr - b.mrr;
  zeros.sort(byGap);
  low.sort((a, b) => a.mrr - b.mrr);

  return {
    month: last, window, lowBand, minMrr, minTenure,
    zeros, low,
    excludedRows: lowAll.filter(r => !low.includes(r)),
    totals: {
      accounts: zeros.length + low.length,
      zeroCount: zeros.length,
      lowCount: low.length,
      lowBeforeRules: lowAll.length,
      excludedTooCheap: excluded.tooCheap,
      excludedTooYoung: excluded.tooYoung,
      lowMrr: low.reduce((s, r) => s + r.mrr, 0),
      lowTarget: low.reduce((s, r) => s + r.target, 0),
      lowHeldBefore: low.filter(r => r.heldBefore).length,
      lowViable: low.filter(r => r.viable).length,
      lowViableTarget: low.filter(r => r.viable).reduce((s, r) => s + r.target, 0),
      lowViableMrr: low.filter(r => r.viable).reduce((s, r) => s + r.mrr, 0),
      zerosTarget: zeros.reduce((s, r) => s + r.target, 0),
      zerosHeldBefore: zeros.filter(r => r.heldBefore).length,
      zerosWithCash: zeros.filter(r => r.cash > 0 || r.usage > 0).length,
      zerosFallen: zeros.filter(r => r.fallen).length,
      namesMissing: zeros.concat(low).filter(r => !r.name).length,
      // What each group is worth if it moves to the band edge.
      upliftToLow: zeros.reduce((s) => s + lowBand, 0)
        + low.reduce((s, r) => s + (lowBand - r.mrr), 0),
    },
  };
}


// The three definitions worth naming, so a reader picks a question rather
// than assembling one from six switches and hoping it means something.
//
// The names matter more than they look. "Cost to serve" is the only one that
// answers what a customer consumes; the other two answer what the business
// costs, which is a different question that happens to share a denominator.
export const CALC_PRESETS = [
  { key: 'serve',
    label: 'True cost to serve',
    blurb: 'Only what keeping a customer working actually consumes: licences, '
         + 'hosting, the people who look after them, and the fees that come off '
         + 'their payments. No overhead, no product, no acquisition.',
    costs: ['platform', 'people', 'variable'] },
  { key: 'ongoing',
    label: 'All ongoing, no acquisition',
    blurb: 'Everything it costs to run the business as it stands, including the '
         + 'overhead and the product team, but nothing spent winning new '
         + 'customers. Wider than chart 37’s allocated floor, which leaves R&D out.',
    costs: ['platform', 'people', 'variable', 'ga', 'rd'] },
  { key: 'everything',
    label: 'Everything, acquisition included',
    blurb: 'Every cost the business carries, with acquisition spread across the '
         + 'whole base rather than charged to the cohort that caused it. '
         + 'Answers whether the company washes its face, not what a customer costs.',
    costs: ['platform', 'people', 'variable', 'ga', 'rd', 'acquisition'] },
];


// Cost per customer, with both halves of the fraction under the reader's hand.
//
// Every cost figure on this page is a numerator divided by a denominator, and
// most arguments about them are really arguments about which costs belong on
// top and which logos belong underneath. This makes both explicit rather than
// settling them once and hiding the choice in a function.
//
// Blended 50-50 between the last six months and the last three. Six alone is
// slow to notice a change; three alone moves with any single odd month, and
// this ledger has one of those in it. Averaging the two windows is a blunt
// instrument and it is the right kind of blunt: it halves the weight of a
// one-month artefact without pretending the trailing half-year is current.
export const LOGO_TYPES = [
  { key: 'paying', label: 'Paying', defaultOn: true,
    hint: 'Carried a subscription in the month.' },
  { key: 'lapsed', label: 'Lapsed to zero', defaultOn: true,
    hint: 'No subscription this month but carried one in some month of the window, '
        + 'earlier or later. Still served, still costs.' },
  { key: 'never', label: 'Never paid', defaultOn: false,
    hint: 'No subscription in any month of the window. Test and agency monitoring accounts.' },
];

export function costCalculator(data, { costKeys = null, logoKeys = null } = {}) {
  const ledger = costLedger(data, { months: 6 });
  if (!ledger) return null;

  const costs = costKeys
    || COST_LAYERS.filter(l => l.key !== 'acquisition').map(l => l.key);
  const types = logoKeys || LOGO_TYPES.filter(t => t.defaultOn).map(t => t.key);
  const never = neverPaidIds(data);

  // The peak subscription over the whole window decides lapsed from never, so
  // a customer who paid once counts as lapsed in every month they sit at zero,
  // including months before their first payment, rather than flipping back
  // and forth.
  // The customers the switches select in a month, counted and their revenue
  // summed together, so the revenue side always stands on the same customers
  // as the cost side. It used to take every customer's revenue and divide it
  // by the selected count, so unticking a type kept its revenue and spread it
  // over fewer customers.
  const selectedIn = month => {
    const live = data.customers.filter(r => r.active && r.month === month);
    let n = 0;
    let revenue = 0;
    for (const row of live) {
      const isNever = never.has(row.id);
      const paying = (row.eopMrr || 0) > 0;
      const type = isNever ? 'never' : (paying ? 'paying' : 'lapsed');
      if (!types.includes(type)) continue;
      n += 1;
      revenue += (row.eopMrr || 0) + (row.usage || 0) + (row.oneTime || 0) + (row.passThrough || 0);
    }
    return { n, revenue };
  };
  const countFor = month => selectedIn(month).n;

  const windowFor = n => {
    const slice = ledger.window.slice(-n);
    let cost = 0;
    for (const group of ledger.groups) {
      if (!costs.includes(group.key)) continue;
      ledger.window.forEach((m, i) => {
        if (slice.includes(m)) cost += group.subtotal[i];
      });
    }
    const logos = slice.reduce((s, m) => s + countFor(m), 0);
    return {
      months: n,
      cost: cost / n,
      logos: logos / n,
      perLogo: logos ? cost / logos : null,
    };
  };

  const six = windowFor(6);
  const three = windowFor(3);
  const blended = (six.perLogo === null || three.perLogo === null)
    ? null : (six.perLogo + three.perLogo) / 2;

  // What a customer pays, on the same denominator, so the result can be read
  // against something rather than in isolation.
  const revenueFor = n => {
    const slice = ledger.window.slice(-n);
    let rev = 0;
    let logos = 0;
    for (const m of slice) {
      const sel = selectedIn(m);
      rev += sel.revenue;
      logos += sel.n;
    }
    return logos ? rev / logos : null;
  };
  const revSix = revenueFor(6);
  const revThree = revenueFor(3);
  const revBlended = (revSix === null || revThree === null)
    ? null : (revSix + revThree) / 2;

  return {
    six, three, blended,
    revenue: revBlended,
    left: (blended === null || revBlended === null) ? null : revBlended - blended,
    costKeys: costs,
    logoKeys: types,
    // Absolute monthly figures on a three-month basis, so a layer can be read
    // against the revenue standing beside it rather than only per logo.
    revenueMonth: ledger.counts.slice(-3).reduce((s, c) => s + c.revenue, 0) / 3,
    layers: ledger.groups
      .filter(g => costs.includes(g.key))
      .map(g => {
        const month = g.subtotal.slice(-3).reduce((s, v) => s + v, 0) / 3;
        const rev = ledger.counts.slice(-3).reduce((s, c) => s + c.revenue, 0) / 3;
        return {
          key: g.key, label: g.label, month,
          // Revenue standing against each dollar of this layer. An intensity
          // measure, not a return: spending another dollar on rent does not
          // produce seven more of revenue, and the note says so.
          revenuePerDollar: month ? rev / month : null,
          shareOfRevenue: rev ? month / rev : null,
        };
      }),
    window: ledger.window,
  };
}


// Logos that have never carried a subscription in the whole window.
//
// A customer who has never once had MRR is not a customer who stopped paying;
// it is a test account, an agency monitoring seat or a record that should not
// have been counted. Keeping them inflates every denominator here a little
// and misdescribes them a lot.
//
// The number is far smaller than it looks from outside: of the accounts at
// zero in the latest month, the large majority paid something earlier and
// fell, which is a churn story rather than a housekeeping one. That is why
// this is a separate idea from "pays nothing this month" and not the same one.
export function neverPaidIds(data) {
  const peak = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    const seen = peak.get(row.id) || 0;
    peak.set(row.id, Math.max(seen, row.eopMrr || 0));
  }
  const never = new Set();
  for (const [id, top] of peak) if (!(top > 0)) never.add(id);
  return never;
}


// Every cost line the business carries, by account, for the last few months.
//
// Everything else on this page aggregates. This does not: one row per
// QuickBooks account, with its code, so any figure quoted anywhere can be
// traced to the ledger lines underneath it. If a number here disagrees with
// the accounts, the accounts are right and this is wrong.
//
// Grouped into the layers the floors use, and the grouping is the only
// editorial act: which layer an account belongs to is a judgement, the
// amounts are not.
export const COST_LAYERS = [
  { key: 'platform', label: 'Platform', basis: 'per logo',
    note: 'Per-seat licences and hosting. Follows the customer.',
    match: a => /^5000-0[23]/.test(a) },
  { key: 'people', label: 'Support and success', basis: 'per logo',
    note: 'Everyone who looks after customers, whichever account they sit in.',
    match: a => /^5050-/.test(a) || /^6150-3/.test(a) },
  { key: 'variable', label: 'Merchant and revenue share', basis: 'per payment',
    note: 'Follows the payment rather than the customer, so it scales with price.',
    match: a => /^5000-04/.test(a) || /^6100-06/.test(a) },
  { key: 'ga', label: 'General and administrative', basis: 'per logo',
    note: 'The cost of being a company. Spread evenly because nothing ties it to a customer.',
    match: a => /^6200-/.test(a) || /^8000-/.test(a) || /^6999-/.test(a) },
  { key: 'rd', label: 'Research and development', basis: 'per logo',
    note: 'Tomorrow’s product. Carried apart from the floors for that reason.',
    match: a => /^6300-/.test(a) },
  { key: 'acquisition', label: 'Acquisition', basis: 'per NEW logo',
    note: 'Winning customers, not keeping them. Divides by NEW logos, so its per-logo '
        + 'figure is not comparable with any row above it.',
    match: a => /^6150-1/.test(a) || /^6150-2/.test(a) || /^6150-4/.test(a)
      || /^6150-5/.test(a) || /^6150-6/.test(a)
      || (/^6100-/.test(a) && !/^6100-06/.test(a)) },
];

export function costLedger(data, { months = 3 } = {}) {
  const all = [...new Set(data.customers.filter(r => r.active).map(r => r.month))].sort();
  const window = all.slice(-months);
  if (!window.length) return null;

  // Accounts that have never carried a subscription are out of every
  // denominator here, not just out of the paying count.
  const never = neverPaidIds(data);
  const counts = window.map(month => {
    const all = data.customers.filter(r => r.active && r.month === month);
    const live = all.filter(r => !never.has(r.id));
    return {
      month,
      active: live.length,
      excluded: all.length - live.length,
      paying: live.filter(r => (r.eopMrr || 0) > 0).length,
      // Subscription and everything else a customer pays, kept apart.
      // Comparing a full cost base against subscription alone understates
      // the business by about a tenth, which is roughly the whole margin.
      mrr: live.reduce((s, r) => s + (r.eopMrr || 0), 0),
      usage: live.reduce((s, r) => s + (r.usage || 0), 0),
      oneTime: live.reduce((s, r) => s + (r.oneTime || 0), 0),
      passThrough: live.reduce((s, r) => s + (r.passThrough || 0), 0),
      revenue: live.reduce((s, r) => s + (r.eopMrr || 0) + (r.usage || 0)
        + (r.oneTime || 0) + (r.passThrough || 0), 0),
      // What actually arrived, as a check on the four components above.
      netCash: live.reduce((s, r) => s + (r.netCash || 0), 0),
      // The cohort count, the page's one count of a logo, not the summary's.
      newLogos: logosStarted(data).get(month) ?? 0,
    };
  });

  const byAccount = new Map();
  for (const row of data.expenses) {
    if (!window.includes(row.month) || row.amount === null) continue;
    const a = row.account || '';
    // Revenue, other income and taxes are not costs of anything.
    if (/^4000|^7000|^9000/.test(a)) continue;
    const layer = COST_LAYERS.find(l => l.match(a));
    if (!layer) continue;
    if (!byAccount.has(a)) {
      byAccount.set(a, { account: a, layer: layer.key, bucket: row.bucket, by: new Map() });
    }
    const entry = byAccount.get(a);
    entry.by.set(row.month, (entry.by.get(row.month) || 0) + row.amount);
  }

  const groups = COST_LAYERS.map(layer => {
    const accounts = [...byAccount.values()]
      .filter(e => e.layer === layer.key)
      .map(e => ({
        ...e,
        values: window.map(m => e.by.get(m) || 0),
        total: window.reduce((s, m) => s + (e.by.get(m) || 0), 0),
      }))
      .filter(e => e.values.some(v => Math.abs(v) >= 1))
      .sort((x, y) => y.total - x.total);
    const subtotal = window.map((m, i) => accounts.reduce((s, e) => s + e.values[i], 0));
    return { ...layer, accounts, subtotal };
  }).filter(g => g.accounts.length);

  const ongoing = groups.filter(g => g.key !== 'acquisition');
  const ongoingTotal = window.map((m, i) => ongoing.reduce((s, g) => s + g.subtotal[i], 0));
  const acqGroup = groups.find(g => g.key === 'acquisition');

  return {
    window, counts, groups,
    ongoingTotal,
    acquisitionTotal: acqGroup ? acqGroup.subtotal : window.map(() => 0),
    accountCount: byAccount.size,
  };
}


// What it costs to keep one paying customer, month by month, in layers.
//
// The page had cost of sales per logo by team, which stops before G&A and
// R&D, and a chart of what is left after costs, where the cost itself is only
// the gap between two lines. Neither shows the cost.
//
// Divided by PAYING logos rather than all of them, because a zero-MRR account
// cannot carry any of this and pretending otherwise flatters every month.
// Acquisition is not here: it belongs to the cohort that caused it.
// The month's spend on keeping customers, in the five layers chart 39 draws.
//
// One implementation, shared by the per-logo view (chart 39) and the
// per-account view (chart 49), so the two cannot disagree about what a month
// cost: summing chart 49's accounts in a month gives chart 39's total.
// Acquisition is not here. It belongs to the cohort that caused it.
export function serveSpend(data, month) {
  const spend = {};
  for (const row of data.expenses) {
    if (row.month !== month || row.amount === null) continue;
    const a = row.account || '';
    let key = null;
    // Variable: follows the payment rather than the customer.
    if (/^5000-04/.test(a) || /^6100-06/.test(a)) key = 'variable';
    // Platform: per-seat licence and hosting. Follows the customer.
    else if (/^5000-0[23]/.test(a)) key = 'platform';
    // The people who look after customers, whichever account they sit in.
    else if (/^5050-/.test(a)) key = 'people';
    else if (row.bucket === 'SPLIT' && !/Partnerships/i.test(a)) key = 'people';
    else if (/^6200-|^8000-/.test(a)) key = 'admin';
    else if (/^6300-/.test(a)) key = 'product';
    if (key) spend[key] = (spend[key] || 0) + row.amount;
  }
  return spend;
}

export function ongoingCostPerLogo(data) {
  const months = [...new Set(data.customers.filter(r => r.active).map(r => r.month))].sort();
  if (!months.length) return null;

  const never = neverPaidIds(data);
  return months.map(month => {
    const live = data.customers.filter(r => r.active && r.month === month
      && !never.has(r.id));
    const paying = live.filter(r => (r.eopMrr || 0) > 0).length;
    const mrr = live.reduce((s, r) => s + (r.eopMrr || 0), 0);
    const revenue = live.reduce((s, r) => s + (r.eopMrr || 0) + (r.usage || 0)
      + (r.oneTime || 0) + (r.passThrough || 0), 0);
    if (!paying) return null;

    const spend = serveSpend(data, month);

    const per = k => (spend[k] || 0) / paying;
    const layers = {
      platform: per('platform'),
      people: per('people'),
      variable: per('variable'),
      admin: per('admin'),
      product: per('product'),
    };
    return {
      month, paying, activeLogos: live.length,
      arpa: revenue / paying,
      subscriptionOnly: mrr / paying,
      ...layers,
      total: Object.values(layers).reduce((s, v) => s + v, 0),
    };
  }).filter(Boolean);
}


// What each account costs to keep, month by month, across both Stripe
// environments.
//
// Chart 39 says what the average paying customer costs. That is the wrong
// number for a conversation about one customer, because the cost that follows
// a payment is not average: merchant fees and revenue share scale with what
// the account pays, and an account paying $150 does not carry the same
// variable cost as one paying $1,500. This spreads each month's spend the way
// the layer actually behaves. Platform, people, G&A and R&D are per paying
// logo, exactly as chart 39 divides them. Variable is the month's merchant and
// revenue-share spend as a share of the month's revenue, applied to each
// account's own revenue. Summed over the accounts in a month, every layer
// returns the ledger figure for that month, so nothing is invented and nothing
// is lost.
//
// Accounts that have never carried a subscription are out, as everywhere on
// this page. An account that is live but at zero MRR this month carries only
// its variable cost: it cannot carry a share of fixed cost, and pretending it
// can would flatter every paying account beside it.
//
// Serve cost is platform, people and variable: what it takes to keep the
// account working. Loaded adds G&A. R&D is carried but kept out of both, for
// the reason given on chart 39: charging tomorrow's product to today's
// customers concludes that a company investing in product has worse unit
// economics than one that is not.
// lapsedCarry: a customer at $0 who is still in the base (lapsed, not never
// paid) carries its share of platform and people cost, as the cost
// calculator counts it (Josh, 10 Nov 2026). The event and marketing returns
// use it; the per-account report keeps paying accounts only.
export function accountServeCost(data, { lapsedCarry = false } = {}) {
  const months = [...new Set(data.customers.filter(r => r.active).map(r => r.month))].sort();
  if (!months.length) return null;
  const never = neverPaidIds(data);
  // Each month's live rows in file order, grouped once rather than scanning
  // every row for every month (12 Nov 2026).
  const activeIn = new Map();
  for (const r of data.customers) {
    if (!r.active) continue;
    if (!activeIn.has(r.month)) activeIn.set(r.month, []);
    activeIn.get(r.month).push(r);
  }

  const byMonth = [];
  const rows = [];
  for (const month of months) {
    const live = (activeIn.get(month) || []).filter(r => !never.has(r.id));
    const payingRows = live.filter(r => (r.eopMrr || 0) > 0);
    if (!payingRows.length) continue;
    const revenueOf = r => (r.eopMrr || 0) + (r.usage || 0) + (r.oneTime || 0) + (r.passThrough || 0);
    const revenue = live.reduce((s, r) => s + revenueOf(r), 0);
    const spend = serveSpend(data, month);
    const carriers = lapsedCarry ? live.length : payingRows.length;
    const perLogo = k => (spend[k] || 0) / carriers;
    const variableRate = revenue ? (spend.variable || 0) / revenue : 0;
    const monthRows = live.map(r => {
      const paying = (r.eopMrr || 0) > 0;
      const rev = revenueOf(r);
      const carries = paying || lapsedCarry;
      const platform = carries ? perLogo('platform') : 0;
      const people = carries ? perLogo('people') : 0;
      const admin = paying ? perLogo('admin') : 0;
      const product = paying ? perLogo('product') : 0;
      const variable = rev * variableRate;
      const serve = platform + people + variable;
      return {
        id: r.id, name: r.name || null, source: r.source || null, month,
        status: r.subscriptionStatus || null,
        paying,
        mrr: r.eopMrr || 0, revenue: rev, netCash: r.netCash === null ? null : r.netCash,
        platform, people, variable, admin, product,
        serve,
        loaded: serve + admin,
        contribution: rev - serve,
        loadedContribution: rev - serve - admin,
      };
    });
    rows.push(...monthRows);

    const envs = {};
    for (const env of ['S1', 'S2']) {
      const mine = monthRows.filter(r => r.source === env && r.paying);
      if (!mine.length) { envs[env] = null; continue; }
      const sum = k => mine.reduce((s, r) => s + r[k], 0);
      envs[env] = {
        paying: mine.length,
        live: monthRows.filter(r => r.source === env).length,
        revenuePerAccount: sum('revenue') / mine.length,
        servePerAccount: sum('serve') / mine.length,
        loadedPerAccount: sum('loaded') / mine.length,
        contributionPerAccount: sum('contribution') / mine.length,
        under: mine.filter(r => r.contribution < 0).length,
        underLoaded: mine.filter(r => r.loadedContribution < 0).length,
        shortfall: mine.filter(r => r.contribution < 0).reduce((s, r) => s - r.contribution, 0),
      };
    }
    byMonth.push({
      month,
      live: live.length,
      paying: payingRows.length,
      revenue,
      variableRate,
      spend: { platform: spend.platform || 0, people: spend.people || 0,
               variable: spend.variable || 0, admin: spend.admin || 0, product: spend.product || 0 },
      perLogo: { platform: perLogo('platform'), people: perLogo('people'),
                 admin: perLogo('admin'), product: perLogo('product') },
      envs,
    });
  }
  if (!byMonth.length) return null;

  // A variable rate far from the run of recent months is an invoice in the
  // push without the credit that reverses it, because the month was pulled
  // before the credit was posted. Chart 39 and the price floors both report it
  // rather than smooth it. The same rule, so the same months.
  const recent = byMonth.slice(-6);
  const rates = recent.map(m => m.variableRate).sort((a, b) => a - b);
  const mid = rates.length >> 1;
  const medianRate = rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
  const outliers = recent
    .filter(m => m.variableRate > medianRate * 1.5 || m.variableRate < medianRate * 0.5)
    .map(m => m.month);

  const last = byMonth[byMonth.length - 1];
  const window = byMonth.slice(-6).map(m => m.month);
  // Months under water in the last six, per account, so one odd month cannot
  // put an account on the list by itself.
  const underCount = new Map();
  for (const r of rows) {
    if (!window.includes(r.month) || !r.paying) continue;
    if (r.contribution < 0) underCount.set(r.id, (underCount.get(r.id) || 0) + 1);
  }
  // The latest month's contribution is also stated at the window's median
  // variable rate, so a month the pipeline pulled before its credits were
  // posted cannot put accounts under water by itself. In Aug 2026 a $69,848
  // revenue-share credit dated the 31st was not yet in the push; at the usual
  // rate 113 accounts are under water rather than 117. Both are kept: the
  // booked figure is what the push says, the other is what the close will say.
  const latest = rows.filter(r => r.month === last.month)
    .map(r => ({ ...r,
      monthsUnder: underCount.get(r.id) || 0,
      contributionAtMedianRate: r.revenue - r.platform - r.people - r.revenue * medianRate }));

  return { months: byMonth.map(m => m.month), byMonth, rows, latest, last, window,
           medianRate, outliers };
}


// What each event cost and what the customers it brought have paid since.
//
// Two inputs, kept apart so either can be checked. The cost is the Event
// Costs tab, one row per event, corrected only where EVENT_FEE_DECISIONS
// settles a disputed fee or EVENT_PACKAGES splits a shared one. The tab was
// corrected to QuickBooks on 1 October; EVENT_FEES_QB explains each fee and
// says where the two still differ. The customers are the ones HubSpot tags
// with that event as their lead source, matched to Stripe by the pipeline.
//
// This is sourcing, not attribution. A customer tagged "2025 - Pantheon" is
// counted for Pantheon whenever they signed. The partnerships ROI credits
// revenue only to deals opened within sixty days of the event, less pre-event
// and renewal deals, so the two will disagree and both are right about
// different questions. About four in ten live customers carry no tag, so
// every figure here is about tagged customers only and is a floor.

// Sponsorship fees as QuickBooks booked them, from the Transaction Detail by
// Account export of Sep 2025 to Sep 2026 (6100-07, P&L basis, each prepaid
// traced to its bill). Shown on hover as the fee's basis; where QuickBooks
// and the tab still differ the basis says so and the tab is used.
export const EVENT_FEES_QB = {
  'HSF 2025': { sponsor: 64000,
    basis: 'Titanium sponsorship $52,500, co-op postcard $10,000 and website $1,500, Sep 2025.' },
  'Nexstar Super Meeting 2025': { sponsor: 12750,
    basis: 'Single booth $10,500 and an additional attendee $2,250, Oct 2025.' },
  'Nuve Networks Tour': { sponsor: 4998,
    basis: 'Nuve Controls, recognised Oct 2025.' },
  'Clover Mastermind 2025': { sponsor: 12500,
    basis: 'Clover Marketing, Fall Mastermind 2025 sponsor, Oct 2025.' },
  'Zoom Drain Expo - Vortex': { sponsor: 10000,
    basis: 'Zoom Drain Franchising, 2025 Vortex silver sponsor, Oct 2025.' },
  'We Mean Business Conference': { sponsor: 10000,
    basis: 'We Mean Business, sponsor, Nov 2025.' },
  'Service World': { sponsor: 2900,
    basis: 'Service World Expo, Oct 2025.' },
  'BDR Spark 2026': { sponsor: 17900,
    basis: 'Business Development Resources, $1,492 a month recognised over twelve months from Jan 2026, '
      + 'billed as a year of sponsorship at BDRU events and training classes, Spark among them.' },
  'EGIA Epic 2026': { sponsor: 16445,
    basis: 'Trade show $10,945 and a further $5,500, Feb 2026.' },
  'RynoX 2026': { sponsor: 40000,
    basis: 'RYNO Strategic Solutions, one card charge on Nov 24 2025, booked to Feb 2026. Confirmed '
      + 'with the partnerships team on Oct 2 2026 as the fee for RynoX 2026 alone. The RYNO podcast '
      + 'sponsorship, $1,500 a month, is separate and booked under advertising.' },
  'Raising GOATS 2026': { sponsor: 12500,
    basis: 'EGIA bill for the Raising Goats conference, Mar 2026.' },
  'Standard Plumbing Industry Show 2026': { sponsor: 4997,
    basis: 'Standard Plumbing Industry Show booth, recognised Mar 2026 (journal AA_2026-03_504f95).' },
  'Redwood Leadership Summit': { sponsor: 10000,
    basis: 'Redwood Services sponsorship, Apr 2026.' },
};

// One fee that paid for several events. The fee is split equally across the
// events it covers, and the package is also reported whole, because which of
// the stops earned the customers is not something the fee can say.
//
// Membership is by rule, not by a list of names: any Event Costs row whose
// name matches `match` and whose month falls in `from` to `to` is a member,
// so each later Grosso stop is split the day it reaches the tab.
export const EVENT_PACKAGES = [
  { key: 'lennox-live-2026', label: 'Lennox LIVE 2026, two stops', fee: 18800, covers: 2,
    match: /lennox live (?!roadshow)/i, from: '2026-01', to: '2026-12',
    basis: 'One $18,000 sponsorship recognised Mar 2026 plus two $400 registrations in Jan 2026.' },
  { key: 'grosso-2026', label: 'Grosso University, six events', fee: 25000, covers: 6,
    match: /grosso/i, from: '2026-07', to: '2027-07',
    basis: 'Paid Jul 2026 for six Grosso events and recognised $2,083 a month from Aug 2026 in '
      + '6100-05. Each event carries a sixth. The first ran at the end of Aug 2026: its leads were '
      + 'posted on 1 Sep and booked under "2026 - Grosso University". The other five follow.' },
  { key: 'pantheon-2026', label: 'ServiceTitan Pantheon 2026, shared booth', fee: 48750, covers: 1,
    match: /pantheon/i, from: '2026-01', to: '2026-12',
    basis: 'The $195,000 package is shared four ways. QuickBooks shows two partners\' deposits of '
      + '$48,750 each, and a third partner paid $50,258, which leaves $47,242 of the total; the 2027 '
      + 'budget carries the CHIIRP share at $48,750, a quarter, and that is used. The event ran on '
      + '5 October 2026.' },
];
const packageOf = c => EVENT_PACKAGES.find(pack => pack.match.test(c.event)
  && c.month && c.month >= pack.from && c.month <= pack.to) || null;

// Travel taken off an event after the cost run, applied only while the
// Event Costs tab still carries the figure it corrects.
export const EVENT_TRAVEL_DECISIONS = {
  'Home Service Hoorah 2026': { was: 5812, now: 2360.45,
    evidence: 'Ryan Fenn\'s $3,451.73 (a Delta flight, a Hilton Gulf Breeze stay, a rental car, meals) is not '
      + 'this event\'s: he was not part of the Hoorah team (Josh, 13 Oct 2026).' },
  // Kept at the tab, with the reason, where the cards prove only part of the
  // trip and the tab sits inside the estimate's range or is the only record.
  'HSF 2025': { was: 12270, now: 12270, kept: true,
    evidence: 'Kept. Cards and TravelPerk prove $5,317, all seven attendees\u2019 flights, and no hotel: the rooms were paid before the QuickBooks detail starts (Mandalay Bay deposits on the company card were refunded in early September). Seven stays of three nights at the median $260 put the trip at $10,777 (likely $8,950 to $14,242), and the tab\u2019s $12,270 sits inside that range.' },
  'Blue Sky Mastermind (Tradesformation) 2025': { was: 5801, now: 5801, kept: true,
    evidence: 'Kept. The trip to Australia (5-6 Aug 2025, Justin Judd and Ryan Peterson) is before the QuickBooks detail starts, so the tab\u2019s figure is the only record.' },
  'The Huge Convention 2025': { was: 4170, now: 4170, kept: true,
    evidence: 'Kept. Nashville, 20-22 Aug 2025 (Ryan Peterson, Jared Walker), before the QuickBooks detail starts. Two people at the median trip come to $3,466 (likely $2,500 to $5,100), and the tab\u2019s figure sits inside that range.' },
  // Set to the card charges proven against each event (Josh, 13-14 Oct 2026:
  // use your judgement): every event from Sep 2025 whose proof reaches 80% of
  // the tab or more, now that the TravelPerk report names each trip's
  // travellers. The rest keep the tab. Each event page lists every charge.
  'Pantheon 2025': { was: 7359, now: 6353.02,
    evidence: 'The card and TravelPerk charges matched to the event: 88 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'CertainPath Fall Expo 2025': { was: 2533, now: 2542.53,
    evidence: 'The card and TravelPerk charges matched to the event: 17 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Lennox Premier Dealer Appreciation Day': { was: 910, now: 1490.67,
    evidence: 'The card and TravelPerk charges matched to the event: 8 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'System Forward Pro Boot Camp': { was: 2007, now: 1793.95,
    evidence: 'The card and TravelPerk charges matched to the event: 22 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Lennox Live Roadshow': { was: 926, now: 2668.05,
    evidence: 'The card and TravelPerk charges matched to the event: 13 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'GDF Vertical Track 2025': { was: 3778, now: 3707.39,
    evidence: 'The card and TravelPerk charges matched to the event: 46 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Legacy Annual Offsite': { was: 1970, now: 3184.72,
    evidence: 'The card and TravelPerk charges matched to the event: 38 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Home and Commercial Svcs Marketing Summit': { was: 1070, now: 2336.15,
    evidence: 'The card and TravelPerk charges matched to the event: 17 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Nuve Networks Tour': { was: 582, now: 1963.83,
    evidence: 'The card and TravelPerk charges matched to the event: 9 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Clover Mastermind 2025': { was: 1199, now: 2756.93,
    evidence: 'The card and TravelPerk charges matched to the event: 24 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Zoom Drain Expo - Vortex': { was: 3178, now: 5214.54,
    evidence: 'The card and TravelPerk charges matched to the event: 33 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Network ST Event': { was: 5629, now: 16149.42,
    evidence: 'The card and TravelPerk charges matched to the event: 67 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Blue Collar Success Group 2025': { was: 1428, now: 2966.16,
    evidence: 'The card and TravelPerk charges matched to the event: 41 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'WinSupply AOR Summit 2025': { was: 2378, now: 3248.1,
    evidence: 'The card and TravelPerk charges matched to the event: 36 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'We Mean Business Conference': { was: 2388, now: 4190.98,
    evidence: 'The card and TravelPerk charges matched to the event: 29 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Goettl Training': { was: 2485, now: 4514.4,
    evidence: 'The card and TravelPerk charges matched to the event: 18 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'LB Roofing Process Conference': { was: 2222, now: 6127.92,
    evidence: 'The card and TravelPerk charges matched to the event: 45 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Hardi Annual Conference': { was: 2835, now: 7355.17,
    evidence: 'The card and TravelPerk charges matched to the event: 37 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'BDR Spark 2026': { was: 3449, now: 3581.09,
    evidence: 'The card and TravelPerk charges matched to the event: 23 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Generac 2026': { was: 3147, now: 2702.96,
    evidence: 'The card and TravelPerk charges matched to the event: 49 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'EGIA Epic 2026': { was: 3607, now: 3153.04,
    evidence: 'The card and TravelPerk charges matched to the event: 39 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'RynoX 2026': { was: 2850, now: 5248.42,
    evidence: 'The card and TravelPerk charges matched to the event: 25 charges, each listed under Proof of cost with who paid and why it is this event’s. '
      + 'Includes $1,023.29 of sponsor swag from Vista Print, booked to advertising in Dec 2025.' },
  'Lennox Live New Orleans 2026': { was: 5512, now: 5472.41,
    evidence: 'The card and TravelPerk charges matched to the event: 33 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Lennox Live Anaheim 2026': { was: 4223, now: 4500.34,
    evidence: 'The card and TravelPerk charges matched to the event: 43 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'CertainPath Spring Expo 2026': { was: 2634, now: 2648.13,
    evidence: 'The card and TravelPerk charges matched to the event: 19 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Redwood Leadership Summit': { was: 3136, now: 4048.57,
    evidence: 'The card and TravelPerk charges matched to the event: 27 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'BCSG Acceleration Days 2026': { was: 1342, now: 1285.74,
    evidence: 'The card and TravelPerk charges matched to the event: 14 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'GDF Vertical Track 2026': { was: 2549, now: 2695.95,
    evidence: 'The card and TravelPerk charges matched to the event: 26 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  'Nuve 2026': { was: 1228, now: 1597.52,
    evidence: 'The card and TravelPerk charges matched to the event: 12 charges, each listed under Proof of cost with who paid and why it is this event’s.' },
  // Estimated where the cards and TravelPerk leave pieces of a trip unpaid
  // anywhere we can see (Josh, 14 Oct 2026: if the information doesn't exist,
  // estimate). A missing piece is priced at the median of the trips proven
  // in full: $662 a return flight, $260 a hotel night. Used only where the
  // tab's figure falls outside the estimate's range (25th to 75th percentile);
  // HSF 2025's $12,270 falls inside its range ($8,950 to $14,242) and stays.
  'Nexstar Super Meeting 2025': { was: 7669, now: 5358, estimate: true,
    evidence: 'Estimate. $4,318 is proven on cards and TravelPerk; added: 2 hotel stays (Ryan Peterson, Korth Rushdi) of 2 nights at $260 a night, none of which is on any card we have. Likely range $5,010 to $6,018; the tab had $7,669, outside it.' },
  'Wealthy Plumber Hoorah 2025': { was: 5312, now: 3960, estimate: true,
    evidence: 'Estimate. $2,920 is proven on cards and TravelPerk; added: 2 hotel stays (Parker Joos, Ky Decker) of 2 nights at $260 a night, none of which is on any card we have. Likely range $3,612 to $4,620; the tab had $5,312, outside it.' },
  'Service World': { was: 4606, now: 6288, estimate: true,
    evidence: 'Estimate. $3,168 is proven on cards and TravelPerk; added: 3 hotel stays (Blake Fenn, Ky Decker, Tavi Carvajal) of 4 nights at $260 a night, none of which is on any card we have. Likely range $5,244 to $8,268; the tab had $4,606, outside it.' },
  'Raising GOATS 2026': { was: 1547, now: 1630.34,
    evidence: 'The card charges matched to it, $1,176.94, and Ryan Fenn’s 18 Mar Delta fare, $453.40: he flew to it (Salt Lake City airport parking 25 Mar, a Scottsdale hotel), and of his two fares before it that one is the round trip to Phoenix. Replaces the $1,839 estimate (22 Oct 2026).' },
  // The October events, measured from the Ramp export of 3 Nov 2026 (the
  // month-end run), then corrected from the Ramp export of 21 Dec 2026: the
  // hotel charges still pending on 3 Nov settled lower. Each 'was' is the
  // figure the Event Costs tab carries from the 3 Nov run. Ryan Fenn is listed
  // for both Las Vegas events; he stayed at Mandalay Bay and spoke at HSF, so
  // all his charges are on HSF. David Fenn drove to HSF and stayed at the
  // Luxor (Josh, 21 Dec 2026).
  'CertainPath Partner Jam 2026': { was: null, now: 5931.49,
    evidence: 'The card charges matched to the event: 14 charges, each listed under Proof of cost with who paid and why it is this event’s (Ramp export of 3 Nov 2026). Replaces the $5,565 estimate.' },
  'Qualified Remodeler Top 500 2026': { was: 5749, now: 5449.00,
    evidence: 'The card charges matched to the event: 34 charges for Justin Judd, Ky Decker and Ryan Peterson, each listed under Proof of cost. Ryan Fenn’s charges are on Home Service Freedom. Ryan Peterson’s Caesars Palace room settled at $587.31, not the $887.31 hold of 3 Nov (Ramp export of 21 Dec 2026).' },
  'Home Service Freedom 2026': { was: 9766, now: 9176.46,
    evidence: 'The card charges matched to the event: 64 charges, each listed under Proof of cost, including Ryan Fenn’s, who stayed at Mandalay Bay and spoke here. The four Mandalay Bay rooms settled $275 to $300 lower each than the holds of 3 Nov; David Fenn’s Luxor stay ($496.01) and his fuel home ($75.02) are added (Ramp export of 21 Dec 2026).' },
  'Pantheon 2026': { was: 20279, now: 20207.46,
    evidence: 'The card charges matched to the event: 97 charges, each listed under Proof of cost. The Walt Disney World holds settled lower ($1,224.70 rooms at $1,093.50, $827.40 at $729.00), and a duplicate pending Metro Offices charge ($71.68) dropped off (Ramp export of 21 Dec 2026).' },
  'CCN Elevate 2026': { was: 2651, now: 1901.16,
    evidence: 'The card charges matched to the event: 26 charges, each listed under Proof of cost. The Four Seasons rooms settled at $561.26 and $280.63, not the $861.26 and $430.63 holds, and the 8 Oct refunds cancel them in full, so the cards carry no hotel (Ramp export of 21 Dec 2026).' },
  'Dirty Dozen Retreat 2026': { was: 947, now: 933.30,
    evidence: 'The card charges matched to the event: 9 charges, each listed under Proof of cost. Justin Judd’s Marriott charge settled at $56.55, not the $70.00 hold (Ramp export of 21 Dec 2026).' },
};

// Any table keyed by event name is read by the name, or failing that by the
// same words and year, so a row renamed on the tab ("The Wealthy Plumber
// Hoorah 2025") keeps its decision, kind and notes.
const byEventName = (table, name, month) => {
  if (table[name]) return table[name];
  const words = eventWords(name);
  const year = eventYear(name, month);
  const key = Object.keys(table).find(k => eventWords(k) === words && eventYear(k) === year);
  return key ? table[key] : null;
};

// 6100-07 sponsorship lines in QuickBooks (Sep 2025 to Nov 2026)
// that belong to no event on the Event Costs tab, so they are in no figure on
// the Events tab. Listed so the tab's total can be read against the ledger.
export const EVENT_UNASSIGNED_QB = [
  // Left out of the events on purpose: nobody owns it, and it has no tag and
  // no Event Hub record (Josh, 18 Dec 2026).
  { what: 'Howard Partridge business planning event', months: 'Nov 2026', amount: 10000 },
  { what: 'Utah Plumbing and Heating Contractors golf sponsorship', months: 'Aug 2026', amount: 876 },
  { what: 'Booth materials and printing across the year', months: 'Sep 2025 to Aug 2026', amount: 8700, approximate: true },
];

// Every disputed fee, settled on the evidence in hand: the November 2025
// Event ROI sheet (the partnerships team's own 2025 calendar with a cost per
// event) and the QuickBooks Transaction Detail export (Sep 2025 to Sep 2026)
// traced to each bill.
//
// Where the decision changes a fee, it applies only while the Event Costs tab
// still carries the value it replaces (`was`). Once the tab is updated, or
// carries anything else, the tab wins, so a fee can never be overridden by a
// stale note. Strong means two independent sources agree; moderate means one.
export const EVENT_FEE_DECISIONS = [
  { event: 'Wealthy Plumber Hoorah 2025', was: 4997, now: 1000, confidence: 'strong',
    evidence: 'The Nov 2025 Event ROI sheet lists the Hoorah of Oct 2-3 at $1,000, and QuickBooks has '
      + '$1,000 to the Hoorah in Dec 2025. QuickBooks has two items of $4,997 and neither is the 2025 '
      + 'Hoorah: a Feb 19 2026 bill from Gulf Coast Business Coaching for the Hoorah booth of Sep 2026, '
      + 'deferred to that month, and a Standard Plumbing Industry Show booth booked Mar 2026.' },
  { event: 'Legacy Annual Offsite', was: 0, now: 10000, confidence: 'strong',
    evidence: 'The sheet lists the offsite of 14 Oct 2025 at $10,000, and QuickBooks has a $10,000 '
      + '"Tier 2" invoice from LSP HoldCo recognised Oct 2025, the Legacy partnership; the tab had none.' },
  { event: 'System Forward Pro Boot Camp', was: 0, now: 5000, confidence: 'strong',
    evidence: 'The sheet lists the boot camp at $5,000, and QuickBooks pays SystemForward America $417 '
      + 'a month across the year, about $5,000, booked under advertising; the tab had none.' },
  { event: 'CertainPath Fall Expo 2025', was: 8850, now: 0, confidence: 'strong',
    evidence: 'The sheet lists the Fall Expo "Partner Jam" at $0 and QuickBooks has no CertainPath fee '
      + 'Sep to Dec 2025; the tab\'s $8,850 was modelled on the spring expo.' },
  { event: 'Lennox Live Roadshow', was: 9400, now: 0, confidence: 'strong',
    evidence: 'The sheet and the Nov 2025 report both carry the roadshow at $0, a strategic visit, and '
      + 'QuickBooks has no Lennox fee in Oct 2025; the tab\'s $9,400 was modelled on the 2026 stops.' },
  { event: 'Blue Collar Success Group 2025', was: 3500, now: 0, confidence: 'strong',
    evidence: 'The sheet lists the Nov 2025 BCSG event at $0. The $455 a month QuickBooks pays BCSG to '
      + 'Dec 2025 is the tail of the May 2025 event, $5,000 on the same sheet.' },
  { event: 'The Huge Convention 2025', was: 0, now: 4000, confidence: 'moderate',
    evidence: 'The sheet lists the convention of Aug 19-24 2025 at $4,000. August is before the '
      + 'QuickBooks export begins, so only the sheet speaks to it; the ledger\'s $5,548 of August '
      + 'sponsorship leaves room for it.' },
  // Kept as charged, with what settled them.
  { event: 'HSF 2025', was: 64000, now: 64000, confidence: 'strong',
    evidence: 'The sheet lists the Titanium sponsorship at $52,500, and QuickBooks adds the HSF co-op '
      + 'postcard ($10,000) and the HSF site listing ($1,500), both bought because of the event.' },
  // Settled again on 13 Oct 2026 from the QuickBooks bills behind each
  // event's proof of cost.
  { event: 'Pantheon 2025', was: 30000, now: 31616.25, confidence: 'strong',
    evidence: 'QuickBooks books $30,000 to ServiceTitan in Sep 2025, and Shepard Exposition billed a further '
      + '$1,616.25 late graphics fee (#199800, Dec 2025) on the "Pantheon - Fall 2025" booth. The $40,000 on '
      + 'the planning sheet was not paid.' },
  { event: 'CertainPath Partner Jam 2026', was: null, now: 0, confidence: 'strong',
    evidence: 'The Event Hub records the sponsorship as covered: "Costs will be travel only".' },
  { event: 'Qualified Remodeler Top 500 2026', was: 20000, now: 30000, confidence: 'strong',
    evidence: 'SOLA Group, publisher of Qualified Remodeler, billed a $20,000 Gold Sponsorship and $10,000 of '
      + 'sponsorship media on 19 Aug 2026, one invoice (1634-M), for Top 500 Live of 26-28 Oct 2026. The media '
      + 'counts as part of the fee, as it does on the events workbook (Josh, 21 Dec 2026).' },
  { event: 'Network ST Event', was: 0, now: 3660, confidence: 'moderate',
    evidence: 'Home First Services billed $3,660 of "Event Costs Australia" for Oct and Nov 2025 (expensed '
      + '$1,830 a month); Network ST, Oct 27-28 2025, is the only event in Australia then. The bill answers '
      + 'the planning sheet\'s payment question.' },
  { event: 'Raising GOATS 2026', was: 12500, now: 12500, confidence: 'moderate',
    evidence: 'The EGIA bill in QuickBooks names the Raising Goats conference of Mar 2026. Only the bill '
      + 'speaks to it; the planning figure of $4,000 has no bill behind it.' },
  { event: 'Redwood Leadership Summit', was: 10000, now: 10000, confidence: 'moderate',
    evidence: 'QuickBooks books $10,000 to Redwood Services as "Redwood Leadership Summit Sponsorship". '
      + 'The 2025 summit was $5,000 on the sheet, so the price doubled.' },
  { event: 'BDR Spark 2026', was: 17500, now: 17900, confidence: 'moderate',
    evidence: 'BDR bill #163391 is $17,900, spread across 2026 at $1,491.67 a month: a year of sponsorship at '
      + 'BDRU events and training classes, Spark among them. None of the others has its own lead source, so '
      + 'the whole bill sits on Spark; the sheet\'s $17,500 was the planned figure.' },
  { event: 'EGIA Epic 2026', was: 16445, now: 16445, confidence: 'moderate',
    evidence: 'The trade show is $10,945 on the sheet and in QuickBooks. A further $5,500 from EGIA, '
      + 'billed before Sep 2025, is recognised in Feb 2026, Epic\'s month, and is taken as part of it.' },
];

// What the partnerships team's own Nov 2025 report found for events with no
// tagged customer, so a zero here can be read as a result or as a tagging gap.
export const EVENT_REPORT_NOV2025 = {
  'Clover Mastermind 2025': '0 demos, 0 contracts; marked no-go',
  'Zoom Drain Expo - Vortex': '6 demos, 0 contracts; marked no-go',
  'Service World': '4 demos, 0 contracts; marked no-go, cancel membership',
  'CertainPath Fall Expo 2025': '14 demos, 0 contracts',
  'Lennox Live Roadshow': '0 demos; marked strategic',
};

// Event lead sources for editions that happen after the last month of data,
// with the month they happen. A source is upcoming only while its month is
// after the last month of data; a source whose year is after that year is
// upcoming without being listed. A customer tagged to one cannot have been
// brought by it yet, so none is credited until the event month arrives. 27 of the 30 tagged "2026 - Pantheon" were paying before
// 2026 began. Pantheon 2026 is in October (the shared-booth invoice says so);
// Home Service Freedom 2026 is 26 to 28 October; Nexstar's Super Meeting has
// run at the end of September.
// The Event Purpose tab as read on 9 Nov 2026. The first v188 push carried a
// purpose for only 20 of 47 events and left labelled ones blank (HSF 2025,
// Service World, Hardi among them), so a blank on the push is filled from
// here. A purpose the push does carry always wins.
export const EVENT_PURPOSE_TAB = {
  'HSF 2025': 'lead gen', 'Pantheon 2025': 'lead gen', 'CertainPath Fall Expo 2025': 'strategic',
  'Lennox Premier Dealer Appreciation Day': 'strategic', 'Nexstar Super Meeting 2025': 'strategic',
  'The Huge Convention 2025': 'lead gen', 'Legacy Annual Offsite': 'strategic',
  'Wealthy Plumber Hoorah 2025': 'strategic', 'GDF Vertical Track 2025': 'strategic',
  'Zoom Drain Expo - Vortex': 'strategic', 'Service World': 'lead gen', 'Nuve Networks Tour': 'strategic',
  'Lennox Live Roadshow': 'strategic', 'Clover Mastermind 2025': 'strategic',
  'Home and Commercial Svcs Marketing Summit': 'lead gen', 'Blue Collar Success Group 2025': 'strategic',
  'WinSupply AOR Summit 2025': 'strategic', 'We Mean Business Conference': 'lead gen',
  'Goettl Training': 'strategic', 'LB Roofing Process Conference': 'strategic',
  'Hardi Annual Conference': 'lead gen', 'BDR Spark 2026': 'strategic', 'Generac 2026': 'lead gen',
  'EGIA Epic 2026': 'strategic', 'RynoX 2026': 'lead gen', 'Lennox Live Anaheim 2026': 'strategic',
  'Lennox Live New Orleans 2026': 'strategic', 'Raising GOATS 2026': 'strategic',
  'CertainPath Spring Expo 2026': 'strategic', 'BCSG Acceleration Days 2026': 'strategic',
  'Redwood Leadership Summit': 'strategic', 'GDF Vertical Track 2026': 'strategic', 'Nuve 2026': 'strategic',
  'Home Service Hoorah 2026': 'lead gen', 'Nexstar Super Meeting 2026': 'strategic',
  'Pantheon 2026': 'lead gen', 'Home Service Freedom 2026': 'lead gen',
};

export const EVENT_UPCOMING = {
  '2026 - Pantheon': '2026-10',
  '2026 - Home Service Freedom': '2026-10',
  '2026 - Nexstar Super Meeting': '2026-09',
};

// Lead source values that do not match an Event Costs row by name. Filled
// from the first push that carried lead_source; anything not listed and not
// matched by name is reported as unmatched rather than guessed.
export const EVENT_ALIASES = {
  '2025 - Home Service Freedom': 'HSF 2025',
  '2025 - AOR HVAC Summit - WinSupply': 'WinSupply AOR Summit 2025',
  '2025 - Garage Door Freedom Vertical Track': 'GDF Vertical Track 2025',
  '2026 - Garage Door Freedom Vertical Track': 'GDF Vertical Track 2026',
  '2025 - System Forward': 'System Forward Pro Boot Camp',
  '2025 - Zoom Drain Expo': 'Zoom Drain Expo - Vortex',
  '2026 - Certain Path Spring Expo': 'CertainPath Spring Expo 2026',
  '2026 - EGIA Epic Tradeshow': 'EGIA Epic 2026',
  'Blue Sky Mastermind (Tradesformation) (contact)': 'Blue Sky Mastermind (Tradesformation) 2025',
  // v149 canonicalises the stored value to the label.
  '2025 - Blue Sky Mastermind (Tradesformation)': 'Blue Sky Mastermind (Tradesformation) 2025',
  '2025 - Certain Path Fall Expo': 'CertainPath Fall Expo 2025',
  '2026 - Nuve Home Contractor Trades Event': 'Nuve 2026',
  '2026 - Home Service Hoorah': 'Home Service Hoorah 2026',
  // HubSpot's tag and the cost row name it differently (pipeline v162).
  '2026 - The Dirty Dozen': 'Dirty Dozen Retreat 2026',
  '2025 - Home and Commercial Services Marketing Summit': 'Home and Commercial Svcs Marketing Summit',
};

// What kind of event each one is, who runs it, and where it stands in the
// 2027 plan. The classification is editorial, the way COST_LAYERS is: which
// bucket an event sits in is a judgement, its cost and customers are not.
//
// Types. A conference sponsorship is a booth or sponsorship at an open
// industry event. A partner network event is run by a manufacturer,
// distributor or membership network for its own members. A small room is a
// mastermind or offsite of a few dozen owners. Training is a course or boot
// camp attended for the room rather than sponsored.
//
// Plan status comes from the 2027 Partnerships budget (Sep 30 2026): on the
// calendar, dropped, or not on the list.
export const EVENT_TYPES = ['Conference sponsorship', 'Partner network event',
  'Small room', 'Training'];
const ON = 'On the 2027 calendar';
const OFF = 'Not on the 2027 list';
// One series under two names, keyed by eventWords of the label.
const EVENT_SERIES = { 'wealthy plumber hoorah': 'home service hoorah', hsf: 'home service freedom' };

export const EVENT_META = {
  'HSF 2025': { type: 'Conference sponsorship', organiser: 'Home Service Freedom', plan2027: ON },
  'Pantheon 2025': { type: 'Conference sponsorship', organiser: 'ServiceTitan', plan2027: ON },
  'CertainPath Fall Expo 2025': { type: 'Partner network event', organiser: 'CertainPath', plan2027: ON },
  'Lennox Premier Dealer Appreciation Day': { type: 'Partner network event', organiser: 'Lennox', plan2027: OFF,
    presence: 'A free dealer appreciation day in Oklahoma City; Colton Lingmann attended. No lead capture.', eventDate: '2025-09-28' },
  'Nexstar Super Meeting 2025': { type: 'Partner network event', organiser: 'Nexstar', plan2027: ON },
  'The Huge Convention 2025': { type: 'Conference sponsorship', organiser: 'The Huge Convention', plan2027: OFF },
  // Aug 5-6 2025 in Australia (2025 Events/Travel planning sheet).
  'Blue Sky Mastermind (Tradesformation) 2025': { type: 'Small room', organiser: 'Tradesformation', plan2027: OFF,
    eventDate: '2025-08-05' },
  'System Forward Pro Boot Camp': { type: 'Training', organiser: 'System Forward', plan2027: OFF },
  'Legacy Annual Offsite': { type: 'Small room', organiser: 'Legacy', plan2027: OFF },
  'Wealthy Plumber Hoorah 2025': { type: 'Partner network event', organiser: 'The Wealthy Plumber', plan2027: ON },
  'GDF Vertical Track 2025': { type: 'Partner network event', organiser: 'Garage Door Freedom', plan2027: ON },
  'Network ST Event': { type: 'Partner network event', organiser: 'Network ST', plan2027: OFF },
  'Zoom Drain Expo - Vortex': { type: 'Conference sponsorship', organiser: 'Zoom Drain', plan2027: OFF },
  'Service World': { type: 'Conference sponsorship', organiser: 'Service World', plan2027: OFF },
  'Nuve Networks Tour': { type: 'Partner network event', organiser: 'Nuve', plan2027: ON },
  // Attended or spoke, with no booth and no lead capture (the 2026 Events and
  // Travel planning sheet, read 13 Oct 2026): no leads are expected, so no
  // leads is not a failure. Their cost is travel only.
  'Lennox Live Roadshow': { type: 'Partner network event', organiser: 'Lennox', plan2027: ON,
    presence: 'Free; Ryan spoke. No booth, no swag.', eventDate: '2025-10-02' },
  'Clover Mastermind 2025': { type: 'Small room', organiser: 'Clover', plan2027: OFF },
  'Home and Commercial Svcs Marketing Summit': { type: 'Conference sponsorship', organiser: 'Home and Commercial Services Marketing Summit', plan2027: OFF,
    presence: 'A free breakout session. No booth, no swag.', eventDate: '2025-10-16' },
  'Blue Collar Success Group 2025': { type: 'Partner network event', organiser: 'Blue Collar Success Group', plan2027: OFF },
  'WinSupply AOR Summit 2025': { type: 'Partner network event', organiser: 'WinSupply', plan2027: OFF },
  'We Mean Business Conference': { type: 'Conference sponsorship', organiser: 'We Mean Business', plan2027: OFF },
  'Goettl Training': { type: 'Training', organiser: 'Goettl', plan2027: OFF,
    presence: 'No paid level; booth, swag and AV not needed.', eventDate: '2025-11-18' },
  'LB Roofing Process Conference': { type: 'Conference sponsorship', organiser: 'LB Roofing', plan2027: OFF },
  'Hardi Annual Conference': { type: 'Conference sponsorship', organiser: 'HARDI', plan2027: OFF },
  'BDR Spark 2026': { type: 'Partner network event', organiser: 'BDR', plan2027: ON },
  'Generac 2026': { type: 'Partner network event', organiser: 'Generac', plan2027: ON },
  'EGIA Epic 2026': { type: 'Conference sponsorship', organiser: 'EGIA', plan2027: ON },
  'RynoX 2026': { type: 'Conference sponsorship', organiser: 'RYNO', plan2027: 'Dropped for 2027' },
  'Lennox Live Anaheim 2026': { type: 'Partner network event', organiser: 'Lennox', plan2027: ON },
  'Lennox Live New Orleans 2026': { type: 'Partner network event', organiser: 'Lennox', plan2027: ON },
  'Raising GOATS 2026': { type: 'Conference sponsorship', organiser: 'EGIA', plan2027: ON },
  'CertainPath Spring Expo 2026': { type: 'Partner network event', organiser: 'CertainPath', plan2027: ON },
  'BCSG Acceleration Days 2026': { type: 'Partner network event', organiser: 'Blue Collar Success Group', plan2027: ON },
  // The planning sheet shows registration only; QuickBooks books $10,000 to
  // Redwood Services as the summit's sponsorship. QuickBooks is the ledger, so
  // the cost stands, and the conflict is said on the event (13 Oct 2026).
  'Redwood Leadership Summit': { type: 'Partner network event', organiser: 'Redwood', plan2027: ON, eventDate: '2026-04-21',
    conflict: 'The planning sheet shows registration only, but QuickBooks books $10,000 to Redwood Services as the summit’s sponsorship, and no lead capture was set up. Confirm what the $10,000 bought.' },
  'GDF Vertical Track 2026': { type: 'Partner network event', organiser: 'Garage Door Freedom', plan2027: ON },
  'Nuve 2026': { type: 'Partner network event', organiser: 'Nuve', plan2027: ON },
  'Standard Plumbing Industry Show 2026': { type: 'Partner network event', organiser: 'Standard Plumbing Supply', plan2027: OFF },
  'Grosso University 2026': { type: 'Partner network event', organiser: 'Grosso University', plan2027: ON, eventDate: '2026-08-26' },
  // Due on the tab within the next pushes.
  // The Wealthy Plumber's 2026 event (Josh, 9 Oct 2026); its 2026 Wealthy
  // Plumber campaign contacts are read as this event (SOURCE_MERGE).
  'Home Service Hoorah 2026': { type: 'Partner network event', organiser: 'The Wealthy Plumber', plan2027: ON },
  'Nexstar Super Meeting 2026': { type: 'Partner network event', organiser: 'Nexstar', plan2027: ON },
  'CCN Elevate 2026': { type: 'Conference sponsorship', organiser: 'Certified Contractors Network', eventDate: '2026-09-28' },
  'Dirty Dozen Retreat 2026': { type: 'Small room', organiser: 'The Dirty Dozen', eventDate: '2026-09-26' },
  'Qualified Remodeler Top 500 2026': { type: 'Conference sponsorship', organiser: 'Qualified Remodeler (SOLA Group)' },
  'HSF 2026': { type: 'Conference sponsorship', organiser: 'Home Service Freedom', plan2027: ON },
  'Home Service Freedom 2026': { type: 'Conference sponsorship', organiser: 'Home Service Freedom', plan2027: ON },
  // From the Event Hub, upcoming (9 Oct 2026). Start dates (eventDate) read from the Event Hub list on 11 Dec 2026.
  'CertainPath Partner Jam 2026': { type: 'Partner network event', organiser: 'CertainPath' },
  'Build it to Sell it 2026': { type: 'Not yet classified', eventDate: '2026-12-07' },
  'Table of Titans 2027': { type: 'Small room', organiser: 'Table of Titans', eventDate: '2027-01-13' },
  'Wealthy Contractor ACC 2027': { type: 'Conference sponsorship', organiser: 'The Wealthy Contractor', eventDate: '2027-02-08' },
  'EGIA Epic 2027': { type: 'Conference sponsorship', organiser: 'EGIA', eventDate: '2027-02-25' },
  'BDR Spark 2027': { type: 'Partner network event', organiser: 'BDR', eventDate: '2027-01-13' },
  'Lennox Live Las Vegas 2027': { type: 'Partner network event', organiser: 'Lennox', eventDate: '2027-03-08' },
  'Lennox Live Nashville 2027': { type: 'Partner network event', organiser: 'Lennox', eventDate: '2027-03-22' },
  // On the Event Hub by 11 Dec 2026. plan2027 carries over from the 2026 edition, since the
  // latest edition of a series is the one that shows the 2027 plan.
  'CertainPath Spring Expo 2027': { type: 'Partner network event', organiser: 'CertainPath', plan2027: ON, eventDate: '2027-03-24' },
  'Pantheon 2026': { type: 'Conference sponsorship', organiser: 'ServiceTitan', plan2027: ON },
};
// A costed event with no EVENT_META entry is shown as unclassified rather
// than dropped from the organiser and kind totals.
export const EVENT_UNCLASSIFIED = 'Not yet classified';

// The standing relationship behind an organiser, as HubSpot spells it. A
// customer tagged with the partner rather than a dated event came through the
// partnership; those are shown beside the organiser's events and never added
// to them.
export const ORGANISER_PARTNER_SOURCES = {
  'CertainPath': ['Certain Path'],
  'BDR': ['BDR Co - Business Development Resources'],
  'The Wealthy Plumber': ['The Wealthy Plumber'],
  'Nexstar': ['Nexstar'],
  'Garage Door Freedom': ['Garage Door Freedom'],
  'Blue Collar Success Group': ['Blue Collar Success'],
  'Lennox': ['Lennox', 'Lennox Pilot 2026'],
  'Redwood': ['Redwood Services'],
  'EGIA': ['EGIA - Electric & Gas Industries Association'],
  'Nuve': ['Nuve Home Contractor Trades Event'],
  'RYNO': ['Ryno'],
};

const eventWords = text => String(text || '').toLowerCase()
  .replace(/\b20\d\d\b/g, ' ')
  .replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/\b(the|annual|conference|event|events|summit|expo|live|tour)\b/g, ' ')
  .trim().replace(/\s+/g, ' ');
const eventYear = (name, month) => {
  const m = String(name || '').match(/\b(20\d\d)\b/);
  return m ? m[1] : String(month || '').slice(0, 4) || null;
};

// The first month a customer paid anything: classified revenue (subscription,
// usage, one-off, pass-through) or cash. Cash alone matters: a customer on a
// product the revenue classifier does not recognise carries cash and no
// revenue, and reading revenue only gave them no first payment at all, so one
// paying since January 2024 was credited to a May 2026 event along with two
// years of cash. Every Events figure that asks when a customer started uses
// this.
export function firstPaymentMonths(data) {
  const first = new Map();
  for (const r of data.customers) {
    const rev = (r.eopMrr || 0) + (r.usage || 0) + (r.oneTime || 0) + (r.passThrough || 0);
    if (!(rev > 0) && !((r.netCash || 0) > 0)) continue;
    if (!first.has(r.id) || r.month < first.get(r.id)) first.set(r.id, r.month);
  }
  return first;
}

// Events that happened inside the window and are not on the Event Costs tab
// yet. Each is added only while the tab does not carry it, so the tab takes
// over the moment somebody adds the row. Travel is the partnerships team's
// own estimate on its Live Tracking sheet (Aug 2026), marked modelled.
export const EVENT_EXTRA_COSTS = [
  // Counted as a 2026 event (Josh, 3 Nov 2026). QuickBooks has the booth fee
  // only; no card charges are matched to it, so travel is not known.
  { event: 'Standard Plumbing Industry Show 2026', month: '2026-03', sponsor: 4997, travel: null,
    costSource: 'recorded', note: 'QuickBooks: Standard Plumbing Industry Show booth, '
      + 'recognised Mar 2026. Travel is not known: no card charges are matched to it.' },
  { event: 'Home Service Hoorah 2026', month: '2026-09', sponsor: 4997, travel: null,
    costSource: 'recorded', note: 'QuickBooks: a Feb 19 2026 bill from Gulf Coast Business Coaching, "Vendor '
      + 'Booth Home service hoorah for the period of September 2026", deferred to Sep 2026. Travel is not known yet.' },
  { event: 'Grosso University 2026', month: '2026-08', sponsor: null, travel: 5740,
    costSource: 'modelled', note: 'Travel of $5,740 is modelled: the partnerships team\'s estimate on its '
      + 'Live Tracking sheet, Aug 2026.' },
  // Upcoming events on the CHIIRP Event Hub (read 9 Oct 2026) that the Event
  // Costs tab does not carry yet. A blank booth fee is one the Event Hub has
  // no value for; travel is counted when the event happens.
  { event: 'CertainPath Partner Jam 2026', month: '2026-10', sponsor: null, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub: CertainPath Connect / Partner Jam, 14 to 16 Oct 2026, Hilton Cancun. '
      + 'No booth fee entered; $2,628 of hotels already booked.' },
  { event: 'Build it to Sell it 2026', month: '2026-12', sponsor: 7500, travel: 4313.60, costState: 'settling',
    costSource: 'recorded, settling', note: 'Event Hub (read 21 Dec 2026): 7 to 9 Dec 2026, The Diplomat Beach Resort, Hollywood FL. Fee $7,500, paid. '
      + 'Travel $4,313.60 from the Ramp export of 21 Dec 2026: 34 charges for Ryan Peterson and Blake Fenn, each under Proof of cost '
      + '(flights $1,358.41, Hilton $2,126.83, meals $397.28, Uber $296.08, parking $135). Still settling: charges can arrive for weeks.' },
  // Found in the QuickBooks Transaction Detail export of 19 Oct 2026, on no
  // calendar yet: The Wealthy Contractor (Jered Williams, the Hoorah's
  // organiser) billed a Gold annual sponsorship of its ACC27 for Feb 2027.
  { event: 'Wealthy Contractor ACC 2027', month: '2027-02', sponsor: 29950, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'QuickBooks: a 2 Oct 2026 bill from The Wealthy Contractor Inc., "GOLD Annual '
      + 'Sponsorship ACC27 for the period of February 2027", $29,950, deferred to Feb 2027. Not on the Event Hub yet; '
      + 'dates and place to come.' },
  { event: 'Table of Titans 2027', month: '2027-01', sponsor: 7995, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub: Table of Titans (Tony Hoty Mastermind), 13 to 15 Jan 2027, The Don Cesar, '
      + 'St. Pete Beach FL. Fee $7,995, unpaid.' },
  { event: 'EGIA Epic 2027', month: '2027-02', sponsor: 6375, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub (read 3 Nov 2026): EGIA EPIC 2027, 25 to 26 Feb 2027, Mandalay Bay, Las Vegas. Fee $6,375, unpaid. Travel is counted when the event happens.' },
  // On the Event Hub by 10 Nov 2026 with no fee entered: shown as fee
  // unknown, never a guessed fee (Josh).
  { event: 'BDR Spark 2027', month: '2027-01', sponsor: null, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub (read 10 Nov 2026): BDR Spark 2027, 13 to 16 Jan 2027, Grand Hyatt Indian Wells Resort, Palm Springs CA. No fee entered yet. Travel is counted when the event happens.' },
  { event: 'Lennox Live Las Vegas 2027', month: '2027-03', sponsor: null, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub (read 10 Nov 2026): Lennox Live Vegas, 8 to 11 Mar 2027, Wynn Las Vegas. No fee entered yet. Travel is counted when the event happens.' },
  { event: 'Lennox Live Nashville 2027', month: '2027-03', sponsor: null, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub (read 10 Nov 2026): Lennox Live Nashville, 22 to 25 Mar 2027, Gaylord Opryland, Nashville TN. No fee entered yet. Travel is counted when the event happens.' },
  { event: 'CertainPath Spring Expo 2027', month: '2027-03', sponsor: null, travel: null, costState: 'not yet',
    costSource: 'not yet', note: 'Event Hub (read 11 Dec 2026): Certain Path Spring Expo 27, 24 to 26 Mar 2027, JW Marriott San Antonio Hill Country Resort & Spa, San Antonio TX. No fee entered yet. Travel is counted when the event happens.' },
];
// The tab carries an extra event if any row has its name, or its words and a
// month within one of it, so "Grosso University Aug 2026" in September still
// replaces the row here rather than adding to it.
const onTab = (x, rows) => rows.some(c => c.event === x.event
  || (eventWords(c.event).includes(eventWords(x.event)) && c.month
    && Math.abs(monthDiff(c.month, x.month)) <= 1));

// One reading of a month the ledger had not closed, for every Events figure:
// contribution with the variable cost at the window's usual rate. In Aug 2026
// a $69,848 revenue-share credit was not yet posted, so the booked rate is
// 17.5% against a usual 9.0%. Read at the booked rate in one place and the
// usual one in another, an event could be paid in one table and not in the
// next. Every other month is as booked.
// A small seeded generator, so a simulated range is identical on every load.
function textSeededRandom(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normalDraw = rnd => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

// How customers' plans move month to month, over the last twelve months of
// the book: the chance of a downgrade and of an upgrade in a month, and the
// sizes of each (as fractions of the plan), for the payback simulation.
export function bookPlanChanges(data) {
  const last = data.lastMonth;
  const from = monthAdd(last, -12);
  const prevOf = new Map();
  const rows = data.customers.filter(c => c.month > monthAdd(from, -1) && c.month <= last)
    .sort((a, b) => a.id.localeCompare(b.id) || a.month.localeCompare(b.month));
  let months = 0;
  const cuts = [];
  const raises = [];
  for (const c of rows) {
    const prev = prevOf.get(c.id);
    prevOf.set(c.id, c);
    if (!prev || prev.month !== monthAdd(c.month, -1)) continue;
    if (!(prev.active && prev.eopMrr > 0 && c.active && c.eopMrr > 0)) continue;
    months += 1;
    const ratio = c.eopMrr / prev.eopMrr;
    if (ratio < 0.97) cuts.push(1 - ratio);
    else if (ratio > 1.03) raises.push(Math.min(3, ratio - 1));
  }
  const mean = v => (v.length ? v.reduce((t, x) => t + x, 0) / v.length : 0);
  return { months, pDown: months ? cuts.length / months : 0, pUp: months ? raises.length / months : 0,
    cuts, raises, meanCut: mean(cuts), meanRaise: mean(raises) };
}

// The 90% range around an event's projected payback (5th and 95th
// percentiles of 500 runs). In each run:
// - churn: the event's hazard, scaled by its own uncertainty (one over the
//   square root of the churns behind it), and each customer stays or leaves
//   month by month;
// - plan changes: each month a customer may downgrade or upgrade, with the
//   chance and size drawn from what the book's customers actually did over
//   the last twelve months (a downgrade in about 3% of months, typically a
//   third off). Upgrades are thinned so the average never rises: revenue is
//   never assumed to grow, only to move around a flat or falling line.
// The dashed line is the expected path; the band is how far one customer
// leaving early, or cutting their plan, can move it.
export const PROJECTION_RUNS = 500;
export const PROJECTION_BAND = [0.05, 0.95];
function projectionBand(label, rates, start, age, hazard, churnsBehind, growth, horizon, survival, cost, plan) {
  const rnd = textSeededRandom(label);
  const steps = Math.max(0, horizon - age);
  const runs = [];
  const at = [];
  const spread = 1 / Math.sqrt(Math.max(1, churnsBehind));
  const pick1 = arr => arr[Math.floor(rnd() * arr.length)];
  for (let n = 0; n < PROJECTION_RUNS; n += 1) {
    const hz = Math.min(6, Math.max(0.1, hazard * Math.exp(spread * normalDraw(rnd))));
    const g = Math.min(0, growth + 0.01 * normalDraw(rnd));
    // Upgrade chance that makes the run's average monthly change g.
    const pUp = plan && plan.meanRaise > 0
      ? Math.max(0, Math.min(plan.pUp, (g + plan.pDown * plan.meanCut) / plan.meanRaise)) : 0;
    const live = rates.map(x => ({ alive: true, rate: x.rate, age: x.age }));
    let total = start;
    let crossed = null;
    const path = new Array(steps);
    for (let t = 1; t <= steps; t += 1) {
      for (const x of live) {
        if (!x.alive) continue;
        if (rnd() > survival(x.age + t - 1) ** hz) { x.alive = false; continue; }
        if (plan && plan.cuts.length) {
          const r = rnd();
          if (r < plan.pDown) x.rate *= 1 - pick1(plan.cuts);
          else if (r < plan.pDown + pUp && plan.raises.length) x.rate *= 1 + pick1(plan.raises);
        } else {
          x.rate *= 1 + g;
        }
        total += x.rate;
      }
      path[t - 1] = total;
      if (crossed === null && total >= cost) crossed = age + t;
    }
    runs.push(path);
    at.push(crossed);
  }
  const pick = (vals, q) => { const v = [...vals].sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.floor(q * v.length))]; };
  const low = [];
  const high = [];
  for (let t = 0; t < steps; t += 1) {
    const col = runs.map(p => p[t]);
    low.push(pick(col, PROJECTION_BAND[0]));
    high.push(pick(col, PROJECTION_BAND[1]));
  }
  const crossedShare = at.filter(v => v !== null).length / PROJECTION_RUNS;
  const crossings = at.filter(v => v !== null);
  return { low, high, at: { share: crossedShare,
    early: crossings.length ? pick(crossings, 0.1) : null, late: crossedShare >= 0.9 ? pick(crossings, 0.9) : null } };
}

export function eventContributionRows(serve) {
  if (!serve) return [];
  const open = new Set(serve.outliers);
  return serve.rows.map(r => (open.has(r.month)
    ? { ...r, contribution: r.revenue - r.platform - r.people - r.revenue * serve.medianRate, atUsualRate: true }
    : r));
}

// Whether an event can be read for return: a cost above zero and a month. A
// row costing nothing, or with no month, is listed but never ranked, since a
// share of nothing recovered, or an age with no start, means nothing.
// A cost still settling or not found yet is not a cost to divide by.
export const eventHasReturn = e => e.spend > 0 && Boolean(e.month) && !e.upcoming
  && !(e.cost && e.cost.costState);

// HubSpot users who have left, by id (Josh, 12 Oct 2026). The owners API
// returns no name for a deactivated user, so the pull sends the id.
// Won deals HubSpot links to a Stripe customer (stripe_url) that the push
// leaves unlinked, from a live HubSpot check on 13 Oct 2026: every won New
// Business or Reactivation deal whose customer is in the waterfall with no
// won deal source. Used only where the push has none, so the push wins once
// it carries them (brief item 12). Deal ids in the comments.
export const HUBSPOT_WON_DEAL_LINKS = {
  cus_U4oKf7Xr6tes0D: '2026 - RynoX', // 300722504381 Arctic Air Holdings, closed 2 Mar 2026
  cus_T6Ntuif7JjOOSq: '2025 - Home Service Freedom', // 28277071542 Pinnacle Roofing Group, closed 22 Sep 2025
  cus_T3mki1WtE4ythj: '2025 - Home Service Freedom', // 161660045023 Control Tech Heating & Air, closed 15 Sep 2025
  cus_TSCAjaDaS8UqYR: '2025 - Home Service Freedom', // 36767202695 Lascko Services, closed 19 Nov 2025
  cus_TFT5hQLCCKpm8W: '2025 - Home Service Freedom', // 144659628763 EMC Electric, closed 16 Oct 2025
  // Closed before HSF 2025 (3 Sep 2025), so already paying when it happened.
  cus_SgcjHcbzg1aF8m: '2025 - Home Service Freedom', // 40249097786 CNS Cousins Construction, 15 Jul 2025
  cus_SgbOgNOtOnmw91: '2025 - Home Service Freedom', // 40010018104 Be Secure Locksmith, 15 Jul 2025
  cus_SgeEhZsbqfnIwm: '2025 - Home Service Freedom', // 39250798356 Raptor Rooter & Plumbing, 15 Jul 2025
  cus_SekKic7jmkB77v: '2025 - Home Service Freedom', // 35037821616 Super Door Garage Door Service, 10 Jul 2025
  cus_SmyLfTTSd6HYKZ: '2025 - Home Service Freedom', // 28240912961 Pioneer Overhead Door, 1 Aug 2025
  cus_PaqLTTdOxV6a3V: '2025 - Home Service Freedom', // 17778428249 genesrefrigeraton.com, 15 Aug 2025
};

// The Stripe account HubSpot's company record names ("Stripe Account",
// stripe_id) for won event leads whose HubSpot and Stripe names differ too
// much to match, from a live check on 13 Oct 2026. Read before the name,
// until Event Leads carries the Stripe id itself (brief item 14). Keyed by
// HubSpot company id; the name is how the leads carry it.
export const HUBSPOT_COMPANY_STRIPE = {
  21111661645: ['Tuckers HVAC & Plumbing', 'cus_TEh9PXbEucqY9z'], // Stripe: Tuckers Air Conditioning & Heating
  313986676421: ['Doornbos Heating and Air Conditioning', 'cus_UARpCMWNsFMRcp'], // Doornboss HVAC
  160037704403: ['First Class Heating & Air', 'cus_TpjHemjkvo2Qs5'], // First Class Home Services
  33695089731: ['PlumbingPro Austin', 'cus_SWUL3OxBXodJXP'], // PlumbingPro
  23553523830: ['Outdoor Lighting Perspectives', 'cus_T2IWzPcIvzDANV'], // Outdoor Lights HTX
  25135657321: ['Lamar Heat & Air', 'cus_UA3UQKWe2MuUTs'], // never paid: not in the waterfall
};

// The rep an event form names, as the conversion writes it: a name in
// brackets at the end of the form, "<Name> Demo" or "<Name>'s ... Form".
// Checked on 13 Oct 2026 against leads with both: the form's rep is the
// recorded setter 246 times in 267. A personal meetings link is not: its
// owner gave the demo (26 of 26) and set it only 4 times in 26, so links
// name no setter.
const SETTER_ALIASES = {
  'blake': 'Blake Fenn', 'blake fenn': 'Blake Fenn', 'blake-fenn': 'Blake Fenn',
  'parker': 'Parker Joos', 'parker-joos': 'Parker Joos',
  'justin': 'Justin Judd', 'justin-judd': 'Justin Judd',
  'ky': 'Ky Decker', 'ky decker': 'Ky Decker', 'kyden': 'Ky Decker', 'kyden decker': 'Ky Decker',
  'stan': 'Stan Wesemann', 'stan wesemann': 'Stan Wesemann',
  'jared w': 'Jared Walker', 'jared walker': 'Jared Walker',
  'korth': 'Korth Rushdi', 'korth-rushdi': 'Korth Rushdi',
  'chelsea-allred': 'Chelsea Allred', 'colton-lingmann': 'Colton Lingmann',
  'danielle-cheesman': 'Danielle Cheesman', 'glenn-dickman': 'Glenn Dickman', 'jackson tolman': 'Jackson Tolman',
};
export function setterNamedIn(conversion) {
  const v = String(conversion || '').trim();
  if (!v || /round-robin/i.test(v)) return null;
  const tries = [
    (v.match(/\(([^)]+)\)\s*$/) || [])[1],
    (v.match(/ - ([A-Z][a-z]+) -?\s?Demo/) || [])[1],
    (v.match(/^Form: ([A-Z][a-z]+ [A-Z][a-z]+)'s /) || [])[1],
  ];
  for (const t of tries) {
    if (!t) continue;
    const k = t.toLowerCase().replace(/\s*-?\s*(demo|upsell)$/, '').trim();
    if (SETTER_ALIASES[k]) return SETTER_ALIASES[k];
  }
  return null;
}
export const setterOf = r => r.bookedBy || (r.setterFromForm && r.dealCreated ? r.setterFromForm : null);

// The Sub Lead Source on the won deal of event leads that have not paid in
// Stripe, so the waterfall cannot say which source won them; from a live
// HubSpot check on 13 Oct 2026, keyed by HubSpot company id. Bold City's
// deal names Leap Marketing, not Pantheon 2026, so its win is not the
// event's. Superseded by the push once Event Leads carries the deal's source.
export const HUBSPOT_WON_DEAL_BY_COMPANY = {
  25130047783: 'Leap Marketing', // Bold City Heating and Air, won 10 Sep 2026
  338260898506: '2026 - Home Service Hoorah', // Riverstone Plumbing, won 24 Sep 2026
  342195185354: '2026 - Home Service Hoorah', // Opus Plumbing and Heating, won 9 Oct 2026
  176851385051: '2026 - Garage Door Freedom Vertical Track', // Luxor Garage Door, won 19 Jun 2026
  25134868281: '2026 - Lennox Live - Anaheim', // Midway Heating Company, won 16 Apr 2026
  25135657321: '2025 - Lennox Live Roadshow', // Lamar Heat & Air, won 16 Mar 2026 (lead tagged Lennox Live New Orleans 2026)
  229550743239: '2025 - LB Roofing Process Conference', // Big Time Roofing and Gutters, won 31 Dec 2025
  229126584035: '2025 - LB Roofing Process Conference', // LGM Roofing, won 14 Jan 2026
  171537775330: '2025 - The Wealthy Plumber Hoorah', // Charlotte Plumbing, won 3 Dec 2025
};

// Won deals tagged to an event whose company has no Event Leads row (no
// contact carries the event's tag) and no Stripe payment in the data yet, so
// nothing else puts them on the event; from a live HubSpot check. Counted on
// the event's Closed deals as won and not billed, until Event Leads or Stripe
// carries them (brief item 2, Event Deals).
// When HubSpot says a lead's deal was won, for wins Stripe does not carry yet
// (Event Leads has no close date). Checked live 19 Oct 2026; the won dates in
// HUBSPOT_WON_DEAL_LINKS beside the same deals.
// Event deals HubSpot shows still open (new-business pipeline, not closed),
// checked live 10 Nov 2026: every open new-business deal whose contact (or the
// deal itself) carries an event tag, under the deal's name and, where it
// differs, the contact's company. All 31 deals listed on 9 Nov were still
// open. Event Leads marks every deal won yes or no, so "no" covers lost and
// still open; these read as still open, not lost, until the push carries each
// deal's stage (brief item 15).
export const HUBSPOT_OPEN_DEALS = {
  '2026 - Pantheon': ['Reid & Pederson', 'Trenchless Innovations', 'Trenches Innovations', '247 Plumbing Sewer & Water',
    '24/7 Services Inc', '24/7 Plumbing, Sewer and Water', 'Acadiana Garage Doors', 'Windsor America', 'Septic Blue',
    'Canopy Services', 'Mid-America Mister Sparky', 'Black Raven Trades', 'PJ Fitzpatrick', 'Oceanview Heating and Air',
    'Punchy', 'Punchy Marketing', 'RAW Marketing', 'Hickory', 'Builder Home Services',
    'Aquarius Home Services-Appleton MAL', 'Aquarius home services', 'Brick Township Heating and Air Conditioning',
    'Bayonet Plumbing', 'Heating and Air', "Rich's Heating & Air", 'AGSB', 'A&A GenPro LLC', 'Generator Partners',
    'Aqua Systems and Skyward Heating Air Plumbing', 'Aqua Systems', 'Nemmer Electric',
    'Bill Leary Air Conditioning & Heating', 'Bill Leary Heating and Cooling', 'Iceberg Home Services',
    'Colony Heating and Air Conditioning', "A & J's Removal Services", 'Kerr Sprinkler Systems Inc', 'HVAC Fractional',
    'Aaron & Trecker', 'Advanced Sanitation', 'State 48 Garage Doors',
    'Seaside Heating & Cooling'], // opened 10 Nov 2026, checked live that evening
  '2025 - Pantheon': ['Colony Heating and Air Conditioning', 'Bath Fitter', 'Hickory', 'networktradies.com.au'],
  '2026 - Qualified Remodeler Top 500': ['Improveit! Home Remodeling', 'Improveit', 'Beartooth Bathrooms',
    'FA Outdoor Spaces', 'Esler Companies', 'Renewal by Andersen / Esler Companies', 'Century City Baths',
    'BN Covered Exteriors', 'Kowalske Kitchen & Bath', 'Nu-Face', 'Nu-face home improvements',
    'Mainstream home improvement', 'Absolute Aluminum'],
  '2026 - Home Service Freedom': ['Vidal flooring, inc', 'Floorizon', 'Carey-Sodergren, Inc.', 'Sullivan Plumbing & Heating Inc.',
    'Allsafe Appliance', 'Jasper Plumbing Services', 'Septic Solutions', 'Profit in Your Pocket', 'Solid Structures',
    'HomeSpec Waterproofing and Foundation Repair', 'HomeSpec', 'Cold Factor Heating & Air', 'Cold Factor',
    'Noma Home Pros', 'G&C Plumbing and Heating LLC', 'Texas Quality Plumbing'],
  '2025 - Home Service Freedom': ['Smartron Electric', 'Easy Livin Solutions', 'Duct Cleaning Solution'],
  '2026 - CCN Elevate': ['Five Star Contractors', 'Coors Remodeling', 'Pinnacle Exteriors', 'Precision Roofing', 'Outback Deck'],
  '2026 - CertainPath Partner Jam': ['JDP Electric LLC', 'JDP Electric', 'Lloyd Home Service'],
  '2026 - Lennox Live - Anaheim': ['Applewood Heating & Air Conditioning', 'Klebs Mechanical', 'Bernard Heating & Cooling',
    'Hillside', 'Hilo Aire', "HARDON'S"],
  '2026 - Lennox Live - New Orleans': ['Homestead Home Services', "Gilley's Heating And Cooling"],
  '2026 - Certain Path Spring Expo': ['Action Overhead', 'Loughlin Electric Inc', 'Woodie Woods'],
  '2026 - RynoX': ['Staton Heating Cooling and Plumbing'],
  '2026 - Grosso University': ['Pure Way'],
  '2026 - Home Service Hoorah': ['Larry Stinson Plumbing', 'Paradise Outdoors', 'Zippity Split Plumbing'],
  '2026 - Nexstar Super Meeting': ['Capital Heating, Cooling, Plumbing & Electric', 'springbranchair.com',
    'Integrity Heating & Cooling', 'Done Right Today', 'Progressive Heating, Air and Plumbing'],
  '2026 - BDR - Spark Conference': ['Radlee Heating and Cooling'],
  '2026 - The Dirty Dozen': ['Bath Fitter'],
  '2026 - Nuve Home Contractor Trades Event': ['Vera Plumbing', 'Ascani Electric'],
  '2026 - Raising Goats': ['Home Heating & Cooling'],
};
// Stripe accounts that are one customer: one owner's separate businesses, each
// with its own won deal, counted as one win of grouped deals (Josh, 22 Oct 2026).
export const CUSTOMER_GROUPS = {
  'Tropical Coast (3 businesses)': ['cus_UIyDtR3eVDggno', 'cus_UIyBqX4O9syddm', 'cus_UIy9aaQmvYXwGj'],
};
const groupOfId = new Map(Object.entries(CUSTOMER_GROUPS).flatMap(([name, ids]) => ids.map(id => [id, name])));
// One key per customer for counting wins: its group, else its company name
// (so an account in each Stripe environment counts once), else its id.
export const customerKey = (id, name) => (groupOfId.has(id) ? `group:${groupOfId.get(id)}` : companyKey(name) || id);
export const customerGroupName = id => groupOfId.get(id) || null;
export const HUBSPOT_WON_DATES = {
  'Riverstone Plumbing LLC': '2026-09-24', // on a coupon in Stripe, so nothing billed yet (Josh, 21 Oct 2026)
  'Opus Plumbing and Heating': '2026-10-09', // billed in October, after the data's last month
};
export const HUBSPOT_EVENT_WINS = [
  { source: '2026 - Pantheon', company: 'Mac 5 Services', dealId: '354407388899', closed: '2026-10-15', amount: 2300 }, // checked 19 Oct 2026
  // Checked live 9 Nov 2026: won HSF 2026 deals with no lead row and no Stripe
  // payment in the data yet.
  { source: '2026 - Home Service Freedom', company: 'GATORWRAPS', dealId: '360608975587', closed: '2026-10-30', amount: 750 },
  { source: '2026 - Home Service Freedom', company: 'Legacy Painting', dealId: '364182682302', closed: '2026-11-09', amount: 1000 },
  // Checked live 10 Nov 2026 (contact tagged "2026 - HSF Freedom").
  { source: '2026 - Home Service Freedom', company: 'Empowered Electric', dealId: '361031392954', closed: '2026-11-06', amount: 1000 },
];

export const HUBSPOT_USER_NAMES = {
  629850185: 'Parker Joos', // a salesperson who has left; 115 event deals
  // Inactive HubSpot users, named by Josh on 13 Oct 2026.
  160676359: 'Danielle Cheesman',
  160784066: 'Jackson Tolman',
  160422039: 'James Goff',
  161026299: 'Nick Bright',
  162436241: 'Benjamin Clawson',
  162436285: 'Glenn Dickman',
  160248815: 'Tavi Carvajal',
  81136863: 'Jared Walker',
  654125224: 'Chelsea Allred',
  78970364: 'Jared Hunsaker',
  80228467: 'Mike Harper',
};

export const WINBACK_GAP = 3;
// A company's name as a key: the same business across the two Stripe
// environments, whatever suffix each carries.
export const companyKey = t => String(t || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
  .replace(/\b(llc|lp|inc|co|company|corp|ltd|the|dba|pty)\b/g, ' ').trim().replace(/\s+/g, ' ');

// Which tagged customers an event is credited with. 'all' is every one who
// first paid in or after its month. 'record' also needs their HubSpot record
// to exist by the end of the month after the event, so a contact created and
// tagged months later is left out. 'within3' and 'within6' need the first
// payment within that many months of the event, counting its month as one.
// 'won' leaves out a customer whose won deal names another source: the
// event's deal was lost and something else won them, so the event keeps the
// lead and not the revenue. A customer with no won deal linked stays in.
// 'direct' keeps only customers the pipeline grades direct: the event's own
// deal won them. An event with no date can have none.
// 'won6' is 'won' with a win window: the first Stripe payment no more than
// WIN_WINDOW_MONTHS after the event's month, and, for a customer resting on
// the tag alone, a tag written by the end of the month after the event and not
// on a day a list was loaded. A business tagged at an event
// and sold the next summer (Rhoden Roofing: Pantheon 2025, first paid June
// 2026) was not won by the event (Josh, 12 Oct 2026). Of customers the
// event's own deal won, 95% first paid within six months.
// 'deal' is last touch on the deal: an event is credited only with the
// customers whose won deal names it, whatever the contact or company was
// tagged, and with no window (Josh, 13 Oct 2026). A customer with no won deal
// naming an event is credited to none.
export const CREDIT_RULES = ['all', 'record', 'within3', 'within6', 'won', 'won6', 'direct', 'deal'];
export const WIN_WINDOW_MONTHS = 6;
// The rule every figure uses unless a reader picks another (12 Oct 2026):
// another source's won deal, or a first payment after the window, leaves a
// customer out.
export const DEFAULT_CREDIT_RULE = 'won6';

// 'last' reads lead_source, which since v156 is the pipeline's resolved
// source: the earliest attributable one at the company, a deal tag before a
// contact tag before a campaign, dated no earlier than the event it names.
// 'first' reads lead_source_first, the first value the HubSpot property ever
// held (v138). They can disagree. The key stays 'last' so saved links work.
export const TOUCHES = ['last', 'first'];

// What each event cost to attend, one CSV line per event with a cost: the fee
// (sponsorship, booth, registration) and travel, exactly as the Events table
// counts them, with where each came from. Swag and giveaways are not event
// costs here (Josh, 3 Nov 2026). Takes eventRoi's result; returns the lines.
export function eventSpendingCsv(roi) {
  const cell = v => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(2);
    const text = String(v);
    return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  const rows = roi.events.filter(x => x.cost).map(x => {
    const c = x.cost;
    const td = c.travelDecision;
    const ahead = Boolean(x.month && roi.lastMonth && x.month > roi.lastMonth);
    const state = c.costState || x.costState;
    const status = ahead ? 'upcoming'
      : td && td.estimate ? 'held, travel estimated'
      : state === 'settling' ? 'held, still settling'
      : c.travel === null || c.travel === undefined ? 'held, travel not known'
      : 'held';
    const travelBasis = c.travel === null || c.travel === undefined ? 'Not known yet.'
      : td && td.estimate ? (td.evidence.startsWith('Estimate') ? td.evidence : `Estimate: ${td.evidence}`)
      : td ? `Measured: ${td.evidence}`
      : 'Measured: card charges matched to the event, from the Event Costs tab.';
    // Undated events sort to the end of their month.
    const date = x.eventDate || (x.month ? `${x.month}-99` : '');
    return { date, line: [x.label, x.year || (x.month || '').slice(0, 4), x.eventDate, x.month, status,
      c.sponsor, c.travel, x.spend, c.feeFrom || 'Event Costs tab', c.sponsorBasis, travelBasis].map(cell).join(',') };
  }).sort((a, b) => a.date.localeCompare(b.date));
  return ['event,year,event_date,month,status,fee,travel,total,fee_source,fee_basis,travel_basis']
    .concat(rows.map(r => r.line));
}

export function eventRoi(data, { promptTagsOnly = false, creditRule = DEFAULT_CREDIT_RULE, touch = 'last' } = {}) {
  const costs = [...(data.eventCosts || []).filter(c => !EVENT_ROWS_MERGED.has(c.event)).map(c => ({ ...c, extra: false })),
    ...EVENT_EXTRA_COSTS.filter(x => !onTab(x, data.eventCosts || [])).map(x => ({ ...x, extra: true }))];
  const tagged = data.customers.filter(r => r.leadSource);
  if (!tagged.length && !costs.length) return null;

  // Cost per event: the tab, with disputed fees settled and package fees split.
  // A package is split by how many events the fee pays for, not by how many
  // have happened: the first of Grosso's six would otherwise carry the whole
  // $25,000.
  const packaged = new Map();
  for (const c of costs) {
    const pack = packageOf(c);
    if (pack) packaged.set(c.event, { pack, share: pack.fee / pack.covers });
  }
  const decisions = Object.fromEntries(EVENT_FEE_DECISIONS.map(d => [d.event, d]));
  const costRows = costs.map(c => {
    // The Event Costs tab is the fee. It was corrected to QuickBooks on 1
    // October; EVENT_FEES_QB now explains each fee rather than replacing it,
    // and says so where the two still differ, so a fee can only change in one
    // place. A shared fee is still split across the events it paid for.
    const qb = byEventName(EVENT_FEES_QB, c.event, c.month);
    const pk = packaged.get(c.event);
    // An event past the last month of data is still ahead or just held. It
    // never takes a guessed fee (a weak or estimate decision), and never
    // estimated travel unless the estimate names confirmed attendees (Josh,
    // 20 Oct 2026). Checked again by the audit's no-guess-ahead.
    const ahead = Boolean(c.month && data.lastMonth && c.month > data.lastMonth);
    const decisionAny = byEventName(decisions, c.event, c.month);
    const decision = ahead && decisionAny && (decisionAny.estimate || decisionAny.confidence === 'weak') ? null : decisionAny;
    const decided = Boolean(decision && decision.now !== decision.was
      && Math.abs((c.sponsor || 0) - decision.was) < 1);
    const sponsor = pk ? pk.share : decided ? decision.now : c.sponsor;
    const qbDiffers = qb && c.sponsor !== null && Math.abs(qb.sponsor - c.sponsor) >= 1;
    const sponsorBasis = pk ? `${pk.pack.label}: ${pk.pack.basis}${c.extra && c.costSource === 'modelled' && c.note
        ? ` ${c.note}` : ''}`
      : qb ? `QuickBooks: ${qb.basis}${qbDiffers
          ? ` QuickBooks shows $${qb.sponsor.toLocaleString()}; the Event Costs tab carries $${c.sponsor.toLocaleString()}, which is used.`
          : ''}`
      : c.extra ? `Added here until the Event Costs tab carries it. ${c.note || ''}`
      : `Event Costs tab, ${c.costSource || 'source not stated'}.`;
    const basis = decided
      ? `Settled at $${decision.now.toLocaleString()} (${decision.was === null ? 'the tab had none' : `the tab had $${decision.was.toLocaleString()}`}): ${decision.evidence}`
      : sponsorBasis;
    // Travel settled here while the tab still carries the old figure.
    const tdAny = byEventName(EVENT_TRAVEL_DECISIONS, c.event, c.month);
    const td = ahead && tdAny && tdAny.estimate && !(tdAny.attendees && tdAny.attendees.length) ? null : tdAny;
    const travelDecided = Boolean(td && (td.was === null ? c.travel === null || c.travel === undefined
      : c.travel !== null && Math.abs(c.travel - td.was) < 1));
    const travel = travelDecided ? td.now : c.travel;
    const known = sponsor !== null || travel !== null;
    return {
      ...c,
      // A fee the tab marks absent is no longer missing once a decision
      // settles it (CertainPath Partner Jam 2026: covered, $0; 3 Nov 2026).
      // An event held in the last month of data is still settling whatever
      // the tab says: charges and refunds keep arriving for weeks (the
      // pipeline's own rule is 45 days). HSF 2026, 26 to 28 Oct, had a blank
      // cost_source and was ranked beside the settling October events (5 Nov 2026).
      costState: decided && c.costState === 'absent'
        ? (/settling/i.test(String(c.costSource || '')) ? 'settling' : null)
        : !c.costState && c.month && data.lastMonth && c.month === data.lastMonth ? 'settling'
        : c.costState,
      tabTravel: c.travel,
      travel,
      travelDecision: travelDecided ? td : null,
      tabSponsor: c.sponsor,
      sponsor,
      sponsorBasis: basis,
      decided,
      decision: decision || null,
      // Where the fee used comes from, for the label beside it: a decision
      // below, a shared package, or the tab agreeing with QuickBooks.
      feeFrom: decided ? 'settled' : pk ? 'shared fee' : qb && !qbDiffers ? 'QuickBooks'
        : c.extra ? 'added here' : null,
      packageKey: pk ? pk.pack.key : null,
      cost: known ? (sponsor || 0) + (travel || 0) : null,
      year: eventYear(c.event, c.month),
      words: eventWords(c.event),
      tag: c.tag,
    };
  });

  // Customers by lead source. A customer keeps one source, the first the
  // pipeline found, so the latest row is as good as any.
  const sourceOf = new Map();
  const mediumOf = new Map();
  const leadDateOf = new Map();
  // Days a list was loaded into a source: twenty or more contacts arriving
  // as a list on one day. A tag written that day came from the file.
  const listDays = new Map();
  for (const r of data.eventLeadRows || []) {
    if (r.arrivedAs !== 'list' || !r.created) continue;
    const k = `${r.source}|${r.created.slice(0, 10)}`;
    listDays.set(k, (listDays.get(k) || 0) + 1);
  }
  const listDayOf = (source, day) => (listDays.get(`${source}|${String(day).slice(0, 10)}`) || 0) >= 20;
  const leadSetOf = new Map();
  const bulkOf = new Map();
  // A first-touch value is given the medium the pipeline gives that same
  // value as a current tag; one never seen as a current tag is an event if
  // it carries a year, as the pipeline's own rule has it.
  const rawMediumOf = new Map();
  for (const r of data.customers) if (r.leadSource && r.leadMediumRaw) rawMediumOf.set(r.leadSource, r.leadMediumRaw);
  // The medium of a source value, read the way the first-touch medium is:
  // the pipeline's medium for that value, else an event only if it carries a
  // year. A won deal naming Facebook or a partner is not an event (10 Nov
  // 2026: the deal rule read every won deal source as one).
  const valueMedium = v => leadMediumOf(v, rawMediumOf.get(v) || (/^20\d\d\s*-/.test(v) ? 'event' : null));
  const wonDealOf = new Map();
  for (const r of data.customers) if (r.wonDealSource) wonDealOf.set(r.id, r.wonDealSource);
  // The pipeline grades a customer against their current tag, so the grade
  // applies only where the event read is that tag.
  const creditOf = new Map();
  const lagOf = new Map();
  const tagOf = new Map();
  for (const r of data.customers) {
    if (r.leadSource) tagOf.set(r.id, r.leadSource);
    if (r.eventCredit) creditOf.set(r.id, r.eventCredit);
    if (r.eventLag !== null && r.eventLag !== undefined) lagOf.set(r.id, r.eventLag);
  }
  const datedSources = new Map((data.leadCounts || []).filter(x => x.eventDate).map(x => [x.source, x.eventDate]));
  const firstTouch = touch === 'first';
  for (const r of data.customers) {
    const src = firstTouch ? r.leadSourceFirst || r.leadSource : r.leadSource;
    if (src) {
      sourceOf.set(r.id, src);
      mediumOf.set(r.id, firstTouch && src !== r.leadSource
        ? leadMediumOf(src, rawMediumOf.get(src) || (/^20\d\d\s*-/.test(src) ? 'event' : null))
        : r.leadMedium);
    }
    if (r.leadDate) leadDateOf.set(r.id, r.leadDate);
    const setAt = firstTouch ? r.leadSourceFirstAt : r.leadSetAt;
    if (setAt) leadSetOf.set(r.id, setAt);
    if (r.leadBulk) bulkOf.set(r.id, r.leadBulk);
  }
  // A customer whose earliest-relationship event cannot credit them (they
  // first paid outside its window) but whose won deal names another event,
  // inside that event's window, is that event's: its own deal won them
  // (12 Oct 2026). Bacon Plumbing met CHIIRP at Nexstar 2025, was won by a
  // Lennox Live New Orleans 2026 deal in April 2026, and was credited to no
  // event. Both events need a date; only an event moves the credit, so a
  // partner or webinar that came first keeps it.
  {
    const firstPaidOf = firstPaymentMonths(data);
    const monthOfSource = src => (datedSources.get(src) || '').slice(0, 7) || null;
    for (const [id, won] of wonDealOf) {
      const tag = sourceOf.get(id);
      const w = mergeSource(won);
      if (!tag || w === tag || mediumOf.get(id) !== 'event' || valueMedium(w) !== 'event') continue;
      const mt = monthOfSource(tag);
      const mw = monthOfSource(w);
      const fp = firstPaidOf.get(id);
      if (!mt || !mw || !fp) continue;
      const tagCan = fp >= mt && monthDiff(mt, fp) <= WIN_WINDOW_MONTHS;
      const wonCan = fp >= mw && monthDiff(mw, fp) <= WIN_WINDOW_MONTHS;
      // The won deal's event takes the customer whenever it can credit them:
      // the default rule leaves a customer out of a tag event another
      // source's deal won, so staying would credit them nowhere (Lascko:
      // tagged Nexstar 2025, won by an HSF 2025 deal; 13 Oct 2026).
      if (!wonCan || (tagCan && creditRule === 'all')) continue;
      sourceOf.set(id, w);
      tagOf.set(id, w);
      creditOf.set(id, 'direct');
    }
  }
  // Last touch on the deal: every customer whose won deal names an event is
  // read as that event's, tagged or not.
  if (creditRule === 'deal') {
    for (const [id, won] of wonDealOf) {
      const w = mergeSource(won);
      if (valueMedium(w) !== 'event') continue;
      sourceOf.set(id, w);
      mediumOf.set(id, 'event');
      tagOf.set(id, w);
      creditOf.set(id, 'direct');
    }
  }
  // How a tag was made, for the customers an event is credited with.
  //
  // lead_date is when the HubSpot record carrying the source was created. A
  // record created within a month either side of the event is a lead the
  // event plausibly produced; one created earlier is a contact who already
  // existed when the event happened, which may be a real re-engagement at the
  // event or a tag applied from memory. lead_set_at, when it is filled, says
  // when the tag itself was written, and is read against the event: written
  // by the end of the month after the event is tagged at the time, later is
  // tagged afterwards, and no date is unknown. The pipeline found a batch of
  // tagging in September 2025 that covered HSF and Pantheon, so both counts
  // are shown beside every event rather than folded into it.
  const tagEvidence = (ids, eventMonth) => {
    const out = { atEvent: 0, before: 0, after: 0, noDate: 0, setPrompt: 0, setLater: 0, setUnknown: 0,
      inBulk: 0, bulk: null };
    const bursts = new Map();
    for (const id of ids) {
      const created = leadDateOf.get(id);
      for (const b of bulkOf.get(id) || []) {
        bursts.set(b.date, b);
      }
      if ((bulkOf.get(id) || []).some(b => b.date === created)) out.inBulk += 1;
      if (!created || !eventMonth) out.noDate += 1;
      else {
        const m = created.slice(0, 7);
        if (m < monthAdd(eventMonth, -1)) out.before += 1;
        else if (m > monthAdd(eventMonth, 1)) out.after += 1;
        else out.atEvent += 1;
      }
      const set = leadSetOf.get(id);
      if (!set || !eventMonth) out.setUnknown += 1;
      else if (set.slice(0, 7) <= monthAdd(eventMonth, 1)) out.setPrompt += 1;
      else out.setLater += 1;
    }
    out.bulk = bursts.size ? [...bursts.values()].sort((a, b) => a.date.localeCompare(b.date)) : null;
    return out;
  };
  const serve = accountServeCost(data, { lapsedCarry: true });
  const contributionBy = new Map();
  for (const r of eventContributionRows(serve)) {
    contributionBy.set(r.id, (contributionBy.get(r.id) || 0) + r.contribution);
  }
  const lastMonth = data.lastMonth;
  const never = neverPaidIds(data);

  const bySource = new Map();
  for (const r of data.customers) {
    const src = sourceOf.get(r.id);
    if (!src) continue;
    if (!bySource.has(src)) {
      bySource.set(src, { source: src, medium: mediumOf.get(r.id) || null, ids: new Set(),
        rows: [] });
    }
    const b = bySource.get(src);
    b.ids.add(r.id);
    b.rows.push(r);
  }

  // A tag says where HubSpot thinks a customer came from, not when. A
  // customer already paying before the event cannot have been brought by it:
  // 85 of the 128 tagged "2025 - Home Service Freedom" were paying before the
  // September 2025 event, 17 since before this window opens. So an event is
  // credited only with customers whose first revenue falls in or after its
  // month. The rest are counted and shown, and kept out of the return.
  //
  // One exception: a win-back. A customer who had paid before but paid
  // nothing in the WINBACK_GAP months before the event, and paid again in or
  // after its month, was a former customer the event brought back. They are
  // credited, and only what they paid from the event's month on counts.
  const firstRevenueOf = firstPaymentMonths(data);
  const payingMonths = new Map();
  for (const r of data.customers) {
    const rev = (r.eopMrr || 0) + (r.usage || 0) + (r.oneTime || 0) + (r.passThrough || 0);
    if (!(rev > 0) && !((r.netCash || 0) > 0)) continue;
    if (!payingMonths.has(r.id)) payingMonths.set(r.id, new Set());
    payingMonths.get(r.id).add(r.month);
  }
  const contributionByMonth = new Map();
  for (const r of eventContributionRows(serve)) {
    if (!contributionByMonth.has(r.id)) contributionByMonth.set(r.id, []);
    contributionByMonth.get(r.id).push(r);
  }
  const isWinback = (id, fromMonth) => {
    const months = payingMonths.get(id);
    if (!months || !fromMonth) return false;
    for (let k = 1; k <= WINBACK_GAP; k += 1) if (months.has(monthAdd(fromMonth, -k))) return false;
    return [...months].some(m => m >= fromMonth);
  };
  const summarise = (allIds, allRows, fromMonth, notYet = false) => {
    const earlier = [...allIds].filter(id => fromMonth
      && firstRevenueOf.has(id) && firstRevenueOf.get(id) < fromMonth);
    const winbacks = new Set(notYet ? [] : earlier.filter(id => isWinback(id, fromMonth)));
    const prior = new Set(earlier.filter(id => !winbacks.has(id)));
    const ids = new Set([...allIds].filter(id => !prior.has(id)));
    const rows = allRows.filter(r => ids.has(r.id) && (!winbacks.has(r.id) || r.month >= fromMonth));
    const priorMrrNow = allRows.filter(r => prior.has(r.id) && r.month === lastMonth && r.active)
      .reduce((s, r) => s + (r.eopMrr || 0), 0);
    const firstRevenue = new Map();
    let collected = 0;
    let revenue = 0;
    let mrrNow = 0;
    let pausedNow = 0;
    let pausedMrr = 0;
    const liveNow = new Set();
    const cashByMonth = new Map();
    for (const r of rows) {
      collected += r.netCash || 0;
      const rev = (r.eopMrr || 0) + (r.usage || 0) + (r.oneTime || 0) + (r.passThrough || 0);
      revenue += rev;
      if (firstRevenueOf.has(r.id)) {
        firstRevenue.set(r.id, winbacks.has(r.id) ? fromMonth : firstRevenueOf.get(r.id));
      }
      // Present in the base, and not canceled in Stripe: a customer at $0 on
      // an active subscription may be on a coupon for a while (Josh, 22 Oct
      // 2026), but a canceled one is not still paying.
      if (r.month === lastMonth && r.active && r.subscriptionStatus !== 'canceled') {
        liveNow.add(r.id);
        mrrNow += r.eopMrr || 0;
        if (r.freeMonth) { pausedNow += 1; pausedMrr += r.discount || 0; }
      }
    }
    let contribution = 0;
    let measured = false;
    const contributionOf = new Map();
    for (const id of ids) {
      let own = null;
      if (winbacks.has(id)) {
        for (const r of contributionByMonth.get(id) || []) {
          if (r.month >= fromMonth) { own = (own || 0) + r.contribution; measured = true; }
        }
      } else if (contributionBy.has(id)) { own = contributionBy.get(id); measured = true; }
      if (own !== null) { contribution += own; contributionOf.set(id, own); }
    }
    // One line per credited customer, for the event's own page.
    const customerRows = [...ids].map(id => {
      const own = rows.filter(r => r.id === id);
      const now = own.find(r => r.month === lastMonth);
      return {
        id, name: (own.find(r => r.name) || allRows.find(r => r.id === id && r.name) || {}).name || id,
        firstPaid: firstRevenue.get(id) || null,
        winback: winbacks.has(id),
        live: Boolean(now && now.active && now.subscriptionStatus !== 'canceled'),
        mrrNow: now && now.active && now.subscriptionStatus !== 'canceled' ? now.eopMrr || 0 : 0,
        collected: own.reduce((t, r) => t + (r.netCash || 0), 0),
        contribution: contributionOf.has(id) ? contributionOf.get(id) : null,
        leadDate: leadDateOf.get(id) || null,
        leadSetAt: leadSetOf.get(id) || null,
        signedMrr: (allRows.find(r => r.id === id && r.signedMrr !== null) || {}).signedMrr ?? null,
        // Cash by month, for the payment grid on the event's page.
        months: own.map(r => ({ month: r.month, cash: r.netCash || 0, mrr: r.eopMrr || 0 })).sort((a, b) => a.month.localeCompare(b.month)),
      };
    }).sort((a, b) => (b.contribution || 0) - (a.contribution || 0));
    return {
      broughtIds: [...ids],
      customerRows,
      winbacks: winbacks.size,
      tagged: allIds.size,
      alreadyPaying: prior.size,
      alreadyPayingMrrNow: priorMrrNow,
      customers: ids.size,
      // One company with an account in each Stripe environment counts once
      // (Sierra Pacific, Lennox Live Anaheim 2026); its revenue is all
      // counted, as Stripe collected it.
      paid: new Set([...ids].filter(id => firstRevenue.has(id))
        .map(id => customerKey(id, (allRows.find(r => r.id === id && r.name) || {}).name))).size,
      neverPaid: [...ids].filter(id => never.has(id)).length,
      liveNow: liveNow.size,
      mrrNow,
      // Live customers on a free month now, and the price the coupon is holding back.
      pausedNow,
      pausedMrr,
      collected,
      revenue,
      // Nobody counted means nothing returned, which is zero rather than
      // unknown; an event that has not happened has returned nothing yet,
      // which is blank.
      contribution: notYet ? null : measured || !ids.size ? contribution : null,
      firstRevenueMonths: [...firstRevenue.values()].sort(),
    };
  };

  // Match each event-medium source to a cost row: alias first, then by name
  // and year, then by name alone when only one row carries that name.
  const used = new Set();
  const events = [];
  const droppedLate = new Set();
  const droppedRule = new Set();
  for (const b of bySource.values()) {
    if (b.medium !== 'event') continue;
    const aliased = EVENT_ALIASES[b.source];
    const year = (b.source.match(/^(20\d\d)\s*-/) || [])[1] || null;
    const words = eventWords(b.source.replace(/^20\d\d\s*-\s*/, ''));
    let cost = costRows.find(c => c.tag && c.tag === b.source) || null;
    if (!cost && aliased) cost = costRows.find(c => c.event === aliased) || null;
    if (!cost) cost = costRows.find(c => c.words === words && c.year === year) || null;
    if (!cost) {
      const byName = costRows.filter(c => c.words === words);
      if (byName.length === 1 && !year) cost = byName[0];
    }
    if (cost) used.add(cost.event);
    // Upcoming only while the event is still after the data. A listed month
    // that the data has reached is an event without a cost row, and a year
    // after the data's year is upcoming without being listed.
    const listed = EVENT_UPCOMING[b.source] || null;
    // A cost row dated after the data, or one the pipeline marks 'not yet',
    // is an event that has not happened in the months the site reads:
    // costed, but upcoming.
    const upcoming = cost ? (cost.month && (cost.month > lastMonth || cost.costState === 'not yet') ? cost.month : null)
      : listed ? (listed > lastMonth ? listed : null)
      : year && year > lastMonth.slice(0, 4) ? `${year}-01` : null;
    const fromMonth = cost ? cost.month || (cost.year ? `${cost.year}-01` : null)
      : upcoming || listed || (year ? `${year}-01` : null);
    // The won deal names this event if it carries the same value, or one
    // that reads as the same cost row.
    const sameEvent = won => won === b.source || (cost && ((cost.tag && mergeSource(won) === cost.tag)
      || EVENT_ALIASES[won] === cost.event
      || (eventWords(won.replace(/^20\d\d\s*-\s*/, '')) === cost.words
        && ((won.match(/^(20\d\d)\s*-/) || [])[1] || cost.year) === cost.year)));
    // With the switch on, a customer whose tag was written after the end of
    // the month following the event is left out, as if untagged: a later
    // memory rather than a record made at the time. No write date is kept.
    let ids = b.ids;
    let rowsIn = b.rows;
    if (promptTagsOnly && fromMonth) {
      const late = [...b.ids].filter(id => leadSetOf.has(id)
        && leadSetOf.get(id).slice(0, 7) > monthAdd(fromMonth, 1));
      late.forEach(id => droppedLate.add(id));
      ids = new Set([...b.ids].filter(id => !late.includes(id)));
      rowsIn = b.rows.filter(r => ids.has(r.id));
    }
    if (creditRule !== 'all' && fromMonth && !upcoming) {
      const keep = id => {
        if (creditRule === 'won') return !wonDealOf.has(id) || sameEvent(wonDealOf.get(id));
        if (creditRule === 'won6') {
          if (wonDealOf.has(id) && !sameEvent(wonDealOf.get(id))) return false;
          const fp = firstRevenueOf.get(id);
          if (!fp || fp < fromMonth) return true; // never paid, already paying or a win-back: decided below
          if (monthDiff(fromMonth, fp) > WIN_WINDOW_MONTHS) return false;
          // A customer whose only evidence is the tag needs the tag written
          // at the time, and not by a list import: Schar Heating and Plumb
          // Line (Pantheon 2025) were tagged on 11 Nov 2025, the day the
          // attendee list was loaded, with no deal naming the event (Josh,
          // 12 Oct 2026). A won deal naming the event stays credited however
          // late it was written: a person named the event on the winning deal.
          if (creditOf.get(id) !== 'direct' && !(wonDealOf.has(id) && sameEvent(wonDealOf.get(id)))) {
            const set = leadSetOf.get(id);
            if (set && (set.slice(0, 7) > monthAdd(fromMonth, 1) || listDayOf(b.source, set))) return false;
          }
          return true;
        }
        if (creditRule === 'deal') {
          const fp = firstRevenueOf.get(id);
          if (fp && fp < fromMonth && !isWinback(id, fromMonth)) return true; // already paying: decided below
          return wonDealOf.has(id) && sameEvent(mergeSource(wonDealOf.get(id)));
        }
        if (creditRule === 'direct') {
          // Already paying and never paid are decided below, as for every rule.
          const fp = firstRevenueOf.get(id);
          if (!fp || (fp < fromMonth && !isWinback(id, fromMonth))) return true;
          return tagOf.get(id) === b.source && creditOf.get(id) === 'direct';
        }
        const fp = firstRevenueOf.get(id);
        if (!fp || fp < fromMonth) return true; // never paid, already paying or a win-back: decided below
        if (creditRule === 'record') {
          const made = leadDateOf.get(id);
          return !made || made.slice(0, 7) <= monthAdd(fromMonth, 1);
        }
        const within = creditRule === 'within3' ? 3 : 6;
        return monthDiff(fromMonth, fp) < within;
      };
      const out = [...ids].filter(id => !keep(id));
      out.forEach(id => droppedRule.add(id));
      ids = new Set([...ids].filter(keep));
      rowsIn = rowsIn.filter(r => ids.has(r.id));
    }
    const summary = summarise(ids, rowsIn, fromMonth, Boolean(upcoming));
    // A credited customer whose won deal names another source, and the
    // pipeline's grade of the tag with the months to first payment.
    for (const x of summary.customerRows) {
      const won = wonDealOf.get(x.id);
      x.wonElsewhere = won && !sameEvent(won) ? won : null;
      const graded = tagOf.get(x.id) === b.source;
      x.credit = graded ? creditOf.get(x.id) || null : null;
      x.lag = graded && lagOf.has(x.id) ? lagOf.get(x.id) : null;
    }
    // Split over the credited customers who have paid, the count the tab shows.
    const paying = summary.customerRows.filter(x => x.firstPaid);
    const lags = paying.map(x => x.lag).filter(v => v !== null).sort((a, z) => a - z);
    const mid = lags.length >> 1;
    summary.evidence = {
      direct: paying.filter(x => x.credit === 'direct').length,
      indirect: paying.filter(x => x.credit === 'indirect').length,
      tagOnly: paying.filter(x => x.credit === 'tag only').length,
      ungraded: paying.filter(x => !x.credit).length,
      lag: lags.length ? { n: lags.length, min: lags[0], max: lags[lags.length - 1],
        median: lags.length % 2 ? lags[mid] : (lags[mid - 1] + lags[mid]) / 2 } : null,
    };
    summary.eventDate = datedSources.get(b.source) || null;
    // Dated where Lead Counts carries a date, or where the pipeline measured a
    // lag for any customer, which it can only do against a date.
    summary.evidence.dated = Boolean(summary.eventDate) || summary.customerRows.some(x => x.lag !== null);
    if (upcoming) { summary.collected = null; summary.revenue = null; summary.mrrNow = null; }
    events.push({ source: b.source, year, cost, upcoming, listedMonth: listed, ...summary,
      // The same customers the credited count is made of: brought, and paying.
      tags: tagEvidence(summary.broughtIds.filter(id => firstRevenueOf.has(id)),
        cost ? cost.month : upcoming || listed) });
  }
  // Events that cost money and brought no tagged customer still belong on the
  // list: an event with a fee and nobody tagged is a result, and the most
  // expensive kind.
  for (const c of costRows) {
    if (used.has(c.event)) continue;
    events.push({ source: null, year: c.year, cost: c, broughtIds: [], customerRows: [], tags: null, tagged: 0, alreadyPaying: 0,
      evidence: { direct: 0, indirect: 0, tagOnly: 0, ungraded: 0, lag: null }, eventDate: null,
      alreadyPayingMrrNow: 0, customers: 0, paid: 0, neverPaid: 0,
      winbacks: 0, liveNow: 0, mrrNow: 0, collected: 0, revenue: 0, contribution: 0,
      firstRevenueMonths: [] });
  }

  for (const e of events) {
    const cost = e.cost ? e.cost.cost : null;
    if (e.cost && !e.upcoming && e.cost.month && e.cost.month > lastMonth) {
      // A costed event after the data with nobody tagged to it yet.
      e.upcoming = e.cost.month;
      e.contribution = null; e.collected = null; e.mrrNow = null;
    }
    e.label = e.cost ? e.cost.event : e.source;
    e.costState = e.cost ? e.cost.costState || null : null;
    // 'lead gen', 'strategic', null (no label yet) or undefined (the push
    // carries no purpose column).
    e.purpose = e.cost ? e.cost.purpose : undefined;
    e.month = e.cost ? e.cost.month : e.upcoming || null;
    e.spend = cost;
    e.cashMultiple = cost && e.collected !== null ? e.collected / cost : null;
    e.net = cost !== null && e.contribution !== null ? e.contribution - cost : null;
    e.costPerCustomer = cost !== null && e.paid ? cost / e.paid : null;
    e.matched = Boolean(e.cost && e.source);
    const meta = e.cost ? byEventName(EVENT_META, e.cost.event, e.cost.month) : null;
    e.type = meta ? meta.type : e.cost ? EVENT_UNCLASSIFIED : null;
    e.organiser = meta ? meta.organiser || EVENT_UNCLASSIFIED : e.cost ? EVENT_UNCLASSIFIED : null;
    e.plan2027 = meta ? meta.plan2027 : null;
    e.presence = meta && meta.presence ? meta.presence : null;
    e.conflict = meta && meta.conflict ? meta.conflict : null;
    if (!e.eventDate && meta && meta.eventDate) e.eventDate = meta.eventDate;
    e.report2025 = e.cost ? byEventName(EVENT_REPORT_NOV2025, e.cost.event, e.cost.month) : null;
  }
  events.sort((a, b) => String(a.month || a.year || '').localeCompare(String(b.month || b.year || ''))
    || String(a.label).localeCompare(String(b.label)));
  // The 2027 plan is about a series, so an edition with a later one (Pantheon
  // 2025 beside Pantheon 2026) does not show it; the latest edition does. The
  // Wealthy Plumber's Hoorah ran as "Wealthy Plumber Hoorah" in 2025 and
  // "Home Service Hoorah" in 2026 (Josh, 12 Oct 2026).
  const seriesOf = e => (EVENT_SERIES[eventWords(e.label)] || eventWords(e.label));
  for (const e of events) {
    const later = e.month && events.find(x => x !== e && x.month && x.month > e.month && seriesOf(x) === seriesOf(e));
    e.laterEdition = later ? later.label : null;
  }

  // The package view: one row per shared fee, its events summed.
  const packages = EVENT_PACKAGES.map(pack => {
    const members = events.filter(e => e.cost && e.cost.packageKey === pack.key);
    const sum = k => members.reduce((s, e) => s + (e[k] || 0), 0);
    const travel = members.reduce((s, e) => s + (e.cost.travel || 0), 0);
    const fees = members.reduce((s, e) => s + (e.cost.sponsor || 0), 0);
    const spend = members.length ? fees + travel : null;
    const any = members.length > 0;
    return { ...pack, members, feeSoFar: fees,
      customers: any ? sum('customers') : null, paid: any ? sum('paid') : null,
      collected: any ? sum('collected') : null, contribution: any ? sum('contribution') : null,
      mrrNow: any ? sum('mrrNow') : null, spend,
      cashMultiple: spend ? sum('collected') / spend : null,
      net: spend !== null && members.length ? sum('contribution') - spend : null };
  });

  // Coverage, which the brief says must travel with every figure.
  const liveIds = new Set(data.customers.filter(r => r.month === lastMonth && r.active).map(r => r.id));
  const taggedLive = [...liveIds].filter(id => sourceOf.has(id));
  const mediums = new Map();
  for (const [id, medium] of mediumOf) {
    const key = medium || 'unstated';
    if (!mediums.has(key)) mediums.set(key, { medium: key, customers: 0, live: 0 });
    const m = mediums.get(key);
    m.customers += 1;
    if (liveIds.has(id)) m.live += 1;
  }
  const unmatchedSources = events.filter(e => e.source && !e.cost && !e.upcoming).map(e => e.source);
  const undatedCosts = costRows.filter(c => !c.month).map(c => c.event);
  // A decision whose event is on no cost row: renamed beyond recognition, or
  // removed. Shown, so a settled fee cannot lapse without anyone seeing it.
  const decisionsMissing = EVENT_FEE_DECISIONS.filter(d => !costRows.some(c => c.decision === d))
    .map(d => d.event);
  const upcomingSources = events.filter(e => e.upcoming && e.source).map(e => ({ source: e.source,
    month: e.upcoming, tagged: e.tagged }));
  const costed = events.filter(e => e.spend !== null);

  const setGaps = [...sourceOf.keys()]
    .filter(id => leadSetOf.has(id) && leadDateOf.has(id))
    .map(id => ({ id, set: leadSetOf.get(id), gapDays: (Date.parse(leadSetOf.get(id)) - Date.parse(leadDateOf.get(id))) / 864e5 }));
  return {
    lastMonth,
    events,
    packages,
    tagDates: { tagged: sourceOf.size, withDate: [...sourceOf.keys()].filter(id => leadDateOf.has(id)).length,
      withSetAt: setGaps.length, setGaps },
    mediums: [...mediums.values()].sort((a, b) => b.customers - a.customers),
    coverage: { live: liveIds.size, taggedLive: taggedLive.length,
      share: liveIds.size ? taggedLive.length / liveIds.size : null,
      taggedEver: sourceOf.size },
    unmatchedSources,
    upcomingSources,
    undatedCosts,
    decisionsMissing,
    promptTagsOnly,
    droppedLate: droppedLate.size,
    creditRule,
    droppedRule: droppedRule.size,
    touch,
    totals: {
      spend: costed.reduce((s, e) => s + e.spend, 0),
      collected: costed.reduce((s, e) => s + e.collected, 0),
      contribution: costed.reduce((s, e) => s + (e.contribution || 0), 0),
      customers: costed.reduce((s, e) => s + e.paid, 0),
      winbacks: costed.reduce((s, e) => s + (e.winbacks || 0), 0),
      alreadyPaying: events.filter(e => !e.upcoming).reduce((s, e) => s + (e.alreadyPaying || 0), 0),
    },
  };
}


// The reports on the Events tab beyond the main table, all built on eventRoi.
//
// Age-matched recovery. Contribution from the customers an event brought,
// summed over the first 3, 6 and 12 months from the event's month and set
// against its cost. An event that has not yet had that long is blank, not
// low, so a six-month-old event is never ranked against a year-old one.
//
// Organisers. Events grouped by who runs them, because the renewal decision
// is made per organiser and year, not per stop.
//
// Channels. Every lead medium against untagged customers, on what a customer
// pays and how long they stay, with what the channel cost where QuickBooks
// shows it (CHANNEL_SPEND).
//
// Payback. When the contribution from an event's customers covered its cost,
// or the month it is projected to, or not within three years.
//
// Tagging coverage. The share of each month's new customers carrying any lead
// source, because every figure on the tab is a floor by that much.
export const EVENT_AGES = [3, 6, 12];

// What each way in cost, over the months QuickBooks is split by vendor (Sep
// 2025 to Nov 2026). Advertising is 6100-05 by vendor: Facebook and Meta
// $83,736, four fifths of it from May 2026 on; ClickFunnels $3,614 for
// landing pages; Google Ads $34, leaving out a $1,135 credit in Nov 2026. Webinars carry no cost: the partnerships team
// says they usually have none, and QuickBooks has none tied to one (CSTG, which
// runs "Can't Stop The Growth", was paid $6,250 in Sep 2025 for a quarterly
// podcast sponsorship, not the webinar). The Tommy Mello podcast has no cost in
// QuickBooks. Partner channels are paid in revenue share, which is a cost of
// keeping customers on this page rather than of winning them, so it is not here.
export const CHANNEL_SPEND = {
  from: '2025-09', to: '2026-11',
  digital: { total: 87384, bySource: { Facebook: 83736, Google: 34 },
    basis: 'Facebook and Meta $83,736, ClickFunnels $3,614, Google Ads $34 (6100-05).' },
  webinar: { total: 0, basis: 'None: usually free, and none in QuickBooks.' },
  podcast: { total: 0, basis: 'None in QuickBooks for the Tommy Mello podcast.' },
};

export function eventReports(data, options = {}) {
  const roi = eventRoi(data, options);
  if (!roi) return null;
  const freeMonthKeys = new Set(data.customers.filter(r => r.freeMonth).map(r => `${r.id}|${r.month}`));
  const lastMonth = roi.lastMonth;
  const serve = accountServeCost(data, { lapsedCarry: true });
  const byIdMonth = new Map();
  // The share of each month's contribution that recurs: one-off charges (a
  // setup fee) are received once and never projected forward. Call the Duck
  // (Home Service Hoorah 2026) paid $2,500 a month plus $1,005 once in its
  // first month; projecting that month whole overstated it by 40%.
  const recurringShareOf = new Map();
  {
    const oneTimeOf = new Map();
    for (const c of data.customers) if (c.oneTime) oneTimeOf.set(`${c.id}|${c.month}`, c.oneTime);
    for (const r of eventContributionRows(serve)) {
      const once = oneTimeOf.get(`${r.id}|${r.month}`) || 0;
      if (once > 0 && r.revenue > 0) recurringShareOf.set(`${r.id}|${r.month}`, Math.max(0, (r.revenue - once) / r.revenue));
    }
  }
  for (const r of eventContributionRows(serve)) {
    if (!byIdMonth.has(r.id)) byIdMonth.set(r.id, new Map());
    byIdMonth.get(r.id).set(r.month, r.contribution);
  }
  const ageOf = e => monthDiff(e.month, lastMonth) + 1;
  // Under three months old with no customer yet is a start, not a result,
  // everywhere on the tab: not in the nothing list, not behind on organisers,
  // not "no customer" in payback or kinds.
  // Whether or not its cost has settled: Pantheon 2026, settling, read
  // "-100% projected" with twelve deals open (2 Nov 2026).
  const isTooNew = e => !e.paid && ageOf(e) < 3;

  // ---- age-matched recovery
  const recovery = roi.events.filter(eventHasReturn).map(e => {
    // Cumulative contribution as a share of cost, month by month from the
    // event, null once the month is past the last month of data.
    const curve = [];
    let running = 0;
    for (let k = 1; k <= 12; k += 1) {
      const m = monthAdd(e.month, k - 1);
      if (m > lastMonth) { curve.push(null); continue; }
      for (const id of e.broughtIds) {
        const months = byIdMonth.get(id);
        if (months && months.has(m)) running += months.get(m);
      }
      curve.push(running / e.spend);
    }
    const at = {};
    for (const age of EVENT_AGES) {
      const end = monthAdd(e.month, age - 1);
      if (end > lastMonth) { at[age] = null; continue; }
      let sum = 0;
      for (const id of e.broughtIds) {
        const months = byIdMonth.get(id);
        if (!months) continue;
        for (const [m, v] of months) if (m >= e.month && m <= end) sum += v;
      }
      at[age] = { contribution: sum, recovered: sum / e.spend, net: sum - e.spend };
    }
    return { label: e.label, month: e.month, spend: e.spend, type: e.type,
      organiser: e.organiser, plan2027: e.plan2027, customers: e.paid,
      age: monthDiff(e.month, lastMonth) + 1, at, curve };
  });

  // ---- when each event pays for itself, actual or projected
  //
  // Actual where it has happened: the first month the contribution from the
  // customers it brought covered its cost. Projected where it has not: every
  // brought customer still live is carried forward at their own recent
  // contribution, the median of their last three months since they first
  // paid, and kept on at projectBase's survival for a customer of their age,
  // the curve charts 34 to 36 use. The event pays for itself in the first
  // month the running total covers its cost; if that has not happened three
  // years after the event, it is not expected to.
  const base = projectBase(data);
  const firstPaid = firstPaymentMonths(data);
  const firstLive = new Map();
  const liveIn = new Map();
  const nameOfId = new Map();
  for (const r of data.customers) {
    if (r.name && !nameOfId.has(r.id)) nameOfId.set(r.id, r.name);
    if (!r.active) continue;
    if (!firstLive.has(r.id) || r.month < firstLive.get(r.id)) firstLive.set(r.id, r.month);
    if (!liveIn.has(r.id)) liveIn.set(r.id, new Set());
    liveIn.get(r.id).add(r.month);
  }
  const HORIZON = 36;
  // Each event's customers are projected on their own record where they have
  // one, pulled toward the whole book where they do not. Two adjustments:
  //
  // Churn. The company survival curve is scaled by a hazard ratio: churns
  // observed among the event's customers against the churns the curve
  // expected of them at their ages, with two expected churns of prior weight,
  // so a handful of customers cannot claim zero churn or certain death.
  //
  // Revenue change. The month-on-month change in MRR among the event's
  // customers who were paying in both months, against the same for every
  // customer over the last year, blended by how many such pairs the event
  // has (36 pairs counts as half its own). Capped at 3% a month either way.
  const mrrOf = new Map();
  for (const r of data.customers) {
    if (!r.active || !((r.eopMrr || 0) > 0)) continue;
    if (!mrrOf.has(r.id)) mrrOf.set(r.id, new Map());
    mrrOf.get(r.id).set(r.month, r.eopMrr);
  }
  const growthOver = (ids, from) => {
    let prev = 0;
    let next = 0;
    let pairs = 0;
    for (const id of ids) {
      const months = mrrOf.get(id);
      if (!months) continue;
      for (const [m, v] of months) {
        if (m < from) continue;
        const n = months.get(monthAdd(m, 1));
        if (n === undefined) continue;
        prev += v; next += n; pairs += 1;
      }
    }
    return { rate: prev ? next / prev - 1 : 0, pairs };
  };
  const bookGrowth = growthOver([...mrrOf.keys()], monthAdd(lastMonth, -12));
  const PRIOR_CHURNS = 2;
  const GROWTH_WEIGHT = 36;
  const GROWTH_CAP = 0.03;
  const planChanges = bookPlanChanges(data);
  const payback = new Map();
  for (const e of roi.events) {
    // An event whose cost is still settling gets its curve for its own page,
    // marked provisional, and stays out of every ranking and count of
    // payback: its cost may still move.
    const settling = !eventHasReturn(e) && e.spend > 0 && Boolean(e.month) && !e.upcoming
      && e.cost && e.cost.costState === 'settling';
    if (!eventHasReturn(e) && !settling) continue;
    // An event held in the last month of data is under 45 days old: its cost
    // is settling whether or not the tab says so yet, and its leads may not
    // be in. Home Service Freedom 2026 (26-28 Oct) was scored on 2 Nov from
    // one re-tagged customer and two leads; it waits like any settling event.
    const justHeld = e.spend > 0 && Boolean(e.month) && !e.upcoming && e.month >= lastMonth;
    const age = ageOf(e);
    let running = 0;
    let paidAt = null;
    for (let k = 1; k <= age; k += 1) {
      const m = monthAdd(e.month, k - 1);
      for (const id of e.broughtIds) {
        const months = byIdMonth.get(id);
        if (months && months.has(m)) running += months.get(m);
      }
      if (paidAt === null && running >= e.spend) paidAt = k;
    }
    const live = e.broughtIds.filter(id => liveIn.get(id) && liveIn.get(id).has(lastMonth));
    const freeIn = freeMonthKeys;
    // The median of each customer's last three months, so one large invoice
    // cannot set the pace for two years. Only months from their first
    // payment: a customer live at $0 for three months who has just started
    // paying would otherwise be projected at nothing. An unclosed month is at
    // the usual variable rate, as everywhere on the tab.
    const rates = live.map(id => {
      const months = byIdMonth.get(id);
      const from = firstPaid.get(id) || lastMonth;
      // Free months on a coupon are left out: the price comes back after them.
      const keys = [...(months ? months.keys() : [])].filter(m => m >= from && !freeIn.has(`${id}|${m}`)).sort().slice(-3);
      const vals = keys.map(m => months.get(m) * (recurringShareOf.has(`${id}|${m}`) ? recurringShareOf.get(`${id}|${m}`) : 1))
        .sort((x, y) => x - y);
      const mid = vals.length >> 1;
      const rate = !vals.length ? 0 : vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
      return { id, rate, age: monthDiff(firstLive.get(id), lastMonth) };
    });
    const monthlyNow = rates.reduce((t, x) => t + x.rate, 0);

    // This event's own churn against what the company curve expected.
    let observed = 0;
    let expected = 0;
    let atRisk = 0;
    if (base) {
      // One customer per company or grouped account, as the page counts them:
      // Tropical Coast's three Stripe accounts are one customer, live while
      // any of them is (Network ST read 4 of 2 left; 2 Nov 2026).
      const byKey = new Map();
      for (const id of e.broughtIds) {
        const months = liveIn.get(id);
        if (!months || !firstLive.has(id)) continue;
        const k = customerKey(id, nameOfId.get(id));
        const paid = firstPaid.get(id) && firstPaid.get(id) > firstLive.get(id) ? firstPaid.get(id) : firstLive.get(id);
        const g = byKey.get(k);
        if (!g) { byKey.set(k, { months: new Set(months), first: firstLive.get(id), paidFrom: paid }); continue; }
        for (const m of months) g.months.add(m);
        if (firstLive.get(id) < g.first) g.first = firstLive.get(id);
        if (paid < g.paidFrom) g.paidFrom = paid;
      }
      for (const { months, first, paidFrom } of byKey.values()) {
        // Counted from the event on: a win-back's departures before it are not
        // the event's (Dash Heating's two in 2024 read BDR Spark 2026 as 5 of
        // 5 left; 2 Nov 2026). A customer has left only if they never paid
        // again, so a gap they came back from is not a churn, and nobody
        // leaves twice.
        const start = e.month && e.month > paidFrom ? e.month : paidFrom;
        const lastLive = [...months].reduce((a, b) => (b > a ? b : a));
        for (let m = start; m < lastMonth; m = monthAdd(m, 1)) {
          if (!months.has(m)) continue;
          expected += 1 - base.survival(monthDiff(first, m));
          atRisk += 1;
          if (m === lastLive) observed += 1;
        }
      }
    }
    const hazard = Math.min(4, Math.max(0.25, (observed + PRIOR_CHURNS) / (expected + PRIOR_CHURNS)));
    const own = growthOver(e.broughtIds, e.month);
    const weight = own.pairs / (own.pairs + GROWTH_WEIGHT);
    const growth = Math.max(-GROWTH_CAP, Math.min(GROWTH_CAP, weight * own.rate + (1 - weight) * bookGrowth.rate));
    // The projection never assumes revenue grows (Josh, 12 Oct 2026): a
    // customer's revenue is held flat, or falls where this event's or the
    // book's record says it does.
    const growthUsed = Math.min(0, growth);

    // Cumulative contribution, actual to date and projected after, for the
    // event's page: month k counts the event month as 1.
    const project = (hz, g) => {
      const alive = rates.map(x => ({ ...x, p: 1 }));
      let total = running;
      let at = null;
      const path = [];
      for (let t = 1; age + t <= HORIZON; t += 1) {
        for (const x of alive) {
          x.p *= base.survival(x.age + t - 1) ** hz;
          total += x.rate * x.p * (1 + g) ** t;
        }
        path.push(total);
        if (at === null && total >= e.spend) at = age + t;
      }
      return { at, path };
    };
    let projectedAt = null;
    let companyOnlyAt = null;
    let projectedPath = [];
    let projectedLow = [];
    let projectedHigh = [];
    let projectedAtRange = null;
    if (base && monthlyNow > 0) {
      const mine = project(hazard, growthUsed);
      projectedPath = mine.path;
      if (paidAt === null) {
        projectedAt = mine.at;
        companyOnlyAt = project(1, 0).at;
      }
      // An 80% range: each live customer stays or leaves month by month,
      // with the event's churn drawn from what its own record supports (the
      // fewer churns observed, the wider) and revenue flat or falling. With a
      // handful of customers, which ones leave is the main uncertainty, so it
      // is simulated rather than smoothed. Seeded by the event's name, so the
      // range is the same on every load.
      const band = projectionBand(e.label, rates, running, age, hazard, observed + PRIOR_CHURNS, growthUsed,
        HORIZON, base.survival, e.spend, planChanges);
      projectedLow = band.low;
      projectedHigh = band.high;
      if (paidAt === null) projectedAtRange = band.at;
    }
    const actualPath = [];
    {
      let run = 0;
      for (let k = 1; k <= age; k += 1) {
        const m = monthAdd(e.month, k - 1);
        for (const id of e.broughtIds) {
          const months = byIdMonth.get(id);
          if (months && months.has(m)) run += months.get(m);
        }
        actualPath.push(run);
      }
    }
    payback.set(e.label, {
      label: e.label, month: e.month, spend: e.spend, age, soFar: running, provisional: settling || justHeld,
      recovered: running / e.spend, liveCustomers: live.length, monthlyNow,
      paidAt, projectedAt, companyOnlyAt,
      churn: { observed, expected, hazard, atRisk },
      growth: { rate: growth, used: growthUsed, own: own.rate, pairs: own.pairs, book: bookGrowth.rate },
      actualPath, projectedPath, projectedLow, projectedHigh, projectedAtRange,
      // Return on cost: to date, and at twelve months from the event, actual
      // where the event is that old and projected (as above) where it is not.
      // An event under three months old with no customer yet has no return
      // to state: "-100% projected" a week after CCN read as a verdict
      // (Josh, 19 Oct 2026). Both stay blank until a customer or three months.
      roiToDate: isTooNew(e) ? null : (running - e.spend) / e.spend,
      roi12: isTooNew(e) ? null : (() => {
        const at12 = age >= 12 ? actualPath[11]
          : projectedPath.length >= 12 - age ? projectedPath[12 - age - 1] : running;
        return (at12 - e.spend) / e.spend;
      })(),
      roi12Projected: age < 12,
      // And at twenty-four months, the same way (Josh, 20 Oct 2026).
      roi24: isTooNew(e) ? null : (() => {
        const at24 = age >= 24 ? actualPath[23]
          : projectedPath.length >= 24 - age ? projectedPath[24 - age - 1]
            : projectedPath.length ? projectedPath[projectedPath.length - 1] : running;
        return (at24 - e.spend) / e.spend;
      })(),
      roi24Projected: age < 24,
      roi24Range: isTooNew(e) || age >= 24 || !projectedLow.length ? null : (() => {
        const k = Math.min(24 - age, projectedLow.length) - 1;
        return k < 0 ? null : [(projectedLow[k] - e.spend) / e.spend, (projectedHigh[k] - e.spend) / e.spend];
      })(),
      roi12Range: isTooNew(e) || age >= 12 || !projectedLow.length ? null : (() => {
        const k = Math.min(12 - age, projectedLow.length) - 1;
        return k < 0 ? null : [(projectedLow[k] - e.spend) / e.spend, (projectedHigh[k] - e.spend) / e.spend];
      })(),
      status: paidAt !== null ? 'paid' : projectedAt !== null ? 'projected'
        : isTooNew(e) ? 'too new' : !e.paid ? 'none' : 'not expected',
    });
  }

  // ---- spend with nothing to show
  // At least three months old: an event from last month with no customer yet
  // is a start, not a result.
  const nothing = roi.events.filter(e => eventHasReturn(e) && !e.paid && !isTooNew(e));
  const tooNew = roi.events.filter(isTooNew);

  // ---- organisers
  const sourceOf = new Map();
  for (const r of data.customers) if (r.leadSource) sourceOf.set(r.id, r.leadSource);
  const liveNow = new Set(data.customers.filter(r => r.month === lastMonth && r.active).map(r => r.id));
  const orgMap = new Map();
  for (const e of roi.events) {
    if (!e.organiser) continue;
    if (!orgMap.has(e.organiser)) orgMap.set(e.organiser, { organiser: e.organiser, events: [] });
    orgMap.get(e.organiser).events.push(e);
  }
  // An event still ahead, or whose cost is still settling, has not had the
  // chance to bring anyone; its cost is shown as committed and kept out of
  // the net, or an organiser reads behind for an event that has not run.
  const isCommitted = e => Boolean(e.upcoming || e.costState);
  const organisers = [...orgMap.values()].map(o => {
    const sum = k => o.events.reduce((s, e) => s + (e[k] || 0), 0);
    const spend = o.events.filter(e => !isCommitted(e)).reduce((s, e) => s + (e.spend || 0), 0);
    const committed = o.events.filter(isCommitted).reduce((s, e) => s + (e.spend || 0), 0);
    const contribution = sum('contribution');
    const partnerValues = ORGANISER_PARTNER_SOURCES[o.organiser] || [];
    const partnerIds = [...sourceOf].filter(([, v]) => partnerValues.includes(v)).map(([id]) => id);
    const years = [...new Set(o.events.map(e => String(e.month || e.year || '').slice(0, 4)))].sort();
    const plans = [...new Set(o.events.map(e => e.plan2027).filter(Boolean))];
    return {
      organiser: o.organiser,
      // Every costed event it ran is too new to have customers: not behind yet.
      tooNew: o.events.filter(e => e.spend > 0).every(isTooNew),
      events: o.events.sort((a, b) => String(a.month).localeCompare(String(b.month))),
      years,
      types: [...new Set(o.events.map(e => e.type).filter(Boolean))],
      plan2027: plans.includes(ON) ? ON : plans.includes('Dropped for 2027') ? 'Dropped for 2027' : OFF,
      spend,
      committed,
      customers: sum('paid'),
      alreadyPaying: sum('alreadyPaying'),
      collected: sum('collected'),
      contribution,
      net: contribution - spend,
      partnerCustomers: partnerIds.length,
      partnerLive: partnerIds.filter(id => liveNow.has(id)).length,
      partnerValues,
    };
  }).sort((a, b) => b.spend - a.spend);

  // ---- by type
  const types = [...EVENT_TYPES, EVENT_UNCLASSIFIED].map(type => {
    const list = roi.events.filter(e => e.type === type && e.spend !== null);
    const spend = list.filter(e => !isCommitted(e)).reduce((s, e) => s + e.spend, 0);
    const committed = list.filter(isCommitted).reduce((s, e) => s + e.spend, 0);
    const contribution = list.reduce((s, e) => s + (e.contribution || 0), 0);
    return { type, events: list.length, spend, committed, customers: list.reduce((s, e) => s + e.paid, 0),
      contribution, net: contribution - spend,
      nothing: list.filter(e => eventHasReturn(e) && !e.paid && !isTooNew(e)).length,
      tooNew: list.filter(isTooNew).length };
  }).filter(t => t.events);

  // ---- channels
  const firstRevenue = firstPaymentMonths(data);
  const live = new Map();
  for (const r of data.customers) {
    if (r.active) {
      if (!live.has(r.id)) live.set(r.id, new Set());
      live.get(r.id).add(r.month);
    }
  }
  const mediumOf = new Map();
  for (const r of data.customers) if (r.leadMedium) mediumOf.set(r.id, r.leadMedium);
  const revenueRows = new Map();
  for (const r of data.customers) {
    if (!r.active) continue;
    const rev = (r.eopMrr || 0) + (r.usage || 0) + (r.oneTime || 0) + (r.passThrough || 0);
    if (!(rev > 0)) continue;
    if (!revenueRows.has(r.id)) revenueRows.set(r.id, { months: 0, revenue: 0 });
    const x = revenueRows.get(r.id);
    x.months += 1;
    x.revenue += rev;
  }
  // Customers who started inside the window, so the untagged comparison is
  // like for like: left-censored customers have no start month at all.
  const starters = [...firstRevenue].filter(([, m]) => m > data.historyStarts);
  const channelOf = id => mediumOf.get(id) || 'untagged';
  const channelKeys = ['event', 'webinar', 'podcast', 'digital', 'partner or referral', 'untagged'];
  const keptAt = (ids, k) => {
    const eligible = ids.filter(id => monthAdd(firstRevenue.get(id), k) <= lastMonth);
    if (eligible.length < 10) return { rate: null, n: eligible.length };
    const kept = eligible.filter(id => live.get(id) && live.get(id).has(monthAdd(firstRevenue.get(id), k)));
    return { rate: kept.length / eligible.length, n: eligible.length };
  };
  // A customer's first row in a month, looked up instead of scanning every
  // row once per customer (12 Nov 2026: several seconds on the Events tab).
  const firstRows = new Map();
  for (const r of data.customers) {
    if (!firstRows.has(r.id)) firstRows.set(r.id, new Map());
    const byMonth = firstRows.get(r.id);
    if (!byMonth.has(r.month)) byMonth.set(r.month, r);
  }
  const firstRowOf = (id, month) => (firstRows.has(id) ? firstRows.get(id).get(month) : undefined);
  const channels = channelKeys.map(key => {
    const ids = starters.filter(([id]) => channelOf(id) === key).map(([id]) => id);
    const paid = ids.filter(id => revenueRows.has(id));
    const rev = paid.reduce((s, id) => s + revenueRows.get(id).revenue, 0);
    const months = paid.reduce((s, id) => s + revenueRows.get(id).months, 0);
    const firstMrr = ids.map(id => {
      const row = firstRowOf(id, firstRevenue.get(id));
      return row ? row.eopMrr || 0 : null;
    }).filter(v => v !== null).sort((a, b) => a - b);
    const mid = firstMrr.length >> 1;
    const spendFor = CHANNEL_SPEND[key];
    const inSpendWindow = spendFor
      ? ids.filter(id => firstRevenue.get(id) >= CHANNEL_SPEND.from && firstRevenue.get(id) <= CHANNEL_SPEND.to).length
      : null;
    return {
      key, customers: ids.length,
      spend: spendFor ? spendFor.total : null,
      spendBasis: spendFor ? spendFor.basis : null,
      startedInSpendWindow: inSpendWindow,
      costPerCustomer: spendFor && spendFor.total && inSpendWindow ? spendFor.total / inSpendWindow : null,
      liveNow: ids.filter(id => liveNow.has(id)).length,
      revenuePerMonth: months ? rev / months : null,
      medianFirstMrr: firstMrr.length
        ? (firstMrr.length % 2 ? firstMrr[mid] : (firstMrr[mid - 1] + firstMrr[mid]) / 2) : null,
      kept6: keptAt(ids, 6),
      kept12: keptAt(ids, 12),
    };
  });

  // ---- tagging coverage by month of first revenue
  const coverageByMonth = new Map();
  for (const [id, m] of starters) {
    if (!coverageByMonth.has(m)) coverageByMonth.set(m, { month: m, starters: 0, tagged: 0, event: 0 });
    const c = coverageByMonth.get(m);
    c.starters += 1;
    if (mediumOf.has(id)) c.tagged += 1;
    if (mediumOf.get(id) === 'event') c.event += 1;
  }
  const coverage = [...coverageByMonth.values()].sort((a, b) => a.month.localeCompare(b.month))
    .map(c => ({ ...c, share: c.starters ? c.tagged / c.starters : null }));

  // Organisers and kinds must add up to every costed event; if they do not,
  // the tab says so rather than letting an event fall out unseen.
  const orgSpend = organisers.reduce((t, o) => t + o.spend + o.committed, 0);
  const typeSpend = types.reduce((t, x) => t + x.spend + x.committed, 0);
  const sums = { total: roi.totals.spend, organisers: orgSpend, types: typeSpend,
    agree: Math.abs(orgSpend - roi.totals.spend) < 1 && Math.abs(typeSpend - roi.totals.spend) < 1 };

  return { roi, recovery, nothing, tooNew, organisers, types, channels, coverage, sums,
           payback: [...payback.values()], paybackHorizon: HORIZON };
}


// What a customer has to pay to be worth keeping, and what happens if you act
// on it. Two different floors, and confusing them is the expensive mistake.
//
// The MARGINAL floor is what one more or one fewer customer actually changes:
// the per-seat licence and hosting that follow a logo, plus the merchant fee
// and revenue share that follow a payment. Nothing else moves this month if a
// single customer leaves. A customer above this line puts cash in the bank.
//
// The ALLOCATED floor spreads every fixed cost — support, customer success,
// G&A, R&D — evenly across the paying base. It is the right number for pricing
// new business and for setting a discount limit, because a book priced below
// it cannot cover the company. It is the wrong number for deciding whether to
// keep an individual customer, because none of that cost leaves with them.
//
// The gap between the two is the whole argument: on the push of October 2026
// it is $117 against $475. Chart 37 reads both from here, never from this
// comment.
// Leads per event, from the Lead Counts tab (hs-v23), set against what the
// event cost. A tag is HubSpot's last touch, so the total mixes the event's
// own leads with list imports and later touches. Where the event has a date
// the count used is "after the event"; where it has none, "earned" (a booth
// scan, meeting, form, rep or chat rather than a file); never the total.
// Cost is the Events tab's own figure for the event, matched by the same
// rules as the customers are.
//
// Cost per lead uses earned leads only. "After the event" is shown beside it
// but not divided into cost: for Pantheon 2025 it counts 1,045 contacts, most
// of them the 992-contact list loaded on 11 Nov 2025.
export function eventLeads(data, roi = eventRoi(data)) {
  const rows = (data.leadCounts || []).filter(r => (r.medium === 'event' || LEAD_SOURCE_EVENT_VALUES.has(r.source))
    && !/podcast|webinar/i.test(r.source));
  if (!rows.length || !roi) return null;
  const retargetedNew = new Map();
  const byCompany = stripeByCompany(data);
  for (const r of data.eventLeadRows || []) {
    if (!r.retargetedTo || r.afterEvent !== true || loadedFromList(r)) continue;
    if (upsellLead({ ...r, customerAt: customerAtEvent(r, r.company ? byCompany(r.company) : null) })) continue;
    retargetedNew.set(r.source, (retargetedNew.get(r.source) || 0) + 1);
  }
  const costRows = roi.events.filter(e => e.cost);
  const costFor = source => {
    const bySource = roi.events.find(e => e.source === source && e.cost);
    if (bySource) return bySource;
    const tagged = costRows.find(e => e.cost.tag && e.cost.tag === source);
    if (tagged) return tagged;
    const aliased = EVENT_ALIASES[source];
    if (aliased) return costRows.find(e => e.label === aliased) || null;
    const year = (source.match(/^(20\d\d)\s*-/) || [])[1] || null;
    const words = eventWords(source.replace(/^20\d\d\s*-\s*/, ''));
    return costRows.find(e => e.cost.words === words && e.cost.year === year) || null;
  };
  const events = rows.map(r => {
    const e = costFor(r.source);
    const dated = Boolean(r.eventDate);
    // A dated event's leads are the earned contacts created on or after it:
    // HubSpot re-tags contacts it already holds, so earned alone counts
    // people the event re-engaged as if they were new (316 of Pantheon 2026's
    // 338 predate it). An undated event can only be read on earned.
    // An event still to come has produced no leads yet: every contact tagged
    // with it is someone HubSpot already held, re-tagged or registered ahead
    // (Home Service Freedom 2026 showed 82 "new leads" a week before it ran,
    // 50 of them contacts from HSF 2025; Josh, 19 Oct 2026). They are kept
    // apart as tagged ahead of it and counted from the event's date on.
    const ahead = dated && r.eventDate > new Date().toISOString().slice(0, 10);
    const newKnown = dated && !ahead && r.earnedAfter !== null && r.earnedAfter !== undefined;
    // Lead Counts counts the tags still standing; the new leads whose tag a
    // later source overwrote are added from their Event Leads rows.
    const retargeted = newKnown ? retargetedNew.get(mergeSource(r.source)) || 0 : 0;
    const leads = ahead ? 0 : newKnown ? r.earnedAfter + retargeted : r.earned;
    const spend = e ? e.spend : null;
    const costState = e ? e.costState : null;
    return {
      source: r.source, label: e ? e.label : r.source, eventDate: r.eventDate, month: e ? e.month : null,
      dated, leads, retargeted, leadsBasis: ahead ? 'ahead' : newKnown ? 'new' : 'earned', ahead, taggedAhead: ahead ? r.earned : null,
      total: r.total, earned: r.earned, list: r.list,
      before: r.before, after: r.after, customersTotal: r.customersTotal,
      confirmed: r.confirmed, contradicted: r.contradicted, withStripe: r.withStripe, readAs: r.readAs,
      fromCampaign: r.fromCampaign ?? null,
      reEngaged: dated && !ahead ? r.reEngaged ?? null : null,
      listShare: r.total ? r.list / r.total : null,
      spend, costState,
      costPerLead: spend > 0 && leads && !costState && !(e && e.upcoming) ? spend / leads : null,
      // The funnel: contacts, the companies behind them, and those with a
      // Stripe id. A Stripe id is any customer, before or after the event.
      withCompany: r.withCompany,
      customerAfter: r.customerAfter,
      // How much of the tagged list was in HubSpot before the event. The tag
      // overwrites on existing contacts (pipeline, 6 Oct 2026: 316 of Pantheon
      // 2026's 338 predate it), so where most of the list predates the event
      // its earned leads are mostly re-tagged contacts, not new ones. The push
      // gives earned and after-the-event separately, never their overlap, so
      // the new earned leads are known only as a range until it does.
      existedShare: r.eventDate && r.total ? (r.before || 0) / r.total : null,
      newEarnedLow: r.eventDate && r.total ? (r.earnedAfter ?? Math.max(0, (r.earned || 0) + (r.after || 0) - r.total)) : null,
      newEarnedHigh: r.eventDate ? (r.earnedAfter ?? Math.min(r.earned || 0, r.after || 0)) : null,
      companyToCustomer: r.withCompany ? r.withStripe / r.withCompany : null,
      credited: e ? e.paid : null,
      leadToCustomer: e && leads ? e.paid / leads : null,
      type: e ? e.type : null, upcoming: !e || !e.cost || Boolean(e.upcoming),
      // After the data: the event has not happened in the months the site reads.
      afterData: (roi.upcomingSources.find(u => u.source === r.source) || {}).month
        || ((r.source.match(/^(20\d\d)\s*-/) || [])[1] > roi.lastMonth.slice(0, 4) ? r.source.slice(0, 4) : null)
        || (r.eventDate && r.eventDate.slice(0, 7) > roi.lastMonth ? r.eventDate.slice(0, 7) : null),
    };
  }).sort((a, b) => (b.leads || 0) - (a.leads || 0));
  return {
    events,
    imports: events.reduce((t, x) => t + (x.list || 0), 0),
    importsTop: [...events].sort((a, b) => (b.list || 0) - (a.list || 0)).slice(0, 3),
  };
}

// The Marketing tab: what each way of winning customers cost, month by month,
// against the leads, deals and paying customers it produced.
//
// Spend. QuickBooks 6100-05 Advertising is in the push only as a monthly
// total, so the vendors inside it are split here from the Transaction Detail
// export (Sep 2025 to Aug 2026) and the same ledger by vendor for Sep to Nov
// 2026, and whatever the split does not name is
// "other advertising", so the categories always add back to the push. Event
// spend is the Events tab's own cost, by event month; the event fees booked
// under advertising (Grosso, System Forward) are already in it and are taken
// out of advertising so nothing counts twice. Partners are paid in revenue
// share, a cost of keeping customers on this page, so they carry no spend.
export const MARKETING_AD_VENDORS = {
  source: 'QuickBooks 6100-05 by vendor, Sep 2025 to Nov 2026',
  meta: { '2025-09': -178.67, '2025-10': 12.87, '2025-11': 448.39, '2025-12': 2994.63, '2026-01': 3726.98,
    '2026-02': 3081.71, '2026-03': 2787.6, '2026-04': 3102.8, '2026-05': 9344.24, '2026-06': 22048.22,
    '2026-07': 12057.37, '2026-08': 7002.07, '2026-09': 0, '2026-10': 11850.26, '2026-11': 5457.53 },
  podcast: { '2025-09': 7750, '2025-10': 1500, '2025-11': 1500, '2025-12': 1500, '2026-01': 1500,
    '2026-02': 1500, '2026-03': 1500 },
  // Podcast fees booked outside advertising, to 6100-08 Content Expense: May
  // 2026, EOFire $3,500 and To The Point $1,500 (Josh, 29 Dec 2026). Kept
  // apart so other advertising still ties to the 6100-05 total.
  podcastElsewhere: { '2026-05': 5000 },
  landing: { '2025-09': 1382.16, '2025-10': 318.83, '2025-11': 318.83, '2025-12': 318.83, '2026-01': 318.83,
    '2026-02': 318.83, '2026-03': 318.83, '2026-04': 318.83 },
  // November 2026 is a credit, larger than the month's other small lines, so
  // that month's other advertising is below zero.
  google: { '2025-09': 34.2, '2026-11': -1135.13 },
  // December 2025 carries $1,023.29 of Vista Print swag for RynoX 2026, which
  // the Events tab counts under that event.
  eventsInAds: { '2025-09': 416.67, '2025-10': 416.67, '2025-11': 416.67, '2025-12': 1439.96, '2026-01': 416.67,
    '2026-02': 416.67, '2026-03': 416.67, '2026-04': 416.67, '2026-05': 416.67, '2026-06': 416.67,
    // From Sep 2026 this is the Grosso University fee alone, spread monthly in
    // the ledger and carried by the Events tab as each session is held.
    '2026-07': 416.67, '2026-08': 2244.58, '2026-09': 2083.33, '2026-10': 2083.33, '2026-11': 2083.33 },
};

// Leads and deals by month from HubSpot, read on 5 Oct 2026, until the push
// carries them. Leads are contacts created, by HubSpot's Original Traffic
// Source, because the lead source field is set on almost no digital lead (9
// contacts say Facebook; about 1,800 arrived through paid social). Deals are
// by the deal's own lead source. Offline Sources is everything entered by
// hand or imported, events and partner lists included.
export const MARKETING_SNAPSHOT = {
  asOf: '2026-10-05',
  leadKeys: ['ORGANIC_SEARCH', 'PAID_SEARCH', 'EMAIL_MARKETING', 'SOCIAL_MEDIA', 'REFERRALS',
    'OTHER_CAMPAIGNS', 'DIRECT_TRAFFIC', 'OFFLINE', 'PAID_SOCIAL', 'AI_REFERRALS'],
  leads: {
    '2025-09': [64, 0, 0, 1, 11, 0, 227, 3840, 1, 0],
    '2025-10': [51, 0, 9, 16, 7, 0, 108, 1022, 20, 1],
    '2025-11': [13, 0, 1, 10, 3, 0, 106, 2091, 34, 0],
    '2025-12': [69, 0, 0, 12, 6, 0, 105, 1212, 153, 1],
    '2026-01': [97, 1, 28, 34, 5, 1, 121, 793, 196, 0],
    '2026-02': [73, 0, 40, 5, 4, 3, 105, 296, 142, 0],
    '2026-03': [127, 0, 58, 9, 18, 2, 151, 7646, 131, 1],
    '2026-04': [80, 0, 26, 13, 4, 3, 80, 473, 115, 1],
    '2026-05': [40, 0, 42, 26, 4, 4, 52, 1250, 195, 4],
    '2026-06': [33, 0, 39, 36, 3, 92, 36, 472, 552, 1],
    '2026-07': [27, 0, 11, 14, 4, 19, 51, 336, 190, 1],
    '2026-08': [13, 0, 43, 7, 2, 39, 71, 404, 97, 1],
  },
  dealKeys: ['Unassigned', 'Events/Trade Shows', 'Meta (Ads)', 'Website', 'Referrals', 'Account Manager',
    'Webinar', 'Partnerships', 'Other', 'Digital Marketing', 'Partner', 'Best Practice Group', 'Podcast',
    'Direct', 'Affiliates', 'SDR Outreach', 'Google', 'AM Outreach'],
  won: {
    '2025-09': [20, 24, 0, 0, 9, 0, 0, 3, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    '2025-10': [32, 23, 0, 0, 5, 0, 0, 3, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0],
    '2025-11': [22, 7, 0, 0, 5, 0, 0, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    '2025-12': [29, 11, 0, 0, 2, 0, 0, 5, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-01': [4, 11, 3, 8, 0, 0, 0, 14, 5, 13, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-02': [1, 11, 0, 1, 2, 0, 0, 28, 1, 10, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-03': [44, 67, 0, 2, 12, 0, 0, 39, 4, 14, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-04': [2, 14, 5, 16, 6, 3, 3, 7, 0, 0, 13, 0, 8, 0, 0, 0, 0, 0],
    '2026-05': [0, 7, 3, 4, 3, 1, 4, 2, 0, 1, 12, 0, 3, 0, 0, 0, 0, 0],
    '2026-06': [0, 4, 10, 3, 1, 1, 1, 2, 1, 3, 8, 1, 1, 3, 0, 0, 0, 0],
    '2026-07': [0, 4, 10, 6, 0, 2, 3, 3, 0, 4, 5, 0, 2, 1, 0, 0, 0, 0],
    '2026-08': [0, 2, 3, 7, 1, 0, 1, 5, 0, 2, 9, 1, 1, 2, 2, 0, 0, 0],
  },
  created: {
    '2025-09': [145, 203, 0, 0, 11, 0, 0, 7, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0],
    '2025-10': [144, 75, 0, 0, 15, 0, 0, 26, 17, 6, 0, 0, 0, 0, 0, 0, 0, 0],
    '2025-11': [134, 19, 0, 0, 4, 0, 0, 12, 6, 3, 0, 0, 0, 0, 0, 0, 0, 0],
    '2025-12': [135, 30, 2, 3, 1, 0, 0, 8, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-01': [121, 29, 2, 5, 1, 0, 0, 27, 0, 31, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-02': [66, 15, 1, 4, 2, 0, 0, 30, 2, 13, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-03': [579, 721, 0, 3, 52, 0, 0, 145, 72, 63, 0, 0, 0, 0, 0, 0, 0, 0],
    '2026-04': [452, 40, 7, 13, 8, 11, 4, 12, 9, 8, 14, 0, 9, 0, 0, 0, 0, 0],
    '2026-05': [63, 20, 10, 6, 3, 2, 3, 9, 5, 4, 14, 0, 5, 2, 0, 1, 0, 0],
    '2026-06': [39, 20, 18, 4, 1, 1, 1, 3, 5, 3, 9, 1, 1, 6, 0, 0, 0, 0],
    '2026-07': [285, 14, 17, 5, 0, 2, 5, 4, 2, 2, 5, 0, 2, 1, 0, 0, 0, 0],
    '2026-08': [99, 4, 6, 7, 1, 0, 7, 7, 1, 4, 16, 2, 1, 6, 5, 1, 0, 1],
  },
};

// Whether a category's spend recurs every month or is paid once per thing.
const SPEND_KIND = {
  'Paid social': 'Recurring: ad spend every month',
  'Podcasts': 'Recurring: a monthly sponsorship',
  'Events': 'One-time: a fee and travel per event',
};

// Spend that did not buy the customers counted beside it. The podcast money
// went to Can't Stop The Growth ($6,250), To The Point ($12,000) and EOFire
// ($3,500); every
// customer under Podcasts came from Tommy Mello, which has no cost in
// QuickBooks. The spend stays in the totals, but dividing it by those
// customers, or reading their revenue as a return on it, says something
// untrue, so both are left blank (Josh, 29 Dec 2026).
const SPEND_NOT_LINKED = {
  'Podcasts': 'The spend was for Can’t Stop The Growth, To The Point and EOFire. The customers came from Tommy Mello’s '
    + 'podcast and videos, which have no cost in QuickBooks, so no cost per deal or customer and no ROI is shown.',
};

// The categories the tab reports, and how each source falls into one.
export const MARKETING_CATEGORIES = ['Paid social', 'Website and search', 'Other digital', 'Events',
  'Webinars', 'Podcasts', 'Partners and referrals', 'Sales outreach', 'Untagged'];
const DEAL_CATEGORY = {
  'Meta (Ads)': 'Paid social', 'Website': 'Website and search', 'Direct': 'Website and search',
  'Google': 'Website and search', 'Digital Marketing': 'Other digital', 'Events/Trade Shows': 'Events',
  'Webinar': 'Webinars', 'Podcast': 'Podcasts', 'Partnerships': 'Partners and referrals',
  'Partner': 'Partners and referrals', 'Referrals': 'Partners and referrals',
  'Affiliates': 'Partners and referrals', 'Best Practice Group': 'Partners and referrals',
  'Account Manager': 'Sales outreach', 'SDR Outreach': 'Sales outreach', 'AM Outreach': 'Sales outreach',
  'Unassigned': 'Untagged', 'Other': 'Untagged',
};
const LEAD_CATEGORY = {
  PAID_SOCIAL: 'Paid social', PAID_SEARCH: 'Website and search', ORGANIC_SEARCH: 'Website and search',
  DIRECT_TRAFFIC: 'Website and search', AI_REFERRALS: 'Website and search', SOCIAL_MEDIA: 'Other digital',
  EMAIL_MARKETING: 'Other digital', REFERRALS: 'Other digital', OTHER_CAMPAIGNS: 'Other digital',
  OFFLINE: 'Offline',
};
// The Revenue Optimization Lab is a webinar series. HubSpot files its deals
// as a partner ("LAB") and its invitations as marketing email; both are read
// as webinars, so its leads, deals and customers sit in one place.
const customerCategory = r => {
  if (!r.leadSource) return 'Untagged';
  if (/^lab$/i.test(r.leadSource)) return 'Webinars';
  if (r.leadMedium === 'event') return 'Events';
  if (r.leadMedium === 'webinar') return 'Webinars';
  if (r.leadMedium === 'podcast') return 'Podcasts';
  if (r.leadMedium === 'partner or referral') return 'Partners and referrals';
  if (/facebook|instagram|meta/i.test(r.leadSource)) return 'Paid social';
  if (/google|bing|search|website|direct|chatgpt/i.test(r.leadSource)) return 'Website and search';
  return 'Other digital';
};

// A Marketing Monthly value in a category. Leads arrive as HubSpot's Original
// Traffic Source and its drill-down ("PAID_SOCIAL / Facebook"); a contact
// whose drill-down names a webinar or the Revenue Optimization Lab came from
// a webinar invitation and is read as one. Deals arrive as the deal's lead
// source, or its sub-source where one is set ("2025 - Pantheon"), and are
// read the way the waterfall reads that value as a customer's tag.
const ORIGINAL_SOURCE = /^([A-Z][A-Z_]+)(?:\s*\/\s*(.*))?$/;
// Won deals whose close date is in the future: the pipeline's v147 marks
// them as probable renewal placeholders rather than dating them in 3000.
// They are not new business and are left out of every count.
const MARKETING_PLACEHOLDER = /close date in the future|placeholder/i;
// A campaign named for an event or a webinar belongs to it, whatever channel
// HubSpot recorded it under: the 2026 Wealthy Plumber campaign's contacts
// arrived as "other campaign" and "marketing email", and are the event's
// (Hoorah 2026). Campaign drill-downs are matched on their words to the event
// sources in Lead Counts (and the event's year), and to the Webinars tab's
// titles.
function campaignContext(data) {
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const events = [];
  for (const r of data.leadCounts || []) {
    if (leadMediumOf(r.source, r.medium) !== 'event') continue;
    events.push({ source: r.source, words: eventWords(r.source.replace(/^20\d\d\s*-\s*/, '')),
      year: (r.source.match(/^(20\d\d)/) || [])[1] || null, fromCampaign: r.fromCampaign || 0,
      month: r.eventDate ? r.eventDate.slice(0, 7) : null });
  }
  const webinars = (data.webinars || []).map(w => norm(w.webinar)).filter(t => t.length > 12);
  return { events, webinars, norm };
}
function campaignTarget(drill, month, ctx) {
  if (!ctx || !drill) return null;
  const d = String(drill).replace(/^\d{6,}-/, '').trim();
  const merged = Object.entries(SOURCE_MERGE).find(([from]) => from.toLowerCase() === d.toLowerCase());
  const named = merged ? merged[1] : d;
  const words = eventWords(named.replace(/^20\d\d\s*-\s*/, ''));
  const year = (named.match(/^(20\d\d)/) || [])[1] || String(month || '').slice(0, 4);
  const ev = words && ctx.events.find(e => e.words === words && (!e.year || e.year === year));
  // Before the event's month a campaign is promotion, not the event: the 2026
  // Wealthy Plumber list of June and July stays in its own channel, so Hoorah
  // 2026 counts from the event on, as Hoorah 2025 did (Josh, 12 Oct 2026).
  if (ev && ev.month && month && month < ev.month) return null;
  if (ev) return { category: 'Events', source: ev.source, fromCampaign: ev.fromCampaign };
  const dn = ctx.norm(d);
  if (dn.length > 12 && ctx.webinars.some(w => w.startsWith(dn.slice(0, 40)) || dn.startsWith(w.slice(0, 40)))) {
    return { category: 'Webinars' };
  }
  return null;
}

function marketingCategoryOf(value, mediumOf, month = null, ctx = null) {
  const text = String(value || '').trim();
  if (MARKETING_PLACEHOLDER.test(text)) return null;
  if (!text || text === 'UNTAGGED') return 'Untagged';
  const os = text.match(ORIGINAL_SOURCE);
  if (os && LEAD_CATEGORY[os[1]]) {
    if (os[1] !== 'OFFLINE') {
      const target = campaignTarget(os[2], month, ctx);
      if (target) return target.category;
    }
    if (os[1] !== 'OFFLINE' && /webinar|\blab\b/i.test(os[2] || '')) return 'Webinars';
    return LEAD_CATEGORY[os[1]];
  }
  if (DEAL_CATEGORY[text]) return DEAL_CATEGORY[text];
  if (/^webinar\b/i.test(text)) return 'Webinars';
  const medium = mediumOf.get(text) || leadMediumOf(text, /^20\d\d\s*-/.test(text) ? 'event' : null);
  if (medium) return customerCategory({ leadSource: text, leadMedium: medium });
  if (/facebook|instagram|meta/i.test(text)) return 'Paid social';
  if (/google|bing|search|website|direct/i.test(text)) return 'Website and search';
  return 'Partners and referrals';
}

// A Marketing Monthly value as a reader would name it. Form and meeting
// links are grouped, since each is one URL per form or person and names
// nothing a reader can act on; a campaign loses its numeric id.
const ORIGINAL_SOURCE_LABEL = {
  PAID_SOCIAL: 'Paid social', PAID_SEARCH: 'Paid search', ORGANIC_SEARCH: 'Organic search',
  DIRECT_TRAFFIC: 'Direct', AI_REFERRALS: 'AI referral', SOCIAL_MEDIA: 'Organic social',
  EMAIL_MARKETING: 'Marketing email', REFERRALS: 'Referral', OTHER_CAMPAIGNS: 'Other campaign', OFFLINE: 'Offline',
};
function marketingValueLabel(value) {
  const text = String(value || '').trim();
  if (text === 'UNTAGGED') return 'No lead source on the deal';
  const os = text.match(ORIGINAL_SOURCE);
  if (!os || !ORIGINAL_SOURCE_LABEL[os[1]]) return text;
  const head = ORIGINAL_SOURCE_LABEL[os[1]];
  const drill = String(os[2] || '').replace(/^\d{6,}-/, '').trim();
  if (!drill) return head;
  if (/hsforms\.com/i.test(drill)) return `${head}: a HubSpot form link`;
  if (/meetings[\w-]*\.hubspot\.com/i.test(drill)) return `${head}: a HubSpot meeting link`;
  const page = drill.match(/hs-sites[\w-]*\.com\/?(.*)$/i);
  if (page) return `${head}: HubSpot page ${page[1] ? `/${page[1].split('/')[0]}` : ''}`.trim();
  return `${head}: ${drill}`;
}

// How sure the data going in is: the cost, the date and the attribution, not
// how far the result has had time to run. A week-old event with its booth
// fee and travel recorded, a date, and customers its own deals closed reads
// high; a sample of three or a projection says nothing about whether the
// inputs are right. Each reason lowers the level it names; the event takes
// the lowest, and the reasons are shown with the label.
export function eventConfidence(e) {
  const low = [];
  const medium = [];
  const c = e.cost;
  if (c && c.costState === 'absent') low.push(c.travel ? 'a fee was expected and not found, so the cost shown is travel only'
    : 'a fee was expected and not found');
  else if (c && c.costState === 'pending') low.push('no cost found yet');
  else if (!c || c.cost === null || c.cost === undefined) low.push('no cost recorded');
  else {
    if (c.costSource && /modelled/i.test(c.costSource)) medium.push('part of the cost is modelled, not recorded');
    if ((c.travel === null || c.travel === undefined) && !/no cost|nil|booth only/i.test(String(c.costSource || ''))) {
      medium.push('travel not known yet');
    }
  }
  const n = e.paid || 0;
  const v = e.evidence;
  if (n && v && !v.dated) medium.push('no event date, so whether its customers came from it cannot be checked');
  else if (n && v && v.direct / n < 0.5) medium.push(`${n - v.direct} of ${n} customers rest on a tag with no won deal of the event's`);
  const level = low.length ? 'low' : medium.length ? 'medium' : 'high';
  return { level, reasons: [...low, ...medium] };
}

// The same for a marketing source: how sound the spend and the attribution
// behind it are, not how many customers it has or how new they are.
const GENERIC_LABELS = new Set(['Partnerships', 'Referrals', 'Partner', 'No lead source on the deal', 'Other',
  'Digital Marketing', 'Webinar', 'Podcast']);
export function sourceConfidence(t, detail) {
  const low = [];
  const medium = [];
  const n = t.customers || 0;
  if (t.category === 'Untagged') low.push('no source recorded on these customers');
  if (t.won >= 3 * Math.max(n, 1) && n < 10) low.push(`${t.won} won deals against ${n} paying customers, so the deals and the customers are tagged differently`);
  if (t.eventsDirect && t.eventsDirect.credited && t.eventsDirect.direct / t.eventsDirect.credited < 0.6) {
    medium.push(`${t.eventsDirect.credited - t.eventsDirect.direct} of ${t.eventsDirect.credited} event customers rest on a tag with no won deal of the event's`);
  }
  const parts = detail.inside || [];
  if (t.category === 'Webinars' && parts.some(v => v.label === 'LAB' || /\blab\b/i.test(v.label))) {
    medium.push('counts the Revenue Optimization Lab, which HubSpot files as a partner, as webinars');
  }
  const generic = parts.filter(v => GENERIC_LABELS.has(v.label)).reduce((a, v) => a + v.won, 0);
  if (t.category !== 'Untagged' && t.won >= 10 && generic / t.won >= 0.4) {
    medium.push(`${Math.round(generic / t.won * 100)}% of won deals carry a generic label, so which partner or channel is unknown`);
  }
  if (t.hasSpend && (t.category === 'Paid social' || t.category === 'Podcasts')) {
    medium.push('spend split by vendor by hand from QuickBooks, Sep 2025 to Nov 2026, not from the pushed ledger');
  }
  const level = low.length ? 'low' : medium.length ? 'medium' : 'high';
  return { level, reasons: [...low, ...medium] };
}

// Where an event lead stands, read in order; the first that matches wins
// (pipeline brief, hs-v82). A deal existing is the sit: HubSpot does not
// create one without a demo, and no field records a demo otherwise.
export const LEAD_STATES = [
  { key: 'earlier', label: 'Tagged, arrived earlier', note: 'in HubSpot before the event with no deal near it; the event did not produce it' },
  { key: 'predates', label: 'Tagged, deal not near the event', note: 'in HubSpot before the event, with a deal opened well before it or long after; not counted' },
  { key: 'list', label: 'Loaded from a list', note: 'a file loaded into HubSpot, not someone who did something; not counted, as in Lead Counts' },
  { key: 'wonElsewhere', label: 'Won, credited elsewhere', note: 'the deal says won, but in Stripe the customer was won through another source, so the win is not the event\u2019s' },
  { key: 'upsell', label: 'Upsell lead', note: 'already a paying customer, or came through the event\u2019s upsell form or link; watched as an upsell, not counted as a new lead' },
  { key: 'undated', label: 'Undated event', note: 'the event has no date, so before and after cannot be told apart' },
  { key: 'unworked', label: 'Not sat yet', note: 'no deal yet and no setter recorded' },
  { key: 'booked', label: 'Not sat yet, setter recorded', note: 'a setter is recorded and no deal followed' },
  { key: 'lost', label: 'Sat and lost', note: 'a deal exists and did not win' },
  { key: 'sat', label: 'Sat, still open', note: 'a deal exists and has not closed' },
  { key: 'won', label: 'Won', note: 'a deal exists and won, within six months of the event' },
  { key: 'wonLate', label: 'Won after the window', note: 'the deal opened more than six months after the event, so the win is not the event\u2019s' },
];
// An existing contact whose deal opened close to the event is one the event
// re-engaged, and counts (decided 12 Oct 2026): from 45 days before it, the
// pipeline's pre-event window for a direct grade, to 90 days after. A deal
// opened before that window, or long after, is not the event's.
export const REENGAGE_BEFORE_DAYS = 45;
export const REENGAGE_AFTER_DAYS = 90;
// A deal opened after the event, up to 90 days on, counts. One opened in the
// 45 days before counts only when the conversion names the event (its
// meetings link or form): pre-event outreach for it. Before 12 Oct 2026 the
// date alone decided, which credited Pantheon 2026 with deals that came in
// through a Revenue Optimization Lab session and general demo forms.
// A conversion names the event when it carries every distinctive word of the
// source, its first two ("EGIA Epic" for "EGIA Epic Tradeshow"), or its first
// alone when that is a brand rather than a common word ("Lennox" for a Lennox
// Live breakout form with no city). "Home service" is shared by several
// events and guides, so it never matches on its own.
const CONVERSION_FILLER = /^(tradeshow|trade|show|convention|chiirp)$/;
const CONVERSION_COMMON = new Set(['home', 'service', 'system', 'raising', 'wealthy', 'blue', 'build', 'table',
  'zoom', 'business', 'contractor', 'ai', 'digital', 'general', 'demo', 'sales', 'marketing', 'growth', 'pro', 'lb']);
export function conversionNamesEvent(r) {
  const words = eventWords(String(r.source || '').replace(/^20\d\d\s*-\s*/, ''))
    .split(' ').filter(w => w && !CONVERSION_FILLER.test(w));
  if (!words.length || !r.conversion) return false;
  const conv = new Set(eventWords(r.conversion).split(' '));
  if (words.every(w => conv.has(w))) return true;
  if (words.length >= 2 && !(CONVERSION_COMMON.has(words[0]) && CONVERSION_COMMON.has(words[1]))
    && conv.has(words[0]) && conv.has(words[1])) return true;
  return !CONVERSION_COMMON.has(words[0]) && words[0].length >= 4 && conv.has(words[0]);
};
// HubSpot's original source is set once, when the record is made. Offline
// (imports, scans, typed in), direct traffic (a booth QR code, a meetings
// page) and referrals are how an event's contacts arrive; search, social,
// email and campaigns mean the record began with marketing.
export const ORIGINAL_ELSEWHERE = new Set(['ORGANIC_SEARCH', 'PAID_SEARCH', 'PAID_SOCIAL', 'SOCIAL_MEDIA',
  'EMAIL_MARKETING', 'OTHER_CAMPAIGNS']);
export const cameFromElsewhere = r => ORIGINAL_ELSEWHERE.has(r.originalSource);

export function reengaged(r) {
  if (r.afterEvent !== false || !r.dealCreated || !r.eventDate) return false;
  const days = (Date.parse(r.dealCreated) - Date.parse(r.eventDate)) / 86400000;
  if (days >= 0) return days <= REENGAGE_AFTER_DAYS;
  // Before the event, the event's own form or link names it; so does a won
  // deal tagged to it (Riverstone Plumbing, Hoorah 2026: deal opened 20 days
  // before through a webinar, won as a Hoorah deal; Josh, 13 Oct 2026).
  return days >= -REENGAGE_BEFORE_DAYS && (conversionNamesEvent(r) || (r.won === true
    && (!r.wonDealSource || conversionNamesEvent({ source: r.source, conversion: r.wonDealSource }))));
}
// A contact that arrived in a loaded file is not a lead the event produced,
// however soon after it the file was loaded: Pantheon 2025's attendee list of
// 986 went in on 11 Nov 2025 and was counted as new leads until 12 Oct 2026.
// Lead Counts has always left lists out of earned leads; the funnel now does
// too. An existing contact from a list whose deal the event re-engaged still
// counts, since the deal, not the file, is the evidence.
export const loadedFromList = r => r.arrivedAs === 'list';
// Lead states the funnel counts, the Sales tab included.
const SALES_COUNTED = new Set(['won', 'wonLate', 'wonElsewhere', 'lost', 'sat', 'booked', 'unworked', 'undated']);
// A lead's win is the event's only when its deal opened within the win window
// of the event. Event Leads carries no close date, so the deal's opening
// stands in until it does.
export const winInWindow = r => r.won === true && (!r.eventDate || !r.dealCreated
  || (Date.parse(r.dealCreated) - Date.parse(r.eventDate)) / 86400000 <= WIN_WINDOW_MONTHS * 30.5);
const countedLead = r => (r.afterEvent !== false && !loadedFromList(r)) || reengaged(r);
// Whether a lead's company was paying going into the event, or had paid
// before it and stopped. One test for the funnel and for Lead Counts' later
// retargeted leads, so the two cannot count a different lead.
function customerAtEvent(r, x) {
  const going = x && r.eventDate ? mrrGoingInto(x, r.eventDate.slice(0, 7)) : null;
  return going && going.mrr > 0 ? 'paying' : x && x.firstPaid && r.eventDate && x.firstPaid < r.eventDate.slice(0, 7) ? 'former' : null;
}
const upsellLead = row => row.customerAt === 'paying' || (/upsell/i.test(row.conversion || '') && row.customerAt !== 'former');
export function leadState(r) {
  if (r.afterEvent === false && !reengaged(r)) return r.dealCreated ? 'predates' : 'earlier';
  if (r.afterEvent !== false && loadedFromList(r)) return 'list';
  if (r.afterEvent !== false && (!r.eventDate || r.afterEvent === null)) return 'undated';
  const deal = Boolean(r.dealCreated);
  if (!deal) return r.bookedBy ? 'booked' : 'unworked';
  if (r.won === true) return winInWindow(r) ? 'won' : 'wonLate';
  if (r.won === false) return hubspotOpen(r) ? 'sat' : 'lost';
  return 'sat';
}
// A deal Event Leads marks not won that HubSpot shows still open (dated list).
const openDealKeys = new Set(Object.entries(HUBSPOT_OPEN_DEALS).flatMap(([src, names]) => names.map(n => `${src}|${companyKey(n)}`)));
export const hubspotOpen = r => r.won === false && openDealKeys.has(`${r.source}|${companyKey(r.company)}`);

// Per event: the leads it produced and how far they went. A rate is kept
// with its numerator and denominator, and marked thin under ten, so a rate
// on four leads cannot pass for a measurement.
const ratio = (n, d) => ({ n, d, rate: d ? n / d : null, thin: d < 10 });
// One event page asks for the funnel four times over the same figures.
const funnelCache = new WeakMap();
export function eventFunnel(data, roi = eventRoi(data)) {
  if (funnelCache.has(data) && funnelCache.get(data).roi === roi) return funnelCache.get(data).out;
  const out = eventFunnelOf(data, roi);
  funnelCache.set(data, { roi, out });
  return out;
}

function eventFunnelOf(data, roi) {
  const rows = data.eventLeadRows;
  if (!rows || !rows.length) return null;
  // A source is matched to its event the way Lead Counts is (cost rows,
  // aliases), so an event with no paying customer still finds its row.
  // Webinars and podcasts carry a year prefix and are not events.
  const el = eventLeads(data, roi);
  const evByLabel = new Map((roi ? roi.events : []).map(e => [e.label, e]));
  const labelOf = new Map(((el || {}).events || []).map(l => [l.source, evByLabel.get(l.label) || { label: l.label }]));
  for (const e of roi ? roi.events : []) if (e.source && !labelOf.has(e.source)) labelOf.set(e.source, e);
  const bySource = new Map();
  const byCompany = stripeByCompany(data);
  for (const r of rows) {
    if (leadMediumOf(r.source, 'event') !== 'event') continue;
    if (!bySource.has(r.source)) bySource.set(r.source, []);
    const row = { ...r, state: leadState(r) };
    // A lead from a company already paying going into the event, or one that
    // came through the event's upsell form or link, is an upsell lead (Josh,
    // 12 Oct 2026): what that customer paid before, and keeps paying, is not
    // the event's, so it stays out of the new-customer funnel and its wins.
    const counts = !['earlier', 'predates', 'list'].includes(row.state);
    const x = counts && r.company ? byCompany(r.company) : null;
    row.customerAt = customerAtEvent(r, x);
    row.upsellIntent = /upsell/i.test(r.conversion || '');
    if (counts && upsellLead(row)) row.state = 'upsell';
    // Stripe decides a win: a deal marked won whose customer Stripe records as
    // won through another source is not the event's win (ABC Plumbing,
    // Pantheon 2025: won through Powerhouse Consulting).
    // Every won row is checked, an undated event's included.
    const xw = r.won === true && r.company ? (x || byCompany(r.company)) : null;
    const wonSrc = (xw && xw.wonDealSource) || (r.won === true ? r.wonDealSource : null);
    if (wonSrc && !conversionNamesEvent({ source: r.source, conversion: mergeSource(wonSrc) })) {
      row.wonThrough = wonSrc;
      if (row.state === 'won') row.state = 'wonElsewhere';
    }
    bySource.get(r.source).push(row);
  }
  const events = [...bySource].map(([source, list]) => {
    const e = labelOf.get(source) || null;
    const dated = list.some(r => r.eventDate);
    const produced = list.filter(r => r.afterEvent === true && !loadedFromList(r) && r.state !== 'upsell');
    const again = list.filter(r => reengaged(r) && r.state !== 'upsell');
    const base = dated ? [...produced, ...again] : list.filter(r => !loadedFromList(r) && r.state !== 'upsell');
    const loaded = list.filter(r => r.afterEvent !== false && loadedFromList(r));
    const booked = base.filter(r => r.bookedBy).length;
    const sat = base.filter(r => r.dealCreated).length;
    const won = base.filter(r => winInWindow(r) && !r.wonThrough).length;
    const byState = Object.fromEntries(LEAD_STATES.map(s => [s.key, list.filter(r => r.state === s.key).length]));
    return {
      source, label: e ? e.label : source.replace(/^(20\d\d)\s*-\s*(.*)$/, '$2 $1'), event: e && e.cost ? e : null,
      month: e && e.cost ? e.cost.month : null,
      dated, eventDate: (list.find(r => r.eventDate) || {}).eventDate || null,
      tagged: list.length, produced: dated ? produced.length : null, reengaged: dated ? again.length : null,
      // Counted leads whose event tag a later source overwrote.
      retargeted: base.filter(r => r.retargetedTo).length,
      earlier: dated ? byState.earlier + byState.predates : null,
      base: base.length, booked: ratio(booked, base.length), sat: ratio(sat, base.length), won: ratio(won, base.length),
      satToWon: ratio(won, sat), bookedToSat: ratio(base.filter(r => r.bookedBy && r.dealCreated).length, booked),
      wonDealAmount: base.filter(r => winInWindow(r) && !r.wonThrough).reduce((t, r) => t + (r.wonMrr || 0), 0),
      byState, leads: list,
      // Loaded from a list after the event (or at an undated one): not
      // counted, but their deals are said so nothing is hidden.
      loaded: { n: loaded.length, deals: loaded.filter(r => r.dealCreated).length,
        won: loaded.filter(r => r.won === true).length },
      // Three signals a reader weighs, never merged into one score: already
      // in HubSpot before the event (re-engaged), first came in through
      // marketing rather than the event, and a company already a prospect.
      signals: { before: dated ? again.length : null,
        elsewhere: base.filter(r => cameFromElsewhere(r)).length,
        prospect: base.filter(r => r.dealsBefore > 0).length,
        known: base.filter(r => r.dealsBefore !== null).length },
      // How the counted leads came in: through the event's own link or form,
      // through something else, or with no conversion recorded.
      conv: { own: base.filter(r => r.conversion && conversionNamesEvent(r)).length,
        other: base.filter(r => r.conversion && !conversionNamesEvent(r)).length,
        none: base.filter(r => !r.conversion).length },
    };
  }).sort((a, b) => String(b.month || b.eventDate || '').localeCompare(String(a.month || a.eventDate || '')) || a.label.localeCompare(b.label));
  // Totals from the classified rows, so upsell leads stay out of them too.
  const kept = events.flatMap(e => e.leads);
  const isUpsell = r => r.state === 'upsell';
  const recent = kept.filter(r => !isUpsell(r) && ((r.afterEvent === true && !loadedFromList(r)) || reengaged(r)));
  return {
    events,
    totals: { tagged: kept.length, produced: kept.filter(r => !isUpsell(r) && r.afterEvent === true && !loadedFromList(r)).length,
      upsell: kept.filter(isUpsell).length,
      loaded: kept.filter(r => r.afterEvent !== false && loadedFromList(r)).length,
      reengaged: kept.filter(r => !isUpsell(r) && reengaged(r)).length,
      earlier: kept.filter(r => r.afterEvent === false && !reengaged(r)).length,
      undated: kept.filter(r => !r.eventDate).length,
      // Booked, sat and won are the sums of the events' own rows, undated
      // events included, so the Events and Sales tabs give one number.
      booked: events.reduce((t, e) => t + e.booked.n, 0), sat: events.reduce((t, e) => t + e.sat.n, 0),
      won: events.reduce((t, e) => t + e.won.n, 0) },
    // How often the setter field is filled, on leads the events produced.
    setterFill: ratio(recent.filter(r => r.bookedBy).length, recent.length),
  };
}

// Upsells (12 Oct 2026). An existing customer, paying the month before the
// event, whose contact came in through the event's own form or meetings link
// (an "upsell" form most plainly) and whose MRR is higher at the end of the
// win window than before the event. A tag alone is not enough, as for new
// customers. What is credited is the increase, less what the book's usual
// expansion would have added anyway, and the contribution on it at the
// account's own margin each month. Shown beside the event's return, never
// folded into it: the evidence is a form, and the company is matched to Stripe
// by name until Event Leads carries a Stripe id.
const upsellCache = new WeakMap();
export function bookExpansionRate(data) {
  // Monthly expansion of customers paying in both months, over the twelve
  // months to the last closed month: the drift an upsell has to beat.
  const last = data.lastMonth;
  if (!last) return 0;
  const from = monthAdd(last, -12);
  const by = new Map();
  for (const c of data.customers) {
    if (c.month <= from || c.month > last) continue;
    if (!by.has(c.id)) by.set(c.id, new Map());
    by.get(c.id).set(c.month, c.eopMrr || 0);
  }
  let base = 0;
  let up = 0;
  for (const months of by.values()) {
    for (const [m, v] of months) {
      const prev = months.get(monthAdd(m, -1));
      if (!(prev > 0) || !(v > 0)) continue;
      base += prev;
      if (v > prev) up += v - prev;
    }
  }
  return base ? up / base : 0;
}

export function eventUpsells(data, roi = eventRoi(data)) {
  if (upsellCache.has(data) && upsellCache.get(data).roi === roi) return upsellCache.get(data).out;
  const f = eventFunnel(data, roi);
  if (!f) return null;
  const by = stripeByCompany(data);
  const last = data.lastMonth;
  const rate = bookExpansionRate(data);
  const rowsOf = new Map();
  for (const c of data.customers) {
    if (!rowsOf.has(c.id)) rowsOf.set(c.id, new Map());
    rowsOf.get(c.id).set(c.month, c);
  }
  const contribOf = new Map();
  for (const r of eventContributionRows(accountServeCost(data, { lapsedCarry: true }))) {
    if (!contribOf.has(r.id)) contribOf.set(r.id, new Map());
    contribOf.get(r.id).set(r.month, r);
  }
  const events = [];
  for (const ev of f.events) {
    if (!ev.eventDate) continue;
    const month = ev.eventDate.slice(0, 7);
    const seen = new Map();
    const unmatched = [];
    const former = [];
    for (const r of ev.leads) {
      if (!r.company || !r.conversion || !(conversionNamesEvent(r) || r.upsellIntent)) continue;
      if (['earlier', 'predates', 'list'].includes(r.state)) continue;
      const m = by(r.company);
      if (!m) { if (r.upsellIntent) unmatched.push({ company: r.company, conversion: r.conversion }); continue; }
      if (seen.has(m.id)) continue;
      const months = rowsOf.get(m.id);
      const going = mrrGoingInto(m, month);
      if (!going || !(going.mrr > 0)) {
        if (m.firstPaid && m.firstPaid < month && !former.some(f => f.id === m.id)) {
          former.push({ id: m.id, name: m.name, url: m.url, conversion: r.conversion, lastPaid: m.last, mrrNow: m.mrrNow });
        }
        continue;
      }
      const baseMrr = going.mrr;
      // An event newer than the data is watched from its baseline: nothing
      // after it has closed yet, so the change is not measured.
      const watching = last < month;
      const end = watching ? going.month : [monthAdd(month, WIN_WINDOW_MONTHS), last].sort()[0];
      let endRow = null;
      if (!watching) for (let k = monthDiff(month, end); k >= 0 && !endRow; k -= 1) endRow = months.get(monthAdd(month, k)) || null;
      const endMrr = watching ? baseMrr : endRow && endRow.active ? endRow.eopMrr || 0 : 0;
      const elapsed = watching ? 0 : monthDiff(month, end) + 1;
      const expected = baseMrr * rate * elapsed;
      // Contribution on the MRR above the pre-event level, month by month,
      // at the share that month's contribution is of its revenue.
      let extra = 0;
      let extraContribution = 0;
      for (let k = 0; k < elapsed; k += 1) {
        const mo = monthAdd(month, k);
        const row = months.get(mo);
        const add = row && row.active ? Math.max(0, (row.eopMrr || 0) - baseMrr) : 0;
        if (!add) continue;
        extra += add;
        const cr = contribOf.get(m.id) && contribOf.get(m.id).get(mo);
        if (cr && cr.revenue > 0) extraContribution += add * (cr.contribution / cr.revenue);
      }
      seen.set(m.id, { id: m.id, name: m.name, url: m.url, how: m.how, conversion: r.conversion, watching, baseMonth: going.month,
        upsellForm: /upsell/i.test(r.conversion), baseMrr, endMrr, endMonth: endRow ? endRow.month : end,
        added: endMrr - baseMrr, expected, extra, extraContribution, elapsed,
        windowDone: monthDiff(month, last) >= WIN_WINDOW_MONTHS });
    }
    const list = [...seen.values()].sort((a, b) => b.added - a.added || b.baseMrr - a.baseMrr);
    if (!list.length && !unmatched.length && !former.length) continue;
    const grew = list.filter(x => x.added > 0);
    const added = grew.reduce((t, x) => t + x.added, 0);
    const expected = grew.reduce((t, x) => t + x.expected, 0);
    // Credited: the share of the contribution on the increase that beats the
    // book's drift.
    const credited = grew.reduce((t, x) => t + x.extraContribution * Math.max(0, x.added - x.expected) / x.added, 0);
    events.push({ label: ev.label, source: ev.source, month, existing: list.length,
      upsellForm: list.filter(x => x.upsellForm).length, grew: grew.length,
      fell: list.filter(x => x.added < 0).length, added, expected, credited,
      windowDone: monthDiff(month, last) >= WIN_WINDOW_MONTHS, watching: last < month,
      baseMrr: list.reduce((t, x) => t + x.baseMrr, 0), rows: list, unmatched, former });
  }
  const out = { rate, events, byLabel: new Map(events.map(e => [e.label, e])) };
  upsellCache.set(data, { roi, out });
  return out;
}

// The attribution audit (ATTRIBUTION.md): every rule, checked against what the
// site actually computed, on every push. The Events tab shows the result and
// scripts/audit_attribution.mjs runs it in GitHub. A failure means a rule and
// a figure disagree, never a judgement call.
export function attributionAudit(data) {
  const checks = [];
  const check = (id, rule, failures, detail = '') => checks.push({ id, rule, pass: failures.length === 0,
    failures: failures.slice(0, 8), count: failures.length, detail });
  const roi = eventRoi(data);
  const f = eventFunnel(data, roi);
  const wonDeal = new Map();
  const setAt = new Map();
  for (const c of data.customers) {
    if (c.wonDealSource && !wonDeal.has(c.id)) wonDeal.set(c.id, mergeSource(c.wonDealSource));
    if (c.leadSetAt && !setAt.has(c.id)) setAt.set(c.id, c.leadSetAt);
  }
  const listDays = new Map();
  for (const r of data.eventLeadRows || []) {
    if (r.arrivedAs === 'list' && r.created) listDays.set(`${r.source}|${r.created.slice(0, 10)}`,
      (listDays.get(`${r.source}|${r.created.slice(0, 10)}`) || 0) + 1);
  }
  const names = (src, w) => conversionNamesEvent({ source: src, conversion: w });
  const credited = [];
  for (const e of roi.events) {
    if (e.upcoming || !e.month || !e.source) continue;
    for (const x of e.customerRows || []) if (x.firstPaid) credited.push({ e, x });
  }
  // Revenue (1.3).
  check('credit-window', `Every credited customer first paid from the event month to ${WIN_WINDOW_MONTHS} months after (win-backs from the event month)`,
    credited.filter(({ e, x }) => !x.winback && (x.firstPaid < e.month || monthDiff(e.month, x.firstPaid) > WIN_WINDOW_MONTHS))
      .map(({ e, x }) => `${e.label}: ${x.name} first paid ${x.firstPaid}`));
  check('credit-not-elsewhere', 'No credited customer was won through another source',
    credited.filter(({ e, x }) => wonDeal.has(x.id) && !names(e.source, wonDeal.get(x.id)))
      .map(({ e, x }) => `${e.label}: ${x.name} won through ${wonDeal.get(x.id)}`));
  check('credit-tag-evidence', 'A customer credited on the tag alone was tagged by the month after the event, not on a list-import day',
    credited.filter(({ e, x }) => {
      if (x.credit === 'direct' || (wonDeal.has(x.id) && names(e.source, wonDeal.get(x.id)))) return false;
      const set = setAt.get(x.id);
      return set && (set.slice(0, 7) > monthAdd(e.month, 1) || (listDays.get(`${e.source}|${set.slice(0, 10)}`) || 0) >= 20);
    }).map(({ e, x }) => `${e.label}: ${x.name} tagged ${setAt.get(x.id)}`));
  check('credit-company-once', 'Each event counts a company once, across both Stripe environments and grouped accounts',
    roi.events.filter(e => !e.upcoming && (e.customerRows || []).length).filter(e => {
      const names = new Set(e.customerRows.filter(x => x.firstPaid).map(x => customerKey(x.id, x.name)));
      return e.paid !== names.size;
    }).map(e => `${e.label}: ${e.paid} counted`));
  check('credit-default-rule', `Every figure uses the default credit rule (${DEFAULT_CREDIT_RULE})`,
    (() => {
      const explicit = eventRoi(data, { creditRule: DEFAULT_CREDIT_RULE });
      const a = roi.events.map(e => `${e.label}:${e.paid}`).join('|');
      const b = explicit.events.map(e => `${e.label}:${e.paid}`).join('|');
      return a === b ? [] : ['eventRoi without options differs from the default rule'];
    })());
  if (f) {
    const all = f.events.flatMap(e => e.leads.map(r => ({ e, r })));
    const base = f.events.flatMap(e => {
      const set = new Set();
      return e.leads.filter(r => SALES_COUNTED.has(r.state) && !set.has(r)).map(r => ({ e, r }));
    });
    // Leads (1.1).
    check('leads-no-list', 'No contact that arrived in a loaded list is counted as a lead, unless the event re-engaged its deal',
      base.filter(({ r }) => loadedFromList(r) && !reengaged(r)).map(({ e, r }) => `${e.label}: ${r.company || 'no company'}`));
    check('leads-no-backtag', 'No contact HubSpot held before the event is counted, unless its deal opened near the event',
      base.filter(({ r }) => r.afterEvent === false && !reengaged(r)).map(({ e, r }) => `${e.label}: ${r.company || 'no company'}`));
    check('leads-upsell-apart', 'No upsell lead (already paying, or through the upsell form) is counted as a new lead',
      base.filter(({ r }) => r.customerAt === 'paying').map(({ e, r }) => `${e.label}: ${r.company || 'no company'}`));
    // Wins (1.2).
    const byCo = stripeByCompany(data);
    check('wins-stripe', 'No win Stripe credits to another source is counted as the event\u2019s',
      f.events.filter(e => {
        const counted = e.leads.filter(r => SALES_COUNTED.has(r.state) && r.state !== 'upsell'
          && (e.dated ? (r.afterEvent === true && !loadedFromList(r)) || reengaged(r) : !loadedFromList(r)));
        const expected = counted.filter(r => {
          if (r.won !== true || !winInWindow(r)) return false;
          const m = r.company ? byCo(r.company) : null;
          return !(m && m.wonDealSource && !names(r.source, mergeSource(m.wonDealSource)));
        }).length;
        return e.won && e.won.n !== expected;
      }).map(e => `${e.label}: ${e.won.n} counted`));
    check('wins-window', `No win whose deal opened more than ${WIN_WINDOW_MONTHS} months after the event is counted`,
      all.filter(({ r }) => r.state === 'won' && !winInWindow(r)).map(({ e, r }) => `${e.label}: ${r.company || 'no company'}`));
    check('leads-totals', 'The Events tab totals are the sum of its events',
      (() => {
        const sum = k => f.events.reduce((t, e) => t + (e[k] || 0), 0);
        const out = [];
        for (const k of ['booked', 'sat', 'won']) {
          const s2 = f.events.reduce((t, e) => t + e[k].n, 0);
          if (f.totals[k] !== s2) out.push(`${k} ${f.totals[k]} against ${s2}`);
        }
        if (f.totals.produced !== sum('produced')) out.push(`new leads ${f.totals.produced} against ${sum('produced')}`);
        if (f.totals.reengaged !== sum('reengaged')) out.push(`re-engaged ${f.totals.reengaged} against ${sum('reengaged')}`);
        return out;
      })());
    check('leads-match-lead-counts', 'Every dated event\u2019s arrivals after it (not lists) agree with Lead Counts\u2019 earned_after_event within 10%',
      (() => {
        const out = [];
        for (const lc of data.leadCounts || []) {
          if (!lc.eventDate || lc.earnedAfter === null || lc.earnedAfter === undefined) continue;
          const ev = f.events.find(e => e.source === lc.source);
          if (!ev) continue;
          const ours = ev.leads.filter(r => r.afterEvent === true && !loadedFromList(r)).length;
          if (Math.abs(ours - lc.earnedAfter) > Math.max(3, 0.1 * Math.max(ours, lc.earnedAfter))) out.push(`${ev.label}: ${ours} against ${lc.earnedAfter}`);
        }
        return out;
      })());
    // Sales shares the funnel (one implementation per number).
    const sales = salesReport(data);
    check('sales-matches-events', 'The Sales tab counts the same event leads and sales as the Events tab',
      [...(sales && sales.counted !== base.length ? [`leads: Sales ${sales.counted} against Events ${base.length}`] : []),
       ...(sales && sales.totals && sales.totals.wins !== f.totals.won ? [`sales: Sales ${sales.totals.wins} against Events ${f.totals.won}`] : [])]);
  }
  // Upsells (1.4).
  const up = eventUpsells(data, roi);
  if (up) {
    check('upsell-not-new', 'No upsell customer is also credited to the same event as a new customer',
      up.events.flatMap(u => {
        const e = roi.events.find(x => x.label === u.label);
        const ids = new Set(e ? e.broughtIds : []);
        return u.rows.filter(r => ids.has(r.id)).map(r => `${u.label}: ${r.name}`);
      }));
    check('upsell-baseline', 'Every upsell was paying going into the event, and is credited no more than the contribution on its increase',
      up.events.flatMap(u => [
        ...u.rows.filter(r => !(r.baseMrr > 0)).map(r => `${u.label}: ${r.name} had no MRR going in`),
        ...(u.credited > u.rows.reduce((t, r) => t + (r.extraContribution || 0), 0) + 0.01 ? [`${u.label}: credited above the increase`] : []),
      ]));
  }
  // The funnel ends on Closed deals: leads at least sat, sat at least won,
  // and won equal to Closed deals, on every event (Josh, 20 Oct 2026).
  {
    const fAll = eventFunnel(data, roi); const byAll = stripeByCompany(data);
    check('funnel-ends-on-closed', 'Every event’s funnel runs leads ≥ sat ≥ won, and won equals its Closed deals',
      roi.events.flatMap(e => { const k = eventCardFigures(data, roi, e, fAll, byAll);
        return k.demosSat > k.leads || k.closedWon > k.demosSat || k.wonFromLeads !== k.closedWon
          ? [`${e.label}: ${k.leads} leads, ${k.demosSat} sat, ${k.wonFromLeads} won, ${k.closedWon} closed`] : []; }));
  }
  // No guess on an event still ahead: its fee comes from the tab, the Event
  // Hub or a bill, and estimated travel names confirmed attendees.
  check('no-guess-ahead', 'No event still ahead carries a guessed fee, or estimated travel without confirmed attendees',
    roi.events.filter(e => e.cost && e.month && e.month > data.lastMonth).flatMap(e => {
      const c = e.cost; const out = [];
      if (c.decided && c.decision && (c.decision.estimate || c.decision.confidence === 'weak')) out.push(`${e.label}: fee is a guess`);
      if (c.travelDecision && c.travelDecision.estimate && !(c.travelDecision.attendees && c.travelDecision.attendees.length)) out.push(`${e.label}: travel estimated with no confirmed attendees`);
      if (c.costSource === 'modelled') out.push(`${e.label}: cost is modelled`);
      return out;
    }).concat(EVENT_FEE_DECISIONS.filter(d => (d.estimate || d.confidence === 'weak') && roi.events.some(e => e.label === d.event && e.month > data.lastMonth))
      .map(d => `${d.event}: a guessed fee decision is on file`))
      .concat(Object.entries(EVENT_TRAVEL_DECISIONS).filter(([name, d]) => d.estimate && !(d.attendees && d.attendees.length)
        && roi.events.some(e => e.label === name && e.month > data.lastMonth))
      .map(([name]) => `${name}: estimated travel with no confirmed attendees is on file`)));
  // Each event's money and churn agree with themselves across the page (Josh,
  // 2 Nov 2026: BDR Spark 2026's card read $23.6k and its chart $16k, and its
  // churn read 5 of 5 left with two still paying).
  {
    const reports = eventReports(data);
    const pbOf = new Map(reports.payback.map(p => [p.label, p]));
    const fAll = eventFunnel(data, roi); const byAll = stripeByCompany(data);
    const held = roi.events.filter(e => !e.upcoming && e.month && (e.customerRows || []).length);
    const ledgers = new Map(held.map(e => [e.label, eventCustomerLedger(data, e, eventCardFigures(data, roi, e, fAll, byAll))]));
    const cashOf = e => { const l = ledgers.get(e.label); return l.running.length ? l.running[l.running.length - 1] : 0; };
    check('revenue-agrees', 'Every event’s Revenue card equals the total of its month-by-month payment grid',
      held.filter(e => Math.abs((e.collected || 0) - cashOf(e)) > 1)
        .map(e => `${e.label}: card ${Math.round(e.collected || 0)}, grid ${Math.round(cashOf(e))}`));
    check('chart-agrees', 'Every payback chart ends on the contribution in Net so far, and contribution is never above the revenue collected',
      held.flatMap(e => {
        const p = pbOf.get(e.label); if (!p) return [];
        const last = p.actualPath.length ? p.actualPath[p.actualPath.length - 1] : 0;
        return [...(Math.abs(last - p.soFar) > 1 ? [`${e.label}: chart ends ${Math.round(last)}, Net so far uses ${Math.round(p.soFar)}`] : []),
          ...(p.soFar > cashOf(e) + 1 ? [`${e.label}: contribution ${Math.round(p.soFar)} above revenue ${Math.round(cashOf(e))}`] : [])];
      }));
    const liveLast = new Map();
    const nameOf = new Map();
    for (const c of data.customers) {
      if (c.name && !nameOf.has(c.id)) nameOf.set(c.id, c.name);
      if (c.active && (!liveLast.has(c.id) || c.month > liveLast.get(c.id))) liveLast.set(c.id, c.month);
    }
    // Per customer as the page counts them (a company, or a grouped account).
    check('churn-believable', 'No event counts more customers as left than it has customers who stopped paying for good',
      reports.payback.filter(p => p.churn).flatMap(p => {
        const e = roi.events.find(x => x.label === p.label);
        const last = new Map();
        for (const id of e.broughtIds) {
          if (!liveLast.has(id)) continue;
          const k = customerKey(id, nameOf.get(id));
          if (!last.has(k) || liveLast.get(id) > last.get(k)) last.set(k, liveLast.get(id));
        }
        const gone = [...last.values()].filter(m => m < data.lastMonth).length;
        return p.churn.observed > gone ? [`${p.label}: ${p.churn.observed} left of ${last.size}, ${gone} stopped for good`] : [];
      }));
    const sc = eventScorecard(data, reports);
    check('same-figure-everywhere', 'The scorecard, the Events tab and each event page show the same leads, closed deals and 12-month ROI',
      sc.rows.flatMap(x => {
        const e = roi.events.find(y => y.label === x.label); const k = eventCardFigures(data, roi, e, fAll, byAll); const p = pbOf.get(x.label);
        const out = [];
        if (!k.leads || Math.abs(x.costPerLead - e.spend / k.leads) > 0.5) out.push(`${x.label}: cost per lead on ${k.leads} leads differs`);
        if (k.leads && Math.abs(x.leadToWon - k.closedWon / k.leads) > 1e-9) out.push(`${x.label}: lead to won on ${k.closedWon} closed differs`);
        if (p && x.roi12 !== p.roi12) out.push(`${x.label}: 12-month ROI differs`);
        return out;
      }));
    check('not-scored-too-soon', 'No event held in the last month of data is scored or ranked: its cost is settling and its leads may not be in',
      sc.rows.filter(x => x.month && x.month >= data.lastMonth).map(x => `${x.label} (${x.month}) is scored`));
  }
  return { checks, passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).length };
}

// One row per past event: what its inputs and results look like, so a range
// of events can be audited in one table (Events tab, "Event audit"). Each
// check reads ok, a gap, or a problem; the reasons say what is wrong.
export function eventAuditRows(data) {
  const roi = eventRoi(data);
  const f = eventFunnel(data, roi);
  const by = stripeByCompany(data);
  const lcBy = new Map((data.leadCounts || []).map(l => [l.source, l]));
  const last = data.lastMonth;
  const rows = [];
  for (const e of roi.events) {
    if (!e.cost || !e.month || e.upcoming || e.month > last) continue;
    const c = e.cost;
    const fe = f ? f.events.find(x => x.label === e.label || x.source === e.source) : null;
    const lc = (e.source && lcBy.get(e.source)) || (fe && lcBy.get(fe.source)) || null;
    const counted = fe ? fe.leads.filter(l => SALES_COUNTED.has(l.state)) : [];
    const problems = [];
    const gaps = [];
    // Cost
    const cost = c.costState === 'settling' ? 'settling' : c.costState ? 'gap'
      : (c.sponsor === null || c.sponsor === undefined) ? 'gap' : 'ok';
    if (c.costState && c.costState !== 'settling') problems.push(`cost ${c.costState}`);
    if (c.sponsor === null || c.sponsor === undefined) problems.push('no fee recorded');
    // Date and source
    const dated = Boolean((lc && lc.eventDate) || (fe && fe.dated) || e.eventDate);
    const tagged = Boolean(e.source || fe);
    // No date matters only where something was tagged to the event: without
    // a date its contacts cannot be split into before and after.
    if (!dated && tagged && !e.eventDate) problems.push('no event date');
    if (!tagged && !e.presence) gaps.push(e.conflict || 'never measured: no contact or customer was tagged to it');
    // Leads against Lead Counts
    let leadsCheck = '–';
    if (fe && lc && fe.dated && lc.earnedAfter !== null && lc.earnedAfter !== undefined) {
      const ours = fe.leads.filter(x => x.afterEvent === true && !loadedFromList(x)).length;
      const ok = Math.abs(ours - lc.earnedAfter) <= Math.max(3, 0.1 * Math.max(ours, lc.earnedAfter));
      leadsCheck = ok ? 'ok' : 'problem';
      if (!ok) problems.push(`new leads ${ours} against Lead Counts ${lc.earnedAfter}`);
    }
    if (fe && counted.length === 0 && monthDiff(e.month, last) >= 1) gaps.push('no leads counted at all');
    // Customers and wins
    const credited = (e.customerRows || []).filter(x => x.firstPaid);
    const leadIds = new Set(counted.map(l => l.company && by(l.company)).filter(Boolean).map(x => x.id));
    const weakNoRow = credited.filter(x => x.credit !== 'direct' && !leadIds.has(x.id));
    // A credited customer with no Event Leads row is not a gap: the customer
    // is paying and tagged, and nothing on our side fills the missing row
    // (Josh, 13 Oct 2026).
    const wins = counted.filter(l => l.won === true && winInWindow(l) && !l.wonThrough);
    const winsUnmatched = wins.filter(l => !(l.company && by(l.company)));
    // Every won lead with a paying Stripe account is matched (13 Oct 2026), so
    // the rest won a deal and have not paid: a question for sales.
    if (winsUnmatched.length) gaps.push(`${winsUnmatched.length} won deal${winsUnmatched.length === 1 ? '' : 's'} with no Stripe payment yet`);
    const elsewhere = counted.filter(l => l.state === 'wonElsewhere');
    // People
    const setters = counted.filter(l => setterOf(l)).length;
    const deals = counted.filter(l => l.dealCreated);
    const owners = deals.filter(l => l.demoedBy).length;
    // A blank setter is not a gap: where the form names no rep and HubSpot has
    // none, there is nothing to fill (Josh, 13 Oct 2026). The share stays on
    // the row for the Sales tab.
    rows.push({ label: e.label, month: e.month, spend: e.spend, cost, dated, leadsCheck,
      leads: fe ? (fe.dated ? fe.produced : fe.base) : 0, customers: e.paid,
      direct: e.evidence ? e.evidence.direct : 0, tagOnly: e.evidence ? e.evidence.tagOnly : 0,
      wins: wins.length, winsMatched: wins.length - winsUnmatched.length, wonElsewhere: elsewhere.length,
      setterShare: counted.length ? setters / counted.length : null, ownerShare: deals.length ? owners / deals.length : null,
      net: e.net, problems, gaps, presence: e.presence,
      status: problems.length ? 'problem' : gaps.length ? 'gap' : 'ok' });
  }
  return rows.sort((a, b) => b.month.localeCompare(a.month) || a.label.localeCompare(b.label));
}

// The events summary for an executive (Events summary tab): every number is
// a roll-up of the same event figures the Events tab shows, over a range of
// event months. Revenue is Stripe's, cost is QuickBooks', and the funnel is
// the Event Leads funnel; nothing is computed a second way here.
// The counts behind an event page's headline cards, shared with the Events
// summary so the two always agree (Josh, 14 Oct 2026). A demo is booked when
// the lead booked through a meetings link, has a setter or reached a deal;
// closed deals are the customers Stripe bills plus won deals not billed yet.
export function eventCardFigures(data, roi, e, f = eventFunnel(data, roi), byCo = stripeByCompany(data)) {
  const fe = f ? f.events.find(x => x.source === e.source || x.label === e.label) : null;
  const leads = fe ? fe.leads.filter(l => ['won', 'wonLate', 'wonElsewhere', 'lost', 'sat', 'booked', 'unworked', 'undated'].includes(l.state)) : [];
  const credited = new Set((e.customerRows || []).map(x => x.id));
  const wonLeadsNotBilled = leads.filter(l => l.state === 'won' && !(l.company && byCo(l.company)
    && credited.has(byCo(l.company).id)));
  const notBilled = new Set(wonLeadsNotBilled.map(l => l.company || l));
  // HubSpot wins with no lead row and no Stripe customer credited here yet.
  const known = new Set([...leads.map(l => companyKey(l.company)), ...(e.customerRows || []).map(x => companyKey(x.name))]);
  const extraWins = HUBSPOT_EVENT_WINS.filter(w => w.source === e.source
    && !known.has(companyKey(w.company)) && !(byCo(w.company) && credited.has(byCo(w.company).id)));
  for (const w of extraWins) notBilled.add(w.company);
  const wonNotBilled = notBilled.size;
  // The funnel is leads, then sat, then won, and won is the Closed deals
  // count (Josh, 20 Oct 2026): every company the event won is one of its
  // leads and sat a demo, so a customer won from a contact HubSpot already
  // held, or whose contact carries no event tag (Edison Electric at
  // CertainPath Spring Expo), is added to leads and sat as a known prospect
  // won: a new customer, not an upsell. HubSpot opens a deal only once a demo is held, so
  // there is no booked stage.
  const custOf = l => (l.company && byCo(l.company) ? byCo(l.company).id : null);
  const leadCust = new Map(); for (const l of leads) { const id = custOf(l); if (id && !leadCust.has(id)) leadCust.set(id, l); }
  // Counted by company, as Closed deals is: a company with an account in
  // each Stripe environment is one win (Sierra Pacific, Lennox Live Anaheim).
  const payingCo = new Map();
  for (const x of (e.customerRows || []).filter(y => y.firstPaid)) {
    const key = customerKey(x.id, x.name);
    if (!payingCo.has(key)) payingCo.set(key, []);
    payingCo.get(key).push(x.id);
  }
  const leadOfCo = ids => ids.map(id => leadCust.get(id)).find(Boolean) || null;
  const coLeads = [...payingCo.values()].map(leadOfCo);
  const outsideLeads = coLeads.filter(l => !l).length + extraWins.length;
  const notBilledLeads = [...new Map(wonLeadsNotBilled.map(l => [l.company || l, l])).values()];
  const closedWon = (e.paid || 0) + wonNotBilled;
  const wonLeads = [...coLeads.filter(Boolean), ...notBilledLeads];
  // Every demo sat ends in exactly one place, so the Sat bar splits without a
  // remainder (Josh, 20 Oct 2026: the sat numbers did not add up): won here,
  // lost, still open, another contact at a company it won (sat counts
  // contacts, won counts companies), won through another source, or won too
  // long after the event to count.
  const wonSet = new Set(wonLeads);
  const wonCos = new Set(wonLeads.map(l => companyKey(l.company)).filter(Boolean));
  const satLeads = leads.filter(l => l.dealCreated || wonSet.has(l));
  const satSplit = { won: outsideLeads, lost: 0, open: 0, sameCompany: 0, elsewhere: 0, late: 0 };
  for (const l of satLeads) {
    if (wonSet.has(l)) satSplit.won += 1;
    else if (l.company && wonCos.has(companyKey(l.company))) satSplit.sameCompany += 1;
    else if (l.state === 'wonElsewhere') satSplit.elsewhere += 1;
    else if (l.won === true) satSplit.late += 1;
    else if (l.won === false && !hubspotOpen(l)) satSplit.lost += 1;
    else satSplit.open += 1;
  }
  return {
    extraWins,
    newLeads: leads.length,
    wonOutsideLeads: outsideLeads,
    // Leads and sat include every win, so the funnel always ends on Closed deals.
    leads: leads.length + outsideLeads,
    demosSat: satLeads.length + outsideLeads,
    satSplit,
    wonFromLeads: closedWon,
    wonNotBilled,
    closedWon,
    closedLost: satSplit.lost,
    stillOpen: satSplit.open,
    leadRows: leads,
    // Who each closed deal is, for the customers table: paying customers
    // found among the leads are new leads, the rest known prospects.
    leadCustomerIds: [...leadCust.keys()],
    leadByCustomer: leadCust,
    // The lead behind each closed deal found among the leads, one per company.
    wonLeads,
    notBilledRows: [
      ...notBilledLeads.map(l => ({ name: l.company || 'A lead with no company',
        origin: 'new', link: l.companyLink || null, opened: l.dealCreated || null,
        soFar: data.monthToDate ? data.monthToDate.byName.get(companyKey(l.company)) || null : null,
        won: Object.entries(HUBSPOT_WON_DATES).find(([name]) => companyKey(name) === companyKey(l.company))?.[1] || null })),
      ...extraWins.map(w => ({ name: w.company, origin: 'known', link: null,
        won: w.closed || null })),
    ],
  };
}

// One event's closed deals as a ledger, for its page (Josh, 20 Oct 2026):
// where each customer came from, when it started and stopped paying, and
// what Stripe collected from it each month from the event's month, with the
// running total against the cost. The end date is Stripe's subscription end
// where the customer has left; without one, the last month it paid.
export function eventCustomerLedger(data, e, card) {
  const fromLead = new Set(card.leadCustomerIds || []);
  const life = new Map((data.lifetimeRecords || []).map(r => [r.id, r]));
  const months = [];
  if (e.month && !e.upcoming && data.lastMonth) for (let m = e.month; m <= data.lastMonth; m = monthAdd(m, 1)) months.push(m);
  let rows = (e.customerRows || []).filter(x => x.firstPaid).map(x => {
    const cash = new Map((x.months || []).map(r => [r.month, r.cash]));
    const paid = (x.months || []).filter(r => r.cash > 0).map(r => r.month);
    const rec = life.get(x.id);
    const stripeEnd = rec && String(rec.status || '').toLowerCase() === 'churned' && rec.end ? rec.end : null;
    const end = x.live ? null : stripeEnd || (paid.length ? paid[paid.length - 1] : null);
    const endMonth = end ? end.slice(0, 7) : null;
    return {
      id: x.id, name: x.name, origin: fromLead.has(x.id) ? 'new' : 'known', credit: x.credit || null,
      winback: x.winback, firstPaid: x.firstPaid, live: x.live, end, endFrom: x.live ? null : stripeEnd ? 'stripe' : 'last paid',
      // The first month with a subscription (MRR), which can come after the
      // first payment where fees came first (Dash Heating, BDR Spark 2026).
      firstMrr: ((x.months || []).find(r => r.mrr > 0) || {}).month || null,
      // When the deal closed, as near as the data has it (Josh, 20 Oct 2026):
      // the Stripe subscription's start date, and the day its deal opened.
      started: rec && /^\d{4}-\d{2}-\d{2}$/.test(rec.start || '') ? rec.start : null,
      dealOpened: card.leadByCustomer && card.leadByCustomer.get(x.id) ? card.leadByCustomer.get(x.id).dealCreated || null : null,
      mrrNow: x.mrrNow, collected: x.collected, contribution: x.contribution,
      lag: e.month ? monthDiff(e.month, x.firstPaid) : null,
      cells: months.map(m => (endMonth && m > endMonth && !(cash.get(m) > 0) ? null : cash.get(m) || 0)),
    };
  });
  // One company with an account in each Stripe environment is one closed
  // deal (Sierra Pacific, Lennox Live Anaheim 2026), so its accounts are one row.
  const byCompany = new Map();
  for (const x of rows) {
    const key = customerKey(x.id, x.name);
    const had = byCompany.get(key);
    if (!had) { byCompany.set(key, { ...x, ids: [x.id], name: customerGroupName(x.id) || x.name }); continue; }
    had.ids.push(x.id);
    if (x.origin === 'new') had.origin = 'new';
    had.firstPaid = had.firstPaid < x.firstPaid ? had.firstPaid : x.firstPaid;
    had.firstMrr = [had.firstMrr, x.firstMrr].filter(Boolean).sort()[0] || null;
    had.started = [had.started, x.started].filter(Boolean).sort()[0] || null;
    had.dealOpened = had.dealOpened || x.dealOpened;
    had.live = had.live || x.live;
    had.end = had.live ? null : [had.end, x.end].filter(Boolean).sort().pop() || null;
    had.endFrom = had.live ? null : had.endFrom === 'stripe' || x.endFrom === 'stripe' ? 'stripe' : 'last paid';
    had.mrrNow += x.mrrNow; had.collected += x.collected;
    had.contribution = had.contribution === null && x.contribution === null ? null : (had.contribution || 0) + (x.contribution || 0);
    had.lag = Math.min(had.lag, x.lag);
    had.cells = had.cells.map((v, i) => (v === null && x.cells[i] === null ? null : (v || 0) + (x.cells[i] || 0)));
  }
  rows = [...byCompany.values()].sort((a, b) => a.firstPaid.localeCompare(b.firstPaid) || b.collected - a.collected);
  const totals = months.map((_, i) => rows.reduce((t, r) => t + (r.cells[i] || 0), 0));
  const running = [];
  totals.forEach((v, i) => running.push((running[i - 1] || 0) + v));
  const cost = e.costState === 'absent' ? null : e.spend || null;
  const passedAt = cost ? running.findIndex(v => v >= cost) : -1;
  return { months, rows, totals, running, cost, passedAt: passedAt >= 0 ? months[passedAt] : null,
    notBilled: card.notBilledRows || [] };
}

// Do an event's customers stay (Josh, 20 Oct 2026): how many of them are
// still paying, against how many the whole book keeps at the same ages.
// The book's share is the blended logo retention at each customer's age,
// indexed to its second month; past the curve's end its last point holds.
export function eventStaying(customers, blended, lastMonth) {
  const atAge = age => {
    if (age <= 1 || !blended.length) return 1;
    const p = blended.find(b => b.offset === age) || blended[blended.length - 1];
    return p.logos;
  };
  const list = customers.filter(x => x.firstPaid);
  return {
    n: list.length,
    staying: list.filter(x => x.live).length,
    expected: list.reduce((t, x) => t + atAge(monthDiff(x.firstPaid, lastMonth)), 0),
    medianAge: (() => {
      const ages = list.map(x => monthDiff(x.firstPaid, lastMonth)).sort((a, b) => a - b);
      return ages.length ? ages[ages.length >> 1] : null;
    })(),
  };
}

export function eventsOverview(data, { from = null, to = null, creditRule = DEFAULT_CREDIT_RULE } = {}) {
  const r = eventReports(data, { creditRule });
  const roi = r.roi;
  const last = data.lastMonth;
  const lo = from || '0000-00';
  const hi = to || last;
  const inRange = e => Boolean(e.month) && e.month >= lo && e.month <= hi;
  const ran = roi.events.filter(e => e.cost && inRange(e) && !e.upcoming && e.month <= last);
  const scored = ran.filter(eventHasReturn);
  const pb = new Map(r.payback.map(p => [p.label, p]));
  const sum = (list, k) => list.reduce((t, e) => t + (e[k] || 0), 0);
  const spend = sum(ran, 'spend');
  const contribution = sum(ran.filter(e => e.contribution !== null), 'contribution');
  const customers = sum(ran, 'paid');
  // Twelve months on: actual where an event is a year old, projected (with
  // its 90% range) where it is not; events still settling included.
  let at12 = 0, at12Low = 0, at12High = 0, spend12 = 0;
  for (const e of ran) {
    const p = pb.get(e.label);
    if (!p || p.roi12 === null || p.roi12 === undefined) continue;
    spend12 += e.spend;
    at12 += e.spend * (1 + p.roi12);
    const range = p.roi12Range || [p.roi12, p.roi12];
    at12Low += e.spend * (1 + range[0]);
    at12High += e.spend * (1 + range[1]);
  }
  const paidBack = scored.filter(e => { const p = pb.get(e.label); return p && p.paidAt !== null; });
  const onTrack = scored.filter(e => { const p = pb.get(e.label); return p && p.paidAt === null && p.projectedAt !== null && p.projectedAt <= 12; });
  // The company's cost per new customer over the same months, every channel.
  const months = [];
  for (let m = lo === '0000-00' ? (ran.map(e => e.month).sort()[0] || last) : lo; m <= hi; m = monthAdd(m, 1)) months.push(m);
  const started = logosStarted(data);
  const cacBy = new Map(data.cacMonthly.map(x => [x.month, x.cacTotalActual]));
  const coMonths = months.filter(m => cacBy.has(m) && started.has(m));
  const coCost = coMonths.reduce((t, m) => t + (cacBy.get(m) || 0), 0);
  const coLogos = coMonths.reduce((t, m) => t + (started.get(m) || 0), 0);
  // Funnel, on the events in range.
  const f = eventFunnel(data, roi);
  const labels = new Set(ran.map(e => e.label));
  const fe = f ? f.events.filter(x => labels.has(x.label)) : [];
  // The event pages' cards, summed: new leads, sat and closed deals.
  const byCoCards = stripeByCompany(data);
  const cards = ran.map(e => ({ e, k: eventCardFigures(data, roi, e, f, byCoCards) }));
  const newLeads = cards.reduce((t, x) => t + x.k.leads, 0);
  const wonOutsideLeads = cards.reduce((t, x) => t + x.k.wonOutsideLeads, 0);
  const demosSatCards = cards.reduce((t, x) => t + x.k.demosSat, 0);
  const closedWon = cards.reduce((t, x) => t + x.k.closedWon, 0);
  const wonFromLeads = cards.reduce((t, x) => t + x.k.wonFromLeads, 0);
  const rates = {
    newLeads, wonOutsideLeads, demosSat: demosSatCards, closedWon, wonFromLeads,
    costPerLead: newLeads ? spend / newLeads : null,
    costPerClosed: closedWon ? spend / closedWon : null,
    leadToWon: newLeads ? wonFromLeads / newLeads : null,
    satToWon: demosSatCards ? wonFromLeads / demosSatCards : null,
  };
  // The same leads, sat and won the event pages show, summed (20 Oct 2026).
  const funnel = { leads: newLeads, demos: demosSatCards, sales: closedWon,
    // Organisers' lists loaded after the event: shown beside it, never in its
    // return (decided 13 Oct 2026).
    listLoaded: fe.reduce((t, x) => t + (x.loaded ? x.loaded.n : 0), 0),
    listWon: fe.reduce((t, x) => t + (x.loaded ? x.loaded.won : 0), 0) };
  // Where each event's customers came from, how the leads arrived across
  // every event, and each event's customers for the staying chart.
  const origins = cards.filter(x => x.k.closedWon).map(x => ({ label: x.e.label, month: x.e.month,
    fromLeads: x.k.wonLeads.length, known: x.k.wonOutsideLeads, closed: x.k.closedWon }))
    .sort((a, b) => b.closed - a.closed || a.label.localeCompare(b.label));
  const ways = new Map();
  for (const { k } of cards) {
    const won = new Set(k.wonLeads);
    for (const l of k.leadRows) {
      const key = l.arrivedAs === 'list' ? 'list, re-engaged' : l.arrivedAs || 'not recorded';
      if (!ways.has(key)) ways.set(key, { leads: 0, sat: 0, won: 0 });
      const w = ways.get(key);
      w.leads += 1; if (l.dealCreated || won.has(l)) w.sat += 1; if (won.has(l)) w.won += 1;
    }
  }
  if (wonOutsideLeads) ways.set('known prospect', { leads: wonOutsideLeads, sat: wonOutsideLeads, won: wonOutsideLeads });
  const ledgerRows = cards.flatMap(x => eventCustomerLedger(data, x.e, x.k).rows);
  // Cumulative spend and contribution by calendar month.
  const spendBy = new Map();
  for (const e of ran) spendBy.set(e.month, (spendBy.get(e.month) || 0) + e.spend);
  const contribBy = new Map();
  for (const e of ran) {
    const p = pb.get(e.label);
    if (!p) continue;
    p.actualPath.forEach((v, k) => {
      const m = monthAdd(e.month, k);
      contribBy.set(m, (contribBy.get(m) || 0) + v - (k ? p.actualPath[k - 1] : 0));
    });
  }
  let cs = 0, cc = 0;
  const timeline = months.map(m => { cs += spendBy.get(m) || 0; cc += contribBy.get(m) || 0; return { month: m, spend: cs, contribution: cc }; });
  // Winners and losers, events whose cost is final.
  const ranked = scored.filter(e => e.net !== null).map(e => ({ label: e.label, month: e.month, type: e.type, spend: e.spend,
    net: e.net, customers: e.paid, roi12: pb.get(e.label) ? pb.get(e.label).roi12 : null }))
    .sort((a, b) => b.net - a.net);
  // By kind of event.
  const kinds = new Map();
  for (const e of ran) {
    const k = e.type || 'Not classified';
    if (!kinds.has(k)) kinds.set(k, { kind: k, events: 0, spend: 0, customers: 0, contribution: 0 });
    const x = kinds.get(k);
    x.events += 1; x.spend += e.spend || 0; x.customers += e.paid || 0; x.contribution += e.contribution || 0;
  }
  const byKind = [...kinds.values()].map(x => ({ ...x, net: x.contribution - x.spend,
    perCustomer: x.customers ? x.spend / x.customers : null })).sort((a, b) => b.spend - a.spend);
  // Committed: events ahead of the data, or still settling.
  const ahead = roi.events.filter(e => e.cost && (e.upcoming || e.month > last))
    .map(e => ({ label: e.label, month: e.month, committed: (e.cost.sponsor || 0) + (e.cost.travel || 0),
      feeKnown: e.cost.sponsor !== null && e.cost.sponsor !== undefined }))
    .sort((a, b) => String(a.month).localeCompare(String(b.month)));
  const direct = ran.reduce((t, e) => t + (e.evidence ? e.evidence.direct : 0), 0);
  // The same events split by age (Josh, 10 Nov 2026), the scorecard's
  // three-month rule: events under three months old have spent and barely
  // started earning. Summed the same way as the totals, so the two add up.
  const matureTo = monthAdd(last, -3);
  const ageGroup = list => {
    const sp = sum(list, 'spend');
    const co = sum(list.filter(e => e.contribution !== null), 'contribution');
    const cu = sum(list, 'paid');
    return { events: list.length, spend: sp, contribution: co, net: co - sp, roiToDate: sp ? (co - sp) / sp : null,
      customers: cu, perCustomer: cu ? sp / cu : null };
  };
  const ages = { matureTo, youngFrom: monthAdd(last, -2),
    old: ageGroup(ran.filter(e => e.month <= matureTo)), young: ageGroup(ran.filter(e => e.month > matureTo)) };
  return {
    ages,
    from: lo === '0000-00' ? (ran.map(e => e.month).sort()[0] || null) : lo, to: hi, events: ran.length, scored: scored.length,
    settling: ran.filter(e => e.costState === 'settling').length,
    spend, contribution, net: contribution - spend, roiToDate: spend ? (contribution - spend) / spend : null,
    collected: sum(ran, 'collected'), customers, direct, liveNow: sum(ran, 'liveNow'), mrrNow: sum(ran, 'mrrNow'),
    perCustomer: customers ? spend / customers : null,
    companyPerCustomer: coLogos ? coCost / coLogos : null,
    roi12: spend12 ? at12 / spend12 - 1 : null, roi12Range: spend12 ? [at12Low / spend12 - 1, at12High / spend12 - 1] : null,
    paidBack: paidBack.length, onTrack: onTrack.length,
    funnel, rates, timeline, ranked, byKind, ahead,
    origins, ways: [...ways.entries()].sort((x, y) => (x[0] === 'known prospect') - (y[0] === 'known prospect') || y[1].leads - x[1].leads), ledgerRows,
  };
}

// Setters and deal owners, from the event lead rows. booked_by is who got
// the demo agreed; demoed_by is the deal's owner, the closest the data has
// to who ran it (there is no AE field). Leads with no setter recorded are
// one line of their own, never spread across the people.
// A HubSpot person the pull could not name arrives as a bare user id.
// Links to a lead's records. CHIIRP's HubSpot portal is 23947290 on the na2
// domain; a Stripe customer opens in the dashboard (its environment's own
// URL when the push carries one).
const HUBSPOT_APP = 'https://app-na2.hubspot.com/contacts/23947290/record';
export const hubspotContactUrl = id => (id && /^\d+$/.test(id) ? `${HUBSPOT_APP}/0-1/${id}` : null);
export const hubspotDealUrl = id => (id && /^\d+$/.test(id) ? `${HUBSPOT_APP}/0-3/${id}` : null);
export const stripeCustomerUrl = r => r.stripeUrl || (r.stripeId ? `https://dashboard.stripe.com/customers/${r.stripeId}` : null);
// A lead's company as a Stripe customer, matched on the company name where
// exactly one customer carries it (eleven "George" companies is why).
// Franchise brands: one name, many separately owned locations, so a short
// name is never matched to a longer one.
const FRANCHISE = /^(mr|mister) (electric|rooter|handyman|sparky)|^one hour|^aire serv|^benjamin franklin|^roto rooter|^ars |^service experts|^horizon services/;

const stripeMatchCache = new WeakMap();
export function stripeByCompany(data) {
  if (stripeMatchCache.has(data)) return stripeMatchCache.get(data);
  const fn = buildStripeMatch(data);
  stripeMatchCache.set(data, fn);
  return fn;
}
// A matched customer's MRR going into a month: the month before it, or the
// latest month the data holds when the event is newer than the data.
// A customer paying in any of the WINBACK_GAP months before the event is
// still a customer going in: one skipped month (a late invoice) does not make
// them a former customer. Summit Roofing (HSF 2025) paid every month from Oct
// 2024 except Aug 2025, and was read as a new win until 12 Oct 2026. The MRR
// going in is the latest of those months that paid.
export function mrrGoingInto(x, month) {
  if (!x || !x.mrrBy) return null;
  let best = null;
  for (const m of x.mrrBy.keys()) if (m < month && (!best || m > best)) best = m;
  if (!best) return null;
  for (let k = 1; k <= WINBACK_GAP; k += 1) {
    const m = monthAdd(month, -k);
    if ((x.mrrBy.get(m) || 0) > 0) return { month: m, mrr: x.mrrBy.get(m) };
  }
  return { month: best, mrr: x.mrrBy.get(best) };
}
function buildStripeMatch(data) {
  const norm = t => String(t || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(llc|lp|inc|co|company|corp|ltd|the|dba|pty)\b/g, ' ').trim().replace(/\s+/g, ' ');
  // One summary per Stripe customer: first month paid, MRR in its latest
  // month, and the deal that won it.
  const sum = new Map();
  for (const c of data.customers || []) {
    if (!c.id) continue;
    let x = sum.get(c.id);
    if (!x) sum.set(c.id, x = { id: c.id, name: c.name, url: c.stripeLink || `https://dashboard.stripe.com/customers/${c.id}`,
      firstPaid: null, last: null, mrrNow: 0, live: false, wonDealSource: c.wonDealSource || null, mrrBy: new Map(),
      leadSource: c.leadSource || null, leadSetAt: c.leadSetAt || null });
    if (!x.leadSource && c.leadSource) x.leadSource = c.leadSource;
    if (!x.leadSetAt && c.leadSetAt) x.leadSetAt = c.leadSetAt;
    x.mrrBy.set(c.month, c.active ? c.eopMrr || 0 : 0);
    if (c.name && !x.name) x.name = c.name;
    if (c.stripeLink) x.url = c.stripeLink;
    if (!x.wonDealSource && c.wonDealSource) x.wonDealSource = c.wonDealSource;
    if (((c.netCash || 0) > 0 || (c.newMrr || 0) > 0) && (!x.firstPaid || c.month < x.firstPaid)) x.firstPaid = c.month;
    if (!x.last || c.month > x.last) { x.last = c.month; x.mrrNow = c.eopMrr || 0; x.live = Boolean(c.active); }
  }
  const by = new Map();
  for (const x of sum.values()) {
    const k = norm(x.name);
    if (!k) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(x);
  }
  const keys = [...by.keys()];
  // The names by their first word, in the same order. One name starting
  // another, with a space after it, shares its first word, so the
  // part-of-the-name rules below only need to look at that word's names.
  const byFirstWord = new Map();
  for (const n of keys) {
    const w = n.split(' ')[0];
    if (!byFirstWord.has(w)) byFirstWord.set(w, []);
    byFirstWord.get(w).push(n);
  }
  // The same name with the spaces taken out: "TemperaturePro Kalamazoo" in
  // HubSpot is "Temperature Pro Kalamazoo" in Stripe (13 Oct 2026).
  const squash = k => k.replace(/ /g, '');
  const bySquash = new Map();
  for (const n of keys) {
    if (!bySquash.has(squash(n))) bySquash.set(squash(n), []);
    bySquash.get(squash(n)).push(...by.get(n));
  }
  // One business under the same name in two Stripe accounts (Sierra Pacific):
  // read as one, the live account first, paying from the earliest.
  const one = (list, how) => {
    if (list.length === 1) return { ...list[0], how };
    const best = [...list].sort((a, b) => Number(b.live) - Number(a.live) || String(b.last).localeCompare(String(a.last)))[0];
    const firstPaid = list.map(x => x.firstPaid).filter(Boolean).sort()[0] || null;
    return { ...best, firstPaid, how: `${how}, ${list.length} Stripe accounts` };
  };
  const linked = new Map(Object.values(HUBSPOT_COMPANY_STRIPE).map(([name, cus]) => [norm(name), cus]));
  // The answer depends only on the normalised name, and the part-of-the-name
  // rules scan every Stripe name, so each name is matched once (12 Nov 2026:
  // the scans were most of the Events tab's 15 seconds). Every call still
  // gets its own copy, as before, so a caller writing to one cannot reach another.
  const seen = new Map();
  return company => {
    const k = norm(company);
    if (!k) return null;
    if (!seen.has(k)) seen.set(k, matchKey(k));
    const hit = seen.get(k);
    return hit ? { ...hit } : null;
  };
  function matchKey(k) {
    if (linked.has(k)) {
      const x = sum.get(linked.get(k));
      return x ? { ...x, how: 'HubSpot company’s Stripe account' } : null;
    }
    const exact = by.get(k);
    if (exact) return one(exact, 'name');
    const sq = bySquash.get(squash(k));
    if (sq && new Set(sq.map(x => norm(x.name))).size === 1) return one(sq, 'name without spaces');
    // HubSpot often holds a business under a shorter name than Stripe ("A1
    // Plumbing" and "A1 Plumbing, Pumps & Water Treatment Inc."). The HubSpot
    // name starting the Stripe one counts when it is at least two words,
    // exactly one customer fits, and the rest is not "of <place>": a
    // franchise's locations are different businesses.
    if (k.split(' ').length < 2 || FRANCHISE.test(k)) return null;
    const sameFirstWord = byFirstWord.get(k.split(' ')[0]) || [];
    const fits = sameFirstWord.filter(n => n.startsWith(k + ' ') && !/^of /.test(n.slice(k.length + 1)));
    const hits = fits.flatMap(n => by.get(n));
    if (hits.length === 1) return { ...hits[0], how: 'part of the name' };
    if (hits.length) return null;
    // Or the other way round: Stripe holds the shorter name ("Aether
    // Mechanical" for HubSpot's "Aether Mechanical, Heating, Cooling &
    // Plumbing"), on the same terms.
    const shorter = sameFirstWord.filter(n => n.split(' ').length >= 2 && !FRANCHISE.test(n) && k.startsWith(n + ' ')
      && !/^of /.test(k.slice(n.length + 1)));
    const back = shorter.flatMap(n => by.get(n));
    return back.length === 1 ? { ...back[0], how: 'part of the name' } : null;
  }
}

export const personName = who => (who === null || who === undefined ? null
  : /^\d{6,}$/.test(String(who)) ? `HubSpot user ${who}` : String(who));

export function salesReport(data) {
  // The same classified leads the Events tab counts (ATTRIBUTION.md 1.1), so
  // the two tabs never disagree: no loaded lists, no back-tagged contacts, and
  // upsell leads apart. A win is the event funnel's win: Stripe agrees and the
  // deal opened within the window.
  const fun = eventFunnel(data);
  const rows = fun ? fun.events.flatMap(e => e.leads) : [];
  if (!rows.length) return null;
  const counted = rows.filter(r => SALES_COUNTED.has(r.state));
  const group = (key, list) => {
    const m = new Map();
    for (const r of list) {
      const k = (typeof key === 'function' ? key(r) : r[key]) || null;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  // A set is a lead with a setter recorded; a show is a set whose deal
  // exists (HubSpot opens one only once a demo is sat); a win is the funnel's
  // (Stripe agrees, inside the window). Sales are wins, valued at what Stripe
  // first billed the customer, never at the deal's own amount alone.
  const winOf = r => r.won === true && winInWindow(r) && !r.wonThrough;
  const byCo = stripeByCompany(data);
  // What Stripe first billed each customer: its MRR in its first paid month.
  const firstBilledOf = new Map();
  {
    const first = firstPaymentMonths(data);
    for (const c of data.customers) if (first.get(c.id) === c.month && !firstBilledOf.has(c.id)) firstBilledOf.set(c.id, c.eopMrr || 0);
  }
  const stripeMrrOf = list => {
    const seen = new Map();
    for (const r of list) {
      if (!winOf(r) || !r.company) continue;
      const x = byCo(r.company);
      if (x && x.firstPaid && !seen.has(x.id)) seen.set(x.id, x.mrrBy.get(x.firstPaid) || 0);
    }
    return { mrr: [...seen.values()].reduce((t, v) => t + v, 0), matched: seen.size };
  };
  const same = r => Boolean(setterOf(r) && r.demoedBy) && String(setterOf(r)).toLowerCase() === String(r.demoedBy).toLowerCase();
  const pair = list => ({ shows: list.length, wins: list.filter(winOf).length, rate: ratio(list.filter(winOf).length, list.length) });
  const setters = [...group(setterOf, counted)].map(([who, list]) => {
    const sat = list.filter(r => r.dealCreated).length;
    const won = list.filter(r => (r.won === true && winInWindow(r) && !r.wonThrough)).length;
    const events = [...group('source', list)].map(([source, l]) => ({ source, leads: l.length,
      sat: l.filter(r => r.dealCreated).length, won: l.filter(r => (r.won === true && winInWindow(r) && !r.wonThrough)).length }))
      .sort((a, b) => b.leads - a.leads);
    const shows = list.filter(r => r.dealCreated);
    return { who, recorded: who !== null, booked: list.length, sat: ratio(sat, list.length), won: ratio(won, list.length),
      satToWon: ratio(won, sat), wonDealAmount: list.filter(r => (r.won === true && winInWindow(r) && !r.wonThrough)).reduce((t, r) => t + (r.wonMrr || 0), 0), events,
      self: pair(shows.filter(same)), handedOff: pair(shows.filter(r => r.demoedBy && !same(r))), stripe: stripeMrrOf(list) };
  }).sort((a, b) => (b.recorded - a.recorded) || b.booked - a.booked);
  const withDeal = counted.filter(r => r.dealCreated);
  const owners = [...group('demoedBy', withDeal)].map(([who, list]) => {
    const won = list.filter(r => (r.won === true && winInWindow(r) && !r.wonThrough)).length;
    const closed = list.filter(r => r.won !== null).length;
    return { who, recorded: who !== null, deals: list.length, won: ratio(won, list.length), closed,
      closeRate: ratio(won, closed), wonDealAmount: list.filter(r => (r.won === true && winInWindow(r) && !r.wonThrough)).reduce((t, r) => t + (r.wonMrr || 0), 0),
      bookedByOthers: list.filter(r => setterOf(r) && setterOf(r) !== who).length,
      selfSet: pair(list.filter(same)), setByOthers: pair(list.filter(r => setterOf(r) && !same(r))),
      noSetter: pair(list.filter(r => !setterOf(r))), stripe: stripeMrrOf(list) };
  }).sort((a, b) => (b.recorded - a.recorded) || b.deals - a.deals);
  // The Setters tab, as the pipeline built it: every source, per person.
  let people = null;
  if (data.setterRows && data.setterRows.length) {
    const m = new Map();
    for (const r of data.setterRows) {
      const k = r.setter || null;
      if (!m.has(k)) m.set(k, { who: k, leads: 0, sits: 0, wins: 0, wonMrr: 0, taggedBefore: 0, sources: [] });
      const p = m.get(k);
      p.leads += r.leads || 0; p.sits += r.sits || 0; p.wins += r.wins || 0; p.wonMrr += r.wonMrr || 0;
      p.taggedBefore += r.taggedBefore || 0;
      if (r.leads || r.sits) p.sources.push(r);
    }
    people = [...m.values()].map(p => ({ ...p, recorded: p.who !== null, sitRate: ratio(p.sits, p.leads),
      closeRate: ratio(p.wins, p.sits), sources: p.sources.sort((a, b) => (b.leads || 0) - (a.leads || 0)) }))
      .sort((a, b) => (b.recorded - a.recorded) || b.leads - a.leads);
  }
  // The funnel in totals, and whether one person carrying a lead from set to
  // demo wins more often than a hand-off.
  const sets = counted.filter(r => setterOf(r));
  const setShows = sets.filter(r => r.dealCreated);
  const allShows = counted.filter(r => r.dealCreated);
  const wins = counted.filter(winOf);
  const totals = { leads: counted.length, sets: sets.length, shows: allShows.length, setShows: setShows.length,
    wins: wins.length, setRate: ratio(sets.length, counted.length), showRate: ratio(setShows.length, sets.length),
    closeRate: ratio(wins.length, allShows.length), leadToWin: ratio(wins.length, counted.length),
    stripe: stripeMrrOf(counted), wonDealAmount: wins.reduce((t, r) => t + (r.wonMrr || 0), 0) };
  const pairing = { same: pair(allShows.filter(same)), handedOff: pair(allShows.filter(r => setterOf(r) && r.demoedBy && !same(r))),
    noSetter: pair(allShows.filter(r => !setterOf(r))) };
  const peopleTotals = people ? people.reduce((t, p) => ({ leads: t.leads + p.leads, sits: t.sits + p.sits, wins: t.wins + p.wins,
    wonMrr: t.wonMrr + p.wonMrr }), { leads: 0, sits: 0, wins: 0, wonMrr: 0 }) : null;
  // By quarter, per person. Event Leads carries no booking date, so a set is
  // dated by the later of the lead's arrival and its event (when the lead
  // could first be set), and a show, a demo and a sale by when the deal
  // opened, which HubSpot does once the demo is sat. Upsell meetings count
  // here: they are sets and demos all the same.
  const quarterOf = m => (m ? `${m.slice(0, 4)} Q${Math.floor((Number(m.slice(5, 7)) - 1) / 3) + 1}` : null);
  const worked = rows.filter(r => SALES_COUNTED.has(r.state) || r.state === 'upsell');
  const setMonth = r => [r.created, r.eventDate].filter(Boolean).sort().pop()?.slice(0, 7) || null;
  const q = new Map();
  const cell = (quarter, who) => {
    if (!q.has(quarter)) q.set(quarter, new Map());
    const m = q.get(quarter);
    if (!m.has(who)) m.set(who, { who, sets: 0, shows: 0, demos: 0, sales: 0, wonIds: new Set() });
    return m.get(who);
  };
  for (const r of worked) {
    if (setterOf(r)) {
      const qs = quarterOf(setMonth(r));
      if (qs) cell(qs, setterOf(r)).sets += 1;
      // A show counts in its set's quarter: of that quarter's sets, how many
      // reached a demo.
      if (qs && r.dealCreated) cell(qs, setterOf(r)).shows += 1;
    }
    if (r.demoedBy && r.dealCreated) {
      const qd = quarterOf(r.dealCreated.slice(0, 7));
      const c = cell(qd, r.demoedBy);
      c.demos += 1;
      if (winOf(r)) {
        c.sales += 1;
        const x = r.company ? byCo(r.company) : null;
        if (x && x.firstPaid) c.wonIds.add(x.id);
      }
    }
  }
  const byQuarter = [...q.keys()].sort().reverse().map(quarter => ({ quarter,
    people: [...q.get(quarter).values()].map(c => ({ who: c.who, sets: c.sets, shows: c.shows, demos: c.demos, sales: c.sales,
      stripeMrr: [...c.wonIds].reduce((t, id) => t + (firstBilledOf.get(id) || 0), 0) }))
      .sort((a, b) => b.sets - a.sets || b.demos - a.demos || String(a.who).localeCompare(String(b.who))) }));
  return { setters, owners, counted: counted.length, people, totals, pairing, peopleTotals, byQuarter,
    setterFill: ratio(counted.filter(r => setterOf(r)).length, counted.length),
    ownerFill: ratio(withDeal.filter(r => r.demoedBy).length, withDeal.length) };
}

export function marketingReport(data, roi = eventRoi(data)) {
  const snap = MARKETING_SNAPSHOT;
  // The pushed tab when there is one; the 5 Oct 2026 snapshot otherwise.
  const live = data.marketingMonthly && data.marketingMonthly.length ? data.marketingMonthly : null;
  // The tab runs back to 2019; the window starts where the vendor split of
  // QuickBooks advertising does, so every month has its spend by channel.
  // It also ends where the split ends: a month past it would carry paid
  // social's leads with none of its spend.
  const splitMonths = Object.keys(MARKETING_AD_VENDORS.meta).sort();
  const splitStarts = splitMonths[0];
  const splitEnds = splitMonths[splitMonths.length - 1];
  const months = (live ? [...new Set(live.map(r => r.month))] : Object.keys(snap.leads))
    .filter(m => m >= data.historyStarts && m >= splitStarts && m <= splitEnds && m <= data.lastMonth).sort();
  if (!months.length) return null;
  const blank = () => Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, 0]));
  const byMonth = months.map(m => ({ month: m, spend: blank(), leads: { ...blank(), Offline: 0 },
    created: blank(), won: blank(), wonMrr: blank(), bulk: blank(), customers: blank(), adsTotal: 0, adsOther: 0 }));
  const at = new Map(byMonth.map(x => [x.month, x]));

  // Spend.
  const v = MARKETING_AD_VENDORS;
  for (const r of data.expenses) {
    const x = at.get(r.month);
    if (x && String(r.account).startsWith('6100-05')) x.adsTotal += r.amount || 0;
  }
  for (const x of byMonth) {
    const m = x.month;
    // Landing pages (ClickFunnels) and $34 of Google Ads are tools rather
    // than a channel with its own leads, so they stay in other advertising.
    const named = (v.meta[m] || 0) + (v.podcast[m] || 0) + (v.eventsInAds[m] || 0);
    x.spend['Paid social'] = v.meta[m] || 0;
    x.spend['Podcasts'] = (v.podcast[m] || 0) + (v.podcastElsewhere[m] || 0);
    x.adsOther = x.adsTotal - named;
  }
  if (roi) {
    for (const e of roi.events) {
      if (e.spend && e.month && at.has(e.month)) at.get(e.month).spend['Events'] += e.spend;
    }
    // Event leads are the earned leads of each event, in the event's month.
    const el = eventLeads(data, roi);
    for (const x of el ? el.events : []) {
      if (x.month && at.has(x.month) && x.leads) at.get(x.month).leads['Events'] += x.leads;
    }
  }

  // Leads and deals: the Marketing Monthly tab, or the snapshot.
  const inside = Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, new Map()]));
  const placeholders = { won: 0, wonMrr: 0 };
  if (live) {
    const mediumOf = new Map();
    for (const r of data.customers) if (r.leadSource && r.leadMedium) mediumOf.set(r.leadSource, r.leadMedium);
    const ctx = campaignContext(data);
    for (const r of live) {
      const x = at.get(r.month);
      if (!x) continue;
      const cat = marketingCategoryOf(r.category, mediumOf, r.month, ctx);
      // Contacts an event's campaign captured are the event's leads. Lead
      // Counts does not hold them (no typed tag), so they are added here,
      // unless its campaign count already does.
      const osm = String(r.category || '').match(ORIGINAL_SOURCE);
      const camp = osm && osm[1] !== 'OFFLINE' ? campaignTarget(osm[2], r.month, ctx) : null;
      if (camp && camp.category === 'Events' && r.leads && !camp.fromCampaign) {
        x.leads.Events = (x.leads.Events || 0) + r.leads;
        const lbl = `Campaign for ${camp.source}`;
        if (!inside.Events.has(lbl)) inside.Events.set(lbl, { label: lbl, leads: 0, created: 0, won: 0, wonMrr: 0, bulk: 0 });
        inside.Events.get(lbl).leads += r.leads;
        continue;
      }
      if (!cat) {
        placeholders.won += r.dealsWon || 0;
        placeholders.wonMrr += r.wonMrr || 0;
        continue;
      }
      // Events take their leads from the Lead Counts tab above, so an
      // event value's contacts are not counted twice.
      if (r.leads && cat !== 'Events') x.leads[cat] = (x.leads[cat] || 0) + r.leads;
      if (cat === 'Offline') continue;
      // What the category is made of, value by value.
      const label = marketingValueLabel(r.category);
      if (!inside[cat].has(label)) inside[cat].set(label, { label, leads: 0, created: 0, won: 0, wonMrr: 0, bulk: 0 });
      const v = inside[cat].get(label);
      if (cat !== 'Events') v.leads += r.leads || 0;
      v.created += r.dealsOpened || 0; v.won += r.dealsWon || 0; v.wonMrr += r.wonMrr || 0; v.bulk += r.openedInBulk || 0;
      x.created[cat] += r.dealsOpened || 0;
      x.won[cat] += r.dealsWon || 0;
      x.wonMrr[cat] += r.wonMrr || 0;
      x.bulk[cat] += r.openedInBulk || 0;
    }
  }
  for (const x of live ? [] : byMonth) {
    (snap.leads[x.month] || []).forEach((n, i) => {
      const cat = LEAD_CATEGORY[snap.leadKeys[i]];
      x.leads[cat] = (x.leads[cat] || 0) + n;
    });
    for (const [field, table] of [['created', snap.created], ['won', snap.won]]) {
      (table[x.month] || []).forEach((n, i) => { x[field][DEAL_CATEGORY[snap.dealKeys[i]]] += n; });
    }
  }

  // Paying customers, from Stripe: the month each first paid, by its tag.
  const first = firstPaymentMonths(data);
  const catOf = new Map();
  for (const r of data.customers) if (r.leadSource) catOf.set(r.id, customerCategory(r));
  // Events count the customers the Events tab credits, no more: a customer
  // tagged to an event they were already paying before was not brought by it,
  // so they are read here as untagged, as the Events tab keeps them out.
  if (roi) {
    const credited = new Set(roi.events.filter(e => !e.upcoming).flatMap(e => e.broughtIds));
    // One whose event deal was lost and another source's deal won goes to
    // that source instead.
    const mediumOfSource = new Map();
    for (const r of data.customers) if (r.leadSource && r.leadMedium) mediumOfSource.set(r.leadSource, r.leadMedium);
    const wonOf = new Map(data.customers.filter(r => r.wonDealSource).map(r => [r.id, r.wonDealSource]));
    for (const [id, c] of catOf) {
      if (c !== 'Events' || credited.has(id)) continue;
      const won = wonOf.get(id);
      const via = won ? customerCategory({ leadSource: won, leadMedium: mediumOfSource.get(won)
        || leadMediumOf(won, /^20\d\d\s*-/.test(won) ? 'event' : null) }) : null;
      catOf.set(id, via && via !== 'Events' ? via : 'Untagged');
    }
  }
  const starterCat = new Map();
  for (const [id, m] of first) {
    if (m <= data.historyStarts || !at.has(m)) continue;
    at.get(m).customers[catOf.get(id) || 'Untagged'] += 1;
    starterCat.set(id, catOf.get(id) || 'Untagged');
  }
  // What those customers have paid since, by category: recurring (the
  // subscription and its usage) against one-time (set-up, one-off and
  // pass-through), cash collected, and contribution on chart 49's basis.
  const returns = Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, { recurring: 0, oneTime: 0,
    collected: 0, contribution: 0, liveNow: 0, mrrNow: 0 }]));
  for (const r of data.customers) {
    const c = starterCat.get(r.id);
    if (!c) continue;
    const x = returns[c];
    x.recurring += (r.eopMrr || 0) + (r.usage || 0);
    x.oneTime += (r.oneTime || 0) + (r.passThrough || 0);
    x.collected += r.netCash || 0;
    if (r.month === data.lastMonth && r.active) { x.liveNow += 1; x.mrrNow += r.eopMrr || 0; }
  }
  const contribRows = eventContributionRows(accountServeCost(data, { lapsedCarry: true }));
  const monthlyReturn = Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, {}]));
  const contribOf = new Map();
  const contribMonths = new Map();
  for (const r of contribRows) {
    const c = starterCat.get(r.id);
    if (!c) continue;
    returns[c].contribution += r.contribution;
    monthlyReturn[c][r.month] = (monthlyReturn[c][r.month] || 0) + r.contribution;
    contribOf.set(r.id, (contribOf.get(r.id) || 0) + r.contribution);
    if (!contribMonths.has(r.id)) contribMonths.set(r.id, new Map());
    contribMonths.get(r.id).set(r.month, r.contribution);
  }

  // One line per customer for each source's page, and the next twelve
  // months projected for those still paying: each at the median of their
  // last three months since they first paid, kept on at the survival curve
  // charts 34 to 36 use for a customer of their age. No new customers.
  const base = projectBase(data);
  const nameOf = new Map();
  const nowRow = new Map();
  const firstLive = new Map();
  const billed = new Map();
  const cash = new Map();
  const sourceOf = new Map();
  for (const r of data.customers) {
    if (!starterCat.has(r.id)) continue;
    if (r.name) nameOf.set(r.id, r.name);
    if (r.leadSource) sourceOf.set(r.id, r.leadSource);
    if (r.month === data.lastMonth) nowRow.set(r.id, r);
    if (r.active && (!firstLive.has(r.id) || r.month < firstLive.get(r.id))) firstLive.set(r.id, r.month);
    billed.set(r.id, (billed.get(r.id) || 0) + (r.eopMrr || 0) + (r.usage || 0) + (r.oneTime || 0) + (r.passThrough || 0));
    cash.set(r.id, (cash.get(r.id) || 0) + (r.netCash || 0));
  }
  const projected12 = Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, 0]));
  const customerRows = Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, []]));
  const freeKeys = new Set(data.customers.filter(r => r.freeMonth).map(r => `${r.id}|${r.month}`));
  const paused = Object.fromEntries(MARKETING_CATEGORIES.map(c => [c, { n: 0, mrr: 0 }]));
  for (const [id, cat] of starterCat) {
    const now = nowRow.get(id);
    const live = Boolean(now && now.active);
    if (live && now.freeMonth) { paused[cat].n += 1; paused[cat].mrr += now.discount || 0; }
    let rate = 0;
    if (live) {
      const months = contribMonths.get(id) || new Map();
      const vals = [...months.keys()].filter(m => m >= first.get(id) && !freeKeys.has(`${id}|${m}`)).sort().slice(-3)
        .map(m => months.get(m)).sort((a, b) => a - b);
      const mid = vals.length >> 1;
      rate = !vals.length ? 0 : vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
      if (base && rate > 0) {
        let p = 1;
        const age = monthDiff(firstLive.get(id) || first.get(id), data.lastMonth);
        for (let t = 1; t <= 12; t += 1) { p *= base.survival(age + t - 1); projected12[cat] += rate * p; }
      }
    }
    customerRows[cat].push({ id, name: nameOf.get(id) || id, firstPaid: first.get(id), source: sourceOf.get(id) || null,
      live, mrrNow: live ? now.eopMrr || 0 : 0, billed: billed.get(id) || 0, collected: cash.get(id) || 0,
      contribution: contribOf.has(id) ? contribOf.get(id) : null, monthlyNow: rate });
  }
  for (const c of MARKETING_CATEGORIES) customerRows[c].sort((a, b) => (b.contribution || 0) - (a.contribution || 0));

  const sum = (cat, field) => byMonth.reduce((t, x) => t + (x[field][cat] || 0), 0);
  const per = (a, b) => (a > 0 && b > 0 ? a / b : null);
  const totals = MARKETING_CATEGORIES.map(cat => {
    const spend = sum(cat, 'spend');
    const won = sum(cat, 'won');
    const leads = sum(cat, 'leads');
    const customers = sum(cat, 'customers');
    const ret = returns[cat];
    // Webinars have earned leads in the Lead Counts tab but no dates, so the
    // count is every one so far rather than these months'.
    const leadsAllTime = cat === 'Webinars'
      ? (data.leadCounts || []).filter(r => r.medium === 'webinar' || /webinar/i.test(r.source))
        .reduce((t, r) => t + (r.earned || 0), 0) || null
      : null;
    const created = sum(cat, 'created');
    const ahead = ret.contribution + projected12[cat];
    // Cost and return only where the spend bought these customers.
    const linked = !SPEND_NOT_LINKED[cat];
    const costed = linked ? spend : 0;
    return {
      leadsAllTime, category: cat, spend, leads, created, won, customers,
      wonMrr: live ? sum(cat, 'wonMrr') : null, openedInBulk: live ? sum(cat, 'bulk') : null,
      pausedNow: paused[cat].n, pausedMrr: paused[cat].mrr,
      projected12: projected12[cat],
      roi12: costed > 0 ? (ahead - spend) / spend : null,
      leadToWon: leads > 0 ? won / leads : null,
      openedToWon: created > 0 ? won / created : null,
      wonToCustomer: won > 0 ? customers / won : null,
      costPerLead: per(costed, leads), costPerWon: per(costed, won), costPerCustomer: per(costed, customers),
      hasSpend: spend > 0, hasReturn: costed > 0, spendNote: spend > 0 && !linked ? SPEND_NOT_LINKED[cat] : null, spendKind: SPEND_KIND[cat] || null, ...ret,
      net: linked ? ret.contribution - spend : null, roi: costed > 0 ? (ret.contribution - spend) / spend : null };
  });
  const spendAll = totals.reduce((t, x) => t + x.spend, 0) + byMonth.reduce((t, x) => t + x.adsOther, 0);
  const wonAll = totals.reduce((t, x) => t + x.won, 0);
  const customersAll = totals.reduce((t, x) => t + x.customers, 0);
  // Cost per won deal by month for each paid category, and over the three
  // months to date, because a lead bought in June can close in August.
  const trailing = (cat, i) => {
    const w = byMonth.slice(Math.max(0, i - 2), i + 1);
    return per(w.reduce((t, x) => t + x.spend[cat], 0), w.reduce((t, x) => t + x.won[cat], 0));
  };
  const paid = ['Paid social', 'Events', 'Podcasts'].filter(cat => !SPEND_NOT_LINKED[cat]);
  const costPerWon = Object.fromEntries(paid.map(cat => [cat, byMonth.map((x, i) => ({
    month: x.month, single: per(x.spend[cat], x.won[cat]), trailing: trailing(cat, i) }))]));
  // Each source month by month, with spend and return added up as they go,
  // for its own page.
  const detail = Object.fromEntries(MARKETING_CATEGORIES.map(cat => {
    let cs = 0;
    let cr = 0;
    const monthly = byMonth.map(x => {
      cs += x.spend[cat] || 0;
      cr += monthlyReturn[cat][x.month] || 0;
      return { month: x.month, spend: x.spend[cat] || 0, leads: x.leads[cat] || 0, created: x.created[cat] || 0,
        bulk: live ? x.bulk[cat] || 0 : null, wonMrr: live ? x.wonMrr[cat] || 0 : null,
        won: x.won[cat] || 0, customers: x.customers[cat] || 0, contribution: monthlyReturn[cat][x.month] || 0,
        cumSpend: cs, cumContribution: cr };
    });
    const parts = [...inside[cat].values()].filter(v => v.leads || v.created || v.won)
      .sort((a, b) => b.won - a.won || b.created - a.created || b.leads - a.leads);
    return [cat, { monthly, customers: customerRows[cat], inside: live ? parts : null }];
  }));
  if (roi) {
    const ev = totals.find(t => t.category === 'Events');
    const credited = roi.events.filter(e => !e.upcoming && e.evidence);
    if (ev) ev.eventsDirect = { direct: credited.reduce((a, e) => a + e.evidence.direct, 0),
      credited: credited.reduce((a, e) => a + (e.paid || 0), 0) };
  }
  for (const t of totals) t.confidence = sourceConfidence(t, detail[t.category]);
  const paidTotals = totals.filter(t => t.hasReturn);
  const paidSpend = paidTotals.reduce((t, x) => t + x.spend, 0);
  const paidContribution = paidTotals.reduce((t, x) => t + x.contribution, 0);
  return { months, byMonth, totals, spendAll, wonAll, customersAll, costPerWon, paid, detail,
    paidRoi: paidSpend ? (paidContribution - paidSpend) / paidSpend : null, paidSpend, paidContribution,
    contributionAll: totals.reduce((t, x) => t + x.contribution, 0),
    mrrNowAll: totals.reduce((t, x) => t + x.mrrNow, 0),
    pausedNowAll: totals.reduce((t, x) => t + x.pausedNow, 0),
    pausedMrrAll: totals.reduce((t, x) => t + x.pausedMrr, 0),
    blendedPerWon: per(spendAll, wonAll), blendedPerCustomer: per(spendAll, customersAll),
    adsCheck: byMonth.map(x => ({ month: x.month, pushed: x.adsTotal, other: x.adsOther })),
    snapshotAsOf: live ? null : snap.asOf, leadsPushedAt: live ? data.marketingMonthlyPushedAt || data.pushedAt : null,
    bulkAll: live ? totals.reduce((t, x) => t + (x.openedInBulk || 0), 0) : null,
    createdAll: totals.reduce((t, x) => t + x.created, 0), placeholders };
}

export function priceFloors(data, { window = 6 } = {}) {
  const months = [...new Set(data.customers.filter(r => r.active).map(r => r.month))].sort();
  if (!months.length) return null;
  const last = months[months.length - 1];
  const recent = new Set(months.slice(-window));

  const bucket = {};
  for (const row of data.expenses) {
    if (!recent.has(row.month) || row.amount === null) continue;
    const a = row.account || '';
    let key = null;
    if (/^5000-04/.test(a)) key = 'merchant';
    else if (/^6100-06/.test(a)) key = 'revshare';
    else if (/^5000-02/.test(a)) key = 'software';
    else if (/^5000-03/.test(a)) key = 'hosting';
    else if (/^5050-/.test(a)) key = 'support';
    else if (row.bucket === 'SPLIT' && !/Partnerships/i.test(a)) key = 'success';
    else if (/^6100-0/.test(a)) key = 'otherSM';
    else if (/^6200-|^6300-|^8000-/.test(a)) key = 'overhead';
    if (key) bucket[key] = (bucket[key] || 0) + row.amount;
  }

  // Per month rather than pooled, so the summary can be a median.
  //
  // A pooled mean over the window is the obvious choice and it is wrong here.
  // A push taken before a month closes can carry an invoice without the credit
  // that reverses it: in 2026-08 a $69,848 revenue-share bill was raised on the
  // 12th and credited in full on the 31st, inside August, and this push pulled
  // August before the credit was posted (RECONCILIATION.md). So the charge is
  // counted and the reversal is not. That single month reads 19.0% of revenue
  // against a usual 9.7% and drags the pooled rate to 11.1%. The next push
  // carries the closed August.
  //
  // A median across the months ignores it without anyone having to hand-code
  // which month to drop, and it will ignore the next one too.
  const neverPaid = neverPaidIds(data);
  const byMonth = [];
  for (const month of months.slice(-window)) {
    const rows = data.customers.filter(r => r.active && r.month === month
      && !neverPaid.has(r.id));
    const mrr = rows.reduce((s, r) => s + (r.eopMrr || 0), 0);
    if (!rows.length || !mrr) continue;
    const spend = {};
    for (const row of data.expenses) {
      if (row.month !== month || row.amount === null) continue;
      const a = row.account || '';
      let key = null;
      if (/^5000-04/.test(a)) key = 'merchant';
      else if (/^6100-06/.test(a)) key = 'revshare';
      else if (/^5000-02/.test(a)) key = 'software';
      else if (/^5000-03/.test(a)) key = 'hosting';
      else if (/^5050-/.test(a)) key = 'support';
      else if (row.bucket === 'SPLIT' && !/Partnerships/i.test(a)) key = 'success';
      // 6100-0x other than the revenue share above is acquisition spend:
      // professional services, advertising, tradeshows, content. It sits in
      // the CAC bucket. It was being counted here as a cost of serving, which
      // put about $60 a logo a month of acquisition into the price floor and
      // pushed it about $66 too high on the October 2026 push. Acquisition
      // belongs to the cohort that caused it, which is chart 33's job, not to
      // the standing base.
      else if (/^6200-/.test(a)) key = 'ga';
      else if (/^6300-/.test(a)) key = 'rd';
      else if (/^8000-/.test(a)) key = 'da';
      if (key) spend[key] = (spend[key] || 0) + row.amount;
    }
    byMonth.push({ month, logos: rows.length, mrr, spend });
  }
  if (!byMonth.length) return null;

  const median = values => {
    const s = values.slice().sort((a, b) => a - b);
    if (!s.length) return 0;
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };
  const per = k => median(byMonth.map(r => (r.spend[k] || 0) / r.logos));
  const share = k => median(byMonth.map(r => (r.spend[k] || 0) / r.mrr));
  const logoMonths = byMonth.reduce((s, r) => s + r.logos, 0);
  const revenue = byMonth.reduce((s, r) => s + r.mrr, 0);

  const variablePct = share('merchant') + share('revshare');
  const marginalPerLogo = per('software') + per('hosting');
  // Cost to serve on its own, and the fully loaded version beside it. R&D is
  // deliberately in neither of the first two: charging tomorrow's product to
  // today's customers concludes that a company investing in product has worse
  // unit economics than one that is not, which is backwards. It is carried
  // separately so a reader can put it back.
  const serveOnly = median(byMonth.map(r =>
    (r.spend.software || 0) + (r.spend.hosting || 0)
    + (r.spend.support || 0) + (r.spend.success || 0)));
  const fixedPerMonth = median(byMonth.map(r =>
    (r.spend.software || 0) + (r.spend.hosting || 0) + (r.spend.support || 0)
    + (r.spend.success || 0) + (r.spend.ga || 0) + (r.spend.da || 0)));
  const fullyLoadedPerMonth = median(byMonth.map(r =>
    (r.spend.software || 0) + (r.spend.hosting || 0) + (r.spend.support || 0)
    + (r.spend.success || 0) + (r.spend.ga || 0) + (r.spend.da || 0)
    + (r.spend.rd || 0)));

  const base = data.customers.filter(r => r.active && r.month === last
    && !neverPaid.has(r.id)).map(r => r.eopMrr || 0);
  const paying = base.filter(v => v > 0).sort((a, b) => a - b);
  const zeros = base.length - paying.length;

  const marginalFloor = marginalPerLogo / (1 - variablePct);
  const allocatedFloor = (fixedPerMonth / paying.length) / (1 - variablePct);

  return {
    month: last,
    paying, zeros,
    totalMrr: paying.reduce((s, v) => s + v, 0),
    variablePct,
    marginalPerLogo,
    marginalFloor,
    fixedPerMonth,
    fixedPerLogo: fixedPerMonth / paying.length,
    allocatedFloor,
    // Three floors for three questions. Serve covers what it costs to keep a
    // customer working; allocated adds G&A, the cost of being a company;
    // fully loaded adds R&D on top. None of them contains acquisition.
    servePerLogo: serveOnly / paying.length,
    serveFloor: (serveOnly / paying.length) / (1 - variablePct),
    fullyLoadedPerLogo: fullyLoadedPerMonth / paying.length,
    fullyLoadedFloor: (fullyLoadedPerMonth / paying.length) / (1 - variablePct),
    // What actually comes out if enough customers go that headcount follows.
    removablePayrollPerLogo: per('support') + per('success'),
    components: Object.fromEntries(
      ['merchant', 'revshare', 'software', 'hosting', 'support', 'success', 'ga', 'rd', 'da']
        .map(k => [k, per(k)])),
    // Months whose variable rate sits far from the median, which on this
    // ledger means an invoice pulled before its credit was posted.
    // Reported rather than silently smoothed.
    outliers: byMonth
      .map(r => ({ month: r.month,
        rate: ((r.spend.merchant || 0) + (r.spend.revshare || 0)) / r.mrr }))
      .filter(r => r.rate > variablePct * 1.5 || r.rate < variablePct * 0.5),
  };
}


// Cut them or re-price them, run both to their conclusion.
//
// Cutting is modelled honestly: the customer's revenue and variable cost go,
// the fixed cost stays, so the floor rises for everyone left and more of them
// fall under it. Repeat until nobody is below the line. It does not converge
// anywhere useful, which is the finding.
export function repriceOutcomes(data) {
  const f = priceFloors(data);
  if (!f) return null;

  const spiral = [];
  let keep = f.paying.slice();
  for (let round = 0; round < 10 && keep.length; round += 1) {
    const floor = (f.fixedPerMonth / keep.length) / (1 - f.variablePct);
    const below = keep.filter(v => v < floor);
    spiral.push({ round: round + 1, logos: keep.length, floor, below: below.length,
      mrr: keep.reduce((s, v) => s + v, 0) });
    if (!below.length) break;
    keep = keep.filter(v => v >= floor);
  }

  // Re-pricing, by how many of the under-floor customers accept. The ones who
  // refuse are assumed to leave, cheapest first, which is the kind end of the
  // assumption: in practice the cheapest are also the likeliest to go.
  const below = f.paying.filter(v => v < f.allocatedFloor);
  const acceptance = [0, 0.25, 0.5, 0.75, 1].map(rate => {
    const upgraded = Math.round(below.length * rate);
    const churned = below.length - upgraded;
    const lost = below.slice(0, churned).reduce((s, v) => s + v, 0);
    const kept = f.paying.length - churned;
    const newFloor = kept ? (f.fixedPerMonth / kept) / (1 - f.variablePct) : Infinity;
    const gained = below.slice(churned)
      .reduce((s, v) => s + Math.max(0, newFloor - v), 0);
    return {
      rate, upgraded, churned, logos: kept, floor: newFloor,
      mrr: f.totalMrr - lost + gained,
      change: gained - lost,
    };
  });

  // Where re-pricing stops being worth doing at all.
  const breakEven = (() => {
    for (let r = 0; r <= 100; r += 1) {
      const rate = r / 100;
      const upgraded = Math.round(below.length * rate);
      const churned = below.length - upgraded;
      const lost = below.slice(0, churned).reduce((s, v) => s + v, 0);
      const kept = f.paying.length - churned;
      if (!kept) continue;
      const newFloor = (f.fixedPerMonth / kept) / (1 - f.variablePct);
      const gained = below.slice(churned).reduce((s, v) => s + Math.max(0, newFloor - v), 0);
      if (gained - lost >= 0) return rate;
    }
    return null;
  })();

  // Converting a zero-MRR account works the recursion the other way: it adds a
  // payer to the denominator, so the floor falls for everybody.
  const floorIfZerosConvert = f.zeros
    ? (f.fixedPerMonth / (f.paying.length + f.zeros)) / (1 - f.variablePct)
    : f.allocatedFloor;

  return { floors: f, spiral, acceptance, breakEven, below, floorIfZerosConvert };
}


// What it costs to keep a logo, against what a logo pays.
//
// Until this tab arrived, margin was a single assumption applied to
// everything. It is measured now, and it is not what was assumed: cost of
// sales alone runs around forty per cent of what the average customer pays.
//
// Two figures, deliberately kept apart. Gross contribution is what a customer
// pays less what it costs to serve them, which is the number ratios like
// LTV:CAC are built on and the one every outside benchmark uses. Net
// contribution takes off G&A and R&D too, and answers a different question:
// whether a customer at a given price pays for the whole business rather than
// just its own cost of service. Neither should be presented as the other.
//
// G&A and R&D are spread evenly across active logos, because nothing ties a
// landlord or a developer to a particular customer and per active logo is the
// plainest convention available. Note the denominator: cost to serve divides
// by ACTIVE logos where acquisition divides by NEW ones. They answer different
// questions and nothing here should divide one by the other's base.
export function costToServe(data) {
  if (!data.serve || !data.serve.length) return null;

  // Two corrections that this function and everything drawn from it were
  // missing, both of which made the business look worse than it is.
  //
  // Accounts that have never once carried a subscription are out of the
  // denominator: a test account or an agency monitoring seat is not a
  // customer whose cost anybody should be spreading.
  //
  // And what a customer pays is everything they pay. Comparing a full cost
  // base against subscription alone understates revenue by about a tenth,
  // which on these numbers is most of the margin. Usage and message credits,
  // setup and one-time charges, and 10DLC and carrier pass-through are all
  // money that arrived; the cash column agrees with their sum to within half
  // a per cent, which is the reason to trust the four of them together.
  const never = neverPaidIds(data);
  const mrrByMonth = new Map();
  const revByMonth = new Map();
  const liveByMonth = new Map();
  for (const row of data.customers) {
    if (!row.active || never.has(row.id)) continue;
    mrrByMonth.set(row.month, (mrrByMonth.get(row.month) || 0) + (row.eopMrr || 0));
    revByMonth.set(row.month, (revByMonth.get(row.month) || 0)
      + (row.eopMrr || 0) + (row.usage || 0) + (row.oneTime || 0) + (row.passThrough || 0));
    liveByMonth.set(row.month, (liveByMonth.get(row.month) || 0) + 1);
  }

  const months = data.serve
    .filter(r => mrrByMonth.has(r.month) && liveByMonth.get(r.month))
    .map(r => {
      const logos = liveByMonth.get(r.month);
      const arpa = revByMonth.get(r.month) / logos;
      const subscriptionOnly = mrrByMonth.get(r.month) / logos;
      return {
        month: r.month,
        activeLogos: logos,
        // The tab's own count, carried so the page can show the two agree
        // rather than asserting it.
        reportedLogos: r.activeLogos,
        arpa,
        subscriptionOnly,
        cogsPerLogo: r.cogsPerLogo,
        opexPerLogo: r.opexPerLogo,
        totalPerLogo: r.totalPerLogo,
        grossPerLogo: arpa - r.cogsPerLogo,
        grossMargin: arpa ? (arpa - r.cogsPerLogo) / arpa : null,
        netPerLogo: arpa - r.totalPerLogo,
        netMargin: arpa ? (arpa - r.totalPerLogo) / arpa : null,
        teams: r.teams,
      };
    });

  if (!months.length) return null;
  const recent = months.slice(-6);
  const meanOf = (rows, pick) => rows.reduce((s, m) => s + pick(m), 0) / rows.length;

  return {
    months,
    meanGrossMargin: meanOf(months, m => m.grossMargin),
    recentGrossMargin: meanOf(recent, m => m.grossMargin),
    recentNetMargin: meanOf(recent, m => m.netMargin),
    recentGrossPerLogo: meanOf(recent, m => m.grossPerLogo),
    recentNetPerLogo: meanOf(recent, m => m.netPerLogo),
    recentArpa: meanOf(recent, m => m.arpa),
    // Every team that carries cost of sales, totalled across the window.
    teamTotals: (() => {
      const totals = new Map();
      for (const m of months) {
        for (const team of m.teams) {
          totals.set(team.label, (totals.get(team.label) || 0) + (team.amount || 0));
        }
      }
      return [...totals.entries()]
        .map(([label, amount]) => ({ label, amount }))
        .sort((a, b) => b.amount - a.amount);
    })(),
    logosAgree: months.every(m => !m.reportedLogos || m.reportedLogos === m.activeLogos),
  };
}


// How much of what a cohort cost to win it has earned back by a given age.
//
// The ratio chart answers this with a multiple, which reads as alarming at an
// age where a healthy cohort is legitimately still below one. A share of cost
// recovered says the same thing without the arithmetic getting in the way:
// recovering half your cost by month six against a previous year's full
// recovery is a fact that needs no explaining.
//
// Contribution uses the measured cost of sales for the month rather than an
// assumed margin, so this moves when the cost of serving customers moves.
export function costRecovery(data, cohorts, { age = 6 } = {}) {
  const spend = new Map(data.cacMonthly.map(r => [r.month, r.cacTotalActual]));
  const cogs = new Map((data.serve || []).map(r => [r.month, r.cogsPerLogo]));
  if (!cogs.size) return [];

  return cohorts.map(cohort => {
    const cost = spend.get(cohort.month);
    if (cost === undefined || !cohort.size || cohort.maxOffset < age) {
      return { month: cohort.month, value: null, size: cohort.size };
    }
    let recovered = 0;
    for (let k = 0; k <= age; k += 1) {
      const at = monthAdd(cohort.month, k);
      const perLogo = cogs.get(at);
      if (perLogo === undefined || perLogo === null) continue;
      recovered += (cohort.revenue[k] || 0) - perLogo * (cohort.logos[k] || 0);
    }
    return { month: cohort.month, value: recovered / cost, size: cohort.size };
  });
}


// Monthly churn split by how long a customer has been here.
//
// The cohort charts describe intakes and this describes the standing book, cut
// into tenure bands. It exists to answer one objection directly: that what has
// gone wrong is a new customer problem. Every band moved, and the tenured one
// is the largest share of the base, so it carries more of the damage in
// absolute terms even when its rate is lower.
//
// Three bands rather than two, because "new" and "everyone else" hides the
// thing worth seeing. The first months and the months just after onboarding
// ends behave differently from each other, and lumping them together reports
// one rate for two populations.
//
// Customers already present when the window opens have unknowable tenure and
// go in the oldest band, which is the conservative choice: it puts them in the
// band this is trying not to blame.
// Revenue kept month over month, cut by how long the customer has been here.
//
// Chart 31 asks the same question in head count. This one asks it in money,
// and the two do not agree: the logo rate rises with tenure while the revenue
// rate barely moves after the first quarter. A head count treats a $200
// account and a $2,000 account as the same event, and the accounts leaving
// late are mostly the small ones.
//
// Month 0 is reported separately and never blended in. Until mid-2025 the
// joining charge was booked as MRR and came off the next month, so the first
// transition reads about 55% and is a billing artefact rather than decay.
// Folding it into a "under 3 months" band drags that band to 77% and invents
// an early-life cliff that is not there.
//
// NRR keeps expansion, so a band can exceed 100%. GRR caps each customer at
// what they started the month on, so it cannot. The gap between them is what
// expansion is covering.
// Revenue kept by a cohort as it ages, which is the question chart 4 asks of
// the whole book asked of one intake at a time.
//
// The base is the cohort's own starting revenue, so the line begins at 100%
// and falls. It falls for both of the ways revenue actually leaves: customers
// going, and customers staying on less than they arrived on. Each customer is
// capped at what they started on, so expansion cannot lift the line back over
// its own base and a cohort cannot grow its way out of having lost money.
// The uncapped figure is carried alongside for the hover, because the gap
// between them is exactly what expansion is covering.
//
// Starting revenue is a customer's second month, not their first. Until
// mid-2025 a joining charge was booked into eop_mrr and came off again the
// month after, so indexing on month 0 would make a one-off charge ending look
// like a cliff. buildCohorts already takes this view; this follows it.
export function cohortRevenueRetention(cohorts, {
  maxMonths = 24, minCohorts = 3, minBase = 25000,
} = {}) {
  const usable = cohorts.filter(c => (c.retainedStartingRevenue[0] || 0) > 0);
  if (!usable.length) return null;

  const groups = new Map();
  for (const c of usable) {
    const year = c.month.slice(0, 4);
    if (!groups.has(year)) groups.set(year, []);
    groups.get(year).push(c);
  }

  // At each age only the cohorts that have had that long to run are counted,
  // the same rule chart 4 and chart 8 use. The sample therefore shrinks as the
  // line goes right, and the line stops before it is resting on one or two
  // intakes, which would be the oldest customers talking rather than the book.
  const curve = (members, { floor = minBase, needed = minCohorts } = {}) => {
    const points = [];
    for (let age = 0; age < maxMonths; age += 1) {
      const live = members.filter(c => c.maxOffset >= age);
      const base = live.reduce((s, c) => s + (c.retainedStartingRevenue[0] || 0), 0);
      if (live.length < needed || base < floor) break;
      const capped = live.reduce((s, c) => s + (c.cappedRetainedRevenue[age] || 0), 0);
      // Each member weighted by what they were worth at the start, then asked
      // only whether they are still here. Departure is survival, so per cohort
      // this cannot fall: once a customer is gone they stay gone. The blended
      // line can still dip, and when it does it is a cohort ageing out of the
      // sample rather than money coming back, which is picked up below.
      const survivingStart = live.reduce((s, c) => s + (c.retainedStartingRevenue[age] || 0), 0);
      const withExpansion = live.reduce((s, c) => s + (c.survivorRevenue[age] || 0), 0);
      const logoBase = live.reduce((s, c) => s + (c.survivors[0] || 0), 0);
      const logosLeft = live.reduce((s, c) => s + (c.survivors[age] || 0), 0);
      points.push({
        age,
        gross: base ? capped / base : null,
        // The drawn line: the starting revenue that walked out with a customer
        // who is no longer here. Departures only, which is what makes it a
        // running total that cannot come back down.
        departed: base ? 1 - survivingStart / base : null,
        // The wider reading, carried in the hover. Everything of the starting
        // revenue that is no longer arriving, whether the customer left or
        // stayed on less. It is the larger number by a long way, and it is not
        // a running total: a customer who downgrades and later returns to their
        // old rate puts their money back, so this one can fall.
        churned: base ? 1 - capped / base : null,
        net: base ? withExpansion / base : null,
        logos: logoBase ? logosLeft / logoBase : null,
        cohorts: live.length,
        base,
        dollars: capped,
      });
    }
    return points;
  };

  const series = [...groups.keys()].sort().map(year => ({
    key: year,
    label: `${year} intake`,
    cohorts: groups.get(year).length,
    points: curve(groups.get(year)),
  })).filter(s => s.points.length > 1);

  const blended = curve(usable, { needed: 4 });

  // Departure is survival and cannot reverse, so where the blended line falls
  // it is always a cohort leaving the sample as the line runs right. Detected
  // rather than asserted, because which ages kink moves as new data lands.
  blended.dips = blended.filter((p, i) => i > 0 && p.departed < blended[i - 1].departed - 1e-9)
    .map(p => {
      const before = blended[blended.indexOf(p) - 1];
      return { age: p.age, from: before.departed, to: p.departed,
               lostFromSample: before.cohorts - p.cohorts };
    });

  // The slope between one age and the next, which is what a projection needs
  // and what a cumulative curve hides. Read off the blended line.
  const monthly = blended.slice(1).map((p, i) => ({
    age: p.age,
    kept: blended[i].gross ? p.gross / blended[i].gross : null,
  }));

  const at = (points, age) => points.find(p => p.age === age) || null;

  return {
    series,
    blended,
    monthly,
    // The two numbers a reader wants without counting gridlines.
    atYear: at(blended, 12),
    atHalf: at(blended, 6),
  };
}

// Revenue retained at a fixed age, one point per signing month.
//
// Chart 44 follows one intake down its own life. This turns that sideways: how
// much of its opening revenue was a cohort still receiving three, six, nine,
// twelve and eighteen months out, plotted against the month it signed. Each
// line is one horizon, so a point above January 2024 on the twelve-month line
// is what the January 2024 intake had left in January 2025. Read down a column
// and you get chart 44's curve; read along a line and you get whether the
// business is getting better or worse at holding what it sells.
//
// The young cohorts have not lived long enough to have a reading at the longer
// horizons, and leaving those lines to stop short hides the most interesting
// part of the chart, which is what the recent intakes are heading for. They are
// carried forward instead, and marked as carried rather than measured.
// How far cohorts drift from a reference curve, per month carried.
//
// For every cohort and every pair of ages it has lived through, the log of
// how much its own reading moved, less how much the reference says it should
// have. The drift is the least-squares slope of those gaps on the number of
// months between the two ages, through the origin. Charts 45, 46 and 47 each
// carried their own copy of this loop against their own reference; one
// implementation now, each chart passing its reference and its reach.
//
//   top(c)        the oldest age to read cohort c to
//   value(c, a)   the cohort's reading at age a, or null
//   usable(a)     whether the reference can be used at age a
//   reference(a)  the reference curve at age a
function referenceDrift(cohorts, { top, value, usable, reference }) {
  const byGap = new Map();
  const pairs = [];
  let num = 0;
  let den = 0;
  for (const c of cohorts) {
    const last = top(c);
    for (let a = 1; a <= last; a += 1) {
      if (!usable(a)) continue;
      const x = value(c, a);
      if (!x || x <= 0) continue;
      for (let b = a + 1; b <= last; b += 1) {
        if (!usable(b)) continue;
        const y = value(c, b);
        if (!y || y <= 0) continue;
        const moved = Math.log(y / x) - Math.log(reference(b) / reference(a));
        if (!Number.isFinite(moved)) continue;
        const gap = b - a;
        if (!byGap.has(gap)) byGap.set(gap, []);
        byGap.get(gap).push(moved);
        pairs.push({ gap, moved });
        num += moved * gap;
        den += gap * gap;
      }
    }
  }
  return { drift: den ? num / den : 0, byGap, pairs, den };
}

export function revenueRetentionAtAges(cohorts, { ages = [3, 6, 9, 12, 18] } = {}) {
  const usable = cohorts.filter(c => (c.retainedStartingRevenue[0] || 0) > 0);
  if (usable.length < 4) return null;

  const retained = (c, age) => {
    const base = c.retainedStartingRevenue[0];
    return base && c.maxOffset >= age ? c.cappedRetainedRevenue[age] / base : null;
  };

  // The average shape, which is what a young cohort is carried forward along.
  // It stops where fewer than four cohorts have reached, the same rule the rest
  // of the cohort work on this page uses.
  const shape = [];
  for (let age = 0; ; age += 1) {
    const live = usable.filter(c => c.maxOffset >= age);
    if (live.length < 4) break;
    const base = live.reduce((s, c) => s + c.retainedStartingRevenue[0], 0);
    const kept = live.reduce((s, c) => s + (c.cappedRetainedRevenue[age] || 0), 0);
    shape.push(base ? kept / base : null);
  }

  // How far a cohort's own reading has actually moved over a gap of n months,
  // pooled over every cohort and every starting age. This is the spread the
  // forecast carries, measured rather than assumed: a reading carried two
  // months is worth more than one carried twelve, and the interval says so.
  // Bounded by the oldest horizon asked for. Past that the shape rests on a
  // handful of cohorts and wanders, and letting that tail into the spread was
  // putting NaN through the whole calculation and silently dropping every
  // interval on the chart.
  const oldest = Math.max(...ages);
  const usableAge = age => age < shape.length && Number.isFinite(shape[age]) && shape[age] > 0;
  const fit = referenceDrift(usable, {
    top: c => Math.min(c.maxOffset, oldest),
    value: retained,
    usable: usableAge,
    reference: age => shape[age],
  });
  const byGap = fit.byGap;
  // Carrying a reading along the average shape is optimistic, because the
  // average shape is fit on every cohort including the old ones and the newer
  // ones fall away faster. This is that bias, measured: the average log gap per
  // month carried between what the shape predicts and what actually happened.
  // When it was written, a backtest against every cohort and every anchor age
  // had it cutting the year-out error from 7.9 points to 6.4. Rerun on the
  // October 2026 push it no longer cuts the error (7.8 points either way) and
  // moves the bias from +0.4 to -0.5, so it is a correction on the bias of the
  // carry and not an accuracy gain, and the backtest is not rerun on load. It
  // is not a forecast of decline.
  const drift = fit.drift;

  const spreadAt = gap => {
    const xs = byGap.get(gap);
    if (!xs || xs.length < 6) return null;
    const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / (xs.length - 1));
    return Number.isFinite(sd) ? sd : null;
  };

  const rows = usable.map(c => ({
    cohort: c.month,
    logos: c.survivors[0] || 0,
    start: c.retainedStartingRevenue[0],
    age: c.maxOffset,
    points: ages.map(age => {
      const seen = retained(c, age);
      if (seen !== null) return { age, value: seen, forecast: false, lo: null, hi: null };
      // Carried forward from the cohort's own last reading along the average
      // shape. A cohort with almost no life behind it is not carried at all:
      // scaling one month of evidence out to a year is not a forecast.
      const from = c.maxOffset;
      if (from < 2 || !usableAge(age) || !usableAge(from)) {
        return { age, value: null, forecast: true };
      }
      const last = retained(c, from);
      if (last === null) return { age, value: null, forecast: true };
      const value = last * (shape[age] / shape[from]) * Math.exp(drift * (age - from));
      const sd = spreadAt(age - from);
      return {
        age,
        value: Math.min(1, value),
        forecast: true,
        from,
        lo: sd ? Math.max(0, value * Math.exp(-1.96 * sd)) : null,
        hi: sd ? Math.min(1, value * Math.exp(1.96 * sd)) : null,
      };
    }),
  }));

  // The same readings pooled, so the finding can say whether a horizon is
  // drifting without reading it off the picture.
  const pooled = ages.map(age => {
    const live = usable.filter(c => c.maxOffset >= age);
    const base = live.reduce((s, c) => s + c.retainedStartingRevenue[0], 0);
    const kept = live.reduce((s, c) => s + (c.cappedRetainedRevenue[age] || 0), 0);
    return { age, cohorts: live.length, value: base ? kept / base : null, base };
  });

  return { ages, rows, pooled, shape, drift };
}

// The retention curve for a chosen run of signing months.
//
// Chart 44 blends every intake into one curve and chart 45 reads a fixed age
// across all of them. Neither lets you ask the question a forecast actually
// needs: what does the curve look like for the customers we are signing now,
// as against the ones we signed two years ago. This takes a window of signing
// months and draws that window's own curve, so two windows can be compared
// like for like and the newer one is what a forecast should be built on.
//
// The window's curve stops where the window's own youngest cohort stops. Past
// that it is carried along the reference shape with the same measured
// correction chart 45 uses, so the part of the curve the window has not lived
// through is still shown and still marked as carried.
export function windowRetentionCurve(cohorts, { from = null, span = 3, maxAge = 24 } = {}) {
  const usable = cohorts
    .filter(c => (c.retainedStartingRevenue[0] || 0) > 0)
    .sort((a, b) => (a.month < b.month ? -1 : 1));
  if (usable.length < 6) return null;

  const months = usable.map(c => c.month);
  const start = from && months.includes(from) ? from : months[0];
  const startAt = months.indexOf(start);
  const chosen = usable.slice(startAt, startAt + span);
  if (!chosen.length) return null;

  const blend = (group, age) => {
    const live = group.filter(c => c.maxOffset >= age);
    if (!live.length) return null;
    const base = live.reduce((s, c) => s + c.retainedStartingRevenue[0], 0);
    const kept = live.reduce((s, c) => s + (c.cappedRetainedRevenue[age] || 0), 0);
    const logoBase = live.reduce((s, c) => s + (c.survivors[0] || 0), 0);
    const logos = live.reduce((s, c) => s + (c.survivors[age] || 0), 0);
    return base
      ? { value: kept / base, cohorts: live.length, base,
          logos: logoBase ? logos / logoBase : null }
      : null;
  };

  // The reference every window is carried along and compared against: every
  // cohort, the same rule chart 44 uses.
  const shape = [];
  for (let age = 0; age <= maxAge; age += 1) {
    const live = usable.filter(c => c.maxOffset >= age);
    if (live.length < 4) { shape.push(null); break; }
    const b = blend(usable, age);
    shape.push(b ? b.value : null);
  }
  const usableAge = age => age < shape.length && Number.isFinite(shape[age]) && shape[age] > 0;

  // How far a cohort drifts from that shape over a gap of n months, and how
  // much the shape overstates what actually happens per month carried. Both
  // measured on every cohort, both used the same way chart 45 uses them.
  const fit = referenceDrift(usable, {
    top: c => Math.min(c.maxOffset, maxAge),
    value: (c, a) => (c.retainedStartingRevenue[0] && a <= Math.min(c.maxOffset, maxAge)
      ? c.cappedRetainedRevenue[a] / c.retainedStartingRevenue[0] : null),
    usable: usableAge,
    reference: age => shape[age],
  });
  const byGap = fit.byGap;
  const drift = fit.drift;
  const spreadAt = gap => {
    const xs = byGap.get(gap);
    if (!xs || xs.length < 6) return null;
    const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / (xs.length - 1));
    return Number.isFinite(sd) ? sd : null;
  };

  // Measured only as far as every cohort in the window has lived. This was the
  // oldest cohort's age, so solid "measured" points past the youngest rested
  // on one or two of the window's cohorts while being labelled as all of them.
  const youngest = Math.min(...chosen.map(c => c.maxOffset));
  const anchorAge = Math.min(youngest, shape.length - 1);
  const anchor = blend(chosen, anchorAge);

  const curve = [];
  for (let age = 0; age <= maxAge; age += 1) {
    if (!usableAge(age)) break;
    const seen = age <= anchorAge ? blend(chosen, age) : null;
    if (seen) {
      curve.push({ age, value: seen.value, logos: seen.logos, cohorts: seen.cohorts,
                   forecast: false, lo: null, hi: null });
      continue;
    }
    if (!anchor || !usableAge(anchorAge)) break;
    const value = anchor.value * (shape[age] / shape[anchorAge])
      * Math.exp(drift * (age - anchorAge));
    const sd = spreadAt(age - anchorAge);
    curve.push({
      age, value: Math.min(1, value), logos: null, cohorts: chosen.length, forecast: true,
      from: anchorAge,
      lo: sd ? Math.max(0, value * Math.exp(-1.96 * sd)) : null,
      hi: sd ? Math.min(1, value * Math.exp(1.96 * sd)) : null,
    });
  }

  const at = age => curve.find(p => p.age === age) || null;
  return {
    months,
    start,
    span,
    end: chosen[chosen.length - 1].month,
    cohorts: chosen.length,
    logos: chosen.reduce((s, c) => s + (c.survivors[0] || 0), 0),
    startingRevenue: chosen.reduce((s, c) => s + c.retainedStartingRevenue[0], 0),
    anchorAge,
    curve,
    reference: shape.map((v, age) => ({ age, value: v })).filter(p => p.value !== null),
    drift,
    atYear: at(12),
    atHalf: at(6),
  };
}

// What a customer costs to win, as a curve rather than a number.
//
// September fixed price at $2,500 and closed nine; at a $1,500 floor the same
// pipeline was judged good for fourteen. That is one controlled pair, on a
// partial month, and it is directional rather than exact: it gives the slope
// of demand, about two hundred dollars of price per extra customer across that
// stretch, and says nothing about where the curve sits.
//
// So the pair is not used on its own. It is fitted together with where the book
// actually runs, and the form is chosen so the effect diminishes as volume
// rises, which is what the three points together say and what intuition says
// too: the first customers you give up price for are the expensive ones, and by
// the time you are signing thirty a month another one costs almost nothing.
//
//   price(q) = floor + A * q^-k
//
// Monotone by construction, so it cannot bend back and quote a higher price for
// more customers, which a quadratic through the same three points does at about
// thirty-one a month.
export function demandCurve(data) {
  const { byMonth, firstSeen, months, pos } = arrivalTables(data);
  const recent = months.slice(-7, -1);
  let n = 0;
  let mrr = 0;
  // Same population rule as the menu ladder below: priced at the second
  // month, and a customer with no second month is not counted. The first cut
  // fell back to first-month MRR for immediate churners, which put the anchor
  // seventeen per cent above the ladder it was meant to sit on.
  for (const m of recent) {
    const next = months[pos.get(m) + 1];
    if (!next) continue;
    for (const [id, v] of byMonth.get(m)) {
      if (firstSeen.get(id) !== m || v <= 0) continue;
      const second = byMonth.get(next).get(id);
      if (second === undefined || second <= 0) continue;
      n += 1;
      mrr += second;
    }
  }
  // September's counts were a partial month and were given as a slope, not a
  // level: nine at $2,500 against fourteen at a $1,500 floor says how demand
  // falls with price, and nothing about how many a full month produces. The
  // first cut used them as absolute anchors anyway and put fifteen closes a
  // month on the chart where the business expects twenty to thirty.
  //
  // So September fixes the ratio between the two prices and the level is set
  // separately: what a full month at the tested band is expected to close,
  // which is the one number on this chart that comes from judgement rather
  // than data, and is named here so it is one line to change.
  const SEPTEMBER_RATIO = 14 / 9;
  const EXPECTED_AT_TESTED_BAND = 25;
  const anchors = [
    { q: EXPECTED_AT_TESTED_BAND / SEPTEMBER_RATIO, p: 2500,
      label: 'September’s slope, at the expected level' },
    { q: EXPECTED_AT_TESTED_BAND, p: 1500, label: 'Expected closes at a $1,500 floor' },
    { q: n ? n / recent.length : 30, p: n ? mrr / n : 1000, label: 'Trailing six months' },
  ];

  let best = null;
  for (let k = 0.2; k <= 6; k += 0.005) {
    const x = anchors.map(t => t.q ** -k);
    const sx = x.reduce((a, b) => a + b, 0);
    const sy = anchors.reduce((s, t) => s + t.p, 0);
    const sxx = x.reduce((a, b) => a + b * b, 0);
    const sxy = x.reduce((s, v, i) => s + v * anchors[i].p, 0);
    const A = (3 * sxy - sx * sy) / (3 * sxx - sx * sx);
    const floor = (sy - A * sx) / 3;
    if (!(A > 0) || floor < 200 || floor > 1200) continue;
    const err = anchors.reduce((s, t) => s + (floor + A * t.q ** -k - t.p) ** 2, 0);
    if (!best || err < best.err) best = { k, A, floor, err };
  }
  if (!best) best = { k: 1.955, A: 126841, floor: 771, err: 0 };

  const priceFor = q => best.floor + best.A * Math.max(1, q) ** -best.k;
  const volumeFor = p => (p <= best.floor ? 200 : (best.A / (p - best.floor)) ** (1 / best.k));

  // Nobody sells at one price. The curve is a willingness-to-pay ladder: the
  // q-th best prospect will pay priceFor(q) and no more. Quoting everyone the
  // same number either turns away everybody below it or hands the surplus back
  // to everybody above it, and both are visible in the September test, where a
  // fixed $2,500 took $22,500 and a flat $1,500 took $20,998 from the same
  // pipeline.
  //
  // Matching instead: every prospect above the floor pays their own
  // willingness, capped at the ceiling. That is the area under the ladder
  // rather than a rectangle under one point, which is why it beats both.
  const thisYear = [];
  {
    const seen = new Map();
    const at = new Map();
    for (const row of data.customers) {
      if (!row.active) continue;
      if (!at.has(row.month)) at.set(row.month, new Map());
      at.get(row.month).set(row.id, row.eopMrr || 0);
      if (!seen.has(row.id) || row.month < seen.get(row.id)) seen.set(row.id, row.month);
    }
    const ms = [...at.keys()].sort();
    const idx = new Map(ms.map((m, i) => [m, i]));
    const year = ms[ms.length - 1].slice(0, 4);
    // Months are counted only where they can contribute. A signing is priced
    // at its second month, so the last month in the push has signers and no
    // prices, and counting it in the denominator understated every per-month
    // figure on the menu ladder by an eighth.
    const contributing = new Set();
    for (const [id, first] of seen) {
      if (first === ms[0] || first.slice(0, 4) !== year) continue;
      const next = ms[idx.get(first) + 1];
      if (!next) continue;
      const v = at.get(next).get(id);
      if (v === undefined || v <= 0) continue;
      thisYear.push(v);
      contributing.add(first);
    }
    var yearMonths = contributing.size || 1;
  }
  const area = (from, to) => {
    const F = best.floor;
    const term = q => F * q + best.A * q ** (1 - best.k) / (1 - best.k);
    return term(to) - term(from);
  };
  const matched = (ceiling, floor) => {
    const qc = Math.max(0, volumeFor(ceiling));
    // You cannot close more customers than exist. The fitted ladder is
    // asymptotic at its own floor, so volumeFor runs away as the price
    // approaches it -- two hundred a month at a floor of zero, from a pipeline
    // that produces twenty-eight. Capped at the flow actually observed.
    const ceilingOnCount = thisYear.length / yearMonths;
    const qf = Math.min(ceilingOnCount, Math.max(qc, volumeFor(floor)));
    const revenue = qc * ceiling + area(qc, qf);
    return { ceiling, floor, closed: qf, atCeiling: qc, revenue,
             averagePrice: qf ? revenue / qf : 0 };
  };
  // What has closed at each price this year -- which is a record of the price
  // list, not of demand, and the difference matters more than anything else on
  // this chart.
  //
  // The top of the 2026 distribution reads 2300, 2250, 2250, 2250, 2250, 2250,
  // 2250, 2250, 2250, 2000, 2000, 2000, 1869. Eight customers at exactly the
  // same number is not willingness to pay, it is a ceiling on what was being
  // asked for, and there is another pile of fourteen sitting at $1,500 to
  // $1,600. Nothing above $2,300 closed all year because nothing above $2,300
  // was quoted; somebody has paid $5,500 in the history, so the demand is not
  // the thing that was missing.
  //
  // So this series is censored from above by policy. It is a fair reading of
  // demand up to about $2,000, where a real spread of prices was being quoted,
  // and it is worthless above that. September is the only month anybody asked
  // for $2,500, and nine said yes.
  const observed = (ceiling, floor) => {
    const kept = thisYear.filter(v => v >= floor);
    const revenue = kept.reduce((s, v) => s + Math.min(v, ceiling), 0) / yearMonths;
    const closed = kept.length / yearMonths;
    return { ceiling, floor, closed, revenue, averagePrice: closed ? revenue / closed : 0 };
  };

  // Neither series is the demand curve, and pretending either one is would be
  // the dishonest move here.
  //
  // The year's prices are a menu: forty customers at exactly $1,000, twenty-four
  // at $750, twenty-one at $500, sixteen at $1,250, fourteen at $1,500, eight at
  // $2,250. A hundred and seventy-nine of two hundred and twenty-six signings
  // sit on one of fifteen exact numbers. Every one of those is what somebody was
  // quoted, which is a lower bound on what they would have paid and nothing
  // more.
  //
  // September is the only time anyone asked a different question, and nine said
  // yes at $2,500 where the prior eight months had produced nine at $2,250 in
  // total. That is one partial month, so it is not the answer either.
  //
  // So the gap between them is an assumption, and it is put on the chart as a
  // dial instead of being buried in a fit. At nought you keep quoting the menu.
  // At one you collect everything September implies is there. Neither end is a
  // forecast; the honest position is somewhere in between and the reader should
  // be the one to choose it.
  const blend = (ceiling, floorAt, capture = 0.5) => {
    const lo = observed(ceiling, floorAt);
    const hi = matched(ceiling, floorAt);
    const t = Math.max(0, Math.min(1, capture));
    const closed = lo.closed + (hi.closed - lo.closed) * t;
    const revenue = lo.revenue + (hi.revenue - lo.revenue) * t;
    return { ceiling, floor: floorAt, closed, revenue,
             averagePrice: closed ? revenue / closed : 0, capture: t, lo, hi };
  };

  return {
    anchors,
    floor: best.floor,
    k: best.k,
    priceFor,
    matched,
    observed,
    blend,
    expectedAtTestedBand: EXPECTED_AT_TESTED_BAND,
    sampleThisYear: thisYear.length,
    monthsThisYear: yearMonths,
    // How many signings sit on each exact price, largest piles first. The
    // finding reads these rather than carrying numbers that go stale.
    piles: (() => {
      const counts = new Map();
      for (const v of thisYear) counts.set(v, (counts.get(v) || 0) + 1);
      return [...counts].filter(([, c]) => c >= 4)
        .map(([price, customers]) => ({ price, customers }))
        .sort((a, b) => b.customers - a.customers);
    })(),
    atOrAbove: x => thisYear.filter(v => v >= x).length,
    volumeFor,
    // Dollars of price given up for one more customer, at that volume.
    marginAt: q => priceFor(q + 0.5) - priceFor(q - 0.5),
  };
}

function arrivalTables(data) {
  const byMonth = new Map();
  const firstSeen = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!byMonth.has(row.month)) byMonth.set(row.month, new Map());
    byMonth.get(row.month).set(row.id, row.eopMrr || 0);
    if (!firstSeen.has(row.id) || row.month < firstSeen.get(row.id)) {
      firstSeen.set(row.id, row.month);
    }
  }
  const months = [...byMonth.keys()].sort();
  return { byMonth, firstSeen, months, pos: new Map(months.map((m, i) => [m, i])) };
}

// How many customers to expect a month, with the season taken out and put back.
//
// The level is the average of the last three and last six deseasonalised
// months, because three is responsive and six is stable and there is no
// principled reason to prefer either. The interval is the spread of the last
// twelve deseasonalised months, which is what the month-to-month noise has
// actually been rather than an assumed one.
export function arrivalOutlook(data, { horizon = 24 } = {}) {
  const { byMonth, firstSeen, months } = arrivalTables(data);
  const series = months.slice(1).map(m => ({
    month: m,
    n: [...byMonth.get(m).keys()]
      .filter(id => firstSeen.get(id) === m && byMonth.get(m).get(id) > 0).length,
  }));
  if (series.length < 18) return null;

  const counts = series.map(r => r.n);
  // Each month against a centred year of itself, so a trend does not leak into
  // the seasonal factor.
  const centred = counts.map((_, i) => {
    const w = counts.slice(Math.max(0, i - 6), Math.min(counts.length, i + 7));
    return w.reduce((a, b) => a + b, 0) / w.length;
  });
  const gathered = new Map();
  series.forEach((r, i) => {
    if (centred[i] <= 0) return;
    const mm = r.month.slice(5);
    if (!gathered.has(mm)) gathered.set(mm, []);
    gathered.get(mm).push(r.n / centred[i]);
  });
  const factor = new Map([...gathered]
    .map(([mm, xs]) => [mm, xs.reduce((a, b) => a + b, 0) / xs.length]));
  const mean = [...factor.values()].reduce((a, b) => a + b, 0) / (factor.size || 1);
  for (const [k, v] of factor) factor.set(k, v / mean);

  const adjusted = series.map(r => r.n / (factor.get(r.month.slice(5)) || 1));
  const level = w => {
    const s = adjusted.slice(-w);
    return s.reduce((a, b) => a + b, 0) / s.length;
  };
  const base = level(6);
  const last12 = adjusted.slice(-12);
  const m12 = last12.reduce((a, b) => a + b, 0) / last12.length;
  const sd = Math.sqrt(last12.reduce((a, b) => a + (b - m12) ** 2, 0) / (last12.length - 1));

  const last = months[months.length - 1];
  const add = (m, k) => {
    const [y, mo] = m.split('-').map(Number);
    const t = y * 12 + mo - 1 + k;
    return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
  };
  const forward = Array.from({ length: horizon }, (_, i) => {
    const month = add(last, i + 1);
    const f = factor.get(month.slice(5)) || 1;
    return {
      month, factor: f,
      expected: base * f,
      lo: Math.max(0, (base - 1.96 * sd) * f),
      hi: (base + 1.96 * sd) * f,
    };
  });
  return { factor, base, sd, level3: level(3), level6: level(6), forward, series };
}

// The three ways the curve can go, each anchored to something measured rather
// than to a round number. Drawn together when more than one is ticked, because
// the honest answer to "what happens to revenue" is a fan and not a line.
// Two ends of one projection rather than three separate stories.
//
// The trend is the drift chart 45 measured: how much faster a cohort actually
// falls away than the average shape says it should. Trying hard is the top of
// that estimate's own 95% interval, which is the honest shape of "we push on
// retention and it works" -- it is not a different world, it is the good end of
// this one.
//
// The interval is clustered by cohort. The drift is fitted on four thousand
// overlapping pairs drawn from thirty-two cohorts, and treating those as four
// thousand independent observations understates the error elevenfold.
export const CHURN_MODES = [
  { key: 'trend', label: 'On current trend', numbered: true,
    headline: 'Revenue keeps falling away the way it has been',
    blurb: 'Each new intake loses its revenue a little faster than the one before, at '
      + 'the rate measured across every cohort on the book. Nothing is done about it.' },
  { key: 'effort', label: 'Retention improves', numbered: true,
    headline: 'Retention work lands, at the good end of what the data allows',
    blurb: 'The top of the 95% interval on that same measurement: retention gains about '
      + '4% a year instead of losing about 4%. Not a different world, the good end of '
      + 'this one.' },
];

// There is one pricing policy, not four. Matching is the policy; the band and
// the pipeline are the two things you can actually decide, so the cards are
// combinations of those rather than alternative ways to price.
export const SCENARIO_CARDS = [
  { key: 'band', label: 'Hold the tested band', floor: 1500, ceiling: 2500,
    headline: '$2,500 down to $1,500',
    detail: 'The band September tested. Turn away anything under $1,500.' },
  { key: 'wider', label: 'Open the floor', floor: 1000, ceiling: 2500,
    headline: '$2,500 down to $1,000',
    detail: 'Take business down to $1,000 as well, so the demand curve has a wider band '
      + 'to close in.' },
];

// Revenue forward, under one churn assumption and one point on the demand
// curve. The book decays along the capped revenue retention of every cohort
// blended together, each month of new business along the curve of
// the six newest cohorts with a year behind them, and the carry is corrected
// by a drift measured the way chart 45 measures its own.
export const MWTP_CEILING = 2500;

// New customers a month: the deseasonalised level of the last six months with
// the season put back, and the top of its 95% interval as the hopeful case.
export const PROSPECT_MODES = [
  { key: 'expected', label: 'Expected trend', numbered: true,
    headline: 'New customers keep arriving at the recent rate',
    blurb: 'The last six months with the season taken out, then each coming month’s '
      + 'own season put back: more in October, fewer in December.' },
  { key: 'upper', label: 'Upper end', numbered: true,
    headline: 'A good run of months, inside what the data has actually done',
    blurb: 'The top of the 95% interval on that rate, from the spread of the last twelve '
      + 'months. Not a stretch target; the better half of normal.' },
];

export function leverProjection(data, cohorts, {
  floor = 1500, ceiling = MWTP_CEILING, prospects = 'expected', churn = 'trend', months = 24,
  costBasis = 'staffed',
} = {}) {
  const usable = cohorts.filter(c => (c.retainedStartingRevenue[0] || 0) > 0);
  if (usable.length < 8) return null;

  const shapeFrom = group => {
    const out = [];
    for (let age = 0; ; age += 1) {
      const live = group.filter(c => c.maxOffset >= age);
      if (live.length < 4) break;
      const base = live.reduce((s, c) => s + c.retainedStartingRevenue[0], 0);
      if (!base) break;
      out.push(live.reduce((s, c) => s + (c.cappedRetainedRevenue[age] || 0), 0) / base);
    }
    return out;
  };
  const extend = (curve, to) => {
    const out = curve.slice();
    if (out.length < 7) return out;
    const rate = Math.min(0.995, (out[out.length - 1] / out[out.length - 6]) ** (1 / 5));
    while (out.length <= to) out.push(out[out.length - 1] * rate);
    return out;
  };
  // Truncated at two years before anything is extrapolated. Past that the blend
  // rests on four cohorts and wanders upward, which an extrapolator reads as
  // growth and which had the book losing 29% of itself a year where every other
  // measure on this page says 39%.
  const MEASURED_TO = 24;
  const referenceRaw = shapeFrom(usable).slice(0, MEASURED_TO);
  const reference = extend(referenceRaw, months + 40);

  const grown = usable.filter(c => c.maxOffset >= 12);
  const pickCurve = list => {
    const raw = shapeFrom(list).slice(0, MEASURED_TO);
    return raw.length >= 13 ? extend(raw, months + 40) : reference;
  };
  const held = pickCurve(grown.length >= 6 ? grown.slice(-6) : usable.slice(0, 6));

  // The same two curves in head count. Survival, so a customer who leaves and
  // returns is not counted twice and the line can only fall.
  const logoShapeFrom = group => {
    const out = [];
    for (let age = 0; ; age += 1) {
      const live = group.filter(c => c.maxOffset >= age);
      if (live.length < 4) break;
      const base = live.reduce((s, c) => s + (c.survivors[0] || 0), 0);
      if (!base) break;
      out.push(live.reduce((s, c) => s + (c.survivors[age] || 0), 0) / base);
    }
    return out;
  };
  const logoRef = extend(logoShapeFrom(usable).slice(0, MEASURED_TO), months + 40);
  const logoHeldRaw = logoShapeFrom(grown.length >= 6 ? grown.slice(-6) : usable.slice(0, 6))
    .slice(0, MEASURED_TO);
  const logoHeld = logoHeldRaw.length >= 13 ? extend(logoHeldRaw, months + 40) : logoRef;
  const best = pickCurve(grown.slice(0, 6));

  const topOf = c => Math.min(c.maxOffset, referenceRaw.length - 1, 24);
  const fit = referenceDrift(usable, {
    top: topOf,
    value: (c, a) => (a <= topOf(c) ? c.cappedRetainedRevenue[a] / c.retainedStartingRevenue[0] : null),
    usable: a => Boolean(reference[a]),
    reference: a => reference[a],
  });
  const pairs = fit.pairs;
  const den = fit.den;
  const drift = fit.drift;
  // Clustered on cohorts, not on pairs. The pairs overlap heavily -- every
  // cohort contributes one for each ordering of its own ages -- so the naive
  // standard error is about a tenth of the real one.
  let sse = 0;
  for (const o of pairs) sse += (o.moved - drift * o.gap) ** 2;
  const seNaive = pairs.length > 1 && den
    ? Math.sqrt(sse / (pairs.length - 1) / den) : 0;
  const driftSe = seNaive * Math.sqrt(pairs.length / Math.max(1, usable.length));

  const live = [];
  let covered = 0;
  let coveredLogos = 0;
  for (const c of cohorts) {
    const mrr = c.revenue[c.maxOffset] || 0;
    const logos = c.survivors[c.maxOffset] || 0;
    if (mrr <= 0 && logos <= 0) continue;
    live.push({ age: c.maxOffset, mrr, logos });
    covered += mrr;
    coveredLogos += logos;
  }
  const activeNow = data.customers.filter(r => r.active && r.month === data.lastMonth).length;
  const censoredLogos = Math.max(0, activeNow - coveredLogos);
  const logoMatureRate = (() => {
    const raw = logoShapeFrom(usable).slice(0, MEASURED_TO);
    const last = raw.length - 1;
    return raw[last] && raw[last - 6] ? (raw[last] / raw[last - 6]) ** (1 / 6) : 0.96;
  })();

  // Costs, read off the page's own cost work rather than assumed. Acquisition
  // spend is held at its last three months, because it is mostly salaries and
  // does not move with the number closed; that is exactly why cost per logo
  // jumps in a month when closes fall. Cost to serve is chart 48's rollup over
  // every active logo, not chart 39's paying ones.
  // The same rules chart 48 rolls up, so the after-costs view here and the
  // table there agree to the dollar.
  const rules = costRunRates(data, { basis: costBasis });
  const acquisitionPerMonth = rules.acquisition;
  const acq = acquisitionCosts(data, { months: 6 });
  const bookNow = data.customers
    .filter(r => r.active && r.month === data.lastMonth)
    .reduce((s, r) => s + (r.eopMrr || 0), 0);
  const serveNow = rules.fixedServe + rules.perLogo * activeNow + rules.perRevenue * bookNow;
  const acquisitionNow = acquisitionPerMonth + rules.acquisitionShare * bookNow;
  const servePerLogo = activeNow ? serveNow / activeNow : 0;
  const book = data.customers
    .filter(r => r.active && r.month === data.lastMonth)
    .reduce((s, r) => s + (r.eopMrr || 0), 0);
  const censored = Math.max(0, book - covered);
  // From the last six measured ages, not from the first extrapolated one.
  // reference[24] is the first point past the truncation and is itself the
  // product of this same slope, so using it here was a measured label on an
  // extrapolated number.
  const lastMeasured = referenceRaw.length - 1;
  const matureRate = referenceRaw[lastMeasured] && referenceRaw[lastMeasured - 6]
    ? (referenceRaw[lastMeasured] / referenceRaw[lastMeasured - 6]) ** (1 / 6) : 0.97;

  const demand = demandCurve(data);
  const outlook = arrivalOutlook(data, { horizon: months });

  // One month of new business, priced by matching. The ladder is September's,
  // because September is the only month anybody priced by matching and the
  // year's prices are a menu that says what was quoted rather than what would
  // have been paid; that is the one assumption on this chart and the note says
  // so. The ladder is scaled by how many prospects the season and the trend say
  // will turn up, against the six-month level the ladder was measured on.
  const matched = demand.matched(ceiling, floor);
  const level = outlook ? outlook.base : demand.anchors[2].q;
  const scaleAt = i => {
    if (!outlook) return 1;
    const f = outlook.forward[i];
    return (prospects === 'upper' ? f.hi : f.expected) / Math.max(1, level);
  };
  const soldAt = i => matched.closed * scaleAt(i);
  const revenueAt = i => matched.revenue * scaleAt(i);

  // One curve, two drifts. Trying hard is the top of the drift's own interval
  // and reaches the book already on the shelf as well as the cohorts not yet
  // signed, because a retention programme that only helped customers who have
  // not arrived yet would be a strange programme.
  const curveFor = () => held;
  const driftFor = mode => (mode === 'effort' ? drift + 1.96 * driftSe : drift);
  // The drift is a carry-forward correction: it says how much faster a cohort
  // falls away than the average shape predicts once you carry it along that
  // shape. The existing book is carried along the reference, so it takes the
  // whole drift. New business follows the newest cohorts' own measured curve,
  // which already sits a fifth below the reference at a year, and carrying the
  // drift onto that counted the deterioration twice. New cohorts take only the
  // difference between the chosen mode and the trend, which is nought on trend
  // and the effort lift when trying hard.
  const newCohortDrift = mode => driftFor(mode) - drift;

  const run = mode => {
    const newCurve = curveFor();
    const d = driftFor(mode);
    const dNew = newCohortDrift(mode);
    const out = { mrr: [], logos: [], ongoing: [], acquisition: [], contribution: [] };
    for (let h = 1; h <= months; h += 1) {
      let total = 0;
      let heads = 0;
      for (const c of live) {
        const to = c.age + h;
        total += c.mrr * ((reference[to] && reference[c.age])
          ? (reference[to] / reference[c.age]) * Math.exp(d * h)
          : matureRate ** h);
        heads += c.logos * ((logoRef[to] && logoRef[c.age])
          ? (logoRef[to] / logoRef[c.age]) * Math.exp(d * h)
          : logoMatureRate ** h);
      }
      total += censored * (matureRate * Math.exp(d)) ** h;
      heads += censoredLogos * (logoMatureRate * Math.exp(d)) ** h;
      for (let k = 1; k <= h; k += 1) {
        const age = h - k;
        const money = revenueAt(k - 1);
        total += money * (newCurve[age] ?? newCurve[newCurve.length - 1])
          * Math.exp(dNew * age);
        heads += soldAt(k - 1) * (logoHeld[age] ?? logoHeld[logoHeld.length - 1])
          * Math.exp(dNew * age);
      }
      const ongoing = rules.fixedServe + rules.perLogo * heads + rules.perRevenue * total;
      const acquisition = acquisitionPerMonth + rules.acquisitionShare * total;
      out.mrr.push(total);
      out.logos.push(heads);
      out.ongoing.push(ongoing);
      out.acquisition.push(acquisition);
      out.contribution.push(total - ongoing - acquisition);
    }
    return out;
  };

  const paths = {};
  for (const m of CHURN_MODES) paths[m.key] = run(m.key);
  const chosen = (paths[churn] || paths.trend).mrr;

  const settled = soldAt(0);
  const crosses = series => {
    const i = series.findIndex(v => v >= 1e6);
    return i < 0 ? null : i + 1;
  };
  const logosNow = activeNow;

  return {
    months, book, drift, demand, outlook,
    paths, path: chosen,
    reaches: Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, crosses(v.mrr)])),
    logosNow, servePerLogo, acquisitionPerMonth: acquisitionNow, costBasis,
    driftSe,
    cacNow: acq && acq.logos.length
      ? acq.totals.reduce((a, b) => a + b, 0) / Math.max(1, acq.logos.reduce((a, b) => a + b, 0))
      : null,
    matched, floor, ceiling, prospects,
    settledVolume: settled,
    settledPrice: matched.averagePrice,
    newMrr: revenueAt(0),
  };
}

// Each cost group carried forward on the thing that actually moves it.
//
// Chart 33's seven groups do not move together. Four of them are payroll,
// which steps when someone is hired or let go and otherwise sits still, so
// they are held at the last quarter's run rate: the trailing six would carry
// staffing that has already gone, and support has fallen a third in that time.
// Platform cost of sales follows the customer and is a rate per active logo.
// Revenue share follows the bill and is a rate on revenue; its rate is the
// median of the trailing six rather than the mean, so a month whose
// revenue-share credit posts late (August 2026's arrived with the September
// close, 19 Oct 2026) cannot carry an invoice without its credit for a year. Depreciation is shown and left out of
// the total, because it is not cash.
export const COST_DRIVERS = {
  acquisition: { driver: 'fixed', window: 3,
    why: 'Sales, marketing and partnerships payroll. Held at the last quarter.' },
  platform: { driver: 'perLogo', window: 6,
    why: 'Software and hosting. Follows the customer.' },
  support: { driver: 'fixed', window: 3,
    why: 'Support and success payroll. Held at the last quarter.' },
  revshare: { driver: 'perRevenue', window: 6, robust: true,
    why: 'Merchant fees and revenue share, paid on what customers bill. A rate on revenue, median of the last six.' },
  ga: { driver: 'fixed', window: 3,
    why: 'Rent, insurance, legal and the G&A payroll. Held at the last quarter.' },
  rd: { driver: 'fixed', window: 3,
    why: 'Product engineering payroll. Held at the last quarter.' },
  da: { driver: 'fixed', window: 3, nonCash: true,
    why: 'Non-cash. Shown, and left out of the total.' },
};

// The same rules boiled down to four numbers, so chart 47 can cost its own
// projection without a projection to hand to costForecast. Built from the
// same COST_DRIVERS, so the two agree by construction.
// Two ways to carry the payroll lines, because two years of history and the
// last quarter say different things. Held at the last quarter is a hiring
// freeze. As a share of revenue is what those lines actually did across four
// half-years: acquisition ran at 26, 24, 33 and 26 per cent of MRR, G&A at 14,
// 20, 22 and 21. The share used is the last three months', so the line starts
// where the business is now and scales from there rather than jumping back to
// a ratio the cuts have already left behind. Platform and revenue share keep
// their own drivers under both, because they follow the customer and the bill
// whatever the staffing does.
export const COST_BASES = [
  { key: 'staffed', label: 'As staffed now',
    headline: 'Payroll lines held at the last quarter',
    blurb: 'A hiring freeze. Acquisition, support, G&A and R&D stay where the last three '
      + 'months left them while the book grows underneath.' },
  { key: 'scales', label: 'Grows with the book',
    headline: 'Payroll lines keep their share of revenue',
    blurb: 'What two years of history did: each payroll line at its last-quarter share of '
      + 'MRR, applied to the revenue chart 47 projects. G&A alone ran at a fifth of '
      + 'revenue for eighteen months.' },
];

const payrollShare = (tail, amounts, mrrBy) => {
  const rates = tail.map((m, i) => (mrrBy.get(m) ? amounts[i] / mrrBy.get(m) : null))
    .filter(v => v !== null);
  return rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
};

export function costRunRates(data, { basis = 'staffed' } = {}) {
  if (!data.expenses) {
    return { acquisition: 0, fixedServe: 0, perLogo: 0, perRevenue: 0, acquisitionShare: 0 };
  }
  const allMonths = [...new Set(data.expenses.map(e => e.month))].sort();
  const logosBy = new Map();
  const mrrBy = new Map();
  for (const r of data.customers) {
    if (!r.active) continue;
    logosBy.set(r.month, (logosBy.get(r.month) || 0) + 1);
    mrrBy.set(r.month, (mrrBy.get(r.month) || 0) + (r.eopMrr || 0));
  }
  const median = xs => { const t = [...xs].sort((a, b) => a - b); return t.length ? t[Math.floor(t.length / 2)] : 0; };
  const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  // Under 'scales', acquisition becomes a share of revenue too, but it is kept
  // apart from the other payroll so chart 47 can still show it separately.
  const out = { acquisition: 0, fixedServe: 0, perLogo: 0, perRevenue: 0, acquisitionShare: 0 };
  for (const g of COST_GROUPS) {
    const rule = COST_DRIVERS[g.key] || { driver: 'fixed', window: 3 };
    if (rule.nonCash) continue;
    const tail = allMonths.slice(-rule.window);
    const amounts = tail.map(m => {
      let t = 0;
      for (const e of data.expenses) if (e.month === m && g.match(e)) t += e.amount;
      return t;
    });
    if (rule.driver === 'fixed') {
      if (basis === 'scales') {
        const share = payrollShare(tail, amounts, mrrBy);
        if (g.key === 'acquisition') out.acquisitionShare += share;
        else out.perRevenue += share;
      } else if (g.key === 'acquisition') out.acquisition += mean(amounts);
      else out.fixedServe += mean(amounts);
    } else if (rule.driver === 'perLogo') {
      const rates = tail.map((m, i) => (logosBy.get(m) ? amounts[i] / logosBy.get(m) : null)).filter(v => v !== null);
      out.perLogo += rule.robust ? median(rates) : mean(rates);
    } else {
      const rates = tail.map((m, i) => (mrrBy.get(m) ? amounts[i] / mrrBy.get(m) : null)).filter(v => v !== null);
      out.perRevenue += rule.robust ? median(rates) : mean(rates);
    }
  }
  return out;
}

export function costForecast(data, projection, { months = 12, basis = 'staffed' } = {}) {
  if (!projection || !data.expenses) return null;
  const allMonths = [...new Set(data.expenses.map(e => e.month))].sort();
  const byMonthTotals = new Map();
  for (const g of COST_GROUPS) {
    const series = allMonths.map(m => {
      let s = 0;
      for (const e of data.expenses) if (e.month === m && g.match(e)) s += e.amount;
      return s;
    });
    byMonthTotals.set(g.key, series);
  }

  // Drivers, aligned to the same months.
  const logosBy = new Map();
  const mrrBy = new Map();
  for (const r of data.customers) {
    if (!r.active) continue;
    logosBy.set(r.month, (logosBy.get(r.month) || 0) + 1);
    mrrBy.set(r.month, (mrrBy.get(r.month) || 0) + (r.eopMrr || 0));
  }
  const median = xs => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

  const groups = COST_GROUPS.map(g => {
    const rule = COST_DRIVERS[g.key] || { driver: 'fixed', window: 3 };
    const series = byMonthTotals.get(g.key);
    const tail = allMonths.slice(-rule.window);
    const amounts = tail.map((_, i) => series[series.length - rule.window + i]);
    let rate = 0;
    let unit = '';
    let driver = rule.driver;
    if (rule.driver === 'fixed' && basis === 'scales' && !rule.nonCash) {
      driver = 'perRevenue';
      rate = payrollShare(tail, amounts, mrrBy);
      unit = 'of revenue';
    } else if (rule.driver === 'fixed') {
      rate = mean(amounts);
      unit = 'a month';
    } else if (rule.driver === 'perLogo') {
      const rates = tail.map((m, i) => (logosBy.get(m) ? amounts[i] / logosBy.get(m) : null))
        .filter(v => v !== null);
      rate = rule.robust ? median(rates) : mean(rates);
      unit = 'per active customer';
    } else {
      const rates = tail.map((m, i) => (mrrBy.get(m) ? amounts[i] / mrrBy.get(m) : null))
        .filter(v => v !== null);
      rate = rule.robust ? median(rates) : mean(rates);
      unit = 'of revenue';
    }
    const path = Array.from({ length: months }, (_, i) => {
      if (driver === 'fixed') return rate;
      if (driver === 'perLogo') return rate * projection.logos[i];
      return rate * projection.mrr[i];
    });
    return {
      key: g.key, label: g.label, hint: g.hint,
      driver, why: rule.why, nonCash: !!rule.nonCash,
      window: rule.window, rate, unit,
      nowMonthly: series[series.length - 1],
      runRate: driver === 'fixed' ? rate
        : driver === 'perLogo' ? rate * (logosBy.get(allMonths[allMonths.length - 1]) || 0)
        : rate * (mrrBy.get(allMonths[allMonths.length - 1]) || 0),
      path,
      total: path.reduce((a, b) => a + b, 0),
    };
  });

  const cash = groups.filter(g => !g.nonCash);
  const totalPath = Array.from({ length: months }, (_, i) =>
    cash.reduce((s, g) => s + g.path[i], 0));
  const acquisitionPath = (groups.find(g => g.key === 'acquisition') || { path: [] }).path;
  const servePath = Array.from({ length: months }, (_, i) =>
    cash.filter(g => g.key !== 'acquisition').reduce((s, g) => s + g.path[i], 0));
  return {
    basis, months, groups, totalPath, acquisitionPath, servePath,
    revenuePath: projection.mrr.slice(0, months),
    contributionPath: Array.from({ length: months }, (_, i) => projection.mrr[i] - totalPath[i]),
    lastMonth: allMonths[allMonths.length - 1],
  };
}

export function churnByTenure(data, { cuts = [3, 6, 12] } = {}) {
  const live = new Map();
  const firstSeen = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!live.has(row.month)) live.set(row.month, new Set());
    live.get(row.month).add(row.id);
    if (!firstSeen.has(row.id) || row.month < firstSeen.get(row.id)) {
      firstSeen.set(row.id, row.month);
    }
  }
  const months = [...live.keys()].sort();
  const position = new Map(months.map((m, i) => [m, i]));

  // Bands are built from the cut points so the labels and the arithmetic can
  // never disagree: [0,3) then [3,6) then [6,infinity).
  const edges = [0, ...cuts, Infinity];
  const bands = edges.slice(0, -1).map((from, i) => {
    const to = edges[i + 1];
    return {
      from,
      to,
      key: to === Infinity ? `${from}plus` : `${from}-${to}`,
      label: to === Infinity
        ? `${from} months and over`
        : (from === 0 ? `Under ${to} months` : `${from} to ${to} months`),
    };
  });

  const rows = months.slice(1).map((month, i) => {
    const before = live.get(months[i]);
    const now = live.get(month);
    const tally = bands.map(() => ({ base: 0, gone: 0 }));
    let totalGone = 0;

    for (const id of before) {
      const censored = firstSeen.get(id) === months[0];
      const tenure = position.get(months[i]) - position.get(firstSeen.get(id));
      const gone = !now.has(id);
      // A censored customer has no knowable tenure and goes in the last band.
      const index = censored
        ? bands.length - 1
        : bands.findIndex(b => tenure >= b.from && tenure < b.to);
      tally[index].base += 1;
      if (gone) { tally[index].gone += 1; totalGone += 1; }
    }

    return {
      month,
      bands: bands.map((b, k) => ({
        ...b,
        base: tally[k].base,
        gone: tally[k].gone,
        rate: tally[k].base ? tally[k].gone / tally[k].base : null,
        // What this band contributes to everyone who left that month, which is
        // the part that decides where fixing it would actually help.
        shareOfLosses: totalGone ? tally[k].gone / totalGone : null,
      })),
      totalGone,
      base: tally.reduce((s, x) => s + x.base, 0),
    };
  });

  rows.bands = bands;
  return rows;
}


// Customers present in every count who are paying nothing.
//
// Presence on this page is an event type, not an amount, so a customer booked
// down to zero MRR is still a live logo in every count that follows. This is
// the measurement underneath the cancellation policy, the gap between the logo
// and money retention curves, and a good deal of the revenue churn. It has
// been asserted in several notes and never drawn.
// Customers still counted present who have shown no sign of life.
//
// Presence here is an event type, not an amount. A customer the pipeline has
// not booked as departed stays a live logo however long they go without
// paying, which is right for a late payment and wrong for an account that
// quietly stopped. The two are indistinguishable from this side, so this
// counts rather than decides: calling silence a departure would change the
// base, the churn count and every per-logo figure on the page, and that is a
// judgement for a person rather than a rule invented to tidy a number.
//
// Measured backwards from the trailing month, because a gap in the middle of
// a life is a late payment and a run at the end is the ambiguous case.
export function silentLogos(data, { months = 6 } = {}) {
  const last = data.lastMonth;
  if (!last) return null;

  const byCustomer = new Map();
  for (const row of data.customers) {
    if (!byCustomer.has(row.id)) byCustomer.set(row.id, []);
    byCustomer.get(row.id).push(row);
  }

  const silent = [];
  let liveCount = 0;
  for (const own of byCustomer.values()) {
    own.sort((x, y) => x.month.localeCompare(y.month));
    const tail = own[own.length - 1];
    if (!tail || tail.month !== last || !tail.active) continue;
    liveCount += 1;

    let run = 0;
    for (let i = own.length - 1; i >= 0; i -= 1) {
      const r = own[i];
      if ((r.netCash || 0) === 0 && (r.eopMrr || 0) === 0) run += 1;
      else break;
    }
    if (run >= months) {
      silent.push({
        id: tail.id,
        name: tail.name,
        months: run,
        lifetimeCash: own.reduce((s, r) => s + (r.netCash || 0), 0),
      });
    }
  }

  silent.sort((x, y) => y.months - x.months);
  return {
    threshold: months,
    live: liveCount,
    silent,
    share: liveCount ? silent.length / liveCount : 0,
    lifetimeCash: silent.reduce((s, r) => s + r.lifetimeCash, 0),
    longest: silent.length ? silent[0].months : 0,
  };
}

export function zeroMrrShare(data) {
  // A never-payer is a record to clean up, not a customer who stopped paying.
  // Counting them here made this chart 15% larger than the thing it describes.
  const never = neverPaidIds(data);
  const live = new Map();
  const zero = new Map();
  const zeroCash = new Map();
  for (const row of data.customers) {
    if (!row.active || never.has(row.id)) continue;
    live.set(row.month, (live.get(row.month) || 0) + 1);
    if (!(row.eopMrr > 0)) {
      zero.set(row.month, (zero.get(row.month) || 0) + 1);
      // Some of these are real customers whose MRR is simply not booked; the
      // rest have no money attached at all. Worth separating, because they are
      // different problems.
      const anyMoney = (row.netCash || 0) > 0 || (row.usage || 0) > 0
        || (row.oneTime || 0) > 0;
      if (!anyMoney) zeroCash.set(row.month, (zeroCash.get(row.month) || 0) + 1);
    }
  }
  return [...live.keys()].sort().map(month => ({
    month,
    base: live.get(month),
    zero: zero.get(month) || 0,
    share: live.get(month) ? (zero.get(month) || 0) / live.get(month) : null,
    noMoneyAtAll: zeroCash.get(month) || 0,
    noMoneyShare: live.get(month) ? (zeroCash.get(month) || 0) / live.get(month) : null,
  }));
}


// Acquisition cost broken out by category, month by month.
//
// The categories are the ones the spend actually divides into, not the
// ledger's own sections: who you employ to sell, what you buy to generate
// demand, and what it costs to stand in a room with customers. The bucket
// rules are the pipeline's; only the grouping is here.
//
// Partnerships is the one split line that reaches acquisition, at 100%.
// Customer Success is settled at 0% and Technical Account Manager sits in
// cost of sales, so neither appears. The total reconciles to
// cac_total_actual, which is what the pipeline itself reports.
export const COST_CATEGORIES = [
  { key: 'ae',          label: 'Account Executives',   match: /Account Executive/i },
  { key: 'sdr',         label: 'SDR',                  match: /SDR/i },
  { key: 'salesmgmt',   label: 'Sales management',     match: /Sales Management/i },
  { key: 'partnerships',label: 'Partnerships',         match: /Partnerships/i },
  { key: 'affiliate',   label: 'Affiliate marketing',  match: /Affiliate/i },
  { key: 'services',    label: 'Agencies and services',match: /Professional Services/i },
  { key: 'advertising', label: 'Advertising',          match: /Advertising/i },
  { key: 'software',    label: 'Sales software',       match: /S&M - Software/i },
  { key: 'events',      label: 'Trade shows and events',match: /6100-07/ },
  { key: 'travel',      label: 'Travel',               match: /6100-4[1-5]/ },
];

// How many logos started in each month, on the one count the page keeps:
// customers dated by their first revenue, the cohort size charts 1, 2 and 17
// divide by. The month that opens the window is null rather than its cohort
// size, because only customers with a Stripe start date can be dated there and
// a month of spend over that partial count is about the count. Cached per
// load, because several charts ask and buildCohorts is the expensive part.
const startedCache = new WeakMap();
// Months QuickBooks had not closed when the push was taken. Until a month
// closes, its Stripe revenue sits in 4000-96 Revenue Clearing and the month's
// adjusting entries are not posted, so every cost line in it may still move.
// A closed month carries at most a small residue there (under 3% of revenue
// in 2024); an unclosed one carries about all of it. Half is the line.
export function unclosedMonths(data) {
  const clearing = new Map();
  const revenue = new Map();
  for (const r of data.expenses) {
    const a = r.account || '';
    if (r.amount === null || !/^4000-/.test(a)) continue;
    revenue.set(r.month, (revenue.get(r.month) || 0) + r.amount);
    if (/^4000-96/.test(a)) clearing.set(r.month, (clearing.get(r.month) || 0) + r.amount);
  }
  return [...clearing.keys()].filter(m => {
    const total = revenue.get(m) || 0;
    return total > 0 && clearing.get(m) >= total * 0.5;
  }).sort();
}

export function logosStarted(data, cohorts = null) {
  if (!cohorts && startedCache.has(data)) return startedCache.get(data);
  const built = cohorts || buildCohorts(data);
  const started = new Map(built.map(c => [c.month, c.month === built.windowStart ? null : c.size]));
  if (!cohorts) startedCache.set(data, started);
  return started;
}

export function acquisitionCosts(data, { months = 12, cohorts = null } = {}) {
  const rows = data.expenses.filter(isAcquisition);

  const all = [...new Set(rows.map(e => e.month))].sort();
  const window = all.slice(-months);
  const inWindow = new Set(window);

  const byCategory = new Map();
  for (const c of COST_CATEGORIES) byCategory.set(c.key, new Map());
  const other = new Map();

  for (const e of rows) {
    if (!inWindow.has(e.month)) continue;
    const cat = COST_CATEGORIES.find(c => c.match.test(e.account || ''));
    const target = cat ? byCategory.get(cat.key) : other;
    target.set(e.month, (target.get(e.month) || 0) + (e.amount || 0));
  }

  // The cohort count, not the summary's new_logos, which the loader does not
  // read: in the first month of the window the two parted by 67 against 23.
  const logos = logosStarted(data, cohorts);
  const reported = new Map(data.cacMonthly.map(r => [r.month, r.reported]));

  const categories = COST_CATEGORIES.map(c => ({
    key: c.key,
    label: c.label,
    values: window.map(m => byCategory.get(c.key).get(m) || 0),
  }));
  const otherValues = window.map(m => other.get(m) || 0);
  if (otherValues.some(v => v > 0)) {
    categories.push({ key: 'other', label: 'Other acquisition', values: otherValues });
  }

  const totals = window.map((m, i) => categories.reduce((s, c) => s + c.values[i], 0));

  return {
    months: window,
    categories,
    totals,
    logos: window.map(m => logos.get(m) ?? null),
    costPerLogo: window.map((m, i) => {
      const n = logos.get(m);
      return n ? totals[i] / n : null;
    }),
    // What the pipeline says the same months cost, so the table can show
    // whether this build and the workbook agree.
    reported: window.map(m => reported.get(m) ?? null),
  };
}

// The whole book pooled, in logos and in money, on the same basis as chart 8.
//
// At each age the count is every customer of every cohort that has had that
// long to run, so nothing is excluded for being young and the line stops where
// the time does. The sample therefore shrinks as the line runs right, and the
// count behind each point is returned so the chart can show it.
//
// Both lines are indexed to month 1 rather than month 0. Month 0 carries the
// joining charge that was booked as MRR until mid-2025 and a part-billed first
// month besides, so indexing there would put a fee dropping out into the
// revenue line as though it were churn. Indexing both the same way is what
// makes the gap between them mean something: it is expansion and contraction
// among the survivors and nothing else.
export function blendedRetention(cohorts, { minAtRisk = 150, minCohorts = 4, maxMonths = 24 } = {}) {
  const eligible = cohorts.filter(c => c.survivors[1] > 0);
  if (!eligible.length) return [];

  const points = [];
  for (let age = 1; age < maxMonths; age += 1) {
    const live = eligible.filter(c => c.maxOffset >= age);
    const logoBase = live.reduce((s, c) => s + c.survivors[1], 0);
    const revenueBase = live.reduce((s, c) => s + (c.survivorRevenue[1] || 0), 0);
    // A tail resting on one or two cohorts is the oldest customers talking,
    // not the book, so the line stops before it gets there.
    if (live.length < minCohorts || logoBase < minAtRisk) break;
    points.push({
      offset: age,
      logos: logoBase ? live.reduce((s, c) => s + c.survivors[age], 0) / logoBase : null,
      // Both on the survivors, so the gap between the lines is expansion and
      // contraction among the customers who stayed rather than a difference in
      // who is being counted.
      revenue: revenueBase
        ? live.reduce((s, c) => s + (c.survivorRevenue[age] || 0), 0) / revenueBase : null,
      cohorts: live.length,
      atRisk: logoBase,
    });
  }

  // Where the logo line reads better than the month before. Survival cannot
  // rise, so it is always a cohort ageing out of the sample. Detected rather
  // than described, because the sample thins as the line runs right and which
  // months kink will move as new data lands.
  points.rises = points.filter((p, i) => i > 0 && p.logos > points[i - 1].logos + 1e-9)
    .map(p => {
      const before = points[points.indexOf(p) - 1];
      return { offset: p.offset, from: before.logos, to: p.logos,
               lostFromSample: before.atRisk - p.atRisk };
    });
  return points;
}


// Retention at a fixed age, one point per cohort. A cohort is only plotted
// once that age is behind it, otherwise its last observed month doubles as
// its retention and every recent cohort reads as perfect.
export function retentionAtAge(cohorts, age) {
  return cohorts.map(cohort => {
    if (cohort.maxOffset < age || !cohort.survivors[0]) {
      return { month: cohort.month, value: null };
    }
    // Against the signup month, so age 6 means six months after signing up
    // rather than five. Indexing to the second month, as this did, quietly
    // made every figure one month younger than its label.
    return { month: cohort.month, value: cohort.survivors[age] / cohort.survivors[0] };
  });
}

export function mean(values) {
  const real = values.filter(v => v !== null && Number.isFinite(v));
  return real.length ? real.reduce((a, b) => a + b, 0) / real.length : null;
}

// Forward survival: take everyone active in a month and follow that exact set
// for the next few months.
//
// This is a different question from cohort retention. A cohort curve asks how
// a single intake decays; this asks what the whole base did from a standing
// start, which is the thing that moves the revenue line. A start month only
// counts once its full forward window exists, otherwise the most recent
// months look flattering purely because their losses have not happened yet.
// `windows` was 24 back when nothing could reach further than 24 months, so it
// did nothing; once the window widened it silently held this chart at the old
// sample. Null means every month with a complete forward window.
export function forwardSurvival(data, { horizon = 4, windows = null } = {}) {
  const activeByMonth = new Map();
  const firstMonth = new Map();

  for (const row of data.customers) {
    if (!row.active) continue;
    if (!activeByMonth.has(row.month)) activeByMonth.set(row.month, new Map());
    activeByMonth.get(row.month).set(row.id, row.eopMrr);

    const seen = firstMonth.get(row.id);
    if (seen === undefined || row.month < seen) firstMonth.set(row.id, row.month);
  }

  const months = [...activeByMonth.keys()].sort();
  const last = months[months.length - 1];
  const complete = months.filter(m => monthAdd(m, horizon) <= last);
  const starts = windows ? complete.slice(-windows) : complete;

  const series = starts.map(month => {
    const base = activeByMonth.get(month);
    const curve = [1];
    for (let k = 1; k <= horizon; k += 1) {
      const later = activeByMonth.get(monthAdd(month, k)) || new Map();
      let kept = 0;
      for (const id of base.keys()) if (later.has(id)) kept += 1;
      curve.push(kept / base.size);
    }
    return { month, n: base.size, curve, survival: curve[horizon] };
  });

  // Pooled survival over a group of start months, weighted by customers
  // rather than by month, so a small month does not count as much as a big one.
  const pool = group => {
    let kept = 0, total = 0;
    for (const month of group) {
      const base = activeByMonth.get(month);
      const later = activeByMonth.get(monthAdd(month, horizon)) || new Map();
      for (const id of base.keys()) { total += 1; if (later.has(id)) kept += 1; }
    }
    return { kept, total, rate: total ? kept / total : null };
  };

  const recentCount = 6;
  const recent = pool(starts.slice(-recentCount));
  const earlier = pool(starts.slice(0, -recentCount));

  // A two proportion z, reported for scale rather than as a verdict. The
  // windows overlap, so these are not independent observations and the true
  // confidence is lower than the number suggests.
  let z = null;
  if (recent.rate !== null && earlier.rate !== null) {
    const se = Math.sqrt(
      (recent.rate * (1 - recent.rate)) / recent.total +
      (earlier.rate * (1 - earlier.rate)) / earlier.total
    );
    z = se ? (recent.rate - earlier.rate) / se : null;
  }

  const byBand = (bands, valueFor) => bands.map(band => {
    let kept = 0, total = 0;
    for (const month of starts) {
      const base = activeByMonth.get(month);
      const later = activeByMonth.get(monthAdd(month, horizon)) || new Map();
      for (const [id, mrr] of base) {
        const value = valueFor(id, mrr, month);
        if (value >= band.lo && value < band.hi) {
          total += 1;
          if (later.has(id)) kept += 1;
        }
      }
    }
    return { ...band, n: total, survival: total ? kept / total : null };
  });

  const mrrBands = byBand([
    { label: 'under $250', lo: 0, hi: 250 },
    { label: '$250 to $500', lo: 250, hi: 500 },
    { label: '$500 to $750', lo: 500, hi: 750 },
    { label: '$750 to $1k', lo: 750, hi: 1000 },
    { label: '$1k to $1.5k', lo: 1000, hi: 1500 },
    { label: 'over $1.5k', lo: 1500, hi: Infinity },
  ], (id, mrr) => mrr);

  const tenureBands = byBand([
    { label: '0 to 6', lo: 0, hi: 6 },
    { label: '6 to 12', lo: 6, hi: 12 },
    { label: '12 to 24', lo: 12, hi: 24 },
    { label: '24 to 48', lo: 24, hi: 48 },
    { label: 'over 48', lo: 48, hi: Infinity },
  ], (id, mrr, month) => monthDiff(firstMonth.get(id), month));

  // Median tenure per revenue band, because the cheapest band turns out to be
  // the oldest and that is what makes it look loyal.
  const medianTenure = mrrBands.map(band => {
    const ages = [];
    for (const month of starts) {
      for (const [id, mrr] of activeByMonth.get(month)) {
        if (mrr >= band.lo && mrr < band.hi) ages.push(monthDiff(firstMonth.get(id), month));
      }
    }
    ages.sort((a, b) => a - b);
    return ages.length ? ages[Math.floor(ages.length / 2)] : null;
  });

  return {
    horizon, starts: series, recent, earlier, z, recentCount,
    mrrBands: mrrBands.map((b, i) => ({ ...b, medianTenure: medianTenure[i] })),
    tenureBands,
    range: starts.length ? [starts[0], starts[starts.length - 1]] : [null, null],
  };
}

export function correlate(input) {
  // Drop incomplete pairs rather than arithmetic on them. A single missing
  // month used to turn the whole correlation into NaN, which then rendered as
  // a blank where a reader would take it for "no relationship" rather than
  // "not computed".
  const pairs = input.filter(p =>
    p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const n = pairs.length;
  if (n < 3) return null;
  const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
  const my = pairs.reduce((s, p) => s + p[1], 0) / n;
  const sx = Math.sqrt(pairs.reduce((s, p) => s + (p[0] - mx) ** 2, 0));
  const sy = Math.sqrt(pairs.reduce((s, p) => s + (p[1] - my) ** 2, 0));
  if (!sx || !sy) return null;
  return pairs.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / (sx * sy);
}

// Retention by the year a customer arrived, on every cohort of that year.
//
// At age k the denominator is every customer of the year whose cohort has had
// k months to run, and the numerator is how many of those are still there.
// Cohorts too young to have reached age k are not in either, so the line
// extends only as far as there is time for it to.
//
// The sample therefore shrinks as the line runs right, and that has a visible
// consequence: the curve can rise. It is not customers coming back, which the
// survival rule forbids. It is a bad cohort ageing out of the denominator. In
// 2026 the June intake lost 43% in its first month, and when it drops out at
// age 3 the remaining customers read better than the month before. The count
// behind every point is returned so the chart can show it, because a reader
// who cannot see the denominator move cannot interpret the line.
//
// Survival, not presence: once a customer is absent they stay absent, so a
// customer who leaves and returns is not counted back in. Pooled by customer
// rather than averaged over cohorts, so a large intake carries more weight
// than a small one.
export function retentionByYear(cohorts, { maxMonths = 12, minAtRisk = 20 } = {}) {
  const byYear = new Map();
  for (const cohort of cohorts) {
    const year = cohort.month.slice(0, 4);
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push(cohort);
  }

  const years = [...byYear.keys()].sort().slice(-3);

  return years.map(year => {
    const group = byYear.get(year).filter(c => c.survivors[0] > 0);

    // Everything below is computed on the cohorts that have reached the age in
    // question, recomputed at every age rather than fixed once.
    const reached = age => group.filter(c => c.maxOffset >= age);
    const sum = (rows, pick) => rows.reduce((s, c) => s + (pick(c) || 0), 0);

    const points = [];
    const atRisk = [];
    const cohortsAt = [];
    const grossRevenue = [];
    const revenue = [];
    const logosFromMonth2 = [];

    for (let age = 0; age < maxMonths; age += 1) {
      const live = reached(age);
      const base = sum(live, c => c.survivors[0]);
      const enough = live.length && base >= minAtRisk;
      atRisk.push(enough ? base : null);
      cohortsAt.push(enough ? live.length : null);
      points.push(enough ? sum(live, c => c.survivors[age]) / base : null);

      // Money on the same footing: same cohorts, same age, indexed to month 2
      // because month 1 carried a joining charge as MRR until mid-2025 and a
      // part-billed first month leaves a customer under the rate they arrive
      // on.
      const capBase = sum(live, c => (c.cappedRetainedRevenue || [])[1]);
      grossRevenue.push(enough && capBase && age >= 1
        ? sum(live, c => (c.cappedRetainedRevenue || [])[age]) / capBase : null);

      const startBase = sum(live, c => (c.retainedStartingRevenue || [])[0]);
      revenue.push(enough && startBase
        ? sum(live, c => (c.retainedStartingRevenue || [])[age]) / startBase : null);

      const logoBase = sum(live, c => c.survivors[1]);
      logosFromMonth2.push(enough && logoBase && age >= 1
        ? sum(live, c => c.survivors[age]) / logoBase : null);
    }

    const deepest = points.reduce((last, v, i) => (v === null ? last : i), 0);

    // First month loss across every cohort of the year that has one. Reported
    // as a median as well as a mean, because a single bad intake moves a mean
    // by several points and a year holds only a handful of cohorts.
    const withFirstMonth = group.filter(c => c.maxOffset >= 1 && c.survivors[0] > 0);
    const lossOf = c => 1 - c.survivors[1] / c.survivors[0];
    const meanLoss = rows => (rows.length
      ? rows.reduce((s, c) => s + lossOf(c), 0) / rows.length : null);
    const medianLoss = rows => {
      if (!rows.length) return null;
      const sorted = rows.map(lossOf).sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const worst = withFirstMonth.length
      ? withFirstMonth.reduce((x, c) => (lossOf(c) > lossOf(x) ? c : x)) : null;

    // Where the line reads better than the month before. Always the sample
    // changing rather than customers returning, and worth naming rather than
    // leaving for someone to spot.
    const rises = [];
    for (let age = 1; age < points.length; age += 1) {
      if (points[age] !== null && points[age - 1] !== null
        && points[age] > points[age - 1] + 1e-9) {
        rises.push({ age, from: points[age - 1], to: points[age],
                     lostFromSample: (atRisk[age - 1] || 0) - (atRisk[age] || 0) });
      }
    }

    return {
      year,
      points,
      atRisk,
      cohortsAt,
      deepest,
      rises,
      cohorts: group.length,
      cohortsInYear: group.length,
      reach: deepest,
      reachedMonth6: reached(6).length,
      month3: points[3],
      month6: points[6],
      grossRevenue,
      grossMonth6: grossRevenue[6],
      grossMonth12: grossRevenue[12],
      revenue,
      revenueMonth6: revenue[6],
      revenueMonth12: revenue[12],
      logosFromMonth2,
      logosMonth6FromMonth2: logosFromMonth2[6],
      month1LossAll: meanLoss(withFirstMonth),
      month1MedianAll: medianLoss(withFirstMonth),
      month1ExWorst: meanLoss(withFirstMonth.filter(c => c !== worst)),
      month1WorstCohort: worst ? { month: worst.month, loss: lossOf(worst) } : null,
      cohortsWithFirstMonth: withFirstMonth.length,
      monthsCovered: withFirstMonth.length
        ? `${withFirstMonth[0].month} to ${withFirstMonth[withFirstMonth.length - 1].month}` : null,
    };
  });
}

// Projected break-even month per cohort, with a 90% interval.
//
// Cohorts that have already covered their cost report the month they did it.
// That is a fact and carries no interval. The rest are projected forward from
// their last observed month using a revenue retention path, and the interval
// comes from resampling whole donor cohorts rather than from resampling the
// pooled average. The dominant uncertainty is not "what is the average
// retention curve", which 30-odd cohorts pin down tightly, but "how far can
// this particular cohort sit from that average", which is much wider.
//
// The generator is seeded, so moving a slider and moving it back gives the
// same interval rather than a slightly different one each time.
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// The revenue a projection walks along: recurring, with the old joining
// charge taken out of month 0. A donor from the fee era otherwise lends a
// young fee-free cohort a month-1 step of about a half, which is the charge
// coming off rather than anybody leaving, and that one step put the newest
// cohort's payback at 14 months with a 6 to 22 range where its own month 0
// and the post-fee donors say about 7.
const projectedRevenue = cohort => cohort.recurringRevenue || cohort.revenue;

function ratioPath(cohort) {
  const path = new Map();
  const revenue = projectedRevenue(cohort);
  for (let k = 1; k < revenue.length; k += 1) {
    if (revenue[k - 1] > 0) path.set(k, revenue[k] / revenue[k - 1]);
  }
  return path;
}

// Beyond the ages a donor observed, hold its recent average rather than
// letting the path run off the end of the data.
// The rate a projection settles at once the observed path runs out.
//
// This took the last six steps of the path, which are the thinnest: a pooled
// path runs as deep as its oldest donor, so its final steps rest on one or two
// cohorts. Averaging exactly those to get the rate that carries every
// projection past the observed data put the most consequential number on the
// least evidence. It now averages the deepest steps that still have a real
// sample behind them, and the caller says what "real" means.
function terminalRate(path, depth = 6, counts = null, minDonors = 1) {
  const ages = [...path.keys()]
    .filter(k => !counts || (counts.get(k) || 0) >= minDonors)
    .sort((a, b) => a - b)
    .slice(-depth);
  if (!ages.length) return 0.97;
  return ages.reduce((s, k) => s + path.get(k), 0) / ages.length;
}

// The pooled donor trajectory: what one month of a cohort's revenue does to
// the next, averaged over every cohort old enough to have shown it.
//
// Both projections on this page read it. The equal-age chart could compute
// its own and would then disagree with the break-even projection about what
// the same young cohort is worth, which is the defect that produced three
// cost-per-logo figures: one number, two implementations, and the quiet one
// stays wrong.
//
// The path is built on recurring revenue (see projectedRevenue) unless the
// caller asks for the booked figure. Chart 33 still does, because it carries
// every revenue stream forward from a cohort's last month and has its own
// switch for the joining charge.
export function donorTrajectory(cohorts, { halfLife = null, recurring = true } = {}) {
  // Donors need enough history to be worth pooling, but requiring a full year
  // of it excluded every recent cohort by construction: nothing from 2026 can
  // be twelve months old, so the path projecting 2026 cohorts was built
  // entirely from 2024 and 2025, the era that retained better. Six months
  // lets the newest cohorts contribute to the steps they actually have while
  // the deep steps still fall back on the older ones, which is unavoidable and
  // is what the per-step donor count below makes visible.
  const donors = cohorts.filter(c => c.month >= '2023-01' && c.maxOffset >= 6);
  const weigh = donorWeights(donors, halfLife);
  const numerator = new Map();
  const denominator = new Map();
  const counts = new Map();
  for (const cohort of donors) {
    const w = weigh(cohort);
    const revenue = recurring ? projectedRevenue(cohort) : cohort.revenue;
    for (let k = 1; k < revenue.length; k += 1) {
      if (revenue[k - 1] <= 0) continue;
      numerator.set(k, (numerator.get(k) || 0) + w * revenue[k]);
      denominator.set(k, (denominator.get(k) || 0) + w * revenue[k - 1]);
      counts.set(k, (counts.get(k) || 0) + w);
    }
  }

  // A pooled path runs as deep as its oldest donor, so its deepest steps rest
  // on one or two cohorts and move with them. Steps below half the donor pool
  // are dropped rather than drawn, and the terminal rate is taken from the
  // deepest steps that survive that rule.
  const minDonors = Math.max(2, weigh.total / 2);
  const path = new Map();
  for (const [k, den] of denominator) {
    if (den > 0 && (counts.get(k) || 0) >= minDonors) path.set(k, numerator.get(k) / den);
  }
  return {
    donors, path, counts, minDonors,
    depth: path.size ? Math.max(...path.keys()) : 0,
    terminal: terminalRate(path, 6, counts, minDonors),
  };
}

// A projected month has no revenue class breakdown to work from, so a cohort
// carries its own realised margin forward rather than the flat assumption.
// Same rule wherever a month is projected.
export function realisedMargin(cohort, margin) {
  const revenue = cohort.revenue.slice(0, cohort.maxOffset + 1).reduce((s, v) => s + v, 0);
  const profit = (cohort.profit || []).slice(0, cohort.maxOffset + 1).reduce((s, v) => s + v, 0);
  return revenue > 0 ? profit / revenue : margin;
}

export function projectedBreakEven(data, cohorts, options) {
  const { csShare, partnershipsShare, margin, replicates = 300, horizon = 120 } = options;
  const cac = new Map(data.cacMonthly.map(r => [r.month, r.cacTotalActual]));

  // Donors need enough history to lend a trajectory, and recent enough to be
  // lending one from the same regime.
  const { donors, path: pooled, terminal: pooledTerminal } = donorTrajectory(cohorts);
  const donorPaths = donors.map(ratioPath);
  const donorTerminals = donorPaths.map(p => terminalRate(p));

  // Observed months use the same per class gross profit as the cohort table.
  // Projected months have no class breakdown to work from, so they carry the
  // cohort's own realised profit margin forward rather than a flat assumption,
  // which keeps the two halves of a single curve on one definition.
  const monthsToCover = (cohort, cost, path, terminal) => {
    const effective = realisedMargin(cohort, margin);

    let cumulative = 0;
    let projected = null;
    for (let k = 0; k < horizon; k += 1) {
      let gp;
      if (k <= cohort.maxOffset) {
        gp = cohort.profit ? cohort.profit[k] : cohort.revenue[k] * margin;
      } else {
        const step = path.has(k) ? path.get(k) : terminal;
        projected = (projected === null ? projectedRevenue(cohort)[cohort.maxOffset] : projected) * step;
        gp = projected * effective;
      }
      cumulative += gp / cohort.size;
      if (cumulative >= cost) return k + 1;
    }
    return null;
  };

  return cohorts.map(cohort => {
    const spend = cac.get(cohort.month);
    // The same rule as cohortEconomics. Two cost-per-logo figures on one page
    // was how a third denominator appeared out of nowhere.
    const cost = (spend === undefined || !cohort.size) ? null : spend / cohort.size;
    if (cost === null) return null;

    // What actually happened, using only observed months. Same function the
    // cohort table uses, so the two cannot drift apart.
    const actual = observedPayback(cohort, cost, margin);

    const base = {
      month: cohort.month, size: cohort.size, cost,
      cohortLogos: cohort.size,
      monthsObserved: cohort.maxOffset + 1, actual,
    };
    if (actual !== null) {
      return { ...base, central: actual, low: null, high: null, neverRate: 0, projected: false };
    }

    const central = monthsToCover(cohort, cost, pooled, pooledTerminal);

    // One seed per cohort, so each row is stable in its own right.
    const rand = seededRandom(Number(cohort.month.replace('-', '')) || 1);
    const hits = [];
    let never = 0;
    for (let i = 0; i < replicates; i += 1) {
      const pick = Math.floor(rand() * donorPaths.length);
      const result = monthsToCover(cohort, cost, donorPaths[pick], donorTerminals[pick]);
      if (result === null) never += 1; else hits.push(result);
    }
    hits.sort((a, b) => a - b);

    const enough = hits.length >= 30;
    return {
      ...base,
      central,
      low: enough ? hits[Math.floor(0.05 * hits.length)] : null,
      high: enough ? hits[Math.min(Math.floor(0.95 * hits.length), hits.length - 1)] : null,
      neverRate: never / replicates,
      projected: true,
    };
  }).filter(Boolean);
}

// Customer Success capacity per customer, against forward churn.
//
// Spend is the only measure of the team available here; headcount is not in
// the pushed data. Salaries track headcount more closely than the total does,
// because bonuses and commissions move with outcomes rather than with staff,
// so both are carried.
//
// Nothing in this function depends on the Customer Success split, which is
// settled and has no control. The split decides how much of the spend counts
// as acquisition cost; the spend itself is what it is.
export function capacityAnalysis(data, { horizon = 4, windows = null } = {}) {
  const activeByMonth = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!activeByMonth.has(row.month)) activeByMonth.set(row.month, new Set());
    activeByMonth.get(row.month).add(row.id);
  }

  // Customer Success is only part of the function that keeps customers.
  // Technical Account Manager and Support sit beside it, and they have moved
  // in different directions, so measuring Customer Success alone measures
  // roughly half the department and reads the trend of that half as the
  // trend of the whole.
  const RETENTION_TEAMS = ['Customer Success', 'Technical Account Manager', 'Support'];
  const csTotal = new Map();
  const csSalaries = new Map();
  const teamTotals = new Map(RETENTION_TEAMS.map(name => [name, new Map()]));
  const retentionTotal = new Map();

  for (const row of data.expenses) {
    if (row.amount === null) continue;
    const team = RETENTION_TEAMS.find(name => row.account.includes(name));
    if (!team) continue;

    const bucket = teamTotals.get(team);
    bucket.set(row.month, (bucket.get(row.month) || 0) + row.amount);
    retentionTotal.set(row.month, (retentionTotal.get(row.month) || 0) + row.amount);

    if (team === 'Customer Success') {
      csTotal.set(row.month, (csTotal.get(row.month) || 0) + row.amount);
      if (row.account.includes('Salaries')) {
        csSalaries.set(row.month, (csSalaries.get(row.month) || 0) + row.amount);
      }
    }
  }

  // Arrivals are the cohort count, the one count of a new customer the page
  // keeps (first month present, a real Stripe start date where there is one).
  // The summary's new_logos is not read: in the window's first month it books
  // every customer already there as new. That month is blank here instead.
  const newLogos = logosStarted(data);
  const months = [...activeByMonth.keys()].sort();
  const last = months[months.length - 1];

  // Every month the spend covers, not only the ones with a full forward
  // window. Capacity is known right up to the trailing month; it is the churn
  // that cannot be measured for the last few, so that series carries nulls and
  // the line stops while the spending line runs on. Truncating both to the
  // shorter one threw away four months of the thing being asked about.
  const points = months
    .filter(m => csTotal.has(m) && newLogos.get(m) != null)
    .slice(windows ? -(windows + horizon) : 0)
    .map(month => {
      const base = activeByMonth.get(month);
      const complete = monthAdd(month, horizon) <= last;
      const later = complete ? (activeByMonth.get(monthAdd(month, horizon)) || new Set()) : null;
      let kept = 0;
      if (later) for (const id of base) if (later.has(id)) kept += 1;
      return {
        month,
        churn: later ? 1 - kept / base.size : null,
        newLogos: newLogos.get(month),
        logos: base.size,
        csSpend: csTotal.get(month),
        csPerLogo: csTotal.get(month) / base.size,
        salariesPerLogo: (csSalaries.get(month) || 0) / base.size,
        retentionSpend: retentionTotal.get(month) || 0,
        retentionPerLogo: (retentionTotal.get(month) || 0) / base.size,
        teams: Object.fromEntries(RETENTION_TEAMS.map(name =>
          [name, teamTotals.get(name).get(month) || 0])),
      };
    });

  // Everything statistical below runs on the complete rows only. The partial
  // tail is for drawing, not for measuring.
  const measured = points.filter(p => p.churn !== null);
  const churn = measured.map(p => p.churn);
  const arrivals = measured.map(p => p.newLogos);
  const capacity = measured.map(p => p.csPerLogo);
  const wholeFunction = measured.map(p => p.retentionPerLogo);
  const clock = points.map((_, i) => i);

  const pair = (xs, ys) => correlate(xs.map((x, i) => [x, ys[i]]));

  // Partial correlation: the association between x and y once z is held
  // constant. Both candidate drivers drift with time, so a raw pairwise
  // number here would be mostly the shared trend.
  const partial = (xs, ys, zs) => {
    const rxy = pair(xs, ys), rxz = pair(xs, zs), ryz = pair(ys, zs);
    if (rxy === null || rxz === null || ryz === null) return null;
    const den = Math.sqrt((1 - rxz * rxz) * (1 - ryz * ryz));
    return den ? (rxy - rxz * ryz) / den : null;
  };

  // Momentum: the same correlation computed over a moving window, so a
  // relationship that has faded shows as a line heading for zero rather than
  // hiding inside one pooled number.
  // Average subscription booked in each measured month, lined up with the
  // same months the other series use.
  const priceByMonth = new Map();
  for (const row of data.customers) {
    if (row.eventType !== 'new' || !row.newMrr || row.newMrr <= 0) continue;
    if (!priceByMonth.has(row.month)) priceByMonth.set(row.month, []);
    priceByMonth.get(row.month).push(row.newMrr);
  }
  const priceSeries = measured.map(p => {
    const v = priceByMonth.get(p.month);
    return v && v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
  });

  const rolling = (xs, width = 12) => measured.map((_, i) => {
    if (i < width - 1) return null;
    const a = xs.slice(i - width + 1, i + 1);
    const b = churn.slice(i - width + 1, i + 1);
    return pair(a, b);
  });

  return {
    points,
    measured,
    correlations: {
      arrivals: pair(arrivals, churn),
      capacity: pair(capacity, churn),
      wholeFunction: pair(wholeFunction, churn),
      wholeFunctionGivenTime: partial(wholeFunction, churn, clock),
      salaries: pair(points.map(p => p.salariesPerLogo), churn),
      time: pair(clock, churn),
      arrivalsGivenCapacity: partial(arrivals, churn, capacity),
      capacityGivenArrivals: partial(capacity, churn, arrivals),
      arrivalsGivenTime: partial(arrivals, churn, clock),
      capacityGivenTime: partial(capacity, churn, clock),
    },
    teams: RETENTION_TEAMS,
    rollingArrivals: rolling(arrivals),
    rollingCapacity: rolling(capacity),
    rollingWholeFunction: rolling(wholeFunction),
    // Price belongs on this chart as much as spend does. It is the one lever
    // the business has actually pulled over the window, and the pooled tests
    // elsewhere say higher payers churn less, so whether that relationship is
    // strengthening or fading is worth watching rather than assuming.
    rollingPrice: rolling(priceSeries),
    priceAgainstChurn: pair(priceSeries, churn),
    rollingWidth: 12,
  };
}

// The same window, this year against one and two years ago.
//
// Take everybody active in a month and follow that exact set forward. Do it
// for the most recent month whose window has fully elapsed, then for the same
// month twelve and twenty four months earlier. Comparing like calendar
// positions keeps seasonality out of the answer: a trade business does not
// churn evenly through the year, so March against March says more than March
// against the average of everything.
//
// Revenue is valued at the start the way buildCohorts values a cohort: the
// customers whose first revenue fell in the starting month are taken at their
// second month. Until mid-2025 that first month carried a joining charge as
// MRR that came off the month after, and leaving it in put 24% of the April
// 2024 base in a one-off, so the two older lines read a fall the latest line,
// which has no charge, does not. Everyone else is taken at the starting month.
export function seasonalSurvival(data, { horizon = 4, cohorts = null } = {}) {
  const mrrByMonth = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!mrrByMonth.has(row.month)) mrrByMonth.set(row.month, new Map());
    mrrByMonth.get(row.month).set(row.id, row.eopMrr);
  }

  const months = [...mrrByMonth.keys()].sort();
  const last = months[months.length - 1];

  // Only a window that has fully elapsed can be drawn. Anything shorter would
  // flatter the most recent line, because its losses have not happened yet.
  const complete = months.filter(m => monthAdd(m, horizon) <= last);
  if (!complete.length) return { horizon, anchor: null, series: [] };

  const anchor = complete[complete.length - 1];
  const intakeOf = new Map((cohorts || buildCohorts(data)).map(c => [c.month, new Set(c.ids)]));

  const series = [24, 12, 0].map(back => {
    const start = monthAdd(anchor, -back);
    const base = mrrByMonth.get(start);
    if (!base || !base.size) return null;

    const intake = intakeOf.get(start) || new Set();
    const next = mrrByMonth.get(monthAdd(start, 1)) || new Map();
    const startValue = id => ((intake.has(id) && next.has(id) ? next.get(id) : base.get(id)) || 0);
    const startMrr = [...base.keys()].reduce((s, id) => s + startValue(id), 0);
    const intakeShare = startMrr
      ? [...base.keys()].filter(id => intake.has(id)).reduce((s, id) => s + (base.get(id) || 0), 0)
        / [...base.values()].reduce((s, v) => s + (v || 0), 0)
      : null;
    const curve = [1];
    const revenueCurve = [1];

    for (let k = 1; k <= horizon; k += 1) {
      const later = mrrByMonth.get(monthAdd(start, k));
      if (!later) { curve.push(null); revenueCurve.push(null); continue; }

      let kept = 0;
      let keptMrr = 0;
      for (const id of base.keys()) {
        const now = later.get(id);
        if (now !== undefined) { kept += 1; keptMrr += now; }
      }
      curve.push(kept / base.size);
      // Revenue of the same fixed set, so a survivor who expanded lifts this
      // above the logo line. No new customers enter it.
      revenueCurve.push(startMrr ? keptMrr / startMrr : null);
    }

    return {
      month: start,
      monthsBack: back,
      n: base.size,
      startMrr,
      intake: intake.size,
      intakeShare,
      zeroAtStart: [...base.values()].filter(v => !(v > 0)).length,
      curve,
      revenueCurve,
      survival: curve[horizon],
      revenueRetention: revenueCurve[horizon],
    };
  }).filter(Boolean);

  return { horizon, anchor, series };
}

// Survival by revenue band, stratified by tenure.
//
// Unstratified, the cheapest band looks the most loyal, and it is not: it is
// simply the oldest. Noting that in a caption leaves a chart arguing with its
// own note, so the comparison is made inside tenure bands where the confound
// is held constant.
export function survivalByRevenueWithinTenure(data, { horizon = 4, windows = 24 } = {}) {
  const activeByMonth = new Map();
  const firstMonth = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!activeByMonth.has(row.month)) activeByMonth.set(row.month, new Map());
    activeByMonth.get(row.month).set(row.id, row.eopMrr);
    const seen = firstMonth.get(row.id);
    if (seen === undefined || row.month < seen) firstMonth.set(row.id, row.month);
  }

  const months = [...activeByMonth.keys()].sort();
  const last = months[months.length - 1];
  const starts = months.filter(m => monthAdd(m, horizon) <= last).slice(-windows);

  const revenueBands = [
    { label: 'under $500', lo: 0, hi: 500 },
    { label: '$500 to $1k', lo: 500, hi: 1000 },
    { label: 'over $1k', lo: 1000, hi: Infinity },
  ];
  const tenureBands = [
    { label: 'first year', lo: 0, hi: 12 },
    { label: 'one to two years', lo: 12, hi: 24 },
    { label: 'over two years', lo: 24, hi: Infinity },
  ];

  const cells = tenureBands.map(tenure => ({
    tenure: tenure.label,
    bands: revenueBands.map(band => {
      let kept = 0, total = 0;
      for (const month of starts) {
        const later = activeByMonth.get(monthAdd(month, horizon)) || new Map();
        for (const [id, mrr] of activeByMonth.get(month)) {
          const age = monthDiff(firstMonth.get(id), month);
          if (mrr >= band.lo && mrr < band.hi && age >= tenure.lo && age < tenure.hi) {
            total += 1;
            if (later.has(id)) kept += 1;
          }
        }
      }
      return { label: band.label, n: total, survival: total ? kept / total : null };
    }),
  }));

  return { revenueBands, tenureBands, cells, starts: starts.length };
}

export function quickCancellations(data, { withinDays = 30 } = {}) {
  const parse = value => {
    const text = String(value || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(text + 'T00:00:00Z') : null;
  };

  const cancelled = [];
  for (const record of data.lifetimeRecords || []) {
    const start = parse(record.start);
    const end = parse(record.end);
    if (!start || !end) continue;
    const days = Math.round((end - start) / 86400000);
    if (days >= 0 && days <= withinDays) {
      cancelled.push({ ...record, days, month: record.start.slice(0, 7) });
    }
  }

  const byMonth = new Map();
  for (const row of cancelled) {
    byMonth.set(row.month, (byMonth.get(row.month) || 0) + 1);
  }

  // Same-day clusters, which are the tell that these are not independent.
  const byEndDate = new Map();
  for (const row of cancelled) {
    if (!byEndDate.has(row.end)) byEndDate.set(row.end, []);
    byEndDate.get(row.end).push(row);
  }
  const clusters = [...byEndDate.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([date, rows]) => ({ date, count: rows.length }))
    .sort((a, b) => b.count - a.count);

  const totalWithLifetime = (data.lifetimeRecords || []).length;

  return { cancelled, byMonth, clusters, withinDays, totalWithLifetime };
}

// Price at signup against volume.
//
// The page has been telling the volume half of this as though it were the
// whole story. Fewer customers at a higher price is a different business from
// fewer customers, and only one of those is a demand problem.
export function signupEconomics(data, { dropTrailing = true } = {}) {
  const rows = data.signups || [];
  if (!rows.length) return { months: [], startTypes: [], total: 0 };

  const byMonth = new Map();
  for (const row of rows) {
    if (!byMonth.has(row.month)) byMonth.set(row.month, []);
    byMonth.get(row.month).push(row);
  }

  let months = [...byMonth.keys()].sort();
  // The last month is thin enough to be a partial pull rather than a fall.
  if (dropTrailing && months.length > 1) {
    const last = byMonth.get(months[months.length - 1]);
    const previous = byMonth.get(months[months.length - 2]);
    if (last.length < previous.length * 0.4) months = months.slice(0, -1);
  }

  // How much of each month this tab actually holds.
  //
  // The signups tab is filled in by hand and it runs behind. Every customer
  // who starts paying produces a `new` event in the customer file, so that is
  // the count to measure it against. Coverage ran above complete early in
  // 2026 and falls through the year, which means the recent months of any
  // chart drawn from this tab rest on a part of their intake rather than all
  // of it. Falling coverage also looks exactly like falling sales if nobody
  // checks. It can read above 100%, because some signup ids carry no new event
  // and some carry it in a different month from the tab's cohort month.
  const billed = new Map();
  for (const row of data.customers) {
    if (row.eventType !== 'new') continue;
    billed.set(row.month, (billed.get(row.month) || 0) + 1);
  }

  const series = months.map(month => {
    const group = byMonth.get(month);
    const startingMrr = group.reduce((s, r) => s + r.startingMrr, 0);
    const withFee = group.filter(r => r.setupFee > 0);
    const feeTotal = withFee.reduce((s, r) => s + r.setupFee, 0);
    const paidBelow = group.filter(r => r.firstPayment < r.startingMrr).length;
    const billedNew = billed.get(month) || 0;
    return {
      month,
      count: group.length,
      billedNew,
      coverage: billedNew ? group.length / billedNew : null,
      startingMrr,
      averagePrice: group.length ? startingMrr / group.length : null,
      attachRate: group.length ? withFee.length / group.length : null,
      averageFee: withFee.length ? feeTotal / withFee.length : null,
      feeTotal,
      firstPayment: group.reduce((s, r) => s + r.firstPayment, 0),
      paidBelow,
      byType: group.reduce((acc, r) => {
        const key = r.startType || 'unclassified';
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {}),
    };
  });

  // Totals over the months drawn, not every row: a trailing month dropped as
  // a partial pull was still being counted in the finding beneath the chart.
  const drawn = new Set(months);
  const kept = rows.filter(r => drawn.has(r.month));
  const startTypes = [...new Set(kept.map(r => r.startType || 'unclassified'))];
  const typeTotals = startTypes.map(type => {
    const group = kept.filter(r => (r.startType || 'unclassified') === type);
    return {
      type,
      customers: group.length,
      startingMrr: group.reduce((s, r) => s + r.startingMrr, 0),
    };
  }).sort((a, b) => b.customers - a.customers);

  const below = kept.filter(r => r.firstPayment < r.startingMrr);
  const billedMonths = [...billed.values()];

  return {
    billedWindowMean: billedMonths.length
      ? billedMonths.reduce((s, v) => s + v, 0) / billedMonths.length : null,
    months: series,
    startTypes,
    typeTotals,
    total: kept.length,
    paidBelow: { customers: below.length, startingMrr: below.reduce((s, r) => s + r.startingMrr, 0) },
  };
}

// Signup price is fixed; current MRR moves with expansion and contraction, so
// banding on what a customer was sold is a cleaner question than banding on
// what they pay now. Still stratified by tenure, because tenure is the
// stronger effect and would otherwise do the work.
export function retentionBySignupPrice(data, { horizon = 4, windows = 24 } = {}) {
  const priceOf = new Map((data.signups || []).map(r => [r.id, r.startingMrr]));
  if (!priceOf.size) return null;

  const activeByMonth = new Map();
  const firstMonth = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!activeByMonth.has(row.month)) activeByMonth.set(row.month, new Set());
    activeByMonth.get(row.month).add(row.id);
    const seen = firstMonth.get(row.id);
    if (seen === undefined || row.month < seen) firstMonth.set(row.id, row.month);
  }

  const months = [...activeByMonth.keys()].sort();
  const last = months[months.length - 1];
  const starts = months.filter(m => monthAdd(m, horizon) <= last).slice(-windows);

  const bands = [
    { label: 'under $750', lo: 0, hi: 750 },
    { label: '$750 to $1.5k', lo: 750, hi: 1500 },
    { label: 'over $1.5k', lo: 1500, hi: Infinity },
  ];
  const tenures = [
    { label: 'first year', lo: 0, hi: 12 },
    { label: 'over a year', lo: 12, hi: Infinity },
  ];

  const cells = tenures.map(tenure => ({
    tenure: tenure.label,
    bands: bands.map(band => {
      let kept = 0, total = 0;
      for (const month of starts) {
        const later = activeByMonth.get(monthAdd(month, horizon)) || new Set();
        for (const id of activeByMonth.get(month)) {
          const price = priceOf.get(id);
          if (price === undefined) continue;
          const age = monthDiff(firstMonth.get(id), month);
          if (price >= band.lo && price < band.hi && age >= tenure.lo && age < tenure.hi) {
            total += 1;
            if (later.has(id)) kept += 1;
          }
        }
      }
      return { label: band.label, n: total, survival: total ? kept / total : null };
    }),
  }));

  return { bands, cells, matched: priceOf.size };
}

// Does price predict retention, once the cohort is held constant?
//
// This has to be asked within a cohort and not across the book. Price rose
// over the period and retention fell over the period, so pooling customers
// from different months lets the era masquerade as the price: the dearest
// customers are disproportionately the most recent, and the most recent
// retain worst whatever they pay.
//
// Comparing each customer only against others who signed in the same month
// removes that entirely. The comparisons are then pooled by customer count,
// which is the Mantel-Haenszel shape: many small within-stratum contrasts
// rather than one large confounded one.
//
// First-month recognised MRR stands in for the price. The signup source knows
// what was sold but only covers 2026, which is exactly the window where price
// and era are most tangled. The proxy reaches back to 2018 and agrees with
// the signup figure for 86% of the customers that have both.
export function priceAgainstRetention(data, { ages = [3, 6, 12], minCohort = 16 } = {}) {
  const active = new Map();
  const firstMonth = new Map();
  const firstMrr = new Map();

  for (const row of data.customers) {
    if (!row.active) continue;
    if (!active.has(row.month)) active.set(row.month, new Set());
    active.get(row.month).add(row.id);
    const seen = firstMonth.get(row.id);
    if (seen === undefined || row.month < seen) {
      firstMonth.set(row.id, row.month);
      firstMrr.set(row.id, row.eopMrr);
    }
  }

  const last = [...active.keys()].sort().pop();
  const byCohort = new Map();
  for (const [id, month] of firstMonth) {
    if (!firstMrr.get(id)) continue;
    if (!byCohort.has(month)) byCohort.set(month, []);
    byCohort.get(month).push(id);
  }

  const cohorts = [...byCohort.keys()].sort().filter(m => m >= '2024-01');

  const results = ages.map(age => {
    let keptLow = 0, totalLow = 0, keptHigh = 0, totalHigh = 0, used = 0, dearerWon = 0;

    for (const month of cohorts) {
      const target = monthAdd(month, age);
      if (target > last) continue;
      const ids = byCohort.get(month);
      if (ids.length < minCohort) continue;

      const sorted = [...ids].sort((a, b) => firstMrr.get(a) - firstMrr.get(b));
      const median = firstMrr.get(sorted[Math.floor(sorted.length / 2)]);
      const low = ids.filter(id => firstMrr.get(id) <= median);
      const high = ids.filter(id => firstMrr.get(id) > median);
      if (low.length < 6 || high.length < 6) continue;

      const survivors = new Set(active.get(target) || []);
      const kl = low.filter(id => survivors.has(id)).length;
      const kh = high.filter(id => survivors.has(id)).length;

      used += 1;
      keptLow += kl; totalLow += low.length;
      keptHigh += kh; totalHigh += high.length;
      if (kh / high.length > kl / low.length) dearerWon += 1;
    }

    if (!used) return null;
    const pLow = keptLow / totalLow;
    const pHigh = keptHigh / totalHigh;
    const se = Math.sqrt(pLow * (1 - pLow) / totalLow + pHigh * (1 - pHigh) / totalHigh);
    return {
      age, pLow, pHigh, totalLow, totalHigh, cohorts: used, dearerWon,
      gap: (pHigh - pLow) * 100,
      z: se ? (pHigh - pLow) / se : null,
    };
  }).filter(Boolean);

  return { results, cohortsConsidered: cohorts.length };
}

// New arrivals against forward churn, at a chosen horizon.
//
// The horizon is the whole question here. A thin month and a bad month can be
// the same month for reasons that have nothing to do with each other, and
// whether that shows up depends entirely on how far forward you look. Asking
// it at one fixed window and reporting a single number hides that.
//
// The slope is reported per ten fewer arrivals with a 95% interval, because a
// correlation coefficient on two dozen points is easy to over-read and an
// interval that straddles zero says plainly that nothing has been measured.
// `windows` caps how many starting months are used. It was 24 when nothing on
// this page could reach further than 24 months anyway, so it did nothing; once
// the window widened to the full reach of the finance data it silently became
// the binding constraint and held this chart at its old sample. Null means use
// every eligible month, which is what it always meant to do.
export function arrivalsAgainstChurn(data, { horizon = 4, windows = null } = {}) {
  const active = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    if (!active.has(row.month)) active.set(row.month, new Set());
    active.get(row.month).add(row.id);
  }

  // The cohort count, not the summary's new_logos: see capacityAnalysis.
  const arrivals = logosStarted(data);

  const all = [...active.keys()].sort();
  const last = all[all.length - 1];

  // Anchor every horizon to the same starting months.
  //
  // A longer horizon needs more elapsed time, so taking "the last 24 complete
  // windows" at each setting slides the period backwards as the slider moves:
  // one month covers 2024-08 to 2026-07, six months covers 2024-03 to 2026-02.
  // Moving the slider would then change the horizon and the period together,
  // and the effect that appeared at one month turned out to be carried by the
  // five recent thin-intake months that only the short horizons could see.
  // Comparing like with like costs a few months of sample and is worth it.
  const maxHorizon = 6;
  const eligible = hz => all.filter(m => monthAdd(m, hz) <= last && arrivals.get(m) != null);
  const eligibleAtMax = eligible(maxHorizon);
  const anchor = new Set(windows ? eligibleAtMax.slice(-windows) : eligibleAtMax);
  const months = eligible(horizon).filter(m => anchor.has(m));

  // Everyone active in the starting month, followed forward.
  //
  // Briefly changed to follow the month's own intake instead, so this and
  // chart 8 measured the same population. That was not needed: what made the
  // two disagree was a sample rule inside chart 8, and fixing that removed the
  // contradiction on its own. Following the intake also cost most of the
  // precision here, since a month brings about forty five customers against a
  // standing base of eleven hundred, and on forty five the values quantise in
  // two point steps and a month with no departures reads as a flat zero. The
  // question this chart asks is whether a thin month costs the business
  // customers, which is about the book rather than the intake, so the book is
  // what it follows.
  const points = months.map(month => {
    const base = active.get(month);
    const later = active.get(monthAdd(month, horizon)) || new Set();
    let kept = 0;
    for (const id of base) if (later.has(id)) kept += 1;
    return { month, x: arrivals.get(month), y: 1 - kept / base.size, base: base.size };
  });

  const n = points.length;
  if (n < 4) return { horizon, points, n, r: null, slope: null, low: null, high: null };

  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  const sxx = points.reduce((s, p) => s + (p.x - mx) ** 2, 0);
  const syy = points.reduce((s, p) => s + (p.y - my) ** 2, 0);
  const sxy = points.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0);

  const r = (sxx && syy) ? sxy / Math.sqrt(sxx * syy) : null;
  const b = sxx ? sxy / sxx : 0;
  const residual = points.reduce((s, p) => s + (p.y - (my + b * (p.x - mx))) ** 2, 0);
  const se = (n > 2 && sxx) ? Math.sqrt(residual / (n - 2) / sxx) : 0;

  // Expressed as the churn effect of ten FEWER arrivals, which is the
  // direction the question is actually asked in.
  const perTenFewer = -b * 10 * 100;
  const half = 1.96 * se * 10 * 100;

  return {
    horizon, points, n, r,
    slope: perTenFewer,
    low: perTenFewer - Math.abs(half),
    high: perTenFewer + Math.abs(half),
    significant: (perTenFewer - Math.abs(half)) * (perTenFewer + Math.abs(half)) > 0,
  };
}

// Gross profit by revenue class.
//
// Pass-through is carrier fees. They sit in revenue and in cost of sales at
// once, so any margin applied to them credits profit that does not exist.
// Recognised-elsewhere is a buyout or prepayment whose monthly value is
// already carried by a couponed subscription, so counting it again double
// counts.
//
// The identified classes are carved out of recognised MRR and the remainder
// is treated as platform. One-time revenue is not MRR, so it is added rather
// than carved out. That decomposition is inferred from the shape of the data
// rather than stated by the push, and it is written on the page so it can be
// corrected rather than assumed.
// The flat platform margin this page carried from the beginning. It is kept
// only as the fallback for a book with no cost ledger at all, and it is about
// twenty points above what the ledger actually measures, so anywhere it is
// reached the figure should be labelled rather than quoted.
export const LEGACY_PLATFORM_MARGIN = 0.757;

export const CLASS_MARGINS = {
  platform: LEGACY_PLATFORM_MARGIN,
  usage: 0.60,
  oneTime: 0.90,
  passThrough: 0,
  recognisedElsewhere: 0,
};

// The class columns sit alongside recognised MRR, not inside it.
//
// This used to carve usage and pass-through out of eop_mrr before applying the
// platform margin, on the assumption that eop_mrr was a total the classes
// divided up. It is not. Against net_cash, eop_mrr plus the classes matches to
// the cent on 69% of rows where eop_mrr alone matches on 27%, and 863 rows
// carry more class revenue than they carry MRR at all, which is impossible if
// one contained the other. The ledger agrees: eop_mrr tracks 4000-11 Platform
// Revenue Recurring, while usage sits in its own account, 4000-22.
//
// Carving therefore subtracted revenue that was never in the base and cost
// about 6% of gross profit in the months that carry classes. It moved no
// ranking and changed no conclusion, but it was wrong in the direction of
// pessimism and it is not the kind of thing to leave in.
export function grossProfit(row, margins = CLASS_MARGINS) {
  return (row.eopMrr || 0) * margins.platform
    + (row.usage || 0) * margins.usage
    + (row.oneTime || 0) * margins.oneTime
    + (row.passThrough || 0) * margins.passThrough
    + (row.recognisedElsewhere || 0) * margins.recognisedElsewhere;
}

// The platform margin, solved for rather than assumed.
//
// 0.757 was an estimate carried on this page from the beginning, and the cost
// ledger disagrees with it by about twenty points. Now that cost of sales is
// measured monthly there is no reason to keep guessing: the other classes have
// defensible margins of their own, so the platform figure is whatever makes
// the whole book add up to what the ledger actually says.
//
//   platform = (all revenue - cost of sales - 0.60 x usage - 0.90 x one-time)
//              / platform revenue
//
// Pass-through and recognised-elsewhere stay at zero and so drop out. The
// result runs between 0.45 and 0.66 across the window and averages 0.55,
// against the flat 0.757
// it replaces, and it moves month to month because the cost of serving the
// book moves month to month. A cohort passing through an expensive month is
// charged for it.
//
// Months with no cost row fall back to the mean of the months that have one,
// which is stated wherever this is used rather than hidden.
export function platformMargins(data) {
  const cogs = new Map((data.serve || []).map(r => [r.month, r.cogsTotal]));
  if (!cogs.size) return { byMonth: new Map(), mean: CLASS_MARGINS.platform, measured: false };

  const totals = new Map();
  for (const row of data.customers) {
    if (!row.active) continue;
    const a = totals.get(row.month) || { P: 0, U: 0, O: 0, T: 0, R: 0 };
    a.P += row.eopMrr || 0;
    a.U += row.usage || 0;
    a.O += row.oneTime || 0;
    a.T += row.passThrough || 0;
    a.R += row.recognisedElsewhere || 0;
    totals.set(row.month, a);
  }

  const byMonth = new Map();
  for (const [month, a] of totals) {
    const cost = cogs.get(month);
    if (cost === undefined || cost === null || a.P <= 0) continue;
    const revenue = a.P + a.U + a.O + a.T + a.R;
    const margin = (revenue - cost
      - CLASS_MARGINS.usage * a.U
      - CLASS_MARGINS.oneTime * a.O) / a.P;
    // A month that lands outside [0, 1] is a data problem rather than a
    // finding, and letting it through would put a negative margin into every
    // cohort passing through it.
    if (margin > 0 && margin < 1) byMonth.set(month, margin);
  }

  // The pipeline publishes a margin of its own. It is computed differently -
  // (mrr - cogs) / mrr, with usage and one-time left out - so the two are not
  // expected to be equal, only close, because those classes are a small share
  // of revenue. They currently agree to within half a point. If that gap ever
  // widens it means either the classes have grown enough to matter or one of
  // the two definitions has drifted, and both are worth knowing about, so the
  // largest disagreement is carried rather than discarded.
  const published = new Map(
    (data.serve || [])
      .filter(r => r.grossMargin !== null && r.grossMargin > 0 && r.grossMargin < 1)
      .map(r => [r.month, r.grossMargin]),
  );
  let drift = null;
  let driftMonth = null;
  for (const [month, solved] of byMonth) {
    const stated = published.get(month);
    if (stated === undefined) continue;
    const gap = Math.abs(solved - stated);
    if (drift === null || gap > drift) { drift = gap; driftMonth = month; }
  }

  const values = [...byMonth.values()];
  return {
    byMonth,
    mean: values.length
      ? values.reduce((s, v) => s + v, 0) / values.length
      : LEGACY_PLATFORM_MARGIN,
    measured: values.length > 0,
    months: values.length,
    low: values.length ? Math.min(...values) : null,
    high: values.length ? Math.max(...values) : null,
    published,
    drift,
    driftMonth,
  };
}

// Customers who are being billed and are not paying.
//
// This population is correctly counted as present: an invoice going out and
// not being settled is a live customer with a problem, not a departure. But
// nothing on the page could see how large it was, and the share is the point.
// A customer stops paying before they cancel, so a rising past-due share is
// churn that has already happened and not yet been recorded.
//
// Measured against live logos rather than all rows, because a departed account
// carrying an unpaid balance is a collections question rather than a warning
// about the base.
// The page's revenue against an independent statement of the same thing.
//
// Cash Detail decomposes every dollar a customer paid and publishes the
// identity it balances on. Nothing else here can check the revenue columns
// against anything, so until this tab was loaded the page had no way of
// knowing whether its own totals were right. Two things are worth reading:
//
// The TIE is whether both files agree on cash. They are built from the same
// source, so a disagreement means one of them dropped rows.
//
// The RESIDUAL is the part of collected cash that the named classes do not
// account for. It is published, not derived here. It is not a small number and
// it is not all one thing: money nobody could name, and billing that landed in
// a different month from the payment, both end up in it.
export function revenueCheck(data) {
  if (!data.cashDetail || !data.cashDetail.length) return null;

  const byMonth = new Map();
  for (const row of data.cashDetail) {
    const m = byMonth.get(row.month) || { month: row.month, cash: 0, residual: 0,
      unclassified: 0, named: 0 };
    m.cash += row.netCash;
    m.residual += row.residual;
    m.unclassified += row.unclassified;
    m.named += row.recurring + row.usage + row.oneTime + row.passThrough;
    byMonth.set(row.month, m);
  }

  const waterfallCash = new Map();
  for (const row of data.customers) {
    waterfallCash.set(row.month, (waterfallCash.get(row.month) || 0) + (row.netCash || 0));
  }

  let worst = null;
  for (const [month, m] of byMonth) {
    const other = waterfallCash.get(month);
    if (other === undefined || !m.cash) continue;
    const gap = Math.abs(m.cash - other) / Math.abs(m.cash);
    if (!worst || gap > worst.gap) worst = { month, gap, detail: m.cash, waterfall: other };
  }

  const months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  const recent = months.slice(-12);
  const cash = recent.reduce((s, m) => s + m.cash, 0);

  return {
    months,
    recent,
    worstTie: worst,
    ties: worst ? worst.gap < 0.005 : false,
    residual: recent.reduce((s, m) => s + m.residual, 0),
    residualShare: cash ? recent.reduce((s, m) => s + m.residual, 0) / cash : null,
    unclassified: recent.reduce((s, m) => s + m.unclassified, 0),
    unclassifiedShare: cash ? recent.reduce((s, m) => s + m.unclassified, 0) / cash : null,
    cash,
  };
}

// Billed and not paying, in the latest month.
//
// subscription_status is the customer's status today, stamped onto every
// month the customer appears in, not a status as of each month end. Across
// the push no customer carries more than one value, every customer flagged
// past due is flagged in every month they are present, and accounts that are
// canceled today read canceled back to 2024. Drawn as a series it rose by
// construction: today's flags projected back over a smaller base. So this
// reports the one month it describes, and counts how many customers carry
// more than one status, which is what would change if the pipeline started
// dating it.
export function pastDueNow(data) {
  const statuses = new Map();
  for (const row of data.customers) {
    if (!row.subscriptionStatus) continue;
    if (!statuses.has(row.id)) statuses.set(row.id, new Set());
    statuses.get(row.id).add(row.subscriptionStatus);
  }
  if (!statuses.size) return null;
  const changing = [...statuses.values()].filter(v => v.size > 1).length;

  const month = data.lastMonth;
  const live = data.customers.filter(r => r.active && r.month === month);
  const atRiskRows = live.filter(r => r.subscriptionStatus === 'past_due'
    || r.subscriptionStatus === 'unpaid');
  const byStatus = new Map();
  for (const r of live) {
    const key = r.subscriptionStatus || 'no status';
    byStatus.set(key, (byStatus.get(key) || 0) + 1);
  }
  return {
    month,
    live: live.length,
    atRisk: atRiskRows.length,
    pastDue: atRiskRows.filter(r => r.subscriptionStatus === 'past_due').length,
    unpaid: atRiskRows.filter(r => r.subscriptionStatus === 'unpaid').length,
    share: live.length ? atRiskRows.length / live.length : null,
    mrrAtRisk: atRiskRows.reduce((s, r) => s + (r.eopMrr || 0), 0),
    due: atRiskRows.reduce((s, r) => s + (r.unpaidDue || 0), 0),
    byStatus: [...byStatus.entries()].map(([status, n]) => ({ status, n }))
      .sort((a, b) => b.n - a.n),
    customersWithStatus: statuses.size,
    changing,
  };
}

export function hasRevenueClasses(data) {
  return data.customers.some(r => r.usage || r.oneTime || r.passThrough);
}

// How much of the derived new logo count comes from each Stripe environment.
//
// New business has been moving to the second environment and its customers
// are largely not reaching the cohort build: they appear in the file and
// never register revenue. That makes any statement about new logo volume a
// statement about the first environment, which is a different and much
// gloomier claim than the one it looks like.
export function environmentSplit(data) {
  const firstRevenue = new Map();
  const source = new Map();
  const everRevenue = new Set();

  for (const row of data.customers) {
    if (row.source && !source.has(row.id)) source.set(row.id, row.source);
    if (!row.active) continue;
    everRevenue.add(row.id);
    const seen = firstRevenue.get(row.id);
    if (seen === undefined || row.month < seen) firstRevenue.set(row.id, row.month);
  }

  const byMonth = new Map();
  for (const [id, month] of firstRevenue) {
    if (!byMonth.has(month)) byMonth.set(month, { S1: 0, S2: 0, other: 0 });
    const bucket = byMonth.get(month);
    const env = source.get(id);
    if (env === 'S1') bucket.S1 += 1;
    else if (env === 'S2') bucket.S2 += 1;
    else bucket.other += 1;
  }

  const environments = new Map();
  for (const [id, env] of source) {
    if (!environments.has(env)) environments.set(env, { present: 0, withRevenue: 0 });
    const e = environments.get(env);
    e.present += 1;
    if (everRevenue.has(id)) e.withRevenue += 1;
  }

  return { byMonth, environments };
}

// ---- Churn by event, against the events' average (Josh, 20 Oct 2026)
//
// Each event's departures are set against what the whole book's survival
// curve expected of its customers at their ages, and that against the same
// ratio over every event: so 1.5x means half again as many left as the
// average event's customers would have at the same ages. Whether it says
// anything is a Poisson test of the departures against that expectation;
// with one or two expected, nothing short of a wipe-out is significant, and
// the verdict says so (one of two leaving does not make an event bad).
function poissonCdf(k, mu) {
  let term = Math.exp(-mu);
  let sum = term;
  for (let i = 1; i <= k; i += 1) { term *= mu / i; sum += term; }
  return Math.min(1, sum);
}
export function eventChurnReport(reports) {
  const rows = reports.payback.filter(p => !p.provisional && p.churn && p.churn.atRisk > 0);
  const obs = rows.reduce((t, p) => t + p.churn.observed, 0);
  const exp = rows.reduce((t, p) => t + p.churn.expected, 0);
  const atRisk = rows.reduce((t, p) => t + p.churn.atRisk, 0);
  const avgRatio = exp ? obs / exp : 1;
  const out = new Map();
  for (const p of rows) {
    const k = p.churn.observed;
    const mu = p.churn.expected * avgRatio;
    const ratio = mu ? k / mu : null;
    // Two-sided: the chance of a count this far from the average either way.
    const pValue = mu ? Math.min(1, 2 * Math.min(poissonCdf(k, mu), 1 - (k ? poissonCdf(k - 1, mu) : 0))) : 1;
    const verdict = mu < 2 && k < 3 ? 'too few to tell'
      : pValue < 0.05 ? (k > mu ? 'worse, significant' : 'better, significant')
        : pValue < 0.2 ? (k > mu ? 'worse, a lean' : 'better, a lean') : 'in line';
    out.set(p.label, { label: p.label, month: p.month, left: k, expectedAtAverage: mu, expectedAtBook: p.churn.expected,
      atRisk: p.churn.atRisk, rate: p.churn.atRisk ? k / p.churn.atRisk : null, ratio, pValue, verdict });
  }
  return { byLabel: out, avgRatio, avgRate: atRisk ? obs / atRisk : null, left: obs, atRisk };
}

// ---- The event score (Josh, 20 Oct 2026)
//
// One number, 0 to 100, for how good an event was against the others, on
// four measures (Josh, 20 Oct 2026): ROI twelve months from the event, churn
// within four months of it, cost per lead and lead to won. Each is ranked
// among every scored event (100 the best, 0 the worst, 50 the middle) and
// the ranks are weighted. Scored: events that got leads, with a known,
// settled cost, at least three months old or with a customer. Rates resting
// on a few leads or customers are pulled toward the average first, and a
// score resting on one to four customers is pulled toward 50, so one lucky
// or unlucky customer cannot decide it.
export const CHURN_CHECK_MONTHS = 4;
export const EVENT_SCORE_WEIGHTS = [
  { key: 'roi12', label: '12-month ROI', weight: 25, better: 'high' },
  { key: 'churn4', label: `Churn within ${CHURN_CHECK_MONTHS} months`, weight: 25, better: 'low' },
  { key: 'costPerLead', label: 'Cost per lead', weight: 25, better: 'low' },
  { key: 'leadToWon', label: 'Lead to won', weight: 25, better: 'high' },
];
export function eventScorecard(data, reports) {
  const roi = reports.roi;
  const pbOf = new Map(reports.payback.map(p => [p.label, p]));
  const churn = eventChurnReport(reports);
  const f = eventFunnel(data, roi);
  const byCo = stripeByCompany(data);
  // Only lead generation events are scored (Josh, 9 Nov 2026). Once the push
  // carries the Event Purpose labels (v188), that is an event labelled lead
  // gen: strategic and unlabelled events keep their pages but sit out of the
  // ranking. Before then, a lead gen event is one that got leads (Josh, 20 Oct
  // 2026: "if it got no leads then it was not a lead gen event").
  const purposeKnown = roi.events.some(e => e.purpose !== undefined);
  const scored = roi.events.filter(e => {
    const p = pbOf.get(e.label);
    return p && !p.provisional && p.roi12 !== null && e.spend > 0 && e.costState !== 'absent'
      && (!purposeKnown || e.purpose === 'lead gen');
  }).map(e => ({ e, k: eventCardFigures(data, roi, e, f, byCo) })).filter(x => x.k.leads > 0);
  const raw = scored.map(({ e, k }) => {
    const p = pbOf.get(e.label);
    const ledger = eventCustomerLedger(data, e, k);
    // Churn within four months: of the customers paying by four months
    // after the event, how many had stopped by then. A Stripe end date in
    // that month counts; a last payment in it does not. An event not yet
    // four months on is read so far.
    const m4 = monthAdd(e.month, CHURN_CHECK_MONTHS);
    const at = m4 <= data.lastMonth ? m4 : data.lastMonth;
    const started = ledger.rows.filter(x => x.firstPaid && x.firstPaid <= at);
    const left = started.filter(x => {
      if (x.live || !x.end) return false;
      const endMonth = x.end.slice(0, 7);
      return x.endFrom === 'stripe' ? endMonth <= at : endMonth < at;
    }).length;
    return { e, p, k, customers: ledger.rows.length,
      roi12: p.roi12, roi12Projected: p.roi12Projected,
      churn4Left: left, churn4Of: started.length, churn4SoFar: m4 > data.lastMonth,
      leadsN: k.leads, won: k.closedWon,
      costPerLead: e.spend / k.leads };
  });
  // Pulled toward the events' rates: lead to won with ten leads of weight,
  // churn with two customers.
  const sum = key => raw.reduce((t, x) => t + x[key], 0);
  const meanWin = sum('leadsN') ? sum('won') / sum('leadsN') : 0;
  const meanChurn4 = sum('churn4Of') ? sum('churn4Left') / sum('churn4Of') : 0;
  for (const x of raw) {
    x.leadToWon = (x.won + 10 * meanWin) / (x.leadsN + 10);
    x.churn4 = x.churn4Of ? (x.churn4Left + 2 * meanChurn4) / (x.churn4Of + 2) : null;
  }
  const rankOf = new Map();
  for (const m of EVENT_SCORE_WEIGHTS) {
    const vals = raw.filter(x => x[m.key] !== null && x[m.key] !== undefined);
    const sorted = vals.map(x => x[m.key]).sort((a, b) => (m.better === 'high' ? a - b : b - a));
    const n = sorted.length;
    for (const x of vals) {
      const v = x[m.key];
      const below = sorted.filter(y => (m.better === 'high' ? y < v : y > v)).length;
      const same = sorted.filter(y => y === v).length;
      rankOf.set(`${x.e.label}|${m.key}`, n > 1 ? ((below + (same - 1) / 2) / (n - 1)) * 100 : 50);
    }
  }
  const rows = raw.map(x => {
    const parts = EVENT_SCORE_WEIGHTS.map(m => ({ ...m, value: x[m.key] ?? null,
      rank: rankOf.has(`${x.e.label}|${m.key}`) ? rankOf.get(`${x.e.label}|${m.key}`) : null }));
    const used = parts.filter(q => q.rank !== null);
    const w = used.reduce((t, q) => t + q.weight, 0);
    const rawScore = w ? used.reduce((t, q) => t + q.weight * q.rank, 0) / w : null;
    const pull = x.customers ? x.customers / (x.customers + 2) : 1;
    const score = rawScore === null ? null : 50 + (rawScore - 50) * pull;
    return { label: x.e.label, month: x.e.month, type: x.e.type, spend: x.e.spend, customers: x.customers,
      score, rawScore, parts, churn: churn.byLabel.get(x.e.label) || null,
      roi12: x.roi12, leadToWon: x.won / x.leadsN, costPerLead: x.costPerLead,
      churn4: { left: x.churn4Left, of: x.churn4Of, soFar: x.churn4SoFar },
      // Projected where the event is under twelve months old, or under four
      // for churn: the score will move as those months arrive.
      projected: x.roi12Projected || x.churn4SoFar,
      sample: x.customers >= 5 ? 'solid' : x.customers >= 2 ? 'thin' : 'very thin',
      grade: score === null ? null : score >= 70 ? 'strong' : score >= 40 ? 'middling' : 'weak' };
  }).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  rows.forEach((r, i) => { r.place = i + 1; });
  // The middle event on each measure, so each part of a score can say what
  // it is set against; churn and lead to won as plain shares, not pulled.
  const median = vals => {
    const v = vals.filter(y => y !== null && Number.isFinite(y)).sort((a, b) => a - b);
    const n = v.length;
    return n ? (n % 2 ? v[n >> 1] : (v[n / 2 - 1] + v[n / 2]) / 2) : null;
  };
  const middle = {
    roi12: { median: median(raw.map(x => x.roi12)) },
    churn4: { median: median(raw.filter(x => x.churn4Of).map(x => x.churn4Left / x.churn4Of)), mean: meanChurn4 },
    costPerLead: { median: median(raw.map(x => x.costPerLead)) },
    leadToWon: { median: median(raw.map(x => x.won / x.leadsN)), mean: meanWin },
  };
  return { rows, byLabel: new Map(rows.map(r => [r.label, r])), churn, n: rows.length, middle };
}

