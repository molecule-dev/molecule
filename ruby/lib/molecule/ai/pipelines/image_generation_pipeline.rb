# frozen_string_literal: true

require_relative '../../interfaces/ai'
require_relative '../../interfaces/ai_image_generation'
require_relative 'support'

module Molecule
  module Ai
    module Pipelines
      # High-level image generation and prompt enhancement (@molecule/api-ai-image-generation-pipeline).
      module ImageGenerationPipeline
        DEFAULT_ENHANCE_SYSTEM = 'You are an expert prompt engineer for AI image generators. ' \
                                 'Rewrite the user-supplied prompt so it produces a more striking image. ' \
                                 'Keep the subject identical; add concrete composition, lighting, lens and ' \
                                 'material direction. Respond with ONLY the rewritten prompt, no preamble.'

        module_function

        def apply_style_to_prompt(prompt, modifier)
          trimmed = modifier&.strip
          return prompt if trimmed.nil? || trimmed.empty?

          "#{prompt}, #{trimmed}"
        end

        def default_resolve_model(brand_model, provider)
          return nil if brand_model.nil? || brand_model.empty?
          return brand_model if brand_model.start_with?('gpt-image', 'dall-e')
          return nil unless provider == 'openai'

          brand_model == 'reverie-print' ? 'dall-e-3' : 'gpt-image-1'
        end

        def run_image_generation(opts)
          provider = Molecule::AiImageGeneration.provider
          return { imageUrl: nil, revisedPrompt: nil, status: 'queued', error: nil } unless provider

          params = build_generate_params(opts)
          normalize_generation(provider.generate(params))
        rescue StandardError => e
          { imageUrl: nil, revisedPrompt: nil, status: 'failed', error: e.message }
        end

        def enhance_prompt(opts)
          prompt = Support.fetch(opts, :prompt)
          provider = resolve_chat_provider(Support.fetch(opts, :providerName))
          return { text: prompt, enhanced: false } unless provider

          enhanced = chat_to_string(provider, opts)
          enhanced ? { text: enhanced, enhanced: true } : { text: prompt, enhanced: false }
        end

        def build_generate_params(opts)
          final_prompt = apply_style_to_prompt(Support.fetch(opts, :prompt), Support.fetch(opts, :stylePromptModifier))
          resolver = Support.fetch(opts, :resolveModel) || method(:default_resolve_model)
          model = resolver.call(Support.fetch(opts, :model), Support.fetch(opts, :provider) || 'openai')
          {
            prompt: final_prompt, size: Support.fetch(opts, :size) || '1024x1024',
            style: Support.fetch(opts, :style) || 'natural', model:
          }.compact
        end

        def normalize_generation(result)
          first = (Support.fetch(result, :images) || []).first
          image_url = extract_image_url(first)
          {
            imageUrl: image_url,
            revisedPrompt: first ? Support.fetch(first, :revisedPrompt) : nil,
            status: image_url ? 'succeeded' : 'failed',
            error: image_url ? nil : 'Provider returned no image'
          }
        end

        def extract_image_url(image)
          return nil unless image.is_a?(Hash)

          url = Support.fetch(image, :url)
          return url unless url.nil?

          b64 = Support.fetch(image, :base64)
          b64.is_a?(String) && !b64.empty? ? "data:image/png;base64,#{b64}" : nil
        end

        def resolve_chat_provider(name)
          named = name && !name.empty? ? Molecule::Ai.provider_by_name(name) : nil
          named || Molecule::Ai.provider
        end

        def chat_to_string(provider, opts)
          collected = collect_stream(provider, enhance_request(opts))
          return nil unless collected

          out = collected.join.strip
          out.empty? ? nil : out
        rescue StandardError
          nil
        end

        def enhance_request(opts)
          temp = Support.fetch(opts, :temperature)
          {
            maxTokens: Support.fetch(opts, :maxTokens) || 600,
            temperature: temp.nil? ? 0.7 : temp,
            system: Support.fetch(opts, :system) || DEFAULT_ENHANCE_SYSTEM,
            messages: [{ role: 'user', content: Support.fetch(opts, :prompt) }]
          }
        end

        def collect_stream(provider, request)
          collected = []
          provider.chat(**request).each do |event|
            type = Support.fetch(event, :type)
            return nil if type == 'error'

            collected << (Support.fetch(event, :content) || Support.fetch(event, :text) || '') if type == 'text'
          end
          collected
        end
      end
    end
  end
end
