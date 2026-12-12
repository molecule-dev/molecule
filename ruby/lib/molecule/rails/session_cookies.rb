# frozen_string_literal: true

module Molecule
  # The device can be revoked independently of a token's expiry or refresh.
  module SessionCookies
    private

    def cookie_name = Rails.env.production? ? '__Host-token' : 'token'

    def cookie_options
      return { path: '/', secure: true, same_site: :none, partitioned: true } if ENV['MOL_CROSS_SITE_COOKIES'] == '1'

      { path: '/', secure: Rails.env.production?, same_site: :lax }
    end

    def device_name
      name = request.request_parameters['deviceName']
      name.is_a?(String) && !name.empty? ? name : 'Unknown'
    end

    def issue_session(user, status)
      device_id = device_service.create_or_update(user.id, device_name)
      return fail_with('unauthorized', 401) unless device_id

      session_id = SecureRandom.uuid
      token = tokens.issue(user.id, device_id, session_id:)
      response.set_header('Authorization', "Bearer #{token}")
      write_cookies(token, session_id)
      render json: { props: user.profile, user: user.profile, accessToken: token }, status:
    end

    def write_cookies(token, session_id)
      options = cookie_options.merge(max_age: 604_800, httponly: true)
      response.set_cookie(cookie_name, options.merge(value: token))
      response.set_cookie(cookie_name.sub(/token$/, 'sessionId'), options.merge(value: session_id))
      response.set_cookie('mol_auth', options.merge(value: '1', httponly: false))
    end

    def refresh_due?(claims)
      age = (Time.now.to_f - claims.fetch('iat')) * 1000
      threshold = Integer(ENV.fetch('JWT_REFRESH_TIME', ''), 10, exception: false)
      age > (threshold && !threshold.zero? ? threshold : 1_800_000)
    end

    def renew_session(claims)
      return unless refresh_due?(claims)

      session_id = claims['id'] || SecureRandom.uuid
      token = tokens.issue(@user.id, @device.id, session_id:)
      @device.touch
      write_cookies(token, session_id)
      return unless @bearer

      @bearer = token
      response.set_header('Authorization', "Bearer #{token}")
    rescue StandardError => e
      Bond.logger.warn("Session renewal failed (#{e.class})")
    end
  end
end
