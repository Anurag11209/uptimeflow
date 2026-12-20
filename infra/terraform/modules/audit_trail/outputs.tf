output "trail_arn" {
  description = "ARN of the CloudTrail trail."
  value       = aws_cloudtrail.this.arn
}

output "bucket" {
  description = "Bucket the trail delivers log files to."
  value       = aws_s3_bucket.trail.id
}
