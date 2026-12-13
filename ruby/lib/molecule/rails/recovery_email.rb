# frozen_string_literal: true

module Molecule
  # Build reset links only from server configuration, never the incoming Host header.
  class RecoveryEmail
    def initialize(user, address, token)
      @to = address
      @token = token
      @origin = ENV['SITE_ORIGIN'].presence || ENV['APP_ORIGIN'].presence
      @url = "#{@origin}/reset-password?token=#{token}&email=#{escape(user.email)}" if @origin
      @dictionary = Locales.load('user').fetch(user.try(:locale), BaseController::MESSAGES)
    end

    def deliver
      Bond.require(:email).send_mail(**message)
    rescue StandardError
      Rails.logger.warn('Failed to send password reset email')
    end

    private

    def message
      { from: ENV.fetch('EMAIL_FROM') { default_from }, to: @to,
        subject: translate('Subject'), subjectKey: 'user.email.passwordResetSubject',
        text: "#{translate('Text')}\n\n#{translate('Link') if @url}", textKey: 'user.email.passwordResetText',
        html: translate('Html') + (@url ? translate('HtmlLink') : ''), htmlKey: 'user.email.passwordResetHtml' }
    end

    def translate(suffix)
      values = { 'token' => @token, 'appName' => ENV.fetch('APP_NAME', 'App'), 'url' => @url }
      @dictionary.fetch("user.email.passwordReset#{suffix}").gsub(/\{\{(\w+)\}\}/) do
        values.fetch(Regexp.last_match(1))
      end
    end

    def default_from
      "no-reply@#{URI(@origin.to_s).hostname || 'localhost'}"
    rescue URI::InvalidURIError
      'no-reply@localhost'
    end

    def escape(value)
      URI::DEFAULT_PARSER.escape(value, /[^a-zA-Z0-9_.!~*'()-]/)
    end
  end
end
