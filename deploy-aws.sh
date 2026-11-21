#!/bin/bash
# ==============================================================================
# FileFran AWS EC2 / Lightsail Deployment Script
# Domain: filefran.safespaceshub.com
# ==============================================================================

set -e

echo "🚀 Starting FileFran AWS Deployment..."

# 1. Update OS and install Docker & Docker Compose
echo "📦 Installing system dependencies and Docker..."
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl gnupg lsb-release nginx certbot python3-certbot-nginx

# Install Docker if not present
if ! command -v docker &> /dev/null; then
    curl -fsSL https://get.docker.com -o get-docker.sh
    sudo sh get-docker.sh
    sudo usermod -aG docker $USER
fi

# 2. Build Docker Container
echo "🐳 Building FileFran container..."
sudo docker compose build

# 3. Setup Nginx Configuration for filefran.safespaceshub.com
echo "⚙️ Configuring Nginx reverse proxy..."
sudo cp nginx.conf /etc/nginx/sites-available/filefran
sudo ln -sf /etc/nginx/sites-available/filefran /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default

# Test Nginx
sudo nginx -t

# 4. Obtain Let's Encrypt SSL Certificate
echo "🔒 Requesting SSL certificate from Let's Encrypt for filefran.safespaceshub.com..."
sudo certbot --nginx -d filefran.safespaceshub.com --non-interactive --agree-tos -m admin@safespaceshub.com || {
    echo "⚠️ Certbot could not verify DNS yet. Ensure Route 53 or DNS A-Record points to this server IP."
}

# 5. Launch Container Service
echo "🚀 Starting FileFran application container..."
sudo docker compose up -d

echo "✅ FileFran deployment complete! Accessible at https://filefran.safespaceshub.com"
