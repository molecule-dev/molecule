# frozen_string_literal: true

require 'bcrypt'
require 'openssl'
require 'securerandom'

module Molecule
  # Explicit calls may select a low cost for tests. Environment configuration cannot.
  module PasswordCost
    def self.default
      rounds = Integer(ENV.fetch('SALT_ROUNDS', '12'), 10, exception: false)
      rounds && !rounds.zero? ? rounds.clamp(10, 16) : 12
    end
  end

  # Account lookup misses still perform a comparison at the real work factor.
  module PasswordVerification
    def matches?(digest, value)
      digest ||= (@dummy ||= hash_password(SecureRandom.hex(32)))
      compare(value, digest)
    end
  end

  # Store the standard bcrypt digest so TypeScript and Rails can share account rows.
  class Passwords
    include PasswordVerification

    class TooLong < RangeError; end

    def hash_password(value, rounds = PasswordCost.default)
      raise TypeError, 'hash() needs the password as a string' unless value.is_a?(String)
      raise TooLong, 'bcrypt passwords must be at most 72 UTF-8 bytes.' if value.bytesize > 72
      unless rounds.is_a?(Integer) && rounds.between?(4, 16)
        raise RangeError, 'Explicit bcrypt cost must be an integer from 4 to 16.'
      end

      BCrypt::Password.create(value, cost: rounds).to_s.sub(/\A\$2a\$/, '$2b$')
    end

    def compare(value, digest)
      raise TypeError, 'compare() needs the stored hash as a string' unless digest.is_a?(String)
      return false unless value.is_a?(String)

      BCrypt::Password.new(digest) == value
    rescue BCrypt::Errors::InvalidHash
      false
    end
  end

  # Scrypt deployments can verify existing bcrypt accounts during migrations.
  class Scrypt
    include PasswordVerification

    PREFIX = '$scrypt$32768$8$3$'
    PATTERN = /\A#{Regexp.escape(PREFIX)}([a-f0-9]{32})\$([a-f0-9]{64})\z/
    LEGACY = %r{\A\$2[aby]\$(?:0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}\z}

    def hash_password(value, _rounds = nil)
      salt = SecureRandom.hex(16)
      "#{PREFIX}#{salt}$#{derive(value, salt)}"
    end

    def compare(value, digest)
      return Passwords.new.compare(value, digest) if LEGACY.match?(digest)

      match = PATTERN.match(digest)
      return false unless match

      OpenSSL.fixed_length_secure_compare(derive(value, match[1]), match[2])
    end

    private

    def derive(value, salt)
      OpenSSL::KDF.scrypt(value, salt: [salt].pack('H*'), N: 32_768, r: 8, p: 3, length: 32).unpack1('H*')
    end
  end
end
