# frozen_string_literal: true

require_relative '../router'

module Molecule
  module Resources
    module Domain
      module Grade
        GRADE_PERMISSION_ACTION = 'manage'
        GRADE_PERMISSION_RESOURCE = 'grade'
        GRADE_ADMIN_PERMISSION = "#{GRADE_PERMISSION_RESOURCE}:#{GRADE_PERMISSION_ACTION}".freeze

        # Fail-closed grade role and self-or-admin authorizers matching grade/src/authorizers/index.ts.
        module Authorizers
          module_function

          def grade_admin?(res)
            AdminAuth.admin?(res, action: GRADE_PERMISSION_ACTION, resource: GRADE_PERMISSION_RESOURCE)
          end

          alias is_grade_admin grade_admin?

          def require_admin
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                return nxt.call(I18n.t('resource.error.unauthorized',
                                       default: 'Unauthorized.'))
              end
              return nxt.call if grade_admin?(res)

              nxt.call(I18n.t('grade.error.forbidden', default: 'Access denied'))
            end
          end

          def authenticate
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                return nxt.call(I18n.t('resource.error.unauthorized',
                                       default: 'Unauthorized.'))
              end

              nxt.call
            end
          end

          def require_self_or_admin
            lambda do |req, res, nxt|
              uid = Support.session_user_id(res)
              return nxt.call(I18n.t('resource.error.unauthorized', default: 'Unauthorized.')) unless uid
              return nxt.call if uid == req.param('userId') || grade_admin?(res)

              nxt.call(I18n.t('grade.error.forbidden', default: 'Access denied'))
            end
          end

          def assert_admin?(res)
            unless Support.session_user_id(res)
              Support.send_unauthorized(res)
              return false
            end
            return true if grade_admin?(res)

            Support.send_error(res, 403, 'grade.error.forbidden', 'Access denied')
            false
          end
        end
      end
    end
  end
end
