// app.js —— 二手书语音撮合网站后端
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const { initDb, all, get, run, transaction, exportDb, getDbMode, hashPassword } = require('./db');

// Express 4 不会自动捕获 async 处理器里抛出的异常，统一包一层交给错误中间件。
function asyncHandler(handler) {
  return function (req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const SECRET_PATH = path.join(DATA_DIR, 'jwt-secret.txt');
const COOKIE_NAME = 'book_admin';
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

// Render 建议用环境变量保存 JWT_SECRET；本地未设置时自动生成，不使用固定密钥。
let JWT_SECRET = process.env.JWT_SECRET || '';
if (JWT_SECRET && JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET 至少需要 32 个字符');
}
if (!JWT_SECRET) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(SECRET_PATH)) {
    JWT_SECRET = fs.readFileSync(SECRET_PATH, 'utf8').trim();
  } else {
    JWT_SECRET = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(SECRET_PATH, JWT_SECRET, { mode: 0o600 });
  }
}

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/api/health', function (req, res) {
  res.json({ ok: true, db: getDbMode() });
});

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[《》<>【】\[\]()（）·.,，。]/g, '');
}

function cleanText(value, maxLength) {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: COOKIE_MAX_AGE
  };
}

function signAdminCookie(res) {
  const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '7d' });
  res.cookie(COOKIE_NAME, token, cookieOptions());
}

function auth(req, res, next) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: '未登录' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.role !== 'admin') throw new Error('角色不正确');
    req.admin = payload;
    next();
  } catch (error) {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }
}

// 总分 105：书名40 + 版本15 + 价格20 + 交易方式15 + 同校10 + 信用5。
function matchScore(buy, sell) {
  let score = 0;
  const buyTitle = normalize(buy.title);
  const sellTitle = normalize(sell.title);

  if (buyTitle && sellTitle && buyTitle === sellTitle) score += 40;
  else if (buyTitle && sellTitle && (buyTitle.includes(sellTitle) || sellTitle.includes(buyTitle))) score += 30;

  if (buy.edition && sell.edition && normalize(buy.edition) === normalize(sell.edition)) score += 15;
  else if (!buy.edition || !sell.edition) score += 7;

  const hasBuyPrice = buy.price !== null && buy.price !== '' && Number.isFinite(Number(buy.price));
  const hasSellPrice = sell.price !== null && sell.price !== '' && Number.isFinite(Number(sell.price));
  if (hasBuyPrice && hasSellPrice) {
    const buyPrice = Number(buy.price);
    const sellPrice = Number(sell.price);
    if (sellPrice <= buyPrice) {
      const difference = buyPrice - sellPrice;
      if (difference <= 5) score += 20;
      else if (difference <= 15) score += 15;
      else score += 10;
    } else if (sellPrice - buyPrice <= 5) {
      score += 8;
    }
  }

  if (buy.trade_method && sell.trade_method && buy.trade_method === sell.trade_method) score += 15;
  if (buy.school && sell.school && normalize(buy.school) === normalize(sell.school)) score += 10;
  if (Number(sell.credit || 0) >= 3) score += 5;
  return score;
}

// 后台状态：第一次打开 adminSet=false，由访客自己设置管理员密码。
app.get('/api/status', asyncHandler(async function (req, res) {
  const userCount = await get('SELECT COUNT(*) AS count FROM users');
  const adminSet = Number(userCount.count) > 0;
  let loggedIn = false;
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (adminSet && token) {
    try {
      loggedIn = jwt.verify(token, JWT_SECRET).role === 'admin';
    } catch (error) {}
  }
  res.json({ adminSet: adminSet, loggedIn: loggedIn });
}));

app.post('/api/setup', asyncHandler(async function (req, res) {
  const userCount = await get('SELECT COUNT(*) AS count FROM users');
  if (Number(userCount.count) > 0) {
    return res.status(403).json({ error: '管理员已存在，请直接登录' });
  }
  const password = String((req.body || {}).password || '');
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: '密码需为 8 到 128 个字符' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  await run('INSERT INTO users (password_hash, salt) VALUES (?, ?)', [hashPassword(password, salt), salt]);
  signAdminCookie(res);
  res.json({ ok: true });
}));

app.post('/api/login', asyncHandler(async function (req, res) {
  const user = await get('SELECT * FROM users ORDER BY id LIMIT 1');
  if (!user) return res.status(400).json({ error: '尚未设置密码，请先设置' });

  const password = String((req.body || {}).password || '');
  const actual = Buffer.from(hashPassword(password, user.salt), 'hex');
  const expected = Buffer.from(user.password_hash, 'hex');
  const valid = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  if (!valid) return res.status(401).json({ error: '密码错误' });

  signAdminCookie(res);
  res.json({ ok: true });
}));

app.post('/api/logout', function (req, res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

// 前台提交求购或卖书。所有设备都写入同一个数据库（云端 Postgres，未配置时用本地 SQLite）。
app.post('/api/books', asyncHandler(async function (req, res) {
  const body = req.body || {};
  const type = body.type;
  const title = cleanText(body.title, 120);
  const contact = cleanText(body.contact, 100);
  const tradeMethod = cleanText(body.trade_method, 20);
  const allowedTradeMethods = ['', '当面交易', '校内自提', '邮寄快递'];

  if (type !== 'buy' && type !== 'sell') return res.status(400).json({ error: '请选择求购或卖书' });
  if (!title) return res.status(400).json({ error: '请填写书名' });
  if (!contact) return res.status(400).json({ error: '请填写联系方式' });
  if (!allowedTradeMethods.includes(tradeMethod)) return res.status(400).json({ error: '交易方式不正确' });

  let price = null;
  if (String(body.price == null ? '' : body.price).trim() !== '') {
    price = Number(body.price);
    if (!Number.isFinite(price) || price < 0 || price > 100000) {
      return res.status(400).json({ error: '价格需在 0 到 100000 元之间' });
    }
  }

  let token;
  do {
    token = crypto.randomBytes(16).toString('hex');
  } while (await get('SELECT id FROM books WHERE token = ?', [token]));

  await run(`
    INSERT INTO books (type, title, author, edition, price, trade_method, school, contact, note, token)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    type,
    title,
    cleanText(body.author, 120),
    cleanText(body.edition, 60),
    price,
    tradeMethod,
    cleanText(body.school, 80),
    contact,
    cleanText(body.note, 500),
    token
  ]);
  res.status(201).json({ ok: true, token: token });
}));

// 只凭本条记录的随机查询码查自己的通知，不提供公开匹配池接口。
app.post('/api/my-notices', asyncHandler(async function (req, res) {
  const token = cleanText((req.body || {}).token, 64).toLowerCase();
  if (!/^[a-f0-9]{8,64}$/.test(token)) {
    return res.status(400).json({ error: '查询码格式不正确' });
  }

  const myBooks = await all(
    'SELECT id, type, title, status, created_at FROM books WHERE token = ? ORDER BY id DESC',
    [token]
  );
  if (!myBooks.length) return res.status(404).json({ error: '查询码不存在，请核对后重试' });

  const notices = await all(`
    SELECT message, created_at FROM notices
    WHERE recipient_token = ?
       OR (recipient_token IS NULL AND (buy_token = ? OR sell_token = ?))
    ORDER BY id DESC LIMIT 50
  `, [token, token, token]);
  res.json({ notices: notices, myBooks: myBooks });
}));

// 以下接口全部需要 JWT + HttpOnly cookie。
app.get('/api/admin/books', auth, asyncHandler(async function (req, res) {
  res.json(await all('SELECT * FROM books ORDER BY id DESC'));
}));

app.get('/api/admin/matches', auth, asyncHandler(async function (req, res) {
  const buys = await all("SELECT * FROM books WHERE type = 'buy' AND status = 'pending' ORDER BY id DESC");
  const sells = await all("SELECT * FROM books WHERE type = 'sell' AND status = 'pending' ORDER BY id DESC");
  const result = [];

  buys.forEach(function (buy) {
    const candidates = [];
    sells.forEach(function (sell) {
      const score = matchScore(buy, sell);
      if (score >= 60) candidates.push({ sell: sell, score: score });
    });
    candidates.sort(function (a, b) { return b.score - a.score || a.sell.id - b.sell.id; });
    const top = candidates.slice(0, 10);
    if (top.length) result.push({ buy: buy, candidates: top });
  });
  res.json(result);
}));

app.post('/api/admin/match', auth, asyncHandler(async function (req, res) {
  const buyId = Number((req.body || {}).buyId);
  const sellId = Number((req.body || {}).sellId);
  if (!Number.isInteger(buyId) || !Number.isInteger(sellId)) {
    return res.status(400).json({ error: '记录编号不正确' });
  }

  const buy = await get("SELECT * FROM books WHERE id = ? AND type = 'buy'", [buyId]);
  const sell = await get("SELECT * FROM books WHERE id = ? AND type = 'sell'", [sellId]);
  if (!buy || !sell) return res.status(404).json({ error: '求购或卖书记录不存在' });
  if (buy.status !== 'pending' || sell.status !== 'pending') {
    return res.status(409).json({ error: '其中一条记录已撮合，请刷新列表' });
  }

  const score = matchScore(buy, sell);
  if (score < 60) return res.status(400).json({ error: '匹配度低于 60 分，不能撮合' });

  const buyerMessage = '【撮合成功】你求购的《' + buy.title + '》已匹配卖家（' + score + ' 分）。' +
    '卖家联系方式：' + sell.contact + '；售价：' + (sell.price == null ? '未填写' : sell.price + ' 元') +
    '；交易方式：' + (sell.trade_method || '未填写') + '。请自行核验书籍并注意交易安全。';
  const sellerMessage = '【撮合成功】你出售的《' + sell.title + '》已匹配买家（' + score + ' 分）。' +
    '买家联系方式：' + buy.contact + '；期望价：' + (buy.price == null ? '未填写' : buy.price + ' 元') +
    '；交易方式：' + (buy.trade_method || '未填写') + '。请自行核验对方并注意交易安全。';

  await transaction([
    {
      sql: 'INSERT INTO notices (buy_id, sell_id, buy_token, sell_token, recipient_token, message) VALUES (?, ?, ?, ?, ?, ?)',
      params: [buy.id, sell.id, buy.token, sell.token, buy.token, buyerMessage]
    },
    {
      sql: 'INSERT INTO notices (buy_id, sell_id, buy_token, sell_token, recipient_token, message) VALUES (?, ?, ?, ?, ?, ?)',
      params: [buy.id, sell.id, buy.token, sell.token, sell.token, sellerMessage]
    },
    {
      sql: "UPDATE books SET status = 'matched' WHERE id IN (?, ?)",
      params: [buy.id, sell.id]
    },
    {
      sql: 'UPDATE books SET credit = credit + 1 WHERE id = ?',
      params: [sell.id]
    }
  ]);
  res.json({ ok: true, score: score });
}));

app.get('/api/admin/notices', auth, asyncHandler(async function (req, res) {
  res.json(await all('SELECT id, buy_id, sell_id, message, created_at FROM notices ORDER BY id DESC'));
}));

// 后台内置二维码：无需把网址交给第三方二维码网站。
app.get('/api/admin/qr', auth, async function (req, res, next) {
  try {
    const target = req.query.target === 'admin' ? '/admin' : '/';
    const baseUrl = (process.env.PUBLIC_URL || req.protocol + '://' + req.get('host')).replace(/\/$/, '');
    const url = baseUrl + target;
    const png = await QRCode.toBuffer(url, { width: 360, margin: 2, errorCorrectionLevel: 'M' });
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="book-site-' + (target === '/' ? 'front' : 'admin') + '.png"');
    }
    res.type('png').send(png);
  } catch (error) {
    next(error);
  }
});

// 演示期间可手动下载备份；文件含联系方式，请妥善保管。
// Postgres 模式导出 JSON（books-backup.json），本地 SQLite 模式导出 .db 文件。
app.get('/api/admin/backup', auth, asyncHandler(async function (req, res) {
  const backup = await exportDb();
  res.setHeader('Content-Type', backup.contentType);
  res.setHeader('Content-Disposition', 'attachment; filename="' + backup.filename + '"');
  res.send(backup.data);
}));

app.use(function (error, req, res, next) {
  console.error(error);
  if (res.headersSent) return next(error);
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON 格式不正确' });
  res.status(500).json({ error: '服务器处理失败，请稍后重试' });
});

async function start() {
  await initDb();
  app.listen(PORT, '0.0.0.0', function () {
    console.log('二手书撮合网站已启动：http://localhost:' + PORT);
    console.log('前台：http://localhost:' + PORT + '/');
    console.log('后台：http://localhost:' + PORT + '/admin');
  });
}

start().catch(function (error) {
  console.error('启动失败：', error);
  process.exit(1);
});
