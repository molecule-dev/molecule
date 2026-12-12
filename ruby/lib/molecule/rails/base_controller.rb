# frozen_string_literal: true

require 'action_controller/railtie'
require_relative 'session_cookies'
require_relative 'account_limits'
require_relative 'route_policy'
require_relative '../quota_headers'

module Molecule
  # Browser cookies stay HttpOnly. Only a client presenting a bearer token can read it back.
  class BaseController < ActionController::API
    include ActionController::Cookies
    include SessionCookies
    include AccountLimits

    before_action :check_resource
    before_action :check_origin
    before_action :authenticate
    MESSAGES = Locales.load('user').fetch('en')

    private

    def database = Bond.require(:database)
    def device_service = Bond.get(:device) || database.device_service
    def tokens = Bond.require(:jwt)

    def fail_with(key, status = 400, maximum: 1024)
      code = "user.error.#{key}"
      message = MESSAGES.fetch(code).gsub('{{min}}', '8').gsub('{{max}}', maximum.to_s)
      render json: { error: message, errorKey: code }, status:
    end

    def permitted_request?(key, maximum)
      quota = Bond.require('rate-limit').consume(key, 1, { max: maximum, windowMs: 60_000 })
      QuotaHeaders.for(quota).each { |name, value| response.set_header(name, value) }
      quota[:allowed]
    rescue StandardError
      true
    end

    def check_resource
      policy = Bond.get('resource-routes')
      head :not_found if policy && !policy.allow?(controller_name)
    end

    def check_origin
      response.headers['Cache-Control'] = 'no-store'
      return if request.get? || request.head?
      return fail_with('unauthorized', 403) if request.headers['Sec-Fetch-Site'] == 'cross-site'
      return if same_origin?

      fail_with('unauthorized', 403)
    end

    def same_origin?
      return true if request.origin.blank? || request.origin == request.base_url

      allowed_origins.include?(request.origin)
    end

    def allowed_origins
      list = [ENV.fetch('APP_ORIGIN', nil), *ENV.fetch('CORS_ORIGINS', '').split(',')]
      list.compact.map(&:strip).reject(&:empty?)
    end

    def authenticate
      @bearer = bearer_token
      claims = tokens.verify(@bearer || cookies[cookie_name].to_s)
      return fail_with('unauthorized', 401) unless claims

      load_session(claims)
      return fail_with('unauthorized', 401) unless @user

      renew_session(claims) unless %w[destroy logout].include?(action_name)
    end

    def bearer_token
      scheme = ENV.fetch('AUTH_SCHEME', '').strip
      schemes = ['Bearer', 'Token', (scheme unless scheme.empty?)].compact.map { |s| Regexp.escape(s) }.join('|')
      request.authorization&.match(/\A(?:#{schemes}) ([^ ]+)\z/i)&.[](1)
    end

    def load_session(claims)
      @device = database.devices.find_by(id: claims['deviceId'], user_id: claims['userId'])
      @user = database.users.find_by(id: @device.user_id) if @device
      @session_claims = claims if @user
    end
  end
end
