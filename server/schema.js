export const schema = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','admin','customer','field_worker')), status TEXT NOT NULL DEFAULT 'active', terms_accepted_at TEXT, terms_version TEXT);
CREATE TABLE IF NOT EXISTS shops (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, location TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', bw INTEGER NOT NULL DEFAULT 200 CHECK(bw > 0), color INTEGER NOT NULL DEFAULT 1000 CHECK(color > 0), version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), payload BYTEA NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, expires TEXT NOT NULL, object_key TEXT, byte_size INTEGER);
CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), document_id TEXT NOT NULL, token TEXT NOT NULL, options TEXT NOT NULL, pages INTEGER NOT NULL, sides INTEGER NOT NULL, sheets INTEGER NOT NULL, amount INTEGER NOT NULL, version INTEGER NOT NULL, expires TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), document_id TEXT NOT NULL, token TEXT NOT NULL, options TEXT NOT NULL, pages INTEGER NOT NULL, sides INTEGER NOT NULL, sheets INTEGER NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, payment TEXT NOT NULL DEFAULT 'pending', status TEXT NOT NULL DEFAULT 'awaiting_payment', created TEXT NOT NULL, deleted_at TEXT, completed_at TEXT, provider_order TEXT UNIQUE, file_name TEXT DEFAULT 'document.pdf', priority INTEGER DEFAULT 0, target_device_id TEXT);
CREATE TABLE IF NOT EXISTS transactions (id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id), shop_id TEXT NOT NULL REFERENCES shops(id), amount INTEGER NOT NULL, method TEXT NOT NULL, reference TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payment_events (id TEXT PRIMARY KEY, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS orders_shop ON orders(shop_id, created);
CREATE INDEX IF NOT EXISTS documents_expiry ON documents(expires);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires TEXT NOT NULL, mfa INTEGER NOT NULL DEFAULT 0, last_seen TEXT, user_agent TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS rate_limits (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mfa (user_id TEXT PRIMARY KEY REFERENCES users(id), payload BYTEA NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, last_step BIGINT NOT NULL DEFAULT -1, recovery_codes TEXT DEFAULT '[]', created TEXT);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, public_key BYTEA NOT NULL, counter BIGINT NOT NULL DEFAULT 0, device_type TEXT, backed_up INTEGER DEFAULT 0, transports TEXT, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id);
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1, heartbeat TEXT, color INTEGER NOT NULL DEFAULT 0, duplex INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, paused_note TEXT, cap_source TEXT, health TEXT, health_detail TEXT, health_checked TEXT, health_source TEXT, det_color INTEGER, det_duplex INTEGER, det_at TEXT, port_name TEXT, driver_name TEXT, connection_type TEXT, is_default INTEGER NOT NULL DEFAULT 0, paper_sizes TEXT DEFAULT '[]', resolution_dpi INTEGER, machine_name TEXT, connector_id TEXT, connector_version TEXT, queue_jobs INTEGER DEFAULT 0, display_name TEXT, os_default INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS devices_shop_connector_active_name ON devices(shop_id, COALESCE(connector_id, ''), LOWER(name)) WHERE active=1;
CREATE TABLE IF NOT EXISTS connectors (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), machine_id TEXT, machine_name TEXT, version TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')), token_hash TEXT UNIQUE, drivers_json TEXT DEFAULT '[]', last_heartbeat TEXT, last_scan TEXT, created TEXT NOT NULL, revoked_at TEXT, display_name TEXT);
CREATE INDEX IF NOT EXISTS connectors_shop ON connectors(shop_id, status);
CREATE TABLE IF NOT EXISTS connector_pairings (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), token_hash TEXT NOT NULL UNIQUE, link_code TEXT, expires TEXT NOT NULL, used_at TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS connector_commands (
  id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), connector_id TEXT NOT NULL REFERENCES connectors(id),
  type TEXT NOT NULL CHECK(type IN ('scan','connect-printer','disconnect-printer','add-network-printer','set-default')),
  payload TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','done','failed')),
  result TEXT, error TEXT, created TEXT NOT NULL, expires TEXT NOT NULL, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS connector_commands_due ON connector_commands(connector_id, state, created);
CREATE TABLE IF NOT EXISTS print_leases (order_id TEXT PRIMARY KEY REFERENCES orders(id), device_id TEXT NOT NULL REFERENCES devices(id), token TEXT NOT NULL, expires TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'claimed', detail TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS refunds (order_id TEXT PRIMARY KEY REFERENCES orders(id), shop_id TEXT NOT NULL REFERENCES shops(id), amount INTEGER NOT NULL, method TEXT NOT NULL, state TEXT NOT NULL, reference TEXT, reason TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shop_route_accounts (
  shop_id TEXT NOT NULL REFERENCES shops(id), mode TEXT NOT NULL CHECK(mode IN ('test','live')),
  account_id TEXT NOT NULL, product_id TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  fee_bps INTEGER NOT NULL DEFAULT 0 CHECK(fee_bps>=0 AND fee_bps<10000),
  verified_at TEXT NOT NULL, PRIMARY KEY(shop_id,mode), UNIQUE(mode,account_id)
);
CREATE TABLE IF NOT EXISTS order_gateway_finance (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), mode TEXT NOT NULL CHECK(mode IN ('test','live')),
  route_account_id TEXT, transfer_id TEXT UNIQUE, settlement_id TEXT, transfer_amount INTEGER,
  transfer_state TEXT NOT NULL DEFAULT 'awaiting_capture', settlement_state TEXT, reversed_amount INTEGER NOT NULL DEFAULT 0,
  release_requested_at TEXT, checked_at TEXT, next_check TEXT, review_reason TEXT
);
CREATE TABLE IF NOT EXISTS order_refund_requests (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), requested_by TEXT NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK(state IN ('requested','rejected','submitting','pending','processed','failed','review')),
  reason TEXT NOT NULL, provider_refund_id TEXT UNIQUE, created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_gateway_refunds (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), amount INTEGER NOT NULL CHECK(amount > 0),
  state TEXT NOT NULL CHECK(state IN ('pending','processed','failed')), updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_gateway_disputes (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), state TEXT NOT NULL, provider_timestamp BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_gateway_signals (
  event_id TEXT PRIMARY KEY, payment_id TEXT NOT NULL, payload TEXT NOT NULL, created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS order_gateway_finance_due ON order_gateway_finance(mode,next_check);
CREATE INDEX IF NOT EXISTS order_gateway_refunds_order ON order_gateway_refunds(order_id);
CREATE INDEX IF NOT EXISTS order_gateway_disputes_order ON order_gateway_disputes(order_id);
CREATE INDEX IF NOT EXISTS order_gateway_signals_payment ON order_gateway_signals(payment_id,created);
CREATE TABLE IF NOT EXISTS shop_payout_requests (
  id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), mode TEXT NOT NULL CHECK(mode IN ('test','live')),
  account_id TEXT NOT NULL, requested_by TEXT NOT NULL REFERENCES users(id), decided_by TEXT REFERENCES users(id),
  decision TEXT NOT NULL DEFAULT 'requested' CHECK(decision IN ('requested','approved','declined')),
  gross BIGINT NOT NULL CHECK(gross>0), fee BIGINT NOT NULL CHECK(fee>=0), net BIGINT NOT NULL CHECK(net>0 AND net=gross-fee),
  created TEXT NOT NULL, decided_at TEXT, decision_reason TEXT,
  transfer_reference TEXT, transferred_at TEXT, transferred_by TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS shop_payout_destinations (
  shop_id TEXT PRIMARY KEY REFERENCES shops(id),
  method TEXT NOT NULL CHECK(method IN ('upi','bank')),
  upi_id TEXT,
  account_holder TEXT,
  bank_name TEXT,
  account_number TEXT,
  account_number_enc TEXT,
  account_number_last4 TEXT,
  ifsc TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_payout_items (
  payout_id TEXT NOT NULL REFERENCES shop_payout_requests(id), order_id TEXT NOT NULL REFERENCES orders(id),
  gross INTEGER NOT NULL CHECK(gross>0), net INTEGER NOT NULL CHECK(net>0 AND net<=gross),
  state TEXT NOT NULL CHECK(state IN ('reserved','sending','released','review','declined')),
  next_attempt TEXT, error_message TEXT, PRIMARY KEY(payout_id,order_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_payout_one_reservation ON shop_payout_items(order_id) WHERE state<>'declined';
CREATE INDEX IF NOT EXISTS shop_payout_by_shop ON shop_payout_requests(shop_id,created,id);
CREATE INDEX IF NOT EXISTS shop_payout_due ON shop_payout_items(state,next_attempt);
CREATE TABLE IF NOT EXISTS shop_finance_postings (
  id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), order_id TEXT NOT NULL REFERENCES orders(id),
  mode TEXT NOT NULL CHECK(mode IN ('test','live')), operation TEXT NOT NULL, source TEXT NOT NULL,
  debit TEXT NOT NULL, credit TEXT NOT NULL CHECK(credit<>debit), amount BIGINT NOT NULL CHECK(amount>0),
  created TEXT NOT NULL, UNIQUE(order_id,operation)
);
CREATE INDEX IF NOT EXISTS shop_finance_postings_statement ON shop_finance_postings(shop_id,mode,created,id);
CREATE TABLE IF NOT EXISTS shop_fee_rules (
  id TEXT PRIMARY KEY, shop_id TEXT REFERENCES shops(id), mode TEXT NOT NULL CHECK(mode IN ('test','live')),
  percentage_bps INTEGER NOT NULL CHECK(percentage_bps>=0 AND percentage_bps<10000),
  fixed_paise INTEGER NOT NULL CHECK(fixed_paise>=0), min_paise INTEGER NOT NULL CHECK(min_paise>=0),
  max_paise INTEGER CHECK(max_paise>=min_paise), effective_at TEXT NOT NULL,
  actor TEXT NOT NULL REFERENCES users(id), created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS shop_fee_rules_current ON shop_fee_rules(mode,shop_id,effective_at);
CREATE TABLE IF NOT EXISTS shop_settlement_policy (
  mode TEXT PRIMARY KEY CHECK(mode IN ('test','live')),
  settlement_days INTEGER NOT NULL DEFAULT 2 CHECK(settlement_days >= 0 AND settlement_days <= 30),
  updated_at TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS shop_refund_amounts (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), receipt TEXT NOT NULL UNIQUE,
  amount INTEGER NOT NULL CHECK(amount>0), prior_amount INTEGER NOT NULL CHECK(prior_amount>=0), created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_fee_snapshots (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), rule_id TEXT REFERENCES shop_fee_rules(id),
  gross INTEGER NOT NULL CHECK(gross>0), fee INTEGER NOT NULL CHECK(fee>=0),
  net INTEGER NOT NULL CHECK(net>0 AND net=gross-fee), created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_bank_reviews (
  id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id),
  mode TEXT NOT NULL CHECK(mode IN ('test','live')), requested_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK(status IN ('pending','verified','declined')),
  account_id TEXT, product_id TEXT, requested_at TEXT NOT NULL,
  reviewed_by TEXT REFERENCES users(id), reviewed_at TEXT, reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_bank_review_pending ON shop_bank_reviews(shop_id,mode) WHERE status='pending';
CREATE TABLE IF NOT EXISTS shop_payout_holds (
  payout_id TEXT PRIMARY KEY REFERENCES shop_payout_requests(id), reason TEXT NOT NULL,
  actor TEXT NOT NULL REFERENCES users(id), created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_bank_settlement_evidence (
  settlement_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('test','live')),
  scope TEXT NOT NULL CHECK(scope IN ('shop','company')),
  utr TEXT NOT NULL, amount BIGINT NOT NULL CHECK(amount>0), credited_on TEXT NOT NULL,
  actor TEXT NOT NULL REFERENCES users(id), created TEXT NOT NULL, PRIMARY KEY(mode,scope,settlement_id)
);
CREATE TABLE IF NOT EXISTS shop_checkout_buyers (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), user_id TEXT NOT NULL REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS shop_reconciliation_runs (
  mode TEXT NOT NULL CHECK(mode IN ('test','live')), day TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0 CHECK(cursor>=0), next_check TEXT,
  completed_at TEXT, error TEXT, PRIMARY KEY(mode,day)
);
CREATE TABLE IF NOT EXISTS shop_reconciliation_items (
  mode TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, provider_id TEXT NOT NULL, settlement_id TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK(amount>=0), fee BIGINT NOT NULL CHECK(fee>=0), tax BIGINT NOT NULL CHECK(tax>=0),
  PRIMARY KEY(mode,day,kind,provider_id,settlement_id),
  FOREIGN KEY(mode,day) REFERENCES shop_reconciliation_runs(mode,day)
);
CREATE TABLE IF NOT EXISTS worker_status (id TEXT PRIMARY KEY, last_success TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires);
CREATE TABLE IF NOT EXISTS shop_payments (shop_id TEXT PRIMARY KEY REFERENCES shops(id), upi_id TEXT NOT NULL, payee TEXT NOT NULL, qr_image TEXT);
CREATE TABLE IF NOT EXISTS upi_receipts (order_id TEXT PRIMARY KEY REFERENCES orders(id), upi_id TEXT NOT NULL, payee TEXT NOT NULL, reference TEXT, reported_at TEXT);
CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), token TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, expires TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS upload_chunks (upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE, part INTEGER NOT NULL, payload BYTEA NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, object_key TEXT, PRIMARY KEY(upload_id,part));
CREATE TABLE IF NOT EXISTS preparations (id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id), token TEXT NOT NULL, files TEXT NOT NULL, options TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', device_id TEXT, expires TEXT NOT NULL, created TEXT NOT NULL, error TEXT);
CREATE INDEX IF NOT EXISTS transactions_shop ON transactions(shop_id,created,id);
CREATE INDEX IF NOT EXISTS refunds_shop ON refunds(shop_id);
CREATE INDEX IF NOT EXISTS preparations_queue ON preparations(shop_id,state,created);
CREATE INDEX IF NOT EXISTS preparations_expiry ON preparations(expires);
CREATE INDEX IF NOT EXISTS uploads_expiry ON uploads(expires);
CREATE INDEX IF NOT EXISTS devices_shop ON devices(shop_id,active,heartbeat);
CREATE INDEX IF NOT EXISTS leases_device ON print_leases(device_id,state);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_shop_per_owner ON shops(owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS unique_upi_collection ON transactions(shop_id,reference) WHERE method='upi';
CREATE TABLE IF NOT EXISTS idempotency_keys (key TEXT PRIMARY KEY, actor TEXT NOT NULL, operation TEXT NOT NULL, resource_id TEXT, response_status INTEGER NOT NULL, response_body TEXT NOT NULL, expires TEXT NOT NULL, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idempotency_expires ON idempotency_keys(expires);
CREATE TABLE IF NOT EXISTS order_history (id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, from_status TEXT NOT NULL, to_status TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS order_history_order ON order_history(order_id, created);
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, shop_id TEXT REFERENCES shops(id), user_id TEXT REFERENCES users(id), order_id TEXT REFERENCES orders(id), event_type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, data TEXT DEFAULT '{}', is_read INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS notifications_shop ON notifications(shop_id, created);
CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id, created);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS orders_shop_status ON orders(shop_id, status);
CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_created ON audit(created);
CREATE INDEX IF NOT EXISTS audit_finance_target ON audit(target,action);
CREATE INDEX IF NOT EXISTS orders_created ON orders(created);
CREATE INDEX IF NOT EXISTS quotes_expires ON quotes(expires);
CREATE INDEX IF NOT EXISTS leases_expires ON print_leases(expires, state);
CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('business','education')), name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','suspended','rejected','closed')), features TEXT NOT NULL DEFAULT '{}', legacy_shop_id TEXT UNIQUE, approved_by TEXT, approved_at TEXT, created TEXT NOT NULL, dek_wrapped TEXT, dek_destroyed_at TEXT);
CREATE TABLE IF NOT EXISTS memberships (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), user_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created TEXT NOT NULL, UNIQUE(user_id, org_id, role));
CREATE INDEX IF NOT EXISTS memberships_user ON memberships(user_id, status);
CREATE INDEX IF NOT EXISTS memberships_org ON memberships(org_id, role);
CREATE TABLE IF NOT EXISTS organization_registrations (id TEXT PRIMARY KEY, org_type TEXT NOT NULL CHECK(org_type IN ('business','education')), org_name TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', rep_name TEXT NOT NULL, rep_email TEXT NOT NULL, rep_phone TEXT, admin_name TEXT NOT NULL, admin_email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','under_review','needs_info','approved','rejected')), verify_token_hash TEXT, status_token_hash TEXT NOT NULL, email_verified_at TEXT, reviewed_by TEXT, reviewed_at TEXT, decision_reason TEXT, organization_id TEXT, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS registrations_status ON organization_registrations(status, created);
CREATE TABLE IF NOT EXISTS invitations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), email TEXT NOT NULL, role TEXT NOT NULL, registration_id TEXT, token_hash TEXT NOT NULL UNIQUE, expires TEXT NOT NULL, used_at TEXT, created_by TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS auth_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires TEXT NOT NULL, used_at TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log_v2 (id TEXT PRIMARY KEY, org_id TEXT, actor_type TEXT NOT NULL, actor_id TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, data TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_v2_org ON audit_log_v2(org_id, created);
CREATE TABLE IF NOT EXISTS email_outbox (id TEXT PRIMARY KEY, to_email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', error TEXT, created TEXT NOT NULL, sent_at TEXT);
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','revoked')), campus_id TEXT, version TEXT, hostname TEXT, os TEXT, instance_id TEXT, last_seen TEXT, enrol_hash TEXT UNIQUE, enrol_expires TEXT, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agents_org ON agents(org_id, status);
CREATE TABLE IF NOT EXISTS agent_credentials (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), hash TEXT NOT NULL UNIQUE, created TEXT NOT NULL, expires TEXT, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS printers (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), agent_id TEXT NOT NULL REFERENCES agents(id), windows_name TEXT NOT NULL, display_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')), cap_color INTEGER, cap_duplex INTEGER, cap_source TEXT, connection_class TEXT NOT NULL DEFAULT 'usb' CHECK(connection_class IN ('usb','network')), device_status TEXT, paused INTEGER NOT NULL DEFAULT 0, last_seen TEXT, epoch INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, UNIQUE(org_id, agent_id, windows_name));
CREATE INDEX IF NOT EXISTS printers_org ON printers(org_id, status);
CREATE TABLE IF NOT EXISTS printer_pools (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL, scheduler TEXT NOT NULL DEFAULT 'fifo_priority', is_default INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, vtime DOUBLE PRECISION NOT NULL DEFAULT 0, weights TEXT, aging_rate DOUBLE PRECISION NOT NULL DEFAULT 0.05, max_wait_seconds INTEGER NOT NULL DEFAULT 900, user_cap INTEGER NOT NULL DEFAULT 5, UNIQUE(org_id, name));
CREATE TABLE IF NOT EXISTS pool_members (pool_id TEXT NOT NULL REFERENCES printer_pools(id), printer_id TEXT NOT NULL REFERENCES printers(id), PRIMARY KEY(pool_id, printer_id));
CREATE TABLE IF NOT EXISTS stored_objects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), driver TEXT NOT NULL DEFAULT 'db', size INTEGER NOT NULL, sha256 TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, payload BYTEA NOT NULL, expires TEXT NOT NULL, deleted_at TEXT, created TEXT NOT NULL, owner_id TEXT, enc TEXT NOT NULL DEFAULT 'global', purged_at TEXT);
CREATE INDEX IF NOT EXISTS stored_objects_expiry ON stored_objects(expires);
CREATE TABLE IF NOT EXISTS print_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), pool_id TEXT NOT NULL REFERENCES printer_pools(id), submitter_id TEXT, class TEXT NOT NULL DEFAULT 'staff', status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','claimed','submitted','completed','failed','uncertain','cancelled')), object_id TEXT REFERENCES stored_objects(id), options TEXT NOT NULL DEFAULT '{}', pages INTEGER NOT NULL CHECK(pages > 0), sheets INTEGER NOT NULL DEFAULT 1, requires_color INTEGER NOT NULL DEFAULT 0, requires_duplex INTEGER NOT NULL DEFAULT 0, priority_boost INTEGER NOT NULL DEFAULT 0, payer TEXT NOT NULL DEFAULT 'institution', cost_minor INTEGER NOT NULL DEFAULT 0, pages_printed INTEGER, enqueued_at TEXT NOT NULL, finished_at TEXT, vft DOUBLE PRECISION, sort_key DOUBLE PRECISION);
CREATE TABLE IF NOT EXISTS wallet_accounts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), owner_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('student','revenue','external')), currency TEXT NOT NULL DEFAULT 'INR', created TEXT NOT NULL, UNIQUE(org_id, owner_id, kind));
CREATE TABLE IF NOT EXISTS wallet_balances (account_id TEXT PRIMARY KEY REFERENCES wallet_accounts(id), available_minor BIGINT NOT NULL DEFAULT 0, held_minor BIGINT NOT NULL DEFAULT 0, version BIGINT NOT NULL DEFAULT 0, allow_negative INTEGER NOT NULL DEFAULT 0, CHECK(allow_negative = 1 OR (available_minor >= 0 AND held_minor >= 0)));
CREATE TABLE IF NOT EXISTS ledger_entries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), account_id TEXT NOT NULL REFERENCES wallet_accounts(id), txn_id TEXT NOT NULL, kind TEXT NOT NULL, available_delta BIGINT NOT NULL, held_delta BIGINT NOT NULL, idem_key TEXT NOT NULL, ref_type TEXT, ref_id TEXT, note TEXT, actor TEXT, created TEXT NOT NULL, UNIQUE(org_id, idem_key));
CREATE INDEX IF NOT EXISTS ledger_account ON ledger_entries(account_id, created);
CREATE INDEX IF NOT EXISTS ledger_txn ON ledger_entries(txn_id);
CREATE TABLE IF NOT EXISTS wallet_holds (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), account_id TEXT NOT NULL REFERENCES wallet_accounts(id), job_id TEXT NOT NULL UNIQUE, amount_minor BIGINT NOT NULL CHECK(amount_minor > 0), state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','captured','released')), created TEXT NOT NULL, closed TEXT);
CREATE TABLE IF NOT EXISTS offline_reservations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), account_id TEXT NOT NULL REFERENCES wallet_accounts(id), user_id TEXT NOT NULL, agent_id TEXT NOT NULL REFERENCES agents(id), limit_minor BIGINT NOT NULL CHECK(limit_minor > 0), spent_minor BIGINT NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','closing','closed','expired')), pin_salt TEXT NOT NULL, pin_hash TEXT NOT NULL, expires TEXT NOT NULL, created TEXT NOT NULL, closed TEXT, CHECK(spent_minor >= 0 AND spent_minor <= limit_minor));
CREATE INDEX IF NOT EXISTS offline_res_agent ON offline_reservations(agent_id, state);
CREATE INDEX IF NOT EXISTS offline_res_user ON offline_reservations(user_id, state);
CREATE TABLE IF NOT EXISTS offline_sync_log (agent_id TEXT NOT NULL, seq BIGINT NOT NULL, kind TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY(agent_id, seq, kind));
CREATE TABLE IF NOT EXISTS offline_staff_pins (user_id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), pin_salt TEXT NOT NULL, pin_hash TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reconciliation_cases (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), kind TEXT NOT NULL, ref TEXT, detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL, resolved TEXT);
CREATE TABLE IF NOT EXISTS payment_settings (org_id TEXT PRIMARY KEY REFERENCES organizations(id), provider TEXT NOT NULL DEFAULT 'razorpay', key_id TEXT NOT NULL, secret_enc TEXT NOT NULL, webhook_secret_enc TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('test','live')), webhook_token TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payment_intents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), user_id TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'razorpay', provider_order_id TEXT UNIQUE, provider_payment_id TEXT, amount_minor BIGINT NOT NULL CHECK(amount_minor > 0), state TEXT NOT NULL DEFAULT 'created' CHECK(state IN ('created','captured','failed')), idem_key TEXT NOT NULL, created TEXT NOT NULL, captured_at TEXT, UNIQUE(org_id, user_id, idem_key));
CREATE INDEX IF NOT EXISTS payment_intents_org ON payment_intents(org_id, state, created);
CREATE TABLE IF NOT EXISTS gateway_events (provider TEXT NOT NULL, event_id TEXT NOT NULL, org_id TEXT NOT NULL, type TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'received', detail TEXT, created TEXT NOT NULL, PRIMARY KEY(provider, event_id));
CREATE TABLE IF NOT EXISTS refunds_v2 (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), user_id TEXT NOT NULL, intent_id TEXT NOT NULL REFERENCES payment_intents(id), provider_refund_id TEXT, amount_minor BIGINT NOT NULL CHECK(amount_minor > 0), state TEXT NOT NULL CHECK(state IN ('pending','issued','processed','failed')), reason TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), kind TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL, opened TEXT NOT NULL, last_seen TEXT NOT NULL, resolved_at TEXT, notified_at TEXT, UNIQUE(org_id, kind, subject));
CREATE TABLE IF NOT EXISTS webhook_endpoints (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), url TEXT NOT NULL, secret_sealed TEXT NOT NULL, events TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')), created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id), event_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','dead')), attempts INTEGER NOT NULL DEFAULT 0, next_attempt TEXT NOT NULL, last_status INTEGER, last_error TEXT, created TEXT NOT NULL, delivered_at TEXT);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(status, next_attempt);
CREATE TABLE IF NOT EXISTS queue_classes (pool_id TEXT NOT NULL REFERENCES printer_pools(id), class TEXT NOT NULL, f_last DOUBLE PRECISION NOT NULL DEFAULT 0, PRIMARY KEY(pool_id, class));
CREATE INDEX IF NOT EXISTS print_jobs_queue ON print_jobs(org_id, pool_id, status, priority_boost, enqueued_at);
CREATE TABLE IF NOT EXISTS print_attempts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), job_id TEXT NOT NULL REFERENCES print_jobs(id), printer_id TEXT NOT NULL REFERENCES printers(id), agent_id TEXT NOT NULL REFERENCES agents(id), attempt_no INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'claimed' CHECK(state IN ('claimed','submitted','uncertain','completed','failed','expired','cancelled')), lease_token_hash TEXT NOT NULL, lease_expires TEXT NOT NULL, pages_reported INTEGER, error TEXT, created TEXT NOT NULL, finished TEXT, UNIQUE(job_id, attempt_no));
CREATE UNIQUE INDEX IF NOT EXISTS one_live_attempt_per_job ON print_attempts(job_id) WHERE state IN ('claimed','submitted','uncertain');
CREATE INDEX IF NOT EXISTS print_attempts_printer ON print_attempts(printer_id, state);
CREATE INDEX IF NOT EXISTS print_attempts_lease ON print_attempts(state, lease_expires);
CREATE TABLE IF NOT EXISTS queue_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, job_id TEXT NOT NULL, type TEXT NOT NULL, actor TEXT, data TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS queue_events_job ON queue_events(job_id, created);
CREATE TABLE IF NOT EXISTS agent_health_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, agent_id TEXT NOT NULL, printer_id TEXT, kind TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS institution_settings (org_id TEXT PRIMARY KEY REFERENCES organizations(id), policies TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS campuses (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')), created TEXT NOT NULL, UNIQUE(org_id, name));
CREATE TABLE IF NOT EXISTS departments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id), campus_id TEXT REFERENCES campuses(id), name TEXT NOT NULL, code TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')), created TEXT NOT NULL, UNIQUE(org_id, name));
CREATE TABLE IF NOT EXISTS pool_departments (pool_id TEXT NOT NULL REFERENCES printer_pools(id), department_id TEXT NOT NULL REFERENCES departments(id), PRIMARY KEY(pool_id, department_id));
CREATE TABLE IF NOT EXISTS edu_profiles (user_id TEXT PRIMARY KEY REFERENCES users(id), org_id TEXT NOT NULL REFERENCES organizations(id), kind TEXT NOT NULL CHECK(kind IN ('staff','student')), college_id TEXT NOT NULL, name TEXT NOT NULL, department_id TEXT REFERENCES departments(id), campus_id TEXT REFERENCES campuses(id), status TEXT NOT NULL DEFAULT 'invited' CHECK(status IN ('invited','active','suspended','graduated')), created TEXT NOT NULL, UNIQUE(org_id, kind, college_id));
CREATE INDEX IF NOT EXISTS edu_profiles_org ON edu_profiles(org_id, kind, department_id);
CREATE TABLE IF NOT EXISTS field_worker_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  full_name TEXT NOT NULL,
  phone TEXT,
  region TEXT,
  created_by TEXT REFERENCES users(id),
  created TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS field_worker_shops (
  shop_id TEXT PRIMARY KEY REFERENCES shops(id),
  worker_id TEXT NOT NULL REFERENCES users(id),
  assigned_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
  notes TEXT,
  assigned_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS field_worker_shops_worker ON field_worker_shops(worker_id, status);
CREATE TABLE IF NOT EXISTS shop_onboarding_progress (
  shop_id TEXT PRIMARY KEY REFERENCES shops(id),
  worker_id TEXT REFERENCES users(id),
  pricing_configured_at TEXT,
  connector_paired_at TEXT,
  printer_connected_at TEXT,
  test_print_status TEXT NOT NULL DEFAULT 'pending' CHECK(test_print_status IN ('pending','queued','passed','failed')),
  test_print_order_id TEXT,
  test_print_device_id TEXT,
  test_print_at TEXT,
  razorpay_test_status TEXT NOT NULL DEFAULT 'pending' CHECK(razorpay_test_status IN ('pending','created','passed','failed')),
  razorpay_test_order_id TEXT,
  razorpay_payment_id TEXT,
  razorpay_mode TEXT,
  razorpay_tested_at TEXT,
  payout_ready INTEGER NOT NULL DEFAULT 0,
  payout_checked_at TEXT,
  submitted_at TEXT,
  approved_at TEXT,
  approved_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS shop_onboarding_worker ON shop_onboarding_progress(worker_id, updated_at);
CREATE TABLE IF NOT EXISTS field_worker_activity (
  id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL REFERENCES users(id),
  shop_id TEXT REFERENCES shops(id),
  step_key TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS field_activity_worker ON field_worker_activity(worker_id, created);
CREATE INDEX IF NOT EXISTS field_activity_shop ON field_worker_activity(shop_id, created);
CREATE INDEX IF NOT EXISTS field_worker_shops_shop ON field_worker_shops(shop_id, status);
CREATE INDEX IF NOT EXISTS connectors_shop_created ON connectors(shop_id, created);
CREATE INDEX IF NOT EXISTS notifications_shop_unread ON notifications(shop_id, is_read, created);
CREATE TABLE IF NOT EXISTS shop_print_stations (
  shop_id TEXT PRIMARY KEY REFERENCES shops(id),
  mode TEXT NOT NULL DEFAULT 'auto' CHECK(mode IN ('auto','browser','email','connector')),
  station_heartbeat TEXT,
  station_color INTEGER NOT NULL DEFAULT 0,
  station_duplex INTEGER NOT NULL DEFAULT 0,
  printer_email TEXT,
  updated_at TEXT NOT NULL
);
`;
