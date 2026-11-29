const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const pool = require('../db');
const auth = require('../middleware/auth');

const router = express.Router();
const uploadDirectory = path.resolve(__dirname, '..', 'uploads');
const maxModelSize = 10 * 1024 * 1024;
const maxImageSize = 2 * 1024 * 1024;

const PART_TYPES = [
  'case', 'motherboard', 'cpu', 'cooler', 'ram', 'gpu', 'psu',
  'storage', 'monitor', 'keyboard', 'mouse', 'desk', 'other',
];
const SOCKET_NAME_PATTERN = /^[a-z0-9_-]{1,40}$/i;
const SOCKET_TYPE_PATTERN = /^[a-z0-9_]{1,40}$/i;
const MAX_SOCKETS = 40;
const MAX_SETUP_ITEMS = 60;
const MAX_COORDINATE = 1000;
const MAX_STOCK = 100000;
const PART_COLUMNS = `p.id, p.name, p.image_url, p.model_url, p.category, p.part_type, p.sockets,
            p.anchor, p.model_scale, p.description, p.price, p.is_active, p.created_at,
            p.updated_at, p.stock`;
const PART_FROM = 'FROM pc_parts p';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxModelSize, files: 2, fields: 12, parts: 14 },
  fileFilter: (req, file, callback) => {
    const extension = path.extname(path.basename(String(file.originalname || '').replace(/\\/g, '/'))).toLowerCase();

    if (file.fieldname === 'image') {
      if (!['.jpg', '.jpeg', '.png', '.webp'].includes(extension)) {
        return callback(new Error('Image must be a JPG, PNG, or WebP file.'));
      }
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
        return callback(new Error('Image MIME type must be JPEG, PNG, or WebP.'));
      }
      return callback(null, true);
    }

    if (file.fieldname === 'model_file') {
      if (extension !== '.glb') {
        return callback(new Error('3D model must use the .glb file extension.'));
      }
      if (!['model/gltf-binary', 'application/octet-stream'].includes(file.mimetype)) {
        return callback(new Error('3D model MIME type must be a binary glTF file.'));
      }
      return callback(null, true);
    }

    return callback(new Error('Unexpected upload field.'));
  },
});

const requireManager = (req, res, next) => {
  auth(req, res, () => {
    if (req.user?.role !== 'manager') {
      return res.status(403).json({ message: 'Managers only' });
    }
    next();
  });
};

const parseUploads = (req, res, next) => {
  upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'model_file', maxCount: 1 },
  ])(req, res, (error) => {
    if (!error) return next();

    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        const message = error.field === 'image'
          ? 'Image must be 2 MB or smaller.'
          : '3D model must be 10 MB or smaller.';
        return res.status(400).json({ message });
      }
      if (error.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ message: 'Only one image and one .glb model can be uploaded.' });
      }
      return res.status(400).json({ message: 'Invalid upload. Check the selected files and try again.' });
    }

    return res.status(400).json({ message: error.message || 'Invalid upload.' });
  });
};

const getUploadedFile = (req, fieldName) => req.files?.[fieldName]?.[0] || null;

const validateFileContent = (file, type) => {
  if (!file) return null;

  if (type === 'image') {
    if (file.size > maxImageSize) return 'Image must be 2 MB or smaller.';

    const buffer = file.buffer;
    const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const isWebp = buffer.length >= 12
      && buffer.toString('ascii', 0, 4) === 'RIFF'
      && buffer.toString('ascii', 8, 12) === 'WEBP';
    const extension = path.extname(path.basename(String(file.originalname || '').replace(/\\/g, '/'))).toLowerCase();
    const expectedMime = extension === '.png'
      ? 'image/png'
      : extension === '.webp'
        ? 'image/webp'
        : 'image/jpeg';
    const matchesExtension = extension === '.png'
      ? isPng
      : extension === '.webp'
        ? isWebp
        : isJpeg;

    if (file.mimetype !== expectedMime || !matchesExtension) {
      return 'Image extension, MIME type, and file content must match (JPG, PNG, or WebP).';
    }
    return null;
  }

  const buffer = file.buffer;
  const isValidGlb = buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'glTF'
    && buffer.readUInt32LE(4) === 2
    && buffer.readUInt32LE(8) === buffer.length;

  return isValidGlb ? null : '3D model is not a valid binary glTF (.glb) file.';
};

const validateUploads = (req, res) => {
  const imageError = validateFileContent(getUploadedFile(req, 'image'), 'image');
  if (imageError) {
    res.status(400).json({ message: imageError });
    return false;
  }

  const modelError = validateFileContent(getUploadedFile(req, 'model_file'), 'model');
  if (modelError) {
    res.status(400).json({ message: modelError });
    return false;
  }
  return true;
};

const saveUploadedFile = async (file) => {
  const extension = path.extname(path.basename(String(file.originalname || '').replace(/\\/g, '/'))).toLowerCase();
  const originalBaseName = path.basename(String(file.originalname || '').replace(/\\/g, '/'), extension);
  const safeBaseName = originalBaseName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'pc-part';
  const fileName = `${safeBaseName}-${crypto.randomBytes(12).toString('hex')}${extension}`;

  await fs.promises.mkdir(uploadDirectory, { recursive: true });
  await fs.promises.writeFile(path.join(uploadDirectory, fileName), file.buffer, { flag: 'wx' });
  return `/uploads/${fileName}`;
};

const removeUploadedFile = async (fileUrl) => {
  if (typeof fileUrl !== 'string' || !fileUrl.startsWith('/uploads/')) return;
  const fileName = path.basename(fileUrl);
  if (!fileName || fileName !== fileUrl.slice('/uploads/'.length)) return;

  try {
    await fs.promises.unlink(path.join(uploadDirectory, fileName));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('PC part upload cleanup failed:', error);
    }
  }
};

// MySQL returns JSON columns as objects, MariaDB returns them as strings.
const parseJsonColumn = (value) => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const toPart = (row) => ({
  id: row.id,
  name: row.name,
  image: row.image_url,
  model_file: row.model_url,
  category: row.category,
  part_type: row.part_type || null,
  sockets: parseJsonColumn(row.sockets) || [],
  anchor: parseJsonColumn(row.anchor),
  model_scale: row.model_scale === null || row.model_scale === undefined ? 1 : Number(row.model_scale),
  description: row.description,
  price: row.price,
  stock: row.stock === null || row.stock === undefined ? null : Number(row.stock),
  is_active: Boolean(row.is_active),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

const parseId = (value) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const getPartById = async (id) => {
  const [rows] = await pool.query(
    `SELECT ${PART_COLUMNS}
     ${PART_FROM} WHERE p.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
};

const parseJsonField = (raw, emptyValue) => {
  if (raw === undefined || raw === null || raw === '') return { value: emptyValue };
  if (typeof raw !== 'string') return { value: raw };
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return { error: 'Socket and anchor data must be valid JSON.' };
  }
};

const isVector = (value) => Array.isArray(value)
  && value.length === 3
  && value.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE);

const normalizeFrame = (raw, label) => {
  const position = raw?.position ?? [0, 0, 0];
  const rotation = raw?.rotation ?? [0, 0, 0];
  if (!isVector(position) || !isVector(rotation)) {
    return { error: `${label} position and rotation must be three numbers each.` };
  }
  return { position, rotation };
};

// Compatibility tags (for example am5, ddr5, atx). A socket can require tags and a part's plug-in
// point can carry them: a part fits only when the socket type matches AND it has every required tag.
const MAX_TAGS = 10;
const TAG_PATTERN = /^[a-z0-9_-]{1,30}$/i;

const normalizeTags = (raw, label) => {
  if (raw === undefined || raw === null || raw === '') return { value: [] };
  if (!Array.isArray(raw)) return { error: `${label} tags must be a list.` };
  if (raw.length > MAX_TAGS) return { error: `${label} can have at most ${MAX_TAGS} tags.` };

  const value = [];
  for (const tag of raw) {
    const clean = String(tag).trim().toLowerCase();
    if (!TAG_PATTERN.test(clean)) {
      return { error: `Tags use letters, numbers, dashes or underscores (up to 30 characters): "${tag}".` };
    }
    if (!value.includes(clean)) value.push(clean);
  }
  return { value };
};

const missingTags = (socket, anchor) => (
  (Array.isArray(socket.requires) ? socket.requires : []).filter(
    (tag) => !(Array.isArray(anchor?.tags) ? anchor.tags : []).includes(tag)
  )
);

const normalizeSockets = (raw) => {
  if (!Array.isArray(raw)) return { error: 'Sockets must be a list.' };
  if (raw.length > MAX_SOCKETS) return { error: `A part can have at most ${MAX_SOCKETS} sockets.` };

  const seen = new Set();
  const value = [];
  for (const socket of raw) {
    const name = String(socket?.name || '').trim();
    const type = String(socket?.type || '').trim().toLowerCase();
    if (!SOCKET_NAME_PATTERN.test(name)) {
      return { error: 'Socket names use letters, numbers, dashes or underscores (up to 40 characters).' };
    }
    if (!SOCKET_TYPE_PATTERN.test(type)) {
      return { error: `Socket "${name}" needs a type such as pcie_x16 (letters, numbers and underscores).` };
    }
    if (seen.has(name.toLowerCase())) return { error: `Socket name "${name}" is used more than once.` };
    const frame = normalizeFrame(socket, `Socket "${name}"`);
    if (frame.error) return frame;
    const requires = normalizeTags(socket?.requires, `Socket "${name}"`);
    if (requires.error) return requires;
    seen.add(name.toLowerCase());
    value.push({
      name, type, position: frame.position, rotation: frame.rotation,
      ...(requires.value.length ? { requires: requires.value } : {}),
    });
  }
  return { value };
};

const normalizeAnchor = (raw) => {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Anchor must be an object.' };

  const type = String(raw.type || '').trim().toLowerCase();
  if (!SOCKET_TYPE_PATTERN.test(type)) {
    return { error: 'Anchor needs a socket type such as pcie_x16 (letters, numbers and underscores).' };
  }
  const frame = normalizeFrame(raw, 'Anchor');
  if (frame.error) return frame;
  const tags = normalizeTags(raw.tags, 'Plug-in point');
  if (tags.error) return tags;
  return {
    value: {
      type, position: frame.position, rotation: frame.rotation,
      ...(tags.value.length ? { tags: tags.value } : {}),
    },
  };
};

const findSocketsInUse = async (partId) => {
  const [rows] = await pool.query(
    `SELECT DISTINCT child.socket_name
     FROM pc_setup_items child
     JOIN pc_setup_items parent ON child.parent_item_id = parent.id
     WHERE parent.part_id = ? AND child.socket_name IS NOT NULL`,
    [partId]
  );
  return rows.map((row) => row.socket_name);
};

const findSetupsUsingPart = async (partId) => {
  const [rows] = await pool.query(
    `SELECT DISTINCT s.name
     FROM pc_setups s
     JOIN pc_setup_items i ON i.setup_id = s.id
     WHERE i.part_id = ?`,
    [partId]
  );
  return rows.map((row) => row.name);
};

const validatePartFields = (body, existing = null) => {
  const name = Object.prototype.hasOwnProperty.call(body, 'name')
    ? String(body.name || '').trim()
    : existing?.name;
  if (!name || name.length > 200) return { error: 'Name is required and must be 200 characters or fewer.' };

  const category = Object.prototype.hasOwnProperty.call(body, 'category')
    ? String(body.category || '').trim()
    : existing?.category;
  if (category && category.length > 100) return { error: 'Category must be 100 characters or fewer.' };

  const description = Object.prototype.hasOwnProperty.call(body, 'description')
    ? String(body.description || '').trim()
    : existing?.description;
  if (description && description.length > 1000) return { error: 'Description must be 1000 characters or fewer.' };

  let price = Object.prototype.hasOwnProperty.call(body, 'price') ? body.price : existing?.price;
  if (price === '' || price === null || price === undefined) {
    return { error: 'Price is required.' };
  }
  price = Number(price);
  if (!Number.isFinite(price) || price <= 0 || price > 9999999.99) {
    return { error: 'Price must be greater than zero and no more than 9,999,999.99 KES.' };
  }

  let isActive = existing ? Boolean(existing.is_active) : true;
  if (Object.prototype.hasOwnProperty.call(body, 'is_active')) {
    if (!['true', 'false', '1', '0'].includes(String(body.is_active))) {
      return { error: 'Active status must be true or false.' };
    }
    isActive = ['true', '1'].includes(String(body.is_active));
  }

  const partType = Object.prototype.hasOwnProperty.call(body, 'part_type')
    ? String(body.part_type || '').trim().toLowerCase()
    : (existing?.part_type || '');
  if (partType && !PART_TYPES.includes(partType)) {
    return { error: `Part type must be one of: ${PART_TYPES.join(', ')}.` };
  }

  let sockets = parseJsonColumn(existing?.sockets) || [];
  if (Object.prototype.hasOwnProperty.call(body, 'sockets')) {
    const parsed = parseJsonField(body.sockets, []);
    if (parsed.error) return { error: parsed.error };
    const result = normalizeSockets(parsed.value);
    if (result.error) return { error: result.error };
    sockets = result.value;
  }

  let anchor = parseJsonColumn(existing?.anchor);
  if (Object.prototype.hasOwnProperty.call(body, 'anchor')) {
    const parsed = parseJsonField(body.anchor, null);
    if (parsed.error) return { error: parsed.error };
    const result = normalizeAnchor(parsed.value);
    if (result.error) return { error: result.error };
    anchor = result.value;
  }

  let modelScale = Object.prototype.hasOwnProperty.call(body, 'model_scale')
    ? body.model_scale
    : existing?.model_scale;
  modelScale = modelScale === '' || modelScale === null || modelScale === undefined ? 1 : Number(modelScale);
  if (!Number.isFinite(modelScale) || modelScale <= 0 || modelScale > 10000) {
    return { error: 'Model scale must be greater than zero and no more than 10,000.' };
  }

  let stock = null;
  if (Object.prototype.hasOwnProperty.call(body, 'stock') && body.stock !== '' && body.stock !== null) {
    stock = Number(body.stock);
    if (!Number.isInteger(stock) || stock < 0 || stock > MAX_STOCK) {
      return { error: `Stock must be a whole number from 0 to ${MAX_STOCK}.` };
    }
  }

  return {
    name,
    category: category || null,
    stock,
    partType: partType || null,
    sockets,
    anchor,
    modelScale,
    description: description || null,
    price,
    isActive,
  };
};

router.get('/', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache'); // always revalidate (ETag keeps it cheap): stock changes with every sale
    const [rows] = await pool.query(
      `SELECT ${PART_COLUMNS}
       ${PART_FROM} WHERE p.is_active = 1 ORDER BY p.name ASC`
    );
    res.json({ parts: rows.map(toPart) });
  } catch (error) {
    console.error('PC parts list fetch failed:', error);
    res.status(500).json({ message: 'Unable to load PC parts.' });
  }
});

router.get('/admin', requireManager, async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const [rows] = await pool.query(
      `SELECT ${PART_COLUMNS}
       ${PART_FROM} ORDER BY p.created_at DESC, p.id DESC`
    );
    res.json({ parts: rows.map(toPart) });
  } catch (error) {
    console.error('Manager PC parts fetch failed:', error);
    res.status(500).json({ message: 'Unable to load managed PC parts.' });
  }
});

// ---------------------------------------------------------------------------
// Setups: saved builds made of parts attached to each other's sockets.
// These routes must stay above "/:id" so "setups" is not read as a part ID.
// ---------------------------------------------------------------------------

const getPartsByIds = async (ids) => {
  if (!ids.length) return new Map();
  const [rows] = await pool.query(`SELECT ${PART_COLUMNS} ${PART_FROM} WHERE p.id IN (?)`, [ids]);
  return new Map(rows.map((row) => [row.id, row]));
};

const loadSetups = async ({ activeOnly = false, id = null } = {}) => {
  const conditions = [];
  const params = [];
  if (activeOnly) conditions.push('is_active = 1');
  if (id) {
    conditions.push('id = ?');
    params.push(id);
  }

  const [setupRows] = await pool.query(
    `SELECT id, name, description, is_active, created_at, updated_at
     FROM pc_setups
     ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
     ORDER BY created_at DESC, id DESC`,
    params
  );
  if (!setupRows.length) return [];

  const [itemRows] = await pool.query(
    `SELECT id, setup_id, part_id, parent_item_id, socket_name, placement, sort_order
     FROM pc_setup_items
     WHERE setup_id IN (?)
     ORDER BY sort_order ASC, id ASC`,
    [setupRows.map((row) => row.id)]
  );
  const partsById = await getPartsByIds([...new Set(itemRows.map((row) => row.part_id))]);

  return setupRows.map((setup) => {
    const items = itemRows
      .filter((row) => row.setup_id === setup.id && partsById.has(row.part_id))
      .map((row) => ({
        id: row.id,
        part_id: row.part_id,
        parent_item_id: row.parent_item_id,
        socket_name: row.socket_name,
        offset: parseJsonColumn(row.placement),
        part: toPart(partsById.get(row.part_id)),
      }));

    return {
      id: setup.id,
      name: setup.name,
      description: setup.description,
      is_active: Boolean(setup.is_active),
      total_price: items.reduce((sum, item) => sum + Number(item.part.price || 0), 0),
      created_at: setup.created_at,
      updated_at: setup.updated_at,
      items,
    };
  });
};

const validateSetupPayload = async (body) => {
  const name = String(body?.name || '').trim();
  if (!name || name.length > 200) return { error: 'Setup name is required and must be 200 characters or fewer.' };

  const description = String(body?.description || '').trim();
  if (description.length > 1000) return { error: 'Description must be 1000 characters or fewer.' };

  let isActive = true;
  if (body && Object.prototype.hasOwnProperty.call(body, 'is_active')) {
    if (!['true', 'false', '1', '0'].includes(String(body.is_active))) {
      return { error: 'Active status must be true or false.' };
    }
    isActive = ['true', '1'].includes(String(body.is_active));
  }

  const rawItems = Array.isArray(body?.items) ? body.items : [];
  if (!rawItems.length) return { error: 'Add at least one part to the setup.' };
  if (rawItems.length > MAX_SETUP_ITEMS) {
    return { error: `A setup can have at most ${MAX_SETUP_ITEMS} parts.` };
  }

  const partIds = rawItems.map((item) => parseId(item?.part_id));
  if (partIds.some((partId) => !partId)) return { error: 'Every setup item needs a valid part.' };
  const partsById = await getPartsByIds([...new Set(partIds)]);

  const itemsByKey = new Map();
  const usedSockets = new Set();
  const items = [];

  for (const raw of rawItems) {
    const key = String(raw?.key ?? '').trim();
    if (!key || key.length > 40 || itemsByKey.has(key)) {
      return { error: 'Each setup item needs a unique key.' };
    }

    const part = partsById.get(parseId(raw.part_id));
    if (!part) return { error: 'One of the selected parts no longer exists.' };

    const parentKey = raw.parent_key === null || raw.parent_key === undefined || raw.parent_key === ''
      ? null
      : String(raw.parent_key);
    let socketName = null;
    let offset = null;

    if (parentKey) {
      const parent = itemsByKey.get(parentKey);
      if (!parent) return { error: 'A part is attached to something that is listed after it.' };

      socketName = String(raw.socket_name || '').trim();
      const socket = (parseJsonColumn(parent.part.sockets) || []).find((entry) => entry.name === socketName);
      if (!socket) return { error: `${parent.part.name} has no socket named "${socketName}".` };

      const anchor = parseJsonColumn(part.anchor);
      if (!anchor || anchor.type !== socket.type) {
        return { error: `${part.name} cannot plug into the ${socket.type} socket on ${parent.part.name}.` };
      }
      const lacking = missingTags(socket, anchor);
      if (lacking.length) {
        return { error: `${part.name} is not compatible with the ${socketName} socket on ${parent.part.name} (needs: ${lacking.join(', ')}).` };
      }

      const slotKey = `${parentKey}::${socketName}`;
      if (usedSockets.has(slotKey)) {
        return { error: `The "${socketName}" socket on ${parent.part.name} already has a part.` };
      }
      usedSockets.add(slotKey);
    } else {
      const rawOffset = raw.offset || {};
      const position = rawOffset.position ?? [0, 0, 0];
      const rotationY = rawOffset.rotation_y ?? 0;
      if (!isVector(position) || typeof rotationY !== 'number' || !Number.isFinite(rotationY)) {
        return { error: 'Placement must be three position numbers and a rotation in degrees.' };
      }
      offset = { position, rotation_y: rotationY };
    }

    const item = { key, partId: part.id, parentKey, socketName, offset, part };
    itemsByKey.set(key, item);
    items.push(item);
  }

  return { fields: { name, description: description || null, isActive }, items };
};

const insertSetupItems = async (connection, setupId, items) => {
  const idsByKey = new Map();
  for (const [index, item] of items.entries()) {
    const [result] = await connection.query(
      `INSERT INTO pc_setup_items
        (setup_id, part_id, parent_item_id, socket_name, placement, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        setupId,
        item.partId,
        item.parentKey ? idsByKey.get(item.parentKey) : null,
        item.socketName,
        item.offset ? JSON.stringify(item.offset) : null,
        index,
      ]
    );
    idsByKey.set(item.key, result.insertId);
  }
};

router.get('/setups', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache'); // always revalidate (ETag keeps it cheap): stock changes with every sale
    res.json({ setups: await loadSetups({ activeOnly: true }) });
  } catch (error) {
    console.error('PC setups list fetch failed:', error);
    res.status(500).json({ message: 'Unable to load PC setups.' });
  }
});

router.get('/setups/admin', requireManager, async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    res.json({ setups: await loadSetups() });
  } catch (error) {
    console.error('Manager PC setups fetch failed:', error);
    res.status(500).json({ message: 'Unable to load managed PC setups.' });
  }
});

router.post('/setups', requireManager, async (req, res) => {
  let createdId = null;
  let connection = null;
  try {
    const payload = await validateSetupPayload(req.body);
    if (payload.error) return res.status(400).json({ message: payload.error });

    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [result] = await connection.query(
      'INSERT INTO pc_setups (name, description, is_active) VALUES (?, ?, ?)',
      [payload.fields.name, payload.fields.description, payload.fields.isActive ? 1 : 0]
    );
    createdId = result.insertId;
    await insertSetupItems(connection, createdId, payload.items);
    await connection.commit();
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('PC setup creation failed:', error);
    return res.status(500).json({ message: 'Unable to create the setup.' });
  } finally {
    if (connection) connection.release();
  }

  try {
    const [setup] = await loadSetups({ id: createdId });
    res.status(201).json({ message: 'Setup created successfully.', setup });
  } catch (error) {
    console.error('PC setup created but could not be reloaded:', error);
    res.status(500).json({ message: 'Setup was created, but its details could not be reloaded. Refresh the list.' });
  }
});

router.put('/setups/:id', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ message: 'Setup ID must be a positive integer.' });

  let connection = null;
  try {
    const [existing] = await pool.query('SELECT id FROM pc_setups WHERE id = ? LIMIT 1', [id]);
    if (!existing.length) return res.status(404).json({ message: 'Setup not found.' });

    const payload = await validateSetupPayload(req.body);
    if (payload.error) return res.status(400).json({ message: payload.error });

    connection = await pool.getConnection();
    await connection.beginTransaction();
    await connection.query(
      'UPDATE pc_setups SET name = ?, description = ?, is_active = ? WHERE id = ?',
      [payload.fields.name, payload.fields.description, payload.fields.isActive ? 1 : 0, id]
    );
    await connection.query('DELETE FROM pc_setup_items WHERE setup_id = ?', [id]);
    await insertSetupItems(connection, id, payload.items);
    await connection.commit();
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('PC setup update failed:', error);
    return res.status(500).json({ message: 'Unable to update the setup.' });
  } finally {
    if (connection) connection.release();
  }

  try {
    const [setup] = await loadSetups({ id });
    res.json({ message: 'Setup updated successfully.', setup });
  } catch (error) {
    console.error('PC setup updated but could not be reloaded:', error);
    res.status(500).json({ message: 'Setup was updated, but its details could not be reloaded. Refresh the list.' });
  }
});

router.delete('/setups/:id', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ message: 'Setup ID must be a positive integer.' });

  try {
    const [result] = await pool.query('DELETE FROM pc_setups WHERE id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ message: 'Setup not found.' });
    res.json({ message: 'Setup deleted successfully.' });
  } catch (error) {
    console.error('PC setup deletion failed:', error);
    res.status(500).json({ message: 'Unable to delete the setup.' });
  }
});

router.get('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ message: 'PC part ID must be a positive integer.' });

  try {
    const part = await getPartById(id);
    if (!part || !part.is_active) return res.status(404).json({ message: 'PC part not found.' });
    res.set('Cache-Control', 'no-cache'); // always revalidate (ETag keeps it cheap): stock changes with every sale
    res.json({ part: toPart(part) });
  } catch (error) {
    console.error('PC part fetch failed:', error);
    res.status(500).json({ message: 'Unable to load this PC part.' });
  }
});

router.post('/', requireManager, parseUploads, async (req, res) => {
  const imageFile = getUploadedFile(req, 'image');
  const modelFile = getUploadedFile(req, 'model_file');
  if (!imageFile || !modelFile) {
    return res.status(400).json({ message: 'Both an image and a .glb 3D model are required.' });
  }
  if (!validateUploads(req, res)) return;

  const fields = validatePartFields(req.body);
  if (fields.error) return res.status(400).json({ message: fields.error });

  const savedUrls = [];
  let createdId = null;
  try {
    const imageUrl = await saveUploadedFile(imageFile);
    savedUrls.push(imageUrl);
    const modelUrl = await saveUploadedFile(modelFile);
    savedUrls.push(modelUrl);

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.query(
        `INSERT INTO pc_parts
          (name, image_url, model_url, category, part_type, sockets, anchor, model_scale,
           description, price, stock, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fields.name, imageUrl, modelUrl, fields.category, fields.partType,
          JSON.stringify(fields.sockets), fields.anchor ? JSON.stringify(fields.anchor) : null,
          fields.modelScale, fields.description, fields.price, fields.stock ?? 0, fields.isActive ? 1 : 0,
        ]
      );
      createdId = result.insertId;
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  } catch (error) {
    await Promise.all(savedUrls.map(removeUploadedFile));
    console.error('PC part creation failed:', error);
    return res.status(500).json({ message: 'Unable to create the PC part.' });
  }

  try {
    const part = await getPartById(createdId);
    if (!part) throw new Error('Created PC part could not be reloaded.');
    res.status(201).json({ message: 'PC part created successfully.', part: toPart(part) });
  } catch (error) {
    console.error('PC part created but could not be reloaded:', error);
    res.status(500).json({ message: 'PC part was created, but its details could not be reloaded. Refresh the list.' });
  }
});

router.put('/:id', requireManager, parseUploads, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ message: 'PC part ID must be a positive integer.' });
  if (!validateUploads(req, res)) return;

  const imageFile = getUploadedFile(req, 'image');
  const modelFile = getUploadedFile(req, 'model_file');
  const savedUrls = [];
  let databaseUpdated = false;

  try {
    const existing = await getPartById(id);
    if (!existing) return res.status(404).json({ message: 'PC part not found.' });

    const fields = validatePartFields(req.body, existing);
    if (fields.error) return res.status(400).json({ message: fields.error });

    const socketsInUse = await findSocketsInUse(id);
    const removedSockets = socketsInUse.filter(
      (socketName) => !fields.sockets.some((socket) => socket.name === socketName)
    );
    if (removedSockets.length) {
      return res.status(409).json({
        message: `These sockets are used by saved setups and cannot be removed: ${removedSockets.join(', ')}.`,
      });
    }

    const imageUrl = imageFile ? await saveUploadedFile(imageFile) : existing.image_url;
    if (imageFile) savedUrls.push(imageUrl);
    const modelUrl = modelFile ? await saveUploadedFile(modelFile) : existing.model_url;
    if (modelFile) savedUrls.push(modelUrl);

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query(
        `UPDATE pc_parts
         SET name = ?, image_url = ?, model_url = ?, category = ?, part_type = ?,
             sockets = ?, anchor = ?, model_scale = ?, description = ?,
             price = ?, stock = ?, is_active = ?
         WHERE id = ?`,
        [
          fields.name, imageUrl, modelUrl, fields.category, fields.partType,
          JSON.stringify(fields.sockets), fields.anchor ? JSON.stringify(fields.anchor) : null,
          fields.modelScale, fields.description, fields.price,
          fields.stock === null ? existing.stock : fields.stock,
          fields.isActive ? 1 : 0, id,
        ]
      );
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
    databaseUpdated = true;

    if (imageFile) await removeUploadedFile(existing.image_url);
    if (modelFile) await removeUploadedFile(existing.model_url);

    const part = await getPartById(id);
    if (!part) throw new Error('Updated PC part could not be reloaded.');
    res.json({ message: 'PC part updated successfully.', part: toPart(part) });
  } catch (error) {
    if (!databaseUpdated) {
      await Promise.all(savedUrls.map(removeUploadedFile));
    }
    console.error('PC part update failed:', error);
    res.status(500).json({
      message: databaseUpdated
        ? 'PC part was updated, but its details could not be reloaded. Refresh the list.'
        : 'Unable to update the PC part.',
    });
  }
});

router.delete('/:id', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ message: 'PC part ID must be a positive integer.' });

  try {
    const existing = await getPartById(id);
    if (!existing) return res.status(404).json({ message: 'PC part not found.' });

    const usedBy = await findSetupsUsingPart(id);
    if (usedBy.length) {
      return res.status(409).json({
        message: `This part is used in: ${usedBy.join(', ')}. Remove it from those setups before deleting it.`,
      });
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query('DELETE FROM pc_parts WHERE id = ?', [id]);
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      if (error.code === 'ER_ROW_IS_REFERENCED_2' || error.errno === 1451) {
        return res.status(409).json({
          message: 'This part has been ordered before, so it cannot be deleted. Untick "Show this part in the public 3D showcase" to hide it instead.',
        });
      }
      throw error;
    } finally {
      connection.release();
    }

    await Promise.all([
      removeUploadedFile(existing.image_url),
      removeUploadedFile(existing.model_url),
    ]);
    res.json({ message: 'PC part deleted successfully.' });
  } catch (error) {
    console.error('PC part deletion failed:', error);
    res.status(500).json({ message: 'Unable to delete the PC part.' });
  }
});

module.exports = router;
