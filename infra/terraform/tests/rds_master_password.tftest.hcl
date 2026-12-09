# The RDS instance sets password from random_password. The AWS provider rejects
# password together with any configured manage_master_user_password, even
# false, but only checks once password is known. random_password.master is
# unknown in validate and plan, so `terraform validate`, CI and the staging plan
# all passed and the conflict only surfaced during apply.
#
# terraform test doesn't run that provider check either, so this test asserts
# directly that manage_master_user_password stays unset.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

run "rds_instance_does_not_set_manage_master_user_password" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    name_prefix              = "uptimeflow-staging"
    permissions_boundary_arn = "arn:aws:iam::123456789012:policy/uptimeflow-staging-workload-boundary"
    vpc_id                   = "vpc-0123456789abcdef0"
    subnet_ids               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    security_group_id        = "sg-0123456789abcdef0"
    instance_class           = "db.t4g.micro"
    allocated_storage        = 20
    max_allocated_storage    = 100
    multi_az                 = false
    backup_retention_days    = 7
    deletion_protection      = false
    database_name            = "uptimeflow"
    master_username          = "uptimeflow"
    monitoring_interval      = 60
    performance_insights     = false
  }

  assert {
    condition     = aws_db_instance.this.manage_master_user_password == null
    error_message = "manage_master_user_password must stay unset: the AWS provider rejects it alongside password, even when false, and only at apply time."
  }
}
