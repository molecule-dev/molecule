#if os(Linux) || os(macOS)
  import Foundation
  #if os(Linux)
    import Glibc
  #else
    import Darwin
  #endif

  /// Resolves Playwright's own browser revisions in the suite's Node installation.
  /// Inspection never downloads anything. Cache hits need no write access.
  public enum PlaywrightInstallation {
    public struct Report: Decodable, Sendable, Equatable {
      public let locations: [String]
      public let missing: [String]
      public let writable: Bool
      public var complete: Bool { !locations.isEmpty && missing.isEmpty }
    }
    public static func inspect(
      _ provider: PlaywrightProvider, directory: URL? = nil, cache: URL? = nil
    ) async throws -> Report {
      guard
        let args = PlaywrightProvider.installationArguments(
          provider.browser, headed: provider.headed, options: provider.launchOptions,
          environment: [:])
      else {
        throw E2EFailure.unsupported("A managed Playwright browser is required")
      }
      return try await resolve(
        args: args, video: provider.launchOptions.recordVideo, directory: directory, cache: cache,
        install: false)
    }
    /// Installation is used only when the caller opts into installIfMissing.
    static func prepare(_ provider: PlaywrightProvider) async throws {
      guard let args = provider.installArgs else { return }
      let report = try await resolve(
        args: args, video: provider.launchOptions.recordVideo, directory: nil, cache: nil,
        install: true)
      guard report.complete else { throw E2EFailure.unsupported("Playwright setup incomplete") }
    }
    private static func resolve(
      args: [String], video: Bool, directory: URL?, cache: URL?, install: Bool
    ) async throws -> Report {
      guard directory?.isFileURL != false, cache?.isFileURL != false else {
        throw URLError(.badURL)
      }
      let process = Process()
      let output = Pipe()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      let command = args + (video ? ["ffmpeg"] : [])
      let settings = try JSONSerialization.data(withJSONObject: [
        "args": command, "install": install, "runner": Int(getppid()),
      ])
      process.arguments = ["node", "-e", script, String(decoding: settings, as: UTF8.self)]
      if let directory { process.currentDirectoryURL = directory }
      if let cache {
        var env = ProcessInfo.processInfo.environment
        env["PLAYWRIGHT_BROWSERS_PATH"] = cache.path
        process.environment = env
      }
      process.standardOutput = output
      process.standardInput = FileHandle.nullDevice
      try Task.checkCancellation()
      try process.run()
      let data: Data = await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          DispatchQueue.global().async {
            let data = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            continuation.resume(returning: data)
          }
        }
      } onCancel: {
        if process.isRunning { process.terminate() }
      }
      try Task.checkCancellation()
      guard process.terminationStatus == 0 else {
        throw E2EFailure.remote(
          "MOL_E2E_BROWSER_SETUP_FAILED: " + String(decoding: data, as: UTF8.self))
      }
      return try JSONDecoder().decode(Report.self, from: data)
    }

    private static let script = #"""
      const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
      const {createRequire}=require('node:module'), {execFileSync}=require('node:child_process')
      const {createHash}=require('node:crypto'),{setTimeout:pause}=require('node:timers/promises')
      const {args,install,runner}=JSON.parse(process.argv[1])
      const setting=name=>process.env[name]??process.env['npm_config_'+name.toLowerCase()]??process.env['npm_package_config_'+name.toLowerCase()]
      const digest=value=>createHash('sha256').update(value).digest('hex')
      const writable=dir=>{
        try{fs.accessSync(dir,fs.constants.W_OK);return true}
        catch(e){
          if(e.code==='ENOENT'&&path.dirname(dir)!==dir)return writable(path.dirname(dir))
          if(['EACCES','EPERM','EROFS'].includes(e.code))return false
          throw e
        }
      }
      const run=async()=>{
        const cli=require.resolve('@playwright/test/cli')
        const fromTest=createRequire(cli)
        const core=path.dirname(createRequire(fromTest.resolve('playwright/package.json')).resolve('playwright-core/package.json'))
        const settingPath=setting('PLAYWRIGHT_BROWSERS_PATH')
        const defaultBase=process.platform==='darwin'?path.join(os.homedir(),'Library','Caches'):(process.env.XDG_CACHE_HOME||path.join(os.homedir(),'.cache'))
        const directory=settingPath==='0'?path.join(core,'.local-browsers'):path.resolve(setting('INIT_CWD')||process.cwd(),settingPath||path.join(defaultBase,'ms-playwright'))
        const requested=args.filter(arg=>!arg.startsWith('-')).flatMap(name=>name==='chromium'&&args.includes('--only-shell')?['chromium-headless-shell']:[name])
        const catalog=JSON.parse(fs.readFileSync(path.join(core,'browsers.json'),'utf8')).browsers
        const targets=requested.map(name=>catalog.find(entry=>entry.name===name))
        const override=process.platform==='darwin'?/^mac/:/^(ubuntu|linux|debian)/
        let locations
        if(targets.every(entry=>entry?.revision&&!Object.keys(entry.revisionOverrides||{}).some(key=>override.test(key)))){
          locations=targets.map(entry=>path.join(directory,entry.name.replaceAll('-','_')+'-'+entry.revision))
        }else{
          const text=execFileSync(process.execPath,[cli,'install','--dry-run',...args],{encoding:'utf8',timeout:30000})
          locations=[...text.matchAll(/^\s*Install location:\s*(.+?)\s*$/gm)].map(match=>match[1])
            .filter(dir=>requested.includes('ffmpeg')||!path.basename(dir).startsWith('ffmpeg-'))
        }
        if(!locations.length)throw Error('No managed Playwright installation locations')
        const report=()=>({locations,missing:locations.filter(dir=>!fs.existsSync(path.join(dir,'INSTALLATION_COMPLETE'))),writable:writable(directory)})
        const before=report()
        if(!install||!before.missing.length)return before
        if(!before.writable)throw Error('Read-only Playwright cache, missing '+before.missing.join(', '))
        let identity=String(runner)
        if(process.platform==='linux'){
          try{
            const info=fs.readFileSync('/proc/'+runner+'/stat','utf8')
            identity+='-'+info.slice(info.lastIndexOf(')')+1).trim().split(/\s+/)[19]
          }catch{}
        }
        const root=path.join(os.tmpdir(),'molecule-swift-playwright-'+process.getuid())
        fs.mkdirSync(root,{recursive:true,mode:0o700})
        const owner=fs.lstatSync(root)
        if(!owner.isDirectory()||owner.uid!==process.getuid()||(owner.mode&0o077)!==0)throw Error('Unsafe browser setup coordination directory')
        const key=digest(JSON.stringify([identity,cli,locations,args]))
        const lock=path.join(root,key),result=path.join(lock,'result')
        try{fs.mkdirSync(lock,{mode:0o700})}
        catch(error){
          if(error.code!=='EEXIST')throw error
          const deadline=Date.now()+250000
          while(!fs.existsSync(result)){
            if(Date.now()>deadline)throw Error('Timed out waiting for Playwright setup')
            await pause(100)
          }
          const diagnostic=fs.readFileSync(result,'utf8')
          if(diagnostic)throw Error(diagnostic)
          return report()
        }
        let diagnostic=''
        try{
          if(report().missing.length)execFileSync(process.execPath,[cli,'install',...args],{timeout:240000,stdio:['ignore',2,2]})
          if(report().missing.length)throw Error('Browser installation did not write completion markers')
        }catch(error){diagnostic=error.message}
        const temporary=path.join(lock,'temporary')
        fs.writeFileSync(temporary,diagnostic,{mode:0o600})
        fs.renameSync(temporary,result)
        if(diagnostic)throw Error(diagnostic)
        return report()
      }
      run().then(result=>process.stdout.write(JSON.stringify(result))).catch(error=>{
        process.stdout.write('playwright install '+args.join(' ')+' in '+process.cwd()+': '+error.message)
        process.exitCode=1
      })
      """#
  }
#endif
