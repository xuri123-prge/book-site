// db.js —— 数据层
// 配置了 DATABASE_URL 时使用云端 Postgres（Neon，Render 重启/休眠不丢数据）；
// 未配置时退回本地 SQLite（sql.js 纯 JavaScript，Windows 无需编译），方便本机开发预览。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'books.db');
const DATABASE_URL = process.env.DATABASE_URL || '';

let mode = 'sqlite';
let sdb = null;   // sql.js 数据库
let pool = null;  // pg 连接池

// Neon 等托管 Postgres 的连接串可能带 channel_binding=require；
// node-postgres 部分版本不认这个参数，去掉后照常走 TLS + SCRAM 登录。
function sanitizeDatabaseUrl(raw) {
  try {
    const parsed = new URL(raw);
    parsed.searchParams.delete('channel_binding');
    return parsed.toString();
  } catch (error) {
    return raw;
  }
}

// ---------------------------------------------------------------- Postgres 建表
const PG_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS books (
    id SERIAL PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('buy', 'sell')),
    title TEXT NOT NULL,
    author TEXT,
    edition TEXT,
    price DOUBLE PRECISION,
    trade_method TEXT,
    school TEXT,
    contact TEXT NOT NULL,
    note TEXT,
    credit INTEGER DEFAULT 0,
    token TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'matched')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS notices (
    id SERIAL PRIMARY KEY,
    buy_id INTEGER NOT NULL,
    sell_id INTEGER NOT NULL,
    buy_token TEXT,
    sell_token TEXT,
    recipient_token TEXT,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS idx_books_token ON books(token);
  CREATE INDEX IF NOT EXISTS idx_notices_recipient ON notices(recipient_token);
`;

// ---------------------------------------------------------------- SQLite 建表（本机开发用）
const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('buy', 'sell')),
    title TEXT NOT NULL,
    author TEXT,
    edition TEXT,
    price REAL,
    trade_method TEXT,
    school TEXT,
    contact TEXT NOT NULL,
    note TEXT,
    credit INTEGER DEFAULT 0,
    token TEXT NOT NULL,
    status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'matched')),
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    buy_id INTEGER NOT NULL,
    sell_id INTEGER NOT NULL,
    buy_token TEXT,
    sell_token TEXT,
    recipient_token TEXT,
    message TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE INDEX IF NOT EXISTS idx_books_token ON books(token);
  CREATE INDEX IF NOT EXISTS idx_notices_recipient ON notices(recipient_token);
`;

async function initDb() {
  if (DATABASE_URL) {
    mode = 'postgres';
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: sanitizeDatabaseUrl(DATABASE_URL),
      ssl: /sslmode=disable/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 15000
    });
    pool.on('error', function (err) {
      console.error('Postgres 连接池空闲连接出错：', err.message);
    });
    // 逐条执行建表语句（部分驱动/代理不支持一次发送多条语句）。
    const statements = PG_SCHEMA.split(';').map(function (s) { return s.trim(); }).filter(Boolean);
    for (const statement of statements) {
      await pool.query(statement);
    }
    return;
  }

  mode = 'sqlite';
  const initSqlJs = require('sql.js');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const SQL = await initSqlJs();
  const fileBuffer = fs.existsSync(DB_PATH) ? fs.readFileSync(DB_PATH) : null;
  sdb = fileBuffer ? new SQL.Database(fileBuffer) : new SQL.Database();
  sdb.run(SQLITE_SCHEMA);

  // 兼容旧版数据库：旧 notices 表没有 recipient_token 时自动补上。
  const noticeColumns = sqliteAll('PRAGMA table_info(notices)');
  if (!noticeColumns.some(function (column) { return column.name === 'recipient_token'; })) {
    sdb.run('ALTER TABLE notices ADD COLUMN recipient_token TEXT');
  }
  saveDb();
}

// ---------------------------------------------------------------- 方言适配
// 业务 SQL 统一用 ? 占位符；Postgres 需要按顺序换成 $1、$2…
function toPgSql(sql) {
  let index = 0;
  return String(sql).replace(/\?/g, function () {
    index += 1;
    return '$' + index;
  });
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

// Postgres 的 TIMESTAMPTZ 读出来是 Date 对象；统一转成和原来 SQLite 一样的
// “YYYY-MM-DD HH:mm:ss”（北京时间）字符串，前端显示格式不变。
function formatBeijingTime(date) {
  const t = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return t.getUTCFullYear() + '-' + pad2(t.getUTCMonth() + 1) + '-' + pad2(t.getUTCDate()) + ' ' +
    pad2(t.getUTCHours()) + ':' + pad2(t.getUTCMinutes()) + ':' + pad2(t.getUTCSeconds());
}

function normalizeRow(row) {
  const result = {};
  Object.keys(row).forEach(function (key) {
    const value = row[key];
    result[key] = value instanceof Date ? formatBeijingTime(value) : value;
  });
  return result;
}

// ---------------------------------------------------------------- SQLite 底层
function sqliteAll(sql, params) {
  const stmt = sdb.prepare(sql);
  try {
    stmt.bind(params || []);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

// 先写临时文件再替换，降低写到一半时数据库损坏的概率。
function saveDb() {
  if (!sdb) return;
  const tempPath = DB_PATH + '.tmp';
  fs.writeFileSync(tempPath, Buffer.from(sdb.export()));
  fs.renameSync(tempPath, DB_PATH);
}

// ---------------------------------------------------------------- 对外统一接口（全部 async）
async function all(sql, params) {
  if (mode === 'postgres') {
    const result = await pool.query(toPgSql(sql), params || []);
    return result.rows.map(normalizeRow);
  }
  return sqliteAll(sql, params);
}

async function get(sql, params) {
  const rows = await all(sql, params);
  return rows[0];
}

async function run(sql, params) {
  if (mode === 'postgres') {
    const result = await pool.query(toPgSql(sql), params || []);
    return { changes: result.rowCount };
  }
  sdb.run(sql, params || []);
  saveDb();
  return { changes: sdb.getRowsModified() };
}

// 一次提交多条写操作：任何一条失败都会回滚，不会出现“只通知了一方”。
async function transaction(statements) {
  if (mode === 'postgres') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const statement of statements) {
        await client.query(toPgSql(statement.sql), statement.params || []);
      }
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {}
      throw error;
    } finally {
      client.release();
    }
    return;
  }

  sdb.run('BEGIN IMMEDIATE');
  try {
    statements.forEach(function (statement) {
      sdb.run(statement.sql, statement.params || []);
    });
    sdb.run('COMMIT');
    saveDb();
  } catch (error) {
    try { sdb.run('ROLLBACK'); } catch (rollbackError) {}
    throw error;
  }
}

// 后台“备份数据”：Postgres 模式导出 JSON 文本，SQLite 模式导出 .db 文件。
async function exportDb() {
  if (mode === 'postgres') {
    const books = await all('SELECT * FROM books ORDER BY id');
    const notices = await all('SELECT * FROM notices ORDER BY id');
    const payload = JSON.stringify({
      exported_at: formatBeijingTime(new Date()),
      source: 'postgres',
      books: books,
      notices: notices
    }, null, 2);
    return {
      data: Buffer.from(payload, 'utf8'),
      contentType: 'application/json; charset=utf-8',
      filename: 'books-backup.json'
    };
  }
  return {
    data: Buffer.from(sdb.export()),
    contentType: 'application/octet-stream',
    filename: 'books-backup.db'
  };
}

function getDbMode() {
  return mode;
}

// 使用 Node 内置 scrypt 加盐哈希密码，不明文保存。
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

module.exports = { initDb, all, get, run, transaction, exportDb, getDbMode, hashPassword };
