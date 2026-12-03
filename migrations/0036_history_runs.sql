CREATE TABLE user_chat_history_runs (
  row_no INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  round_index INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  round_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  UNIQUE (user_id, session_id, run_id),
  FOREIGN KEY (user_id, session_id)
    REFERENCES user_chat_sessions (user_id, session_id) ON DELETE CASCADE
);

CREATE INDEX idx_user_chat_history_page
  ON user_chat_history_runs (user_id, session_id, round_index DESC, revision DESC, row_no DESC);
