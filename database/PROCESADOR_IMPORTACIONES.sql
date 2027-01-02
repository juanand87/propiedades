-- Solo propiedades. No activa capturas al ejecutarlo.
USE propiedades;
CREATE TABLE IF NOT EXISTS estate_import_processor (
 id int PRIMARY KEY,
 enabled tinyint NULL,
 revision int NOT NULL DEFAULT 1,
 updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO estate_import_processor(id,enabled) VALUES (1,NULL);
-- enabled NULL hereda IMPORTS_WORKER_ENABLED; el panel permite guardar 0 o 1.
