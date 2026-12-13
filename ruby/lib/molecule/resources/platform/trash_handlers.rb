# frozen_string_literal: true

require_relative 'trash'

module Molecule
  module Resources
    module Platform
      # Error response helpers for @molecule/api-trash HTTP handlers.
      module TrashErrors
        module_function

        def missing_resource(res)
          HttpHelpers.error_json(res, 400, 'trash.error.missingResource', 'Resource type and ID are required')
        end

        def missing_id(res) = HttpHelpers.error_json(res, 400, 'trash.error.missingId', 'Trash ID is required')
        def not_found(res) = HttpHelpers.error_json(res, 404, 'trash.error.notFound', 'Trashed item not found')

        def already_resolved(res)
          HttpHelpers.error_json(res, 409, 'trash.error.alreadyResolved',
                                 'Trashed item has already been restored or purged')
        end

        def no_restore_handler(res)
          HttpHelpers.error_json(res, 501, 'trash.error.noRestoreHandler',
                                 'No restore handler is registered for this resource type')
        end

        def validation_error(res, message)
          res.status(400).json({ 'error' => message, 'errorKey' => 'trash.error.validationFailed' })
        end
      end

      # HTTP handlers, authorizers, and routes for @molecule/api-trash.
      module TrashHandlers
        module_function

        def trash(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          resource_type, resource_id = resource_params(req)
          return TrashErrors.missing_resource(res) unless present?(resource_type) && present?(resource_id)

          parsed = TrashRegistry.validate_trash_item(req.body)
          return TrashErrors.validation_error(res, parsed[:error]) unless parsed[:ok]

          create_trash_response(res, resource_type, resource_id, user_id, parsed[:data])
        end

        def list(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          res.json(TrashService.list_trashed_items(list_options(req, res, user_id)))
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'trash.error.listFailed', 'Failed to list trashed items')
        end

        def trash_count(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          res.json({ 'total' => TrashService.count_trashed_items(scope_options(req, res, user_id)) })
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'trash.error.countFailed', 'Failed to count trashed items')
        end

        def read(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return TrashErrors.missing_id(res) unless present?(req.params['trashId'])

          item = authorized_item(req.params['trashId'], user_id, res)
          return TrashErrors.not_found(res) unless item

          res.json(item)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'trash.error.readFailed', 'Failed to read trashed item')
        end

        def restore(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return TrashErrors.missing_id(res) unless present?(req.params['trashId'])

          run_restore(req.params['trashId'], user_id, res)
        end

        def purge(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return TrashErrors.missing_id(res) unless present?(req.params['trashId'])

          run_purge(req.params['trashId'], user_id, res)
        end

        def create_trash_response(res, resource_type, resource_id, user_id, data)
          item = TrashService.trash_item(
            resourceType: resource_type, resourceId: resource_id, userId: user_id,
            snapshot: data['snapshot'], reason: data['reason'], ttlMs: data['ttlMs']
          )
          res.status(201).json(item)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'trash.error.trashFailed', 'Failed to trash item')
        end

        def run_restore(trash_id, user_id, res)
          target = authorized_item(trash_id, user_id, res)
          return TrashErrors.not_found(res) unless target
          return TrashErrors.already_resolved(res) if target['restoredAt'] || target['purgedAt']

          callback = TrashRegistry.get_restore_callback(target['resourceType'])
          return TrashErrors.no_restore_handler(res) unless callback

          execute_restore(trash_id, user_id, callback, res)
        end

        def execute_restore(trash_id, user_id, callback, res)
          result = TrashService.restore_from_trash(trash_id, user_id, callback)
          return TrashErrors.not_found(res) unless result

          res.status(200).json(result['trashedItem'])
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'trash.error.restoreFailed', 'Failed to restore trashed item')
        end

        def run_purge(trash_id, user_id, res)
          return TrashErrors.not_found(res) unless authorized_item(trash_id, user_id, res)

          purged = TrashService.purge_item(trash_id)
          return TrashErrors.not_found(res) unless purged

          res.status(200).json(purged)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'trash.error.purgeFailed', 'Failed to purge trashed item')
        end

        def authorized_item(trash_id, user_id, res)
          item = TrashService.get_trashed_item_by_id(trash_id)
          item if item && (res.locals[:trashAdmin] == true || item['userId'] == user_id)
        end

        def list_options(req, res, session_user_id)
          scope_options(req, res, session_user_id).merge(
            limit: HttpHelpers.parse_limit(req.query['limit']),
            offset: HttpHelpers.parse_offset(req.query['offset'])
          )
        end

        def scope_options(req, res, session_user_id)
          admin = res.locals[:trashAdmin] == true
          requested_user = req.query['userId'].is_a?(String) ? req.query['userId'] : nil
          { userId: admin ? requested_user : session_user_id,
            resourceType: req.query['resourceType'].is_a?(String) ? req.query['resourceType'] : nil,
            includeInactive: %w[true 1].include?(req.query['includeInactive']) }
        end

        def resource_params(req) = [req.params['resourceType'], req.params['resourceId']]
        def present?(val) = val.is_a?(String) && !val.empty?
      end

      # Public entry point for @molecule/api-trash.
      module Trash
        TABLE = TrashRegistry::TABLE
        SCHEMA_SQL = TrashRegistry::SCHEMA_SQL
        TRASH_PERMISSION_ACTION = TrashRegistry::TRASH_PERMISSION_ACTION
        TRASH_PERMISSION_RESOURCE = TrashRegistry::TRASH_PERMISSION_RESOURCE
        TRASH_ADMIN_PERMISSION = TrashRegistry::TRASH_ADMIN_PERMISSION

        ROUTES = [
          { method: 'post', path: '/:resourceType/:resourceId/trash', handler: 'trash',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/trash', handler: 'list', middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/trash/count', handler: 'trashCount', middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/trash/:trashId', handler: 'read', middlewares: ['authenticate'] }.freeze,
          { method: 'post', path: '/trash/:trashId/restore', handler: 'restore', middlewares: ['authenticate'] }.freeze,
          { method: 'post', path: '/trash/:trashId/purge', handler: 'purge', middlewares: ['authenticate'] }.freeze
        ].freeze

        class << self
          def trash_admin?(res) = AdminClaims.admin?(res, TRASH_ADMIN_PERMISSION)
          alias is_trash_admin trash_admin?

          def trash_admin
            lambda do |_req, res, &next_fn|
              res.locals[:trashAdmin] = true if trash_admin?(res)
              next_fn&.call
            end
          end

          %i[register_restore_callback get_restore_callback unregister_restore_callback clear_restore_callbacks
             validate_trash_item validate_restore_from_trash].each do |op|
            define_method(op) { |*args, **kwargs, &block| TrashRegistry.public_send(op, *args, **kwargs, &block) }
          end

          %i[trash_item get_active_trashed_item get_trashed_item_by_id list_trashed_items count_trashed_items
             restore_from_trash purge_item purge_expired delete_trash_for_resource].each do |op|
            define_method(op) { |*args, **kwargs, &block| TrashService.public_send(op, *args, **kwargs, &block) }
          end

          def purge_item_hard?(trash_id) = TrashService.purge_item_hard?(trash_id)
          alias purge_item_hard purge_item_hard?

          %i[trash list trash_count read restore purge].each do |op|
            define_method(op) { |req, res| TrashHandlers.public_send(op, req, res) }
          end

          def request_handler_map
            { 'trash' => method(:trash), 'list' => method(:list), 'trashCount' => method(:trash_count),
              'read' => method(:read), 'restore' => method(:restore), 'purge' => method(:purge) }
          end
        end
      end
    end
  end
end
