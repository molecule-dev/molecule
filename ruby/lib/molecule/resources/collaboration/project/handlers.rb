# frozen_string_literal: true

require 'json'
require_relative '../../../utilities/slug'
require_relative '../support'

module Molecule
  module Resources
    module Collaboration
      module Project
        TABLE = 'projects'
        PROJECT_TYPES = %w[api app full-stack static status-page status-page-edge].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "projects" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
            "name" TEXT NOT NULL,
            "slug" TEXT NOT NULL UNIQUE,
            "projectType" TEXT NOT NULL DEFAULT 'api',
            "framework" TEXT,
            "packages" JSONB NOT NULL DEFAULT '[]',
            "templateSlug" TEXT,
            "brandingSpec" JSONB,
            "envVars" JSONB NOT NULL DEFAULT '{}',
            "sandboxId" TEXT,
            "sandboxStatus" TEXT NOT NULL DEFAULT 'stopped',
            "lastActiveAt" TIMESTAMPTZ,
            "settings" JSONB NOT NULL DEFAULT '{}',
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "idx_projects_user_updated" ON "projects" ("userId", "updatedAt" DESC);
        SQL

        # Attribute builders and ownership helpers for @molecule/api-resource-project.
        module Helpers
          module_function

          def project_type?(value) = value.is_a?(String) && PROJECT_TYPES.include?(value)
          alias is_project_type project_type?

          def resolve_create_uid(req, res)
            Support.session_user_id(res) || (req.user_id.is_a?(String) && !req.user_id.empty? ? req.user_id : nil)
          end

          def valid_create_input?(input, res)
            if input['name'].to_s.empty? || input['projectType'].to_s.empty?
              Support.send_error(res, 400, 'project.error.nameAndTypeRequired', 'Project name and type are required')
              return false
            end
            return true if project_type?(input['projectType'])

            msg = 'Unsupported projectType; expected one of: ' \
                  'api, app, full-stack, static, status-page, status-page-edge'
            Support.send_error(res, 400, 'project.error.invalidType', msg)
            false
          end

          def allocate_slug(name)
            Slug.unique_slug(name, max_length: 255, fallback: 'project') do |cand|
              !Database.find_one(TABLE, [{ field: 'slug', operator: '=', value: cand }]).nil?
            end
          end

          def build_create_attrs(uid, slug, input)
            attrs = {
              userId: uid, name: input['name'], slug:, projectType: input['projectType'],
              framework: input['framework'], packages: JSON.generate(input['packages'] || []),
              envVars: JSON.generate({}), sandboxStatus: 'stopped', settings: JSON.generate({})
            }
            attrs[:productionRegion] = input['productionRegion'] if input.key?('productionRegion')
            attrs
          end

          def build_update_attrs(project, input)
            data = { updatedAt: Support.iso_now }
            %w[name sandboxId sandboxStatus framework projectType templateSlug].each do |key|
              data[key.to_sym] = input[key] if input.key?(key)
            end
            merge_json_bags(data, project, input)
            data[:packages] = JSON.generate(input['packages']) if input.key?('packages')
            data[:brandingSpec] = JSON.generate(input['brandingSpec']) if input.key?('brandingSpec')
            data
          end

          def merge_json_bags(data, project, input)
            %w[settings envVars].each do |col|
              next unless input.key?(col)

              base = Support.parse_json_object(project[col]) || {}
              data[col.to_sym] = JSON.generate(base.merge(Support.normalize_hash(input[col])))
            end
          end

          def find_owned_project(id, uid)
            Database.find_one(TABLE, [{ field: 'id', operator: '=', value: id },
                                      { field: 'userId', operator: '=', value: uid }])
          rescue StandardError
            nil
          end

          def preloaded_match(res, id)
            row = res.locals[:project]
            row.is_a?(Hash) && row['id'] == id ? row : nil
          end

          def track_created(uid, input)
            pkgs = Array(input['packages']).first(10).join(',')
            Support.track_analytics({
                                      name: 'project.created', userId: uid,
                                      properties: { projectType: input['projectType'], framework: input['framework'],
                                                    template: input['template'], packages: pkgs }
                                    })
          end
        end

        # Request handlers and authUser middleware for @molecule/api-resource-project.
        module Handlers
          module_function

          def project_type?(value) = Helpers.project_type?(value)
          alias is_project_type project_type?

          def auth_user(req, res, nxt)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res, 'user.error.unauthorized', 'Unauthorized') unless uid

            project = Helpers.find_owned_project(req.param('id'), uid)
            if project
              res.locals[:project] = project
              return nxt.call
            end
            Support.send_error(res, 403, 'project.error.forbidden', 'Access denied')
          end

          def create(req, res)
            uid = Helpers.resolve_create_uid(req, res)
            return Support.send_unauthorized(res, 'user.error.unauthorized', 'Unauthorized') unless uid

            input = Support.normalize_hash(req.body)
            return unless Helpers.valid_create_input?(input, res)

            row = Database.create(TABLE,
                                  Helpers.build_create_attrs(uid, Helpers.allocate_slug(input['name']), input))[:data]
            Helpers.track_created(uid, input)
            res.status(201).json(row)
          end

          def list(_req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res, 'user.error.unauthorized', 'Unauthorized') unless uid

            rows = Database.find_many(TABLE, where: [{ field: 'userId', operator: '=', value: uid }],
                                             orderBy: [{ field: 'updatedAt', direction: 'desc' }])
            res.json(rows)
          end

          def read(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res, 'user.error.unauthorized', 'Unauthorized') unless uid

            id = req.param('id')
            project = Helpers.preloaded_match(res, id) || Helpers.find_owned_project(id, uid)
            return Support.send_error(res, 404, 'project.error.notFound', 'Project not found') unless project

            res.json(project)
          end

          def update(req, res)
            id = req.param('id')
            project = Helpers.preloaded_match(res, id) || Database.find_by_id(TABLE, id)
            return Support.send_error(res, 404, 'project.error.notFound', 'Project not found') unless project

            data = Helpers.build_update_attrs(project, Support.normalize_hash(req.body))
            res.json(Database.update_by_id(TABLE, id, data)[:data])
          end

          def del(req, res)
            id = req.param('id')
            project = Helpers.preloaded_match(res, id) || Database.find_by_id(TABLE, id)
            return Support.send_error(res, 404, 'project.error.notFound', 'Project not found') unless project

            Database.delete_by_id(TABLE, id)
            Support.track_analytics({ name: 'project.deleted', properties: { projectId: id },
                                      userId: project['userId'] })
            res.status(204).finish
          end
        end
      end
    end
  end
end
