# The API keys its rate limits and audit logs on the client address, which it
# reads from X-Forwarded-For exactly TRUSTED_PROXY_HOPS entries from the right.
# That is only the real client if two things hold together:
#
#   - the load balancer APPENDS the address it saw (in "preserve" mode the whole
#     header is written by the client), and
#   - the API is told how many proxies are in front of it — one, the load
#     balancer, unless an operator says otherwise.
#
# Either half drifting on its own lets a caller pick the address it is counted
# under, and with it an unlimited number of sign-in attempts.
#
# Runs offline: the AWS provider is mocked.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

run "load_balancer_appends_to_x_forwarded_for" {
  command = plan
  module {
    source = "./modules/alb"
  }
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

  assert {
    condition     = aws_lb.this.xff_header_processing_mode == "append"
    error_message = "The load balancer must append the client address to X-Forwarded-For; the API trusts the right-hand entry."
  }
}

run "api_trusts_one_hop_by_default" {
  command = plan
  module {
    source = "./modules/ecs"
  }
  variables {
    permissions_boundary_arn  = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    name_prefix               = "uptimeflow-staging"
    aws_region                = "us-east-1"
    private_subnet_ids        = ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"]
    api_security_group_id     = "sg-0123456789abcdef0"
    web_security_group_id     = "sg-0123456789abcdef1"
    worker_security_group_id  = "sg-0123456789abcdef2"
    enable_container_insights = false
    log_retention_days        = 14
    repository_urls = {
      api    = "123456789012.dkr.ecr.us-east-1.amazonaws.com/uptimeflow-staging-api"
      web    = "123456789012.dkr.ecr.us-east-1.amazonaws.com/uptimeflow-staging-web"
      worker = "123456789012.dkr.ecr.us-east-1.amazonaws.com/uptimeflow-staging-worker"
    }
    image_tag               = "latest"
    api_target_group_arn    = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/uptimeflow-staging-api/0123456789abcdef"
    web_target_group_arn    = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/uptimeflow-staging-web/0123456789abcdef"
    database_url_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/database-url-AbCdEf"
    redis_url_secret_arn    = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/redis-url-AbCdEf"
    app_secret_arns = {
      for k in [
        "better_auth_secret", "github_client_id", "github_client_secret", "google_client_id",
        "google_client_secret", "metrics_token", "stripe_publishable_key", "stripe_secret_key",
        "stripe_webhook_secret",
      ] : k => "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/${k}-AbCdEf"
    }
    better_auth_url      = "https://api.staging.uptimeflow.in"
    web_url              = "https://app.staging.uptimeflow.in"
    cors_origins         = "https://app.staging.uptimeflow.in"
    log_level            = "info"
    email_from           = "noreply@uptimeflow.in"
    ses_region           = "us-east-1"
    ses_identity_arn     = "arn:aws:ses:us-east-1:123456789012:identity/uptimeflow.in"
    audit_logs_bucket    = "uptimeflow-staging-audit-logs"
    audit_logs_arn       = "arn:aws:s3:::uptimeflow-staging-audit-logs"
    api_port             = 4000
    web_port             = 3000
    worker_concurrency   = 5
    api_cpu              = 512
    api_memory           = 1024
    api_desired_count    = 2
    api_min_count        = 2
    api_max_count        = 4
    web_cpu              = 256
    web_memory           = 512
    web_desired_count    = 2
    web_min_count        = 2
    web_max_count        = 4
    worker_cpu           = 256
    worker_memory        = 512
    worker_desired_count = 1
    worker_min_count     = 1
    worker_max_count     = 2
  }

  assert {
    condition = one([
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment :
      e.value if e.name == "TRUSTED_PROXY_HOPS"
    ]) == "1"
    error_message = "The API container must be told to trust exactly one proxy hop (the load balancer) unless trusted_proxy_hops says otherwise."
  }
}
