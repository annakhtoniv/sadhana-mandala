// Mission Control v1.1 (29-Nov-2026): PreToolUse guard for the read-only agents
// (reviewer, visual-reviewer, security-reviewer). Wired in each agent's frontmatter, so it runs
// only for those agents. Exit code 2 blocks the tool call; the message goes back to the agent.
//
// What it blocks: file edits, git commands that change history, the index or remotes, deletes,
// moves and writes outside scratch space (/tmp, $TMPDIR, $RUNNER_TEMP, the project's work/),
// package installs, deploy and cloud CLIs, network calls other than to localhost, inline code
// (python -c, node -e, bash -c, eval), command substitution, and .env files.
// What it cannot block: code inside the repo that a permitted test or build runs. This is
// defence in depth, not a sandbox. Any error inside this script blocks the call (fails closed).
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, resolve, sep } from 'node:path';

function block(reason) {
  process.stderr.write(
    `Blocked by readonly-guard (Mission Control): ${reason} You are a read-only agent: do not ` +
    'look for another way; report the item as "not checked" and say why.\n');
  process.exit(2);
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const tool = String(input.tool_name ?? '');
  const args = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  const root = process.env.CLAUDE_PROJECT_DIR || cwd;
  const envFile = /(^|[^\w.-])\.env(\.(?!example(?![\w.-]))[\w.-]+)?(?![\w.-])/;

  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    block(`${tool} changes files.`);
  }
  if (tool !== 'Bash') {
    const target = [args.file_path, args.path, args.pattern, args.glob].filter(Boolean).join(' ');
    if (envFile.test(' ' + target)) block('.env files are never opened; use .env.example.');
    process.exit(0);
  }

  const cmd = String(args.command ?? '');
  if (/\$\(|`|<\(|>\(/.test(cmd)) block('command and process substitution are not allowed; run plain commands.');
  if (envFile.test(' ' + cmd)) block('the command names a .env file; use .env.example.');

  const scratchRoots = [tmpdir(), '/tmp', '/var/tmp', process.env.TMPDIR, process.env.RUNNER_TEMP,
    resolve(root, 'work')].filter(Boolean).map((p) => resolve(p));
  const isScratch = (p) => {
    if (p === '/dev/null' || p === '/dev/stdout' || p === '/dev/stderr' || /^&\d$/.test(p)) return true;
    if (/^\$\{?(TMPDIR|RUNNER_TEMP)\}?(\/|$)/.test(p)) return true;
    if (p.includes('$')) return false;
    const abs = resolve(cwd, p.replace(/^~(?=\/|$)/, process.env.HOME || '~'));
    return scratchRoots.some((r) => abs === r || abs.startsWith(r + sep));
  };

  // Split into simple commands and tokens, respecting quotes.
  const segments = [[]];
  let cur = '';
  let has = false;
  let quote = null;
  const pushWord = () => { if (has) segments[segments.length - 1].push(cur); cur = ''; has = false; };
  const newSegment = () => { pushWord(); if (segments[segments.length - 1].length) segments.push([]); };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (c === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; has = true; continue; }
    if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      if (c === '&' && cmd[i - 1] === '>') { cur += c; has = true; continue; }
      if (c === '&' && cmd[i + 1] === '>') { newSegment(); cur = '&'; has = true; continue; }
      newSegment();
      continue;
    }
    if (/\s/.test(c)) { pushWord(); continue; }
    if (c === '>' || c === '<') {
      if (/^\d+$/.test(cur) || cur === '&') { cur += c; has = true; continue; }
      pushWord();
      cur = c;
      has = true;
      while (cmd[i + 1] === '>' || cmd[i + 1] === '<' || cmd[i + 1] === '|' || cmd[i + 1] === '&') cur += cmd[++i];
      pushWord();
      continue;
    }
    cur += c;
    has = true;
  }
  if (quote) block('the command has an unclosed quote.');
  pushWord();

  const blockedPrograms = new Set(['sudo', 'su', 'doas', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat',
    'netcat', 'telnet', 'ftp', 'gh', 'hub', 'glab', 'vercel', 'wrangler', 'netlify', 'firebase',
    'supabase', 'aws', 'gcloud', 'gsutil', 'bq', 'az', 'heroku', 'flyctl', 'docker', 'podman',
    'kubectl', 'helm', 'terraform', 'crontab', 'at', 'systemctl', 'service', 'shutdown', 'reboot',
    'apt', 'apt-get', 'dpkg', 'dnf', 'yum', 'apk', 'brew', 'snap', 'pip', 'pip3', 'pipx', 'uv',
    'poetry', 'conda', 'cargo', 'gem', 'composer', 'eval', 'exec', 'source', '.', 'dd', 'shred',
    'mkfs', 'mount', 'umount', 'chattr', 'passwd', 'useradd', 'git-lfs']);
  const mutating = new Set(['rm', 'rmdir', 'unlink', 'mv', 'cp', 'ln', 'touch', 'mkdir', 'chmod',
    'chown', 'chgrp', 'truncate', 'tee', 'install']);
  const interpreters = /^(python[\d.]*|node|nodejs|deno|bun|perl|ruby|php|lua|Rscript)$/;
  const shells = /^(bash|sh|zsh|dash|ksh|fish)$/;
  const gitRead = new Set(['diff', 'log', 'show', 'status', 'rev-parse', 'ls-files', 'ls-tree',
    'grep', 'blame', 'cat-file', 'describe', 'shortlog', 'merge-base', 'name-rev', 'rev-list',
    'diff-tree', 'diff-index', 'diff-files', 'show-ref', 'for-each-ref', 'help', 'version',
    'whatchanged', 'count-objects', 'check-ignore', 'var']);
  const pkgManagers = /^(npm|pnpm|yarn)$/;
  const wrappers = new Set(['env', 'command', 'builtin', 'time', 'nice', 'nohup', 'timeout',
    'stdbuf', 'xvfb-run', 'xargs']);
  const localUrl = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i;

  for (const words of segments) {
    // Redirections: every target must be scratch space.
    const rest = [];
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      const m = /^(\d*|&)(>>?|>\||>&|&>>?)(.*)$/.exec(w);
      if (m && /[>]/.test(m[2])) {
        const target = m[3] || words[++k] || '';
        if (!isScratch(target)) block(`writing to ${target || 'a file'} is outside scratch space (/tmp or work/).`);
        continue;
      }
      if (/^\d*<<?<?$/.test(w)) { k++; continue; }
      rest.push(w);
    }
    let i = 0;
    while (i < rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[i])) i++;
    let prog = rest[i] ? basename(rest[i]) : '';
    let a = rest.slice(i + 1);
    // Unwrap env, timeout, xargs and similar so the real program is checked.
    while (wrappers.has(prog)) {
      if (prog === 'xargs' && a.some((t) => mutating.has(basename(t)) || blockedPrograms.has(basename(t)))) {
        block('xargs feeding a command that changes files or reaches the network.');
      }
      let j = 0;
      while (j < a.length && (a[j].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[j])
        || (prog === 'timeout' && /^\d+[smhd]?$/.test(a[j])) || (prog === 'nice' && /^-?\d+$/.test(a[j])))) {
        if (['-n', '-s', '-k', '-I', '-d', '-L', '-P', '-u', '-a', '-E', '--signal', '--kill-after'].includes(a[j])) j++;
        j++;
      }
      prog = a[j] ? basename(a[j]) : '';
      a = a.slice(j + 1);
    }
    if (!prog) continue;
    const flags = a.filter((t) => t.startsWith('-'));
    const paths = a.filter((t) => !t.startsWith('-'));

    if (blockedPrograms.has(prog)) block(`\`${prog}\` is not allowed for a read-only agent.`);
    if (shells.test(prog) && flags.some((f) => /^-\w*c/.test(f))) block(`\`${prog} -c\` runs inline code.`);
    if (interpreters.test(prog)) {
      const family = /^python/.test(prog) ? 'python' : prog === 'nodejs' ? 'node' : prog;
      const inline = {
        python: /^-[A-Za-z]*c/, node: /^(-e|-p|-pe|--eval|--print)(=|$)/,
        bun: /^(-e|-p|--eval|--print)(=|$)/, deno: /^(-e|--eval)(=|$)/, perl: /^-[A-Za-z]*[eEi]/,
        ruby: /^-[A-Za-z]*[ei]/, php: /^-[A-Za-z]*r/, lua: /^-[A-Za-z]*e/, Rscript: /^-e$/,
      }[family];
      if ((inline && flags.some((f) => inline.test(f))) || (family === 'deno' && paths[0] === 'eval')) {
        block(`\`${prog}\` with inline code is not allowed; run a script file from the repo.`);
      }
      if (family === 'bun' && ['install', 'i', 'add', 'remove', 'rm', 'update', 'link', 'x', 'publish'].includes(paths[0])) {
        block(`\`bun ${paths[0]}\` installs or publishes packages.`);
      }
      if (/^python/.test(prog) && a.includes('-m') && /^(pip|ensurepip)$/.test(a[a.indexOf('-m') + 1] || '')) {
        block('pip installs are not allowed.');
      }
    }
    if (mutating.has(prog)) {
      let targets = paths;
      if (['chmod', 'chown', 'chgrp'].includes(prog)) targets = paths.slice(1);
      if (['cp', 'ln', 'install'].includes(prog)) {
        const t = flags.includes('-t') ? a[a.indexOf('-t') + 1] : paths[paths.length - 1];
        targets = t ? [t] : [];
      }
      if (prog === 'tee' || prog === 'touch' || prog === 'mkdir' || targets.length) {
        for (const t of targets) if (!isScratch(t)) block(`\`${prog}\` on ${t} changes files outside scratch space.`);
      }
    }
    if (prog === 'git') {
      let j = 0;
      while (j < a.length && a[j].startsWith('-')) {
        if (a[j] === '-c' || a[j].startsWith('--config-env') || a[j].startsWith('--exec-path')) block('`git -c` and exec-path options are not allowed.');
        if (a[j] === '-C') j++;
        j++;
      }
      const sub = a[j] || '';
      const subArgs = a.slice(j + 1);
      const branchRead = ['--show-current', '--list', '-l', '-a', '-r', '-v', '-vv', '--all', '--remotes',
        '--contains', '--merged', '--no-merged', '--points-at', '--format', '--sort', '--no-color', '--color'];
      const branchFlags = subArgs.filter((t) => t.startsWith('-'));
      const okBranch = sub === 'branch'
        && branchFlags.every((t) => branchRead.some((o) => t === o || t.startsWith(o + '=')))
        && (subArgs.length === branchFlags.length
          || branchFlags.some((t) => ['--list', '-l', '--contains', '--merged', '--no-merged', '--points-at'].includes(t)));
      const okConfig = sub === 'config' && subArgs.some((t) => ['--get', '--get-all', '--list', '-l', '--get-regexp'].includes(t));
      const okRemote = sub === 'remote' && (subArgs.length === 0 || subArgs.every((t) => t === '-v'));
      const okStash = sub === 'stash' && ['list', 'show'].includes(subArgs[0]);
      const okReflog = sub === 'reflog' && !['expire', 'delete'].includes(subArgs[0]);
      if (!(gitRead.has(sub) || okBranch || okConfig || okRemote || okStash || okReflog || sub === '--version' || sub === '')) {
        block(`\`git ${sub}\` can change the repository; only read-only git commands are allowed.`);
      }
      if (subArgs.some((t) => t.startsWith('--output') || t === '--ext-diff' || t.startsWith('--upload-pack'))) {
        block('git options that write files or run external programs are not allowed.');
      }
    }
    if (pkgManagers.test(prog)) {
      const sub = paths[0] || '';
      const versionOnly = sub === '' && flags.length > 0 && flags.every((f) => ['-v', '--version', '-h', '--help'].includes(f));
      const readSub = ['run', 'run-script', 'test', 't', 'ls', 'list', 'why', 'explain'].includes(sub);
      if (!(versionOnly || readSub)) {
        block(`\`${prog} ${sub}\` installs, changes or publishes packages; only run, test and ls are allowed.`);
      }
    }
    if (prog === 'npx' || prog === 'pnpx' || prog === 'bunx') {
      const firstWord = a.findIndex((t) => !t.startsWith('-'));
      const own = firstWord === -1 ? a : a.slice(0, firstWord);
      if (own.some((f) => ['-y', '--yes', '-p', '--package'].includes(f) || f.startsWith('--package='))) {
        block('npx may not download packages; use tools already installed.');
      }
    }
    if (prog === 'curl' || prog === 'wget' || prog === 'http' || prog === 'https') {
      const urls = a.filter((t) => /^[a-z][\w+.-]*:\/\//i.test(t) || /^[\w.-]+\.[a-z]{2,}(\/|:|$)/i.test(t));
      if (!urls.length || urls.some((u) => !localUrl.test(u))) block('network calls go only to a local preview server (localhost).');
      for (const o of ['-o', '--output', '-O', '--output-document']) {
        if (a.includes(o) && !isScratch(a[a.indexOf(o) + 1] || '')) block('downloads go only to scratch space.');
      }
      if (flags.some((f) => f === '-O' || f === '--remote-name')) block('downloads go only to scratch space.');
    }
    if (prog === 'find' && a.some((t) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(t))) {
      block('find with -delete or -exec is not allowed.');
    }
    if ((prog === 'sed' || prog === 'gsed') && flags.some((f) => /^-\w*i|^--in-place/.test(f))) block('sed -i edits files in place.');
    if (/^(g?awk|mawk|nawk)$/.test(prog) && (a.some((t) => /system\s*\(|print[^|]*>|\|\s*"/.test(t)) || a.includes('inplace'))) {
      block('awk that writes files or runs commands is not allowed.');
    }
  }
  process.exit(0);
} catch (err) {
  block(`the guard could not check this call (${err && err.message ? err.message : err}).`);
}
