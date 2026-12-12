# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Resources
    module Collaboration
      module Workspace
        # Membership business logic.
        module MembershipService
          module_function

          def get_membership(workspace_id, user_id)
            Database.find_one(MEMBERS, [
                                { field: 'workspaceId', operator: '=', value: workspace_id },
                                { field: 'userId', operator: '=', value: user_id }
                              ])
          end

          def list_members(workspace_id)
            order = [{ field: 'joinedAt', direction: 'asc' }, { field: 'userId', direction: 'asc' }]
            Database.find_many(MEMBERS, where: [{ field: 'workspaceId', operator: '=', value: workspace_id }],
                                        orderBy: order)
          end

          def assert_member(workspace_id, user_id, min_role = 'member')
            membership = get_membership(workspace_id, user_id)
            raise CodedError, 'workspace.error.notAMember' unless membership
            raise CodedError, 'workspace.error.insufficientRole' unless Service.role_at_least?(membership['role'],
                                                                                               min_role)

            membership
          end

          def assert_can_grant_role(caller_role, target_role)
            return if Service.role_at_least?(caller_role, target_role)

            raise CodedError, 'workspace.error.cannotGrantHigherRole'
          end

          def update_member_role(workspace_id, user_id, role, caller_role)
            Storage.with_workspace_write(workspace_id) do
              assert_can_grant_role(caller_role, role)
              membership = require_member_for_update(workspace_id, user_id, caller_role, role)
              where = [{ field: 'workspaceId', operator: '=', value: workspace_id },
                       { field: 'userId', operator: '=', value: user_id }]
              Database.update_many(MEMBERS, where, { role: })
              membership.merge('role' => role)
            end
          end

          def require_member_for_update(workspace_id, user_id, caller_role, role)
            membership = get_membership(workspace_id, user_id)
            raise CodedError, 'workspace.error.notAMember' unless membership

            assert_can_grant_role(caller_role, membership['role'])
            retain_owner(workspace_id, membership['role'], role)
            membership
          end

          def retain_owner(workspace_id, existing_role, next_role = nil)
            return unless existing_role == 'owner' && next_role != 'owner'

            where = [{ field: 'workspaceId', operator: '=', value: workspace_id },
                     { field: 'role', operator: '=', value: 'owner' }]
            owners = Database.find_many(MEMBERS, where:, limit: 2)
            raise CodedError, 'workspace.error.lastOwner' if owners.length <= 1
          end

          def remove_member(workspace_id, user_id, caller_role = nil)
            Storage.with_workspace_write(workspace_id) do
              membership = get_membership(workspace_id, user_id)
              next unless membership

              assert_can_grant_role(caller_role, membership['role']) if caller_role
              retain_owner(workspace_id, membership['role'])
              Database.delete_many(MEMBERS, [{ field: 'workspaceId', operator: '=', value: workspace_id },
                                             { field: 'userId', operator: '=', value: user_id }])
            end
            nil
          end
        end

        # Invitation token generation, idempotent invite creation, acceptance, and revocation.
        module InviteService
          module_function

          def generate_invite_token = SecureRandom.hex(32)

          def invite_member(workspace_id, email, caller_role, role = 'member', ttl_ms = DEFAULT_INVITE_TTL_MS)
            Storage.with_workspace_write(workspace_id) do
              MembershipService.assert_can_grant_role(caller_role, role)
              existing = find_existing_invite(workspace_id, email)
              if existing
                MembershipService.assert_can_grant_role(caller_role, existing['role'])
                next existing
              end
              create_invite_row(workspace_id, email, role, ttl_ms)
            end
          end

          def find_existing_invite(workspace_id, email)
            sql = 'SELECT * FROM "workspace_invites" WHERE "workspaceId" = $1 AND LOWER("email") = $2 ' \
                  'AND "acceptedAt" IS NULL AND "expiresAt" > $3 ORDER BY "createdAt" DESC, "id" LIMIT 1'
            row = Database.query(sql, [workspace_id, email.downcase, Support.iso_now])[:rows].first
            row && Time.iso8601(row['expiresAt']) > Time.now.utc ? row : nil
          end

          def create_invite_row(workspace_id, email, role, ttl_ms)
            valid = ttl_ms.is_a?(Numeric) && ttl_ms.finite? && ttl_ms.positive?
            safe_ttl = valid ? [ttl_ms, MAX_INVITE_TTL_MS].min : DEFAULT_INVITE_TTL_MS
            expires_at = (Time.now.utc + (safe_ttl / 1000.0)).iso8601(3)
            Database.create(INVITES, { workspaceId: workspace_id, email:, role:, token: generate_invite_token,
                                       expiresAt: expires_at, acceptedAt: nil })[:data]
          end

          def get_pending_invite(token)
            invite = Database.find_one(INVITES, [{ field: 'token', operator: '=', value: token }])
            return nil unless invite && !invite['acceptedAt']
            return nil unless Time.iso8601(invite['expiresAt']) > Time.now.utc

            invite
          end

          def accept_invite(token, user_id)
            work = -> { perform_accept(token, user_id) }
            Storage.transactions_supported? ? Database.with_transaction(&work) : work.call
          end

          def perform_accept(token, user_id)
            invite = validate_accept_preconditions(token, user_id)
            claim_invite(invite, Support.iso_now)
            ws_id = invite['workspaceId']
            MembershipService.get_membership(ws_id, user_id) ||
              Database.create(MEMBERS, { workspaceId: ws_id, userId: user_id, role: invite['role'] })[:data]
          end

          def validate_accept_preconditions(token, user_id)
            invite = get_pending_invite(token)
            raise CodedError, 'workspace.error.invalidInvite' unless invite

            account = Database.find_by_id('users', user_id)
            email = account && account['email']
            unless email&.strip&.downcase == invite['email'].strip.downcase
              raise CodedError,
                    'workspace.error.invalidInvite'
            end

            invite
          end

          def claim_invite(invite, now)
            ws_where = [{ field: 'id', operator: '=', value: invite['workspaceId'] },
                        { field: 'deletedAt', operator: 'is_null' }]
            ws_res = Database.update_many(WORKSPACES, ws_where, { updatedAt: now })
            raise CodedError, 'workspace.error.invalidInvite' unless ws_res[:affected] == 1

            inv_where = [{ field: 'id', operator: '=', value: invite['id'] },
                         { field: 'acceptedAt', operator: 'is_null' },
                         { field: 'expiresAt', operator: '>', value: now }]
            inv_res = Database.update_many(INVITES, inv_where, { acceptedAt: now })
            raise CodedError, 'workspace.error.invalidInvite' unless inv_res[:affected] == 1
          end

          def list_pending_invites(workspace_id)
            where = [{ field: 'workspaceId', operator: '=', value: workspace_id },
                     { field: 'acceptedAt', operator: 'is_null' }]
            order = [{ field: 'createdAt', direction: 'desc' }, { field: 'id', direction: 'asc' }]
            now = Time.now.utc
            Database.find_many(INVITES, where:, orderBy: order).select { |i| Time.iso8601(i['expiresAt']) > now }
          end

          def revoke_invite(workspace_id, invite_id, caller_role = nil)
            Storage.with_workspace_write(workspace_id) do
              where = [{ field: 'id', operator: '=', value: invite_id },
                       { field: 'workspaceId', operator: '=', value: workspace_id }]
              next unless can_revoke?(where, caller_role)

              Database.delete_many(INVITES, where)
            end
            nil
          end

          def can_revoke?(where, caller_role)
            return true unless caller_role

            invite = Database.find_one(INVITES, where)
            return false unless invite

            MembershipService.assert_can_grant_role(caller_role, invite['role'])
            true
          end
        end
      end
    end
  end
end
