const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const rateLimit = require('express-rate-limit').rateLimit;
const helmet = require('helmet');
const QRCode = require('qrcode');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const dbPath = process.env.DB_PATH || path.join(__dirname, 'einsatztakt.db');
const production = process.env.NODE_ENV === 'production';
const sessionSecret = process.env.SESSION_SECRET || (!production && crypto.randomBytes(32).toString('hex'));
const scrypt = promisify(crypto.scrypt);
const allowedWebOrigins = new Set(['https://einsatztakt.de', 'https://www.einsatztakt.de']);
process.umask(0o077);
const db = new sqlite3.Database(dbPath);

class SQLiteSessionStore extends session.Store {
  get(sid, callback) {
    get('SELECT sess, expires_at FROM sessions WHERE sid = ?', [sid])
      .then(row => {
        if (!row || row.expires_at <= Date.now()) {
          if (row) run('DELETE FROM sessions WHERE sid = ?', [sid]).catch(error => console.error('Sitzung konnte nicht gelöscht werden:', error.message));
          return callback(null, null);
        }
        callback(null, JSON.parse(row.sess));
      })
      .catch(callback);
  }

  set(sid, sess, callback = () => {}) {
    const expiresAt = sess.cookie?.expires
      ? new Date(sess.cookie.expires).getTime()
      : Date.now() + (sess.cookie?.maxAge || 8 * 60 * 60 * 1000);
    run(
      `INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires_at = excluded.expires_at`,
      [sid, JSON.stringify(sess), expiresAt]
    ).then(() => callback()).catch(callback);
  }

  destroy(sid, callback = () => {}) {
    run('DELETE FROM sessions WHERE sid = ?', [sid])
      .then(() => callback())
      .catch(callback);
  }

  touch(sid, sess, callback = () => {}) {
    const expiresAt = sess.cookie?.expires
      ? new Date(sess.cookie.expires).getTime()
      : Date.now() + (sess.cookie?.maxAge || 8 * 60 * 60 * 1000);
    run('UPDATE sessions SET expires_at = ? WHERE sid = ?', [expiresAt, sid])
      .then(() => callback())
      .catch(callback);
  }
}

if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET must be set to at least 32 characters in production.');
}

if (production) app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'"],
      styleSrcAttr: ["'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'", 'https://einsatztakt.onrender.com', 'https://app.einsatztakt.de', 'https://formspree.io'],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'", 'https://formspree.io']
    }
  },
  referrerPolicy: { policy: 'no-referrer' }
}));

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();

  const origin = req.get('origin');
  const expectedOrigin = `${req.protocol}://${req.get('host')}`;
  if (origin && origin !== expectedOrigin && !allowedWebOrigins.has(origin)) {
    return res.status(403).json({ error: 'Anfragequelle nicht erlaubt.' });
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
    return res.sendStatus(204);
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) {
    return res.status(415).json({ error: 'JSON-Anfragen sind erforderlich.' });
  }
  next();
});

app.use(express.json({ limit: '16kb' }));
app.use(session({
  name: 'einsatztakt.sid',
  secret: sessionSecret,
  store: new SQLiteSessionStore(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' : 'strict',
    maxAge: 8 * 60 * 60 * 1000
  }
}));

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Zu viele Anmeldeversuche. Bitte später erneut versuchen.' }
});
const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Zu viele Registrierungen. Bitte später erneut versuchen.' }
});

app.use('/vendor', express.static(path.join(__dirname, 'node_modules/lucide/dist/umd'), {
  immutable: true,
  maxAge: '1y'
}));
app.use('/vendor/html5-qrcode', express.static(path.join(__dirname, 'node_modules/html5-qrcode'), {
  immutable: true,
  maxAge: '1y',
  index: false,
  setHeaders(res) {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  }
}));
app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
  }
}));

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
  });
}

function exec(sql) {
  return new Promise((resolve, reject) => {
    db.exec(sql, err => err ? reject(err) : resolve());
  });
}

function isPasswordHash(value) {
  return typeof value === 'string' && value.startsWith('scrypt$');
}

async function hashSecret(value) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(value, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString('hex')}$${derived.toString('hex')}`;
}

const dummyCredentialHash = hashSecret(crypto.randomBytes(32).toString('hex'));

async function verifySecret(value, stored) {
  if (typeof value !== 'string' || typeof stored !== 'string') return { valid: false, needsUpgrade: false };
  if (!isPasswordHash(stored)) {
    const supplied = Buffer.from(value);
    const legacy = Buffer.from(stored);
    const valid = supplied.length === legacy.length && crypto.timingSafeEqual(supplied, legacy);
    return { valid, needsUpgrade: valid };
  }

  const [algorithm, n, r, p, saltHex, hashHex] = stored.split('$');
  if (algorithm !== 'scrypt' || n !== '32768' || r !== '8' || p !== '1' ||
      !/^[a-f0-9]{32}$/.test(saltHex) || !/^[a-f0-9]{128}$/.test(hashHex)) {
    return { valid: false, needsUpgrade: false };
  }
  const expected = Buffer.from(hashHex, 'hex');
  const derived = await scrypt(value, Buffer.from(saltHex, 'hex'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024
  });
  return { valid: expected.length === derived.length && crypto.timingSafeEqual(expected, derived), needsUpgrade: false };
}

async function migrateLegacyHashes() {
  const companyColumns = await all('PRAGMA table_info(companies)');
  if (companyColumns.some(column => column.name === 'chef_pass')) {
    await run('ALTER TABLE companies RENAME COLUMN chef_pass TO chef_pass_hash');
  }
  const workerColumns = await all('PRAGMA table_info(workers)');
  if (workerColumns.some(column => column.name === 'pin')) {
    await run('ALTER TABLE workers RENAME COLUMN pin TO pin_hash');
  }

  const companies = await all('SELECT code, chef_pass_hash FROM companies');
  for (const company of companies) {
    if (!isPasswordHash(company.chef_pass_hash)) {
      await run('UPDATE companies SET chef_pass_hash = ? WHERE code = ?', [
        await hashSecret(company.chef_pass_hash), company.code
      ]);
    }
  }
  const workers = await all('SELECT id, pin_hash FROM workers');
  for (const worker of workers) {
    if (!isPasswordHash(worker.pin_hash)) {
      await run('UPDATE workers SET pin_hash = ? WHERE id = ?', [
        await hashSecret(worker.pin_hash), worker.id
      ]);
    }
  }
}

async function initializeDatabase() {
  await exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  await exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  await migrateLegacyHashes();
  const logColumns = await all('PRAGMA table_info(logs)');
  if (!logColumns.some(column => column.name === 'worker_id')) {
    await run('ALTER TABLE logs ADD COLUMN worker_id INTEGER REFERENCES workers(id)');
  }
  await run(
    `UPDATE logs
     SET worker_id = (
       SELECT MIN(w.id)
       FROM workers w
       WHERE w.company_code = logs.company_code AND w.name = logs.worker_name
       GROUP BY w.company_code, w.name
       HAVING COUNT(*) = 1
     )
     WHERE worker_id IS NULL
       AND (SELECT COUNT(*) FROM workers w
            WHERE w.company_code = logs.company_code AND w.name = logs.worker_name) = 1`
  );
  const workerColumns = await all('PRAGMA table_info(workers)');
  if (!workerColumns.some(column => column.name === 'department')) {
    await run("ALTER TABLE workers ADD COLUMN department TEXT NOT NULL DEFAULT ''");
  }
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_companies_chef_email_lower ON companies(LOWER(chef_email))');
  await run('CREATE INDEX IF NOT EXISTS idx_workers_company ON workers(company_code)');
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_company_email_lower ON workers(company_code, LOWER(email))');
  await run('CREATE INDEX IF NOT EXISTS idx_logs_company ON logs(company_code, id DESC)');
  await run('CREATE INDEX IF NOT EXISTS idx_logs_company_date ON logs(company_code, log_date, worker_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_tickets_company ON tickets(company_code, id DESC)');
  await run('CREATE INDEX IF NOT EXISTS idx_shifts_company_date ON shifts(company_code, shift_date, worker_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_absences_company_dates ON absences(company_code, start_date, end_date, worker_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_sessions_expiration ON sessions(expires_at)');
  await run('CREATE INDEX IF NOT EXISTS idx_vehicles_company_active ON vehicles(company_code, active, plate)');
  await run('CREATE INDEX IF NOT EXISTS idx_vehicle_trips_company_date ON vehicle_trips(company_code, start_date DESC, id DESC)');
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicle_trips_open_vehicle ON vehicle_trips(vehicle_id) WHERE end_at IS NULL');
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicle_trips_open_worker ON vehicle_trips(worker_id) WHERE end_at IS NULL');
  await run('DELETE FROM sessions WHERE expires_at <= ?', [Date.now()]);
  fs.chmodSync(dbPath, 0o600);
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Bitte zuerst anmelden.' });
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Bitte zuerst anmelden.' });
    if (req.session.user.role !== role) return res.status(403).json({ error: 'Keine Berechtigung für diese Aktion.' });
    next();
  };
}

function validText(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function localDateToday(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function localTimeNow(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

function isFutureShift(date, startTime, now = new Date()) {
  const today = localDateToday(now);
  return date > today || (date === today && startTime > localTimeNow(now));
}

function validDateRange(startDate, endDate, maxDays = 366) {
  if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) return false;
  const days = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000 + 1;
  return days <= maxDays;
}

function validTime(value) {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function minutesBetween(startTime, endTime, breakMins) {
  const [startHour, startMinute] = startTime.split(':').map(Number);
  const [endHour, endMinute] = endTime.split(':').map(Number);
  return endHour * 60 + endMinute - (startHour * 60 + startMinute) - breakMins;
}

function shiftDateByDays(date, days) {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function dateRangeForQuery(from, to, maxDays = 366) {
  const today = localDateToday();
  const start = from || `${today.slice(0, 7)}-01`;
  const end = to || today;
  return validDateRange(start, end, maxDays) ? { start, end } : null;
}

function getShiftDurationMinutes(shift) {
  return minutesBetween(shift.startTime, shift.endTime, shift.breakMins);
}

function dateRangeIncludes(startDate, endDate, date) {
  return startDate <= date && endDate >= date;
}

function randomCompanyCode() {
  return `ET-${crypto.randomBytes(16).toString('hex').toUpperCase()}`;
}

function regenerateSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => {
      if (err) return reject(err);
      req.session.user = user;
      req.session.save(saveErr => saveErr ? reject(saveErr) : resolve());
    });
  });
}

function destroySession(req) {
  return new Promise((resolve, reject) => {
    req.session.destroy(err => err ? reject(err) : resolve());
  });
}

app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok', service: 'EinsatzTakt Backend' });
});

app.get('/api/session', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!req.session.user) return res.status(401).json({ error: 'Nicht angemeldet.' });
  res.json(req.session.user);
});

app.post('/api/register', registrationLimiter, async (req, res, next) => {
  try {
    const { name, branch, street, city, phone, chefName, email, pass } = req.body;
    if (![name, chefName, email].every(value => validText(value, 255)) ||
        typeof pass !== 'string' || pass.length < 12 || pass.length > 200 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Bitte gültige Pflichtfelder ausfüllen und ein Passwort mit mindestens 12 Zeichen wählen.' });
    }
    const passwordHash = await hashSecret(pass);
    let company;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const code = randomCompanyCode();
      try {
        await run(
          `INSERT INTO companies (code, name, branch, street, city, phone, chef_name, chef_email, chef_pass_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [code, name.trim(), String(branch || '').slice(0, 100), String(street || '').slice(0, 255),
            String(city || '').slice(0, 100), String(phone || '').slice(0, 50), chefName.trim(),
            email.trim().toLowerCase(), passwordHash]
        );
        const project = await run(
          'INSERT INTO projects (company_code, name, budget) VALUES (?, ?, ?)',
          [code, 'Hauptprojekt / Allgemein', 10000]
        );
        company = { code, name: name.trim(), projectId: project.lastID };
        break;
      } catch (error) {
        if (error.message.includes('UNIQUE constraint failed') &&
            (await get('SELECT 1 FROM companies WHERE LOWER(chef_email) = LOWER(?)', [email.trim()]))) {
          return res.status(409).json({ error: 'Diese E-Mail-Adresse ist bereits registriert.' });
        }
        if (attempt === 2) throw error;
      }
    }
    await regenerateSession(req, {
      companyCode: company.code,
      role: 'chef',
      userName: chefName.trim()
    });
    const qrCode = await QRCode.toDataURL(company.code, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 256,
      color: { dark: '#0f172a', light: '#ffffff' }
    });
    res.status(201).json({ success: true, code: company.code, qrCode, name: company.name });
  } catch (error) {
    next(error);
  }
});

app.post('/api/login/chef', loginLimiter, async (req, res, next) => {
  try {
    const { email, pass } = req.body;
    if (!validText(email, 255) || typeof pass !== 'string' || pass.length > 200) {
      return res.status(400).json({ error: 'E-Mail oder Passwort ist ungültig.' });
    }
    const company = await get('SELECT code, chef_name, chef_pass_hash FROM companies WHERE LOWER(chef_email) = LOWER(?)', [email.trim()]);
    const credentialHash = company ? company.chef_pass_hash : await dummyCredentialHash;
    const result = await verifySecret(pass, credentialHash);
    if (!company || !result.valid) return res.status(401).json({ error: 'E-Mail oder Passwort ist falsch.' });
    if (result.needsUpgrade) {
      await run('UPDATE companies SET chef_pass_hash = ? WHERE code = ?', [await hashSecret(pass), company.code]);
    }
    await regenerateSession(req, { companyCode: company.code, role: 'chef', userName: company.chef_name });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/login/worker', loginLimiter, async (req, res, next) => {
  try {
    const { code, email, pin } = req.body;
    if (!validText(code, 64) || !validText(email, 255) || typeof pin !== 'string' || pin.length > 32) {
      return res.status(400).json({ error: 'Firmen-Code, E-Mail oder PIN ist ungültig.' });
    }
    const worker = await get(
      `SELECT id, company_code, name, pin_hash FROM workers
       WHERE UPPER(company_code) = UPPER(?) AND LOWER(email) = LOWER(?)`,
      [code.trim(), email.trim()]
    );
    const credentialHash = worker ? worker.pin_hash : await dummyCredentialHash;
    const result = await verifySecret(pin, credentialHash);
    if (!worker || !result.valid) return res.status(401).json({ error: 'Firmen-Code, E-Mail oder PIN ist falsch.' });
    if (result.needsUpgrade) {
      await run('UPDATE workers SET pin_hash = ? WHERE id = ?', [await hashSecret(pin), worker.id]);
    }
    await regenerateSession(req, {
      companyCode: worker.company_code,
      role: 'mitarbeiter',
      userId: worker.id,
      userName: worker.name
    });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/logout', requireAuth, async (req, res, next) => {
  try {
    await destroySession(req);
    res.clearCookie('einsatztakt.sid', {
      httpOnly: true,
      secure: production,
      sameSite: production ? 'none' : 'strict'
    });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/company/:code', requireAuth, async (req, res, next) => {
  try {
    const user = req.session.user;
    const code = req.params.code.toUpperCase();
    if (code !== user.companyCode) return res.status(403).json({ error: 'Kein Zugriff auf diese Firma.' });
    const company = await get(
      'SELECT code, name, branch, street, city FROM companies WHERE code = ?',
      [user.companyCode]
    );
    if (!company) return res.status(404).json({ error: 'Firma nicht gefunden.' });
    const isChef = user.role === 'chef';
    const workers = isChef
      ? await all('SELECT id, name, email, department FROM workers WHERE company_code = ? ORDER BY name', [user.companyCode])
      : [];
    const projects = await all(
      isChef
        ? 'SELECT id, name, budget FROM projects WHERE company_code = ? ORDER BY id'
        : 'SELECT id, name FROM projects WHERE company_code = ? ORDER BY id',
      [user.companyCode]
    );
    const logs = isChef
      ? await all(
        `SELECT id, worker_name AS worker, project_name AS project, hours, pause_mins AS pauseMins,
                log_date AS date, lat, lng
         FROM logs WHERE company_code = ? ORDER BY id DESC LIMIT 1000`,
        [user.companyCode]
      )
      : await all(
        `SELECT id, worker_name AS worker, project_name AS project, hours, pause_mins AS pauseMins,
                log_date AS date, lat, lng
         FROM logs WHERE company_code = ? AND worker_id = ?
         ORDER BY id DESC LIMIT 1000`,
        [user.companyCode, user.userId]
      );
    const tickets = isChef
      ? await all(
        `SELECT id, worker_name AS worker, subject, message, ticket_date AS date, status
         FROM tickets WHERE company_code = ? ORDER BY id DESC LIMIT 500`,
        [user.companyCode]
      )
      : [];
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...company, workers, projects, logs, tickets });
  } catch (error) {
    next(error);
  }
});

app.post('/api/company/worker', requireRole('chef'), async (req, res, next) => {
  try {
    const { name, email, pin, department = '' } = req.body;
    if (!validText(name, 255) || !validText(email, 255) ||
        typeof department !== 'string' || department.length > 100 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof pin !== 'string' || !/^\d{8,12}$/.test(pin)) {
      return res.status(400).json({ error: 'Name und E-Mail sind erforderlich. Die PIN muss 8 bis 12 Ziffern enthalten.' });
    }
    const pinHash = await hashSecret(pin);
    const result = await run(
      'INSERT INTO workers (company_code, name, email, pin_hash, department) VALUES (?, ?, ?, ?, ?)',
      [req.session.user.companyCode, name.trim(), email.trim().toLowerCase(), pinHash, department.trim()]
    );
    res.status(201).json({
      success: true,
      worker: {
        id: result.lastID,
        name: name.trim(),
        email: email.trim().toLowerCase(),
        department: department.trim()
      }
    });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: 'Diese Mitarbeiter-E-Mail ist bereits registriert.' });
    }
    next(error);
  }
});

app.get('/api/schedule', requireAuth, async (req, res, next) => {
  try {
    const today = localDateToday();
    const mondayOffset = (new Date(`${today}T00:00:00.000Z`).getUTCDay() + 6) % 7;
    const defaults = {
      start: shiftDateByDays(today, -mondayOffset),
      end: shiftDateByDays(today, 6 - mondayOffset)
    };
    const range = dateRangeForQuery(req.query.from || defaults.start, req.query.to || defaults.end, 35);
    if (!range) return res.status(400).json({ error: 'Der gewählte Dienstplan-Zeitraum ist ungültig (maximal 35 Tage).' });

    const user = req.session.user;
    const params = [user.companyCode, range.start, range.end];
    const workerClause = user.role === 'mitarbeiter' ? ' AND s.worker_id = ?' : '';
    if (user.role === 'mitarbeiter') params.push(user.userId);
    const shifts = await all(
      `SELECT s.id, s.worker_id AS workerId, w.name AS workerName, w.department,
              s.shift_date AS date, s.start_time AS startTime, s.end_time AS endTime,
              s.break_mins AS breakMins, s.title, s.location
       FROM shifts s
       JOIN workers w ON w.id = s.worker_id AND w.company_code = s.company_code
       WHERE s.company_code = ? AND s.shift_date BETWEEN ? AND ?${workerClause}
       ORDER BY s.shift_date, s.start_time, w.name
       LIMIT 2000`,
      params
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...range, shifts });
  } catch (error) {
    next(error);
  }
});

app.post('/api/schedule', requireRole('chef'), async (req, res, next) => {
  try {
    const { workerId, date, startTime, endTime, breakMins = 0, title = '', location = '' } = req.body;
    const now = new Date();
    const today = localDateToday(now);
    if (!Number.isInteger(workerId) || !validDate(date) || date < today ||
        date > shiftDateByDays(today, 365) || !validTime(startTime) || !validTime(endTime) ||
        !Number.isInteger(breakMins) || breakMins < 0 ||
        !['title', 'location'].every(field => typeof req.body[field] === 'undefined' || typeof req.body[field] === 'string') ||
        title.length > 120 || location.length > 160) {
      return res.status(400).json({ error: 'Bitte gültige Dienstplan-Daten eintragen.' });
    }
    if (!isFutureShift(date, startTime, now)) {
      return res.status(400).json({ error: 'Vergangene oder bereits begonnene Dienste können nicht geplant werden.' });
    }
    const duration = minutesBetween(startTime, endTime, 0);
    if (duration <= 0 || duration > 24 * 60 || breakMins >= duration) {
      return res.status(400).json({ error: 'Endzeit muss nach der Startzeit liegen; die Pause muss kürzer als die Schicht sein.' });
    }
    const worker = await get(
      'SELECT id FROM workers WHERE id = ? AND company_code = ?',
      [workerId, req.session.user.companyCode]
    );
    if (!worker) return res.status(404).json({ error: 'Mitarbeiter nicht gefunden.' });
    const overlap = await get(
      `SELECT 1 FROM shifts
       WHERE company_code = ? AND worker_id = ? AND shift_date = ?
         AND start_time < ? AND end_time > ?`,
      [req.session.user.companyCode, workerId, date, endTime, startTime]
    );
    if (overlap) return res.status(409).json({ error: 'Dieser Mitarbeiter hat zu dieser Zeit bereits einen Einsatz.' });
    const result = await run(
      `INSERT INTO shifts
        (company_code, worker_id, shift_date, start_time, end_time, break_mins, title, location, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.session.user.companyCode, workerId, date, startTime, endTime, breakMins,
        title.trim(), location.trim(), req.session.user.userName]
    );
    res.status(201).json({ success: true, id: result.lastID });
  } catch (error) {
    next(error);
  }
});

app.put('/api/schedule/:id', requireRole('chef'), async (req, res, next) => {
  try {
    const shiftId = Number(req.params.id);
    const { workerId, date, startTime, endTime, breakMins = 0, title = '', location = '' } = req.body;
    const now = new Date();
    const today = localDateToday(now);
    if (!Number.isInteger(shiftId) || shiftId < 1 || !Number.isInteger(workerId) ||
        !validDate(date) || date < today || date > shiftDateByDays(today, 365) ||
        !validTime(startTime) || !validTime(endTime) || !Number.isInteger(breakMins) ||
        breakMins < 0 || typeof title !== 'string' || typeof location !== 'string' ||
        title.length > 120 || location.length > 160) {
      return res.status(400).json({ error: 'Bitte gültige Dienstplan-Daten eintragen.' });
    }
    const duration = minutesBetween(startTime, endTime, 0);
    if (duration <= 0 || duration > 24 * 60 || breakMins >= duration) {
      return res.status(400).json({ error: 'Endzeit muss nach der Startzeit liegen; die Pause muss kürzer als die Schicht sein.' });
    }
    const worker = await get(
      'SELECT id FROM workers WHERE id = ? AND company_code = ?',
      [workerId, req.session.user.companyCode]
    );
    if (!worker) return res.status(404).json({ error: 'Mitarbeiter nicht gefunden.' });
    const existingShift = await get(
      'SELECT shift_date AS date, start_time AS startTime FROM shifts WHERE id = ? AND company_code = ?',
      [shiftId, req.session.user.companyCode]
    );
    if (!existingShift) return res.status(404).json({ error: 'Dienstplan-Eintrag nicht gefunden.' });
    if (!isFutureShift(existingShift.date, existingShift.startTime, now)) {
      return res.status(409).json({ error: 'Vergangene oder bereits begonnene Dienste können nicht geändert werden.' });
    }
    if (!isFutureShift(date, startTime, now)) {
      return res.status(400).json({ error: 'Ein Dienst kann nicht auf einen vergangenen Zeitpunkt verschoben werden.' });
    }
    const conflict = await get(
      `SELECT 1 FROM shifts
       WHERE company_code = ? AND worker_id = ? AND shift_date = ? AND id != ?
         AND start_time < ? AND end_time > ?`,
      [req.session.user.companyCode, workerId, date, shiftId, endTime, startTime]
    );
    if (conflict) return res.status(409).json({ error: 'Dieser Mitarbeiter hat zu dieser Zeit bereits einen Einsatz.' });
    const result = await run(
      `UPDATE shifts
       SET worker_id = ?, shift_date = ?, start_time = ?, end_time = ?, break_mins = ?,
           title = ?, location = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_code = ?
         AND (shift_date > ? OR (shift_date = ? AND start_time > ?))`,
      [workerId, date, startTime, endTime, breakMins, title.trim(), location.trim(),
        shiftId, req.session.user.companyCode, today, today, localTimeNow(now)]
    );
    if (!result.changes) return res.status(409).json({ error: 'Der Dienstplan-Eintrag wurde zwischenzeitlich geändert.' });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/schedule/:id', requireRole('chef'), async (req, res, next) => {
  try {
    const shiftId = Number(req.params.id);
    if (!Number.isInteger(shiftId) || shiftId < 1) return res.status(400).json({ error: 'Ungültiger Dienstplan-Eintrag.' });
    const shift = await get(
      'SELECT shift_date AS date, start_time AS startTime FROM shifts WHERE id = ? AND company_code = ?',
      [shiftId, req.session.user.companyCode]
    );
    if (!shift) return res.status(404).json({ error: 'Dienstplan-Eintrag nicht gefunden.' });
    const now = new Date();
    const today = localDateToday(now);
    if (!isFutureShift(shift.date, shift.startTime, now)) {
      return res.status(409).json({ error: 'Vergangene oder bereits begonnene Dienste können nicht gelöscht werden.' });
    }
    const result = await run(
      `DELETE FROM shifts
       WHERE id = ? AND company_code = ?
         AND (shift_date > ? OR (shift_date = ? AND start_time > ?))`,
      [shiftId, req.session.user.companyCode, today, today, localTimeNow(now)]
    );
    if (!result.changes) return res.status(409).json({ error: 'Der Dienstplaneintrag wurde zwischenzeitlich geändert.' });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/absences', requireAuth, async (req, res, next) => {
  try {
    const user = req.session.user;
    const params = [user.companyCode];
    let workerClause = '';
    if (user.role === 'mitarbeiter') {
      workerClause = ' AND a.worker_id = ?';
      params.push(user.userId);
    }
    const absences = await all(
      `SELECT a.id, a.worker_id AS workerId, w.name AS workerName,
              a.absence_type AS type, a.start_date AS startDate, a.end_date AS endDate,
              a.status, a.created_by_role AS createdByRole, a.created_by_name AS createdByName,
              a.decision_by_name AS decisionByName, a.decision_at AS decisionAt, a.created_at AS createdAt
       FROM absences a
       JOIN workers w ON w.id = a.worker_id AND w.company_code = a.company_code
       WHERE a.company_code = ?${workerClause}
       ORDER BY CASE a.status WHEN 'pending' THEN 0 ELSE 1 END, a.start_date DESC, a.id DESC
       LIMIT 500`,
      params
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ absences });
  } catch (error) {
    next(error);
  }
});

app.post('/api/absences', requireRole('mitarbeiter'), async (req, res, next) => {
  try {
    const { type, startDate, endDate } = req.body;
    const today = localDateToday();
    if (!['vacation', 'day_off'].includes(type) ||
        !validDateRange(startDate, endDate, 90) ||
        startDate <= today || endDate > shiftDateByDays(today, 365)) {
      return res.status(400).json({ error: 'Bitte eine gültige zukünftige Urlaubs- oder Freistellungszeit von maximal 90 Tagen auswählen.' });
    }
    const overlap = await get(
      `SELECT 1 FROM absences
       WHERE company_code = ? AND worker_id = ?
         AND status IN ('pending', 'approved', 'reported')
         AND start_date <= ? AND end_date >= ?`,
      [req.session.user.companyCode, req.session.user.userId, endDate, startDate]
    );
    if (overlap) return res.status(409).json({ error: 'Für diesen Zeitraum besteht bereits eine offene oder genehmigte Abwesenheit.' });
    const result = await run(
      `INSERT INTO absences
        (company_code, worker_id, absence_type, start_date, end_date, status, created_by_role, created_by_name)
       VALUES (?, ?, ?, ?, ?, 'pending', 'mitarbeiter', ?)`,
      [req.session.user.companyCode, req.session.user.userId, type, startDate, endDate, req.session.user.userName]
    );
    res.status(201).json({ success: true, id: result.lastID });
  } catch (error) {
    next(error);
  }
});

app.post('/api/absences/sickness', requireRole('chef'), async (req, res, next) => {
  try {
    const { workerId, startDate, endDate } = req.body;
    const today = localDateToday();
    if (!Number.isInteger(workerId) || !validDateRange(startDate, endDate, 90) ||
        startDate > today || startDate < shiftDateByDays(today, -30)) {
      return res.status(400).json({ error: 'Bitte Mitarbeiter sowie einen gültigen Krankmeldezeitraum der letzten 30 Tage auswählen.' });
    }
    const worker = await get(
      'SELECT id FROM workers WHERE id = ? AND company_code = ?',
      [workerId, req.session.user.companyCode]
    );
    if (!worker) return res.status(404).json({ error: 'Mitarbeiter nicht gefunden.' });
    const overlap = await get(
      `SELECT 1 FROM absences
       WHERE company_code = ? AND worker_id = ?
         AND status IN ('pending', 'approved', 'reported')
         AND start_date <= ? AND end_date >= ?`,
      [req.session.user.companyCode, workerId, endDate, startDate]
    );
    if (overlap) return res.status(409).json({ error: 'Für diesen Zeitraum besteht bereits eine offene oder genehmigte Abwesenheit.' });
    const result = await run(
      `INSERT INTO absences
        (company_code, worker_id, absence_type, start_date, end_date, status, created_by_role, created_by_name)
       VALUES (?, ?, 'sick', ?, ?, 'reported', 'chef', ?)`,
      [req.session.user.companyCode, workerId, startDate, endDate, req.session.user.userName]
    );
    res.status(201).json({ success: true, id: result.lastID });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/absences/:id/decision', requireRole('chef'), async (req, res, next) => {
  try {
    const absenceId = Number(req.params.id);
    const { status } = req.body;
    if (!Number.isInteger(absenceId) || absenceId < 1 || !['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Ungültige Entscheidung.' });
    }
    const result = await run(
      `UPDATE absences
       SET status = ?, decision_by_name = ?, decision_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_code = ? AND status = 'pending'
         AND absence_type IN ('vacation', 'day_off')`,
      [status, req.session.user.userName, absenceId, req.session.user.companyCode]
    );
    if (!result.changes) return res.status(404).json({ error: 'Offener Antrag nicht gefunden.' });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/hour-balance', requireAuth, async (req, res, next) => {
  try {
    const range = dateRangeForQuery(req.query.from, req.query.to, 366);
    if (!range) return res.status(400).json({ error: 'Ungültiger Stundenkonto-Zeitraum (maximal 366 Tage).' });
    const user = req.session.user;
    const workers = user.role === 'chef'
      ? await all('SELECT id, name, department FROM workers WHERE company_code = ? ORDER BY name LIMIT 500', [user.companyCode])
      : await all('SELECT id, name, department FROM workers WHERE company_code = ? AND id = ?', [user.companyCode, user.userId]);
    if (!workers.length) return res.json({ ...range, workers: [], entries: [] });
    const today = localDateToday();
    const endDate = range.end > today ? today : range.end;
    if (range.start > endDate) return res.json({ ...range, workers: workers.map(worker => ({ ...worker, scheduledMinutes: 0, workedMinutes: 0, balanceMinutes: 0 })), entries: [] });

    const shifts = await all(
      `SELECT worker_id AS workerId, shift_date AS date, start_time AS startTime,
              end_time AS endTime, break_mins AS breakMins
       FROM shifts WHERE company_code = ? AND shift_date BETWEEN ? AND ?`,
      [user.companyCode, range.start, endDate]
    );
    const logs = await all(
      `SELECT l.worker_id AS workerId,
              l.log_date AS date, SUM(l.hours * 60) AS workedMinutes
       FROM logs l
       WHERE l.company_code = ? AND l.log_date BETWEEN ? AND ?
       GROUP BY workerId, l.log_date`,
      [user.companyCode, range.start, endDate]
    );
    const unassignedLogCount = user.role === 'chef'
      ? (await get(
        `SELECT COUNT(*) AS count FROM logs
         WHERE company_code = ? AND log_date BETWEEN ? AND ? AND worker_id IS NULL`,
        [user.companyCode, range.start, endDate]
      )).count
      : 0;
    const absences = await all(
      `SELECT worker_id AS workerId, absence_type AS type, start_date AS startDate,
              end_date AS endDate, status
       FROM absences
       WHERE company_code = ? AND start_date <= ? AND end_date >= ?
         AND status IN ('approved', 'reported')`,
      [user.companyCode, endDate, range.start]
    );

    const shiftMap = new Map();
    for (const shift of shifts) {
      const key = `${shift.workerId}:${shift.date}`;
      shiftMap.set(key, (shiftMap.get(key) || 0) + getShiftDurationMinutes(shift));
    }
    const logMap = new Map();
    for (const log of logs) {
      if (log.workerId === null) continue;
      const key = `${log.workerId}:${log.date}`;
      logMap.set(key, (logMap.get(key) || 0) + Math.round(log.workedMinutes));
    }
    const entries = [];
    for (const worker of workers) {
      let totalScheduled = 0;
      let totalWorked = 0;
      let totalCredited = 0;
      let balance = 0;
      for (let date = range.start; date <= endDate; date = shiftDateByDays(date, 1)) {
        const key = `${worker.id}:${date}`;
        const scheduledMinutes = shiftMap.get(key) || 0;
        const workedMinutes = logMap.get(key) || 0;
        const coveredByAbsence = absences.some(absence =>
          absence.workerId === worker.id && dateRangeIncludes(absence.startDate, absence.endDate, date)
        );
        if (!scheduledMinutes && !workedMinutes) continue;
        const creditedMinutes = coveredByAbsence
          ? Math.max(scheduledMinutes, workedMinutes)
          : workedMinutes;
        const balanceMinutes = creditedMinutes - scheduledMinutes;
        totalScheduled += scheduledMinutes;
        totalWorked += workedMinutes;
        totalCredited += creditedMinutes;
        balance += balanceMinutes;
        entries.push({
          workerId: worker.id,
          workerName: worker.name,
          department: worker.department,
          date,
          scheduledMinutes,
          workedMinutes,
          creditedMinutes,
          balanceMinutes,
          absenceCredited: coveredByAbsence
        });
      }
      worker.scheduledMinutes = totalScheduled;
      worker.workedMinutes = totalWorked;
      worker.creditedMinutes = totalCredited;
      worker.balanceMinutes = balance;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...range, workers, entries, unassignedLogCount });
  } catch (error) {
    next(error);
  }
});

app.get('/api/vehicles', requireAuth, async (req, res, next) => {
  try {
    const user = req.session.user;
    const openTrip = user.role === 'mitarbeiter'
      ? await get(
        `SELECT t.vehicle_id AS vehicleId, v.plate, t.start_odometer AS startOdometer,
                t.start_at AS startAt
         FROM vehicle_trips t
         JOIN vehicles v ON v.id = t.vehicle_id AND v.company_code = t.company_code
         WHERE t.company_code = ? AND t.worker_id = ? AND t.end_at IS NULL`,
        [user.companyCode, user.userId]
      )
      : null;
    const vehicles = user.role === 'chef'
      ? await all(
        `SELECT v.id, v.plate, v.make, v.model, v.qr_token AS qrToken,
                v.assignment_type AS assignmentType,
                v.assigned_worker_id AS assignedWorkerId, w.name AS assignedWorkerName, v.active,
                (SELECT COALESCE(t.end_odometer, t.start_odometer)
                 FROM vehicle_trips t
                 WHERE t.vehicle_id = v.id
                 ORDER BY t.id DESC LIMIT 1) AS lastOdometer
         FROM vehicles v
         LEFT JOIN workers w ON w.id = v.assigned_worker_id AND w.company_code = v.company_code
         WHERE v.company_code = ?
         ORDER BY v.active DESC, v.plate
         LIMIT 500`,
        [user.companyCode]
      )
      : await all(
        `SELECT v.id, v.plate, v.make, v.model, v.assignment_type AS assignmentType,
                v.assigned_worker_id AS assignedWorkerId, w.name AS assignedWorkerName, v.active,
                (SELECT COALESCE(t.end_odometer, t.start_odometer)
                 FROM vehicle_trips t
                 WHERE t.vehicle_id = v.id
                 ORDER BY t.id DESC LIMIT 1) AS lastOdometer
         FROM vehicles v
         LEFT JOIN workers w ON w.id = v.assigned_worker_id AND w.company_code = v.company_code
         WHERE v.company_code = ? AND v.active = 1
           AND (v.assignment_type = 'shared' OR v.assigned_worker_id = ?)
         ORDER BY v.assignment_type, v.plate
         LIMIT 500`,
        [user.companyCode, user.userId]
      );

    if (user.role === 'chef') {
      await Promise.all(vehicles.map(async vehicle => {
        if (vehicle.assignmentType !== 'shared') return;
        vehicle.qrCode = await QRCode.toDataURL(`ET-VEHICLE:${vehicle.qrToken}`, {
          errorCorrectionLevel: 'M',
          margin: 2,
          width: 256
        });
      }));
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({ vehicles, openTrip: openTrip || null });
  } catch (error) {
    next(error);
  }
});

app.post('/api/vehicles', requireRole('chef'), async (req, res, next) => {
  try {
    const { plate, make = '', model = '', assignmentType, assignedWorkerId = null } = req.body;
    const normalizedPlate = typeof plate === 'string' ? plate.trim().toUpperCase() : '';
    const workerId = assignedWorkerId === null || assignedWorkerId === '' ? null : Number(assignedWorkerId);
    if (!/^[A-Z0-9 -]{2,20}$/.test(normalizedPlate) ||
        typeof make !== 'string' || make.trim().length > 80 ||
        typeof model !== 'string' || model.trim().length > 80 ||
        !['shared', 'assigned'].includes(assignmentType) ||
        (assignmentType === 'shared' && workerId !== null) ||
        (assignmentType === 'assigned' && (!Number.isInteger(workerId) || workerId < 1))) {
      return res.status(400).json({ error: 'Bitte Kennzeichen und eine gültige Fahrzeugzuordnung angeben.' });
    }
    if (assignmentType === 'assigned') {
      const worker = await get(
        'SELECT id FROM workers WHERE id = ? AND company_code = ?',
        [workerId, req.session.user.companyCode]
      );
      if (!worker) return res.status(400).json({ error: 'Der ausgewählte Mitarbeiter gehört nicht zu dieser Firma.' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const result = await run(
      `INSERT INTO vehicles (company_code, plate, make, model, assignment_type, assigned_worker_id, qr_token)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.session.user.companyCode, normalizedPlate, make.trim(), model.trim(), assignmentType, workerId, token]
    );
    const qrCode = assignmentType === 'shared'
      ? await QRCode.toDataURL(`ET-VEHICLE:${token}`, { errorCorrectionLevel: 'M', margin: 2, width: 256 })
      : null;
    res.status(201).json({ success: true, id: result.lastID, qrCode });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: 'Dieses Kennzeichen ist in der Firma bereits registriert.' });
    }
    next(error);
  }
});

app.put('/api/vehicles/:id', requireRole('chef'), async (req, res, next) => {
  try {
    const vehicleId = Number(req.params.id);
    const { plate, make = '', model = '', assignmentType, assignedWorkerId = null, active } = req.body;
    const normalizedPlate = typeof plate === 'string' ? plate.trim().toUpperCase() : '';
    const workerId = assignedWorkerId === null || assignedWorkerId === '' ? null : Number(assignedWorkerId);
    if (!Number.isInteger(vehicleId) || vehicleId < 1 ||
        !/^[A-Z0-9 -]{2,20}$/.test(normalizedPlate) ||
        typeof make !== 'string' || make.trim().length > 80 ||
        typeof model !== 'string' || model.trim().length > 80 ||
        !['shared', 'assigned'].includes(assignmentType) ||
        (assignmentType === 'shared' && workerId !== null) ||
        (assignmentType === 'assigned' && (!Number.isInteger(workerId) || workerId < 1)) ||
        typeof active !== 'boolean') {
      return res.status(400).json({ error: 'Die Fahrzeugangaben sind ungültig.' });
    }
    const existing = await get(
      'SELECT id FROM vehicles WHERE id = ? AND company_code = ?',
      [vehicleId, req.session.user.companyCode]
    );
    if (!existing) return res.status(404).json({ error: 'Fahrzeug nicht gefunden.' });
    if (assignmentType === 'assigned') {
      const worker = await get(
        'SELECT id FROM workers WHERE id = ? AND company_code = ?',
        [workerId, req.session.user.companyCode]
      );
      if (!worker) return res.status(400).json({ error: 'Der ausgewählte Mitarbeiter gehört nicht zu dieser Firma.' });
    }
    const openTrip = await get(
      'SELECT id FROM vehicle_trips WHERE vehicle_id = ? AND company_code = ? AND end_at IS NULL',
      [vehicleId, req.session.user.companyCode]
    );
    if (openTrip && (assignmentType !== 'shared' || !active)) {
      return res.status(409).json({ error: 'Das Fahrzeug kann während einer offenen Fahrt nicht umgestellt oder deaktiviert werden.' });
    }
    await run(
      `UPDATE vehicles
       SET plate = ?, make = ?, model = ?, assignment_type = ?, assigned_worker_id = ?,
           active = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_code = ?`,
      [normalizedPlate, make.trim(), model.trim(), assignmentType, workerId, active ? 1 : 0,
        vehicleId, req.session.user.companyCode]
    );
    res.json({ success: true });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: 'Dieses Kennzeichen ist in der Firma bereits registriert.' });
    }
    next(error);
  }
});

app.get('/api/vehicle-trips', requireRole('chef'), async (req, res, next) => {
  try {
    const today = localDateToday();
    const range = dateRangeForQuery(req.query.from || shiftDateByDays(today, -1), req.query.to || today, 90);
    if (!range) return res.status(400).json({ error: 'Ungültiger Zeitraum für die Fahrzeugübersicht (maximal 90 Tage).' });
    const trips = await all(
      `SELECT t.id, t.vehicle_id AS vehicleId, v.plate, v.make, v.model,
              w.name AS workerName, t.start_odometer AS startOdometer,
              t.end_odometer AS endOdometer, t.start_at AS startAt,
              t.start_date AS startDate, t.end_at AS endAt, t.end_date AS endDate
       FROM vehicle_trips t
       JOIN vehicles v ON v.id = t.vehicle_id AND v.company_code = t.company_code
       JOIN workers w ON w.id = t.worker_id AND w.company_code = t.company_code
       WHERE t.company_code = ?
         AND (t.start_date BETWEEN ? AND ? OR (t.end_date BETWEEN ? AND ?))
       ORDER BY t.start_at DESC
       LIMIT 2000`,
      [req.session.user.companyCode, range.start, range.end, range.start, range.end]
    );
    const assignedVehicles = await all(
      `SELECT v.plate, v.make, v.model, w.name AS workerName
       FROM vehicles v
       JOIN workers w ON w.id = v.assigned_worker_id AND w.company_code = v.company_code
       WHERE v.company_code = ? AND v.active = 1 AND v.assignment_type = 'assigned'
       ORDER BY w.name, v.plate`,
      [req.session.user.companyCode]
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...range, trips, assignedVehicles });
  } catch (error) {
    next(error);
  }
});

app.post('/api/vehicle-trips', requireRole('mitarbeiter'), async (req, res, next) => {
  try {
    const { vehicleToken, odometer, action } = req.body;
    if (typeof vehicleToken !== 'string' || !/^[a-f0-9]{48}$/.test(vehicleToken) ||
        !['start', 'end'].includes(action) ||
        !Number.isSafeInteger(odometer) || odometer < 0 || odometer > 10000000) {
      return res.status(400).json({ error: 'Fahrzeugcode oder Kilometerstand ist ungültig.' });
    }
    const user = req.session.user;
    const vehicle = await get(
      `SELECT id, plate, assignment_type AS assignmentType
       FROM vehicles
       WHERE qr_token = ? AND company_code = ? AND active = 1`,
      [vehicleToken, user.companyCode]
    );
    if (!vehicle) return res.status(404).json({ error: 'Das Fahrzeug ist nicht verfügbar.' });
    if (vehicle.assignmentType !== 'shared') {
      return res.status(400).json({ error: 'Dieses Fahrzeug ist fest zugewiesen und benötigt keine tägliche QR-Erfassung.' });
    }

    const openTrip = await get(
      'SELECT id, vehicle_id AS vehicleId, start_odometer AS startOdometer FROM vehicle_trips WHERE worker_id = ? AND end_at IS NULL',
      [user.userId]
    );
    if ((action === 'start' && openTrip) || (action === 'end' && !openTrip)) {
      return res.status(409).json({ error: 'Der Fahrtenstatus hat sich geändert. Bitte Fahrzeugliste aktualisieren und erneut scannen.' });
    }
    if (openTrip) {
      if (openTrip.vehicleId !== vehicle.id) {
        return res.status(409).json({ error: 'Bitte zuerst die offene Fahrt mit dem ursprünglichen Fahrzeug beenden.' });
      }
      if (odometer < openTrip.startOdometer) {
        return res.status(400).json({ error: 'Der End-Kilometerstand darf nicht kleiner als der Start-Kilometerstand sein.' });
      }
      const endedAt = new Date();
      await run(
        `UPDATE vehicle_trips
         SET end_odometer = ?, end_at = ?, end_date = ?
         WHERE id = ? AND worker_id = ? AND end_at IS NULL`,
        [odometer, endedAt.toISOString(), localDateToday(endedAt), openTrip.id, user.userId]
      );
      return res.json({ success: true, action: 'end', plate: vehicle.plate, odometer });
    }

    const activeTrip = await get(
      'SELECT id FROM vehicle_trips WHERE vehicle_id = ? AND end_at IS NULL',
      [vehicle.id]
    );
    if (activeTrip) return res.status(409).json({ error: 'Dieses Fahrzeug wurde bereits von einem anderen Mitarbeiter ausgecheckt.' });

    const latestTrip = await get(
      `SELECT COALESCE(end_odometer, start_odometer) AS odometer
       FROM vehicle_trips
       WHERE vehicle_id = ?
       ORDER BY id DESC LIMIT 1`,
      [vehicle.id]
    );
    if (latestTrip && odometer < latestTrip.odometer) {
      return res.status(400).json({ error: `Der Kilometerstand darf nicht kleiner als der letzte erfasste Stand (${latestTrip.odometer} km) sein.` });
    }

    const startedAt = new Date();
    const result = await run(
      `INSERT INTO vehicle_trips
       (company_code, vehicle_id, worker_id, start_odometer, start_at, start_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [user.companyCode, vehicle.id, user.userId, odometer, startedAt.toISOString(),
        localDateToday(startedAt)]
    );
    res.status(201).json({ success: true, action: 'start', id: result.lastID, plate: vehicle.plate, odometer });
  } catch (error) {
    if (error.message.includes('UNIQUE constraint failed: vehicle_trips.')) {
      return res.status(409).json({ error: 'Für dieses Fahrzeug oder Ihren Mitarbeiter ist bereits eine Fahrt offen.' });
    }
    next(error);
  }
});

app.post('/api/logs', requireRole('mitarbeiter'), async (req, res, next) => {
  try {
    const { projectId, hours, pauseMins, lat, lng } = req.body;
    if (!Number.isInteger(Number(projectId)) || !Number.isFinite(hours) || hours <= 0 || hours > 24 ||
        !Number.isInteger(pauseMins) || pauseMins < 0 || pauseMins > 1440 ||
        (lat !== null && lat !== undefined && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
        (lng !== null && lng !== undefined && (!Number.isFinite(lng) || lng < -180 || lng > 180))) {
      return res.status(400).json({ error: 'Der Zeiteintrag enthält ungültige Werte.' });
    }
    const user = req.session.user;
    const project = await get(
      'SELECT name FROM projects WHERE id = ? AND company_code = ?',
      [Number(projectId), user.companyCode]
    );
    if (!project) return res.status(400).json({ error: 'Das gewählte Projekt ist ungültig.' });
    const result = await run(
      `INSERT INTO logs (company_code, worker_id, worker_name, project_name, hours, pause_mins, log_date, lat, lng)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [user.companyCode, user.userId, user.userName, project.name, hours, pauseMins,
        localDateToday(), lat ?? null, lng ?? null]
    );
    res.status(201).json({ success: true, id: result.lastID });
  } catch (error) {
    next(error);
  }
});

app.post('/api/tickets', requireRole('mitarbeiter'), async (req, res, next) => {
  try {
    const { subject, message } = req.body;
    if (!validText(subject, 255) || !validText(message, 5000)) {
      return res.status(400).json({ error: 'Betreff und Nachricht sind erforderlich.' });
    }
    const result = await run(
      `INSERT INTO tickets (company_code, worker_name, subject, message, ticket_date)
       VALUES (?, ?, ?, ?, ?)`,
      [req.session.user.companyCode, req.session.user.userName, subject.trim(), message.trim(),
        new Date().toISOString().slice(0, 10)]
    );
    res.status(201).json({ success: true, id: result.lastID });
  } catch (error) {
    next(error);
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'API-Endpunkt nicht gefunden.' }));
app.use((error, req, res, next) => {
  console.error('Anfragefehler:', error.message);
  if (res.headersSent) return next(error);
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Anfrage ist zu groß.' });
  if (error instanceof SyntaxError && error.status === 400) {
    return res.status(400).json({ error: 'Ungültiges JSON.' });
  }
  res.status(500).json({ error: 'Interner Serverfehler.' });
});

async function start() {
  try {
    await initializeDatabase();
    app.listen(PORT, () => console.log(`EinsatzTakt Backend läuft auf Port ${PORT}`));
  } catch (error) {
    console.error('Datenbankinitialisierung fehlgeschlagen:', error.message);
    process.exitCode = 1;
  }
}

if (require.main === module) start();

module.exports = { app, initializeDatabase, db };
