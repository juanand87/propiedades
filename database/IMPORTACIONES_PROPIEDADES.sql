-- Ejecutar completo exclusivamente en propiedades. Repetible MySQL/MariaDB.
-- No modifica propiedades, usuarios, imágenes ni activa capturas.
USE propiedades;
CREATE TABLE IF NOT EXISTS estate_import_sources (
 id char(36) PRIMARY KEY,
 name varchar(160) NOT NULL,
 origin varchar(255) NOT NULL UNIQUE,
 platform varchar(30) NOT NULL DEFAULT 'unknown',
 adapter_override varchar(80) NULL,
 status enum('pending','paused','active') NOT NULL DEFAULT 'pending',
 approved_at datetime NULL,
 min_gap_seconds int NOT NULL DEFAULT 30,
 next_request_at datetime NULL,
 notes text NULL,
 revision int NOT NULL DEFAULT 1,
 created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
 INDEX idx_import_source_status(status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS estate_import_items (
 id char(36) PRIMARY KEY,
 source_id char(36) NOT NULL,
 external_id varchar(180) NOT NULL,
 url varchar(1800) NOT NULL,
 status enum('queued','leased','paused') NOT NULL DEFAULT 'queued',
 next_check_at datetime NOT NULL,
 last_attempt_at datetime NULL,
 last_success_at datetime NULL,
 failures int NOT NULL DEFAULT 0,
 lease_token char(36) NULL,
 lease_until datetime NULL,
 last_error varchar(255) NULL,
 payload_json longtext NULL,
 created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE KEY uq_import_external(source_id,external_id),
 INDEX idx_import_due(status,next_check_at),
 FOREIGN KEY(source_id) REFERENCES estate_import_sources(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS estate_import_runtime (
 id int PRIMARY KEY,
 item_id char(36) NULL,
 lease_token char(36) NULL,
 lease_until datetime NULL,
 next_start_at datetime NULL,
 last_tick_at datetime NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO estate_import_runtime(id) VALUES(1);
CREATE TABLE IF NOT EXISTS estate_import_runs (
 id char(36) PRIMARY KEY,
 source_id char(36) NOT NULL,
 item_id char(36) NOT NULL,
 started_at datetime NOT NULL,
 finished_at datetime NOT NULL,
 outcome enum('success','error','discarded') NOT NULL,
 message varchar(255) NULL,
 INDEX idx_import_runs_date(finished_at),
 FOREIGN KEY(source_id) REFERENCES estate_import_sources(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- Ejemplo solicitado. La plataforma NO se presupone: pendiente de análisis.
INSERT IGNORE INTO estate_import_sources(id,name,origin,platform,status,notes)
VALUES('a55ae727-e207-4dc7-a966-b9b729115ca1','La Casa de Juana','https://lacasadejuana.cl','unknown','pending','Pendiente de analizar plataforma, permisos de acceso, catálogo y fichas. No se ha iniciado ninguna captura.');
SELECT name,origin,platform,status FROM estate_import_sources;
