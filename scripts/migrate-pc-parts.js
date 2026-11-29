require('dotenv').config();
const pool = require('../db');

async function migratePcParts() {
  try {
    const databaseHost = process.env.DB_HOST || 'localhost';
    const databaseName = process.env.DB_NAME || 'gadgetfinds';
    const isLocalDatabase = ['localhost', '127.0.0.1', '::1'].includes(databaseHost);
    const confirmedDatabase = process.argv.find((argument) => argument.startsWith('--confirm-database='))
      ?.slice('--confirm-database='.length);

    if (!isLocalDatabase && confirmedDatabase !== databaseName) {
      throw new Error(`Refusing to migrate a non-local database without --confirm-database=${databaseName}.`);
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pc_parts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        image_url TEXT NOT NULL,
        model_url TEXT NOT NULL,
        category VARCHAR(100) NULL,
        description TEXT NULL,
        price DECIMAL(10,2) NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_pc_parts_active (is_active),
        INDEX idx_pc_parts_created_at (created_at)
      )
    `);
    console.log('PC parts table is ready.');

    // Modular 3D support: part type, sockets, anchor and model scale.
    // MySQL has no ADD COLUMN IF NOT EXISTS, so check the existing columns first.
    const [columnRows] = await pool.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pc_parts'`
    );
    const existingColumns = new Set(columnRows.map((row) => row.COLUMN_NAME.toLowerCase()));
    const newColumns = [
      ['part_type', 'VARCHAR(30) NULL AFTER category'],
      ['sockets', 'JSON NULL'],
      ['anchor', 'JSON NULL'],
      ['model_scale', 'DECIMAL(12,6) NOT NULL DEFAULT 1'],
    ];
    for (const [columnName, definition] of newColumns) {
      if (existingColumns.has(columnName)) continue;
      await pool.query(`ALTER TABLE pc_parts ADD COLUMN ${columnName} ${definition}`);
      console.log(`Added pc_parts.${columnName}.`);
    }

    if (!existingColumns.has('stock')) {
      await pool.query('ALTER TABLE pc_parts ADD COLUMN stock INT NOT NULL DEFAULT 0');
      if (existingColumns.has('product_id')) {
        // Databases that still have the old link: start from the stock the linked product had.
        await pool.query(
          `UPDATE pc_parts p
           JOIN products pr ON pr.id = p.product_id
           SET p.stock = GREATEST(0, pr.stock)`
        );
      }
      console.log('Added pc_parts.stock.');
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pc_setups (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        description TEXT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_pc_setups_active (is_active)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pc_setup_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        setup_id INT NOT NULL,
        part_id INT NOT NULL,
        parent_item_id INT NULL,
        socket_name VARCHAR(40) NULL,
        placement JSON NULL,
        sort_order INT NOT NULL DEFAULT 0,
        INDEX idx_pc_setup_items_setup (setup_id),
        INDEX idx_pc_setup_items_part (part_id),
        FOREIGN KEY (setup_id) REFERENCES pc_setups(id) ON DELETE CASCADE,
        FOREIGN KEY (part_id) REFERENCES pc_parts(id) ON DELETE CASCADE,
        FOREIGN KEY (parent_item_id) REFERENCES pc_setup_items(id) ON DELETE CASCADE
      )
    `);
    console.log('PC setups tables are ready.');

    const [orderItemColumns] = await pool.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items'`
    );
    const orderItemColumnNames = new Set(orderItemColumns.map((row) => row.COLUMN_NAME.toLowerCase()));
    if (!orderItemColumnNames.has('pc_part_id')) {
      await pool.query('ALTER TABLE order_items ADD COLUMN pc_part_id INT NULL AFTER product_id');
      await pool.query(
        `ALTER TABLE order_items ADD CONSTRAINT fk_order_items_pc_part
         FOREIGN KEY (pc_part_id) REFERENCES pc_parts(id) ON DELETE RESTRICT`
      );
      await pool.query('ALTER TABLE order_items MODIFY COLUMN product_id INT NULL');
      console.log('Added order_items.pc_part_id.');
    }

    if (existingColumns.has('product_id')) {
      console.log(
        'Note: pc_parts.product_id still exists (an old link to the products table).\n'
        + 'Detach it with: npm run detach:pc-parts   (add --apply to make the changes)'
      );
    }
  } catch (error) {
    console.error('Failed to migrate the PC parts tables:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

migratePcParts();
