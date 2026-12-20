const crypto = require('node:crypto');
const { Pool } = require('pg');
const { hashPassword } = require('../lib/security');

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set.');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await pool.query('BEGIN');
    await pool.query("SELECT pg_advisory_xact_lock(hashtext('waka-express-admin-bootstrap'))");
    const existing = await pool.query("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1");
    if (existing.rowCount) {
      await pool.query('COMMIT');
      console.log('An admin account already exists; initial admin setup is skipped.');
      return;
    }

    const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = String(process.env.ADMIN_PASSWORD || '');
    const name = String(process.env.ADMIN_NAME || 'Waka Express Admin').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Set a valid ADMIN_EMAIL in the service environment.');
    if (password.length < 12) throw new Error('ADMIN_PASSWORD must contain at least 12 characters in the service environment.');

    await pool.query(
      'INSERT INTO users (id, email, password_hash, role, full_name) VALUES ($1, $2, $3, $4, $5)',
      [crypto.randomUUID(), email, await hashPassword(password), 'admin', name]
    );
    await pool.query('COMMIT');
    console.log(`Created admin account for ${email}.`);
  } catch (error) {
    await pool.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error(`Admin account creation failed: ${error.message}`);
  process.exitCode = 1;
});
