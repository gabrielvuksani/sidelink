-- The tables of a database that the released version 0.8.6 made, as it made them.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
CREATE TABLE apple_accounts (
  id TEXT PRIMARY KEY,
  apple_id TEXT NOT NULL UNIQUE,
  team_id TEXT NOT NULL,
  team_name TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'unknown',
  status TEXT NOT NULL DEFAULT 'unauthenticated',
  password_encrypted TEXT,
  cookies_json TEXT,
  last_auth_at TEXT,
  created_at TEXT NOT NULL
, session_id TEXT);
CREATE TABLE certificates (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  serial_number TEXT NOT NULL,
  common_name TEXT NOT NULL,
  certificate_pem TEXT NOT NULL,
  private_key_pem_enc TEXT NOT NULL,
  portal_certificate_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
);
CREATE TABLE app_ids (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  portal_app_id_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  name TEXT NOT NULL,
  original_bundle_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
);
CREATE TABLE provisioning_profiles (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  portal_profile_id TEXT NOT NULL,
  app_id_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  profile_data TEXT NOT NULL,
  file_path TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (app_id_id) REFERENCES app_ids(id) ON DELETE CASCADE
);
CREATE TABLE device_registrations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  udid TEXT NOT NULL,
  portal_device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
  UNIQUE(account_id, udid)
);
CREATE TABLE ipas (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  original_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  bundle_id TEXT NOT NULL,
  bundle_name TEXT NOT NULL,
  bundle_version TEXT NOT NULL,
  bundle_short_version TEXT NOT NULL,
  min_os_version TEXT,
  icon_data TEXT,
  entitlements TEXT,
  warnings TEXT,
  uploaded_at TEXT NOT NULL
, extensions TEXT DEFAULT '[]');
CREATE TABLE logs (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  meta TEXT,
  at TEXT NOT NULL
);
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL
);
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE auth_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  ip TEXT,
  success INTEGER NOT NULL DEFAULT 0,
  attempted_at TEXT NOT NULL
);
CREATE TABLE job_command_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  step_name TEXT,
  command TEXT NOT NULL,
  args TEXT,
  cwd TEXT,
  exit_code INTEGER,
  stdout TEXT,
  stderr TEXT,
  duration_ms INTEGER,
  notes TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);
CREATE TABLE "jobs" (
  id TEXT PRIMARY KEY,
  ipa_id TEXT,
  device_udid TEXT NOT NULL,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  current_step TEXT,
  steps_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, include_extensions INTEGER NOT NULL DEFAULT 0, bundle_id_strategy TEXT NOT NULL DEFAULT 'deterministic', custom_display_name TEXT,
  FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
);
CREATE TABLE app_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  identifier TEXT,
  icon_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  cached_manifest TEXT,
  last_fetched_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE "installed_apps" (
  id TEXT PRIMARY KEY,
  device_udid TEXT NOT NULL,
  account_id TEXT NOT NULL,
  ipa_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  bundle_id TEXT NOT NULL,
  original_bundle_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  app_version TEXT NOT NULL,
  certificate_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  signed_ipa_path TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_refresh_at TEXT,
  refresh_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
  UNIQUE(device_udid, account_id, bundle_id)
);
CREATE TABLE bundle_id_mappings (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  device_udid TEXT NOT NULL,
  original_bundle_id TEXT NOT NULL,
  effective_bundle_id TEXT NOT NULL,
  strategy TEXT NOT NULL DEFAULT 'deterministic',
  display_name TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
  UNIQUE(account_id, team_id, device_udid, original_bundle_id)
);
CREATE TABLE job_logs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  step TEXT,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  meta TEXT,
  at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
);
CREATE INDEX idx_logs_at ON logs(at DESC);
CREATE INDEX idx_auth_attempts_user ON auth_attempts(username, attempted_at);
CREATE INDEX idx_job_command_runs_job ON job_command_runs(job_id);
CREATE INDEX idx_certs_account ON certificates(account_id, team_id);
CREATE INDEX idx_jobs_status ON jobs(status);
CREATE INDEX idx_jobs_device ON jobs(device_udid);
CREATE INDEX idx_app_sources_enabled ON app_sources(enabled);
CREATE INDEX idx_app_sources_builtin ON app_sources(is_builtin);
CREATE INDEX idx_installed_expires ON installed_apps(expires_at);
CREATE INDEX idx_installed_status ON installed_apps(status);
CREATE INDEX idx_bid_map_lookup ON bundle_id_mappings(account_id, team_id, original_bundle_id);
CREATE INDEX idx_job_logs_job_at ON job_logs(job_id, at DESC);
INSERT INTO settings (key, value) VALUES ('schema_version', '11');
