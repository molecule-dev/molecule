# frozen_string_literal: true

require 'uri'
require_relative 'apple_pass'
require_relative 'google_jwt'

module Molecule
  module Utilities
    module WalletPass
      # Framework-neutral HTTP handlers for Apple and Google Wallet passes.
      module Handlers
        PKPASS_CONTENT_TYPE = 'application/vnd.apple.pkpass'
        DEFAULT_SAVE_URL_PREFIX = 'https://pay.google.com/gp/v/save/'
        HEADER_UNSAFE = /["\\\x00-\x1f\x7f]/

        module_function

        def create_apple_pass_handler(options)
          resolve = options[:resolve] || options['resolve']
          file_name = options[:fileName] || options['fileName'] || ->(id) { "#{id}.pkpass" }
          ->(req, res) { handle_apple_request(req, res, resolve, file_name) }
        end

        def create_google_wallet_pass_handler(options)
          resolve = options[:resolve] || options['resolve']
          prefix = options[:saveUrlPrefix] || options['saveUrlPrefix'] || DEFAULT_SAVE_URL_PREFIX
          ->(req, res) { handle_google_request(req, res, resolve, prefix) }
        end

        def handle_apple_request(req, res, resolve, file_name)
          pass_id, resolved = resolve_pass(req, res, resolve)
          return unless resolved

          buffer = ApplePass.create_apple_pass(
            fetch_val(resolved, :passData),
            fetch_val(resolved, :certificates),
            fetch_val(resolved, :assets) || {}
          )
          send_apple_response(res, buffer, file_name.call(pass_id))
        end

        def send_apple_response(res, buffer, raw_name)
          attachment = raw_name.to_s.gsub(HEADER_UNSAFE, '_')
          call_res(res, :setHeader, 'Content-Type', PKPASS_CONTENT_TYPE)
          call_res(res, :setHeader, 'Content-Length', buffer.bytesize.to_s)
          call_res(res, :setHeader, 'Content-Disposition', "attachment; filename=\"#{attachment}\"")
          call_res(res, :setStatus, 200)
          call_res(res, :sendBuffer, buffer)
        end

        def handle_google_request(req, res, resolve, prefix)
          _, resolved = resolve_pass(req, res, resolve)
          return unless resolved

          token = GoogleJwt.create_google_wallet_jwt(
            fetch_val(resolved, :passClass), fetch_val(resolved, :passObject),
            fetch_val(resolved, :serviceAccount), fetch_val(resolved, :origins), fetch_val(resolved, :passType)
          )
          call_res(res, :redirect, "#{prefix}#{token}")
        end

        def resolve_pass(req, res, resolve)
          pass_id = decode_id(extract_pass_id(req))
          return send_error(res, 400, 'Missing path parameter `:passId`.') unless pass_id

          resolved = resolve.call(pass_id)
          return send_error(res, 404, 'Pass not found.') unless resolved

          [pass_id, resolved]
        end

        def send_error(res, status, message)
          call_res(res, :setStatus, status)
          call_res(res, :sendJson, { 'error' => message })
          [nil, nil]
        end

        def extract_pass_id(req)
          params = fetch_val(req, :params)
          params.is_a?(Hash) ? fetch_val(params, :passId) : nil
        end

        def decode_id(raw)
          return nil unless raw.is_a?(String) && !raw.empty?

          URI.decode_uri_component(raw)
        rescue ArgumentError
          raw
        end

        def fetch_val(obj, key)
          return nil unless obj.is_a?(Hash)

          obj.key?(key) ? obj[key] : obj[key.to_s]
        end

        def call_res(res, name, *)
          fn = res.is_a?(Hash) ? (res[name] || res[name.to_s]) : nil
          return fn.call(*) if fn

          res.public_send(name, *)
        end
      end
    end
  end
end
