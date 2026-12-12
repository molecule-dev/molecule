# frozen_string_literal: true

require_relative '../router'
require_relative 'validation'

module Molecule
  module Resources
    module Domain
      module Medication
        THIRTY_DAYS = 30 * 86_400

        # Owner-scoped medication schedule, dose log, and adherence service.
        module Service
          module_function

          def list_medications_for_owner(owner_id, opts = {})
            o = Support.normalize_hash(opts)
            where = [{ field: 'owner_id', operator: '=', value: owner_id }]
            where << { field: 'is_active', operator: '=', value: true } unless o['include_inactive']
            Database.find_many(MEDS_TABLE, where:, orderBy: [{ field: 'name', direction: 'asc' }])
          end

          def get_medication_for_owner(medication_id, owner_id)
            row = Database.find_by_id(MEDS_TABLE, medication_id)
            row && row['owner_id'] == owner_id ? row : nil
          end

          def create_medication_for_owner(owner_id, raw_data)
            d = Support.normalize_hash(raw_data)
            Database.create(MEDS_TABLE, {
                              owner_id:, name: d['name'], generic_name: d['generic_name'], dosage: d['dosage'],
                              unit: d['unit'], frequency: d['frequency'] || 'daily',
                              times_of_day: d['times_of_day'] || [], start_date: d['start_date'],
                              end_date: d['end_date'], notes: d['notes'], is_active: true
                            })[:data]
          end

          def update_medication_for_owner(medication_id, owner_id, patch)
            existing = Database.find_by_id(MEDS_TABLE, medication_id)
            return nil unless existing && existing['owner_id'] == owner_id

            Database.update_by_id(MEDS_TABLE, medication_id, Support.normalize_hash(patch))
            Database.find_by_id(MEDS_TABLE, medication_id)
          end

          def delete_medication_for_owner?(medication_id, owner_id)
            row = Database.find_by_id(MEDS_TABLE, medication_id)
            return false unless row && row['owner_id'] == owner_id

            Database.delete_by_id(MEDS_TABLE, medication_id)[:affected].to_i.positive?
          end

          class << self
            alias delete_medication_for_owner delete_medication_for_owner?
          end

          def log_dose(medication_id, owner_id, raw_data = {})
            return nil unless get_medication_for_owner(medication_id, owner_id)

            d = Support.normalize_hash(raw_data)
            Database.create(LOGS_TABLE, {
                              medication_id:, owner_id:, taken_at: d['taken_at'] || Support.iso_now,
                              status: d['status'] || 'taken', notes: d['notes']
                            })[:data]
          end

          def list_logs(medication_id, owner_id, opts = {})
            return nil unless get_medication_for_owner(medication_id, owner_id)

            o = Support.normalize_hash(opts)
            where = logs_where(medication_id, owner_id, o)
            Database.find_many(LOGS_TABLE, where:, orderBy: [{ field: 'taken_at', direction: 'desc' }],
                                           limit: o['limit'] || 200)
          end

          def logs_where(medication_id, owner_id, opts)
            where = [{ field: 'medication_id', operator: '=', value: medication_id },
                     { field: 'owner_id', operator: '=', value: owner_id }]
            where << { field: 'taken_at', operator: '>=', value: opts['from'] } if opts['from']
            where << { field: 'taken_at', operator: '<=', value: opts['to'] } if opts['to']
            where
          end

          def adherence_rate(owner_id, from, to)
            where = [{ field: 'owner_id', operator: '=', value: owner_id },
                     { field: 'taken_at', operator: '>=', value: from },
                     { field: 'taken_at', operator: '<=', value: to }]
            total = Database.count(LOGS_TABLE, where)
            taken = Database.count(LOGS_TABLE, where + [{ field: 'status', operator: '=', value: 'taken' }])
            { 'taken' => taken, 'total' => total, 'rate' => total.positive? ? Support.js_num(taken.to_f / total) : 0 }
          end
        end

        # Express-style HTTP routes for the medication resource.
        module Mount
          module_function

          def mount_medication_routes(router, prefix: '')
            base = prefix.empty? ? '/' : prefix
            router.get(base, method(:handle_list))
            router.post(base, Validator.validate_body { |b| Validation.parse_create(b) }, method(:handle_create))
            router.get("#{prefix}/adherence", method(:handle_adherence))
            mount_item_routes(router, prefix)
          end

          def mount_item_routes(router, prefix)
            router.get("#{prefix}/:id", method(:handle_read))
            router.put("#{prefix}/:id", Validator.validate_body do |b|
              Validation.parse_update(b)
            end, method(:handle_update))
            router.delete("#{prefix}/:id", method(:handle_delete))
            router.get("#{prefix}/:id/logs", method(:handle_list_logs))
            router.post("#{prefix}/:id/logs", Validator.validate_body do |b|
              Validation.parse_log_create(b)
            end, method(:handle_log_dose))
          end

          def handle_list(_req, res)
            uid = Support.require_user(res)
            res.json(Service.list_medications_for_owner(uid, { 'include_inactive' => true })) if uid
          end

          def handle_create(req, res)
            uid = Support.require_user(res)
            res.status(201).json(Service.create_medication_for_owner(uid, req.body)) if uid
          end

          def handle_adherence(req, res)
            uid = Support.require_user(res)
            return unless uid
            return bad_request(res) unless valid_range_query?(req.query)

            from = req.query['from'] || (Time.now.utc - THIRTY_DAYS).iso8601(3)
            to = req.query['to'] || Support.iso_now
            res.json(Service.adherence_rate(uid, from, to))
          end

          def handle_read(req, res)
            uid = Support.require_user(res)
            return unless uid

            med = Service.get_medication_for_owner(req.param('id'), uid)
            med ? res.json(med) : not_found(res)
          end

          def handle_update(req, res)
            uid = Support.require_user(res)
            return unless uid

            med = Service.update_medication_for_owner(req.param('id'), uid, req.body)
            med ? res.json(med) : not_found(res)
          end

          def handle_delete(req, res)
            uid = Support.require_user(res)
            return unless uid

            Service.delete_medication_for_owner(req.param('id'), uid) ? res.status(204).finish : not_found(res)
          end

          def handle_list_logs(req, res)
            uid = Support.require_user(res)
            return unless uid
            return bad_request(res) unless valid_range_query?(req.query)

            opts = req.query.slice('from', 'to')
            logs = Service.list_logs(req.param('id'), uid, opts)
            logs.nil? ? not_found(res) : res.json(logs)
          end

          def handle_log_dose(req, res)
            uid = Support.require_user(res)
            return unless uid

            log = Service.log_dose(req.param('id'), uid, req.body)
            log ? res.status(201).json(log) : not_found(res)
          end

          def valid_range_query?(query)
            valid_opt_date?(query, 'from') && valid_opt_date?(query, 'to')
          end

          def valid_opt_date?(query, key)
            return true unless query.key?(key)

            query[key].is_a?(String) && Validation.valid_date_input?(query[key])
          end

          def bad_request(res) = Support.send_error(res, 400, 'resource.error.badRequest', 'Bad request.')

          def not_found(res)
            res.status(404).json({ 'error' => I18n.t('medication.notFound', default: 'Medication not found') })
          end
        end
      end
    end
  end
end
