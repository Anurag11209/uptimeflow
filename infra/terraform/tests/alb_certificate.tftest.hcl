# The ALB's HTTPS listener needs an ACM certificate. acm_certificate_arn
# defaults to "", so without validation an unset value plans cleanly and only
# fails at apply, when the listener is created after the VPC, RDS and the rest
# already exist. These runs pin that the alb module rejects it at plan time.
#
# Runs offline: the AWS provider is mocked, so no credentials or backend are
# needed. `terraform init -backend=false && terraform test` from infra/terraform.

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
}

run "accepts_an_acm_certificate" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
  }

  assert {
    condition     = aws_lb_listener.https.certificate_arn == var.certificate_arn
    error_message = "The HTTPS listener must use the certificate it was given."
  }
}

run "accepts_an_acm_certificate_in_another_partition" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    certificate_arn = "arn:aws-us-gov:acm:us-gov-west-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
  }
}

run "rejects_an_empty_certificate" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    certificate_arn = ""
  }
  expect_failures = [var.certificate_arn]
}

run "rejects_an_iam_server_certificate" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    certificate_arn = "arn:aws:iam::123456789012:server-certificate/staging"
  }
  expect_failures = [var.certificate_arn]
}

run "rejects_a_certificate_id_without_the_arn" {
  command = plan
  module {
    source = "./modules/alb"
  }
  variables {
    certificate_arn = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"
  }
  expect_failures = [var.certificate_arn]
}
