# Internet-facing Application Load Balancer.
#   :80  → permanent redirect to :443
#   :443 → host in redirect_hosts → permanent redirect to redirect_target_host
#          host == api_host → api target group
#          path /api*,/v1*,/internal*,/healthz,/readyz,/metrics on any host
#               → api target group (only while api_paths_on_all_hosts)
#          anything else → web target group
# Target groups use target_type "ip" (Fargate awsvpc) with health checks against
# the app readiness endpoints so unhealthy tasks never receive traffic.

resource "aws_lb" "this" {
  name               = "${var.name_prefix}-alb"
  load_balancer_type = "application"
  internal           = false
  subnets            = var.public_subnet_ids
  security_groups    = [var.security_group_id]

  enable_deletion_protection = var.deletion_protection
  drop_invalid_header_fields = true
  idle_timeout               = 60

  # The API reads the client address from the right-hand end of
  # X-Forwarded-For (TRUSTED_PROXY_HOPS), which is only the real client if the
  # load balancer appends the address it saw. "append" is the AWS default; it
  # is pinned here because "preserve" would hand the API a header written
  # entirely by the client, and with it the key for every rate limit.
  xff_header_processing_mode = "append"

  dynamic "access_logs" {
    for_each = var.enable_access_logs ? [1] : []
    content {
      bucket  = var.access_logs_bucket
      prefix  = var.name_prefix
      enabled = true
    }
  }

  tags = { Name = "${var.name_prefix}-alb" }
}

resource "aws_lb_target_group" "api" {
  name        = "${var.name_prefix}-api"
  port        = var.api_port
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"

  deregistration_delay = 30

  health_check {
    enabled             = true
    path                = var.api_health_path
    port                = "traffic-port"
    protocol            = "HTTP"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = { Name = "${var.name_prefix}-api" }
}

resource "aws_lb_target_group" "web" {
  name        = "${var.name_prefix}-web"
  port        = var.web_port
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"

  deregistration_delay = 30

  health_check {
    enabled             = true
    path                = var.web_health_path
    port                = "traffic-port"
    protocol            = "HTTP"
    matcher             = "200-399"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = { Name = "${var.name_prefix}-web" }
}

# ── HTTP → HTTPS redirect ─────────────────────────────────────────────
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

# ── HTTPS ─────────────────────────────────────────────────────────────
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
}

# Alias hosts (e.g. www.uptimeflow.in) → permanent redirect to the canonical
# web host, path and query kept. Priority 5 puts it ahead of every other rule,
# so an alias host never reaches the API or the web app (which treats hosts it
# does not know as custom status-page domains). Created only when
# redirect_hosts is not empty.
resource "aws_lb_listener_rule" "redirect_hosts" {
  count = length(var.redirect_hosts) > 0 ? 1 : 0

  listener_arn = aws_lb_listener.https.arn
  priority     = 5

  action {
    type = "redirect"
    redirect {
      host        = var.redirect_target_host
      port        = "443"
      protocol    = "HTTPS"
      path        = "/#{path}"
      query       = "#{query}"
      status_code = "HTTP_301"
    }
  }

  condition {
    host_header {
      values = var.redirect_hosts
    }
  }
}

# API by hostname (e.g. api.uptimeflow.in).
resource "aws_lb_listener_rule" "api_host" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    host_header {
      values = [var.api_host]
    }
  }
}

# API by path on every host (single-host deployments where web + api share a
# domain; staging also serves these paths on its web host). Turned off with
# api_paths_on_all_hosts = false where the web app has its own host, so that
# host never serves API responses or the API's HSTS header, whose
# includeSubDomains would then cover every subdomain of an apex web host.
#
# An ALB rule allows at most 5 condition values in total, and AWS only
# enforces that when the rule is created, so plan can't catch it. The API
# paths are therefore split across two rules. Keep each rule at 5 values or
# fewer; tests/alb_listener_rules.tftest.hcl checks this.
resource "aws_lb_listener_rule" "api_path" {
  count = var.api_paths_on_all_hosts ? 1 : 0

  listener_arn = aws_lb_listener.https.arn
  priority     = 20

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    path_pattern {
      values = ["/api/*", "/v1/*", "/internal/*"]
    }
  }
}

# API health and metrics endpoints on the shared domain.
resource "aws_lb_listener_rule" "api_probe_paths" {
  count = var.api_paths_on_all_hosts ? 1 : 0

  listener_arn = aws_lb_listener.https.arn
  priority     = 21

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    path_pattern {
      values = ["/healthz", "/readyz", "/metrics"]
    }
  }
}

# api_path and api_probe_paths gained `count` with api_paths_on_all_hosts.
# States written before that (staging) hold them without an index. Terraform
# moves such an object to [0] on its own when count is added; these blocks
# write that rename down so it does not depend on the inference. Keep them
# while any such state may still exist.
moved {
  from = aws_lb_listener_rule.api_path
  to   = aws_lb_listener_rule.api_path[0]
}

moved {
  from = aws_lb_listener_rule.api_probe_paths
  to   = aws_lb_listener_rule.api_probe_paths[0]
}
