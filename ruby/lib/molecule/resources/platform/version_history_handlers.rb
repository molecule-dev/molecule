# frozen_string_literal: true

require_relative 'version_history'

module Molecule
  module Resources
    module Platform
      # Error response helpers for @molecule/api-resource-version-history handlers.
      module VersionHistoryErrors
        module_function

        def missing_resource(res)
          HttpHelpers.error_json(res, 400, 'versionHistory.error.missingResource', 'Resource type and ID are required')
        end

        def missing_id(res)
          HttpHelpers.error_json(res, 400, 'versionHistory.error.missingId', 'Version ID is required')
        end

        def invalid_version(res)
          HttpHelpers.error_json(res, 400, 'versionHistory.error.invalidVersion',
                                 'Version number must be a positive integer')
        end

        def not_found(res)
          HttpHelpers.error_json(res, 404, 'versionHistory.error.notFound', 'Version not found')
        end

        def diff_not_found(res)
          HttpHelpers.error_json(res, 404, 'versionHistory.error.diffNotFound',
                                 'One or both versions not found, or they belong to different resources')
        end

        def validation_error(res, message)
          res.status(400).json({ 'error' => message, 'errorKey' => 'versionHistory.error.validationFailed' })
        end
      end

      # Authorization and persistence helpers for version-history HTTP handlers.
      module VersionHistoryActions
        module_function

        def authorize_resource(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return fail_nil { HttpHelpers.unauthorized_json(res) } unless user_id

          ctx = build_resource_ctx(req, user_id)
          return fail_nil { VersionHistoryErrors.missing_resource(res) } unless ctx
          return ctx if VersionHistory.version_authorized?(res, ctx)

          fail_nil { VersionHistoryErrors.not_found(res) }
        end

        def build_resource_ctx(req, user_id)
          type = req.params['resourceType']
          id = req.params['resourceId']
          { resourceType: type, resourceId: id, userId: user_id } if present?(type) && present?(id)
        end

        def fail_nil
          yield
          nil
        end

        def save_version(res, ctx, data)
          version = VersionHistoryService.create_version(ctx.merge(snapshot: data['snapshot'], reason: data['reason']))
          res.status(201).json(version)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.createFailed', 'Failed to create version')
        end

        def fetch_by_number(res, ctx, num)
          result = VersionHistoryService.get_version_by_number(ctx[:resourceType], ctx[:resourceId], num)
          result ? res.json(result) : VersionHistoryErrors.not_found(res)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.readFailed', 'Failed to read version')
        end

        def fetch_by_id(res, version_id, user_id)
          version = VersionHistoryService.get_version_by_id(version_id)
          return VersionHistoryErrors.not_found(res) unless authorized_version?(res, version, user_id)

          res.json(version)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.readFailed', 'Failed to read version')
        end

        def run_restore(res, version_id, user_id, reason)
          target = VersionHistoryService.get_version_by_id(version_id)
          return VersionHistoryErrors.not_found(res) unless authorized_version?(res, target, user_id)

          restored = VersionHistoryService.restore_version(version_id, user_id, reason)
          restored ? res.status(201).json(restored) : VersionHistoryErrors.not_found(res)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.restoreFailed', 'Failed to restore version')
        end

        def run_diff(res, from_id, to_id, user_id)
          result = VersionHistoryService.diff_versions(from_id, to_id)
          return res.json(result) if result && authorized_version?(res, result['from'], user_id)

          VersionHistoryErrors.diff_not_found(res)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.diffFailed', 'Failed to diff versions')
        end

        def authorized_version?(res, version, user_id)
          return false unless version

          VersionHistory.version_authorized?(
            res, { resourceType: version['resourceType'], resourceId: version['resourceId'], userId: user_id }
          )
        end

        def present?(val) = val.is_a?(String) && !val.empty?
      end

      # HTTP handlers for @molecule/api-resource-version-history.
      module VersionHistoryHandlers
        module_function

        def create(req, res)
          ctx = VersionHistoryActions.authorize_resource(req, res)
          return unless ctx

          parsed = VersionHistoryRegistry.validate_create_version(req.body)
          return VersionHistoryErrors.validation_error(res, parsed[:error]) unless parsed[:ok]

          VersionHistoryActions.save_version(res, ctx, parsed[:data])
        end

        def list(req, res)
          ctx = VersionHistoryActions.authorize_resource(req, res)
          return unless ctx

          opts = { limit: HttpHelpers.parse_limit(req.query['limit']),
                   offset: HttpHelpers.parse_offset(req.query['offset']) }
          res.json(VersionHistoryService.get_versions_for_resource(ctx[:resourceType], ctx[:resourceId], opts))
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.listFailed', 'Failed to list versions')
        end

        def version_count(req, res)
          ctx = VersionHistoryActions.authorize_resource(req, res)
          return unless ctx

          res.json({ 'total' => VersionHistoryService.get_version_count(ctx[:resourceType], ctx[:resourceId]) })
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'versionHistory.error.countFailed', 'Failed to count versions')
        end

        def read_by_number(req, res)
          ctx = VersionHistoryActions.authorize_resource(req, res)
          return unless ctx

          num = HttpHelpers.parse_int(req.params['version'])
          return VersionHistoryErrors.invalid_version(res) unless num && num >= 1

          VersionHistoryActions.fetch_by_number(res, ctx, num)
        end

        def read(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return VersionHistoryErrors.missing_id(res) unless VersionHistoryActions.present?(req.params['versionId'])

          VersionHistoryActions.fetch_by_id(res, req.params['versionId'], user_id)
        end

        def restore(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return VersionHistoryErrors.missing_id(res) unless VersionHistoryActions.present?(req.params['versionId'])

          parsed = VersionHistoryRegistry.validate_restore_version(req.body || {})
          return VersionHistoryErrors.validation_error(res, parsed[:error]) unless parsed[:ok]

          VersionHistoryActions.run_restore(res, req.params['versionId'], user_id, parsed[:data]['reason'])
        end

        def diff(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          from_id = req.params['fromVersionId']
          to_id = req.params['toVersionId']
          unless VersionHistoryActions.present?(from_id) && VersionHistoryActions.present?(to_id)
            return VersionHistoryErrors.missing_id(res)
          end

          VersionHistoryActions.run_diff(res, from_id, to_id, user_id)
        end
      end

      # Public entry point for @molecule/api-resource-version-history.
      module VersionHistory
        TABLE = VersionHistoryRegistry::TABLE
        SCHEMA_SQL = VersionHistoryRegistry::SCHEMA_SQL
        VERSION_HISTORY_PERMISSION_ACTION = VersionHistoryRegistry::VERSION_HISTORY_PERMISSION_ACTION
        VERSION_HISTORY_PERMISSION_RESOURCE = VersionHistoryRegistry::VERSION_HISTORY_PERMISSION_RESOURCE
        VERSION_HISTORY_ADMIN_PERMISSION = VersionHistoryRegistry::VERSION_HISTORY_ADMIN_PERMISSION

        ROUTES = [
          { method: 'post', path: '/:resourceType/:resourceId/versions', handler: 'create',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/:resourceType/:resourceId/versions', handler: 'list',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/:resourceType/:resourceId/versions/count', handler: 'versionCount',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/:resourceType/:resourceId/versions/:version', handler: 'readByNumber',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/versions/:versionId', handler: 'read', middlewares: ['authenticate'] }.freeze,
          { method: 'post', path: '/versions/:versionId/restore', handler: 'restore',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/versions/:fromVersionId/diff/:toVersionId', handler: 'diff',
            middlewares: ['authenticate'] }.freeze
        ].freeze

        class << self
          def json_equal?(left, right) = VersionDiff.json_equal?(left, right)
          alias json_equal json_equal?
          def diff_snapshots(before, after) = VersionDiff.diff_snapshots(before, after)

          def version_history_admin?(res) = AdminClaims.admin?(res, VERSION_HISTORY_ADMIN_PERMISSION)
          alias is_version_history_admin version_history_admin?

          def version_authorized?(res, context)
            return true if res.locals[:versionHistoryAdmin] == true

            ctx = context.transform_keys(&:to_sym)
            resolver = VersionHistoryRegistry.get_ownership_resolver(ctx[:resourceType])
            resolver ? resolver.call(ctx) == true : false
          end
          alias is_version_authorized version_authorized?

          def version_history_admin
            lambda do |_req, res, &next_fn|
              res.locals[:versionHistoryAdmin] = true if version_history_admin?(res)
              next_fn&.call
            end
          end

          %i[register_ownership_resolver get_ownership_resolver unregister_ownership_resolver
             clear_ownership_resolvers validate_create_version validate_restore_version].each do |op|
            define_method(op) do |*args, **kwargs, &block|
              VersionHistoryRegistry.public_send(op, *args, **kwargs, &block)
            end
          end

          %i[create_version get_latest_version get_versions_for_resource get_version_by_id
             get_version_by_number diff_versions restore_version delete_versions_for_resource
             get_version_count].each do |op|
            define_method(op) { |*args, **kwargs| VersionHistoryService.public_send(op, *args, **kwargs) }
          end

          %i[create list version_count read_by_number read restore diff].each do |op|
            define_method(op) { |req, res| VersionHistoryHandlers.public_send(op, req, res) }
          end

          def request_handler_map
            { 'create' => method(:create), 'list' => method(:list), 'versionCount' => method(:version_count),
              'readByNumber' => method(:read_by_number), 'read' => method(:read),
              'restore' => method(:restore), 'diff' => method(:diff) }
          end
        end
      end
    end
  end
end
