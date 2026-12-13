# frozen_string_literal: true

Molecule::Core::AiTools::Playwright::FeedbackProcess.const_set(:SUPERVISOR_FN, <<~'JS'.chomp)
  function feedbackProcess(loadModule, config) {
    const fs = loadModule('node:fs');
    const cp = loadModule('node:child_process');
    const os = loadModule('node:os');
    const path = loadModule('node:path');
    const stopFile = path.join(config.directory, 'stop');
    const yielded = path.join(config.directory, 'yielded');
    const reasonPath = path.join(config.directory, 'yield-reason.json');
    let reason;
    const preemptedBy = (pid, kind) => {
      reason = { pid: Number(pid), kind };
      return true;
    };
    const recordYield = () => {
      fs.writeFileSync(yielded, 'foreground');
      if (reason) fs.writeFileSync(reasonPath, JSON.stringify(reason));
    };
    if (!config.foreground)
      try {
        os.setPriority(0, 19);
      } catch (_error) {
        /* best effort on platforms without POSIX priorities */
      }

    let child = undefined;
    let done = false;
    const owned = new Map();
    const rememberChildren = () => {
      if (!child?.pid || process.platform !== 'linux') return;
      const processes = new Map();
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          processes.set(Number(pid), { parent: Number(fields[1]), ticks: fields[19] });
        } catch (_error) {
          /* already exited */
        }
      }
      for (const [pid, entry] of processes) {
        const seen = new Set();
        let ancestor = pid;
        while (ancestor > 1 && !seen.has(ancestor)) {
          const ticks = owned.get(ancestor);
          if (
            ancestor === child.pid ||
            (ticks !== undefined && ticks === processes.get(ancestor)?.ticks)
          ) {
            owned.set(pid, entry.ticks);
            break;
          }
          seen.add(ancestor);
          ancestor = processes.get(ancestor)?.parent ?? 0;
        }
      }
    };
    const stop = (foreground = false) => {
      if (done) return;
      done = true;
      if (foreground) recordYield();
      rememberChildren();
      for (const [pid, ticks] of [...owned].reverse()) {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === ticks)
            process.kill(pid, 'SIGKILL');
        } catch (_error) {
          /* already exited */
        }
      }
      if (child?.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (_error) {
          /* already exited */
        }
      }
    };
    const ancestors = new Set();
    let parent = process.pid;
    while (parent > 1 && !ancestors.has(parent)) {
      ancestors.add(parent);
      try {
        const stat = fs.readFileSync(`/proc/${parent}/stat`, 'utf8');
        parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      } catch (_error) {
        break;
      }
    }
    const foreground = () => {
      if (config.foreground) return false;
      if (process.platform !== 'linux') return false;
      const project = fs.statSync(config.root);
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid) || ancestors.has(Number(pid))) continue;
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (
            fields[0] === 'Z' ||
            Number(fields[2]) === child?.pid ||
            owned.get(Number(pid)) === fields[19]
          )
            continue;
          const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
          if (cwd !== config.root && !cwd.startsWith(config.root + path.sep)) continue;
          const other = fs.statSync(`/proc/${pid}/root${config.root}`);
          if (other.dev !== project.dev || other.ino !== project.ino) continue;
          let environ = '';
          try {
            environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
          } catch (_error) {
            /* an unreadable environment leaves the decision to the command line below */
          }
          if (environ.split('\0').some((entry) => entry.startsWith('MOL_TEST_FEEDBACK_EVENTS=')))
            continue;
          const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
          const executable = path.basename(argv[0] || '');
          if (
            /^(?:npm|npx|pnpm|yarn|bun)(?: run)? (?:test(?::[\w-]+)?|build|deploy|install|ci|i|add)(?: |$)/.test(
              executable,
            )
          )
            return preemptedBy(pid, 'package script');
          const native = argv
            .slice(0, 3)
            .some((a) => /(?:^|\/)(?:@playwright\/test|playwright(?:-core)?)(?:\/|$)/.test(a));
          if (native || /^(?:playwright|fly|flyctl|vercel|netlify)$/.test(executable))
            return preemptedBy(
              pid,
              native || executable === 'playwright' ? 'browser work' : 'deployment',
            );
          if (argv.slice(1, 4).some((a) => a === 'deploy' || a === 'build'))
            return preemptedBy(pid, 'build/deploy');
          if (
            /^(?:npm|npx|pnpm|yarn|bun|corepack)(?:\.c?js)?$/.test(executable) ||
            argv.some((a) => /\/(?:npm|npx)-cli\.js$/.test(a))
          ) {
            if (argv.some((a) => /^(?:test(?::[\w-]+)?|e2e|build|deploy|install|ci|i|add)$/.test(a)))
              return preemptedBy(pid, 'test/build/deploy/install');
          }
        } catch (_error) {
          /* processes can exit between reads */
        }
      }
      return false;
    };
    if (fs.existsSync(stopFile) || foreground()) {
      recordYield();
      process.exitCode = 125;
      return;
    }
    const lowPriority =
      'if command -v ionice >/dev/null 2>&1; then ionice -c 3 -p $$ 2>/dev/null; fi; if command -v chrt >/dev/null 2>&1; then chrt --idle --pid 0 $$ 2>/dev/null; fi; if [ -w /proc/$$/oom_score_adj ]; then { echo 1000 > /proc/$$/oom_score_adj; } 2>/dev/null; fi; exec sh -c "$1"';
    child = cp.spawn(
      'sh',
      config.foreground ? ['-c', config.command] : ['-c', lowPriority, 'feedback', config.command],
      {
        cwd: config.cwd,
        detached: true,
        stdio: 'inherit',
      },
    );
    const watch = fs.watch(config.directory, () => {
      if (fs.existsSync(stopFile)) stop();
    });
    const poll = setInterval(() => {
      rememberChildren();
      if (foreground()) stop(true);
    }, 100);
    const terminate = () => stop();
    process.on('SIGINT', terminate);
    process.on('SIGTERM', terminate);
    process.on('exit', terminate);
    const ownedAlive = () => {
      if (process.platform !== 'linux') return false;
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (fields[0] === 'Z' || fields[0] === 'X') continue;
          if (owned.get(Number(pid)) === fields[19] || Number(fields[2]) === child?.pid) return true;
        } catch (_error) {
          /* exited between the listing and the read */
        }
      }
      return false;
    };
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      stop();
      watch.close();
      clearInterval(poll);
      process.off('SIGINT', terminate);
      process.off('SIGTERM', terminate);
      process.off('exit', terminate);
      process.exitCode = code;
      const deadline = Date.now() + 10_000;
      const settle = () => {
        if (ownedAlive() && Date.now() < deadline) setTimeout(settle, 20);
      };
      settle();
    };
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(done ? 125 : (code ?? 1)));
    if (fs.existsSync(stopFile)) stop();
  }
JS
