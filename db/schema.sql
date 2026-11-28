CREATE DATABASE IF NOT EXISTS gadgetfinds;
USE gadgetfinds;

-- 1. MANAGERS (Admin Access Profile Accounts)
CREATE TABLE IF NOT EXISTS managers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 2. BUYERS (Store Customers Account Logins)
CREATE TABLE IF NOT EXISTS buyers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 3. PHYSICAL PRODUCTS (Hardware Assets Stock Catalog)
CREATE TABLE IF NOT EXISTS products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(255) NOT NULL UNIQUE,
  name VARCHAR(200) NOT NULL,
  brand VARCHAR(100),
  category VARCHAR(100), 
  price DECIMAL(10,2) NOT NULL,
  old_price DECIMAL(10,2),
  stock INT DEFAULT 0,
  image_url TEXT,
  images JSON,
  description TEXT,
  features JSON,          
  specs JSON,             
  is_hero BOOLEAN DEFAULT FALSE, 
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS phone_variants (
  id INT AUTO_INCREMENT PRIMARY KEY,
  product_id INT NOT NULL,
  variant_label VARCHAR(120) NOT NULL,
  ram_gb SMALLINT UNSIGNED NULL,
  storage_gb SMALLINT UNSIGNED NULL,
  market VARCHAR(80) NOT NULL DEFAULT 'Standard',
  warranty VARCHAR(120) NOT NULL DEFAULT '',
  price DECIMAL(10,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_phone_variant (product_id, variant_label, market, warranty),
  INDEX idx_phone_variants_active (product_id, is_active),
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

-- 4. DIGITAL PRODUCTS (Master Definitions for Game Codes/UC/Diamonds)
CREATE TABLE IF NOT EXISTS gaming_codes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(255) NULL,
  name VARCHAR(200) NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  region VARCHAR(50) DEFAULT 'Global',
  platform VARCHAR(50) DEFAULT 'Mobile',
  description TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX idx_gaming_codes_slug ON gaming_codes(slug);

-- 5. PC PARTS (Separate catalog for image and 3D model uploads)
CREATE TABLE IF NOT EXISTS pc_parts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  image_url TEXT NOT NULL,
  model_url TEXT NOT NULL,
  category VARCHAR(100) NULL,
  part_type VARCHAR(30) NULL,          -- case, motherboard, cpu, gpu, monitor, ...
  sockets JSON NULL,                   -- places other parts plug into: [{name,type,position,rotation}]
  anchor JSON NULL,                    -- where this part plugs in: {type,position,rotation}
  model_scale DECIMAL(12,6) NOT NULL DEFAULT 1,
  description TEXT NULL,
  price DECIMAL(10,2) NULL,
  stock INT NOT NULL DEFAULT 0,
  product_id INT NULL,                 -- legacy link retained for migration compatibility
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pc_parts_product (product_id),
  INDEX idx_pc_parts_active (is_active),
  INDEX idx_pc_parts_created_at (created_at),
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
);

-- 5b. PC SETUPS (Saved builds: a PC plus its display, keyboard, mouse and so on)
CREATE TABLE IF NOT EXISTS pc_setups (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  description TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pc_setups_active (is_active)
);

CREATE TABLE IF NOT EXISTS pc_setup_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  setup_id INT NOT NULL,
  part_id INT NOT NULL,
  parent_item_id INT NULL,             -- NULL = placed directly in the scene
  socket_name VARCHAR(40) NULL,        -- socket on the parent part this item plugs into
  placement JSON NULL,                 -- scene placement for root items: {position,rotation_y}
  sort_order INT NOT NULL DEFAULT 0,
  INDEX idx_pc_setup_items_setup (setup_id),
  INDEX idx_pc_setup_items_part (part_id),
  FOREIGN KEY (setup_id) REFERENCES pc_setups(id) ON DELETE CASCADE,
  FOREIGN KEY (part_id) REFERENCES pc_parts(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_item_id) REFERENCES pc_setup_items(id) ON DELETE CASCADE
);

-- 5. INDIVIDUAL GAMING CODES INVENTORY (The actual keys sold to users)
CREATE TABLE IF NOT EXISTS gaming_code_inventory (
  id INT AUTO_INCREMENT PRIMARY KEY,
  gaming_code_id INT NOT NULL,
  code VARCHAR(255) NOT NULL UNIQUE,
  status ENUM('available', 'sold', 'reserved') DEFAULT 'available',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  sold_at TIMESTAMP NULL,
  buyer_id INT NULL,
  FOREIGN KEY (gaming_code_id) REFERENCES gaming_codes(id) ON DELETE CASCADE,
  FOREIGN KEY (buyer_id) REFERENCES buyers(id) ON DELETE SET NULL
);

-- 6. PHYSICAL HARDWARE ORDERS (Master Invoice Receipt Tracker)
CREATE TABLE IF NOT EXISTS orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  buyer_id INT NOT NULL, 
  address TEXT NOT NULL,
  payment_method VARCHAR(100) NOT NULL,
  total_amount DECIMAL(10,2) NOT NULL,
  status ENUM('pending', 'processing', 'shipped', 'delivered', 'canceled') DEFAULT 'pending',
  merchant_request_id VARCHAR(100) NULL UNIQUE, -- Added to link physical checkouts to Safaricom
  order_number VARCHAR(30) NULL UNIQUE, -- Added to give each order a random alphanumeric reference
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, -- Added for dashboard timeline graphs
  FOREIGN KEY (buyer_id) REFERENCES buyers(id) ON DELETE CASCADE
);

-- 7. PHYSICAL ORDER LINE ITEMS (Granular Cart Products Storage)
CREATE TABLE IF NOT EXISTS order_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  product_id INT NULL,
  pc_part_id INT NULL,
  phone_variant_id INT NULL,
  quantity INT NOT NULL DEFAULT 1,
  price_at_purchase DECIMAL(10,2) NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  FOREIGN KEY (pc_part_id) REFERENCES pc_parts(id) ON DELETE RESTRICT,
  FOREIGN KEY (phone_variant_id) REFERENCES phone_variants(id) ON DELETE RESTRICT
);

-- 8. DIGITAL CODE PURCHASES LOG (API Webhook tracking for payments)
CREATE TABLE IF NOT EXISTS gaming_code_purchases (
  id INT AUTO_INCREMENT PRIMARY KEY,
  buyer_id INT NOT NULL,
  gaming_code_id INT NOT NULL,               
  inventory_id INT NULL,                      
  purchase_price DECIMAL(10,2) NOT NULL,
  mpesa_phone VARCHAR(20) NOT NULL,
  merchant_request_id VARCHAR(100) NOT NULL UNIQUE, 
  status ENUM('pending', 'completed', 'failed', 'refund_required') DEFAULT 'pending',
  purchased_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (buyer_id) REFERENCES buyers(id) ON DELETE CASCADE,
  FOREIGN KEY (gaming_code_id) REFERENCES gaming_codes(id) ON DELETE CASCADE,
  FOREIGN KEY (inventory_id) REFERENCES gaming_code_inventory(id) ON DELETE RESTRICT
);

-- Optimization Indexes for high-speed dashboard analytics calculations
CREATE INDEX idx_purchases_merchant_id ON gaming_code_purchases(merchant_request_id);
CREATE INDEX idx_orders_merchant_id ON orders(merchant_request_id);
CREATE INDEX idx_products_category ON products(category);
CREATE INDEX idx_products_hero ON products(is_hero);
CREATE INDEX idx_products_created_at ON products(created_at);
CREATE INDEX idx_gaming_codes_platform ON gaming_codes(platform);
CREATE INDEX idx_gaming_code_inventory_status ON gaming_code_inventory(status);
CREATE INDEX idx_orders_buyer_id ON orders(buyer_id);
CREATE INDEX idx_orders_created_at ON orders(created_at);
CREATE INDEX idx_buyers_email ON buyers(email);
CREATE INDEX idx_managers_email ON managers(email);
