output "zone_id" {
  description = "Hosted zone id."
  value       = aws_route53_zone.this.zone_id
}

output "name_servers" {
  description = "Name servers to delegate the domain to at the registrar."
  value       = aws_route53_zone.this.name_servers
}

output "alias_records" {
  description = "Alias hostname => the DNS name it points at."
  value       = { for h, r in aws_route53_record.alias : h => var.alias_target_dns_name }
}
