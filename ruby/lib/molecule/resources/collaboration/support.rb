# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../../bond'
require_relative '../../database'
require_relative '../../i18n'
require_relative '../../locales'
require_relative '../../providers/sql/dialect'

module Molecule
  module Resources
    module Collaboration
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

        def send_body(payload)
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

        def set(map)
          map&.each { |k, v| @headers[k.to_s] = v }
          self
        end

        def sent? = @sent
        def to_h = { status: @status_code, headers: @headers.dup, body: @body }
      end

      # Shared handler utilities: auth extraction, error envelopes, SQL DDL, analytics.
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

        def js_parse_int(value, fallback)
          match = value.to_s.strip.match(/\A[+-]?\d+/)
          num = match ? match[0].to_i : 0
          num.zero? ? fallback : num
        end

        def js_number_or(value, fallback)
          return fallback if value.nil? || value.to_s.strip.empty?

          num = Float(value, exception: false)
          return fallback if num.nil? || !num.finite? || num.zero?

          num
        end

        def clamp_limit(value, default: 20, max: 500) = js_parse_int(value, default).clamp(1, max)
        def parse_offset(value) = js_parse_int(value, 0)
        def iso_now = Time.now.utc.iso8601(3)
        def normalize_hash(input) = input.is_a?(Hash) ? input.transform_keys(&:to_s) : {}

        def parse_json_object(raw)
          return raw if raw.is_a?(Hash)
          return nil unless raw.is_a?(String) && !raw.strip.empty?

          parsed = JSON.parse(raw)
          parsed.is_a?(Hash) ? parsed : nil
        rescue JSON::ParserError
          nil
        end

        def track_analytics(event)
          analytics = Bond.get(:analytics)
          analytics.track(event) if analytics.respond_to?(:track)
        rescue StandardError
          nil
        end

        def register_locales(package)
          I18n.register_locale_module(Locales.load(package))
        rescue StandardError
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

      # Fail-closed admin authorizer shared by status-page and subscriber resources.
      module AdminAuth
        module_function

        def admin?(res, action:, resource:)
          session = Support.session_from(res)
          uid = Support.session_user_id(res)
          return false unless uid
          return true if claim_admin?(session, "#{resource}:#{action}")

          permission_allows?(uid, action, resource)
        end

        def claim_admin?(session, scoped_perm)
          return false unless session
          return true if session['isAdmin'] == true || session['role'] == 'admin'

          admin_in_list?(session['roles'], ['admin']) ||
            admin_in_list?(session['permissions'], ['admin', scoped_perm])
        end

        def admin_in_list?(list, targets)
          list.is_a?(Array) && targets.any? { |item| list.include?(item) }
        end

        def permission_allows?(uid, action, resource)
          provider = Bond.get(:permissions)
          return false unless provider.respond_to?(:can)

          provider.can("user:#{uid}", action, resource) ? true : false
        rescue StandardError
          false
        end
      end
    end
  end
end
