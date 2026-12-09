provider "aws" {
  region = var.aws_region

  # Refuse to plan or apply with credentials for any other account. Without
  # this, whichever profile happens to be active decides where an environment
  # lands, and staging and production in one account collide on the
  # account-wide GitHub OIDC provider and share the uptimeflow.in SES identity.
  allowed_account_ids = var.allowed_account_ids

  # Every resource is tagged consistently for cost allocation and ownership.
  default_tags {
    tags = {
      Project     = var.project
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}
