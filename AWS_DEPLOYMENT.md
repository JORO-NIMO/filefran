# AWS Deployment Guide for FileFran

This guide explains how to deploy FileFran (`filefran.safespaceshub.com`) to **Amazon Web Services (AWS)** using either **Option A: AWS EC2 / Lightsail (Fastest & Simplest)** or **Option B: Amazon ECS (Elastic Container Service) with AWS Fargate & S3**.

---

## 🏗️ Architecture Overview

```mermaid
flowchart LR
    Dev[Developer / User] -->|HTTPS Requests| Route53[Route 53 DNS<br/>filefran.safespaceshub.com]
    Route53 --> Nginx[Nginx SSL Reverse Proxy]
    Nginx --> App[FileFran Docker App<br/>Port 3000]
    App --> S3[(AWS S3 Bucket<br/>filefran-safespaceshub-storage)]
    Whop[Whop.com Webhook] -->|Payment Events| App
```

---

## ⚡ Option A: Rapid AWS EC2 / Lightsail Deployment

### 1. Launch Instance
- **OS**: Ubuntu 24.04 LTS (x86_64 or ARM64)
- **Instance Size**: `t3.small` or `t4g.small` (2 vCPU, 2GB RAM minimum recommended for image compression)
- **Security Group**:
  - Inbound: Port 22 (SSH), Port 80 (HTTP), Port 443 (HTTPS)

### 2. Configure Route 53 or DNS
Point an `A-Record` for `filefran.safespaceshub.com` to the Elastic IP of your EC2 instance.

### 3. Deploy via Automated Script
Clone your repository or upload project files:
```bash
git clone <repo-url> /opt/filefran
cd /opt/filefran

# Configure your production environment
cp .env.example .env
nano .env

# Run automated deployment
chmod +x deploy-aws.sh
./deploy-aws.sh
```

---

## 🌐 Option B: AWS ECS Fargate + Amazon S3

### 1. Deploy CloudFormation Stack
Use the included `aws-cloudformation.yml`:
```bash
aws cloudformation create-stack \
  --stack-name filefran-infrastructure \
  --template-body file://aws-cloudformation.yml \
  --capabilities CAPABILITY_IAM \
  --region us-east-1
```

### 2. Push Container to Amazon ECR
```bash
# Authenticate Docker to ECR
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin <aws-account-id>.dkr.ecr.us-east-1.amazonaws.com

# Build and tag
docker build -t filefran .
docker tag filefran:latest <aws-account-id>.dkr.ecr.us-east-1.amazonaws.com/filefran:latest

# Push
docker push <aws-account-id>.dkr.ecr.us-east-1.amazonaws.com/filefran:latest
```

### 3. Set Environment Secrets in AWS Systems Manager / ECS Task Definition
```env
AWS_REGION=us-east-1
AWS_S3_BUCKET=filefran-safespaceshub-storage
WHOP_CHECKOUT_URL=https://whop.com/safespaceshub/filefran
ADMIN_EMAIL=admin@safespaceshub.com
ADMIN_PASSWORD=YourStrongAdminPassword
```
