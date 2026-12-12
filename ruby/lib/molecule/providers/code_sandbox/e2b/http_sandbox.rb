# frozen_string_literal: true

require 'base64'
require 'digest'
require 'json'
require 'uri'
require_relative '../../../http'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Shared HTTP transport wrapper supporting Molecule::HTTP or an injected callable/adapter.
        class HttpTransport
          def initialize(http: nil)
            @http = http
          end

          def request(method, url, headers: {}, body: nil, timeout: 30_000)
            return custom_request(method, url, headers:, body:, timeout:) if @http

            default_request(method, url, headers:, body:, timeout:)
          end

          private

          def custom_request(method, url, headers:, body:, timeout:)
            res = if @http.respond_to?(:request)
                    @http.request(url, method:, headers:, body:, timeout:)
                  else
                    @http.call(method, url, headers:, body:, timeout:)
                  end
            normalize_response(res)
          end

          def default_request(method, url, headers:, body:, timeout:)
            res = Molecule::HTTP.request(url, method:, headers:, body:, timeout:, responseType: 'text')
            { status: res.fetch(:status, 200).to_i, ok: true, body: res[:data].to_s, headers: res[:headers] || {} }
          rescue Molecule::HTTP::Error => e
            raise unless e.response

            { status: e.response.fetch(:status).to_i, ok: false, body: e.response[:data].to_s,
              headers: e.response[:headers] || {} }
          end

          def normalize_response(res)
            status = (Dispatch.read_attr(res, :status, :statusCode, :status_code) || 200).to_i
            ok = Dispatch.read_attr(res, :ok)
            ok = (200..299).cover?(status) if ok.nil?
            body = Dispatch.read_attr(res, :body, :data)
            body = JSON.generate(body) if body.is_a?(Hash) || body.is_a?(Array)
            { status:, ok:, body: body.to_s, headers: Dispatch.read_attr(res, :headers) || {} }
          end
        end

        # envd file operations for HttpSandbox.
        class HttpFiles
          ENVD_PORT = 49_983

          def initialize(sandbox, transport)
            @sandbox = sandbox
            @transport = transport
          end

          def read(path, opts = {})
            norm = Dispatch.normalize_hash(opts)
            res = fetch_file(path, norm)
            body = res[:body]
            norm[:format].to_s == 'bytes' ? body.b : body.dup.force_encoding(Encoding::UTF_8)
          end

          def write(path, data)
            bytes = data.is_a?(String) ? data.b : data.to_s.b
            headers = auth_headers.merge('Content-Type' => 'application/octet-stream')
            res = @transport.request('POST', file_url(path), headers:, body: bytes)
            raise Error, "envd file write failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            {}
          end

          def list(path)
            res = @transport.request('GET', "#{envd_base}/files/list?path=#{encode(path)}", headers: auth_headers)
            raise FileNotFoundError, "Directory not found: #{path}" if res[:status] == 404
            raise Error, "envd file list failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            JSON.parse(res[:body], symbolize_names: true)
          end

          def remove(path)
            res = @transport.request('DELETE', file_url(path), headers: auth_headers)
            return nil if res[:ok] || res[:status] == 404

            raise Error, "envd file remove failed (HTTP #{res[:status]}): #{res[:body]}"
          end

          private

          def fetch_file(path, norm)
            timeout = Dispatch.pick_opt(norm, :requestTimeoutMs, :request_timeout_ms, default: 60_000)
            res = @transport.request('GET', file_url(path), headers: auth_headers, timeout:)
            raise FileNotFoundError, "File not found: #{path}" if res[:status] == 404
            raise Error, "envd file read failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            res
          end

          def envd_base = "https://#{@sandbox.get_host(ENVD_PORT)}"
          def file_url(path) = "#{envd_base}/files?path=#{encode(path)}"
          def encode(val) = Molecule::HTTP.encode(val)

          def auth_headers
            token = @sandbox.envd_access_token
            token.to_s.empty? ? {} : { 'X-Access-Token' => token }
          end
        end

        # envd command execution wrapper for HttpSandbox.
        class HttpCommands
          ENVD_PORT = 49_983

          def initialize(sandbox, transport)
            @sandbox = sandbox
            @transport = transport
          end

          def run(cmd, opts = {})
            norm = Dispatch.normalize_hash(opts)
            payload = build_payload(cmd, norm)
            timeout = Dispatch.pick_opt(norm, :timeoutMs, :timeout_ms, default: 60_000)
            res = @transport.request('POST', "#{envd_base}/commands/run", headers: auth_headers, body: payload,
                                                                          timeout:)
            raise Error, "envd command failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            parsed = parse_result(res[:body])
            norm[:background] ? build_handle(parsed) : finish_inline(parsed)
          end

          private

          def envd_base = "https://#{@sandbox.get_host(ENVD_PORT)}"

          def auth_headers
            headers = { 'Content-Type' => 'application/json' }
            token = @sandbox.envd_access_token
            headers['X-Access-Token'] = token unless token.to_s.empty?
            headers
          end

          def build_payload(cmd, norm)
            payload = { cmd: }
            payload[:cwd] = norm[:cwd] if norm[:cwd]
            payload[:envs] = norm[:envs] if norm[:envs]
            payload[:background] = true if norm[:background]
            payload[:stdin] = true if norm[:stdin]
            payload
          end

          def parse_result(body)
            data = JSON.parse(body, symbolize_names: true)
            {
              pid: data[:pid] || 1,
              stdout: data[:stdout].to_s,
              stderr: data[:stderr].to_s,
              exitCode: (data[:exitCode] || data[:exit_code] || 0).to_i
            }
          rescue JSON::ParserError
            { pid: 1, stdout: body.to_s, stderr: '', exitCode: 0 }
          end

          def finish_inline(parsed)
            result = { stdout: parsed[:stdout], stderr: parsed[:stderr], exitCode: parsed[:exitCode] }
            raise CommandExitError, result unless result[:exitCode].zero?

            result
          end

          def build_handle(parsed)
            result = { stdout: parsed[:stdout], stderr: parsed[:stderr], exitCode: parsed[:exitCode] }
            {
              pid: parsed[:pid], stdout: result[:stdout], stderr: result[:stderr], exitCode: result[:exitCode],
              wait: -> { result[:exitCode].zero? ? result : raise(CommandExitError, result) },
              sendStdin: ->(_data) {}, kill: -> { true }
            }
          end
        end

        # Live E2B sandbox backed by HttpClient / envd HTTP transport.
        class HttpSandbox
          ENVD_PORT = 49_983

          attr_reader :sandbox_id, :sandbox_domain, :envd_access_token, :envd_version, :files, :commands

          def initialize(attrs, client:, transport:)
            @sandbox_id = Dispatch.read_attr(attrs, :sandboxId, :sandboxID, :sandbox_id).to_s
            @sandbox_domain = (Dispatch.read_attr(attrs, :sandboxDomain, :domain) || client.domain).to_s
            @envd_access_token = Dispatch.read_attr(attrs, :envdAccessToken, :envd_access_token)
            @envd_version = Dispatch.read_attr(attrs, :envdVersion, :envd_version) || '0.4.0'
            @client = client
            @transport = transport
            @files = HttpFiles.new(self, transport)
            @commands = HttpCommands.new(self, transport)
          end

          def get_host(port) = "#{port}-#{@sandbox_id}.#{@sandbox_domain}"

          def read_descriptor
            JSON.generate(
              sandboxId: @sandbox_id, sandboxDomain: @sandbox_domain,
              envdAccessToken: @envd_access_token, envdVersion: @envd_version
            )
          end

          def download_url(path, opts = {})
            norm = Dispatch.normalize_hash(opts)
            exp_sec = Dispatch.pick_opt(norm, :useSignatureExpiration, :use_signature_expiration)
            base = "https://#{get_host(ENVD_PORT)}/files?path=#{Molecule::HTTP.encode(path)}"
            return base if @envd_access_token.to_s.empty? && exp_sec.nil?
            raise Error, 'Signature expiration requires a secured sandbox' if @envd_access_token.to_s.empty?

            signed_download_url(base, path, exp_sec)
          end

          def update_timeout(duration_ms) = @client.update_timeout(@sandbox_id, duration_ms)
          alias set_timeout update_timeout

          def kill? = @client.kill?(@sandbox_id)
          alias kill kill?

          def pause? = @client.pause?(@sandbox_id)
          alias pause pause?

          def running? = @client.running?(@sandbox_id)
          def update_network(opts) = @client.update_network(@sandbox_id, opts)

          private

          def signed_download_url(base, path, exp_sec)
            expiration = exp_sec ? Time.now.to_i + exp_sec.to_i : nil
            suffix = expiration ? ":#{expiration}" : ''
            raw = "#{path}:read::#{@envd_access_token}#{suffix}"
            sig = "v1_#{Digest::SHA256.base64digest(raw).delete('=')}"
            url = "#{base}&signature=#{Molecule::HTTP.encode(sig)}"
            expiration ? "#{url}&signature_expiration=#{expiration}" : url
          end
        end
      end
    end
  end
end
