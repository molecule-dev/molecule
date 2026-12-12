# frozen_string_literal: true

require 'base64'
require 'json'
require_relative '../core/part2_bridge'
require_relative '../core/utilities_redaction'
require_relative 'local'

module Molecule
  module Core
    module AiTools
      module Backends
        # Embedded Node helper scripts for bounded sandbox file/command batching.
        module SandboxFileScripts
          MAX_ENVELOPE = 24_000
          WRITE_MARK = "MOL_FILE_WRITTEN\n"
          NO_WRITE_MARK = "MOL_FILE_NOT_WRITTEN\n"
          REFUSED_MARK = "MOL_FILE_REFUSED\n"
          OLD_LIMIT = MAX_ENVELOPE - 2_000

          READ_SCRIPT = [
            "const fs=require('fs'),cp=require('child_process');const p=process.argv[1],root=process.argv[2];",
            "let realPath='';if(root){const r=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});",
            'realPath=(r.status===0?r.stdout:p).trim()}let out={realPath};',
            "if(!root||!realPath||realPath===root||realPath.startsWith(root==='/'?'/':root+'/')){",
            "try{if(fs.statSync(p).size<=24000){const content=fs.readFileSync(p,'utf8');",
            'if(content.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,content}))<=24000)',
            "out={realPath,content}}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')out.content=null;",
            '/* other errors use the native API */}}process.stdout.write(JSON.stringify(out))'
          ].join.freeze

          WRITE_SCRIPT = [
            "const fs=require('fs'),cp=require('child_process'),path=require('path');",
            "const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));",
            "try{fs.mkdirSync(path.dirname(r.path),{recursive:true});fs.writeFileSync(r.path,r.content,'utf8')}",
            "catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(1)}",
            "process.stdout.write('MOL_FILE_WRITTEN\\n');",
            "const c=cp.spawnSync('sh',['-c',r.command],",
            "{cwd:path.dirname(r.path),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});",
            "process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))"
          ].join.freeze

          REPLACE_SCRIPT = [
            "const fs=require('fs'),cp=require('child_process'),path=require('path');",
            "const r=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));",
            "const p=r.path,root=r.root;let realPath='';if(root){",
            "const x=cp.spawnSync('readlink',['-f',p],{encoding:'utf8'});realPath=(x.status===0?x.stdout:p).trim()}",
            "if(root&&realPath&&realPath!==root&&!realPath.startsWith(root==='/'?'/':root+'/')){",
            "process.stdout.write('MOL_FILE_REFUSED\\n'+JSON.stringify({realPath}));process.exit(0)}",
            "let old;try{if(fs.statSync(p).size<=#{OLD_LIMIT}){const t=fs.readFileSync(p,'utf8');",
            "if(t.charCodeAt(0)!==65279&&Buffer.byteLength(JSON.stringify({realPath,oldContent:t}))<=#{OLD_LIMIT})",
            "old=t}}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')old=null}",
            "if(old===undefined){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(0)}",
            "try{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,r.content,'utf8')}",
            "catch(e){process.stdout.write('MOL_FILE_NOT_WRITTEN\\n');process.exit(1)}",
            "process.stdout.write('MOL_FILE_WRITTEN\\n'+JSON.stringify({realPath,oldContent:old})+'\\n');",
            "if(r.command){const c=cp.spawnSync('sh',['-c',r.command],",
            "{cwd:path.dirname(p),encoding:'utf8',timeout:15000,maxBuffer:10*1024*1024});",
            "process.stdout.write(JSON.stringify({stdout:c.stdout||'',stderr:c.stderr||'',exitCode:c.status??1}))}"
          ].join.freeze

          module_function

          def parse_check(text)
            check = JSON.parse(text)
            return nil unless check.is_a?(Hash) && check['stdout'].is_a?(String) &&
                              check['stderr'].is_a?(String) && check['exitCode'].is_a?(Numeric)

            { stdout: check['stdout'], stderr: check['stderr'], exitCode: check['exitCode'] }
          rescue JSON::ParserError
            nil
          end

          def encode_request(payload)
            encoded = Base64.strict_encode64(JSON.generate(payload))
            encoded.length > MAX_ENVELOPE ? nil : encoded
          end

          def parse_read_envelope(stdout)
            body = JSON.parse(stdout)
            return nil unless body.is_a?(Hash) && body['realPath'].is_a?(String)

            res = { realPath: body['realPath'] }
            if body.key?('content') && (body['content'].is_a?(String) || body['content'].nil?)
              res[:content] = body['content']
            end
            res
          rescue JSON::ParserError
            nil
          end

          def parse_refusal(stdout)
            body = JSON.parse(stdout[REFUSED_MARK.length..])
            body.is_a?(Hash) && body['realPath'].is_a?(String) ? { realPath: body['realPath'], refused: true } : nil
          rescue JSON::ParserError
            nil
          end

          def parse_acknowledged_replace(rest, command, err_msg)
            newline = rest.index("\n")
            head = parse_replace_head(newline ? rest[0...newline] : rest)
            raise StandardError, err_msg unless valid_replace_head?(head)

            check = command && !command.empty? && newline ? parse_check(rest[(newline + 1)..]) : nil
            { realPath: head['realPath'], oldContent: head['oldContent'], check: }
          end

          def valid_replace_head?(head)
            head.is_a?(Hash) && head['realPath'].is_a?(String) &&
              (head['oldContent'].is_a?(String) || head['oldContent'].nil?)
          end

          def parse_replace_head(json_text)
            parsed = JSON.parse(json_text)
            parsed.is_a?(Hash) ? parsed : nil
          rescue JSON::ParserError
            nil
          end
        end

        # Bounded file/command batcher attached to SandboxBackend, preserving native overrides.
        class SandboxFileOperationsHandler
          UNCERTAIN_WRITE_MSG = 'Sandbox file write returned no completion acknowledgement; ' \
                                'not retrying an uncertain write'
          NO_PREVIOUS_TEXT_MSG = 'Sandbox file write was acknowledged without its previous text; ' \
                                 'not retrying an uncertain write'

          def initialize(backend, native_read, native_write)
            @backend = backend
            @native_read = native_read
            @native_write = native_write
            @supported = false
          end

          def read_file_for_update(path, symlink_root = nil)
            quoted = UtilitiesRedaction.shell_quote(path)
            return fallback_real_path(quoted, symlink_root) if !path.start_with?('/') || read_overridden?

            parsed = SandboxFileScripts.parse_read_envelope(run_read_script(quoted, symlink_root)[:stdout])
            if parsed
              @supported = true
              return parsed
            end
            @supported = false
            fallback_real_path(quoted, symlink_root)
          end

          def write_file_and_check(path, content, command)
            return nil if !path.start_with?('/') || !@supported || write_overridden?

            request = SandboxFileScripts.encode_request({ path:, content:, command: })
            return nil unless request

            handle_write_result(run_node_script(SandboxFileScripts::WRITE_SCRIPT, request), path, command)
          end

          def replace_file_and_check(path, content, command, symlink_root = nil)
            return nil unless eligible_for_replace?(path)

            request = SandboxFileScripts.encode_request({ path:, content:, command:, root: symlink_root || '' })
            return nil unless request

            handle_replace_result(run_node_script(SandboxFileScripts::REPLACE_SCRIPT, request), command)
          end

          private

          def eligible_for_replace?(path)
            path.start_with?('/') && @supported && !read_overridden? && !write_overridden?
          end

          def read_overridden? = current_method_token(:read_file, :readFile) != @native_read
          def write_overridden? = current_method_token(:write_file, :writeFile) != @native_write

          def current_method_token(snake, camel)
            return Support.fetch_opt(@backend, snake, camel) if @backend.is_a?(Hash)
            return @backend.method(snake) if @backend.respond_to?(snake)

            @backend.respond_to?(camel) ? @backend.method(camel) : nil
          end

          def run_read_script(quoted_path, symlink_root)
            cmd = "node -e #{UtilitiesRedaction.shell_quote(SandboxFileScripts::READ_SCRIPT)} " \
                  "#{quoted_path} #{UtilitiesRedaction.shell_quote(symlink_root || '')}"
            BackendAdapter.run(@backend, cmd, { timeout: 5000 })
          end

          def run_node_script(script, request)
            cmd = "node -e #{UtilitiesRedaction.shell_quote(script)} #{UtilitiesRedaction.shell_quote(request)}"
            BackendAdapter.run(@backend, cmd, { cwd: BackendAdapter.project_root(@backend), timeout: 20_000 })
          end

          def fallback_real_path(quoted, symlink_root)
            return { realPath: '' } unless symlink_root && !symlink_root.empty?

            checked = BackendAdapter.run(@backend, "readlink -f #{quoted} 2>/dev/null || echo #{quoted}",
                                         { timeout: 5000 })
            { realPath: checked[:stdout].strip }
          end

          def handle_write_result(result, path, command)
            stdout = result[:stdout]
            unless stdout.start_with?(SandboxFileScripts::WRITE_MARK)
              return nil if not_written_or_no_node?(result)

              raise StandardError, UNCERTAIN_WRITE_MSG
            end
            SandboxFileScripts.parse_check(stdout[SandboxFileScripts::WRITE_MARK.length..]) ||
              rerun_check_only(path, command)
          end

          def rerun_check_only(path, command)
            idx = path.rindex('/')
            cwd = idx&.positive? ? path[0...idx] : '/'
            BackendAdapter.run(@backend, command, { cwd:, timeout: 15_000 })
          rescue StandardError
            { stdout: '', stderr: '', exitCode: 0 }
          end

          def handle_replace_result(result, command)
            stdout = result[:stdout]
            return SandboxFileScripts.parse_refusal(stdout) if stdout.start_with?(SandboxFileScripts::REFUSED_MARK)
            return handle_unmarked_replace(result) unless stdout.start_with?(SandboxFileScripts::WRITE_MARK)

            SandboxFileScripts.parse_acknowledged_replace(
              stdout[SandboxFileScripts::WRITE_MARK.length..], command, NO_PREVIOUS_TEXT_MSG
            )
          end

          def handle_unmarked_replace(result)
            return nil if result[:stdout].start_with?(SandboxFileScripts::NO_WRITE_MARK)

            if node_not_found?(result)
              @supported = false
              return nil
            end
            raise StandardError, UNCERTAIN_WRITE_MSG
          end

          def not_written_or_no_node?(result)
            result[:stdout].start_with?(SandboxFileScripts::NO_WRITE_MARK) || node_not_found?(result)
          end

          def node_not_found?(result)
            result[:exitCode] == 127 && /node.*not found/.match?(result[:stderr])
          end
        end

        # Factory for sandbox batched file operations mirroring `backends/sandbox-file-operations.ts`.
        module SandboxFileOperations
          class << self
            def sandbox_file_operations(backend)
              read_tok = method_token(backend, :read_file, :readFile)
              write_tok = method_token(backend, :write_file, :writeFile)
              SandboxFileOperationsHandler.new(backend, read_tok, write_tok)
            end

            private

            def method_token(backend, snake, camel)
              return Support.fetch_opt(backend, snake, camel) if backend.is_a?(Hash)
              return backend.method(snake) if backend.respond_to?(snake)

              backend.respond_to?(camel) ? backend.method(camel) : nil
            end
          end
        end
      end
    end
  end
end
