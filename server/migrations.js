// Versioned, recorded schema changes.
//
// The baseline schema is still created by `db.migrate()` (CREATE IF NOT EXISTS plus a list of additive
// ALTERs). That step runs with whatever database login the process has and deliberately tolerates
// "permission denied", so on its own it cannot tell an operator that a change did not land. Every change
// is therefore ALSO listed here: `up()` either performs it or *verifies* it, and a row in
// `schema_migrations` records that it did. A migration that cannot run is reported (and, with
// REQUIRE_MIGRATIONS=true, stops the server from starting) instead of being skipped silently.
//
import { backfillBusinessOrgs } from './orgs.js';

// Rules for new migrations: additive only (expand, backfill, contract in later releases), idempotent, no
// Business column drops or renames, and valid on both PostgreSQL (`postgres` true) and SQLite.
export const migrations = [
  {
    id: '0001_baseline',
    description: 'Original schema is present',
    async up(tx) {
      for (const table of ['users', 'shops', 'orders', 'devices', 'print_leases', 'transactions']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`);
    }
  },
  {
    id: '0002_device_pause',
    description: 'Printer pause state is stored in the database (devices.paused, devices.paused_note)',
    async up(tx) { await tx.query('SELECT paused, paused_note FROM devices LIMIT 1'); }
  },
  {
    id: '0003_housekeeping_indexes',
    description: 'Indexes used by admin lists, quote expiry and lease sweeps',
    async up(tx) {
      for (const sql of [
        'CREATE INDEX IF NOT EXISTS audit_created ON audit(created)',
        'CREATE INDEX IF NOT EXISTS orders_created ON orders(created)',
        'CREATE INDEX IF NOT EXISTS quotes_expires ON quotes(expires)',
        'CREATE INDEX IF NOT EXISTS leases_expires ON print_leases(expires, state)'
      ]) await tx.query(sql);
    }
  }
  ,
  {
    id: '0004_organizations',
    description: 'Organizations, memberships, registrations, invitations; every shop wrapped by a business organization',
    async up(tx) {
      for (const table of ['organizations', 'memberships', 'organization_registrations', 'invitations', 'auth_tokens', 'audit_log_v2', 'email_outbox']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`);
      await tx.query('SELECT organization_id FROM shops LIMIT 1');
      await backfillBusinessOrgs(tx);
    }
  }
  ,
  {
    id: '0005_agents_printers_queue',
    description: 'Agents, printers, pools, stored objects, print jobs, fenced attempts, queue and health events',
    async up(tx) {
      for (const table of ['agents', 'agent_credentials', 'printers', 'printer_pools', 'pool_members', 'stored_objects', 'print_jobs', 'print_attempts', 'queue_events', 'agent_health_events']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`);
    }
  }
  ,
  {
    id: '0006_institutions_people',
    description: 'Institution settings, campuses, departments, staff and student profiles',
    async up(tx) {
      for (const table of ['institution_settings', 'campuses', 'departments', 'edu_profiles']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`);
      await tx.query('SELECT owner_id FROM stored_objects LIMIT 1');
    }
  }
  ,
  {
    id: '0007_users_role_allows_customer',
    description: 'users.role accepts the placeholder role used by institution accounts',
    async up(tx, { postgres }) {
      if (postgres) {
        const rows = await tx.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid='smartprint.users'::regclass AND contype='c' AND conname='users_role_check'");
        if (rows.length && !String(rows[0].def).includes("'customer'")) throw new Error("users_role_check does not allow 'customer'; run npm run migrate with the database owner login");
      } else {
        const [table] = await tx.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
        if (table && !String(table.sql).includes("'customer'")) throw new Error("this SQLite file was created by an old version (users.role check without 'customer'); delete it or point SMARTPRINT_SQLITE_PATH at a new file");
      }
    }
  }
  ,
  {
    id: '0008_fair_queue',
    description: 'Fair-queue state: pool scheduler settings, job virtual finish time and sort key, per-class clocks',
    async up(tx) {
      await tx.query('SELECT vtime, weights, aging_rate, max_wait_seconds, user_cap FROM printer_pools LIMIT 1');
      await tx.query('SELECT vft, sort_key FROM print_jobs LIMIT 1');
      await tx.query('SELECT 1 FROM queue_classes LIMIT 1');
    }
  }
  ,
  {
    id: '0009_document_storage',
    description: 'Per-institution document keys and object-store bookkeeping',
    async up(tx) {
      await tx.query('SELECT enc, purged_at FROM stored_objects LIMIT 1');
      await tx.query('SELECT dek_wrapped, dek_destroyed_at FROM organizations LIMIT 1');
    }
  }
  ,
  {
    id: '0010_wallet_ledger',
    description: 'Wallet accounts, balances, holds and an insert-only ledger',
    async up(tx, { postgres }) {
      for (const table of ['wallet_accounts', 'wallet_balances', 'ledger_entries', 'wallet_holds']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`);
      // The ledger can only be appended to: the database itself refuses to change or remove an entry.
      if (postgres) {
        await tx.query("CREATE OR REPLACE FUNCTION smartprint.ledger_immutable() RETURNS trigger AS $fn$ BEGIN RAISE EXCEPTION 'ledger entries are immutable'; END $fn$ LANGUAGE plpgsql");
        await tx.query('DROP TRIGGER IF EXISTS ledger_immutable ON smartprint.ledger_entries');
        await tx.query('CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE ON smartprint.ledger_entries FOR EACH ROW EXECUTE FUNCTION smartprint.ledger_immutable()');
      } else {
        await tx.query("CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger_entries BEGIN SELECT RAISE(ABORT, 'ledger entries are immutable'); END");
        await tx.query("CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger_entries BEGIN SELECT RAISE(ABORT, 'ledger entries are immutable'); END");
      }
    }
  }
  ,
  {
    id: '0011_offline_reservations',
    description: 'Offline reservations bound to one agent, replay-safe sync log, reconciliation cases',
    async up(tx) { for (const table of ['offline_reservations', 'offline_sync_log', 'reconciliation_cases']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`); }
  }
  ,
  {
    id: '0012_offline_staff_pins',
    description: 'Offline PIN verifiers for staff',
    async up(tx) { await tx.query('SELECT 1 FROM offline_staff_pins LIMIT 1'); }
  }
  ,
  {
    id: '0013_online_topups',
    description: 'Per-institution payment settings, top-up intents, gateway events and refunds',
    async up(tx) { for (const table of ['payment_settings', 'payment_intents', 'gateway_events', 'refunds_v2']) await tx.query(`SELECT 1 FROM ${table} LIMIT 1`); }
  }
  ,
  {
    id: '0014_pool_departments',
    description: 'Department access to printer pools',
    async up(tx) { await tx.query('SELECT 1 FROM pool_departments LIMIT 1'); }
  }
  ,
  {
    id: '0015_session_activity',
    description: 'Session activity (last seen, device, created) for idle timeout and the session list',
    async up(tx) { await tx.query('SELECT last_seen, user_agent, created FROM sessions LIMIT 1'); }
  }
  ,
  {
    id: '0016_alerts',
    description: 'Operational alerts for institutions',
    async up(tx) { await tx.query('SELECT 1 FROM alerts LIMIT 1'); }
  }
  ,
  {
    id: '0017_webhooks',
    description: 'Outbound signed webhooks: endpoints and an outbox of deliveries',
    async up(tx) { await tx.query('SELECT 1 FROM webhook_endpoints LIMIT 1'); await tx.query('SELECT 1 FROM webhook_deliveries LIMIT 1'); }
  }
  ,
  {
    id: '0018_device_capability_source',
    description: 'Shop printers remember whether colour/two-sided were set by the owner (manual) or read from the driver',
    async up(tx) { await tx.query('SELECT cap_source FROM devices LIMIT 1'); }
  }
  ,
  {
    id: '0019_printer_health',
    description: 'Printers store the last health state Windows reported (state, detail, time, source) apart from the connector heartbeat',
    async up(tx) { await tx.query('SELECT health, health_detail, health_checked, health_source FROM devices LIMIT 1'); }
  }
  ,
  {
    id: '0020_printer_detected_abilities',
    description: 'Printers remember what the driver reported (colour, two-sided, when) apart from what the owner set',
    async up(tx) { await tx.query('SELECT det_color, det_duplex, det_at FROM devices LIMIT 1'); }
  }
  ,
  {
    id: '0021_printer_connect_metadata',
    description: 'Printers store port, driver, connection type, default flag, paper sizes, resolution, connector identity, and orders support target_device_id',
    async up(tx) {
      await tx.query('SELECT port_name, driver_name, connection_type, is_default, paper_sizes, resolution_dpi, machine_name, connector_id, connector_version, queue_jobs FROM devices LIMIT 1');
      await tx.query('SELECT target_device_id FROM orders LIMIT 1');
      await tx.query('CREATE UNIQUE INDEX IF NOT EXISTS devices_shop_active_name ON devices(shop_id, LOWER(name)) WHERE active=1');
    }
  }
  ,
  {
    id: '0022_shop_connectors',
    description: 'Shop-scoped Windows connector registrations and short-lived pairing tokens',
    async up(tx) {
      await tx.query('SELECT 1 FROM connectors LIMIT 1');
      await tx.query('SELECT 1 FROM connector_pairings LIMIT 1');
    }
  },
  {
    id: '0023_shop_gateway_finance',
    description: 'Shop Route accounts, held transfers, refund requests, and payment disputes',
    async up(tx) {
      for (const table of ['shop_route_accounts', 'order_gateway_finance', 'order_refund_requests', 'order_gateway_refunds', 'order_gateway_disputes', 'order_gateway_signals']) {
        await tx.query(`SELECT 1 FROM ${table} LIMIT 1`);
      }
    }
  },
  {
    id: '0024_shop_payout_requests',
    description: 'Shop payout requests, reserved orders, and per-shop fee settings',
    async up(tx) {
      await tx.query('SELECT fee_bps FROM shop_route_accounts LIMIT 1');
      await tx.query('SELECT id FROM shop_payout_requests LIMIT 1');
      await tx.query('SELECT order_id FROM shop_payout_items LIMIT 1');
    }
  },
  {
    id: '0025_shop_finance_journal',
    description: 'Immutable shop journal, fee snapshots, bank review and reconciliation evidence',
    async up(tx, { postgres }) {
      if (postgres) {
        await tx.query("CREATE OR REPLACE FUNCTION smartprint.shop_finance_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'shop finance records are immutable'; END; $$");
      }
      for (const table of ['shop_finance_postings', 'shop_fee_rules', 'shop_fee_snapshots', 'shop_bank_settlement_evidence', 'shop_refund_amounts']) {
        if (postgres) {
          await tx.query(`DROP TRIGGER IF EXISTS shop_finance_immutable ON smartprint.${table}`);
          await tx.query(`CREATE TRIGGER shop_finance_immutable BEFORE UPDATE OR DELETE ON smartprint.${table} FOR EACH ROW EXECUTE FUNCTION smartprint.shop_finance_immutable()`);
        } else {
          await tx.query(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'shop finance records are immutable'); END`);
          await tx.query(`CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'shop finance records are immutable'); END`);
        }
      }
    }
  },
  {
    id: '0026_multi_pc_printers',
    description: 'Scope active printer name uniqueness per shop connector so multiple PCs can scale independently',
    async up(tx, { postgres }) {
      if (postgres) {
        await tx.query('DROP INDEX IF EXISTS smartprint.devices_shop_active_name');
      } else {
        await tx.query('DROP INDEX IF EXISTS devices_shop_active_name');
      }
      await tx.query("CREATE UNIQUE INDEX IF NOT EXISTS devices_shop_connector_active_name ON devices(shop_id, COALESCE(connector_id, ''), LOWER(name)) WHERE active=1");
    }
  },
  {
    id: '0027_single_merchant_payouts',
    description: 'Shop payout destinations and admin transfer reference tracking for single-merchant settlements',
    async up(tx) {
      await tx.query('SELECT shop_id, method FROM shop_payout_destinations LIMIT 1');
      await tx.query('SELECT transfer_reference, transferred_at, transferred_by FROM shop_payout_requests LIMIT 1');
    }
  },
  {
    id: '0028_connector_cloud_relay',
    description: 'Connector outbound HTTPS authentication, 6-digit link codes, and remote Cloud-Relay commands',
    async up(tx) {
      await tx.query('SELECT token_hash, drivers_json FROM connectors LIMIT 1');
      await tx.query('SELECT link_code FROM connector_pairings LIMIT 1');
      await tx.query('SELECT id, type, state FROM connector_commands LIMIT 1');
      await tx.query('CREATE UNIQUE INDEX IF NOT EXISTS connectors_token_hash ON connectors(token_hash) WHERE token_hash IS NOT NULL');
    }
  },
  {
    id: '0029_shop_object_storage',
    description: 'Optional external S3/R2 object keys and byte sizes for shop uploads and documents',
    async up(tx) {
      await tx.query('SELECT object_key, byte_size FROM documents LIMIT 1');
      await tx.query('SELECT object_key FROM upload_chunks LIMIT 1');
    }
  },
  {
    id: '0030_field_workers',
    description: 'Field worker profiles, shop assignments, onboarding progress tracking, and activity log',
    async up(tx, { postgres }) {
      if (postgres) {
        const rows = await tx.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid=COALESCE(to_regclass('smartprint.users'), to_regclass('users')) AND contype='c' AND conname='users_role_check'");
        if (rows.length && !String(rows[0].def).includes("'field_worker'")) {
          throw new Error("users_role_check does not allow 'field_worker'; run npm run migrate with the database owner login");
        }
      }
      await tx.query('SELECT user_id, full_name FROM field_worker_profiles LIMIT 1');
      await tx.query('SELECT shop_id, worker_id FROM field_worker_shops LIMIT 1');
      await tx.query('SELECT shop_id, test_print_status, razorpay_test_status FROM shop_onboarding_progress LIMIT 1');
      await tx.query('SELECT id, worker_id, step_key FROM field_worker_activity LIMIT 1');
    }
  },
  {
    id: '0031_zero_install_print_and_bank_crypto',
    description: 'Zero-install print station state and encrypted shop payout bank account numbers',
    async up(tx) {
      await tx.query('SELECT shop_id, mode, station_heartbeat, printer_email FROM shop_print_stations LIMIT 1');
      await tx.query('SELECT account_number_enc, account_number_last4 FROM shop_payout_destinations LIMIT 1');
      const rows = await tx.query("SELECT shop_id, account_number FROM shop_payout_destinations WHERE account_number IS NOT NULL AND account_number<>'' AND account_number_enc IS NULL");
      if (rows.length) {
        const master = loadKey();
        for (const row of rows) {
          const raw = String(row.account_number).trim();
          const sealed = encrypt(Buffer.from(raw, 'utf8'), master);
          await tx.query(
            'UPDATE shop_payout_destinations SET account_number_enc=$1, account_number_last4=$2, account_number=NULL WHERE shop_id=$3',
            [JSON.stringify({ payload: sealed.payload.toString('hex'), iv: sealed.iv, tag: sealed.tag }), raw.slice(-4), row.shop_id]
          );
        }
      }
    }
  },
  {
    id: '0032_perf_indexes',
    description: 'Composite indexes for fast workspace tab queries on notifications, connectors, and field worker assignments',
    async up(tx) {
      for (const ddl of [
        'CREATE INDEX IF NOT EXISTS field_worker_shops_shop ON field_worker_shops(shop_id, status)',
        'CREATE INDEX IF NOT EXISTS connectors_shop_created ON connectors(shop_id, created)',
        'CREATE INDEX IF NOT EXISTS notifications_shop_unread ON notifications(shop_id, is_read, created)'
      ]) {
        await tx.query(ddl);
      }
    }
  },
  {
    id: '0033_t2_settlement_and_terms',
    description: 'T+2 settlement policy table, order completed_at timestamp, and user terms acceptance columns',
    async up(tx) {
      await tx.query(`CREATE TABLE IF NOT EXISTS shop_settlement_policy (
        mode TEXT PRIMARY KEY CHECK(mode IN ('test','live')),
        settlement_days INTEGER NOT NULL DEFAULT 2 CHECK(settlement_days >= 0 AND settlement_days <= 30),
        updated_at TEXT NOT NULL,
        updated_by TEXT REFERENCES users(id)
      )`);
      await tx.query("UPDATE orders SET completed_at=COALESCE(deleted_at, created) WHERE status='completed' AND completed_at IS NULL");
    }
  },
  {
    // Adds nullable columns only (created by the schema step). Undo: drop the three columns and the index; no data depends on them.
    id: '0034_device_names_and_defaults',
    description: 'Owner-chosen names for printers and computers, and the Windows default kept apart from the shop default',
    async up(tx) {
      await tx.query('SELECT display_name, os_default FROM devices LIMIT 1');
      await tx.query('SELECT display_name FROM connectors LIMIT 1');
      await tx.query("CREATE INDEX IF NOT EXISTS orders_queued_created ON orders(created) WHERE status='queued'");
    }
  }
];

import { encrypt, loadKey } from './security.js';
const now = () => new Date().toISOString();

export async function appliedMigrations(db) {
  try { return new Set((await db.query('SELECT id FROM schema_migrations')).map(row => row.id)); }
  catch { return new Set(); }
}

export async function pendingMigrations(db) {
  const applied = await appliedMigrations(db);
  return migrations.filter(migration => !applied.has(migration.id));
}

// Runs every pending migration in order, each in its own transaction together with its bookkeeping row.
// Returns { applied: [ids], failed: { id, error } | null }. Stops at the first failure.
export async function applyMigrations(db, { log = console.log } = {}) {
  const postgres = Boolean(db.kind?.includes('PostgreSQL'));
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied TEXT NOT NULL)').catch(() => {});
  const applied = [];
  for (const migration of await pendingMigrations(db)) {
    try {
      await db.transaction(async tx => {
        await migration.up(tx, { postgres });
        await tx.query('INSERT INTO schema_migrations (id, applied) VALUES ($1, $2) ON CONFLICT(id) DO NOTHING', [migration.id, now()]);
      });
      applied.push(migration.id);
      log(`[Migrations] Applied ${migration.id}: ${migration.description}`);
    } catch (error) {
      return { applied, failed: { id: migration.id, error: error.message } };
    }
  }
  return { applied, failed: null };
}
