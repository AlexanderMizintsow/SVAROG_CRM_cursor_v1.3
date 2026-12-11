-- Файлы и изображения в чате проектов (отдельно от chat_files задач)
CREATE TABLE IF NOT EXISTS global_task_chat_files (
    id SERIAL PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES global_task_chat_messages(id) ON DELETE CASCADE,
    global_task_id INTEGER NOT NULL REFERENCES global_tasks(id) ON DELETE CASCADE,
    original_name VARCHAR(255) NOT NULL,
    server_filename VARCHAR(255) NOT NULL,
    file_path VARCHAR(500) NOT NULL,
    file_size BIGINT NOT NULL,
    file_type VARCHAR(100) NOT NULL,
    is_image BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    sender_id INTEGER NOT NULL,
    sender_name VARCHAR(255) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_global_task_chat_files_message_id
  ON global_task_chat_files(message_id);
CREATE INDEX IF NOT EXISTS idx_global_task_chat_files_global_task_id
  ON global_task_chat_files(global_task_id);
CREATE INDEX IF NOT EXISTS idx_global_task_chat_files_sender_id
  ON global_task_chat_files(sender_id);

COMMENT ON TABLE global_task_chat_files IS 'Метаданные файлов, отправленных в чате проектов';
COMMENT ON COLUMN global_task_chat_files.message_id IS 'ID сообщения чата проекта';
COMMENT ON COLUMN global_task_chat_files.global_task_id IS 'ID проекта';
