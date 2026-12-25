#!/bin/bash
# ==============================================================================
# NIYAT E-Commerce VPS Zero-Downtime Deployment Script
# Usage: bash deploy.sh
# ==============================================================================

set -euo pipefail

cd /var/www/niyatuae.com

echo "🚀 [1/6] Pulling latest code from git..."
git pull origin main

echo "📦 [2/6] Installing dependencies..."
npm install --legacy-peer-deps

echo "🏗️  [3/6] Building Next.js production application..."
npm run build

echo "🔄 [4/6] Syncing build artifacts to .next-deploy (prevents CSS/asset hash mismatch)..."
rm -rf .next-deploy-next
cp -r .next .next-deploy-next
chmod -R a+rX .next .next-deploy-next
rm -rf .next-deploy-prev
if [ -d ".next-deploy" ]; then
  mv .next-deploy .next-deploy-prev
fi
mv .next-deploy-next .next-deploy

echo "📁 [5/6] Ensuring uploads directory permissions..."
mkdir -p public/uploads/products public/uploads/banners public/uploads/categories
chmod -R 775 public/uploads

echo "♻️  [6/6] Restarting PM2 process with updated build & environment..."
pm2 restart niyat-store --update-env || pm2 start ecosystem.config.cjs

echo "✅ Deployment completed successfully! NIYAT E-Commerce is live."
