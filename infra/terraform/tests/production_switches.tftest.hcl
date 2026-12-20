# Switches that production turns on and staging leaves off: SES records in a
# zone created by the same plan, the deploy role's target-health read, the
# API's custom-domain CNAME target and the CloudTrail trail. Each default must
# leave staging's resources exactly as they are.
#
# Runs offline: the AWS provider is mocked.

mock_provider "aws" {
  mock_resource "aws_ses_domain_dkim" {
    defaults = {
      dkim_tokens = ["tokenone", "tokentwo", "tokenthree"]
    }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "123456789012"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }
  mock_data "aws_region" {
    defaults = {
      name = "us-east-1"
    }
  }
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-east-1a", "us-east-1b", "us-east-1c"]
    }
  }
}

# ── SES ───────────────────────────────────────────────────────────────

run "ses_creates_no_records_by_default" {
  command = plan
  module {
    source = "./modules/ses"
  }
  variables {
    name_prefix = "uptimeflow-staging"
    domain_name = "uptimeflow.in"
  }

  assert {
    condition     = length(aws_route53_record.dkim) == 0 && length(aws_route53_record.mail_from_mx) == 0 && length(aws_route53_record.mail_from_spf) == 0
    error_message = "Without manage_dns the SES module must create no DNS records (staging publishes them at its own DNS host)."
  }
}

run "ses_records_with_manage_dns" {
  command = apply
  module {
    source = "./modules/ses"
  }
  variables {
    name_prefix     = "uptimeflow-production"
    domain_name     = "uptimeflow.in"
    manage_dns      = true
    route53_zone_id = "Z0123456789ABCDEFGHIJ"
  }

  assert {
    condition = toset([for r in aws_route53_record.dkim : [r.name, r.type, one(r.records)]]) == toset([
      ["tokenone._domainkey.uptimeflow.in", "CNAME", "tokenone.dkim.amazonses.com"],
      ["tokentwo._domainkey.uptimeflow.in", "CNAME", "tokentwo.dkim.amazonses.com"],
      ["tokenthree._domainkey.uptimeflow.in", "CNAME", "tokenthree.dkim.amazonses.com"],
    ])
    error_message = "Each of the three DKIM tokens must get its CNAME to <token>.dkim.amazonses.com."
  }

  assert {
    condition     = one(aws_route53_record.mail_from_mx[0].records) == "10 feedback-smtp.us-east-1.amazonses.com" && one(aws_route53_record.mail_from_spf[0].records) == "v=spf1 include:amazonses.com ~all" && aws_route53_record.mail_from_mx[0].name == "mail.uptimeflow.in"
    error_message = "MAIL FROM must keep the MX and SPF values staging already publishes for mail.uptimeflow.in."
  }
}

# ── GitHub deploy role ────────────────────────────────────────────────

run "branch_role_gets_no_target_health_read" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    name_prefix              = "uptimeflow-staging"
    permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    github_owner             = "Anurag11209"
    github_repo              = "uptimeflow"
    ecr_repository_arns      = ["arn:aws:ecr:us-east-1:123456789012:repository/uptimeflow-staging-api"]
    ecs_cluster_arn          = "arn:aws:ecs:us-east-1:123456789012:cluster/uptimeflow-staging"
    ecs_service_arns         = ["arn:aws:ecs:us-east-1:123456789012:service/uptimeflow-staging/uptimeflow-staging-api"]
    task_role_arns           = ["arn:aws:iam::123456789012:role/uptimeflow-staging-api-task"]
  }

  assert {
    condition     = [for s in data.aws_iam_policy_document.deploy.statement : s.sid] == ["EcrAuth", "EcrPush", "EcsDeploy", "EcsTaskDefinitions", "EcsRunTask", "PassTaskRoles"]
    error_message = "The branch-scoped (staging) deploy policy must keep exactly its six statements."
  }
}

run "environment_role_reads_target_health" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    name_prefix              = "uptimeflow-production"
    permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-production-workload-boundary"
    github_owner             = "Anurag11209"
    github_repo              = "uptimeflow"
    deploy_environment       = "production"
    ecr_repository_arns      = ["arn:aws:ecr:us-east-1:123456789012:repository/uptimeflow-production-api"]
    ecs_cluster_arn          = "arn:aws:ecs:us-east-1:123456789012:cluster/uptimeflow-production"
    ecs_service_arns         = ["arn:aws:ecs:us-east-1:123456789012:service/uptimeflow-production/uptimeflow-production-api"]
    task_role_arns           = ["arn:aws:iam::123456789012:role/uptimeflow-production-api-task"]
  }

  assert {
    condition = [
      for s in data.aws_iam_policy_document.deploy.statement : [s.effect, s.actions, s.resources]
      if s.sid == "VerifyTargetHealth"
    ] == [["Allow", toset(["elasticloadbalancing:DescribeTargetHealth"]), toset(["*"])]]
    error_message = "The environment-scoped (production) deploy role must be able to read target health, and nothing more in that statement."
  }
}

# ── API custom-domain target ──────────────────────────────────────────

run "api_task_unchanged_without_a_cname_target" {
  command = plan
  module {
    source = "./modules/ecs"
  }
  variables {
    name_prefix               = "uptimeflow-staging"
    permissions_boundary_arn  = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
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
      better_auth_secret     = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/better-auth-secret-AbCdEf"
      metrics_token          = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/metrics-token-AbCdEf"
      stripe_secret_key      = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/stripe-secret-key-AbCdEf"
      stripe_webhook_secret  = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/stripe-webhook-secret-AbCdEf"
      stripe_publishable_key = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/stripe-publishable-key-AbCdEf"
      github_client_id       = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/github-client-id-AbCdEf"
      github_client_secret   = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/github-client-secret-AbCdEf"
      google_client_id       = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/google-client-id-AbCdEf"
      google_client_secret   = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/google-client-secret-AbCdEf"
      resend_api_key         = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-staging/app/resend-api-key-AbCdEf"
    }
    better_auth_url    = "https://api.staging.uptimeflow.in"
    web_url            = "https://app.staging.uptimeflow.in"
    cors_origins       = ""
    log_level          = "info"
    trusted_proxy_hops = 1
    email_from         = "alerts@uptimeflow.in"
    ses_region         = "us-east-1"
    ses_identity_arn   = "arn:aws:ses:us-east-1:123456789012:identity/uptimeflow.in"
    audit_logs_bucket  = "uptimeflow-staging-audit-logs"
    audit_logs_arn     = "arn:aws:s3:::uptimeflow-staging-audit-logs"
    api_port           = 4000
    web_port           = 3000
    worker_concurrency = 10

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
    worker_cpu           = 512
    worker_memory        = 1024
    worker_desired_count = 1
    worker_min_count     = 1
    worker_max_count     = 4
  }

  # The environment staging's live revision was registered with, in order.
  # A change here would replace staging's API task definition on its next
  # Terraform apply.
  assert {
    condition = [for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name] == [
      "NODE_ENV", "LOG_LEVEL", "API_PORT", "BETTER_AUTH_URL", "WEB_URL", "CORS_ORIGINS",
      "TRUSTED_PROXY_HOPS", "EMAIL_PROVIDER", "EMAIL_FROM", "AWS_REGION", "OTEL_SERVICE_NAME",
    ]
    error_message = "Without custom_domain_cname_target the API environment must be exactly what it was."
  }
}

run "api_task_sets_the_cname_target" {
  command = plan
  module {
    source = "./modules/ecs"
  }
  variables {
    name_prefix               = "uptimeflow-production"
    permissions_boundary_arn  = "arn:aws:iam::123456789012:policy/uptimeflow-production-workload-boundary"
    aws_region                = "us-east-1"
    private_subnet_ids        = ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"]
    api_security_group_id     = "sg-0123456789abcdef0"
    web_security_group_id     = "sg-0123456789abcdef1"
    worker_security_group_id  = "sg-0123456789abcdef2"
    enable_container_insights = true
    log_retention_days        = 90
    repository_urls = {
      api    = "123456789012.dkr.ecr.us-east-1.amazonaws.com/uptimeflow-production-api"
      web    = "123456789012.dkr.ecr.us-east-1.amazonaws.com/uptimeflow-production-web"
      worker = "123456789012.dkr.ecr.us-east-1.amazonaws.com/uptimeflow-production-worker"
    }
    image_tag               = "latest"
    api_target_group_arn    = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/uptimeflow-production-api/0123456789abcdef"
    web_target_group_arn    = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/uptimeflow-production-web/0123456789abcdef"
    database_url_secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/database-url-AbCdEf"
    redis_url_secret_arn    = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/redis-url-AbCdEf"
    app_secret_arns = {
      better_auth_secret     = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/better-auth-secret-AbCdEf"
      metrics_token          = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/metrics-token-AbCdEf"
      stripe_secret_key      = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/stripe-secret-key-AbCdEf"
      stripe_webhook_secret  = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/stripe-webhook-secret-AbCdEf"
      stripe_publishable_key = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/stripe-publishable-key-AbCdEf"
      github_client_id       = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/github-client-id-AbCdEf"
      github_client_secret   = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/github-client-secret-AbCdEf"
      google_client_id       = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/google-client-id-AbCdEf"
      google_client_secret   = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/google-client-secret-AbCdEf"
      resend_api_key         = "arn:aws:secretsmanager:us-east-1:123456789012:secret:uptimeflow-production/app/resend-api-key-AbCdEf"
    }
    better_auth_url            = "https://api.uptimeflow.in"
    web_url                    = "https://uptimeflow.in"
    cors_origins               = ""
    log_level                  = "info"
    trusted_proxy_hops         = 1
    email_from                 = "alerts@uptimeflow.in"
    ses_region                 = "us-east-1"
    ses_identity_arn           = "arn:aws:ses:us-east-1:123456789012:identity/uptimeflow.in"
    audit_logs_bucket          = "uptimeflow-production-audit-logs"
    audit_logs_arn             = "arn:aws:s3:::uptimeflow-production-audit-logs"
    custom_domain_cname_target = "cname.uptimeflow.in"
    api_port                   = 4000
    web_port                   = 3000
    worker_concurrency         = 10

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
    worker_cpu           = 512
    worker_memory        = 1024
    worker_desired_count = 1
    worker_min_count     = 1
    worker_max_count     = 4
  }

  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.value
      if e.name == "CUSTOM_DOMAIN_CNAME_TARGET"
    ] == ["cname.uptimeflow.in"]
    error_message = "custom_domain_cname_target must reach the API as CUSTOM_DOMAIN_CNAME_TARGET."
  }

  assert {
    condition = alltrue([
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment :
      contains(["https://api.uptimeflow.in", "https://uptimeflow.in"], e.value)
      if contains(["BETTER_AUTH_URL", "WEB_URL"], e.name)
    ])
    error_message = "The API must get the production auth and web URLs."
  }
}

# ── CloudTrail ────────────────────────────────────────────────────────

run "trail_logs_every_region_to_a_private_bucket" {
  command = plan
  module {
    source = "./modules/audit_trail"
  }
  variables {
    name_prefix = "uptimeflow-production"
  }

  assert {
    condition     = aws_cloudtrail.this.name == "uptimeflow-production-trail" && aws_cloudtrail.this.is_multi_region_trail && aws_cloudtrail.this.include_global_service_events && aws_cloudtrail.this.enable_log_file_validation
    error_message = "The trail must cover every region and global services, with log file validation."
  }

  assert {
    condition     = aws_s3_bucket.trail.bucket == "uptimeflow-production-cloudtrail" && !aws_s3_bucket.trail.force_destroy
    error_message = "Trail logs go to <prefix>-cloudtrail, which Terraform must never empty."
  }

  assert {
    condition     = aws_s3_bucket_public_access_block.trail.block_public_acls && aws_s3_bucket_public_access_block.trail.block_public_policy && aws_s3_bucket_public_access_block.trail.ignore_public_acls && aws_s3_bucket_public_access_block.trail.restrict_public_buckets
    error_message = "The trail bucket must block every form of public access."
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.trail_bucket.statement : [
        for c in s.condition : toset(c.values) == toset(["arn:aws:cloudtrail:us-east-1:123456789012:trail/uptimeflow-production-trail"])
        if c.variable == "aws:SourceArn"
      ] if s.effect == "Allow"
    ])) && length([for s in data.aws_iam_policy_document.trail_bucket.statement : s if s.effect == "Allow"]) == 2
    error_message = "CloudTrail may write to the bucket only on behalf of this trail (aws:SourceArn)."
  }
}

run "rejects_a_short_trail_retention" {
  command = plan
  module {
    source = "./modules/audit_trail"
  }
  variables {
    name_prefix    = "uptimeflow-production"
    retention_days = 30
  }
  expect_failures = [var.retention_days]
}

# ── Root defaults (staging) ───────────────────────────────────────────

run "root_rejects_records_without_a_managed_zone" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    dns_records = {
      dmarc = { name = "_dmarc", type = "TXT", ttl = 3600, records = ["v=DMARC1; p=none"] }
    }
  }
  expect_failures = [var.dns_records]
}

run "root_rejects_both_zone_switches" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    manage_route53_zone          = true
    route53_zone_id              = "Z0123456789ABCDEFGHIJ"
  }
  expect_failures = [var.manage_route53_zone]
}

run "root_staging_defaults_create_no_zone_trail_or_ses_records" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    web_domain                   = "app.staging.uptimeflow.in"
    api_domain                   = "api.staging.uptimeflow.in"
  }

  assert {
    condition     = length(module.dns) == 0 && length(module.audit_trail) == 0
    error_message = "Staging's defaults must create no hosted zone and no CloudTrail trail."
  }

  assert {
    condition     = output.route53_name_servers == null && output.route53_zone_id == null && output.cloudtrail_bucket == null
    error_message = "Without the switches the zone and trail outputs must be null."
  }
}

run "root_production_creates_the_zone_with_every_record" {
  command = plan
  variables {
    environment                  = "production"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-production-workload-boundary"
    vpc_cidr                     = "10.1.0.0/16"
    web_domain                   = "uptimeflow.in"
    api_domain                   = "api.uptimeflow.in"
    web_redirect_hosts           = ["www.uptimeflow.in"]
    alb_api_paths_on_all_hosts   = false
    github_deploy_environment    = "production"
    manage_route53_zone          = true
    enable_cloudtrail            = true
    custom_domain_cname_target   = "cname.uptimeflow.in"
    dns_records = {
      mx_apex = { name = "", type = "MX", ttl = 3600, records = ["0 smtp.secureserver.net", "10 mailstore1.secureserver.net"] }
    }
  }

  assert {
    condition     = length(module.dns) == 1 && length(module.audit_trail) == 1
    error_message = "Production must create the hosted zone and the CloudTrail trail."
  }

  assert {
    condition     = toset(keys(module.dns[0].alias_records)) == toset(["uptimeflow.in", "api.uptimeflow.in", "www.uptimeflow.in"])
    error_message = "The web host, the API host and every redirect host must get an alias record to the load balancer."
  }
}
