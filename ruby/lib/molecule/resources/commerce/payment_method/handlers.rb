# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Resources
    module Commerce
      module PaymentMethod
        # HTTP handlers for saved payment-method endpoints under /me/payment-methods.
        module Handlers
          module_function

          def create_setup_intent(_req, res)
            uid = require_pm_user(res)
            return unless uid

            intent = Service.create_setup_intent(uid)
            res.set_header('Cache-Control', 'no-store').status(201).json(intent)
          rescue StandardError => e
            respond_failure(res, e, 'setupIntentFailed', 'Failed to create setup intent')
          end

          def list_payment_methods(_req, res)
            uid = require_pm_user(res)
            return unless uid

            res.json(Service.list_payment_methods(uid))
          rescue StandardError => e
            respond_failure(res, e, 'listFailed', 'Failed to list payment methods')
          end

          def set_default_payment_method(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            updated = Service.set_default_payment_method(uid, id)
            updated ? res.json(updated) : not_found(res)
          rescue StandardError => e
            respond_failure(res, e, 'setDefaultFailed', 'Failed to set default payment method')
          end

          def delete_payment_method(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            ok = Service.delete_payment_method(id, uid)
            ok ? res.status(204).finish : not_found(res)
          rescue StandardError => e
            respond_failure(res, e, 'deleteFailed', 'Failed to delete payment method')
          end

          def not_found(res) = Support.send_error(res, 404, 'paymentMethod.error.notFound', 'Payment method not found')

          def respond_failure(res, error, code, fallback)
            key = "paymentMethod.error.#{code}"
            Support.respond_error(res, error, status: 500, message: I18n.t(key, default: fallback), error_key: key)
          end

          def require_pm_user(res)
            uid = Support.session_user_id(res)
            return uid if uid

            Support.send_error(res, 401, 'paymentMethod.error.unauthorized', 'Unauthorized')
            nil
          end

          def require_uid_and_id(req, res)
            uid = require_pm_user(res)
            return [nil, nil] unless uid

            id = req.param('id')
            return [uid, id] unless id.to_s.empty?

            Support.send_error(res, 400, 'paymentMethod.error.idRequired', 'Payment method id is required')
            [nil, nil]
          end
        end
      end
    end
  end
end
