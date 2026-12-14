import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const id = randomUUID;
export const minute = 60_000;
export const grams = (weight) => weight === null ? null : weight / 1_000_000;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function assert(condition, status, message) {
  if (!condition) throw new ApiError(status, message);
}

export function text(value, field, pattern = /^[A-Za-z0-9_-]{1,80}$/) {
  assert(typeof value === 'string' && pattern.test(value), 400, 'Invalid ' + field);
  return value;
}

export function choice(value, field, values) {
  assert(values.includes(value), 400, 'Invalid ' + field);
  return value;
}

export function money(value) {
  assert(Number.isSafeInteger(value) && value > 0, 400, 'amountPaise must be a positive integer');
  return value;
}

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  const get = (query, ...params) => db.prepare(query).get(...params);
  const all = (query, ...params) => db.prepare(query).all(...params);
  const run = (query, ...params) => db.prepare(query).run(...params);

  function atomic(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  atomic(() => {
    db.exec(sql);
    run("INSERT OR IGNORE INTO purities VALUES ('22k', 'gold', '22K'), ('demo-silver', 'silver', 'Digi Silver (demo)')");
    run("INSERT OR IGNORE INTO rates VALUES ('demo-22k-rate', '22k', 719000, ?), ('demo-silver-rate', 'demo-silver', 10000, ?)", Date.now(), Date.now());
    run("INSERT OR IGNORE INTO schemes VALUES ('swarna-vriddhi', '22k', 'Swarna Vriddhi 11-Month', 'monthly', 100000, 11), ('demo-silver-monthly', 'demo-silver', 'Digi Silver Monthly (demo)', 'monthly', 10000, NULL)");
    run("INSERT OR IGNORE INTO shops VALUES ('kumaresh', 'Kumaresh Jewellery')");
    run("INSERT OR IGNORE INTO inventory VALUES ('heritage-ring', 'kumaresh', '22k', 'Heritage ring', 3000000)");
  });

  return { get, all, run, atomic, close: () => db.close() };
}
