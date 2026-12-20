# The deploy role's trust policy must only accept OIDC tokens from workflow runs
# triggered by a push to main. With GitHub's default subject template those
# tokens carry sub = "repo:<owner>/<repo>:ref:refs/heads/main". These runs pin
# that the sub condition is an exact StringEquals on that value, so feature
# branches, tags and pull requests (which get other subjects) cannot assume it.
#
# That is the default (staging). With deploy_environment set (production), the
# only trusted subject is "repo:<owner>/<repo>:environment:<name>", which
# GitHub gives a job only when it names that environment; staging's
# push-to-main subject must then be rejected.
#
# Runs offline: the AWS provider is mocked, so no credentials or backend are
# needed. `terraform init -backend=false && terraform test` from infra/terraform.

mock_provider "aws" {
  override_resource {
    target = aws_iam_openid_connect_provider.github
    values = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }

  # The mock returns random strings for computed `json`; the role resources need
  # valid JSON. The assertions read the configured statements, not this value.
  override_data {
    target = data.aws_iam_policy_document.assume_role
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  override_data {
    target = data.aws_iam_policy_document.deploy
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  name_prefix         = "uptimeflow-staging"
  github_owner        = "Anurag11209"
  github_repo         = "uptimeflow"
  ecr_repository_arns = ["arn:aws:ecr:us-east-1:123456789012:repository/uptimeflow-staging-api"]
  ecs_cluster_arn     = "arn:aws:ecs:us-east-1:123456789012:cluster/uptimeflow-staging"
  ecs_service_arns    = ["arn:aws:ecs:us-east-1:123456789012:service/uptimeflow-staging/uptimeflow-staging-api"]
  task_role_arns      = ["arn:aws:iam::123456789012:role/uptimeflow-staging-api-task"]

  permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
}

run "trust_matches_only_a_push_to_main" {
  command = apply
  module {
    source = "./modules/github_oidc"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.test == "StringEquals"
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "The sub condition must be an exact StringEquals, never a StringLike pattern."
  }

  assert {
    condition = flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
      ]) == [
      "repo:Anurag11209/uptimeflow:ref:refs/heads/main",
    ]
    error_message = "The deploy role must trust exactly the main-push subject."
  }

  # StringEquals matches only listed values, so membership is the match result.
  assert {
    condition = contains(flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]), "repo:Anurag11209/uptimeflow:ref:refs/heads/main")
    error_message = "A push to main must be able to assume the deploy role."
  }

  assert {
    condition = length(setintersection(flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
      ]), [
      "repo:Anurag11209/uptimeflow:ref:refs/heads/feature/new-checks",
      "repo:Anurag11209/uptimeflow:ref:refs/tags/v1.0.0",
      "repo:Anurag11209/uptimeflow:pull_request",
      "repo:Anurag11209/uptimeflow:environment:staging",
      "repo:Anurag11209/uptimeflow:ref:refs/heads/main-hotfix",
      "repo:someone-else/uptimeflow:ref:refs/heads/main",
    ])) == 0
    error_message = "Feature branches, tags, pull requests, environments and other repos must not match."
  }

  assert {
    condition = flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:aud"
      ]
    ]) == ["sts.amazonaws.com"]
    error_message = "The audience must stay sts.amazonaws.com."
  }
}

run "rejects_a_wildcard_branch" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    deploy_branch = "*"
  }
  expect_failures = [var.deploy_branch]
}

run "environment_trust_matches_only_that_environment" {
  command = apply
  module {
    source = "./modules/github_oidc"
  }
  variables {
    name_prefix        = "uptimeflow-production"
    deploy_environment = "production"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.test == "StringEquals"
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "The sub condition must be an exact StringEquals, never a StringLike pattern."
  }

  assert {
    condition = flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
      ]) == [
      "repo:Anurag11209/uptimeflow:environment:production",
    ]
    error_message = "With deploy_environment set, the role must trust exactly that environment's subject."
  }

  # Staging's deploy jobs name no environment, so their push-to-main subject
  # must not match here, nor other environments, events or repos.
  assert {
    condition = length(setintersection(flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:sub"
      ]
      ]), [
      "repo:Anurag11209/uptimeflow:ref:refs/heads/main",
      "repo:Anurag11209/uptimeflow:environment:staging",
      "repo:Anurag11209/uptimeflow:environment:production-preview",
      "repo:Anurag11209/uptimeflow:pull_request",
      "repo:Anurag11209/uptimeflow:ref:refs/tags/v1.0.0",
      "repo:someone-else/uptimeflow:environment:production",
    ])) == 0
    error_message = "Staging's push-to-main subject, other environments, pull requests, tags and other repos must not match."
  }

  assert {
    condition = flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [
        for c in s.condition : c.values
        if c.variable == "token.actions.githubusercontent.com:aud"
      ]
    ]) == ["sts.amazonaws.com"]
    error_message = "The audience must stay sts.amazonaws.com."
  }

  assert {
    condition = length(data.aws_iam_policy_document.assume_role.statement) == 1 && toset(flatten([
      for s in data.aws_iam_policy_document.assume_role.statement : [for c in s.condition : c.variable]
      ])) == toset([
      "token.actions.githubusercontent.com:aud",
      "token.actions.githubusercontent.com:sub",
    ])
    error_message = "The trust policy must stay one statement whose only conditions are aud and sub."
  }
}

run "rejects_a_wildcard_environment" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    deploy_environment = "prod*"
  }
  expect_failures = [var.deploy_environment]
}

run "rejects_an_empty_environment" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    deploy_environment = ""
  }
  expect_failures = [var.deploy_environment]
}

# The value is the environment's name, not a subject: a ':' only gets in by
# pasting part of one, as here.
run "rejects_an_environment_containing_a_colon" {
  command = plan
  module {
    source = "./modules/github_oidc"
  }
  variables {
    deploy_environment = "environment:production"
  }
  expect_failures = [var.deploy_environment]
}
