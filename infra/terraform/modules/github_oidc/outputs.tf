output "deploy_role_arn" {
  description = "ARN of the IAM role GitHub Actions assumes to deploy."
  value       = aws_iam_role.deploy.arn
}

output "trusted_subjects" {
  description = "The exact OIDC subjects the deploy role trusts: the primary subject first, then any additional_trusted_subjects."
  value       = local.trusted_subjects
}
