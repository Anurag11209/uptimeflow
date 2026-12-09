# Every IAM role the stack creates must carry the permissions boundary named by
# iam_permissions_boundary_arn. The apply role is only allowed to create and
# change roles that carry it, so a role without it would fail at apply; these
# runs catch that at plan time, module by module.
#
# Runs offline: the AWS provider is mocked, so no credentials or backend are
# needed. `terraform init -backend=false && terraform test` from infra/terraform.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-east-1a", "us-east-1b", "us-east-1c"]
    }
  }
}

variables {
  boundary = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
}

run "ecs_roles_carry_the_boundary" {
  command = plan
  module {
    source = "./modules/ecs"
  }
  variables {
    permissions_boundary_arn  = var.boundary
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
    condition = alltrue([
      aws_iam_role.execution.permissions_boundary == var.boundary,
      aws_iam_role.api_task.permissions_boundary == var.boundary,
      aws_iam_role.web_task.permissions_boundary == var.boundary,
      aws_iam_role.worker_task.permissions_boundary == var.boundary,
    ])
    error_message = "Every ECS role (execution, api, web, worker) must carry the permissions boundary."
  }
}

run "rds_monitoring_role_carries_the_boundary" {
  command = plan
  module {
    source = "./modules/rds"
  }
  variables {
    permissions_boundary_arn = var.boundary
    name_prefix              = "uptimeflow-staging"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"]
    security_group_id        = "sg-0123456789abcdef0"
    instance_class           = "db.t4g.small"
    allocated_storage        = 20
    max_allocated_storage    = 100
    multi_az                 = false
    backup_retention_days    = 7
    deletion_protection      = false
    database_name            = "uptimeflow"
    master_username          = "uptimeflow"
    monitoring_interval      = 60
    performance_insights     = true
  }

  assert {
    condition     = aws_iam_role.monitoring[0].permissions_boundary == var.boundary
    error_message = "The RDS enhanced-monitoring role must carry the permissions boundary."
  }
}

run "github_deploy_role_carries_the_boundary" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    permissions_boundary_arn = var.boundary
    name_prefix              = "uptimeflow-staging"
    github_owner             = "Anurag11209"
    github_repo              = "uptimeflow"
    ecr_repository_arns      = ["arn:aws:ecr:us-east-1:123456789012:repository/uptimeflow-staging-api"]
    ecs_cluster_arn          = "arn:aws:ecs:us-east-1:123456789012:cluster/uptimeflow-staging"
    ecs_service_arns         = ["arn:aws:ecs:us-east-1:123456789012:service/uptimeflow-staging/uptimeflow-staging-api"]
    task_role_arns           = ["arn:aws:iam::123456789012:role/uptimeflow-staging-api-task"]
  }

  assert {
    condition     = aws_iam_role.deploy.permissions_boundary == var.boundary
    error_message = "The GitHub Actions deploy role must carry the permissions boundary."
  }
}

# Root-level validation: the boundary must be a customer-managed policy in an
# account the environment is pinned to.
run "rejects_a_boundary_in_another_account" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::210987654321:policy/uptimeflow-staging-workload-boundary"
  }
  expect_failures = [var.iam_permissions_boundary_arn]
}

run "rejects_a_boundary_that_is_not_a_policy" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:role/uptimeflow-staging-admin"
  }
  expect_failures = [var.iam_permissions_boundary_arn]
}
