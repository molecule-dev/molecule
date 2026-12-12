# frozen_string_literal: true

require 'json'
require_relative '../../../http'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Directory entry returned by HttpFilesystem#readdir.
        class HttpDirent
          attr_reader :name

          def initialize(entry)
            @name = Dispatch.read_attr(entry, :name).to_s
            type = Dispatch.read_attr(entry, :type).to_s
            is_dir = Dispatch.read_attr(entry, :isDir, :is_dir, :isDirectory)
            @directory = is_dir == true || %w[directory dir].include?(type)
          end

          def directory? = @directory
        end

        # HTTP Filesystem API wrapper for a single Fly Sprite.
        class HttpFilesystem
          def initialize(client, sprite_name, working_dir = '/')
            @client = client
            @sprite_name = sprite_name
            @working_dir = working_dir || '/'
          end

          def read_file(path, encoding = 'utf8')
            res = @client.raw('GET', fs_url('/read', path:))
            raise_fs_error(res, path, 'read') unless res[:ok]

            encoding.to_s == 'utf8' ? res[:body].dup.force_encoding(Encoding::UTF_8) : res[:body].b
          end

          def write_file(path, data)
            bytes = data.is_a?(String) ? data.b : data.to_s.b
            res = @client.raw('PUT', fs_url('/write', path:, mkdirParents: 'true'),
                              headers: { 'Content-Type' => 'application/octet-stream' }, body: bytes)
            raise_fs_error(res, path, 'write') unless res[:ok]

            nil
          end

          def readdir(path, options = {})
            res = @client.raw('GET', fs_url('/list', path:))
            raise_fs_error(res, path, 'readdir') unless res[:ok]

            entries = parse_entries(res[:body])
            with_types = Dispatch.pick_opt(Dispatch.normalize_hash(options), :withFileTypes, :with_file_types)
            with_types ? entries.map { |entry| HttpDirent.new(entry) } : entries.map { |entry| entry[:name] }
          end

          def rm(path)
            res = @client.raw('DELETE', fs_url('/delete', path:))
            raise_fs_error(res, path, 'rm') unless res[:ok]

            nil
          end

          private

          def fs_url(endpoint, **params)
            base = "/v1/sprites/#{@client.encode(@sprite_name)}/fs#{endpoint}"
            query = params.merge(workingDir: @working_dir).map { |k, v| "#{@client.encode(k)}=#{@client.encode(v)}" }
            "#{base}?#{query.join('&')}"
          end

          def parse_entries(body)
            data = JSON.parse(body, symbolize_names: true)
            data.is_a?(Hash) ? Array(data[:entries]) : Array(data)
          rescue JSON::ParserError
            []
          end

          def raise_fs_error(res, path, syscall)
            prefix = res[:status] == 404 ? 'ENOENT: ' : ''
            raise APIError.new("#{prefix}#{syscall} failed for #{path} (status #{res[:status]}): #{res[:body]}",
                               status_code: res[:status])
          end
        end

        # Wire encoding/decoding helpers for HttpSprite exec, policies, and services.
        module HttpSpriteCodec
          module_function

          def parse_exec_body(body)
            parsed = JSON.parse(body, symbolize_names: true)
            return project_exec_json(parsed) if parsed.is_a?(Hash)

            decode_framed_exec(body.b)
          rescue JSON::ParserError
            decode_framed_exec(body.b)
          end

          def project_exec_json(parsed)
            {
              stdout: parsed[:stdout].to_s, stderr: parsed[:stderr].to_s,
              exitCode: (parsed[:exitCode] || parsed[:exit_code] || 0).to_i
            }
          end

          def decode_framed_exec(bytes)
            return { stdout: '', stderr: '', exitCode: 0 } if bytes.empty?

            exit_code, payload = strip_exit_frame(bytes)
            split_framed_stream(payload, exit_code)
          end

          def strip_exit_frame(bytes)
            return [bytes.getbyte(-1), bytes.byteslice(0...-2)] if bytes.bytesize >= 2 && bytes.getbyte(-2) == 3

            [0, bytes]
          end

          def split_framed_stream(payload, exit_code)
            stream = payload.getbyte(0)
            slice = [1, 2].include?(stream) ? payload.byteslice(1..).to_s : payload
            content = slice.dup.force_encoding(Encoding::UTF_8)
            { stdout: stream == 2 ? '' : content, stderr: stream == 2 ? content : '', exitCode: exit_code }
          end

          def resources_payload(policy)
            mem = Dispatch.normalize_hash(Dispatch.normalize_hash(policy)[:memory])
            return {} if mem.empty?

            out = {}
            limit = Dispatch.pick_opt(mem, :limitMB, :limit_mb)
            out[:limit_mb] = limit unless limit.nil?
            out[:autoscale] = mem[:autoscale] if mem.key?(:autoscale)
            { memory: out }
          end

          def project_service(data)
            {
              name: data[:name], cmd: data[:cmd], args: Array(data[:args]),
              env: data[:env], dir: data[:dir], httpPort: data[:http_port] || data[:httpPort]
            }
          end

          def service_payload(config)
            norm = Dispatch.normalize_hash(config)
            body = { cmd: norm[:cmd] }
            %i[args env dir].each { |k| body[k] = norm[k] unless norm[k].nil? }
            port = Dispatch.pick_opt(norm, :httpPort, :http_port)
            body[:http_port] = port unless port.nil?
            body
          end

          def parse_ndjson(body)
            body.to_s.split("\n").filter_map do |line|
              trimmed = line.strip
              JSON.parse(trimmed, symbolize_names: true) unless trimmed.empty?
            rescue JSON::ParserError
              nil
            end
          end
        end

        # Live Fly Sprite handle backed by the Sprites REST API.
        class HttpSprite
          attr_reader :name, :url, :status, :created_at

          def initialize(client, info)
            @client = client
            @name = Dispatch.read_attr(info, :name).to_s
            @url = Dispatch.read_attr(info, :url).to_s
            @status = Dispatch.read_attr(info, :status)
            @created_at = Dispatch.read_attr(info, :createdAt, :created_at)
          end

          def filesystem(working_dir = '/') = HttpFilesystem.new(@client, @name, working_dir)

          def exec_file(file, args = [], options = {})
            norm = Dispatch.normalize_hash(options)
            timeout = Dispatch.pick_opt(norm, :timeout, :timeoutMs, default: @client.timeout_ms)
            res = @client.raw('POST', build_exec_path(file, args, norm), timeout:)
            assert_ok!(res, 'execute command')
            finalize_exec_result(HttpSpriteCodec.parse_exec_body(res[:body]))
          end

          def update_network_policy(policy)
            res = @client.raw('POST', "#{sprite_path}/policy/network", body: policy)
            assert_ok!(res, 'update network policy', allow_no_content: true)
          end

          def update_resources_policy(policy)
            res = @client.raw('POST', "#{sprite_path}/policy/resources",
                              body: HttpSpriteCodec.resources_payload(policy))
            assert_ok!(res, 'update resources policy', allow_no_content: true)
          end

          def get_service(service_name)
            res = @client.raw('GET', "#{sprite_path}/services/#{@client.encode(service_name)}")
            raise APIError.new("Service not found: #{res[:body]}", status_code: 404) if res[:status] == 404

            assert_ok!(res, 'get service')
            HttpSpriteCodec.project_service(JSON.parse(res[:body], symbolize_names: true))
          end

          def create_service(service_name, config, duration = nil)
            suffix = duration ? "?duration=#{@client.encode(duration)}" : ''
            res = @client.raw('PUT', "#{sprite_path}/services/#{@client.encode(service_name)}#{suffix}",
                              body: HttpSpriteCodec.service_payload(config))
            assert_ok!(res, 'create service')
            HttpSpriteCodec.parse_ndjson(res[:body])
          end

          def stop_service(service_name, timeout = nil)
            suffix = timeout ? "?timeout=#{@client.encode(timeout)}" : ''
            res = @client.raw('POST', "#{sprite_path}/services/#{@client.encode(service_name)}/stop#{suffix}")
            assert_ok!(res, 'stop service')
            HttpSpriteCodec.parse_ndjson(res[:body])
          end

          def delete_service(service_name)
            res = @client.raw('DELETE', "#{sprite_path}/services/#{@client.encode(service_name)}")
            assert_ok!(res, 'delete service', allow_no_content: true)
          end

          private

          def sprite_path = "/v1/sprites/#{@client.encode(@name)}"

          def assert_ok!(res, action, allow_no_content: false)
            return nil if res[:ok] || (allow_no_content && res[:status] == 204)

            raise APIError.new("Failed to #{action} (status #{res[:status]}): #{res[:body]}",
                               status_code: res[:status])
          end

          def build_exec_path(file, args, norm)
            params = ([file] + Array(args)).map { |arg| "cmd=#{@client.encode(arg)}" }
            params << "path=#{@client.encode(file)}"
            params << "dir=#{@client.encode(norm[:cwd])}" if norm[:cwd]
            (norm[:env] || {}).each { |k, v| params << "env=#{@client.encode("#{k}=#{v}")}" }
            "#{sprite_path}/exec?#{params.join('&')}"
          end

          def finalize_exec_result(result)
            return result if result[:exitCode].zero?

            raise ExecError.new("Command failed with exit code #{result[:exitCode]}", result)
          end
        end
      end
    end
  end
end
