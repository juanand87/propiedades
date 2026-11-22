-- Repetible. No cambia propiedades ni autoriza automáticamente a ningún usuario.
USE propiedades;
CREATE TABLE IF NOT EXISTS estate_property_editor_drafts (
 id CHAR(36) NOT NULL PRIMARY KEY,
 user_id CHAR(36) NOT NULL,
 payload_json MEDIUMTEXT NOT NULL,
 revision INT NOT NULL DEFAULT 1,
 property_id CHAR(36) NULL,
 discarded_at DATETIME(3) NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 INDEX editor_owner(user_id,discarded_at,updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS estate_user_publication_permissions (
 user_id CHAR(36) NOT NULL PRIMARY KEY,
 direct_publication TINYINT NOT NULL DEFAULT 0,
 updated_by CHAR(36) NOT NULL,
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
