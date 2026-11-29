// Detaches PC parts from the `products` table for good.
//
// Older versions mirrored every PC part as a row in `products` (linked through
// pc_parts.product_id). PC parts now live only in `pc_parts`, with their own stock and
// their own order lines (order_items.pc_part_id). This script cleans up what is left:
//
//   1. Order lines that still point at a mirror product are re-pointed at the PC part.
//   2. The mirror product rows are deleted (only rows linked from pc_parts.product_id).
//   3. The pc_parts.product_id link (foreign key, unique key, column) is dropped.
//
// Products in a "PC PARTS" category that were NOT linked from a PC part are listed but never
// touched. Nothing changes unless you pass --apply, so run it once without to see the plan.
//
//   npm run detach:pc-parts                       (dry run: shows what would happen)
//   npm run detach:pc-parts -- --apply            (make the changes; back up the database first)
//   npm run detach:pc-parts -- --apply --confirm-database=<name>   (required for non-local databases)
require('dotenv').config();

const lower = (value) => String(value).toLowerCase();

async function run(pool, { apply = false, confirmedDatabase = null, log = console.log, env = process.env } = {}) {
  const databaseHost = env.DB_HOST || 'localhost';
  const databaseName = env.DB_NAME || 'gadgetfinds';
  const isLocalDatabase = ['localhost', '127.0.0.1', '::1'].includes(databaseHost);
  if (apply && !isLocalDatabase && confirmedDatabase !== databaseName) {
    throw new Error(`Refusing to change a non-local database without --confirm-database=${databaseName}.`);
  }

  const columnsOf = async (table) => {
    const [rows] = await pool.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [table]
    );
    return new Set(rows.map((row) => lower(row.COLUMN_NAME)));
  };

  const partColumns = await columnsOf('pc_parts');
  if (!partColumns.size) throw new Error('The pc_parts table does not exist yet. Run npm run migrate:pc-parts first.');

  const report = { mirrors: [], blocked: [], failed: [], repointed: 0, deleted: 0, droppedColumn: false };

  // Other "PC PARTS" products (not mirrors) are only ever reported.
  const mirrorIdsQuery = partColumns.has('product_id')
    ? 'SELECT product_id FROM pc_parts WHERE product_id IS NOT NULL'
    : 'SELECT NULL AS product_id FROM DUAL WHERE 1 = 0';
  const [others] = await pool.query(
    `SELECT id, name FROM products
     WHERE UPPER(COALESCE(category, '')) = 'PC PARTS' AND id NOT IN (${mirrorIdsQuery})`
  );
  if (others.length) {
    log(`Left alone: ${others.length} product(s) in a "PC PARTS" category that are not linked from a PC part:`);
    others.forEach((row) => log(`  - #${row.id} ${row.name}`));
    log('  (Delete them from the Products manager if they should not be in the shop.)');
  }

  if (!partColumns.has('product_id')) {
    log('Nothing to do: pc_parts is already detached from the products table.');
    return report;
  }

  const orderColumns = await columnsOf('order_items');
  if (!orderColumns.has('pc_part_id')) {
    throw new Error('order_items.pc_part_id is missing. Run npm run migrate:pc-parts first.');
  }

  // Every table that points at products(id), other than the PC link itself and order lines.
  const [references] = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = 'products' AND REFERENCED_COLUMN_NAME = 'id'`
  );
  const otherReferences = references.filter(
    (reference) => !['pc_parts', 'order_items'].includes(lower(reference.TABLE_NAME))
  );

  const [mirrors] = await pool.query(
    `SELECT p.id AS part_id, p.name AS part_name, p.product_id, pr.name AS product_name
     FROM pc_parts p JOIN products pr ON pr.id = p.product_id
     ORDER BY p.id`
  );

  for (const mirror of mirrors) {
    const [[lines]] = await pool.query('SELECT COUNT(*) AS total FROM order_items WHERE product_id = ?', [mirror.product_id]);
    let blockedBy = null;
    for (const reference of otherReferences) {
      const [[found]] = await pool.query(
        `SELECT COUNT(*) AS total FROM \`${reference.TABLE_NAME}\` WHERE \`${reference.COLUMN_NAME}\` = ?`,
        [mirror.product_id]
      );
      if (Number(found.total) > 0) {
        blockedBy = `${reference.TABLE_NAME} (${found.total} row${Number(found.total) === 1 ? '' : 's'})`;
        break;
      }
    }
    const entry = { ...mirror, orderLines: Number(lines.total), blockedBy };
    report.mirrors.push(entry);
    if (blockedBy) report.blocked.push(entry);
  }

  log(`PC parts linked to a products row: ${report.mirrors.length}`);
  report.mirrors.forEach((entry) => {
    const note = entry.blockedBy
      ? `  <- kept: product is also used by ${entry.blockedBy}`
      : entry.orderLines
        ? `  (${entry.orderLines} order line${entry.orderLines === 1 ? '' : 's'} will be re-pointed at the part)`
        : '';
    log(`  - part #${entry.part_id} "${entry.part_name}" -> product #${entry.product_id}${note}`);
  });

  if (!apply) {
    log('\nDry run only: nothing was changed. Back up the database, then re-run with --apply.');
    return report;
  }

  for (const entry of report.mirrors) {
    if (entry.blockedBy) continue;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [moved] = await connection.query(
        `UPDATE order_items SET pc_part_id = COALESCE(pc_part_id, ?), product_id = NULL WHERE product_id = ?`,
        [entry.part_id, entry.product_id]
      );
      // The link is ON DELETE SET NULL, so removing the product also clears pc_parts.product_id.
      await connection.query('DELETE FROM products WHERE id = ?', [entry.product_id]);
      await connection.commit();
      report.repointed += Number(moved.affectedRows || 0);
      report.deleted += 1;
    } catch (error) {
      await connection.rollback().catch(() => {});
      report.failed.push({ ...entry, error: error.message });
      log(`  ! Could not detach part #${entry.part_id} (product #${entry.product_id}): ${error.message}`);
    } finally {
      connection.release();
    }
  }

  if (report.blocked.length || report.failed.length) {
    log('\nSome links could not be removed, so pc_parts.product_id was left in place.');
    log('Fix the items listed above, then run this script again.');
    return report;
  }

  // All mirrors are gone: drop the link itself (foreign key first, then keys, then the column).
  const [foreignKeys] = await pool.query(
    `SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pc_parts' AND COLUMN_NAME = 'product_id'
       AND REFERENCED_TABLE_NAME IS NOT NULL`
  );
  for (const key of new Set(foreignKeys.map((row) => row.CONSTRAINT_NAME))) {
    await pool.query(`ALTER TABLE pc_parts DROP FOREIGN KEY \`${key}\``);
  }
  const [indexes] = await pool.query(
    `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pc_parts' AND COLUMN_NAME = 'product_id'
       AND INDEX_NAME <> 'PRIMARY'`
  );
  for (const index of indexes) {
    await pool.query(`ALTER TABLE pc_parts DROP INDEX \`${index.INDEX_NAME}\``);
  }
  await pool.query('ALTER TABLE pc_parts DROP COLUMN product_id');
  report.droppedColumn = true;

  log(`\nDone: ${report.deleted} mirror product(s) removed, ${report.repointed} order line(s) re-pointed, pc_parts.product_id dropped.`);
  log('You can now deploy the products route without the "PC PARTS" filters.');
  return report;
}

async function main() {
  const pool = require('../db');
  try {
    const confirmedDatabase = process.argv.find((argument) => argument.startsWith('--confirm-database='))
      ?.slice('--confirm-database='.length);
    await run(pool, { apply: process.argv.includes('--apply'), confirmedDatabase });
  } catch (error) {
    console.error('Failed to detach PC parts from products:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (require.main === module) main();

module.exports = { run };
