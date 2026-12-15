/**
 * Loads the real roster and opening balances from the treasurer's spreadsheets
 * into an EMPTY database — the production database, once, at launch.
 *
 * Save each delivery in its own folder, named for the date the balances are
 * correct as of:
 *
 *   data/incoming/2026-12-31/roster.xlsx     names, phones, family
 *   data/incoming/2026-12-31/balances.xlsx   Advance, Registration, Membership
 *
 *   npm run roster:check    report only, on the newest folder; writes nothing
 *   npm run roster:load     write to PRODUCTION (.env.production.local)
 *
 * A balance row must match exactly ONE member in the roster. Anything ambiguous
 * or unmatched is listed, never guessed — the previous import guessed, and ended
 * up $70 and two members away from the treasurer's figures. Corrections go in
 * roster-matches.json in the same folder:
 *
 *   {
 *     "match": { "Faraja M.": "Faraja Mungai" },
 *     "skip":  ["Name of a row that is not a member"]
 *   }
 *
 * Loading refuses to run unless every balance row is matched or skipped, and
 * unless the database has no members yet. Opening balances become OPENING
 * ledger entries; members then claim their account by phone at first sign-in.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient, type Prisma } from '@prisma/client';
import * as XLSX from 'xlsx';
import { toE164 } from '../src/lib/phone';
import { formatUSD } from '../src/lib/money';
import { orgDateFromInput, orgIsoDate } from '../src/lib/finance/dates';
import { recomputeBalances } from '../src/lib/finance/ledger';

const args = process.argv.slice(2);
const commit = args.includes('--commit');
const production = args.includes('--production');

const INCOMING = join('data', 'incoming');

/** The newest dated delivery. The folder name is the date the balances are correct as of. */
function latestDelivery(): string {
  const dated = existsSync(INCOMING)
    ? readdirSync(INCOMING, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
        .map((d) => d.name)
        .sort()
    : [];
  const newest = dated.at(-1);
  if (!newest) throw new Error(`No delivery found. Put roster.xlsx and balances.xlsx in ${join(INCOMING, 'YYYY-MM-DD')}`);
  if (newest > orgIsoDate(new Date())) throw new Error(`Folder ${newest} is dated in the future.`);
  return newest;
}

/** Production is only ever reached by asking for it; otherwise DATABASE_URL applies. */
function connect(): PrismaClient {
  if (!production) return new PrismaClient();
  const env = existsSync('.env.production.local') ? readFileSync('.env.production.local', 'utf8') : '';
  const url = env.match(/^DATABASE_URL_UNPOOLED=["']?([^"'\r\n]+)/m)?.[1];
  if (!url) throw new Error('DATABASE_URL_UNPOOLED is missing from .env.production.local');
  console.log(`Target: PRODUCTION database at ${new URL(url).hostname}`);
  return new PrismaClient({ datasourceUrl: url });
}

/** Corrections carried over from the July import, where the short name differs. */
const KNOWN_MATCHES: Record<string, string> = {
  'benardette m.': 'Bernadette Mistri',
  'christer m.': 'Christher Mghamba',
  'dennis m.': 'Denis Mmanga',
  'joyce mlk.': 'Joyce Frederick Malika',
  'nuru mz.': 'Nuru Mazora',
  'rose mng.': 'Rose Charles Mungai',
  'mary mng.': "Mary D. Mwang'ombe",
  'sarah k.': 'Sara Kataraihya',
  'zitta m.': 'Zita Yassin Mtanga',
};

interface RosterMember {
  names: string;
  phone: string | null;
  address: string;
  parents: string[];
  spouse: string | null;
  children: string[];
  siblings: string[];
  witnesses: { name: string; phone: string | null }[];
  nextOfKin: { name: string; phone: string | null }[];
}

interface BalanceRow {
  line: number;
  number: number | null;
  name: string;
  advance: number;
  registration: number;
  membership: number;
  total: number;
}

const cell = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z' ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Columns are read by position, so a changed layout must stop the import, not be misread. */
function sheetRows(file: string, headings: string[]): unknown[][] {
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const wb = XLSX.readFile(file);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as unknown[][];
  const found = (rows[0] ?? []).map((v) => cell(v).toLowerCase());
  headings.forEach((h, i) => {
    if (found[i] !== h) {
      throw new Error(`${file}: column ${i + 1} should be headed "${h}" but is "${found[i] ?? ''}". The layout has changed.`);
    }
  });
  return rows;
}

const ROSTER_HEADINGS = [
  'names', 'phone', 'address', 'parents', 'husband/wife', 'children',
  'sisters/brothers', 'witnesses/referees', 'phone', 'next of kin', 'phone',
];
const BALANCE_HEADINGS = ['no', 'name', 'advance', 'registration', 'membership', 'total'];

/** Roster: one member per named row; rows below it with no name continue it. */
function parseRoster(rows: unknown[][]): RosterMember[] {
  const out: RosterMember[] = [];
  let cur: (Omit<RosterMember, 'address'> & { addressParts: string[] }) | null = null;
  const push = () => {
    if (cur) {
      const { addressParts, ...m } = cur;
      out.push({ ...m, address: addressParts.filter(Boolean).join(', ') });
    }
  };
  for (const row of rows.slice(1)) {
    const c = row.map(cell);
    if (c.every((x) => x === '')) {
      push();
      cur = null;
      continue;
    }
    if (c[0]) {
      push();
      cur = {
        names: c[0].replace(/\s+/g, ' '),
        phone: c[1] || null,
        addressParts: [c[2]],
        parents: [],
        spouse: c[4] || null,
        children: [],
        siblings: [],
        witnesses: [],
        nextOfKin: [],
      };
    } else if (!cur) {
      continue;
    } else if (c[2]) {
      cur.addressParts.push(c[2]);
    }
    if (!cur) continue;
    if (c[3]) cur.parents.push(c[3]);
    if (c[5]) cur.children.push(c[5]);
    if (c[6]) cur.siblings.push(c[6]);
    if (c[7]) cur.witnesses.push({ name: c[7], phone: c[8] || null });
    if (c[9]) cur.nextOfKin.push({ name: c[9], phone: c[10] || null });
  }
  push();
  return out;
}

function money(v: unknown): number {
  const s = cell(v).replace(/[$,]/g, '');
  if (s === '') return 0;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`Not a number: "${cell(v)}"`);
  return Math.round(n * 100);
}

function parseBalances(rows: unknown[][]): BalanceRow[] {
  const out: BalanceRow[] = [];
  rows.slice(1).forEach((row, i) => {
    const c = row.map(cell);
    if (!c[1]) return;
    out.push({
      line: i + 2,
      number: c[0] && /^\d+$/.test(c[0]) ? Number(c[0]) : null,
      name: c[1].replace(/\s+/g, ' '),
      advance: money(row[2]),
      registration: money(row[3]),
      membership: money(row[4]),
      total: money(row[5]),
    });
  });
  return out;
}

/** Roster members a short name could be: same first name, and a surname starting with the initial. */
function candidates(short: string, roster: RosterMember[]): RosterMember[] {
  const s = norm(short);
  const exact = roster.filter((m) => norm(m.names) === s);
  if (exact.length) return exact;
  const [first, ...rest] = s.split(' ');
  const initial = rest.join('').replace(/'/g, '');
  return roster.filter((m) => {
    const parts = norm(m.names).split(' ');
    if (parts[0] !== first) return false;
    if (!initial) return true;
    return parts.slice(1).some((p) => p.replace(/'/g, '').startsWith(initial));
  });
}

async function main() {
  const asOfInput = latestDelivery();
  const folder = join(INCOMING, asOfInput);
  const rosterFile = join(folder, 'roster.xlsx');
  const balancesFile = join(folder, 'balances.xlsx');
  const matchesFile = join(folder, 'roster-matches.json');
  const roster = parseRoster(sheetRows(rosterFile, ROSTER_HEADINGS));
  const balances = parseBalances(sheetRows(balancesFile, BALANCE_HEADINGS));
  const corrections = existsSync(matchesFile)
    ? (JSON.parse(readFileSync(matchesFile, 'utf8')) as { match?: Record<string, string>; skip?: string[] })
    : {};
  const manual = new Map<string, string>();
  for (const [k, v] of Object.entries(KNOWN_MATCHES)) manual.set(norm(k), v);
  for (const [k, v] of Object.entries(corrections.match ?? {})) manual.set(norm(k), v);
  const skip = new Set((corrections.skip ?? []).map(norm));

  console.log(`\nRoster: ${roster.length} members in "${rosterFile}"`);
  console.log(`Balances: ${balances.length} rows in "${balancesFile}"`);
  console.log(`Corrections: ${existsSync(matchesFile) ? matchesFile : '(none yet)'}; opening balances dated ${asOfInput}\n`);

  // Duplicate names in the roster would make any match ambiguous.
  const seen = new Map<string, number>();
  for (const m of roster) seen.set(norm(m.names), (seen.get(norm(m.names)) ?? 0) + 1);
  const dupNames = [...seen].filter(([, n]) => n > 1).map(([k]) => k);

  const matched = new Map<RosterMember, BalanceRow>();
  const problems: string[] = [];
  for (const b of balances) {
    if (skip.has(norm(b.name))) continue;
    let found: RosterMember[];
    const forced = manual.get(norm(b.name));
    if (forced) {
      found = roster.filter((m) => norm(m.names) === norm(forced));
      if (found.length === 0) problems.push(`line ${b.line} "${b.name}": correction points to "${forced}", which is not in the roster`);
    } else {
      found = candidates(b.name, roster);
    }
    if (found.length === 0) {
      if (!forced) problems.push(`line ${b.line} "${b.name}": no roster member matches`);
      continue;
    }
    if (found.length > 1) {
      problems.push(`line ${b.line} "${b.name}": could be ${found.map((m) => `"${m.names}"`).join(' or ')}`);
      continue;
    }
    const m = found[0];
    const already = matched.get(m);
    if (already) {
      problems.push(`line ${b.line} "${b.name}" and line ${already.line} "${already.name}" both match "${m.names}"`);
      continue;
    }
    matched.set(m, b);
  }

  const noBalance = roster.filter((m) => !matched.has(m));
  const sum = (f: (b: BalanceRow) => number, rows: BalanceRow[]) => rows.reduce((t, b) => t + f(b), 0);
  const allRows = balances.filter((b) => !skip.has(norm(b.name)));
  const matchedRows = [...matched.values()];
  console.log(`Matched: ${matched.size} of ${allRows.length} balance rows`);
  console.log(`Roster members with no balance row (imported at $0): ${noBalance.length}`);
  if (noBalance.length) console.log('  ' + noBalance.map((m) => m.names).join('; '));
  console.log('\nTotals            sheet           matched');
  for (const [label, f] of [
    ['Advance', (b: BalanceRow) => b.advance],
    ['Registration', (b: BalanceRow) => b.registration],
    ['Membership', (b: BalanceRow) => b.membership],
    ['Total column', (b: BalanceRow) => b.total],
  ] as const) {
    console.log(`  ${label.padEnd(14)} ${formatUSD(sum(f, allRows)).padStart(12)}  ${formatUSD(sum(f, matchedRows)).padStart(12)}`);
  }
  const rowMismatch = allRows.filter((b) => b.total !== b.advance + b.registration + b.membership && b.total !== 0);
  if (rowMismatch.length) {
    console.log(`\nRows whose Total is not Advance + Registration + Membership (check with the treasurer):`);
    for (const b of rowMismatch) console.log(`  line ${b.line} "${b.name}": total ${formatUSD(b.total)}`);
  }
  if (dupNames.length) problems.push(...dupNames.map((n) => `roster has "${n}" more than once`));

  if (problems.length) {
    console.log(`\nNEEDS A DECISION (${problems.length}) — add to ${matchesFile} under "match" or "skip":`);
    for (const p of problems) console.log(`  - ${p}`);
  } else {
    console.log('\nEvery balance row matches exactly one member.');
  }

  const phoneOf = (m: RosterMember) => toE164(m.phone?.split(/[\/,;]/)[0]?.trim() || null);
  const unreachable = roster.filter((m) => !phoneOf(m));
  if (unreachable.length) {
    console.log(`\nNo usable phone number, so cannot sign in (${unreachable.length}):`);
    console.log('  ' + unreachable.map((m) => m.names).join('; '));
  }

  if (!commit) {
    console.log('\nCheck only — nothing written. Run npm run roster:load when the totals agree with the treasurer.\n');
    return;
  }
  if (problems.length) throw new Error('Refusing to write: resolve every item under NEEDS A DECISION first.');
  const db = connect();
  const existing = await db.member.count();
  if (existing > 0) throw new Error(`Refusing to write: the database already has ${existing} members. This is for an empty database.`);

  // Member numbers: the treasurer's "No" where there is one, then onward.
  const used = new Set<number>();
  const numberFor = new Map<RosterMember, number>();
  for (const [m, b] of matched) {
    if (b.number !== null && !used.has(b.number)) {
      numberFor.set(m, b.number);
      used.add(b.number);
    }
  }
  let next = Math.max(0, ...used) + 1;
  for (const m of [...roster].sort((a, z) => a.names.localeCompare(z.names))) {
    if (!numberFor.has(m)) numberFor.set(m, next++);
  }

  const occurredAt = orgDateFromInput(asOfInput);
  const members: Prisma.MemberCreateManyInput[] = [];
  const entries: Prisma.LedgerEntryCreateManyInput[] = [];
  for (const m of roster) {
    const id = randomUUID();
    members.push({
      id,
      names: m.names,
      phone: m.phone,
      phoneE164: phoneOf(m),
      address: m.address || null,
      husbandWife: m.spouse,
      parents: m.parents,
      children: m.children,
      siblings: m.siblings,
      witnesses: m.witnesses as Prisma.InputJsonValue[],
      nextOfKin: m.nextOfKin as Prisma.InputJsonValue[],
      memberNumber: numberFor.get(m)!,
      joinedAt: null,
      joinedAtEstimated: true,
      status: 'ACTIVE',
    });
    const b = matched.get(m);
    if (!b) continue;
    const add = (account: 'ADVANCE_DEPOSIT' | 'ENTRY_FEE' | 'ANNUAL_DUES', cents: number, en: string, sw: string) => {
      if (cents === 0) return;
      entries.push({
        memberId: id,
        account,
        entryKind: 'OPENING',
        amountCents: cents,
        description: `Opening balance from the treasurer's records — ${en}`,
        descriptionSw: `Salio la mwanzo kutoka kumbukumbu za Mweka Hazina — ${sw}`,
        occurredAt,
        idempotencyKey: `import:${numberFor.get(m)}:${account}`,
      });
    };
    add('ADVANCE_DEPOSIT', b.advance, 'advance savings', 'akiba tangulizi');
    add('ENTRY_FEE', b.registration, 'entry fee', 'kiingilio');
    add('ANNUAL_DUES', b.membership, 'annual dues', 'ada ya mwaka');
  }

  await db.$transaction(
    async (tx) => {
      await tx.member.createMany({ data: members });
      await tx.ledgerEntry.createMany({ data: entries });
      await recomputeBalances(tx, members.map((m) => m.id as string));
    },
    { timeout: 120_000 }
  );
  console.log(`\nImported ${members.length} members and ${entries.length} opening entries.`);

  // Read back what was written and hold it against the treasurer's figures.
  const written = await db.ledgerEntry.aggregate({ _sum: { amountCents: true } });
  const expected = sum((r) => r.advance + r.registration + r.membership, matchedRows);
  const got = written._sum.amountCents ?? 0;
  await db.$disconnect();
  if (got !== expected) throw new Error(`Ledger holds ${formatUSD(got)} but the sheet says ${formatUSD(expected)}. Do not open the portal.`);
  console.log(`Ledger total ${formatUSD(got)} agrees with the balance sheet.\n`);
}

main().catch((err) => {
  console.error(`\n${err instanceof Error ? err.message : err}\n`);
  process.exitCode = 1;
});
