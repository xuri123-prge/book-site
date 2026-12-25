// db.js —— SQLite 数据库（sql.js 纯 JavaScript，Windows 无需编译）
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 本地默认存到 data；以后使用 Render 持久磁盘时可把 DATA_DIR 设为 /var/data
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'books.db');
let db = null;

async function initDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const SQL = await initSqlJs();
  const fileBuffer = fs.existsSync(DB_PATH) ? fs.readFileSync(DB_PATH) : null;
  db = fileBuffer ? new SQL.Database(fileBuffer) : new SQL.Database();

  db.run(`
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
  `);

  // 兼容旧版数据库：旧 notices 表没有 recipient_token 时自动补上。
  const noticeColumns = all('PRAGMA table_info(notices)');
  if (!noticeColumns.some(function (column) { return column.name === 'recipient_token'; })) {
    db.run('ALTER TABLE notices ADD COLUMN recipient_token TEXT');
  }

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_books_token ON books(token);
    CREATE INDEX IF NOT EXISTS idx_notices_recipient ON notices(recipient_token);
  `);
  saveDb();
}

// 先写临时文件再替换，降低写到一半时数据库损坏的概率。
function saveDb() {
  if (!db) return;
  const tempPath = DB_PATH + '.tmp';
  fs.writeFileSync(tempPath, Buffer.from(db.export()));
  fs.renameSync(tempPath, DB_PATH);
}

function all(sql, params) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params || []);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

function get(sql, params) {
  return all(sql, params)[0];
}

function run(sql, params) {
  db.run(sql, params || []);
  saveDb();
  return { changes: db.getRowsModified() };
}

// 一次提交多条写操作：任何一条失败都会回滚，不会出现“只通知了一方”。
function transaction(statements) {
  db.run('BEGIN IMMEDIATE');
  try {
    statements.forEach(function (statement) {
      db.run(statement.sql, statement.params || []);
    });
    db.run('COMMIT');
    saveDb();
  } catch (error) {
    try { db.run('ROLLBACK'); } catch (rollbackError) {}
    throw error;
  }
}

function exportDb() {
  return Buffer.from(db.export());
}

// 使用 Node 内置 scrypt 加盐哈希密码，不明文保存。
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

module.exports = { initDb, all, get, run, transaction, exportDb, hashPassword };
