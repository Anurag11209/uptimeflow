# What staging's committed variables make its deploy role trust.
#
# environments/staging.tfvars is read as committed (tests/staging_tfvars) and
# fed through the root module, so this fails when the file, the root wiring or
# modules/github_oidc stop agreeing on the exact subjects. While the repository
# moves to the uptime-flow organization those are a push to main under both of
# its identities, the name-based one GitHub issues today and the immutable one
# it issues after the transfer, and nothing else. When the old subject is
# removed after the transfer, the expectations here change with it.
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

run "staging_tfvars" {
  command = plan
  module {
    source = "./tests/staging_tfvars"
  }

  assert {
    condition = output.values.github_additional_trusted_subjects == [
      "repo:uptime-flow@371346451/uptimeflow@1270417189:ref:refs/heads/main",
    ]
    error_message = "For the transfer, staging.tfvars must add exactly the post-transfer push-to-main subject."
  }

  # The primary subject comes from the root defaults. If staging starts
  # setting any of these, the subjects expected below have to be revisited.
  assert {
    condition     = length(setintersection(keys(output.values), ["github_owner", "github_repo", "github_deploy_environment"])) == 0
    error_message = "staging.tfvars is expected to leave github_owner, github_repo and github_deploy_environment at their defaults."
  }
}

run "staging_trusts_a_push_to_main_under_both_identities" {
  command = plan
  variables {
    environment                        = "staging"
    allowed_account_ids                = ["123456789012"]
    acm_certificate_arn                = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn       = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    web_domain                         = "app.staging.uptimeflow.in"
    api_domain                         = "api.staging.uptimeflow.in"
    github_additional_trusted_subjects = run.staging_tfvars.values.github_additional_trusted_subjects
  }

  assert {
    condition = module.github_oidc.trusted_subjects == [
      "repo:Anurag11209/uptimeflow:ref:refs/heads/main",
      "repo:uptime-flow@371346451/uptimeflow@1270417189:ref:refs/heads/main",
    ]
    error_message = "With staging.tfvars, the deploy role must trust exactly the current push-to-main subject and the one issued after the transfer."
  }
}

# Every other environment leaves github_additional_trusted_subjects unset.
run "without_additional_subjects_the_role_trusts_one_subject" {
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
    condition     = module.github_oidc.trusted_subjects == ["repo:Anurag11209/uptimeflow:ref:refs/heads/main"]
    error_message = "Without github_additional_trusted_subjects the deploy role must trust the primary subject alone."
  }
}
