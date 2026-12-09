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
