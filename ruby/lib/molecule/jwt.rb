# frozen_string_literal: true

require 'openssl'
require 'fileutils'
require_relative 'core'
require_relative 'providers/jwt/options'

module Molecule
  # The facade chooses defaults at the application boundary and never trusts a token's algorithm.
  module Jwt
    extend Core

    bond_type 'jwt', error: "No 'jwt' provider bonded. Bond one first using bond('jwt', provider)."
    ALGORITHMS = Providers::JwtOptions::ALGORITHMS

    def self.algorithm
      value = ENV.fetch('JWT_ALGORITHM', 'RS256')
      return value if ALGORITHMS.include?(value)

      Bond.get(:logger)&.warn("Invalid JWT_ALGORITHM #{value.inspect}; falling back to RS256")
      'RS256'
    end

    def self.expires_time = setting('JWT_EXPIRES_TIME', 604_800)
    def self.refresh_time = setting('JWT_REFRESH_TIME', 3600)

    def self.setting(name, default)
      raw = ENV.fetch(name, '').strip
      return default if raw.empty?

      value = Float(raw, exception: false)
      return default unless value&.finite? && value.positive?

      (value % 1).zero? ? value.to_i : value
    end

    def self.async_provider=(adapter)
      self.provider = adapter
    end

    def self.sign_sync(payload, options = {}, private_key = nil)
      adapter = provider
      if adapter.respond_to?(:sign_async)
        raise Bond::ConfigurationError, 'Active JWT provider is async-only; use sign() instead of sign_sync().'
      end

      defaults = { algorithm:, expires_in: expires_time }
      adapter.sign(payload, defaults.merge(options), private_key || Keys.private_key)
    end

    def self.sign(payload, options = {}, private_key = nil)
      adapter = provider
      return adapter.sign_async(payload) if adapter.respond_to?(:sign_async)

      defaults = { algorithm:, expires_in: expires_time }
      adapter.sign(payload, defaults.merge(options), private_key || Keys.private_key)
    end

    def self.verify(token, options = {}, public_key = nil)
      adapter = provider
      return adapter.verify_async(token) if adapter.respond_to?(:verify_async)

      adapter.verify(token, { algorithms: [algorithm] }.merge(options), public_key || Keys.public_key)
    end

    def self.decode(token, options = {})
      adapter = provider
      adapter.respond_to?(:verify_async) ? adapter.decode(token) : adapter.decode(token, options)
    end

    # Development keys persist across restarts. Production requires configured or mounted keys.
    module Keys
      @mutex = Mutex.new

      def self.directory
        File.expand_path(ENV.fetch('NODE_ENV', ENV.fetch('RAILS_ENV', 'development')),
                         ENV.fetch('JWT_KEYS_DIR', '.keys'))
      end

      def self.private_key
        configured = ENV.fetch('JWT_PRIVATE_KEY', nil)
        return normalize(configured) unless configured.to_s.empty?

        read_pair.first
      end

      def self.public_key
        configured = ENV.fetch('JWT_PUBLIC_KEY', nil)
        unless configured.to_s.empty?
          if ENV.fetch('JWT_PRIVATE_KEY', '').empty?
            Bond.get(:logger)&.warn('JWT_PUBLIC_KEY is set without JWT_PRIVATE_KEY; signing will fail.')
          end
          return normalize(configured)
        end
        return read_pair.last if ENV.fetch('JWT_PRIVATE_KEY', '').empty?

        derive_public(private_key)
      end

      def self.derive_public(pem)
        OpenSSL::PKey.read(pem).public_to_pem
      rescue OpenSSL::PKey::PKeyError => e
        Bond.get(:logger)&.error("Failed to derive JWT public key from JWT_PRIVATE_KEY: #{e.message}")
        raise Bond::ConfigurationError, 'Failed to derive JWT public key from JWT_PRIVATE_KEY'
      end

      def self.generate
        key = OpenSSL::PKey::RSA.generate(2048)
        [key.private_to_pem, key.public_to_pem]
      end

      def self.normalize(value) = value.include?("\n") ? value : value.gsub('\\n', "\n")

      def self.read_pair
        @mutex.synchronize do
          path = directory
          priv, pub = %w[jwt_private_key.pem jwt_public_key.pem].map { |file| File.join(path, file) }
          return [File.read(priv), File.read(pub)] if File.file?(priv) && File.file?(pub)
          return [File.read(priv), derive_public(File.read(priv))] if File.file?(priv)

          if File.basename(path) == 'production'
            raise Bond::ConfigurationError, 'JWT_PRIVATE_KEY is required in production'
          end

          write_keys(path)
        end
      end

      def self.write_keys(path = directory)
        FileUtils.mkdir_p(path, mode: 0o700)
        private_pem, public_pem = generate
        priv_path = File.join(path, 'jwt_private_key.pem')
        pub_path = File.join(path, 'jwt_public_key.pem')
        File.write(priv_path, private_pem, mode: 'wb', perm: 0o600)
        File.chmod(0o600, priv_path)
        File.write(pub_path, public_pem, mode: 'wb', perm: 0o644)
        [private_pem, public_pem]
      end
    end
  end
end
