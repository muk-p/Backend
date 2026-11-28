const express = require('express');
const router = express.Router();
const pool = require('../../db');
const fs = require('fs');
const auth = require('../../middleware/auth');
const multer = require('multer');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { parse } = require('csv-parse/sync');

// Rate limiting for public product endpoints (100 requests per 15 minutes per IP)
const productLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // 100 requests per window
  message: 'Too many requests, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
});

// --- MULTER CONFIGURATION ---
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/'); // Ensure this folder exists in your root directory
  },
  filename: (req, file, cb) => {
    // Creates a unique filename: timestamp-originalname
    cb(null, Date.now() + path.extname(file.originalname));
  }
});

const upload = multer({ storage: storage });

// Helper function to generate clean slugs from product names
const slugify = (text) => {
  if (!text) return '';
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')         // Replace spaces with -
    .replace(/[^\w\-]+/g, '')     // Remove all non-word chars
    .replace(/\-\-+/g, '-');      // Replace multiple - with single -
};

const parseImages = (value, fallbackImage) => {
  if (Array.isArray(value)) return value.filter(Boolean).slice(0, 4);
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter(Boolean).slice(0, 4);
    } catch {
      return fallbackImage ? [fallbackImage] : [];
    }
  }
  return fallbackImage ? [fallbackImage] : [];
};

const parseJsonValue = (value, fallback) => {
  if (!value) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const isMissingPhoneVariantsTable = (error) => error.code === 'ER_NO_SUCH_TABLE' || error.errno === 1146;

const requireAdminAuth = (req, res, next) => {
  auth(req, res, () => {
    if (req.user?.role !== 'manager') {
      return res.status(403).json({ message: 'Managers only' });
    }
    next();
  });
};

// 1. GROUPED CATEGORY ROUTE (Optimized for instantaneous mobile rendering)
router.get('/', productLimiter, async (req, res) => {
  try {
    const limit = 80;
    res.set('Cache-Control', 'public, max-age=600, s-maxage=1200, stale-while-revalidate=60');
    
    // Light query: Only essential catalog fields
    let rows;
    try {
      [rows] = await pool.query(
        `SELECT p.id, p.slug, p.name, p.brand, p.category,
                COALESCE(pv.variant_price, p.price) AS price,
                CASE WHEN pv.product_id IS NULL THEN p.stock ELSE pv.variant_stock END AS stock,
                p.image_url
         FROM products p
         LEFT JOIN (
           SELECT product_id, MIN(price) AS variant_price, SUM(stock) AS variant_stock
           FROM phone_variants WHERE is_active = 1 GROUP BY product_id
         ) pv ON pv.product_id = p.id
           WHERE UPPER(COALESCE(p.category, '')) <> 'PC PARTS'
         ORDER BY
           CASE
             WHEN UPPER(p.category) = 'CONSOLE' THEN 1
             WHEN UPPER(p.category) = 'ACCESSORIES' THEN 2
             WHEN UPPER(p.category) = 'PHONES' THEN 3
             WHEN UPPER(p.category) = 'TVS' THEN 4
             WHEN UPPER(p.category) = 'DIGITAL' THEN 5
             WHEN UPPER(p.category) = 'GAMES' THEN 6
             WHEN UPPER(p.category) = 'PRE-OWNED' THEN 7
             WHEN UPPER(p.category) = 'VR GEAR' THEN 8
             WHEN UPPER(p.category) = 'MERCH' THEN 9
             ELSE 10
           END ASC,
           p.slug ASC
         LIMIT ?`,
        [limit]
      );
    } catch (error) {
      if (!isMissingPhoneVariantsTable(error)) throw error;
      [rows] = await pool.query(
        `SELECT id, slug, name, brand, category, price, stock, image_url
         FROM products
         WHERE UPPER(COALESCE(category, '')) <> 'PC PARTS'
         ORDER BY category ASC, slug ASC
         LIMIT ?`,
        [limit]
      );
    }

    const categoryMap = new Map();
    for (const p of rows) {
      const category = p.category || "Uncategorized";
      if (!categoryMap.has(category)) categoryMap.set(category, []);
      categoryMap.get(category).push({
        ...p
      });
    }

    res.json({ catalog: Array.from(categoryMap.entries()) });
  } catch (error) {
    console.error("Client Catalog Fetch Error:", error);
    res.status(500).json({ message: 'Error fetching catalog' });
  }
});

// get manager-only products (for inventory management)
router.get('/admin/products', requireAdminAuth, async (req, res) => {
  try {
    // Disable public caching for real-time inventory editing
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    let rows;
    try {
      [rows] = await pool.query(
        `SELECT slug, name, brand, category, price, old_price, stock, image_url, images, description, is_hero, features, specs
         FROM products
        WHERE UPPER(COALESCE(category, '')) <> 'PC PARTS'
         ORDER BY category ASC, slug ASC`
      );
    } catch (error) {
      if (error.code !== 'ER_BAD_FIELD_ERROR' && error.errno !== 1054) throw error;

      // Keep manager inventory usable while an older production database is migrated.
      [rows] = await pool.query(
        `SELECT slug, name, brand, category, price, old_price, stock, image_url, description, is_hero, features, specs
         FROM products
         WHERE UPPER(COALESCE(category, '')) <> 'PC PARTS'
         ORDER BY category ASC, slug ASC`
      );
    }

    const categoryMap = new Map();
    for (const p of rows) {
      const category = p.category || "Uncategorized";
      if (!categoryMap.has(category)) categoryMap.set(category, []);
      
      categoryMap.get(category).push({
        ...p,
        is_hero: Boolean(p.is_hero),
        images: parseImages(p.images, p.image_url),
        features: parseJsonValue(p.features, []),
        specs: parseJsonValue(p.specs, {})
      });
    }

    res.json({ catalog: Array.from(categoryMap.entries()) });
  } catch (error) {
    console.error("Manager Inventory Fetch Error:", error);
    res.status(500).json({ message: 'Error fetching manager inventory' });
  }
});

// NEW DEDICATED HERO ROUTE - Fast and lightweight
router.get('/hero-offers', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=1800'); // Cache for 30 minutes since hero items rarely change
    const [rows] = await pool.query(
      `SELECT slug, name, price, old_price, image_url, is_hero 
       FROM products 
       WHERE is_hero = 1 
       ORDER BY slug DESC`
    );
    res.json({ products: rows });
  } catch (error) {
    res.status(500).json({ message: 'Server error fetching hero banners' });
  }
});

router.get('/merchant-feed-data', productLimiter, async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=900, s-maxage=900, stale-while-revalidate=60');
    const [rows] = await pool.query(
      `SELECT id, slug, name, brand, price, stock, image_url, description
       FROM products
       WHERE slug IS NOT NULL AND TRIM(slug) <> ''
       ORDER BY slug ASC`
    );
    res.json({ products: rows });
  } catch (error) {
    console.error('Merchant Feed Product Fetch Error:', error);
    res.status(500).json({ message: 'Error fetching products for Merchant feed' });
  }
});

// Lightweight public sitemap source: return only the identifiers needed for URLs.
router.get('/sitemap', productLimiter, async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=300');
    const [rows] = await pool.query(
      'SELECT slug, updated_at FROM products WHERE slug IS NOT NULL ORDER BY slug ASC'
    );
    res.json({ products: rows });
  } catch (error) {
    console.error("Product Sitemap Fetch Error:", error);
    res.status(500).json({ message: 'Error fetching product sitemap' });
  }
});

router.get('/admin/preview/phones', requireAdminAuth, (req, res) => {
  if (process.env.PHONE_CATALOG_PREVIEW !== 'true') {
    return res.sendStatus(404);
  }

  try {
    const readCsv = (fileName) => {
      const filePath = path.join(__dirname, '../../', fileName);
      return parse(fs.readFileSync(filePath), {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        bom: true,
      });
    };

    const variantsBySlug = new Map();
    for (const variant of readCsv('phone-variants.csv')) {
      const variants = variantsBySlug.get(variant.product_slug) || [];
      variants.push({
        id: `${variant.product_slug}:${variants.length}`,
        label: variant.variant_label,
        ram_gb: variant.ram_gb ? Number(variant.ram_gb) : null,
        storage_gb: variant.storage_gb ? Number(variant.storage_gb) : null,
        price: Number(variant.price_ksh),
        stock: Number(variant.stock),
        market: variant.market,
        warranty: variant.warranty,
      });
      variantsBySlug.set(variant.product_slug, variants);
    }

    const products = readCsv('products-phones.csv').map((product) => ({
      slug: product.slug,
      name: product.name,
      brand: product.brand,
      category: product.category,
      price: Number(product.price),
      old_price: product.old_price ? Number(product.old_price) : null,
      stock: Number(product.stock) || 0,
      image_url: product.image_url || null,
      images: JSON.parse(product.images || '[]'),
      description: product.description || '',
      features: JSON.parse(product.features || '[]'),
      specs: JSON.parse(product.specs || '{}'),
      is_hero: product.is_hero === '1',
      variants: variantsBySlug.get(product.slug) || [],
    }));

    res.set('Cache-Control', 'private, no-store, max-age=0').json({ products });
  } catch (error) {
    console.error('Phone catalog preview failed:', error.message);
    res.status(500).json({ message: 'Unable to load local phone preview data' });
  }
});

// 2. GET SINGLE PRODUCT (Switched from :id parameter to :slug)
router.get('/:slug', productLimiter, async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=3600');
    let rows;
    let variantsTableAvailable = true;
    try {
      [rows] = await pool.query(
        `SELECT p.id, p.slug, p.name, p.brand, p.category,
                COALESCE(pv.variant_price, p.price) AS price, p.old_price,
                CASE WHEN pv.product_id IS NULL THEN p.stock ELSE pv.variant_stock END AS stock,
                p.image_url, p.images, p.description, p.features, p.specs, p.is_hero
         FROM products p
         LEFT JOIN (
           SELECT product_id, MIN(price) AS variant_price, SUM(stock) AS variant_stock
           FROM phone_variants WHERE is_active = 1 GROUP BY product_id
         ) pv ON pv.product_id = p.id
         WHERE p.slug = ?`,
        [req.params.slug]
      );
    } catch (error) {
      if (!isMissingPhoneVariantsTable(error)) throw error;
      variantsTableAvailable = false;
      [rows] = await pool.query(
        `SELECT id, slug, name, brand, category, price, old_price, stock, image_url, images,
                description, features, specs, is_hero
         FROM products WHERE slug = ?`,
        [req.params.slug]
      );
    }
    
    if (!rows.length) return res.status(404).json({ message: 'Product not found' });
    
    const p = rows[0];
    const product = {
      ...p,
      is_hero: !!p.is_hero,
      images: parseImages(p.images, p.image_url),
      features: typeof p.features === 'string' ? JSON.parse(p.features || '[]') : (p.features || []),
      specs: typeof p.specs === 'string' ? JSON.parse(p.specs || '{}') : (p.specs || {})
    };

    if (variantsTableAvailable && String(product.category || '').toLowerCase() === 'phones') {
      const [variants] = await pool.query(
        `SELECT id, variant_label, ram_gb, storage_gb, market, warranty, price, stock
         FROM phone_variants WHERE product_id = ? AND is_active = 1
         ORDER BY price ASC, variant_label ASC`,
        [product.id]
      );
      product.variants = variants;
      if (variants.length) {
        product.price = Math.min(...variants.map((variant) => Number(variant.price)));
        product.stock = variants.reduce((total, variant) => total + Number(variant.stock), 0);
      }
    }
    
    res.json({ product });
  } catch (error) {
    console.error("Fetch Error:", error);
    res.status(500).json({ message: 'Server error' });
  }
});

// 3. POST NEW PRODUCT (Switched registration returns to slug targets)
router.post('/', auth, upload.array('images', 4), async (req, res) => {
  if (req.user?.role !== 'manager') return res.status(403).json({ message: 'Managers only' });

  const { 
    name, brand, category, price, old_price, stock, 
    description, features, specs, is_hero, slug 
  } = req.body;

  // Use the provided slug, or auto-generate one from the name if empty
  const productSlug = slug ? slugify(slug) : slugify(name);
  const uploadedImages = (req.files || []).map(file => `/uploads/${file.filename}`);
  const images = uploadedImages.length ? uploadedImages : parseImages(req.body.images, req.body.image_url);
  const image_url = images[0] || req.body.image_url;

  const parseJsonField = (field, isArray = true) => {
    if (!field) return JSON.stringify(isArray ? [] : {});
    if (typeof field === 'object') return JSON.stringify(field);
    try { return JSON.stringify(JSON.parse(field)); } 
    catch { return JSON.stringify(isArray ? [] : {}); }
  };

  try {
    const [result] = await pool.query(
      `INSERT INTO products 
      (slug, name, brand, category, price, old_price, stock, image_url, images, description, features, specs, is_hero) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        productSlug,
        name, brand, category, price, old_price || null, stock || 0, image_url, JSON.stringify(images), description, 
        parseJsonField(features, true), 
        parseJsonField(specs, false),
        is_hero === 'true' || is_hero === true || is_hero == 1 ? 1 : 0
      ]
    );

    res.status(201).json({ 
      slug: productSlug, 
      ...req.body, 
      image_url,
      images,
      is_hero: !!is_hero 
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'A product with this slug or name already exists' });
    }
    res.status(500).json({ message: 'Database error', detail: error.message });
  }
});

// 4. PUT UPDATE PRODUCT (Using slug as parameter and updating values)
router.put('/:slug', auth, upload.array('images', 4), async (req, res) => {
  if (req.user?.role !== 'manager') return res.status(403).json({ message: 'Managers only' });
  const currentSlug = req.params.slug;
  const { name, brand, category, price, old_price, stock, description, features, specs, is_hero, slug } = req.body;

  const uploadedImages = (req.files || []).map(file => `/uploads/${file.filename}`);
  const images = uploadedImages.length ? uploadedImages : parseImages(req.body.images, req.body.image_url);
  let image_url = images[0] || req.body.image_url;
  if (!uploadedImages.length && image_url && image_url.includes('http')) {
    const urlParts = image_url.split('/uploads/');
    if (urlParts.length > 1) image_url = `/uploads/${urlParts[1]}`;
  }

  // Update to a new slug if specified, otherwise fall back to current slug or newly slugified name
  const updatedSlug = slug ? slugify(slug) : (name ? slugify(name) : currentSlug);

  const parseJsonField = (field, isArray = true) => {
    if (!field) return JSON.stringify(isArray ? [] : {});
    if (typeof field === 'object') return JSON.stringify(field);
    try { return JSON.stringify(JSON.parse(field)); } 
    catch { return JSON.stringify(isArray ? [] : {}); }
  };

  try {
    const query = `
      UPDATE products 
      SET slug = ?, name = ?, brand = ?, category = ?, price = ?, old_price = ?, 
          stock = ?, description = ?, features = ?, specs = ?, image_url = ?, images = ?, is_hero = ?
      WHERE slug = ?
    `;
    
    const values = [
      updatedSlug,
      name, brand || null, category, parseFloat(price), 
      old_price ? parseFloat(old_price) : null,
      parseInt(stock) || 0, description || '',
      parseJsonField(features, true), parseJsonField(specs, false),
      image_url, JSON.stringify(images),
      is_hero === 'true' || is_hero === true || is_hero == 1 ? 1 : 0,
      currentSlug
    ];

    const [result] = await pool.query(query, values);
    if (result.affectedRows === 0) {
      const [existingRows] = await pool.query(
        'SELECT slug FROM products WHERE slug = ?',
        [currentSlug]
      );
      if (!existingRows.length) return res.status(404).json({ message: 'Product not found' });
    }

    res.json({ 
      message: 'Product updated successfully', 
      slug: updatedSlug, 
      is_hero: !!is_hero 
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'The new slug or name conflicts with an existing product' });
    }
    res.status(500).json({ message: 'Update failed', detail: error.message });
  }
});

// 5. BULK UPLOAD (With automatic slugification for each array item)
router.post('/bulk', auth, async (req, res) => {
  const products = req.body;
  if (!Array.isArray(products)) return res.status(400).json({ message: "Expected an array" });

  try {
    const values = products.map(p => [
      p.slug ? slugify(p.slug) : slugify(p.name), // Ensures every bulk entry gets a slug
      p.name, p.brand, p.category, p.price, p.old_price || null, p.stock || 0, 
      p.image_url, p.description, 
      JSON.stringify(p.features || []), 
      JSON.stringify(p.specs || {}),
      p.is_hero ? 1 : 0
    ]);

    const sql = `INSERT INTO products 
      (slug, name, brand, category, price, old_price, stock, image_url, description, features, specs, is_hero) 
      VALUES ?`;

    await pool.query(sql, [values]);
    res.status(201).json({ message: "Bulk upload successful" });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'Bulk insert failed due to duplicate slugs or names', detail: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

// 6. DELETE PRODUCT (Explicitly isolated parameter scope)
router.route('/:slug')
  .delete(auth, async (req, res) => {
    if (req.user?.role !== 'manager') {
      return res.status(403).json({ message: 'Managers only' });
    }
    
    try {
      // Execute explicit parameterized deletion targeting slug indices
      const [result] = await pool.query(
        'DELETE FROM products WHERE slug = ?', 
        [req.params.slug]
      );
      
      if (result.affectedRows === 0) {
        return res.status(404).json({ message: 'Product not found' });
      }
      
      return res.json({ message: 'Deleted successfully' });
    } catch (error) {
      console.error("Delete Endpoint Error:", error);
      return res.status(500).json({ message: 'Delete execution pipeline failure' });
    }
  });

module.exports = router;
