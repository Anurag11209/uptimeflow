variable "name_prefix" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "security_group_id" {
  type = string
}

variable "certificate_arn" {
  description = "ACM certificate ARN for the HTTPS listener (must cover web + api hosts)."
  type        = string

  # The root acm_certificate_arn defaults to "", and an empty value is accepted
  # all the way to apply, which then fails creating the HTTPS listener after the
  # VPC, RDS and the rest already exist. Reject it at plan time instead.
  validation {
    condition     = can(regex("^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/[0-9a-f-]+$", var.certificate_arn))
    error_message = "certificate_arn must be an ACM certificate ARN (arn:aws:acm:<region>:<account>:certificate/<id>) covering web_domain and api_domain. Set acm_certificate_arn in the environment's tfvars; see infra/terraform/README.md, Prerequisites."
  }
}

variable "api_port" {
  type = number
}

variable "web_port" {
  type = number
}

variable "api_host" {
  description = "Hostname routed to the API target group."
  type        = string
}

variable "api_paths_on_all_hosts" {
  description = "Also send the API paths (/api/*, /v1/*, /internal/*, /healthz, /readyz, /metrics) to the API on every host, not only on api_host. True (the default) keeps staging's routing. Set false where the web app has its own host, so that host never serves API responses or the API's HSTS header."
  type        = bool
  default     = true
}

variable "redirect_hosts" {
  description = "Hostnames answered with a permanent (301) redirect to https://<redirect_target_host>, path and query kept, e.g. [\"www.uptimeflow.in\"]. The HTTPS certificate must cover them. Empty (the default) creates no redirect rule."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for h in var.redirect_hosts : can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", h))])
    error_message = "redirect_hosts must be literal lowercase hostnames, without wildcards, a scheme, a port or a path."
  }

  # Every alias host goes in one rule, and an ALB rule allows at most 5
  # condition values (see the api_path rule in main.tf).
  validation {
    condition     = length(var.redirect_hosts) <= 5 && length(distinct(var.redirect_hosts)) == length(var.redirect_hosts)
    error_message = "redirect_hosts can list at most 5 hostnames, each once."
  }

  validation {
    condition     = length(var.redirect_hosts) == 0 || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.redirect_target_host))
    error_message = "Set redirect_target_host to the canonical web host (a literal lowercase hostname) when redirect_hosts is not empty."
  }

  validation {
    condition     = !contains(var.redirect_hosts, coalesce(var.redirect_target_host, "-")) && !contains(var.redirect_hosts, var.api_host)
    error_message = "redirect_hosts must not include redirect_target_host (a redirect loop) or api_host (the API would be unreachable)."
  }
}

variable "redirect_target_host" {
  description = "Host that redirect_hosts are sent to: the web app's canonical host, e.g. uptimeflow.in. Unused while redirect_hosts is empty."
  type        = string
  default     = null
}

variable "api_health_path" {
  type = string
}

variable "web_health_path" {
  type = string
}

variable "access_logs_bucket" {
  type = string
}

variable "enable_access_logs" {
  type = bool
}

variable "deletion_protection" {
  type = bool
}
