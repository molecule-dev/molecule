# frozen_string_literal: true

require_relative '../../secrets'
require_relative 'flyio/types'
require_relative 'flyio/utilities'
require_relative 'flyio/ids'
require_relative 'flyio/http_transport'
require_relative 'flyio/api'
require_relative 'flyio/egress'
require_relative 'flyio/flycast'
require_relative 'flyio/exec'
require_relative 'flyio/sigv4'
require_relative 'flyio/storage'
require_relative 'flyio/templates'
require_relative 'flyio/lifecycle'
require_relative 'flyio/reconciler'
require_relative 'flyio/destruction'
require_relative 'flyio/app_provisioning'
require_relative 'flyio/private_routes'
require_relative 'flyio/volume_provisioning'
require_relative 'flyio/machine_creation'
require_relative 'flyio/egress_probe'
require_relative 'flyio/machine_ops'
require_relative 'flyio/machine_updates'
require_relative 'flyio/import_transfer'
require_relative 'flyio/import_relay'
require_relative 'flyio/sandbox'
require_relative 'flyio/provider'

Molecule::Secrets.register_package('@molecule/api-code-sandbox-flyio')

module Molecule
  module Providers
    module CodeSandbox
      # Fly.io Machines (Firecracker microVM) code-sandbox provider and exported utilities.
      module Flyio
        DEFAULT_EGRESS_POLICY_NAME = Egress::DEFAULT_EGRESS_POLICY_NAME
        EGRESS_PROBE_EXIT_REACHED = Egress::EGRESS_PROBE_EXIT_REACHED
        EGRESS_PROBE_EXIT_BLOCKED = Egress::EGRESS_PROBE_EXIT_BLOCKED
        DEFAULT_EGRESS_PROBE_TARGETS = Egress::DEFAULT_EGRESS_PROBE_TARGETS

        FLYCAST_SUFFIX = Flycast::FLYCAST_SUFFIX
        PRIVATE_ROUTES_METADATA_SUFFIX = Flycast::PRIVATE_ROUTES_METADATA_SUFFIX
        DEFAULT_PRIVATE_IP_TYPE = Flycast::DEFAULT_PRIVATE_IP_TYPE

        FLY_EXEC_MAX_TIMEOUT_SECONDS = Exec::FLY_EXEC_MAX_TIMEOUT_SECONDS
        DIRECT_EXEC_BUDGET_SECONDS = Exec::DIRECT_EXEC_BUDGET_SECONDS
        LAUNCH_WAIT_SECONDS = Exec::LAUNCH_WAIT_SECONDS
        MAX_CAPTURED_OUTPUT_BYTES = Exec::MAX_CAPTURED_OUTPUT_BYTES
        FLY_EXEC_MAX_ARG_BYTES = Exec::FLY_EXEC_MAX_ARG_BYTES
        INDETERMINATE_EXIT_CODE = Exec::INDETERMINATE_EXIT_CODE

        DEFAULT_TEMPLATE_PREFIX = Storage::DEFAULT_TEMPLATE_PREFIX
        DEFAULT_TEMPLATE_REGION = Storage::DEFAULT_TEMPLATE_REGION
        MAX_PRESIGN_EXPIRY_SECONDS = Storage::MAX_PRESIGN_EXPIRY_SECONDS

        MAX_ARCHIVE_BYTES = Templates::MAX_ARCHIVE_BYTES
        DEFAULT_TRANSFER_TIMEOUT_MS = Templates::DEFAULT_TRANSFER_TIMEOUT_MS
        DEFAULT_PRESIGN_EXPIRY_SECONDS = Templates::DEFAULT_PRESIGN_EXPIRY_SECONDS
        LEASE_GRACE_MS = Templates::LEASE_GRACE_MS
        EXIT_ARCHIVE_TOO_LARGE = Templates::EXIT_ARCHIVE_TOO_LARGE
        EXIT_SETUID_SURVIVED = Templates::EXIT_SETUID_SURVIVED
        EXIT_TAR_FAILED = Templates::EXIT_TAR_FAILED
        TAR_CHANGED_MARKER = Templates::TAR_CHANGED_MARKER

        # Re-exported module-level helper delegates from all Flyio submodules.
        module Exports
          def shell_quote(...) = Utilities.shell_quote(...)
          def render_env_exports(...) = Utilities.render_env_exports(...)

          def to_sandbox_id(...) = Ids.to_sandbox_id(...)
          def parse_sandbox_id(...) = Ids.parse_sandbox_id(...)
          def app_name_namespace(...) = Ids.app_name_namespace(...)
          def app_name_for_project(...) = Ids.app_name_for_project(...)
          def map_machine_state(...) = Ids.map_machine_state(...)
          def failed_state?(...) = Ids.failed_state?(...)
          def volume_name_stem(...) = Ids.volume_name_stem(...)
          def volume_name(...) = Ids.volume_name(...)
          def workspace_volume_name(...) = Ids.workspace_volume_name(...)

          def retryable_status?(...) = Api.retryable_status?(...)
          def retry_delay_ms(...) = Api.retry_delay_ms(...)
          def normalize_api_url(...) = Api.normalize_api_url(...)
          def reset_fly_pacer_for_tests = Api.reset_fly_pacer_for_tests

          def format_egress_probe_target(...) = Egress.format_egress_probe_target(...)
          def parse_egress_probe_targets(...) = Egress.parse_egress_probe_targets(...)
          def parse_egress_allowed_ports(...) = Egress.parse_egress_allowed_ports(...)
          def build_egress_probe_command(...) = Egress.build_egress_probe_command(...)
          def describe_public_reach(...) = Egress.describe_public_reach(...)
          def unexpected_policy_ports(...) = Egress.unexpected_policy_ports(...)
          def verdict_for_probe_exit(...) = Egress.verdict_for_probe_exit(...)
          def extract_policy_id(...) = Egress.extract_policy_id(...)
          def extract_policy_ports(...) = Egress.extract_policy_ports(...)

          def flycast_host(...) = Flycast.flycast_host(...)
          def parse_private_services(...) = Flycast.parse_private_services(...)
          def merge_egress_ports(...) = Flycast.merge_egress_ports(...)
          def encode_private_routes(...) = Flycast.encode_private_routes(...)
          def decode_private_routes(...) = Flycast.decode_private_routes(...)
          def assert_private_routes_for_env(...) = Flycast.assert_private_routes_for_env(...)

          def to_exec_result(...) = Exec.to_exec_result(...)
          def build_script(...) = Exec.build_script(...)
          def exec_command(...) = Exec.exec_command(...)

          def resolve_template_storage(...) = Storage.resolve_template_storage(...)
          def create_template_store(...) = Storage.create_template_store(...)

          def assert_template_id(...) = Templates.assert_template_id(...)
          def assert_capture_path(...) = Templates.assert_capture_path(...)
          def archive_member(...) = Templates.archive_member(...)
          def manifest_key(...) = Templates.manifest_key(...)
          def archive_key(...) = Templates.archive_key(...)
          def lease_key(...) = Templates.lease_key(...)
          def template_ref(...) = Templates.template_ref(...)
          def require_store(...) = Templates.require_store(...)
          def build_capture_command(...) = Templates.build_capture_command(...)
          def build_restore_command(...) = Templates.build_restore_command(...)
          def live_lease?(...) = Templates.live_lease?(...)
          def read_template(...) = Templates.read_template(...)
          def get_template(...) = Templates.get_template(...)
          def list_templates(...) = Templates.list_templates(...)
          def commit_template(...) = Templates.commit_template(...)
          def remove_template(...) = Templates.remove_template(...)
          def delete_template(...) = Templates.delete_template(...)
          def acquire_restore_lease(...) = Templates.acquire_restore_lease(...)
          def release_restore_lease(...) = Templates.release_restore_lease(...)

          def transient_exec_precondition?(...) = MachineOps.transient_exec_precondition?(...)
          def machine_warming_up?(...) = MachineOps.machine_warming_up?(...)
        end

        extend Exports

        @provider_mutex = Mutex.new
        @provider = nil

        class << self
          def create_provider(config = {}, client: nil, store: :unset, **)
            Provider.new(config, client:, store:, **)
          end

          def new(config = {}, client: nil, store: :unset, **)
            Provider.new(config, client:, store:, **)
          end

          def provider
            @provider_mutex.synchronize { @provider ||= create_provider }
          end

          def reset_provider!
            @provider_mutex.synchronize { @provider = nil }
          end
        end
      end
    end
  end
end
