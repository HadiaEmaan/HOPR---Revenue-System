'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { pathToFileURL } = require('node:url');
const { createClient } = require('@libsql/client');
const JSZip = require('jszip');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { parsePatientWorkbook } = require('./patient-history-import');
const { clearClinicTables } = require('./clear-clinic-tables');

const gymkhanaPackages = Object.freeze({
  single: { label: 'Single session', sessions: 1, patientFeePaisa: 150000, clinicSharePaisa: 110000, clubSharePaisa: 40000 },
  five: { label: '5 Sessions Package', sessions: 5, patientFeePaisa: 650000, clinicSharePaisa: 490000, clubSharePaisa: 160000 },
  seven: { label: '7 Sessions Package', sessions: 7, patientFeePaisa: 840000, clinicSharePaisa: 640000, clubSharePaisa: 200000 },
  ten: { label: '10 Sessions Package', sessions: 10, patientFeePaisa: 1000000, clinicSharePaisa: 760000, clubSharePaisa: 240000 }
});

const bundledStaticFiles = new Map([
  ['index.html', require.resolve('./api/static/index.html')],
  ['styles.css', require.resolve('./api/static/styles.css')],
  ['secure-app.js', require.resolve('./api/static/secure-app.js')],
  ['trans.png', require.resolve('./api/static/trans.png')],
  ['hopr.jpeg', require.resolve('./api/static/hopr.jpeg')],
  ['gymkhana.png', require.resolve('./api/static/gymkhana.png')],
  ['invoice.png', require.resolve('./api/static/invoice.png')],
  ['clinic.jpeg', require.resolve('./api/static/clinic.jpeg')],
  ['Patient History & Assessment Form.pdf', require.resolve('./api/static/Patient History & Assessment Form.pdf')],
  ['Patient History & Assessment Form.docx', require.resolve('./api/static/Patient History & Assessment Form.docx')]
]);
const rootCandidates = [...new Set([
  __dirname,
  process.cwd(),
  path.resolve(__dirname, '..'),
  path.resolve(__dirname, '..', '..'),
  path.resolve(process.cwd(), '..'),
  path.resolve(process.cwd(), '..', '..'),
  path.resolve(process.cwd(), 'PMS'),
  path.resolve(__dirname, 'PMS')
])];
const root = rootCandidates.find(candidate => fs.existsSync(path.resolve(candidate, 'index.html'))) || __dirname;
const staticRootCandidates = [...new Set([
  path.resolve(__dirname, 'api', 'static'),
  root,
  ...rootCandidates,
  __dirname,
  path.resolve(__dirname, 'api'),
  process.cwd(),
  path.resolve(process.cwd(), 'api')
])];
const dataDir = path.join(root, 'data');
const dbPath = process.env.PMS_DB_PATH || path.join(dataDir, 'clinic.sqlite');
const assessmentTemplatePath = bundledStaticFiles.get('Patient History & Assessment Form.pdf');
const port = Number(process.env.PORT || 7860);
const host = process.env.HOST || '0.0.0.0';
if (process.env.VERCEL) {
  console.log('[pms-static-root]', {
    moduleDir: __dirname,
    workingDir: process.cwd(),
    selectedRoot: root,
    indexPath: bundledStaticFiles.get('index.html'),
    indexExists: fs.existsSync(bundledStaticFiles.get('index.html')),
    selectedRootIndexExists: fs.existsSync(path.resolve(root, 'index.html')),
    indexCandidates: staticRootCandidates.map(candidate => ({
      root: candidate,
      indexExists: fs.existsSync(path.resolve(candidate, 'index.html'))
    })),
    bundledStaticFiles: Object.fromEntries([...bundledStaticFiles].map(([name, filePath]) => [
      name,
      { filePath, exists: fs.existsSync(filePath) }
    ])),
    taskRootEntries: fs.existsSync('/var/task') ? fs.readdirSync('/var/task') : 'missing',
    taskApiEntries: fs.existsSync('/var/task/api') ? fs.readdirSync('/var/task/api') : 'missing',
    taskApiStaticEntries: fs.existsSync('/var/task/api/static') ? fs.readdirSync('/var/task/api/static') : 'missing'
  });
}
const tursoDatabaseUrl = process.env.TURSO_DATABASE_URL?.trim();
const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();
if (process.env.VERCEL && (!tursoDatabaseUrl || !tursoAuthToken)) {
  throw new Error('Vercel deployment requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN. Set both in Project Settings > Environment Variables, then redeploy.');
}
const databaseUrl = tursoDatabaseUrl || pathToFileURL(dbPath).href;
const databaseRequestTimeoutMs = 20000;
let initializingDatabase = false;
let initPromise = null;

function databaseFetch(request) {
  if (!initializingDatabase || !process.env.VERCEL) return globalThis.fetch(request);
  const timeoutSignal = AbortSignal.timeout(databaseRequestTimeoutMs);
  const signal = request.signal
    ? AbortSignal.any([request.signal, timeoutSignal])
    : timeoutSignal;
  return globalThis.fetch(request, { signal });
}

const dbClient = createClient({
  url: databaseUrl,
  authToken: tursoAuthToken || undefined,
  fetch: process.env.VERCEL ? databaseFetch : undefined
});
const requestContext = new AsyncLocalStorage();
const sessionHours = 12;
const cookieName = 'hopr_session';
const roles = new Set(['admin', 'manager', 'doctor', 'gymkhana']);
const labels = { admin: 'Head / Admin', manager: 'Clinic Manager', doctor: 'Physiotherapist', gymkhana: 'Gymkhana Audit' };
const mimeTypes = { '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.jpeg': 'image/jpeg', '.png': 'image/png' };
const assessmentFields = [
  ['patientName', 'Patient name'], ['age', 'Age'], ['gender', 'Gender'], ['contactNumber', 'Contact no.'],
  ['assessmentDate', 'Date of assessment'], ['presentingComplaint', 'Presenting complaint'], ['currentSymptoms', 'Current signs & symptoms'],
  ['painSeverity', 'Pain severity (VAS 0-10)'], ['aggravatingFactors', 'Aggravating factors'], ['relievingFactors', 'Relieving factors'],
  ['sleepNightPain', 'Sleep / night pain'], ['previousInjuriesSurgeries', 'Previous related injuries / surgeries'],
  ['comorbidConditions', 'Comorbid conditions'], ['currentMedications', 'Current medications'], ['allergies', 'Allergies'],
  ['posture', 'Posture'], ['gait', 'Gait'], ['swellingDeformity', 'Swelling / deformity'], ['observation', 'Observation'],
  ['activeRom', 'Active range of motion (ROM)'], ['passiveRom', 'Passive range of motion (ROM)'],
  ['muscleStrengthMmt', 'Muscle strength (MMT)'], ['specialTests', 'Special tests'], ['provisionalDiagnosis', 'Provisional diagnosis'],
  ['treatmentPlan', 'Treatment plan'], ['homeExercisePlan', 'Home exercise plan'], ['adviceEducation', 'Advice and education']
];
const assessmentFieldNames = new Set(assessmentFields.map(([key]) => key));
const appointmentBackedAssessmentFields = new Set(['patientName', 'age', 'contactNumber', 'assessmentDate']);

function activeConnection() {
  return requestContext.getStore()?.transaction || dbClient;
}

const db = {
  prepare(sql) {
    const normalizeArgs = args => args.map(value => value === undefined ? null : value);
    return {
      async all(...args) {
        const result = await activeConnection().execute({ sql, args: normalizeArgs(args) });
        return result.rows.map(row => Object.fromEntries(result.columns.map((column, index) => [
          typeof column === 'string' ? column : column.name,
          row[index]
        ])));
      },
      async get(...args) {
        const result = await activeConnection().execute({ sql, args: normalizeArgs(args) });
        return result.rows.length
          ? Object.fromEntries(result.columns.map((column, index) => [
            typeof column === 'string' ? column : column.name,
            result.rows[0][index]
          ]))
          : undefined;
      },
      async run(...args) {
        const result = await activeConnection().execute({ sql, args: normalizeArgs(args) });
        return {
          changes: Number(result.rowsAffected),
          lastInsertRowid: result.lastInsertRowid === undefined ? undefined : Number(result.lastInsertRowid)
        };
      }
    };
  },
  async exec(sql) {
    const statement = sql.trim();
    const context = requestContext.getStore();
    if (/^BEGIN(?:\s+IMMEDIATE)?$/i.test(statement)) {
      if (!context || context.transaction) throw new Error('Database transaction context is unavailable.');
      context.transaction = await dbClient.transaction('write');
      return;
    }
    if (/^COMMIT$/i.test(statement)) {
      if (!context?.transaction) throw new Error('No database transaction is active.');
      const transaction = context.transaction;
      await transaction.commit();
      context.transaction = null;
      return;
    }
    if (/^ROLLBACK$/i.test(statement)) {
      if (!context?.transaction) return;
      const transaction = context.transaction;
      await transaction.rollback();
      context.transaction = null;
      return;
    }

    const statements = statement.split(';').map(part => part.trim()).filter(Boolean);
    if (!statements.length) return;
    const connection = activeConnection();
    if (statements.length === 1) {
      await connection.execute(statements[0]);
    } else if (connection === dbClient) {
      await dbClient.batch(statements, 'write');
    } else {
      for (const sqlStatement of statements) await connection.execute(sqlStatement);
    }
  },
  async batch(statements, mode = 'write') {
    const connection = activeConnection();
    const normalized = statements.map(statement => ({
      sql: statement.sql,
      args: (statement.args || []).map(value => value === undefined ? null : value)
    }));
    if (typeof connection.batch === 'function') {
      return connection === dbClient
        ? connection.batch(normalized, mode)
        : connection.batch(normalized);
    }
    const results = [];
    for (const statement of normalized) results.push(await connection.execute(statement));
    return results;
  },
  get isTransaction() {
    return Boolean(requestContext.getStore()?.transaction);
  },
  async close() {
    await dbClient.close();
  }
};

const schemaVersion = 8;
let lastHistoryImportCleanupAt = 0;
let historyImportCleanupPromise = null;

async function initializeSchema() {
if (!tursoDatabaseUrl && !process.env.VERCEL) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const schemaVersionTable = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pms_schema_version'").get();
if (schemaVersionTable) {
  const currentVersion = await db.prepare('SELECT version FROM pms_schema_version LIMIT 1').get();
  if (Number(currentVersion?.version) >= schemaVersion) return;
}
await dbClient.execute('PRAGMA foreign_keys = ON');
await db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','manager','reception','doctor','gymkhana')),
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS patients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    membership_id TEXT NOT NULL DEFAULT '' COLLATE NOCASE,
    membership_source TEXT NOT NULL DEFAULT 'gymkhana' CHECK (membership_source IN ('gymkhana','admin')),
    sessions_prescribed INTEGER CHECK (sessions_prescribed IS NULL OR sessions_prescribed BETWEEN 1 AND 100),
    sessions_reception_updated INTEGER NOT NULL DEFAULT 0 CHECK (sessions_reception_updated IN (0,1)),
    age INTEGER CHECK (age IS NULL OR age BETWEEN 0 AND 130),
    condition TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    additional_notes TEXT NOT NULL DEFAULT '',
    hr_status TEXT NOT NULL DEFAULT 'Not available' CHECK (hr_status IN ('Pending','Clear','Not available')),
    patient_type TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS patient_packages (
    id TEXT PRIMARY KEY,
    patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    package_type TEXT NOT NULL,
    purchase_date TEXT NOT NULL,
    sessions_total INTEGER NOT NULL CHECK (sessions_total > 0),
    patient_fee_paisa INTEGER NOT NULL CHECK (patient_fee_paisa >= 0),
    clinic_share_paisa INTEGER NOT NULL CHECK (clinic_share_paisa >= 0),
    club_share_paisa INTEGER NOT NULL CHECK (club_share_paisa >= 0),
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS historical_patient_records (
    id TEXT PRIMARY KEY,
    record_date TEXT,
    record_type TEXT NOT NULL CHECK (record_type IN ('daily','monthly-summary')),
    source_sheet TEXT NOT NULL,
    source_row INTEGER NOT NULL,
    patient_name TEXT NOT NULL DEFAULT '-',
    contact TEXT NOT NULL DEFAULT '-',
    membership_id TEXT NOT NULL DEFAULT '-',
    time_value TEXT NOT NULL DEFAULT '-',
    doctor TEXT NOT NULL DEFAULT '-',
    fields_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS historical_patient_records_date_idx
    ON historical_patient_records(record_date, time_value, source_sheet, source_row);
  CREATE TABLE IF NOT EXISTS patient_history_import_sessions (
    id TEXT PRIMARY KEY,
    source_filename TEXT NOT NULL,
    expected_count INTEGER NOT NULL CHECK (expected_count > 0),
    staged_count INTEGER NOT NULL DEFAULT 0 CHECK (staged_count >= 0),
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS patient_history_import_staging (
    import_id TEXT NOT NULL REFERENCES patient_history_import_sessions(id) ON DELETE CASCADE,
    record_number INTEGER NOT NULL,
    record_date TEXT,
    record_type TEXT NOT NULL CHECK (record_type IN ('daily','monthly-summary')),
    source_sheet TEXT NOT NULL,
    source_row INTEGER NOT NULL,
    patient_name TEXT NOT NULL,
    contact TEXT NOT NULL,
    membership_id TEXT NOT NULL,
    time_value TEXT NOT NULL,
    doctor TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    PRIMARY KEY (import_id, record_number)
  );
  CREATE TABLE IF NOT EXISTS patient_history_import_file_uploads (
    import_id TEXT PRIMARY KEY REFERENCES patient_history_import_sessions(id) ON DELETE CASCADE,
    expected_bytes INTEGER NOT NULL CHECK (expected_bytes BETWEEN 1 AND 20971520),
    received_bytes INTEGER NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
    next_chunk INTEGER NOT NULL DEFAULT 0 CHECK (next_chunk >= 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS patient_history_import_file_chunks (
    import_id TEXT NOT NULL REFERENCES patient_history_import_sessions(id) ON DELETE CASCADE,
    chunk_number INTEGER NOT NULL CHECK (chunk_number >= 0),
    chunk_data BLOB NOT NULL,
    PRIMARY KEY (import_id, chunk_number)
  );
  CREATE TABLE IF NOT EXISTS patient_history_import_backups (
    id TEXT PRIMARY KEY,
    source_filename TEXT NOT NULL,
    record_count INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS patient_history_import_backup_rows (
    backup_id TEXT NOT NULL REFERENCES patient_history_import_backups(id),
    table_name TEXT NOT NULL,
    record_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS patient_history_backup_rows_id_idx
    ON patient_history_import_backup_rows(backup_id, table_name);
  CREATE TABLE IF NOT EXISTS appointments (
    id TEXT PRIMARY KEY,
    patient_id TEXT NOT NULL REFERENCES patients(id),
    doctor_id TEXT NOT NULL REFERENCES users(id),
    appointment_date TEXT NOT NULL,
    appointment_time TEXT NOT NULL,
    package_id TEXT REFERENCES patient_packages(id) ON DELETE SET NULL,
    visit_type TEXT NOT NULL CHECK (visit_type IN ('New patient','Follow-up')),
    visit_category TEXT NOT NULL DEFAULT '',
    session_number INTEGER NOT NULL DEFAULT 1 CHECK (session_number > 0),
    attendance_status TEXT CHECK (attendance_status IN ('Present','Absent')),
    status TEXT NOT NULL DEFAULT 'Confirmed' CHECK (status IN ('Confirmed','Waiting','In session','Completed','Cancelled')),
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS appointments_date_idx ON appointments(appointment_date, appointment_time);
  CREATE INDEX IF NOT EXISTS appointments_doctor_idx ON appointments(doctor_id, appointment_date);
  CREATE TABLE IF NOT EXISTS appointment_references (
    appointment_number INTEGER PRIMARY KEY AUTOINCREMENT,
    appointment_id TEXT NOT NULL UNIQUE REFERENCES appointments(id)
  );
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    appointment_id TEXT NOT NULL REFERENCES appointments(id),
    amount_paisa INTEGER NOT NULL CHECK (amount_paisa >= 0),
    amount_manager_updated INTEGER NOT NULL DEFAULT 0 CHECK (amount_manager_updated IN (0,1)),
    club_share_paisa INTEGER NOT NULL DEFAULT 0 CHECK (club_share_paisa >= 0),
    payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash','Online','POS','Unpaid')),
    payment_status TEXT NOT NULL DEFAULT 'Paid' CHECK (payment_status IN ('Paid','Unpaid')),
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS invoices (
    appointment_id TEXT PRIMARY KEY REFERENCES appointments(id),
    invoice_date TEXT NOT NULL,
    line_items_json TEXT NOT NULL,
    subtotal_paisa INTEGER NOT NULL CHECK (subtotal_paisa >= 0),
    advance_paisa INTEGER NOT NULL CHECK (advance_paisa >= 0),
    printed_invoice_json TEXT,
    printed_at TEXT,
    printed_by TEXT REFERENCES users(id),
    updated_by TEXT NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS patient_assessments (
    appointment_id TEXT PRIMARY KEY REFERENCES appointments(id),
    assessment_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Submitted')),
    submitted_at TEXT,
    submitted_by TEXT REFERENCES users(id),
    updated_by TEXT NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS clinical_notes (
    id TEXT PRIMARY KEY,
    patient_id TEXT NOT NULL REFERENCES patients(id),
    doctor_id TEXT NOT NULL REFERENCES users(id),
    appointment_id TEXT REFERENCES appointments(id),
    note TEXT NOT NULL,
    treatment_plan TEXT NOT NULL DEFAULT '',
    next_visit TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    actor_id TEXT REFERENCES users(id),
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT,
    details_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    amount_paisa INTEGER NOT NULL CHECK (amount_paisa > 0),
    spent_on TEXT NOT NULL,
    recorded_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS clinic_tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    due_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','In progress','Completed')),
    created_by TEXT NOT NULL REFERENCES users(id),
    completed_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS compliance_checks (
    id TEXT PRIMARY KEY,
    check_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('Passed','Needs attention')),
    notes TEXT NOT NULL DEFAULT '',
    checked_by TEXT NOT NULL REFERENCES users(id),
    checked_on TEXT NOT NULL DEFAULT (date('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS inventory_items (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity >= 0),
    unit TEXT NOT NULL,
    reorder_at INTEGER NOT NULL CHECK (reorder_at >= 0),
    updated_by TEXT NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS assessment_document_links (
    token_hash TEXT PRIMARY KEY,
    appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assessment_document_links_expiry_idx ON assessment_document_links(expires_at);
  CREATE TABLE IF NOT EXISTS login_failures (
    address_hash TEXT PRIMARY KEY,
    failure_count INTEGER NOT NULL DEFAULT 0,
    window_expires_at INTEGER NOT NULL
  );
`);

await db.exec("UPDATE users SET role = 'manager' WHERE role = 'reception'");

const [auditColumns, invoiceColumns, patientColumns, appointmentColumns, paymentColumns] = await Promise.all([
  db.prepare('PRAGMA table_info(audit_log)').all(),
  db.prepare('PRAGMA table_info(invoices)').all(),
  db.prepare('PRAGMA table_info(patients)').all(),
  db.prepare('PRAGMA table_info(appointments)').all(),
  db.prepare('PRAGMA table_info(payments)').all()
]);
if (!auditColumns.some(column => column.name === 'details_json')) {
  await db.exec('ALTER TABLE audit_log ADD COLUMN details_json TEXT');
}

if (!invoiceColumns.some(column => column.name === 'printed_invoice_json')) {
  await db.exec('ALTER TABLE invoices ADD COLUMN printed_invoice_json TEXT');
}
if (!invoiceColumns.some(column => column.name === 'printed_at')) {
  await db.exec('ALTER TABLE invoices ADD COLUMN printed_at TEXT');
}
if (!invoiceColumns.some(column => column.name === 'printed_by')) {
  await db.exec('ALTER TABLE invoices ADD COLUMN printed_by TEXT REFERENCES users(id)');
}

if (!patientColumns.some(column => column.name === 'membership_id')) {
  await db.exec("ALTER TABLE patients ADD COLUMN membership_id TEXT NOT NULL DEFAULT '' COLLATE NOCASE");
}
if (!patientColumns.some(column => column.name === 'membership_source')) {
  await db.exec("ALTER TABLE patients ADD COLUMN membership_source TEXT NOT NULL DEFAULT 'gymkhana' CHECK (membership_source IN ('gymkhana','admin'))");
}
if (!patientColumns.some(column => column.name === 'sessions_prescribed')) {
  await db.exec('ALTER TABLE patients ADD COLUMN sessions_prescribed INTEGER CHECK (sessions_prescribed IS NULL OR sessions_prescribed BETWEEN 1 AND 100)');
}
if (!patientColumns.some(column => column.name === 'sessions_reception_updated')) {
  await db.exec('ALTER TABLE patients ADD COLUMN sessions_reception_updated INTEGER NOT NULL DEFAULT 0 CHECK (sessions_reception_updated IN (0,1))');
}
if (!patientColumns.some(column => column.name === 'notes')) {
  await db.exec("ALTER TABLE patients ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
}
if (!patientColumns.some(column => column.name === 'additional_notes')) {
  await db.exec("ALTER TABLE patients ADD COLUMN additional_notes TEXT NOT NULL DEFAULT ''");
}
if (!patientColumns.some(column => column.name === 'hr_status')) {
  await db.exec("ALTER TABLE patients ADD COLUMN hr_status TEXT NOT NULL DEFAULT 'Not available' CHECK (hr_status IN ('Pending','Clear','Not available'))");
}
if (!patientColumns.some(column => column.name === 'patient_type')) {
  await db.exec("ALTER TABLE patients ADD COLUMN patient_type TEXT NOT NULL DEFAULT ''");
}
if (!appointmentColumns.some(column => column.name === 'visit_category')) {
  await db.exec("ALTER TABLE appointments ADD COLUMN visit_category TEXT NOT NULL DEFAULT ''");
}
if (!appointmentColumns.some(column => column.name === 'session_number')) {
  await db.exec('ALTER TABLE appointments ADD COLUMN session_number INTEGER NOT NULL DEFAULT 1 CHECK (session_number > 0)');
  await db.exec(`WITH numbered AS (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY patient_id ORDER BY appointment_date, appointment_time, created_at, id) AS session_number
    FROM appointments WHERE status != 'Cancelled'
  )
  UPDATE appointments SET session_number = (SELECT session_number FROM numbered WHERE numbered.id = appointments.id)
  WHERE id IN (SELECT id FROM numbered)`);
}
if (!appointmentColumns.some(column => column.name === 'attendance_status')) {
  await db.exec("ALTER TABLE appointments ADD COLUMN attendance_status TEXT CHECK (attendance_status IN ('Present','Absent'))");
}
if (!appointmentColumns.some(column => column.name === 'package_id')) {
  await db.exec('ALTER TABLE appointments ADD COLUMN package_id TEXT REFERENCES patient_packages(id) ON DELETE SET NULL');
}
await db.exec('CREATE INDEX IF NOT EXISTS appointments_package_idx ON appointments(package_id)');
await db.exec('DROP INDEX IF EXISTS patients_membership_id_unique');
await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS patients_gymkhana_membership_id_unique ON patients(membership_id COLLATE NOCASE) WHERE membership_id != '' AND membership_source = 'gymkhana'");
if (!paymentColumns.some(column => column.name === 'payment_status')) {
  await db.exec("ALTER TABLE payments ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'Paid' CHECK (payment_status IN ('Paid','Unpaid'))");
  await db.exec("UPDATE payments SET payment_status = 'Unpaid' WHERE payment_mode = 'Unpaid'");
}
if (!paymentColumns.some(column => column.name === 'club_share_paisa')) {
  await db.exec('ALTER TABLE payments ADD COLUMN club_share_paisa INTEGER NOT NULL DEFAULT 0 CHECK (club_share_paisa >= 0)');
}
if (!paymentColumns.some(column => column.name === 'amount_manager_updated')) {
  await db.exec('ALTER TABLE payments ADD COLUMN amount_manager_updated INTEGER NOT NULL DEFAULT 0 CHECK (amount_manager_updated IN (0,1))');
}
const paymentTableDefinition = (await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payments'").get()).sql;
if (!paymentTableDefinition.includes("'POS'")) {
  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.exec(`CREATE TABLE payments_with_pos (
      id TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL REFERENCES appointments(id),
      amount_paisa INTEGER NOT NULL CHECK (amount_paisa >= 0),
      amount_manager_updated INTEGER NOT NULL DEFAULT 0 CHECK (amount_manager_updated IN (0,1)),
      club_share_paisa INTEGER NOT NULL DEFAULT 0 CHECK (club_share_paisa >= 0),
      payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash','Online','POS','Unpaid')),
      recorded_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      payment_status TEXT NOT NULL DEFAULT 'Paid' CHECK (payment_status IN ('Paid','Unpaid'))
    );
    INSERT INTO payments_with_pos (id, appointment_id, amount_paisa, amount_manager_updated, club_share_paisa, payment_mode, recorded_by, created_at, payment_status)
      SELECT id, appointment_id, amount_paisa, amount_manager_updated, club_share_paisa, payment_mode, recorded_by, created_at, payment_status FROM payments;
    DROP TABLE payments;
    ALTER TABLE payments_with_pos RENAME TO payments;
  `);
    await db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) await db.exec('ROLLBACK');
    throw error;
  }
}
await db.exec(`WITH latest_payments AS (
  SELECT a.patient_id AS patientId, pay.payment_status AS paymentStatus,
    ROW_NUMBER() OVER (PARTITION BY a.patient_id ORDER BY a.appointment_date DESC, a.appointment_time DESC, a.created_at DESC, a.id DESC) AS position
  FROM appointments a JOIN payments pay ON pay.appointment_id = a.id
)
UPDATE patients SET hr_status = 'Clear'
WHERE id IN (SELECT patientId FROM latest_payments WHERE position = 1 AND paymentStatus = 'Paid')`);
await db.prepare('INSERT OR IGNORE INTO appointment_references (appointment_id) SELECT id FROM appointments ORDER BY created_at, id').run();
await db.exec(`CREATE TABLE IF NOT EXISTS pms_schema_version (version INTEGER NOT NULL);
  DELETE FROM pms_schema_version;
  INSERT INTO pms_schema_version (version) VALUES (${schemaVersion})`);
}

function errorCauseChain(error) {
  const chain = [];
  let current = error;
  while (current && chain.length < 8) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function safeDatabaseLogText(value) {
  let text = String(value || '');
  for (const secret of [process.env.TURSO_DATABASE_URL, tursoDatabaseUrl, process.env.TURSO_AUTH_TOKEN, tursoAuthToken]) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text.replace(/\b(?:libsql|https?):\/\/[^\s"'<>]+/gi, value => {
    try {
      const endpoint = new URL(value);
      return `${endpoint.protocol}//${endpoint.host}/[redacted]`;
    } catch {
      return '[database URL redacted]';
    }
  });
}

function databaseEndpointForLogs() {
  try {
    const endpoint = new URL(databaseUrl);
    return { protocol: endpoint.protocol, host: endpoint.host || '(local)' };
  } catch {
    return { protocol: 'unknown', host: 'unknown' };
  }
}

function isNetworkDatabaseError(error) {
  return errorCauseChain(error).some(cause =>
    cause.name === 'TimeoutError'
    || cause.code === 'ETIMEDOUT'
    || cause.code === 23
    || (typeof cause.code === 'string' && cause.code.startsWith('UND_ERR_'))
    || /fetch failed|operation was aborted due to timeout/i.test(cause.message || '')
  );
}

function isRetryableDatabaseError(error) {
  return errorCauseChain(error).some(cause =>
    cause.name === 'TimeoutError'
    || cause.code === 23
    || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(cause.code)
    || /fetch failed|operation was aborted due to timeout/i.test(cause.message || '')
  );
}

function errorDetails(error) {
  const causes = errorCauseChain(error).slice(1).map(cause => ({
    name: cause.name,
    code: cause.code,
    message: safeDatabaseLogText(cause.message),
    stack: safeDatabaseLogText(cause.stack)
  }));
  return {
    errorName: error.name,
    errorCode: error.code,
    message: safeDatabaseLogText(error.message),
    stack: safeDatabaseLogText(error.stack),
    causes
  };
}

async function initializeDatabase() {
  let initializationPhase = 'schema initialization';
  initializingDatabase = true;
  try {
    await initializeSchema();
    initializationPhase = 'admin bootstrap';
    await bootstrapAdmin();
  } catch (error) {
    error.initializationPhase = initializationPhase;
    throw error;
  } finally {
    initializingDatabase = false;
  }
}

async function initializeDatabaseWithRetry() {
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await initializeDatabase();
      return;
    } catch (error) {
      const networkError = isNetworkDatabaseError(error);
      const retryScheduled = networkError && isRetryableDatabaseError(error) && attempt < maxAttempts;
      if (networkError) {
        console.error('[pms-database-initialization-network-error]', JSON.stringify({
          attempt,
          maxAttempts,
          retryScheduled,
          initializationPhase: error.initializationPhase,
          requestTimeoutMs: databaseRequestTimeoutMs,
          endpoint: databaseEndpointForLogs(),
          ...errorDetails(error)
        }));
      }
      if (!retryScheduled) {
        error.initializationAttempts = attempt;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

function ensureDbReady() {
  if (!initPromise) {
    const initialization = requestContext.run({ transaction: null }, initializeDatabaseWithRetry);
    let trackedPromise;
    trackedPromise = initialization.catch(error => {
      if (initPromise === trackedPromise) initPromise = null;
      console.error('[pms-database-initialization-failed]', {
        initializationPhase: error.initializationPhase,
        ...errorDetails(error)
      });
      throw error;
    });
    initPromise = trackedPromise;
  }
  return initPromise;
}

function makeId(prefix) { return `${prefix}_${crypto.randomUUID()}`; }
function packageSessionAmount(totalPaisa, sessions, sessionNumber) {
  const baseAmount = Math.floor(totalPaisa / sessions);
  return baseAmount + (sessionNumber <= totalPaisa % sessions ? 1 : 0);
}
function passwordDigest(password, salt) { return crypto.pbkdf2Sync(password, salt, 310000, 32, 'sha256').toString('hex'); }
function passwordHashMatches(password, salt, storedHash) {
  if (typeof salt !== 'string' || typeof storedHash !== 'string' || !/^[a-f\d]{64}$/i.test(storedHash)) return false;
  const expected = Buffer.from(storedHash, 'hex');
  const candidate = Buffer.from(passwordDigest(password, salt), 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(expected, candidate);
}
async function audit(actorId, action, entityType, entityId, details = null) {
  await db.prepare('INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, details_json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(makeId('evt'), actorId || null, action, entityType, entityId || null, details === null ? null : JSON.stringify(details));
}

async function deleteAppointmentRecords(appointments) {
  for (const appointment of appointments) {
    await db.prepare('DELETE FROM clinical_notes WHERE appointment_id = ?').run(appointment.id);
    await db.prepare('DELETE FROM invoices WHERE appointment_id = ?').run(appointment.id);
    await db.prepare('DELETE FROM patient_assessments WHERE appointment_id = ?').run(appointment.id);
    await db.prepare('DELETE FROM payments WHERE appointment_id = ?').run(appointment.id);
    await db.prepare('DELETE FROM appointment_references WHERE appointment_id = ?').run(appointment.id);
    await db.prepare('DELETE FROM appointments WHERE id = ?').run(appointment.id);
  }
}

async function getFormerStaffId() {
  const email = 'former-staff@invalid.local';
  const existing = await db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return existing.id;
  const id = makeId('usr');
  const salt = crypto.randomBytes(16).toString('hex');
  const randomPassword = crypto.randomBytes(48).toString('base64url');
  await db.prepare('INSERT INTO users (id, email, name, role, password_hash, password_salt, active) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .run(id, email, 'Former staff', 'manager', passwordDigest(randomPassword, salt), salt);
  return id;
}

async function revokeUserSessions(userId) {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

async function bootstrapAdmin() {
  const email = process.env.PMS_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.PMS_ADMIN_PASSWORD;
  if (!email && !password) {
    const existingAdmin = await db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin');
    if (!existingAdmin && process.env.VERCEL) {
      console.warn('[pms-admin-bootstrap]', {
        outcome: 'skipped',
        reason: 'No admin exists and PMS_ADMIN_EMAIL/PMS_ADMIN_PASSWORD are not configured.'
      });
    }
    return;
  }
  if (!email || !password || password.length < 14) {
    throw new Error('Set both PMS_ADMIN_EMAIL and PMS_ADMIN_PASSWORD (at least 14 characters).');
  }
  const existingUser = await db.prepare('SELECT id, role, active, password_hash, password_salt FROM users WHERE email = ? COLLATE NOCASE LIMIT 1').get(email);
  if (existingUser
    && existingUser.role === 'admin'
    && Number(existingUser.active) === 1
    && passwordHashMatches(password, existingUser.password_salt, existingUser.password_hash)) {
    if (process.env.VERCEL) console.info('[pms-admin-bootstrap]', { outcome: 'already_current' });
    return;
  }

  let outcome;
  await db.exec('BEGIN IMMEDIATE');
  try {
    const matchingUser = await db.prepare('SELECT id, role, active, password_hash, password_salt FROM users WHERE email = ? COLLATE NOCASE LIMIT 1').get(email);
    if (matchingUser) {
      const passwordMatches = passwordHashMatches(password, matchingUser.password_salt, matchingUser.password_hash);
      if (matchingUser.role === 'admin' && Number(matchingUser.active) === 1 && passwordMatches) {
        outcome = 'already_current';
      } else {
        const salt = passwordMatches ? matchingUser.password_salt : crypto.randomBytes(16).toString('hex');
        const passwordHash = passwordMatches ? matchingUser.password_hash : passwordDigest(password, salt);
        await db.prepare("UPDATE users SET email = ?, role = 'admin', active = 1, password_hash = ?, password_salt = ? WHERE id = ?")
          .run(email, passwordHash, salt, matchingUser.id);
        await revokeUserSessions(matchingUser.id);
        await audit(matchingUser.id, 'bootstrap_admin_reset', 'user', matchingUser.id);
        outcome = 'updated_existing_user';
      }
    } else {
      const existingAdmin = await db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin');
      if (existingAdmin) {
        outcome = 'existing_admin_preserved';
      } else {
        const salt = crypto.randomBytes(16).toString('hex');
        const passwordHash = passwordDigest(password, salt);
        const id = makeId('usr');
        await db.prepare('INSERT INTO users (id, email, name, role, password_hash, password_salt) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, email, email.split('@')[0], 'admin', passwordHash, salt);
        await audit(id, 'bootstrap', 'user', id);
        outcome = 'created_initial_admin';
      }
    }
    await db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) await db.exec('ROLLBACK');
    throw error;
  }
  if (process.env.VERCEL) console.info('[pms-admin-bootstrap]', { outcome });
}

function sendJson(response, status, data, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  response.end(JSON.stringify(data));
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim().split(/=(.*)/s).slice(0, 2)).filter(pair => pair.length === 2));
}

async function getUser(request) {
  const token = parseCookies(request.headers.cookie)[cookieName];
  if (!token) return null;
  const digest = crypto.createHash('sha256').update(token).digest('hex');
  const session = await db.prepare('SELECT user_id AS userId, expires_at AS expiresAt FROM sessions WHERE token_hash = ?').get(digest);
  if (!session || session.expiresAt <= Date.now()) {
    if (session) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(digest);
    return null;
  }
  const user = await db.prepare('SELECT id, email, name, role FROM users WHERE id = ? AND active = 1').get(session.userId);
  if (!user) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(digest);
  return user || null;
}

function requireRole(user, allowed) {
  return Boolean(user && allowed.includes(user.role));
}

function emptyAssessment(patient, appointmentDate) {
  return {
    ...Object.fromEntries(assessmentFields.map(([key]) => [key, ''])),
    patientName: patient.name || patient.patientName || '',
    age: patient.age === null ? '' : String(patient.age),
    contactNumber: patient.phone || patient.contactNumber || '',
    assessmentDate: appointmentDate || ''
  };
}

async function getAssessmentAppointment(appointmentId) {
  return db.prepare(`SELECT a.id, a.doctor_id AS doctorId, a.appointment_date AS appointmentDate,
    COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, ref.appointment_number AS appointmentNumber,
    p.name AS patientName, p.age, p.phone AS contactNumber, p.membership_id AS membershipId, p.condition
    FROM appointments a JOIN appointment_references ref ON ref.appointment_id = a.id
    JOIN patients p ON p.id = a.patient_id WHERE a.id = ?`).get(appointmentId);
}

function savedAssessmentAnswers(serializedAnswers, appointment) {
  const answers = emptyAssessment(appointment, appointment.appointmentDate);
  const savedAnswers = JSON.parse(serializedAnswers);
  if (!savedAnswers || typeof savedAnswers !== 'object' || Array.isArray(savedAnswers)) return answers;
  for (const [key] of assessmentFields) {
    const value = savedAnswers[key];
    if (typeof value === 'string' && (value.trim() || !appointmentBackedAssessmentFields.has(key))) answers[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) answers[key] = String(value);
  }
  return answers;
}

function wrapAssessmentText(value, font, fontSize, maxWidth) {
  const lines = [];
  for (const paragraph of value.split(/\r?\n/)) {
    if (!paragraph) {
      lines.push('');
      continue;
    }
    const words = [];
    for (const word of paragraph.split(/\s+/)) {
      if (font.widthOfTextAtSize(word, fontSize) <= maxWidth) {
        words.push(word);
        continue;
      }
      let chunk = '';
      for (const character of word) {
        if (chunk && font.widthOfTextAtSize(`${chunk}${character}`, fontSize) > maxWidth) {
          words.push(chunk);
          chunk = character;
        } else chunk += character;
      }
      if (chunk) words.push(chunk);
    }
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth || !line) {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

async function generateAssessmentPdf(appointmentNumber, answers) {
  if (!fs.existsSync(assessmentTemplatePath)) throw new Error('The patient assessment PDF template is missing.');
  const document = await PDFDocument.load(fs.readFileSync(assessmentTemplatePath));
  const font = await document.embedFont(StandardFonts.Helvetica);
  const fontSize = 11;
  const lineHeight = 12;
  const layouts = {
    patientName: { page: 0, x: 150, y: 327, bottom: 326, maxWidth: 420 },
    age: { page: 0, x: 100, y: 313, bottom: 312, maxWidth: 470 },
    gender: { page: 0, x: 120, y: 299, bottom: 298, maxWidth: 450 },
    contactNumber: { page: 0, x: 140, y: 285, bottom: 284, maxWidth: 430 },
    assessmentDate: { page: 0, x: 150, y: 272, bottom: 271, maxWidth: 420 },
    presentingComplaint: { page: 0, x: 34, y: 207, bottom: 194, maxWidth: 530 },
    currentSymptoms: { page: 0, x: 34, y: 124, bottom: 111, maxWidth: 530 },
    painSeverity: { page: 1, x: 34, y: 680, bottom: 667, maxWidth: 530 },
    aggravatingFactors: { page: 1, x: 34, y: 570, bottom: 556, maxWidth: 530 },
    relievingFactors: { page: 1, x: 34, y: 473, bottom: 460, maxWidth: 530 },
    sleepNightPain: { page: 1, x: 34, y: 386, bottom: 373, maxWidth: 530 },
    previousInjuriesSurgeries: { page: 1, x: 34, y: 298, bottom: 285, maxWidth: 530 },
    comorbidConditions: { page: 1, x: 34, y: 212, bottom: 199, maxWidth: 530 },
    currentMedications: { page: 1, x: 34, y: 131, bottom: 118, maxWidth: 530 },
    allergies: { page: 2, x: 34, y: 680, bottom: 667, maxWidth: 530 },
    posture: { page: 2, x: 34, y: 601, bottom: 588, maxWidth: 530 },
    gait: { page: 2, x: 34, y: 522, bottom: 509, maxWidth: 530 },
    swellingDeformity: { page: 2, x: 34, y: 443, bottom: 430, maxWidth: 530 },
    observation: { page: 2, x: 34, y: 366, bottom: 353, maxWidth: 530 },
    activeRom: { page: 2, x: 34, y: 282, bottom: 255, maxWidth: 530 },
    passiveRom: { page: 2, x: 34, y: 203, bottom: 190, maxWidth: 530 },
    muscleStrengthMmt: { page: 2, x: 34, y: 122, bottom: 109, maxWidth: 530 },
    specialTests: { page: 3, x: 34, y: 680, bottom: 667, maxWidth: 530 },
    provisionalDiagnosis: { page: 3, x: 34, y: 603, bottom: 590, maxWidth: 530 },
    treatmentPlan: { page: 3, x: 34, y: 524, bottom: 511, maxWidth: 530 },
    homeExercisePlan: { page: 3, x: 34, y: 435, bottom: 412, maxWidth: 530 },
    adviceEducation: { page: 3, x: 34, y: 353, bottom: 326, maxWidth: 530 }
  };
  const overflowSections = [];
  for (const [key, label] of assessmentFields) {
    const value = answers[key];
    if (value === undefined || value === null || value === '') continue;
    const layout = layouts[key];
    const maxLines = Math.max(1, Math.floor((layout.y - layout.bottom) / lineHeight) + 1);
    const lines = wrapAssessmentText(value, font, fontSize, layout.maxWidth);
    const page = document.getPage(layout.page);
    lines.slice(0, maxLines).forEach((line, index) => {
      page.drawText(line, { x: layout.x, y: layout.y - index * lineHeight, size: fontSize, font, color: rgb(0.08, 0.16, 0.22) });
    });
    if (lines.length > maxLines) overflowSections.push({ label, lines: lines.slice(maxLines) });
  }
  let continuationPage;
  let y = 750;
  for (const section of overflowSections) {
    if (!continuationPage || y < 55) {
      continuationPage = document.addPage([612, 792]);
      continuationPage.drawText(`Patient History & Assessment - Appointment #${appointmentNumber}`, { x: 36, y: 760, size: 12, font });
      y = 735;
    }
    continuationPage.drawText(section.label, { x: 36, y, size: 9, font });
    y -= 13;
    for (const line of section.lines) {
      if (y < 40) {
        continuationPage = document.addPage([612, 792]);
        continuationPage.drawText(`Patient History & Assessment - Appointment #${appointmentNumber} (continued)`, { x: 36, y: 760, size: 12, font });
        y = 735;
      }
      continuationPage.drawText(line, { x: 36, y, size: fontSize, font });
      y -= lineHeight;
    }
    y -= 8;
  }
  return Buffer.from(await document.save());
}

function escapeAssessmentHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function escapeAssessmentXml(value) {
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>]/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;'
    })[character]);
}

function assessmentWordRun(value) {
  const runs = String(value).split(/\r?\n/).map(line =>
    `<w:t xml:space="preserve">${escapeAssessmentXml(line || ' ')}</w:t>`
  );
  const content = runs.join('<w:br/>');
  return `<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b w:val="0"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>${content}</w:r>`;
}

async function generateAssessmentDocx(answers) {
  const templatePath = bundledStaticFiles.get('Patient History & Assessment Form.docx');
  if (!fs.existsSync(templatePath)) throw new Error('The patient assessment Word template is missing.');
  const archive = await JSZip.loadAsync(fs.readFileSync(templatePath));
  const documentFile = archive.file('word/document.xml');
  if (!documentFile) throw new Error('The patient assessment Word template is invalid.');
  let documentXml = await documentFile.async('string');
  let tableIndex = 0;
  const demographicLabels = ['Patient Name', 'Age', 'Gender', 'Contact no', 'Date of Assessment'];
  documentXml = documentXml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, tableXml => {
    if (tableIndex === 0) {
      tableIndex += 1;
      return tableXml.replace(/<w:p\b[\s\S]*?<\/w:p>/g, paragraphXml => {
        const demographicIndex = demographicLabels.findIndex(label => paragraphXml.toLowerCase().includes(`${label.toLowerCase()}:`));
        if (demographicIndex < 0) return paragraphXml;
        const [key] = assessmentFields[demographicIndex];
        const label = demographicLabels[demographicIndex];
        const value = answers[key];
        if (!value) return paragraphXml;
        const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const labelPattern = new RegExp(`(<w:t\\b[^>]*>${escapedLabel}:\\s*</w:t>)`, 'i');
        return paragraphXml.replace(labelPattern, match => `${match}${assessmentWordRun(value)}`);
      });
    }

    const field = assessmentFields[tableIndex + 4];
    tableIndex += 1;
    if (!field || !answers[field[0]]) return tableXml;
    return tableXml.replace(/<w:p\b[\s\S]*?<\/w:p>/, paragraphXml =>
      paragraphXml.replace('</w:p>', `${assessmentWordRun(answers[field[0]])}</w:p>`)
    );
  });
  if (tableIndex !== 23) throw new Error('The patient assessment Word template has an unexpected layout.');
  archive.file('word/document.xml', documentXml);
  return archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function generateAssessmentHtml(appointmentNumber, answers, autoPrint = false) {
  const demographicLabels = ['Patient Name', 'Age', 'Gender', 'Contact no', 'Date of Assessment'];
  const demographics = assessmentFields.slice(0, 5).map(([key], index) =>
    `<div class="assessment-demographic-row"><strong>${index + 1}) ${demographicLabels[index]}:</strong><span>${escapeAssessmentHtml(answers[key] || '')}</span></div>`
  ).join('');
  const sectionHeadings = [
    'Presenting complain',
    'Current Sign & Symptoms',
    'Pain Severity (VAS Scale 0–10):',
    'Aggravating Factors:',
    'Relieving Factors:',
    'Sleep/Night pain:',
    'Previous Injuries / Surgeries related to presenting complain',
    'Comorbid conditions',
    'Current Medications',
    'Allergies:',
    'Posture:',
    'Gait:',
    'Swelling / Deformity:',
    'Observation:',
    'Active Range of Motion (ROM):',
    'Passive Range of Motion (ROM):',
    'Muscle Strength (MMT):',
    'Special Tests:',
    'Provisional Diagnosis',
    'Treatment Plan',
    'Home exercise plan',
    'Advice and Education'
  ];
  const sections = assessmentFields.slice(5).map(([key], index) =>
    `<section class="assessment-document-section"><h2>${index + 2}. ${escapeAssessmentHtml(sectionHeadings[index])}</h2><div class="assessment-answer-box">${escapeAssessmentHtml(answers[key] || '')}</div></section>`
  ).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Patient History &amp; Assessment Form · Appointment #${escapeAssessmentHtml(appointmentNumber)}</title><style>
    *{box-sizing:border-box}body{margin:0;background:#62676a;color:#111;font-family:Arial,sans-serif}.assessment-document{width:min(8.5in,calc(100vw - 32px));min-height:11in;margin:16px auto;padding:.58in .65in .65in;background:#fff;box-shadow:0 2px 12px #0003}.assessment-document h1{margin:0 0 20px;color:#0c3470;text-align:center;font:700 16pt/1.2 "Times New Roman",serif}.assessment-document h2{margin:10px 0 6px;font:700 11.5pt/1.2 "Times New Roman",serif}.assessment-demographics{margin:0 0 13px;border:1px solid #222;padding:4px 0}.assessment-demographic-row{display:flex;align-items:baseline;min-height:17px;padding:0 6px 0 27px;font:700 11pt/1.2 "Times New Roman",serif}.assessment-demographic-row span{margin-left:4px;font:11pt/1.3 Arial,sans-serif;white-space:pre-wrap;overflow-wrap:anywhere}.assessment-document-section{margin:0 0 11px;break-inside:avoid-page;page-break-inside:avoid}.assessment-answer-box{min-height:.58in;padding:6px;border:1px solid #222;font:11pt/1.35 Arial,sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal}.assessment-demographics,.assessment-answer-box{-webkit-print-color-adjust:exact;print-color-adjust:exact}@media screen and (max-width:650px){.assessment-document{width:100%;margin:0;padding:30px 20px;box-shadow:none}}@page{size:letter portrait;margin:.65in}@media print{body{background:#fff}.assessment-document{width:auto;min-height:0;margin:0;padding:0;box-shadow:none}.assessment-document-section{break-inside:avoid-page;page-break-inside:avoid}}
  </style></head><body data-auto-print="${autoPrint}"><main class="assessment-document"><h1>Patient History &amp; Assessment Form</h1><h2>1. Demographics</h2><div class="assessment-demographics">${demographics}</div>${sections}</main><script>if(document.body.dataset.autoPrint==='true')window.addEventListener('load',()=>window.print(),{once:true})</script></body></html>`;
}

function jsonBody(request, maxBytes = 12000) {
  if (request.body !== undefined) {
    const body = request.body;
    const serialized = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : null;
    if (serialized !== null) {
      if (Buffer.byteLength(serialized) > maxBytes) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
      try { return Promise.resolve(JSON.parse(serialized || '{}')); }
      catch { return Promise.reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    }
    if (body && typeof body === 'object') {
      if (Buffer.byteLength(JSON.stringify(body)) > maxBytes) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
      return Promise.resolve(body);
    }
  }
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        request.destroy();
      }
    });
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    request.on('error', reject);
  });
}

function binaryBody(request, maxBytes) {
  if (Buffer.isBuffer(request.body)) {
    if (request.body.length > maxBytes) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
    return Promise.resolve(request.body);
  }
  if (request.body instanceof Uint8Array) {
    if (request.body.byteLength > maxBytes) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
    return Promise.resolve(Buffer.from(request.body));
  }
  if (request.body !== undefined) {
    return Promise.reject(Object.assign(new Error('Expected a binary XLSX upload chunk.'), { status: 400 }));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let settled = false;
    request.on('data', chunk => {
      if (settled) return;
      length += chunk.length;
      if (length > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks, length));
    });
    request.on('error', error => {
      if (!settled) reject(error);
    });
  });
}

function importText(value, fieldName, maxLength = 500) {
  if (typeof value !== 'string') throw Object.assign(new Error(`Invalid ${fieldName} in import data.`), { status: 400 });
  const normalized = value.trim() || '-';
  if (normalized.length > maxLength) throw Object.assign(new Error(`${fieldName} exceeds the import limit.`), { status: 400 });
  return normalized;
}

function validateImportedHistoryRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw Object.assign(new Error('Invalid record in import data.'), { status: 400 });
  }
  const recordDate = record.recordDate === null ? null : record.recordDate;
  if (recordDate !== null && !isIsoDate(recordDate)) {
    throw Object.assign(new Error('Import records must use valid ISO dates or be undated.'), { status: 400 });
  }
  if (!['daily', 'monthly-summary'].includes(record.recordType)) {
    throw Object.assign(new Error('Invalid imported record type.'), { status: 400 });
  }
  if (!Number.isInteger(record.sourceRow) || record.sourceRow < 1 || record.sourceRow > 1000000) {
    throw Object.assign(new Error('Invalid source row in import data.'), { status: 400 });
  }
  if (!record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields)) {
    throw Object.assign(new Error('Import records must include their spreadsheet fields.'), { status: 400 });
  }
  const entries = Object.entries(record.fields);
  if (!entries.length || entries.length > 50) {
    throw Object.assign(new Error('Import records must contain between 1 and 50 spreadsheet fields.'), { status: 400 });
  }
  const fields = {};
  for (const [key, value] of entries) {
    const field = importText(key, 'spreadsheet field name', 120);
    fields[field] = importText(value, field, 16000);
  }
  const doctor = importText(record.doctor ?? fields.Doctor ?? '-', 'doctor');
  fields.Doctor = doctor;
  const fieldsJson = JSON.stringify(fields);
  if (Buffer.byteLength(fieldsJson) > 40000) {
    throw Object.assign(new Error('A spreadsheet row exceeds the import size limit.'), { status: 400 });
  }
  return {
    recordDate,
    recordType: record.recordType,
    sourceSheet: importText(record.sourceSheet, 'source sheet', 120),
    sourceRow: record.sourceRow,
    patientName: importText(record.patientName, 'patient name'),
    contact: importText(record.contact, 'contact number'),
    membershipId: importText(record.membershipId, 'membership ID'),
    time: importText(record.time, 'time'),
    doctor,
    fieldsJson
  };
}

async function backupPatientHistory(importId, sourceFilename, userId) {
  await db.prepare(`INSERT INTO patient_history_import_backups (id, source_filename, record_count, created_by)
    VALUES (?, ?, 0, ?)`).run(importId, sourceFilename, userId);

  const tables = [
    { name: 'historical_patient_records' },
    { name: 'patients' },
    { name: 'patient_packages' },
    { name: 'appointments' },
    { name: 'appointment_references' },
    { name: 'payments' },
    { name: 'invoices' },
    { name: 'patient_assessments' },
    { name: 'clinical_notes' },
    { name: 'audit_log', where: " WHERE entity_type IN ('patient','appointment')" }
  ];
  for (const table of tables) {
    const columns = await db.prepare(`PRAGMA table_info("${table.name}")`).all();
    if (!columns.length) continue;
    const jsonPairs = columns.map(column => {
      const key = `'${column.name.replace(/'/g, "''")}'`;
      const identifier = `"${column.name.replace(/"/g, '""')}"`;
      return `${key}, ${identifier}`;
    }).join(', ');
    await db.prepare(`INSERT INTO patient_history_import_backup_rows (backup_id, table_name, record_json)
      SELECT ?, ?, json_object(${jsonPairs}) FROM "${table.name}"${table.where || ''}`)
      .run(importId, table.name);
  }
  const count = Number((await db.prepare('SELECT COUNT(*) AS count FROM patient_history_import_backup_rows WHERE backup_id = ?').get(importId)).count);
  await db.prepare('UPDATE patient_history_import_backups SET record_count = ? WHERE id = ?').run(count, importId);
}

async function clearActivePatientHistory() {
  await db.prepare('DELETE FROM historical_patient_records').run();
  for (const table of [
    'invoices',
    'patient_assessments',
    'payments',
    'appointment_references',
    'clinical_notes',
    'patient_packages',
    'appointments',
    'patients'
  ]) {
    await db.prepare(`DELETE FROM "${table}"`).run();
  }
  await db.prepare("DELETE FROM audit_log WHERE entity_type IN ('patient','appointment')").run();
}

const patientHistoryRestoreTables = [
  'patients',
  'patient_packages',
  'appointments',
  'appointment_references',
  'payments',
  'invoices',
  'patient_assessments',
  'clinical_notes',
  'historical_patient_records',
  'audit_log'
];

async function inspectPatientHistoryRestore() {
  const replacement = await db.prepare(`SELECT entity_id, details_json
    FROM audit_log
    WHERE action = 'patient_history_replaced' AND entity_type = 'patient_history_import'
    ORDER BY rowid DESC LIMIT 1`).get();
  if (!replacement?.entity_id) return { available: false };

  const backup = await db.prepare(`SELECT id, source_filename AS sourceFilename, record_count AS recordCount,
    created_at AS createdAt FROM patient_history_import_backups WHERE id = ?`).get(replacement.entity_id);
  if (!backup) return { available: false };
  const restored = await db.prepare(`SELECT id FROM audit_log
    WHERE action = 'patient_history_backup_restored'
      AND entity_type = 'patient_history_import_backup' AND entity_id = ? LIMIT 1`).get(backup.id);
  if (restored) return { available: false };

  let importDetails;
  try {
    importDetails = JSON.parse(replacement.details_json || '{}');
  } catch {
    return { available: false };
  }
  const expectedHistoryCount = Number(importDetails.importedRecords);
  if (!Number.isInteger(expectedHistoryCount) || expectedHistoryCount < 1) return { available: false };
  const activeHistoryCount = Number((await db.prepare('SELECT COUNT(*) AS count FROM historical_patient_records').get()).count);
  if (activeHistoryCount !== expectedHistoryCount) return { available: false };
  const importedIdCount = Number((await db.prepare(`SELECT COUNT(*) AS count FROM historical_patient_records
    WHERE id LIKE ?`).get(`${replacement.entity_id}:%`)).count);
  if (importedIdCount !== expectedHistoryCount) return { available: false };
  for (const table of patientHistoryRestoreTables.filter(name => name !== 'historical_patient_records' && name !== 'audit_log')) {
    const count = Number((await db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get()).count);
    if (count > 0) return { available: false };
  }
  const backupRows = Number((await db.prepare(`SELECT COUNT(*) AS count
    FROM patient_history_import_backup_rows WHERE backup_id = ?`).get(backup.id)).count);
  if (backupRows !== Number(backup.recordCount)) return { available: false };
  return { available: true, backup };
}

async function cleanupExpiredPatientHistoryImports() {
  if (historyImportCleanupPromise) return historyImportCleanupPromise;
  if (Date.now() - lastHistoryImportCleanupAt < 5 * 60 * 1000) return;
  historyImportCleanupPromise = (async () => {
    await db.exec('BEGIN IMMEDIATE');
    try {
      const expiredSessions = await db.prepare(`SELECT id FROM patient_history_import_sessions
        WHERE created_at < datetime('now', '-1 day')`).all();
      for (const session of expiredSessions) {
        await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_staging WHERE import_id = ?').run(session.id);
      }
      await db.prepare("DELETE FROM patient_history_import_sessions WHERE created_at < datetime('now', '-1 day')").run();
      await db.exec('COMMIT');
      lastHistoryImportCleanupAt = Date.now();
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
  })();
  try {
    await historyImportCleanupPromise;
  } finally {
    historyImportCleanupPromise = null;
  }
}

async function restorePatientHistoryBackup(userId) {
  await db.exec('BEGIN IMMEDIATE');
  try {
    const inspection = await inspectPatientHistoryRestore();
    if (!inspection.available) {
      throw Object.assign(new Error('The previous history backup cannot be restored safely. No patient data was changed.'), { status: 409 });
    }

    await clearActivePatientHistory();
    const restoredCounts = {};
    for (const tableName of patientHistoryRestoreTables) {
      const columns = await db.prepare(`PRAGMA table_info("${tableName}")`).all();
      const rows = await db.prepare(`SELECT record_json FROM patient_history_import_backup_rows
        WHERE backup_id = ? AND table_name = ? ORDER BY rowid`).all(inspection.backup.id, tableName);
      if (!rows.length) {
        restoredCounts[tableName] = 0;
        continue;
      }
      const columnNames = columns.map(column => column.name);
      const insertSql = `INSERT INTO "${tableName}" (${columnNames.map(name => `"${name.replace(/"/g, '""')}"`).join(', ')})
        VALUES (${columnNames.map(() => '?').join(', ')})`;
      for (let offset = 0; offset < rows.length; offset += 100) {
        const statements = rows.slice(offset, offset + 100).map(row => {
          let record;
          try {
            record = JSON.parse(row.record_json);
          } catch {
            throw Object.assign(new Error('The previous history backup contains an invalid row. No patient data was changed.'), { status: 409 });
          }
          return {
            sql: insertSql,
            args: columnNames.map(name => Object.prototype.hasOwnProperty.call(record, name) ? record[name] : null)
          };
        });
        await db.batch(statements);
      }
      restoredCounts[tableName] = rows.length;
    }
    await audit(userId, 'patient_history_backup_restored', 'patient_history_import_backup', inspection.backup.id, {
      sourceFilename: inspection.backup.sourceFilename,
      restoredHistoryRecords: restoredCounts.historical_patient_records
    });
    const restoredDateRange = await db.prepare(`SELECT MIN(record_date) AS dateMin, MAX(record_date) AS dateMax
      FROM historical_patient_records`).get();
    await db.exec('COMMIT');
    return {
      sourceFilename: inspection.backup.sourceFilename,
      restoredRecords: restoredCounts.historical_patient_records,
      restoredBackupRows: Number(inspection.backup.recordCount),
      dateMin: restoredDateRange.dateMin,
      dateMax: restoredDateRange.dateMax
    };
  } catch (error) {
    if (db.isTransaction) await db.exec('ROLLBACK');
    throw error;
  }
}

function assertSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  const forwardedProtocol = request.headers['x-forwarded-proto']?.split(',')[0];
  const expected = process.env.PMS_PUBLIC_ORIGIN || `${forwardedProtocol || (request.socket?.encrypted ? 'https' : 'http')}://${request.headers.host}`;
  if (origin !== expected) throw Object.assign(new Error('Cross-origin request rejected'), { status: 403 });
}

async function limitLogin(request) {
  const forwardedFor = request.headers['x-forwarded-for']?.split(',')[0].trim();
  const address = forwardedFor || request.socket?.remoteAddress || 'unknown';
  const key = crypto.createHash('sha256').update(address).digest('hex');
  const now = Date.now();
  const windowExpiresAt = now + 15 * 60 * 1000;
  const entry = await db.prepare('SELECT failure_count AS failureCount, window_expires_at AS windowExpiresAt FROM login_failures WHERE address_hash = ?').get(key);
  if (!entry || entry.windowExpiresAt <= now) {
    await db.prepare(`INSERT INTO login_failures (address_hash, failure_count, window_expires_at) VALUES (?, 0, ?)
      ON CONFLICT(address_hash) DO UPDATE SET failure_count = 0, window_expires_at = excluded.window_expires_at`)
      .run(key, windowExpiresAt);
    return key;
  }
  if (entry.failureCount >= 10) throw Object.assign(new Error('Too many attempts. Try again in 15 minutes.'), { status: 429 });
  return key;
}

async function recordLoginFailure(addressHash) {
  await db.prepare('UPDATE login_failures SET failure_count = failure_count + 1 WHERE address_hash = ?').run(addressHash);
}

function todayString() { return new Intl.DateTimeFormat('en-CA', { timeZone: process.env.PMS_TIME_ZONE || 'Asia/Karachi' }).format(new Date()); }

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function shiftIsoDate(value, days) {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function weekRange(value) {
  const dayOfWeek = new Date(`${value}T00:00:00.000Z`).getUTCDay();
  const mondayOffset = (dayOfWeek + 6) % 7;
  const startDate = shiftIsoDate(value, -mondayOffset);
  return { startDate, endDate: shiftIsoDate(startDate, 6) };
}

async function dashboard(user, selectedDate, mode, includeUndated = false) {
  const today = todayString();
  const range = mode === 'week' ? weekRange(selectedDate) : { startDate: selectedDate, endDate: selectedDate };
  const schedule = { mode, selectedDate, ...range };
  if (user.role === 'gymkhana') {
    const visits = (await db.prepare("SELECT COUNT(*) AS count FROM appointments WHERE appointment_date BETWEEN ? AND ? AND status != 'Cancelled'").get(range.startDate, range.endDate)).count;
    const month = today.slice(0, 7);
    const monthly = (await db.prepare("SELECT COUNT(*) AS count FROM appointments WHERE substr(appointment_date, 1, 7) = ? AND status != 'Cancelled'").get(month)).count;
    const visitRoster = await db.prepare(`SELECT p.name, a.appointment_time AS time, a.appointment_date AS date, a.status
      FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE a.appointment_date BETWEEN ? AND ? AND a.status != 'Cancelled'
      ORDER BY a.appointment_date, a.appointment_time LIMIT 500`).all(range.startDate, range.endDate);
    const queue = await db.prepare(`SELECT p.name, a.appointment_time AS time, a.status
      FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE a.appointment_date = ? AND a.status IN ('Waiting','In session')
      ORDER BY CASE a.status WHEN 'In session' THEN 0 ELSE 1 END, a.appointment_time LIMIT 20`).all(today);
    return { user: { ...user, roleLabel: labels[user.role] }, auditOnly: true, schedule, metrics: { visitsToday: visits, visitsMonth: monthly }, visits: visitRoster, queue, compliance: [] };
  }

  const whereDoctor = user.role === 'doctor' ? ' AND a.doctor_id = ?' : '';
  const patientCondition = ['admin', 'doctor'].includes(user.role) ? 'p.condition' : "''";
  const params = user.role === 'doctor' ? [range.startDate, range.endDate, user.id] : [range.startDate, range.endDate];
  const visits = await db.prepare(`
    SELECT a.id, ar.appointment_number AS appointmentNumber, a.appointment_date AS date, a.appointment_time AS time, COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, a.status,
      p.id AS patientId, p.name, ${patientCondition} AS area, d.name AS doctor
    FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
    WHERE a.appointment_date BETWEEN ? AND ? AND a.status != 'Cancelled'${whereDoctor}
    ORDER BY a.appointment_date, a.appointment_time LIMIT 500
  `).all(...params);
  const canSeeImportedHistory = ['admin', 'manager'].includes(user.role);
  const includeUndatedHistory = canSeeImportedHistory && includeUndated;
  const historicalRecords = canSeeImportedHistory
    ? (await db.prepare(`SELECT id, record_date AS date, record_type AS recordType, source_sheet AS sourceSheet,
        source_row AS sourceRow, patient_name AS name, contact, membership_id AS membershipId,
        time_value AS time, doctor, fields_json AS fieldsJson
      FROM historical_patient_records
      WHERE record_date BETWEEN ? AND ?${includeUndatedHistory ? ' OR record_date IS NULL' : ''}
      ORDER BY record_date IS NULL, record_date, time_value, source_sheet, source_row
      LIMIT 1500`).all(range.startDate, range.endDate)).map(record => ({
      ...record,
      fields: JSON.parse(record.fieldsJson)
    }))
    : [];
  const undatedHistoryCount = canSeeImportedHistory
    ? Number((await db.prepare('SELECT COUNT(*) AS count FROM historical_patient_records WHERE record_date IS NULL').get()).count)
    : 0;
  const importedVisitCount = canSeeImportedHistory
    ? Number((await db.prepare(`SELECT COUNT(*) AS count FROM historical_patient_records
      WHERE record_date BETWEEN ? AND ?`).get(range.startDate, range.endDate)).count)
    : 0;
  const assignedPatients = user.role === 'doctor'
    ? await db.prepare(`SELECT p.id, p.name, p.condition, MAX(a.appointment_date) AS lastVisit
      FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE a.doctor_id = ? AND a.status != 'Cancelled'
      GROUP BY p.id ORDER BY lastVisit DESC, p.name LIMIT 5`).all(user.id)
    : [];
  const waiting = visits.filter(visit => visit.date === today && (visit.status === 'Waiting' || visit.status === 'In session'));
  const revenue = user.role === 'admin'
    ? (await db.prepare(`SELECT COALESCE(SUM(p.amount_paisa), 0) AS total FROM payments p JOIN appointments a ON a.id = p.appointment_id WHERE a.appointment_date BETWEEN ? AND ? AND p.payment_status = 'Paid'`).get(range.startDate, range.endDate)).total
    : null;
  const countUsers = user.role === 'admin' ? (await db.prepare('SELECT COUNT(*) AS count FROM users WHERE active = 1').get()).count : null;
  const doctors = ['admin', 'manager'].includes(user.role)
    ? await db.prepare("SELECT id, name FROM users WHERE role = 'doctor' AND active = 1 ORDER BY name").all()
    : [];
  const monthlyCount = user.role === 'admin' ? (await db.prepare("SELECT COUNT(*) AS count FROM appointments WHERE substr(appointment_date, 1, 7) = ? AND status != 'Cancelled'").get(today.slice(0, 7))).count : null;
  const queueParams = user.role === 'doctor' ? [today, user.id] : [today];
  const queue = user.role === 'gymkhana' ? [] : await db.prepare(`
    SELECT a.id, a.appointment_time AS time, a.status, p.id AS patientId, p.name, d.name AS doctor
    FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
    WHERE a.appointment_date = ? AND a.status IN ('Waiting','In session')${whereDoctor}
    ORDER BY CASE a.status WHEN 'In session' THEN 0 ELSE 1 END, a.appointment_time LIMIT 20
  `).all(...queueParams);
  return {
    user: { ...user, roleLabel: labels[user.role] },
    schedule,
    metrics: { visitsToday: visits.length + importedVisitCount, waiting: waiting.length, revenuePaisa: revenue, staffOnDuty: countUsers, visitsMonth: monthlyCount },
    visits,
    historicalRecords,
    undatedHistoryCount,
    historyRestoreBackup: user.role === 'admin' ? await inspectPatientHistoryRestore() : null,
    assignedPatients,
    queue,
    doctors
  };
}

const workspaceRoles = {
  'Appointments': ['admin', 'manager'],
  'My appointments': ['doctor'],
  'New patients': ['admin', 'manager'],
  'Live queue': ['admin', 'manager', 'doctor'],
  'Patients': ['admin', 'manager'],
  'Membership requests': ['admin'],
  'My patients': ['doctor'],
  'Clinical records': ['admin', 'doctor'],
  'Clinical archive': ['admin'],
  'Clinical notes': ['admin', 'doctor'],
  'Exercise plans': ['doctor'],
  'Billing & expenses': ['admin'],
  'Receipts': ['admin', 'manager'],
  'Staff & shifts': ['admin'],
  'Inventory': ['admin', 'manager'],
  'Daily tasks': ['admin', 'manager'],
  'Follow-ups': ['admin', 'manager', 'doctor'],
  'Reports & audit': ['admin'],
  'Footfall': ['gymkhana'],
  'Compliance': ['admin', 'manager', 'gymkhana'],
  'Operating hours': ['gymkhana']
};

async function getWorkspace(user, view, requestedMonth = '', requestedDate = '') {
  const today = todayString();
  if (!workspaceRoles[view]?.includes(user.role)) return null;
  const doctorFilter = user.role === 'doctor' ? ' AND a.doctor_id = ?' : '';
  const appointmentParams = user.role === 'doctor' ? [user.id] : [];
  if (view === 'New patients') {
    const rows = await db.prepare(`SELECT a.id, ref.appointment_number AS appointmentNumber, a.appointment_date AS date,
      a.appointment_time AS time, p.id AS patientId, p.name, p.membership_id AS membershipId, p.condition,
      COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, a.status, d.name AS doctor,
      COALESCE(pa.status, 'Not started') AS assessmentStatus
      FROM appointments a JOIN appointment_references ref ON ref.appointment_id = a.id
      JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
      LEFT JOIN patient_assessments pa ON pa.appointment_id = a.id
      WHERE COALESCE(NULLIF(a.visit_category, ''), a.visit_type) = 'New patient'
      ORDER BY a.appointment_date DESC, a.appointment_time DESC LIMIT 500`).all();
    return { view, rows };
  }
  if (view === 'Appointments' || view === 'My appointments' || view === 'Live queue') {
    const statusFilter = view === 'Live queue' ? " AND a.status IN ('Waiting','In session','Completed')" : '';
    const rows = await db.prepare(`SELECT a.id, ref.appointment_number AS appointmentNumber, a.appointment_date AS date, a.appointment_time AS time, COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, a.status,
      ${['admin', 'manager'].includes(user.role) ? 'a.attendance_status' : 'NULL'} AS attendanceStatus,
      p.id AS patientId, p.name, ${['admin', 'doctor'].includes(user.role) ? 'p.condition' : "''"} AS condition,
      ${['admin', 'manager'].includes(user.role) ? "COALESCE(NULLIF(p.membership_id, ''), 'Appointment #' || ref.appointment_number)" : user.role === 'doctor' && view === 'My appointments' ? 'p.membership_id' : "''"} AS membershipId,
      ${['admin', 'manager'].includes(user.role) ? 'p.patient_type' : "''"} AS patientType,
      ${['admin', 'manager'].includes(user.role) ? "CASE WHEN p.membership_id = '' THEN 0 ELSE 1 END" : 'NULL'} AS hasMembershipId,
      ${['admin', 'manager'].includes(user.role) ? 'p.phone' : "''"} AS phone,
      ${['admin', 'manager'].includes(user.role) ? 'p.sessions_prescribed' : 'NULL'} AS sessionsPrescribed,
      ${['admin', 'manager'].includes(user.role) ? 'p.sessions_reception_updated' : 'NULL'} AS sessionsReceptionUpdated,
      ${['admin', 'manager'].includes(user.role) ? 'pay.payment_mode' : "''"} AS paymentMode,
      ${['admin', 'manager'].includes(user.role) ? 'pay.amount_paisa' : 'NULL'} AS amountPaisa,
      ${['admin', 'manager'].includes(user.role) ? 'pay.amount_manager_updated' : 'NULL'} AS amountManagerUpdated,
      ${['admin', 'manager'].includes(user.role) ? 'pay.payment_status' : "''"} AS paymentStatus,
      ${['admin', 'manager'].includes(user.role) ? 'a.session_number' : 'NULL'} AS sessionNumber,
      d.name AS doctor, a.doctor_id AS doctorId,
      ${view === 'My appointments' ? "COALESCE(pa.status, 'Not started')" : "''"} AS assessmentStatus
      FROM appointments a JOIN appointment_references ref ON ref.appointment_id = a.id JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
      LEFT JOIN payments pay ON pay.appointment_id = a.id
      LEFT JOIN patient_assessments pa ON pa.appointment_id = a.id
      WHERE a.appointment_date >= ?${doctorFilter}${statusFilter}
      ORDER BY a.appointment_date, a.appointment_time LIMIT 300`).all(today, ...appointmentParams);
    return { view, rows, doctors: ['admin', 'manager'].includes(user.role) ? await db.prepare("SELECT id, name FROM users WHERE role = 'doctor' AND active = 1 ORDER BY name").all() : [] };
  }
  if (view === 'Patients' || view === 'My patients') {
    const patientRoleFilter = user.role === 'doctor' ? `WHERE EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = p.id AND a.doctor_id = ?)` : '';
    const latestAppointmentScope = user.role === 'doctor' ? 'WHERE a.doctor_id = ?' : '';
    const hasPatientBillingAccess = ['admin', 'manager'].includes(user.role);
    const rows = await db.prepare(`WITH latest_patient_appointments AS (
        SELECT a.id, a.patient_id AS patientId, ar.appointment_number AS appointmentNumber,
          a.appointment_date AS appointmentDate, a.appointment_time AS appointmentTime,
          a.attendance_status AS attendanceStatus,
          ROW_NUMBER() OVER (PARTITION BY a.patient_id ORDER BY a.appointment_date DESC, a.appointment_time DESC, a.created_at DESC, a.id DESC) AS position
        FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id
        ${latestAppointmentScope}
      )
      SELECT p.id, p.name, p.age, ${['admin', 'manager', 'doctor'].includes(user.role) ? 'p.condition' : "''"} AS condition,
      ${['admin', 'manager', 'doctor'].includes(user.role) ? 'p.membership_id' : "''"} AS membershipId,
      ${['admin', 'manager'].includes(user.role) ? 'p.notes' : "''"} AS notes,
      ${['admin', 'manager'].includes(user.role) ? 'p.additional_notes' : "''"} AS additionalNotes,
      ${['admin', 'manager'].includes(user.role) ? 'p.hr_status' : "'Not available'"} AS hrStatus,
      ${['admin', 'manager'].includes(user.role) ? 'p.patient_type' : "''"} AS patientType,
      ${['admin', 'manager'].includes(user.role) ? "CASE WHEN p.membership_id = '' THEN 0 ELSE 1 END" : 'NULL'} AS hasMembershipId,
      ${['admin', 'manager'].includes(user.role) ? 'p.phone' : "''"} AS phone,
      ${['admin', 'manager'].includes(user.role) ? 'p.sessions_prescribed' : 'NULL'} AS sessionsPrescribed,
      ${['admin', 'manager'].includes(user.role) ? 'p.sessions_reception_updated' : 'NULL'} AS sessionsReceptionUpdated,
      latest.appointmentNumber AS appointmentNumber,
      ${hasPatientBillingAccess ? 'latest.appointmentTime' : "''"} AS time,
      ${hasPatientBillingAccess ? 'latest.attendanceStatus' : 'NULL'} AS attendanceStatus,
      ${hasPatientBillingAccess ? 'payment.payment_status' : "''"} AS paymentStatus,
      ${hasPatientBillingAccess ? "CASE WHEN payment.payment_status = 'Paid' THEN payment.amount_paisa ELSE 0 END" : 'NULL'} AS amountPaidPaisa,
      ${hasPatientBillingAccess ? 'invoice.subtotal_paisa' : 'NULL'} AS invoiceSubtotalPaisa,
      ${hasPatientBillingAccess ? "CASE WHEN invoice.subtotal_paisa IS NULL THEN NULL ELSE invoice.subtotal_paisa - CASE WHEN payment.payment_status = 'Paid' THEN payment.amount_paisa ELSE 0 END END" : 'NULL'} AS invoiceBalancePaisa,
      ${['admin', 'manager'].includes(user.role) ? `(SELECT json_group_array(json_object('id', appointmentId, 'number', appointmentNumber, 'date', appointmentDate, 'time', appointmentTime, 'status', status, 'attendanceStatus', attendanceStatus))
        FROM (SELECT a.id AS appointmentId, ar.appointment_number AS appointmentNumber,
            a.appointment_date AS appointmentDate, a.appointment_time AS appointmentTime, a.status, a.attendance_status AS attendanceStatus
          FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id
          WHERE a.patient_id = p.id ORDER BY a.appointment_date DESC, a.appointment_time DESC))` : "'[]'"} AS appointmentOptionsJson,
      latest.appointmentDate AS lastVisit
      FROM patients p
      LEFT JOIN latest_patient_appointments latest ON latest.patientId = p.id AND latest.position = 1
      LEFT JOIN payments payment ON payment.appointment_id = latest.id
      LEFT JOIN invoices invoice ON invoice.appointment_id = latest.id
      ${patientRoleFilter} ORDER BY p.created_at DESC LIMIT 300`)
      .all(...(user.role === 'doctor' ? [user.id, user.id] : []));
    return { view, rows };
  }
  if (view === 'Membership requests') {
    const rows = await db.prepare(`SELECT p.id, p.name, p.phone, p.age,
      (SELECT ar.appointment_number FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id
        WHERE a.patient_id = p.id ORDER BY a.appointment_date DESC, a.appointment_time DESC LIMIT 1) AS appointmentNumber,
      (SELECT MAX(a.appointment_date) FROM appointments a WHERE a.patient_id = p.id) AS lastVisit,
      (SELECT COUNT(*) FROM appointments a WHERE a.patient_id = p.id) AS visitCount
      FROM patients p WHERE p.membership_id = '' AND EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = p.id)
      ORDER BY p.created_at DESC LIMIT 300`).all();
    return { view, rows };
  }
  if (view === 'Staff & shifts') {
    return { view, rows: await db.prepare("SELECT id, name, email, role, active, created_at AS joined FROM users WHERE email != 'former-staff@invalid.local' ORDER BY role, name").all() };
  }
  if (view === 'Inventory') {
    return { view, rows: await db.prepare('SELECT id, name, category, quantity, unit, reorder_at AS reorderAt FROM inventory_items ORDER BY category, name').all() };
  }
  if (view === 'Billing & expenses' || view === 'Receipts') {
    const canViewExpenses = user.role === 'admin';
    const receipts = await db.prepare(`SELECT pay.id, pay.appointment_id AS appointmentId, pay.amount_paisa AS amountPaisa,
      ${['admin', 'manager'].includes(user.role) ? 'pay.amount_manager_updated' : 'NULL'} AS amountManagerUpdated,
      pay.club_share_paisa AS clubSharePaisa, pay.payment_mode AS paymentMode, pay.payment_status AS paymentStatus, pay.created_at AS createdAt,
      p.name AS patient, a.appointment_date AS date, a.appointment_time AS time
      FROM payments pay JOIN appointments a ON a.id = pay.appointment_id JOIN patients p ON p.id = a.patient_id
      ORDER BY pay.created_at DESC LIMIT 200`).all();
    const expenses = canViewExpenses ? await db.prepare('SELECT id, category, description, amount_paisa AS amountPaisa, spent_on AS date FROM expenses ORDER BY spent_on DESC LIMIT 200').all() : [];
    const revenue = (await db.prepare("SELECT COALESCE(SUM(amount_paisa), 0) AS total FROM payments WHERE payment_status = 'Paid'").get()).total;
    if (!canViewExpenses) return { view, rows: receipts, expenses, summary: { revenuePaisa: revenue } };
    const expenseTotal = (await db.prepare('SELECT COALESCE(SUM(amount_paisa), 0) AS total FROM expenses').get()).total;
    return { view, rows: receipts, expenses, summary: { revenuePaisa: revenue, expensesPaisa: expenseTotal, netPaisa: revenue - expenseTotal } };
  }
  if (view === 'Daily tasks' || view === 'Follow-ups') {
    const doctorOnly = user.role === 'doctor';
    const rows = view === 'Follow-ups'
      ? await db.prepare(`SELECT a.id, ar.appointment_number AS appointmentNumber, COALESCE(NULLIF(p.membership_id, ''), 'Appointment #' || ar.appointment_number) AS membershipId,
          a.appointment_date AS date, a.appointment_time AS time, COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, p.id AS patientId, p.name, d.name AS doctor
        FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
        WHERE a.status != 'Cancelled' AND a.visit_type = 'Follow-up' AND a.appointment_date >= ?${doctorOnly ? ' AND a.doctor_id = ?' : ''}
        ORDER BY a.appointment_date, a.appointment_time LIMIT 200`).all(...(doctorOnly ? [today, user.id] : [today]))
      : await db.prepare('SELECT id, title, due_date AS date, status FROM clinic_tasks ORDER BY status != \'Completed\', due_date LIMIT 200').all();
    return { view, rows };
  }
  if (view === 'Clinical records' || view === 'Clinical notes' || view === 'Exercise plans') {
    const kind = view === 'Exercise plans' ? "AND n.treatment_plan != ''" : '';
    if (view === 'Clinical records') {
      const currentMonth = today.slice(0, 7);
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : currentMonth;
      const doctorFilter = user.role === 'doctor' ? ' AND a.doctor_id = ?' : '';
      const rows = await db.prepare(`SELECT a.id, a.patient_id AS patientId, p.name AS patient,
        COALESCE(NULLIF(p.membership_id, ''), 'Appointment #' || ar.appointment_number) AS membershipId,
        ar.appointment_number AS appointmentNumber, a.session_number AS sessionNumber, p.sessions_prescribed AS sessionsPrescribed,
        p.sessions_reception_updated AS sessionsReceptionUpdated,
        a.appointment_date AS recordDate, a.appointment_time AS time,
        a.visit_type AS visit, COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visitCategory,
        a.status, d.name AS doctor, COALESCE(n.note, '') AS note, COALESCE(n.treatment_plan, '') AS treatmentPlan,
        n.next_visit AS nextVisit, n.created_at AS createdAt
        FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
        JOIN appointment_references ar ON ar.appointment_id = a.id
        LEFT JOIN clinical_notes n ON n.id = (SELECT latest.id FROM clinical_notes latest
          WHERE latest.appointment_id = a.id ORDER BY latest.created_at DESC LIMIT 1)
        WHERE substr(a.appointment_date, 1, 7) = ? AND a.status != 'Cancelled'${doctorFilter}
        ORDER BY a.appointment_date DESC, a.appointment_time DESC`).all(...(user.role === 'doctor' ? [month, user.id] : [month]));
      const archives = user.role === 'admin'
        ? await db.prepare(`SELECT substr(a.appointment_date, 1, 7) AS month, COUNT(*) AS count
            FROM appointments a WHERE a.status != 'Cancelled'
            GROUP BY month HAVING month < ? ORDER BY month DESC`).all(currentMonth)
        : [];
      return { view, rows, month, currentMonth, archives };
    }
    const rows = await db.prepare(`SELECT n.id, n.patient_id AS patientId, p.name AS patient, p.membership_id AS membershipId,
      n.appointment_id AS appointmentId, ar.appointment_number AS appointmentNumber, n.note, n.treatment_plan AS treatmentPlan,
      n.next_visit AS nextVisit, n.created_at AS createdAt, d.name AS doctor
      FROM clinical_notes n JOIN patients p ON p.id = n.patient_id JOIN users d ON d.id = n.doctor_id
      LEFT JOIN appointment_references ar ON ar.appointment_id = n.appointment_id
      WHERE (? = 'admin' OR n.doctor_id = ?) ${kind}
      ORDER BY n.created_at DESC LIMIT 300`).all(user.role, user.id);
    return { view, rows };
  }
  if (view === 'Clinical archive') {
    const currentMonth = today.slice(0, 7);
    const rows = await db.prepare(`SELECT substr(appointment_date, 1, 7) AS month, COUNT(*) AS count
      FROM appointments WHERE status != 'Cancelled'
      GROUP BY month HAVING month < ? ORDER BY month DESC`).all(currentMonth);
    return { view, rows, currentMonth };
  }
  if (view === 'Reports & audit') {
    const rows = await db.prepare('SELECT l.action, l.entity_type AS entity, l.created_at AS createdAt, l.details_json AS detailsJson, u.name AS staff FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id ORDER BY l.created_at DESC LIMIT 200').all();
    const months = await db.prepare(`SELECT substr(appointment_date, 1, 7) AS month, COUNT(*) AS visits FROM appointments WHERE status != 'Cancelled' GROUP BY month ORDER BY month DESC LIMIT 12`).all();
    return { view, rows, months };
  }
  if (view === 'Compliance') {
    const notesColumn = user.role === 'gymkhana' ? '' : ', notes';
    return { view, rows: await db.prepare(`SELECT check_name AS checkName, status${notesColumn}, checked_on AS checkedOn FROM compliance_checks ORDER BY checked_on DESC, created_at DESC LIMIT 200`).all() };
  }
  if (view === 'Footfall') {
    const startDate = new Date(`${today}T00:00:00.000Z`);
    startDate.setUTCDate(startDate.getUTCDate() - 30);
    const startDateString = startDate.toISOString().slice(0, 10);
    const rows = await db.prepare(`SELECT a.appointment_date AS date, COUNT(*) AS visits,
      COALESCE(SUM(CASE WHEN pay.payment_status = 'Paid' THEN pay.amount_paisa ELSE 0 END), 0) AS revenuePaisa,
      COALESCE(SUM(pay.club_share_paisa), 0) AS clubSharePaisa
      FROM appointments a LEFT JOIN payments pay ON pay.appointment_id = a.id
      WHERE a.appointment_date BETWEEN ? AND ? AND a.status != 'Cancelled'
      GROUP BY a.appointment_date ORDER BY a.appointment_date DESC`).all(startDateString, today);
    const selectedMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : today.slice(0, 7);
    const detailRows = requestedDate || requestedMonth
      ? await db.prepare(`SELECT a.appointment_date AS date, ref.appointment_number AS appointmentNumber, a.session_number AS sessionNumber,
          p.name, COALESCE(NULLIF(p.membership_id, ''), 'Appointment #' || ref.appointment_number) AS membershipId,
          p.phone, p.age, p.condition AS issue, p.sessions_prescribed AS sessionsPrescribed,
          a.appointment_time AS time, a.status, COALESCE(pay.amount_paisa, 0) AS amountPaisa,
          COALESCE(pay.payment_status, 'Unpaid') AS paymentStatus, COALESCE(pay.club_share_paisa, 0) AS clubSharePaisa
        FROM appointments a JOIN patients p ON p.id = a.patient_id
        JOIN appointment_references ref ON ref.appointment_id = a.id
        LEFT JOIN payments pay ON pay.appointment_id = a.id
        WHERE ${requestedDate ? 'a.appointment_date = ?' : "substr(a.appointment_date, 1, 7) = ?"} AND a.status != 'Cancelled'
        ORDER BY a.appointment_date DESC, a.appointment_time, p.name LIMIT 2000`).all(requestedDate || selectedMonth)
      : null;
    return { view, rows, detailRows, detailDate: requestedDate || null, detailMonth: requestedMonth ? selectedMonth : null, summary: { visitsMonth: (await db.prepare("SELECT COUNT(*) AS count FROM appointments WHERE substr(appointment_date, 1, 7) = ? AND status != 'Cancelled'").get(today.slice(0, 7))).count } };
  }
  if (view === 'Operating hours') {
    return { view, rows: [{ day: 'Monday–Saturday', hours: '14:00–22:00', adherence: 'Tracked from appointments' }, { day: 'Sunday', hours: 'Closed', adherence: 'Scheduled closure' }] };
  }
  return { view, rows: [] };
}

async function buildMonthlyFootfallWorkbook(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const startDate = `${month}-01`;
  const endDate = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
  const visits = await db.prepare(`WITH present_visits AS (
      SELECT a.id, a.appointment_date AS visitDate, a.appointment_time AS visitTime,
        a.package_id AS packageId, p.name AS patientName,
        COALESCE(NULLIF(p.membership_id, ''), 'Appointment #' || ar.appointment_number) AS membershipId,
        ar.appointment_number AS appointmentNumber,
        pkg.package_type AS packageType, pkg.purchase_date AS purchaseDate,
        pkg.sessions_total AS sessionsTotal, pkg.patient_fee_paisa AS patientFeePaisa,
        pkg.clinic_share_paisa AS clinicSharePaisa, pkg.club_share_paisa AS clubSharePaisa,
        ROW_NUMBER() OVER (PARTITION BY a.package_id
          ORDER BY a.appointment_date, a.appointment_time, a.created_at, a.id) AS packageSession,
        (SELECT n.note FROM clinical_notes n WHERE n.appointment_id = a.id
          ORDER BY n.created_at DESC, n.id DESC LIMIT 1) AS sessionNote,
        (SELECT n.treatment_plan FROM clinical_notes n WHERE n.appointment_id = a.id
          ORDER BY n.created_at DESC, n.id DESC LIMIT 1) AS treatmentPlan
      FROM appointments a
      JOIN patients p ON p.id = a.patient_id
      JOIN appointment_references ar ON ar.appointment_id = a.id
      LEFT JOIN patient_packages pkg ON pkg.id = a.package_id
      WHERE a.attendance_status = 'Present' AND a.status != 'Cancelled'
    )
    SELECT * FROM present_visits WHERE visitDate >= ? AND visitDate < ?
    ORDER BY visitDate, visitTime, patientName, appointmentNumber`).all(startDate, endDate);

  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'HOPR Clinic Desk';
  workbook.subject = `Gymkhana monthly visit and club-share report for ${month}`;
  workbook.created = new Date();

  const visitSheet = workbook.addWorksheet('Visit Details');
  visitSheet.columns = [
    { header: 'Visit date', key: 'visitDate', width: 14 },
    { header: 'Appointment ID', key: 'appointmentNumber', width: 16 },
    { header: 'Patient name', key: 'patientName', width: 26 },
    { header: 'Membership number', key: 'membershipId', width: 24 },
    { header: 'Package', key: 'packageType', width: 24 },
    { header: 'Package purchase date', key: 'purchaseDate', width: 22 },
    { header: 'Session availed', key: 'sessionAvailed', width: 17 },
    { header: 'Session note', key: 'sessionNote', width: 48 },
    { header: 'Treatment plan', key: 'treatmentPlan', width: 48 },
    { header: 'Patient fee (Rs)', key: 'patientFee', width: 18 },
    { header: 'Clinic share (Rs)', key: 'clinicShare', width: 18 },
    { header: 'Club share (Rs)', key: 'clubShare', width: 18 }
  ];
  visitSheet.views = [{ state: 'frozen', ySplit: 1 }];
  visitSheet.autoFilter = { from: 'A1', to: 'L1' };
  const dailyTotals = new Map();
  for (const visit of visits) {
    const sessionsTotal = Number(visit.sessionsTotal) || 0;
    const sessionNumber = Number(visit.packageSession) || 0;
    const hasPackage = Boolean(visit.packageId && sessionsTotal && sessionNumber);
    const patientFeePaisa = hasPackage ? packageSessionAmount(visit.patientFeePaisa, sessionsTotal, sessionNumber) : 0;
    const clinicSharePaisa = hasPackage ? packageSessionAmount(visit.clinicSharePaisa, sessionsTotal, sessionNumber) : 0;
    const clubSharePaisa = hasPackage ? packageSessionAmount(visit.clubSharePaisa, sessionsTotal, sessionNumber) : 0;
    visitSheet.addRow({
      visitDate: visit.visitDate,
      appointmentNumber: visit.appointmentNumber,
      patientName: visit.patientName,
      membershipId: visit.membershipId,
      packageType: visit.packageType || 'No package recorded',
      purchaseDate: visit.purchaseDate || '',
      sessionAvailed: hasPackage ? `${sessionNumber} of ${sessionsTotal}` : '',
      sessionNote: visit.sessionNote || '',
      treatmentPlan: visit.treatmentPlan || '',
      patientFee: patientFeePaisa / 100,
      clinicShare: clinicSharePaisa / 100,
      clubShare: clubSharePaisa / 100
    });
    const totals = dailyTotals.get(visit.visitDate) || { visits: 0, patientFeePaisa: 0, clinicSharePaisa: 0, clubSharePaisa: 0 };
    totals.visits += 1;
    totals.patientFeePaisa += patientFeePaisa;
    totals.clinicSharePaisa += clinicSharePaisa;
    totals.clubSharePaisa += clubSharePaisa;
    dailyTotals.set(visit.visitDate, totals);
  }
  visitSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  visitSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF062A4D' } };
  for (const row of visitSheet.getRows(2, visits.length) || []) {
    row.getCell(10).numFmt = '"Rs" #,##0.00';
    row.getCell(11).numFmt = '"Rs" #,##0.00';
    row.getCell(12).numFmt = '"Rs" #,##0.00';
  }

  const dailySheet = workbook.addWorksheet('Daily Totals');
  dailySheet.columns = [
    { header: 'Visit date', key: 'visitDate', width: 16 },
    { header: 'Attended visits', key: 'visits', width: 18 },
    { header: 'Patient fee total (Rs)', key: 'patientFee', width: 24 },
    { header: 'Clinic share total (Rs)', key: 'clinicShare', width: 24 },
    { header: 'Club share total (Rs)', key: 'clubShare', width: 24 }
  ];
  dailySheet.views = [{ state: 'frozen', ySplit: 1 }];
  let grandPatientFee = 0;
  let grandClinicShare = 0;
  let grandClubShare = 0;
  for (const [visitDate, totals] of dailyTotals) {
    dailySheet.addRow({
      visitDate,
      visits: totals.visits,
      patientFee: totals.patientFeePaisa / 100,
      clinicShare: totals.clinicSharePaisa / 100,
      clubShare: totals.clubSharePaisa / 100
    });
    grandPatientFee += totals.patientFeePaisa;
    grandClinicShare += totals.clinicSharePaisa;
    grandClubShare += totals.clubSharePaisa;
  }
  dailySheet.addRow({
    visitDate: 'Grand total',
    visits: visits.length,
    patientFee: grandPatientFee / 100,
    clinicShare: grandClinicShare / 100,
    clubShare: grandClubShare / 100
  });
  dailySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  dailySheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF062A4D' } };
  dailySheet.getRow(dailySheet.rowCount).font = { bold: true };
  for (const row of dailySheet.getRows(2, dailySheet.rowCount - 1) || []) {
    row.getCell(3).numFmt = '"Rs" #,##0.00';
    row.getCell(4).numFmt = '"Rs" #,##0.00';
    row.getCell(5).numFmt = '"Rs" #,##0.00';
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function contentSecurityHeaders() {
  return {
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' https://vercel.live https://*.vercel.live; img-src 'self' data:; connect-src 'self' https://vercel.live https://*.vercel.live wss://*.vercel.live; frame-src 'self' https://vercel.live https://*.vercel.live; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  };
}

async function routeApi(request, response, url) {
  if (['POST', 'PATCH', 'DELETE'].includes(request.method)) assertSameOrigin(request);
  await cleanupExpiredPatientHistoryImports();

  if (url.pathname === '/api/assessment-word' && ['GET', 'HEAD'].includes(request.method)) {
    const token = url.searchParams.get('token') || '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return sendJson(response, 404, { error: 'Word document link is invalid or expired.' });
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const documentLink = await db.prepare('SELECT appointment_id AS appointmentId, expires_at AS expiresAt FROM assessment_document_links WHERE token_hash = ?').get(tokenHash);
    if (!documentLink || documentLink.expiresAt <= Date.now()) return sendJson(response, 404, { error: 'Word document link is invalid or expired.' });
    const appointment = await getAssessmentAppointment(documentLink.appointmentId);
    const savedAssessment = appointment && appointment.visit === 'New patient'
      ? await db.prepare('SELECT assessment_json AS assessmentJson FROM patient_assessments WHERE appointment_id = ?').get(appointment.id)
      : null;
    if (!appointment || !savedAssessment) return sendJson(response, 404, { error: 'Assessment not found.' });
    const document = await generateAssessmentDocx(savedAssessmentAnswers(savedAssessment.assessmentJson, appointment));
    response.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="assessment-${appointment.appointmentNumber}.docx"`,
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff'
    });
    return response.end(request.method === 'HEAD' ? undefined : document);
  }

  if (url.pathname === '/api/setup-status' && request.method === 'GET') {
    const adminExists = Boolean(await db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get());
    const setupRequired = !adminExists && process.env.NODE_ENV !== 'production';
    if (process.env.VERCEL) {
      console.info('[pms-setup-status]', {
        outcome: 'ok',
        adminExists,
        setupRequired,
        database: tursoDatabaseUrl ? 'turso' : 'local'
      });
    }
    return sendJson(response, 200, { setupRequired });
  }

  if (url.pathname === '/api/setup' && request.method === 'POST') {
    if (process.env.NODE_ENV === 'production') return sendJson(response, 404, { error: 'Not found.' });
    const body = await jsonBody(request, 3000);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 160) : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email.includes('@') || !name || password.length < 14) return sendJson(response, 400, { error: 'Enter your name, a valid email and a password of at least 14 characters.' });
    const id = makeId('usr');
    const salt = crypto.randomBytes(16).toString('hex');
    try {
      await db.exec('BEGIN IMMEDIATE');
      if (await db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get()) {
        await db.exec('ROLLBACK');
        return sendJson(response, 409, { error: 'Initial setup has already been completed.' });
      }
      await db.prepare('INSERT INTO users (id, email, name, role, password_hash, password_salt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, email, name, 'admin', passwordDigest(password, salt), salt);
      await audit(id, 'bootstrap', 'user', id);
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendJson(response, 409, { error: 'An account with that email already exists.' });
      throw error;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + sessionHours * 60 * 60 * 1000;
    await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(crypto.createHash('sha256').update(token).digest('hex'), id, expiresAt);
    return sendJson(response, 201, { user: { id, email, name, role: 'admin', roleLabel: labels.admin } }, {
      'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionHours * 60 * 60}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`
    });
  }

  if (url.pathname === '/api/login' && request.method === 'POST') {
    const key = await limitLogin(request);
    const body = await jsonBody(request, 2000);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 160) : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const user = await db.prepare('SELECT id, email, name, role, password_hash, password_salt, active FROM users WHERE email = ?').get(email);
    const candidate = passwordDigest(password.slice(0, 256), user?.password_salt || 'invalid-account-salt');
    const valid = Boolean(user && crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(user.password_hash, 'hex')));
    if (!valid) {
      if (process.env.VERCEL) {
        console.warn('[pms-login-rejected]', {
          reason: user ? 'password_mismatch' : 'account_not_found',
          accountFingerprint: crypto.createHash('sha256').update(email).digest('hex').slice(0, 12)
        });
      }
      await recordLoginFailure(key);
      return sendJson(response, 401, { error: 'Email or password is incorrect.' });
    }
    await db.prepare('DELETE FROM login_failures WHERE address_hash = ?').run(key);
    await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    if (!user.active) return sendJson(response, 403, { error: 'Account restricted. Please contact your admin.' });
    const token = crypto.randomBytes(32).toString('base64url');
    const digest = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = Date.now() + sessionHours * 60 * 60 * 1000;
    await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(digest, user.id, expiresAt);
    await audit(user.id, 'login', 'session');
    return sendJson(response, 200, { user: { id: user.id, email: user.email, name: user.name, role: user.role, roleLabel: labels[user.role] } }, {
      'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionHours * 60 * 60}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`
    });
  }

  if (url.pathname === '/api/logout' && request.method === 'POST') {
    const token = parseCookies(request.headers.cookie)[cookieName];
    if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?')
      .run(crypto.createHash('sha256').update(token).digest('hex'));
    return sendJson(response, 200, { ok: true }, { 'Set-Cookie': `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${process.env.NODE_ENV === 'production' ? '; Secure' : ''}` });
  }

  const user = await getUser(request);
  const assessmentWordLinkMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)\/assessment\/word-link$/);
  if (assessmentWordLinkMatch && request.method === 'POST') {
    if (!user) return sendJson(response, 401, { error: 'Authentication required.' });
    if (!requireRole(user, ['admin', 'manager', 'doctor'])) return sendJson(response, 403, { error: 'Patient assessments are not available to your role.' });
    const appointment = await getAssessmentAppointment(assessmentWordLinkMatch[1]);
    if (!appointment || appointment.visit !== 'New patient') return sendJson(response, 404, { error: 'New-patient appointment not found.' });
    const savedAssessment = await db.prepare('SELECT submitted_by AS submittedBy FROM patient_assessments WHERE appointment_id = ?').get(appointment.id);
    if (!savedAssessment) return sendJson(response, 404, { error: 'This assessment has not been saved yet.' });
    if (user.role === 'doctor' && appointment.doctorId !== user.id && savedAssessment.submittedBy !== user.id) {
      return sendJson(response, 404, { error: 'Appointment not found in your assigned caseload.' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000;
    await db.prepare('DELETE FROM assessment_document_links WHERE expires_at <= ?').run(Date.now());
    await db.prepare('INSERT INTO assessment_document_links (token_hash, appointment_id, expires_at) VALUES (?, ?, ?)')
      .run(tokenHash, appointment.id, expiresAt);
    return sendJson(response, 200, { url: `/api/assessment-word?token=${encodeURIComponent(token)}` }, {
      'Referrer-Policy': 'no-referrer'
    });
  }
  if (url.pathname === '/api/session' && request.method === 'GET') {
    if (!user) return sendJson(response, 401, { error: 'Authentication required.' });
    return sendJson(response, 200, { user: { id: user.id, email: user.email, name: user.name, role: user.role, roleLabel: labels[user.role] } });
  }
  if (!user) return sendJson(response, 401, { error: 'Authentication required.' });

  if (url.pathname === '/api/admin/clear-data' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can clear clinic data.' });
    const body = await jsonBody(request, 1000);
    if (body.confirmation !== 'CLEAR ALL DATA') {
      return sendJson(response, 400, { error: 'Type CLEAR ALL DATA to confirm this permanent deletion.' });
    }
    const result = await clearClinicTables(db);
    console.info('[pms-clinic-data-cleared]', {
      accountCount: result.accountsPreserved,
      deletedRows: Object.values(result.counts).reduce((total, count) => total + count, 0)
    });
    return sendJson(response, 200, { ok: true, ...result }, {
      'Set-Cookie': `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`
    });
  }

  if (url.pathname === '/api/change-password' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can change passwords.' });
    const body = await jsonBody(request, 2000);
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (currentPassword.length > 256 || newPassword.length < 14 || newPassword.length > 256) {
      return sendJson(response, 400, { error: 'Enter your current password and a new password of 14 to 256 characters.' });
    }
    const account = await db.prepare('SELECT password_hash, password_salt FROM users WHERE id = ?').get(user.id);
    const currentHash = passwordDigest(currentPassword, account.password_salt);
    if (!crypto.timingSafeEqual(Buffer.from(currentHash, 'hex'), Buffer.from(account.password_hash, 'hex'))) {
      return sendJson(response, 403, { error: 'Current password is incorrect.' });
    }
    const reusedHash = passwordDigest(newPassword, account.password_salt);
    if (crypto.timingSafeEqual(Buffer.from(reusedHash, 'hex'), Buffer.from(account.password_hash, 'hex'))) {
      return sendJson(response, 400, { error: 'Choose a new password different from your current password.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    await db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
      .run(passwordDigest(newPassword, salt), salt, user.id);
    const currentToken = parseCookies(request.headers.cookie)[cookieName];
    const currentDigest = crypto.createHash('sha256').update(currentToken).digest('hex');
    await db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(user.id, currentDigest);
    await audit(user.id, 'password_change', 'user', user.id);
    return sendJson(response, 200, { ok: true });
  }

  const staffPasswordMatch = url.pathname.match(/^\/api\/users\/([A-Za-z0-9_-]+)\/password$/);
  if (staffPasswordMatch && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can reset staff passwords.' });
    const target = await db.prepare('SELECT id, role FROM users WHERE id = ? AND email != ?')
      .get(staffPasswordMatch[1], 'former-staff@invalid.local');
    if (!target) return sendJson(response, 404, { error: 'Staff account not found.' });
    if (target.role === 'admin' || target.id === user.id) {
      return sendJson(response, 400, { error: 'Use Change password to update your own administrator password.' });
    }
    const body = await jsonBody(request, 1000);
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (newPassword.length < 14 || newPassword.length > 256) {
      return sendJson(response, 400, { error: 'New password must contain 14 to 256 characters.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    await db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?')
      .run(passwordDigest(newPassword, salt), salt, target.id);
    await revokeUserSessions(target.id);
    await audit(user.id, 'staff_password_reset', 'user', target.id);
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/patient-history/import/xlsx/start' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can replace patient history.' });
    const body = await jsonBody(request, 3000);
    const expectedBytes = Number(body.expectedBytes);
    if (!Number.isInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > 20 * 1024 * 1024) {
      return sendJson(response, 400, { error: 'Choose an XLSX workbook smaller than 20 MB.' });
    }
    const rawFilename = typeof body.sourceFilename === 'string' ? body.sourceFilename : '';
    const sourceFilename = path.basename(rawFilename.replace(/\\/g, '/')).slice(0, 160);
    if (!/\.xlsx$/i.test(sourceFilename)) return sendJson(response, 400, { error: 'Choose an .xlsx workbook.' });
    const importId = makeId('history_import');
    try {
      await db.exec('BEGIN IMMEDIATE');
      const expiredSessions = await db.prepare(`SELECT id FROM patient_history_import_sessions
        WHERE created_at < datetime('now', '-1 day')`).all();
      for (const session of expiredSessions) {
        await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_staging WHERE import_id = ?').run(session.id);
      }
      await db.prepare("DELETE FROM patient_history_import_sessions WHERE created_at < datetime('now', '-1 day')").run();
      const activeImport = await db.prepare(`SELECT id FROM patient_history_import_sessions
        WHERE created_by = ? AND created_at >= datetime('now', '-1 day') LIMIT 1`).get(user.id);
      if (activeImport) {
        await db.exec('ROLLBACK');
        return sendJson(response, 409, { error: 'A patient history import is already in progress.' });
      }
      await db.prepare(`INSERT INTO patient_history_import_sessions
        (id, source_filename, expected_count, created_by) VALUES (?, ?, 1, ?)`)
        .run(importId, sourceFilename, user.id);
      await db.prepare(`INSERT INTO patient_history_import_file_uploads
        (import_id, expected_bytes) VALUES (?, ?)`).run(importId, expectedBytes);
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 201, { importId, chunkSize: 512 * 1024 });
  }

  if (url.pathname === '/api/patient-history/import/xlsx/chunk' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can replace patient history.' });
    if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/octet-stream')) {
      return sendJson(response, 415, { error: 'XLSX upload chunks must use application/octet-stream.' });
    }
    const importId = url.searchParams.get('importId') || '';
    const chunkNumber = Number(url.searchParams.get('chunk'));
    if (!importId || !Number.isInteger(chunkNumber) || chunkNumber < 0) {
      return sendJson(response, 400, { error: 'Invalid XLSX upload chunk.' });
    }
    const chunk = await binaryBody(request, 512 * 1024);
    if (!chunk.length) return sendJson(response, 400, { error: 'XLSX upload chunks cannot be empty.' });
    try {
      await db.exec('BEGIN IMMEDIATE');
      const upload = await db.prepare(`SELECT u.expected_bytes AS expectedBytes, u.received_bytes AS receivedBytes,
        u.next_chunk AS nextChunk FROM patient_history_import_file_uploads u
        JOIN patient_history_import_sessions s ON s.id = u.import_id
        WHERE u.import_id = ? AND s.created_by = ?`).get(importId, user.id);
      if (!upload) {
        await db.exec('ROLLBACK');
        return sendJson(response, 404, { error: 'XLSX upload session not found.' });
      }
      if (chunkNumber !== Number(upload.nextChunk)) {
        await db.exec('ROLLBACK');
        return sendJson(response, 409, { error: 'XLSX upload chunks must be sent in order.' });
      }
      if (Number(upload.receivedBytes) + chunk.length > Number(upload.expectedBytes)) {
        await db.exec('ROLLBACK');
        return sendJson(response, 400, { error: 'XLSX upload exceeds its declared file size.' });
      }
      await db.prepare(`INSERT INTO patient_history_import_file_chunks
        (import_id, chunk_number, chunk_data) VALUES (?, ?, ?)`).run(importId, chunkNumber, chunk);
      const receivedBytes = Number(upload.receivedBytes) + chunk.length;
      await db.prepare(`UPDATE patient_history_import_file_uploads
        SET received_bytes = ?, next_chunk = next_chunk + 1 WHERE import_id = ?`)
        .run(receivedBytes, importId);
      await db.exec('COMMIT');
      return sendJson(response, 200, { receivedBytes, expectedBytes: Number(upload.expectedBytes) });
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
  }

  if (url.pathname === '/api/patient-history/import/xlsx/prepare' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can replace patient history.' });
    const body = await jsonBody(request, 2000);
    const importId = typeof body.importId === 'string' ? body.importId : '';
    if (!importId) return sendJson(response, 400, { error: 'XLSX upload ID is required.' });
    const session = await db.prepare(`SELECT s.source_filename AS sourceFilename, u.expected_bytes AS expectedBytes,
      u.received_bytes AS receivedBytes, u.next_chunk AS nextChunk
      FROM patient_history_import_sessions s
      JOIN patient_history_import_file_uploads u ON u.import_id = s.id
      WHERE s.id = ? AND s.created_by = ?`).get(importId, user.id);
    if (!session) return sendJson(response, 404, { error: 'XLSX upload session not found.' });
    const chunks = await db.prepare(`SELECT chunk_data AS chunkData FROM patient_history_import_file_chunks
      WHERE import_id = ? ORDER BY chunk_number`).all(importId);
    if (Number(session.receivedBytes) !== Number(session.expectedBytes) || chunks.length !== Number(session.nextChunk)) {
      return sendJson(response, 409, { error: 'The XLSX workbook upload is incomplete.' });
    }
    const workbookBytes = Buffer.concat(chunks.map(row => Buffer.from(row.chunkData)));
    if (workbookBytes.length !== Number(session.expectedBytes)) {
      return sendJson(response, 409, { error: 'The XLSX workbook upload is incomplete.' });
    }
    let payload;
    try {
      payload = await parsePatientWorkbook(workbookBytes, session.sourceFilename);
      if (payload.records.length < 1 || payload.records.length > 20000) {
        throw Object.assign(new Error('The workbook must contain between 1 and 20,000 patient-history rows.'), { status: 400 });
      }
      payload.records.forEach(validateImportedHistoryRecord);
      if (Buffer.byteLength(JSON.stringify(payload)) > 4 * 1024 * 1024) {
        throw Object.assign(new Error('The workbook expands to too much import data for a safe upload.'), { status: 400 });
      }
    } catch (error) {
      await db.exec('BEGIN IMMEDIATE');
      try {
        await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(importId);
        await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(importId);
        await db.prepare('DELETE FROM patient_history_import_sessions WHERE id = ? AND created_by = ?').run(importId, user.id);
        await db.exec('COMMIT');
      } catch (cleanupError) {
        if (db.isTransaction) await db.exec('ROLLBACK');
        throw cleanupError;
      }
      if (error.status === 400) throw error;
      throw Object.assign(new Error('Could not read the selected .xlsx workbook. Please choose the original Excel file.'), { status: 400 });
    }
    try {
      await db.exec('BEGIN IMMEDIATE');
      const currentSession = await db.prepare(`SELECT id FROM patient_history_import_sessions
        WHERE id = ? AND created_by = ?`).get(importId, user.id);
      if (!currentSession) {
        await db.exec('ROLLBACK');
        return sendJson(response, 404, { error: 'XLSX upload session not found.' });
      }
      await db.prepare('UPDATE patient_history_import_sessions SET expected_count = ? WHERE id = ?')
        .run(payload.records.length, importId);
      await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(importId);
      await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(importId);
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 200, payload);
  }

  if (url.pathname === '/api/patient-history/import/restore' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can restore patient history.' });
    const result = await restorePatientHistoryBackup(user.id);
    return sendJson(response, 200, result);
  }

  if (url.pathname === '/api/patient-history/import/start' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can replace patient history.' });
    const body = await jsonBody(request, 3000);
    const expectedCount = Number(body.expectedCount);
    if (!Number.isInteger(expectedCount) || expectedCount < 1 || expectedCount > 20000) {
      return sendJson(response, 400, { error: 'The import must contain between 1 and 20,000 records.' });
    }
    const rawFilename = typeof body.sourceFilename === 'string' ? body.sourceFilename : 'patient-history-import.json';
    const sourceFilename = path.basename(rawFilename.replace(/\\/g, '/')).slice(0, 160) || 'patient-history-import.json';
    const importId = makeId('history_import');
    try {
      await db.exec('BEGIN IMMEDIATE');
      const expiredSessions = await db.prepare(`SELECT id FROM patient_history_import_sessions
        WHERE created_at < datetime('now', '-1 day')`).all();
      for (const session of expiredSessions) {
        await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_staging WHERE import_id = ?').run(session.id);
      }
      await db.prepare("DELETE FROM patient_history_import_sessions WHERE created_at < datetime('now', '-1 day')").run();
      const activeImport = await db.prepare(`SELECT id FROM patient_history_import_sessions
        WHERE created_by = ? AND created_at >= datetime('now', '-1 day') LIMIT 1`).get(user.id);
      if (activeImport) {
        await db.exec('ROLLBACK');
        return sendJson(response, 409, { error: 'A patient history import is already in progress.' });
      }
      await db.prepare(`INSERT INTO patient_history_import_sessions
        (id, source_filename, expected_count, created_by) VALUES (?, ?, ?, ?)`)
        .run(importId, sourceFilename, expectedCount, user.id);
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 201, { importId, expectedCount });
  }

  if (url.pathname === '/api/patient-history/import/chunk' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can replace patient history.' });
    const body = await jsonBody(request, 700000);
    const importId = typeof body.importId === 'string' ? body.importId : '';
    const startIndex = Number(body.startIndex);
    const records = body.records;
    if (!importId || !Number.isInteger(startIndex) || startIndex < 0 || !Array.isArray(records) || records.length < 1 || records.length > 100) {
      return sendJson(response, 400, { error: 'Invalid patient history import chunk.' });
    }
    const session = await db.prepare(`SELECT expected_count FROM patient_history_import_sessions
      WHERE id = ? AND created_by = ?`).get(importId, user.id);
    if (!session) return sendJson(response, 404, { error: 'Patient history import session not found.' });
    if (startIndex + records.length > Number(session.expected_count)) {
      return sendJson(response, 400, { error: 'Import chunk exceeds the declared record count.' });
    }
    const currentCount = Number((await db.prepare(`SELECT COUNT(*) AS count FROM patient_history_import_staging
      WHERE import_id = ?`).get(importId)).count);
    if (startIndex > currentCount) return sendJson(response, 409, { error: 'Import chunks must be sent in order.' });
    const normalizedRecords = records.map(validateImportedHistoryRecord);
    await db.batch(normalizedRecords.map((record, index) => ({
      sql: `INSERT OR IGNORE INTO patient_history_import_staging
        (import_id, record_number, record_date, record_type, source_sheet, source_row,
         patient_name, contact, membership_id, time_value, doctor, fields_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        importId, startIndex + index, record.recordDate, record.recordType, record.sourceSheet,
        record.sourceRow, record.patientName, record.contact, record.membershipId, record.time,
        record.doctor, record.fieldsJson
      ]
    })));
    const stagedCount = Number((await db.prepare(`SELECT COUNT(*) AS count FROM patient_history_import_staging
      WHERE import_id = ?`).get(importId)).count);
    await db.prepare('UPDATE patient_history_import_sessions SET staged_count = ? WHERE id = ? AND created_by = ?')
      .run(stagedCount, importId, user.id);
    return sendJson(response, 200, { stagedCount, expectedCount: Number(session.expected_count) });
  }

  if (url.pathname === '/api/patient-history/import/cancel' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can cancel patient history imports.' });
    const body = await jsonBody(request, 2000);
    const importId = typeof body.importId === 'string' ? body.importId : '';
    if (!importId) return sendJson(response, 400, { error: 'Patient history import ID is required.' });
    const session = await db.prepare('SELECT id FROM patient_history_import_sessions WHERE id = ? AND created_by = ?')
      .get(importId, user.id);
    if (!session) return sendJson(response, 404, { error: 'Patient history import session not found.' });
    await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(importId);
    await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(importId);
    const result = await db.prepare('DELETE FROM patient_history_import_sessions WHERE id = ? AND created_by = ?')
      .run(importId, user.id);
    if (!result.changes) return sendJson(response, 404, { error: 'Patient history import session not found.' });
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/patient-history/import/cancel-active' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can cancel patient history imports.' });
    try {
      await db.exec('BEGIN IMMEDIATE');
      const sessions = await db.prepare(`SELECT id, staged_count FROM patient_history_import_sessions
        WHERE created_by = ? AND created_at >= datetime('now', '-1 day')`).all(user.id);
      if (!sessions.length) {
        await db.exec('COMMIT');
        return sendJson(response, 404, { error: 'No unfinished patient history import was found.' });
      }
      for (const session of sessions) {
        await db.prepare('DELETE FROM patient_history_import_file_chunks WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_file_uploads WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_staging WHERE import_id = ?').run(session.id);
        await db.prepare('DELETE FROM patient_history_import_sessions WHERE id = ? AND created_by = ?')
          .run(session.id, user.id);
      }
      await db.exec('COMMIT');
      return sendJson(response, 200, {
        ok: true,
        discardedSessions: sessions.length,
        discardedRecords: sessions.reduce((count, session) => count + Number(session.staged_count), 0)
      });
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
  }

  if (url.pathname === '/api/patient-history/import/complete' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can replace patient history.' });
    const body = await jsonBody(request, 2000);
    const importId = typeof body.importId === 'string' ? body.importId : '';
    if (!importId) return sendJson(response, 400, { error: 'Patient history import ID is required.' });
    const session = await db.prepare(`SELECT source_filename, expected_count FROM patient_history_import_sessions
      WHERE id = ? AND created_by = ?`).get(importId, user.id);
    if (!session) return sendJson(response, 404, { error: 'Patient history import session not found.' });
    const stagedCount = Number((await db.prepare(`SELECT COUNT(*) AS count FROM patient_history_import_staging
      WHERE import_id = ?`).get(importId)).count);
    if (stagedCount !== Number(session.expected_count)) {
      return sendJson(response, 409, { error: `Expected ${session.expected_count} records but received ${stagedCount}.` });
    }

    let importedRange;
    try {
      await db.exec('BEGIN IMMEDIATE');
      const currentSession = await db.prepare(`SELECT source_filename, expected_count FROM patient_history_import_sessions
        WHERE id = ? AND created_by = ?`).get(importId, user.id);
      const currentCount = Number((await db.prepare(`SELECT COUNT(*) AS count FROM patient_history_import_staging
        WHERE import_id = ?`).get(importId)).count);
      if (!currentSession || currentCount !== Number(currentSession.expected_count)) {
        throw Object.assign(new Error('Import staging changed before replacement; no patient data was changed.'), { status: 409 });
      }
      const range = await db.prepare(`SELECT MIN(record_date) AS dateMin, MAX(record_date) AS dateMax
        FROM patient_history_import_staging WHERE import_id = ?`).get(importId);
      await backupPatientHistory(importId, currentSession.source_filename, user.id);
      await clearActivePatientHistory();
      await db.prepare(`INSERT INTO historical_patient_records
        (id, record_date, record_type, source_sheet, source_row, patient_name, contact,
         membership_id, time_value, doctor, fields_json)
        SELECT ? || ':' || record_number, record_date, record_type, source_sheet, source_row,
          patient_name, contact, membership_id, time_value, doctor, fields_json
        FROM patient_history_import_staging WHERE import_id = ? ORDER BY record_number`)
        .run(importId, importId);
      const insertedCount = Number((await db.prepare(`SELECT COUNT(*) AS count FROM historical_patient_records`).get()).count);
      if (insertedCount !== currentCount) {
        throw new Error('Imported history count did not match the validated spreadsheet.');
      }
      await audit(user.id, 'patient_history_replaced', 'patient_history_import', importId, {
        importedRecords: currentCount,
        dateMin: range.dateMin || null,
        dateMax: range.dateMax || null,
        sourceFilename: currentSession.source_filename
      });
      await db.prepare('DELETE FROM patient_history_import_sessions WHERE id = ?').run(importId);
      await db.exec('COMMIT');
      importedRange = { ...range, recordCount: currentCount };
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 200, importedRange);
  }

  if (url.pathname === '/api/dashboard' && request.method === 'GET') {
    const requestedDate = url.searchParams.get('date');
    const selectedDate = isIsoDate(requestedDate) ? requestedDate : todayString();
    const mode = url.searchParams.get('mode') === 'week' ? 'week' : 'day';
    return sendJson(response, 200, await dashboard(user, selectedDate, mode, url.searchParams.get('includeUndated') === 'true'));
  }

  if (url.pathname === '/api/footfall/monthly-export' && request.method === 'GET') {
    if (!requireRole(user, ['admin', 'gymkhana'])) return sendJson(response, 403, { error: 'Monthly Gymkhana reports are not available to your role.' });
    const month = url.searchParams.get('month') || '';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return sendJson(response, 400, { error: 'Choose a valid report month.' });
    if (month >= todayString().slice(0, 7)) return sendJson(response, 400, { error: 'Monthly reports are available after the month closes.' });
    const workbook = await buildMonthlyFootfallWorkbook(month);
    response.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="hopr-gymkhana-${month}.xlsx"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    return response.end(workbook);
  }

  const memberHistoryMatch = url.pathname.match(/^\/api\/members\/([^/]+)$/);
  if (memberHistoryMatch && request.method === 'GET') {
    if (!requireRole(user, ['admin', 'manager', 'doctor'])) return sendJson(response, 403, { error: 'Member lookup is not available to your role.' });
    const membershipId = decodeURIComponent(memberHistoryMatch[1]).trim().slice(0, 64);
    const member = await db.prepare("SELECT id, membership_id AS membershipId, name, phone, age, sessions_prescribed AS sessionsPrescribed, sessions_reception_updated AS sessionsReceptionUpdated FROM patients WHERE membership_id = ? COLLATE NOCASE AND membership_source = 'gymkhana'").get(membershipId);
    if (!member) return sendJson(response, 404, { error: 'No Gymkhana member found with that membership ID.' });
    if (user.role === 'doctor' && !await db.prepare("SELECT 1 FROM appointments WHERE patient_id = ? AND doctor_id = ? AND status != 'Cancelled' LIMIT 1").get(member.id, user.id)) {
      return sendJson(response, 404, { error: 'Member not found in your assigned caseload.' });
    }
    const packages = ['admin', 'manager'].includes(user.role)
      ? await db.prepare(`SELECT activePackages.*,
          activePackages.sessionsTotal - activePackages.sessionsUsed AS sessionsRemaining
        FROM (
          SELECT pkg.id, pkg.package_type AS packageType, pkg.purchase_date AS purchaseDate,
            pkg.sessions_total AS sessionsTotal,
            COUNT(CASE WHEN a.attendance_status = 'Present' AND a.status != 'Cancelled' THEN a.id END) AS sessionsUsed
          FROM patient_packages pkg
          LEFT JOIN appointments a ON a.package_id = pkg.id
          WHERE pkg.patient_id = ?
          GROUP BY pkg.id
        ) activePackages
        WHERE activePackages.sessionsUsed < activePackages.sessionsTotal
        ORDER BY activePackages.purchaseDate, activePackages.id`).all(member.id)
      : [];
    const visits = await db.prepare(`SELECT a.id, ar.appointment_number AS appointmentNumber, a.appointment_date AS date,
      a.appointment_time AS time, COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, a.status, d.name AS doctor
      FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id JOIN users d ON d.id = a.doctor_id
      WHERE a.patient_id = ?${user.role === 'doctor' ? ' AND a.doctor_id = ?' : ''}
      ORDER BY a.appointment_date DESC, a.appointment_time DESC LIMIT 100`).all(...(user.role === 'doctor' ? [member.id, user.id] : [member.id]));
    const notes = ['admin', 'doctor'].includes(user.role)
      ? await db.prepare(`SELECT n.id, n.appointment_id AS appointmentId, ar.appointment_number AS appointmentNumber,
          n.note, n.treatment_plan AS treatmentPlan, n.next_visit AS nextVisit, n.created_at AS createdAt, d.name AS doctor
          FROM clinical_notes n JOIN users d ON d.id = n.doctor_id
          LEFT JOIN appointment_references ar ON ar.appointment_id = n.appointment_id
          WHERE n.patient_id = ?${user.role === 'doctor' ? ' AND n.doctor_id = ?' : ''}
          ORDER BY n.created_at DESC LIMIT 100`).all(...(user.role === 'doctor' ? [member.id, user.id] : [member.id]))
      : [];
    return sendJson(response, 200, { member, visitCount: visits.length, visits, notes, packages });
  }

  const appointmentLookupMatch = url.pathname.match(/^\/api\/appointment-lookup\/(\d+)$/);
  if (appointmentLookupMatch && request.method === 'GET') {
    if (!requireRole(user, ['admin', 'doctor'])) return sendJson(response, 403, { error: 'Appointment note lookup is limited to doctors and Head / Admin.' });
    const appointment = await db.prepare(`SELECT a.id, ar.appointment_number AS appointmentNumber, a.patient_id AS patientId,
      a.appointment_date AS date, a.appointment_time AS time, COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, a.status,
      p.name AS patient, p.membership_id AS membershipId, d.name AS doctor, a.doctor_id AS doctorId
      FROM appointment_references ar JOIN appointments a ON a.id = ar.appointment_id
      JOIN patients p ON p.id = a.patient_id JOIN users d ON d.id = a.doctor_id
      WHERE ar.appointment_number = ?`).get(Number(appointmentLookupMatch[1]));
    if (!appointment || user.role === 'doctor' && appointment.doctorId !== user.id) return sendJson(response, 404, { error: 'Appointment not found in your assigned caseload.' });
    const notes = await db.prepare(`SELECT n.id, n.note, n.treatment_plan AS treatmentPlan, n.next_visit AS nextVisit,
      n.created_at AS createdAt, d.name AS doctor, ar.appointment_number AS appointmentNumber
      FROM clinical_notes n JOIN users d ON d.id = n.doctor_id
      LEFT JOIN appointment_references ar ON ar.appointment_id = n.appointment_id
      WHERE n.patient_id = ?${user.role === 'doctor' ? ' AND n.doctor_id = ?' : ''}
      ORDER BY n.created_at DESC LIMIT 100`).all(...(user.role === 'doctor' ? [appointment.patientId, user.id] : [appointment.patientId]));
    return sendJson(response, 200, { appointment, notes });
  }

  if (url.pathname === '/api/workspace' && request.method === 'GET') {
    const view = url.searchParams.get('view') || '';
    const requestedDate = url.searchParams.get('date') || '';
    const requestedMonth = url.searchParams.get('month') || '';
    if (view === 'Footfall' && requestedDate && !isIsoDate(requestedDate)) return sendJson(response, 400, { error: 'Choose a valid footfall date.' });
    if (view === 'Footfall' && requestedMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth)) return sendJson(response, 400, { error: 'Choose a valid month.' });
    if (view === 'Footfall' && requestedDate) {
      const startDate = new Date(`${todayString()}T00:00:00.000Z`);
      startDate.setUTCDate(startDate.getUTCDate() - 30);
      if (requestedDate < startDate.toISOString().slice(0, 10) || requestedDate > todayString()) {
        return sendJson(response, 400, { error: 'Choose a date from the last 30 days.' });
      }
    }
    const workspace = await getWorkspace(user, view, requestedMonth, requestedDate);
    return workspace ? sendJson(response, 200, workspace) : sendJson(response, 403, { error: 'This workspace is not available to your role.' });
  }

  const assessmentMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)\/assessment(\.(?:pdf|docx|preview|print))?$/);
  if (assessmentMatch && ['GET', 'PUT', 'POST'].includes(request.method)) {
    if (!requireRole(user, ['admin', 'manager', 'doctor'])) return sendJson(response, 403, { error: 'Patient assessments are not available to your role.' });
    if (assessmentMatch[2] && request.method !== 'GET') return sendJson(response, 405, { error: 'Assessment PDFs are read-only.' });
    const appointment = await db.prepare(`SELECT a.id, a.doctor_id AS doctorId, a.appointment_date AS appointmentDate,
      COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, ref.appointment_number AS appointmentNumber,
      p.name AS patientName, p.age, p.phone AS contactNumber, p.membership_id AS membershipId, p.condition
      FROM appointments a JOIN appointment_references ref ON ref.appointment_id = a.id
      JOIN patients p ON p.id = a.patient_id WHERE a.id = ?`).get(assessmentMatch[1]);
    if (!appointment || appointment.visit !== 'New patient') return sendJson(response, 404, { error: 'New-patient appointment not found.' });
    const savedAssessment = await db.prepare(`SELECT assessment_json AS assessmentJson, status, submitted_at AS submittedAt,
      submitted_by AS submittedBy, updated_at AS updatedAt FROM patient_assessments WHERE appointment_id = ?`).get(appointment.id);
    if (user.role === 'doctor' && appointment.doctorId !== user.id && savedAssessment?.submittedBy !== user.id) {
      return sendJson(response, 404, { error: 'Appointment not found in your assigned caseload.' });
    }
    if (assessmentMatch[2] === '.pdf' || assessmentMatch[2] === '.docx'
      || assessmentMatch[2] === '.preview' || assessmentMatch[2] === '.print') {
      if (!savedAssessment) return sendJson(response, 404, { error: 'This assessment has not been saved yet.' });
      const answers = savedAssessmentAnswers(savedAssessment.assessmentJson, appointment);
      if (assessmentMatch[2] === '.docx') {
        const document = await generateAssessmentDocx(answers);
        response.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition': `attachment; filename="assessment-${appointment.appointmentNumber}.docx"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        return response.end(document);
      }
      if (assessmentMatch[2] === '.preview' || assessmentMatch[2] === '.print') {
        const html = generateAssessmentHtml(appointment.appointmentNumber, answers, assessmentMatch[2] === '.print');
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        return response.end(html);
      }
      try {
        const pdf = await generateAssessmentPdf(appointment.appointmentNumber, answers);
        response.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="assessment-${appointment.appointmentNumber}.pdf"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        return response.end(pdf);
      } catch (error) {
        if (error instanceof Error && /WinAnsi|encode/i.test(error.message)) {
          return sendJson(response, 400, { error: 'The PDF template font cannot display one or more characters. Use English or supported Latin characters in this assessment.' });
        }
        throw error;
      }
    }
    if (request.method === 'GET') {
      return sendJson(response, 200, {
        appointment,
        status: savedAssessment?.status || 'Draft',
        submittedAt: savedAssessment?.submittedAt || null,
        hasAssessment: Boolean(savedAssessment),
        answers: savedAssessment ? savedAssessmentAnswers(savedAssessment.assessmentJson, appointment) : emptyAssessment(appointment, appointment.appointmentDate)
      });
    }
    if (request.method === 'POST' && (user.role !== 'doctor' || appointment.doctorId !== user.id)) {
      return sendJson(response, 403, { error: 'Only the assigned doctor may submit a patient assessment.' });
    }
    const body = await jsonBody(request, 262144);
    if (Object.keys(body).length !== 1 || !body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)
      || Object.keys(body.answers).some(key => !assessmentFieldNames.has(key))) {
      return sendJson(response, 400, { error: 'Submit only the defined patient assessment fields.' });
    }
    const answers = emptyAssessment(appointment, appointment.appointmentDate);
    for (const [key, value] of Object.entries(body.answers)) {
      if (typeof value !== 'string' || value.length > 8000) return sendJson(response, 400, { error: `Invalid assessment field: ${key}.` });
      answers[key] = value.trim();
    }
    if (!answers.patientName || !isIsoDate(answers.assessmentDate)) {
      return sendJson(response, 400, { error: 'Patient name and a valid assessment date are required.' });
    }
    if (answers.age && (!/^\d{1,3}$/.test(answers.age) || Number(answers.age) > 130)) {
      return sendJson(response, 400, { error: 'Age must be a whole number from 0 to 130.' });
    }
    if (answers.gender && !['Female', 'Male', 'Other', 'Prefer not to say'].includes(answers.gender)) {
      return sendJson(response, 400, { error: 'Choose a valid gender or leave it blank.' });
    }
    if (answers.painSeverity && (!/^(?:[0-9]|10)$/.test(answers.painSeverity))) {
      return sendJson(response, 400, { error: 'Pain severity must be a whole number from 0 to 10.' });
    }
    let pdf;
    try {
      pdf = await generateAssessmentPdf(appointment.appointmentNumber, answers);
    } catch (error) {
      if (error instanceof Error && /WinAnsi|encode/i.test(error.message)) {
        return sendJson(response, 400, { error: 'The PDF template font cannot display one or more characters. Use English or supported Latin characters in this assessment.' });
      }
      throw error;
    }
    const nextStatus = request.method === 'POST' ? 'Submitted' : savedAssessment?.status || 'Draft';
    await db.prepare(`INSERT INTO patient_assessments (appointment_id, assessment_json, status, submitted_at, submitted_by, updated_by)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(appointment_id) DO UPDATE SET assessment_json = excluded.assessment_json,
        status = excluded.status, submitted_at = COALESCE(patient_assessments.submitted_at, excluded.submitted_at),
        submitted_by = COALESCE(patient_assessments.submitted_by, excluded.submitted_by),
        updated_by = excluded.updated_by, updated_at = datetime('now')`)
      .run(appointment.id, JSON.stringify(answers), nextStatus,
        request.method === 'POST' ? new Date().toISOString() : null,
        request.method === 'POST' ? user.id : null, user.id);
    await audit(user.id, request.method === 'POST' ? 'patient_assessment_submitted' : 'patient_assessment_saved', 'appointment', appointment.id);
    return sendJson(response, 200, {
      ok: true,
      status: nextStatus,
      answers,
      pdfUrl: `/api/appointments/${encodeURIComponent(appointment.id)}/assessment.pdf`,
      documentUrl: `/api/appointments/${encodeURIComponent(appointment.id)}/assessment.docx`
    });
  }

  if (url.pathname === '/api/checkins' && request.method === 'POST') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'You cannot register patients.' });
    const body = await jsonBody(request);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 24) : '';
    const registrationMode = body.registrationMode === 'appointment' ? 'appointment' : 'membership';
    const membershipId = registrationMode === 'membership' && typeof body.membershipId === 'string' ? body.membershipId.trim().slice(0, 64) : '';
    const patientType = registrationMode === 'appointment' && typeof body.patientType === 'string' ? body.patientType.trim() : '';
    if (patientType.length > 80) return sendJson(response, 400, { error: 'Who must be 80 characters or fewer.' });
    const age = Number.isInteger(body.age) && body.age >= 0 && body.age <= 130 ? body.age : null;
    const condition = typeof body.condition === 'string' ? body.condition.trim().slice(0, 100) : '';
    const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : todayString();
    const time = typeof body.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.time) ? body.time : '';
    const visitType = body.visitType === 'Follow-up' ? 'Follow-up' : 'New patient';
    const visitCategory = body.visitType === 'Consultation' ? 'Consultation' : '';
    const doctorId = typeof body.doctorId === 'string' ? body.doctorId : '';
    const paymentMode = ['Cash', 'Online', 'POS', 'Unpaid'].includes(body.paymentMode) ? body.paymentMode : 'Unpaid';
    const paymentStatus = ['Paid', 'Unpaid'].includes(body.paymentStatus) ? body.paymentStatus : paymentMode === 'Unpaid' ? 'Unpaid' : 'Paid';
    const amountPaisa = Number.isSafeInteger(body.amountPaisa) && body.amountPaisa >= 0 ? body.amountPaisa : 0;
    const packageSelection = typeof body.packageSelection === 'string' ? body.packageSelection : '';
    const newPackageType = packageSelection.startsWith('new:') ? packageSelection.slice(4) : '';
    const selectedPackageRate = Object.hasOwn(gymkhanaPackages, newPackageType) ? gymkhanaPackages[newPackageType] : null;
    const existingPackageId = packageSelection.startsWith('existing:') ? packageSelection.slice(9) : '';
    const packagePurchaseDate = typeof body.packagePurchaseDate === 'string' ? body.packagePurchaseDate : '';
    const sessionsPrescribed = body.sessionsPrescribed === undefined || body.sessionsPrescribed === null || body.sessionsPrescribed === ''
      ? null
      : Number.isSafeInteger(body.sessionsPrescribed) && body.sessionsPrescribed >= 1 && body.sessionsPrescribed <= 100 ? body.sessionsPrescribed : NaN;
    if (Number.isNaN(sessionsPrescribed)) return sendJson(response, 400, { error: 'Prescribed sessions must be a whole number between 1 and 100.' });
    if (packageSelection && !selectedPackageRate && !existingPackageId) {
      return sendJson(response, 400, { error: 'Choose a valid package or an existing package with sessions remaining.' });
    }
    if (selectedPackageRate && (!isIsoDate(packagePurchaseDate) || packagePurchaseDate > date)) {
      return sendJson(response, 400, { error: 'Enter a valid package purchase date that is not after the appointment date.' });
    }
    if (!name || !phone || !time || !doctorId || registrationMode === 'membership' && !membershipId) {
      return sendJson(response, 400, { error: 'Name, phone, appointment time, doctor and the selected patient ID are required.' });
    }
    const doctor = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'doctor' AND active = 1").get(doctorId);
    if (!doctor) return sendJson(response, 400, { error: 'Choose an active doctor.' });
    const appointmentId = makeId('apt');
    const paymentId = makeId('pay');
    let patientId;
    let packageId = null;
    let appointmentNumber;
    let existingPatient = false;
    await db.exec('BEGIN IMMEDIATE');
    try {
      const sharedAdminId = membershipId ? await db.prepare("SELECT 1 FROM patients WHERE membership_id = ? COLLATE NOCASE AND membership_source = 'admin' LIMIT 1").get(membershipId) : null;
      if (sharedAdminId) {
        await db.exec('ROLLBACK');
        return sendJson(response, 409, { error: 'This is a shared admin-issued ID. Use Appointment ID only for patients without a Gymkhana membership.' });
      }
      const existingRecord = membershipId ? await db.prepare("SELECT id FROM patients WHERE membership_id = ? COLLATE NOCASE AND membership_source = 'gymkhana'").get(membershipId) : null;
      existingPatient = Boolean(existingRecord);
      patientId = existingRecord?.id || makeId('pat');
      if (!existingPatient) {
        await db.prepare('INSERT INTO patients (id, name, phone, membership_id, patient_type, sessions_prescribed, age, condition, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(patientId, name, phone, membershipId, patientType, sessionsPrescribed, age, condition, user.id);
      } else if (user.role === 'manager' && sessionsPrescribed !== null) {
        await db.prepare('UPDATE patients SET sessions_prescribed = COALESCE(sessions_prescribed, ?) WHERE id = ?')
          .run(sessionsPrescribed, patientId);
      }
      const sessionNumber = (await db.prepare("SELECT COALESCE(MAX(session_number), 0) + 1 AS nextSession FROM appointments WHERE patient_id = ? AND status != 'Cancelled'").get(patientId)).nextSession;
      if (selectedPackageRate) {
        packageId = makeId('pkg');
        await db.prepare(`INSERT INTO patient_packages
          (id, patient_id, package_type, purchase_date, sessions_total, patient_fee_paisa, clinic_share_paisa, club_share_paisa, recorded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(packageId, patientId, selectedPackageRate.label, packagePurchaseDate, selectedPackageRate.sessions,
            selectedPackageRate.patientFeePaisa, selectedPackageRate.clinicSharePaisa, selectedPackageRate.clubSharePaisa, user.id);
      } else if (existingPackageId) {
        const selectedPackage = await db.prepare(`SELECT id, sessions_total AS sessionsTotal
          FROM patient_packages WHERE id = ? AND patient_id = ?`).get(existingPackageId, patientId);
        if (!selectedPackage) {
          await db.exec('ROLLBACK');
          return sendJson(response, 404, { error: 'The selected package was not found for this patient.' });
        }
        const usedSessions = await db.prepare(`SELECT COUNT(*) AS count FROM appointments
          WHERE package_id = ? AND attendance_status = 'Present' AND status != 'Cancelled'`).get(selectedPackage.id);
        if (usedSessions.count >= selectedPackage.sessionsTotal) {
          await db.exec('ROLLBACK');
          return sendJson(response, 409, { error: 'This package has no sessions remaining.' });
        }
        packageId = selectedPackage.id;
      }
      await db.prepare('INSERT INTO appointments (id, patient_id, doctor_id, appointment_date, appointment_time, package_id, visit_type, visit_category, session_number, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(appointmentId, patientId, doctorId, date, time, packageId, visitType, visitCategory, sessionNumber, 'Waiting', user.id);
      appointmentNumber = (await db.prepare('INSERT INTO appointment_references (appointment_id) VALUES (?)').run(appointmentId)).lastInsertRowid;
      await db.prepare('INSERT INTO payments (id, appointment_id, amount_paisa, payment_mode, payment_status, recorded_by) VALUES (?, ?, ?, ?, ?, ?)')
        .run(paymentId, appointmentId, amountPaisa, paymentMode, paymentStatus, user.id);
      if (paymentStatus === 'Paid') {
        await db.prepare("UPDATE patients SET hr_status = 'Clear' WHERE id = ?").run(patientId);
      }
      await audit(user.id, 'checkin_created', 'appointment', appointmentId);
      await db.exec('COMMIT');
    } catch (error) {
      await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 201, {
      ok: true,
      appointmentId,
      appointmentNumber,
      patientId,
      existingPatient: Boolean(existingPatient),
      membershipMissing: !membershipId,
      packageId: packageId || undefined,
      packagePurchased: Boolean(selectedPackageRate)
    });
  }

  if (url.pathname === '/api/users' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can create accounts.' });
    const body = await jsonBody(request, 3000);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 160) : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const role = typeof body.role === 'string' ? body.role : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email.includes('@') || !name || !roles.has(role) || role === 'admin' || password.length < 14) {
      return sendJson(response, 400, { error: 'Enter a valid email, name, non-admin role, and password of at least 14 characters.' });
    }
    const id = makeId('usr');
    const salt = crypto.randomBytes(16).toString('hex');
    try {
      await db.prepare('INSERT INTO users (id, email, name, role, password_hash, password_salt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, email, name, role, passwordDigest(password, salt), salt);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return sendJson(response, 409, { error: 'An account with that email already exists.' });
      throw error;
    }
    await audit(user.id, 'user_created', 'user', id);
    return sendJson(response, 201, { id, email, name, role });
  }

  const staffAccessMatch = url.pathname.match(/^\/api\/users\/([A-Za-z0-9_-]+)\/access$/);
  if (staffAccessMatch && request.method === 'PATCH') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can restrict staff accounts.' });
    const target = await db.prepare('SELECT id, role FROM users WHERE id = ? AND email != ?').get(staffAccessMatch[1], 'former-staff@invalid.local');
    if (!target) return sendJson(response, 404, { error: 'Staff account not found.' });
    if (target.role === 'admin' || target.id === user.id) return sendJson(response, 400, { error: 'You cannot restrict an administrator or your own account.' });
    const body = await jsonBody(request, 1000);
    if (typeof body.active !== 'boolean') return sendJson(response, 400, { error: 'Choose whether this account is active.' });
    await db.prepare('UPDATE users SET active = ? WHERE id = ?').run(body.active ? 1 : 0, target.id);
    await audit(user.id, body.active ? 'staff_access_restored' : 'staff_access_restricted', 'user', target.id);
    if (!body.active) await revokeUserSessions(target.id);
    return sendJson(response, 200, { ok: true, active: body.active });
  }

  const staffMatch = url.pathname.match(/^\/api\/users\/([A-Za-z0-9_-]+)$/);
  if (staffMatch && request.method === 'DELETE') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can delete staff accounts.' });
    const target = await db.prepare('SELECT id, role FROM users WHERE id = ? AND email != ?').get(staffMatch[1], 'former-staff@invalid.local');
    if (!target) return sendJson(response, 404, { error: 'Staff account not found.' });
    if (target.role === 'admin' || target.id === user.id) return sendJson(response, 400, { error: 'Administrator accounts cannot be deleted here.' });
    const formerStaffId = await getFormerStaffId();
    await db.exec('BEGIN IMMEDIATE');
    try {
      await audit(user.id, 'staff_deleted', 'user', target.id);
      await db.prepare('UPDATE patients SET created_by = ? WHERE created_by = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE appointments SET doctor_id = ? WHERE doctor_id = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE appointments SET created_by = ? WHERE created_by = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE payments SET recorded_by = ? WHERE recorded_by = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE clinical_notes SET doctor_id = ? WHERE doctor_id = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE clinic_tasks SET created_by = ?, completed_by = CASE WHEN completed_by = ? THEN ? ELSE completed_by END WHERE created_by = ? OR completed_by = ?')
        .run(formerStaffId, target.id, formerStaffId, target.id, target.id);
      await db.prepare('UPDATE compliance_checks SET checked_by = ? WHERE checked_by = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE inventory_items SET updated_by = ? WHERE updated_by = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE expenses SET recorded_by = ? WHERE recorded_by = ?').run(formerStaffId, target.id);
      await db.prepare('UPDATE audit_log SET actor_id = ?, entity_id = CASE WHEN entity_id = ? THEN NULL ELSE entity_id END WHERE actor_id = ?')
        .run(formerStaffId, target.id, target.id);
      await db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    await revokeUserSessions(target.id);
    await audit(user.id, 'staff_deleted', 'user', target.id);
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/notes' && request.method === 'POST') {
    if (!requireRole(user, ['admin', 'doctor'])) return sendJson(response, 403, { error: 'Clinical notes are limited to clinicians and Head / Admin.' });
    const body = await jsonBody(request, 8000);
    const appointmentId = typeof body.appointmentId === 'string' ? body.appointmentId : '';
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 4000) : '';
    const treatmentPlan = typeof body.treatmentPlan === 'string' ? body.treatmentPlan.trim().slice(0, 2000) : '';
    const nextVisit = typeof body.nextVisit === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.nextVisit) ? body.nextVisit : null;
    if (!appointmentId || !note) return sendJson(response, 400, { error: 'Select an appointment and enter a session note.' });
    const assignment = await db.prepare("SELECT patient_id FROM appointments WHERE id = ? AND status != 'Cancelled' AND (? = 'admin' OR doctor_id = ?)").get(appointmentId, user.role, user.id);
    if (!assignment) return sendJson(response, 404, { error: 'Appointment not found in your assigned caseload.' });
    const noteId = makeId('note');
    await db.prepare('INSERT INTO clinical_notes (id, patient_id, doctor_id, appointment_id, note, treatment_plan, next_visit) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(noteId, assignment.patient_id, user.id, appointmentId, note, treatmentPlan, nextVisit);
    await audit(user.id, 'clinical_note_created', 'patient', assignment.patient_id);
    return sendJson(response, 201, { ok: true, id: noteId });
  }

  const attendanceMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)\/attendance$/);
  if (attendanceMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Only Head / Admin and Clinic Manager can update attendance.' });
    const body = await jsonBody(request, 1000);
    if (Object.keys(body).length !== 1 || !['', 'Present', 'Absent'].includes(body.attendanceStatus)) {
      return sendJson(response, 400, { error: 'Attendance must be Present, Absent, or Not recorded.' });
    }
    const attendanceStatus = body.attendanceStatus || null;
    await db.exec('BEGIN IMMEDIATE');
    try {
      const appointment = await db.prepare('SELECT package_id AS packageId FROM appointments WHERE id = ?').get(attendanceMatch[1]);
      if (!appointment) {
        await db.exec('ROLLBACK');
        return sendJson(response, 404, { error: 'Appointment not found.' });
      }
      if (attendanceStatus === 'Present' && appointment.packageId) {
        const packageRecord = await db.prepare('SELECT sessions_total AS sessionsTotal FROM patient_packages WHERE id = ?').get(appointment.packageId);
        const usedSessions = await db.prepare(`SELECT COUNT(*) AS count FROM appointments
          WHERE package_id = ? AND attendance_status = 'Present' AND status != 'Cancelled' AND id != ?`)
          .get(appointment.packageId, attendanceMatch[1]);
        if (packageRecord && usedSessions.count >= packageRecord.sessionsTotal) {
          await db.exec('ROLLBACK');
          return sendJson(response, 409, { error: 'This package has no sessions remaining.' });
        }
      }
      await db.prepare('UPDATE appointments SET attendance_status = ? WHERE id = ?').run(attendanceStatus, attendanceMatch[1]);
      await audit(user.id, 'appointment_attendance_updated', 'appointment', attendanceMatch[1], { attendanceStatus: attendanceStatus || 'Not recorded' });
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 200, { ok: true, attendanceStatus });
  }

  const appointmentMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)$/);
  if (appointmentMatch && request.method === 'PATCH') {
    const body = await jsonBody(request, 3000);
    if (user.role === 'doctor') {
      if (!['In session', 'Completed'].includes(body.status) || Object.keys(body).some(key => key !== 'status')) {
        return sendJson(response, 403, { error: 'Doctors can only start or complete their own assigned appointments.' });
      }
      const result = await db.prepare(`UPDATE appointments SET status = ?
        WHERE id = ? AND doctor_id = ? AND status != 'Cancelled'
          AND (? != 'In session' OR status != 'Completed')`)
        .run(body.status, appointmentMatch[1], user.id, body.status);
      if (!result.changes) return sendJson(response, 404, { error: 'Appointment not found in your assigned caseload.' });
      await audit(user.id, body.status === 'Completed' ? 'appointment_completed' : 'appointment_started', 'appointment', appointmentMatch[1]);
      return sendJson(response, 200, { ok: true, status: body.status });
    }
    if (user.role === 'manager') {
      if (Object.keys(body).length !== 1 || !['Waiting', 'In session', 'Completed'].includes(body.status)) {
        return sendJson(response, 403, { error: 'Clinic managers can only change appointment status to Waiting, In progress, or Completed.' });
      }
      const result = await db.prepare("UPDATE appointments SET status = ? WHERE id = ? AND status != 'Cancelled'")
        .run(body.status, appointmentMatch[1]);
      if (!result.changes) return sendJson(response, 404, { error: 'Appointment not found.' });
      await audit(user.id, 'appointment_status_updated', 'appointment', appointmentMatch[1], { status: body.status });
      return sendJson(response, 200, { ok: true, status: body.status });
    }
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can edit appointment scheduling.' });
    const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : '';
    const time = typeof body.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.time) ? body.time : '';
    const status = ['Confirmed', 'Waiting', 'In session', 'Completed', 'Cancelled'].includes(body.status) ? body.status : '';
    const doctorId = typeof body.doctorId === 'string' ? body.doctorId : '';
    if (!date && !time && !status && !doctorId) return sendJson(response, 400, { error: 'Choose a schedule or status change.' });
    if (doctorId && !await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'doctor' AND active = 1").get(doctorId)) return sendJson(response, 400, { error: 'Choose an active doctor.' });
    const result = await db.prepare(`UPDATE appointments SET
      appointment_date = COALESCE(NULLIF(?, ''), appointment_date),
      appointment_time = COALESCE(NULLIF(?, ''), appointment_time),
      status = COALESCE(NULLIF(?, ''), status),
      doctor_id = COALESCE(NULLIF(?, ''), doctor_id)
      WHERE id = ?`).run(date, time, status, doctorId, appointmentMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: 'Appointment not found.' });
    await audit(user.id, 'appointment_updated', 'appointment', appointmentMatch[1]);
    return sendJson(response, 200, { ok: true });
  }

  const sessionMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)\/session$/);
  if (sessionMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Session numbers can only be updated by clinic managers and Head / Admin.' });
    const body = await jsonBody(request, 1000);
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'sessionNumber') || !Number.isSafeInteger(body.sessionNumber) || body.sessionNumber < 1) {
      return sendJson(response, 400, { error: 'Enter a positive whole-number session.' });
    }
    const result = await db.prepare('UPDATE appointments SET session_number = ? WHERE id = ?').run(body.sessionNumber, sessionMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: 'Appointment not found.' });
    await audit(user.id, 'appointment_session_updated', 'appointment', sessionMatch[1]);
    return sendJson(response, 200, { ok: true, sessionNumber: body.sessionNumber });
  }

  const paymentMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)\/payment$/);
  if (paymentMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Payment updates are limited to clinic managers and Head / Admin.' });
    const body = await jsonBody(request, 1000);
    const allowedKeys = user.role === 'admin'
      ? ['paymentMode', 'paymentStatus', 'amountPaisa', 'clubSharePaisa']
      : ['paymentMode', 'paymentStatus', 'amountPaisa'];
    if (Object.keys(body).some(key => !allowedKeys.includes(key))) {
      return sendJson(response, 403, { error: user.role === 'admin' ? 'Only payment method, status, amount, and club share can be changed here.' : 'Clinic managers can only change payment status or edit the amount once.' });
    }
    const paymentMode = body.paymentMode === undefined ? '' : ['Cash', 'Online', 'POS', 'Unpaid'].includes(body.paymentMode) ? body.paymentMode : null;
    const paymentStatus = body.paymentStatus === undefined ? '' : ['Paid', 'Unpaid'].includes(body.paymentStatus) ? body.paymentStatus : null;
    const amountPaisa = body.amountPaisa === undefined ? null : Number.isSafeInteger(body.amountPaisa) && body.amountPaisa >= 0 ? body.amountPaisa : NaN;
    const clubSharePaisa = body.clubSharePaisa === undefined ? null : Number.isSafeInteger(body.clubSharePaisa) && body.clubSharePaisa >= 0 ? body.clubSharePaisa : NaN;
    if (paymentMode === null || paymentStatus === null || Number.isNaN(amountPaisa) || Number.isNaN(clubSharePaisa) || !paymentMode && !paymentStatus && amountPaisa === null && clubSharePaisa === null) {
      return sendJson(response, 400, { error: 'Choose a valid payment status and amount.' });
    }
    const paymentBefore = await db.prepare(`SELECT amount_paisa AS amountPaisa, payment_mode AS paymentMode,
      payment_status AS paymentStatus, club_share_paisa AS clubSharePaisa,
      amount_manager_updated AS amountManagerUpdated
      FROM payments WHERE appointment_id = ? LIMIT 1`).get(paymentMatch[1]);
    if (!paymentBefore) return sendJson(response, 404, { error: 'Payment record not found.' });
    if (user.role === 'manager' && amountPaisa !== null && paymentBefore.amountManagerUpdated) {
      return sendJson(response, 409, { error: 'Clinic managers can edit the payment amount only once. Ask Head / Admin to correct it.' });
    }
    const nextAmountPaisa = amountPaisa ?? paymentBefore.amountPaisa;
    const nextPaymentStatus = paymentStatus || paymentBefore.paymentStatus;
    const invoice = await db.prepare('SELECT subtotal_paisa AS subtotalPaisa FROM invoices WHERE appointment_id = ?').get(paymentMatch[1]);
    const nextAdvancePaisa = nextPaymentStatus === 'Paid' ? nextAmountPaisa : 0;
    if (invoice && nextAdvancePaisa > invoice.subtotalPaisa) {
      return sendJson(response, 409, { error: 'The collected payment cannot exceed the saved invoice subtotal. Update the invoice first.' });
    }
    await db.exec('BEGIN IMMEDIATE');
    try {
      const result = await db.prepare(`UPDATE payments SET
            payment_mode = COALESCE(NULLIF(?, ''), payment_mode),
            payment_status = COALESCE(NULLIF(?, ''), payment_status),
            amount_paisa = COALESCE(?, amount_paisa),
            club_share_paisa = COALESCE(?, club_share_paisa),
            amount_manager_updated = CASE WHEN ? = 1 AND ? IS NOT NULL THEN 1 ELSE amount_manager_updated END
            WHERE appointment_id = ?`).run(paymentMode || '', paymentStatus || '', amountPaisa, clubSharePaisa,
              user.role === 'manager' ? 1 : 0, amountPaisa, paymentMatch[1]);
      if (!result.changes) {
        await db.exec('ROLLBACK');
        return sendJson(response, 404, { error: 'Payment record not found.' });
      }
      if (nextPaymentStatus === 'Paid') {
        await db.prepare(`UPDATE patients SET hr_status = 'Clear'
          WHERE id = (SELECT patient_id FROM appointments WHERE id = ?)`).run(paymentMatch[1]);
      }
      const paymentAfter = await db.prepare(`SELECT amount_paisa AS amountPaisa, payment_mode AS paymentMode,
        payment_status AS paymentStatus, club_share_paisa AS clubSharePaisa
        FROM payments WHERE appointment_id = ? LIMIT 1`).get(paymentMatch[1]);
      const auditAction = body.clubSharePaisa !== undefined && Object.keys(body).length === 1
          ? 'club_share_updated'
          : 'payment_updated';
      const auditedBefore = {
        amountPaisa: paymentBefore.amountPaisa,
        paymentMode: paymentBefore.paymentMode,
        paymentStatus: paymentBefore.paymentStatus,
        clubSharePaisa: paymentBefore.clubSharePaisa
      };
      await audit(user.id, auditAction, 'appointment', paymentMatch[1], {
        before: auditedBefore,
        after: paymentAfter
      });
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 200, { ok: true, amountPaisa: amountPaisa ?? undefined, amountManagerUpdated: amountPaisa !== null && user.role === 'manager', clubSharePaisa: clubSharePaisa ?? undefined });
  }

  const invoiceMatch = url.pathname.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)\/invoice$/);
  if (invoiceMatch && ['GET', 'PUT', 'POST'].includes(request.method)) {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Invoices can only be created and printed by clinic managers or Head / Admin.' });
    const appointment = await db.prepare(`SELECT a.id AS appointmentId, ar.appointment_number AS appointmentNumber,
      a.appointment_date AS appointmentDate, a.appointment_time AS appointmentTime,
      COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit, a.status,
      p.name AS patientName, p.phone AS patientPhone,
      COALESCE(NULLIF(p.membership_id, ''), 'Appointment #' || ar.appointment_number) AS membershipId,
      pay.amount_paisa AS recordedAmountPaisa, pay.payment_status AS paymentStatus
      FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id
      JOIN patients p ON p.id = a.patient_id LEFT JOIN payments pay ON pay.appointment_id = a.id
      WHERE a.id = ?`).get(invoiceMatch[1]);
    if (!appointment) return sendJson(response, 404, { error: 'Appointment not found.' });
    const invoice = await db.prepare(`SELECT invoice_date AS invoiceDate, line_items_json AS lineItemsJson,
      subtotal_paisa AS subtotalPaisa, advance_paisa AS advancePaisa, updated_at AS updatedAt,
      printed_invoice_json AS printedInvoiceJson, printed_at AS printedAt
      FROM invoices WHERE appointment_id = ?`).get(invoiceMatch[1]);
    const currentCollectedAdvancePaisa = async () => {
      const payment = await db.prepare('SELECT amount_paisa AS amountPaisa, payment_status AS paymentStatus FROM payments WHERE appointment_id = ? LIMIT 1')
        .get(appointment.appointmentId);
      return payment?.paymentStatus === 'Paid' ? payment.amountPaisa : 0;
    };
    const makeInvoice = async (invoiceData, { printedAt = null } = {}) => {
      if (!invoiceData) return null;
      const advancePaisa = await currentCollectedAdvancePaisa();
      return {
        invoiceNumber: `INV-${String(appointment.appointmentNumber).padStart(6, '0')}`,
        invoiceDate: invoiceData.invoiceDate,
        lineItems: JSON.parse(invoiceData.lineItemsJson),
        subtotalPaisa: invoiceData.subtotalPaisa,
        advancePaisa,
        balancePaisa: invoiceData.subtotalPaisa - advancePaisa,
        printedAt
      };
    };
    if (request.method === 'GET') {
      const draftInvoice = await makeInvoice(invoice);
      const printedInvoice = invoice?.printedInvoiceJson ? {
        ...JSON.parse(invoice.printedInvoiceJson),
        printedAt: invoice.printedAt
      } : null;
      return sendJson(response, 200, {
        appointment,
        invoice: printedInvoice || draftInvoice,
        draftInvoice,
        printedInvoice
      });
    }

    if (request.method === 'POST') {
      if (!invoice) return sendJson(response, 404, { error: 'Save the invoice before printing it.' });
      const printedInvoice = await makeInvoice(invoice, { printedAt: new Date().toISOString() });
      await db.prepare(`UPDATE invoices SET printed_invoice_json = ?, printed_at = ?, printed_by = ?
        WHERE appointment_id = ?`)
        .run(JSON.stringify(printedInvoice), printedInvoice.printedAt, user.id, appointment.appointmentId);
      await audit(user.id, 'invoice_printed', 'appointment', appointment.appointmentId);
      return sendJson(response, 200, { ok: true, invoice: printedInvoice });
    }

    const body = await jsonBody(request, 12000);
    if (Object.keys(body).some(key => !['invoiceDate', 'lineItems'].includes(key))
      || !isIsoDate(body.invoiceDate)
      || !Array.isArray(body.lineItems)
      || body.lineItems.length < 1
      || body.lineItems.length > 6
    ) {
      return sendJson(response, 400, { error: 'Enter a valid invoice date and 1 to 6 invoice items.' });
    }
    const lineItems = [];
    let subtotalPaisa = 0;
    for (const item of body.lineItems) {
      if (!item || Object.keys(item).some(key => !['description', 'quantity', 'unitPricePaisa'].includes(key))
        || typeof item.description !== 'string'
        || !item.description.trim()
        || item.description.trim().length > 120
        || !Number.isSafeInteger(item.quantity)
        || item.quantity < 1
        || item.quantity > 10000
        || !Number.isSafeInteger(item.unitPricePaisa)
        || item.unitPricePaisa < 0) {
        return sendJson(response, 400, { error: 'Each invoice item needs a description, quantity from 1 to 10,000, and a non-negative unit price.' });
      }
      const lineAmountPaisa = item.quantity * item.unitPricePaisa;
      if (!Number.isSafeInteger(lineAmountPaisa) || !Number.isSafeInteger(subtotalPaisa + lineAmountPaisa)) {
        return sendJson(response, 400, { error: 'Invoice totals are too large.' });
      }
      subtotalPaisa += lineAmountPaisa;
      lineItems.push({ description: item.description.trim(), quantity: item.quantity, unitPricePaisa: item.unitPricePaisa, amountPaisa: lineAmountPaisa });
    }
    const collectedAdvancePaisa = await currentCollectedAdvancePaisa();
    if (collectedAdvancePaisa > subtotalPaisa) return sendJson(response, 400, { error: 'The invoice subtotal cannot be less than the amount already recorded as collected.' });
    const currentInvoice = await db.prepare(`SELECT invoice_date AS invoiceDate, subtotal_paisa AS subtotalPaisa
      FROM invoices WHERE appointment_id = ?`).get(appointment.appointmentId);
    const invoiceBefore = currentInvoice ? {
      invoiceDate: currentInvoice.invoiceDate,
      subtotalPaisa: currentInvoice.subtotalPaisa,
      advancePaisa: collectedAdvancePaisa
    } : null;
    await db.prepare(`INSERT INTO invoices (appointment_id, invoice_date, line_items_json, subtotal_paisa, advance_paisa, updated_by)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(appointment_id) DO UPDATE SET invoice_date = excluded.invoice_date,
        line_items_json = excluded.line_items_json, subtotal_paisa = excluded.subtotal_paisa,
        advance_paisa = excluded.advance_paisa, updated_by = excluded.updated_by, updated_at = datetime('now')`)
      .run(appointment.appointmentId, body.invoiceDate, JSON.stringify(lineItems), subtotalPaisa, collectedAdvancePaisa, user.id);
    await audit(user.id, currentInvoice ? 'invoice_updated' : 'invoice_created', 'appointment', appointment.appointmentId, {
      before: invoiceBefore,
      after: { invoiceDate: body.invoiceDate, subtotalPaisa, advancePaisa: collectedAdvancePaisa }
    });
    return sendJson(response, 200, {
      ok: true,
      invoice: {
        invoiceNumber: `INV-${String(appointment.appointmentNumber).padStart(6, '0')}`,
        invoiceDate: body.invoiceDate,
        lineItems,
        subtotalPaisa,
        advancePaisa: collectedAdvancePaisa,
        balancePaisa: subtotalPaisa - collectedAdvancePaisa
      }
    });
  }

  const patientMatch = url.pathname.match(/^\/api\/patients\/([A-Za-z0-9_-]+)$/);
  const patientHrDetailsMatch = url.pathname.match(/^\/api\/patients\/([A-Za-z0-9_-]+)\/hr-details$/);
  if (patientHrDetailsMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Only Head / Admin and Clinic Manager can update patient HR notes and status.' });
    const body = await jsonBody(request, 5000);
    const allowedFields = new Set(['notes', 'additionalNotes', 'status']);
    const fields = Object.keys(body);
    if (!fields.length || fields.some(field => !allowedFields.has(field))) {
      return sendJson(response, 400, { error: 'Update Notes, Additional notes, or Status.' });
    }

    const assignments = [];
    const values = [];
    if (Object.hasOwn(body, 'notes')) {
      if (typeof body.notes !== 'string' || body.notes.length > 1000) return sendJson(response, 400, { error: 'Notes must be text no longer than 1,000 characters.' });
      assignments.push('notes = ?');
      values.push(body.notes.trim());
    }
    if (Object.hasOwn(body, 'additionalNotes')) {
      if (typeof body.additionalNotes !== 'string' || body.additionalNotes.length > 2000) return sendJson(response, 400, { error: 'Additional notes must be text no longer than 2,000 characters.' });
      assignments.push('additional_notes = ?');
      values.push(body.additionalNotes.trim());
    }
    if (Object.hasOwn(body, 'status')) {
      if (!['Pending', 'Clear', 'Not available'].includes(body.status)) return sendJson(response, 400, { error: 'Status must be Pending, Clear, or Not available.' });
      assignments.push('hr_status = ?');
      values.push(body.status);
    }

    const result = await db.prepare(`UPDATE patients SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...values, patientHrDetailsMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: 'Patient not found.' });
    await audit(user.id, 'patient_hr_details_updated', 'patient', patientHrDetailsMatch[1], { fields });
    return sendJson(response, 200, { ok: true });
  }

  if (patientMatch && request.method === 'PATCH') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can correct patient records.' });
    const body = await jsonBody(request, 3000);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 24) : '';
    const condition = typeof body.condition === 'string' ? body.condition.trim().slice(0, 100) : '';
    const age = Number.isInteger(body.age) && body.age >= 0 && body.age <= 130 ? body.age : null;
    if (!name || !phone) return sendJson(response, 400, { error: 'Patient name and phone are required.' });
    const result = await db.prepare('UPDATE patients SET name = ?, phone = ?, condition = ?, age = ? WHERE id = ?').run(name, phone, condition, age, patientMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: 'Patient not found.' });
    await audit(user.id, 'patient_corrected', 'patient', patientMatch[1]);
    return sendJson(response, 200, { ok: true });
  }

  const deletePatientRecordMatch = url.pathname.match(/^\/api\/patients\/by-appointment\/(\d+)$/);
  if (deletePatientRecordMatch && request.method === 'DELETE') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can delete a patient record.' });
    const appointmentNumber = Number(deletePatientRecordMatch[1]);
    if (!Number.isSafeInteger(appointmentNumber) || appointmentNumber < 1) return sendJson(response, 400, { error: 'Enter a valid appointment ID.' });

    await db.exec('BEGIN IMMEDIATE');
    let appointmentNumbers;
    let patientId;
    try {
      const selectedAppointment = await db.prepare(`SELECT a.patient_id AS patientId
        FROM appointment_references ar JOIN appointments a ON a.id = ar.appointment_id
        WHERE ar.appointment_number = ?`).get(appointmentNumber);
      if (!selectedAppointment) {
        await db.exec('ROLLBACK');
        return sendJson(response, 404, { error: 'Appointment not found.' });
      }
      patientId = selectedAppointment.patientId;
      const appointments = await db.prepare(`SELECT a.id, ar.appointment_number AS appointmentNumber
        FROM appointments a JOIN appointment_references ar ON ar.appointment_id = a.id
        WHERE a.patient_id = ? ORDER BY ar.appointment_number`).all(patientId);
      appointmentNumbers = appointments.map(appointment => appointment.appointmentNumber);
      await deleteAppointmentRecords(appointments);
      await db.prepare('DELETE FROM clinical_notes WHERE patient_id = ?').run(patientId);
      const removedPatient = await db.prepare('DELETE FROM patients WHERE id = ?').run(patientId);
      if (!removedPatient.changes) throw new Error('Patient record could not be deleted.');
      await audit(user.id, 'patient_record_deleted', 'patient', patientId, { selectedAppointmentNumber: appointmentNumber, appointmentNumbers });
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }

    return sendJson(response, 200, { ok: true, appointmentNumber, deletedAppointments: appointmentNumbers.length, appointmentNumbers });
  }

  const deletePatientAppointmentMatch = url.pathname.match(/^\/api\/appointments\/by-number\/(\d+)$/);
  if (deletePatientAppointmentMatch && request.method === 'DELETE') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can delete a patient appointment.' });
    const appointmentNumber = Number(deletePatientAppointmentMatch[1]);
    if (!Number.isSafeInteger(appointmentNumber) || appointmentNumber < 1) return sendJson(response, 400, { error: 'Enter a valid appointment ID.' });

    await db.exec('BEGIN IMMEDIATE');
    let patientRemoved;
    try {
      const appointment = await db.prepare(`SELECT a.id, a.patient_id AS patientId
        FROM appointment_references ar JOIN appointments a ON a.id = ar.appointment_id
        WHERE ar.appointment_number = ?`).get(appointmentNumber);
      if (!appointment) {
        await db.exec('ROLLBACK');
        return sendJson(response, 404, { error: 'Appointment not found.' });
      }

      await deleteAppointmentRecords([{ ...appointment, appointmentNumber }]);
      const removedPatientResult = await db.prepare(`DELETE FROM patients WHERE id = ?
        AND NOT EXISTS (SELECT 1 FROM appointments WHERE patient_id = ?)
        AND NOT EXISTS (SELECT 1 FROM clinical_notes WHERE patient_id = ?)`)
        .run(appointment.patientId, appointment.patientId, appointment.patientId);
      patientRemoved = Boolean(removedPatientResult.changes);
      await audit(user.id, 'patient_appointment_deleted', 'appointment', appointment.id, { appointmentNumber });
      await db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) await db.exec('ROLLBACK');
      throw error;
    }
    return sendJson(response, 200, { ok: true, appointmentNumber, patientRemoved });
  }

  const patientSessionsMatch = url.pathname.match(/^\/api\/patients\/([A-Za-z0-9_-]+)\/sessions$/);
  if (patientSessionsMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Prescribed sessions can only be edited by clinic managers or Head / Admin.' });
    const body = await jsonBody(request, 1000);
    const sessionsPrescribed = body.sessionsPrescribed === null ? null : body.sessionsPrescribed;
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'sessionsPrescribed') || !Number.isSafeInteger(sessionsPrescribed) || sessionsPrescribed < 1 || sessionsPrescribed > 100) {
      return sendJson(response, 400, { error: 'Enter a whole number of prescribed sessions from 1 to 100.' });
    }
    const result = user.role === 'admin'
      ? await db.prepare('UPDATE patients SET sessions_prescribed = ? WHERE id = ?').run(sessionsPrescribed, patientSessionsMatch[1])
      : await db.prepare('UPDATE patients SET sessions_prescribed = ?, sessions_reception_updated = 1 WHERE id = ? AND sessions_reception_updated = 0').run(sessionsPrescribed, patientSessionsMatch[1]);
    if (!result.changes) {
      const patient = await db.prepare('SELECT id FROM patients WHERE id = ?').get(patientSessionsMatch[1]);
      if (!patient) return sendJson(response, 404, { error: 'Patient not found.' });
      if (user.role === 'manager') return sendJson(response, 409, { error: 'Clinic managers can update prescribed sessions only once. Ask Head / Admin to correct it.' });
    }
    await audit(user.id, 'patient_sessions_updated', 'patient', patientSessionsMatch[1]);
    return sendJson(response, 200, { ok: true, sessionsPrescribed, receptionUpdated: user.role === 'manager' });
  }

  const patientMembershipMatch = url.pathname.match(/^\/api\/patients\/([A-Za-z0-9_-]+)\/membership$/);
  if (patientMembershipMatch && request.method === 'PATCH') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can assign a membership ID.' });
    const body = await jsonBody(request, 1000);
    const membershipId = typeof body.membershipId === 'string' ? body.membershipId.trim().slice(0, 64) : '';
    if (!membershipId) return sendJson(response, 400, { error: 'Membership ID is required.' });
    if (await db.prepare("SELECT 1 FROM patients WHERE membership_id = ? COLLATE NOCASE AND membership_source = 'gymkhana' LIMIT 1").get(membershipId)) {
      return sendJson(response, 409, { error: 'That ID is already a Gymkhana membership number.' });
    }
    const result = await db.prepare("UPDATE patients SET membership_id = ?, membership_source = 'admin', patient_type = '' WHERE id = ? AND membership_id = ''").run(membershipId, patientMembershipMatch[1]);
    if (!result.changes) {
      const patient = await db.prepare('SELECT membership_id FROM patients WHERE id = ?').get(patientMembershipMatch[1]);
      return patient ? sendJson(response, 409, { error: 'This patient already has an ID or the request is no longer available.' }) : sendJson(response, 404, { error: 'Patient record not found.' });
    }
    await audit(user.id, 'membership_id_assigned', 'patient', patientMembershipMatch[1]);
    return sendJson(response, 200, { ok: true, membershipId });
  }

  if (url.pathname === '/api/tasks' && request.method === 'POST') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Daily tasks are limited to clinic managers and Head / Admin.' });
    const body = await jsonBody(request, 2000);
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
    const dueDate = typeof body.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.dueDate) ? body.dueDate : '';
    if (!title || !dueDate) return sendJson(response, 400, { error: 'Task title and due date are required.' });
    const id = makeId('task');
    await db.prepare('INSERT INTO clinic_tasks (id, title, due_date, created_by) VALUES (?, ?, ?, ?)').run(id, title, dueDate, user.id);
    await audit(user.id, 'task_created', 'task', id);
    return sendJson(response, 201, { id });
  }

  const taskMatch = url.pathname.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
  if (taskMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Daily tasks are limited to clinic managers and Head / Admin.' });
    const body = await jsonBody(request, 1000);
    const status = ['Pending', 'In progress', 'Completed'].includes(body.status) ? body.status : '';
    if (!status) return sendJson(response, 400, { error: 'Choose a valid task status.' });
    const result = await db.prepare('UPDATE clinic_tasks SET status = ?, completed_by = ? WHERE id = ?').run(status, status === 'Completed' ? user.id : null, taskMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: 'Task not found.' });
    await audit(user.id, 'task_updated', 'task', taskMatch[1]);
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/compliance' && request.method === 'POST') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Only clinic managers can record compliance checks.' });
    const body = await jsonBody(request, 2000);
    const checkName = typeof body.checkName === 'string' ? body.checkName.trim().slice(0, 120) : '';
    const status = body.status === 'Passed' ? 'Passed' : body.status === 'Needs attention' ? 'Needs attention' : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) : '';
    if (!checkName || !status) return sendJson(response, 400, { error: 'Check name and status are required.' });
    const id = makeId('check');
    await db.prepare('INSERT INTO compliance_checks (id, check_name, status, notes, checked_by) VALUES (?, ?, ?, ?, ?)').run(id, checkName, status, notes, user.id);
    await audit(user.id, 'compliance_recorded', 'compliance', id);
    return sendJson(response, 201, { id });
  }

  if (url.pathname === '/api/expenses' && request.method === 'POST') {
    if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only Head / Admin can record expenses.' });
    const body = await jsonBody(request, 2000);
    const category = typeof body.category === 'string' ? body.category.trim().slice(0, 60) : '';
    const description = typeof body.description === 'string' ? body.description.trim().slice(0, 160) : '';
    const amountPaisa = Number.isSafeInteger(body.amountPaisa) && body.amountPaisa > 0 ? body.amountPaisa : 0;
    const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : todayString();
    if (!category || !description || !amountPaisa) return sendJson(response, 400, { error: 'Category, description and positive amount are required.' });
    const id = makeId('exp');
    await db.prepare('INSERT INTO expenses (id, category, description, amount_paisa, spent_on, recorded_by) VALUES (?, ?, ?, ?, ?, ?)').run(id, category, description, amountPaisa, date, user.id);
    await audit(user.id, 'expense_recorded', 'expense', id);
    return sendJson(response, 201, { id });
  }

  if (url.pathname === '/api/inventory' && request.method === 'POST') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Only Head / Admin or Clinic Manager can manage inventory.' });
    const body = await jsonBody(request, 2000);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
    const category = typeof body.category === 'string' ? body.category.trim().slice(0, 60) : '';
    const unit = typeof body.unit === 'string' ? body.unit.trim().slice(0, 30) : '';
    const quantity = Number.isInteger(body.quantity) && body.quantity >= 0 ? body.quantity : -1;
    const reorderAt = Number.isInteger(body.reorderAt) && body.reorderAt >= 0 ? body.reorderAt : -1;
    if (!name || !category || !unit || quantity < 0 || reorderAt < 0) return sendJson(response, 400, { error: 'Enter item, category, unit, quantity and reorder threshold.' });
    const id = makeId('item');
    await db.prepare('INSERT INTO inventory_items (id, name, category, quantity, unit, reorder_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, name, category, quantity, unit, reorderAt, user.id);
    await audit(user.id, 'inventory_item_created', 'inventory', id);
    return sendJson(response, 201, { id });
  }

  const inventoryMatch = url.pathname.match(/^\/api\/inventory\/([A-Za-z0-9_-]+)$/);
  if (inventoryMatch && request.method === 'PATCH') {
    if (!requireRole(user, ['admin', 'manager'])) return sendJson(response, 403, { error: 'Only Head / Admin or Clinic Manager can manage inventory.' });
    const body = await jsonBody(request, 1000);
    const quantity = Number.isInteger(body.quantity) && body.quantity >= 0 ? body.quantity : -1;
    if (quantity < 0) return sendJson(response, 400, { error: 'Enter a non-negative whole-number stock quantity.' });
    const result = await db.prepare("UPDATE inventory_items SET quantity = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(quantity, user.id, inventoryMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: 'Inventory item not found.' });
    await audit(user.id, 'inventory_stock_updated', 'inventory', inventoryMatch[1]);
    return sendJson(response, 200, { ok: true });
  }

  const patientFullRecordMatch = url.pathname.match(/^\/api\/patients\/([A-Za-z0-9_-]+)\/full-record$/);
  if (patientFullRecordMatch && request.method === 'GET') {
    if (!requireRole(user, ['admin'])) return sendJson(response, 403, { error: 'Patient full records are limited to Head / Admin.' });
    const patientId = patientFullRecordMatch[1];
    const patient = await db.prepare(`SELECT id, name, age, membership_id AS membershipId, sessions_prescribed AS sessionsPrescribed, condition
      FROM patients WHERE id = ?`).get(patientId);
    if (!patient) return sendJson(response, 404, { error: 'Patient not found.' });
    const visits = (await db.prepare(`SELECT a.id, ar.appointment_number AS appointmentNumber,
        a.appointment_date AS date, a.appointment_time AS time,
        COALESCE(NULLIF(a.visit_category, ''), a.visit_type) AS visit,
        a.session_number AS sessionNumber, a.status, d.name AS doctor,
        pa.status AS assessmentStatus, pa.assessment_json AS assessmentJson
      FROM appointments a
      JOIN appointment_references ar ON ar.appointment_id = a.id
      JOIN users d ON d.id = a.doctor_id
      LEFT JOIN patient_assessments pa ON pa.appointment_id = a.id
      WHERE a.patient_id = ?
      ORDER BY a.appointment_date DESC, a.appointment_time DESC`).all(patientId))
      .map(visit => ({
        ...visit,
        membershipOrAppointmentId: patient.membershipId || `Appointment #${visit.appointmentNumber}`,
        assessment: visit.assessmentJson ? { status: visit.assessmentStatus, answers: savedAssessmentAnswers(visit.assessmentJson, { ...patient, appointmentDate: visit.date }) } : null,
        notes: []
      }));
    patient.sessionsCompleted = visits.filter(visit => visit.status === 'Completed').length;
    const visitsById = new Map(visits.map(visit => [visit.id, visit]));
    const notes = await db.prepare(`SELECT n.id, n.appointment_id AS appointmentId, ar.appointment_number AS appointmentNumber,
        a.appointment_date AS appointmentDate, a.appointment_time AS appointmentTime,
        n.note, n.treatment_plan AS treatmentPlan, n.next_visit AS nextVisit,
        n.created_at AS createdAt, d.name AS doctor,
        (SELECT nextRef.appointment_number FROM appointments nextAppointment
          JOIN appointment_references nextRef ON nextRef.appointment_id = nextAppointment.id
          WHERE nextAppointment.patient_id = n.patient_id AND nextAppointment.appointment_date = n.next_visit
          ORDER BY CASE nextAppointment.status WHEN 'Completed' THEN 0 WHEN 'In session' THEN 1 WHEN 'Waiting' THEN 2 WHEN 'Confirmed' THEN 3 ELSE 4 END,
            nextAppointment.appointment_time LIMIT 1) AS nextVisitAppointmentNumber,
        (SELECT nextAppointment.status FROM appointments nextAppointment
          WHERE nextAppointment.patient_id = n.patient_id AND nextAppointment.appointment_date = n.next_visit
          ORDER BY CASE nextAppointment.status WHEN 'Completed' THEN 0 WHEN 'In session' THEN 1 WHEN 'Waiting' THEN 2 WHEN 'Confirmed' THEN 3 ELSE 4 END,
            nextAppointment.appointment_time LIMIT 1) AS nextVisitAppointmentStatus
      FROM clinical_notes n
      JOIN users d ON d.id = n.doctor_id
      LEFT JOIN appointment_references ar ON ar.appointment_id = n.appointment_id
      LEFT JOIN appointments a ON a.id = n.appointment_id
      WHERE n.patient_id = ?
      ORDER BY n.created_at DESC`).all(patientId);
    for (const note of notes) {
      const visit = visitsById.get(note.appointmentId);
      if (visit) visit.notes.push(note);
    }
    return sendJson(response, 200, { patient, visits });
  }

  const patientNotesMatch = url.pathname.match(/^\/api\/patients\/([A-Za-z0-9_-]+)\/notes$/);
  if (patientNotesMatch && request.method === 'GET') {
    if (!requireRole(user, ['admin', 'doctor'])) return sendJson(response, 403, { error: 'Clinical notes are limited to clinicians and Head / Admin.' });
    const patientId = patientNotesMatch[1];
    const assigned = user.role === 'admin' || await db.prepare("SELECT 1 FROM appointments WHERE patient_id = ? AND doctor_id = ? AND status != 'Cancelled' LIMIT 1").get(patientId, user.id);
    if (!assigned) return sendJson(response, 404, { error: 'Patient not found in your assigned caseload.' });
    const notes = await db.prepare(`SELECT n.id, n.note, n.treatment_plan AS treatmentPlan, n.next_visit AS nextVisit, n.created_at AS createdAt, u.name AS doctor
      FROM clinical_notes n JOIN users u ON u.id = n.doctor_id
      WHERE n.patient_id = ?${user.role === 'doctor' ? ' AND n.doctor_id = ?' : ''}
      ORDER BY n.created_at DESC LIMIT 100`).all(...(user.role === 'doctor' ? [patientId, user.id] : [patientId]));
    return sendJson(response, 200, { notes });
  }

  if (url.pathname.startsWith('/api/') && request.method === 'GET') return sendJson(response, 404, { error: 'Not found.' });
  return sendJson(response, 405, { error: 'Method not allowed.' });
}

function serveStatic(request, response, url) {
  const requested = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\//, '');
  if (requested === 'favicon.ico') {
    response.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
    return response.end();
  }
  if (!bundledStaticFiles.has(requested) || requested.endsWith('.pdf')) return sendJson(response, 404, { error: 'Not found.' });
  const filePath = bundledStaticFiles.get(requested);
  const searchedPaths = [filePath, ...staticRootCandidates.map(candidate => path.resolve(candidate, requested))];
  const resolvedFilePath = searchedPaths.find(candidate => fs.existsSync(candidate));
  if (!resolvedFilePath) {
    console.error('[pms-static-missing]', { requested, root, searchedPaths, workingDir: process.cwd() });
    return sendJson(response, 404, { error: 'Not found.' });
  }
  fs.readFile(resolvedFilePath, (error, content) => {
    if (error) {
      console.error('[pms-static-read-failed]', { requested, root, filePath: resolvedFilePath, message: error.message });
      return sendJson(response, 404, { error: 'Not found.' });
    }
    const cacheControl = ['.js', '.css'].includes(path.extname(resolvedFilePath)) || resolvedFilePath.endsWith('index.html')
      ? 'no-cache'
      : 'public, max-age=300';
    response.writeHead(200, { 'Content-Type': mimeTypes[path.extname(resolvedFilePath)] || 'application/octet-stream', 'Cache-Control': cacheControl, ...contentSecurityHeaders() });
    response.end(content);
  });
}

function normalizeApiPath(pathname) {
  let normalized = pathname;
  while (normalized.startsWith('/api/api/')) normalized = normalized.replace(/^\/api\/api\//, '/api/');
  if (['/login', '/setup-status', '/session'].includes(normalized)) normalized = `/api${normalized}`;
  if (['/api/login/', '/api/setup-status/', '/api/session/'].includes(normalized)) normalized = normalized.slice(0, -1);
  return normalized;
}

function parseApiPathCandidate(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
  const parsed = new URL(value, 'http://localhost');
  parsed.pathname = normalizeApiPath(parsed.pathname);
  if (parsed.origin !== 'http://localhost'
    || !parsed.pathname.startsWith('/api/')
    || parsed.pathname === '/api/index'
    || parsed.pathname.includes(':')
    || parsed.pathname.includes('*')
    || parsed.pathname.includes('[')
    || parsed.pathname.includes(']')) return null;
  return parsed;
}

function safeRoute(value) {
  const parsed = parseApiPathCandidate(value);
  if (parsed) return `/api/${parsed.pathname.split('/')[2] || ''}`;
  if (typeof value === 'string' && value.startsWith('/')) {
    try {
      const parsedPath = new URL(value, 'http://localhost');
      return parsedPath.pathname === '/api/index' ? '/api/index' : '[non-api]';
    } catch {
      return '[invalid]';
    }
  }
  return null;
}

function apiPathFromSource(value) {
  const directPath = parseApiPathCandidate(value);
  if (directPath) return directPath;
  if (typeof value !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(value, 'http://localhost');
  } catch {
    return null;
  }
  return parseApiPathCandidate(parsed.searchParams.get('__pms_path'));
}

function apiPathFromReferer(value) {
  const forwardedPath = apiPathFromSource(value);
  if (forwardedPath) return forwardedPath;
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value, 'http://localhost');
    return parseApiPathCandidate(`${parsed.pathname}${parsed.search}`);
  } catch {
    return null;
  }
}

function firstHeaderString(value) {
  if (Array.isArray(value)) return value.find(item => typeof item === 'string');
  return typeof value === 'string' ? value : undefined;
}

function safePathSource(value) {
  const resolvedPath = apiPathFromSource(value);
  return resolvedPath ? safeRoute(resolvedPath.pathname) : safeRoute(value);
}

function apiPathFromRouteMatches(value) {
  const directPath = apiPathFromSource(value);
  if (directPath) return `${directPath.pathname}${directPath.search}`;
  if (typeof value !== 'string') return null;
  const matches = new URLSearchParams(value);
  for (const key of ['__pms_path', 'path', 'route', '1']) {
    const matchedValue = matches.get(key);
    if (typeof matchedValue !== 'string' || !matchedValue) continue;
    const candidate = matchedValue.startsWith('/api/')
      ? matchedValue
      : `/api/${matchedValue.replace(/^\/+/, '')}`;
    const parsed = parseApiPathCandidate(candidate);
    if (parsed) return `${parsed.pathname}${parsed.search}`;
  }
  return null;
}

function fallbackPathForRequest(request, url) {
  if (normalizeApiPath(url.pathname) !== '/api/index') return null;
  const query = request.query && typeof request.query === 'object' ? request.query : {};
  const hasQuery = key => url.searchParams.has(key)
    || (Object.prototype.hasOwnProperty.call(query, key) && query[key] !== undefined && query[key] !== null);
  if (request.method === 'POST') return '/api/login';
  if (request.method !== 'GET') return null;
  if (hasQuery('view')) return '/api/workspace';
  if (hasQuery('date') || hasQuery('mode')) return '/api/dashboard';
  return /(?:^|;\s*)hopr_session=[^;]+/.test(request.headers?.cookie || '')
    ? '/api/session'
    : '/api/setup-status';
}

function safeApiRequestUrl(value) {
  let parsed;
  try {
    parsed = new URL(value || '/', 'http://localhost');
  } catch {
    return '[invalid]';
  }
  const query = [...parsed.searchParams].map(([key, item]) => [
    key,
    key === '__pms_path' ? safeRoute(item) || '[invalid]' : '[redacted]'
  ]);
  const queryString = query.map(([key, item]) => `${encodeURIComponent(key)}=${encodeURIComponent(item)}`).join('&');
  return `${parsed.pathname}${queryString ? `?${queryString}` : ''}`;
}

async function handler(request, response) {
  return requestContext.run({ transaction: null }, async () => {
  const rawUrl = request.url || '/';
  let requestPath = rawUrl;
  let stage = 'request parsing';
  try {
    const url = new URL(requestPath, `http://${request.headers.host || 'localhost'}`);
    const rawQueryParams = new URLSearchParams(url.search);
    const requestQuery = request.query && typeof request.query === 'object' ? request.query : {};
    const queryPath = requestQuery.__pms_path;
    const forwardedPath = url.searchParams.get('__pms_path')
      || (Array.isArray(queryPath) ? queryPath.find(item => typeof item === 'string') : queryPath);
    const headers = request.headers || {};
    let targetPath = [
      forwardedPath,
      apiPathFromSource(request.originalUrl),
      apiPathFromSource(firstHeaderString(headers['x-vercel-matched-path'])),
      apiPathFromSource(firstHeaderString(headers['x-matched-path'])),
      apiPathFromSource(firstHeaderString(headers['x-invoke-path'])),
      apiPathFromRouteMatches(firstHeaderString(headers['x-now-route-matches'])),
      url.pathname,
      request.method === 'GET' && normalizeApiPath(url.pathname) === '/api/index'
        ? apiPathFromReferer(firstHeaderString(headers.referer))
        : null,
      apiPathFromSource(firstHeaderString(headers['x-pms-path']))
    ].map(value => value instanceof URL ? value : parseApiPathCandidate(value)).find(Boolean);
    if (!targetPath) {
      const fallbackPath = fallbackPathForRequest(request, url);
      if (fallbackPath) {
        const fallbackUrl = new URL(fallbackPath, 'http://localhost');
        fallbackUrl.search = url.search;
        targetPath = fallbackUrl;
      }
    }
    if (targetPath) {
      const searchParams = new URLSearchParams(url.search);
      searchParams.delete('__pms_path');
      for (const [key, value] of Object.entries(requestQuery)) {
        if (key === '__pms_path' || searchParams.has(key)) continue;
        for (const item of Array.isArray(value) ? value : [value]) {
          if (typeof item === 'string') searchParams.append(key, item);
        }
      }
      for (const [key, value] of targetPath.searchParams) {
        if (!searchParams.has(key)) searchParams.append(key, value);
      }
      url.pathname = targetPath.pathname;
      url.search = searchParams.toString();
      request.url = `${url.pathname}${url.search ? `?${url.searchParams}` : ''}`;
    }
    requestPath = url.pathname;
    if (process.env.VERCEL) {
      const safeQuery = {};
      for (const [key, value] of rawQueryParams) {
        safeQuery[key] = key === '__pms_path' ? safeRoute(value) || '[invalid]' : '[redacted]';
      }
      for (const [key, value] of Object.entries(requestQuery)) {
        if (key in safeQuery) continue;
        safeQuery[key] = key === '__pms_path' ? safeRoute(String(value)) || '[invalid]' : '[redacted]';
      }
      console.log('[pms-debug-path]', JSON.stringify({
        layer: 'server-handler',
        method: request.method,
        rawUrl: safeApiRequestUrl(rawUrl),
        originalUrl: request.originalUrl ? safeApiRequestUrl(request.originalUrl) : null,
        query: safeQuery,
        headers: {
          matched: safePathSource(firstHeaderString(headers['x-matched-path'])),
          invoke: safePathSource(firstHeaderString(headers['x-invoke-path'])),
          pmsPath: safePathSource(firstHeaderString(headers['x-pms-path'])),
          vercelUrl: firstHeaderString(headers['x-vercel-deployment-url']) || null,
          referer: safePathSource(apiPathFromReferer(firstHeaderString(headers.referer))?.pathname),
          hasVercelForwardedFor: Boolean(headers['x-vercel-forwarded-for']),
          nowMatches: safeRoute(apiPathFromRouteMatches(firstHeaderString(headers['x-now-route-matches'])))
            || (headers['x-now-route-matches'] ? '[present]' : null),
          allKeys: Object.keys(headers)
        },
        resolvedPathname: url.pathname
      }));
    }
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { error: 'Method not allowed.' });
      return serveStatic(request, response, url);
    }
    if (url.pathname === '/api/index') {
      if (process.env.VERCEL) {
        console.error('[pms-unresolved-api-route]', JSON.stringify({
          method: request.method,
          rawUrl: safeApiRequestUrl(rawUrl),
          originalUrl: request.originalUrl ? safeApiRequestUrl(request.originalUrl) : null,
          query: Object.fromEntries([...new Set([...rawQueryParams.keys(), ...Object.keys(requestQuery)])]
            .map(key => [key, key === '__pms_path' ? safeRoute(String(forwardedPath)) || '[invalid]' : '[redacted]'])),
          matchedHeader: safePathSource(firstHeaderString(headers['x-matched-path'])),
          invokeHeader: safePathSource(firstHeaderString(headers['x-invoke-path'])),
          nowRouteMatches: safeRoute(apiPathFromRouteMatches(firstHeaderString(headers['x-now-route-matches'])))
            || (headers['x-now-route-matches'] ? '[present]' : null),
          resolvedPathname: url.pathname
        }));
      }
      return sendJson(response, 404, { error: 'Unable to determine API route.' });
    }
    stage = 'database initialization';
    await ensureDbReady();
    stage = 'request handling';
    return await routeApi(request, response, url);
  } catch (error) {
    const status = error.status || 500;
    if (status === 500) {
      console.error('[pms-request-error]', {
        method: request.method,
        path: requestPath,
        stage,
        initializationPhase: error.initializationPhase,
        ...errorDetails(error)
      });
    }
    if (response.headersSent || response.destroyed) return;
    return sendJson(response, status, { error: status === 500 ? 'An unexpected server error occurred.' : error.message });
  }
  });
}

module.exports = handler;

if (require.main === module) {
  const server = http.createServer(handler);
  ensureDbReady().then(() => {
    server.listen(port, host, async () => {
      console.log(`HOPR PMS listening on ${host}:${port}`);
      if (!await db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get()) {
        console.warn(process.env.NODE_ENV === 'production'
          ? 'No admin account exists. Provision PMS_ADMIN_EMAIL and PMS_ADMIN_PASSWORD using the deployment secret manager.'
          : 'No admin account exists. Open the local setup page to create one.');
      }
    });
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });

  function shutdown() {
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}