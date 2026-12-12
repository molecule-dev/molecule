# frozen_string_literal: true

require 'net/smtp'
require 'base64'
require_relative 'mail_message'

module Molecule
  # The client is reusable. Every operation opens and closes its own transport connection.
  module Smtp
    # Stable classification for configuration, connection and delivery failures.
    class Error < StandardError
      attr_reader :code, :response_code

      def initialize(code, message, response_code = nil)
        super(message)
        @code = code
        @response_code = response_code
      end
    end

    def self.connect(config = nil, transport: nil, **settings)
      config = settings unless settings.empty?
      validate(config)
      options = transport_options(config)
      Client.new(options, transport || Transport.new(options))
    end

    def self.transport_options(config)
      options = config.slice(:host, :port)
      options[:secure] = config[:secure] == true
      options[:requireTLS] = config[:requireTLS] == true
      %i[connectionTimeout socketTimeout greetingTimeout].each do |key|
        options[key] = config[:"#{key}Ms"] || 30_000
      end
      options[:auth] = authentication(config[:auth]) if config[:auth]
      options
    end

    def self.authentication(auth)
      return auth.slice(:user, :pass) unless auth.key?(:accessToken)

      auth.slice(:user, :accessToken).merge(type: 'OAuth2')
    end

    def self.validate(config)
      invalid('is required') unless config.is_a?(Hash)
      validate_host(config[:host])
      port = config[:port]
      invalid('.port must be a positive number') unless port.is_a?(Numeric) && port.finite? && port.positive?
      validate_auth(config[:auth]) unless config[:auth].nil?
    end

    def self.validate_host(host)
      invalid('.host must be a non-empty string') unless host.is_a?(String) && !host.empty?
    end

    def self.validate_auth(auth)
      invalid('.auth must be an object or null') unless auth.is_a?(Hash)
      invalid('.auth.user must be a string') unless auth[:user].is_a?(String)
      return if auth[:pass].is_a?(String) || auth[:accessToken].is_a?(String)

      invalid('.auth requires either `pass` or `accessToken`')
    end

    def self.invalid(reason)
      raise Error.new('invalid-config', "SmtpConfig#{' ' unless reason.start_with?('.')}#{reason}")
    end

    # Normalize errors and remove plaintext and wire-encoded authentication data.
    class Client
      def initialize(config, transport)
        @transport = transport
        @secrets = secrets(config[:auth])
        @marker = @secrets.any? { |key| '[REDACTED]'.include?(key) } ? '' : '[REDACTED]'
      end

      def verify = perform('connection-failed') { @transport.verify }

      def send_mail(**message)
        result = perform('send-failed') { @transport.send_mail(message) }
        result.merge(response: sanitize(result.fetch(:response, '')))
      end

      def disconnect
        return if @closed

        perform('disconnected') { @transport.close }
        @closed = true
      end

      private

      def perform(fallback)
        raise Error.new('disconnected', 'SMTP client is disconnected.') if @closed

        yield
      rescue StandardError => e
        raise normalize(e, fallback), cause: nil
      end

      def normalize(error, fallback)
        code = error.response.status.to_i if error.respond_to?(:response) && error.response
        if error.is_a?(Net::SMTPAuthenticationError) || [530, 535].include?(code)
          return Error.new('auth-failed', 'SMTP authentication failed.', code)
        end

        Error.new(classify(error, fallback), sanitize(error.message), code)
      end

      def classify(error, fallback)
        case error
        when Error then error.code
        when Timeout::Error then 'timeout'
        when SystemCallError, SocketError, IOError then 'connection-failed'
        when OpenSSL::SSL::SSLError then 'tls-required'
        else error.message.match?(/STARTTLS/i) ? 'tls-required' : fallback
        end
      end

      def secrets(auth)
        return [] unless auth

        key = auth[:accessToken] || auth[:pass]
        return [] if key.empty?

        user = auth[:user]
        wire = [key, "\0#{user}\0#{key}", "user=#{user}\x01auth=Bearer #{key}\x01\x01"]
        [key, *wire.map { |data| Base64.strict_encode64(data) }].sort_by { |item| -item.length }
      end

      def sanitize(message)
        @secrets.reduce(message) { |text, key| text.gsub(key, @marker) }
      end
    end

    # Net::SMTP handles STARTTLS, certificate verification and OAuth2 authentication.
    class Transport
      def initialize(options)
        @options = options
      end

      def verify = session { nil }
      def close = nil

      def send_mail(message)
        mail = MailMessage.new(message, local_files: true)
        session do |smtp|
          smtp.mailfrom(mail.sender)
          accepted, rejected = mail.recipients.partition { |address| accept(smtp, address) }
          raise Error.new('send-failed', 'All recipients were rejected.') if accepted.empty?

          response = smtp.data(mail.encoded)
          { messageId: mail.id, accepted:, rejected:, response: response.string.strip }
        end
      end

      private

      def accept(smtp, address)
        smtp.rcptto(address)
        true
      rescue Net::SMTPFatalError, Net::SMTPServerBusy
        false
      end

      def connection
        smtp = Net::SMTP.new(@options[:host], @options[:port])
        smtp.enable_tls if @options[:secure]
        smtp.enable_starttls if !@options[:secure] && @options[:requireTLS]
        smtp.open_timeout = @options[:connectionTimeout].fdiv(1000)
        smtp.read_timeout = @options[:greetingTimeout].fdiv(1000)
        smtp
      end

      def session
        connection.start(**credentials) do |client|
          client.read_timeout = @options[:socketTimeout].fdiv(1000)
          yield client
        end
      end

      def credentials
        auth = @options[:auth]
        return {} unless auth

        { user: auth[:user], secret: auth[:accessToken] || auth[:pass],
          authtype: auth[:accessToken] ? :xoauth2 : :plain }
      end
    end
  end
end
