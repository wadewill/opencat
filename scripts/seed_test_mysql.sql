-- Reproducible OpenCat live-test schema and data for MySQL 8.
-- Run through mysql as the isolated instance root account.
SET NAMES utf8mb4;
SET SESSION cte_max_recursion_depth = 10000;

DROP DATABASE IF EXISTS opencat_test;
CREATE DATABASE opencat_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE opencat_test;

CREATE TABLE users_cjk (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '用户主键 ID',
  name VARCHAR(120) NOT NULL COMMENT '用户姓名',
  nickname VARCHAR(120) NULL COMMENT '用户昵称',
  bio TEXT NULL COMMENT '个人简介',
  status VARCHAR(32) NOT NULL DEFAULT 'active' COMMENT '账户状态',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT '创建时间',
  PRIMARY KEY (id),
  KEY idx_users_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='CJK, emoji and edge-case text users';

INSERT INTO users_cjk (id, name, nickname, bio, status, created_at) VALUES
  (1, '陈知远', '知远', '热爱数据库的中文用户 🚀', 'active', '2026-01-05 09:00:00.123456'),
  (2, '山田太郎 · 김민수', 'やまだ・민수', '日本語テスト\n한국어 테스트\n中文测试 𠀀𠮷', 'active', '2026-02-06 10:11:12.654321'),
  (3, '𠀀𠮷', '稀有汉字 𪚥', '扩展区汉字: 𠀀 𠮷 𪚥', 'pending', '2026-03-07 11:22:33.000001'),
  (4, 'Emoji 家庭', '🚀🔥👨‍👩‍👧‍👦', '🚀🔥👨‍👩‍👧‍👦 全部保留，不截断、不乱码', 'active', '2026-04-08 12:34:56.123456'),
  (5, 'O''Reilly "quoted" `tick` \\ slash', 'SQL 特殊字符', '第一行\n第二行\r\n''single'' "double" `backtick` \\ backslash; -- comment\n/* block */', 'inactive', '2026-05-09 13:45:01.234567'),
  (6, '', '', NULL, 'draft', '2026-06-10 14:56:12.345678'),
  (7, 'NULL 对照行', NULL, NULL, 'archived', '2026-07-11 15:07:23.456789');

CREATE TABLE all_types_showcase (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tiny_val TINYINT NULL,
  bool_flag TINYINT(1) NULL,
  big_signed BIGINT NULL,
  big_unsigned BIGINT UNSIGNED NULL,
  dec_val DECIMAL(30, 10) NULL,
  float_val FLOAT NULL,
  double_val DOUBLE NULL,
  bit_flag BIT(1) NULL,
  bit_mask BIT(8) NULL,
  date_val DATE NULL,
  dt_val DATETIME(6) NULL,
  ts_val TIMESTAMP NULL,
  time_val TIME(3) NULL,
  year_val YEAR NULL,
  enum_val ENUM('草稿','已发布','归档') NULL,
  set_val SET('标签A','标签B','标签C') NULL,
  json_val JSON NULL,
  text_val MEDIUMTEXT NULL,
  bin_val BINARY(8) NULL,
  varbin_val VARBINARY(32) NULL,
  blob_val BLOB NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='MySQL type coverage showcase';

INSERT INTO all_types_showcase (
  id, tiny_val, bool_flag, big_signed, big_unsigned, dec_val, float_val, double_val,
  bit_flag, bit_mask, date_val, dt_val, ts_val, time_val, year_val,
  enum_val, set_val, json_val, text_val, bin_val, varbin_val, blob_val
) VALUES (
  1, -128, 1, 9223372036854775807, 18446744073709551615, 12345678901234567890.1234567890,
  3.5, 3.141592653589793, b'1', b'10100101', '2026-12-18', '2026-12-18 23:59:58.123456',
  '2026-12-18 23:59:58', '12:34:56.789', 2026, '已发布', '标签A,标签C',
  JSON_OBJECT('title', '中文🚀', 'nested', JSON_OBJECT('arr', JSON_ARRAY(1, 2, 3)), 'quoted', 'O''Reilly'),
  CONCAT(REPEAT('中文测试🚀𠀀', 2000), ' END'),
  0x0102030405060708, 0xFF00FE8081, 0xFF00FE8081DEADBEEF
), (
  2, 127, 0, -9223372036854775808, 9007199254740993, 12345678901234567890.1234567890,
  1.25, 2.718281828459045, b'0', b'11110000', '1999-01-01', '2000-02-29 00:00:00.000001',
  '2026-01-01 00:00:00', '-12:34:56.789', 2024, '草稿', '标签B',
  JSON_ARRAY('草稿', '归档', 42), 'medium text with emoji 🚀 and 中文', 0x0000000000000000,
  0x000102030405060708090A0B0C0D0E0FFF, 0x00
), (
  3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
  NULL, '归档', '', NULL, NULL, NULL, NULL, NULL
);

CREATE TABLE orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  order_no VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  total_amount DECIMAL(18, 2) NOT NULL DEFAULT 0.00,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_orders_order_no (order_no),
  KEY idx_orders_user_status (user_id, status),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users_cjk (id)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Orders with user FK';

CREATE TABLE order_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  sku VARCHAR(64) NOT NULL,
  product_name VARCHAR(120) NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  unit_price DECIMAL(18, 2) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_order_items_order_sku (order_id, sku),
  KEY idx_order_items_order_sku (order_id, sku),
  KEY idx_order_items_sku (sku),
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Order line items';

INSERT INTO orders (id, user_id, order_no, status, total_amount, created_at) VALUES
  (1, 1, 'ORD-2026-0001', 'paid', 12890.50, '2026-01-10 09:15:00.100000'),
  (2, 1, 'ORD-2026-0002', 'pending', 499.99, '2026-01-11 10:20:00.200000'),
  (3, 2, 'ORD-2026-0003', 'paid', 8888.88, '2026-02-12 11:25:00.300000'),
  (4, 4, 'ORD-2026-0004', 'shipped', 66.60, '2026-04-13 12:30:00.400000');

INSERT INTO order_items (id, order_id, sku, product_name, quantity, unit_price) VALUES
  (1, 1, 'SKU-数据库-001', 'MySQL 内核手册 🚀', 2, 128.50),
  (2, 1, 'SKU-键盘-002', '机械键盘', 1, 12633.50),
  (3, 2, 'SKU-咖啡-003', '精品咖啡豆 ☕', 3, 166.66),
  (4, 3, 'SKU-图书-004', '日本語の技術書', 4, 2222.22),
  (5, 4, 'SKU-玩具-005', 'Emoji 毛绒玩具 👨‍👩‍👧‍👦', 1, 66.60);

CREATE TABLE no_pk_log (
  id BIGINT NOT NULL,
  event VARCHAR(255) NOT NULL,
  recorded_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Intentionally has no primary key';

INSERT INTO no_pk_log (id, event, recorded_at) VALUES
  (1, '启动日志 🚀', '2026-01-01 00:00:01.000000'),
  (2, '重复 id 也合法 (no PK)', '2026-01-01 00:00:02.000000'),
  (3, 'no PK row 3', '2026-01-01 00:00:03.000000');

CREATE TABLE benchmark_wide_10k (
  id BIGINT NOT NULL,
  code VARCHAR(32) NOT NULL,
  title_zh VARCHAR(120) NOT NULL COMMENT '中文标题',
  title_ja VARCHAR(120) NOT NULL,
  title_ko VARCHAR(120) NOT NULL,
  status VARCHAR(16) NOT NULL COMMENT '状态',
  category VARCHAR(32) NOT NULL COMMENT '分类',
  amount DECIMAL(18, 2) NOT NULL COMMENT '金额',
  score DOUBLE NOT NULL,
  active TINYINT(1) NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  note TEXT NOT NULL,
  meta JSON NOT NULL,
  extra_int INT NOT NULL,
  extra_big BIGINT NOT NULL,
  ratio DECIMAL(10, 4) NOT NULL,
  date_only DATE NOT NULL,
  time_only TIME NOT NULL,
  ts TIMESTAMP NOT NULL,
  col21 VARCHAR(64) NOT NULL,
  col22 VARCHAR(64) NOT NULL,
  col23 INT NOT NULL,
  col24 DECIMAL(12, 2) NOT NULL,
  col25 VARCHAR(64) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_bench_status_id (status, id),
  KEY idx_bench_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='10,000 rows x 25 columns benchmark';

INSERT INTO benchmark_wide_10k (
  id, code, title_zh, title_ja, title_ko, status, category, amount, score, active,
  created_at, updated_at, note, meta, extra_int, extra_big, ratio, date_only, time_only,
  ts, col21, col22, col23, col24, col25
)
WITH RECURSIVE seq(n) AS (
  SELECT 1
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < 10000
)
SELECT
  n,
  CONCAT('CODE-', LPAD(n, 5, '0')),
  CONCAT('中文标题-', n),
  CONCAT('日本語ラベル-', n),
  CONCAT('한국어 라벨-', n),
  ELT((n % 4) + 1, 'active', 'inactive', 'pending', 'archived'),
  ELT((n % 3) + 1, '核心', '扩展', '归档'),
  ROUND(n * 12.34, 2),
  n / 7.0,
  n % 2,
  TIMESTAMP('2025-01-01 00:00:00') + INTERVAL n MINUTE,
  TIMESTAMP('2026-01-01 00:00:00') + INTERVAL n MINUTE,
  CONCAT('note-', n, ' 中文🚀'),
  JSON_OBJECT('id', n, 'tag', ELT((n % 3) + 1, 'alpha', 'beta', 'gamma'), 'label', CONCAT('标签', n)),
  n * 13,
  n * 100000000000,
  ROUND(n / 1000, 4),
  DATE_ADD('2026-01-01', INTERVAL (n % 365) DAY),
  SEC_TO_TIME(n % 86400),
  TIMESTAMP('2025-06-01 00:00:00') + INTERVAL n SECOND,
  CONCAT('c21-', n),
  CONCAT('c22-', n),
  n % 1000,
  ROUND(n * 0.99, 2),
  CONCAT('c25-', n)
FROM seq;

CREATE VIEW v_user_order_summary AS
SELECT
  u.id AS user_id,
  u.name,
  u.nickname,
  COUNT(DISTINCT o.id) AS order_count,
  COALESCE(SUM(o.total_amount), 0.00) AS total_spent
FROM users_cjk u
LEFT JOIN orders o ON o.user_id = u.id
GROUP BY u.id, u.name, u.nickname;

DELIMITER //
CREATE PROCEDURE sp_get_user_orders(IN p_user_id BIGINT UNSIGNED)
BEGIN
  SELECT o.id, o.user_id, o.order_no, o.status, o.total_amount, o.created_at
  FROM orders o
  WHERE o.user_id = p_user_id
  ORDER BY o.id;
END//

CREATE FUNCTION fn_format_label(p_label VARCHAR(255))
RETURNS VARCHAR(300)
DETERMINISTIC
BEGIN
  RETURN CONCAT('[', p_label, ']');
END//
DELIMITER ;

ANALYZE TABLE users_cjk, all_types_showcase, orders, order_items, no_pk_log, benchmark_wide_10k;
