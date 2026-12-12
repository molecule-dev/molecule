# frozen_string_literal: true

require 'json'
require 'openssl'
require_relative 'zip'

module Molecule
  module Utilities
    module WalletPass
      # Apple Wallet (.pkpass) archive builder and CMS/PKCS#7 signer.
      module ApplePass
        RESERVED_FILES = %w[pass.json manifest.json signature].freeze
        DRIVE_PREFIX = /\A[A-Za-z]:/
        FORBIDDEN_CHARS = /[\\\x00-\x1f\x7f]/
        SIGNER_CERT_ERR = 'Invalid Apple Wallet signer certificate (signerCertPem).'
        WWDR_CERT_ERR = 'Invalid Apple WWDR intermediate certificate (wwdrCertPem).'
        SIGNER_KEY_ERR = 'Invalid Apple Wallet signer private key (signerKeyPem).'

        module_function

        def create_apple_pass(pass_data, certificates, assets = {})
          file_entries = [{ name: 'pass.json', data: JSON.generate(pass_data).b }]
          append_assets(file_entries, assets || {})
          manifest_json = build_manifest_json(file_entries)
          signature = sign_manifest(manifest_json, certificates)
          Zip.build_zip_buffer(
            file_entries + [{ name: 'manifest.json', data: manifest_json }, { name: 'signature', data: signature }]
          )
        end

        def append_assets(file_entries, assets)
          assets.each do |name, data|
            str_name = name.to_s
            raise ArgumentError, 'Invalid Apple Wallet asset filename.' if invalid_asset_name?(str_name)

            file_entries << { name: str_name, data: data.to_s.b }
          end
        end

        def invalid_asset_name?(name)
          return true if RESERVED_FILES.include?(name)
          return true if name.split('/', -1).any? { |part| part.empty? || %w[. ..].include?(part) }

          DRIVE_PREFIX.match?(name) || FORBIDDEN_CHARS.match?(name)
        end

        def build_manifest_json(file_entries)
          manifest = file_entries.to_h do |entry|
            [entry[:name], Zip.sha1_hex(entry[:data])]
          end
          JSON.generate(manifest).b
        end

        def sign_manifest(manifest_json, certificates)
          signer_cert = parse_cert(fetch_field(certificates, :signerCertPem), SIGNER_CERT_ERR)
          wwdr_cert = parse_cert(fetch_field(certificates, :wwdrCertPem), WWDR_CERT_ERR)
          signer_key = parse_key(certificates)
          flags = OpenSSL::PKCS7::BINARY | OpenSSL::PKCS7::DETACHED
          OpenSSL::PKCS7.sign(signer_cert, signer_key, manifest_json, [wwdr_cert], flags).to_der.b
        end

        def parse_cert(pem, message)
          raise ArgumentError, message unless pem.is_a?(String) && !pem.empty?

          OpenSSL::X509::Certificate.new(pem)
        rescue OpenSSL::X509::CertificateError, ArgumentError
          raise StandardError, message
        end

        def parse_key(certificates)
          pem = fetch_field(certificates, :signerKeyPem)
          password = fetch_field(certificates, :password)
          raise ArgumentError, 'missing key' unless pem.is_a?(String) && !pem.empty?

          key = OpenSSL::PKey.read(pem, password.nil? ? '' : password.to_s)
          raise ArgumentError, 'not private' unless key.private?

          key
        rescue OpenSSL::PKey::PKeyError, ArgumentError
          raise StandardError, SIGNER_KEY_ERR
        end

        def fetch_field(hash, key)
          hash[key] || hash[key.to_s]
        end
      end
    end
  end
end
