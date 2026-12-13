# frozen_string_literal: true

require 'securerandom'
require 'time'
require_relative '../../../utilities/slug'
require_relative 'schema'

module Molecule
  module Resources
    module Collaboration
      module Workspace
        WORKSPACES = 'workspaces'
        MEMBERS = 'workspace_members'
        INVITES = 'workspace_invites'
        DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
        MAX_INVITE_TTL_MS = 3_153_600_000_000

        # Transaction locking helpers matching workspace/src/storage.ts.
        module Storage
          module_function

          def transactions_supported?
            return true if Database.active_transaction

            Database.pool? && Database.pool.respond_to?(:transaction)
          end

          def with_workspace_write(id, &block)
            return yield unless transactions_supported?

            Database.with_transaction do
              Database.query('UPDATE "workspaces" SET "updatedAt" = "updatedAt" WHERE "id" = $1', [id])
              block.call
            end
          end

          def with_workspace_slug(&block)
            return yield unless transactions_supported?

            pg = postgres_pool?
            Database.with_transaction do
              lock_slug_table(pg)
              block.call
            end
          end

          def postgres_pool?
            Database.pool.dialect == :postgresql
          rescue StandardError
            false
          end

          def lock_slug_table(postgres)
            if postgres
              Database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['molecule-workspaces:slug'])
            else
              Database.query('UPDATE "workspaces" SET "slug" = "slug" WHERE 1 = 0')
            end
          end
        end

        # Workspace CRUD and membership service operations.
        module Service
          module_function

          def slugify(input) = Slug.slugify(input, max_length: 255)

          def role_at_least?(actual, required)
            ROLES.index(actual.to_s).to_i >= ROLES.index(required.to_s).to_i && ROLES.include?(actual.to_s)
          end

          alias role_at_least role_at_least?

          def create_workspace(owner_id, input)
            data = Support.normalize_hash(input)
            Storage.with_workspace_slug do
              slug = resolve_new_slug(data)
              ws = Database.create(WORKSPACES, { ownerId: owner_id, name: data['name'], slug:, deletedAt: nil })[:data]
              Database.create(MEMBERS, { workspaceId: ws['id'], userId: owner_id, role: 'owner' })
              ws
            end
          end

          def resolve_new_slug(data)
            if data['slug']
              require_available_slug(data['slug'])
              return data['slug']
            end

            Slug.unique_slug(data['name'], max_length: 255) do |cand|
              !Database.find_one(WORKSPACES, [{ field: 'slug', operator: '=', value: cand }]).nil?
            end
          end

          def require_available_slug(slug, except_id: nil)
            existing = Database.find_one(WORKSPACES, [{ field: 'slug', operator: '=', value: slug }])
            raise CodedError, 'workspace.error.slugTaken' if existing && existing['id'] != except_id
          end

          def get_workspace(id)
            ws = Database.find_one(WORKSPACES, [{ field: 'id', operator: '=', value: id }])
            ws && !ws['deletedAt'] ? ws : nil
          end

          def update_workspace(id, input)
            data = Support.normalize_hash(input)
            save = lambda do
              require_available_slug(data['slug'], except_id: id) if data['slug']
              Database.update_by_id(WORKSPACES, id, data)[:data]
            end
            data['slug'] ? Storage.with_workspace_slug(&save) : save.call
          end

          def delete_workspace(id)
            Storage.with_workspace_write(id) do
              Database.update_by_id(WORKSPACES, id, { deletedAt: Support.iso_now })
              Database.delete_many(MEMBERS, [{ field: 'workspaceId', operator: '=', value: id }])
              Database.delete_many(INVITES, [{ field: 'workspaceId', operator: '=', value: id }])
            end
            nil
          end

          def list_workspaces_for_user(user_id, options = {})
            opts = Support.normalize_hash(options)
            limit = opts['limit'] || 20
            offset = opts['offset'] || 0
            ids = member_workspace_ids(user_id)
            return { 'data' => [], 'total' => 0, 'limit' => limit, 'offset' => offset } if ids.empty?

            fetch_workspace_page(ids, limit, offset)
          end

          def member_workspace_ids(user_id)
            rows = Database.find_many(MEMBERS, where: [{ field: 'userId', operator: '=', value: user_id }],
                                               select: ['workspaceId'])
            rows.map { |row| row['workspaceId'] }
          end

          def fetch_workspace_page(ids, limit, offset)
            where = [{ field: 'id', operator: 'in', value: ids }, { field: 'deletedAt', operator: 'is_null' }]
            order = [{ field: 'createdAt', direction: 'desc' }, { field: 'id', direction: 'asc' }]
            data = Database.find_many(WORKSPACES, where:, orderBy: order, limit:, offset:)
            { 'data' => data, 'total' => Database.count(WORKSPACES, where), 'limit' => limit, 'offset' => offset }
          end
        end
      end
    end
  end
end
