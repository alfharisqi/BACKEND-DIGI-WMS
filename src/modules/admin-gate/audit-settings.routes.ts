import { FastifyInstance } from 'fastify';
import { db, isPostgresConnected, memoryStore } from '../../config/db';
import { mqttClient, publishRealtimeEvent } from '../../config/mqtt';
import { processHardwareRfidEvent, HardwareSource } from '../../config/hardwareMqttBridge';
import { errorResponse, okResponse } from '../../shared';
import { authenticate, requireRoles } from '../../middleware/auth';

export async function registerAuditSettingsRoutes(app: FastifyInstance) {
  // 7. GET Riwayat Audit Log Keamanan Sistem
  app.get('/api/audit-logs', async (request) => {
    const { role } = (request.query as { role?: string }) || {};
    let rawLogs: Array<Record<string, unknown>> = [];

    if (isPostgresConnected) {
      const res = await db.query(`
        SELECT
          a.*,
          COALESCE(u.full_name, NULLIF(a.payload->>'full_name', ''), NULLIF(a.payload->>'username', ''), 'System Admin') AS user_name,
          COALESCE(u.role, NULLIF(a.payload->>'role', ''), 'ADMIN') AS user_role
        FROM audit_logs a
        LEFT JOIN users u ON a.user_id = u.id
        ORDER BY a.created_at DESC
        LIMIT 200
      `);
      rawLogs = res.rows;
    } else {
      rawLogs = memoryStore.audit_logs as unknown as Array<Record<string, unknown>>;
    }

    const ACTION_LABELS: Record<string, string> = {
      USER_LOGIN: 'Masuk Sistem',
      USER_LOGOUT: 'Keluar Sistem',
      CREATE_USER: 'Tambah Pengguna',
      UPDATE_USER: 'Ubah Pengguna',
      DELETE_USER: 'Hapus Pengguna',
      UPDATE_SETTINGS: 'Ubah Pengaturan',
      CREATE_PRODUCT: 'Tambah Produk',
      UPDATE_PRODUCT: 'Ubah Produk',
      DELETE_PRODUCT: 'Hapus Produk',
      CREATE_GRN: 'Catat Penerimaan',
      UPDATE_GRN: 'Ubah Penerimaan',
      VERIFY_GRN: 'Verifikasi Penerimaan',
      CANCEL_GRN: 'Batal Penerimaan',
      ENCODE_RFID_TAG: 'Daftar Tag RFID',
      UPDATE_RFID_TAG: 'Ubah Tag RFID',
      DEACTIVATE_RFID_TAG: 'Tag RFID Rusak',
      REPLACE_RFID_TAG: 'Ganti Tag RFID',
      RECEIVE_BOX: 'Terima Box',
      PUTAWAY_BOX: 'Simpan Box ke Rak',
      BREAK_PACK_BOX: 'Pecah Kemasan Box',
      PUTAWAY_RACK: 'Simpan ke Rak',
      CREATE_SHIPMENT: 'Buat Pengiriman',
      AUTHORIZE_OUTBOUND: 'Izin Keluar Barang',
      OUTBOUND_HANDOFF: 'Serah Terima Keluar',
      CREATE_PICKING_ORDER: 'Buat Order Picking',
      PICKING_SCAN: 'Scan Ambil Barang',
      UPDATE_PACKING: 'Selesai Packing',
      POS_CHECKOUT: 'Transaksi Kasir',
      POS_RETURN: 'Retur Barang',
      START_OPNAME: 'Mulai Stock Opname',
      SUBMIT_OPNAME_SCAN: 'Kirim Scan Opname',
      APPROVE_OPNAME: 'Setujui Opname',
      GENERATE_GATE_PASS: 'Buat Gate Pass',
      GATE_SCAN_OUT: 'Keluar Gerbang',
      CANCEL_GATE_PASS: 'Batal Gate Pass',
      SIMULATE_GATE_ALARM: 'Simulasi Alarm',
    };

    const formatFriendlyDetails = (action: unknown, payloadObj: Record<string, unknown>, actorName: string): string => {
      if (typeof payloadObj.note === 'string' && payloadObj.note.trim()) {
        return payloadObj.note.trim();
      }
      const act = String(action || '').toUpperCase();
      if (act === 'USER_LOGIN') return `${actorName} berhasil masuk ke aplikasi`;
      if (act === 'USER_LOGOUT') return `${actorName} keluar dari aplikasi`;
      if (act === 'OUTBOUND_HANDOFF') {
        const count = Array.isArray(payloadObj.units) ? payloadObj.units.length : 0;
        return count > 0 ? `Serah terima ${count} unit barang keluar` : 'Serah terima barang keluar';
      }
      if (typeof payloadObj.message === 'string' && payloadObj.message.trim()) {
        return payloadObj.message.trim();
      }
      if (typeof payloadObj.reason === 'string' && payloadObj.reason.trim()) {
        return `Alasan: ${payloadObj.reason.trim()}`;
      }
      if (typeof payloadObj.warehouse_name === 'string') {
        return `Memperbarui pengaturan gudang (${payloadObj.warehouse_name})`;
      }
      return ACTION_LABELS[act] || 'Aktivitas sistem tercatat';
    };

    const normalized = rawLogs.map((log) => {
      const payloadObj =
        typeof log.payload === 'object' && log.payload !== null
          ? (log.payload as Record<string, unknown>)
          : {};
      const actorRole = String(payloadObj.role || log.user_role || 'ADMIN');
      const actorUsername = String(log.user_name || payloadObj.username || 'admin_wms');
      const actionKey = String(log.action || '').toUpperCase();
      const actionLabel = ACTION_LABELS[actionKey] || actionKey.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
      const details = formatFriendlyDetails(log.action, payloadObj, actorUsername);
      const ignoredKeys = new Set([
        'username',
        'full_name',
        'role',
        'note',
        'method',
        'path',
        'password',
        'password_hash',
        'token',
      ]);
      const extraInfo: Record<string, string> = {};
      for (const [k, v] of Object.entries(payloadObj)) {
        if (ignoredKeys.has(k) || v === null || v === undefined || v === '') continue;
        if (Array.isArray(v)) {
          extraInfo[k] = `${v.length} item`;
        } else if (typeof v === 'object') {
          extraInfo[k] = JSON.stringify(v);
        } else {
          extraInfo[k] = String(v);
        }
      }
      return {
        id: log.id,
        actor_username: actorUsername,
        actor_role: actorRole,
        action: log.action,
        action_label: actionLabel,
        details,
        method: typeof payloadObj.method === 'string' ? payloadObj.method : null,
        path: typeof payloadObj.path === 'string' ? payloadObj.path : null,
        extra_info: extraInfo,
        created_at: log.created_at,
      };
    });

    const filtered =
      role && role !== 'ALL'
        ? normalized.filter((l) => l.actor_role.toUpperCase().includes(role.toUpperCase()))
        : normalized;

    return { status: 'ok', success: true, data: filtered };
  });

  // 8. GET & PUT Pengaturan Sistem Gudang & Parameter RFID (Tersimpan Permanen di PostgreSQL)
  let settingsTableReady = false;
  async function ensureSystemSettingsTable() {
    if (settingsTableReady || !isPostgresConnected) return;
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.system_settings (
        id TEXT PRIMARY KEY DEFAULT 'default',
        warehouse_name TEXT NOT NULL DEFAULT 'Gudang Utama Jakarta Pusat',
        rfid_frequency TEXT NOT NULL DEFAULT '920 - 923 MHz (Indonesia)',
        rfid_gate_power_dbm INTEGER NOT NULL DEFAULT 29,
        anti_collision_mode TEXT NOT NULL DEFAULT 'Dense Reader Mode (M=4) - EPCglobal Gen2',
        alarm_siren_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_by TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO public.system_settings (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;
    `);
    settingsTableReady = true;
  }

  app.get('/api/settings', async () => {
    if (isPostgresConnected) {
      try {
        await ensureSystemSettingsTable();
        const res = await db.query(
          `SELECT warehouse_name, rfid_frequency, rfid_gate_power_dbm, anti_collision_mode, alarm_siren_enabled, updated_by, updated_at
           FROM public.system_settings WHERE id = 'default' LIMIT 1`
        );
        if (res.rows.length > 0) {
          return { status: 'ok', success: true, data: res.rows[0] };
        }
      } catch (err: any) {
        console.error('[Settings GET Error]:', err.message);
      }
    }

    const s = memoryStore.settings as Record<string, unknown>;
    const enriched = {
      ...s,
      warehouse_name: s.warehouse_name || 'Gudang Utama Jakarta Pusat',
      rfid_frequency: s.rfid_frequency || '920 - 923 MHz (Indonesia)',
      rfid_gate_power_dbm: s.rfid_gate_power_dbm ?? 29,
      anti_collision_mode:
        s.anti_collision_mode || 'Dense Reader Mode (M=4) - EPCglobal Gen2',
      alarm_siren_enabled: s.alarm_siren_enabled ?? true,
    };
    return { status: 'ok', success: true, data: enriched };
  });

  app.put('/api/settings', { preHandler: [authenticate, requireRoles('ADMIN', 'SUPERVISOR')] }, async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const warehouseName = String(body.warehouse_name || 'Gudang Utama Jakarta Pusat').trim();
    const rfidFrequency = String(body.rfid_frequency || '920 - 923 MHz (Indonesia)').trim();
    const powerDbm = Math.max(15, Math.min(33, Number(body.rfid_gate_power_dbm ?? 29) || 29));
    const antiCollision = String(
      body.anti_collision_mode || 'Dense Reader Mode (M=4) - EPCglobal Gen2'
    ).trim();
    const alarmSiren = body.alarm_siren_enabled !== false;
    const updatedBy = String(body.updated_by || 'admin_wms').trim();

    let savedSettings: Record<string, unknown> = {
      ...memoryStore.settings,
      warehouse_name: warehouseName,
      rfid_frequency: rfidFrequency,
      rfid_gate_power_dbm: powerDbm,
      anti_collision_mode: antiCollision,
      alarm_siren_enabled: alarmSiren,
      updated_by: updatedBy,
      updated_at: new Date().toISOString(),
    };

    if (isPostgresConnected) {
      try {
        await ensureSystemSettingsTable();
        const updRes = await db.query(
          `INSERT INTO public.system_settings (
             id, warehouse_name, rfid_frequency, rfid_gate_power_dbm,
             anti_collision_mode, alarm_siren_enabled, updated_by, updated_at
           )
           VALUES ('default', $1, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (id) DO UPDATE SET
             warehouse_name = EXCLUDED.warehouse_name,
             rfid_frequency = EXCLUDED.rfid_frequency,
             rfid_gate_power_dbm = EXCLUDED.rfid_gate_power_dbm,
             anti_collision_mode = EXCLUDED.anti_collision_mode,
             alarm_siren_enabled = EXCLUDED.alarm_siren_enabled,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()
           RETURNING warehouse_name, rfid_frequency, rfid_gate_power_dbm, anti_collision_mode, alarm_siren_enabled, updated_by, updated_at`,
          [warehouseName, rfidFrequency, powerDbm, antiCollision, alarmSiren, updatedBy]
        );
        savedSettings = updRes.rows[0];

        await db.query(
          `INSERT INTO public.audit_logs (user_name, action, entity_type, payload, created_at)
           VALUES ($1, 'UPDATE_SYSTEM_SETTINGS', 'SYSTEM', $2::jsonb, NOW())`,
          [
            updatedBy,
            JSON.stringify({
              role: 'ADMIN',
              note: `Memperbarui pengaturan gudang (${warehouseName}) & daya antena ${powerDbm} dBm`,
            }),
          ]
        ).catch(() => {});
      } catch (err: any) {
        console.error('[Settings PUT Error]:', err.message);
        return reply.code(500).send({
          status: 'error',
          success: false,
          message: `Gagal menyimpan pengaturan ke database: ${err.message}`,
        });
      }
    }

    memoryStore.settings = {
      ...memoryStore.settings,
      ...savedSettings,
    };

    memoryStore.audit_logs.unshift({
      id: memoryStore.audit_logs.length + 1,
      user_id: 1,
      user_name: updatedBy,
      action: 'UPDATE_SYSTEM_SETTINGS',
      payload: {
        role: 'ADMIN',
        note: `Memperbarui pengaturan gudang (${warehouseName}) & daya antena ${powerDbm} dBm`,
      },
      created_at: new Date().toISOString(),
    });

    publishRealtimeEvent('digiwms/settings/updated', {
      event: 'SYSTEM_SETTINGS_UPDATED',
      settings: savedSettings,
    });

    return { status: 'ok', success: true, data: savedSettings };
  });

  // 9a. POST Bridge Pembacaan Perangkat Keras RFID (Serial/USB/Local Bridge -> MQTT & Gate)
  app.post('/api/hardware/rfid-event', async (request, reply) => {
    const body = (request.body as Record<string, unknown>) || {};
    const source = String(body.source || '').toLowerCase() as HardwareSource;
    if (!['encoder', 'pos', 'picking', 'gate'].includes(source)) {
      return reply
        .status(400)
        .send(errorResponse('Parameter source wajib berupa encoder, pos, picking, atau gate.'));
    }
    const result = await processHardwareRfidEvent({
      source,
      epc: String(body.epc || ''),
      rssi: typeof body.rssi === 'number' ? body.rssi : undefined,
      antenna_id: body.antenna_id ? String(body.antenna_id) : undefined,
      device_id: body.device_id ? String(body.device_id) : undefined,
    });
    if (result.status === 'INVALID_EPC') {
      return reply.status(400).send(errorResponse(result.message || 'EPC tidak valid.', result));
    }
    return okResponse(result);
  });

  // 9. POST Tes Broadcast Pesan Real-time via EMQX MQTT
  app.post('/api/mqtt/test-publish', async (request) => {
    const body = (request.body as Record<string, unknown>) || {};
    const topic = String(body.topic || 'digiwms/rfid/gate-alarm');
    const payload = (body.payload as Record<string, unknown>) || {
      message: String(body.message || 'Ping Real-time dari Dashboard Orang 4!'),
    };

    publishRealtimeEvent(topic, {
      event: 'MANUAL_BROADCAST_ORANG4',
      ...payload,
      sender: 'Modul Orang 4 (Dashboard & Server)',
    });

    memoryStore.audit_logs.unshift({
      id: memoryStore.audit_logs.length + 1,
      user_id: 1,
      user_name: String(payload.operator || 'Sarah Jenkins'),
      action: 'MQTT_TEST_BROADCAST',
      payload: {
        role: 'SUPERVISOR',
        note: `Broadcast paket uji MQTT ke topik ${topic}`,
      },
      created_at: new Date().toISOString(),
    });

    return {
      status: 'ok',
      success: true,
      topic,
      payload,
      emqxConnected: Boolean(mqttClient?.connected),
    };
  });

  // ============================================================================
  // MODUL ORANG 4 (FASE 2): GATE PASS SECURITY ENGINE & OUTBOUND VERIFICATION
  // ============================================================================

}
