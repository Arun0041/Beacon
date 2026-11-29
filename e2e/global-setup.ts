import bcrypt from "bcryptjs";
import { Pool } from "pg";

/**
 * Provisions E2E responder accounts directly in the test database. Runs in
 * the Playwright MAIN process (pg in workers crashes on Windows).
 */
export default async function globalSetup() {
  const pool = new Pool({
    connectionString: "postgres://lifeline:lifeline@localhost:5433/lifeline",
  });
  const hash = bcrypt.hashSync("e2e-password-123", 4);
  const stamp = process.env.E2E_STAMP ?? String(Date.now());
  process.env.E2E_STAMP = stamp;
  await pool.query(
    `INSERT INTO responder_users (username, password_hash, role) VALUES
       ($1, $5, 'dispatcher'),
       ($2, $5, 'shelter_manager'),
       ($3, $5, 'relief_coordinator'),
       ($4, $5, 'incident_commander')
     ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, disabled = false`,
    [`e2e_disp_${stamp}`, `e2e_shel_${stamp}`, `e2e_rel_${stamp}`, `e2e_cmd_${stamp}`, hash],
  );
  await pool.end();
}
