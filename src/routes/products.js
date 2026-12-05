/**
 * 商品管理（含變體，庫存按館別分開）
 * 庫存結構：variant.gymStock = { 'gym-hsinchu': 10, 'gym-shilin': 5 }
 * 向下相容：若無 gymStock，fallback 到舊的 variant.stock
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { authenticate, checkPermission, auditLog, requireManager, requireManagerOrStation } = require('../middleware/auth');
const { getDb } = require('../config/firebase');
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const { isActiveTeamMember, applyTeamDiscount } = require('../services/teamMemberService');
const { getMember } = require('../services/memberService');
const { isManagerRole } = require('../utils/roles');

// 取得指定館的庫存
const getGymStock = (variant, gymId) => {
  if (gymId === 'warehouse') return variant.warehouseStock ?? 0; // 倉庫（中央庫存）
  if (variant.gymStock && gymId) return variant.gymStock[gymId] ?? 0;
  return variant.stock ?? 0; // fallback 舊資料
};

// 設定指定館的庫存（回傳新 variant）；gymId='warehouse' 作用於倉庫庫存
const setGymStock = (variant, gymId, qty) => {
  if (gymId === 'warehouse') return { ...variant, warehouseStock: qty };
  const gymStock = { ...(variant.gymStock || {}) };
  if (!gymId) {
    // 無館別模式（舊相容）
    return { ...variant, stock: qty };
  }
  gymStock[gymId] = qty;
  // 總庫存 = 各館加總（讓舊的 stock 欄位仍有意義）
  const total = Object.values(gymStock).reduce((a, b) => a + b, 0);
  return { ...variant, gymStock, stock: total };
};

// 促銷價正規化：只有「留空」（''／null／undefined）才視為「沒有促銷」，其餘（含明確填 0，
// 代表免費出清/贈送）一律 parseInt 保留——原本 `v.promoPrice ? parseInt(v.promoPrice) : null`
// 會把數字 0 誤判為 falsy 一併當成沒填，導致促銷價設 0 完全無法生效。
const normalizePromoPrice = (raw) => (raw === '' || raw === null || raw === undefined) ? null : parseInt(raw);
// 促銷是否生效：讀資料庫已存的 promoPrice 時一律用這個判斷（不可用 `promoPrice ?` 真值判斷，
// 同上，0 是合法的「促銷免費」值）。
const isPromoActive = (promoPrice) => promoPrice !== null && promoPrice !== undefined;

// ── GET /products ─────────────────────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.query.gymId || req.staff?.gymId;
    // 商品是全館共用，但庫存按館別顯示。?inactive=1 → 只回已停用商品（供「重新啟用」）
    const wantInactive = req.query.inactive === '1' || req.query.inactive === 'true';
    let ref = db.collection('products').where('isActive', '==', !wantInactive);
    const snap = await ref.get();
    const products = snap.docs.map(d => {
      const p = { id: d.id, ...d.data() };
      if (gymId) {
        // 注入當前館別的庫存數字到 variant.stock（前端相容）
        p.variants = (p.variants || []).map(v => ({
          ...v,
          stock: getGymStock(v, gymId),
        }));
      }
      return p;
    });
    res.json({ products });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /products ────────────────────────────────────────────────
router.post('/', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const id = uuidv4();
    const now = new Date();
    const gymId = req.body.gymId || req.staff?.gymId || null;
    const { name, brand, description, category, lowStockAlert, variants } = req.body;
    const product = {
      id,
      brand: brand || '',
      name,
      description: description || '',
      category: category || '一般',
      lowStockAlert: parseInt(lowStockAlert) || 5,
      variants: (variants || []).map(v => {
        const stockQty = Math.max(0, parseInt(v.stock) || 0);
        const gymStock = gymId ? { [gymId]: stockQty } : {};
        return {
          id: uuidv4(),
          size: v.size || '',
          color: v.color || '',
          price: parseInt(v.price) || 0,
          promoPrice: normalizePromoPrice(v.promoPrice),
          promoActive: false,
          stock: stockQty,
          gymStock,
          warehouseStock: Math.max(0, parseInt(v.warehouseStock) || 0),
        };
      }),
      isActive: true,
      createdBy: req.staff.id,
      createdAt: now,
      updatedAt: now,
    };
    await db.collection('products').doc(id).set(product);
    res.status(201).json({ product, message: '商品已建立' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /products/:id ─────────────────────────────────────────────
router.put('/:id', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const allowed = ['name', 'brand', 'description', 'category', 'lowStockAlert', 'variants', 'isActive'];
    const updates = { updatedAt: new Date() };
    allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
    // 確保每個變體都有「唯一」id：前端新增變體常未帶 id → 若缺 id 或與同商品其他變體重複，補 uuid。
    // （缺 id 會讓購物車 key `${productId}_undefined` 全部衝突 → 已加入件數與購物車對不起來）
    if (Array.isArray(updates.variants)) {
      const seen = new Set();
      const nn = (x) => Math.max(0, Number.isFinite(x) ? x : 0); // 庫存夾成 ≥ 0（不接受負庫存）
      updates.variants = updates.variants.map(v => {
        const id = (v.id && !seen.has(v.id)) ? v.id : uuidv4();
        seen.add(id);
        const out = { ...v, id };
        if (out.stock !== undefined) out.stock = nn(out.stock);
        if (out.warehouseStock !== undefined) out.warehouseStock = nn(out.warehouseStock);
        if (out.gymStock && typeof out.gymStock === 'object') {
          const gs = {}; for (const k of Object.keys(out.gymStock)) gs[k] = nn(out.gymStock[k]); out.gymStock = gs;
        }
        return out;
      });
    }
    await db.collection('products').doc(req.params.id).update(updates);
    res.json({ message: '商品已更新' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── DELETE /products/:id/permanent - 永久刪除（僅管理員 super_admin / gym_manager）──
router.delete('/:id/permanent', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    if (!isManagerRole(req.staff?.role)) {
      return res.status(403).json({ error: 'FORBIDDEN', message: '僅管理員可永久刪除商品' });
    }
    const db = getDb();
    await db.collection('products').doc(req.params.id).delete();
    res.json({ message: '商品已永久刪除' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── DELETE /products/:id ──────────────────────────────────────────
router.delete('/:id', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    await db.collection('products').doc(req.params.id).update({ isActive: false, updatedAt: new Date() });
    res.json({ message: '商品已停用' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /products/:id/restock - 入庫（指定館別）────────────────
router.post('/:id/restock', authenticate, checkPermission('products.restock'), async (req, res) => {
  try {
    const db = getDb();
    const { variantId, quantity, note } = req.body;
    // 值班 operator（含兼職值班）只能入庫到自己值班的館別，不能指定別館
    const gymId = req.staff?.type === 'operator' ? req.staff.gymId : (req.body.gymId || req.staff?.gymId);
    if (!gymId) return res.status(400).json({ error: 'GYM_REQUIRED', message: '請指定入庫場館' });
    const qty = parseInt(quantity) || 0;
    const ref = db.collection('products').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND' });

    const variants = doc.data().variants.map(v => {
      if (v.id !== variantId) return v;
      const currentStock = getGymStock(v, gymId);
      return setGymStock(v, gymId, Math.max(0, currentStock + qty));
    });

    await ref.update({ variants, updatedAt: new Date() });
    await db.collection('stockLogs').add({
      productId: req.params.id, productName: doc.data().name,
      variantId, gymId,
      type: 'restock', quantity: qty, note: note || '',
      staffId: req.staff.id, createdAt: new Date(),
    });
    res.json({ message: `已入庫 ${qty} 件（${gymId}）` });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /products/:id/stockout - 出庫（指定館別；2026-12-05）────────────────
// 權限與入庫相同（products.restock：管理員／館長／正職／值班含兼職值班）；值班只能出庫自己值班的館別。
// 與入庫的差別：數量必須是正整數，且**不可超過目前庫存**（不會悄悄扣到 0，超過回 400 INSUFFICIENT_STOCK）；
// 用交易讀寫避免兩人同時出庫超扣。stockLogs type:'stockout'（quantity＝出庫數，正數）。
router.post('/:id/stockout', authenticate, checkPermission('products.restock'), async (req, res) => {
  try {
    const db = getDb();
    const { variantId, quantity, note } = req.body;
    const gymId = req.staff?.type === 'operator' ? req.staff.gymId : (req.body.gymId || req.staff?.gymId);
    if (!gymId) return res.status(400).json({ error: 'GYM_REQUIRED', message: '請指定出庫場館' });
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) return res.status(400).json({ error: 'INVALID_QUANTITY', message: '出庫數量必須是大於 0 的整數' });
    const ref = db.collection('products').doc(req.params.id);
    let productName = '';
    let remaining = 0;
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) throw { status: 404, code: 'NOT_FOUND', message: '找不到商品' };
      productName = doc.data().name;
      const target = (doc.data().variants || []).find(v => v.id === variantId);
      if (!target) throw { status: 400, code: 'VARIANT_NOT_FOUND', message: '找不到此變體' };
      const current = getGymStock(target, gymId);
      if (qty > current) throw { status: 400, code: 'INSUFFICIENT_STOCK', message: `庫存不足：目前只有 ${current} 件，無法出庫 ${qty} 件` };
      remaining = current - qty;
      const variants = doc.data().variants.map(v => v.id === variantId ? setGymStock(v, gymId, remaining) : v);
      tx.update(ref, { variants, updatedAt: new Date() });
    });
    await db.collection('stockLogs').add({
      productId: req.params.id, productName, variantId, gymId,
      type: 'stockout', quantity: qty, note: note || '', remainingStock: remaining,
      staffId: req.staff.id, createdAt: new Date(),
    });
    res.json({ message: `已出庫 ${qty} 件（${gymId}），剩餘 ${remaining} 件`, remaining });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── PUT /products/:id/variants/:variantId/warehouse-stock - 設定倉庫庫存（僅總管理人員）──
router.put('/:id/variants/:variantId/warehouse-stock', authenticate, checkPermission('products.warehouse'), async (req, res) => {
  try {
    const db = getDb();
    const qty = parseInt(req.body.quantity);
    if (isNaN(qty) || qty < 0) return res.status(400).json({ error: 'INVALID_QUANTITY', message: '請輸入有效的數量' });

    const ref = db.collection('products').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND' });

    let previousStock = 0;
    const variants = doc.data().variants.map(v => {
      if (v.id !== req.params.variantId) return v;
      previousStock = v.warehouseStock || 0;
      return { ...v, warehouseStock: qty };
    });

    await ref.update({ variants, updatedAt: new Date() });
    await db.collection('stockLogs').add({
      productId: req.params.id, productName: doc.data().name,
      variantId: req.params.variantId, gymId: null,
      type: 'warehouse_adjust', quantity: qty,
      previousStock, diff: qty - previousStock,
      staffId: req.staff.id, createdAt: new Date(),
    });
    res.json({ message: `倉庫庫存已更新為 ${qty} 件` });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /products/sell - 銷售（扣指定館庫存）───────────────────
// 2026-08-08 補：原本只有 authenticate 無權限檢查（products.sell 權限矩陣早已定義但這條路由沒吃到）
router.post('/sell', authenticate, checkPermission('products.sell'), auditLog('product.sell'), async (req, res) => {
  try {
    const db = getDb();
    const { items, memberId, memberName, paymentMethod, gymId: bodyGymId } = req.body;
    const gymId = bodyGymId || req.staff?.gymId;
    if (!items?.length) return res.status(400).json({ error: 'NO_ITEMS' });
    const now = new Date();
    const saleId = uuidv4();
    let totalAmount = 0;
    let totalDiscount = 0;
    const saleItems = [];

    // 查詢隊員身份（若有指定會員），決定是否套用隊員折扣
    let isTeam = false;
    if (memberId) {
      try {
        const member = await getMember(memberId);
        isTeam = isActiveTeamMember(member);
      } catch (e) { /* 找不到會員不影響銷售，視為非隊員 */ }
    }

    // 先檢查所有品項庫存，避免前面已扣、後面不足才中止造成庫存洩漏
    for (const item of items) {
      const doc = await db.collection('products').doc(item.productId).get();
      if (!doc.exists) continue;
      const variant = doc.data().variants.find(v => v.id === item.variantId);
      if (!variant) continue;
      const stock = getGymStock(variant, gymId);
      if (stock < item.quantity)
        return res.status(400).json({ error: 'INSUFFICIENT_STOCK', message: `${doc.data().name} ${variant.size} ${variant.color} 庫存不足（${gymId} 剩 ${stock} 件）` });
    }

    for (const item of items) {
      const ref = db.collection('products').doc(item.productId);
      const doc = await ref.get();
      if (!doc.exists) continue;
      const product = doc.data();
      const variant = product.variants.find(v => v.id === item.variantId);
      if (!variant) continue;
      const currentStock = getGymStock(variant, gymId);
      if (currentStock < item.quantity)
        return res.status(400).json({ error: 'INSUFFICIENT_STOCK', message: `${product.name} ${variant.size} ${variant.color} 庫存不足（${gymId} 剩 ${currentStock} 件）` });
      const unitPrice = isPromoActive(variant.promoPrice) ? variant.promoPrice : variant.price;  // 有填促銷價即生效（含填0）
      const rawSubtotal = unitPrice * item.quantity;
      const discountResult = applyTeamDiscount(rawSubtotal, isTeam);
      const subtotal = discountResult.discounted;
      totalAmount += subtotal;
      totalDiscount += discountResult.discount;
      saleItems.push({
        productId: item.productId, productName: product.name, brand: product.brand,
        variantId: item.variantId, size: variant.size, color: variant.color,
        price: variant.price, promoPrice: variant.promoPrice ?? null, unitPrice,
        quantity: item.quantity, subtotal,
        teamDiscountApplied: discountResult.applied, teamDiscountAmount: discountResult.discount,
      });
      const updatedVariants = product.variants.map(v => {
        if (v.id !== item.variantId) return v;
        return setGymStock(v, gymId, getGymStock(v, gymId) - item.quantity);
      });
      await ref.update({ variants: updatedVariants, updatedAt: now });
    }

    const sale = {
      id: saleId, gymId,
      items: saleItems, totalAmount, totalDiscount,
      isTeamMemberSale: isTeam,
      memberId: memberId || null, memberName: memberName || '匿名',
      paymentMethod: paymentMethod || 'cash',
      staffId: req.staff.id, staffName: req.staff.name,
      soldAt: now, createdAt: now,
    };
    await db.collection('productSales').doc(saleId).set(sale);

    // 記錄交易（供 /revenue 統一報表使用，dailySettlements 仍直接讀 productSales）
    if (totalAmount > 0) {
      const { recordTransaction } = require('../utils/revenueLedger');
      await recordTransaction(db, {
        gymId,
        type: 'product',
        totalAmount,
        paymentMethod: paymentMethod || 'cash',
        memberId: memberId || null,
        memberName: memberName || '匿名',
        relatedId: saleId,
        notes: `商品銷售：${saleItems.map(i => i.productName).join('、')}`,
        staffId: req.staff.id,
        staffName: req.staff.name,
      });
    }

    res.status(201).json({
      sale,
      message: isTeam && totalDiscount > 0
        ? `銷售完成，總計 NT$${totalAmount}（已套用攀岩隊員折扣，折抵 NT$${totalDiscount}）`
        : `銷售完成，總計 NT$${totalAmount}`,
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 商品銷售開立發票（預先建立，待日後發票機串接；手動記帳版，比照課程/比賽/入場同一套）──
// 底層共用 invoiceService（sourceType:'product'，refId=saleId）；memberId 選填（POS 常見匿名交易）。
router.get('/sales/:saleId/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'product').where('refId', '==', req.params.saleId).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/sales/:saleId/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const saleDoc = await db.collection('productSales').doc(req.params.saleId).get();
    if (!saleDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到銷售紀錄' });
    const sale = saleDoc.data();
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'product', refId: req.params.saleId,
      memberId: sale.memberId || null, memberName: sale.memberName || '',
      itemName: itemName || (sale.items || []).map(i => i.productName).join('、') || '商品銷售',
      amount, taxId, note, gymId: sale.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { saleId: req.params.saleId },
      paymentMethod: sale.paymentMethod,
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.post('/invoices/:id/void', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const invoiceService = require('../services/invoiceService');
    await invoiceService.voidInvoice(db, req.params.id, req.staff.id, req.staff.name, req.body.voidReason);
    res.json({ success: true });
  } catch (err) {
    const map = { NOT_FOUND: 404, ALREADY_VOIDED: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── POST /products/sales/:saleId/return - 商品退貨（整筆）──────────
// 還原庫存 + 建立負額退貨紀錄（供結算/報表沖銷）+ 記負向交易 + 標記原銷售已退
router.post('/sales/:saleId/return', authenticate, checkPermission('products.sell'), auditLog('product.return'), async (req, res) => {
  try {
    const db = getDb();
    const saleRef = db.collection('productSales').doc(req.params.saleId);
    const saleDoc = await saleRef.get();
    if (!saleDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此銷售紀錄' });
    const sale = saleDoc.data();
    if (sale.isReturn) return res.status(400).json({ error: 'IS_RETURN', message: '此為退貨紀錄，不可再退' });
    if (sale.returned) return res.status(400).json({ error: 'ALREADY_RETURNED', message: '此筆銷售已退貨' });
    // 退貨限銷售後 7 天內，權威擋（前端按鈕同步隱藏，此為後端保險，不信任前端）
    const soldAtMs = sale.soldAt?.seconds ? sale.soldAt.seconds * 1000 : sale.soldAt?._seconds ? sale.soldAt._seconds * 1000 : sale.soldAt;
    if (soldAtMs && dayjs().diff(dayjs(soldAtMs), 'day') > 7) {
      return res.status(400).json({ error: 'RETURN_WINDOW_EXPIRED', message: '此筆銷售已超過退貨期限（7天），無法退貨' });
    }
    const now = new Date();
    const gymId = sale.gymId;

    // 還原庫存（各品項加回原銷售館別）
    for (const item of (sale.items || [])) {
      const ref = db.collection('products').doc(item.productId);
      const doc = await ref.get();
      if (!doc.exists) continue;
      const variants = doc.data().variants.map(v =>
        v.id === item.variantId ? setGymStock(v, gymId, getGymStock(v, gymId) + item.quantity) : v);
      await ref.update({ variants, updatedAt: now });
    }

    // 負額退貨紀錄（結算/報表以 totalAmount 加總，負額自動沖銷；付款別沿用原單）
    const refundId = uuidv4();
    await db.collection('productSales').doc(refundId).set({
      id: refundId, gymId, isReturn: true, originalSaleId: sale.id,
      items: (sale.items || []).map(i => ({ ...i, quantity: -i.quantity, subtotal: -(i.subtotal || 0) })),
      totalAmount: -(sale.totalAmount || 0), totalDiscount: -(sale.totalDiscount || 0),
      isTeamMemberSale: sale.isTeamMemberSale || false,
      memberId: sale.memberId || null, memberName: sale.memberName || '匿名',
      paymentMethod: sale.paymentMethod || 'cash',
      staffId: req.staff.id, staffName: req.staff.name,
      reason: req.body.reason || '', soldAt: now, createdAt: now,
    });

    // 記負向交易（供 /revenue）
    if ((sale.totalAmount || 0) > 0) {
      const { recordTransaction } = require('../utils/revenueLedger');
      await recordTransaction(db, {
        gymId, type: 'product_refund', totalAmount: -(sale.totalAmount || 0),
        paymentMethod: sale.paymentMethod || 'cash',
        memberId: sale.memberId || null, memberName: sale.memberName || '匿名',
        relatedId: refundId, notes: `商品退貨：${(sale.items || []).map(i => i.productName).join('、')}`,
        staffId: req.staff.id, staffName: req.staff.name,
      });
    }

    await saleRef.update({ returned: true, returnedAt: now, returnedBy: req.staff.id, returnRefId: refundId, returnReason: req.body.reason || '', updatedAt: now });

    // 退貨自動連動作廢發票（§4.1.3，先從商品銷售開始；2026-08-10 定案：此功能本身也要等該館
    // 「實際有列印發票」（invoicePrintingEnabled 開啟）才正式開始，關閉時維持此功能上線前的原本行為，
    // 即使碰巧有已開立的發票也不去動它）：查有無已開立發票（§9 手動記帳版＋P3 真列印版兩套各自查一次），
    // 有則自動作廢＋沖銷結帳加減項，不用店員另外去發票畫面按一次作廢。查無/已作廢皆冪等略過，不阻斷
    // 退貨主流程（本身已成功，作廢連動失敗只記 log）。
    let invoiceVoided = false;
    const { isInvoicePrintingEnabled, voidRealInvoiceIfIssued } = require('./invoices');
    if (await isInvoicePrintingEnabled(db, gymId)) {
      try {
        const invoiceService = require('../services/invoiceService');
        const legacyInv = await invoiceService.getActiveInvoice(db, 'product', req.params.saleId);
        if (legacyInv) { await invoiceService.voidInvoice(db, legacyInv.id, req.staff.id, req.staff.name, '商品退貨自動作廢'); invoiceVoided = true; }
      } catch (e) { console.error('[退貨連動作廢-手動記帳發票]', e.message); }
      try {
        const realInv = await voidRealInvoiceIfIssued(db, { sourceType: 'product', refId: req.params.saleId }, req.staff.id, req.staff.name, '商品退貨自動作廢');
        if (realInv) invoiceVoided = true;
      } catch (e) { console.error('[退貨連動作廢-真實發票]', e.message); }
    }

    res.json({
      message: `已退貨，退款 NT$${sale.totalAmount || 0}（庫存已還原${invoiceVoided ? '，發票已自動作廢' : ''}）`,
      refundId, invoiceVoided,
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /products/sales - 銷售紀錄查詢 ─────────────────────────────
// 2026-08-08 補：原本 authenticate 即可、無權限檢查；與「銷售」同視為 products.sell 權限
router.get('/sales', authenticate, checkPermission('products.sell'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.query.gymId || (req.staff?.role !== 'super_admin' ? req.staff?.gymId : null);
    // 區間查詢：帶 dateFrom/dateTo（台灣日期字串）優先；否則沿用近 N 天
    let ref = db.collection('productSales');
    const { dateFrom, dateTo } = req.query;
    if (dateFrom || dateTo) {
      if (dateFrom) ref = ref.where('soldAt', '>=', new Date(`${dateFrom}T00:00:00+08:00`));
      if (dateTo) ref = ref.where('soldAt', '<=', new Date(`${dateTo}T23:59:59+08:00`));
    } else {
      const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 366); // clamp 1..366，避免超大範圍查詢
      ref = ref.where('soldAt', '>=', dayjs().subtract(days, 'day').toDate());
    }
    if (gymId) ref = ref.where('gymId', '==', gymId);
    const snap = await ref.orderBy('soldAt', 'desc').limit(10000).get();
    const sales = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    // 每筆銷售帶上「目前有效的發票」資訊（invoice: {invoiceNo, merged, mergedCount}；沒有則不帶）——銷售紀錄頁
    // 直接顯示「開立發票」或「已開立 EFxxxx」，不用每列各打一次 /invoices/status。涵蓋三種來源：
    // ①真列印個別發票（invoices, sourceType:'product'）②真列印合併發票（product_merged，mergedSaleIds）
    // ③過渡期手動記帳版（invoiceRecords）。只查有金額、未退貨的銷售（退貨單/已退貨不會有有效發票）。
    try {
      const invoiceable = sales.filter(x => !x.isReturn && !x.returned && (Number(x.totalAmount) || 0) > 0);
      const ids = invoiceable.map(x => x.id);
      const invoiceBySale = {};
      const chunks = [];
      for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
      const readChunk = async (coll, chunk) => (await db.collection(coll).where('refId', 'in', chunk).get()).docs.map(d => d.data());
      const [realRows, legacyRows] = await Promise.all([
        Promise.all(chunks.map(c => readChunk('invoices', c))).then(a => a.flat()),
        Promise.all(chunks.map(c => readChunk('invoiceRecords', c))).then(a => a.flat()),
      ]);
      [...legacyRows, ...realRows].forEach(inv => {
        if (inv.sourceType === 'product' && inv.status === 'issued' && inv.refId) invoiceBySale[inv.refId] = { invoiceNo: inv.invoiceNo || '', merged: false };
      });
      // 合併發票 refId 為 null，改用 sourceType 查（筆數很少，不會隨銷售量成長）再依 mergedSaleIds 對應
      let mergedQ = db.collection('invoices').where('sourceType', '==', 'product_merged');
      if (gymId) mergedQ = mergedQ.where('gymId', '==', gymId);
      const mergedSnap = await mergedQ.get();
      const saleIdSet = new Set(ids);
      mergedSnap.docs.forEach(d => {
        const inv = d.data();
        if (inv.status !== 'issued' || !Array.isArray(inv.mergedSaleIds)) return;
        inv.mergedSaleIds.forEach(sid => {
          if (saleIdSet.has(sid)) invoiceBySale[sid] = { invoiceNo: inv.invoiceNo || '', merged: true, mergedCount: inv.mergedSaleIds.length };
        });
      });
      sales.forEach(x => { if (invoiceBySale[x.id]) x.invoice = invoiceBySale[x.id]; });
    } catch (e) { console.error('[銷售紀錄帶入發票資訊失敗]', e.message); }
    res.json({ sales });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /products/import - Excel 匯入 ───────────────────────────
router.post('/import', authenticate, checkPermission('products.manage'), upload.single('file'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.body.gymId || req.staff?.gymId || null;
    if (!req.file) return res.status(400).json({ error: 'NO_FILE', message: '請選擇 Excel 檔案' });
    // 2026-12-05：改用 exceljs 解析（xlsxReader.js；避開 SheetJS 解析漏洞）。只收 .xlsx／.csv，上限 5000 列
    const { readSheetRows, rowsToObjects } = require('../utils/xlsxReader');
    let rows;
    try { rows = rowsToObjects((await readSheetRows(req.file.buffer, { filename: req.file.originalname || '', maxRows: 5000 })).rows); }
    catch (e) { return res.status(400).json({ error: e.code || 'PARSE_ERROR', message: e.message || '無法讀取檔案' }); }
    const productMap = {};
    for (const row of rows) {
      const key = `${row['品牌']||''}_${row['名稱']||''}_${row['類別']||''}`;
      if (!productMap[key]) {
        productMap[key] = {
          id: uuidv4(),
          brand: row['品牌'] || '', name: row['名稱'] || '',
          category: row['類別'] || '一般', description: row['說明'] || '',
          lowStockAlert: parseInt(row['低庫存警示']) || 5,
          variants: [], isActive: true,
          createdBy: req.staff.id, createdAt: new Date(), updatedAt: new Date(),
        };
      }
      const stockQty = parseInt(row['庫存']) || 0;
      const gymStock = gymId ? { [gymId]: stockQty } : {};
      productMap[key].variants.push({
        id: uuidv4(),
        size: String(row['尺寸'] || ''), color: String(row['顏色'] || ''),
        price: parseInt(row['原價']) || 0,
        promoPrice: normalizePromoPrice(row['促銷價']),
        promoActive: false, stock: stockQty, gymStock,
      });
    }
    const products = Object.values(productMap);
    const batch = db.batch();
    products.forEach(p => batch.set(db.collection('products').doc(p.id), p));
    await batch.commit();
    res.json({ message: `已匯入 ${products.length} 個商品`, count: products.length });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /products/export ──────────────────────────────────────────
router.get('/export', authenticate, requireManager, async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const db = getDb();
    const gymId = req.query.gymId || req.staff?.gymId;
    const snap = await db.collection('products').where('isActive', '==', true).get();
    const rows = [];
    snap.docs.forEach(d => {
      const p = d.data();
      (p.variants || []).forEach(v => {
        rows.push({
          '品牌': p.brand || '', '名稱': p.name,
          '類別': p.category || '', '說明': p.description || '',
          '尺寸': v.size || '', '顏色': v.color || '',
          '原價': v.price || 0, '促銷價': isPromoActive(v.promoPrice) ? v.promoPrice : '',
          '促銷狀態': isPromoActive(v.promoPrice) ? '促銷中' : '未促銷',
          '庫存': getGymStock(v, gymId),
          '低庫存警示': p.lowStockAlert || 5,
        });
      });
    });
    const ws = require('../utils/xlsxSafe').sanitizeSheet(XLSX.utils.json_to_sheet(rows));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '庫存');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename=inventory.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 入庫紀錄查詢（2026-11-26；12/05 擴充為入出庫，type=restock／stockout／不帶＝全部）：stockLogs；GET /products/restock-logs、/restock-logs/download ──
// 單一欄位時間範圍查詢（createdAt）＋記憶體過濾 type/館別/商品關鍵字（本專案慣例，避免複合索引）
// 權限：products.restock（含值班）；值班與非超級管理員只看自己館，超級管理員可指定館別或看全部
async function queryRestockLogs(req) {
  const db = getDb();
  const today = dayjs().format('YYYY-MM-DD');
  let from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : dayjs().subtract(30, 'day').format('YYYY-MM-DD');
  let to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : today;
  if (to < from) { const e = new Error('結束日期不可早於開始日期'); e.status = 400; e.code = 'INVALID_RANGE'; throw e; }
  if (dayjs(to).diff(dayjs(from), 'day') > 366) { const e = new Error('查詢範圍最多 366 天'); e.status = 400; e.code = 'RANGE_TOO_LARGE'; throw e; }
  const isSuper = ['super_admin', 'admin'].includes(req.staff?.role) && req.staff?.type !== 'operator';
  const gymFilter = isSuper ? (req.query.gymId || '') : (req.staff?.gymId || '');
  const q = String(req.query.q || '').trim().toLowerCase();
  const snap = await db.collection('stockLogs')
    .where('createdAt', '>=', dayjs(from).startOf('day').toDate())
    .where('createdAt', '<', dayjs(to).add(1, 'day').startOf('day').toDate()).get();
  // 入出庫紀錄（2026-12-05）：type=restock 只看入庫、stockout 只看出庫、其餘（預設）兩者都列
  const typeQ = ['restock', 'stockout'].includes(req.query.type) ? req.query.type : 'all';
  let logs = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(l => typeQ === 'all' ? (l.type === 'restock' || l.type === 'stockout') : l.type === typeQ);
  if (gymFilter) logs = logs.filter(l => l.gymId === gymFilter);
  if (q) logs = logs.filter(l => String(l.productName || '').toLowerCase().includes(q));
  logs.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
  // 補規格名稱與經手人姓名
  const pids = [...new Set(logs.map(l => l.productId).filter(Boolean))];
  const sids = [...new Set(logs.map(l => l.staffId).filter(Boolean))];
  const getAll = async (col, ids) => { const m = {}; for (let i = 0; i < ids.length; i += 30) { const docs = await db.getAll(...ids.slice(i, i + 30).map(id => db.collection(col).doc(id))); docs.forEach(d => { if (d.exists) m[d.id] = d.data(); }); } return m; };
  const [prods, staffs] = await Promise.all([getAll('products', pids), getAll('staff', sids)]);
  const rows = logs.map(l => {
    const v = (prods[l.productId]?.variants || []).find(x => x.id === l.variantId);
    const variantName = v ? ([v.size, v.color].filter(Boolean).join(' / ') || '標準') : '';
    const t = l.createdAt?.toDate ? l.createdAt.toDate() : null;
    return {
      id: l.id, createdAt: t ? t.toISOString() : null, date: t ? dayjs(t).format('YYYY-MM-DD HH:mm') : '',
      productId: l.productId || '', productName: l.productName || '', variantName, gymId: l.gymId || '',
      type: l.type, quantity: l.quantity || 0, remainingStock: l.type === 'stockout' && l.remainingStock != null ? l.remainingStock : null,
      note: l.note || '', staffName: staffs[l.staffId]?.name || '',
    };
  });
  const sumOf = (t) => rows.filter(r => r.type === t).reduce((a, r) => a + (r.quantity || 0), 0);
  // total＝入庫合計（沿用舊欄位）；stockoutTotal＝出庫合計
  return { rows, from, to, gymId: gymFilter, type: typeQ, total: sumOf('restock'), restockTotal: sumOf('restock'), stockoutTotal: sumOf('stockout') };
}
router.get('/restock-logs', authenticate, checkPermission('products.restock'), async (req, res) => {
  try { res.json(await queryRestockLogs(req)); }
  catch (err) { res.status(err.status || 500).json({ error: err.code || 'SERVER_ERROR', message: err.message }); }
});
router.get('/restock-logs/download', authenticate, checkPermission('products.restock'), async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const r = await queryRestockLogs(req);
    const GYM = { 'gym-hsinchu': '新竹館', 'gym-shilin': '士林館' };
    const rows = r.rows.map(x => ({ '日期時間': x.date, '館別': GYM[x.gymId] || x.gymId || '倉庫', '類型': x.type === 'stockout' ? '出庫' : '入庫', '商品': x.productName, '規格': x.variantName, '數量': x.quantity, '出庫後剩餘': x.remainingStock ?? '', '備註': x.note, '經手人': x.staffName }));
    const ws = require('../utils/xlsxSafe').sanitizeSheet(XLSX.utils.json_to_sheet(rows));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '入出庫紀錄');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename=stock-inout-${r.from}_${r.to}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (err) { res.status(err.status || 500).json({ error: err.code || 'SERVER_ERROR', message: err.message }); }
});

// ── GET /products/stocktake/history - 歷史盤點紀錄（按館別，依時間分組每次盤點的逐項明細）──
// ⚠ 單一等值查詢（type=='stocktake'）+ 記憶體過濾/分組/排序，避免複合索引（本專案慣例）
router.get('/stocktake/history', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.query.gymId || req.staff?.gymId;
    const snap = await db.collection('stockLogs').where('type', '==', 'stocktake').get();
    const rows = snap.docs.map(d => d.data()).filter(r => r.gymId === gymId && r.createdAt);

    // 依「同一次盤點寫入的完全相同時戳」分組（POST /stocktake 對整批品項共用同一個 now）
    const groups = {};
    rows.forEach(r => {
      const key = String(r.createdAt.toMillis ? r.createdAt.toMillis() : r.createdAt);
      if (!groups[key]) groups[key] = { at: r.createdAt, staffId: r.staffId, items: [] };
      groups[key].items.push({
        variantId: r.variantId || null,
        productName: r.productName, size: r.size || null, color: r.color || null,
        previousStock: r.previousStock ?? null, quantity: r.quantity, diff: r.diff ?? null,
      });
    });
    let sessions = Object.values(groups).sort((a, b) => b.at.toMillis() - a.at.toMillis()).slice(0, 30);

    // 批次補員工姓名
    const staffIds = [...new Set(sessions.map(s => s.staffId).filter(Boolean))];
    const staffDocs = staffIds.length ? await db.getAll(...staffIds.map(id => db.collection('staff').doc(id))) : [];
    const staffNameMap = {};
    staffDocs.forEach(d => { if (d.exists) staffNameMap[d.id] = d.data().name || ''; });

    sessions = sessions.map(s => ({
      at: s.at.toDate().toISOString(),
      staffName: staffNameMap[s.staffId] || '（未知）',
      itemCount: s.items.length,
      discrepancyCount: s.items.filter(it => (it.diff ?? 0) !== 0).length,
      items: s.items,
    }));

    res.json({ sessions });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /products/stocktake/draft - 讀取盤點暫存（按館別，一館一份）───
// 只存「已核對」的品項（見 PUT）；前端重新打開盤點視窗時，用這份暫存覆蓋新建的品項清單，
// 恢復上次核對到哪裡、實際盤點數量填了多少，不用重新核對已經算過的品項。
router.get('/stocktake/draft', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.query.gymId || req.staff?.gymId;
    if (!gymId) return res.json({ draft: null });
    const doc = await db.collection('stocktakeDrafts').doc(gymId).get();
    if (!doc.exists) return res.json({ draft: null });
    const d = doc.data();
    res.json({
      draft: {
        items: d.items || [],
        staffName: d.staffName || '',
        updatedAt: d.updatedAt?.toDate ? d.updatedAt.toDate().toISOString() : null,
      },
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /products/stocktake/draft - 儲存盤點暫存（按館別，一館一份，整份覆蓋）──
// 只送「已核對」的品項（例：已盤點10項，只存這10項），未核對的不佔暫存空間、下次打開時
// 依目前商品清單重新產生、不影響已存的10項。
router.put('/stocktake/draft', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.body.gymId || req.staff?.gymId;
    if (!gymId) return res.status(400).json({ error: 'MISSING_GYM', message: '缺少館別' });
    const items = Array.isArray(req.body.items) ? req.body.items.map(i => ({
      productId: i.productId, variantId: i.variantId, actualStock: parseInt(i.actualStock) || 0,
    })) : [];
    await db.collection('stocktakeDrafts').doc(gymId).set({
      gymId, items, staffId: req.staff.id, staffName: req.staff.name || '', updatedAt: new Date(),
    });
    res.json({ message: `已暫存 ${items.length} 項`, count: items.length });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── DELETE /products/stocktake/draft - 清除盤點暫存（取消盤點／確認盤點完成後呼叫）──
router.delete('/stocktake/draft', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.query.gymId || req.staff?.gymId;
    if (gymId) await db.collection('stocktakeDrafts').doc(gymId).delete();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /products/stocktake - 庫存盤點（按館別）────────────────
router.post('/stocktake', authenticate, checkPermission('products.manage'), async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.body.gymId || req.staff?.gymId;
    const { items } = req.body;
    const discrepancies = [];
    const staleItems = [];
    const now = new Date();

    for (const item of items) {
      const ref = db.collection('products').doc(item.productId);
      const doc = await ref.get();
      if (!doc.exists) continue;
      const product = doc.data();
      const variant = product.variants.find(v => v.id === item.variantId);
      if (!variant) continue;
      const systemStock = getGymStock(variant, gymId);
      // 防呆（2026-09-09）：若前端核對當下記得的帳面庫存（item.systemStock）跟現在的即時庫存不同，
      // 代表核對後期間有其他異動（如被售出），此品項的實際盤點數量已經跟現況脫節——不能直接覆蓋
      // 寫入（會把那筆異動的扣庫存效果蓋掉），改列入 staleItems 請前端要求重新核對，此品項本次
      // 不寫入庫存、不記 stockLogs。未帶 item.systemStock（如舊版前端）則不做此檢查、維持原行為。
      if (item.systemStock != null && Number(item.systemStock) !== systemStock) {
        staleItems.push({
          productId: item.productId, productName: product.name,
          variantId: item.variantId, size: variant.size, color: variant.color,
          expectedStock: Number(item.systemStock), currentStock: systemStock, actualStock: item.actualStock,
        });
        continue;
      }
      const diff = item.actualStock - systemStock;
      if (diff !== 0) {
        discrepancies.push({
          productId: item.productId, productName: product.name,
          variantId: item.variantId, size: variant.size, color: variant.color,
          systemStock, actualStock: item.actualStock, diff,
        });
      }
      const updatedVariants = product.variants.map(v =>
        v.id === item.variantId ? setGymStock(v, gymId, item.actualStock) : v
      );
      await ref.update({ variants: updatedVariants, updatedAt: now });
      await db.collection('stockLogs').add({
        productId: item.productId, productName: product.name,
        variantId: item.variantId, gymId,
        size: variant.size || null, color: variant.color || null,
        type: 'stocktake', quantity: item.actualStock,
        previousStock: systemStock, diff,
        staffId: req.staff.id, createdAt: now,
      });
    }

    if (discrepancies.length > 0) {
      // 同館 gym_manager + super_admin；原本用 role in [...] 查全部 staff、沒有依 gymId 過濾
      // gym_manager → 士林的盤點差異也會通知到新竹的 gym_manager，2026-09-12 清查發現的
      // 跨館通知洩漏，改呼叫共用函式正確依館別範圍。
      const { notifyGymManagers } = require('../services/notificationService');
      await notifyGymManagers({
        gymId,
        type: 'stocktake_discrepancy', title: '庫存盤點差異',
        body: `發現 ${discrepancies.length} 項庫存差異，請確認`,
      });
    }

    // 正式送出盤點結果後，暫存檔已無用（本次已完整記入 stockLogs 正式歷史），順手清掉避免殘留誤導下次盤點。
    // 若有 staleItems（部分品項因庫存異動被擋下未處理），代表這次盤點尚未真正完成，保留暫存檔
    // 供之後回來針對這幾項重新核對（其餘已成功處理的品項重新打開盤點時會用最新帳面重新比對，
    // 不會受影響；已用掉的暫存項目留著僅供之後補核對參考）。
    if (staleItems.length === 0) {
      try { await db.collection('stocktakeDrafts').doc(gymId).delete(); } catch (e) { /* 不影響本次盤點結果 */ }
    }

    res.json({
      message: staleItems.length > 0
        ? `已完成 ${items.length - staleItems.length} 項；${staleItems.length} 項在您核對後庫存已被異動（可能是售出），請重新核對後再送出`
        : discrepancies.length > 0
        ? `盤點完成，發現 ${discrepancies.length} 項差異，已通知管理員`
        : '盤點完成，庫存無差異',
      discrepancies,
      staleItems,
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

module.exports = router;
