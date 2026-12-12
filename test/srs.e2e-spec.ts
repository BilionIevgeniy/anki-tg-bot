/**
 * Integration test against a real PostgreSQL.
 * Run: TEST_DATABASE_URL=postgresql://... npm run test:e2e
 * The test database is wiped (all tables dropped) before the run.
 */
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import type { Env } from '../src/config/env';
import type { Db } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { DecksService } from '../src/decks/decks.service';
import { NotesService } from '../src/notes/notes.service';
import { parseImport } from '../src/import/contract';
import { ImportService } from '../src/import/import.service';
import { reminderDecision } from '../src/notifications/schedule';
import { type Grade, Rating, State } from '../src/srs/fsrs.core';
import { QueueService } from '../src/srs/queue.service';
import { ReviewService } from '../src/srs/review.service';
import { StatsService } from '../src/stats/stats.service';
import { UsersService } from '../src/users/users.service';

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

const sample = (notes: unknown[], name = 'Deutsch B2') =>
  JSON.stringify({ schemaVersion: 1, deck: { key: 'de-b2', name }, notes });

const geraet = {
  externalId: 'de:geraet',
  type: 'vocab_de',
  fields: {
    lemma: 'Gerät',
    article: 'das',
    plural: 'die Geräte',
    pos: 'noun',
    translation: 'прибор',
  },
};
const schnell = {
  externalId: 'de:schnell',
  type: 'vocab_de',
  fields: { lemma: 'schnell', pos: 'adj', translation: 'быстрый' },
};
const migrated = {
  externalId: 'de:umgehend',
  type: 'vocab_de',
  fields: { lemma: 'umgehend', pos: 'adv', translation: 'незамедлительно' },
  srs: {
    de_ru: {
      state: 'review',
      due: '2026-12-01T08:00:00Z',
      stability: 30,
      difficulty: 5,
      reps: 6,
      lapses: 1,
      scheduledDays: 25,
      lastReview: '2026-11-06T08:00:00Z',
    },
  },
};

d('SRS flow (Postgres)', () => {
  let pool: Pool;
  let db: Db;
  let users: UsersService;
  let importer: ImportService;
  let queue: QueueService;
  let review: ReviewService;
  let decksSvc: DecksService;
  let stats: StatsService;
  let notesSvc: NotesService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 3 });
    const raw = drizzle(pool);
    await raw.execute(sql`drop schema if exists drizzle cascade`);
    await raw.execute(sql`drop schema public cascade`);
    await raw.execute(sql`create schema public`);
    await migrate(raw, { migrationsFolder: path.resolve(__dirname, '../drizzle') });
    db = drizzle(pool, { schema });
    const env = { ALLOWED_TELEGRAM_IDS: [], DEFAULT_TIMEZONE: 'Europe/Berlin' } as unknown as Env;
    users = new UsersService(db, env);
    importer = new ImportService(db);
    queue = new QueueService(db);
    review = new ReviewService(db);
    decksSvc = new DecksService(db);
    stats = new StatsService(db, queue);
    notesSvc = new NotesService(db);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs import → review → undo → limits → export → re-import', async () => {
    const user = await users.upsert({ id: 111, first_name: 'Женя' });
    const other = await users.upsert({ id: 222 });
    const now = new Date('2026-11-12T09:00:00Z');

    // --- import (dry run, then apply)
    const file = parseImport(sample([geraet, schnell, migrated])).data!;
    const dry = await importer.preview(user.id, file);
    expect(dry).toMatchObject({ deckExists: false, created: 3, cardsCreated: 7, withProgress: 1 });
    expect(await decksSvc.list(user.id)).toHaveLength(0); // dry run wrote nothing

    const rep = await importer.apply(user.id, file);
    expect(rep).toMatchObject({ created: 3, cardsCreated: 7 });
    const [deck] = await decksSvc.list(user.id);
    expect(deck!.name).toBe('Deutsch B2');

    // tenant isolation
    expect((await queue.next(other, 0, now)).kind).toBe('none');

    // by default only RU→DE (+ article) is studied, like in Noji
    const byDefault = await queue.next(user, 0, now);
    if (byDefault.kind !== 'card') throw new Error('expected a card');
    expect(byDefault.card.template).toBe('ru_de');
    expect(byDefault.counts.new).toBe(3); // 3 words (the article card is a sibling, counted once per word)
    // switch DE→RU on for the rest of this test
    await decksSvc.toggleTemplate(user.id, deck!.id, 'de_ru');

    // --- first card: first new note in file order, de_ru template
    const first = await queue.next(user, 0, now);
    if (first.kind !== 'card') throw new Error('expected a card');
    expect(first.card.template).toBe('de_ru');
    expect((first.note.fields as { lemma: string }).lemma).toBe('Gerät');
    expect(first.counts.new).toBe(3); // new cards are counted once per word (siblings are buried)

    const ans = await review.answer(user.id, first.card.id, Rating.Good, first.card.version, now);
    expect(ans.ok).toBe(true);
    // double tap on the same button is rejected
    expect(
      await review.answer(user.id, first.card.id, Rating.Good, first.card.version, now),
    ).toEqual({
      ok: false,
      reason: 'stale',
    });

    // --- siblings of Gerät are buried today → next is schnell
    const second = await queue.next(user, 0, new Date(now.getTime() + 1000));
    if (second.kind !== 'card') throw new Error('expected a card');
    expect((second.note.fields as { lemma: string }).lemma).toBe('schnell');

    // --- the learning card (Gerät, due in 10 min) comes back before new cards when due
    const later = new Date(now.getTime() + 11 * 60 * 1000);
    const third = await queue.next(user, 0, later);
    if (third.kind !== 'card') throw new Error('expected a card');
    expect(third.card.id).toBe(first.card.id);
    expect(third.card.state).toBe(State.Learning);

    // --- undo restores the previous state
    const ans2 = await review.answer(
      user.id,
      third.card.id,
      Rating.Easy,
      third.card.version,
      later,
    );
    if (!ans2.ok) throw new Error('answer failed');
    expect(ans2.card.state).toBe(State.Review);
    expect((await review.undo(user.id, ans2.logId)).ok).toBe(true);
    const restored = await review.getCard(user.id, third.card.id);
    expect(restored!.card.state).toBe(State.Learning);
    expect(restored!.card.version).toBeGreaterThan(third.card.version); // old buttons are now stale
    expect((await review.undo(user.id, ans2.logId)).ok).toBe(false);

    // --- daily new limit
    await decksSvc.changeNewPerDay(user.id, deck!.id, -14); // 15 → 1, already used 1 today
    const totals = await queue.totals(user, deck!.id, later);
    expect(totals.new).toBe(0);
    await decksSvc.changeNewPerDay(user.id, deck!.id, -100);
    expect((await decksSvc.get(user.id, deck!.id))!.newPerDay).toBe(0); // clamped

    // --- migrated progress is kept
    const exported = await importer.exportDeck(user.id, deck!.id);
    const um = exported!.notes.find((n) => n.externalId === 'de:umgehend')!;
    expect((um.srs as Record<string, unknown> | undefined)?.de_ru).toMatchObject({
      state: 'review',
      stability: 30,
      lapses: 1,
    });

    // --- re-import with changed content: progress untouched, new template added
    const changedSchnell = {
      ...schnell,
      fields: { ...schnell.fields, translation: 'быстрый, скорый' },
    };
    const changedGeraet = { ...geraet, fields: { ...geraet.fields, example: 'Das Gerät läuft.' } };
    const rep2 = await importer.apply(
      user.id,
      parseImport(sample([changedGeraet, changedSchnell, migrated], 'Deutsch B2 ✨')).data!,
    );
    expect(rep2).toMatchObject({
      deckExists: true,
      created: 0,
      updated: 2,
      unchanged: 1,
      cardsCreated: 0,
    });
    const afterReimport = await review.getCard(user.id, first.card.id);
    expect(afterReimport!.card.state).toBe(State.Learning);
    expect((await decksSvc.get(user.id, deck!.id))!.name).toBe('Deutsch B2 ✨');

    // export → import round trip into another account keeps everything
    const roundTrip = await importer.apply(other.id, exported!);
    expect(roundTrip).toMatchObject({ created: 3, cardsCreated: 7, withProgress: 2 });

    // --- stats
    const s = await stats.forUser(user, later);
    expect(s).toMatchObject({ reviewedToday: 1, activeDaysLast7: 1, total: 7 });
  });

  it('suspends leeches and lets them come back', async () => {
    const user = await users.upsert({ id: 333 });
    await importer.apply(user.id, parseImport(sample([schnell])).data!);
    const [deck] = await decksSvc.list(user.id);
    let t = new Date('2026-11-12T09:00:00Z');

    // graduate the card, then fail it repeatedly
    const next = await queue.next(user, deck!.id, t);
    if (next.kind !== 'card') throw new Error('expected a card');
    const id = next.card.id;
    let res = await review.answer(user.id, id, Rating.Easy, next.card.version, t);
    let leechAt = -1;
    for (let i = 0; i < 40 && res.ok && !res.leech; i++) {
      t = new Date(res.due.getTime() + 1000);
      const card = (await review.getCard(user.id, id))!.card;
      // Again on review cards = lapse; Good to get back to review
      const grade = card.state === Number(State.Review) ? Rating.Again : Rating.Good;
      res = await review.answer(user.id, id, grade, card.version, t);
      if (res.ok && res.leech) leechAt = res.card.lapses;
    }
    expect(leechAt).toBe(8);
    expect(await review.leeches(user.id)).toHaveLength(1);
    expect(await review.unleech(user.id, id)).toBe(true);
    expect(await review.leeches(user.id)).toHaveLength(0);
  });

  it('per-deck reminder settings drive the decision', async () => {
    const user = await users.upsert({ id: 444 });
    await importer.apply(user.id, parseImport(sample([schnell])).data!);
    const [deck] = await decksSvc.list(user.id);
    let updated = await decksSvc.updateNotify(user.id, deck!.id, {
      notifyEnabled: true,
      notifyHour: 8,
      notifyMinute: 0,
    });
    updated = await decksSvc.shiftNotifyTime(user.id, deck!.id, -15);
    expect(updated).toMatchObject({ notifyHour: 7, notifyMinute: 45 });
    const now = new Date('2026-11-12T07:00:00Z'); // 08:00 Berlin
    const decision = reminderDecision(updated!, user, now);
    expect(decision).toEqual({ send: true, dayKey: '2026-11-12' });
    await decksSvc.markNotified(deck!.id, '2026-11-12');
    const afterSend = await decksSvc.get(user.id, deck!.id);
    expect(reminderDecision(afterSend!, user, now).send).toBe(false);
    const snoozed = await decksSvc.snooze(
      user.id,
      deck!.id,
      new Date(now.getTime() + 3 * 3600_000),
    );
    expect(reminderDecision(snoozed!, user, now).send).toBe(false);
    expect(reminderDecision(snoozed!, user, new Date(now.getTime() + 3 * 3600_000 + 1)).send).toBe(
      true,
    );
  });

  it('progress total is stable: "Again", learning steps and reopening do not change it (bug 32→28)', async () => {
    const user = await users.upsert({ id: 555 });
    const words = Array.from({ length: 6 }, (_, i) => ({
      externalId: `de:w${i}`,
      type: 'vocab_de',
      fields: { lemma: `Wort${i}`, article: 'das', pos: 'noun', translation: `слово ${i}` },
    }));
    await importer.apply(user.id, parseImport(sample(words)).data!);
    let t = new Date('2026-11-12T09:00:00Z');

    const first = await queue.next(user, 0, t);
    if (first.kind !== 'card') throw new Error('expected a card');
    // 6 words; ru_de + article siblings are counted once per word
    expect(first.progress).toEqual({ done: 0, total: 6 });

    const totals: number[] = [];
    const grades: Grade[] = [
      Rating.Again,
      Rating.Good,
      Rating.Again,
      Rating.Good,
      Rating.Good,
      Rating.Easy,
    ];
    for (let i = 0; i < 40; i++) {
      const next = await queue.next(user, 0, t);
      if (next.kind !== 'card') break;
      totals.push(next.progress.total);
      const res = await review.answer(
        user.id,
        next.card.id,
        grades[i % grades.length]!,
        next.card.version,
        t,
      );
      if (!res.ok) throw new Error('answer failed');
      // stay within the same study day: wait for short learning steps only (learn-ahead = 20 min)
      const wait = res.due.getTime() - t.getTime();
      t = new Date(
        t.getTime() + (wait < 60 * 60 * 1000 ? Math.max(1000, wait - 19 * 60 * 1000) : 1000),
      );
    }
    expect(new Set(totals)).toEqual(new Set([6])); // never grows
    const end = await queue.next(user, 0, t);
    expect(end.progress).toEqual({ done: 6, total: 6 });
    // "reopen" = a fresh call later the same day: the same numbers
    const reopened = await queue.next(user, 0, new Date(t.getTime() + 60_000));
    expect(reopened.progress).toEqual({ done: 6, total: 6 });
    // buried article siblings are not counted as "to do"
    expect(reopened.counts.new).toBe(0);
  });

  it('reports when a learning card becomes available (due minus learn-ahead)', async () => {
    const user = await users.upsert({ id: 556 });
    await importer.apply(user.id, parseImport(sample([schnell])).data!);
    const t = new Date('2026-11-12T09:00:00Z');
    const n = await queue.next(user, 0, t);
    if (n.kind !== 'card') throw new Error('expected a card');
    const res = await review.answer(user.id, n.card.id, Rating.Good, n.card.version, t); // → learning, due +10m
    if (!res.ok) throw new Error('answer failed');
    // within the 20-minute learn-ahead window the card is shown right away
    const again = await queue.next(user, 0, t);
    expect(again.kind).toBe('card');
  });

  it('introduces the article card only after the word is learned, suspends orphaned cards', async () => {
    const user = await users.upsert({ id: 557 });
    await importer.apply(user.id, parseImport(sample([geraet])).data!);
    const [deck] = await decksSvc.list(user.id);
    let t = new Date('2026-11-12T09:00:00Z');

    // day 1: only RU→DE is new; the article card waits
    const first = await queue.next(user, deck!.id, t);
    if (first.kind !== 'card') throw new Error('expected a card');
    expect(first.card.template).toBe('ru_de');
    const res = await review.answer(user.id, first.card.id, Rating.Easy, first.card.version, t);
    if (!res.ok) throw new Error('answer failed');

    // next day: the word is in review → the article card becomes a new card
    t = new Date('2026-11-13T09:00:00Z');
    const next = await queue.next(user, deck!.id, t);
    if (next.kind !== 'card') throw new Error('expected a card');
    expect(next.card.template).toBe('article');

    // re-import without the article: the article card is suspended, not quizzed with "undefined"
    const noArticle = { ...geraet, fields: { ...geraet.fields, article: undefined, pos: 'other' } };
    await importer.apply(user.id, parseImport(sample([noArticle])).data!);
    const after = await queue.next(user, deck!.id, t);
    expect(after.kind === 'card' ? after.card.template : 'none').not.toBe('article');
  });

  it('parked words leave the queue with progress kept and come back when unparked', async () => {
    const user = await users.upsert({ id: 580 });
    await importer.apply(user.id, parseImport(sample([schnell])).data!);
    const [deck] = await decksSvc.list(user.id);
    const t = new Date('2026-11-12T09:00:00Z');
    const first = await queue.next(user, deck!.id, t);
    if (first.kind !== 'card') throw new Error('expected a card');
    const res = await review.answer(user.id, first.card.id, Rating.Good, first.card.version, t);
    if (!res.ok) throw new Error('answer failed');
    // edited in the Mini App: the text stays the user's, the parked flag still applies
    const edited = { ...schnell.fields, translation: 'быстро (моё)' };
    expect((await notesSvc.edit(user.id, first.card.id, edited)).ok).toBe(true);
    const before = await review.getCard(user.id, first.card.id);

    await importer.apply(user.id, parseImport(sample([{ ...schnell, parked: true }])).data!);
    const later = new Date('2026-12-30T09:00:00Z');
    expect((await queue.next(user, deck!.id, later)).kind).not.toBe('card');

    await importer.apply(user.id, parseImport(sample([schnell])).data!);
    const back = await review.getCard(user.id, first.card.id);
    expect(back!.card.suspended).toBe(false);
    expect(back!.card.reps).toBe(before!.card.reps);
    const [row] = await db.select().from(schema.notes).where(eq(schema.notes.id, back!.card.noteId));
    expect(row!.fields).toMatchObject({ translation: 'быстро (моё)' });
    expect(row!.fields.parked).toBeUndefined();
    expect((await queue.next(user, deck!.id, later)).kind).toBe('card');
  });

  it('claims a reminder atomically (two overlapping ticks send it once)', async () => {
    const user = await users.upsert({ id: 558 });
    await importer.apply(user.id, parseImport(sample([schnell])).data!);
    const [deck] = await decksSvc.list(user.id);
    const results = await Promise.all([
      decksSvc.claimReminder(deck!.id, '2026-11-12'),
      decksSvc.claimReminder(deck!.id, '2026-11-12'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await decksSvc.releaseReminder(deck!.id, '2026-11-12');
    expect(await decksSvc.claimReminder(deck!.id, '2026-11-12')).toBe(true);
  });

  it('new cards: your own words first (in the order added), the Noji backlog after them', async () => {
    const user = await users.upsert({ id: 559 });
    const noji = { ...schnell, externalId: 'de:alt', tags: ['noji'] };
    const mine1 = {
      ...schnell,
      externalId: 'de:mein1',
      fields: { ...schnell.fields, lemma: 'erst' },
    };
    const mine2 = {
      ...schnell,
      externalId: 'de:mein2',
      fields: { ...schnell.fields, lemma: 'zweit' },
    };
    await importer.apply(user.id, parseImport(sample([noji])).data!);
    await importer.apply(user.id, parseImport(sample([mine1])).data!);
    await importer.apply(user.id, parseImport(sample([mine2])).data!);
    const t = new Date('2026-11-12T09:00:00Z');
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      const n = await queue.next(user, 0, t);
      if (n.kind !== 'card') break;
      order.push((n.note.fields as { lemma: string }).lemma);
      await review.answer(user.id, n.card.id, Rating.Easy, n.card.version, t);
    }
    expect(order).toEqual(['erst', 'zweit', 'schnell']);
  });

  it('applies migrated progress to an existing card only while it was never studied', async () => {
    const user = await users.upsert({ id: 560 });
    const plain = { ...schnell, externalId: 'de:p1' };
    const studied = { ...schnell, externalId: 'de:p2', fields: { ...schnell.fields, lemma: 'p2' } };
    await importer.apply(user.id, parseImport(sample([plain, studied])).data!);
    // study p2 once in the bot
    const t = new Date('2026-11-12T09:00:00Z');
    let n = await queue.next(user, 0, t);
    while (n.kind === 'card' && (n.note.fields as { lemma: string }).lemma !== 'p2') {
      await review.answer(user.id, n.card.id, Rating.Good, n.card.version, t);
      n = await queue.next(user, 0, t);
    }
    if (n.kind === 'card') await review.answer(user.id, n.card.id, Rating.Good, n.card.version, t);
    // p1 and p2 are now studied in the bot; p3 is fresh
    const fresh = { ...schnell, externalId: 'de:p3', fields: { ...schnell.fields, lemma: 'p3' } };
    await importer.apply(user.id, parseImport(sample([plain, studied, fresh])).data!);
    const srs = {
      ru_de: {
        state: 'review',
        due: '2026-12-01T08:00:00Z',
        stability: 20,
        difficulty: 6,
        reps: 4,
        lapses: 0,
        scheduledDays: 20,
      },
    };
    const rep = await importer.apply(
      user.id,
      parseImport(
        sample([
          { ...plain, srs },
          { ...studied, srs },
          { ...fresh, srs },
        ]),
      ).data!,
    );
    expect(rep.withProgress).toBe(1); // only the never-studied p3
    const exported = await importer.exportDeck(user.id, (await decksSvc.list(user.id))[0]!.id);
    const p3 = exported!.notes.find((x) => x.externalId === 'de:p3')!;
    expect((p3.srs as Record<string, { stability: number }> | undefined)?.ru_de?.stability).toBe(
      20,
    );
  });

  it('"➕ more new cards" raises today\'s limit only for today', async () => {
    const user = await users.upsert({ id: 561 });
    const words = Array.from({ length: 5 }, (_, i) => ({
      externalId: `de:m${i}`,
      type: 'vocab_de',
      fields: { lemma: `mehr${i}`, pos: 'adj', translation: `ещё ${i}` },
    }));
    await importer.apply(user.id, parseImport(sample(words)).data!);
    const [deck] = await decksSvc.list(user.id);
    await decksSvc.changeNewPerDay(user.id, deck!.id, -13); // 15 → 2 per day
    const t = new Date('2026-11-13T09:00:00Z');
    for (let i = 0; i < 2; i++) {
      const n = await queue.next(user, 0, t);
      if (n.kind !== 'card') throw new Error('expected a card');
      await review.answer(user.id, n.card.id, Rating.Easy, n.card.version, t);
    }
    const done = await queue.next(user, 0, t);
    expect(done).toMatchObject({ kind: 'none', moreNew: 3 });
    expect(await queue.addMoreNew(user, 0, t, 10)).toBe(3); // only 3 words left
    const more = await queue.next(user, 0, t);
    expect(more.kind).toBe('card');
    expect(more.progress.total).toBe(5);
    // next study day: back to the normal limit of 2
    const tomorrow = await queue.next(user, 0, new Date('2026-11-14T09:00:00Z'));
    expect(tomorrow.counts.new).toBe(2);
  });

  it('✏️ edit follows the article; undo after the edit keeps the orphaned card suspended', async () => {
    const user = await users.upsert({ id: 562 });
    await importer.apply(user.id, parseImport(sample([geraet])).data!);
    const [deck] = await decksSvc.list(user.id);
    const first = await queue.next(user, deck!.id, new Date('2026-11-12T09:00:00Z'));
    if (first.kind !== 'card') throw new Error('expected a card');
    await review.answer(
      user.id,
      first.card.id,
      Rating.Easy,
      first.card.version,
      new Date('2026-11-12T09:00:00Z'),
    );

    const t = new Date('2026-11-13T09:00:00Z');
    const art = await queue.next(user, deck!.id, t);
    if (art.kind !== 'card' || art.card.template !== 'article') throw new Error('expected article');
    const wrong = await review.answer(user.id, art.card.id, Rating.Again, art.card.version, t);
    if (!wrong.ok) throw new Error('answer failed');

    // remove the article → the der/die/das card is suspended, progress of ru_de untouched
    const noArticle = { ...geraet.fields, article: null, pos: 'other' };
    expect(await notesSvc.edit(user.id, art.card.id, noArticle)).toMatchObject({ ok: true });
    expect((await review.getCard(user.id, art.card.id))!.card.suspended).toBe(true);
    expect((await review.getCard(user.id, first.card.id))!.card.state).toBe(State.Review);

    // undo of the earlier answer must not bring the orphaned article card back
    expect((await review.undo(user.id, wrong.logId)).ok).toBe(true);
    expect((await review.getCard(user.id, art.card.id))!.card.suspended).toBe(true);
    const after = await queue.next(user, deck!.id, t);
    expect(after.kind === 'card' ? after.card.template : 'none').not.toBe('article');

    // article added back → the same card (with its progress) is active again
    expect((await notesSvc.edit(user.id, first.card.id, geraet.fields)).ok).toBe(true);
    expect((await review.getCard(user.id, art.card.id))!.card.suspended).toBe(false);
    expect((await review.getCard(user.id, art.card.id))!.card.reps).toBe(0); // undo restored the pre-answer state
  });

  it("🗑 a deleted word frees today's slot and stays out of leeches", async () => {
    const user = await users.upsert({ id: 563 });
    await importer.apply(
      user.id,
      parseImport(
        sample([schnell, { ...schnell, externalId: 'de:s2' }, { ...schnell, externalId: 'de:s3' }]),
      ).data!,
    );
    const [deck] = await decksSvc.list(user.id);
    await decksSvc.changeNewPerDay(user.id, deck!.id, -13); // 2 per day
    const t = new Date('2026-11-13T09:00:00Z');
    const n = await queue.next(user, 0, t);
    if (n.kind !== 'card') throw new Error('expected a card');
    await review.answer(user.id, n.card.id, Rating.Easy, n.card.version, t);
    expect((await queue.next(user, 0, t)).counts.new).toBe(1);
    expect(await notesSvc.remove(user.id, n.card.id)).toBe(true);
    const after = await queue.next(user, 0, t);
    expect(after.counts.new).toBe(2);
    expect(after.progress).toEqual({ done: 0, total: 2 });
    expect(await notesSvc.edit(user.id, n.card.id, schnell.fields)).toMatchObject({ ok: false });

    // a leech whose word was deleted cannot be brought back
    const other = await queue.next(user, 0, t);
    if (other.kind !== 'card') throw new Error('expected a card');
    await db
      .update(schema.cards)
      .set({ isLeech: true, suspended: true })
      .where(eq(schema.cards.id, other.card.id));
    expect(await review.leeches(user.id)).toHaveLength(1);
    await notesSvc.remove(user.id, other.card.id);
    expect(await review.leeches(user.id)).toHaveLength(0);
    expect(await review.unleech(user.id, other.card.id)).toBe(false);
    expect((await stats.forUser(user, t)).total).toBe(1); // 3 words − 2 deleted
  });
});
