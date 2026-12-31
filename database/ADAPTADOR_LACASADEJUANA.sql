-- Aplicar después de IMPORTACIONES_PROPIEDADES.sql, solo en propiedades.
-- No activa la actualización automática ni publica anuncios por sí solo.
USE propiedades;
CREATE TABLE IF NOT EXISTS estate_import_sync_sources (
 source_id char(36) PRIMARY KEY,
 schedule_enabled tinyint NOT NULL DEFAULT 0,
 FOREIGN KEY(source_id) REFERENCES estate_import_sources(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS estate_import_sync_items (
 item_id char(36) PRIMARY KEY,
 property_id varchar(36) NULL UNIQUE,
 manual_requested tinyint NOT NULL DEFAULT 0,
 missing_since datetime NULL,
 missing_count int NOT NULL DEFAULT 0,
 cover_url varchar(1800) NULL,
 last_source_hash char(64) NULL,
 FOREIGN KEY(item_id) REFERENCES estate_import_items(id),
 FOREIGN KEY(property_id) REFERENCES properties(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS estate_import_http_gate (
 id int PRIMARY KEY,
 next_request_at datetime NULL,
 blocked_until datetime NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO estate_import_http_gate(id) VALUES(1);
CREATE TABLE IF NOT EXISTS estate_import_http_cache (
 cache_key varchar(180) PRIMARY KEY,
 body_json mediumtext NOT NULL,
 expires_at datetime NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO estate_import_sync_sources(source_id)
SELECT id FROM estate_import_sources WHERE origin='https://lacasadejuana.cl';
SELECT 'Adaptador preparado. La actualización automática sigue apagada.' resultado;
