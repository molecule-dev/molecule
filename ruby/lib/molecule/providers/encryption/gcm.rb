# frozen_string_literal: true

require 'openssl'
require 'securerandom'

module Molecule
  module Providers
    # Always authenticate the complete record before returning any plaintext to the caller.
    module Gcm
      def self.seal(key, nonce, data, context)
        cipher = OpenSSL::Cipher.new('aes-256-gcm').encrypt
        cipher.key = key
        cipher.iv = nonce
        cipher.auth_data = context.to_s.b
        output = data.empty? ? ''.b : cipher.update(data)
        [output + cipher.final, cipher.auth_tag(16)]
      end

      def self.open(key, nonce, data, tag, context)
        raise ArgumentError, 'Invalid authentication tag length' unless tag.bytesize == 16

        cipher = OpenSSL::Cipher.new('aes-256-gcm').decrypt
        cipher.key = key
        cipher.iv = nonce
        cipher.auth_tag = tag
        cipher.auth_data = context.to_s.b
        output = data.empty? ? ''.b : cipher.update(data)
        output + cipher.final
      end
    end
  end
end
