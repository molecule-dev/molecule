import * as claude from '@molecule/api-agent-runtime-claude-code'
import * as pi from '@molecule/api-agent-runtime-pi'
import * as agentsLlm from '@molecule/api-ai-agents-llm'
import * as eg from '@molecule/api-ai-embeddings-embeddinggemma'
import * as gem from '@molecule/api-ai-embeddings-gemini'
import * as locEmb from '@molecule/api-ai-embeddings-local'
import * as mmImg from '@molecule/api-ai-image-generation-minimax'
import * as oaiImg from '@molecule/api-ai-image-generation-openai'
import * as stabImg from '@molecule/api-ai-image-generation-stability'
import * as vllm from '@molecule/api-ai-image-generation-vllm-omni'
import * as kand from '@molecule/api-ai-video-generation-kandinsky'
import * as ltx from '@molecule/api-ai-video-generation-ltx'
import * as mmVid from '@molecule/api-ai-video-generation-minimax'
import * as a8 from '@molecule/api-ai-speech-audio8'
import * as c4 from '@molecule/api-ai-speech-confucius4'
import * as el from '@molecule/api-ai-speech-elevenlabs'
import * as slm from '@molecule/api-ai-speech-llm'
import * as nemo from '@molecule/api-ai-speech-nemo-speech'
import * as oaiSp from '@molecule/api-ai-speech-openai'
import * as wh from '@molecule/api-ai-speech-whistle'
import * as amz from '@molecule/api-ai-translation-amazon'
import * as berg from '@molecule/api-ai-translation-bergamot'
import * as mad from '@molecule/api-ai-translation-madlad'
import * as pc from '@molecule/api-ai-vector-store-pinecone'
import * as tele from '@molecule/api-ocr-teleocr'
import * as tess from '@molecule/api-ocr-tesseract'
import * as tx from '@molecule/api-ocr-textract'

console.log(
  JSON.stringify({
    agentsEmbeddings: {
      hasAgentsLlm: typeof agentsLlm.provider === 'object',
      claudeHosts: claude.RUNTIME_ALLOWED_HOSTS,
      piHosts: pi.RUNTIME_ALLOWED_HOSTS,
      egRate: eg.AUDIO_SAMPLE_RATE,
      egModel: eg.EMBEDDINGGEMMA_DEFAULT_MODEL,
      egDims: eg.MATRYOSHKA_DIMENSIONS,
      egPref: eg.applyTaskPrefix('hello', 'query'),
      egTrunc: eg.truncateEmbedding([3, 4, 0, 0], 2),
      gemUrl: gem.GEMINI_EMBEDDINGS_DEFAULT_BASE_URL,
      gemModel: gem.GEMINI_EMBEDDINGS_DEFAULT_MODEL,
      hasLocalEmb: typeof locEmb.createProvider === 'function',
      hasPinecone: typeof pc.createProvider === 'function',
    },
    mediaGen: {
      hasOaiImg: typeof oaiImg.createProvider === 'function',
      hasStabImg: typeof stabImg.createProvider === 'function',
      mmImgUrl: mmImg.DEFAULT_BASE_URL,
      mmImgModel: mmImg.DEFAULT_MODEL,
      mmImgMaxRef: mmImg.MINIMAX_IMAGE_MAX_REFERENCE_IMAGES,
      vllmMmModel: vllm.MINIMAX_H3_IMAGE_MODEL,
      vllmQModel: vllm.QWEN_IMAGE_2_1_MODEL,
      kandSize: kand.KANDINSKY_6_DEFAULT_SIZE,
      kandFps: kand.KANDINSKY_6_FPS,
      kandMult: kand.KANDINSKY_6_DIMENSION_MULTIPLE,
      kandDim: kand.kandinskyDimension(700),
      kandFrames: kand.framesForDuration(5),
      ltxUrl: ltx.DEFAULT_BASE_URL,
      ltxModel: ltx.DEFAULT_MODEL,
      ltxRes: ltx.DEFAULT_RESOLUTION,
      ltxCams: ltx.LTX_CAMERA_MOTIONS,
      mmVidUrl: mmVid.DEFAULT_BASE_URL,
      mmVidModel: mmVid.DEFAULT_MODEL,
      mmVidDur: mmVid.DEFAULT_DURATION_SECONDS,
      mmVidRatio: mmVid.DEFAULT_RATIO,
    },
    speechTranslationOcr: {
      hasOaiSpeech: typeof oaiSp.createProvider === 'function',
      hasElevenLabs: typeof el.createProvider === 'function',
      a8Rate: a8.TARGET_SAMPLE_RATE,
      a8Model: a8.DEFAULT_AUDIO8_MODEL,
      a8Lang: a8.toAudio8Language('en-US'),
      c4Rate: c4.TARGET_SAMPLE_RATE,
      c4Close: c4.CLOSE_BAD_SECRET_KEY,
      c4Eos: c4.CONFUCIUS4_EOS,
      slmMime: slm.audioMediaType('mp3'),
      slmLines: slm.parseSpeakerLines('Speaker 1: Hello\nSpeaker 2: World'),
      nemoRate: nemo.TARGET_SAMPLE_RATE,
      nemoMaxSpk: nemo.MAX_DIARIZATION_SPEAKERS,
      nemoLabel: nemo.speakerLabel(0),
      whRate: wh.WHISTLE_SAMPLE_RATE,
      whMaxSec: wh.WHISTLE_MAX_CLIP_SECONDS,
      whKw: wh.normalizeKeywords(['  Alpha ', 'alpha', 'Beta']),
      hasAmzTrans: typeof amz.createProvider === 'function',
      bergLang: berg.toBergamotLanguage('en-US'),
      bergMaxVer: berg.MAX_MODEL_MAJOR_VERSION,
      madLang: mad.toMadladLanguage('zh-CN'),
      madTrans: mad.isTranslatable('Hello'),
      teleModel: tele.DEFAULT_TELEOCR_MODEL,
      teleMaxTok: tele.DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
      teleHtml: tele.convertOtslToHtml('<fcel>A<fcel>B<nl><fcel>1<fcel>2<nl>'),
      hasTess: typeof tess.createProvider === 'function',
      txRegion: tx.resolveRegion({}),
    },
  }),
)
