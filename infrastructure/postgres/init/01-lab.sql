CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

CREATE ROLE lab_app LOGIN PASSWORD 'lab_app';
CREATE DATABASE aiops_lab OWNER lab_app;

CREATE ROLE aiops_readonly LOGIN PASSWORD 'aiops_readonly';
GRANT pg_monitor TO aiops_readonly;
ALTER ROLE aiops_readonly SET default_transaction_read_only = on;
ALTER ROLE aiops_readonly SET statement_timeout = '5s';

\connect aiops_lab
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT CONNECT ON DATABASE aiops_lab TO aiops_readonly;
GRANT pg_signal_backend TO lab_app;
