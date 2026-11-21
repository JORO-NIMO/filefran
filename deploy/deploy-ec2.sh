#!/usr/bin/env bash
set -Eeuo pipefail

IMAGE="${1:?Usage: deploy-ec2.sh <image-uri> <ecr-registry> <aws-region>}"
REGISTRY="${2:?Missing ECR registry}"
REGION="${3:-us-east-1}"
APP_DIR="${FILEFRAN_APP_DIR:-/opt/imageinfra}"
SERVICE="filefran"

cd "$APP_DIR"
test -f docker-compose.yml || { echo "docker-compose.yml missing in $APP_DIR" >&2; exit 1; }
test -s .env || { echo "Production .env missing in $APP_DIR; refusing deployment." >&2; exit 1; }

if ! docker info >/dev/null 2>&1; then
  echo "Docker daemon is unavailable." >&2
  exit 1
fi

export FILEFRAN_IMAGE="$IMAGE"
export AWS_REGION="$REGION"
export AWS_USE_INSTANCE_ROLE=true
export USE_S3_LOCAL_FALLBACK=false

PREVIOUS_IMAGE="$(docker inspect --format '{{.Config.Image}}' filefran-service 2>/dev/null || true)"

echo "Authenticating to ECR in $REGION..."
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"

echo "Pulling immutable release image: $IMAGE"
docker compose pull "$SERVICE"

rollback_previous() {
  if [ -n "$PREVIOUS_IMAGE" ]; then
    echo "Restoring previous image: $PREVIOUS_IMAGE" >&2
    export FILEFRAN_IMAGE="$PREVIOUS_IMAGE"
    docker compose up -d --no-build --force-recreate "$SERVICE" || true
  fi
}

echo "Starting new FileFran container..."
if ! docker compose up -d --no-build --force-recreate "$SERVICE"; then
  echo "Compose failed to start the new release; attempting rollback." >&2
  rollback_previous
  exit 1
fi

echo "Waiting for FileFran health endpoint..."
HEALTHY=false
for attempt in $(seq 1 30); do
  if curl --fail --silent --show-error http://127.0.0.1:3000/health >/tmp/filefran-health.json 2>/dev/null; then
    if grep -q '"status":"healthy"' /tmp/filefran-health.json; then
      HEALTHY=true
      break
    fi
  fi
  sleep 5
done

if [ "$HEALTHY" != true ]; then
  echo "New release failed health check; attempting rollback." >&2
  rollback_previous
  if [ -n "$PREVIOUS_IMAGE" ]; then
    for attempt in $(seq 1 12); do
      if curl --fail --silent http://127.0.0.1:3000/health >/dev/null; then
        echo "Rollback restored previous image: $PREVIOUS_IMAGE" >&2
        exit 1
      fi
      sleep 5
    done
  fi
  echo "Rollback could not confirm a healthy previous release." >&2
  docker compose ps >&2 || true
  docker compose logs --tail=100 "$SERVICE" >&2 || true
  exit 1
fi

echo "Deployment healthy:"
cat /tmp/filefran-health.json
echo "Running image: $IMAGE"
