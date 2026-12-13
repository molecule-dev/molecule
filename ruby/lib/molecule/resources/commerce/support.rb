# frozen_string_literal: true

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
    module Commerce
      # Error carrying a stable Molecule errorKey and optional HTTP status code.
      class CodedError < StandardError
        attr_reader :error_key, :status_code

        alias code error_key

        def initialize(error_key, message = error_key, status_code: nil)
          @error_key = error_key
          @status_code = status_code
          super(message)
        end
      end

      # Minimal Express-compatible request object.
      class Request
        attr_accessor :method, :path, :params, :query, :body, :headers, :ip

        def initialize(method: 'GET', path: '/', **attributes)
          @method = method.to_s.upcase
          @path = path.to_s
          @params = attributes.fetch(:params, {}).transform_keys(&:to_s)
          @query = attributes.fetch(:query, {}).transform_keys(&:to_s)
          @body = attributes[:body]
          @headers = attributes.fetch(:headers, {}).transform_keys(&:to_s)
          @ip = attributes[:ip]
        end

        def param(name = 'id')
          val = @params[name.to_s]
          val.is_a?(Array) ? val.first : val
        end
      end

      # Minimal Express-compatible response collector matching MoleculeResponse.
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

        def finish(payload = nil)
          @body = payload unless payload.nil?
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

      # Shared helpers for auth extraction, error responses, DDL application, and locking.
      module Support
        UUID_DIGITS = /\A[a-f\d]{32}\z/i
        UUID_SPLIT = /\A(.{8})(.{4})(.{4})(.{4})(.{12})\z/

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

        def respond_error(res, error, status:, message:, error_key:)
          if tagged_error?(error)
            msg = error.message.is_a?(String) ? error.message : message
            return res.status(error.status_code).json({ 'error' => msg, 'errorKey' => error.error_key })
          end

          res.status(status).json({ 'error' => message, 'errorKey' => error_key })
        end

        def tagged_error?(error)
          error.respond_to?(:status_code) && error.respond_to?(:error_key) &&
            error.status_code.is_a?(Numeric) && error.error_key.is_a?(String)
        end

        def js_parse_int(value, fallback)
          match = value.to_s.strip.match(/\A[+-]?\d+/)
          num = match ? match[0].to_i : 0
          num.zero? ? fallback : num
        end

        def js_number(value)
          return Float::NAN if value.nil?
          return value.to_f if value.is_a?(Numeric)

          text = value.to_s.strip
          return 0.0 if text.empty?

          Float(text, exception: false) || Float::NAN
        end

        def js_num(value)
          num = value.to_f
          num.finite? && num == num.to_i ? num.to_i : num
        end

        def iso_now = Time.now.utc.iso8601(3)
        def normalize_hash(input) = input.is_a?(Hash) ? input.transform_keys(&:to_s) : {}

        def normalize_uuid(raw)
          digits = raw.to_s.sub(/\A(?:urn:uuid:|uuid:)/, '').gsub(/\A\{+|\}+\z/, '').delete('-')
          return nil unless UUID_DIGITS.match?(digits)

          digits.sub(UUID_SPLIT, '\1-\2-\3-\4-\5').downcase
        end

        def transactions_supported?
          return true if Database.active_transaction

          Database.pool? && Database.pool.respond_to?(:transaction)
        end

        def postgres_pool?
          Database.pool? && Database.pool.respond_to?(:dialect) && Database.pool.dialect == :postgresql
        end

        def unique_violation?(error)
          error.message.to_s.match?(/UNIQUE constraint failed|duplicate key|unique constraint/i)
        end

        def apply_schema(sql, db = nil) = Schema.apply_schema(sql, db)

        def register_locales(package)
          I18n.register_locale_module(Locales.load(package))
        rescue StandardError
          nil
        end

        def track_analytics(event)
          analytics = Bond.get(:analytics)
          analytics.track(event) if analytics.respond_to?(:track)
        rescue StandardError
          nil
        end
      end

      # Schema installation via the selected database connection.
      module Schema
        module_function

        def apply_schema(sql, db = nil)
          db ||= Database.pool
          return apply_connection_schema(sql, db) unless db.respond_to?(:migration_session)

          db.migration_session { |driver| apply_pool_schema(sql, db, driver) }
        end

        def apply_connection_schema(sql, db)
          schema_statements(Providers::Sql::Dialect.sqlite_ddl(sql)).each do |statement|
            run_idempotent_stmt(statement) { db.execute(statement) }
          end
        end

        def apply_pool_schema(sql, db, driver)
          return driver.script(sql) if db.dialect != :sqlite

          schema_statements(Providers::Sql::Dialect.sqlite_ddl(sql)).each do |statement|
            run_idempotent_stmt(statement) { driver.query(statement, []) }
          end
        end

        def schema_statements(sql)
          sql.gsub(/^\s*--[^\n]*$/, '').split(';').map(&:strip).reject(&:empty?)
        end

        def run_idempotent_stmt(stmt)
          yield
        rescue StandardError => e
          raise unless stmt.match?(/\AALTER\s+TABLE\b/i) && e.message.match?(/duplicate column|already exists/i)
        end
      end
    end
  end
end
