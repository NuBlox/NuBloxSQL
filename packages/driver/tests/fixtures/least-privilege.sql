-- Disposable CI fixture only. Never install in a customer or shared database.
-- Identity is deliberately unprivileged and has no write, DDL, FILE, or
-- administrative permissions. Test password has no production use.
CREATE TABLE IF NOT EXISTS nublox_test.nublox_least_privilege_fixture (
  id INT NOT NULL PRIMARY KEY,
  value VARCHAR(60) NOT NULL DEFAULT 'fallback',
  shape POINT SRID 4326
);
INSERT INTO nublox_test.nublox_least_privilege_fixture (id, value)
VALUES (1, 'approved-read-only-test-row')
ON DUPLICATE KEY UPDATE value=VALUES(value);
CREATE TRIGGER nublox_test.nbx_restricted_fixture_trigger
  BEFORE INSERT ON nublox_test.nublox_least_privilege_fixture
  FOR EACH ROW SET NEW.value=NEW.value;
CREATE USER 'nubloxsql_readonly'@'%' IDENTIFIED WITH caching_sha2_password
  BY 'nublox-test-readonly-credential';
GRANT SELECT ON nublox_test.* TO 'nubloxsql_readonly'@'%';

-- Separate database outside the application grant; no grants for the test
-- principal. Do not use system-schema visibility as a proxy for access.
CREATE DATABASE nbx_catalogue_private;
CREATE TABLE nbx_catalogue_private.protected_fixture (id INT PRIMARY KEY, shape POINT SRID 0);
INSERT INTO nbx_catalogue_private.protected_fixture (id) VALUES (1);

-- EXECUTE grants visibility to metadata for this read-only invoker routine.
-- The principal still has no SHOW_ROUTINE privilege or definition access.
CREATE PROCEDURE nublox_test.nbx_visible_routine(IN input_value INT) SQL SECURITY INVOKER SELECT input_value;
GRANT EXECUTE ON PROCEDURE nublox_test.nbx_visible_routine TO 'nubloxsql_readonly'@'%';
CREATE PROCEDURE nbx_catalogue_private.nbx_hidden_routine(IN input_value INT) SQL SECURITY INVOKER SELECT input_value;

-- Keep the event inert so the fixture tests only catalogue visibility.
CREATE EVENT nublox_test.nbx_restricted_fixture_event
  ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO SELECT 1;

CREATE TABLE nublox_test.nbx_partition_fixture (id INT PRIMARY KEY)
  PARTITION BY HASH (id) PARTITIONS 2;
CREATE TABLE nbx_catalogue_private.nbx_partition_fixture (id INT PRIMARY KEY)
  PARTITION BY HASH (id) PARTITIONS 2;
