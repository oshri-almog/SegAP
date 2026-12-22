-- migrate:no-transaction
-- Continuous aggregates (cannot be created inside a transaction). Retention policies are set by the server
-- from the `settings` table (api/src/retention.ts).

CREATE MATERIALIZED VIEW phone_5m WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '5 minutes', time) AS bucket, device_id,
       avg(clients)::real AS clients, max(clients) AS clients_max,
       avg(rx_bps)::real AS rx_bps, avg(tx_bps)::real AS tx_bps,
       avg(battery_pct)::real AS battery_pct, avg(battery_temp)::real AS battery_temp,
       count(*) AS n
FROM phone_samples GROUP BY bucket, device_id WITH NO DATA;

CREATE MATERIALIZED VIEW phone_1h WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket, device_id,
       avg(clients)::real AS clients, max(clients_max) AS clients_max,
       avg(rx_bps)::real AS rx_bps, avg(tx_bps)::real AS tx_bps,
       avg(battery_pct)::real AS battery_pct, avg(battery_temp)::real AS battery_temp,
       sum(n) AS n
FROM phone_5m GROUP BY 1, device_id WITH NO DATA;

CREATE MATERIALIZED VIEW node_5m WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '5 minutes', time) AS bucket, node_id,
       avg(heap_kb)::real AS heap_kb, avg(temp_c)::real AS temp_c,
       avg(battery_pct)::real AS battery_pct, avg(battery_v)::real AS battery_v,
       avg(halow_clients)::real AS halow_clients, max(uptime_s) AS uptime_s, count(*) AS n
FROM node_samples GROUP BY bucket, node_id WITH NO DATA;

CREATE MATERIALIZED VIEW node_1h WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket, node_id,
       avg(heap_kb)::real AS heap_kb, avg(temp_c)::real AS temp_c,
       avg(battery_pct)::real AS battery_pct, avg(battery_v)::real AS battery_v,
       avg(halow_clients)::real AS halow_clients, max(uptime_s) AS uptime_s, sum(n) AS n
FROM node_5m GROUP BY 1, node_id WITH NO DATA;

CREATE MATERIALIZED VIEW link_5m WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '5 minutes', time) AS bucket, child_id, child_mac, parent_id, kind,
       avg(up_rssi)::real AS up_rssi, min(up_rssi) AS up_rssi_min, max(up_rssi) AS up_rssi_max,
       avg(ap_rssi)::real AS ap_rssi, min(ap_rssi) AS ap_rssi_min, max(ap_rssi) AS ap_rssi_max,
       avg(rtt_ms)::real AS rtt_ms, max(rtt_ms) AS rtt_ms_max, avg(loss)::real AS loss, count(*) AS n
FROM link_samples GROUP BY bucket, child_id, child_mac, parent_id, kind WITH NO DATA;

CREATE MATERIALIZED VIEW link_1h WITH (timescaledb.continuous) AS
SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket, child_id, child_mac, parent_id, kind,
       avg(up_rssi)::real AS up_rssi, min(up_rssi_min) AS up_rssi_min, max(up_rssi_max) AS up_rssi_max,
       avg(ap_rssi)::real AS ap_rssi, min(ap_rssi_min) AS ap_rssi_min, max(ap_rssi_max) AS ap_rssi_max,
       avg(rtt_ms)::real AS rtt_ms, max(rtt_ms_max) AS rtt_ms_max, avg(loss)::real AS loss, sum(n) AS n
FROM link_5m GROUP BY 1, child_id, child_mac, parent_id, kind WITH NO DATA;

SELECT add_continuous_aggregate_policy('phone_5m', start_offset => INTERVAL '1 day', end_offset => INTERVAL '5 minutes', schedule_interval => INTERVAL '5 minutes');
SELECT add_continuous_aggregate_policy('phone_1h', start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '30 minutes');
SELECT add_continuous_aggregate_policy('node_5m',  start_offset => INTERVAL '1 day', end_offset => INTERVAL '5 minutes', schedule_interval => INTERVAL '5 minutes');
SELECT add_continuous_aggregate_policy('node_1h',  start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '30 minutes');
SELECT add_continuous_aggregate_policy('link_5m',  start_offset => INTERVAL '1 day', end_offset => INTERVAL '5 minutes', schedule_interval => INTERVAL '5 minutes');
SELECT add_continuous_aggregate_policy('link_1h',  start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '30 minutes');

-- Real-time aggregation: queries on the aggregates also see the newest raw rows not yet materialised.
ALTER MATERIALIZED VIEW phone_5m SET (timescaledb.materialized_only = false);
ALTER MATERIALIZED VIEW phone_1h SET (timescaledb.materialized_only = false);
ALTER MATERIALIZED VIEW node_5m  SET (timescaledb.materialized_only = false);
ALTER MATERIALIZED VIEW node_1h  SET (timescaledb.materialized_only = false);
ALTER MATERIALIZED VIEW link_5m  SET (timescaledb.materialized_only = false);
ALTER MATERIALIZED VIEW link_1h  SET (timescaledb.materialized_only = false);
