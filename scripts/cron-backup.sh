#!/bin/bash
# Backup giornaliero del database di produzione via cron, da eseguire
# sull'HOST (non dentro un container): nessuna automazione eseguiva mai
# scripts/backup.sh o l'equivalente di deploy.sh fuori da un deploy, quindi
# fino ad oggi non esisteva alcun backup se non quello (opzionale) pre-deploy.
#
# Stessa pipeline di scripts/deploy.sh (pg_dump nel container postgres via
# `exec`, gzip + cifratura AES-256 sull'host): scripts/backup.sh non si usa
# qui perché assume di girare DENTRO un container con accesso diretto a
# postgres:5432, condizione che sull'host non vale.
#
# Setup (una tantum, come utente deploy sul server):
#   crontab -e
#   0 3 * * * /opt/insegnami/scripts/cron-backup.sh >> /opt/insegnami/backups/cron-backup.log 2>&1

set -e
set -o pipefail

APP_DIR="/opt/insegnami"
COMPOSE_FILE="docker-compose.prod.yml"
BACKUP_DIR="$APP_DIR/backups"
RETENTION_DAYS=${BACKUP_RETENTION_DAYS:-30}

cd "$APP_DIR"

if [ -f "$APP_DIR/.env" ]; then
  set -a
  source "$APP_DIR/.env"
  set +a
fi

if [ -z "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  echo "$(date -Iseconds) ERROR: BACKUP_ENCRYPTION_KEY non impostata in $APP_DIR/.env — backup saltato."
  exit 1
fi

mkdir -p "$BACKUP_DIR"

TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
BACKUP_FILE="$BACKUP_DIR/insegnami_backup_${TIMESTAMP}.sql.gz.enc"

echo "$(date -Iseconds) Avvio backup cifrato -> $BACKUP_FILE"

docker compose -f "$COMPOSE_FILE" exec -T postgres \
    pg_dump -U "${POSTGRES_USER:-insegnami}" "${POSTGRES_DB:-insegnami}" \
  | gzip \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
      -pass env:BACKUP_ENCRYPTION_KEY \
      -out "$BACKUP_FILE"

if [ -s "$BACKUP_FILE" ]; then
  echo "$(date -Iseconds) Backup completato: $(du -h "$BACKUP_FILE" | cut -f1)"
else
  echo "$(date -Iseconds) ERROR: file di backup vuoto o mancante"
  rm -f "$BACKUP_FILE"
  exit 1
fi

find "$BACKUP_DIR" -name "insegnami_backup_*.sql.gz.enc" -type f -mtime +"$RETENTION_DAYS" -delete
find "$BACKUP_DIR" -name "backup_*.sql.gz.enc" -type f -mtime +"$RETENTION_DAYS" -delete

echo "$(date -Iseconds) Backup cron terminato."
