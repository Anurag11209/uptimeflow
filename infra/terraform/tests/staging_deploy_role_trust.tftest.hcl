# What staging's committed variables make its deploy role trust.
#
# environments/staging.tfvars is read as committed (tests/staging_tfvars), so
# this fails when the file, the root defaults or modules/github_oidc stop
# agreeing on the exact subject. Since the repository moved to the uptime-flow
# organization that is one subject: a push to main under the immutable
# identity GitHub issues now, which the root defaults build. staging.tfvars
# sets none of the subject inputs and no longer lists the name-based subject
# from before the transfer. Nothing else.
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

  # Staging adds no subject of its own.
  assert {
    condition     = !contains(keys(output.values), "github_additional_trusted_subjects")
    error_message = "staging.tfvars must not set github_additional_trusted_subjects: staging's deploy role trusts the uptime-flow organization's push-to-main subject alone."
  }

  # The primary subject comes from the root defaults. If staging starts
  # setting any of these, the subjects expected below have to be revisited.
  assert {
    condition     = length(setintersection(keys(output.values), ["github_owner", "github_owner_id", "github_repo", "github_repo_id", "github_deploy_environment"])) == 0
    error_message = "staging.tfvars is expected to leave github_owner, github_owner_id, github_repo, github_repo_id and github_deploy_environment at their defaults."
  }
}

# staging.tfvars sets no subject input (run "staging_tfvars"), so staging gets
# exactly what the root defaults build.
run "staging_trusts_only_the_organization_subject" {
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
    condition     = module.github_oidc.trusted_subjects == ["repo:uptime-flow@371346451/uptimeflow@1270417189:ref:refs/heads/main"]
    error_message = "With staging.tfvars, the deploy role must trust exactly one subject: the immutable push-to-main subject of uptime-flow/uptimeflow."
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
    condition     = module.github_oidc.trusted_subjects == ["repo:uptime-flow@371346451/uptimeflow@1270417189:ref:refs/heads/main"]
    error_message = "Without github_additional_trusted_subjects the deploy role must trust the primary subject alone."
  }
}

# Production takes the same defaults and names its environment, so its role
# trusts only that environment's immutable subject.
run "production_environment_subject_is_immutable" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    web_domain                   = "app.staging.uptimeflow.in"
    api_domain                   = "api.staging.uptimeflow.in"
    github_deploy_environment    = "production"
  }

  assert {
    condition     = module.github_oidc.trusted_subjects == ["repo:uptime-flow@371346451/uptimeflow@1270417189:environment:production"]
    error_message = "With github_deploy_environment set, the role must trust exactly that environment's immutable subject."
  }
}

# A repository that still has name-based subjects nulls both IDs.
run "null_ids_keep_the_name_based_subject" {
  command = plan
  variables {
    environment                  = "staging"
    allowed_account_ids          = ["123456789012"]
    acm_certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    web_domain                   = "app.staging.uptimeflow.in"
    api_domain                   = "api.staging.uptimeflow.in"
    github_owner                 = "someone"
    github_repo                  = "a-fork"
    github_owner_id              = null
    github_repo_id               = null
  }

  assert {
    condition     = module.github_oidc.trusted_subjects == ["repo:someone/a-fork:ref:refs/heads/main"]
    error_message = "With both IDs null the role must trust the name-based subject."
  }
}
