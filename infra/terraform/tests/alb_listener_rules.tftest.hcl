# An ALB listener rule allows at most 5 condition values in total (host,
# path, header and other values combined). AWS only enforces this in
# CreateRule, so terraform validate, CI and plan all accept a rule with more.
# The staging apply from 60d0d36 failed on exactly that: api_path listed six
# path patterns ("A rule can only have '5' condition values and regex
# values"). These runs check every rule stays within the limit and that the
# split rules together still send all six API paths to the API target group.
#
# They also pin the host routing switches. By default (staging) the API paths
# go to the API on every host and there is no redirect rule. With
# api_paths_on_all_hosts = false and redirect_hosts set (production), the web
# host serves no API paths and alias hosts redirect to the web host.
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
      for rule in flatten([[aws_lb_listener_rule.api_host], aws_lb_listener_rule.api_path, aws_lb_listener_rule.api_probe_paths, aws_lb_listener_rule.redirect_hosts]) :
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
      flatten([for r in aws_lb_listener_rule.api_path : [for c in r.condition : [for p in c.path_pattern : p.values]]]),
      flatten([for r in aws_lb_listener_rule.api_probe_paths : [for c in r.condition : [for p in c.path_pattern : p.values]]]),
    )) == toset(["/api/*", "/v1/*", "/internal/*", "/healthz", "/readyz", "/metrics"])
    error_message = "The API path rules must together route exactly the six API paths."
  }

  assert {
    condition     = aws_lb_listener_rule.api_path[0].priority != aws_lb_listener_rule.api_probe_paths[0].priority && aws_lb_listener_rule.api_host.priority != aws_lb_listener_rule.api_probe_paths[0].priority
    error_message = "Listener rule priorities must be unique."
  }
}

# Staging (the defaults): the same three rules at the same priorities, and no
# redirect rule.
run "defaults_keep_the_staging_rules" {
  command = plan
  module {
    source = "./modules/alb"
  }

  assert {
    condition     = length(aws_lb_listener_rule.api_path) == 1 && length(aws_lb_listener_rule.api_probe_paths) == 1 && length(aws_lb_listener_rule.redirect_hosts) == 0
    error_message = "By default both API path rules exist and no redirect rule is created."
  }

  assert {
    condition     = aws_lb_listener_rule.api_host.priority == 10 && aws_lb_listener_rule.api_path[0].priority == 20 && aws_lb_listener_rule.api_probe_paths[0].priority == 21
    error_message = "The default rules must keep priorities 10, 20 and 21."
  }

  assert {
    condition     = toset(flatten([for c in aws_lb_listener_rule.api_host.condition : [for h in c.host_header : h.values]])) == toset(["api.staging.uptimeflow.in"])
    error_message = "The API host rule must match only api_host."
  }
}

# Production: the web app has its own host (the apex), so the API is reached
# only on api_host, and www redirects to the apex.
run "production_routing_keeps_api_paths_off_the_web_host" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    name_prefix            = "uptimeflow-production"
    api_host               = "api.uptimeflow.in"
    access_logs_bucket     = "uptimeflow-production-alb-logs"
    deletion_protection    = true
    api_paths_on_all_hosts = false
    redirect_hosts         = ["www.uptimeflow.in"]
    redirect_target_host   = "uptimeflow.in"
  }

  assert {
    condition     = length(aws_lb_listener_rule.api_path) == 0 && length(aws_lb_listener_rule.api_probe_paths) == 0
    error_message = "With api_paths_on_all_hosts = false, no rule may send API paths to the API on other hosts."
  }

  assert {
    condition     = aws_lb_listener_rule.api_host.priority == 10 && toset(flatten([for c in aws_lb_listener_rule.api_host.condition : [for h in c.host_header : h.values]])) == toset(["api.uptimeflow.in"])
    error_message = "The API must still be reached on api_host."
  }

  assert {
    condition     = length(aws_lb_listener_rule.redirect_hosts) == 1 && toset(flatten([for c in aws_lb_listener_rule.redirect_hosts[0].condition : [for h in c.host_header : h.values]])) == toset(["www.uptimeflow.in"])
    error_message = "One redirect rule must match exactly the redirect hosts."
  }

  assert {
    condition = [
      for a in aws_lb_listener_rule.redirect_hosts[0].action : [
        for r in a.redirect : [a.type, r.host, r.protocol, r.port, r.status_code, r.path, r.query]
      ]
    ] == [[["redirect", "uptimeflow.in", "HTTPS", "443", "HTTP_301", "/#{path}", "#{query}"]]]
    error_message = "Redirect hosts must get one permanent HTTPS redirect to the web host that keeps the path and query."
  }

  assert {
    condition = alltrue([
      for r in flatten([[aws_lb_listener_rule.api_host], aws_lb_listener_rule.api_path, aws_lb_listener_rule.api_probe_paths]) :
      aws_lb_listener_rule.redirect_hosts[0].priority < r.priority
    ])
    error_message = "The redirect rule must be evaluated before every other rule."
  }

  assert {
    condition = alltrue([
      for rule in flatten([[aws_lb_listener_rule.api_host], aws_lb_listener_rule.api_path, aws_lb_listener_rule.api_probe_paths, aws_lb_listener_rule.redirect_hosts]) :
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
}

run "rejects_a_wildcard_redirect_host" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    redirect_hosts       = ["*.uptimeflow.in"]
    redirect_target_host = "uptimeflow.in"
  }
  expect_failures = [var.redirect_hosts]
}

run "rejects_redirect_hosts_without_a_target" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    redirect_hosts = ["www.uptimeflow.in"]
  }
  expect_failures = [var.redirect_hosts]
}

run "rejects_a_redirect_loop" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    redirect_hosts       = ["www.uptimeflow.in", "uptimeflow.in"]
    redirect_target_host = "uptimeflow.in"
  }
  expect_failures = [var.redirect_hosts]
}

run "rejects_redirecting_the_api_host" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    redirect_hosts       = ["api.staging.uptimeflow.in"]
    redirect_target_host = "app.staging.uptimeflow.in"
  }
  expect_failures = [var.redirect_hosts]
}

run "rejects_more_redirect_hosts_than_one_rule_allows" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    redirect_hosts       = ["a.uptimeflow.in", "b.uptimeflow.in", "c.uptimeflow.in", "d.uptimeflow.in", "e.uptimeflow.in", "f.uptimeflow.in"]
    redirect_target_host = "uptimeflow.in"
  }
  expect_failures = [var.redirect_hosts]
}
