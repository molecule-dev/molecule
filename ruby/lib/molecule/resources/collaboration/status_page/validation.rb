# frozen_string_literal: true

require_relative '../validator'

module Molecule
  module Resources
    module Collaboration
      module StatusPage
        STATUS_PERMISSION_ACTION = 'manage'
        STATUS_PERMISSION_RESOURCE = 'status'
        STATUS_ADMIN_PERMISSION = 'status:manage'
        METHODS = %w[GET HEAD POST].freeze
        SEVERITIES = %w[minor major critical].freeze
        INCIDENT_STATUSES = %w[investigating identified monitoring resolved].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "services" (
            "id" uuid PRIMARY KEY NOT NULL,
            "createdAt" timestamptz DEFAULT current_timestamp NOT NULL,
            "updatedAt" timestamptz DEFAULT current_timestamp NOT NULL,
            "name" varchar(255) NOT NULL,
            "url" text NOT NULL,
            "method" varchar(10) DEFAULT 'GET' NOT NULL CHECK ("method" IN ('GET', 'HEAD', 'POST')),
            "expectedStatus" integer DEFAULT 200 NOT NULL,
            "timeoutMs" integer DEFAULT 10000 NOT NULL,
            "intervalMs" integer DEFAULT 60000 NOT NULL,
            "groupName" varchar(255),
            "enabled" boolean DEFAULT true NOT NULL
          );
          CREATE INDEX IF NOT EXISTS "services_name_index" ON "services" ("name");
          CREATE INDEX IF NOT EXISTS "services_enabled_index" ON "services" ("enabled");
          CREATE TABLE IF NOT EXISTS "checks" (
            "id" uuid PRIMARY KEY NOT NULL,
            "serviceId" uuid NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
            "status" varchar(20) NOT NULL CHECK ("status" IN ('up', 'down', 'degraded')),
            "httpStatus" integer,
            "latencyMs" integer CHECK ("latencyMs" >= 0),
            "error" text,
            "checkedAt" timestamptz DEFAULT current_timestamp NOT NULL
          );
          CREATE INDEX IF NOT EXISTS "checks_checkedAt_index" ON "checks" ("checkedAt");
          CREATE INDEX IF NOT EXISTS "checks_serviceId_checkedAt_index" ON "checks" ("serviceId", "checkedAt" DESC);
          CREATE TABLE IF NOT EXISTS "incidents" (
            "id" uuid PRIMARY KEY NOT NULL,
            "createdAt" timestamptz DEFAULT current_timestamp NOT NULL,
            "updatedAt" timestamptz DEFAULT current_timestamp NOT NULL,
            "serviceId" uuid NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
            "title" varchar(500) NOT NULL,
            "description" text,
            "severity" varchar(20) NOT NULL CHECK ("severity" IN ('minor', 'major', 'critical')),
            "status" varchar(20) NOT NULL CHECK ("status" IN ('investigating', 'identified', 'monitoring', 'resolved')),
            "autoDetected" boolean DEFAULT false NOT NULL,
            "startedAt" timestamptz NOT NULL,
            "resolvedAt" timestamptz
          );
          CREATE INDEX IF NOT EXISTS "incidents_serviceId_index" ON "incidents" ("serviceId");
          CREATE INDEX IF NOT EXISTS "incidents_status_index" ON "incidents" ("status");
          CREATE INDEX IF NOT EXISTS "incidents_startedAt_index" ON "incidents" ("startedAt" DESC);
          CREATE TABLE IF NOT EXISTS "uptimeWindows" (
            "id" uuid PRIMARY KEY NOT NULL,
            "serviceId" uuid NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
            "window" varchar(10) NOT NULL CHECK ("window" IN ('1h', '24h', '7d', '30d', '90d')),
            "uptimePct" numeric(6,3) NOT NULL CHECK ("uptimePct" BETWEEN 0 AND 100),
            "totalChecks" integer NOT NULL CHECK ("totalChecks" >= 0),
            "upChecks" integer NOT NULL CHECK ("upChecks" BETWEEN 0 AND "totalChecks"),
            "avgLatencyMs" numeric(10,2) NOT NULL CHECK ("avgLatencyMs" >= 0)
          );
          CREATE UNIQUE INDEX IF NOT EXISTS "uptimeWindows_serviceId_window_index" ON "uptimeWindows" ("serviceId", "window");
        SQL

        # Authorizers and Zod-compatible schemas for status-page services and incidents.
        module Validation
          module_function

          def status_admin?(res)
            AdminAuth.admin?(res, action: STATUS_PERMISSION_ACTION, resource: STATUS_PERMISSION_RESOURCE)
          end

          alias is_status_admin status_admin?

          def require_admin
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                msg = I18n.t('resource.error.unauthorized', default: 'Unauthorized.')
                return nxt.call(CodedError.new('resource.error.unauthorized', msg, status_code: 401))
              end
              return nxt.call if status_admin?(res)

              msg = I18n.t('status.error.forbidden', default: 'Permission required to manage the status page')
              nxt.call(CodedError.new('status.error.forbidden', msg, status_code: 403))
            end
          end

          def parse_create_service(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name', required: true)
            parser.str('url', required: true, url: true, http_only: true)
            parse_create_service_defaults(parser)
            parser.result
          end

          def parse_create_service_defaults(parser)
            parser.enum('method', METHODS, default: 'GET')
            parser.int('expectedStatus', default: 200)
            parser.int('timeoutMs', default: 10_000)
            parser.int('intervalMs', default: 60_000)
            parser.str('groupName')
            parser.bool('enabled', default: true)
          end

          def parse_update_service(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name')
            parser.str('url', url: true, http_only: true)
            parser.enum('method', METHODS)
            %w[expectedStatus timeoutMs intervalMs].each { |k| parser.int(k) }
            parser.str('groupName')
            parser.bool('enabled')
            parser.result
          end

          def parse_create_incident(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('serviceId', required: true, uuid: true)
            parser.str('title', required: true)
            parser.str('description')
            parser.enum('severity', SEVERITIES, required: true)
            parser.enum('status', INCIDENT_STATUSES, required: true)
            parser.bool('autoDetected', default: false)
            parser.str('startedAt', required: true, datetime: true)
            parser.result
          end

          def parse_update_incident(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('title')
            parser.str('description')
            parser.enum('severity', SEVERITIES)
            parser.enum('status', INCIDENT_STATUSES)
            parser.str('resolvedAt', datetime: true)
            parser.result
          end
        end
      end
    end
  end
end
