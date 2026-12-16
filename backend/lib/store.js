'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const MAX_MEMORY_RECORDS = 5000;

let memory = [];

function dataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  return DATA_DIR;
}

function fileFor(dateStr) {
  return path.join(dataDir(), `requests-${dateStr}.jsonl`);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function append(events) {
  const file = fileFor(today());
  const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.appendFileSync(file, lines);
  for (const e of events) {
    memory.push(e);
    if (memory.length > MAX_MEMORY_RECORDS) memory.shift();
  }
  return events.length;
}

function loadFromDisk(dateStr) {
  const file = fileFor(dateStr);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function ensureLoaded(dateStr) {
  if (dateStr === today() && memory.length > 0) return memory;
  const disk = loadFromDisk(dateStr);
  if (dateStr === today()) memory = disk.slice(-MAX_MEMORY_RECORDS);
  return disk;
}

function list({ date, origin, method, status, search, limit }) {
  let records = ensureLoaded(date || today());
  if (origin) records = records.filter((r) => (r.url || '').startsWith(origin));
  if (method) records = records.filter((r) => (r.method || '').toUpperCase() === method.toUpperCase());
  if (status) {
    const s = Number(status);
    if (!Number.isNaN(s)) records = records.filter((r) => r.status === s);
  }
  if (search) {
    const needle = search.toLowerCase();
    records = records.filter((r) => {
      const url = (r.url || '').toLowerCase();
      const reqBody = r.requestBody ? JSON.stringify(r.requestBody).toLowerCase() : '';
      const resBody = r.responseBody ? JSON.stringify(r.responseBody).toLowerCase() : '';
      return url.includes(needle) || reqBody.includes(needle) || resBody.includes(needle);
    });
  }
  const lim = Math.max(1, Math.min(Number(limit) || 200, 2000));
  return records.slice(-lim);
}

function dates() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.startsWith('requests-') && f.endsWith('.jsonl'))
    .map((f) => f.slice('requests-'.length, -'.jsonl'.length))
    .sort();
}

module.exports = { append, list, dates, ensureLoaded, today };
