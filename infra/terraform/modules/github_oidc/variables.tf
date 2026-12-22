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

variable "github_owner_id" {
  description = "Numeric ID of github_owner (`gh api users/<owner> --jq .id`). Set it together with github_repo_id for a repository on GitHub's immutable OIDC subject format, \"repo:<owner>@<owner id>/<repo>@<repo id>:…\", which every repository created, renamed or transferred after GitHub introduced the format uses. Null (the default), with github_repo_id null, keeps the name-based \"repo:<owner>/<repo>:…\"."
  type        = string
  default     = null

  validation {
    condition     = var.github_owner_id == null || can(regex("^[1-9][0-9]*$", var.github_owner_id))
    error_message = "github_owner_id must be null or the owner's numeric GitHub ID, digits only."
  }

  validation {
    condition     = (var.github_owner_id == null) == (var.github_repo_id == null)
    error_message = "Set github_owner_id and github_repo_id together, or neither: the immutable subject carries both IDs and the name-based one carries none."
  }
}

variable "github_repo_id" {
  description = "Numeric ID of the repository (`gh api repos/<owner>/<repo> --jq .id`). Set together with github_owner_id; see there."
  type        = string
  default     = null

  validation {
    condition     = var.github_repo_id == null || can(regex("^[1-9][0-9]*$", var.github_repo_id))
    error_message = "github_repo_id must be null or the repository's numeric GitHub ID, digits only."
  }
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
  description = "GitHub Actions environment whose jobs may assume the deploy role, e.g. \"production\". When set, the role trusts only the subject repo:<repository>:environment:<name>, and deploy_branch is not used: the environment's deployment branch policy and required reviewers decide which runs can deploy. Null (the default) keeps the push-to-deploy_branch subject."
  type        = string
  default     = null

  validation {
    condition     = var.deploy_environment == null || can(regex("^[A-Za-z0-9._-]{1,255}$", var.deploy_environment))
    error_message = "deploy_environment must be null or a literal GitHub environment name (letters, digits, '.', '_' or '-'; at most 255 characters), without wildcards, spaces or ':'."
  }
}

variable "additional_trusted_subjects" {
  description = "Further exact OIDC subjects that may assume the deploy role, next to the one built from github_owner, github_repo, their IDs when set, and deploy_branch or deploy_environment. Only for a change that makes GitHub issue the same runs a different subject, such as transferring or renaming the repository: list the other subject for as long as both can occur, then remove it. Each entry is matched exactly and must be for the same branch or environment as the primary subject, under the repository's other identity: \"repo:<owner>/<repo>:…\" or the immutable \"repo:<owner>@<owner id>/<repo>@<repo id>:…\"."
  type        = list(string)
  default     = []
  nullable    = false

  validation {
    condition = alltrue([
      for s in var.additional_trusted_subjects :
      startswith(s, "repo:") && endswith(s, ":${local.subject_scope}") && can(regex(
        "^([A-Za-z0-9_-]+/[A-Za-z0-9._-]+|[A-Za-z0-9_-]+@[0-9]+/[A-Za-z0-9._-]+@[0-9]+)$",
        trimsuffix(trimprefix(s, "repo:"), ":${local.subject_scope}"),
      ))
    ])
    error_message = "Each additional trusted subject must be a literal \"repo:<owner>/<repo>:<scope>\" or \"repo:<owner>@<owner id>/<repo>@<repo id>:<scope>\" whose <scope> is the primary subject's own (the same branch, or the same environment). No wildcards, and no other branch, tag, pull request or environment."
  }

  validation {
    condition     = length(distinct(concat([local.primary_subject], var.additional_trusted_subjects))) == 1 + length(var.additional_trusted_subjects)
    error_message = "additional_trusted_subjects must not repeat the primary subject or one another."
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
