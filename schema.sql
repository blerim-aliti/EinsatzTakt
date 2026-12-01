CREATE TABLE IF NOT EXISTS companies (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    branch TEXT,
    street TEXT,
    city TEXT,
    phone TEXT,
    chef_name TEXT NOT NULL,
    chef_email TEXT UNIQUE NOT NULL,
    chef_pass_hash TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS workers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    department TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_code, email)
);

CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name TEXT NOT NULL,
    budget DECIMAL(10,2) DEFAULT 0.00,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    worker_id INTEGER REFERENCES workers(id),
    worker_name TEXT NOT NULL,
    project_name TEXT NOT NULL,
    hours DECIMAL(5,2) NOT NULL,
    pause_mins INT DEFAULT 0,
    log_date DATE NOT NULL,
    lat VARCHAR(50),
    lng VARCHAR(50),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    worker_name TEXT NOT NULL,
    subject VARCHAR(255) NOT NULL,
    message TEXT NOT NULL,
    ticket_date DATE NOT NULL,
    status VARCHAR(50) DEFAULT 'offen',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    sess TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    worker_id INTEGER NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    shift_date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    break_mins INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    created_by_name TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS absences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    worker_id INTEGER NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    absence_type TEXT NOT NULL CHECK (absence_type IN ('sick', 'vacation', 'day_off')),
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'reported')),
    created_by_role TEXT NOT NULL CHECK (created_by_role IN ('chef', 'mitarbeiter')),
    created_by_name TEXT NOT NULL,
    decision_by_name TEXT,
    decision_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CHECK (start_date <= end_date)
);
