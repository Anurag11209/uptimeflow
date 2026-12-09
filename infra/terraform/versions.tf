terraform {
  # backend.tf uses S3-native state locking (use_lockfile), which is generally
  # available from Terraform 1.11 (experimental in 1.10). Older versions would
  # reject the argument or run without a state lock.
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
