variable "name_prefix" {
  description = "Prefix applied to named SES resources (e.g. configuration set)."
  type        = string
}

variable "domain_name" {
  description = "Domain used as the SES sending identity (e.g. \"uptimeflow.in\")."
  type        = string
}

variable "route53_zone_id" {
  description = "Route53 hosted zone ID for the domain's DKIM and MAIL FROM records. Used only with manage_dns."
  type        = string
  default     = ""
}

variable "manage_dns" {
  description = "Create the DKIM CNAMEs and the MAIL FROM MX/TXT records in route53_zone_id. A flag of its own, not route53_zone_id != \"\", so the zone can come from the same plan, while its id is still unknown. False (the default) creates no records: DNS is managed elsewhere and the ses_dkim_tokens output says what to publish."
  type        = bool
  default     = false
}
