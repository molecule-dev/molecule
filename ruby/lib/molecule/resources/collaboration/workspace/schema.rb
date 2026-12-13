# frozen_string_literal: true

require_relative '../validator'

module Molecule
  module Resources
    module Collaboration
      module Workspace
        ROLES = %w[member admin owner].freeze
        SLUG_RE = /\A[a-z0-9-]+\z/

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "workspaces" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "ownerId" UUID NOT NULL,
            "name" VARCHAR(255) NOT NULL,
            "slug" VARCHAR(255) NOT NULL UNIQUE,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "deletedAt" TIMESTAMPTZ
          );
          CREATE INDEX IF NOT EXISTS "idx_workspaces_owner" ON "workspaces" ("ownerId");
          CREATE TABLE IF NOT EXISTS "workspace_members" (
            "workspaceId" UUID NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
            "userId" UUID NOT NULL,
            "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('member', 'admin', 'owner')),
            "joinedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY ("workspaceId", "userId")
          );
          CREATE INDEX IF NOT EXISTS "idx_workspace_members_user" ON "workspace_members" ("userId");
          CREATE TABLE IF NOT EXISTS "workspace_invites" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "workspaceId" UUID NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
            "email" VARCHAR(255) NOT NULL,
            "role" VARCHAR(16) NOT NULL CHECK ("role" IN ('member', 'admin', 'owner')),
            "token" VARCHAR(128) NOT NULL UNIQUE,
            "expiresAt" TIMESTAMPTZ NOT NULL,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "acceptedAt" TIMESTAMPTZ
          );
          CREATE INDEX IF NOT EXISTS "idx_workspace_invites_workspace" ON "workspace_invites" ("workspaceId");
          CREATE INDEX IF NOT EXISTS "idx_workspace_invites_email" ON "workspace_invites" ("email");
        SQL

        # Input schemas matching @molecule/api-resource-workspace validation.ts.
        module Validation
          module_function

          def parse_create(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name', required: true, min: 1, max: 255)
            parser.str('slug', min: 1, max: 255, regex: SLUG_RE)
            parser.result
          end

          def parse_update(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name', min: 1, max: 255)
            parser.str('slug', min: 1, max: 255, regex: SLUG_RE)
            parser.result
          end

          def parse_invite(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('email', required: true, email: true, max: 255)
            parser.enum('role', ROLES, default: 'member')
            parser.result
          end

          def parse_accept(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('token', required: true, min: 1, max: 128)
            parser.result
          end

          def parse_update_role(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.enum('role', ROLES, required: true)
            parser.result
          end
        end
      end
    end
  end
end
