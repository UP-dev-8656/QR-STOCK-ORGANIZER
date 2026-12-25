/**
 * QR-Stock Organizer — Centralized In-Memory Data Store & Memoized Selectors
 *
 * - Single source of truth populated from ONE aggregated bootstrap API call (or IndexedDB cache).
 * - Builds O(1) lookup maps once per data revision.
 * - Memoizes derived views (dashboard summary, hall-wise snapshot, products, stock, locations,
 *   transactions, low stock, QR location lookup) so navigation, search, and filters make ZERO
 *   additional network requests and avoid redundant recomputation.
 * - Strictly deduplicates stock by (productUuid, locationUuid) keeping highest version then latest updatedAt.
 * - Uses Product Master Rate (purchaseRate > 0) as the authoritative valuation rate.
 * - Never sums unrelated measurement units together.
 */
(function (global) {
  "use strict";

  const QR_PREFIX = "QRSTK:LOC:";
  const QTY_EPSILON = 1e-9;

  function toNumber(val) {
    if (val === null || val === undefined || val === "") return 0;
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function toBool(val) {
    if (val === true || val === false) return val;
    const s = String(val || "").trim().toLowerCase();
    return s === "true" || s === "1" || s === "yes";
  }

  function cleanStr(val) {
    if (val === null || val === undefined) return "";
    return String(val).trim();
  }

  function extractLocationUuid(raw) {
    const cleaned = cleanStr(raw).replace(/[\r\n\t]+/g, "");
    if (!cleaned) return "";
    if (cleaned.toUpperCase().startsWith(QR_PREFIX)) {
      return cleaned.slice(QR_PREFIX.length).trim();
    }
    return cleaned;
  }

  function accumulateUnit(unitMap, rawUnit, qty) {
    const label = cleanStr(rawUnit);
    const key = label.toLowerCase();
    if (!unitMap[key]) unitMap[key] = { unit: label, quantity: 0 };
    unitMap[key].quantity += qty;
  }

  function toSortedUnitTotals(unitMap) {
    return Object.keys(unitMap)
      .sort()
      .map(function (k) { return unitMap[k]; })
      .filter(function (u) { return Math.abs(u.quantity) > QTY_EPSILON; });
  }

  function formatUnitTotals(unitTotals, qtyFormatter) {
    if (!unitTotals || !unitTotals.length) return "0";
    const fmt = qtyFormatter || function (v) {
      return toNumber(v).toLocaleString(undefined, { maximumFractionDigits: 3 });
    };
    return unitTotals.map(function (u) {
      return fmt(u.quantity) + (u.unit ? (" " + u.unit) : "");
    }).join(" • ");
  }

  function createStore() {
    let revision = 0;
    let state = {
      loaded: false,
      source: "none", // "network" | "cache" | "none"
      dataVersion: "0",
      lastUpdated: 0,
      syncedAt: 0,
      companyName: "QR-Stock",
      currency: "USD",
      settings: {},
      categories: [],
      subcategories: [],
      products: [],
      halls: [],
      locations: [],
      stock: [],
      transactions: [],
      rawMaterialWeightEntries: [],
      totalTransactionCount: 0,
      syncLog: [],
      duplicateSummary: {
        totalTransactions: 0,
        totalStockRows: 0,
        duplicateTransactionCount: 0,
        duplicateStockCount: 0
      }
    };

    let indexes = emptyIndexes();
    let memo = {};
    const listeners = [];

    function emptyIndexes() {
      return {
        catByUuid: {},
        subByUuid: {},
        prodByUuid: {},
        hallByUuid: {},
        locByUuid: {},
        locByQr: {},
        dedupStock: [],
        stockByLocation: {},
        stockByProduct: {},
        txByLocation: {},
        prodQtyMap: {},
        prodValMap: {},
        locQtyMap: {},
        locValMap: {},
        locProdCountMap: {},
        globalUnitTotals: [],
        globalTotalValue: 0
      };
    }

    function buildIndexes() {
      const idx = emptyIndexes();

      state.categories.forEach(function (c) {
        const u = cleanStr(c.uuid);
        if (u) idx.catByUuid[u] = c;
      });
      state.subcategories.forEach(function (s) {
        const u = cleanStr(s.uuid);
        if (u) idx.subByUuid[u] = s;
      });
      state.products.forEach(function (p) {
        const u = cleanStr(p.uuid);
        if (u) idx.prodByUuid[u] = p;
      });
      state.halls.forEach(function (h) {
        const u = cleanStr(h.uuid);
        if (u) idx.hallByUuid[u] = h;
      });
      state.locations.forEach(function (l) {
        const u = cleanStr(l.uuid);
        if (!u) return;
        idx.locByUuid[u] = l;
        idx.locByQr[u.toLowerCase()] = l;
        const qr = cleanStr(l.qrCodeValue).toLowerCase();
        if (qr) {
          idx.locByQr[qr] = l;
          if (qr.startsWith(QR_PREFIX.toLowerCase())) {
            idx.locByQr[qr.slice(QR_PREFIX.length).trim()] = l;
          }
        }
        // Fallback hall entry if older Apps Script payload omits halls array
        const hUuid = cleanStr(l.hallUuid);
        if (hUuid && !idx.hallByUuid[hUuid]) {
          idx.hallByUuid[hUuid] = {
            uuid: hUuid,
            name: cleanStr(l.hallName) || hUuid,
            code: cleanStr(l.hallCode),
            description: "",
            isArchived: false
          };
        }
      });

      // Defensive stock deduplication by (productUuid, locationUuid): highest version, then latest updatedAt
      const stockMap = {};
      state.stock.forEach(function (raw) {
        const pUuid = cleanStr(raw.productUuid);
        const lUuid = cleanStr(raw.locationUuid);
        if (!pUuid || !lUuid) return;
        const key = pUuid + "::" + lUuid;
        const version = toNumber(raw.version);
        const updatedAt = toNumber(raw.updatedAt);
        const prev = stockMap[key];
        if (!prev || version > prev.version || (version === prev.version && updatedAt >= prev.updatedAt)) {
          const prod = idx.prodByUuid[pUuid];
          const masterRate = prod ? toNumber(prod.purchaseRate) : toNumber(raw.purchaseRate);
          const avgCost = prod ? toNumber(prod.averageCost) : 0;
          const fallbackCost = toNumber(raw.unitCost);
          const effectiveRate = masterRate > 0 ? masterRate : (avgCost > 0 ? avgCost : fallbackCost);
          const qty = toNumber(raw.quantity);
          const rawVal = toNumber(raw.stockValue);
          const stockValue = (masterRate > 0 || avgCost > 0)
            ? (qty * effectiveRate)
            : ((rawVal === 0 && qty !== 0 && effectiveRate !== 0) ? (qty * effectiveRate) : rawVal);

          stockMap[key] = {
            compositeKey: cleanStr(raw.compositeKey) || (pUuid + ":" + lUuid),
            productUuid: pUuid,
            locationUuid: lUuid,
            quantity: qty,
            purchaseRate: masterRate,
            unitCost: effectiveRate,
            stockValue: stockValue,
            updatedAt: updatedAt,
            version: version
          };
        }
      });

      const globalUnits = {};
      let globalValue = 0;

      Object.keys(stockMap).forEach(function (k) {
        const s = stockMap[k];
        idx.dedupStock.push(s);
        if (Math.abs(s.quantity) <= QTY_EPSILON) return;

        if (!idx.stockByLocation[s.locationUuid]) idx.stockByLocation[s.locationUuid] = [];
        idx.stockByLocation[s.locationUuid].push(s);

        if (!idx.stockByProduct[s.productUuid]) idx.stockByProduct[s.productUuid] = [];
        idx.stockByProduct[s.productUuid].push(s);

        idx.prodQtyMap[s.productUuid] = (idx.prodQtyMap[s.productUuid] || 0) + s.quantity;
        idx.prodValMap[s.productUuid] = (idx.prodValMap[s.productUuid] || 0) + s.stockValue;
        idx.locQtyMap[s.locationUuid] = (idx.locQtyMap[s.locationUuid] || 0) + s.quantity;
        idx.locValMap[s.locationUuid] = (idx.locValMap[s.locationUuid] || 0) + s.stockValue;
        idx.locProdCountMap[s.locationUuid] = (idx.locProdCountMap[s.locationUuid] || 0) + 1;

        const prod = idx.prodByUuid[s.productUuid];
        if (prod) {
          accumulateUnit(globalUnits, prod.unit, s.quantity);
          globalValue += s.stockValue;
        } else {
          globalValue += s.stockValue;
        }
      });

      idx.globalUnitTotals = toSortedUnitTotals(globalUnits);
      idx.globalTotalValue = globalValue;

      // Index transactions per location for instant QR & Location History lookups
      state.transactions.forEach(function (t) {
        const src = cleanStr(t.sourceLocationUuid);
        const dst = cleanStr(t.destLocationUuid);
        if (src) {
          if (!idx.txByLocation[src]) idx.txByLocation[src] = [];
          idx.txByLocation[src].push(t);
        }
        if (dst && dst !== src) {
          if (!idx.txByLocation[dst]) idx.txByLocation[dst] = [];
          idx.txByLocation[dst].push(t);
        }
      });

      indexes = idx;
      memo = {};
    }

    function memoized(key, computeFn) {
      const entry = memo[key];
      if (entry && entry.rev === revision) return entry.val;
      const val = computeFn();
      memo[key] = { rev: revision, val: val };
      return val;
    }

    function formatLocationLabel(locUuid) {
      const loc = indexes.locByUuid[cleanStr(locUuid)];
      if (!loc) return "";
      const hall = indexes.hallByUuid[cleanStr(loc.hallUuid)];
      const hallName = hall ? cleanStr(hall.name) : cleanStr(loc.hallName);
      return (hallName ? (hallName + " • ") : "") + cleanStr(loc.rowName);
    }

    function normalizeIncomingPayload(rawPayload, meta) {
      const p = rawPayload || {};
      const m = meta || {};
      const settingsObj = (p.settings && typeof p.settings === "object")
        ? p.settings
        : {
          companyName: cleanStr(p.companyName),
          currency: cleanStr(p.currency) || "USD"
        };

      const txSource = Array.isArray(p.transactions)
        ? p.transactions
        : (Array.isArray(p.recentTransactions) ? p.recentTransactions : []);

      const syncLogSource = Array.isArray(p.syncLog)
        ? p.syncLog
        : (p.syncStatus && p.syncStatus.lastSync ? [p.syncStatus.lastSync] : []);

      const dupSummary = (p.duplicateSummary && typeof p.duplicateSummary === "object")
        ? {
          totalTransactions: toNumber(p.duplicateSummary.totalTransactions),
          totalStockRows: toNumber(p.duplicateSummary.totalStockRows),
          duplicateTransactionCount: toNumber(p.duplicateSummary.duplicateTransactionCount),
          duplicateStockCount: toNumber(p.duplicateSummary.duplicateStockCount)
        }
        : {
          totalTransactions: txSource.length,
          totalStockRows: Array.isArray(p.stock) ? p.stock.length : 0,
          duplicateTransactionCount: toNumber(p.syncStatus && p.syncStatus.duplicateTransactionCount),
          duplicateStockCount: toNumber(p.syncStatus && p.syncStatus.duplicateStockCount)
        };

      return {
        loaded: true,
        source: m.source || "network",
        dataVersion: String(m.dataVersion || p.dataVersion || "1"),
        lastUpdated: toNumber(m.lastUpdated || p.lastUpdated || p.serverTimestamp) || Date.now(),
        syncedAt: toNumber(m.syncedAt) || Date.now(),
        companyName: cleanStr(settingsObj.companyName || p.companyName) || "QR-Stock",
        currency: cleanStr(settingsObj.currency || p.currency) || "USD",
        settings: settingsObj,
        categories: Array.isArray(p.categories) ? p.categories : [],
        subcategories: Array.isArray(p.subcategories) ? p.subcategories : [],
        products: Array.isArray(p.products) ? p.products : [],
        halls: Array.isArray(p.halls) ? p.halls : [],
        locations: Array.isArray(p.locations) ? p.locations : [],
        stock: Array.isArray(p.stock) ? p.stock : [],
        transactions: txSource.slice().sort(function (a, b) {
          return toNumber(b.createdAt) - toNumber(a.createdAt);
        }),
        rawMaterialWeightEntries: Array.isArray(p.rawMaterialWeightEntries) ? p.rawMaterialWeightEntries : [],
        totalTransactionCount: toNumber(p.totalTransactionCount || (p.totals && p.totals.totalTransactions)) || txSource.length,
        syncLog: syncLogSource,
        duplicateSummary: dupSummary
      };
    }

    function setSnapshot(rawPayload, meta) {
      state = normalizeIncomingPayload(rawPayload, meta);
      revision++;
      buildIndexes();
      listeners.forEach(function (fn) {
        try { fn(state, revision); } catch (_) {}
      });
      return state;
    }

    function getEnrichedProducts() {
      return memoized("products", function () {
        return state.products.map(function (p) {
          const uuid = cleanStr(p.uuid);
          const cat = indexes.catByUuid[cleanStr(p.categoryUuid)];
          const sub = indexes.subByUuid[cleanStr(p.subcategoryUuid)];
          const totalStock = (indexes.prodQtyMap[uuid] !== undefined)
            ? indexes.prodQtyMap[uuid]
            : toNumber(p.totalStock);
          const masterRate = toNumber(p.purchaseRate);
          const avgCost = toNumber(p.averageCost);
          const effectiveRate = masterRate > 0 ? masterRate : avgCost;
          const computedVal = indexes.prodValMap[uuid];
          const stockValue = (computedVal !== undefined)
            ? ((masterRate > 0 && totalStock !== 0) ? (totalStock * masterRate) : computedVal)
            : toNumber(p.stockValue);
          const minAlert = toNumber(p.minStockAlert);
          return {
            uuid: uuid,
            name: cleanStr(p.name) || uuid,
            code: cleanStr(p.code),
            inventoryType: cleanStr(p.inventoryType),
            categoryUuid: cleanStr(p.categoryUuid),
            categoryName: cat ? cleanStr(cat.name) : cleanStr(p.categoryName),
            subcategoryName: sub ? cleanStr(sub.name) : cleanStr(p.subcategoryName),
            unit: cleanStr(p.unit),
            minStockAlert: minAlert,
            purchaseRate: masterRate,
            latestPurchaseRate: toNumber(p.latestPurchaseRate),
            averageCost: effectiveRate,
            totalStock: totalStock,
            stockValue: stockValue,
            isLowStock: minAlert > 0 && totalStock <= minAlert
          };
        }).sort(function (a, b) { return a.name.localeCompare(b.name); });
      });
    }

    function getLowStockProducts() {
      return memoized("lowStock", function () {
        return getEnrichedProducts().filter(function (p) { return p.isLowStock; });
      });
    }

    function getEnrichedStock() {
      return memoized("stock", function () {
        return indexes.dedupStock
          .filter(function (s) { return Math.abs(s.quantity) > QTY_EPSILON; })
          .map(function (s) {
            const prod = indexes.prodByUuid[s.productUuid];
            const loc = indexes.locByUuid[s.locationUuid];
            const hall = loc ? indexes.hallByUuid[cleanStr(loc.hallUuid)] : null;
            return {
              compositeKey: s.compositeKey,
              productUuid: s.productUuid,
              productName: prod ? cleanStr(prod.name) : s.productUuid,
              productCode: prod ? cleanStr(prod.code) : "",
              hallUuid: hall ? cleanStr(hall.uuid) : (loc ? cleanStr(loc.hallUuid) : ""),
              hallName: hall ? cleanStr(hall.name) : (loc ? cleanStr(loc.hallName) : "—"),
              locationUuid: s.locationUuid,
              rowName: loc ? cleanStr(loc.rowName) : s.locationUuid,
              quantity: s.quantity,
              unit: prod ? cleanStr(prod.unit) : "",
              purchaseRate: s.purchaseRate,
              unitCost: s.unitCost,
              stockValue: s.stockValue,
              updatedAt: s.updatedAt,
              version: s.version
            };
          }).sort(function (a, b) {
            const hCmp = a.hallName.localeCompare(b.hallName);
            if (hCmp !== 0) return hCmp;
            const rCmp = a.rowName.localeCompare(b.rowName);
            if (rCmp !== 0) return rCmp;
            return a.productName.localeCompare(b.productName);
          });
      });
    }

    function getEnrichedLocations() {
      return memoized("locations", function () {
        return state.locations.map(function (l) {
          const uuid = cleanStr(l.uuid);
          const hall = indexes.hallByUuid[cleanStr(l.hallUuid)];
          const items = indexes.stockByLocation[uuid] || [];
          const rowUnits = {};
          items.forEach(function (s) {
            const p = indexes.prodByUuid[s.productUuid];
            accumulateUnit(rowUnits, p ? p.unit : "", s.quantity);
          });
          return {
            uuid: uuid,
            hallUuid: cleanStr(l.hallUuid),
            hallName: hall ? cleanStr(hall.name) : cleanStr(l.hallName),
            hallCode: hall ? cleanStr(hall.code) : cleanStr(l.hallCode),
            rowName: cleanStr(l.rowName) || uuid,
            code: cleanStr(l.code),
            qrCodeValue: cleanStr(l.qrCodeValue),
            isArchived: toBool(l.isArchived),
            productCount: indexes.locProdCountMap[uuid] || 0,
            unitTotals: toSortedUnitTotals(rowUnits),
            totalStock: indexes.locQtyMap[uuid] || 0,
            totalStockValue: indexes.locValMap[uuid] || 0
          };
        }).sort(function (a, b) {
          const hCmp = a.hallName.localeCompare(b.hallName);
          return hCmp !== 0 ? hCmp : a.rowName.localeCompare(b.rowName);
        });
      });
    }

    function enrichTx(t) {
      const prod = indexes.prodByUuid[cleanStr(t.productUuid)];
      return {
        uuid: cleanStr(t.uuid),
        type: cleanStr(t.type),
        productUuid: cleanStr(t.productUuid),
        productName: prod ? cleanStr(prod.name) : cleanStr(t.productName),
        productCode: prod ? cleanStr(prod.code) : cleanStr(t.productCode),
        unit: prod ? cleanStr(prod.unit) : cleanStr(t.unit),
        sourceLocationUuid: cleanStr(t.sourceLocationUuid),
        sourceLocationLabel: cleanStr(t.sourceLocationLabel) || formatLocationLabel(t.sourceLocationUuid),
        destLocationUuid: cleanStr(t.destLocationUuid),
        destLocationLabel: cleanStr(t.destLocationLabel) || formatLocationLabel(t.destLocationUuid),
        quantity: toNumber(t.quantity),
        unitCost: toNumber(t.unitCost),
        totalCost: toNumber(t.totalCost),
        reason: cleanStr(t.reason),
        referenceNumber: cleanStr(t.referenceNumber),
        productionReference: cleanStr(t.productionReference),
        notes: cleanStr(t.notes),
        isEdited: toBool(t.isEdited),
        isReversed: toBool(t.isReversed),
        syncStatus: cleanStr(t.syncStatus) || "SYNCED",
        createdAt: toNumber(t.createdAt),
        version: toNumber(t.version)
      };
    }

    function getEnrichedTransactions() {
      return memoized("transactions", function () {
        return state.transactions.map(enrichTx);
      });
    }

    function getHallInventorySnapshot() {
      return memoized("hallSnapshot", function () {
        const catSet = {};
        const enrichedProds = getEnrichedProducts();
        const prodByUuid = {};
        enrichedProds.forEach(function (p) {
          prodByUuid[p.uuid] = p;
          const cLabel = cleanStr(p.categoryName || p.inventoryType);
          if (cLabel) catSet[cLabel] = true;
        });

        const activeHalls = Object.keys(indexes.hallByUuid)
          .map(function (id) { return indexes.hallByUuid[id]; })
          .filter(function (h) { return !toBool(h.isArchived); });

        const locsByHall = {};
        state.locations.forEach(function (l) {
          if (toBool(l.isArchived)) return;
          const hUuid = cleanStr(l.hallUuid);
          if (!locsByHall[hUuid]) locsByHall[hUuid] = [];
          locsByHall[hUuid].push(l);
        });

        const globalUnits = {};
        const globalProdSet = {};

        const hallSummaries = activeHalls.map(function (h) {
          const hUuid = cleanStr(h.uuid);
          const hallLocs = (locsByHall[hUuid] || []).slice().sort(function (a, b) {
            return cleanStr(a.rowName).localeCompare(cleanStr(b.rowName));
          });

          const rowSummaries = hallLocs.map(function (loc) {
            const locUuid = cleanStr(loc.uuid);
            const items = indexes.stockByLocation[locUuid] || [];
            const rowUnits = {};
            const rowProdSet = {};
            let rowVal = 0;
            items.forEach(function (s) {
              const p = prodByUuid[s.productUuid];
              if (!p) return;
              const masterRate = p.purchaseRate > 0 ? p.purchaseRate : (p.averageCost > 0 ? p.averageCost : s.unitCost);
              rowVal += s.quantity * masterRate;
              rowProdSet[p.uuid] = true;
              accumulateUnit(rowUnits, p.unit, s.quantity);
            });
            const pCount = Object.keys(rowProdSet).length;
            return {
              locationUuid: locUuid,
              hallUuid: hUuid,
              hallName: cleanStr(h.name) || hUuid,
              rowName: cleanStr(loc.rowName) || locUuid,
              code: cleanStr(loc.code),
              qrCodeValue: cleanStr(loc.qrCodeValue),
              distinctProducts: pCount,
              unitTotals: toSortedUnitTotals(rowUnits),
              totalStockValue: rowVal,
              isOccupied: pCount > 0
            };
          });

          // Consolidate same productUuid across all rows of THIS hall into ONE entry
          const prodGroups = {};
          hallLocs.forEach(function (loc) {
            const locUuid = cleanStr(loc.uuid);
            (indexes.stockByLocation[locUuid] || []).forEach(function (s) {
              if (!prodByUuid[s.productUuid]) return;
              if (!prodGroups[s.productUuid]) prodGroups[s.productUuid] = [];
              prodGroups[s.productUuid].push({ stock: s, loc: loc });
            });
          });

          const hallUnits = {};
          const productSummaries = Object.keys(prodGroups).map(function (pUuid) {
            const prod = prodByUuid[pUuid];
            const unit = prod.unit;
            const baseRate = prod.purchaseRate > 0 ? prod.purchaseRate : prod.averageCost;
            const dist = prodGroups[pUuid].map(function (entry) {
              const effRate = baseRate > 0 ? baseRate : entry.stock.unitCost;
              return {
                locationUuid: cleanStr(entry.loc.uuid),
                rowName: cleanStr(entry.loc.rowName) || cleanStr(entry.loc.uuid),
                locationCode: cleanStr(entry.loc.code),
                quantity: entry.stock.quantity,
                unit: unit,
                masterRate: effRate,
                stockValue: entry.stock.quantity * effRate
              };
            }).sort(function (a, b) { return a.rowName.localeCompare(b.rowName); });

            const totalQty = dist.reduce(function (acc, d) { return acc + d.quantity; }, 0);
            const effRate = baseRate > 0 ? baseRate : (dist.length ? dist[0].masterRate : 0);
            const totalVal = totalQty * effRate;
            globalProdSet[pUuid] = true;
            accumulateUnit(hallUnits, unit, totalQty);
            accumulateUnit(globalUnits, unit, totalQty);

            return {
              productUuid: pUuid,
              productName: prod.name,
              productCode: prod.code,
              categoryName: cleanStr(prod.categoryName || prod.inventoryType),
              unit: unit,
              totalQuantity: totalQty,
              masterRate: effRate,
              totalStockValue: totalVal,
              rowCount: dist.length,
              rowDistribution: dist
            };
          }).sort(function (a, b) { return a.productName.localeCompare(b.productName); });

          const occupiedRows = rowSummaries.filter(function (r) { return r.isOccupied; }).length;
          return {
            hallUuid: hUuid,
            hallName: cleanStr(h.name) || hUuid,
            hallCode: cleanStr(h.code),
            description: cleanStr(h.description),
            distinctProductCount: productSummaries.length,
            totalRows: rowSummaries.length,
            occupiedRowCount: occupiedRows,
            emptyRowCount: rowSummaries.length - occupiedRows,
            unitTotals: toSortedUnitTotals(hallUnits),
            totalStockValue: productSummaries.reduce(function (acc, p) { return acc + p.totalStockValue; }, 0),
            products: productSummaries,
            rows: rowSummaries
          };
        }).sort(function (a, b) { return a.hallName.localeCompare(b.hallName); });

        return {
          halls: hallSummaries,
          totalActiveHalls: hallSummaries.length,
          totalOccupiedRows: hallSummaries.reduce(function (a, h) { return a + h.occupiedRowCount; }, 0),
          totalEmptyRows: hallSummaries.reduce(function (a, h) { return a + h.emptyRowCount; }, 0),
          totalDistinctProducts: Object.keys(globalProdSet).length,
          globalUnitTotals: toSortedUnitTotals(globalUnits),
          globalTotalValue: hallSummaries.reduce(function (a, h) { return a + h.totalStockValue; }, 0),
          categories: Object.keys(catSet).sort()
        };
      });
    }

    function getDashboardSummary() {
      return memoized("dashboardSummary", function () {
        const prods = getEnrichedProducts();
        const lowStock = getLowStockProducts();
        const txs = getEnrichedTransactions();
        const lastSync = state.syncLog.length ? state.syncLog[0] : null;
        return {
          companyName: state.companyName,
          currency: state.currency,
          totalProducts: prods.length,
          totalLocations: state.locations.filter(function (l) { return !toBool(l.isArchived); }).length,
          totalTransactions: state.totalTransactionCount,
          globalUnitTotals: indexes.globalUnitTotals,
          totalStockValue: indexes.globalTotalValue,
          lowStockCount: lowStock.length,
          lowStockProducts: lowStock,
          recentTransactions: txs.slice(0, 8),
          lastSync: lastSync,
          duplicateSummary: state.duplicateSummary
        };
      });
    }

    /**
     * Pure in-memory QR & Location lookup — ZERO network requests.
     */
    function getLocationBundle(rawQrOrUuid) {
      const target = extractLocationUuid(rawQrOrUuid);
      if (!target) return null;
      const lower = target.toLowerCase();
      const loc = indexes.locByUuid[target] || indexes.locByQr[lower] || null;
      if (!loc) return null;

      const locUuid = cleanStr(loc.uuid);
      const hall = indexes.hallByUuid[cleanStr(loc.hallUuid)];
      const stockEntries = indexes.stockByLocation[locUuid] || [];
      const rowUnits = {};
      const items = stockEntries.map(function (s) {
        const prod = indexes.prodByUuid[s.productUuid];
        if (!prod) return null;
        const cat = indexes.catByUuid[cleanStr(prod.categoryUuid)];
        const masterRate = toNumber(prod.purchaseRate);
        const avgCost = toNumber(prod.averageCost);
        const effRate = masterRate > 0 ? masterRate : (avgCost > 0 ? avgCost : s.unitCost);
        const lineValue = s.quantity * effRate;
        accumulateUnit(rowUnits, prod.unit, s.quantity);
        return {
          productUuid: s.productUuid,
          productName: cleanStr(prod.name) || s.productUuid,
          productCode: cleanStr(prod.code),
          categoryName: cat ? cleanStr(cat.name) : cleanStr(prod.inventoryType),
          quantity: s.quantity,
          unit: cleanStr(prod.unit),
          purchaseRate: masterRate,
          unitCost: effRate,
          stockValue: lineValue
        };
      }).filter(Boolean).sort(function (a, b) {
        return a.productName.localeCompare(b.productName);
      });

      const history = (indexes.txByLocation[locUuid] || []).map(enrichTx);
      return {
        location: {
          uuid: locUuid,
          hallUuid: cleanStr(loc.hallUuid),
          hallName: hall ? cleanStr(hall.name) : cleanStr(loc.hallName),
          rowName: cleanStr(loc.rowName) || locUuid,
          code: cleanStr(loc.code),
          qrCodeValue: cleanStr(loc.qrCodeValue),
          isArchived: toBool(loc.isArchived)
        },
        items: items,
        history: history,
        historyCount: history.length,
        unitTotals: toSortedUnitTotals(rowUnits),
        totalStockValue: items.reduce(function (acc, it) { return acc + it.stockValue; }, 0),
        currency: state.currency
      };
    }

    function subscribe(listener) {
      if (typeof listener !== "function") return function () {};
      listeners.push(listener);
      return function unsubscribe() {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    }

    // Exact integer micro-KG decimal math (1 KG = 1,000,000 micro-KG) — zero floating-point drift
    function parseDecimalToMicros(raw) {
      const cleaned = cleanStr(raw).replace(/,/g, "");
      if (!cleaned) return 0n;
      const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(cleaned);
      if (!match) return 0n;
      const sign = match[1] === "-" ? -1n : 1n;
      const whole = BigInt(match[2]);
      const fracRaw = match[3] || "";
      const fracPadded = (fracRaw + "000000").slice(0, 6);
      let micros = whole * 1000000n + BigInt(fracPadded);
      // Half-up rounding if > 6 decimal digits exist
      if (fracRaw.length > 6 && Number(fracRaw[6]) >= 5) {
        micros += 1n;
      }
      return sign * micros;
    }

    function entryToMicroKg(entry) {
      const kgStr = cleanStr(entry.weightKg);
      if (kgStr) return parseDecimalToMicros(kgStr);
      const unit = cleanStr(entry.inputUnit).toLowerCase();
      const inputMicros = parseDecimalToMicros(entry.individualWeight);
      if (unit === "g" || unit === "gm" || unit === "gms" || unit === "gram" || unit === "grams") {
        // Divide by 1000 with half-up rounding
        const abs = inputMicros < 0n ? -inputMicros : inputMicros;
        const rounded = (abs + 500n) / 1000n;
        return inputMicros < 0n ? -rounded : rounded;
      }
      if (unit === "kg" || unit === "kgs" || unit === "kilo" || unit === "kilogram" || unit === "kilograms") {
        return inputMicros;
      }
      return 0n;
    }

    function formatMicroKg(micros) {
      const neg = micros < 0n;
      const abs = neg ? -micros : micros;
      const whole = abs / 1000000n;
      const rem = abs % 1000000n;
      // Display at least 3 decimal digits (grams resolution), trim extra zeros beyond 3
      const fracStr = String(rem).padStart(6, "0");
      let trimmed = fracStr.replace(/0+$/, "");
      if (trimmed.length < 3) trimmed = fracStr.slice(0, 3);
      const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      return (neg ? "-" : "") + wholeFormatted + "." + trimmed;
    }

    function dayKeyOfMs(ms) {
      const d = new Date(toNumber(ms));
      if (isNaN(d.getTime())) return "Unknown";
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return y + "-" + m + "-" + day;
    }

    function buildDailyWeightList(entries) {
      const map = {};
      entries.forEach(function (e) {
        const day = dayKeyOfMs(e.entryDate);
        if (!map[day]) {
          map[day] = { dayKey: day, inMicro: 0n, outMicro: 0n, inCount: 0, outCount: 0 };
        }
        if (e.entryType === "OUT") {
          map[day].outMicro += e.microKg;
          map[day].outCount += 1;
        } else {
          map[day].inMicro += e.microKg;
          map[day].inCount += 1;
        }
      });
      return Object.keys(map).sort().reverse().map(function (k) {
        const b = map[k];
        const net = b.inMicro - b.outMicro;
        return {
          dayKey: b.dayKey,
          totalInKg: formatMicroKg(b.inMicro),
          totalOutKg: formatMicroKg(b.outMicro),
          netKg: (net > 0n ? "+" : "") + formatMicroKg(net),
          netNegative: net < 0n,
          inCount: b.inCount,
          outCount: b.outCount
        };
      });
    }

    function getWeightLedgerSnapshot() {
      return memoized("weightLedgerSnapshot", function () {
        const byUuid = {};
        (state.rawMaterialWeightEntries || []).forEach(function (raw) {
          if (toBool(raw.isDeleted)) return;
          const id = cleanStr(raw.entryUuid);
          const mUuid = cleanStr(raw.materialUuid);
          if (!id || !mUuid) return;
          const entry = {
            entryUuid: id,
            materialUuid: mUuid,
            materialCode: cleanStr(raw.materialCode),
            entryType: cleanStr(raw.entryType).toUpperCase() === "OUT" ? "OUT" : "IN",
            individualWeight: cleanStr(raw.individualWeight),
            inputUnit: cleanStr(raw.inputUnit).toLowerCase(),
            weightKg: cleanStr(raw.weightKg),
            microKg: entryToMicroKg(raw),
            reference: cleanStr(raw.reference),
            productionReference: cleanStr(raw.productionReference),
            entryDate: toNumber(raw.entryDate),
            notes: cleanStr(raw.notes),
            updatedAt: toNumber(raw.updatedAt),
            version: toNumber(raw.version)
          };
          const prev = byUuid[id];
          if (!prev || entry.version > prev.version || (entry.version === prev.version && entry.updatedAt >= prev.updatedAt)) {
            byUuid[id] = entry;
          }
        });

        const activeEntries = Object.keys(byUuid).map(function (k) { return byUuid[k]; });
        const entriesByMaterial = {};
        activeEntries.forEach(function (e) {
          if (!entriesByMaterial[e.materialUuid]) entriesByMaterial[e.materialUuid] = [];
          entriesByMaterial[e.materialUuid].push(e);
        });

        const materialIds = {};
        state.products.forEach(function (p) {
          const id = cleanStr(p.uuid);
          if (!id) return;
          const invType = cleanStr(p.inventoryType).toUpperCase();
          if (invType === "RAW_MATERIAL" || entriesByMaterial[id]) {
            materialIds[id] = true;
          }
        });
        Object.keys(entriesByMaterial).forEach(function (id) { materialIds[id] = true; });

        let globalIn = 0n;
        let globalOut = 0n;
        let globalInCount = 0;
        let globalOutCount = 0;

        const materials = Object.keys(materialIds).map(function (mUuid) {
          const prod = indexes.prodByUuid[mUuid];
          const cat = prod ? indexes.catByUuid[cleanStr(prod.categoryUuid)] : null;
          const list = (entriesByMaterial[mUuid] || []).slice().sort(function (a, b) {
            return a.entryDate - b.entryDate;
          });
          let inMicro = 0n;
          let outMicro = 0n;
          let inCount = 0;
          let outCount = 0;
          list.forEach(function (e) {
            if (e.entryType === "OUT") {
              outMicro += e.microKg;
              outCount += 1;
            } else {
              inMicro += e.microKg;
              inCount += 1;
            }
          });
          globalIn += inMicro;
          globalOut += outMicro;
          globalInCount += inCount;
          globalOutCount += outCount;
          const remMicro = inMicro - outMicro;
          return {
            materialUuid: mUuid,
            materialName: prod ? cleanStr(prod.name) : (list[0] ? list[0].materialCode : mUuid),
            materialCode: prod ? cleanStr(prod.code) : (list[0] ? list[0].materialCode : ""),
            categoryName: cat ? cleanStr(cat.name) : "Uncategorized",
            inMicro: inMicro,
            outMicro: outMicro,
            remMicro: remMicro,
            totalInKg: formatMicroKg(inMicro),
            totalOutKg: formatMicroKg(outMicro),
            remainingKg: formatMicroKg(remMicro),
            inCount: inCount,
            outCount: outCount,
            entries: list.map(function (e) {
              return Object.assign({}, e, { formattedKg: formatMicroKg(e.microKg) });
            }),
            dailySummaries: buildDailyWeightList(list)
          };
        }).sort(function (a, b) { return a.materialName.localeCompare(b.materialName); });

        return {
          totalInKg: formatMicroKg(globalIn),
          totalOutKg: formatMicroKg(globalOut),
          remainingKg: formatMicroKg(globalIn - globalOut),
          totalInCount: globalInCount,
          totalOutCount: globalOutCount,
          materialCount: materials.length,
          materials: materials,
          dailySummaries: buildDailyWeightList(activeEntries)
        };
      });
    }

    return {
      getState: function () { return state; },
      getRevision: function () { return revision; },
      setSnapshot: setSnapshot,
      getEnrichedProducts: getEnrichedProducts,
      getLowStockProducts: getLowStockProducts,
      getEnrichedStock: getEnrichedStock,
      getEnrichedLocations: getEnrichedLocations,
      getEnrichedTransactions: getEnrichedTransactions,
      getHallInventorySnapshot: getHallInventorySnapshot,
      getWeightLedgerSnapshot: getWeightLedgerSnapshot,
      getDashboardSummary: getDashboardSummary,
      getLocationBundle: getLocationBundle,
      getDuplicateSummary: function () { return state.duplicateSummary; },
      formatUnitTotals: formatUnitTotals,
      extractLocationUuid: extractLocationUuid,
      formatMicroKg: formatMicroKg,
      parseDecimalToMicros: parseDecimalToMicros,
      subscribe: subscribe
    };
  }

  const defaultStore = createStore();
  defaultStore.createStore = createStore;
  global.QrStockStore = defaultStore;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = defaultStore;
  }
})(typeof window !== "undefined" ? window : globalThis);
