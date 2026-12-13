import * as anim from '@molecule/api-animation-renderer'
import * as audio from '@molecule/api-audio-render'
import * as canvas from '@molecule/api-canvas-render'
import * as dbr from '@molecule/api-database-remote'
import * as pptx from '@molecule/api-export-pptx'
import * as fe from '@molecule/api-formula-engine'
import * as git from '@molecule/api-git-workspace'
import * as comp from '@molecule/api-image-compositor'
import * as imap from '@molecule/api-imap'
import * as oapi from '@molecule/api-openapi'
import * as proxy from '@molecule/api-proxy-agent'
import * as vid from '@molecule/api-video-render'
import * as wp from '@molecule/api-wallet-pass'

const sheet = new fe.Sheet()
sheet.setValue('A1', 10)
sheet.setValue('A2', 20)
sheet.setFormula('A3', '=SUM(A1:A2)*2')

console.log(
  JSON.stringify({
    formula: {
      colIdx: fe.columnLettersToIndex('AA'),
      colLet: fe.columnIndexToLetters(26),
      a3: sheet.getValue('A3'),
      ref: fe.parseCellReference('B12'),
    },
    openapi: {
      norm: oapi.normalizePath('/users/:id/posts/:postId'),
    },
    proxy: {
      shouldLocal: proxy.shouldProxy('http://localhost:3000', { NO_PROXY: 'localhost' }),
    },
    dbRemote: {
      maxRows: dbr.DEFAULT_MAX_ROWS,
      timeout: dbr.DEFAULT_TIMEOUT_MS,
      mutSelect: dbr.isMutating('SELECT 1'),
      mutInsert: dbr.isMutating('INSERT INTO t VALUES (1)'),
      quote: dbr.quoteIdentifier('users', 'postgres'),
    },
    git: {
      skipDirs: [...git.DEFAULT_SKIP_DIRS].sort(),
      mismatch: git.RECONSTRUCTION_MISMATCH_KINDS,
    },
    imap: {
      subj: imap.normalizeSubject('  Re: Hello  '),
      flags: imap.normalizeFlags(['\\Seen', '\\Flagged']),
    },
    pptx: {
      mime: pptx.PPTX_CONTENT_TYPE,
      safeFile: pptx.sanitizeFilename('../deck: 1?.pptx'),
      pngSniff: pptx.sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    },
    wallet: {
      mime: wp.PKPASS_CONTENT_TYPE,
      crc: wp.crc32(Buffer.from('123456789')),
      sha1: wp.sha1Hex(Buffer.from('hello')),
    },
    canvas: {
      png: canvas.PNG_CONTENT_TYPE,
      svg: canvas.SVG_CONTENT_TYPE,
      pdf: canvas.PDF_CONTENT_TYPE,
    },
    compositor: {
      clamp: comp.clamp(300, 0, 255),
      css: comp.parseCssColor('#ff8000'),
      mime: comp.contentTypeForFormat('png'),
      ext: comp.extensionForFormat('jpeg'),
    },
    animation: {
      lerp: anim.lerp(0, 100, 0.25),
      color: anim.lerpColor('#000000', '#ffffff', 0.5),
    },
    audio: {
      queue: audio.DEFAULT_AUDIO_RENDER_QUEUE,
      travTrue: audio.hasTraversalSegment('../a'),
      travFalse: audio.hasTraversalSegment('a/b.wav'),
    },
    video: {
      prog: vid.parseFfmpegProgressSeconds(
        'frame=  120 fps=30 time=00:01:23.45 bitrate=1000kbits/s',
      ),
    },
  }),
)
