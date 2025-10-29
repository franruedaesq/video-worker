locals {
  app_name = var.app_name
}

# ---------- ECR ----------
resource "aws_ecr_repository" "app" {
  name                 = local.app_name
  image_tag_mutability = "MUTABLE"
  force_delete         = true
  image_scanning_configuration { scan_on_push = true }
}

# ---------- Logs ----------
resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${local.app_name}"
  retention_in_days = 14
}

# ---------- ECS Cluster ----------
resource "aws_ecs_cluster" "this" {
  name = local.app_name
}

# ---------- IAM ----------
data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Execution role (ECR pull + logs)
resource "aws_iam_role" "task_execution" {
  name               = "${local.app_name}-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "exec_ecr" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# Permisos para que la EXECUTION ROLE lea secrets de SSM y los desencripte
resource "aws_iam_role_policy" "exec_ssm" {
  name = "${local.app_name}-exec-ssm"
  role = aws_iam_role.task_execution.id
  policy = jsonencode({
    Version = "2012-10-17",
    Statement = [
      {
        Sid    = "AllowReadAppParameters",
        Effect = "Allow",
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters"
        ],
        Resource = [
          aws_ssm_parameter.google_api_key.arn,
          aws_ssm_parameter.callback_token.arn,
          aws_ssm_parameter.access_token.arn
        ]
      },
      {
        Sid    = "AllowKMSDecryptForSSM",
        Effect = "Allow",
        Action = [
          "kms:Decrypt"
        ],
        Resource = "*",
        Condition = {
          "StringEquals" = {
            "kms:ViaService"    = "ssm.${var.region}.amazonaws.com",
            "kms:CallerAccount" = data.aws_caller_identity.current.account_id
          }
        }
      }
    ]
  })
}

data "aws_caller_identity" "current" {}


resource "aws_iam_role" "task_role" {
  name               = "${local.app_name}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "s3_access" {
  name = "${local.app_name}-s3"
  role = aws_iam_role.task_role.id
  policy = jsonencode({
    Version = "2012-10-17",
    Statement = [{
      Effect   = "Allow",
      Action   = ["s3:GetObject", "s3:PutObject"],
      Resource = ["arn:aws:s3:::${aws_s3_bucket.videos.bucket}/*"]
    }]
  })
}

resource "aws_iam_role_policy" "task_ssm" {
  name = "${local.app_name}-ssm"
  role = aws_iam_role.task_role.id
  policy = jsonencode({
    Version = "2012-10-17",
    Statement = [{
      Effect = "Allow",
      Action = ["ssm:GetParameter", "ssm:GetParameters"],
      Resource = [
        aws_ssm_parameter.google_api_key.arn,
        aws_ssm_parameter.callback_token.arn,
        aws_ssm_parameter.access_token.arn
      ]
    }]
  })
}

data "aws_vpc" "default" { default = true }

data "aws_subnets" "public" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

resource "aws_security_group" "alb" {
  name   = "${var.app_name}-alb-sg"
  vpc_id = data.aws_vpc.default.id

  ingress {
    description = "HTTP from anywhere"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "svc_new" {
  name   = "${var.app_name}-svc2-sg"
  vpc_id = data.aws_vpc.default.id

  ingress {
    from_port       = 8080
    to_port         = 8080
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}


# ---------- ALB ----------
resource "aws_lb" "app_alb" {
  name               = "${local.app_name}-alb"
  load_balancer_type = "application"
  subnets            = data.aws_subnets.public.ids
  idle_timeout       = 300
  security_groups    = [aws_security_group.alb.id]
}

resource "aws_lb_target_group" "tg" {
  name        = "${local.app_name}-tg"
  port        = 8080
  protocol    = "HTTP"
  vpc_id      = data.aws_vpc.default.id
  target_type = "ip"

  health_check {
    path                = "/health"
    matcher             = "200"
    healthy_threshold   = 2
    unhealthy_threshold = 2
    interval            = 30
    timeout             = 5
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.app_alb.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.tg.arn
  }
}

# ---------- Task Definition ----------
resource "aws_ecs_task_definition" "task" {
  family                   = local.app_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task_role.arn

  container_definitions = jsonencode([{
    name         = local.app_name
    image        = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
    essential    = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]

    environment = [
      { name = "PORT", value = "8080" },
      { name = "BUCKET", value = aws_s3_bucket.videos.bucket },
      { name = "S3_CDN_BASE", value = format("https://%s", aws_cloudfront_distribution.cdn.domain_name) },
      { name = "AWS_REGION", value = var.region }
    ]

    secrets = [
      { name = "GOOGLE_API_KEY", valueFrom = aws_ssm_parameter.google_api_key.arn },
      { name = "ACCESS_TOKEN", valueFrom = aws_ssm_parameter.access_token.arn }
    ]

    logConfiguration = {
      logDriver = "awslogs",
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "ecs"
      }
    }
  }])
}

# ---------- Service ----------
resource "aws_ecs_service" "svc" {
  name            = local.app_name
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.task.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = data.aws_subnets.public.ids
    security_groups  = [aws_security_group.svc_new.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.tg.arn
    container_name   = local.app_name
    container_port   = 8080
  }

  depends_on = [aws_lb_listener.http]
}

# ---------- S3 ----------
resource "random_id" "suffix" { byte_length = 4 }

resource "aws_s3_bucket" "videos" {
  bucket        = "${var.app_name}-videos-${random_id.suffix.hex}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "videos" {
  bucket                  = aws_s3_bucket.videos.id
  block_public_acls       = true
  block_public_policy     = false
  ignore_public_acls      = true
  restrict_public_buckets = false
}

# ---------- SSM ----------
resource "aws_ssm_parameter" "google_api_key" {
  name  = "/${var.app_name}/GOOGLE_API_KEY"
  type  = "SecureString"
  value = "your_google_api_key_here"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "callback_token" {
  name  = "/${var.app_name}/CALLBACK_TOKEN"
  type  = "SecureString"
  value = "secret_callback_token"
}

resource "aws_ssm_parameter" "access_token" {
  name  = "/${var.app_name}/ACCESS_TOKEN"
  type  = "SecureString"
  value = "shared_access_token"
  lifecycle {
    ignore_changes = [value]
  }
}

# ---------- CloudFront ----------
resource "aws_cloudfront_origin_access_control" "oac" {
  name                              = "${var.app_name}-oac"
  description                       = "OAC for ${var.app_name} videos"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "cdn" {
  enabled             = true
  price_class         = "PriceClass_100"
  default_root_object = ""

  origin {
    domain_name              = aws_s3_bucket.videos.bucket_regional_domain_name
    origin_id                = "s3-${aws_s3_bucket.videos.id}"
    origin_access_control_id = aws_cloudfront_origin_access_control.oac.id
  }

  default_cache_behavior {
    target_origin_id       = "s3-${aws_s3_bucket.videos.id}"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate { cloudfront_default_certificate = true }
}

data "aws_iam_policy_document" "bucket_policy" {
  statement {
    sid    = "AllowCloudFrontRead"
    effect = "Allow"
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.videos.arn}/*"]
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.cdn.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "videos" {
  bucket = aws_s3_bucket.videos.id
  policy = data.aws_iam_policy_document.bucket_policy.json
}

# ---------- Outputs ----------
output "s3_bucket_name" {
  value = aws_s3_bucket.videos.bucket
}

output "cloudfront_domain" {
  value = aws_cloudfront_distribution.cdn.domain_name
}
