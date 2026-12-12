import * as calG from '@molecule/api-calendar-google'
import * as calM from '@molecule/api-calendar-microsoft'
import * as csDocker from '@molecule/api-code-sandbox-docker'
import * as csE2b from '@molecule/api-code-sandbox-e2b'
import * as csFly from '@molecule/api-code-sandbox-flyio'
import * as csSpr from '@molecule/api-code-sandbox-flyio-sprites'
import * as drFly from '@molecule/api-deploy-rollout-fly'
import * as drSb from '@molecule/api-deploy-rollout-sandbox'
import * as dtS3 from '@molecule/api-deploy-target-s3'
import * as docPdf from '@molecule/api-document-text-pdfjs'
import * as rx from '@molecule/api-drug-database-rxnorm'
import * as sentry from '@molecule/api-error-tracking-sentry'
import * as esign from '@molecule/api-esign-hellosign'
import * as supa from '@molecule/api-external-auth-supabase'
import * as gitea from '@molecule/api-git-provider-gitea'
import * as gh from '@molecule/api-git-provider-github'
import * as gl from '@molecule/api-git-provider-gitlab'
import * as sf from '@molecule/api-git-provider-smolforge'
import * as hAx from '@molecule/api-http-axios'
import * as hFe from '@molecule/api-http-fetch'
import * as hRel from '@molecule/api-http-relay'
import * as iJimp from '@molecule/api-image-jimp'
import * as iSharp from '@molecule/api-image-sharp'
import * as csv from '@molecule/api-import-export-csv'
import * as kyc from '@molecule/api-kyc-stripe-identity'
import * as lPino from '@molecule/api-logger-pino'
import * as lWin from '@molecule/api-logger-winston'
import * as hls from '@molecule/api-media-streaming-hls'
import * as mhCr from '@molecule/api-model-hosting-cloud-run'
import * as mhDoc from '@molecule/api-model-hosting-docker'
import * as mhKoy from '@molecule/api-model-hosting-koyeb'
import * as mhMod from '@molecule/api-model-hosting-modal'
import * as mhRp from '@molecule/api-model-hosting-runpod'
import * as nut from '@molecule/api-nutrition-database-open-food-facts'
import * as oGen from '@molecule/api-oauth-client-generic'
import * as pdfKit from '@molecule/api-pdf-pdfkit'
import * as pdfPup from '@molecule/api-pdf-puppeteer'
import * as fcm from '@molecule/api-push-notifications-fcm'
import * as wp from '@molecule/api-push-notifications-web-push'
import * as scr from '@molecule/api-screenshots-puppeteer'
import * as secMol from '@molecule/api-secrets-molecule'
import * as shipEp from '@molecule/api-shipping-easypost'
import * as shipSh from '@molecule/api-shipping-shippo'
import * as tHb from '@molecule/api-templating-handlebars'
import * as tMjml from '@molecule/api-templating-mjml'
import * as zoom from '@molecule/api-video-meetings-zoom'
import * as daily from '@molecule/api-video-rooms-daily-co'
import * as lk from '@molecule/api-video-rooms-livekit'
import * as fit from '@molecule/api-wearable-fitbit'
import * as oura from '@molecule/api-wearable-oura'
import * as read from '@molecule/api-web-content-readability'

console.log(
  JSON.stringify({
    sandboxHosting: {
      hasDockerSb: typeof csDocker.createProvider === 'function',
      e2bCidrCount: csE2b.NON_PUBLIC_IPV4_CIDRS.length,
      flyPref: csFly.DEFAULT_TEMPLATE_PREFIX,
      flyReg: csFly.DEFAULT_TEMPLATE_REGION,
      flyBlocked: csFly.EGRESS_PROBE_EXIT_BLOCKED,
      flyReached: csFly.EGRESS_PROBE_EXIT_REACHED,
      sprName: csSpr.spriteNameFor('mol', 'proj-1'),
      sprStatus: csSpr.mapSpriteStatus('running'),
      crApi: mhCr.CLOUD_RUN_API,
      crLabel: mhCr.MANAGED_LABEL,
      mdPref: mhDoc.CONTAINER_PREFIX,
      kyApi: mhKoy.KOYEB_API,
      hasModal: typeof mhMod.createProvider === 'function',
      rpRest: mhRp.RUNPOD_REST,
      rpGql: mhRp.RUNPOD_GRAPHQL,
      gitProviders: [
        typeof gh.provider,
        typeof gl.provider,
        typeof gitea.provider,
        typeof sf.provider,
      ],
      drFlyDur: drFly.parseFlyDurationMs('15s'),
      drSbPoll: drSb.DEFAULT_SANDBOX_READINESS_POLL_MS,
      drSbTimeout: drSb.DEFAULT_SANDBOX_READINESS_TIMEOUT_MS,
      s3Html: dtS3.contentTypeFor('index.html'),
      s3Js: dtS3.contentTypeFor('app.js'),
      s3Bad: dtS3.invalidSitePath('../secret'),
    },
    httpMedia: {
      hasAxios: typeof hAx.createClient === 'function',
      hasFetch: typeof hFe.provider === 'object',
      relMaxRedir: hRel.DEFAULT_MAX_REDIRECTS,
      relUrlEnv: hRel.RELAY_URL_ENV,
      relCredEnv: hRel.RELAY_CREDENTIAL_ENV,
      hasPino: typeof lPino.createLogger === 'function',
      hasWinston: typeof lWin.createLogger === 'function',
      hasFcm: typeof fcm.buildFcmMessage === 'function',
      hasWebPush: typeof wp.createProvider === 'function',
      hasHb: typeof tHb.createProvider === 'function',
      hasMjml: typeof tMjml.createProvider === 'function',
      jimpFormats: iJimp.SUPPORTED_FORMATS,
      hasSharp: typeof iSharp.createProvider === 'function',
      hasPdfKit: typeof pdfKit.createProvider === 'function',
      hasPdfPup: typeof pdfPup.createProvider === 'function',
      scrMaxVp: scr.SCREENSHOT_LIMITS.maxViewport,
      pdfjsMaxPages: docPdf.DOCUMENT_TEXT_LIMITS.maxPages,
      readTitle: read.extractReadable(
        '<html><head><title>Hi</title></head><body><p>Body text</p></body></html>',
        'https://example.com',
      )?.title,
      hlsHeader: hls
        .generateMediaPlaylist([{ uri: 'seg0.ts', duration: 6 }], 6, 0, true)
        .split('\n')[0],
    },
    saasDomain: {
      hasCalG: typeof calG.computeFreeSlots === 'function',
      hasCalM: typeof calM.computeFreeSlots === 'function',
      hasShipEp: typeof shipEp.createShipment === 'function',
      hasShipSh: typeof shipSh.createShipment === 'function',
      hasZoom: typeof zoom.createProvider === 'function',
      hasDaily: typeof daily.createProvider === 'function',
      hasLivekit: typeof lk.createProvider === 'function',
      fitName: fit.PROVIDER_NAME,
      fitStage: fit.mapSleepStage('deep'),
      ouraName: oura.PROVIDER_NAME,
      ouraPhase: oura.mapSleepPhaseDigit('1'),
      hasRx: typeof rx.createProvider === 'function',
      hasNut: typeof nut.createProvider === 'function',
      hasEsign: typeof esign.createSignatureRequest === 'function',
      hasKyc: typeof kyc.verifyStripeSignature === 'function',
      hasSupa: typeof supa.configureSupabase === 'function',
      hasSentry: typeof sentry.provider === 'object',
      hasOAuthGen: typeof oGen.createProvider === 'function',
      csvParsed: csv.parseCSV('a,b\n1,2\n3,4'),
      csvFmt: csv.formatCSV([{ a: '1', b: '2' }]),
      hasSecMol: typeof secMol.createMoleculeSecretsProvider === 'function',
    },
  }),
)
