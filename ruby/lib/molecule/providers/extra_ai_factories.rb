# frozen_string_literal: true

module Molecule
  module Providers
    # Lazy factories for AI, speech, video, embeddings, translation, imaging, PDF, and OCR adapters.
    module ExtraAiFactories
      def self.lazy(path, &block)
        lambda do
          require_relative path
          block.call
        end
      end

      FACTORIES = {
        'ai-google' => [:ai, lazy('ai/google') { Ai::Google.new }],
        'ai-agents-llm' => [:'ai-agents', lazy('ai_agents/llm') { AiAgents::LLM.provider }],
        'agent-runtime-claude-code' => [:'agent-runtime',
                                        lazy('agent_runtime/claude_code') { AgentRuntime::ClaudeCode.provider }],
        'agent-runtime-pi' => [:'agent-runtime', lazy('agent_runtime/pi') { AgentRuntime::Pi.provider }],
        'ai-speech-audio8' => [:'ai-speech', lazy('speech/audio8') { Speech::Audio8.new }],
        'ai-speech-confucius4' => [:'ai-speech', lazy('speech/confucius4') { Speech::Confucius4.new }],
        'ai-speech-llm' => [:'ai-speech', lazy('speech/llm') { Speech::Llm.new }],
        'ai-speech-nemo-speech' => [:'ai-speech', lazy('speech/nemo_speech') { Speech::NemoSpeech.new }],
        'ai-speech-whistle' => [:'ai-speech', lazy('speech/whistle') { Speech::Whistle.new }],
        'ai-video-generation-kandinsky' => [:'ai-video-generation',
                                            lazy('video_generation/kandinsky') { VideoGeneration::Kandinsky.new }],
        'ai-video-generation-ltx' => [:'ai-video-generation',
                                      lazy('video_generation/ltx') { VideoGeneration::Ltx.new }],
        'ai-video-generation-minimax' => [:'ai-video-generation',
                                          lazy('video_generation/minimax') { VideoGeneration::Minimax.new }],
        'ai-embeddings-embeddinggemma' => [:'ai-embeddings',
                                           lazy('embeddings/embeddinggemma') { Embeddings::EmbeddingGemma.new }],
        'ai-embeddings-local' => [:'ai-embeddings', lazy('embeddings/local') { Embeddings::Local.new }],
        'ai-translation-bergamot' => [:'ai-translation', lazy('translation/bergamot') { Translation::Bergamot.new }],
        'ai-translation-madlad' => [:'ai-translation', lazy('translation/madlad') { Translation::Madlad.new }],
        'ai-vector-store-pinecone' => [:'ai-vector-store', lazy('vector/pinecone') { Vector::Pinecone.new }],
        'pdf-molecule' => [:pdf, lazy('pdf/molecule') { Pdf.create_molecule_provider }],
        'pdf-pdfkit' => [:pdf, lazy('pdf/pdfkit') { Pdf.create_pdfkit_provider }],
        'pdf-puppeteer' => [:pdf, lazy('pdf/puppeteer') { Pdf.create_puppeteer_provider }],
        'screenshots-puppeteer' => [:screenshots, lazy('screenshots/puppeteer') { Screenshots.create_provider }],
        'document-text-pdfjs' => [:'document-text', lazy('document_text/pdfjs') { DocumentText.create_provider }],
        'ocr-teleocr' => [:ocr, lazy('ocr/teleocr') { Ocr.create_teleocr_provider }],
        'ocr-tesseract' => [:ocr, lazy('ocr/tesseract') { Ocr.create_tesseract_provider }],
        'ocr-textract' => [:ocr, lazy('ocr/textract') { Ocr.create_textract_provider }],
        'image-sharp' => [:image, lazy('imaging/sharp') { Imaging.create_sharp_provider }],
        'image-jimp' => [:image, lazy('imaging/jimp') { Imaging.create_jimp_provider }],
        'templating-handlebars' => [:templating,
                                    lazy('templating/handlebars') { Templating.create_handlebars_provider }],
        'templating-mjml' => [:templating, lazy('templating/mjml') { Templating.create_mjml_provider }],
        'web-content-readability' => [:'web-content', lazy('web_content/readability') { WebContent.create_provider }],
        'media-streaming-hls' => [:'media-streaming', lazy('media_streaming/hls') { MediaStreaming.create_provider }]
      }.freeze
    end
  end
end
