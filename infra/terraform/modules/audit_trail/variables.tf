variable "name_prefix" {
  description = "Prefix for the trail (<prefix>-trail) and its bucket (<prefix>-cloudtrail)."
  type        = string
}

variable "retention_days" {
  description = "Days to keep trail log files in the bucket."
  type        = number
  default     = 365

  validation {
    condition     = var.retention_days >= 90
    error_message = "Keep CloudTrail logs for at least 90 days."
  }
}
