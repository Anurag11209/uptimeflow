# Staging — production-like but smaller. Multi-AZ off to control cost; flip on
# to rehearse failover before a production change.
environment = "staging"
aws_region  = "us-east-1"

# The only account staging may be applied to (provider allowed_account_ids).
allowed_account_ids = ["357768534604"]

# Permissions boundary on every IAM role the stack creates. The policy is
# created outside Terraform before the first apply (infra/terraform/README.md).
iam_permissions_boundary_arn = "arn:aws:iam::357768534604:policy/uptimeflow-staging-workload-boundary"

az_count           = 2
single_nat_gateway = true

domain_name = "uptimeflow.in"
web_domain  = "app.staging.uptimeflow.in"
api_domain  = "api.staging.uptimeflow.in"

db_instance_class        = "db.t4g.small"
db_allocated_storage     = 20
db_multi_az              = false
db_backup_retention_days = 7
db_performance_insights  = true

redis_node_type          = "cache.t4g.small"
redis_num_cache_clusters = 2
redis_multi_az           = true

api_cpu              = 512
api_memory           = 1024
api_desired_count    = 2
api_min_count        = 2
api_max_count        = 4
web_desired_count    = 2
worker_desired_count = 1

enable_deletion_protection = false
log_retention_days         = 14

# TEMPORARY, for the repository's transfer from the Anurag11209 account to the
# uptime-flow organization. The transfer changes the OIDC subject GitHub issues
# for a push to main: from "repo:Anurag11209/uptimeflow:ref:refs/heads/main"
# (built from the github_owner and github_repo defaults) to the immutable form
# below, which carries the organization's ID (371346451) and the repository's
# (1270417189). The deploy role trusts both, each matched exactly, so ci.yml's
# staging deploy works before and after the transfer. Once deploys run from
# the organization, make the new subject the only one and remove this.
github_additional_trusted_subjects = [
  "repo:uptime-flow@371346451/uptimeflow@1270417189:ref:refs/heads/main",
]
