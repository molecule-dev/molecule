# frozen_string_literal: true

require_relative 'membership_service'

module Molecule
  module Resources
    module Collaboration
      module Workspace
        # HTTP handlers for workspace CRUD endpoints.
        module CrudHandlers
          module_function

          def create(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            parsed = Validation.parse_create(req.body)
            return send_validation_err(res, parsed[:issues]) unless parsed[:success]

            res.status(201).json(Service.create_workspace(uid, parsed[:data]))
          rescue CodedError => e
            handle_crud_error(res, e, 'workspace.error.createFailed', 'Failed to create workspace')
          end

          def list(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            limit = Support.clamp_limit(req.query['limit'], default: 20, max: 500)
            offset = Support.parse_offset(req.query['offset'])
            res.json(Service.list_workspaces_for_user(uid, { 'limit' => limit, 'offset' => offset }))
          end

          def read(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            MembershipService.assert_member(id, uid)
            ws = Service.get_workspace(id)
            ws ? res.json(ws) : Support.send_error(res, 404, 'workspace.error.notFound', 'Workspace not found')
          rescue CodedError => e
            handle_crud_error(res, e, 'workspace.error.readFailed', 'Failed to read workspace')
          end

          def update(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            parsed = Validation.parse_update(req.body)
            return send_validation_err(res, parsed[:issues]) unless parsed[:success]

            res.json(perform_update(id, uid, parsed[:data]))
          rescue CodedError => e
            handle_crud_error(res, e, 'workspace.error.updateFailed', 'Failed to update workspace')
          end

          def perform_update(id, uid, data)
            Storage.with_workspace_write(id) do
              MembershipService.assert_member(id, uid, 'admin')
              Service.update_workspace(id, data)
            end
          end

          def del(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            Storage.with_workspace_write(id) do
              MembershipService.assert_member(id, uid, 'owner')
              Service.delete_workspace(id)
            end
            res.status(204).finish
          rescue CodedError => e
            handle_delete_error(res, e)
          end

          def require_uid_and_id(req, res)
            uid = Support.session_user_id(res)
            return [Support.send_unauthorized(res) && nil, nil] unless uid

            id = req.param('id')
            return [uid, id] unless id.to_s.empty?

            Support.send_error(res, 400, 'workspace.error.missingId', 'Workspace id required')
            [nil, nil]
          end

          def send_validation_err(res, issues)
            res.status(400).json({ 'error' => Support.format_issues(issues),
                                   'errorKey' => 'workspace.error.validationFailed' })
          end

          def handle_crud_error(res, err, fallback_key, fallback_msg)
            case err.code
            when 'workspace.error.slugTaken'
              res.status(409).json({ 'error' => 'Workspace slug already in use', 'errorKey' => err.code })
            when 'workspace.error.notAMember'
              Support.send_error(res, 403, err.code, 'Not a member of this workspace')
            when 'workspace.error.insufficientRole'
              Support.send_error(res, 403, err.code, 'Insufficient role for this workspace')
            else Support.send_error(res, 500, fallback_key, fallback_msg)
            end
          end

          def handle_delete_error(res, err)
            if %w[workspace.error.notAMember workspace.error.insufficientRole].include?(err.code)
              Support.send_error(res, 403, err.code, 'Only the owner can delete the workspace')
            else
              Support.send_error(res, 500, 'workspace.error.deleteFailed', 'Failed to delete workspace')
            end
          end
        end

        # HTTP handlers for workspace member endpoints.
        module MemberHandlers
          module_function

          def list_all(req, res)
            uid, id = CrudHandlers.require_uid_and_id(req, res)
            return unless uid

            MembershipService.assert_member(id, uid)
            res.json({ 'data' => MembershipService.list_members(id) })
          rescue CodedError => e
            Support.send_error(res, 403, e.code, 'Not a member of this workspace')
          end

          def update_role(req, res)
            uid, id, target = require_pair(req, res, 'userId')
            return unless uid

            parsed = Validation.parse_update_role(req.body)
            return CrudHandlers.send_validation_err(res, parsed[:issues]) unless parsed[:success]

            res.json(perform_role_update(id, uid, target, parsed[:data]['role']))
          rescue CodedError => e
            handle_role_error(res, e, 'Cannot demote the last owner')
          end

          def perform_role_update(id, uid, target, role)
            Storage.with_workspace_write(id) do
              caller = MembershipService.assert_member(id, uid, 'admin')
              MembershipService.update_member_role(id, target, role, caller['role'])
            end
          end

          def remove(req, res)
            uid, id, target = require_pair(req, res, 'userId')
            return unless uid

            Storage.with_workspace_write(id) do
              caller = MembershipService.assert_member(id, uid, uid == target ? 'member' : 'admin')
              MembershipService.remove_member(id, target, caller['role'])
            end
            res.status(204).finish
          rescue CodedError => e
            handle_role_error(res, e, 'Cannot remove the last owner')
          end

          def require_pair(req, res, second_key)
            uid = Support.session_user_id(res)
            return [Support.send_unauthorized(res) && nil, nil, nil] unless uid

            id = req.param('id')
            second = req.param(second_key)
            return [uid, id, second] unless id.to_s.empty? || second.to_s.empty?

            Support.send_error(res, 400, 'workspace.error.missingId', 'Workspace id required')
            [nil, nil, nil]
          end

          def handle_role_error(res, err, last_owner_msg)
            case err.code
            when 'workspace.error.notAMember', 'workspace.error.insufficientRole'
              Support.send_error(res, 403, err.code, 'Insufficient role for this workspace')
            when 'workspace.error.cannotGrantHigherRole'
              Support.send_error(res, 403, err.code, 'Cannot assign a role higher than your own')
            when 'workspace.error.lastOwner'
              Support.send_error(res, 409, err.code, last_owner_msg)
            end
          end
        end

        # HTTP handlers for workspace invite endpoints.
        module InviteHandlers
          module_function

          def invite(req, res)
            uid, id = CrudHandlers.require_uid_and_id(req, res)
            return unless uid

            parsed = Validation.parse_invite(req.body)
            return CrudHandlers.send_validation_err(res, parsed[:issues]) unless parsed[:success]

            inv = perform_invite(id, uid, parsed[:data])
            res.set_header('Cache-Control', 'no-store').status(201).json(inv)
          rescue CodedError => e
            handle_invite_error(res, e)
          end

          def perform_invite(id, uid, data)
            Storage.with_workspace_write(id) do
              caller = MembershipService.assert_member(id, uid, 'admin')
              InviteService.invite_member(id, data['email'], caller['role'], data['role'])
            end
          end

          def list_invites(req, res)
            uid, id = CrudHandlers.require_uid_and_id(req, res)
            return unless uid

            caller = MembershipService.assert_member(id, uid, 'admin')
            rows = InviteService.list_pending_invites(id).select do |i|
              Service.role_at_least?(caller['role'], i['role'])
            end
            res.set_header('Cache-Control', 'no-store').json({ 'data' => rows })
          rescue CodedError => e
            Support.send_error(res, 403, e.code, 'Insufficient role for this workspace')
          end

          def accept(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            parsed = Validation.parse_accept(req.body)
            return invalid_invite_err(res) unless parsed[:success]

            membership = InviteService.accept_invite(parsed[:data]['token'], uid)
            res.set_header('Cache-Control', 'no-store').status(200).json(membership)
          rescue CodedError => e
            Support.send_error(res, 400, e.code, 'Invalid or expired invite')
          end

          def invalid_invite_err(res)
            Support.send_error(res, 400, 'workspace.error.invalidInvite', 'Invalid invite')
          end

          def revoke(req, res)
            uid, id, invite_id = MemberHandlers.require_pair(req, res, 'inviteId')
            return unless uid

            Storage.with_workspace_write(id) do
              caller = MembershipService.assert_member(id, uid, 'admin')
              InviteService.revoke_invite(id, invite_id, caller['role'])
            end
            res.status(204).finish
          rescue CodedError => e
            MemberHandlers.handle_role_error(res, e, 'Cannot assign a role higher than your own')
          end

          def handle_invite_error(res, err)
            if err.code == 'workspace.error.cannotGrantHigherRole'
              Support.send_error(res, 403, err.code, 'Cannot invite with a role higher than your own')
            else
              Support.send_error(res, 403, err.code, 'Insufficient role to invite members')
            end
          end
        end
      end
    end
  end
end
