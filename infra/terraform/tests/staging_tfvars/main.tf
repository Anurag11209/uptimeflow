# Test helper, loaded only by tests/*.tftest.hcl: environments/staging.tfvars
# as committed, decoded, so a test can check what staging actually sets rather
# than a copy of it. Creates nothing and needs no provider configuration.

terraform {
  required_providers {
    terraform = {
      source = "terraform.io/builtin/terraform"
    }
  }
}

output "values" {
  description = "Every variable environments/staging.tfvars sets, by name."
  value       = provider::terraform::decode_tfvars(file("${path.module}/../../environments/staging.tfvars"))
}
