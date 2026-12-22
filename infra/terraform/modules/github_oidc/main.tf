###############################################################################
# GitHub Actions OIDC identity provider
#
# Lets GitHub Actions exchange a short-lived OIDC token for AWS credentials,
# removing the need for long-lived IAM access keys in CI.
###############################################################################

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]

  lifecycle {
    # Modern AWS validates the GitHub OIDC root automatically; the thumbprint
    # list is supplied only for backwards compatibility and may rotate without
    # our involvement, so ignore it to avoid spurious drift.
    ignore_changes = [thumbprint_list]
  }
}

###############################################################################
# Trust policy: only the listed OIDC subjects may assume the deploy role. That
# is one subject, except while the repository changes identity (see the end).
#
# With GitHub's default subject template, which this repo uses:
#   - a job without `environment:` in a run triggered by a push to <branch>
#     gets "repo:<repository>:ref:refs/heads/<branch>";
#   - a job that names an environment gets
#     "repo:<repository>:environment:<name>", whatever event or branch
#     started the run.
# <repository> is "<owner>/<repo>" for a repository that still has GitHub's
# name-based subjects, and "<owner>@<owner id>/<repo>@<repo id>" for one on the
# immutable format: every repository created, renamed or transferred after
# GitHub introduced it. github_owner_id and github_repo_id, set together,
# select the immutable form; a role built from it stops matching when either
# name is re-registered by someone else, because the IDs are never reused.
# Other branches, tags ("…:ref:refs/tags/<tag>") and pull requests
# ("…:pull_request") get different subjects, so an exact StringEquals rejects
# them.
#
# deploy_environment = null (the default; staging) trusts the push to
# deploy_branch. deploy_environment = "<name>" (production) trusts only jobs
# that name that environment, so its protection rules (required reviewers,
# deployment branches) gate every run that can get these credentials.
#
# Customizing the repo's OIDC subject template, or anything that moves the
# repo to GitHub's immutable subject format (such as renaming or transferring
# it), changes the subject and must be matched here. A later rename or
# transfer changes it again, because the subject carries the names too.
#
# For such a change, additional_trusted_subjects lists the other subject of
# the same runs, so that deploys work on both sides of it. Every subject is
# still matched exactly, and each must have the primary subject's own scope
# (the same branch, or the same environment), so the list can never add a
# pull request, a tag, another branch, or a way around an environment's
# protection rules. Empty (the default) trusts the primary subject alone.
###############################################################################

locals {
  # What the subject says about the run, after the repository's identity.
  subject_scope = (
    var.deploy_environment == null
    ? "ref:refs/heads/${var.deploy_branch}"
    : "environment:${var.deploy_environment}"
  )

  # The repository as the subject names it: with both IDs, GitHub's immutable
  # form; with neither, the name-based one. The variables refuse one without
  # the other.
  repository_identity = (
    var.github_owner_id != null && var.github_repo_id != null
    ? "${var.github_owner}@${var.github_owner_id}/${var.github_repo}@${var.github_repo_id}"
    : "${var.github_owner}/${var.github_repo}"
  )

  primary_subject = "repo:${local.repository_identity}:${local.subject_scope}"

  trusted_subjects = concat([local.primary_subject], var.additional_trusted_subjects)
}

data "aws_iam_policy_document" "assume_role" {
  statement {
    sid     = "GitHubActionsAssumeRole"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.trusted_subjects
    }
  }
}

resource "aws_iam_role" "deploy" {
  name                 = "${var.name_prefix}-gha-deploy"
  assume_role_policy   = data.aws_iam_policy_document.assume_role.json
  permissions_boundary = var.permissions_boundary_arn
}

###############################################################################
# Least-privilege deploy permissions: push to ECR + deploy to ECS.
###############################################################################

data "aws_iam_policy_document" "deploy" {
  # ECR authorization token is account-wide and cannot be scoped to a resource.
  statement {
    sid       = "EcrAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  # Push and inspect images on the specific repositories only.
  statement {
    sid    = "EcrPush"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
      "ecr:PutImage",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:DescribeRepositories",
    ]
    resources = var.ecr_repository_arns
  }

  # Update the targeted ECS services.
  statement {
    sid    = "EcsDeploy"
    effect = "Allow"
    actions = [
      "ecs:DescribeServices",
      "ecs:UpdateService",
    ]
    resources = var.ecs_service_arns
  }

  # Task definition registration/inspection does not support resource-level
  # permissions, so it must be granted on "*".
  statement {
    sid    = "EcsTaskDefinitions"
    effect = "Allow"
    actions = [
      "ecs:DescribeTaskDefinition",
      "ecs:RegisterTaskDefinition",
    ]
    resources = ["*"]
  }

  # Run/inspect tasks. RunTask cannot be reliably scoped to a resource, so it
  # is constrained to the target cluster via a condition.
  statement {
    sid    = "EcsRunTask"
    effect = "Allow"
    actions = [
      "ecs:RunTask",
      "ecs:DescribeTasks",
      "ecs:ListTasks",
    ]
    resources = ["*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [var.ecs_cluster_arn]
    }
  }

  # An environment-scoped role (production) also reads target health: its
  # deploy checks that every new task is a healthy load balancer target before
  # it reports success. ELB Describe* actions take no resource-level
  # permissions. The branch-scoped role (staging) keeps its policy unchanged.
  dynamic "statement" {
    for_each = var.deploy_environment == null ? [] : [1]
    content {
      sid       = "VerifyTargetHealth"
      effect    = "Allow"
      actions   = ["elasticloadbalancing:DescribeTargetHealth"]
      resources = ["*"]
    }
  }

  # Allow CI to hand the execution/task roles to ECS when registering task
  # definitions, but only to the ECS tasks service.
  statement {
    sid       = "PassTaskRoles"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = var.task_role_arns

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "${var.name_prefix}-gha-deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}
