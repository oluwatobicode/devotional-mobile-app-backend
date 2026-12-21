#!/usr/bin/env bash
# samples api cpu/rss, postgres container cpu/mem and db connections every 2 s
# usage: load/monitor.sh <api-pid> <out.csv> [container] [db]
PID=$1
OUT=$2
PG=${3:-lamba-postgres-1}
DB=${4:-lamba_load}
echo "time,api_cpu_pct,api_rss_mb,pg_cpu_pct,pg_mem,db_conns,db_active,lock_waits" > "$OUT"
while kill -0 "$PID" 2>/dev/null; do
  read -r CPU RSS < <(ps -o %cpu=,rss= -p "$PID")
  PGS=$(docker stats --no-stream --format '{{.CPUPerc}},{{.MemUsage}}' "$PG" | sed 's/%//; s/ \/.*//')
  CONNS=$(docker exec "$PG" psql -U lamba -d postgres -Atc "select count(*), count(*) filter (where state='active'), count(*) filter (where wait_event_type='Lock') from pg_stat_activity where datname='$DB'" | tr '|' ',')
  echo "$(date +%H:%M:%S),$CPU,$((RSS / 1024)),$PGS,$CONNS" >> "$OUT"
  sleep 2
done
