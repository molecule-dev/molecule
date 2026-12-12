# frozen_string_literal: true

require_relative 'api'
require_relative 'exec'
require_relative 'flycast'
require_relative 'templates'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Builds Machine config payloads and attaches requested volumes for create().
        module MachineConfigBuilder
          private

          def build_machine_metadata(private_routes, config, attempt_id)
            metadata = {
              "#{@metadata_prefix}.projectId" => Support.fetch_opt(config, :projectId, :project_id).to_s,
              "#{@metadata_prefix}.managed" => 'true',
              "#{@metadata_prefix}.createAttempt" => attempt_id
            }
            add_optional_metadata!(metadata, private_routes, config)
            merge_caller_labels(metadata, Support.fetch_opt(config, :labels))
          end

          def add_optional_metadata!(metadata, private_routes, config)
            unless private_routes.empty?
              metadata["#{@metadata_prefix}.#{Flycast::PRIVATE_ROUTES_METADATA_SUFFIX}"] =
                Flycast.encode_private_routes(private_routes)
            end
            tpl_id = Support.fetch_opt(config, :templateId, :template_id)
            metadata["#{@metadata_prefix}.templateId"] = tpl_id if tpl_id
          end

          def merge_caller_labels(metadata, labels)
            return metadata unless labels.is_a?(Hash)

            labels.each do |key, value|
              key_s = key.to_s
              metadata[key_s] = value.to_s unless metadata.key?(key_s)
            end
            metadata
          end

          def build_machine_config(app, private_routes, config, attempt)
            metadata = build_machine_metadata(private_routes, config, attempt[:attemptId])
            machine_config = base_machine_config(config, metadata)
            attach_volume_if_requested(app, config, attempt, metadata, machine_config)
            idle = Support.fetch_opt(config, :idleAction, :idle_action)
            service = idle ? preview_service(idle) : preview_service
            machine_config[:services] = [service] if service
            machine_config
          end

          def base_machine_config(config, metadata)
            mc = { image: resolve_image(config), metadata:,
                   guest: build_guest_config(Support.fetch_opt(config, :resources)),
                   restart: { policy: Support.fetch_opt(config, :restartPolicy, :restart_policy) || 'no' },
                   auto_destroy: false }
            env_map = Support.fetch_opt(config, :env)
            mc[:env] = env_map unless env_map.nil?
            cmd = Support.fetch_opt(config, :command)
            mc[:init] = { exec: cmd.dup } if cmd.is_a?(Array) && !cmd.empty?
            mc
          end

          def resolve_image(config)
            Support.fetch_opt(config, :image) || cfg(:baseImage, :base_image) ||
              @env['FLY_SANDBOX_IMAGE'] || ProviderConfig::DEFAULT_IMAGE
          end

          def build_guest_config(resources)
            { cpus: guest_field(resources, :cpu, :defaultCpu, :default_cpu, 1),
              cpu_kind: guest_field(resources, :cpuKind, :defaultCpuKind, :default_cpu_kind, 'shared'),
              memory_mb: guest_field(resources, :memoryMB, :defaultMemoryMB, :default_memory_mb, 1024) }
          end

          def guest_field(resources, res_key, cfg_camel, cfg_snake, fallback)
            res_val = resources && Support.fetch_opt(resources, res_key)
            res_val || cfg(cfg_camel, cfg_snake) || fallback
          end

          def attach_volume_if_requested(app, config, attempt, metadata, machine_config)
            vol_name = Support.fetch_opt(config, :volumeName, :volume_name)
            return unless vol_name

            metadata["#{@metadata_prefix}.volumeName"] = vol_name
            vol = ensure_volume(app, Support.fetch_opt(config, :projectId, :project_id), vol_name, attempt,
                                volume_options_for_create(config, machine_config))
            mount_path = Support.fetch_opt(config, :volumeMountPath, :volume_mount_path) || ProviderConfig::WORKSPACE_PATH
            machine_config[:mounts] = [{ volume: vol[:id], path: mount_path }]
          end

          def volume_options_for_create(config, machine_config)
            res = Support.fetch_opt(config, :resources)
            disk_mb = res && Support.fetch_opt(res, :diskMB, :disk_mb)
            size_gb = if disk_mb
                        [(disk_mb.to_f / 1024.0).ceil,
                         1].max
                      else
                        cfg(:defaultVolumeGB, :default_volume_gb) || 10
                      end
            { size_gb:, compute: machine_config[:guest], region: region(Support.fetch_opt(config, :region)) }
          end
        end

        # Lease-tracked template restore into a freshly started Fly Machine.
        module TemplateRestore
          private

          def restore_template(app, machine_id, template_id, manifest, owner)
            ctx = template_context
            store = Templates.require_store(ctx)
            lease_id = "#{machine_id}-#{Support.now_ms(@now).to_s(36)}".gsub(/[^A-Za-z0-9_.-]/, '_')
            lease = nil
            wait_for_started(app, machine_id, owner)
            lease = Templates.acquire_restore_lease(ctx, template_id, lease_id)
            execute_template_restore!({ app:, machine_id:, template_id:, manifest:, owner: }, ctx, store)
          ensure
            Templates.release_restore_lease(ctx, lease) if lease
          end

          def execute_template_restore!(target, ctx, store)
            cmd = build_template_restore_cmd(target, ctx, store)
            runner = raw_exec(target[:app], target[:machine_id], target[:owner])
            result = Exec.exec_command(runner, cmd, { cwd: '/', timeout: ctx[:transferTimeoutMs] }, '/',
                                       sleeper: @client.sleeper, now: @now, logger: @logger)
            raise_restore_failed!(target, result) unless result[:exitCode].zero?
          end

          def build_template_restore_cmd(target, ctx, store)
            url = store.presign_get(Templates.archive_key(store, target[:template_id]), ctx[:presignExpirySeconds])
            Templates.build_restore_command(target[:manifest][:capturePaths], url)
          end

          def raise_restore_failed!(target, result)
            output = result[:stderr].to_s[0, 500]
            output = result[:stdout].to_s[0, 500] if output.empty?
            raise Support.translate(
              'codeSandbox.flyio.error.templateRestoreFailed',
              { templateId: target[:template_id], machineId: target[:machine_id],
                exitCode: result[:exitCode].to_s, output: },
              default: 'Restoring template "{{templateId}}" into Fly Machine {{machineId}} failed ' \
                       '(exit {{exitCode}}): {{output}}'
            )
          end
        end

        # Machine creation dispatch, ambiguous-response reconciliation, and template restore.
        module MachineCreation
          include MachineConfigBuilder
          include TemplateRestore

          MACHINE_CREATE_ATTEMPTS = 6
          MACHINE_CREATE_RETRY_STATUSES = [400, 404, 412].freeze

          private

          def create_in_app(app, private_routes, config, manifest, attempt)
            machine_config = build_machine_config(app, private_routes, config, attempt)
            journal_adapter&.record_machine_create_outcome(attempt[:attemptId], attempt[:generation], 'pending')
            machine, lost = dispatch_machine_create(app, config, machine_config, attempt)
            unless lost
              journal_adapter&.record_machine_provenance(attempt[:attemptId], attempt[:generation],
                                                         machine[:id])
            end
            boot_created_machine(app, machine[:id], config, manifest, attempt)
          end

          def dispatch_machine_create(app, config, machine_config, attempt)
            state = { lost: false }
            req = machine_create_request(app, config, machine_config, attempt, state)
            machine = request_for_attempt(attempt, "/apps/#{app}/machines", req)
            raise_missing_machine_id!(app) unless machine&.dig(:id)

            [machine, state[:lost]]
          rescue StandardError => e
            handle_machine_create_failure(app, attempt, e)
            raise
          end

          def machine_create_request(app, config, machine_config, attempt, state)
            {
              method: 'POST',
              body: { name: attempt[:attemptId], region: region(Support.fetch_opt(config, :region)),
                      config: machine_config },
              attempts: MACHINE_CREATE_ATTEMPTS, retry_statuses: MACHINE_CREATE_RETRY_STATUSES,
              retry_when: ->(err) { retryable_machine_create_error?(err) },
              reconcile: ->(err) { reconcile_ambiguous_machine(app, attempt, state, err) }
            }
          end

          def retryable_machine_create_error?(error)
            return /volume not found/i.match?(error.body) if error.status == 400
            return true unless error.status == 412

            /volume already claimed by machine/i.match?(error.body) || /volume_placement_capacity/i.match?(error.body)
          end

          def reconcile_ambiguous_machine(app, attempt, state, error)
            return nil if error.status == 429 || error.status.between?(400, 499)

            state[:lost] = true
            journal_adapter&.record_machine_create_outcome(attempt[:attemptId], attempt[:generation], 'unknown')
            find_reconciled_machine!(app, attempt, error)
          end

          def find_reconciled_machine!(app, attempt, error)
            (1..VolumeProvisioning::CREATE_RECONCILE_ATTEMPTS).each do |lookup|
              existing = lookup_attempt_machine(app, attempt)
              if existing
                journal_adapter&.record_machine_observation(attempt[:attemptId], attempt[:generation], existing[:id])
                return existing
              end
              @client.sleep(Api.retry_delay_ms(lookup)) if lookup < VolumeProvisioning::CREATE_RECONCILE_ATTEMPTS
            end
            raise CausedError.new("Fly Machine create \"#{attempt[:attemptId]}\" in app \"#{app}\" " \
                                  'has an unknown outcome; refusing to replay it', cause: error)
          end

          def lookup_attempt_machine(app, attempt)
            machines = @client.request("/apps/#{app}/machines", null_on: [404], signal: attempt[:signal])
            meta_key = :"#{@metadata_prefix}.createAttempt"
            Array(machines).find do |c|
              c[:name] == attempt[:attemptId] || c.dig(:config, :metadata, meta_key) == attempt[:attemptId]
            end
          end

          def handle_machine_create_failure(app, attempt, error)
            Support.check_aborted!(attempt[:signal])
            return unless error.is_a?(FlyApiError) && error.method.upcase == 'POST' &&
                          error.path == "/apps/#{app}/machines" && error.status.between?(400, 499)

            journal_adapter&.mark_machine_create_failed(attempt[:attemptId], attempt[:generation])
          rescue StandardError => e
            Support.log(@logger, :warn, 'Could not record a definitive Fly Machine-create rejection',
                        { app:, createAttemptId: attempt[:attemptId], error: e })
          end

          def raise_missing_machine_id!(app)
            raise Support.translate('codeSandbox.flyio.error.createFailed', { app: },
                                    default: 'Fly Machine creation in app "{{app}}" returned no Machine id.')
          end

          def boot_created_machine(app, machine_id, config, manifest, attempt)
            tpl_id = Support.fetch_opt(config, :templateId, :template_id)
            if manifest && tpl_id
              restore_template(app, machine_id, tpl_id, manifest, attempt)
            else
              wait_for_started(app, machine_id, attempt)
            end
            build_sandbox(app, machine_id, 'running')
          end
        end
      end
    end
  end
end
