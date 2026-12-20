variable "name_prefix" {
  type = string
}

variable "aws_region" {
  type = string
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "api_security_group_id" {
  type = string
}

variable "web_security_group_id" {
  type = string
}

variable "worker_security_group_id" {
  type = string
}

variable "enable_container_insights" {
  type = bool
}

variable "log_retention_days" {
  type = number
}

# ── Images ────────────────────────────────────────────────────────────
variable "repository_urls" {
  description = "Map of app name (api/web/worker) → ECR repository URL."
  type        = map(string)
}

variable "image_tag" {
  type = string
}

# ── ALB target groups ─────────────────────────────────────────────────
variable "api_target_group_arn" {
  type = string
}

variable "web_target_group_arn" {
  type = string
}

# ── Secrets (Secrets Manager ARNs) ────────────────────────────────────
variable "database_url_secret_arn" {
  type = string
}

variable "redis_url_secret_arn" {
  type = string
}

variable "app_secret_arns" {
  description = "Map of logical secret key → Secrets Manager ARN."
  type        = map(string)
}

# ── Non-secret runtime config ─────────────────────────────────────────
variable "better_auth_url" {
  type = string
}

variable "web_url" {
  type = string
}

variable "cors_origins" {
  type = string
}

variable "log_level" {
  type = string
}

variable "trusted_proxy_hops" {
  description = "Reverse proxies in front of the API that append to X-Forwarded-For. 1 = the load balancer alone; 2 = a CDN in front of it."
  type        = number
  default     = 1

  validation {
    condition     = var.trusted_proxy_hops >= 1 && var.trusted_proxy_hops <= 8 && floor(var.trusted_proxy_hops) == var.trusted_proxy_hops
    error_message = "trusted_proxy_hops must be a whole number from 1 to 8: the API always sits behind at least the load balancer."
  }
}

variable "custom_domain_cname_target" {
  description = "API CUSTOM_DOMAIN_CNAME_TARGET: the host the dashboard tells customers to CNAME a custom status-page domain to. Empty leaves the variable unset, so the API uses its built-in default."
  type        = string
  default     = ""
}

variable "email_from" {
  type = string
}

variable "ses_region" {
  type = string
}

variable "ses_identity_arn" {
  type = string
}

variable "audit_logs_bucket" {
  type = string
}

variable "audit_logs_arn" {
  type = string
}

# ── Ports + sizing ────────────────────────────────────────────────────
variable "api_port" {
  type = number
}
variable "web_port" {
  type = number
}
variable "worker_concurrency" {
  type = number
}

variable "api_cpu" { type = number }
variable "api_memory" { type = number }
variable "api_desired_count" { type = number }
variable "api_min_count" { type = number }
variable "api_max_count" { type = number }

variable "web_cpu" { type = number }
variable "web_memory" { type = number }
variable "web_desired_count" { type = number }
variable "web_min_count" { type = number }
variable "web_max_count" { type = number }

variable "worker_cpu" { type = number }
variable "worker_memory" { type = number }
variable "worker_desired_count" { type = number }
variable "worker_min_count" { type = number }
variable "worker_max_count" { type = number }

variable "permissions_boundary_arn" {
  description = "ARN of the IAM policy set as the permissions boundary on every role this module creates."
  type        = string
}
