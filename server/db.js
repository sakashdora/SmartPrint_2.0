import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import dns from 'node:dns';
import { Resolver } from 'node:dns/promises';
import pg from 'pg';

// Setup resilient DNS resolution for remote database hosts (e.g. Neon)
// When local/ISP DNS fails or refuses lookups, fallback to public DNS (Cloudflare & Google)
const origLookup = dns.lookup;
let publicResolver;
dns.lookup = (hostname, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  origLookup(hostname, options, (err, address, family) => {
    if (!err) return callback(null, address, family);
    if (hostname && (hostname.includes('neon.tech') || hostname.includes('supabase.co') || hostname.includes('amazonaws.com'))) {
      publicResolver ??= new Resolver();
      try { publicResolver.setServers(['8.8.8.8', '1.1.1.1']); } catch {}
      publicResolver.resolve4(hostname).then(
        ips => options?.all ? callback(null, ips.map(ip => ({ address: ip, family: 4 }))) : callback(null, ips[0], 4),
        () => callback(err, address, family)
      );
    } else {
      callback(err, address, family);
    }
  });
};
import { schema } from './schema.js';
const tableNames = 'users|shops|documents|quotes|orders|transactions|payment_events|audit|sessions|rate_limits|mfa|passkeys|devices|connectors|connector_pairings|print_leases|refunds|worker_status|shop_payments|upi_receipts|uploads|upload_chunks|preparations|idempotency_keys|order_history|notifications|schema_migrations|organizations|memberships|organization_registrations|invitations|auth_tokens|audit_log_v2|email_outbox|agents|agent_credentials|printers|printer_pools|pool_members|stored_objects|print_jobs|print_attempts|queue_events|agent_health_events|institution_settings|campuses|departments|edu_profiles|queue_classes|wallet_accounts|wallet_balances|ledger_entries|wallet_holds|offline_reservations|offline_sync_log|reconciliation_cases|offline_staff_pins|pool_departments|alerts|webhook_endpoints|webhook_deliveries|payment_settings|payment_intents|gateway_events|refunds_v2|shop_route_accounts|order_gateway_finance|order_refund_requests|order_gateway_refunds|order_gateway_disputes|order_gateway_signals|shop_payout_requests|shop_payout_items|connector_commands|field_worker_profiles|field_worker_shops|shop_onboarding_progress|field_worker_activity|shop_print_stations';
const financeTables = 'shop_finance_postings|shop_fee_rules|shop_fee_snapshots|shop_bank_reviews|shop_payout_holds|shop_bank_settlement_evidence|shop_refund_amounts|shop_checkout_buyers|shop_reconciliation_runs|shop_reconciliation_items|shop_payout_destinations';
const schemaTables = new RegExp(`\\b(FROM|JOIN|UPDATE|INTO|TABLE IF NOT EXISTS|ALTER TABLE|REFERENCES|ON)\\s+(${tableNames}|${financeTables})\\b`, 'gi');
const qualify = sql => sql.replace(schemaTables, '$1 smartprint.$2');

export async function openDatabase({ url = process.env.DATABASE_URL, path = process.env.SMARTPRINT_SQLITE_PATH || '.data/smartprint.sqlite' } = {}) {
  if (url) {
    let hasSmartprintSchema = true;
    const scoped = sql => hasSmartprintSchema ? qualify(sql) : sql;
    const pool = new pg.Pool({
      connectionString: url,
      max: Number(process.env.PG_POOL_MAX) || 10,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 60000,
      statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS || 15000),
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000
    });
    pool.on('error', () => console.error('Idle database connection closed; the next request will reconnect.'));
    const connect = async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await pool.connect(); }
        catch (error) {
          if (!['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ETIMEDOUT'].includes(error.code) || attempt >= 2) throw Object.assign(error, { status: 503, message: 'Database connection unavailable. Please try again shortly.' });
          await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 200));
        }
      }
    };
    // Only acquisition retries. Once SQL starts, never replay an ambiguous write.
    const query = async (sql, params = []) => { const client = await connect(); try { return (await client.query(scoped(sql), params)).rows; } finally { client.release(); } };
    // In development or preview, probe connection. If remote DB is unreachable, cleanly fall back to SQLite
    if (process.env.NODE_ENV !== 'production') {
      try {
        const client = await connect();
        client.release();
      } catch (err) {
        console.warn(`[SmartPrint DB] Remote database unavailable (${err.code || err.message}). Falling back to local SQLite (.data/smartprint.sqlite) for local preview.`);
        await pool.end().catch(() => {});
        return openDatabase({ url: null, path });
      }
    }
    return { kind: 'Neon/PostgreSQL', query,
      migrate: async () => {
        const client = await connect();
        try {
          // Check if smartprint schema already exists before attempting CREATE SCHEMA.
          // In PostgreSQL, CREATE SCHEMA IF NOT EXISTS requires database-level CREATE privilege
          // even when the schema already exists, which throws 'permission denied for database'
          // when connecting via a scoped application role.
          const schemaCheck = await client.query("SELECT to_regnamespace('smartprint') AS oid").catch(() => ({ rows: [] }));
          if (!schemaCheck.rows?.[0]?.oid) {
            try {
              await client.query('CREATE SCHEMA IF NOT EXISTS smartprint');
              hasSmartprintSchema = true;
            } catch (err) {
              if (err.message?.includes('permission denied')) {
                hasSmartprintSchema = false;
                console.warn('[SmartPrint DB] "smartprint" schema could not be created (permission denied). Using default/public schema.');
              } else {
                throw err;
              }
            }
          } else {
            hasSmartprintSchema = true;
          }
          await client.query('BEGIN');
          try {
            await client.query('SAVEPOINT sp_schema');
            await client.query(scoped(schema));
            await client.query('RELEASE SAVEPOINT sp_schema');
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT sp_schema').catch(() => {});
            if (!err.message?.includes('permission denied') && !err.message?.includes('must be owner')) throw err;
          }
          for (const [table, column, def] of [
            ['orders', 'file_name', "TEXT DEFAULT 'document.pdf'"],
            ['orders', 'priority', 'INTEGER DEFAULT 0'],
            ['mfa', 'recovery_codes', "TEXT DEFAULT '[]'"],
            ['mfa', 'created', "TEXT"],
            ['users', 'status', "TEXT NOT NULL DEFAULT 'active'"],
            ['shop_payments', 'qr_image', 'TEXT'],
            ['sessions', 'mfa', 'INTEGER NOT NULL DEFAULT 0'],
            ['devices', 'paused', 'INTEGER NOT NULL DEFAULT 0'],
            ['devices', 'paused_note', 'TEXT'],
            ['shops', 'organization_id', 'TEXT'],
            ['stored_objects', 'owner_id', 'TEXT'],
            ['printer_pools', 'vtime', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
            ['printer_pools', 'weights', 'TEXT'],
            ['printer_pools', 'aging_rate', 'DOUBLE PRECISION NOT NULL DEFAULT 0.05'],
            ['printer_pools', 'max_wait_seconds', 'INTEGER NOT NULL DEFAULT 900'],
            ['printer_pools', 'user_cap', 'INTEGER NOT NULL DEFAULT 5'],
            ['print_jobs', 'vft', 'DOUBLE PRECISION'],
            ['print_jobs', 'sort_key', 'DOUBLE PRECISION'],
            ['stored_objects', 'enc', "TEXT NOT NULL DEFAULT 'global'"],
            ['stored_objects', 'purged_at', "TEXT"],
            ['organizations', 'dek_wrapped', "TEXT"],
            ['organizations', 'dek_destroyed_at', "TEXT"],
            ['sessions', 'last_seen', 'TEXT'],
            ['sessions', 'user_agent', 'TEXT'],
            ['sessions', 'created', 'TEXT'],
            ['devices', 'cap_source', 'TEXT'],
            ['devices', 'health', 'TEXT'],
            ['devices', 'health_detail', 'TEXT'],
            ['devices', 'health_checked', 'TEXT'],
            ['devices', 'health_source', 'TEXT'],
            ['devices', 'det_color', 'INTEGER'],
            ['devices', 'det_duplex', 'INTEGER'],
            ['devices', 'det_at', 'TEXT'],
            ['devices', 'port_name', 'TEXT'],
            ['devices', 'driver_name', 'TEXT'],
            ['devices', 'connection_type', 'TEXT'],
            ['devices', 'is_default', 'INTEGER NOT NULL DEFAULT 0'],
            ['devices', 'paper_sizes', "TEXT DEFAULT '[]'"],
            ['devices', 'resolution_dpi', 'INTEGER'],
            ['devices', 'machine_name', 'TEXT'],
            ['devices', 'connector_id', 'TEXT'],
            ['devices', 'connector_version', 'TEXT'],
            ['devices', 'queue_jobs', 'INTEGER DEFAULT 0'],
            ['orders', 'target_device_id', 'TEXT'],
            ['shop_route_accounts', 'fee_bps', 'INTEGER NOT NULL DEFAULT 0 CHECK(fee_bps>=0 AND fee_bps<10000)'],
            ['shop_payout_requests', 'transfer_reference', 'TEXT'],
            ['shop_payout_requests', 'transferred_at', 'TEXT'],
            ['shop_payout_requests', 'transferred_by', 'TEXT'],
            ['connectors', 'token_hash', 'TEXT'],
            ['connectors', 'display_name', 'TEXT'],
            ['devices', 'display_name', 'TEXT'],
            ['devices', 'os_default', 'INTEGER'],
            ['connectors', 'drivers_json', "TEXT DEFAULT '[]'"],
            ['connector_pairings', 'link_code', 'TEXT'],
            ['documents', 'object_key', 'TEXT'],
            ['documents', 'byte_size', 'INTEGER'],
            ['upload_chunks', 'object_key', 'TEXT'],
            ['shop_payout_destinations', 'account_number_enc', 'TEXT'],
            ['shop_payout_destinations', 'account_number_last4', 'TEXT'],
            ['orders', 'completed_at', 'TEXT'],
            ['users', 'terms_accepted_at', 'TEXT'],
            ['users', 'terms_version', 'TEXT']
          ]) {
            try {
              await client.query(`SAVEPOINT sp_${table}_${column}`);
              await client.query(`ALTER TABLE ${hasSmartprintSchema ? 'smartprint.' : ''}${table} ADD COLUMN IF NOT EXISTS ${column} ${def}`);
              await client.query(`RELEASE SAVEPOINT sp_${table}_${column}`);
            } catch (err) {
              await client.query(`ROLLBACK TO SAVEPOINT sp_${table}_${column}`).catch(() => {});
              if (!err.message?.includes('permission denied') && !err.message?.includes('must be owner')) throw err;
            }
          }
          try {
            await client.query('SAVEPOINT sp_users_role_check');
            await client.query(`ALTER TABLE ${hasSmartprintSchema ? 'smartprint.' : ''}users DROP CONSTRAINT IF EXISTS users_role_check`);
            await client.query(`ALTER TABLE ${hasSmartprintSchema ? 'smartprint.' : ''}users ADD CONSTRAINT users_role_check CHECK(role IN ('owner','admin','customer','field_worker'))`);
            await client.query('RELEASE SAVEPOINT sp_users_role_check');
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT sp_users_role_check').catch(() => {});
          }
          await client.query('COMMIT');
        } catch(error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        } finally { client.release(); }
      }, close: () => pool.end(),
      transaction: async fn => {
        const client = await connect();
        try { await client.query('BEGIN'); const result = await fn({ query: async (s, p = []) => (await client.query(scoped(s), p)).rows }); await client.query('COMMIT'); return result; }
        catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
      }
    };
  }
  mkdirSync('.data', { recursive: true });
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -64000; PRAGMA temp_store = MEMORY;');
  const direct = async (sql, params = []) => {
    const ordered = [];
    const statement = sqlite.prepare(sql.replace(/\$(\d+)/g, (_, n) => { ordered.push(params[Number(n) - 1]); return '?'; }));
    return statement.all(...ordered);
  };
  let tail = Promise.resolve();
  const serial = fn => { const result = tail.then(fn); tail = result.catch(() => {}); return result; };
  return { kind: 'SQLite development', query: (sql, params) => serial(() => direct(sql, params)),
    migrate: () => serial(() => {
      sqlite.exec(schema.replaceAll('BYTEA', 'BLOB'));
      try { sqlite.exec("ALTER TABLE orders ADD COLUMN file_name TEXT DEFAULT 'document.pdf';"); } catch {}
      try { sqlite.exec("ALTER TABLE orders ADD COLUMN priority INTEGER DEFAULT 0;"); } catch {}
      try { sqlite.exec("ALTER TABLE mfa ADD COLUMN recovery_codes TEXT DEFAULT '[]';"); } catch {}
      try { sqlite.exec("ALTER TABLE mfa ADD COLUMN created TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';"); } catch {}
      try {
        const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
        if (row?.sql && !row.sql.includes("'field_worker'")) {
          sqlite.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
          try {
            sqlite.exec(`CREATE TABLE users_next (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','admin','customer','field_worker')), status TEXT NOT NULL DEFAULT 'active');
              INSERT INTO users_next (id, email, password, role, status) SELECT id, email, password, role, COALESCE(status, 'active') FROM users;
              DROP TABLE users;
              ALTER TABLE users_next RENAME TO users;`);
            sqlite.exec('COMMIT;');
          } catch (err) {
            try { sqlite.exec('ROLLBACK;'); } catch {}
            throw err;
          } finally {
            sqlite.exec('PRAGMA foreign_keys = ON;');
          }
        }
      } catch (err) {
        console.warn('[SmartPrint DB] SQLite users role constraint update warning:', err.message);
      }
      try { sqlite.exec("ALTER TABLE shop_payments ADD COLUMN qr_image TEXT;"); } catch {}
      try { sqlite.exec('ALTER TABLE shop_route_accounts ADD COLUMN fee_bps INTEGER NOT NULL DEFAULT 0 CHECK(fee_bps>=0 AND fee_bps<10000);'); } catch {}
      try { sqlite.exec("ALTER TABLE sessions ADD COLUMN mfa INTEGER NOT NULL DEFAULT 0;"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN paused_note TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE shops ADD COLUMN organization_id TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE stored_objects ADD COLUMN owner_id TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE printer_pools ADD COLUMN vtime DOUBLE PRECISION NOT NULL DEFAULT 0;"); } catch {}
      try { sqlite.exec("ALTER TABLE printer_pools ADD COLUMN weights TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE printer_pools ADD COLUMN aging_rate DOUBLE PRECISION NOT NULL DEFAULT 0.05;"); } catch {}
      try { sqlite.exec("ALTER TABLE printer_pools ADD COLUMN max_wait_seconds INTEGER NOT NULL DEFAULT 900;"); } catch {}
      try { sqlite.exec("ALTER TABLE printer_pools ADD COLUMN user_cap INTEGER NOT NULL DEFAULT 5;"); } catch {}
      try { sqlite.exec("ALTER TABLE print_jobs ADD COLUMN vft DOUBLE PRECISION;"); } catch {}
      try { sqlite.exec("ALTER TABLE print_jobs ADD COLUMN sort_key DOUBLE PRECISION;"); } catch {}
      try { sqlite.exec("ALTER TABLE stored_objects ADD COLUMN enc TEXT NOT NULL DEFAULT 'global';"); } catch {}
      try { sqlite.exec("ALTER TABLE stored_objects ADD COLUMN purged_at TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE organizations ADD COLUMN dek_wrapped TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE organizations ADD COLUMN dek_destroyed_at TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE sessions ADD COLUMN last_seen TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE sessions ADD COLUMN user_agent TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE sessions ADD COLUMN created TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN cap_source TEXT;"); } catch {}
      for (const column of ['health', 'health_detail', 'health_checked', 'health_source', 'det_at', 'port_name', 'driver_name', 'connection_type', 'machine_name', 'connector_id', 'connector_version']) { try { sqlite.exec(`ALTER TABLE devices ADD COLUMN ${column} TEXT;`); } catch {} }
      for (const column of ['det_color', 'det_duplex', 'resolution_dpi']) { try { sqlite.exec(`ALTER TABLE devices ADD COLUMN ${column} INTEGER;`); } catch {} }
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN paper_sizes TEXT DEFAULT '[]';"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN queue_jobs INTEGER DEFAULT 0;"); } catch {}
      try { sqlite.exec("ALTER TABLE orders ADD COLUMN target_device_id TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN display_name TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE devices ADD COLUMN os_default INTEGER;"); } catch {}
      try { sqlite.exec("ALTER TABLE connectors ADD COLUMN display_name TEXT;"); } catch {}
      try { sqlite.exec("DROP INDEX IF EXISTS devices_shop_active_name;"); } catch {}
      try { sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS devices_shop_connector_active_name ON devices(shop_id, COALESCE(connector_id, ''), LOWER(name)) WHERE active=1;"); } catch {}
      try { sqlite.exec("ALTER TABLE shop_payout_requests ADD COLUMN transfer_reference TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE shop_payout_requests ADD COLUMN transferred_at TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE shop_payout_requests ADD COLUMN transferred_by TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE connectors ADD COLUMN token_hash TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE connectors ADD COLUMN drivers_json TEXT DEFAULT '[]';"); } catch {}
      try { sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS connectors_token_hash ON connectors(token_hash) WHERE token_hash IS NOT NULL;"); } catch {}
      try { sqlite.exec("ALTER TABLE connector_pairings ADD COLUMN link_code TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE documents ADD COLUMN object_key TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE documents ADD COLUMN byte_size INTEGER;"); } catch {}
      try { sqlite.exec("ALTER TABLE upload_chunks ADD COLUMN object_key TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE shop_payout_destinations ADD COLUMN account_number_enc TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE shop_payout_destinations ADD COLUMN account_number_last4 TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE orders ADD COLUMN completed_at TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;"); } catch {}
      try { sqlite.exec("ALTER TABLE users ADD COLUMN terms_version TEXT;"); } catch {}
    }),
    close: () => sqlite.close(),
    transaction: fn => serial(async () => {
      sqlite.exec('BEGIN IMMEDIATE');
      try { const result = await fn({ query: direct }); sqlite.exec('COMMIT'); return result; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    })
  };
}
