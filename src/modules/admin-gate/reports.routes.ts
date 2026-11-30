import { FastifyInstance } from 'fastify';
import { db, isPostgresConnected, memoryStore, getCalculatedLedgerStock } from '../../config/db';
import { okResponse } from '../../shared';
import { getAggregatedStockByProduct } from '../inventory';
import { computeDepreciation } from '../assets/assets.routes';

export async function registerReportsRoutes(app: FastifyInstance) {
  app.get('/api/reports/overview', async () => {
    let stockValuation: Array<Record<string, any>> = [];
    let movements: Array<Record<string, any>> = [];
    let opnameSessions: Array<Record<string, any>> = [];
    let gateIncidents: Array<Record<string, any>> = [];
    let posSales: Array<Record<string, any>> = [];
    let posReturnsTotal = 0;
    let assetAcquisition = 0;
    let assetAccumDep = 0;
    let assetBookValue = 0;
    let maintenanceExpense = 0;

    if (isPostgresConnected) {
      const stockRows = await getAggregatedStockByProduct();
      const stockMap = new Map(stockRows.map((s) => [String(s.product_id), s]));
      const prodRes = await db.query('SELECT * FROM public.products ORDER BY name ASC');
      stockValuation = prodRes.rows.map((p) => {
        const agg = stockMap.get(String(p.id));
        const inRackQty = Number(agg?.in_rack_stock ?? 0);
        const stagingQty = Number(agg?.staging_stock ?? 0);
        const totalQty = inRackQty + stagingQty;
        const unitPrice = Number(p.unit_price ?? p.price ?? p.price_idr ?? 0);
        return {
          id: p.id,
          sku: p.sku,
          name: p.name,
          category: p.category || '-',
          in_rack_qty: inRackQty,
          staging_qty: stagingQty,
          total_qty: totalQty,
          unit_price: unitPrice,
          total_value: totalQty * unitPrice,
        };
      });

      try {
        const movRes = await db.query(`
          SELECT sm.id, sm.movement_type, sm.qty_change AS qty_delta, sm.reference_doc, sm.qty_label AS notes, sm.created_at,
                 COALESCE(p.sku, sm.sku) AS sku, p.name AS product_name
          FROM public.stock_movements sm
          LEFT JOIN public.products p ON sm.product_id = p.id
          ORDER BY sm.created_at DESC
          LIMIT 100
        `);
        movements = movRes.rows;
      } catch {
        movements = [];
      }

      try {
        const opRes = await db.query(`
          SELECT * FROM public.stocktake_sessions
          ORDER BY created_at DESC
          LIMIT 50
        `);
        opnameSessions = opRes.rows.map((o) => ({
          ...o,
          zone_code: o.zone_code ?? o.zone ?? '-',
          expected_count: Number(o.expected_count ?? o.total_expected ?? 0),
          scanned_count: Number(o.scanned_count ?? o.total_scanned ?? 0),
        }));
      } catch {
        opnameSessions = [];
      }

      try {
        const alarmRes = await db.query(`
          SELECT * FROM public.alarms
          ORDER BY created_at DESC
          LIMIT 100
        `);
        gateIncidents = alarmRes.rows;
      } catch {
        gateIncidents = [];
      }

      try {
        const salesRes = await db.query(`
          SELECT * FROM public.sales
          ORDER BY created_at DESC
          LIMIT 100
        `);
        posSales = salesRes.rows.map((s) => ({
          ...s,
          invoice_no: s.invoice_no ?? s.invoice_number ?? s.id,
          customer_name: s.customer_name ?? 'Umum',
          payment_method: s.payment_method ?? s.payment ?? '-',
          total_amount: Number(s.total_amount ?? s.total ?? 0),
        }));
      } catch {
        posSales = [];
      }

      try {
        const retRes = await db.query(`
          SELECT COALESCE(SUM(ABS(sm.qty_change) * COALESCE(p.unit_price, 0)), 0) AS total_return_val
          FROM public.stock_movements sm
          LEFT JOIN public.products p ON sm.product_id = p.id
          WHERE sm.movement_type = 'RETURN_RESTOCK'
        `);
        posReturnsTotal = Number(retRes.rows[0]?.total_return_val || 0);
      } catch {
        posReturnsTotal = 0;
      }

      try {
        const astRes = await db.query('SELECT acquisition_date, acquisition_cost, useful_life_years, salvage_value FROM public.assets');
        for (const a of astRes.rows) {
          const dep = computeDepreciation(a);
          assetAcquisition += Number(a.acquisition_cost || 0);
          assetAccumDep += dep.accumulated_depreciation;
          assetBookValue += dep.book_value;
        }
        const mntRes = await db.query('SELECT COALESCE(SUM(cost), 0) AS total_mnt FROM public.asset_maintenances');
        maintenanceExpense = Number(mntRes.rows[0]?.total_mnt || 0);
      } catch {
        // Tabel aset belum dibuat jika modul aset belum dibuka
      }
    } else {
      const ledgerStocks = getCalculatedLedgerStock();
      stockValuation = memoryStore.products.map((p) => {
        const qty = Number(ledgerStocks[p.id] || 0);
        const unitPrice = Number(p.price || 0);
        return {
          id: p.id,
          sku: p.sku,
          name: p.name,
          category: p.category || '-',
          in_rack_qty: qty,
          staging_qty: 0,
          total_qty: qty,
          unit_price: unitPrice,
          total_value: qty * unitPrice,
        };
      });
      movements = memoryStore.stock_movements.slice(0, 100);
      opnameSessions = memoryStore.stocktake_sessions.slice(0, 50);
      gateIncidents = memoryStore.alarms.slice(0, 100);
      posSales = [];
    }

    const inventoryValuationIdr = stockValuation.reduce((s, r) => s + Number(r.total_value || 0), 0);
    const posRevenueIdr = posSales.reduce((s, r) => s + Number(r.total_amount || 0), 0);

    const journalEntries = [
      {
        account_code: '1101',
        account_name: 'Kas & Bank (Penjualan POS)',
        debit: posRevenueIdr,
        credit: 0,
        notes: `${posSales.length} transaksi POS tercatat`,
      },
      {
        account_code: '4101',
        account_name: 'Pendapatan Penjualan POS',
        debit: 0,
        credit: posRevenueIdr,
        notes: 'Pengakuan pendapatan kasir POS',
      },
      {
        account_code: '4102',
        account_name: 'Retur Penjualan',
        debit: posReturnsTotal,
        credit: 0,
        notes: 'Estimasi nilai barang retur restock',
      },
      {
        account_code: '1104',
        account_name: 'Persediaan Barang Dagang (Valuasi Akhir)',
        debit: inventoryValuationIdr,
        credit: 0,
        notes: `${stockValuation.length} SKU aktif di gudang`,
      },
      {
        account_code: '1201',
        account_name: 'Aset Tetap Operasional Gudang',
        debit: assetAcquisition,
        credit: 0,
        notes: 'Total nilai perolehan aset terdaftar',
      },
      {
        account_code: '1202',
        account_name: 'Akumulasi Penyusutan Aset Tetap',
        debit: 0,
        credit: assetAccumDep,
        notes: 'Penyusutan metode garis lurus',
      },
      {
        account_code: '5201',
        account_name: 'Beban Pemeliharaan Aset',
        debit: maintenanceExpense,
        credit: 0,
        notes: 'Total biaya servis/maintenance aset',
      },
    ];

    return okResponse({
      stock_valuation: stockValuation,
      movements,
      opname_sessions: opnameSessions,
      gate_incidents: gateIncidents,
      pos_sales: posSales,
      accounting_summary: {
        inventory_valuation_idr: inventoryValuationIdr,
        pos_revenue_idr: posRevenueIdr,
        pos_returns_idr: posReturnsTotal,
        asset_acquisition_idr: assetAcquisition,
        asset_accumulated_depreciation_idr: assetAccumDep,
        asset_book_value_idr: assetBookValue,
        maintenance_expense_idr: maintenanceExpense,
        journal_entries: journalEntries,
      },
    });
  });
}
