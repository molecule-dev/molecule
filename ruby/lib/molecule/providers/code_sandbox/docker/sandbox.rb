# frozen_string_literal: true

require_relative 'archive'
require_relative 'hibernate'
require_relative 'inspect'
require_relative 'sandbox_files'
require_relative 'spawn_handle'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Live Docker container handle implementing the Molecule Sandbox interface.
        class Sandbox
          START_TIMEOUT_MS = SandboxExec::START_TIMEOUT_MS

          attr_reader :id, :preview_url
          attr_accessor :status

          def initialize(provider:, container_id:, project_id: '', initial_status: 'stopped')
            @provider = provider
            @id = container_id
            @project_id = project_id
            @status = initial_status
            @preview_url = get_preview_url(5173)
          end

          def start
            @provider.docker_api("/containers/#{@id}/start", 'POST', nil, timeout_ms: START_TIMEOUT_MS)
            @status = 'running'
            nil
          end

          def stop
            @provider.docker_api("/containers/#{@id}/stop", 'POST')
            @status = 'stopped'
            nil
          end

          def sleep
            @provider.docker_api("/containers/#{@id}/stop", 'POST')
            @status = 'sleeping'
            nil
          end

          def wake
            @provider.docker_api("/containers/#{@id}/start", 'POST', nil, timeout_ms: START_TIMEOUT_MS)
            @status = 'running'
            nil
          end

          def exec(command, opts = nil)
            SandboxExec.run_exec(@provider, @id, command, opts)
          end

          def spawn(command, opts = nil)
            pty = Support.fetch_key(opts, :pty)
            tty = !pty.nil? && pty != false
            created = @provider.docker_api("/containers/#{@id}/exec", 'POST',
                                           SandboxExec.spawn_exec_body(command, opts, tty))
            exec_id = Support.fetch_key(created, :Id)
            socket = @provider.docker_exec_upgrade(exec_id, tty:)
            SpawnHandle.new(provider: @provider, container_id: @id, exec_id:, socket:, tty:)
          end

          def read_file(path) = SandboxFiles.read_file(self, path)
          def write_file(path, content) = SandboxFiles.write_file(self, path, content)
          def read_dir(path) = SandboxFiles.read_dir(self, path)
          def delete_file(path) = SandboxFiles.delete_file(self, path)

          def get_preview_url(port = nil)
            @provider.preview_url_template.gsub('{port}', (port || 5173).to_s)
          end

          def hibernate
            outcome = Hibernate.hibernate_container(@provider.hibernate_context, @id)
            @status = 'sleeping'
            outcome
          end

          def resume
            outcome = Hibernate.resume_container(@provider.hibernate_context, @id)
            @status = 'running'
            outcome
          end

          def update_resources(resources)
            Inspect.update_container_resources(@provider.inspect_context, @id, resources)
          end

          alias set_resources update_resources

          def export_files(path)
            Archive.export_container_files(@provider.archive_context, @id, path)
          end

          def import_files(path, archive)
            Archive.import_container_files(@provider.archive_context, @id, path, archive)
            SandboxFiles.chown_imported_tree(@provider, @id, path)
            nil
          end

          def on_file_change(_callback = nil, &)
            state = { active: true }
            -> { state[:active] = false }
          end
        end
      end
    end
  end
end
