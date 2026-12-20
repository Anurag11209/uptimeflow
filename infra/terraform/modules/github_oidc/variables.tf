variable "name_prefix" {
  description = "Prefix applied to created resource names."
  type        = string
}

variable "github_owner" {
  description = "GitHub organization or user that owns the repository."
  type        = string
}

variable "github_repo" {
  description = "GitHub repository name that is allowed to assume the deploy role."
  type        = string
}

variable "permissions_boundary_arn" {
  description = "ARN of the IAM policy set as the permissions boundary on every role this module creates."
  type        = string
}

variable "deploy_branch" {
  description = "Branch whose push-triggered workflow runs may assume the deploy role (matched exactly against the OIDC sub claim). Not used when deploy_environment is set."
  type        = string
  default     = "main"

  validation {
    condition     = can(regex("^[A-Za-z0-9._/-]+$", var.deploy_branch))
    error_message = "deploy_branch must be a literal branch name without wildcards."
  }
}

variable "deploy_environment" {
  description = "GitHub Actions environment whose jobs may assume the deploy role, e.g. \"production\". When set, the role trusts only the subject repo:<owner>/<repo>:environment:<name>, and deploy_branch is not used: the environment's deployment branch policy and required reviewers decide which runs can deploy. Null (the default) keeps the push-to-deploy_branch subject."
  type        = string
  default     = null

  validation {
    condition     = var.deploy_environment == null || can(regex("^[A-Za-z0-9._-]{1,255}$", var.deploy_environment))
    error_message = "deploy_environment must be null or a literal GitHub environment name (letters, digits, '.', '_' or '-'; at most 255 characters), without wildcards, spaces or ':'."
  }
}

variable "ecr_repository_arns" {
  description = "ARNs of the ECR repositories CI is allowed to push images to."
  type        = list(string)
}

variable "ecs_cluster_arn" {
  description = "ARN of the ECS cluster CI deploys to."
  type        = string
}

variable "ecs_service_arns" {
  description = "ARNs of the ECS services CI is allowed to update."
  type        = list(string)
}

variable "task_role_arns" {
  description = "Execution and task role ARNs that CI must be able to iam:PassRole when registering new task definitions."
  type        = list(string)
}
