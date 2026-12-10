# An ALB listener rule allows at most 5 condition values in total (host,
# path, header and other values combined). AWS only enforces this in
# CreateRule, so terraform validate, CI and plan all accept a rule with more.
# The staging apply from 60d0d36 failed on exactly that: api_path listed six
# path patterns ("A rule can only have '5' condition values and regex
# values"). These runs check every rule stays within the limit and that the
# split rules together still send all six API paths to the API target group.
#
# Runs offline: the AWS provider is mocked.

mock_provider "aws" {}

variables {
  name_prefix         = "uptimeflow-staging"
  vpc_id              = "vpc-0123456789abcdef0"
  public_subnet_ids   = ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"]
  security_group_id   = "sg-0123456789abcdef0"
  api_port            = 4000
  web_port            = 3000
  api_host            = "api.staging.uptimeflow.in"
  api_health_path     = "/readyz"
  web_health_path     = "/"
  access_logs_bucket  = "uptimeflow-staging-alb-logs"
  enable_access_logs  = true
  deletion_protection = false
  certificate_arn     = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
}

run "listener_rules_stay_within_the_condition_value_limit" {
  command = plan
  module {
    source = "./modules/alb"
  }

  assert {
    condition = alltrue([
      for rule in [aws_lb_listener_rule.api_host, aws_lb_listener_rule.api_path, aws_lb_listener_rule.api_probe_paths] :
      sum(concat([0], flatten([
        for c in rule.condition : [
          length(flatten([for h in c.host_header : h.values])),
          length(flatten([for p in c.path_pattern : p.values])),
          length(flatten([for h in c.http_header : h.values])),
          length(flatten([for m in c.http_request_method : m.values])),
          length(flatten([for q in c.query_string : [1]])),
          length(flatten([for s in c.source_ip : s.values])),
        ]
      ]))) <= 5
    ])
    error_message = "Each ALB listener rule may have at most 5 condition values in total; AWS rejects larger rules only at apply time."
  }

  assert {
    condition = toset(concat(
      flatten([for c in aws_lb_listener_rule.api_path.condition : [for p in c.path_pattern : p.values]]),
      flatten([for c in aws_lb_listener_rule.api_probe_paths.condition : [for p in c.path_pattern : p.values]]),
    )) == toset(["/api/*", "/v1/*", "/internal/*", "/healthz", "/readyz", "/metrics"])
    error_message = "The API path rules must together route exactly the six API paths."
  }

  assert {
    condition     = aws_lb_listener_rule.api_path.priority != aws_lb_listener_rule.api_probe_paths.priority && aws_lb_listener_rule.api_host.priority != aws_lb_listener_rule.api_probe_paths.priority
    error_message = "Listener rule priorities must be unique."
  }
}
