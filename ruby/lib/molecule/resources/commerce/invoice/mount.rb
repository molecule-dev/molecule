# frozen_string_literal: true

require_relative '../router'
require_relative 'service'
require_relative 'validation'

module Molecule
  module Resources
    module Commerce
      module Invoice
        # Canonical Express-style routes for the invoice resource.
        module Mount
          module_function

          def mount_invoice_routes(router, prefix: '')
            mount_reads(router, prefix)
            mount_writes(router, prefix)
          end

          def mount_reads(router, prefix)
            router.get(prefix.empty? ? '/' : prefix, method(:handle_list))
            router.get("#{prefix}/:id", method(:handle_read))
          end

          def mount_writes(router, prefix)
            base = prefix.empty? ? '/' : prefix
            router.post(base, Validator.validate_body { |b| Validation.parse_create(b) }, method(:handle_create))
            router.put("#{prefix}/:id", Validator.validate_body do |b|
              Validation.parse_update(b)
            end, method(:handle_update))
            router.delete("#{prefix}/:id", method(:handle_delete))
            router.post("#{prefix}/:id/payment",
                        Validator.validate_body { |b| Validation.parse_record_payment(b) },
                        method(:handle_payment))
          end

          def handle_list(req, res)
            uid = Support.require_user(res)
            return unless uid

            res.json(Service.list_invoices_for_user(uid, list_opts(req.query)))
          end

          def handle_read(req, res)
            uid = Support.require_user(res)
            return unless uid

            inv = Service.get_invoice_for_user(req.param('id'), uid)
            return not_found(res) unless inv

            res.json(inv)
          end

          def handle_create(req, res)
            uid = Support.require_user(res)
            return unless uid

            res.status(201).json(Service.create_invoice_for_user(uid, req.body))
          rescue CodedError => e
            res.status(e.status_code || 400).json({ 'error' => e.message, 'errorKey' => e.error_key })
          end

          def handle_update(req, res)
            uid = Support.require_user(res)
            return unless uid

            inv = Service.update_invoice_for_user(req.param('id'), uid, req.body)
            return not_found(res) unless inv

            res.json(inv)
          rescue CodedError => e
            res.status(e.status_code || 400).json({ 'error' => e.message, 'errorKey' => e.error_key })
          end

          def handle_delete(req, res)
            uid = Support.require_user(res)
            return unless uid

            return not_found(res) unless Service.delete_invoice_for_user(req.param('id'), uid)

            res.status(204).finish
          end

          def handle_payment(req, res)
            uid = Support.require_user(res)
            return unless uid

            inv = Service.record_payment(req.param('id'), uid, req.body['amount'])
            return not_found(res) unless inv

            res.json(inv)
          rescue CodedError => e
            res.status(e.status_code || 400).json({ 'error' => e.message, 'errorKey' => e.error_key })
          end

          def list_opts(query)
            {
              'client_id' => query['client_id'].is_a?(String) ? query['client_id'] : nil,
              'status' => query['status'].is_a?(String) ? query['status'] : nil,
              'page' => query['page'].is_a?(String) ? Support.js_number(query['page']) : nil,
              'limit' => query['limit'].is_a?(String) ? Support.js_number(query['limit']) : nil
            }.compact
          end

          def not_found(res)
            res.status(404).json({ 'error' => I18n.t('invoice.notFound', default: 'Invoice not found') })
          end
        end
      end
    end
  end
end
