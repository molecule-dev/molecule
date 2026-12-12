# frozen_string_literal: true

require 'action_controller/railtie'

module Molecule
  # Browser cookies stay HttpOnly. Only a client presenting a bearer token can read it back.
  class BaseController < ActionController::API
    include ActionController::Cookies

    before_action :check_origin
    before_action :authenticate
    MESSAGES = Locales.load('user').fetch('en')

    private

    def database = Bond.require(:database)
    def tokens = Bond.require(:jwt)
    def cookie_name = Rails.env.production? ? '__Host-token' : 'token'

    def fail_with(key, status = 400)
      code = "user.error.#{key}"
      message = MESSAGES.fetch(code).gsub('{{min}}', '8').gsub('{{max}}', '1024')
      render json: { error: message, errorKey: code }, status:
    end

    def check_origin
      response.headers['Cache-Control'] = 'no-store'
      return if request.get? || request.head?
      return fail_with('unauthorized', 403) if request.headers['Sec-Fetch-Site'] == 'cross-site'
      return if same_origin?

      fail_with('unauthorized', 403)
    end

    def same_origin?
      request.origin.blank? || request.origin == request.base_url || request.origin == ENV.fetch('APP_ORIGIN', nil)
    end

    def authenticate
      @bearer = request.authorization&.match(/\ABearer ([^ ]+)\z/i)&.[](1)
      claims = tokens.verify(@bearer || cookies[cookie_name].to_s)
      return fail_with('unauthorized', 401) unless claims

      load_session(claims)
      fail_with('unauthorized', 401) unless @user
    end

    def load_session(claims)
      @device = database.devices.find_by(id: claims['deviceId'], user_id: claims['userId'])
      @user = database.users.find_by(id: @device.user_id) if @device
    end

    def cookie_options
      { path: '/', secure: Rails.env.production?, same_site: :lax }
    end

    def issue_session(user, status)
      device = database.devices.create!(user_id: user.id)
      token = tokens.issue(user.id, device.id)
      response.set_header('Authorization', "Bearer #{token}")
      write_cookies(token, device.id)
      render json: { props: user.profile, user: user.profile, accessToken: token }, status:
    end

    def write_cookies(token, device_id)
      options = cookie_options.merge(max_age: tokens.lifetime, httponly: true)
      response.set_cookie(cookie_name, options.merge(value: token))
      response.set_cookie(cookie_name.sub(/token$/, 'sessionId'), options.merge(value: device_id))
      response.set_cookie('mol_auth', options.merge(value: '1', httponly: false))
    end
  end
end
