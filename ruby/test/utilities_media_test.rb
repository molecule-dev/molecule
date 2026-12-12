# frozen_string_literal: true

require 'base64'
require 'fileutils'
require 'json'
require 'jwt'
require 'minitest/autorun'
require 'nokogiri'
require 'open3'
require 'openssl'
require 'tmpdir'
require 'zlib'
require_relative '../lib/molecule/utilities/wallet_pass'
require_relative '../lib/molecule/utilities/export_pptx'
require_relative '../lib/molecule/utilities/git_workspace'
require_relative '../lib/molecule/utilities/animation_renderer'

module UtilitiesMediaZipInspector
  module_function

  def read_zip_entries(buf)
    raw = buf.b
    entries = {}
    pos = 0
    pos = read_one_entry(raw, pos, entries) while pos + 30 <= raw.bytesize && raw.byteslice(pos, 4) == "PK\x03\x04".b
    entries
  end

  def read_one_entry(raw, pos, entries)
    method, comp_len, name_len, extra_len = unpack_zip_header(raw, pos)
    name = raw.byteslice(pos + 30, name_len).force_encoding('UTF-8')
    data_start = pos + 30 + name_len + extra_len
    payload = raw.byteslice(data_start, comp_len)
    entries[name] = method == 8 ? inflate_raw(payload) : payload
    data_start + comp_len
  end

  def unpack_zip_header(raw, pos)
    [raw.byteslice(pos + 8, 2).unpack1('v'), raw.byteslice(pos + 18, 4).unpack1('V'),
     raw.byteslice(pos + 26, 2).unpack1('v'), raw.byteslice(pos + 28, 2).unpack1('v')]
  end

  def inflate_raw(payload)
    inflater = Zlib::Inflate.new(-Zlib::MAX_WBITS)
    inflater.inflate(payload)
  ensure
    inflater&.close
  end
end

module UtilitiesMediaWalletHelpers
  WP = Molecule::Utilities::WalletPass
  ICON_BYTES = "\x89PNG\r\n\x1a\n".b

  SAMPLE_PASS_DATA = {
    formatVersion: 1, passTypeIdentifier: 'pass.com.example.event', teamIdentifier: 'ABCDE12345',
    serialNumber: 'ticket-101', organizationName: 'Example Events', description: 'Concert Ticket',
    eventTicket: { primaryFields: [{ key: 'ev', label: 'EVENT', value: 'Live Night' }] }
  }.freeze

  def wallet_certs(ref_certs)
    { signerCertPem: ref_certs['signerCertPem'], signerKeyPem: ref_certs['signerKeyPem'],
      wwdrCertPem: ref_certs['wwdrCertPem'] }
  end

  def verify_apple_pass(ref, certs)
    pkpass = WP.create_apple_pass(SAMPLE_PASS_DATA, certs, { 'icon.png' => ICON_BYTES })
    assert_equal ref['pkpassMagic'], pkpass.byteslice(0, 4).unpack1('H*')
    entries = UtilitiesMediaZipInspector.read_zip_entries(pkpass)
    assert_equal %w[icon.png manifest.json pass.json signature], entries.keys.sort
    verify_apple_manifest_and_sig(entries, certs)
  end

  def verify_wallet_zip(ref)
    zip = WP.build_zip_buffer([{ name: 'hello.txt', data: 'hello world' }, { name: 'café.txt', data: 'coffee' }])
    assert_equal [ref['zipHex'], ref['crc'], ref['sha1']],
                 [zip.unpack1('H*'), WP.crc32('hello world'), WP.sha1_hex('hello world')]
  end

  def verify_apple_manifest_and_sig(entries, certs)
    manifest = JSON.parse(entries['manifest.json'])
    assert_equal [WP.sha1_hex(entries['pass.json']), WP.sha1_hex(ICON_BYTES)],
                 [manifest['pass.json'], manifest['icon.png']]
    verify_apple_signature(entries, certs[:wwdrCertPem])
  end

  def verify_apple_signature(entries, wwdr_pem)
    p7 = OpenSSL::PKCS7.new(entries['signature'])
    wwdr = OpenSSL::X509::Certificate.new(wwdr_pem)
    assert p7.verify([wwdr], OpenSSL::X509::Store.new, entries['manifest.json'],
                     OpenSSL::PKCS7::DETACHED | OpenSSL::PKCS7::NOVERIFY)
  end

  def verify_google_jwts(ref, certs)
    sa = { clientEmail: 'issuer@example.iam.gserviceaccount.com', privateKey: certs['googlePrivPem'] }
    g_cls = { 'id' => '3388.class-1' }
    g_obj = { 'id' => '3388.obj-1', 'classId' => '3388.class-1', 'state' => 'ACTIVE' }
    pairs = { 'event' => WP.create_google_wallet_jwt(g_cls, g_obj, sa),
              'coupon' => WP.create_google_wallet_jwt(g_cls, g_obj, sa, ['https://app.example.com'], 'coupon'),
              'loyalty' => WP.create_google_wallet_jwt(g_cls, g_obj, sa, nil, 'loyalty') }
    verify_decoded_jwts(pairs, OpenSSL::PKey.read(certs['googlePubPem']), ref)
  end

  def verify_decoded_jwts(pairs, pub, ref)
    pairs.each do |kind, tok|
      payload, header = JWT.decode(tok, pub, true, algorithm: 'RS256')
      assert_equal ref['jwtHeaders'][kind], header
      assert_equal ref['jwtPayloads'][kind], payload.merge('iat' => 0)
    end
  end

  def verify_wallet_errors(ref, certs)
    bad = assert_raises(ArgumentError) do
      WP.create_apple_pass(SAMPLE_PASS_DATA, certs, { '../evil.png' => ICON_BYTES })
    end
    rsv = assert_raises(ArgumentError) do
      WP.create_apple_pass(SAMPLE_PASS_DATA, certs, { 'manifest.json' => ICON_BYTES })
    end
    assert_equal [ref['badAsset'], ref['reservedAsset']], [bad.message, rsv.message]
    verify_wallet_cert_errors(ref, certs)
  end

  def verify_wallet_cert_errors(ref, certs)
    { signerCertPem: 'badSignerCert', wwdrCertPem: 'badWwdrCert', signerKeyPem: 'badKey' }.each do |field, key|
      err = assert_raises(StandardError) { WP.create_apple_pass(SAMPLE_PASS_DATA, certs.merge(field => 'bad')) }
      assert_equal ref[key], err.message
    end
    google_err = assert_raises(StandardError) do
      WP.create_google_wallet_jwt({ id: '1' }, { id: '2', classId: '1' }, { clientEmail: 'a', privateKey: 'bad' })
    end
    assert_equal ref['badGoogleKey'], google_err.message
  end
end

module UtilitiesMediaWalletHandlerHelpers
  WP = Molecule::Utilities::WalletPass

  def verify_wallet_handlers(expected, certs, raw_certs)
    apple_h = WP.create_apple_pass_handler(resolve: ->(id) { apple_resolve(id, certs) })
    assert_equal expected['appleMissing'], run_wallet_handler(apple_h, { params: {} })
    assert_equal expected['appleNotFound'], run_wallet_handler(apple_h, { params: { passId: 'missing' } })
    assert_wallet_apple_ok(run_wallet_handler(apple_h, { params: { passId: 'ok' } }))
    verify_google_wallet_handler(expected, raw_certs)
  end

  def assert_wallet_apple_ok(res)
    assert_equal [200, WP::PKPASS_CONTENT_TYPE, '504b0304'],
                 [res['status'], res['headers']['Content-Type'], res['body']['pkMagic']]
  end

  def verify_google_wallet_handler(expected, raw_certs)
    sa = { clientEmail: 'issuer@example.iam.gserviceaccount.com', privateKey: raw_certs['googlePrivPem'] }
    google_h = WP.create_google_wallet_pass_handler(resolve: ->(id) { google_resolve(id, sa) })
    assert_equal expected['googleMissing'], run_wallet_handler(google_h, { params: {} })
    assert_equal expected['googleNotFound'], run_wallet_handler(google_h, { params: { passId: 'missing' } })
    redir = run_wallet_handler(google_h, { params: { passId: 'ok' } })['redirect']
    assert_equal expected['googleOkRedirectPrefix'], redir.start_with?('https://pay.google.com/gp/v/save/')
  end

  def google_resolve(pass_id, service_account)
    return nil unless pass_id == 'ok'

    { passClass: { id: '1' }, passObject: { id: '2', classId: '1' }, serviceAccount: service_account }
  end

  def apple_resolve(pass_id, certs)
    return nil unless pass_id == 'ok'

    { passData: UtilitiesMediaWalletHelpers::SAMPLE_PASS_DATA, certificates: certs,
      assets: { 'icon.png' => UtilitiesMediaWalletHelpers::ICON_BYTES } }
  end

  def run_wallet_handler(handler, req)
    out = { 'status' => nil, 'headers' => {}, 'body' => nil, 'redirect' => nil }
    handler.call(req, build_wallet_res(out))
    out
  end

  def build_wallet_res(out)
    wallet_head_res(out).merge(
      sendBuffer: ->(buf) { out['body'] = wallet_buf_meta(buf) },
      sendJson: ->(json) { out['body'] = JSON.parse(JSON.generate(json)) }, redirect: ->(url) { out['redirect'] = url }
    )
  end

  def wallet_head_res(out)
    { setHeader: ->(name, val) { out['headers'][name] = val }, setStatus: ->(code) { out['status'] = code } }
  end

  def wallet_buf_meta(buf) = { 'byteLength' => buf.bytesize, 'pkMagic' => pk_magic(buf) }

  def pk_magic(buf) = buf.byteslice(0, 4).unpack1('H*')
end

module UtilitiesMediaPptxHelpers
  PPTX = Molecule::Utilities::ExportPptx
  PNG_1X1 = Base64.decode64(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  )
  PPTX_PARTS = %w[
    [Content_Types].xml _rels/.rels docProps/core.xml docProps/app.xml ppt/presentation.xml
    ppt/slides/slide1.xml ppt/notesSlides/notesSlide1.xml ppt/charts/chart1.xml ppt/media/image1.png
  ].freeze

  def sample_pptx_deck
    { title: 'Q1: Update / Draft', author: 'Molecule Team', subject: 'Quarterly', company: 'Molecule Dev, Inc.',
      slides: [{ layout: 'widescreen', background: '#ffffff', notes: 'Speaker notes here',
                 elements: sample_pptx_elements }] }
  end

  def sample_pptx_elements
    data_uri = "data:image/png;base64,#{Base64.strict_encode64(PNG_1X1)}"
    [
      { kind: 'text', x: 0.5, y: 0.5, w: 8, h: 1, body: "Hello\nWorld", fontSize: 24, bold: true,
        color: '#112233', align: 'center', valign: 'middle' },
      { kind: 'shape', shape: 'roundedRect', x: 0.5, y: 2, w: 3, h: 1, fill: '#3b82f6',
        line: '#111111', lineWidth: 2, rectRadius: 0.2 },
      { kind: 'image', x: 4, y: 2, w: 1, h: 1, data: data_uri, altText: 'pixel' },
      { kind: 'chart', chart: 'bar', x: 6, y: 2, w: 4, h: 3, title: 'Sales',
        series: [{ name: '2026', data: [{ label: 'Q1', value: 10 }, { label: 'Q2', value: 25 }] }] }
    ]
  end

  BLOCKED_SAMPLES = [
    "\x69\x63\x6e\x73\x00\x00\x00\x08".b, "\xff\x0a\x00\x00".b,
    "\x00\x00\x00\x0cftypjxl ".b, "\x00\x00\x00\x0cftypheic".b, PNG_1X1
  ].freeze

  def verify_pptx_image_safety(ref)
    assert_equal(ref['sniffBlocked'], BLOCKED_SAMPLES.map { |buf| PPTX.sniff_blocked_format(buf) })
    labels = ['photo.heic', 'image/jxl', 'icon.icns', 'image/png', nil]
    assert_equal(ref['blockedLabel'], labels.map { |lbl| PPTX.blocked_format_from_label(lbl) })
    err = assert_raises(StandardError) do
      PPTX.assert_safe_image_format(bytes: BLOCKED_SAMPLES[3], mimeType: 'image/png')
    end
    assert_equal ref['assertErr'], err.message
  end

  def verify_pptx_export(ref, deck)
    res = PPTX.export_pptx(deck)
    assert_equal [ref['exportMeta']['filename'], ref['exportMeta']['contentType'], true],
                 [res[:filename], res[:contentType], zip_magic?(res[:buffer])]
    verify_pptx_zip(res[:buffer])
  end

  def verify_pptx_zip(buffer)
    entries = UtilitiesMediaZipInspector.read_zip_entries(buffer)
    PPTX_PARTS.each do |part|
      assert entries.key?(part), "missing PPTX part #{part}"
      assert_empty Nokogiri::XML(entries[part]).errors if part.end_with?('.xml', '.rels')
    end
    assert_includes entries['ppt/slides/slide1.xml'], 'Hello'
    assert_includes entries['ppt/notesSlides/notesSlide1.xml'], 'Speaker notes here'
  end

  def verify_pptx_handlers(expected, deck)
    handler = PPTX.create_pptx_export_handler
    assert_equal expected['badBody'], run_pptx_handler(handler, nil)
    assert_equal expected['missingSlides'], run_pptx_handler(handler, {})
    verify_pptx_handler_cases(handler, expected, deck)
  end

  def verify_pptx_handler_cases(handler, expected, deck)
    src_body = { slides: [{ elements: [{ kind: 'image', x: 0, y: 0, w: 1, h: 1, src: 'a.png' }] }] }
    assert_equal expected['srcBlocked'], run_pptx_handler(handler, src_body)
    ok = run_pptx_handler(handler, { deck:, options: { filename: 'custom' } })
    assert_equal [200, expected['ok']['headers']['Content-Disposition'], true],
                 [ok['status'], ok['headers']['Content-Disposition'], ok['body']['isZip']]
  end

  def run_pptx_handler(handler, body)
    out = { 'status' => nil, 'headers' => {}, 'body' => nil }
    handler.call({ body: }, build_pptx_res(out))
    out
  end

  def build_pptx_res(out)
    { setHeader: ->(name, val) { out['headers'][name] = val }, setStatus: ->(code) { out['status'] = code },
      sendBuffer: ->(buf) { out['body'] = { 'isZip' => zip_magic?(buf), 'byteLength' => buf.bytesize } },
      sendJson: ->(json) { out['body'] = JSON.parse(JSON.generate(json)) } }
  end

  def zip_magic?(buf) = buf.byteslice(0, 4).unpack1('H*') == '504b0304'
end

module UtilitiesMediaGitHelpers
  GW = Molecule::Utilities::GitWorkspace

  def setup_polyrepo_workspace(base)
    exec = GW.default_exec
    workspace = File.join(base, 'ws')
    ext_remote = File.join(base, 'ext-origin.git')
    FileUtils.mkdir_p([workspace, File.join(base, 'bundles'), File.join(base, 'scratch'), File.join(base, 'scratch2')])
    exec.call(['init', '--bare', ext_remote])
    init_root_repo(exec, workspace, ext_remote)
    init_child_repo(exec, workspace, init_mirror_repo(exec, workspace))
    [exec, workspace]
  end

  def init_root_repo(exec, workspace, ext_remote)
    exec.call(['init', '-b', 'main', workspace])
    configure_git_identity(exec, workspace)
    File.write(File.join(workspace, '.gitignore'), "child/\nmirror.git/\n")
    File.write(File.join(workspace, 'README.md'), "root\n")
    exec.call(%w[add -A], { cwd: workspace })
    exec.call(%w[commit -m init], { cwd: workspace })
    exec.call(['remote', 'add', 'origin', ext_remote], { cwd: workspace })
    exec.call(%w[push origin main], { cwd: workspace })
  end

  def init_mirror_repo(exec, workspace)
    mirror = File.join(workspace, 'mirror.git')
    exec.call(['init', '--bare', '-b', 'main', mirror])
    mirror
  end

  def init_child_repo(exec, workspace, mirror)
    child = File.join(workspace, 'child')
    FileUtils.mkdir_p(child)
    exec.call(['init', '-b', 'dev', child])
    configure_git_identity(exec, child)
    File.write(File.join(child, 'a.txt'), "v1\n")
    commit_and_push_child(exec, child, mirror)
  end

  def commit_and_push_child(exec, child, mirror)
    exec.call(%w[add -A], { cwd: child })
    exec.call(%w[commit -m c1], { cwd: child })
    exec.call(['remote', 'add', 'origin', mirror], { cwd: child })
    exec.call(%w[push origin dev], { cwd: child })
    File.write(File.join(child, 'dirty.txt'), "uncommitted\n")
  end

  def configure_git_identity(exec, dir)
    exec.call(['config', 'user.name', 'Test'], { cwd: dir })
    exec.call(['config', 'user.email', 'test@example.com'], { cwd: dir })
  end

  def verify_git_workspace_flow(ref, base, exec, workspace)
    disc = GW.discover_repos(exec, workspace)
    summary = disc[:repos].map { |repo| summarize_repo(repo) }
    assert_equal ref['discoveredSummary']['repos'], summary
    verify_git_checkpoints(exec, workspace)
    verify_git_bundles_and_gate(ref, base, exec, workspace)
  end

  def summarize_repo(repo)
    { 'path' => repo[:path], 'branch' => repo[:branch], 'bare' => repo[:bare],
      'dirty' => repo[:dirty], 'headOnRemoteTrackingRef' => repo[:headOnRemoteTrackingRef] }
  end

  def verify_git_checkpoints(exec, workspace)
    assert_nil GW.checkpoint_repo(exec, workspace, 'should be null')
    assert_equal 40, GW.checkpoint_repo(exec, File.join(workspace, 'child'), 'checkpoint child').length
    err = assert_raises(StandardError) { GW.checkpoint_repo(exec, File.join(workspace, 'mirror.git'), 'nope') }
    assert_includes err.message, 'BARE repository'
  end

  def verify_git_bundles_and_gate(ref, base, exec, workspace)
    bundles = create_workspace_bundles(base, exec, workspace)
    assert_equal [ref['headerOk'], ref['restorableOk']],
                 [GW.verify_bundle?(exec, bundles['.'], File.join(base, 'vb')),
                  GW.verify_bundle_restorable?(exec, bundles['child'], File.join(base, 'vr'))]
    verify_git_remotes(ref, exec, workspace)
    verify_git_gate_reports(ref, base, exec, workspace, bundles)
  end

  def verify_git_remotes(ref, exec, workspace)
    ext = GW.head_on_remote?(exec, workspace, 'origin', { workspaceRoot: workspace })
    in_ws = GW.head_on_remote?(exec, File.join(workspace, 'child'), 'origin', { workspaceRoot: workspace })
    assert_equal [ref['extHeadTrue'], ref['inWsMirrorFalse']], [ext, in_ws]
  end

  def create_workspace_bundles(base, exec, workspace)
    %w[. child mirror.git].to_h do |rel|
      bpath = File.join(base, 'bundles', "#{rel == '.' ? 'root' : rel}.bundle")
      GW.bundle_repo(exec, rel == '.' ? workspace : File.join(workspace, rel), bpath)
      [rel, bpath]
    end
  end

  def verify_git_gate_reports(ref, base, exec, workspace, bundles)
    entries = bundles.map { |path, bundle| { repoPath: path, bundlePath: bundle } }
    ok_rep = GW.verify_workspace_reconstruction(exec, workspace, entries, File.join(base, 'scratch'))
    assert_equal ref['reportOk'], { 'ok' => ok_rep[:ok], 'mismatchCount' => ok_rep[:mismatches].length,
                                    'checkedRepos' => ok_rep[:checkedRepos] }
    verify_git_missing_report(ref['reportMissing'], base, exec, workspace, bundles['.'])
  end

  def verify_git_missing_report(expected, base, exec, workspace, root_bundle)
    miss = GW.verify_workspace_reconstruction(exec, workspace, [{ repoPath: '.', bundlePath: root_bundle }],
                                              File.join(base, 'scratch2'))
    assert_equal expected, { 'ok' => miss[:ok], 'kinds' => miss[:mismatches].map { |m| [m[:path], m[:kind]] } }
  end
end

module UtilitiesMediaAnimHelpers
  AR = Molecule::Utilities::AnimationRenderer

  def sample_anim_doc
    { width: 640, height: 360, fps: 30, duration: 2, background: '#111111',
      layers: [sample_box_layer, sample_group_layer] }
  end

  def sample_box_layer
    {
      id: 'box', kind: 'rect', shape: { x: 0, y: 0, width: 100, height: 50, fill: '#ff0000' },
      transform: { x: 10, y: 20, opacity: 1 },
      tracks: {
        'transform.x' => [{ time: 0, value: 0, easing: 'ease-in' }, { time: 1, value: 100, easing: 'linear' }],
        'transform.opacity' => [{ time: 0, value: 0, easing: 'ease-out' }, { time: 2, value: 1 }],
        'fill' => [{ time: 0, value: '#ff0000' }, { time: 1, value: '#0000ff' }]
      }
    }
  end

  def sample_group_layer
    { id: 'grp', kind: 'group', shape: {}, children: [{ id: 'dot', kind: 'ellipse', shape: { cx: 5, cy: 5, r: 4 } }] }
  end

  def run_anim_handler(handler, req)
    out = { 'status' => nil, 'headers' => {}, 'body' => nil }
    handler.call(req, build_anim_res(out))
    out
  end

  def build_anim_res(out)
    { setHeader: ->(name, val) { out['headers'][name] = val }, setStatus: ->(code) { out['status'] = code },
      sendBuffer: ->(buf) { out['body'] = { 'byteLength' => buf.bytesize } },
      sendJson: ->(json) { out['body'] = JSON.parse(JSON.generate(json)) } }
  end

  def verify_animation_contract_vectors
    contract = JSON.parse(File.read(File.expand_path('../data/contract.json', __dir__)))
    contract.fetch('animation').each do |entry|
      entry['samples'].each { |time, expected| assert_anim_sample(entry['track'], time, expected) }
    end
  end

  def assert_anim_sample(track, time, expected)
    actual = AR.value_at_time(track, time)
    return assert_in_delta expected, actual, 1e-12 if expected.is_a?(Numeric)
    return assert_nil actual if expected.nil?

    assert_equal expected, actual
  end

  def verify_animation_mp4(ref, doc)
    mp4 = build_mock_mp4_renderer.render_animation(
      doc.merge(duration: 0.2, fps: 10), { format: 'mp4', jobId: 'job-mp4' }
    )[:done].value
    assert_equal ref['mp4ResultMeta'], { 'contentType' => mp4[:contentType], 'extension' => mp4[:extension],
                                         'frameCount' => mp4[:frameCount], 'bytes' => mp4[:buffer] }
  end

  def build_mock_mp4_renderer
    AR.create_animation_renderer(
      canvas: { renderFrame: ->(_doc, _opt) { { buffer: 'PNG'.b } } },
      ffmpeg: { encodeMp4: ->(frames, _opt) { frames.join.b }, encodeGif: ->(frames, _opt) { frames.join.b } }
    )
  end

  def verify_animation_handlers(ref, doc)
    AR.configure_animation_renderer
    h_sub = run_anim_handler(AR.create_animation_render_handler,
                             { body: { doc:, options: { format: 'lottie', jobId: 'http-1' } } })
    assert_equal 202, h_sub['status']
    wait_for_render_complete('http-1')
    verify_animation_post_submit(ref['handlers'])
  end

  def wait_for_render_complete(job_id)
    200.times do
      return if AR.get_render_status(job_id)&.dig('status') == 'complete'

      sleep 0.01
    end
  end

  def verify_animation_math(ref)
    easings = %w[linear step ease-in ease-out ease-in-out].map do |name|
      [0, 0.25, 0.5, 0.75, 1].map { |u| AR.apply_easing(u, name) }
    end
    assert_equal [ref['easings'], ref['lerpVal']], [easings, AR.lerp(10, 30, 0.25)]
    colors = [AR.lerp_color('#f00', '#00f', 0.5), AR.lerp_color('#ff000000', '#00ff00ff', 0.5),
              AR.lerp_color('red', 'blue', 0.25)]
    assert_equal ref['lerpColors'], colors
  end

  def verify_animation_post_submit(expected)
    stat_h = AR.create_animation_status_handler
    assert_equal expected['hStat'], run_anim_handler(stat_h, { params: { id: 'http-1' } })
    dl = run_anim_handler(stat_h, { params: { id: 'http-1' }, query: { download: '1' } })
    assert_equal [200, expected['hDl']['headers']['Content-Disposition']],
                 [dl['status'], dl['headers']['Content-Disposition']]
    verify_animation_cancel_and_bad(expected)
  end

  def verify_animation_cancel_and_bad(expected)
    cancel = run_anim_handler(AR.create_animation_cancel_handler, { params: { id: 'http-1' } })
    bad = run_anim_handler(AR.create_animation_render_handler,
                           { body: { doc: { width: 10, height: 10, duration: -1, layers: [] } } })
    assert_equal [expected['hCancelDone'], expected['hBad']], [cancel, bad]
  end
end

class UtilitiesMediaTest < Minitest::Test
  include UtilitiesMediaWalletHelpers
  include UtilitiesMediaWalletHandlerHelpers
  include UtilitiesMediaPptxHelpers
  include UtilitiesMediaGitHelpers
  include UtilitiesMediaAnimHelpers

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/utilities_media.mjs'))
  raise 'Published utilities_media reference unavailable' unless status.success?

  REF = JSON.parse(output)

  def test_wallet_pass
    ref = REF['walletPass']
    assert_equal ref['contentType'], WP::PKPASS_CONTENT_TYPE
    verify_wallet_zip(ref)
    certs = wallet_certs(ref['certs'])
    verify_apple_pass(ref, certs)
    verify_google_jwts(ref, ref['certs'])
    verify_wallet_errors(ref['errors'], certs)
    verify_wallet_handlers(ref['handlers'], certs, ref['certs'])
  end

  def test_export_pptx
    ref = REF['exportPptx']
    assert_equal ref['contentType'], PPTX::PPTX_CONTENT_TYPE
    names = ['Q1: Update / Draft', '   ', 'report.PPTX', 'a<b>c"d'].map { |name| PPTX.sanitize_filename(name) }
    assert_equal ref['sanitizedNames'], names
    verify_pptx_image_safety(ref)
    deck = sample_pptx_deck
    verify_pptx_export(ref, deck)
    verify_pptx_handlers(ref['handlers'], deck)
  end

  def test_git_workspace
    ref = REF['gitWorkspace']
    actual_consts = { DEFAULT_SKIP_DIRS: GW::DEFAULT_SKIP_DIRS, UNREADABLE_REASONS: GW::UNREADABLE_REASONS,
                      RECONSTRUCTION_MISMATCH_KINDS: GW::RECONSTRUCTION_MISMATCH_KINDS }
    assert_equal ref['constants'], JSON.parse(JSON.generate(actual_consts))
    Dir.mktmpdir do |base|
      exec, workspace = setup_polyrepo_workspace(base)
      verify_git_workspace_flow(ref, base, exec, workspace)
    end
  end

  def test_animation_renderer
    verify_animation_contract_vectors
    ref = REF['animationRenderer']
    verify_animation_math(ref)
    doc = sample_anim_doc
    assert_equal ref['snapshotHalf'], JSON.parse(JSON.generate(AR.snapshot_at_time(doc, 0.5)))
    assert_equal ref['lottie'], JSON.parse(JSON.generate(AR.to_lottie(doc, { fps: 30, width: 640, height: 360 })))
    verify_animation_mp4(ref, doc)
    verify_animation_handlers(ref, doc)
  end
end
