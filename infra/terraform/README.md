# UptimeFlow — AWS Infrastructure (Terraform)

Production-grade AWS infrastructure for UptimeFlow on ECS Fargate, following the
AWS Well-Architected Framework. One reusable root module serves `dev`, `staging`,
and `production` via `environments/*.tfvars`.

## Architecture

```
                       Route53 / Cloudflare (DNS)
                                 │
                         ACM (TLS) │
                    ┌──────────────▼──────────────┐
   internet ──443──►│  Application Load Balancer   │  (public subnets, multi-AZ)
                    └───────┬─────────────┬────────┘
              host=api / path /api,/v1    │ default
                            │             │
                    ┌───────▼──────┐ ┌────▼───────┐   ┌──────────────┐
                    │ api service  │ │ web service│   │worker service│  (private subnets)
                    │ Fargate ≥2   │ │ Fargate ≥2 │   │ Fargate ≥1   │
                    └───┬─────┬────┘ └────────────┘   └──┬────────┬──┘
                        │     │                          │        │
                  ┌─────▼─┐ ┌─▼───────────────┐    ┌─────▼─┐  ┌───▼────────┐
                  │  RDS  │ │  ElastiCache    │◄───┤ Redis │  │ SES (email)│
                  │  PG   │ │  Redis (queues) │    └───────┘  └────────────┘
                  └───────┘ └─────────────────┘
   Secrets Manager → injected as task secrets   CloudWatch Logs/Metrics/Alarms
   ECR → images          S3 → audit-log archive + ALB access logs
   GitHub OIDC role → CI pushes images & deploys (no static keys)
```

## Modules

| Module | Provisions |
|---|---|
| `network` | VPC, public/private subnets (per AZ), IGW, NAT gateway(s), route tables |
| `security` | Security groups (alb → api/web → rds/redis; worker egress-only) |
| `ecr` | One immutable, scan-on-push ECR repo per app + lifecycle policies |
| `s3` | Audit-log bucket (versioned, lifecycle) + ALB access-log bucket |
| `ses` | SES domain identity, DKIM, custom MAIL FROM, config set → CloudWatch |
| `secrets` | Secrets Manager: generated auth/metrics secrets + external placeholders |
| `rds` | PostgreSQL 16 (gp3, encrypted, backups, enhanced monitoring, PI) + URL secret |
| `redis` | ElastiCache Redis (encryption in transit+rest, auth token) + URL secret |
| `alb` | ALB, HTTPS listener, HTTP→HTTPS redirect, api/web target groups + routing |
| `ecs` | Cluster (Container Insights), task defs, services, autoscaling, IAM, log groups |
| `observability` | SNS alarm topic, CloudWatch alarms (ALB/ECS/RDS/Redis), dashboard |
| `github_oidc` | GitHub Actions OIDC provider + least-privilege deploy role |

## Tests

`tests/*.tftest.hcl` run offline against a mocked AWS provider (no
credentials, no backend), in CI and locally:

```bash
cd infra/terraform
terraform init -backend=false
terraform test
```

They cover rules `terraform validate` cannot reach, such as the alb module
rejecting a missing or non-ACM `acm_certificate_arn` at plan time.

## Prerequisites (once per AWS account)

1. **State bucket** — create the S3 backend bucket (private, versioned, encrypted).
   See the header of `backend.tf` for the exact commands.
2. **ACM certificate** — request/import a cert in `aws_region` covering
   `web_domain` + `api_domain` (e.g. `app.uptimeflow.in`, `api.uptimeflow.in`).
   Put its ARN in `acm_certificate_arn`.
3. **Terraform ≥ 1.11** (CI pins 1.15.7) and AWS credentials with admin (for
   the first apply). The S3 backend uses native state locking
   (`use_lockfile = true`), which is GA from 1.11; older versions cannot lock
   the state. No DynamoDB lock table is needed.

## Deploy

```bash
cd infra/terraform

terraform version   # must be >= 1.11 for the S3 lockfile

# Initialize against the remote state (distinct key per environment).
# Staging first:
terraform init \
  -backend-config="bucket=uptimeflow-tfstate" \
  -backend-config="key=staging/terraform.tfstate" \
  -backend-config="region=us-east-1"

# Review, then apply the reviewed plan.
terraform plan  -var-file=environments/staging.tfvars -out=staging.tfplan
terraform apply staging.tfplan

# Production uses the same bucket with its own key. Re-run init with
# -reconfigure when switching environments in one working copy.
terraform init -reconfigure \
  -backend-config="bucket=uptimeflow-tfstate" \
  -backend-config="key=production/terraform.tfstate" \
  -backend-config="region=us-east-1"
terraform plan  -var-file=environments/production.tfvars -out=production.tfplan
terraform apply production.tfplan
```

While a plan or apply runs, Terraform holds `<key>.tflock` in the state bucket.
If a run is killed and leaves the lock behind, release it with
`terraform force-unlock <LOCK_ID>` only after confirming no other run is active.

### First-apply notes (bootstrapping)

- ECR repos are created empty. Until the first images are pushed, the ECS
  services will not reach a steady state — that's expected. Push images via CI
  (set `DEPLOY_ENABLED=true`) or manually, then the services stabilize.
- Each environment names the AWS account it may run in (`allowed_account_ids`
  in its tfvars; required). A plan with credentials for any other account stops
  before touching anything. Use a separate account per environment: the GitHub
  OIDC provider is account-wide and the SES identity is per account and region,
  so staging and production in one account would collide on both.
- Every IAM role the stack creates carries a permissions boundary
  (`iam_permissions_boundary_arn`, required). See "IAM permissions boundary"
  below; the policy must exist before the first apply.
- `terraform apply` generates the DB password and Redis auth token and stores the
  composed `DATABASE_URL` / `REDIS_URL` in Secrets Manager automatically — no
  manual URL assembly. (Generated values live in encrypted remote state; keep the
  state bucket locked down.)

### IAM permissions boundary

The six roles the stack creates (ECS execution, the api/web/worker task roles,
RDS enhanced monitoring, and the GitHub Actions deploy role) all get the
permissions boundary named by `iam_permissions_boundary_arn`. A role's
effective permissions are its own policies intersected with the boundary, so
the boundary caps what any inline policy on those roles can grant. The apply
role is only allowed to create or change these roles when they carry this
boundary, which stops it from granting itself more through a role it creates.

`bootstrap/workload-permissions-boundary.json` allows exactly what the roles'
own policies and their two AWS-managed policies
(`AmazonECSTaskExecutionRolePolicy`, `AmazonRDSEnhancedMonitoringRole`) need,
scoped to this stack's names. If you widen a role's policy, widen the boundary
too, or the new permission has no effect.

Create it once per account, before the first apply, with an identity that can
manage IAM policies (not the Terraform apply role):

```bash
ACCOUNT_ID=357768534604 REGION=us-east-1 NAME_PREFIX=uptimeflow-staging
sed -e "s/__ACCOUNT_ID__/$ACCOUNT_ID/g" -e "s/__REGION__/$REGION/g" \
    -e "s/__NAME_PREFIX__/$NAME_PREFIX/g" \
    bootstrap/workload-permissions-boundary.json > /tmp/boundary.json
aws iam create-policy --policy-name "$NAME_PREFIX-workload-boundary" \
    --policy-document file:///tmp/boundary.json
```

Then set `iam_permissions_boundary_arn` to the returned ARN in the
environment's tfvars.

### Post-apply: populate external secrets

The `secrets` module creates placeholders (value `CHANGE_ME`, Terraform ignores
later changes). Set the real values once:

```bash
P=uptimeflow-production/app
aws secretsmanager put-secret-value --secret-id $P/stripe-secret-key      --secret-string 'sk_live_…'
aws secretsmanager put-secret-value --secret-id $P/stripe-webhook-secret  --secret-string 'whsec_…'
aws secretsmanager put-secret-value --secret-id $P/stripe-publishable-key --secret-string 'pk_live_…'
aws secretsmanager put-secret-value --secret-id $P/github-client-id       --secret-string '…'
aws secretsmanager put-secret-value --secret-id $P/github-client-secret   --secret-string '…'
aws secretsmanager put-secret-value --secret-id $P/google-client-id       --secret-string '…'
aws secretsmanager put-secret-value --secret-id $P/google-client-secret   --secret-string '…'
aws secretsmanager put-secret-value --secret-id $P/resend-api-key         --secret-string '…'   # only if used
```

Force a new deployment so tasks pick up changed secrets:
`aws ecs update-service --cluster uptimeflow-production --service uptimeflow-production-api --force-new-deployment`.

Until a real value is stored, the API reads `CHANGE_ME` as "not set": billing
and that OAuth provider stay off, the Stripe webhook answers 503, and startup
logs the names of the secrets it ignored. The placeholder is never used as a
credential.

Store each pair in the same step — the Stripe API key with the webhook secret,
and each OAuth client id with its client secret. A real value next to a
placeholder fails startup (the new tasks exit and the running ones stay), as
does a webhook secret that is not a Stripe `whsec_…` signing secret.

### DNS & SES

- Point `web_domain`/`api_domain` at `alb_dns_name` (CNAME, or Route53 alias via
  `alb_zone_id`).
- Publish the SES DKIM records: if `route53_zone_id` is set they're created
  automatically; otherwise publish the `ses_dkim_tokens` output as CNAMEs and
  request production SES access (exit the sandbox).

### Wire CI/CD

Set repo **secret** `AWS_DEPLOY_ROLE_ARN` = `terraform output
github_actions_deploy_role_arn`, and the **variables** listed in
`.github/workflows/ci.yml` (`DEPLOY_ENABLED`, `AWS_REGION`, `ECS_CLUSTER`,
`ECS_SUBNETS`, `ECS_SECURITY_GROUP`, `NEXT_PUBLIC_API_URL`). On push to `main`,
CI builds images → pushes to ECR → runs the migration task → rolls the services.

## Cost levers

`environments/dev.tfvars` uses a shared NAT, micro instances, single nodes, and
short retention. Production uses 3 AZs, NAT per AZ, Multi-AZ RDS/Redis, deletion
protection, and longer retention. Tune instance classes and `*_min/max_count`
to your load. See `docs/disaster-recovery.md` for backup/restore.
