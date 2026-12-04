'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { afterEach, test } = require('node:test');
const { clearClinicData } = require('./clear-data');

const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function createDatabase({ adminCount = 1 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hopr-clear-data-'));
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, 'clinic.sqlite');
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT NOT NULL);
    CREATE TABLE pms_schema_version (version INTEGER NOT NULL);
    CREATE TABLE patients (id TEXT PRIMARY KEY, created_by TEXT REFERENCES users(id));
    CREATE TABLE appointments (id TEXT PRIMARY KEY, patient_id TEXT REFERENCES patients(id), doctor_id TEXT REFERENCES users(id), created_by TEXT REFERENCES users(id));
    CREATE TABLE invoices (appointment_id TEXT REFERENCES appointments(id));
    CREATE TABLE patient_assessments (appointment_id TEXT REFERENCES appointments(id));
    CREATE TABLE payments (appointment_id TEXT REFERENCES appointments(id));
    CREATE TABLE appointment_references (appointment_number INTEGER PRIMARY KEY AUTOINCREMENT, appointment_id TEXT REFERENCES appointments(id));
    CREATE TABLE clinical_notes (id TEXT PRIMARY KEY, patient_id TEXT REFERENCES patients(id), doctor_id TEXT REFERENCES users(id));
    CREATE TABLE expenses (id TEXT PRIMARY KEY, recorded_by TEXT REFERENCES users(id));
    CREATE TABLE clinic_tasks (id TEXT PRIMARY KEY, created_by TEXT REFERENCES users(id), completed_by TEXT REFERENCES users(id));
    CREATE TABLE compliance_checks (id TEXT PRIMARY KEY, checked_by TEXT REFERENCES users(id));
    CREATE TABLE inventory_items (id TEXT PRIMARY KEY, updated_by TEXT REFERENCES users(id));
    CREATE TABLE audit_log (id TEXT PRIMARY KEY, actor_id TEXT REFERENCES users(id));
    CREATE TABLE historical_patient_records (id TEXT PRIMARY KEY, patient_name TEXT NOT NULL);
    CREATE TABLE patient_history_import_sessions (id TEXT PRIMARY KEY, created_by TEXT REFERENCES users(id));
    CREATE TABLE patient_history_import_staging (import_id TEXT REFERENCES patient_history_import_sessions(id), record_number INTEGER);
    CREATE TABLE patient_history_import_file_uploads (import_id TEXT REFERENCES patient_history_import_sessions(id));
    CREATE TABLE patient_history_import_file_chunks (import_id TEXT REFERENCES patient_history_import_sessions(id), chunk_number INTEGER);
    CREATE TABLE patient_history_import_backups (id TEXT PRIMARY KEY, created_by TEXT REFERENCES users(id));
    CREATE TABLE patient_history_import_backup_rows (backup_id TEXT REFERENCES patient_history_import_backups(id), record_json TEXT);
    CREATE TABLE future_clinic_data (id TEXT PRIMARY KEY);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), expires_at INTEGER);
    CREATE TABLE login_failures (address_hash TEXT PRIMARY KEY, failure_count INTEGER, window_expires_at INTEGER);
    INSERT INTO pms_schema_version VALUES (8);
    INSERT INTO users VALUES ('admin-1', 'admin'), ('doctor-1', 'doctor'), ('manager-1', 'manager');
    INSERT INTO patients VALUES ('patient-1', 'manager-1');
    INSERT INTO appointments VALUES ('appointment-1', 'patient-1', 'doctor-1', 'manager-1');
    INSERT INTO invoices VALUES ('appointment-1');
    INSERT INTO patient_assessments VALUES ('appointment-1');
    INSERT INTO payments VALUES ('appointment-1');
    INSERT INTO appointment_references (appointment_id) VALUES ('appointment-1');
    INSERT INTO clinical_notes VALUES ('note-1', 'patient-1', 'doctor-1');
    INSERT INTO expenses VALUES ('expense-1', 'manager-1');
    INSERT INTO clinic_tasks VALUES ('task-1', 'manager-1', 'manager-1');
    INSERT INTO compliance_checks VALUES ('check-1', 'manager-1');
    INSERT INTO inventory_items VALUES ('item-1', 'manager-1');
    INSERT INTO audit_log VALUES ('audit-1', 'manager-1');
    INSERT INTO historical_patient_records VALUES ('history-1', 'Historical Patient');
    INSERT INTO patient_history_import_sessions VALUES ('import-1', 'admin-1');
    INSERT INTO patient_history_import_staging VALUES ('import-1', 1);
    INSERT INTO patient_history_import_file_uploads VALUES ('import-1');
    INSERT INTO patient_history_import_file_chunks VALUES ('import-1', 1);
    INSERT INTO patient_history_import_backups VALUES ('backup-1', 'admin-1');
    INSERT INTO patient_history_import_backup_rows VALUES ('backup-1', '{}');
    INSERT INTO future_clinic_data VALUES ('future-1');
    INSERT INTO sessions VALUES ('session-hash', 'admin-1', 9999999999999);
    INSERT INTO login_failures VALUES ('address-hash', 2, 9999999999999);
  `);
  if (adminCount > 1) database.prepare("INSERT INTO users VALUES ('admin-2', 'admin')").run();
  if (adminCount === 0) {
    database.prepare("DELETE FROM sessions WHERE user_id = 'admin-1'").run();
    database.prepare("UPDATE patient_history_import_sessions SET created_by = 'manager-1'").run();
    database.prepare("UPDATE patient_history_import_backups SET created_by = 'manager-1'").run();
    database.prepare("DELETE FROM users WHERE role = 'admin'").run();
  }
  database.close();
  return { directory, databasePath };
}

test('clears all clinic tables while preserving all accounts, schema version, and unrelated files', async () => {
  const { directory, databasePath } = createDatabase();
  const pdfDirectory = path.join(directory, 'patient-assessments');
  fs.mkdirSync(pdfDirectory);
  fs.writeFileSync(path.join(pdfDirectory, 'assessment-123.pdf'), 'generated');
  fs.writeFileSync(path.join(pdfDirectory, 'keep.txt'), 'unrelated');

  const result = await clearClinicData(databasePath);
  assert.equal(result.accountsPreserved, 3);

  const database = new DatabaseSync(databasePath);
  assert.deepEqual(
    database.prepare('SELECT id, role FROM users ORDER BY id').all().map(row => ({ ...row })),
    [
      { id: 'admin-1', role: 'admin' },
      { id: 'doctor-1', role: 'doctor' },
      { id: 'manager-1', role: 'manager' }
    ]
  );
  for (const table of [
    'patients', 'appointments', 'invoices', 'patient_assessments', 'payments', 'appointment_references',
    'clinical_notes', 'expenses', 'clinic_tasks', 'compliance_checks', 'inventory_items', 'audit_log',
    'historical_patient_records', 'patient_history_import_sessions', 'patient_history_import_staging',
    'patient_history_import_file_uploads', 'patient_history_import_file_chunks',
    'patient_history_import_backups', 'patient_history_import_backup_rows', 'future_clinic_data'
  ]) {
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count, 0, `${table} should be empty`);
  }
  assert.equal(database.prepare('SELECT version FROM pms_schema_version').get().version, 8);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM login_failures').get().count, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_sequence WHERE name = 'appointment_references'").get().count, 0);
  database.close();
  assert.deepEqual(fs.readdirSync(pdfDirectory), ['keep.txt']);
});

test('refuses to clear data without an admin and preserves multiple admin accounts', async () => {
  const noAdmin = createDatabase({ adminCount: 0 });
  await assert.rejects(clearClinicData(noAdmin.databasePath), /No admin account exists/);
  const untouched = new DatabaseSync(noAdmin.databasePath);
  assert.equal(untouched.prepare('SELECT COUNT(*) AS count FROM patients').get().count, 1);
  assert.equal(untouched.prepare('SELECT COUNT(*) AS count FROM users').get().count, 2);
  untouched.close();

  const multipleAdmins = createDatabase({ adminCount: 2 });
  const result = await clearClinicData(multipleAdmins.databasePath);
  assert.equal(result.accountsPreserved, 4);
  const cleared = new DatabaseSync(multipleAdmins.databasePath);
  assert.equal(cleared.prepare('SELECT COUNT(*) AS count FROM patients').get().count, 0);
  assert.equal(cleared.prepare('SELECT COUNT(*) AS count FROM users').get().count, 4);
  cleared.close();
});

test('admin-only cloud clear removes all records and sessions but preserves accounts', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hopr-clear-api-'));
  const databasePath = path.join(directory, 'clinic.sqlite');
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const selectedPort = probe.address().port;
      probe.close(error => error ? reject(error) : resolve(selectedPort));
    });
  });
  const serverBootstrap = "const http = require('node:http'); const handler = require('./server'); http.createServer(handler).listen(Number(process.env.PORT), '127.0.0.1');";
  const child = spawn(process.execPath, ['-e', serverBootstrap], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(port), PMS_DB_PATH: databasePath, NODE_ENV: 'test' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let serverError = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { serverError += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      await fetch(`${baseUrl}/api/setup-status`);
      ready = true;
      break;
    } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  assert.equal(ready, true, `server did not start: ${serverError}`);

  const request = async (route, { method = 'GET', body, cookie } = {}) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { response, body: await response.json() };
  };
  const password = crypto.randomBytes(24).toString('base64url');
  const setup = await request('/api/setup', {
    method: 'POST',
    body: { name: 'Clear Admin', email: 'clear-admin@example.test', password }
  });
  assert.equal(setup.response.status, 201, JSON.stringify(setup.body));
  const adminCookie = setup.response.headers.get('set-cookie').split(';')[0];
  const staffPassword = crypto.randomBytes(24).toString('base64url');
  const staff = await request('/api/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { name: 'Clear Manager', email: 'clear-manager@example.test', role: 'manager', password: staffPassword }
  });
  assert.equal(staff.response.status, 201, JSON.stringify(staff.body));
  const staffLogin = await request('/api/login', {
    method: 'POST',
    body: { email: 'clear-manager@example.test', password: staffPassword }
  });
  assert.equal(staffLogin.response.status, 200);
  const staffCookie = staffLogin.response.headers.get('set-cookie').split(';')[0];

  const fixture = new DatabaseSync(databasePath);
  try {
    const adminId = fixture.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
    fixture.prepare(`INSERT INTO patients (id, name, phone, created_by)
      VALUES ('clear-patient', 'Clear Patient', '03000000000', ?)`).run(adminId);
    fixture.prepare(`INSERT INTO appointments
      (id, patient_id, doctor_id, appointment_date, appointment_time, visit_type, created_by)
      VALUES ('clear-appointment', 'clear-patient', ?, '2026-01-01', '10:00', 'New patient', ?)`)
      .run(adminId, adminId);
    fixture.prepare(`INSERT INTO historical_patient_records
      (id, record_type, source_sheet, source_row, patient_name, contact, membership_id, time_value, doctor, fields_json)
      VALUES ('clear-history', 'daily', 'Sheet', 1, 'Clear Patient', '-', '-', '-', '-', '{}')`).run();
    fixture.prepare(`INSERT INTO patient_history_import_backups
      (id, source_filename, record_count, created_by)
      VALUES ('clear-backup', 'history.xlsx', 1, ?)`).run(adminId);
    fixture.prepare(`INSERT INTO patient_history_import_backup_rows (backup_id, table_name, record_json)
      VALUES ('clear-backup', 'patients', '{}')`).run();
  } finally {
    fixture.close();
  }

  const missingConfirmation = await request('/api/admin/clear-data', {
    method: 'POST', cookie: adminCookie, body: { confirmation: 'clear' }
  });
  assert.equal(missingConfirmation.response.status, 400);
  const forbidden = await request('/api/admin/clear-data', {
    method: 'POST', cookie: staffCookie, body: { confirmation: 'CLEAR ALL DATA' }
  });
  assert.equal(forbidden.response.status, 403);

  const cleared = await request('/api/admin/clear-data', {
    method: 'POST', cookie: adminCookie, body: { confirmation: 'CLEAR ALL DATA' }
  });
  assert.equal(cleared.response.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.accountsPreserved, 2);
  assert.equal(cleared.body.counts.patients, 1);
  assert.equal(cleared.body.counts.historical_patient_records, 1);
  assert.equal(cleared.body.counts.patient_history_import_backup_rows, 1);
  assert.equal((await request('/api/session', { cookie: adminCookie })).response.status, 401);
  assert.equal((await request('/api/session', { cookie: staffCookie })).response.status, 401);

  const verify = new DatabaseSync(databasePath);
  try {
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM users').get().count, 2);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM patients').get().count, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM appointments').get().count, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM historical_patient_records').get().count, 0);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM patient_history_import_backups').get().count, 0);
    assert.equal(verify.prepare('SELECT version FROM pms_schema_version').get().version, 8);
  } finally {
    verify.close();
  }
});
