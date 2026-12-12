# frozen_string_literal: true

require_relative 'share'

module Molecule
  module Resources
    module Platform
      # HTTP handlers for direct ACL grants in @molecule/api-resource-share.
      module ShareGrantHandlers
        MAX_OFFSET = (2**31) - 1

        module_function

        def create(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          parsed = ShareValidation.validate_grant_share(req.body)
          return validation_error(res, parsed[:error]) unless parsed[:ok]

          grant_if_allowed(res, parsed[:data], user_id)
        end

        def list(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          type, id = list_resource_params(req)
          return missing_resource(res) unless present?(type) && present?(id)
          return forbidden(res) unless Share.can_administer_resource?(type, id, user_id)

          render_list(res, type, id, req.query)
        end

        def read(req, res)
          type = req.params['resourceType']
          id = req.params['resourceId']
          return missing_resource(res) unless present?(type) && present?(id)

          session = HttpHelpers.session_map(res) || {}
          role = ShareGrantService.get_effective_role(type, id, session['userId'], Array(session['teamIds']))
          no_store(res).json({ 'role' => role })
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.readFailed', 'Failed to read effective role')
        end

        def update(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return missing_id(res) unless present?(req.params['id'])

          parsed = ShareValidation.validate_update_share(req.body)
          return validation_error(res, parsed[:error]) unless parsed[:ok]

          apply_update(res, req.params['id'], parsed[:data], user_id)
        end

        def del(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return missing_id(res) unless present?(req.params['id'])

          apply_revoke(res, req.params['id'], user_id)
        end

        def grant_if_allowed(res, data, user_id)
          return forbidden(res) unless Share.can_administer_resource?(data['resourceType'], data['resourceId'], user_id)

          share = ShareGrantService.grant_share(data.merge('grantedBy' => user_id))
          no_store(res).status(201).json(share)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.grantFailed', 'Failed to grant share')
        end

        def render_list(res, type, id, query)
          opts = { principalType: valid_principal(query['principalType']),
                   limit: HttpHelpers.parse_limit(query['limit'], default_val: 50),
                   offset: HttpHelpers.parse_offset(query['offset'], max: MAX_OFFSET) }
          no_store(res).json(ShareGrantService.list_shares(type, id, opts))
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.listFailed', 'Failed to list shares')
        end

        def apply_update(res, id, data, user_id)
          existing = ShareGrantService.get_share_by_id(id)
          return not_found(res) unless existing
          return forbidden(res) unless allowed_for?(existing, user_id)

          updated = ShareGrantService.update_share(id, data)
          return not_found(res) unless updated

          no_store(res).json(updated)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.updateFailed', 'Failed to update share')
        end

        def apply_revoke(res, id, user_id)
          existing = ShareGrantService.get_share_by_id(id)
          return not_found(res) unless existing
          return forbidden(res) unless allowed_for?(existing, user_id)

          ShareGrantService.revoke_share_by_id(id)
          res.status(204).end_response
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.revokeFailed', 'Failed to revoke share')
        end

        def allowed_for?(record, user_id)
          Share.can_administer_resource?(record['resourceType'], record['resourceId'], user_id)
        end

        def list_resource_params(req)
          [req.params['resourceType'] || req.query['resourceType'],
           req.params['resourceId'] || req.query['resourceId']]
        end

        def valid_principal(raw) = ShareValidation::PRINCIPAL_TYPES.include?(raw) ? raw : nil
        def present?(val) = val.is_a?(String) && !val.empty?

        def no_store(res)
          res.set_header('Cache-Control', 'no-store')
          res
        end

        def missing_resource(res)
          HttpHelpers.error_json(res, 400, 'share.error.missingResource', 'Resource type and ID are required')
        end

        def missing_id(res) = HttpHelpers.error_json(res, 400, 'share.error.missingId', 'Share ID is required')
        def not_found(res) = HttpHelpers.error_json(res, 404, 'share.error.notFound', 'Share not found')

        def forbidden(res)
          HttpHelpers.error_json(res, 403, 'share.error.forbidden',
                                 'You are not allowed to manage shares on this resource')
        end

        def validation_error(res, message)
          res.status(400).json({ 'error' => message, 'errorKey' => 'share.error.validationFailed' })
        end
      end

      # HTTP handlers for public share links in @molecule/api-resource-share.
      module ShareLinkHandlers
        module_function

        def create_link(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          parsed = ShareValidation.validate_create_share_link(req.body)
          return ShareGrantHandlers.validation_error(res, parsed[:error]) unless parsed[:ok]

          mint_link(res, parsed[:data], user_id)
        end

        def list_links(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id

          type = req.params['resourceType']
          id = req.params['resourceId']
          return ShareGrantHandlers.missing_resource(res) unless present_pair?(type, id)
          return ShareGrantHandlers.forbidden(res) unless Share.can_administer_resource?(type, id, user_id)

          ShareGrantHandlers.no_store(res).json({ 'data' => ShareLinkService.list_share_links(type, id) })
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.linkListFailed', 'Failed to list share links')
        end

        def present_pair?(type, id) = ShareGrantHandlers.present?(type) && ShareGrantHandlers.present?(id)

        def resolve_link(req, res)
          ShareGrantHandlers.no_store(res)
          slug = req.params['slug']
          return missing_slug(res) unless ShareGrantHandlers.present?(slug)

          link = ShareLinkService.resolve_share_link(slug)
          return link_not_found(res) unless link

          res.json(link)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.linkResolveFailed', 'Failed to resolve share link')
        end

        def revoke_link(req, res)
          user_id = HttpHelpers.session_user_id(res)
          return HttpHelpers.unauthorized_json(res) unless user_id
          return ShareGrantHandlers.missing_id(res) unless ShareGrantHandlers.present?(req.params['id'])

          apply_link_revoke(res, req.params['id'], user_id)
        end

        def mint_link(res, data, user_id)
          unless Share.can_administer_resource?(data['resourceType'], data['resourceId'], user_id)
            return ShareGrantHandlers.forbidden(res)
          end

          link = ShareLinkService.create_share_link(data.merge('createdBy' => user_id))
          ShareGrantHandlers.no_store(res).status(201).json(link)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.linkCreateFailed', 'Failed to create share link')
        end

        def apply_link_revoke(res, id, user_id)
          existing = ShareLinkService.get_share_link_by_id(id)
          return link_not_found(res) unless existing
          unless Share.can_administer_resource?(existing['resourceType'], existing['resourceId'], user_id)
            return ShareGrantHandlers.forbidden(res)
          end

          link = ShareLinkService.revoke_share_link(id)
          return link_not_found(res) unless link

          ShareGrantHandlers.no_store(res).json(link)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'share.error.linkRevokeFailed', 'Failed to revoke share link')
        end

        def missing_slug(res) = HttpHelpers.error_json(res, 400, 'share.error.missingSlug', 'Slug is required')
        def link_not_found(res) = HttpHelpers.error_json(res, 404, 'share.error.linkNotFound', 'Share link not found')
      end

      # Public entry point for @molecule/api-resource-share.
      module Share
        SCHEMA_SQL = ShareValidation::SCHEMA_SQL
        SHARE_ROLES = ShareValidation::SHARE_ROLES
        ROUTES = [
          { method: 'get', path: '/resource-shares/:resourceType/:resourceId', handler: 'list',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/resource-shares/:resourceType/:resourceId/role', handler: 'read',
            middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/resource-share-links/resolve/:slug', handler: 'resolveLink',
            middlewares: ['rateLimitResolveLink'] }.freeze,
          { method: 'get', path: '/resource-share-links/:resourceType/:resourceId', handler: 'listLinks',
            middlewares: ['authenticate'] }.freeze
        ].freeze
        MUTATING_ROUTES = [
          { method: 'post', path: '/resource-shares', handler: 'create', middlewares: ['authenticate'] }.freeze,
          { method: 'patch', path: '/resource-shares/:id', handler: 'update', middlewares: ['authenticate'] }.freeze,
          { method: 'delete', path: '/resource-shares/:id', handler: 'del', middlewares: ['authenticate'] }.freeze,
          { method: 'post', path: '/resource-share-links', handler: 'createLink',
            middlewares: ['authenticate'] }.freeze,
          { method: 'delete', path: '/resource-share-links/:id', handler: 'revokeLink',
            middlewares: ['authenticate'] }.freeze
        ].freeze

        @admin_authorizer = nil

        class << self
          def set_share_admin_authorizer(authorizer = nil, &block)
            @admin_authorizer = authorizer || block
          end

          def share_admin_authorizer = @admin_authorizer
          alias get_share_admin_authorizer share_admin_authorizer

          def can_administer_resource?(resource_type, resource_id, user_id)
            @admin_authorizer ? @admin_authorizer.call(resource_type, resource_id, user_id) == true : false
          end
          alias can_administer_resource can_administer_resource?

          def resolve_role(resource_type, resource_id, user_id, team_ids = [])
            ShareGrantService.get_effective_role(resource_type, resource_id, user_id, team_ids)
          end

          def can_access?(resource_type, resource_id, required, user_id, team_ids = [])
            role = ShareGrantService.get_effective_role(resource_type, resource_id, user_id, team_ids)
            role ? ShareGrantService.role_satisfies?(role, required) : false
          end
          alias can_access can_access?

          def require_role(resource_type, resource_id, required, user_id, team_ids = [])
            raise ShareForbiddenError unless can_access?(resource_type, resource_id, required, user_id, team_ids)
          end

          def role_satisfies?(role, required) = ShareGrantService.role_satisfies?(role, required)
          alias role_satisfies role_satisfies?

          def expired?(timestamp, now_ms = Time.now.to_f * 1000.0) = ShareGrantService.expired?(timestamp, now_ms)
          alias is_expired expired?

          %i[validate_grant_share validate_update_share validate_create_share_link].each do |op|
            define_method(op) { |input| ShareValidation.public_send(op, input) }
          end

          %i[compare_roles grant_share get_share_by_id update_share revoke_share revoke_share_by_id
             list_shares list_shares_for_user get_principal_role get_effective_role].each do |op|
            define_method(op) { |*args, **kwargs| ShareGrantService.public_send(op, *args, **kwargs) }
          end

          %i[generate_slug create_share_link get_share_link_by_id revoke_share_link list_share_links
             resolve_share_link].each do |op|
            define_method(op) { |*args, **kwargs| ShareLinkService.public_send(op, *args, **kwargs) }
          end

          %i[create list read update del].each do |op|
            define_method(op) { |req, res| ShareGrantHandlers.public_send(op, req, res) }
          end

          %i[create_link list_links resolve_link revoke_link].each do |op|
            define_method(op) { |req, res| ShareLinkHandlers.public_send(op, req, res) }
          end

          def request_handler_map
            { 'create' => method(:create), 'list' => method(:list), 'read' => method(:read),
              'update' => method(:update), 'del' => method(:del), 'createLink' => method(:create_link),
              'listLinks' => method(:list_links), 'resolveLink' => method(:resolve_link),
              'revokeLink' => method(:revoke_link) }
          end
        end
      end
    end
  end
end
