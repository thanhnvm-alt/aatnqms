
import fs from 'fs';
import path from 'path';
import { query, getPool } from "../lib/db.js";

export async function runMigrations() {
  const schema = process.env.DB_SCHEMA || 'appQAQC';
  console.log(`🚀 ISO-DB: Starting migrations in schema ${schema}...`);
  
  try {
    // 1. Database environment setup (Assume schema/extensions exist externally)
    const migrationLogs: string[] = [];

    // Cache for existing tables, columns, indexes, views, functions, and one-time migration flags
    const existingColumnsCache: Record<string, string[]> = {};
    const existingTables = new Set<string>();
    const existingIndexes = new Set<string>();
    const existingViews = new Map<string, string>();
    const existingProcs = new Set<string>();
    const appliedMigrations = new Set<string>();

    try {
      const [colsRes, idxRes, relRes, procRes] = await Promise.all([
        query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1`, [schema]),
        query(`SELECT indexname FROM pg_indexes WHERE schemaname = $1`, [schema]),
        query(
          `SELECT c.relname, c.relkind
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1`,
          [schema]
        ),
        query(
          `SELECT p.proname
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = $1`,
          [schema]
        ),
      ]);

      for (const row of colsRes.rows) {
        const tbl = String(row.table_name || '');
        const col = String(row.column_name || '');
        if (!tbl) continue;
        existingTables.add(tbl);
        if (!existingColumnsCache[tbl]) existingColumnsCache[tbl] = [];
        if (col) existingColumnsCache[tbl].push(col);
      }
      for (const row of idxRes.rows) {
        if (row.indexname) existingIndexes.add(String(row.indexname));
      }
      for (const row of relRes.rows) {
        if (row.relname) {
          existingViews.set(String(row.relname), String(row.relkind || ''));
          if (row.relkind === 'r' || row.relkind === 'p') {
            existingTables.add(String(row.relname));
          }
        }
      }
      for (const row of procRes.rows) {
        if (row.proname) existingProcs.add(String(row.proname));
      }
    } catch (preloadErr: any) {
      console.warn('⚠️ Preload schema metadata warning:', preloadErr?.message);
    }

    const ensureTable = async (tableName: string, createSql: string) => {
      if (existingTables.has(tableName)) return false;
      await query(createSql);
      existingTables.add(tableName);
      delete existingColumnsCache[tableName];
      return true;
    };

    const ensureIndex = async (indexName: string, createSql: string) => {
      if (existingIndexes.has(indexName)) return false;
      await query(createSql);
      existingIndexes.add(indexName);
      return true;
    };

    // Ensure migration tracking table for one-time heavy data sweeps
    try {
      await ensureTable('qms_migration_meta', `
        CREATE TABLE IF NOT EXISTS "${schema}"."qms_migration_meta" (
          "key" TEXT PRIMARY KEY,
          "applied_at" BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
          "details" JSONB
        );
      `);
      const metaRes = await query(`SELECT "key" FROM "${schema}"."qms_migration_meta"`);
      for (const row of metaRes.rows) {
        if (row?.key) appliedMigrations.add(String(row.key));
      }
    } catch (metaErr: any) {
      console.warn('⚠️ Could not read qms_migration_meta:', metaErr?.message);
    }

    const markMigrationApplied = async (key: string, details: Record<string, any> = {}) => {
      appliedMigrations.add(key);
      try {
        await query(
          `INSERT INTO "${schema}"."qms_migration_meta" ("key", "details")
           VALUES ($1, $2::jsonb)
           ON CONFLICT ("key") DO NOTHING`,
          [key, JSON.stringify(details)]
        );
      } catch (err: any) {
        console.warn(`⚠️ Could not record migration ${key}:`, err?.message);
      }
    };

    const getExistingColumns = async (tableName: string) => {
        if (existingColumnsCache[tableName]) return existingColumnsCache[tableName];
        try {
            const res = await query(`
                SELECT column_name 
                FROM information_schema.columns 
                WHERE table_schema = $1 AND table_name = $2
            `, [schema, tableName]);
            existingColumnsCache[tableName] = res.rows.map((r: any) => r.column_name);
            return existingColumnsCache[tableName];
        } catch (e) {
            return [];
        }
    };

    const addColumn = async (table: string, column: string, type: string) => {
      try {
        const existingCols = await getExistingColumns(table);
        if (existingCols.includes(column)) {
            return; // Column already exists, skip
        }

        await query(`ALTER TABLE "${schema}"."${table}" ADD COLUMN "${column}" ${type}`);
        const msg = `✅ Added column ${column} to ${schema}.${table}`;
        console.log(msg);
        migrationLogs.push(msg);
        
        // Update cache
        if (existingColumnsCache[table]) {
            existingColumnsCache[table].push(column);
        }
      } catch (err: any) {
        const msg = `⚠️ Could not add column ${column} to ${schema}.${table}: ${err.message}`;
        console.warn(msg);
        migrationLogs.push(msg);
      }
    };

    // 2. Audit Logs
    try {
      await ensureTable('audit_logs', `
        CREATE TABLE IF NOT EXISTS "${schema}"."audit_logs" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "user_id" TEXT NOT NULL,
            "action" TEXT NOT NULL,
            "entity_type" TEXT NOT NULL,
            "entity_id" TEXT NOT NULL,
            "old_value" JSONB,
            "new_value" JSONB,
            "timestamp" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "ip_address" TEXT,
            "user_agent" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table audit_logs exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create audit_logs:`, e.message);
      migrationLogs.push(`⚠️ Could not create audit_logs: ${e.message}`);
    }

    // 3. Status History
    try {
      await ensureTable('status_history', `
        CREATE TABLE IF NOT EXISTS "${schema}"."status_history" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "entity_type" TEXT NOT NULL,
            "entity_id" TEXT NOT NULL,
            "status_from" TEXT,
            "status_to" TEXT NOT NULL,
            "changed_by" TEXT NOT NULL,
            "timestamp" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "comment" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table status_history exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create status_history:`, e.message);
      migrationLogs.push(`⚠️ Could not create status_history: ${e.message}`);
    }

    // 4. NCRs
    try {
      await ensureTable('ncrs', `
        CREATE TABLE IF NOT EXISTS "${schema}"."ncrs" (
            "id" TEXT PRIMARY KEY,
            "inspection_id" TEXT,
            "item_id" TEXT,
            "defect_code" TEXT,
            "severity" TEXT DEFAULT 'MINOR',
            "status" TEXT DEFAULT 'OPEN',
            "description" TEXT,
            "root_cause" TEXT,
            "corrective_action" TEXT,
            "preventive_action" TEXT,
            "responsible_person" TEXT,
            "deadline" TEXT,
            "images_before_json" TEXT,
            "images_after_json" TEXT,
            "created_by" TEXT,
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "deleted_at" BIGINT,
            "comments_json" TEXT DEFAULT '[]'
        );
      `);
      migrationLogs.push(`✅ Ensured table ncrs exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create ncrs:`, e.message);
      migrationLogs.push(`⚠️ Could not create ncrs: ${e.message}`);
    }
    await addColumn('ncrs', 'deleted_at', 'BIGINT');
    await addColumn('ncrs', 'closed_at', 'BIGINT');
    await addColumn('ncrs', 'closed_by', 'TEXT');
    await addColumn('ncrs', 'closed_date', 'TEXT');
    await addColumn('ncrs', 'data', 'TEXT');
    await addColumn('ncrs', 'comments_json', 'TEXT');

    // 5. Notifications
    try {
      await ensureTable('notifications', `
        CREATE TABLE IF NOT EXISTS "${schema}"."notifications" (
            "id" TEXT PRIMARY KEY,
            "user_id" TEXT NOT NULL,
            "type" TEXT NOT NULL,
            "title" TEXT NOT NULL,
            "message" TEXT NOT NULL,
            "is_read" SMALLINT DEFAULT 0,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "data" TEXT,
            "deleted_at" BIGINT
        );
      `);
      migrationLogs.push(`✅ Ensured table notifications exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create notifications:`, e.message);
      migrationLogs.push(`⚠️ Could not create notifications: ${e.message}`);
    }
    await addColumn('notifications', 'deleted_at', 'BIGINT');

    // 6. Users
    try {
      await ensureTable('users', `
        CREATE TABLE IF NOT EXISTS "${schema}"."users" (
            "id" TEXT PRIMARY KEY,
            "username" TEXT UNIQUE NOT NULL,
            "password" TEXT NOT NULL,
            "name" TEXT NOT NULL,
            "role" TEXT NOT NULL,
            "avatar" TEXT,
            "msnv" TEXT,
            "email" TEXT,
            "position" TEXT,
            "work_location" TEXT,
            "status" TEXT DEFAULT 'ACTIVE',
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "deleted_at" BIGINT,
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table users exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create users:`, e.message);
      migrationLogs.push(`⚠️ Could not create users: ${e.message}`);
    }
    await addColumn('users', 'deleted_at', 'BIGINT');
    await addColumn('users', 'email', 'TEXT');
    await addColumn('users', 'status', "TEXT DEFAULT 'ACTIVE'");
    await addColumn('users', 'msnv', 'TEXT');
    await addColumn('users', 'position', 'TEXT');
    await addColumn('users', 'work_location', 'TEXT');
    await addColumn('users', 'avatar', 'TEXT');
    await addColumn('users', 'join_date', 'TEXT');
    await addColumn('users', 'education', 'TEXT');
    await addColumn('users', 'notes', 'TEXT');
    await addColumn('users', 'data', 'TEXT');
    await addColumn('users', 'phong_ban', 'TEXT');
    await addColumn('users', 'bo_phan', 'TEXT');
    await addColumn('users', 'allowed_modules', 'TEXT');
    await addColumn('users', 'to_qc', 'TEXT');
    await addColumn('users', 'la_to_truong', 'BOOLEAN DEFAULT FALSE');
    await addColumn('users', 'department_id', 'TEXT');
    await addColumn('users', 'division_id', 'TEXT');
    await addColumn('users', 'team_id', 'TEXT');
    await addColumn('users', 'user_permissions', 'TEXT');
    await addColumn('users', 'require_password_change', 'BOOLEAN DEFAULT FALSE');

    // Seed default users if table is empty (checked via O(1) EXISTS)
    try {
      const usersCheck = await query(`SELECT EXISTS (SELECT 1 FROM "${schema}"."users" LIMIT 1) AS has_rows`);
      if (!usersCheck.rows[0]?.has_rows) {
        const defaultUsers = [
          {
            id: '1',
            username: 'admin',
            password: '123',
            name: 'Administrator',
            role: 'ADMIN',
            avatar: 'https://ui-avatars.com/api/?name=Admin&background=0D8ABC&color=fff',
            allowed_modules: '["IQC", "SQC_MAT", "SQC_BTP", "PQC", "FSR", "STEP", "FQC", "SPR", "SITE", "PROJECTS", "OEM", "SETTINGS", "CONVERT_3D"]',
            msnv: 'MS-001',
            position: 'Giám đốc hệ thống',
            work_location: 'Trụ sở chính',
            status: 'Đang làm việc',
            join_date: '2020-01-01',
            education: 'Thạc sĩ'
          },
          {
            id: '2',
            username: 'manager',
            password: '123',
            name: 'Trần Văn Quản Lý',
            role: 'MANAGER',
            avatar: 'https://ui-avatars.com/api/?name=Manager&background=6366f1&color=fff',
            allowed_modules: '["IQC", "PQC", "FQC", "SITE", "PROJECTS", "CONVERT_3D"]',
            msnv: 'MS-002',
            position: 'Quản lý QC',
            work_location: 'Nhà máy 1',
            status: 'Đang làm việc',
            join_date: '2021-05-15',
            education: 'Đại học'
          },
          {
            id: '3',
            username: 'qc',
            password: '123',
            name: 'Nguyễn Văn QC',
            role: 'QC',
            avatar: 'https://ui-avatars.com/api/?name=QC&background=10b981&color=fff',
            allowed_modules: '["PQC", "SITE", "IQC", "SQC_MAT", "SQC_BTP", "FSR"]',
            msnv: 'MS-003',
            position: 'Nhân viên QC',
            work_location: 'Nhà máy 1',
            status: 'Đang làm việc',
            join_date: '2022-10-01',
            education: 'Cao đẳng'
          }
        ];

        for (const u of defaultUsers) {
          await query(
            `INSERT INTO "${schema}"."users" (id, username, password, name, role, avatar, allowed_modules, msnv, position, work_location, status, join_date, education, created_at, updated_at) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, EXTRACT(EPOCH FROM NOW())::BIGINT, EXTRACT(EPOCH FROM NOW())::BIGINT) 
             ON CONFLICT (id) DO NOTHING`,
            [u.id, u.username, u.password, u.name, u.role, u.avatar, u.allowed_modules, u.msnv, u.position, u.work_location, u.status, u.join_date, u.education]
          );
        }
        migrationLogs.push(`🌱 Seeded default users in ${schema}`);
      }
    } catch (errUserSeed: any) {
      console.warn(`⚠️ Could not seed users:`, errUserSeed.message);
      migrationLogs.push(`⚠️ Could not seed users: ${errUserSeed.message}`);
    }

    // 7. Inspection Tables
    const inspectionTables = ['forms_pqc', 'forms_iqc', 'forms_sqc_vt', 'forms_sqc_btp', 'forms_sqc_tp', 'forms_sqc_mat', 'forms_fsr', 'forms_step', 'forms_fqc', 'forms_spr', 'forms_site'];
    for (const table of inspectionTables) {
        try {
          await ensureTable(table, `
              CREATE TABLE IF NOT EXISTS "${schema}"."${table}" (
                  "id" TEXT PRIMARY KEY,
                  "type" TEXT,
                  "ma_ct" TEXT,
                  "ten_ct" TEXT,
                  "ten_hang_muc" TEXT,
                  "po_number" TEXT,
                  "supplier" TEXT,
                  "inspector" TEXT,
                  "status" TEXT,
                  "date" TEXT,
                  "score" TEXT,
                  "summary" TEXT,
                  "items_json" TEXT,
                  "materials_json" TEXT,
                  "signature_qc" TEXT,
                  "signature_manager" TEXT,
                  "name_manager" TEXT,
                  "signature_production" TEXT,
                  "signature_teamlead" TEXT,
                  "name_teamlead" TEXT,
                  "date_teamlead" TEXT,
                  "name_production" TEXT,
                  "comment_production" TEXT,
                  "images_json" TEXT,
                  "delivery_images_json" TEXT,
                  "report_images_json" TEXT,
                  "comments_json" TEXT,
                  "so_luong_ipo" NUMERIC,
                  "inspected_qty" NUMERIC,
                  "passed_qty" NUMERIC,
                  "failed_qty" NUMERIC,
                  "dvt" TEXT,
                  "updated_at" TEXT,
                  "floor_plan_id" TEXT,
                  "coord_x" NUMERIC,
                  "coord_y" NUMERIC,
                  "location" TEXT,
                  "supplier_address" TEXT,
                  "supporting_docs_json" TEXT,
                  "responsible_person" TEXT,
                  "deleted_at" BIGINT,
                  "data" TEXT,
                  "workshop" TEXT,
                  "stage" TEXT,
                  "ma_nha_may" TEXT,
                  "qty_total" NUMERIC,
                  "qty_pass" NUMERIC,
                  "qty_fail" NUMERIC,
                  "headcode" TEXT,
                  "production_comment" TEXT
              );
          `);
          migrationLogs.push(`✅ Ensured table ${table} exists in ${schema}`);
        } catch (e: any) {
          console.warn(`⚠️ Could not create ${table}:`, e.message);
          migrationLogs.push(`⚠️ Could not create ${table}: ${e.message}`);
        }
        await addColumn(table, 'deleted_at', 'BIGINT');
        await addColumn(table, 'data', 'TEXT');
        await addColumn(table, 'images_json', 'TEXT');
        await addColumn(table, 'items_json', 'TEXT');
        await addColumn(table, 'comments_json', 'TEXT');
        await addColumn(table, 'signature_qc', 'TEXT');
        await addColumn(table, 'signature_manager', 'TEXT');
        await addColumn(table, 'name_manager', 'TEXT');
        await addColumn(table, 'signature_production', 'TEXT');
        await addColumn(table, 'name_production', 'TEXT');
        await addColumn(table, 'signature_teamlead', 'TEXT');
        await addColumn(table, 'name_teamlead', 'TEXT');
        await addColumn(table, 'date_teamlead', 'TEXT');
        await addColumn(table, 'comment_production', 'TEXT');
        await addColumn(table, 'so_luong_ipo', 'NUMERIC');
        await addColumn(table, 'inspected_qty', 'NUMERIC');
        await addColumn(table, 'passed_qty', 'NUMERIC');
        await addColumn(table, 'failed_qty', 'NUMERIC');
        await addColumn(table, 'dvt', 'TEXT');
        await addColumn(table, 'headcode', 'TEXT');
        await addColumn(table, 'responsible_person', 'TEXT');
        await addColumn(table, 'workshop', 'TEXT');
        await addColumn(table, 'stage', 'TEXT');
        await addColumn(table, 'ma_nha_may', 'TEXT');
        await addColumn(table, 'qty_total', 'NUMERIC');
        await addColumn(table, 'qty_pass', 'NUMERIC');
        await addColumn(table, 'qty_fail', 'NUMERIC');
        await addColumn(table, 'type', 'TEXT');
        await addColumn(table, 'sl_ipo', 'NUMERIC');
        await addColumn(table, 'production_comment', 'TEXT');
        await addColumn(table, 'floor_plan_id', 'TEXT');
        await addColumn(table, 'coord_x', 'NUMERIC');
        await addColumn(table, 'coord_y', 'NUMERIC');
        await addColumn(table, 'po_number', 'TEXT');
        await addColumn(table, 'supplier', 'TEXT');
        await addColumn(table, 'inspector', 'TEXT');
        await addColumn(table, 'score', 'TEXT');
        await addColumn(table, 'summary', 'TEXT');
        await addColumn(table, 'materials_json', 'TEXT');
        await addColumn(table, 'delivery_images_json', 'TEXT');
        await addColumn(table, 'report_images_json', 'TEXT');
        await addColumn(table, 'date', 'TEXT');
        await addColumn(table, 'supporting_docs_json', 'TEXT');
        await addColumn(table, 'sub_stage', 'TEXT');
    }

    // 7.5 Centralized inspections table
    try {
      await ensureTable('inspections', `
        CREATE TABLE IF NOT EXISTS "${schema}"."inspections" (
            "id" TEXT PRIMARY KEY,
            "type" TEXT,
            "ma_ct" TEXT,
            "ten_ct" TEXT,
            "ma_nha_may" TEXT,
            "ten_hang_muc" TEXT,
            "workshop" TEXT,
            "status" TEXT,
            "score" DOUBLE PRECISION DEFAULT 0,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_by" TEXT,
            "headcode" TEXT,
            "stage" TEXT,
            "inspected_qty" NUMERIC,
            "passed_qty" NUMERIC,
            "failed_qty" NUMERIC,
            "so_luong_ipo" NUMERIC,
            "priority" TEXT,
            "date" BIGINT
        );
      `);
      migrationLogs.push(`✅ Ensured table inspections exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create inspections:`, e.message);
      migrationLogs.push(`⚠️ Could not create inspections: ${e.message}`);
    }
    await addColumn('inspections', 'stage', 'TEXT');
    await addColumn('inspections', 'inspected_qty', 'NUMERIC');
    await addColumn('inspections', 'passed_qty', 'NUMERIC');
    await addColumn('inspections', 'failed_qty', 'NUMERIC');
    await addColumn('inspections', 'so_luong_ipo', 'NUMERIC');
    await addColumn('inspections', 'priority', 'TEXT');
    await addColumn('inspections', 'date', 'BIGINT');
    await addColumn('inspections', 'sub_stage', 'TEXT');
    await addColumn('inspections', 'export_summary', 'TEXT');
    await addColumn('inspections', 'export_unit', 'TEXT');
    await addColumn('inspections', 'inspection_location_type', 'TEXT');
    await addColumn('inspections', 'aatn_workshop', 'TEXT');
    await addColumn('forms_sqc_btp', 'inspection_location_type', 'TEXT');
    await addColumn('forms_sqc_btp', 'aatn_workshop', 'TEXT');
    await addColumn('forms_sqc_tp', 'inspection_location_type', 'TEXT');
    await addColumn('forms_sqc_tp', 'aatn_workshop', 'TEXT');

    // Create highly optimized indices for inspections table to speed up dashboard reporting & fast M05 export
    try {
      await ensureIndex('idx_inspections_status', `CREATE INDEX IF NOT EXISTS "idx_inspections_status" ON "${schema}"."inspections" ("status");`);
      await ensureIndex('idx_inspections_type', `CREATE INDEX IF NOT EXISTS "idx_inspections_type" ON "${schema}"."inspections" ("type");`);
      await ensureIndex('idx_inspections_workshop', `CREATE INDEX IF NOT EXISTS "idx_inspections_workshop" ON "${schema}"."inspections" ("workshop");`);
      await ensureIndex('idx_inspections_ma_ct', `CREATE INDEX IF NOT EXISTS "idx_inspections_ma_ct" ON "${schema}"."inspections" ("ma_ct");`);
      await ensureIndex('idx_inspections_created_at', `CREATE INDEX IF NOT EXISTS "idx_inspections_created_at" ON "${schema}"."inspections" ("created_at");`);
      await ensureIndex('idx_inspections_created_by', `CREATE INDEX IF NOT EXISTS "idx_inspections_created_by" ON "${schema}"."inspections" ("created_by");`);
      await ensureIndex('idx_inspections_priority', `CREATE INDEX IF NOT EXISTS "idx_inspections_priority" ON "${schema}"."inspections" ("priority");`);
      await ensureIndex('idx_inspections_effective_ts', `
        CREATE INDEX IF NOT EXISTS "idx_inspections_effective_ts"
        ON "${schema}"."inspections" ((COALESCE(NULLIF("date", 0), "created_at")) DESC NULLS LAST, "created_at" DESC NULLS LAST)
        WHERE COALESCE(UPPER("status"), '') <> 'DELETED';
      `);
      if (!existingProcs.has('try_parse_jsonb')) {
        await query(`
          CREATE OR REPLACE FUNCTION "${schema}".try_parse_jsonb(txt TEXT)
          RETURNS JSONB
          LANGUAGE plpgsql
          IMMUTABLE
          AS $$
          BEGIN
            IF txt IS NULL OR BTRIM(txt) = '' THEN
              RETURN NULL;
            END IF;
            RETURN txt::jsonb;
          EXCEPTION WHEN OTHERS THEN
            RETURN NULL;
          END;
          $$;
        `);
        existingProcs.add('try_parse_jsonb');
      }
      migrationLogs.push(`✅ Created performance indices & export helpers for table inspections in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create index on inspections:`, e.message);
      migrationLogs.push(`⚠️ Could not create index on inspections: ${e.message}`);
    }

    // 8. Defect Library
    try {
      await ensureTable('defect_library', `
        CREATE TABLE IF NOT EXISTS "${schema}"."defect_library" (
            "id" TEXT PRIMARY KEY,
            "defect_code" TEXT UNIQUE,
            "name" TEXT NOT NULL,
            "stage" TEXT,
            "category" TEXT,
            "description" TEXT,
            "severity" TEXT DEFAULT 'MINOR',
            "suggested_action" TEXT,
            "created_by" TEXT,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table defect_library exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create defect_library:`, e.message);
      migrationLogs.push(`⚠️ Could not create defect_library: ${e.message}`);
    }

    // 9. Floor Plans & Pins
    try {
      await ensureTable('floor_plans', `
        CREATE TABLE IF NOT EXISTS "${schema}"."floor_plans" (
            "id" TEXT PRIMARY KEY,
            "project_id" TEXT NOT NULL,
            "name" TEXT NOT NULL,
            "image_url" TEXT,
            "version" TEXT,
            "status" TEXT,
            "file_name" TEXT,
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table floor_plans exists in ${schema}`);
      await ensureTable('layout_pins', `
        CREATE TABLE IF NOT EXISTS "${schema}"."layout_pins" (
            "id" TEXT PRIMARY KEY,
            "floor_plan_id" TEXT NOT NULL,
            "inspection_id" TEXT,
            "x" NUMERIC,
            "y" NUMERIC,
            "label" TEXT,
            "status" TEXT,
            "type" TEXT,
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table layout_pins exists in ${schema}`);
      await addColumn('layout_pins', 'label', 'TEXT');
      await addColumn('layout_pins', 'inspection_id', 'TEXT');
      await addColumn('layout_pins', 'status', 'TEXT');
    } catch (e: any) {
      console.warn(`⚠️ Could not create floor_plans/pins:`, e.message);
      migrationLogs.push(`⚠️ Could not create floor_plans/pins: ${e.message}`);
    }

    // 10. Workshops & Templates
    try {
      await ensureTable('workshops', `
        CREATE TABLE IF NOT EXISTS "${schema}"."workshops" (
            "id" TEXT PRIMARY KEY,
            "name" TEXT NOT NULL,
            "location" TEXT,
            "manager" TEXT,
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table workshops exists in ${schema}`);
      await ensureTable('templates', `
        CREATE TABLE IF NOT EXISTS "${schema}"."templates" (
            "id" TEXT PRIMARY KEY,
            "items_json" TEXT,
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table templates exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create workshops/templates:`, e.message);
      migrationLogs.push(`⚠️ Could not create workshops/templates: ${e.message}`);
    }

    // 11. Roles (QMS App Specific Roles Table to avoid colliding with platform roles)
    try {
      await ensureTable('qms_roles', `
        CREATE TABLE IF NOT EXISTS "${schema}"."qms_roles" (
            "id" TEXT PRIMARY KEY,
            "name" TEXT UNIQUE NOT NULL,
            "permissions" TEXT,
            "description" TEXT,
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table qms_roles exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create qms_roles:`, e.message);
      migrationLogs.push(`⚠️ Could not create qms_roles: ${e.message}`);
    }

    // 12. Procedures (ISO)
    try {
      await ensureTable('procedures', `
        CREATE TABLE IF NOT EXISTS "${schema}"."procedures" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "title" TEXT NOT NULL,
            "content" TEXT,
            "category" TEXT,
            "version" TEXT,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table procedures exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create procedures:`, e.message);
      migrationLogs.push(`⚠️ Could not create procedures: ${e.message}`);
    }

    // 13. Other Core Tables
    try {
      await ensureTable('suppliers', `
        CREATE TABLE IF NOT EXISTS "${schema}"."suppliers" (
            "id" TEXT PRIMARY KEY,
            "code" TEXT UNIQUE,
            "name" TEXT,
            "address" TEXT,
            "contact_person" TEXT,
            "phone" TEXT,
            "email" TEXT,
            "category" TEXT,
            "status" TEXT DEFAULT 'ACTIVE',
            "data" TEXT,
            "updated_at" BIGINT,
            "deleted_at" BIGINT
        );
      `);
      migrationLogs.push(`✅ Ensured table suppliers exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create suppliers:`, e.message);
      migrationLogs.push(`⚠️ Could not create suppliers: ${e.message}`);
    }
    await addColumn('suppliers', 'deleted_at', 'BIGINT');
    await addColumn('suppliers', 'version', 'INTEGER DEFAULT 1');

    try {
      await ensureTable('projects', `
        CREATE TABLE IF NOT EXISTS "${schema}"."projects" (
            "id" TEXT PRIMARY KEY,
            "code" TEXT UNIQUE,
            "name" TEXT,
            "ma_ct" TEXT,
            "ten_ct" TEXT,
            "status" TEXT,
            "start_date" TEXT,
            "end_date" TEXT,
            "startDate" TEXT,
            "endDate" TEXT,
            "pm" TEXT,
            "pc" TEXT,
            "qa" TEXT,
            "progress" NUMERIC,
            "thumbnail" TEXT,
            "description" TEXT,
            "location" TEXT,
            "images_json" TEXT,
            "deleted_at" BIGINT
        );
      `);
      migrationLogs.push(`✅ Ensured table projects exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create projects:`, e.message);
      migrationLogs.push(`⚠️ Could not create projects: ${e.message}`);
    }
    await addColumn('projects', 'deleted_at', 'BIGINT');
    await addColumn('projects', 'start_date', 'TEXT');
    await addColumn('projects', 'end_date', 'TEXT');
    await addColumn('projects', 'startDate', 'TEXT');
    await addColumn('projects', 'endDate', 'TEXT');

    // 13.5 Project Documents
    try {
      await ensureTable('project_documents', `
        CREATE TABLE IF NOT EXISTS "${schema}"."project_documents" (
            "id" TEXT PRIMARY KEY,
            "project_id" TEXT,
            "ma_ct" TEXT,
            "name" TEXT,
            "version" TEXT,
            "issue_date" TEXT,
            "update_date" TEXT,
            "file_url" TEXT,
            "description" TEXT,
            "created_by" TEXT,
            "created_at" BIGINT,
            "updated_at" BIGINT,
            "deleted_at" BIGINT,
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table project_documents exists in ${schema}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not create project_documents:`, e.message);
      migrationLogs.push(`⚠️ Could not create project_documents: ${e.message}`);
    }

    // 14. IPO Drawing List & Details
    try {
      await ensureTable('ipo_details', `
        CREATE TABLE IF NOT EXISTS "${schema}"."ipo_details" (
            "id" TEXT PRIMARY KEY,
            "id_factory_order" TEXT UNIQUE NOT NULL,
            "implementation_date" BIGINT,
            "history_summary" TEXT,
            "material_history" TEXT,
            "sample_history" TEXT,
            "last_analysis_at" BIGINT,
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table ipo_details exists in ${schema}`);
      await addColumn('ipo_details', 'implementation_date', 'BIGINT');
      
      await ensureTable('ipo_drawing_list', `
        CREATE TABLE IF NOT EXISTS "${schema}"."ipo_drawing_list" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "id_factory_order" TEXT NOT NULL,
            "drawing_name" TEXT,
            "version" TEXT,
            "file_url" TEXT,
            "revision_notes" TEXT,
            "page_count" INTEGER,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_by" TEXT,
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table ipo_drawing_list exists in ${schema}`);

      await ensureTable('ipo_material_history', `
        CREATE TABLE IF NOT EXISTS "${schema}"."ipo_material_history" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "id_factory_order" TEXT NOT NULL,
            "material_name" TEXT,
            "specification" TEXT,
            "version" TEXT,
            "drawing_ref" TEXT,
            "file_url" TEXT,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_by" TEXT,
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table ipo_material_history exists in ${schema}`);
      await addColumn('ipo_material_history', 'file_url', 'TEXT');

      await ensureTable('ipo_sample_history', `
        CREATE TABLE IF NOT EXISTS "${schema}"."ipo_sample_history" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            "id_factory_order" TEXT NOT NULL,
            "sample_name" TEXT,
            "status" TEXT,
            "version" TEXT,
            "file_url" TEXT,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_by" TEXT,
            "data" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table ipo_sample_history exists in ${schema}`);
      await addColumn('ipo_sample_history', 'file_url', 'TEXT');
    } catch (e: any) {
      console.warn(`⚠️ Could not create ipo tables:`, e.message);
      migrationLogs.push(`⚠️ Could not create ipo tables: ${e.message}`);
    }

    // Tối ưu hóa Database: Giải pháp 2 (Sử dụng View cho projects)
    try {
      const currentKind = existingViews.get('ipo_projects_mv');
      if (currentKind === 'm') {
        await query(`DROP MATERIALIZED VIEW "${schema}"."ipo_projects_mv"`);
        console.log(`✅ Safely dropped existing Materialized View ipo_projects_mv in ${schema}`);
      }
      if (currentKind !== 'v') {
        await query(`
          CREATE OR REPLACE VIEW "${schema}"."ipo_projects_mv" AS
          SELECT 
              "Ma_Tender" as ma_ct,
              MAX("Project_name") as name
          FROM "${schema}"."ipo"
          WHERE "Ma_Tender" IS NOT NULL AND "Ma_Tender" != ''
          GROUP BY "Ma_Tender";
        `);
        existingViews.set('ipo_projects_mv', 'v');
      }
      migrationLogs.push(`✅ Ensured View ipo_projects_mv exists in ${schema}`);
    } catch (mvErr: any) {
      console.warn(`⚠️ Could not create ipo_projects_mv View:`, mvErr.message);
      migrationLogs.push(`⚠️ Could not create ipo_projects_mv View: ${mvErr.message}`);
    }

    // --- DEPARTMENTS TABLE ---
    try {
      await ensureTable('departments', `
        CREATE TABLE IF NOT EXISTS "${schema}"."departments" (
            "id" TEXT PRIMARY KEY,
            "name" TEXT UNIQUE NOT NULL,
            "divisions" TEXT NOT NULL DEFAULT '[]',
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table departments exists in ${schema}`);

      const deptsCheck = await query(`SELECT EXISTS (SELECT 1 FROM "${schema}"."departments" LIMIT 1) AS has_rows`);
      if (!deptsCheck.rows[0]?.has_rows) {
        const defaultDepts = [
          { id: 'dept_qaqc', name: 'Phòng QAQC', divisions: JSON.stringify(['QA', 'QC']) },
          { id: 'dept_sx', name: 'Phòng Sản xuất', divisions: JSON.stringify(['Xưởng Mộc', 'Xưởng Sơn', 'Xưởng Lắp Ráp']) },
          { id: 'dept_vt', name: 'Phòng Vật tư', divisions: JSON.stringify(['Thu Mua', 'Quản Lý Kho']) },
          { id: 'dept_sd', name: 'Phòng SD', divisions: JSON.stringify(['Shop Drawing', 'Thiết Kế']) },
          { id: 'dept_kh', name: 'Phòng Kế hoạch', divisions: JSON.stringify(['BP PC', 'BP PM']) }
        ];

        for (const d of defaultDepts) {
          await query(
            `INSERT INTO "${schema}"."departments" (id, name, divisions) VALUES ($1, $2, $3)`,
            [d.id, d.name, d.divisions]
          );
        }
        migrationLogs.push(`🌱 Seeded default departments in ${schema}`);
      }
    } catch (deptErr: any) {
      console.warn(`⚠️ Could not create departments table:`, deptErr.message);
      migrationLogs.push(`⚠️ Could not create departments table: ${deptErr.message}`);
    }

    // --- DIVISIONS TABLE ---
    try {
      await ensureTable('divisions', `
        CREATE TABLE IF NOT EXISTS "${schema}"."divisions" (
            "id" TEXT PRIMARY KEY,
            "name" TEXT NOT NULL,
            "department_id" TEXT NOT NULL,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table divisions exists in ${schema}`);
    } catch (divErr: any) {
      console.warn(`⚠️ Could not create divisions table:`, divErr.message);
      migrationLogs.push(`⚠️ Could not create divisions table: ${divErr.message}`);
    }

    // --- TEAMS TABLE ---
    try {
      await ensureTable('teams', `
        CREATE TABLE IF NOT EXISTS "${schema}"."teams" (
            "id" TEXT PRIMARY KEY,
            "name" TEXT NOT NULL,
            "division_id" TEXT NOT NULL,
            "leader_id" TEXT,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured table teams exists in ${schema}`);
    } catch (teamErr: any) {
      console.warn(`⚠️ Could not create teams table:`, teamErr.message);
      migrationLogs.push(`⚠️ Could not create teams table: ${teamErr.message}`);
    }

    try {
      await ensureTable('tool_catalogs', `
        CREATE TABLE IF NOT EXISTS "${schema}"."tool_catalogs" (
            "id" TEXT PRIMARY KEY,
            "code" TEXT UNIQUE NOT NULL,
            "name" TEXT NOT NULL,
            "type" TEXT,
            "specifications" TEXT,
            "manual_markdown" TEXT,
            "manual_pdf_url" TEXT,
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_by" TEXT
        );
      `);
      await ensureTable('tool_assets', `
        CREATE TABLE IF NOT EXISTS "${schema}"."tool_assets" (
            "id" TEXT PRIMARY KEY,
            "catalog_id" TEXT NOT NULL,
            "asset_code" TEXT UNIQUE NOT NULL,
            "serial_number" TEXT,
            "current_user_id" TEXT,
            "next_calibration_date" BIGINT,
            "status" TEXT NOT NULL DEFAULT 'AVAILABLE',
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "created_by" TEXT
        );
      `);
      await ensureTable('tool_transfers', `
        CREATE TABLE IF NOT EXISTS "${schema}"."tool_transfers" (
            "id" TEXT PRIMARY KEY,
            "tool_asset_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
            "from_user_id" TEXT,
            "to_user_id" TEXT NOT NULL,
            "status" TEXT NOT NULL DEFAULT 'PENDING',
            "request_date" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "receiver_confirm_date" BIGINT,
            "receiver_signature" TEXT,
            "receiver_image" TEXT,
            "manager_approve_date" BIGINT,
            "manager_signature" TEXT,
            "notes" TEXT
        );
      `);
      await ensureTable('tool_calibrations', `
        CREATE TABLE IF NOT EXISTS "${schema}"."tool_calibrations" (
            "id" TEXT PRIMARY KEY,
            "tool_asset_id" TEXT NOT NULL,
            "request_date" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "requested_by" TEXT NOT NULL,
            "status" TEXT NOT NULL DEFAULT 'PENDING',
            "calibration_date" BIGINT,
            "next_calibration_date" BIGINT,
            "certificate_url" TEXT,
            "approved_by" TEXT,
            "notes" TEXT
        );
      `);
      migrationLogs.push(`✅ Ensured table tools exists in ${schema}`);

      try {
        const transCols = await getExistingColumns('tool_transfers');
        if (transCols.includes('tool_id') && !transCols.includes('tool_asset_id') && !transCols.includes('tool_asset_ids')) {
          await query(`ALTER TABLE "${schema}"."tool_transfers" RENAME COLUMN "tool_id" TO "tool_asset_id"`);
        }
      } catch(e) {}
      
      try {
        const calibCols = await getExistingColumns('tool_calibrations');
        if (calibCols.includes('tool_id') && !calibCols.includes('tool_asset_id')) {
          await query(`ALTER TABLE "${schema}"."tool_calibrations" RENAME COLUMN "tool_id" TO "tool_asset_id"`);
        } else if (!calibCols.includes('tool_asset_id')) {
          await query(`ALTER TABLE "${schema}"."tool_calibrations" ADD COLUMN IF NOT EXISTS "tool_asset_id" TEXT`);
        }
      } catch (alterError) {
        try {
            await query(`ALTER TABLE "${schema}"."tool_calibrations" ADD COLUMN IF NOT EXISTS "tool_asset_id" TEXT`);
        } catch(e) {}
      }

      // Convert tool_asset_id to tool_asset_ids JSONB array for multiple assets
      try {
        const transCols = await getExistingColumns('tool_transfers');
        if (!transCols.includes('tool_asset_ids')) {
          await query(`ALTER TABLE "${schema}"."tool_transfers" ADD COLUMN "tool_asset_ids" JSONB NOT NULL DEFAULT '[]'::jsonb`);
          await query(`UPDATE "${schema}"."tool_transfers" SET "tool_asset_ids" = jsonb_build_array("tool_asset_id") WHERE "tool_asset_id" IS NOT NULL`);
          if (transCols.includes('tool_asset_id')) {
            await query(`ALTER TABLE "${schema}"."tool_transfers" DROP COLUMN "tool_asset_id"`);
          }
        }
      } catch (e) {}

      const toolsCheck = await query(`SELECT EXISTS (SELECT 1 FROM "${schema}"."tool_catalogs" LIMIT 1) AS has_rows`);
      if (!toolsCheck.rows[0]?.has_rows) {
        const defaultTools = [
          { id: 'CAT_001', code: 'TC-35M', name: 'Thước cuộn 3.5m', type: 'Đo lường', specifications: 'Thước cuộn loại 3.5m' },
          { id: 'CAT_002', code: 'TC-50M', name: 'Thước cuộn 5.0m', type: 'Đo lường', specifications: 'Thước cuộn loại 5.0m' },
          { id: 'CAT_003', code: 'TK-200MM', name: 'Thước kẹp điện tử 200mm', type: 'Đo lường', specifications: 'Thước kẹp điện tử, độ chính xác cao' },
          { id: 'CAT_004', code: 'MDAM-01', name: 'Máy đo độ ẩm gỗ có kim', type: 'Đo lường', specifications: 'Đo độ ẩm gỗ chuyên sâu' }
        ];

        for (const t of defaultTools) {
          await query(
            `INSERT INTO "${schema}"."tool_catalogs" (id, code, name, type, specifications, created_by) VALUES ($1, $2, $3, $4, $5, 'SYSTEM') ON CONFLICT (id) DO NOTHING`,
            [t.id, t.code, t.name, t.type, t.specifications]
          );
        }
        migrationLogs.push(`🌱 Seeded default tool catalogs in ${schema}`);
      }
    } catch (toolErr: any) {
      console.warn(`⚠️ Could not create tools tables:`, toolErr.message);
      migrationLogs.push(`⚠️ Could not create tools tables: ${toolErr.message}`);
    }

    // --- SUBCONTRACTOR QC BOOKING & INSPECTION TABLES ---
    try {
      await ensureTable('subcontractor_bookings', `
        CREATE TABLE IF NOT EXISTS "${schema}"."subcontractor_bookings" (
            "id" TEXT PRIMARY KEY,
            "booking_code" TEXT UNIQUE NOT NULL,
            "po_id" TEXT,
            "po_number" TEXT NOT NULL,
            "supplier_id" TEXT,
            "supplier_name" TEXT NOT NULL,
            "requester_id" TEXT,
            "requester_name" TEXT NOT NULL,
            "location_address" TEXT NOT NULL,
            "contact_person" TEXT NOT NULL,
            "contact_phone" TEXT NOT NULL,
            "requested_date" BIGINT NOT NULL,
            "assigned_qc_id" TEXT,
            "assigned_qc_name" TEXT,
            "status" TEXT NOT NULL DEFAULT 'PENDING',
            "notes" TEXT,
            "items_json" TEXT DEFAULT '[]',
            "documents_json" TEXT DEFAULT '{}',
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "version" INT DEFAULT 1,
            "deleted_at" BIGINT
        );
      `);
      await addColumn('subcontractor_bookings', 'deleted_at', 'BIGINT');
      await addColumn('subcontractor_bookings', 'documents_json', "TEXT DEFAULT '{}'");
      await addColumn('subcontractor_bookings', 'sqc_type', "TEXT DEFAULT 'SQC_BTP'");
      await addColumn('subcontractor_bookings', 'data', "JSONB DEFAULT '{}'::jsonb");
      await ensureTable('subcontractor_inspections', `
        CREATE TABLE IF NOT EXISTS "${schema}"."subcontractor_inspections" (
            "id" TEXT PRIMARY KEY,
            "booking_id" TEXT NOT NULL,
            "booking_code" TEXT NOT NULL,
            "qc_user_id" TEXT NOT NULL,
            "qc_user_name" TEXT NOT NULL,
            "inspection_result" TEXT NOT NULL,
            "vendor_representative_name" TEXT NOT NULL,
            "vendor_signature_url" TEXT,
            "qc_signature_url" TEXT,
            "inspection_items_json" TEXT DEFAULT '[]',
            "defect_summary" TEXT,
            "images_json" TEXT DEFAULT '[]',
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
            "updated_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      await ensureTable('subcontractor_reinspection_costs', `
        CREATE TABLE IF NOT EXISTS "${schema}"."subcontractor_reinspection_costs" (
            "id" TEXT PRIMARY KEY,
            "ncr_id" TEXT,
            "booking_id" TEXT NOT NULL,
            "booking_code" TEXT,
            "subcontractor_name" TEXT NOT NULL,
            "reinspection_count" INT DEFAULT 1,
            "travel_cost" NUMERIC DEFAULT 0,
            "qc_labor_hours" NUMERIC DEFAULT 0,
            "qc_labor_rate" NUMERIC DEFAULT 250000,
            "total_penalty_cost" NUMERIC DEFAULT 0,
            "status" TEXT DEFAULT 'PENDING_DEDUCTION',
            "created_at" BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured subcontractor booking & inspection tables exist in ${schema}`);
    } catch (subErr: any) {
      console.warn(`⚠️ Could not create subcontractor booking tables:`, subErr.message);
      migrationLogs.push(`⚠️ Could not create subcontractor booking tables: ${subErr.message}`);
    }

    // --- PHASE 2 SOFT DELETE (deleted_at) & OPTIMISTIC LOCKING (version) COLUMNS ---
    const softDeleteTables = [
      'inspections',
      'defect_library',
      'floor_plans',
      'workshops',
      'qms_roles',
      'ipo_sample_history',
      'departments',
      'divisions',
      'teams',
      'tool_catalogs',
      'tool_assets',
      'subcontractor_bookings',
    ];
    for (const tbl of softDeleteTables) {
      await addColumn(tbl, 'deleted_at', 'BIGINT');
    }

    const FORM_TABLES = [
      'forms_iqc',
      'forms_sqc_vt',
      'forms_sqc_btp',
      'forms_sqc_tp',
      'forms_sqc_mat',
      'forms_fsr',
      'forms_step',
      'forms_fqc',
      'forms_spr',
      'forms_site',
    ];
    const versionedTables = [
      'inspections',
      'ncrs',
      'projects',
      'suppliers',
      'users',
      'tool_catalogs',
      'tool_assets',
      ...FORM_TABLES,
    ];
    for (const tbl of versionedTables) {
      await addColumn(tbl, 'version', 'INT DEFAULT 1');
    }

    // --- PHASE 3: DEDICATED TRACEABILITY INDEX TABLE (Mã NM / PO / PR) ---
    try {
      const existingTraceCols = new Set(existingTables.has('inspection_traceability_index') ? await getExistingColumns('inspection_traceability_index') : []);
      if (existingTraceCols.size > 0 && (!existingTraceCols.has('code_type') || !existingTraceCols.has('code_norm'))) {
        await query(`DROP TABLE IF EXISTS "${schema}"."inspection_traceability_index";`);
        existingTables.delete('inspection_traceability_index');
        delete existingColumnsCache['inspection_traceability_index'];
        migrationLogs.push(`♻️ Replaced legacy inspection_traceability_index schema in ${schema}`);
      }

      await ensureTable('inspection_traceability_index', `
        CREATE TABLE IF NOT EXISTS "${schema}"."inspection_traceability_index" (
          "id" TEXT PRIMARY KEY,
          "inspection_id" TEXT NOT NULL,
          "code_type" TEXT NOT NULL,
          "code_value" TEXT NOT NULL,
          "code_norm" TEXT NOT NULL,
          "inspection_type" TEXT,
          "status" TEXT,
          "ma_ct" TEXT,
          "ten_ct" TEXT,
          "ma_nha_may" TEXT,
          "headcode" TEXT,
          "po_number" TEXT,
          "pr_number" TEXT,
          "ten_hang_muc" TEXT,
          "workshop" TEXT,
          "supplier" TEXT,
          "inspector_name" TEXT,
          "inspection_date" TEXT,
          "score" NUMERIC,
          "inspected_qty" NUMERIC,
          "passed_qty" NUMERIC,
          "failed_qty" NUMERIC,
          "summary" TEXT,
          "booking_id" TEXT,
          "booking_code" TEXT,
          "created_at" BIGINT,
          "updated_at" BIGINT,
          "deleted_at" BIGINT
        );
      `);
      await addColumn('inspection_traceability_index', 'code_type', 'TEXT');
      await addColumn('inspection_traceability_index', 'code_value', 'TEXT');
      await addColumn('inspection_traceability_index', 'code_norm', 'TEXT');
      await addColumn('inspection_traceability_index', 'inspection_type', 'TEXT');
      await addColumn('inspection_traceability_index', 'ma_nha_may', 'TEXT');
      await addColumn('inspection_traceability_index', 'headcode', 'TEXT');
      await addColumn('inspection_traceability_index', 'po_number', 'TEXT');
      await addColumn('inspection_traceability_index', 'pr_number', 'TEXT');
      await addColumn('inspection_traceability_index', 'inspector_name', 'TEXT');
      await addColumn('inspection_traceability_index', 'summary', 'TEXT');
      await ensureIndex('idx_trace_idx_code_norm', `CREATE INDEX IF NOT EXISTS "idx_trace_idx_code_norm" ON "${schema}"."inspection_traceability_index" ("code_norm", "deleted_at");`);
      await ensureIndex('idx_trace_idx_insp_id', `CREATE INDEX IF NOT EXISTS "idx_trace_idx_insp_id" ON "${schema}"."inspection_traceability_index" ("inspection_id", "deleted_at");`);
      await ensureIndex('idx_trace_idx_type_norm', `CREATE INDEX IF NOT EXISTS "idx_trace_idx_type_norm" ON "${schema}"."inspection_traceability_index" ("code_type", "code_norm");`);

      migrationLogs.push(`✅ Ensured inspection_traceability_index & B-Tree indexes exist in ${schema}`);
    } catch (traceErr: any) {
      console.warn(`⚠️ Could not setup inspection_traceability_index:`, traceErr?.message);
      migrationLogs.push(`⚠️ inspection_traceability_index setup warning: ${traceErr?.message}`);
    }

    // --- PASSWORD RESETS (M00 OTP) ---
    try {
      await ensureTable('password_resets', `
        CREATE TABLE IF NOT EXISTS "${schema}"."password_resets" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "email" TEXT NOT NULL,
          "code" TEXT NOT NULL,
          "expires_at" BIGINT NOT NULL,
          "created_at" BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
          "used_at" BIGINT
        );
      `);
      await ensureIndex('idx_password_resets_email_code', `CREATE INDEX IF NOT EXISTS "idx_password_resets_email_code" ON "${schema}"."password_resets" ("email", "code", "used_at");`);
      migrationLogs.push(`✅ Ensured password_resets table exists in ${schema}`);
    } catch (pwErr: any) {
      console.warn(`⚠️ Could not setup password_resets:`, pwErr?.message);
      migrationLogs.push(`⚠️ password_resets setup warning: ${pwErr?.message}`);
    }

    // --- STORAGE DRIVE MAP (Legacy temporary /api/storage/files/* -> Google Drive fileId) ---
    try {
      await ensureTable('storage_drive_map', `
        CREATE TABLE IF NOT EXISTS "${schema}"."storage_drive_map" (
          "storage_key" TEXT PRIMARY KEY,
          "drive_file_id" TEXT NOT NULL,
          "mime_type" TEXT,
          "source_origin" TEXT,
          "migrated_at" BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
        );
      `);
      migrationLogs.push(`✅ Ensured storage_drive_map table exists in ${schema}`);
    } catch (sdErr: any) {
      console.warn(`⚠️ Could not setup storage_drive_map:`, sdErr?.message);
      migrationLogs.push(`⚠️ storage_drive_map setup warning: ${sdErr?.message}`);
    }

    // --- NORMALIZE LEGACY SUBMITTED -> PENDING (M05, one-time) ---
    if (!appliedMigrations.has('normalize_submitted_to_pending_v1')) {
      try {
        const ALL_M05_FORM_TABLES = [
          ...FORM_TABLES,
          'forms_pqc',
        ];
        let convertedTotal = 0;

        const idxConvert = await query(
          `UPDATE "${schema}"."inspections"
           SET status = 'PENDING',
               updated_at = (EXTRACT(EPOCH FROM NOW())::BIGINT)
           WHERE UPPER(BTRIM(COALESCE(status, ''))) = 'SUBMITTED'`
        );
        convertedTotal += idxConvert.rowCount || 0;

        for (const tbl of ALL_M05_FORM_TABLES) {
          try {
            await query(
              `UPDATE "${schema}"."${tbl}"
               SET status = 'PENDING',
                   data = CASE
                     WHEN "${schema}".try_parse_jsonb("data") IS NOT NULL
                          AND UPPER(BTRIM(COALESCE("${schema}".try_parse_jsonb("data")->>'status', ''))) = 'SUBMITTED'
                       THEN ("${schema}".try_parse_jsonb("data") || '{"status":"PENDING"}'::jsonb)::text
                     ELSE "data"
                   END
               WHERE UPPER(BTRIM(COALESCE(status, ''))) = 'SUBMITTED'
                  OR (
                    "${schema}".try_parse_jsonb("data") IS NOT NULL
                    AND UPPER(BTRIM(COALESCE("${schema}".try_parse_jsonb("data")->>'status', ''))) = 'SUBMITTED'
                  )`
            );
          } catch (tblErr: any) {
            console.warn(`⚠️ SUBMITTED->PENDING skip on ${tbl}:`, tblErr?.message);
          }
        }

        await query(
          `UPDATE "${schema}"."inspection_traceability_index"
           SET status = 'PENDING',
               updated_at = (EXTRACT(EPOCH FROM NOW())::BIGINT)
           WHERE UPPER(BTRIM(COALESCE(status, ''))) = 'SUBMITTED'`
        ).catch(() => {});

        if (convertedTotal > 0) {
          migrationLogs.push(`🔄 Converted ${convertedTotal} SUBMITTED inspections to PENDING across ${schema}`);
        }
        await markMigrationApplied('normalize_submitted_to_pending_v1', { convertedTotal });
      } catch (normErr: any) {
        console.warn(`⚠️ Could not normalize SUBMITTED -> PENDING:`, normErr?.message);
        migrationLogs.push(`⚠️ SUBMITTED -> PENDING warning: ${normErr?.message}`);
      }
    }

    // --- NORMALIZE L1-ONLY APPROVED -> VERIFIED (2-TIER FORMS, M05, one-time) ---
    if (!appliedMigrations.has('normalize_l1_approved_to_verified_v1')) {
      try {
        const TWO_TIER_M05_FORM_TABLES = [
        'forms_pqc',
        'forms_fqc',
        'forms_fsr',
        'forms_step',
        'forms_spr',
        'forms_sqc_vt',
        'forms_sqc_btp',
        'forms_sqc_tp',
        'forms_sqc_mat',
      ];
      const pool = await getPool();
      const client = await pool.connect();
      const normalizedIds: string[] = [];
      const nowEpoch = Math.floor(Date.now() / 1000);
      try {
        await client.query('BEGIN');
        for (const tbl of TWO_TIER_M05_FORM_TABLES) {
          const cols = await getExistingColumns(tbl);
          if (!cols.includes('signature_teamlead') || !cols.includes('signature_manager')) continue;
          const updRes = await client.query(
            `UPDATE "${schema}"."${tbl}"
             SET status = 'VERIFIED',
                 data = CASE
                   WHEN "${schema}".try_parse_jsonb("data") IS NOT NULL
                     THEN ("${schema}".try_parse_jsonb("data") || '{"status":"VERIFIED"}'::jsonb)::text
                   ELSE "data"
                 END
             WHERE deleted_at IS NULL
               AND UPPER(BTRIM(COALESCE(status, ''))) = 'APPROVED'
               AND NULLIF(BTRIM(COALESCE(signature_teamlead, '')), '') IS NOT NULL
               AND NULLIF(BTRIM(COALESCE(signature_manager, '')), '') IS NULL
               AND NOT (
                 "${schema}".try_parse_jsonb("data") IS NOT NULL
                 AND NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb("data")->>'managerSignature', '')), '') IS NOT NULL
               )
             RETURNING id`
          );
          for (const row of updRes.rows) {
            if (row?.id) normalizedIds.push(String(row.id));
          }
        }

        const uniqueIds = Array.from(new Set(normalizedIds));
        if (uniqueIds.length > 0) {
          await client.query(
            `UPDATE "${schema}"."inspections"
             SET status = 'VERIFIED',
                 updated_at = $2
             WHERE id = ANY($1::text[])
               AND deleted_at IS NULL
               AND UPPER(BTRIM(COALESCE(status, ''))) = 'APPROVED'`,
            [uniqueIds, nowEpoch]
          );

          await client.query(
            `UPDATE "${schema}"."inspection_traceability_index"
             SET status = 'VERIFIED',
                 updated_at = $2
             WHERE inspection_id = ANY($1::text[])
               AND UPPER(BTRIM(COALESCE(status, ''))) = 'APPROVED'`,
            [uniqueIds, nowEpoch]
          );

          await client.query(
            `INSERT INTO "${schema}"."audit_logs" (
               id, user_id, action, entity_type, entity_id, old_value, new_value, timestamp, ip_address, user_agent
             )
             SELECT
               gen_random_uuid(),
               'SYSTEM',
               'NORMALIZE_APPROVED_TO_VERIFIED',
               'inspection',
               t.insp_id,
               '{"status":"APPROVED"}'::jsonb,
               '{"status":"VERIFIED","note":"Chuẩn hóa phiếu 2 cấp chỉ có chữ ký L1 (chưa có chữ ký L2) từ APPROVED về VERIFIED"}'::jsonb,
               $2,
               NULL,
               'migrationService:normalize_l1_approved'
             FROM UNNEST($1::text[]) AS t(insp_id)`,
            [uniqueIds, nowEpoch]
          );
          migrationLogs.push(`🔄 Normalized ${uniqueIds.length} L1-only APPROVED two-tier inspections to VERIFIED in ${schema}`);
        }
        await client.query('COMMIT');
        await markMigrationApplied('normalize_l1_approved_to_verified_v1');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
      } catch (l1NormErr: any) {
        console.warn(`⚠️ Could not normalize L1-only APPROVED -> VERIFIED:`, l1NormErr?.message);
        migrationLogs.push(`⚠️ L1-only APPROVED -> VERIFIED warning: ${l1NormErr?.message}`);
      }
    }

    // M04: Idempotent deduplication of active suppliers + Partial Unique Index (runs once until uq_suppliers_norm_name_active is established)
    if (!appliedMigrations.has('dedup_suppliers_uq_v1') || !existingIndexes.has('uq_suppliers_norm_name_active')) {
      try {
        const pool = await getPool();
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`LOCK TABLE "${schema}"."suppliers" IN SHARE ROW EXCLUSIVE MODE`);

        const normExpr = `LOWER(TRIM(REGEXP_REPLACE(COALESCE("name", ''), '[[:space:]]+', ' ', 'g')))`;
        const dupGroupsRes = await client.query(`
          SELECT ${normExpr} AS norm_name
          FROM "${schema}"."suppliers"
          WHERE "deleted_at" IS NULL
            AND TRIM(COALESCE("name", '')) <> ''
          GROUP BY ${normExpr}
          HAVING COUNT(*) > 1
          ORDER BY norm_name ASC
        `);

        let mergedGroupCount = 0;
        let softDeletedCount = 0;
        const nowEpoch = Math.floor(Date.now() / 1000);

        for (const grp of dupGroupsRes.rows) {
          const normName = String(grp.norm_name || '');
          if (!normName) continue;

          const membersRes = await client.query(
            `SELECT id, code, name, address, contact_person, phone, email, category, status, data, updated_at, version
             FROM "${schema}"."suppliers"
             WHERE "deleted_at" IS NULL
               AND ${normExpr} = $1
             ORDER BY COALESCE("updated_at", 0) DESC, "id" DESC`,
            [normName]
          );

          if (membersRes.rows.length <= 1) continue;

          const rows = membersRes.rows;
          const winner = rows[0];
          const losers = rows.slice(1);
          const loserIds = losers.map((r: any) => String(r.id));

          const pickFirstNonEmpty = (field: string, fallback = ''): string => {
            for (const r of rows) {
              const val = String(r[field] ?? '').trim();
              if (val !== '') return val;
            }
            return fallback;
          };

          const cleanWinnerName = String(winner.name || '').trim().replace(/\s+/g, ' ');
          const mergedAddress = pickFirstNonEmpty('address', '');
          const mergedContact = pickFirstNonEmpty('contact_person', '');
          const mergedPhone = pickFirstNonEmpty('phone', '');
          const mergedEmail = pickFirstNonEmpty('email', '');
          const mergedCategory = pickFirstNonEmpty('category', 'Gia công ngoài');
          const mergedStatus = pickFirstNonEmpty('status', 'ACTIVE');
          const mergedData = pickFirstNonEmpty('data', '');
          const winnerCode = String(winner.code ?? '').trim();
          const mergedCode = winnerCode || pickFirstNonEmpty('code', '');
          const winnerUpdatedAt = Number(winner.updated_at || 0) || nowEpoch;

          // Relink subcontractor_bookings pointing to any redundant supplier IDs
          await client.query(
            `UPDATE "${schema}"."subcontractor_bookings"
             SET "supplier_id" = $1
             WHERE "supplier_id" = ANY($2::text[])`,
            [winner.id, loserIds]
          );

          // Soft-delete redundant duplicate rows before updating winner (prevents code conflicts)
          await client.query(
            `UPDATE "${schema}"."suppliers"
             SET "deleted_at" = $1,
                 "updated_at" = $1
             WHERE "id" = ANY($2::text[])
               AND "deleted_at" IS NULL`,
            [nowEpoch, loserIds]
          );

          const hasWinnerChanges =
            cleanWinnerName !== String(winner.name ?? '') ||
            mergedAddress !== String(winner.address ?? '') ||
            mergedContact !== String(winner.contact_person ?? '') ||
            mergedPhone !== String(winner.phone ?? '') ||
            mergedEmail !== String(winner.email ?? '') ||
            mergedCategory !== String(winner.category ?? '') ||
            mergedStatus !== String(winner.status ?? '') ||
            (mergedCode !== '' && mergedCode !== winnerCode) ||
            (mergedData !== '' && mergedData !== String(winner.data ?? ''));

          if (hasWinnerChanges) {
            await client.query(
              `UPDATE "${schema}"."suppliers"
               SET "name" = $1,
                   "code" = CASE WHEN TRIM(COALESCE("code", '')) = '' AND $2 <> '' THEN $2 ELSE "code" END,
                   "address" = $3,
                   "contact_person" = $4,
                   "phone" = $5,
                   "email" = $6,
                   "category" = $7,
                   "status" = $8,
                   "data" = CASE WHEN $9 <> '' THEN $9 ELSE "data" END,
                   "version" = COALESCE("version", 1) + 1,
                   "updated_at" = GREATEST(COALESCE("updated_at", 0), $10)
               WHERE "id" = $11`,
              [
                cleanWinnerName,
                mergedCode,
                mergedAddress,
                mergedContact,
                mergedPhone,
                mergedEmail,
                mergedCategory,
                mergedStatus,
                mergedData,
                nowEpoch,
                winner.id,
              ]
            );
          }

          await client.query(
            `INSERT INTO "${schema}"."audit_logs" (
               id, user_id, action, entity_type, entity_id, old_value, new_value, timestamp, ip_address, user_agent
             ) VALUES (
               gen_random_uuid(), 'SYSTEM', 'MERGE_DUPLICATE_SUPPLIERS', 'supplier', $1, $2::jsonb, $3::jsonb, $4, NULL, 'migrationService:deduplicate_suppliers'
             )`,
            [
              winner.id,
              JSON.stringify({
                normName,
                loserIds,
                losers: losers.map((l: any) => ({
                  id: l.id,
                  code: l.code,
                  name: l.name,
                  address: l.address,
                  contact_person: l.contact_person,
                  phone: l.phone,
                  email: l.email,
                  category: l.category,
                  status: l.status,
                  updated_at: l.updated_at,
                })),
              }),
              JSON.stringify({
                id: winner.id,
                code: mergedCode,
                name: cleanWinnerName,
                address: mergedAddress,
                contact_person: mergedContact,
                phone: mergedPhone,
                email: mergedEmail,
                category: mergedCategory,
                status: mergedStatus,
                updated_at: winnerUpdatedAt,
              }),
              nowEpoch,
            ]
          );

          mergedGroupCount++;
          softDeletedCount += loserIds.length;
        }

        await client.query(`
          CREATE UNIQUE INDEX IF NOT EXISTS "uq_suppliers_norm_name_active"
          ON "${schema}"."suppliers" ((${normExpr}))
          WHERE "deleted_at" IS NULL AND TRIM(COALESCE("name", '')) <> ''
        `);

        await client.query('COMMIT');
        existingIndexes.add('uq_suppliers_norm_name_active');
        await markMigrationApplied('dedup_suppliers_uq_v1', { mergedGroupCount, softDeletedCount });
        if (mergedGroupCount > 0) {
          migrationLogs.push(`♻️ Merged ${mergedGroupCount} duplicate supplier groups (soft-deleted ${softDeletedCount} redundant rows) in ${schema}`);
        }
        migrationLogs.push(`✅ Ensured uq_suppliers_norm_name_active partial unique index on ${schema}.suppliers`);
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
      } catch (supDupErr: any) {
        console.warn(`⚠️ Could not deduplicate suppliers / ensure unique index:`, supDupErr?.message);
        migrationLogs.push(`⚠️ Supplier deduplication warning: ${supDupErr?.message}`);
      }
    }

    // M03/M05 Integrity Guard: PostgreSQL BEFORE UPDATE trigger blocking cross-supplier / cross-booking / rolled-back SQC writes
    if (!appliedMigrations.has('subcontractor_booking_sqc_guard_trigger_v1')) {
      try {
        await query(`
          CREATE OR REPLACE FUNCTION "${schema}".norm_supplier_core(raw_text TEXT)
          RETURNS TEXT
          LANGUAGE plpgsql
          IMMUTABLE
          AS $$
          DECLARE
            cleaned TEXT;
            words TEXT[];
            base_words TEXT[] := '{}';
            core_words TEXT[] := '{}';
            w TEXT;
            stop_words TEXT[] := ARRAY[
              'cong','ty','cty','tnhh','cp','co','phan','mtv','tm','dv','sx','xd','xnk',
              'thuong','mai','dich','vu','san','xuat','xay','dung','nhap','khau',
              'ltd','inc','corp','jsc','company','viet','nam','vn'
            ];
            desc_words TEXT[] := ARRAY[
              'go','noi','that','ttnt','trang','tri','furniture','metal','do'
            ];
          BEGIN
            IF raw_text IS NULL OR BTRIM(raw_text) = '' THEN
              RETURN '';
            END IF;
            cleaned := LOWER(raw_text);
            cleaned := TRANSLATE(
              cleaned,
              'áàảãạăắằẳẵặâấầẩẫậéèẻẽẹêếềểễệíìỉĩịóòỏõọôốồổỗộơớờởỡợúùủũụưứừửữựýỳỷỹỵđ',
              'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd'
            );
            cleaned := REPLACE(cleaned, '&', ' va ');
            cleaned := REGEXP_REPLACE(cleaned, '[^a-z0-9]+', ' ', 'g');
            cleaned := BTRIM(REGEXP_REPLACE(cleaned, '[[:space:]]+', ' ', 'g'));
            IF cleaned = '' THEN
              RETURN '';
            END IF;
            words := STRING_TO_ARRAY(cleaned, ' ');
            FOREACH w IN ARRAY words LOOP
              IF w <> '' AND NOT (w = ANY(stop_words)) THEN
                base_words := ARRAY_APPEND(base_words, w);
              END IF;
            END LOOP;
            IF COALESCE(ARRAY_LENGTH(base_words, 1), 0) = 0 THEN
              base_words := words;
            END IF;
            FOREACH w IN ARRAY base_words LOOP
              IF w <> '' AND NOT (w = ANY(desc_words)) THEN
                core_words := ARRAY_APPEND(core_words, w);
              END IF;
            END LOOP;
            IF COALESCE(ARRAY_LENGTH(core_words, 1), 0) = 0 THEN
              core_words := base_words;
            END IF;
            RETURN ARRAY_TO_STRING(core_words, ' ');
          END;
          $$;
        `);

        await query(`
          CREATE OR REPLACE FUNCTION "${schema}".are_booking_sqc_suppliers_compatible(
            bk_name TEXT,
            bk_id TEXT,
            sqc_sup TEXT
          ) RETURNS BOOLEAN
          LANGUAGE plpgsql
          IMMUTABLE
          AS $$
          DECLARE
            raw_bk_id TEXT := LOWER(BTRIM(COALESCE(bk_id, '')));
            raw_sqc_sup TEXT := LOWER(BTRIM(COALESCE(sqc_sup, '')));
            core_a TEXT;
            core_b TEXT;
          BEGIN
            IF raw_sqc_sup = '' OR (BTRIM(COALESCE(bk_name, '')) = '' AND raw_bk_id = '') THEN
              RETURN FALSE;
            END IF;
            IF raw_bk_id <> '' AND raw_bk_id = raw_sqc_sup THEN
              RETURN TRUE;
            END IF;
            core_a := "${schema}".norm_supplier_core(bk_name);
            core_b := "${schema}".norm_supplier_core(sqc_sup);
            IF core_a = '' OR core_b = '' THEN
              RETURN FALSE;
            END IF;
            IF core_a = core_b THEN
              RETURN TRUE;
            END IF;
            IF LENGTH(REPLACE(core_b, ' ', '')) >= 3 AND POSITION((' ' || core_b || ' ') IN (' ' || core_a || ' ')) > 0 THEN
              RETURN TRUE;
            END IF;
            IF LENGTH(REPLACE(core_a, ' ', '')) >= 3 AND POSITION((' ' || core_a || ' ') IN (' ' || core_b || ' ')) > 0 THEN
              RETURN TRUE;
            END IF;
            RETURN FALSE;
          END;
          $$;
        `);

        await query(`
          CREATE OR REPLACE FUNCTION "${schema}".guard_subcontractor_booking_sqc_link()
          RETURNS TRIGGER
          LANGUAGE plpgsql
          AS $$
          DECLARE
            new_sqc_id TEXT;
            old_sqc_id TEXT;
            new_st TEXT := UPPER(COALESCE(NEW.status, ''));
            old_st TEXT := UPPER(COALESCE(OLD.status, ''));
            tbl TEXT;
            sqc_tables TEXT[] := ARRAY['forms_sqc_vt', 'forms_sqc_mat', 'forms_sqc_btp', 'forms_sqc_tp'];
            r_sup TEXT;
            r_nm TEXT;
            r_b_id TEXT;
            r_b_code TEXT;
            r_data TEXT;
            sqc_found BOOLEAN := FALSE;
            eff_b_id TEXT := '';
            eff_b_code TEXT := '';
            eff_sup TEXT := '';
          BEGIN
            IF NEW.deleted_at IS NOT NULL OR new_st = 'CANCELLED' THEN
              RETURN NEW;
            END IF;

            IF COALESCE(NEW.data->>'manualStatusOverride', 'false') = 'true' THEN
              RETURN NEW;
            END IF;

            new_sqc_id := NULLIF(BTRIM(COALESCE(NEW.data->>'lastSqcId', '')), '');
            old_sqc_id := NULLIF(BTRIM(COALESCE(OLD.data->>'lastSqcId', '')), '');

            IF new_sqc_id IS NULL THEN
              RETURN NEW;
            END IF;

            IF new_sqc_id IS NOT DISTINCT FROM old_sqc_id
               AND NOT (new_st IN ('COMPLETED', 'RETURNED_FOR_SUPPLEMENT') AND new_st IS DISTINCT FROM old_st) THEN
              RETURN NEW;
            END IF;

            FOREACH tbl IN ARRAY sqc_tables LOOP
              BEGIN
                EXECUTE format(
                  'SELECT supplier::text, ma_nha_may::text, booking_id::text, booking_code::text, data::text
                   FROM "${schema}".%I
                   WHERE id = $1 AND deleted_at IS NULL AND UPPER(COALESCE(status, '''')) <> ''DELETED''
                   LIMIT 1',
                  tbl
                )
                INTO r_sup, r_nm, r_b_id, r_b_code, r_data
                USING new_sqc_id;

                IF FOUND THEN
                  sqc_found := TRUE;
                  eff_b_id := COALESCE(
                    NULLIF(BTRIM(COALESCE(r_b_id, '')), ''),
                    CASE WHEN LEFT(LTRIM(COALESCE(r_data, '')), 1) = '{'
                      THEN COALESCE(NULLIF(BTRIM(r_data::jsonb->>'booking_id'), ''), NULLIF(BTRIM(r_data::jsonb->>'bookingId'), ''))
                      ELSE NULL END,
                    ''
                  );
                  eff_b_code := COALESCE(
                    NULLIF(BTRIM(COALESCE(r_b_code, '')), ''),
                    CASE WHEN LEFT(LTRIM(COALESCE(r_data, '')), 1) = '{'
                      THEN COALESCE(NULLIF(BTRIM(r_data::jsonb->>'booking_code'), ''), NULLIF(BTRIM(r_data::jsonb->>'bookingCode'), ''))
                      ELSE NULL END,
                    ''
                  );
                  eff_sup := COALESCE(
                    NULLIF(BTRIM(COALESCE(r_sup, '')), ''),
                    CASE WHEN LEFT(LTRIM(COALESCE(r_data, '')), 1) = '{'
                      THEN COALESCE(NULLIF(BTRIM(r_data::jsonb->>'supplierName'), ''), NULLIF(BTRIM(r_data::jsonb->>'supplier'), ''))
                      ELSE NULL END,
                    NULLIF(BTRIM(COALESCE(r_nm, '')), ''),
                    ''
                  );
                  EXIT;
                END IF;
              EXCEPTION WHEN OTHERS THEN
                -- Ignore missing table or column variance and continue scanning remaining SQC tables
                NULL;
              END;
            END LOOP;

            IF NOT sqc_found THEN
              BEGIN
                SELECT ma_nha_may::text, booking_id::text, booking_code::text
                INTO r_nm, r_b_id, r_b_code
                FROM "${schema}"."inspections"
                WHERE id = new_sqc_id
                  AND deleted_at IS NULL
                  AND UPPER(COALESCE(type, '')) LIKE 'SQC%'
                  AND UPPER(COALESCE(status, '')) <> 'DELETED'
                LIMIT 1;
                IF FOUND THEN
                  sqc_found := TRUE;
                  eff_b_id := BTRIM(COALESCE(r_b_id, ''));
                  eff_b_code := BTRIM(COALESCE(r_b_code, ''));
                  eff_sup := BTRIM(COALESCE(r_nm, ''));
                END IF;
              EXCEPTION WHEN OTHERS THEN
                NULL;
              END;
            END IF;

            IF sqc_found AND (eff_b_id <> '' OR eff_b_code <> '') THEN
              IF (eff_b_id <> '' AND eff_b_id = NEW.id)
                 OR (eff_b_code <> '' AND LOWER(eff_b_code) = LOWER(COALESCE(NEW.booking_code, ''))) THEN
                RETURN NEW;
              END IF;
              RAISE EXCEPTION 'CROSS_BOOKING_SQC_SYNC_BLOCKED: SQC % belongs to another booking (% / %)',
                new_sqc_id, eff_b_code, eff_b_id;
            END IF;

            IF new_sqc_id = NULLIF(BTRIM(COALESCE(OLD.data->>'rolledBackMismatchedSqcId', '')), '')
               OR (jsonb_typeof(OLD.data->'rolledBackMismatchedSqcIds') = 'array'
                   AND (OLD.data->'rolledBackMismatchedSqcIds') ? new_sqc_id) THEN
              RAISE EXCEPTION 'ROLLED_BACK_SQC_SYNC_BLOCKED: SQC % was previously rolled back on %',
                new_sqc_id, NEW.booking_code;
            END IF;

            IF sqc_found AND NOT "${schema}".are_booking_sqc_suppliers_compatible(NEW.supplier_name, NEW.supplier_id, eff_sup) THEN
              RAISE EXCEPTION 'CROSS_SUPPLIER_SQC_SYNC_BLOCKED: SQC % supplier (%) incompatible with booking % supplier (%)',
                new_sqc_id, eff_sup, NEW.booking_code, NEW.supplier_name;
            END IF;

            RETURN NEW;
          END;
          $$;
        `);

        await query(`
          DROP TRIGGER IF EXISTS "trg_guard_subcontractor_booking_sqc_link"
          ON "${schema}"."subcontractor_bookings";
          CREATE TRIGGER "trg_guard_subcontractor_booking_sqc_link"
          BEFORE UPDATE ON "${schema}"."subcontractor_bookings"
          FOR EACH ROW
          EXECUTE FUNCTION "${schema}".guard_subcontractor_booking_sqc_link();
        `);

        await markMigrationApplied('subcontractor_booking_sqc_guard_trigger_v1');
        migrationLogs.push(`🛡️ Installed PostgreSQL SQC cross-supplier/cross-booking guard trigger in ${schema}`);
      } catch (guardErr: any) {
        console.warn(`⚠️ Could not install subcontractor_booking_sqc_guard_trigger_v1:`, guardErr?.message);
        migrationLogs.push(`⚠️ SQC guard trigger warning: ${guardErr?.message}`);
      }
    }

    // 13. Normalize legacy `timestamp without time zone` columns (`created_at`, `qc_date`) on forms_* tables to BIGINT Unix seconds
    if (!appliedMigrations.has('forms_timestamp_columns_to_bigint_v1')) {
      try {
        const formTables = [
          'forms_pqc', 'forms_iqc', 'forms_sqc_vt', 'forms_sqc_btp', 'forms_sqc_tp',
          'forms_sqc_mat', 'forms_fsr', 'forms_step', 'forms_fqc', 'forms_spr', 'forms_site',
        ];
        const convertedList: string[] = [];

        for (const tbl of formTables) {
          const tsColsRes = await query(
            `SELECT column_name, data_type
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = $2
               AND column_name IN ('created_at', 'qc_date')
               AND data_type ILIKE '%timestamp%'`,
            [schema, tbl]
          ).catch(() => ({ rows: [] as any[] }));

          for (const colRow of tsColsRes.rows) {
            const colName = String(colRow.column_name);
            await query(`
              ALTER TABLE "${schema}"."${tbl}"
              ALTER COLUMN "${colName}" DROP DEFAULT;
            `);
            await query(`
              ALTER TABLE "${schema}"."${tbl}"
              ALTER COLUMN "${colName}" TYPE BIGINT
              USING (
                CASE
                  WHEN "${colName}" IS NULL THEN NULL
                  WHEN EXTRACT(YEAR FROM "${colName}") BETWEEN 2000 AND 2100 THEN EXTRACT(EPOCH FROM "${colName}")::BIGINT
                  ELSE NULL
                END
              );
            `);
            if (colName === 'created_at') {
              await query(`
                ALTER TABLE "${schema}"."${tbl}"
                ALTER COLUMN "created_at" SET DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT);
              `).catch(() => {});
              await query(`
                UPDATE "${schema}"."${tbl}" f
                SET "created_at" = i."created_at"
                FROM "${schema}"."inspections" i
                WHERE i.id = f.id
                  AND f."created_at" IS NULL
                  AND i."created_at" IS NOT NULL;
              `).catch(() => {});
            }
            convertedList.push(`${tbl}.${colName}`);
          }
        }

        await markMigrationApplied('forms_timestamp_columns_to_bigint_v1');
        if (convertedList.length > 0) {
          migrationLogs.push(`✅ Converted legacy timestamp columns to BIGINT: ${convertedList.join(', ')}`);
        }
      } catch (tsMigErr: any) {
        console.warn(`⚠️ forms_timestamp_columns_to_bigint_v1 warning:`, tsMigErr?.message);
        migrationLogs.push(`⚠️ Timestamp-to-BIGINT migration warning: ${tsMigErr?.message}`);
      }
    }

    // 14. Normalize VERIFIED inspections that ALREADY carry L2 signatures -> APPROVED (M05 ISO 2-Tier fix, one-time)
    if (!appliedMigrations.has('normalize_verified_with_l2_to_approved_v1')) {
      try {
        const ALL_M05_TABLES_FOR_L2 = [
          'forms_pqc',
          'forms_iqc',
          'forms_fqc',
          'forms_fsr',
          'forms_step',
          'forms_spr',
          'forms_sqc_vt',
          'forms_sqc_btp',
          'forms_sqc_tp',
          'forms_sqc_mat',
          'forms_site',
        ];
        const pool = await getPool();
        const client = await pool.connect();
        const normalizedIds: string[] = [];
        const nowEpoch = Math.floor(Date.now() / 1000);
        try {
          await client.query('BEGIN');
          for (const tbl of ALL_M05_TABLES_FOR_L2) {
            const cols = await getExistingColumns(tbl);
            if (cols.length === 0) continue;
            const hasMgrCol = cols.includes('signature_manager');
            const hasMgrAltCol = cols.includes('signature_mgr');
            const hasDateMgrCol = cols.includes('date_manager');
            const hasDataCol = cols.includes('data');
            const sigChecks = [
              hasMgrCol ? `NULLIF(BTRIM(COALESCE(f."signature_manager", '')), '') IS NOT NULL` : null,
              hasMgrAltCol ? `NULLIF(BTRIM(COALESCE(f."signature_mgr", '')), '') IS NOT NULL` : null,
              hasDataCol
                ? `NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'managerSignature', '')), '') IS NOT NULL`
                : null,
            ].filter(Boolean);
            if (sigChecks.length === 0) continue;

            const l2SigSql = `(${sigChecks.join(' OR ')})`;
            const statusVerifiedSql = `(
              UPPER(BTRIM(COALESCE(f."status", ''))) = 'VERIFIED'
              OR UPPER(BTRIM(COALESCE(i."status", ''))) = 'VERIFIED'
              ${hasDataCol ? `OR UPPER(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'status', ''))) = 'VERIFIED'` : ''}
            )`;

            const setParts = [`"status" = 'APPROVED'`];
            if (hasDataCol) {
              setParts.push(
                `"data" = CASE
                  WHEN "${schema}".try_parse_jsonb(f."data") IS NOT NULL
                    THEN ("${schema}".try_parse_jsonb(f."data") || '{"status":"APPROVED"}'::jsonb)::text
                  ELSE f."data"
                END`
              );
            }
            if (hasDateMgrCol && hasDataCol) {
              setParts.push(
                `"date_manager" = CASE
                  WHEN f."date_manager" IS NULL
                       AND COALESCE("${schema}".try_parse_jsonb(f."data")->>'managerDate', '') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$'
                    THEN FLOOR(EXTRACT(EPOCH FROM (("${schema}".try_parse_jsonb(f."data")->>'managerDate')::timestamptz)))::BIGINT
                  ELSE f."date_manager"
                END`
              );
            }

            const updRes = await client.query(
              `UPDATE "${schema}"."${tbl}" AS f
               SET ${setParts.join(', ')}
               FROM "${schema}"."inspections" AS i
               WHERE i."id" = f."id"
                 AND f."deleted_at" IS NULL
                 AND i."deleted_at" IS NULL
                 AND UPPER(BTRIM(COALESCE(f."status", ''))) <> 'LOCKED'
                 AND UPPER(BTRIM(COALESCE(i."status", ''))) <> 'LOCKED'
                 AND ${statusVerifiedSql}
                 AND ${l2SigSql}
               RETURNING f."id"`
            );
            for (const row of updRes.rows) {
              if (row?.id) normalizedIds.push(String(row.id));
            }

            // Also handle edge case where form row exists without an inspections index row
            const orphanSetParts = [`"status" = 'APPROVED'`];
            if (hasDataCol) {
              orphanSetParts.push(
                `"data" = CASE
                  WHEN "${schema}".try_parse_jsonb(f."data") IS NOT NULL
                    THEN ("${schema}".try_parse_jsonb(f."data") || '{"status":"APPROVED"}'::jsonb)::text
                  ELSE f."data"
                END`
              );
            }
            const orphanRes = await client.query(
              `UPDATE "${schema}"."${tbl}" AS f
               SET ${orphanSetParts.join(', ')}
               WHERE f."deleted_at" IS NULL
                 AND NOT EXISTS (SELECT 1 FROM "${schema}"."inspections" i WHERE i."id" = f."id")
                 AND UPPER(BTRIM(COALESCE(f."status", ''))) <> 'LOCKED'
                 AND (
                   UPPER(BTRIM(COALESCE(f."status", ''))) = 'VERIFIED'
                   ${hasDataCol ? `OR UPPER(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'status', ''))) = 'VERIFIED'` : ''}
                 )
                 AND ${l2SigSql}
               RETURNING f."id"`
            );
            for (const row of orphanRes.rows) {
              if (row?.id) normalizedIds.push(String(row.id));
            }
          }

          const uniqueIds = Array.from(new Set(normalizedIds));
          if (uniqueIds.length > 0) {
            await client.query(
              `UPDATE "${schema}"."inspections"
               SET "status" = 'APPROVED',
                   "updated_at" = $2
               WHERE "id" = ANY($1::text[])
                 AND "deleted_at" IS NULL
                 AND UPPER(BTRIM(COALESCE("status", ''))) <> 'LOCKED'`,
              [uniqueIds, nowEpoch]
            );

            await client.query(
              `UPDATE "${schema}"."inspection_traceability_index"
               SET "status" = 'APPROVED',
                   "updated_at" = $2
               WHERE "inspection_id" = ANY($1::text[])
                 AND UPPER(BTRIM(COALESCE("status", ''))) <> 'LOCKED'`,
              [uniqueIds, nowEpoch]
            );

            await client.query(
              `INSERT INTO "${schema}"."audit_logs" (
                 id, user_id, action, entity_type, entity_id, old_value, new_value, timestamp, ip_address, user_agent
               )
               SELECT
                 gen_random_uuid(),
                 'SYSTEM',
                 'NORMALIZE_VERIFIED_WITH_L2_TO_APPROVED',
                 'inspection',
                 t.insp_id,
                 '{"status":"VERIFIED"}'::jsonb,
                 '{"status":"APPROVED","note":"Chuẩn hóa phiếu đã có chữ ký phê duyệt L2 từ VERIFIED sang APPROVED theo đúng quy trình ISO 2 tầng"}'::jsonb,
                 $2,
                 NULL,
                 'migrationService:normalize_verified_with_l2_to_approved_v1'
               FROM UNNEST($1::text[]) AS t(insp_id)`,
              [uniqueIds, nowEpoch]
            );
            migrationLogs.push(`✅ Normalized ${uniqueIds.length} L2-signed VERIFIED inspections to APPROVED in ${schema}`);
          }

          await client.query('COMMIT');
          await markMigrationApplied('normalize_verified_with_l2_to_approved_v1', {
            normalizedCount: uniqueIds.length,
          });
        } catch (txErr) {
          await client.query('ROLLBACK').catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch (l2NormErr: any) {
        console.warn(`⚠️ normalize_verified_with_l2_to_approved_v1 warning:`, l2NormErr?.message);
        migrationLogs.push(`⚠️ L2 VERIFIED -> APPROVED normalization warning: ${l2NormErr?.message}`);
      }
    }

    // 15. Clear leftover L1/L2 approval signatures & bypass reasons on DRAFT / PENDING / REJECTED records (M05, one-time)
    if (!appliedMigrations.has('clear_stale_signatures_on_returned_status_v1')) {
      try {
        const ALL_M05_TABLES_FOR_CLEAR = [
          'forms_pqc',
          'forms_iqc',
          'forms_fqc',
          'forms_fsr',
          'forms_step',
          'forms_spr',
          'forms_sqc_vt',
          'forms_sqc_btp',
          'forms_sqc_tp',
          'forms_sqc_mat',
          'forms_site',
        ];
        const pool = await getPool();
        const client = await pool.connect();
        const cleanedRecords: Array<{
          id: string;
          status: string;
          hadL1: boolean;
          hadL2: boolean;
          hadBypass: boolean;
        }> = [];
        const nowEpoch = Math.floor(Date.now() / 1000);
        try {
          await client.query('BEGIN');
          for (const tbl of ALL_M05_TABLES_FOR_CLEAR) {
            const cols = await getExistingColumns(tbl);
            if (cols.length === 0) continue;
            const hasCol = (c: string) => cols.includes(c);
            const hasDataCol = hasCol('data');

            const staleChecks: string[] = [];
            if (hasCol('signature_teamlead')) staleChecks.push(`NULLIF(BTRIM(COALESCE(f."signature_teamlead", '')), '') IS NOT NULL`);
            if (hasCol('signature_manager')) staleChecks.push(`NULLIF(BTRIM(COALESCE(f."signature_manager", '')), '') IS NOT NULL`);
            if (hasCol('signature_mgr')) staleChecks.push(`NULLIF(BTRIM(COALESCE(f."signature_mgr", '')), '') IS NOT NULL`);
            if (hasCol('date_teamlead')) staleChecks.push(`f."date_teamlead" IS NOT NULL`);
            if (hasCol('date_manager')) staleChecks.push(`f."date_manager" IS NOT NULL`);
            if (hasDataCol) {
              staleChecks.push(`NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'teamLeadSignature', '')), '') IS NOT NULL`);
              staleChecks.push(`NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'managerSignature', '')), '') IS NOT NULL`);
              staleChecks.push(`NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'l2BypassReason', '')), '') IS NOT NULL`);
              staleChecks.push(`NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'l2_bypass_reason', '')), '') IS NOT NULL`);
            }
            if (staleChecks.length === 0) continue;

            const setParts: string[] = [];
            if (hasCol('signature_teamlead')) setParts.push(`"signature_teamlead" = ''`);
            if (hasCol('name_teamlead')) setParts.push(`"name_teamlead" = ''`);
            if (hasCol('date_teamlead')) setParts.push(`"date_teamlead" = NULL`);
            if (hasCol('signature_manager')) setParts.push(`"signature_manager" = ''`);
            if (hasCol('signature_mgr')) setParts.push(`"signature_mgr" = ''`);
            if (hasCol('name_manager')) setParts.push(`"name_manager" = ''`);
            if (hasCol('name_mgr')) setParts.push(`"name_mgr" = ''`);
            if (hasCol('date_manager')) setParts.push(`"date_manager" = NULL`);
            if (hasDataCol) {
              setParts.push(
                `"data" = CASE
                  WHEN "${schema}".try_parse_jsonb(f."data") IS NOT NULL
                    THEN (
                      ("${schema}".try_parse_jsonb(f."data")
                        - 'teamLeadSignature' - 'teamLeadName' - 'teamLeadDate' - 'date_teamlead'
                        - 'managerSignature' - 'managerName' - 'managerDate' - 'date_manager'
                        - 'l2BypassReason' - 'l2_bypass_reason')
                      || '{"teamLeadSignature":"","teamLeadName":"","managerSignature":"","managerName":""}'::jsonb
                    )::text
                  ELSE f."data"
                END`
              );
            }
            if (setParts.length === 0) continue;

            const l1DetectExpr = [
              hasCol('signature_teamlead') ? `NULLIF(BTRIM(COALESCE(f."signature_teamlead", '')), '') IS NOT NULL` : null,
              hasDataCol ? `NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'teamLeadSignature', '')), '') IS NOT NULL` : null,
            ].filter(Boolean).join(' OR ') || 'FALSE';

            const l2DetectExpr = [
              hasCol('signature_manager') ? `NULLIF(BTRIM(COALESCE(f."signature_manager", '')), '') IS NOT NULL` : null,
              hasCol('signature_mgr') ? `NULLIF(BTRIM(COALESCE(f."signature_mgr", '')), '') IS NOT NULL` : null,
              hasDataCol ? `NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'managerSignature', '')), '') IS NOT NULL` : null,
            ].filter(Boolean).join(' OR ') || 'FALSE';

            const bypassDetectExpr = hasDataCol
              ? `(NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'l2BypassReason', '')), '') IS NOT NULL OR NULLIF(BTRIM(COALESCE("${schema}".try_parse_jsonb(f."data")->>'l2_bypass_reason', '')), '') IS NOT NULL)`
              : 'FALSE';

            const updRes = await client.query(
              `WITH targets AS (
                 SELECT
                   f."id",
                   UPPER(BTRIM(COALESCE(NULLIF(BTRIM(i."status"), ''), NULLIF(BTRIM(f."status"), ''), 'PENDING'))) AS eff_status,
                   (${l1DetectExpr}) AS had_l1,
                   (${l2DetectExpr}) AS had_l2,
                   (${bypassDetectExpr}) AS had_bypass
                 FROM "${schema}"."${tbl}" AS f
                 LEFT JOIN "${schema}"."inspections" AS i ON i."id" = f."id"
                 WHERE f."deleted_at" IS NULL
                   AND (i."id" IS NULL OR i."deleted_at" IS NULL)
                   AND UPPER(BTRIM(COALESCE(NULLIF(BTRIM(i."status"), ''), NULLIF(BTRIM(f."status"), ''), ''))) IN ('DRAFT', 'PENDING', 'SUBMITTED', 'REJECTED')
                   AND (${staleChecks.join(' OR ')})
               )
               UPDATE "${schema}"."${tbl}" AS f
               SET ${setParts.join(', ')}
               FROM targets t
               WHERE f."id" = t."id"
               RETURNING f."id", t.eff_status, t.had_l1, t.had_l2, t.had_bypass`
            );
            for (const r of updRes.rows) {
              if (r?.id) {
                cleanedRecords.push({
                  id: String(r.id),
                  status: String(r.eff_status || 'PENDING'),
                  hadL1: Boolean(r.had_l1),
                  hadL2: Boolean(r.had_l2),
                  hadBypass: Boolean(r.had_bypass),
                });
              }
            }
          }

          if (cleanedRecords.length > 0) {
            const uniqueIds = Array.from(new Set(cleanedRecords.map((r) => r.id)));
            await client.query(
              `UPDATE "${schema}"."inspections"
               SET "date_manager" = NULL,
                   "updated_at" = $2
               WHERE "id" = ANY($1::text[])
                 AND "deleted_at" IS NULL`,
              [uniqueIds, nowEpoch]
            ).catch(() => {});

            for (const rec of cleanedRecords) {
              const oldVal = {
                status: rec.status,
                ...(rec.hadL1 ? { teamLeadSignature: 'signed' } : {}),
                ...(rec.hadL2 ? { managerSignature: 'signed' } : {}),
                ...(rec.hadBypass ? { l2BypassReason: 'present' } : {}),
              };
              const newVal = {
                status: rec.status,
                teamLeadSignature: '',
                managerSignature: '',
                l2BypassReason: '',
                note: 'Gỡ chữ ký L1/L2 cũ còn tồn đọng không phù hợp với trạng thái DRAFT/PENDING/REJECTED',
              };
              await client.query(
                `INSERT INTO "${schema}"."audit_logs" (
                   id, user_id, action, entity_type, entity_id, old_value, new_value, timestamp, ip_address, user_agent
                 ) VALUES (
                   gen_random_uuid(),
                   'SYSTEM',
                   'CLEAR_STALE_SIGNATURES_ON_RETURNED_STATUS',
                   'inspection',
                   $1,
                   $2::jsonb,
                   $3::jsonb,
                   $4,
                   NULL,
                   'migrationService:clear_stale_signatures_on_returned_status_v1'
                 )`,
                [rec.id, JSON.stringify(oldVal), JSON.stringify(newVal), nowEpoch]
              );
            }
            migrationLogs.push(`🧹 Cleared stale L1/L2 signatures on ${cleanedRecords.length} DRAFT/PENDING/REJECTED inspections in ${schema}`);
          }

          await client.query('COMMIT');
          await markMigrationApplied('clear_stale_signatures_on_returned_status_v1', {
            cleanedCount: cleanedRecords.length,
            cleanedIds: cleanedRecords.map((r) => r.id),
          });
        } catch (txErr) {
          await client.query('ROLLBACK').catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch (clearErr: any) {
        console.warn(`⚠️ clear_stale_signatures_on_returned_status_v1 warning:`, clearErr?.message);
        migrationLogs.push(`⚠️ Clear stale signatures warning: ${clearErr?.message}`);
      }
    }

    console.log(`📡 ISO-DB: Migrations completed successfully in schema ${schema}`);
    try {
      fs.writeFileSync(path.join(process.cwd(), 'diag_migration.json'), JSON.stringify({
        schema,
        timestamp: new Date().toISOString(),
        logs: migrationLogs
      }, null, 2));
    } catch (e) {}
  } catch (err: any) {
    console.error('❌ ISO-DB: Migration failed', err.message);
    try {
      fs.writeFileSync(path.join(process.cwd(), 'diag_migration_error.json'), JSON.stringify({
        error: err.message,
        stack: err.stack,
        timestamp: new Date().toISOString()
      }, null, 2));
    } catch (e) {}
    // Don't re-throw, let the app start even if migrations fail
  }
}
