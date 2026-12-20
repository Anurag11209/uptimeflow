locals {
  mail_from_domain = "mail.${var.domain_name}"
}

# ---------------------------------------------------------------------------
# Domain identity + Easy DKIM
# ---------------------------------------------------------------------------
resource "aws_ses_domain_identity" "this" {
  domain = var.domain_name
}

resource "aws_ses_domain_dkim" "this" {
  domain = aws_ses_domain_identity.this.domain
}

# ---------------------------------------------------------------------------
# Custom MAIL FROM domain
# ---------------------------------------------------------------------------
resource "aws_ses_domain_mail_from" "this" {
  domain                 = aws_ses_domain_identity.this.domain
  mail_from_domain       = local.mail_from_domain
  behavior_on_mx_failure = "UseDefaultValue"
}

# ---------------------------------------------------------------------------
# SESv2 configuration set + CloudWatch event destination
# ---------------------------------------------------------------------------
resource "aws_sesv2_configuration_set" "this" {
  configuration_set_name = "${var.name_prefix}-emails"

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }

  # Delivery options (TLS policy, dedicated sending pool, max delivery time)
  # are intentionally left at the SES defaults in every environment. SES still
  # returns an empty DeliveryOptions object, which the AWS provider records as
  # one delivery_options block with tls_policy = "", sending_pool_name = "" and
  # max_delivery_seconds = 0. Because no such block is configured here, every
  # plan would otherwise show an in-place update that calls
  # ses:PutConfigurationSetDeliveryOptions to remove it, which changes nothing.
  # If delivery options ever need managing, add the block here and remove this
  # ignore_changes entry.
  lifecycle {
    ignore_changes = [delivery_options]
  }
}

resource "aws_sesv2_configuration_set_event_destination" "cloudwatch" {
  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name
  event_destination_name = "${var.name_prefix}-cloudwatch"

  event_destination {
    enabled              = true
    matching_event_types = ["SEND", "DELIVERY", "BOUNCE", "COMPLAINT", "REJECT"]

    cloud_watch_destination {
      dimension_configuration {
        dimension_name          = "ses:configuration-set"
        dimension_value_source  = "MESSAGE_TAG"
        default_dimension_value = "default"
      }
    }
  }
}

# ---------------------------------------------------------------------------
# DNS records (only with manage_dns)
# ---------------------------------------------------------------------------
# Easy DKIM always issues exactly three tokens. Counting them, rather than
# keying on the tokens themselves, lets the plan that creates the identity also
# create its records: the tokens are unknown until apply, and for_each cannot
# take unknown keys.
resource "aws_route53_record" "dkim" {
  count = var.manage_dns ? 3 : 0

  zone_id = var.route53_zone_id
  name    = "${aws_ses_domain_dkim.this.dkim_tokens[count.index]}._domainkey.${var.domain_name}"
  type    = "CNAME"
  ttl     = 600
  records = ["${aws_ses_domain_dkim.this.dkim_tokens[count.index]}.dkim.amazonses.com"]
}

resource "aws_route53_record" "mail_from_mx" {
  count = var.manage_dns ? 1 : 0

  zone_id = var.route53_zone_id
  name    = local.mail_from_domain
  type    = "MX"
  ttl     = 600
  records = ["10 feedback-smtp.${data.aws_region.current.name}.amazonses.com"]
}

resource "aws_route53_record" "mail_from_spf" {
  count = var.manage_dns ? 1 : 0

  zone_id = var.route53_zone_id
  name    = local.mail_from_domain
  type    = "TXT"
  ttl     = 600
  records = ["v=spf1 include:amazonses.com ~all"]
}

data "aws_region" "current" {}
