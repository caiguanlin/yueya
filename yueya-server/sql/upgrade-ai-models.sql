CREATE TABLE IF NOT EXISTS ai_provider (
    id CHAR(36) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    base_url VARCHAR(512) NOT NULL,
    encrypted_key TEXT NOT NULL,
    enabled BOOLEAN NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ai_model (
    id CHAR(36) PRIMARY KEY,
    provider_id CHAR(36) NOT NULL,
    name VARCHAR(100) NOT NULL,
    model_code VARCHAR(200) NOT NULL,
    capability VARCHAR(10) NOT NULL,
    protocol VARCHAR(24) NOT NULL,
    enabled BOOLEAN NOT NULL,
    FOREIGN KEY (provider_id) REFERENCES ai_provider(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ai_model_default (
    capability VARCHAR(10) PRIMARY KEY,
    model_id CHAR(36),
    FOREIGN KEY (model_id) REFERENCES ai_model(id) ON DELETE SET NULL
) ENGINE=InnoDB;

INSERT IGNORE INTO ai_model_default (capability) VALUES ('LLM'), ('IMAGE');
