# frozen_string_literal: true

require 'date'
require 'json'
require 'time'
require_relative '../../bond'
require_relative '../../database'
require_relative '../../i18n'
require_relative '../../locales'
require_relative '../../logger'
require_relative '../../providers/sql/dialect'

module Molecule
  module Resources
    module MessagingBooking
      # Error carrying a stable Molecule errorKey and optional HTTP status code.
      class CodedError < StandardError
        attr_reader :code, :status_code

        def initialize(code, message = code, status_code: nil)
          @code = code
          @status_code = status_code
          super(message)
        end
      end

      # Minimal request representation compatible with Express-style handlers.
      class Request
        attr_accessor :method, :path, :params, :query, :body, :headers, :user_id

        def initialize(attrs = {})
          @method = attrs.fetch(:method, 'GET').to_s.upcase
          @path = attrs.fetch(:path, '/').to_s
          @params = attrs.fetch(:params, {}).transform_keys(&:to_s)
          @query = attrs.fetch(:query, {}).transform_keys(&:to_s)
          @body = attrs[:body]
          @headers = attrs.fetch(:headers, {}).transform_keys(&:to_s)
          @user_id = attrs[:user_id]
        end

        def param(name = 'id')
          val = @params[name.to_s]
          val.is_a?(Array) ? val.first : val
        end
      end

      # Minimal response collector matching MoleculeResponse semantics.
      class Response
        attr_reader :status_code, :headers, :body, :locals

        def initialize(locals: {})
          @status_code = 200
          @headers = {}
          @body = nil
          @sent = false
          @locals = locals.transform_keys(&:to_sym)
        end

        def status(code)
          @status_code = code
          self
        end

        def json(payload)
          @body = payload
          @sent = true
          self
        end

        def finish
          @sent = true
          self
        end

        def set_header(name, value)
          @headers[name.to_s] = value
          self
        end

        def sent? = @sent
        def to_h = { status: @status_code, headers: @headers.dup, body: @body }
      end

      # JS-compatible date parsing and validation helpers.
      module DateSupport
        DATE_ONLY_RE = /\A(\d{4})-(\d{2})-(\d{2})\z/
        MAX_JS_EPOCH_MS = 8.64e15
        GUID_RE = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i

        module_function

        def guid?(value) = value.is_a?(String) && GUID_RE.match?(value)

        def valid_calendar_date?(value)
          return false unless value.is_a?(String)

          match = DATE_ONLY_RE.match(value)
          return false unless match

          Date.valid_date?(match[1].to_i, match[2].to_i, match[3].to_i)
        end

        def parse_js_time(value)
          return nil unless value.is_a?(String) && !value.strip.empty?

          trimmed = value.strip
          return parse_date_only(trimmed) if DATE_ONLY_RE.match?(trimmed)

          parsed = Time.iso8601(trimmed).utc
          within_js_range?(parsed) ? parsed : nil
        rescue ArgumentError
          parse_fallback_time(trimmed)
        end

        def parse_date_only(trimmed)
          match = DATE_ONLY_RE.match(trimmed)
          return nil unless Date.valid_date?(match[1].to_i, match[2].to_i, match[3].to_i)

          Time.utc(match[1].to_i, match[2].to_i, match[3].to_i)
        end

        def parse_fallback_time(trimmed)
          return nil unless trimmed.match?(/\d{4}/)

          parsed = Time.parse(trimmed).utc
          within_js_range?(parsed) ? parsed : nil
        rescue ArgumentError
          nil
        end

        def within_js_range?(time)
          (time.to_f * 1000.0).abs <= MAX_JS_EPOCH_MS
        end

        def valid_date_string?(value) = !parse_js_time(value).nil?
        def iso_ms(time) = time.utc.iso8601(3)
        def iso_now = Time.now.utc.iso8601(3)
      end

      # Shared handler utilities: auth extraction, error envelopes, SQL DDL, realtime.
      module Support
        module_function

        def session_from(res)
          session = res.locals[:session]
          session.is_a?(Hash) ? session.transform_keys(&:to_s) : nil
        end

        def session_user_id(res)
          uid = session_from(res)&.[]('userId')
          uid.is_a?(String) && !uid.empty? ? uid : nil
        end

        def require_user(res)
          uid = session_user_id(res)
          return uid if uid

          msg = I18n.t('resource.error.unauthorized', default: 'Unauthorized.')
          res.status(401).json({ 'error' => msg })
          nil
        end

        def send_error(res, code, key, fallback, vars = nil)
          msg = I18n.t(key, vars, default: fallback)
          res.status(code).json({ 'error' => msg, 'errorKey' => key })
        end

        def send_unauthorized(res, key = 'resource.error.unauthorized', fallback = 'Unauthorized.')
          send_error(res, 401, key, fallback)
        end

        def authenticate(_req, res, next_fn)
          session_user_id(res) ? next_fn.call : send_unauthorized(res)
        end

        def not_found(res) = send_error(res, 404, 'resource.error.notFound', 'Not found.')

        def operation_failed(res, key, message, error)
          Logger.error(message, { error: })
          send_error(res, 500, key, message)
        end

        def js_parse_int(value, fallback)
          match = value.to_s.strip.match(/\A[+-]?\d+/)
          num = match ? match[0].to_i : 0
          num.zero? ? fallback : num
        end

        def clamp_limit(value, default: 20, max: 500) = js_parse_int(value, default).clamp(1, max)
        def parse_offset(value) = js_parse_int(value, 0)
        def normalize_hash(input) = input.is_a?(Hash) ? input.transform_keys(&:to_s) : {}

        def where(fields) = fields.map { |field, value| { field: field.to_s, operator: '=', value: } }

        def order(fields) = fields.map { |field, direction| { field: field.to_s, direction: direction.to_s } }

        def owned_row(table, id, owner_id, field = 'owner_id')
          row = Database.find_by_id(table, id)
          row if row && row[field] == owner_id
        end

        def transaction(&)
          return yield unless Database.pool? && Database.pool.respond_to?(:transaction)

          Database.with_transaction(&)
        end

        def with_row_write(table, id)
          transaction do
            lock_row(table, id) if Database.active_transaction
            yield
          end
        end

        def lock_row(table, id)
          pool = Database.pool
          return unless pool.respond_to?(:dialect)

          case pool.dialect
          when :postgresql
            Database.query(%(SELECT "id" FROM "#{table}" WHERE "id" = $1 FOR UPDATE), [id]) if id
          when :sqlite
            Database.query(%(UPDATE "#{table}" SET "id" = "id" WHERE 1 = 0))
          end
        end

        def broadcast_realtime(room, event, payload)
          provider = Bond.get(:realtime)
          provider.broadcast(room, event, payload) if provider.respond_to?(:broadcast)
        rescue StandardError => e
          Logger.debug('Messaging realtime delivery failed', { error: e })
          nil
        end

        def register_locales(package)
          I18n.register_locale_module(Locales.load(package))
        rescue StandardError => e
          Logger.debug('Resource locale registration failed', { package:, error: e })
          nil
        end

        def apply_schema(sql, db = nil)
          if db && !db.respond_to?(:migration_session)
            apply_ar_schema(sql, db)
          else
            (db || Database.pool).migration_session { |driver| driver.script(sql) }
          end
        end

        def apply_ar_schema(sql, db)
          Providers::Sql::Dialect.sqlite_ddl(sql).split(';').map(&:strip).reject(&:empty?).each do |stmt|
            db.execute(stmt)
          end
        end

        def unique_violation?(error)
          error.message.to_s.match?(/UNIQUE constraint failed|duplicate key|unique constraint/i)
        end

        def format_issues(issues)
          issues.map { |i| "#{i[:field]}: #{i[:message]}" }.join(', ')
        end
      end
    end
  end
end
