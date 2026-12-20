variable "zone_name" {
  description = "Domain the hosted zone is authoritative for, e.g. uptimeflow.in."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.zone_name))
    error_message = "zone_name must be a lowercase domain name without a trailing dot, e.g. uptimeflow.in."
  }
}

variable "comment" {
  description = "Hosted zone comment."
  type        = string
  default     = "Managed by Terraform"
}

variable "ns_ttl" {
  description = "TTL (seconds) of the zone's NS record. Keep it at or below the parent zone's delegation TTL so a nameserver rollback takes effect quickly."
  type        = number
  default     = 900

  validation {
    condition     = var.ns_ttl >= 60 && var.ns_ttl <= 172800
    error_message = "ns_ttl must be between 60 and 172800 seconds."
  }
}

variable "alias_hosts" {
  description = "Fully qualified hostnames in the zone that get an A alias record to the load balancer, e.g. [\"uptimeflow.in\", \"www.uptimeflow.in\", \"api.uptimeflow.in\"]."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for h in var.alias_hosts : h == var.zone_name || endswith(h, ".${var.zone_name}")])
    error_message = "Every alias host must be zone_name itself or a name inside it."
  }

  validation {
    condition     = length(distinct(var.alias_hosts)) == length(var.alias_hosts)
    error_message = "alias_hosts must list each hostname once."
  }
}

variable "alias_target_dns_name" {
  description = "DNS name of the load balancer the alias records point at."
  type        = string
}

variable "alias_target_zone_id" {
  description = "Canonical hosted zone id of the load balancer (aws_lb.zone_id)."
  type        = string
}

variable "records" {
  description = "Other record sets in the zone, keyed by a stable id. name is relative to zone_name (\"\" for the apex), values are as Route 53 takes them: MX \"<pref> <host>\", SRV \"<prio> <weight> <port> <host>\", TXT without surrounding quotes."
  type = map(object({
    name    = string
    type    = string
    ttl     = number
    records = list(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for r in values(var.records) : contains(["A", "AAAA", "CAA", "CNAME", "MX", "SRV", "TXT"], r.type)])
    error_message = "records may only hold A, AAAA, CAA, CNAME, MX, SRV and TXT record sets. The zone owns its NS and SOA records."
  }

  validation {
    condition     = alltrue([for r in values(var.records) : !endswith(r.name, ".") && !endswith(r.name, var.zone_name) && r.name == lower(r.name)])
    error_message = "Record names must be lowercase and relative to zone_name (\"\" for the apex, \"www\", \"_dmarc\"), without the zone or a trailing dot."
  }

  validation {
    condition     = alltrue([for r in values(var.records) : length(r.records) > 0 && r.ttl >= 60])
    error_message = "Every record set needs at least one value and a TTL of at least 60 seconds."
  }

  # Route 53 refuses a CNAME next to any other record set of the same name,
  # and two record sets of one name and type; both only at apply time.
  validation {
    condition = alltrue([
      for r in values(var.records) : length([
        for o in values(var.records) : o
        if o.name == r.name && (o.type == r.type || o.type == "CNAME" || r.type == "CNAME")
      ]) == 1
    ])
    error_message = "Each name may have one record set per type, and a name with a CNAME may have nothing else."
  }

  # The alias records own A at their names, and a CNAME there would conflict.
  validation {
    condition = alltrue([
      for r in values(var.records) : !contains(var.alias_hosts, r.name == "" ? var.zone_name : "${r.name}.${var.zone_name}") || !contains(["A", "CNAME"], r.type)
    ])
    error_message = "records must not hold an A or CNAME record set at an alias host; the alias record owns that name."
  }
}
