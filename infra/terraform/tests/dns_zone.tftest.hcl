# Production moves the domain's DNS into a Route 53 zone of its own (the apex
# needs an alias record, which the registrar's DNS host cannot serve). Every
# existing record has to come along unchanged, the app hosts have to point at
# the load balancer, and nothing about staging may change.
#
# Runs offline: the AWS provider is mocked.

mock_provider "aws" {
  mock_resource "aws_route53_zone" {
    defaults = {
      zone_id      = "Z0123456789ABCDEFGHIJ"
      name_servers = ["ns-1.awsdns-01.org", "ns-2.awsdns-02.co.uk", "ns-3.awsdns-03.com", "ns-4.awsdns-04.net"]
    }
  }
}

variables {
  zone_name             = "uptimeflow.in"
  alias_target_dns_name = "uptimeflow-production-alb-123456789.us-east-1.elb.amazonaws.com"
  alias_target_zone_id  = "Z35SXDOTRQ7X7K"
  alias_hosts           = ["uptimeflow.in", "api.uptimeflow.in", "www.uptimeflow.in"]
  records = {
    mx_apex = {
      name    = ""
      type    = "MX"
      ttl     = 3600
      records = ["0 smtp.secureserver.net", "10 mailstore1.secureserver.net"]
    }
    spf_apex = {
      name    = ""
      type    = "TXT"
      ttl     = 3600
      records = ["v=spf1 include:secureserver.net -all"]
    }
    app_staging = {
      name    = "app.staging"
      type    = "CNAME"
      ttl     = 3600
      records = ["uptimeflow-staging-alb-2033735647.us-east-1.elb.amazonaws.com"]
    }
    autodiscover = {
      name    = "_autodiscover._tcp"
      type    = "SRV"
      ttl     = 3600
      records = ["0 0 443 autodiscover.secureserver.net"]
    }
  }
}

run "zone_carries_every_record_and_aliases_the_app_hosts" {
  command = apply
  module {
    source = "./modules/dns"
  }

  assert {
    condition     = aws_route53_zone.this.name == "uptimeflow.in"
    error_message = "The zone must be for the apex domain."
  }

  assert {
    condition = toset([for r in aws_route53_record.alias : r.name]) == toset(["uptimeflow.in", "api.uptimeflow.in", "www.uptimeflow.in"]) && alltrue([
      for r in aws_route53_record.alias : r.type == "A" && length(r.alias) == 1 && r.alias[0].name == var.alias_target_dns_name && r.alias[0].zone_id == var.alias_target_zone_id
    ])
    error_message = "Every alias host must get an A alias record to the load balancer."
  }

  assert {
    condition = {
      for k, r in aws_route53_record.this : k => [r.name, r.type, r.ttl, r.records]
      } == {
      mx_apex      = ["uptimeflow.in", "MX", 3600, toset(["0 smtp.secureserver.net", "10 mailstore1.secureserver.net"])]
      spf_apex     = ["uptimeflow.in", "TXT", 3600, toset(["v=spf1 include:secureserver.net -all"])]
      app_staging  = ["app.staging.uptimeflow.in", "CNAME", 3600, toset(["uptimeflow-staging-alb-2033735647.us-east-1.elb.amazonaws.com"])]
      autodiscover = ["_autodiscover._tcp.uptimeflow.in", "SRV", 3600, toset(["0 0 443 autodiscover.secureserver.net"])]
    }
    error_message = "Carried-over records must keep their names, types, TTLs and values exactly."
  }

  assert {
    condition     = aws_route53_record.ns.type == "NS" && aws_route53_record.ns.name == "uptimeflow.in" && aws_route53_record.ns.ttl == 900 && aws_route53_record.ns.allow_overwrite && toset(aws_route53_record.ns.records) == toset(aws_route53_zone.this.name_servers)
    error_message = "The zone's NS record must list its own name servers at the delegation TTL (900 s), not Route 53's 2-day default."
  }

  assert {
    condition     = length(output.name_servers) == 4
    error_message = "The module must output the name servers to delegate to."
  }
}

run "rejects_a_cname_next_to_another_record" {
  command = plan
  module {
    source = "./modules/dns"
  }
  variables {
    records = {
      email_cname = { name = "email", type = "CNAME", ttl = 3600, records = ["email.secureserver.net"] }
      email_txt   = { name = "email", type = "TXT", ttl = 3600, records = ["x"] }
    }
  }
  expect_failures = [var.records]
}

run "rejects_two_record_sets_of_one_name_and_type" {
  command = plan
  module {
    source = "./modules/dns"
  }
  variables {
    records = {
      spf_one = { name = "", type = "TXT", ttl = 3600, records = ["v=spf1 -all"] }
      spf_two = { name = "", type = "TXT", ttl = 3600, records = ["other"] }
    }
  }
  expect_failures = [var.records]
}

run "rejects_an_a_record_at_an_alias_host" {
  command = plan
  module {
    source = "./modules/dns"
  }
  variables {
    records = {
      parked_apex = { name = "", type = "A", ttl = 600, records = ["3.33.130.190"] }
    }
  }
  expect_failures = [var.records]
}

run "rejects_a_fully_qualified_record_name" {
  command = plan
  module {
    source = "./modules/dns"
  }
  variables {
    records = {
      dmarc = { name = "_dmarc.uptimeflow.in", type = "TXT", ttl = 3600, records = ["v=DMARC1; p=none"] }
    }
  }
  expect_failures = [var.records]
}

run "rejects_an_ns_record_set" {
  command = plan
  module {
    source = "./modules/dns"
  }
  variables {
    records = {
      delegation = { name = "", type = "NS", ttl = 3600, records = ["ns31.domaincontrol.com"] }
    }
  }
  expect_failures = [var.records]
}

run "rejects_an_alias_host_outside_the_zone" {
  command = plan
  module {
    source = "./modules/dns"
  }
  variables {
    alias_hosts = ["uptimeflow.in", "app.example.com"]
  }
  expect_failures = [var.alias_hosts]
}
