# frozen_string_literal: true

require 'uri'
require_relative 'messages'
require_relative 'responses'

module Molecule
  module Providers
    module Ai
      # Vendor thinking & server-tool formatting rules.
      module VendorRules
        module_function

        # Capability rules read the CATALOG id (the request's own model, when it names one), never a
        # re-host's mapped one: `model` is the outbound id.
        def apply_thinking(vendor, body, params, model)
          thinking = params[:thinking]
          case vendor
          when 'deepseek' then deepseek_thinking(body, thinking)
          when 'alibaba' then alibaba_thinking(body, thinking, params[:toolChoice])
          when 'minimax' then minimax_thinking(body, thinking, model)
          when 'moonshot' then moonshot_thinking(body, thinking, params[:model] || model)
          else
            effort = thinking_effort(thinking)
            body[:reasoning_effort] = effort if effort
          end
        end

        def thinking_effort(thinking)
          return nil unless thinking

          thinking[:effort] || (thinking[:budgetTokens].to_i >= 8000 ? 'high' : 'low')
        end

        def deepseek_thinking(body, thinking)
          if thinking
            body[:thinking] = { type: 'enabled' }
            body[:reasoning_effort] = thinking[:effort] || (thinking[:budgetTokens].to_i >= 12_000 ? 'max' : 'high')
          else
            body[:thinking] = { type: 'disabled' }
          end
        end

        def alibaba_thinking(body, thinking, tool_choice)
          if thinking
            body[:enable_thinking] = true
            body[:thinking_budget] = thinking[:budgetTokens] if thinking[:budgetTokens]
          elsif tool_choice && tool_choice != 'auto'
            body[:enable_thinking] = false
            body[:chat_template_kwargs] = { enable_thinking: false }
          end
        end

        def minimax_thinking(body, thinking, model)
          return if model.start_with?('minimax-m2')
          return minimax_effort_thinking(body, thinking) if model.start_with?('minimax-m4', 'minimax-m3.1')

          body[:thinking] = { type: thinking ? 'adaptive' : 'disabled' }
          body[:chat_template_kwargs] = { enable_thinking: false } unless thinking
        end

        def minimax_effort_thinking(body, thinking)
          body[:thinking] = { type: 'adaptive' }
          body[:reasoning_effort] = thinking[:effort] if thinking&.dig(:effort)
        end

        def moonshot_thinking(body, thinking, catalog_model)
          # The family gates read the CATALOG id, never a re-host's mapped one.
          return if catalog_model.start_with?('kimi-k2.7-code')

          if catalog_model.start_with?('kimi-k3')
            effort = thinking&.dig(:effort)
            body[:reasoning_effort] = effort if moonshot_effort_levels(catalog_model).include?(effort)
          elsif thinking
            body[:reasoning_effort] = thinking_effort(thinking)
          else
            body[:thinking] = { type: 'disabled' }
          end
        end

        # Only a level the CATALOG model documents is sent (the provider's own Model
        # Parameter Reference, platform.kimi.ai/docs/api/models-overview, read 2026-12-28):
        # Moonshot answers an undocumented one with 200 and ignores it, so the turn would run
        # at the upstream default, max, instead of the one the caller picked.
        # The reasoning_effort levels every kimi-k3 id accepts.
        KIMI_K3_EFFORT_LEVELS = %w[low high max].freeze
        # The levels kimi-k3.2-flash adds medium and xhigh to.
        KIMI_K3_2_FLASH_EFFORT_LEVELS = %w[low medium high xhigh max].freeze

        def moonshot_effort_levels(catalog_model)
          if catalog_model == 'kimi-k3.2-flash'
            KIMI_K3_2_FLASH_EFFORT_LEVELS
          else
            KIMI_K3_EFFORT_LEVELS
          end
        end

        def apply_tools(vendor, body, params, config)
          tools = Messages.format_openai_tools(params[:tools]) + server_tools(vendor, params, config)
          return if tools.empty?

          body[:tools] = tools
          return if vendor == 'deepseek' && params[:thinking]

          choice = Messages.format_openai_tool_choice(params[:toolChoice])
          body[:tool_choice] = choice if choice && Array(params[:tools]).any?
        end

        def server_tools(vendor, params, config)
          server = Array(params[:serverTools])
          return [] if server.empty?
          return deepseek_server_tools(server, params) if vendor == 'deepseek'
          return zhipu_server_tools(server) if vendor == 'zhipu' && config.fetch(:supportsServerTools, true)

          []
        end

        def deepseek_server_tools(server, params)
          return [] if Array(params[:tools]).any? && !params[:thinking]

          server.filter_map { |tool| { type: 'deepseek_web_search' } if tool[:type] == 'web_search' }
        end

        def zhipu_server_tools(server)
          server.map { |tool| { type: tool[:type], tool[:type].to_sym => { enable: true, search_result: true } } }
        end
      end

      # Missing-key fail-fast checks matching each @molecule/api-ai-* provider.
      module KeyGuard
        KEY_LABELS = {
          'openai' => %w[OPENAI_API_KEY OpenAI],
          'anthropic' => ['ANTHROPIC_API_KEY', 'Anthropic Claude'],
          'google' => ['GOOGLE_AI_API_KEY', 'Google Gemini'],
          'xai' => ['XAI_API_KEY', 'xAI Grok'],
          'alibaba' => ['DASHSCOPE_API_KEY (or ALIBABA_API_KEY)', 'Alibaba Qwen'],
          'deepseek' => %w[DEEPSEEK_API_KEY DeepSeek],
          'moonshot' => ['MOONSHOT_API_KEY', 'Moonshot (Kimi)'],
          'zhipu' => ['ZHIPU_API_KEY', 'Zhipu GLM'],
          'minimax' => %w[MINIMAX_API_KEY MiniMax]
        }.freeze
        KEYLESS_ON_CUSTOM = %w[openai anthropic google].freeze

        module_function

        def validate!(vendor, api_key, custom_url)
          return if !api_key.empty? || vendor == 'local' || (custom_url && KEYLESS_ON_CUSTOM.include?(vendor))

          env_name, label = KEY_LABELS[vendor]
          raise "#{env_name} is not set. Add it to your environment to use the #{label} AI provider." if env_name
        end
      end

      # Vendor specs & request builders for OpenAI-compatible AI provider bonds.
      # Per-vendor metadata specs for OpenAI-compatible AI chat bonds.
      module VendorSpecs
        SPECS = {
          'openai' => { env: %w[OPENAI_API_KEY], base_env: 'OPENAI_BASE_URL', url: 'https://api.openai.com',
                        path: '/v1/chat/completions', model: 'gpt-6-luna', token_key: :max_completion_tokens,
                        user_key: :safety_identifier, keyless_custom: true,
                        responses_hosts: ['api.openai.com'], default_responses: true,
                        responses_style: { developer_system: true, include_encrypted: true,
                                           sig_prefix: 'openai-responses-items:v1:' },
                        quota_codes: %w[insufficient_quota billing_hard_limit_reached billing_not_active
                                        account_deactivated monthly_spend_limit_reached] },
          'xai' => { env: %w[XAI_API_KEY], base_env: 'XAI_BASE_URL', url: 'https://api.x.ai',
                     path: '/v1/chat/completions', model: 'grok-4.7', token_key: :max_completion_tokens,
                     user_key: :user, xai_completion: true, responses_hosts: ['api.x.ai'],
                     responses_style: { user_field: :user, sig_prefix: 'xai-responses-items:v1:' } },
          'alibaba' => { env: %w[DASHSCOPE_API_KEY ALIBABA_API_KEY], base_env: 'DASHSCOPE_BASE_URL',
                         path_env: 'DASHSCOPE_COMPLETIONS_PATH', url: 'https://dashscope-us.aliyuncs.com/compatible-mode',
                         path: '/v1/chat/completions', model: 'qwen4-max', token_key: :max_completion_tokens,
                         user_key: :user, cache_system: true, omit_zero_cache: true,
                         quota_codes: %w[BudgetLimitExceeded],
                         responses_hosts: %w[dashscope.aliyuncs.com cn-hongkong.dashscope.aliyuncs.com
                                             dashscope-intl.aliyuncs.com dashscope-us.aliyuncs.com],
                         responses_style: { user_field: :user, sig_prefix: 'alibaba-responses-items:v1:' } },
          'deepseek' => { env: %w[DEEPSEEK_API_KEY], base_env: 'DEEPSEEK_BASE_URL',
                          path_env: 'DEEPSEEK_COMPLETIONS_PATH', url: 'https://api.deepseek.com',
                          path: '/v1/chat/completions', model: 'deepseek-flash', token_key: :max_tokens,
                          user_key: :user, deepseek_cache: true, require_finish: true, max_stop: 16 },
          'moonshot' => { env: %w[MOONSHOT_API_KEY], base_env: 'MOONSHOT_BASE_URL',
                          path_env: 'MOONSHOT_COMPLETIONS_PATH', url: 'https://api.moonshot.ai',
                          path: '/v1/chat/completions', model: 'kimi-k3.1-pro-highspeed', omit_zero_cache: true,
                          token_key: :max_completion_tokens, user_key: :user, timeout_ms: 900_000,
                          quota_codes: %w[exceeded_current_quota_error],
                          responses_hosts: %w[api.moonshot.ai api.moonshot.cn],
                          responses_style: { no_temperature: true, no_tool_choice: true,
                                             sig_prefix: 'moonshot-responses-items:v1:' } },
          'zhipu' => { env: %w[ZHIPU_API_KEY], base_env: 'ZHIPU_BASE_URL', path_env: 'ZHIPU_COMPLETIONS_PATH',
                       url: 'https://api.z.ai/api/paas', path: '/v4/chat/completions', model: 'glm-5.4',
                       token_key: :max_completion_tokens, user_key: :user, omit_zero_cache: true,
                       quota_codes: %w[1113 1308 1310 1316 1317 1318 1319 1320 1321] },
          'minimax' => { env: %w[MINIMAX_API_KEY], base_env: 'MINIMAX_BASE_URL', path_env: 'MINIMAX_COMPLETIONS_PATH',
                         url: 'https://api.minimax.io', path: '/v1/chat/completions', model: 'minimax-m4',
                         token_key: :max_completion_tokens, user_key: :user, cache_system: true, omit_zero_cache: true,
                         responses_hosts: %w[api.minimax.io api.minimaxi.com],
                         responses_style: { user_field: :user, no_temperature: true, echo_request_metadata: true } },
          'local' => { env: %w[LOCAL_AI_API_KEY], base_env: 'LOCAL_AI_BASE_URL', url: 'http://localhost:11434/v1',
                       path: '/chat/completions', model: 'llama3.1', token_key: :max_tokens,
                       user_key: :user, keyless: true, nonstream_provider: true, max_stop: 4 }
        }.freeze

        DEEPSEEK_FLASH = %w[deepseek-flash deepseek-v4-flash-vision-exp].freeze
        IMAGE_MIMES = %w[image/jpeg image/png image/gif image/webp].freeze
        KEEP_TEMP_VENDORS = %w[openai moonshot].freeze
      end

      # Per-vendor request body and endpoint resolution for OpenAI-compatible AI bonds.
      module ChatVendors
        SPECS = VendorSpecs::SPECS
        DEEPSEEK_FLASH = VendorSpecs::DEEPSEEK_FLASH
        IMAGE_MIMES = VendorSpecs::IMAGE_MIMES

        module_function

        def use_responses?(vendor, base_url, params, config)
          spec = SPECS.fetch(vendor)
          return false unless official_responses_host?(vendor, spec, base_url)
          return config.fetch(:api, 'responses') == 'responses' if spec[:default_responses]

          Array(params[:serverTools]).any?
        end

        def official_responses_host?(vendor, spec, base_url)
          return false unless (hosts = spec[:responses_hosts])

          host = URI(base_url).hostname&.downcase
          hosts.include?(host) || (vendor == 'alibaba' && host&.end_with?('.maas.aliyuncs.com'))
        rescue URI::InvalidURIError
          false
        end

        def estimate_image_input_tokens(vendor, base_url, image, model)
          ok = vendor == 'deepseek' && DEEPSEEK_FLASH.include?(model) &&
               IMAGE_MIMES.include?(image[:mediaType].to_s.downcase) &&
               base_url.start_with?('https://api.deepseek.com')
          ok ? { known: true, upperBoundTokens: 1024 } : { known: false }
        end

        def build_chat_body(vendor, params, model:, max_tokens:, config:)
          body = base_body(vendor, SPECS.fetch(vendor), params, model, max_tokens)
          VendorRules.apply_thinking(vendor, body, params, model)
          VendorRules.apply_tools(vendor, body, params, config)
          body[:stream_options] = { include_usage: true } if body[:stream]
          body
        end

        def base_body(vendor, spec, params, model, max_tokens)
          body = initial_body(vendor, spec, params)
          stream = params[:stream] != false
          body.merge!(model:, messages: format_messages(vendor, spec, params, model), spec[:token_key] => max_tokens)
          body[:stream] = stream if stream || vendor != 'openai'
          apply_optional_scalars(body, vendor, spec, params)
        end

        def initial_body(vendor, spec, params)
          body = vendor == 'xai' ? {} : (params[:extraBody] || {}).dup
          %i[tools tool_choice stream_options max_completion_tokens].each { |k| body.delete(k) } if vendor == 'local'
          body[spec[:user_key]] = params[:endUserId] if params[:endUserId]
          body
        end

        def apply_optional_scalars(body, vendor, spec, params)
          body[:temperature] = params[:temperature] if include_temperature?(vendor, params)
          body[:stop] = params[:stop].first(spec[:max_stop]) if spec[:max_stop] && params[:stop]&.any?
          body[:reasoning_split] = true if vendor == 'minimax'
          body
        end

        def include_temperature?(vendor, params)
          params.key?(:temperature) && (VendorSpecs::KEEP_TEMP_VENDORS.include?(vendor) || !params[:thinking])
        end

        def format_messages(vendor, spec, params, model)
          opts = { cache_control: spec[:cache_system] && params[:cacheControl],
                   replay_reasoning: %w[deepseek moonshot].include?(vendor),
                   always_reasoning: vendor == 'deepseek' && !params[:thinking].nil?,
                   force_tool_reasoning: vendor == 'moonshot',
                   skip_images: vendor == 'minimax' && model.start_with?('minimax-m2') }
          Messages.format_openai_messages(params[:messages], params[:system], **opts)
        end
      end
    end
  end
end
