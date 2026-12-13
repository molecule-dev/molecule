# frozen_string_literal: true

require_relative 'workspace/handlers'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-workspace (1.0.13).
      module Workspace
        ROUTES = [
          { method: 'post', path: '/workspaces', handler: 'create', middlewares: ['authenticate'] },
          { method: 'get', path: '/workspaces', handler: 'list', middlewares: ['authenticate'] },
          { method: 'post', path: '/workspaces/invites/accept', handler: 'accept',
            middlewares: %w[authenticate rateLimitAcceptInvite] },
          { method: 'get', path: '/workspaces/:id', handler: 'read', middlewares: ['authenticate'] },
          { method: 'patch', path: '/workspaces/:id', handler: 'update', middlewares: ['authenticate'] },
          { method: 'delete', path: '/workspaces/:id', handler: 'del', middlewares: ['authenticate'] },
          { method: 'get', path: '/workspaces/:id/members', handler: 'listAll', middlewares: ['authenticate'] },
          { method: 'patch', path: '/workspaces/:id/members/:userId', handler: 'updateRole',
            middlewares: ['authenticate'] },
          { method: 'delete', path: '/workspaces/:id/members/:userId', handler: 'remove',
            middlewares: ['authenticate'] },
          { method: 'post', path: '/workspaces/:id/invites', handler: 'invite',
            middlewares: %w[authenticate rateLimitCreateInvite] },
          { method: 'get', path: '/workspaces/:id/invites', handler: 'listInvites', middlewares: ['authenticate'] },
          { method: 'delete', path: '/workspaces/:id/invites/:inviteId', handler: 'revoke',
            middlewares: ['authenticate'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def request_handler_map
            {
              'create' => CrudHandlers.method(:create), 'list' => CrudHandlers.method(:list),
              'read' => CrudHandlers.method(:read), 'update' => CrudHandlers.method(:update),
              'del' => CrudHandlers.method(:del), 'listAll' => MemberHandlers.method(:list_all),
              'updateRole' => MemberHandlers.method(:update_role),
              'remove' => MemberHandlers.method(:remove), 'invite' => InviteHandlers.method(:invite),
              'listInvites' => InviteHandlers.method(:list_invites),
              'revoke' => InviteHandlers.method(:revoke), 'accept' => InviteHandlers.method(:accept)
            }
          end
        end
      end
    end
  end
end
