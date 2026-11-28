# GitHub Actions CI/CD to the existing EC2 instance

FileFran deploys to the existing Ubuntu EC2 host in **us-east-1**. GitHub Actions builds an immutable Docker image, publishes it to ECR, then asks the EC2 instance to deploy it through Systems Manager (SSM). No SSH key or permanent AWS access key is stored in GitHub.

## What the pipeline does

1. On pull requests to `main`, run `npm ci` and the integration suite against a temporary CI SQLite database and local storage.
2. On pushes to `main` (and manual dispatch), build the Docker image and tag it with the full Git commit SHA.
3. Authenticate to AWS using GitHub's OIDC identity and push to ECR.
4. Invoke the existing EC2 instance through SSM.
5. EC2 pulls the exact image, recreates the Compose service without rebuilding, and checks `http://127.0.0.1:3000/health`.
6. If the new container fails its health check, the deploy script restores the image that was running before the deployment and fails the workflow.

The workflow transfers the reviewed Compose manifest from the Git commit to `/opt/imageinfra` before running the deploy script, so the EC2 host does not need GitHub credentials or a separate `git pull`. The previous Compose file is saved as `docker-compose.yml.before-ci-cd`. The script deliberately does not remove Docker volumes. The existing `imageinfra_filefran_data` volume and production `.env` remain in place.

## One-time AWS Console setup (us-east-1)

### 1. Find and prepare the EC2 instance

In **EC2 → Instances**, select the existing FileFran instance and note its instance ID. Confirm it is Ubuntu and that the current deployment directory is `/opt/imageinfra` (or change `FILEFRAN_APP_DIR` in the deploy script before use).

The instance must have:
- Docker Engine and the Docker Compose plugin installed.
- AWS CLI v2 installed and available as `aws` (the deployment script uses it to authenticate Docker to ECR).
- The current FileFran Compose deployment in `/opt/imageinfra`.
- A populated production `/opt/imageinfra/.env` with a strong unique `JWT_SECRET`, explicit `ADMIN_EMAIL` and `ADMIN_PASSWORD`, `SUPER_ADMIN_EMAILS` for the intended superadmin, `AWS_USE_INSTANCE_ROLE=true`, and `USE_S3_LOCAL_FALLBACK=false`.
- The SSM Agent installed and online in Systems Manager → Fleet Manager.
- Outbound HTTPS access to AWS ECR and Systems Manager endpoints.

Do not replace or delete the existing data volume. Before the first automated deployment, take an EBS snapshot or another verified backup of the volume containing `/app/data`.

### 2. Create the ECR repository

Open **Amazon ECR → Private registry → Repositories → Create repository**:
- Visibility: Private
- Repository name: `filefran`
- Region: `us-east-1`
- Tag immutability: Enabled (recommended)
- Scan on push: Enabled

Copy the AWS account ID from the console. The repository URI will be `ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com/filefran`.

### 3. Give EC2 permission to pull images and use S3

Open **IAM → Roles** and create (or update) an EC2 instance role trusted by `ec2.amazonaws.com`. Attach:
- `AmazonSSMManagedInstanceCore`
- A least-privilege inline policy allowing ECR image pulls: `ecr:GetAuthorizationToken` on `*`, and `ecr:BatchCheckLayerAvailability`, `ecr:GetDownloadUrlForLayer`, `ecr:BatchGetImage` on the FileFran ECR repository ARN.
- An S3 policy for the actual FileFran bucket, allowing only the required `s3:ListBucket` on the bucket and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on its object ARN.

Attach the role to the existing instance using **EC2 → Instances → Actions → Security → Modify IAM role**. If the instance already has a role, add these permissions to that role rather than replacing it. The app is configured to use the EC2 instance role credential provider; static AWS access keys are not needed.

### 4. Create the GitHub Actions OIDC provider and deploy role

In **IAM → Identity providers**, add an OpenID Connect provider:
- Provider URL: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

Create an IAM role for web identity. Its trust policy should restrict the subject to this repository and the production branch:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:JORO-NIMO/filefran:environment:production"
      }
    }
  }]
}
```

Replace `ACCOUNT_ID`. Attach an inline permissions policy allowing:
- ECR push actions on the `filefran` repository: `ecr:BatchCheckLayerAvailability`, `ecr:CompleteLayerUpload`, `ecr:InitiateLayerUpload`, `ecr:PutImage`, `ecr:UploadLayerPart`.
- `ecr:GetAuthorizationToken` on `*`.
- `ssm:SendCommand` on the EC2 instance and the AWS-managed `AWS-RunShellScript` document.
- `ssm:GetCommandInvocation` on `*` (SSM command invocation resources do not provide a practical per-instance restriction for this read operation).

Use the exact instance ARN and ECR repository ARN for resource restrictions wherever supported.

## Configure GitHub repository variables

In **GitHub → JORO-NIMO/filefran → Settings → Secrets and variables → Actions → Variables**, add:

| Variable | Value |
|---|---|
| `AWS_ROLE_ARN` | ARN of the GitHub OIDC deploy role |
| `AWS_ACCOUNT_ID` | 12-digit AWS account ID |
| `ECR_REPOSITORY` | `filefran` |
| `EC2_INSTANCE_ID` | Existing EC2 instance ID |

Create a GitHub Environment named **production**. In its deployment branch rules, allow only **main**. Require approval for production deployments if another reviewer is available. Because the workflow uses this environment, the OIDC trust policy subject must be `repo:JORO-NIMO/filefran:environment:production` (not the branch-form subject). The workflows do not need AWS access-key secrets.

## Prepare the EC2 host before enabling deployment

Ensure the current app directory is `/opt/imageinfra`, the Compose file is updated from this branch, and `.env` exists. Keep the existing production values and add the required explicit admin credentials. Set `AWS_USE_INSTANCE_ROLE=true` and `USE_S3_LOCAL_FALLBACK=false` for the EC2 instance role and S3-backed production storage. Do not copy `.env` into GitHub.

For S3-backed storage, verify the instance role grants access to the bucket configured in the Compose file (`filefran-safespaceshub-storage`) or update the Compose bucket value to the actual production bucket. The instance role must have permission to that same bucket.

## Activate safely

1. Review and merge this CI/CD branch into `main`.
2. Complete the AWS and GitHub configuration above.
3. Confirm the EC2 instance is SSM-managed and its instance role can pull from ECR and access the configured S3 bucket.
4. Run **Actions → Deploy FileFran to EC2 → Run workflow** once.
5. Verify the deployment workflow succeeds and open `https://filefran.safespaceshub.com/health`.

The deploy job uses the immutable commit SHA, not a mutable `latest` tag. Never run `docker compose down -v` on the production host. This deployment mechanism keeps the current Compose volume and .env file intact.

## Important existing test-fixture note

The current integration test suite uses a fixed admin test login. CI sets a disposable database path and test-only credentials so the test data is not written to the production database. Never reuse CI credentials as production credentials.
