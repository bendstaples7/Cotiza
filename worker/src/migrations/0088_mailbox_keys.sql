-- One Gmail key per connected mailbox, encrypted with CHANNEL_ENCRYPTION_KEY (card f9e131f8 T9).
CREATE TABLE IF NOT EXISTS mailbox_keys (
  mailbox TEXT PRIMARY KEY,
  refresh_token_encrypted TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
