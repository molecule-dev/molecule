# frozen_string_literal: true

require_relative '../router'
require_relative 'service'
require_relative 'validation'

module Molecule
  module Resources
    module Domain
      module JournalEntry
        EXPORT_FORMATS = %w[json csv txt].freeze

        # Express-style HTTP routes for the journal-entry resource.
        module Mount
          module_function

          def mount_journal_entry_routes(router, prefix: '')
            mount_entry_routes(router, "#{prefix}/entries")
            router.get("#{prefix}/streak", method(:handle_streak))
            router.get("#{prefix}/export/:format", method(:handle_export))
          end

          def mount_entry_routes(router, path)
            id_path = "#{path}/:id"
            id_mw = Validator.validate_params(&Validation.method(:parse_id_param))
            router.get(path, method(:handle_list))
            router.get(id_path, id_mw, method(:handle_read))
            router.post(path, Validator.validate_body(&Validation.method(:parse_create)), method(:handle_create))
            router.put(id_path, id_mw, Validator.validate_body(&Validation.method(:parse_update)),
                       method(:handle_update))
            router.delete(id_path, id_mw, method(:handle_delete))
          end

          def handle_list(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            num = Support.js_number(req.query['limit'])
            limit = num.finite? ? num.floor.clamp(1, 200) : 100
            res.json(Service.list_entries_for_owner(uid, limit))
          rescue StandardError
            internal_error(res)
          end

          def handle_read(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            entry = Service.get_entry_for_owner(uid, req.param('id').to_s)
            entry ? res.json(entry) : not_found(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_create(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            created = Service.create_entry_for_owner(uid, req.body)
            created ? res.status(201).json(created) : internal_error(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_update(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            updated = Service.update_entry_for_owner(uid, req.param('id').to_s, req.body)
            updated ? res.json(updated) : not_found(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_delete(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            Service.delete_entry_for_owner(uid, req.param('id').to_s) ? res.status(204).finish : not_found(res)
          rescue StandardError
            internal_error(res)
          end

          def handle_streak(_req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            res.json({ 'streak' => Service.compute_streak(uid) })
          rescue StandardError
            internal_error(res)
          end

          def handle_export(req, res)
            uid = Support.session_user_id(res)
            return unauthorized(res) unless uid

            fmt = req.param('format').to_s.downcase
            return invalid_format(res) unless EXPORT_FORMATS.include?(fmt)

            send_export(res, uid, fmt)
          rescue StandardError
            internal_error(res)
          end

          def send_export(res, uid, fmt)
            formatted = Export.format_export(Service.export_entries(uid), fmt)
            stamp = Time.now.utc.iso8601[0, 10]
            res.set_header('Content-Type', formatted['contentType'])
            res.set_header('Content-Disposition', %(attachment; filename="journal-#{stamp}.#{fmt}"))
            res.finish(formatted['body'])
          end

          def unauthorized(res)
            res.status(401).json({ 'error' => I18n.t('auth.unauthorized', default: 'Unauthorized') })
          end

          def not_found(res)
            res.status(404).json({ 'error' => I18n.t('journal.notFound', default: 'Journal entry not found') })
          end

          def internal_error(res)
            res.status(500).json({ 'error' => I18n.t('errors.internalServer', default: 'Internal server error') })
          end

          def invalid_format(res)
            res.status(400).json({ 'error' => I18n.t('journal.invalidExportFormat',
                                                     default: 'Unsupported export format.') })
          end
        end
      end
    end
  end
end
