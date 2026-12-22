# ── Core ──────────────────────────────────────────────────────────────
variable "project" {
  description = "Project name; used as the resource name prefix."
  type        = string
  default     = "uptimeflow"
}

variable "environment" {
  description = "Deployment environment (dev | staging | production)."
  type        = string

  validation {
    condition     = contains(["dev", "staging", "production"], var.environment)
    error_message = "environment must be one of: dev, staging, production."
  }
}

variable "allowed_account_ids" {
  description = "AWS account IDs this environment may be applied to. Required, no default: the AWS provider refuses to plan or apply with credentials for any other account. Give each environment its own account."
  type        = list(string)

  validation {
    condition     = length(var.allowed_account_ids) > 0 && alltrue([for id in var.allowed_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "allowed_account_ids must list at least one 12-digit AWS account ID, e.g. [\"123456789012\"]. Set it in environments/<env>.tfvars."
  }
}

variable "iam_permissions_boundary_arn" {
  description = "ARN of the customer-managed IAM policy attached as the permissions boundary of every IAM role this stack creates. Required, no default: the policy must already exist in the target account, and the apply role is only allowed to create and change roles that carry it."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:policy/.+$", var.iam_permissions_boundary_arn))
    error_message = "iam_permissions_boundary_arn must be a customer-managed IAM policy ARN, e.g. arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary."
  }

  validation {
    condition     = contains(var.allowed_account_ids, try(split(":", var.iam_permissions_boundary_arn)[4], ""))
    error_message = "iam_permissions_boundary_arn must be a policy in one of allowed_account_ids."
  }
}

variable "aws_region" {
  description = "AWS region for all resources (SES domain is verified here too)."
  type        = string
  default     = "us-east-1"
}

# ── Networking ────────────────────────────────────────────────────────
variable "vpc_cidr" {
  description = "CIDR block for the VPC."
  type        = string
  default     = "10.0.0.0/16"
}

variable "az_count" {
  description = "Number of Availability Zones to span (2 minimum for HA)."
  type        = number
  default     = 2

  validation {
    condition     = var.az_count >= 2 && var.az_count <= 3
    error_message = "az_count must be 2 or 3."
  }
}

variable "single_nat_gateway" {
  description = "Use one shared NAT Gateway (cheap, dev) vs one per AZ (HA, prod)."
  type        = bool
  default     = true
}

# ── DNS / TLS ─────────────────────────────────────────────────────────
variable "domain_name" {
  description = "Apex domain (e.g. uptimeflow.in); used for SES and as the ACM base."
  type        = string
  default     = "uptimeflow.in"
}

variable "web_domain" {
  description = "Public hostname for the web app (e.g. app.uptimeflow.in)."
  type        = string
  default     = "app.uptimeflow.in"
}

variable "api_domain" {
  description = "Public hostname for the API (e.g. api.uptimeflow.in)."
  type        = string
  default     = "api.uptimeflow.in"
}

variable "route53_zone_id" {
  description = "Route53 hosted zone id for DNS validation + records. Empty to manage DNS elsewhere (e.g. Cloudflare)."
  type        = string
  default     = ""
}

variable "manage_route53_zone" {
  description = "Create a public Route 53 hosted zone for domain_name in this environment's account, holding A alias records to the load balancer for web_domain, api_domain and web_redirect_hosts, the SES DKIM and MAIL FROM records, and dns_records. It answers nothing until the registrar delegates the domain to its name servers (output route53_name_servers). False (the default) creates no zone. Not together with route53_zone_id."
  type        = bool
  default     = false

  validation {
    condition     = !(var.manage_route53_zone && var.route53_zone_id != "")
    error_message = "Set either manage_route53_zone or route53_zone_id, not both."
  }
}

variable "dns_records" {
  description = "Every other record set in the managed zone (manage_route53_zone), keyed by a stable id: name relative to domain_name (\"\" for the apex), type, ttl and values. Holds the records carried over from the previous DNS host. See modules/dns/variables.tf for the value formats."
  type = map(object({
    name    = string
    type    = string
    ttl     = number
    records = list(string)
  }))
  default = {}

  validation {
    condition     = length(var.dns_records) == 0 || var.manage_route53_zone
    error_message = "dns_records needs manage_route53_zone = true."
  }
}

variable "dns_ns_ttl" {
  description = "TTL of the managed zone's NS record (seconds). Keep it at or below the parent zone's delegation TTL (900 for .in) so a nameserver rollback takes effect quickly."
  type        = number
  default     = 900
}

variable "acm_certificate_arn" {
  description = "ARN of an existing ACM certificate covering web/api domains. Required for the HTTPS listener."
  type        = string
  default     = ""
}

variable "web_redirect_hosts" {
  description = "Hostnames that get a permanent (301) redirect to https://<web_domain>, path and query kept, e.g. [\"www.uptimeflow.in\"]. acm_certificate_arn must cover them. Empty (the default) creates no redirect rule."
  type        = list(string)
  default     = []
}

variable "alb_api_paths_on_all_hosts" {
  description = "Send the API paths (/api/*, /v1/*, /internal/*, /healthz, /readyz, /metrics) to the API on every host, not only api_domain. True (the default) keeps staging's routing. Set false when web_domain is its own host (production), so it never serves API responses or the API's HSTS header."
  type        = bool
  default     = true
}

# ── Application ports ─────────────────────────────────────────────────
variable "api_port" {
  description = "Container port the API listens on."
  type        = number
  default     = 4000
}

variable "web_port" {
  description = "Container port the web app listens on."
  type        = number
  default     = 3000
}

# ── ECR ───────────────────────────────────────────────────────────────
variable "ecr_repositories" {
  description = "Container images to host (one ECR repo each)."
  type        = list(string)
  default     = ["api", "worker", "web"]
}

variable "ecr_max_image_count" {
  description = "Number of tagged images to retain per repository."
  type        = number
  default     = 20
}

variable "image_tag" {
  description = "Image tag ECS task definitions pull. CI rolls new tags via update-service."
  type        = string
  default     = "latest"
}

# ── RDS PostgreSQL ────────────────────────────────────────────────────
variable "db_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.small"
}

variable "db_allocated_storage" {
  description = "Initial RDS storage (GiB)."
  type        = number
  default     = 20
}

variable "db_max_allocated_storage" {
  description = "Storage autoscaling ceiling (GiB)."
  type        = number
  default     = 100
}

variable "db_multi_az" {
  description = "Run RDS Multi-AZ (HA failover)."
  type        = bool
  default     = false
}

variable "db_backup_retention_days" {
  description = "Automated backup retention window (days). >0 enables PITR."
  type        = number
  default     = 7
}

variable "db_name" {
  description = "Initial database name."
  type        = string
  default     = "uptimeflow"
}

variable "db_username" {
  description = "Master username."
  type        = string
  default     = "uptimeflow"
}

variable "db_monitoring_interval" {
  description = "Enhanced Monitoring granularity in seconds (0 disables)."
  type        = number
  default     = 60
}

variable "db_performance_insights" {
  description = "Enable RDS Performance Insights."
  type        = bool
  default     = true
}

# ── ElastiCache Redis ─────────────────────────────────────────────────
variable "redis_node_type" {
  description = "ElastiCache node type."
  type        = string
  default     = "cache.t4g.small"
}

variable "redis_num_cache_clusters" {
  description = "Number of nodes (>=2 enables automatic failover)."
  type        = number
  default     = 1
}

variable "redis_multi_az" {
  description = "Enable Multi-AZ with automatic failover (needs num_cache_clusters >= 2)."
  type        = bool
  default     = false
}

variable "redis_engine_version" {
  description = "Redis engine version."
  type        = string
  default     = "7.1"
}

# ── S3 ────────────────────────────────────────────────────────────────
variable "s3_versioning" {
  description = "Enable versioning on data buckets."
  type        = bool
  default     = true
}

variable "s3_force_destroy" {
  description = "Allow Terraform to delete non-empty buckets (dev convenience)."
  type        = bool
  default     = false
}

variable "s3_noncurrent_expiration_days" {
  description = "Expire noncurrent object versions after N days."
  type        = number
  default     = 90
}

variable "alb_access_logs_enabled" {
  description = "Ship ALB access logs to the logs bucket."
  type        = bool
  default     = true
}

# ── Email (SES) ───────────────────────────────────────────────────────
variable "email_from" {
  description = "Default From address (must be within the verified SES domain)."
  type        = string
  default     = "alerts@uptimeflow.in"
}

# ── ECS service sizing ────────────────────────────────────────────────
variable "api_cpu" {
  type    = number
  default = 512
}
variable "api_memory" {
  type    = number
  default = 1024
}
variable "api_desired_count" {
  type    = number
  default = 2
}
variable "api_min_count" {
  type    = number
  default = 2
}
variable "api_max_count" {
  type    = number
  default = 6
}

variable "web_cpu" {
  type    = number
  default = 256
}
variable "web_memory" {
  type    = number
  default = 512
}
variable "web_desired_count" {
  type    = number
  default = 2
}
variable "web_min_count" {
  type    = number
  default = 2
}
variable "web_max_count" {
  type    = number
  default = 4
}

variable "worker_cpu" {
  type    = number
  default = 512
}
variable "worker_memory" {
  type    = number
  default = 1024
}
variable "worker_desired_count" {
  type    = number
  default = 1
}
variable "worker_min_count" {
  type    = number
  default = 1
}
variable "worker_max_count" {
  type    = number
  default = 4
}

variable "worker_concurrency" {
  description = "BullMQ worker concurrency per task."
  type        = number
  default     = 10
}

# ── Application config (non-secret) ───────────────────────────────────
variable "cors_origins" {
  description = "Comma-separated extra CORS origins (web_url is always trusted)."
  type        = string
  default     = ""
}

variable "log_level" {
  description = "Application log level."
  type        = string
  default     = "info"
}

variable "custom_domain_cname_target" {
  description = "Host the dashboard tells customers to point a custom status-page domain at (API CUSTOM_DOMAIN_CNAME_TARGET). Empty (the default) leaves it unset, so the API uses its built-in default."
  type        = string
  default     = ""

  validation {
    condition     = var.custom_domain_cname_target == "" || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.custom_domain_cname_target))
    error_message = "custom_domain_cname_target must be empty or a lowercase hostname."
  }
}

variable "trusted_proxy_hops" {
  description = "Reverse proxies in front of the API that append to X-Forwarded-For. 1 = the load balancer alone. Raise to 2 only when a CDN (e.g. Cloudflare, proxied) sits in front of it AND the load balancer accepts traffic from that CDN only; otherwise a client that bypasses the CDN chooses its own address."
  type        = number
  default     = 1
}

# ── Observability ─────────────────────────────────────────────────────
variable "enable_container_insights" {
  description = "Enable ECS Container Insights."
  type        = bool
  default     = true
}

variable "log_retention_days" {
  description = "CloudWatch log retention for app logs (days)."
  type        = number
  default     = 30
}

variable "alarm_email" {
  description = "Email subscribed to the CloudWatch alarm SNS topic. Empty to skip subscription."
  type        = string
  default     = ""
}

variable "enable_cloudtrail" {
  description = "Create an account CloudTrail trail (management events from every region, log file validation) delivering to a dedicated private bucket, <name_prefix>-cloudtrail. False (the default) creates none."
  type        = bool
  default     = false
}

variable "cloudtrail_retention_days" {
  description = "Days the trail's log files are kept."
  type        = number
  default     = 365
}

# ── Safety ────────────────────────────────────────────────────────────
variable "enable_deletion_protection" {
  description = "Protect RDS and the ALB from accidental deletion (enable in prod)."
  type        = bool
  default     = false
}

# ── CI/CD (GitHub OIDC) ───────────────────────────────────────────────
variable "github_owner" {
  description = "GitHub org/user that owns the repo (OIDC trust)."
  type        = string
  default     = "uptime-flow"
}

variable "github_repo" {
  description = "GitHub repository name (OIDC trust)."
  type        = string
  default     = "uptimeflow"
}

# The repository has been on GitHub's immutable OIDC subject format since its
# transfer to the uptime-flow organization, so its subjects carry both IDs:
# "repo:uptime-flow@371346451/uptimeflow@1270417189:…". The defaults are this
# repository's; a fork or a renamed copy sets all four values, or nulls both
# IDs for a repository that still has name-based subjects.
variable "github_owner_id" {
  description = "Numeric GitHub ID of github_owner (OIDC trust). Set together with github_repo_id; both null selects the name-based subject. See modules/github_oidc."
  type        = string
  default     = "371346451"
}

variable "github_repo_id" {
  description = "Numeric GitHub ID of the repository (OIDC trust). Set together with github_owner_id. See modules/github_oidc."
  type        = string
  default     = "1270417189"
}

variable "github_deploy_environment" {
  description = "GitHub Actions environment whose jobs may assume the deploy role, e.g. \"production\". Null (the default) keeps the push-to-main subject that ci.yml's staging deploy uses. See modules/github_oidc."
  type        = string
  default     = null
}

variable "github_additional_trusted_subjects" {
  description = "Further exact OIDC subjects that may assume the deploy role, next to the one built from github_owner, github_repo, their IDs and the branch or environment. Only while a repository transfer or rename makes GitHub issue the same runs a different subject; empty otherwise. See modules/github_oidc."
  type        = list(string)
  default     = []
  nullable    = false
}
