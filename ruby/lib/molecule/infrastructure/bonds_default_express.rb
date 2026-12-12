# frozen_string_literal: true

require_relative '../analytics'
require_relative '../database'
require_relative '../i18n'
require_relative '../logger'
require_relative 'bonds_default_express_billing'
require_relative 'bonds_default_express_setup'
require_relative 'resource_schema'

module Molecule
  module Infrastructure
    module BondsDefault
      # Ruby implementation of @molecule/api-bonds-default-express.
      module Express
        class << self
          def id_param_schema = Resource::Schema.id_param_schema
          def uuid_param_schema = Resource::Schema.uuid_param_schema
          def setup = ExpressSetup
          def billing = ExpressBilling

          def create_billing_router(get_pricing_tiers:, plan_keys:)
            ExpressBilling.create_billing_router(get_pricing_tiers:, plan_keys:)
          end

          def get_user_id(res)
            session = (res.locals || {})[:session] || (res.locals || {})['session']
            session.is_a?(Hash) ? (session[:userId] || session['userId']) : nil
          end

          def require_user(res)
            id = get_user_id(res)
            return id if id

            res.status(401).json({ error: I18n.t('auth.unauthorized', {}, default: 'Unauthorized') })
            nil
          end

          def get_param_id(req, name = 'id')
            params = req.params || {}
            value = params.key?(name) ? params[name] : params[name.to_sym]
            value.is_a?(Array) ? value.first : value
          end

          def require_ownership(table, id, user_id)
            check_ownership(table, id, user_id, :owner_id)
          end

          def require_user_ownership(table, id, user_id)
            check_ownership(table, id, user_id, :user_id)
          end

          def require_auth
            lambda do |_req, res, next_fn|
              unless get_user_id(res)
                res.status(401).json({ error: I18n.t('auth.unauthorized', default: 'Unauthorized') })
                next
              end
              next_fn.call
            end
          end

          def validation_error(res, issues)
            res.status(400).json({ error: I18n.t('validation.failed', {}, default: 'Validation failed'), issues: })
          end

          def internal_error(res, error = nil)
            cause = error.nil? ? RuntimeError.new('internalError() called without an underlying cause') : error
            Logger.error(cause)
            res.status(500).json({ error: I18n.t('errors.internalServer', {}, default: 'Internal server error') })
          end

          def track_auth_event(event_name)
            lambda do |req, res, next_fn|
              res.on('finish') { record_auth_event(event_name, req, res) }
              next_fn.call
            end
          end

          private

          def check_ownership(table, id, user_id, column)
            row = Database.find_by_id(table, id)
            return { ok: false, status: 404 } unless row

            owner = row.is_a?(Hash) ? (row[column] || row[column.to_s]) : nil
            return { ok: false, status: 404 } if owner.to_s != user_id.to_s

            { ok: true, row: }
          end

          def record_auth_event(event_name, req, res)
            id = get_param_id(req, 'id')
            code = res.status_code
            if (200..399).cover?(code)
              Analytics.track(name: event_name, properties: { method: req.method, userId: id })
              Logger.info("[auth] #{event_name} method=#{req.method} userId=#{id || '-'} status=#{code}")
            elsif (400..499).cover?(code)
              Logger.warn("[auth] #{event_name} failed method=#{req.method} userId=#{id || '-'} status=#{code}")
            end
          end
        end
      end
    end
  end
end
