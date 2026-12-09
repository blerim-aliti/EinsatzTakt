const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3').verbose();
const { after, test } = require('node:test');

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'einsatztakt-security-'));
process.env.DB_PATH = path.join(temporaryDirectory, 'test.sqlite');
process.env.SESSION_SECRET = 'test-session-secret-with-more-than-32-characters';

function createLegacyDatabase() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.exec(`
      CREATE TABLE companies (
        code VARCHAR(10) PRIMARY KEY, name TEXT NOT NULL, branch TEXT, street TEXT, city TEXT,
        phone TEXT, chef_name TEXT NOT NULL, chef_email TEXT UNIQUE NOT NULL,
        chef_pass VARCHAR(255) NOT NULL
      );
      CREATE TABLE workers (
        id INTEGER PRIMARY KEY AUTOINCREMENT, company_code VARCHAR(10) REFERENCES companies(code),
        name TEXT NOT NULL, email TEXT NOT NULL, pin VARCHAR(10) NOT NULL,
        UNIQUE(company_code, email)
      );
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT, company_code VARCHAR(10), name TEXT NOT NULL,
        budget DECIMAL(10,2) DEFAULT 0
      );
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, company_code VARCHAR(10), worker_name TEXT NOT NULL,
        project_name TEXT NOT NULL, hours DECIMAL(5,2) NOT NULL, pause_mins INT DEFAULT 0,
        log_date DATE NOT NULL, lat VARCHAR(50), lng VARCHAR(50)
      );
      CREATE TABLE tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT, company_code VARCHAR(10), worker_name TEXT NOT NULL,
        subject TEXT NOT NULL, message TEXT NOT NULL, ticket_date DATE NOT NULL,
        status VARCHAR(50) DEFAULT 'offen'
      );
      INSERT INTO companies (code, name, chef_name, chef_email, chef_pass)
        VALUES ('ET-1234', 'Legacy GmbH', 'Chef Legacy', 'chef@example.test', 'legacy-password');
      INSERT INTO workers (company_code, name, email, pin)
        VALUES ('ET-1234', 'Worker Legacy', 'worker@example.test', '1234');
      INSERT INTO workers (company_code, name, email, pin)
        VALUES ('ET-1234', 'Other Worker', 'other@example.test', '5678');
      INSERT INTO projects (company_code, name, budget)
        VALUES ('ET-1234', 'Baustelle A', 1000);
      INSERT INTO logs (company_code, worker_name, project_name, hours, log_date)
        VALUES ('ET-1234', 'Worker Legacy', 'Baustelle A', 8, '2026-11-22');
      INSERT INTO logs (company_code, worker_name, project_name, hours, log_date)
        VALUES ('ET-1234', 'Other Worker', 'Baustelle A', 8, '2026-11-22');
    `, error => {
      db.close(closeError => {
        if (error || closeError) reject(error || closeError);
        else resolve();
      });
    });
  });
}

function databaseGet(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
}

function databaseRun(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

let server;
let service;
let baseUrl;

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (service?.db) await new Promise(resolve => service.db.close(resolve));
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('secures legacy data, tenant APIs, and role-specific actions', async () => {
  const projectRoot = path.join(__dirname, '..');
  const pagesHtml = fs.readFileSync(path.join(projectRoot, 'index.html'), 'utf8');
  const appScript = fs.readFileSync(path.join(projectRoot, 'app.js'), 'utf8');
  assert.match(pagesHtml, /Jeder Einsatz\./);
  assert.match(pagesHtml, /<a href="\/vorteile\.html" target="_blank"[^>]*>Vorteile<\/a>/);
  assert.match(pagesHtml, /<a href="\/branchen\.html" target="_blank"[^>]*>Branchen<\/a>/);
  assert.match(pagesHtml, /href="\/app\.css"/);
  assert.match(pagesHtml, /src="\/app\.js"/);
  assert.match(pagesHtml, /src="\/vendor\/lucide\.min\.js"/);
  assert.equal(
    fs.readFileSync(path.join(projectRoot, 'app.js'), 'utf8'),
    fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8')
  );
  assert.match(appScript, /https:\/\/einsatztakt\.onrender\.com/);
  assert.equal(
    fs.readFileSync(path.join(projectRoot, 'index.html'), 'utf8'),
    fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8')
  );
  assert.equal(
    fs.readFileSync(path.join(projectRoot, 'app.css'), 'utf8'),
    fs.readFileSync(path.join(projectRoot, 'public', 'app.css'), 'utf8')
  );
  assert.ok(fs.existsSync(path.join(projectRoot, 'vendor', 'lucide.min.js')));
  assert.ok(fs.existsSync(path.join(projectRoot, 'vorteile.html')));
  assert.ok(fs.existsSync(path.join(projectRoot, 'branchen.html')));

  await createLegacyDatabase();
  service = require('../server');
  await service.initializeDatabase();
  assert.equal(fs.statSync(process.env.DB_PATH).mode & 0o777, 0o600);
  const backfilledLog = await databaseGet(
    service.db,
    'SELECT worker_id FROM logs WHERE worker_name = ?',
    ['Worker Legacy']
  );
  assert.equal(backfilledLog.worker_id, 1);
  server = service.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const call = async (endpoint, { method = 'GET', body, cookie, origin } = {}) => {
    const headers = {};
    if (process.env.NODE_ENV === 'production') headers['X-Forwarded-Proto'] = 'https';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    if (origin) headers.Origin = origin;
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const payload = response.status === 204 ? {} : await response.json();
    return {
      response,
      payload,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
      setCookie: response.headers.get('set-cookie')
    };
  };

  const unauthorized = await call('/api/company/ET-1234');
  assert.equal(unauthorized.response.status, 401);
  assert.equal((await call('/api/vehicles')).response.status, 401);
  const scannerAsset = await fetch(`${baseUrl}/vendor/html5-qrcode/html5-qrcode.min.js`);
  assert.equal(scannerAsset.status, 200);
  assert.equal(scannerAsset.headers.get('cross-origin-resource-policy'), 'cross-origin');
  const preflight = await call('/api/register', {
    method: 'OPTIONS',
    origin: 'https://einsatztakt.de'
  });
  assert.equal(preflight.response.status, 204);
  assert.equal(preflight.response.headers.get('access-control-allow-origin'), 'https://einsatztakt.de');
  assert.equal(preflight.response.headers.get('access-control-allow-credentials'), 'true');
  assert.match(preflight.response.headers.get('access-control-allow-methods'), /POST/);
  const webOriginRegistration = await call('/api/register', {
    method: 'POST',
    origin: 'https://einsatztakt.de',
    body: {
      name: 'Web Origin Company',
      chefName: 'Web Origin Chef',
      email: 'web-origin@example.test',
      pass: 'another-strong-password-2026'
    }
  });
  assert.equal(webOriginRegistration.response.status, 201);
  assert.equal(webOriginRegistration.response.headers.get('access-control-allow-origin'), 'https://einsatztakt.de');
  assert.equal(webOriginRegistration.response.headers.get('access-control-allow-credentials'), 'true');
  const csrf = await call('/api/login/chef', {
    method: 'POST',
    body: { email: 'chef@example.test', pass: 'legacy-password' },
    origin: 'https://attacker.example'
  });
  assert.equal(csrf.response.status, 403);

  const storedPassword = await databaseGet(service.db, 'SELECT chef_pass_hash FROM companies WHERE code = ?', ['ET-1234']);
  const storedPin = await databaseGet(service.db, 'SELECT pin_hash FROM workers WHERE email = ?', ['worker@example.test']);
  assert.match(storedPassword.chef_pass_hash, /^scrypt\$/);
  assert.match(storedPin.pin_hash, /^scrypt\$/);

  const chefLogin = await call('/api/login/chef', {
    method: 'POST',
    body: { email: 'chef@example.test', pass: 'legacy-password' }
  });
  assert.equal(chefLogin.response.status, 200);
  assert.match(chefLogin.setCookie, process.env.NODE_ENV === 'production' ? /SameSite=None/ : /SameSite=Strict/);
  if (process.env.NODE_ENV === 'production') assert.match(chefLogin.setCookie, /; Secure/);
  const chefCookie = chefLogin.cookie;
  const chefData = await call('/api/company/ET-1234', { cookie: chefCookie });
  assert.equal(chefData.response.status, 200);
  assert.equal(chefData.payload.workers.length, 2);
  assert.equal('pin' in chefData.payload.workers[0], false);
  assert.equal('pin_hash' in chefData.payload.workers[0], false);
  assert.equal('chef_pass_hash' in chefData.payload, false);

  const wrongTenant = await call('/api/company/ET-OTHER', { cookie: chefCookie });
  assert.equal(wrongTenant.response.status, 403);

  const registration = await call('/api/register', {
    method: 'POST',
    body: {
      name: 'New Company',
      branch: 'Handwerk',
      street: 'Musterstraße 1',
      city: 'Berlin',
      phone: '+49 30 123456',
      chefName: 'New Chef',
      email: 'new-chef@example.test',
      pass: 'a-strong-password-2026'
    }
  });
  assert.equal(registration.response.status, 201);
  assert.match(registration.payload.code, /^ET-[A-F0-9]{32}$/);
  assert.match(registration.payload.qrCode, /^data:image\/png;base64,/);
  const newCompanyHash = await databaseGet(
    service.db,
    'SELECT chef_pass_hash FROM companies WHERE code = ?',
    [registration.payload.code]
  );
  assert.match(newCompanyHash.chef_pass_hash, /^scrypt\$/);
  const secondTenantAccess = await call('/api/company/ET-1234', { cookie: registration.cookie });
  assert.equal(secondTenantAccess.response.status, 403);
  const secondTenantSchedule = await call('/api/schedule', { cookie: registration.cookie });
  assert.equal(secondTenantSchedule.response.status, 200);
  assert.deepEqual(secondTenantSchedule.payload.shifts, []);
  const secondTenantAbsences = await call('/api/absences', { cookie: registration.cookie });
  assert.deepEqual(secondTenantAbsences.payload.absences, []);
  const duplicateEmail = await call('/api/register', {
    method: 'POST',
    body: {
      name: 'Duplicate Company',
      chefName: 'Duplicate Chef',
      email: 'NEW-CHEF@example.test',
      pass: 'another-strong-password'
    }
  });
  assert.equal(duplicateEmail.response.status, 409);

  const weakPin = await call('/api/company/worker', {
    method: 'POST',
    cookie: chefCookie,
    body: { name: 'Weak PIN', email: 'weak@example.test', pin: '1234' }
  });
  assert.equal(weakPin.response.status, 400);

  const addWorker = await call('/api/company/worker', {
    method: 'POST',
    cookie: chefCookie,
    body: { name: 'New Worker', email: 'new@example.test', pin: '01234567' }
  });
  assert.equal(addWorker.response.status, 201);
  assert.equal('pin' in addWorker.payload.worker, false);

  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  const tomorrowDate = new Date(`${today}T00:00:00.000Z`);
  tomorrowDate.setUTCDate(tomorrowDate.getUTCDate() + 1);
  const tomorrow = tomorrowDate.toISOString().slice(0, 10);
  const yesterdayDate = new Date(`${today}T00:00:00.000Z`);
  yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
  const yesterday = yesterdayDate.toISOString().slice(0, 10);
  const legacyWorker = await databaseGet(service.db, 'SELECT id FROM workers WHERE email = ?', ['worker@example.test']);
  const legacyPinHash = await databaseGet(service.db, 'SELECT pin_hash FROM workers WHERE id = ?', [legacyWorker.id]);
  await databaseRun(
    service.db,
    `INSERT INTO workers (company_code, name, email, pin_hash)
     VALUES ('ET-1234', 'Worker Legacy', 'worker-duplicate@example.test', ?)`,
    [legacyPinHash.pin_hash]
  );
  const pastShift = await databaseRun(
    service.db,
    `INSERT INTO shifts
      (company_code, worker_id, shift_date, start_time, end_time, break_mins, created_by_name)
     VALUES ('ET-1234', ?, ?, '08:00', '16:00', 30, 'Chef Legacy')`,
    [legacyWorker.id, yesterday]
  );
  const cannotEditPastShift = await call(`/api/schedule/${pastShift.lastID}`, {
    method: 'PUT',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '08:00',
      endTime: '16:00'
    }
  });
  assert.equal(cannotEditPastShift.response.status, 409);
  const cannotDeletePastShift = await call(`/api/schedule/${pastShift.lastID}`, {
    method: 'DELETE',
    cookie: chefCookie,
    body: {}
  });
  assert.equal(cannotDeletePastShift.response.status, 409);
  const scheduledShift = await call('/api/schedule', {
    method: 'POST',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '08:00',
      endTime: '16:00',
      breakMins: 30,
      title: 'Baustelle',
      location: 'Berlin'
    }
  });
  assert.equal(scheduledShift.response.status, 201);
  const updatedShift = await call(`/api/schedule/${scheduledShift.payload.id}`, {
    method: 'PUT',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '08:00',
      endTime: '16:00',
      breakMins: 30,
      title: 'Updated site',
      location: 'Berlin'
    }
  });
  assert.equal(updatedShift.response.status, 200);
  const invalidUpdatedShift = await call(`/api/schedule/${scheduledShift.payload.id}`, {
    method: 'PUT',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '08:00',
      endTime: '16:00',
      title: { unexpected: true }
    }
  });
  assert.equal(invalidUpdatedShift.response.status, 400);
  const removableShift = await call('/api/schedule', {
    method: 'POST',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '18:00',
      endTime: '19:00'
    }
  });
  assert.equal(removableShift.response.status, 201);
  const deletedShift = await call(`/api/schedule/${removableShift.payload.id}`, {
    method: 'DELETE',
    cookie: chefCookie,
    body: {}
  });
  assert.equal(deletedShift.response.status, 200);
  const invalidShiftDate = await call('/api/schedule', {
    method: 'POST',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: '2026-13-40',
      startTime: '08:00',
      endTime: '16:00'
    }
  });
  assert.equal(invalidShiftDate.response.status, 400);
  const invalidShiftText = await call('/api/schedule', {
    method: 'POST',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '08:00',
      endTime: '16:00',
      title: { unexpected: true }
    }
  });
  assert.equal(invalidShiftText.response.status, 400);
  const overlappingShift = await call('/api/schedule', {
    method: 'POST',
    cookie: chefCookie,
    body: {
      workerId: legacyWorker.id,
      date: tomorrow,
      startTime: '15:00',
      endTime: '17:00'
    }
  });
  assert.equal(overlappingShift.response.status, 409);

  const workerLogin = await call('/api/login/worker', {
    method: 'POST',
    body: { code: 'ET-1234', email: 'worker@example.test', pin: '1234' }
  });
  assert.equal(workerLogin.response.status, 200);
  const workerCookie = workerLogin.cookie;
  const workerSchedule = await call(`/api/schedule?from=${tomorrow}&to=${tomorrow}`, { cookie: workerCookie });
  assert.equal(workerSchedule.response.status, 200);
  assert.equal(workerSchedule.payload.shifts.length, 1);
  assert.equal(workerSchedule.payload.shifts[0].id, scheduledShift.payload.id);
  const workerCannotPlan = await call('/api/schedule', {
    method: 'POST',
    cookie: workerCookie,
    body: { workerId: legacyWorker.id, date: tomorrow, startTime: '08:00', endTime: '16:00' }
  });
  assert.equal(workerCannotPlan.response.status, 403);
  const workerCannotEditShift = await call(`/api/schedule/${scheduledShift.payload.id}`, {
    method: 'PUT',
    cookie: workerCookie,
    body: { workerId: legacyWorker.id, date: tomorrow, startTime: '08:00', endTime: '16:00' }
  });
  assert.equal(workerCannotEditShift.response.status, 403);
  const absenceRequest = await call('/api/absences', {
    method: 'POST',
    cookie: workerCookie,
    body: { type: 'vacation', startDate: tomorrow, endDate: tomorrow }
  });
  assert.equal(absenceRequest.response.status, 201);
  const pendingAbsences = await call('/api/absences', { cookie: chefCookie });
  const pendingAbsence = pendingAbsences.payload.absences.find(absence => absence.id === absenceRequest.payload.id);
  assert.equal(pendingAbsence.status, 'pending');
  const workerCannotDecideAbsence = await call(`/api/absences/${absenceRequest.payload.id}/decision`, {
    method: 'PATCH',
    cookie: workerCookie,
    body: { status: 'approved' }
  });
  assert.equal(workerCannotDecideAbsence.response.status, 403);
  const approvedAbsence = await call(`/api/absences/${absenceRequest.payload.id}/decision`, {
    method: 'PATCH',
    cookie: chefCookie,
    body: { status: 'approved' }
  });
  assert.equal(approvedAbsence.response.status, 200);
  const reportedSickness = await call('/api/absences/sickness', {
    method: 'POST',
    cookie: chefCookie,
    body: { workerId: legacyWorker.id, startDate: today, endDate: today }
  });
  assert.equal(reportedSickness.response.status, 201);
  assert.equal('diagnosis' in reportedSickness.payload, false);
  await databaseRun(
    service.db,
    `INSERT INTO logs (company_code, worker_name, project_name, hours, log_date)
     VALUES ('ET-1234', 'Worker Legacy', 'Baustelle A', 1, ?)`,
    [today]
  );
  const workerCannotReportSickness = await call('/api/absences/sickness', {
    method: 'POST',
    cookie: workerCookie,
    body: { workerId: legacyWorker.id, startDate: today, endDate: today }
  });
  assert.equal(workerCannotReportSickness.response.status, 403);

  const workerData = await call('/api/company/ET-1234', { cookie: workerCookie });
  assert.equal(workerData.response.status, 200);
  assert.equal(workerData.payload.logs.length, 1);
  assert.equal(workerData.payload.logs[0].worker, 'Worker Legacy');
  assert.equal('budget' in workerData.payload.projects[0], false);
  assert.deepEqual(workerData.payload.workers, []);
  assert.deepEqual(workerData.payload.tickets, []);

  const sharedVehicle = await call('/api/vehicles', {
    method: 'POST',
    cookie: chefCookie,
    body: { plate: 'B-ET 1001', make: 'Beispiel', model: 'Transporter', assignmentType: 'shared' }
  });
  assert.equal(sharedVehicle.response.status, 201);
  const fixedVehicle = await call('/api/vehicles', {
    method: 'POST',
    cookie: chefCookie,
    body: {
      plate: 'B-ET 1002',
      assignmentType: 'assigned',
      assignedWorkerId: 1
    }
  });
  assert.equal(fixedVehicle.response.status, 201);
  assert.equal(fixedVehicle.payload.qrCode, null);
  const invalidVehicleAssignment = await call('/api/vehicles', {
    method: 'POST',
    cookie: chefCookie,
    body: { plate: 'B-ET 1003', assignmentType: 'assigned', assignedWorkerId: 9999 }
  });
  assert.equal(invalidVehicleAssignment.response.status, 400);
  const vehiclesForChef = await call('/api/vehicles', { cookie: chefCookie });
  assert.equal(vehiclesForChef.response.status, 200);
  const sharedVehicleData = vehiclesForChef.payload.vehicles.find(vehicle => vehicle.plate === 'B-ET 1001');
  const fixedVehicleData = vehiclesForChef.payload.vehicles.find(vehicle => vehicle.plate === 'B-ET 1002');
  assert.match(sharedVehicleData.qrCode, /^data:image\/png;base64,/);
  assert.match(sharedVehicleData.qrToken, /^[a-f0-9]{48}$/);
  assert.equal(fixedVehicleData.assignmentType, 'assigned');
  const vehiclesForWorker = await call('/api/vehicles', { cookie: workerCookie });
  assert.deepEqual(
    vehiclesForWorker.payload.vehicles.map(vehicle => vehicle.plate).sort(),
    ['B-ET 1001', 'B-ET 1002']
  );
  assert.equal('qrToken' in vehiclesForWorker.payload.vehicles[0], false);

  const fixedVehicleScan = await call('/api/vehicle-trips', {
    method: 'POST',
    cookie: workerCookie,
    body: { vehicleToken: fixedVehicleData.qrToken, odometer: 12000, action: 'start' }
  });
  assert.equal(fixedVehicleScan.response.status, 400);
  const tripStart = await call('/api/vehicle-trips', {
    method: 'POST',
    cookie: workerCookie,
    body: { vehicleToken: sharedVehicleData.qrToken, odometer: 12000, action: 'start' }
  });
  assert.equal(tripStart.response.status, 201);
  assert.equal(tripStart.payload.action, 'start');
  const openTripState = await call('/api/vehicles', { cookie: workerCookie });
  assert.equal(openTripState.payload.openTrip.plate, 'B-ET 1001');
  const secondWorkerLogin = await call('/api/login/worker', {
    method: 'POST',
    body: { code: 'ET-1234', email: 'other@example.test', pin: '5678' }
  });
  assert.equal(secondWorkerLogin.response.status, 200);
  const secondWorkerStart = await call('/api/vehicle-trips', {
    method: 'POST',
    cookie: secondWorkerLogin.cookie,
    body: { vehicleToken: sharedVehicleData.qrToken, odometer: 12000, action: 'start' }
  });
  assert.equal(secondWorkerStart.response.status, 409);

  const workerCannotAdd = await call('/api/company/worker', {
    method: 'POST',
    cookie: workerCookie,
    body: { name: 'Intruder', email: 'intruder@example.test', pin: '12345678' }
  });
  assert.equal(workerCannotAdd.response.status, 403);

  const savedLog = await call('/api/logs', {
    method: 'POST',
    cookie: workerCookie,
    body: { projectId: workerData.payload.projects[0].id, hours: 7.5, pauseMins: 30, lat: 52.5, lng: 13.4 }
  });
  assert.equal(savedLog.response.status, 201);
  const tripEnd = await call('/api/vehicle-trips', {
    method: 'POST',
    cookie: workerCookie,
    body: { vehicleToken: sharedVehicleData.qrToken, odometer: 12045, action: 'end' }
  });
  assert.equal(tripEnd.response.status, 200);
  assert.equal(tripEnd.payload.action, 'end');
  const duplicateTripEnd = await call('/api/vehicle-trips', {
    method: 'POST',
    cookie: workerCookie,
    body: { vehicleToken: sharedVehicleData.qrToken, odometer: 12045, action: 'end' }
  });
  assert.equal(duplicateTripEnd.response.status, 409);
  const decreasingOdometer = await call('/api/vehicle-trips', {
    method: 'POST',
    cookie: workerCookie,
    body: { vehicleToken: sharedVehicleData.qrToken, odometer: 12040, action: 'start' }
  });
  assert.equal(decreasingOdometer.response.status, 400);
  assert.equal((await call('/api/vehicle-trips', { cookie: workerCookie })).response.status, 403);
  const vehicleHistory = await call('/api/vehicle-trips', { cookie: chefCookie });
  assert.equal(vehicleHistory.response.status, 200);
  assert.equal(vehicleHistory.payload.trips[0].workerName, 'Worker Legacy');
  assert.equal(vehicleHistory.payload.trips[0].endOdometer, 12045);
  assert.equal(vehicleHistory.payload.assignedVehicles[0].workerName, 'Worker Legacy');
  await databaseRun(
    service.db,
    `INSERT INTO shifts
      (company_code, worker_id, shift_date, start_time, end_time, break_mins, created_by_name)
     VALUES ('ET-1234', ?, ?, '08:00', '16:00', 30, 'Chef Legacy')`,
    [legacyWorker.id, today]
  );
  const balance = await call(`/api/hour-balance?from=${today}&to=${today}`, { cookie: workerCookie });
  assert.equal(balance.response.status, 200);
  assert.equal(balance.payload.workers[0].scheduledMinutes, 450);
  assert.equal(balance.payload.workers[0].workedMinutes, 450);
  assert.equal(balance.payload.workers[0].balanceMinutes, 0);
  assert.equal(balance.payload.unassignedLogCount, 0);
  const managerBalance = await call(`/api/hour-balance?from=${today}&to=${today}`, { cookie: chefCookie });
  assert.equal(managerBalance.response.status, 200);
  assert.equal(managerBalance.payload.unassignedLogCount, 1);

  const ticket = await call('/api/tickets', {
    method: 'POST',
    cookie: workerCookie,
    body: { subject: 'Anfrage', message: 'Bitte prüfen.' }
  });
  assert.equal(ticket.response.status, 201);

  const workerCannotReadOthers = await call('/api/company/ET-1234', { cookie: workerCookie });
  assert.equal(workerCannotReadOthers.payload.logs.some(log => log.worker === 'Other Worker'), false);

  const logout = await call('/api/logout', { method: 'POST', cookie: workerCookie, body: {} });
  assert.equal(logout.response.status, 200);
  assert.match(logout.setCookie, process.env.NODE_ENV === 'production' ? /SameSite=None/ : /SameSite=Strict/);
  if (process.env.NODE_ENV === 'production') assert.match(logout.setCookie, /; Secure/);
  const afterLogout = await call('/api/session', { cookie: workerCookie });
  assert.equal(afterLogout.response.status, 401);

  const page = await fetch(`${baseUrl}/`);
  const html = await page.text();
  const scannerScript = await fetch(`${baseUrl}/vendor/html5-qrcode/html5-qrcode.min.js`);
  assert.equal(scannerScript.status, 200);
  assert.equal(scannerScript.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.match(html, /id="company-qr-code"/);
  assert.match(html, /id="schedule-list"/);
  assert.match(html, /id="absence-list"/);
  assert.match(html, /id="hour-balance-list"/);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  const contentSecurityPolicy = page.headers.get('content-security-policy');
  assert.match(contentSecurityPolicy, /style-src-attr 'unsafe-inline'/);
  assert.doesNotMatch(contentSecurityPolicy, /script-src[^;]*unsafe-inline/);
  assert.match(contentSecurityPolicy, /connect-src[^;]*https:\/\/einsatztakt\.onrender\.com/);
  assert.doesNotMatch(html, /onclick=|onsubmit=|localStorage|cdn\.tailwindcss\.com|unpkg\.com|emailjs/);
  assert.match(html, /<a href="\/vorteile\.html" target="_blank"[^>]*>Vorteile<\/a>/);
  assert.match(html, /<section id="vorteile"/);
  assert.match(html, /hero-scene/);
});
