# Public Route 53 hosted zone for the apex domain, owned by one environment
# (production). It holds:
#   - alias A records sending alias_hosts (the web, API and redirect hosts) to
#     the load balancer;
#   - every other record of the domain, passed in as `records` (mail, staging,
#     certificate validation), so moving DNS hosting here changes no answer
#     except the ones the alias records take over;
#   - the zone's own NS record at a short TTL.
#
# The zone answers nothing on the internet until the registrar delegates the
# domain to its name servers (output name_servers). Creating it, or changing a
# record in it, before that is invisible to every resolver.

resource "aws_route53_zone" "this" {
  name    = var.zone_name
  comment = var.comment

  lifecycle {
    # Once delegated, this zone answers for every name in the domain, mail
    # included. Destroying it takes them all offline at once.
    prevent_destroy = true
  }
}

# Route 53 creates the zone's NS record with a 2-day TTL. Resolvers that trust
# the child zone's TTL would keep using these name servers that long after a
# rollback at the registrar. Match the parent delegation's TTL instead.
resource "aws_route53_record" "ns" {
  zone_id         = aws_route53_zone.this.zone_id
  name            = var.zone_name
  type            = "NS"
  ttl             = var.ns_ttl
  records         = aws_route53_zone.this.name_servers
  allow_overwrite = true
}

resource "aws_route53_record" "alias" {
  for_each = toset(var.alias_hosts)

  zone_id = aws_route53_zone.this.zone_id
  name    = each.value
  type    = "A"

  alias {
    name                   = var.alias_target_dns_name
    zone_id                = var.alias_target_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "this" {
  for_each = var.records

  zone_id = aws_route53_zone.this.zone_id
  name    = each.value.name == "" ? var.zone_name : "${each.value.name}.${var.zone_name}"
  type    = each.value.type
  ttl     = each.value.ttl
  records = each.value.records
}
