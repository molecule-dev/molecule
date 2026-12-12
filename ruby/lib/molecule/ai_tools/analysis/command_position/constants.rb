# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Static lookup tables and regex patterns for shell command-position parsing.
          module Constants
            GROUPING = ['(', ')', '{', '}'].to_set.freeze
            REDIRECT_WORD = /\A(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)(?:&?\d+|-|[^\s;&|()<>]*)?\z/
            REDIRECT_OPERATOR = /\A(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)\z/
            MAX_NESTING = 3
            MAX_WRAPPERS = 32
            COMPOUND_OPENERS = %w[if then else elif while until do].to_set.freeze
            LOOP_OPENERS = %w[for select while until].to_set.freeze
            LAUNCHERS = %w[
              command doas env exec ionice nice nohup setsid stdbuf sudo time timeout
            ].to_set.freeze
            SHELLS = %w[ash bash dash ksh sh zsh].to_set.freeze
            NODE = ['node'].to_set.freeze
            PLAYWRIGHT_CLI = %r{
              (?:\A|/)node_modules/(?:\.bin/playwright|(?:playwright|@playwright/test)/cli\.(?:js|mjs|cjs))\z
            }x

            NODE_VALUE_FLAGS = %w[
              -e --eval -p --print -r --require --import --loader --experimental-loader
              --input-type --conditions --title
            ].to_set.freeze

            PACKAGE_RUNNERS = %w[bunx npx pnpx].to_set.freeze
            PACKAGE_RUNNER_HEADS = %w[bun npm pnpm yarn].to_set.freeze
            PACKAGE_RUNNER_SUBCOMMANDS = %w[dlx exec x].to_set.freeze

            NPM_VALUE_FLAGS = %w[
              -c --call -p --package -w --workspace --prefix --registry --cache --userconfig
              --globalconfig --loglevel --logs-dir --script-shell --shell --tag --otp --scope
              --location --user-agent --which --viewer --proxy --https-proxy --cert --key --ca
              --cafile --editor --message --node-options --save-prefix --preid --access --also
              --audit-level --auth-type --before --browser --cidr --cpu --depth
              --expect-result-count --expect-results --install-strategy --libc --local-address
              --lockfile-version --only --os --pack-destination --provenance-file
              --replace-registry-host --sbom-format --sbom-type --searchexclude --searchopts
              --tag-version-prefix
            ].freeze

            PNPM_DLX_VALUE_FLAGS = %w[--allow-build --package --reporter].freeze

            PACKAGE_RUNNER_VALUE_FLAGS = {
              'npx' => NPM_VALUE_FLAGS,
              'npm exec' => NPM_VALUE_FLAGS,
              'npm x' => NPM_VALUE_FLAGS,
              'bunx' => %w[-p --package].freeze,
              'bun x' => %w[-p --package].freeze,
              'pnpx' => PNPM_DLX_VALUE_FLAGS,
              'pnpm dlx' => PNPM_DLX_VALUE_FLAGS,
              'pnpm x' => PNPM_DLX_VALUE_FLAGS,
              'pnpm exec' => %w[
                -C --dir --loglevel --resume-from --reporter --filter --filter-prod
                --changed-files-ignore-pattern --workspace-concurrency --prefix
              ].freeze,
              'yarn dlx' => %w[-p --package].freeze,
              'yarn exec' => [].freeze,
              'yarn x' => [].freeze
            }.freeze

            PACKAGE_RUNNER_CALL_FLAGS = {
              'npx' => %w[-c --call].freeze,
              'npm exec' => %w[-c --call].freeze,
              'npm x' => %w[-c --call].freeze
            }.freeze

            WRAPPER_VALUE_FLAGS = {
              'env' => %w[-S --split-string -u --unset -C --chdir].freeze,
              'ionice' => %w[-c --class -n --classdata -p --pid -P --pgid -u --uid].freeze,
              'nice' => %w[-n --adjustment].freeze,
              'stdbuf' => %w[-e -i -o].freeze,
              'sudo' => %w[
                -C --chdir -g --group -p --prompt -r --role -t --type -u --user -U --other-user
              ].freeze,
              'time' => %w[-f --format -o --output].freeze,
              'timeout' => %w[-k --kill-after -s --signal].freeze
            }.freeze

            ENV_ASSIGNMENT = /\A[A-Za-z_][A-Za-z0-9_]*=/
            DURATION = /\A\d+(?:\.\d+)?[smhd]?\z/
            DURATION_UNITS = { 's' => 1, 'm' => 60, 'h' => 3600, 'd' => 86_400 }.freeze
            REDIRECT_TARGET_WORD = /(?:'[^']*'|"[^"]*"|[^\s;&|]+)/
            REDIRECT_AND_TARGET = /(?<![0-9&>])(?:&>|1?>>?)\s*(#{REDIRECT_TARGET_WORD})/
          end
        end
      end
    end
  end
end
